// Cliente mínimo da Google Drive API v3 (upload resumable, pastas, deduplicação).
// Não depende de chrome.*: recebe o token e o endpoint base, então também roda em testes.

import { escapeDriveQuery, sleep } from "./util.js";

const FOLDER_MIME = "application/vnd.google-apps.folder";
const DEFAULT_BASE = "https://www.googleapis.com";
const CHUNK_SIZE = 8 * 1024 * 1024;

export class DriveError extends Error {
  constructor(message, status = 0, code = "DRIVE_ERROR") {
    super(message);
    this.name = "DriveError";
    this.status = status;
    this.code = code;
  }
}

export class DriveAuthError extends DriveError {
  constructor(message = "O acesso ao Google Drive expirou. Renovando...") {
    super(message, 401, "AUTH_REQUIRED");
    this.name = "DriveAuthError";
  }
}

export class SessionExpiredError extends DriveError {
  constructor() {
    super("A sessão de upload expirou; vou recomeçar o envio.", 410, "SESSION_EXPIRED");
    this.name = "SessionExpiredError";
  }
}

export function abortError() {
  try {
    return new DOMException("Download cancelado.", "AbortError");
  } catch (e) {
    const err = new Error("Download cancelado.");
    err.name = "AbortError";
    return err;
  }
}

export function isAbortError(error) {
  return !!error && (error.name === "AbortError" || error.code === 20);
}

function checkAbort(signal) {
  if (signal && signal.aborted) throw abortError();
}

function baseOf(opts = {}) {
  return String(opts.base || DEFAULT_BASE).replace(/\/+$/, "");
}

async function readJson(response) {
  try {
    return await response.json();
  } catch (e) {
    return {};
  }
}

function driveMessage(data, fallback) {
  if (data && data.error && data.error.message) return data.error.message;
  if (data && typeof data.error === "string") return data.error;
  return fallback;
}

async function driveFetch(token, url, init = {}, opts = {}) {
  checkAbort(opts.signal);
  const headers = new Headers(init.headers || {});
  if (token) headers.set("Authorization", `Bearer ${token}`);

  let response;
  try {
    response = await fetch(url, { ...init, headers, signal: opts.signal });
  } catch (error) {
    if (isAbortError(error)) throw error;
    throw new DriveError(
      "Não consegui conectar ao Google Drive. Verifique a internet e tente de novo.",
      0,
      "NETWORK"
    );
  }

  if (response.status === 401) {
    try { await response.body?.cancel(); } catch (e) { /* ignora */ }
    throw new DriveAuthError();
  }
  if (!response.ok) {
    const data = await readJson(response);
    const message = driveMessage(data, `O Google Drive respondeu HTTP ${response.status}.`);
    throw new DriveError(message, response.status, "DRIVE_HTTP");
  }
  return response;
}

// ---------------------------------------------------------------------------
// Pastas e arquivos
// ---------------------------------------------------------------------------

export async function ensureFolder(token, name, parentId = "", opts = {}) {
  const base = baseOf(opts);
  const folderName = String(name || "Panda Audio").trim() || "Panda Audio";
  const clauses = [
    `mimeType='${FOLDER_MIME}'`,
    "trashed=false",
    `name='${escapeDriveQuery(folderName)}'`,
  ];
  if (parentId) clauses.push(`'${escapeDriveQuery(parentId)}' in parents`);
  else clauses.push("'root' in parents");

  const q = clauses.join(" and ");
  const listUrl = `${base}/drive/v3/files?q=${encodeURIComponent(q)}&fields=${encodeURIComponent("files(id,name)")}&pageSize=10&supportsAllDrives=true&includeItemsFromAllDrives=true`;
  const listRes = await driveFetch(token, listUrl, { method: "GET" }, opts);
  const listData = await readJson(listRes);
  const existing = (listData.files || [])[0];
  if (existing) return { id: existing.id, name: existing.name };

  const createRes = await driveFetch(
    token,
    `${base}/drive/v3/files?fields=${encodeURIComponent("id,name")}&supportsAllDrives=true`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=UTF-8" },
      body: JSON.stringify({
        name: folderName,
        mimeType: FOLDER_MIME,
        parents: [parentId || "root"],
      }),
    },
    opts
  );
  const created = await readJson(createRes);
  if (!created.id) throw new DriveError("O Google Drive não retornou o ID da pasta criada.");
  return { id: created.id, name: created.name || folderName };
}

