// Página de configurações: pasta local, Google Drive (OAuth), preferências e histórico.

import { formatBytes, formatDate, errorMessage, cleanTitle } from "./lib/util.js";
import { saveLocalDir, queryLocalDirPermission } from "./lib/idb.js";
import { connectDrive, disconnectDrive } from "./lib/oauth.js";

const $ = (id) => document.getElementById(id);

const els = {
  versionLabel: $("versionLabel"),
  footerVersion: $("footerVersion"),
  heroLocal: $("heroLocal"),
  heroDrive: $("heroDrive"),
  localState: $("localState"),
  localFolderName: $("localFolderName"),
  localPermNote: $("localPermNote"),
  chooseFolderBtn: $("chooseFolderBtn"),
  reauthFolderBtn: $("reauthFolderBtn"),
  forgetFolderBtn: $("forgetFolderBtn"),
  driveState: $("driveState"),
  driveAccount: $("driveAccount"),
  driveAvatar: $("driveAvatar"),
  driveAccountTitle: $("driveAccountTitle"),
  driveAccountNote: $("driveAccountNote"),
  connectBtn: $("connectBtn"),
  disconnectBtn: $("disconnectBtn"),
  redirectUri: $("redirectUri"),
  extensionId: $("extensionId"),
  copyRedirectBtn: $("copyRedirectBtn"),
  clientId: $("clientId"),
  clientSecret: $("clientSecret"),
  toggleSecretBtn: $("toggleSecretBtn"),
  saveCredentialsBtn: $("saveCredentialsBtn"),
  credentialsNote: $("credentialsNote"),
  driveFolderName: $("driveFolderName"),
  applyFolderBtn: $("applyFolderBtn"),
  listFoldersBtn: $("listFoldersBtn"),
  folderNote: $("folderNote"),
  folderList: $("folderList"),
  prefDestLocal: $("prefDestLocal"),
  prefDestDrive: $("prefDestDrive"),
  prefAutoName: $("prefAutoName"),
  prefMonth: $("prefMonth"),
  prefNotifications: $("prefNotifications"),
  clearHistoryBtn: $("clearHistoryBtn"),
  historyList: $("historyList"),
  toast: $("toast"),
};

const scopeRadios = Array.from(document.querySelectorAll('input[name="scope"]'));

let state = null;
let localDir = { handle: null, state: "missing" };
let credsDirty = false;
let folderNameDirty = false;
let loading = false;
let connecting = false;
let picking = false;
let listingFolders = false;
let toastTimer = null;

// ---------------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------------

