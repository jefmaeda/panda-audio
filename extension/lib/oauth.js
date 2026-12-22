// OAuth 2.0 do Google Drive: Authorization Code + PKCE, com refresh token.
// A configuração (client ID/secret) fica no chrome.storage.local deste computador.
// O fluxo interativo (launchWebAuthFlow) roda nas páginas da extensão (opções/popup);
// o service worker usa getAccessToken() para renovar o token em segundo plano.

import { getSettings, saveSettings, getDriveAuth, saveDriveAuth, clearDriveAuth } from "./store.js";
import { base64UrlEncode, randomId } from "./util.js";

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const DEFAULT_TOKEN_URL = "https://oauth2.googleapis.com/token";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const USERINFO_URL = "https://www.googleapis.com/oauth2/v3/userinfo";

export class OAuthError extends Error {
  constructor(message, code = "OAUTH_ERROR") {
    super(message);
    this.name = "OAuthError";
    this.code = code;
  }
}

export function driveScope(scope) {
  return scope === "drive"
    ? "https://www.googleapis.com/auth/drive"
    : "https://www.googleapis.com/auth/drive.file";
}

export function scopesFor(scope) {
  return ["openid", "email", driveScope(scope)];
}

export function scopeLabel(scope) {
  return scope === "drive" ? "Acesso ao Drive (qualquer pasta)" : "Somente pasta Panda Audio (drive.file)";
}

export async function getRedirectUri() {
  try {
    if (globalThis.chrome && chrome.identity && typeof chrome.identity.getRedirectURL === "function") {
      return chrome.identity.getRedirectURL("oauth2");
    }
  } catch (e) {
    // cai no fallback
  }
  const id = globalThis.chrome && chrome.runtime ? chrome.runtime.id : "EXTENSION_ID";
  return `https://${id}.chromiumapp.org/oauth2`;
}

async function tokenEndpoint() {
  const settings = await getSettings();
  return settings.debugTokenUrl || DEFAULT_TOKEN_URL;
}

async function makePkce() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const verifier = base64UrlEncode(bytes);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return { verifier, challenge: base64UrlEncode(new Uint8Array(digest)) };
}

async function parseJsonSafe(response) {
  try {
    return await response.json();
  } catch (e) {
    return {};
  }
}

function friendlyFlowError(error) {
  const raw = (error && error.message) || String(error || "");
  if (/did not approve|closed|cancel/i.test(raw)) {
    return new OAuthError("Conexão cancelada. Clique em Conectar Google Drive para tentar de novo.", "CANCELLED");
  }
  return new OAuthError(`Não consegui concluir a conexão com o Google. ${raw}`, "FLOW_FAILED");
}

/**
 * Abre a tela de consentimento do Google e salva o token (incluindo refresh token).
 * Deve ser chamado a partir de um clique do usuário (página de opções ou popup).
 */
export async function connectDrive({ interactive = true } = {}) {
  const settings = await getSettings();
  const { clientId, clientSecret, scope } = settings.drive;

  if (!clientId || !clientSecret) {
    throw new OAuthError(
      "Antes de conectar, preencha o Client ID e o Client Secret do seu cliente OAuth do Google Cloud (veja o passo a passo acima).",
      "NOT_CONFIGURED"
    );
  }

  const redirectUri = await getRedirectUri();
  const { verifier, challenge } = await makePkce();
  const state = randomId();

  const url = new URL(AUTH_URL);
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", scopesFor(scope).join(" "));
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");
  url.searchParams.set("include_granted_scopes", "true");
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  if (settings.drive.email) url.searchParams.set("login_hint", settings.drive.email);

  let responseUrl;
  try {
    responseUrl = await chrome.identity.launchWebAuthFlow({ url: url.toString(), interactive });
  } catch (error) {
    throw friendlyFlowError(error);
  }
  if (!responseUrl) throw new OAuthError("O Google não retornou a autorização. Tente novamente.", "NO_RESPONSE");

  const returned = new URL(responseUrl);
  const error = returned.searchParams.get("error");
  if (error) {
    const description = returned.searchParams.get("error_description") || "";
    if (error === "access_denied") {
      throw new OAuthError("Você não autorizou o acesso. Clique em Conectar Google Drive quando quiser tentar de novo.", "ACCESS_DENIED");
    }
    throw new OAuthError(`O Google recusou a autorização: ${description || error}`, "AUTH_ERROR");
  }
  if (returned.searchParams.get("state") !== state) {
    throw new OAuthError("A resposta do Google não corresponde a este pedido. Tente novamente.", "STATE_MISMATCH");
  }
  const code = returned.searchParams.get("code");
  if (!code) throw new OAuthError("O Google não retornou o código de autorização.", "NO_CODE");

  const token = await exchangeCode({ code, verifier, redirectUri, clientId, clientSecret });
  const previous = await getDriveAuth();
  const refreshToken = token.refresh_token || (previous && previous.refreshToken) || "";
  const expiresIn = Number(token.expires_in) || 3600;

  const auth = {
    accessToken: token.access_token || "",
    refreshToken,
    expiresAt: Date.now() + Math.max(0, expiresIn - 120) * 1000,
    scope: token.scope || scopesFor(scope).join(" "),
    email: previous && previous.email ? previous.email : "",
    connectedAt: Date.now(),
  };

  if (auth.accessToken) {
    try {
      const info = await fetch(USERINFO_URL, { headers: { Authorization: `Bearer ${auth.accessToken}` } });
      if (info.ok) {
        const data = await info.json();
        if (data && data.email) auth.email = data.email;
      }
    } catch (e) {
      // A imagem/email é só para exibir na tela; se falhar, segue sem.
    }
  }

  await saveDriveAuth(auth);
  if (auth.email) {
    await saveSettings({ drive: { email: auth.email } });
  }
  return auth;
}