export async function getFile(token, id, opts = {}) {
  const base = baseOf(opts);
  const url = `${base}/drive/v3/files/${encodeURIComponent(id)}?fields=${encodeURIComponent("id,name,mimeType,size,webViewLink,trashed")}&supportsAllDrives=true`;
  try {
    const res = await driveFetch(token, url, { method: "GET" }, opts);
    return await readJson(res);
  } catch (error) {
    if (error instanceof DriveError && error.status === 404) return null;
    throw error;
  }
}

export async function listFolders(token, opts = {}) {
  const base = baseOf(opts);
  const folders = [];
  let pageToken = "";
  for (let page = 0; page < 10; page += 1) {
    const params = new URLSearchParams({
      q: `mimeType='${FOLDER_MIME}' and trashed=false`,
      fields: "files(id,name,parents),nextPageToken",
      pageSize: "1000",
      orderBy: "name",
      supportsAllDrives: "true",
      includeItemsFromAllDrives: "true",
    });
    if (pageToken) params.set("pageToken", pageToken);
    const res = await driveFetch(token, `${base}/drive/v3/files?${params.toString()}`, { method: "GET" }, opts);
    const data = await readJson(res);
    for (const folder of data.files || []) folders.push(folder);
    pageToken = data.nextPageToken || "";
    if (!pageToken) break;
  }
  return folders;
}

export async function findFile(token, name, folderId, opts = {}) {
  const base = baseOf(opts);
  const q = `name='${escapeDriveQuery(name)}' and '${escapeDriveQuery(folderId)}' in parents and trashed=false`;
  const params = new URLSearchParams({
    q,
    fields: "files(id,name,size,webViewLink)",
    pageSize: "10",
    supportsAllDrives: "true",
    includeItemsFromAllDrives: "true",
  });
  const res = await driveFetch(token, `${base}/drive/v3/files?${params.toString()}`, { method: "GET" }, opts);
  const data = await readJson(res);
  return (data.files || [])[0] || null;
}

export async function uniqueName(token, baseName, ext, folderId, opts = {}) {
  for (let i = 1; i <= 999; i += 1) {
    const candidate = `${baseName}${i > 1 ? ` (${i})` : ""}${ext}`;
    // eslint-disable-next-line no-await-in-loop
    const found = await findFile(token, candidate, folderId, opts);
    if (!found) return candidate;
  }
  return `${baseName} (${Date.now()})${ext}`;
}

export async function getAbout(token, opts = {}) {
  const base = baseOf(opts);
  const url = `${base}/drive/v3/about?fields=${encodeURIComponent("user(displayName,emailAddress),storageQuota(limit,usage)")}`;
  const res = await driveFetch(token, url, { method: "GET" }, opts);
  return readJson(res);
}

// ---------------------------------------------------------------------------
// Upload resumable (arquivo grande em pedaços de 8 MB)
// ---------------------------------------------------------------------------

export async function createUploadSession(token, { name, folderId, mimeType = "audio/mp4", size = 0 }, opts = {}) {
  const base = baseOf(opts);
  const headers = {
    "Content-Type": "application/json; charset=UTF-8",
    "X-Upload-Content-Type": mimeType,
  };
  if (size) headers["X-Upload-Content-Length"] = String(size);

  const url = `${base}/upload/drive/v3/files?uploadType=resumable&fields=${encodeURIComponent("id,name,size,webViewLink")}&supportsAllDrives=true`;
  const res = await driveFetch(
    token,
    url,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        name,
        parents: [folderId],
        mimeType,
      }),
    },
    opts
  );
  const location = res.headers.get("Location") || res.headers.get("location");
  if (!location) throw new DriveError("O Google Drive não retornou o endereço da sessão de upload.");
  return location;
}