async function bg(message) {
  try {
    return await chrome.runtime.sendMessage(message);
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

function showToast(message, isError = false, ms = 3200) {
  if (!message) return;
  els.toast.textContent = message;
  els.toast.className = `toast show ${isError ? "err" : "ok"}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    els.toast.className = "toast";
  }, ms);
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (error) {
    try {
      const area = document.createElement("textarea");
      area.value = text;
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand("copy");
      area.remove();
      return ok;
    } catch (err) {
      return false;
    }
  }
}

function scopeLabel(scope) {
  return scope === "drive" ? "acesso ao Drive inteiro" : "somente pasta Panda Audio (drive.file)";
}

// ---------------------------------------------------------------------------
// Renderização
// ---------------------------------------------------------------------------

function renderHeader() {
  if (!state) return;
  const label = `v${state.version}`;
  els.versionLabel.textContent = label;
  els.footerVersion.textContent = label;
}

function renderLocal() {
  if (!state) return;
  const handle = localDir.handle;
  const label = (handle && handle.name) || state.settings.localFolderName || "";
  const perm = handle ? localDir.state : "missing";

  els.localFolderName.textContent = label || "Nenhuma pasta escolhida";

  let stateText;
  let stateClass;
  let note;
  if (!label) {
    stateText = "Não escolhida";
    stateClass = "muted";
    note = "Escolha uma pasta para poder salvar no computador.";
  } else if (perm === "granted") {
    stateText = "Pronta";
    stateClass = "ok";
    note = "A extensão pode salvar arquivos nesta pasta.";
  } else if (perm === "prompt") {
    stateText = "Precisa autorizar";
    stateClass = "warn";
    note = "O Chrome pediu para confirmar o acesso. Clique em Reautorizar pasta.";
  } else if (perm === "denied") {
    stateText = "Acesso negado";
    stateClass = "err";
    note = "O Chrome bloqueou o acesso. Escolha a pasta de novo.";
  } else {
    stateText = "Aguardando";
    stateClass = "warn";
    note = "Clique em Reautorizar pasta para confirmar o acesso.";
  }

  els.localState.textContent = stateText;
  els.localState.className = `badge ${stateClass}`;
  els.localPermNote.textContent = note;
  els.chooseFolderBtn.textContent = label ? "Trocar pasta" : "Escolher pasta";
  els.reauthFolderBtn.hidden = !(handle && perm !== "granted");
  els.forgetFolderBtn.hidden = !(label || handle);

  els.heroLocal.textContent = `Computador: ${label ? (perm === "granted" ? `pronta (${label})` : "precisa autorizar") : "não escolhida"}`;
  els.heroLocal.className = `hero-badge ${label ? (perm === "granted" ? "ok" : "warn") : ""}`;
}

function renderDrive() {
  if (!state) return;
  const settings = state.settings.drive;
  const drive = state.drive || {};

  let text;
  let cls;
  if (drive.connected) {
    text = "Conectado";
    cls = "ok";
  } else if (drive.configured) {
    text = "Desconectado";
    cls = "warn";
  } else {
    text = "Não configurado";
    cls = "muted";
  }
  els.driveState.textContent = text;
  els.driveState.className = `badge ${cls}`;

  els.driveAccount.classList.toggle("off", !drive.connected);
  if (drive.connected) {
    const email = drive.email || "";
    els.driveAvatar.textContent = (email || "G").slice(0, 1);
    els.driveAccountTitle.textContent = email || "Conta Google conectada";
    els.driveAccountNote.textContent = `Pasta: ${drive.folderName || "Panda Audio"}${drive.folderId ? "" : " (será criada no primeiro envio)"} • ${scopeLabel(drive.scope)}`;
  } else {
    els.driveAvatar.textContent = "?";
    els.driveAccountTitle.textContent = drive.configured ? "Google Drive desconectado" : "Nenhuma conta conectada";
    els.driveAccountNote.textContent = drive.configured
      ? "Clique em Conectar Google Drive para autorizar com a sua conta."
      : "Preencha o Client ID e o Client Secret abaixo e clique em Conectar Google Drive.";
  }

  els.disconnectBtn.hidden = !drive.connected;
  els.redirectUri.textContent = state.redirectUri || "—";
  els.extensionId.textContent = state.extensionId || "—";
  const credsSaved = !!(settings.clientId && settings.clientSecret);
  els.credentialsNote.textContent = credsSaved
    ? "Credenciais salvas neste computador."
    : "Ficam só neste navegador.";

  els.heroDrive.textContent = `Google Drive: ${drive.connected ? `conectado${drive.email ? ` (${drive.email})` : ""}` : drive.configured ? "desconectado" : "não configurado"}`;
  els.heroDrive.className = `hero-badge ${drive.connected ? "ok" : drive.configured ? "warn" : ""}`;

  // Não sobrescreve o que o usuário está digitando.
  if (!credsDirty) {
    if (document.activeElement !== els.clientId) els.clientId.value = settings.clientId || "";
    if (document.activeElement !== els.clientSecret) els.clientSecret.value = settings.clientSecret || "";
  }
  if (!folderNameDirty && document.activeElement !== els.driveFolderName) {
    els.driveFolderName.value = drive.folderName || settings.folderName || "Panda Audio";
  }
  for (const radio of scopeRadios) radio.checked = radio.value === (drive.scope || "drive.file");

  els.applyFolderBtn.disabled = !drive.connected;
  els.listFoldersBtn.disabled = !drive.connected || listingFolders;
  els.folderNote.textContent = drive.connected
    ? drive.folderId
      ? "Pasta definida."
      : "A pasta será criada no primeiro envio."
    : "Conecte o Drive para escolher a pasta.";
}

function renderPrefs() {
  if (!state) return;
  const settings = state.settings;
  const destination = settings.defaultDestination === "drive" ? "drive" : "local";
  els.prefDestLocal.classList.toggle("active", destination === "local");
  els.prefDestDrive.classList.toggle("active", destination === "drive");
  els.prefDestLocal.setAttribute("aria-pressed", String(destination === "local"));
  els.prefDestDrive.setAttribute("aria-pressed", String(destination === "drive"));
  els.prefAutoName.checked = !!settings.autoName;
  els.prefMonth.checked = !!settings.organizeByMonth;
  els.prefNotifications.checked = !!settings.notifications;
}

function sameTitle(a, b) {
  const norm = (value) =>
    String(value || "")
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
  return norm(a) === norm(b);
}

const ICON_LOCAL =
  '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg>';
const ICON_DRIVE =
  '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7.2 18.5a4.2 4.2 0 0 1-.7-8.34 5.6 5.6 0 0 1 10.82-1.1A3.9 3.9 0 0 1 17.5 18.5z"/></svg>';

function historyItem(entry) {
  const isDrive = entry.destination === "drive";
  const icon = document.createElement("div");
  icon.className = "history-icon";
  icon.innerHTML = isDrive ? ICON_DRIVE : ICON_LOCAL;

  const main = document.createElement("div");
  main.className = "history-main";
  const name = document.createElement("div");
  name.className = "history-name";
  name.textContent = entry.name || "Aula";
  const bits = [formatDate(entry.date)];
  bits.push(isDrive ? "Google Drive" : "Computador");
  if (entry.folder) bits.push(entry.folder);
  if (entry.quality) bits.push(entry.quality);
  if (entry.size) bits.push(formatBytes(entry.size));
  if (entry.elapsed) bits.push(`${Math.max(1, Math.round(entry.elapsed / 1000))} s`);
  const meta = document.createElement("div");
  meta.className = "history-meta";
  meta.textContent = bits.filter(Boolean).join(" • ");

  const sourceTitle = cleanTitle(entry.sourceTitle || "");
  const fileBase = String(entry.name || "").replace(/\.(m4a|mp4|m4s|ts|aac)$/i, "");
  const origin = sourceTitle && !sameTitle(sourceTitle, fileBase) ? sourceTitle : "";
  main.append(name);
  if (origin) {
    const originEl = document.createElement("div");
    originEl.className = "history-origin";
    originEl.textContent = `Origem: ${origin}`;
    main.append(originEl);
  }
  main.append(meta);

  const item = document.createElement("div");
  item.className = `history-item ${isDrive ? "drive" : "local"}`;
  item.append(icon, main);

  if (isDrive && entry.webViewLink) {
    const link = document.createElement("a");
    link.className = "history-link";
    link.href = entry.webViewLink;
    link.target = "_blank";
    link.rel = "noopener";
    link.textContent = "Abrir no Drive ↗";
    item.append(link);
  }
  return item;
}

function renderHistory() {
  if (!state) return;
  const history = state.history || [];
  els.clearHistoryBtn.disabled = history.length === 0;
  if (!history.length) {
    const empty = document.createElement("div");
    empty.className = "history-empty";
    empty.textContent = "Nenhum áudio salvo ainda. Quando o primeiro download terminar, ele aparece aqui.";
    els.historyList.replaceChildren(empty);
    return;
  }
  els.historyList.replaceChildren(...history.map(historyItem));
}

function render() {
  if (!state) return;
  renderHeader();
  renderLocal();
  renderDrive();
  renderPrefs();
  renderHistory();
}

async function load(quiet = false) {
  if (loading) return;
  loading = true;
  try {
    const next = await bg({ type: "get-state" });
    if (!next || !next.ok) {
      if (!quiet) showToast((next && next.error) || "Não consegui carregar as configurações.", true, 5000);
      return;
    }
    state = next;
    try {
      localDir = await queryLocalDirPermission();
    } catch (error) {
      localDir = { handle: null, state: "unknown" };
    }
    render();
  } finally {
    loading = false;
  }
}

// ---------------------------------------------------------------------------
// Pasta local
// ---------------------------------------------------------------------------

els.chooseFolderBtn.addEventListener("click", async () => {
  if (picking) return;
  if (typeof window.showDirectoryPicker !== "function") {
    showToast("Este navegador não permite escolher uma pasta. Use o Chrome ou o Edge atualizados.", true, 5000);
    return;
  }
  picking = true;
  try {
    let handle;
    try {
      handle = await window.showDirectoryPicker({ id: "panda-audio-pasta", mode: "readwrite" });
    } catch (error) {
      if (error && error.name === "AbortError") return;
      if (error && (error.name === "SecurityError" || error.name === "NotAllowedError")) {
        showToast(
          "O Chrome não deixa escolher Downloads, Documentos ou Área de Trabalho diretamente. Escolha ou crie uma subpasta, como \"Panda Audio\".",
          true,
          6500
        );
      } else {
        showToast(`Não consegui abrir o seletor de pasta: ${errorMessage(error)}`, true, 5000);
      }
      return;
    }

    try {
      await saveLocalDir(handle);
    } catch (error) {
      showToast(`Não consegui guardar a pasta escolhida: ${errorMessage(error)}`, true, 5000);
      return;
    }
    const res = await bg({ type: "save-settings", patch: { localFolderName: handle.name } });
    if (!res || !res.ok) showToast((res && res.error) || "Não consegui salvar a configuração da pasta.", true, 5000);
    else showToast(`Pasta escolhida: ${handle.name}.`);
  } finally {
    picking = false;
    await load(true);
  }
});

els.reauthFolderBtn.addEventListener("click", async () => {
  const handle = localDir.handle;
  if (!handle) return;
  try {
    const permission = await handle.requestPermission({ mode: "readwrite" });
    if (permission === "granted") {
      localDir = { handle, state: "granted" };
      showToast("Pasta autorizada de novo.");
    } else {
      showToast("O Chrome não autorizou o acesso. Tente de novo ou escolha outra pasta.", true, 5000);
    }
  } catch (error) {
    showToast(errorMessage(error), true, 5000);
  }
  await load(true);
});

els.forgetFolderBtn.addEventListener("click", async () => {
  const res = await bg({ type: "forget-local-folder" });
  if (!res || !res.ok) {
    showToast((res && res.error) || "Não consegui esquecer a pasta.", true);
    return;
  }
  localDir = { handle: null, state: "missing" };
  showToast("Pasta esquecida. O próximo download para o computador vai pedir uma pasta.");
  await load(true);
});

// ---------------------------------------------------------------------------
// Google Drive
// ---------------------------------------------------------------------------

els.clientId.addEventListener("input", () => { credsDirty = true; });
els.clientSecret.addEventListener("input", () => { credsDirty = true; });
els.driveFolderName.addEventListener("input", () => { folderNameDirty = true; });

els.toggleSecretBtn.addEventListener("click", () => {
  const showing = els.clientSecret.type === "text";
  els.clientSecret.type = showing ? "password" : "text";
  els.toggleSecretBtn.textContent = showing ? "Mostrar" : "Ocultar";
});

async function saveCredentials({ silent = false } = {}) {
  const clientId = els.clientId.value.trim();
  const clientSecret = els.clientSecret.value.trim();
  if (!clientId || !clientSecret) {
    showToast("Preencha o Client ID e o Client Secret do cliente OAuth (tipo Aplicativo Web).", true, 5000);
    return false;
  }
  const res = await bg({ type: "save-settings", patch: { drive: { clientId, clientSecret } } });
  if (!res || !res.ok) {
    showToast((res && res.error) || "Não consegui salvar as credenciais.", true, 5000);
    return false;
  }
  state.settings = res.settings;
  const status = await bg({ type: "get-drive-status" });
  if (status && status.ok) state.drive = status.drive;
  credsDirty = false;
  renderDrive();

  if (!/\.apps\.googleusercontent\.com$/i.test(clientId)) {
    showToast("Salvo. Confira o Client ID: ele normalmente termina com .apps.googleusercontent.com.", true, 6000);
  } else if (!silent) {
    showToast("Credenciais salvas neste computador.");
  }
  return true;
}

els.saveCredentialsBtn.addEventListener("click", async () => {
  els.saveCredentialsBtn.disabled = true;
  try {
    await saveCredentials();
  } finally {
    els.saveCredentialsBtn.disabled = false;
  }
});

els.connectBtn.addEventListener("click", async () => {
  if (connecting || !state) return;
  connecting = true;
  try {
    if (credsDirty || !state.settings.drive.clientId || !state.settings.drive.clientSecret) {
      const saved = await saveCredentials({ silent: true });
      if (!saved) return;
    }
    els.connectBtn.disabled = true;
    els.connectBtn.textContent = "Conectando...";

    const auth = await connectDrive({ interactive: true });
    let message = auth && auth.email ? `Google Drive conectado como ${auth.email}.` : "Google Drive conectado.";
    let ok = true;

    const wanted = els.driveFolderName.value.trim() || state.settings.drive.folderName || "Panda Audio";
    const folderRes = await bg({ type: "ensure-drive-folder", name: wanted });
    if (folderRes && folderRes.ok) {
      message += ` Pasta: ${folderRes.folder.name}.`;
      folderNameDirty = false;
    } else if (folderRes && folderRes.error) {
      message += ` Atenção: ${folderRes.error}`;
      ok = false;
    }
    els.folderList.hidden = true;
    showToast(message, !ok, 6500);
  } catch (error) {
    showToast(errorMessage(error), true, 7500);
  } finally {
    connecting = false;
    els.connectBtn.disabled = false;
    els.connectBtn.textContent = "Conectar Google Drive";
    await load(true);
  }
});

els.disconnectBtn.addEventListener("click", async () => {
  els.disconnectBtn.disabled = true;
  try {
    await disconnectDrive();
    els.folderList.hidden = true;
    showToast("Google Drive desconectado.");
  } catch (error) {
    showToast(errorMessage(error), true, 5000);
  } finally {
    els.disconnectBtn.disabled = false;
    await load(true);
  }
});

els.copyRedirectBtn.addEventListener("click", async () => {
  const value = els.redirectUri.textContent || "";
  const ok = await copyText(value);
  showToast(ok ? "URI copiada. Cole em “URIs de redirecionamento autorizados” no Google Cloud." : "Não consegui copiar. Selecione o endereço e copie manualmente.", !ok, 4000);
});

for (const radio of scopeRadios) {
  radio.addEventListener("change", async () => {
    if (!radio.checked || !state) return;
    const scope = radio.value;
    if (scope === state.settings.drive.scope) return;
    const res = await bg({ type: "save-settings", patch: { drive: { scope } } });
    if (!res || !res.ok) {
      showToast((res && res.error) || "Não consegui salvar o escopo.", true, 5000);
      await load(true);
      return;
    }
    els.folderList.hidden = true;
    if (res.scopeChanged) {
      showToast("Escopo alterado. Se o Google Drive estava conectado, conecte de novo.", false, 5000);
    }
    await load(true);
  });
}

els.applyFolderBtn.addEventListener("click", async () => {
  if (!state || !state.drive || !state.drive.connected) return;
  const name = els.driveFolderName.value.trim() || "Panda Audio";
  els.applyFolderBtn.disabled = true;
  const res = await bg({ type: "ensure-drive-folder", name });
  if (res && res.ok) {
    folderNameDirty = false;
    els.folderList.hidden = true;
    showToast(`Pasta do Drive: ${res.folder.name}.`);
  } else {
    showToast((res && res.error) || "Não consegui preparar a pasta no Drive.", true, 6500);
  }
  await load(true);
});

function renderFolderList(folders) {
  els.folderList.replaceChildren();
  els.folderList.hidden = false;

  if (!folders.length) {
    const empty = document.createElement("div");
    empty.className = "folder-item";
    const span = document.createElement("span");
    span.textContent = "Nenhuma pasta visível com este escopo. Use “Criar / usar pasta” ou ative o escopo “Acesso ao Drive inteiro”.";
    empty.append(span);
    els.folderList.append(empty);
    return;
  }

  for (const folder of folders) {
    const current = state && state.drive && state.drive.folderId === folder.id;
    const row = document.createElement("div");
    row.className = `folder-item ${current ? "current" : ""}`;
    const span = document.createElement("span");
    span.textContent = current ? `${folder.name} (pasta atual)` : folder.name;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "btn small";
    button.dataset.folderId = folder.id;
    button.dataset.folderName = folder.name;
    button.textContent = current ? "Em uso" : "Usar esta pasta";
    button.disabled = current;
    row.append(span, button);
    els.folderList.append(row);
  }
}

els.listFoldersBtn.addEventListener("click", async () => {
  if (!state || !state.drive || !state.drive.connected || listingFolders) return;
  listingFolders = true;
  els.listFoldersBtn.disabled = true;
  const res = await bg({ type: "list-drive-folders" });
  listingFolders = false;
  els.listFoldersBtn.disabled = false;
  if (!res || !res.ok) {
    showToast((res && res.error) || "Não consegui listar as pastas do Drive.", true, 6500);
    return;
  }
  renderFolderList(res.folders || []);
});

els.folderList.addEventListener("click", async (event) => {
  const button = event.target.closest("button[data-folder-id]");
  if (!button) return;
  button.disabled = true;
  const res = await bg({ type: "set-drive-folder", id: button.dataset.folderId, name: button.dataset.folderName });
  if (res && res.ok) {
    els.folderList.hidden = true;
    folderNameDirty = false;
    showToast(`Pasta do Drive: ${res.folder.name}.`);
  } else {
    showToast((res && res.error) || "Não consegui usar essa pasta.", true, 6000);
  }
  await load(true);
});

// ---------------------------------------------------------------------------
// Preferências
// ---------------------------------------------------------------------------

async function savePrefs(patch, message) {
  const res = await bg({ type: "save-settings", patch });
  if (!res || !res.ok) {
    showToast((res && res.error) || "Não consegui salvar a preferência.", true, 5000);
    await load(true);
    return;
  }
  state.settings = res.settings;
  renderPrefs();
  showToast(message || "Preferência salva.", false, 1600);
}

els.prefDestLocal.addEventListener("click", () => savePrefs({ defaultDestination: "local" }));
els.prefDestDrive.addEventListener("click", () => savePrefs({ defaultDestination: "drive" }));
els.prefAutoName.addEventListener("change", () => savePrefs({ autoName: els.prefAutoName.checked }));
els.prefMonth.addEventListener("change", () => savePrefs({ organizeByMonth: els.prefMonth.checked }));
els.prefNotifications.addEventListener("change", () => savePrefs({ notifications: els.prefNotifications.checked }));

// ---------------------------------------------------------------------------
// Histórico
// ---------------------------------------------------------------------------

els.clearHistoryBtn.addEventListener("click", async () => {
  els.clearHistoryBtn.disabled = true;
  const res = await bg({ type: "clear-history" });
  if (!res || !res.ok) showToast((res && res.error) || "Não consegui limpar o histórico.", true, 5000);
  else showToast("Histórico limpo.");
  await load(true);
});

// ---------------------------------------------------------------------------
// Inicialização
// ---------------------------------------------------------------------------

window.addEventListener("focus", () => load(true));
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) load(true);
});

load();
setInterval(() => {
  if (!document.hidden) load(true).catch(() => {});
}, 2500);