async function exchangeCode({ code, verifier, redirectUri, clientId, clientSecret }) {
  const body = new URLSearchParams();
  body.set("client_id", clientId);
  body.set("client_secret", clientSecret);
  body.set("code", code);
  body.set("code_verifier", verifier);
  body.set("grant_type", "authorization_code");
  body.set("redirect_uri", redirectUri);

  let res;
  try {
    res = await fetch(await tokenEndpoint(), {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
  } catch (error) {
    throw new OAuthError("Não consegui falar com o Google para trocar o código pelo token. Verifique a internet.", "NETWORK");
  }
  const data = await parseJsonSafe(res);
  if (!res.ok) {
    const detail = data.error_description || data.error || `HTTP ${res.status}`;
    throw new OAuthError(`O Google recusou a troca de token: ${detail}`, "TOKEN_EXCHANGE");
  }
  if (!data.access_token) throw new OAuthError("O Google não retornou o access token.", "NO_TOKEN");
  return data;
}

export async function refreshAccessToken() {
  const auth = await getDriveAuth();
  if (!auth || !auth.refreshToken) {
    throw new OAuthError("O Google Drive não está conectado (ou a sessão expirou). Conecte de novo nas configurações.", "AUTH_REQUIRED");
  }
  const settings = await getSettings();
  const { clientId, clientSecret } = settings.drive;
  if (!clientId || !clientSecret) {
    throw new OAuthError("A configuração do Google Drive está incompleta. Abra as configurações e preencha Client ID e Client Secret.", "NOT_CONFIGURED");
  }

  const body = new URLSearchParams();
  body.set("client_id", clientId);
  body.set("client_secret", clientSecret);
  body.set("refresh_token", auth.refreshToken);
  body.set("grant_type", "refresh_token");

  let res;
  try {
    res = await fetch(await tokenEndpoint(), {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
  } catch (error) {
    throw new OAuthError("Não consegui renovar o acesso ao Google Drive. Verifique a internet.", "NETWORK");
  }
  const data = await parseJsonSafe(res);
  if (!res.ok) {
    if (data.error === "invalid_grant") {
      await clearDriveAuth();
      throw new OAuthError(
        "A autorização do Google Drive expirou ou foi revogada. Abra as configurações e clique em Conectar Google Drive.",
        "AUTH_REQUIRED"
      );
    }
    if (data.error === "invalid_client") {
      throw new OAuthError(
        "O Google recusou o Client ID/Client Secret. Confira os dois nas configurações (e se o cliente é do tipo Web application).",
        "NOT_CONFIGURED"
      );
    }
    throw new OAuthError(`O Google não renovou o acesso: ${data.error_description || data.error || `HTTP ${res.status}`}`, "REFRESH_FAILED");
  }
  if (!data.access_token) throw new OAuthError("O Google não retornou um novo access token.", "NO_TOKEN");

  const expiresIn = Number(data.expires_in) || 3600;
  const next = {
    ...auth,
    accessToken: data.access_token,
    refreshToken: data.refresh_token || auth.refreshToken,
    expiresAt: Date.now() + Math.max(0, expiresIn - 120) * 1000,
    scope: data.scope || auth.scope,
  };
  await saveDriveAuth(next);
  return next;
}

export async function getAccessToken({ interactive = false } = {}) {
  const auth = await getDriveAuth();
  if (auth && auth.accessToken && auth.expiresAt > Date.now() + 30 * 1000) {
    return auth.accessToken;
  }
  if (auth && auth.refreshToken) {
    const renewed = await refreshAccessToken();
    return renewed.accessToken;
  }
  if (interactive) {
    const connected = await connectDrive({ interactive: true });
    return connected.accessToken;
  }
  throw new OAuthError("O Google Drive não está conectado. Abra as configurações e conecte sua conta.", "AUTH_REQUIRED");
}

export async function disconnectDrive() {
  const auth = await getDriveAuth();
  const token = auth && (auth.refreshToken || auth.accessToken);
  if (token) {
    try {
      await fetch(`${REVOKE_URL}?token=${encodeURIComponent(token)}`, { method: "POST" });
    } catch (e) {
      // Sem internet ou token já inválido: o token local é apagado de qualquer jeito.
    }
  }
  await clearDriveAuth();
}

export async function getDriveStatus() {
  const settings = await getSettings();
  const auth = await getDriveAuth();
  const configured = !!(settings.drive.clientId && settings.drive.clientSecret);
  const connected = !!(auth && (auth.refreshToken || (auth.accessToken && auth.expiresAt > Date.now())));
  return {
    configured,
    connected,
    email: (auth && auth.email) || settings.drive.email || "",
    scope: settings.drive.scope,
    folderId: settings.drive.folderId || "",
    folderName: settings.drive.folderName || "Panda Audio",
    expiresAt: auth ? auth.expiresAt : 0,
    tokenValid: !!(auth && auth.accessToken && auth.expiresAt > Date.now()),
  };
}