function parseRangeEnd(value) {
  const m = /bytes=\d+-(\d+)/i.exec(value || "");
  return m ? Number(m[1]) : -1;
}

export async function queryUploadSession(token, sessionUrl, total, opts = {}) {
  let res;
  try {
    res = await fetch(sessionUrl, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Range": `bytes */${total}`,
      },
      signal: opts.signal,
    });
  } catch (error) {
    if (isAbortError(error)) throw error;
    throw new DriveError("Não consegui consultar o upload no Google Drive.", 0, "NETWORK");
  }

  if (res.status === 308) {
    const end = parseRangeEnd(res.headers.get("Range"));
    return { done: false, offset: end >= 0 ? end + 1 : 0 };
  }
  if (res.status === 200 || res.status === 201) {
    return { done: true, file: await readJson(res) };
  }
  if (res.status === 401) throw new DriveAuthError();
  if (res.status === 404 || res.status === 410) throw new SessionExpiredError();
  const data = await readJson(res);
  throw new DriveError(driveMessage(data, `O Google Drive respondeu HTTP ${res.status}.`), res.status, "DRIVE_HTTP");
}

export async function putChunk(token, sessionUrl, data, start, total, mimeType, opts = {}) {
  const headers = {
    Authorization: `Bearer ${token}`,
    "Content-Type": mimeType,
    "Content-Range": `bytes ${start}-${start + data.byteLength - 1}/${total}`,
  };

  let res;
  try {
    res = await fetch(sessionUrl, {
      method: "PUT",
      headers,
      body: data,
      signal: opts.signal,
    });
  } catch (error) {
    if (isAbortError(error)) throw error;
    throw new DriveError("A conexão com o Google Drive caiu durante o envio.", 0, "NETWORK");
  }

  if (res.status === 308) {
    const end = parseRangeEnd(res.headers.get("Range"));
    return { done: false, offset: end >= 0 ? end + 1 : start + data.byteLength };
  }
  if (res.status === 200 || res.status === 201) {
    return { done: true, file: await readJson(res) };
  }
  if (res.status === 401) throw new DriveAuthError();
  if (res.status === 404 || res.status === 410) throw new SessionExpiredError();
  const json = await readJson(res);
  throw new DriveError(driveMessage(json, `O Google Drive respondeu HTTP ${res.status}.`), res.status, "DRIVE_HTTP");
}

/**
 * Envia um File/Blob para o Drive em pedaços, com retomada.
 * resume: { sessionUrl, offset } (opcional)
 * getToken: função async que devolve um token novo quando o atual expira.
 * onCheckpoint: chamado após cada pedaço com { sessionUrl, offset }.
 */
export async function uploadFile({
  token,
  file,
  name,
  folderId,
  mimeType = "audio/mp4",
  onProgress,
  onCheckpoint,
  signal,
  resume = {},
  getToken,
  opts = {},
}) {
  const total = file.size;
  if (!total) throw new DriveError("O arquivo está vazio; não há o que enviar.");

  let currentToken = token;
  let sessionUrl = resume && resume.sessionUrl ? resume.sessionUrl : "";
  let offset = Math.max(0, Number(resume && resume.offset) || 0);
  let needNewSession = !sessionUrl;

  async function renewToken() {
    if (typeof getToken !== "function") throw new DriveAuthError();
    const next = await getToken();
    if (!next) throw new DriveAuthError();
    currentToken = next;
  }

  async function newSession() {
    sessionUrl = await createUploadSession(currentToken, { name, folderId, mimeType, size: total }, opts);
    offset = 0;
    needNewSession = false;
    if (onCheckpoint) await onCheckpoint({ sessionUrl, offset: 0 });
  }

  async function newSessionSafe() {
    try {
      await newSession();
    } catch (error) {
      if (error instanceof DriveAuthError) {
        await renewToken();
        await newSession();
      } else {
        throw error;
      }
    }
  }

  if (sessionUrl) {
    try {
      const state = await queryUploadSession(currentToken, sessionUrl, total, opts);
      if (state.done) {
        if (onProgress) onProgress(total, total);
        return state.file;
      }
      offset = state.offset || 0;
    } catch (error) {
      if (error instanceof DriveAuthError) {
        await renewToken();
        try {
          const state = await queryUploadSession(currentToken, sessionUrl, total, opts);
          if (state.done) {
            if (onProgress) onProgress(total, total);
            return state.file;
          }
          offset = state.offset || 0;
        } catch (inner) {
          if (inner instanceof SessionExpiredError) {
            sessionUrl = "";
            offset = 0;
            needNewSession = true;
          } else {
            throw inner;
          }
        }
      } else if (error instanceof SessionExpiredError) {
        sessionUrl = "";
        offset = 0;
        needNewSession = true;
      } else {
        throw error;
      }
    }
  }

  if (needNewSession) {
    await newSessionSafe();
  }

  if (onProgress) onProgress(offset, total);

  while (offset < total) {
    checkAbort(signal);
    const end = Math.min(offset + CHUNK_SIZE, total);
    const buffer = await file.slice(offset, end).arrayBuffer();
    const data = new Uint8Array(buffer);
    let result;

    try {
      result = await putChunk(currentToken, sessionUrl, data, offset, total, mimeType, opts);
    } catch (error) {
      if (isAbortError(error)) throw error;

      if (error instanceof DriveAuthError) {
        await renewToken();
        result = await putChunk(currentToken, sessionUrl, data, offset, total, mimeType, opts);
      } else if (error instanceof SessionExpiredError) {
        // A sessão expirou de vez: recomeça o upload do zero.
        await newSessionSafe();
        continue;
      } else if (error instanceof DriveError && (error.code === "NETWORK" || error.status >= 500)) {
        // Depois de uma falha, pergunta ao Drive quanto ele já recebeu antes de reenviar.
        await sleep(800);
        let state;
        try {
          state = await queryUploadSession(currentToken, sessionUrl, total, opts);
        } catch (inner) {
          if (inner instanceof DriveAuthError) {
            await renewToken();
            state = await queryUploadSession(currentToken, sessionUrl, total, opts);
          } else if (inner instanceof SessionExpiredError) {
            await newSessionSafe();
            continue;
          } else {
            throw inner;
          }
        }
        if (state.done) {
          if (onProgress) onProgress(total, total);
          return state.file;
        }
        offset = state.offset || 0;
        if (onCheckpoint) await onCheckpoint({ sessionUrl, offset });
        continue;
      } else {
        throw error;
      }
    }

    if (result.done) {
      if (onProgress) onProgress(total, total);
      if (onCheckpoint) await onCheckpoint({ sessionUrl, offset: total, done: true });
      return result.file;
    }

    offset = result.offset;
    if (onProgress) onProgress(offset, total);
    if (onCheckpoint) await onCheckpoint({ sessionUrl, offset });
  }

  // Se o último pedaço terminou exatamente no fim mas o Drive ainda não confirmou,
  // consulta a sessão para pegar os metadados finais.
  const finalState = await queryUploadSession(currentToken, sessionUrl, total, opts);
  if (finalState.done) {
    if (onProgress) onProgress(total, total);
    return finalState.file;
  }
  throw new DriveError("O upload terminou, mas o Google Drive não confirmou o arquivo.", 0, "UPLOAD_UNCONFIRMED");
}
