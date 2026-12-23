// Service worker da extensão: captura o audio.m3u8 por aba, gerencia a fila,
// conversa com o documento offscreen, atualiza badge/notificações e resolve o
// destino (pasta local escolhida ou pasta do Google Drive).

import {
  getSettings,
  saveSettings,
  getJobs,
  saveJobs,
  addJob,
  updateJob,
  removeJob as removeJobFromStore,
  getJob,
  getHistory,
  addHistory,
  clearHistory,
  getCaptures,
  clearCaptures,
  clearDriveAuth,
  captureKey,
} from "./lib/store.js";
import { getAccessToken, refreshAccessToken, getRedirectUri, getDriveStatus, OAuthError } from "./lib/oauth.js";
import { ensureFolder, getFile, listFolders, DriveError } from "./lib/drive.js";
import { clearLocalDir } from "./lib/idb.js";
import {
  formatBytes,
  sanitizeName,
  isHttpUrl,
  isVideoPlaylist,
  errorMessage,
  cleanTitle,
  audioQuality,
  recordingInfo,
} from "./lib/util.js";
import { isMasterPlaylist, parseMaster } from "./lib/hls.js";
import {
  fetchPandaMetadata,
  canResolveMetadata,
  PANDA_OEMBED_URL,
  METADATA_TTL_MS,
} from "./lib/metadata.js";

const MAX_CAPTURES = 12;
const OFFSCREEN_URL = "offscreen.html";
const META_CACHE_PREFIX = "recordingMeta:";
const META_FAILURE_TTL_MS = 60 * 1000;

// Metadados em memória do service worker: evita consultas repetidas enquanto
// uma busca está em andamento ou acabou de falhar (rede fora, por exemplo).
const metaInFlight = new Map();
const metaFailedAt = new Map();

// ---------------------------------------------------------------------------
// Captura de playlists .m3u8 (somente leitura; não altera nem bloqueia nada)
// ---------------------------------------------------------------------------

function isM3u8(url) {
  try {
    return /\.m3u8$/i.test(new URL(url).pathname);
  } catch (e) {
    return false;
  }
}

function classify(url) {
  if (/(^|\/)audio[^/]*\.m3u8(\?|$)/i.test(url)) return "audio";
  if (/(^|\/)video[^/]*\.m3u8(\?|$)/i.test(url)) return "video";
  return "master";
}

// As gravações em chrome.storage.session são serializadas: várias playlists da
// mesma página chegam quase juntas (master, audio e video) e, sem a fila, uma
// escrita poderia apagar a outra.
let captureOps = Promise.resolve();

function enqueueCapture(task) {
  captureOps = captureOps.then(task, task).catch(() => {});
  return captureOps;
}

// Lê a duração (em segundos) direto das playlists, sem baixar o áudio: a
// playlist mestre da Panda traz "duration:1733" no comentário; a de mídia soma
// os #EXTINF. É só um apoio visual para distinguir gravações com o mesmo título.
function playlistDuration(text) {
  const value = String(text || "");
  const meta = value.match(/(?:^|[,\s|])duration:(\d+(?:\.\d+)?)/i);
  if (meta) {
    const seconds = Number(meta[1]);
    if (Number.isFinite(seconds) && seconds > 0) return seconds;
  }
  let total = 0;
  for (const match of value.matchAll(/^#EXTINF:([\d.]+)/gm)) {
    const seconds = Number(match[1]);
    if (Number.isFinite(seconds) && seconds > 0) total += seconds;
  }
  return total;
}

async function fetchPlaylistText(url, signal) {
  const res = await fetch(url, {
    method: "GET",
    headers: { Accept: "application/vnd.apple.mpegurl, application/x-mpegURL, */*" },
    signal,
    cache: "no-store",
  });
  if (!res.ok) return "";
  return res.text();
}

async function fetchPlaylistDuration(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const text = await fetchPlaylistText(url, controller.signal);
    if (!text) return 0;
    let seconds = playlistDuration(text);
    if (!seconds && isMasterPlaylist(text)) {
      let audioUrl = "";
      try {
        audioUrl = parseMaster(text, url);
      } catch (e) {
        audioUrl = "";
      }
      if (audioUrl && audioUrl !== url) {
        const media = await fetchPlaylistText(audioUrl, controller.signal);
        seconds = playlistDuration(media);
      }
    }
    return Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds) : 0;
  } catch (e) {
    return 0;
  } finally {
    clearTimeout(timer);
  }
}

async function enrichCaptureDuration(tabId, url) {
  const duration = await fetchPlaylistDuration(url);
  if (!duration) return;
  await enqueueCapture(async () => {
    const key = captureKey(tabId);
    const data = await chrome.storage.session.get(key);
    const list = (data[key] && data[key].captures) || [];
    let changed = false;
    const next = list.map((item) => {
      if (item.url !== url || item.duration === duration) return item;
      changed = true;
      return { ...item, duration };
    });
    if (changed) await chrome.storage.session.set({ [key]: { captures: next } });
  });
}

function metadataOptions(settings) {
  const debugBase = String((settings && settings.debugOembedBase) || "").trim();
  if (debugBase) return { base: debugBase, allowAnyHost: true };
  return { base: PANDA_OEMBED_URL, allowAnyHost: false };
}

async function readMetadataCache(key) {
  if (!key) return null;
  try {
    const storageKey = META_CACHE_PREFIX + key;
    const data = await chrome.storage.local.get(storageKey);
    const entry = data[storageKey];
    if (!entry || !entry.title || !entry.fetchedAt) return null;
    if (Date.now() - Number(entry.fetchedAt) > METADATA_TTL_MS) return null;
    return {
      title: cleanTitle(entry.title),
      thumbnail: isHttpUrl(entry.thumbnail) ? entry.thumbnail : "",
      duration: Number(entry.duration) || 0,
      author: cleanTitle(entry.author || ""),
    };
  } catch (e) {
    return null;
  }
}

async function writeMetadataCache(key, meta) {
  if (!key || !meta || !meta.title) return;
  try {
    await chrome.storage.local.set({
      [META_CACHE_PREFIX + key]: {
        title: meta.title,
        thumbnail: meta.thumbnail || "",
        duration: Number(meta.duration) || 0,
        author: meta.author || "",
        fetchedAt: Date.now(),
      },
    });
  } catch (e) {
    // Cache é só conveniência; se falhar, a UI continua funcionando.
  }
}

async function applyMetadataToTab(tabId, key, meta) {
  if (tabId === undefined || tabId === null || !key || !meta) return;
  await enqueueCapture(async () => {
    const storageKey = captureKey(tabId);
    const data = await chrome.storage.session.get(storageKey);
    const list = (data[storageKey] && data[storageKey].captures) || [];
    let changed = false;
    const next = list.map((item) => {
      if (recordingInfo(item.url).key !== key) return item;
      const patch = {};
      if (meta.title && item.title !== meta.title) patch.title = meta.title;
      if (meta.thumbnail && item.thumbnail !== meta.thumbnail) patch.thumbnail = meta.thumbnail;
      if (meta.duration && Number(item.duration) !== meta.duration) patch.duration = meta.duration;
      if (meta.author && item.author !== meta.author) patch.author = meta.author;
      if (item.metaSource !== "panda") patch.metaSource = "panda";
      if (!Object.keys(patch).length) return item;
      changed = true;
      return { ...item, ...patch };
    });
    if (changed) await chrome.storage.session.set({ [storageKey]: { captures: next } });
  });
}

// Busca (ou lê do cache) os metadados oficiais de uma gravação e aplica em
// todas as capturas daquela gravação na aba (áudio e playlist mestre). Nunca
// lança erro para não atrapalhar a captura nem o download.
async function ensureMetadata(tabId, url, settings) {
  const key = recordingInfo(url).key;
  if (!key || tabId === undefined || tabId === null) return null;
  const activeSettings = settings || (await getSettings());
  const options = metadataOptions(activeSettings);
  if (!canResolveMetadata(url, options)) return null;

  const failedAt = metaFailedAt.get(key) || 0;
  if (failedAt && Date.now() - failedAt < META_FAILURE_TTL_MS) return null;

  let task = metaInFlight.get(key);
  if (!task) {
    task = (async () => {
      const cached = await readMetadataCache(key);
      if (cached) return cached;
      const meta = await fetchPandaMetadata(url, {
        base: options.base,
        allowAnyHost: options.allowAnyHost,
      });
      if (meta) {
        metaFailedAt.delete(key);
        await writeMetadataCache(key, meta);
      } else {
        metaFailedAt.set(key, Date.now());
      }
      return meta;
    })()
      .catch(() => {
        metaFailedAt.set(key, Date.now());
        return null;
      })
      .finally(() => {
        if (metaInFlight.get(key) === task) metaInFlight.delete(key);
      });
    metaInFlight.set(key, task);
  }

  const meta = await task;
  if (meta) await applyMetadataToTab(tabId, key, meta);
  return meta;
}

async function addCapture(tabId, url, kind) {
  const key = captureKey(tabId);
  let capture = null;
  try {
    const data = await chrome.storage.session.get(key);
    const list = (data[key] && data[key].captures) || [];
    let title = "";
    try {
      const tab = await chrome.tabs.get(tabId);
      title = cleanTitle(tab && tab.title);
    } catch (e) {
      // Aba fechou ou não está acessível: guarda a captura sem título.
    }
    const previous = list.find((item) => item.url === url);
    const filtered = list.filter((item) => item.url !== url);
    capture = { url, kind, ts: Date.now(), title, pageTitle: title, quality: audioQuality(url) };
    if (previous) {
      if (Number(previous.duration) > 0) capture.duration = Number(previous.duration);
      if (previous.metaSource === "panda" && previous.title) {
        capture.title = previous.title;
        capture.metaSource = "panda";
        if (previous.thumbnail) capture.thumbnail = previous.thumbnail;
        if (previous.author) capture.author = previous.author;
      }
      if (previous.pageTitle) capture.pageTitle = previous.pageTitle;
    }
    filtered.unshift(capture);
    if (filtered.length > MAX_CAPTURES) filtered.length = MAX_CAPTURES;
    await chrome.storage.session.set({ [key]: { captures: filtered } });
  } catch (e) {
    // A aba pode ter fechado no meio; ignora.
    return;
  }

  if (capture.metaSource === "panda") return;
  // Tenta primeiro os metadados oficiais (título, capa e duração). Se não
  // houver, mantém a duração lida direto da playlist como apoio.
  ensureMetadata(tabId, url)
    .then((meta) => {
      if (!meta && !capture.duration) return enrichCaptureDuration(tabId, url);
      return null;
    })
    .catch(() => {});
}

chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    if (details.tabId < 0) return;

    // Navegou para outra página: começa a lista da aba do zero.
    if (details.type === "main_frame") {
      enqueueCapture(() => clearCaptures(details.tabId));
      return;
    }

    if (!isM3u8(details.url)) return;
    const kind = classify(details.url);
    if (kind === "video") return; // só interessa áudio (ou playlist mestre)
    enqueueCapture(() => addCapture(details.tabId, details.url, kind));
  },
  { urls: ["<all_urls>"] }
);

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url) enqueueCapture(() => clearCaptures(tabId));
});

chrome.tabs.onRemoved.addListener((tabId) => {
  enqueueCapture(() => clearCaptures(tabId));
});

// ---------------------------------------------------------------------------
// Offscreen document (download em segundo plano)
// ---------------------------------------------------------------------------

let creatingOffscreen = null;

async function hasOffscreen() {
  try {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ["OFFSCREEN_DOCUMENT"],
      documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)],
    });
    return contexts.length > 0;
  } catch (e) {
    return false;
  }
}

async function ensureOffscreen() {
  if (await hasOffscreen()) return;
  if (creatingOffscreen) {
    await creatingOffscreen;
    return;
  }
  creatingOffscreen = chrome.offscreen
    .createDocument({
      url: OFFSCREEN_URL,
      reasons: ["BLOBS"],
      justification:
        "Baixar o áudio em segundo plano, gravar na pasta escolhida e enviar ao Google Drive.",
    })
    .catch((error) => {
      if (!/single offscreen|already exists|only one/i.test(String(error && error.message))) throw error;
    })
    .finally(() => {
      creatingOffscreen = null;
    });
  await creatingOffscreen;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function sendToOffscreen(message, attempts = 6) {
  let lastError;
  for (let i = 0; i < attempts; i += 1) {
    try {
      return await chrome.runtime.sendMessage(message);
    } catch (error) {
      lastError = error;
      await sleep(150);
    }
  }
  throw lastError || new Error("O documento de download não respondeu.");
}

// ---------------------------------------------------------------------------
// Fila e recuperação após o service worker acordar
// ---------------------------------------------------------------------------

let activeJobId = null;
let recovering = null;
let processing = false;

async function recover() {
  if (recovering) return recovering;
  recovering = (async () => {
    if (activeJobId) return;
    const jobs = await getJobs();
    const running = jobs.filter((j) => j.status === "running");
    if (!running.length) return;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (!(await hasOffscreen())) break;
      try {
        const status = await chrome.runtime.sendMessage({ target: "offscreen", type: "get-status" });
        if (status && status.activeJobId) {
          activeJobId = status.activeJobId;
          const job = jobs.find((j) => j.id === activeJobId);
          if (job && job.status !== "running") await updateJob(activeJobId, { status: "running" });
          await updateBadge();
          return;
        }
        break;
      } catch (error) {
        await sleep(200);
      }
    }

    // Nenhum offscreen ativo: jobs "running" órfãos voltam para a fila (com a retomada).
    for (const job of running) {
      await updateJob(job.id, {
        status: "queued",
        progress: { phase: "queued", percent: (job.progress && job.progress.percent) || 0, message: "Retomando..." },
      });
    }
  })();
  try {
    await recovering;
  } finally {
    recovering = null;
  }
}

async function processQueue() {
  if (processing) return;
  processing = true;
  try {
    await recover();
    while (!activeJobId) {
      const jobs = await getJobs();
      const next = jobs
        .filter((j) => j.status === "queued")
        .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))[0];
      if (!next) break;

      activeJobId = next.id;
      await updateJob(next.id, {
        status: "running",
        startedAt: Date.now(),
        error: null,
        progress: { phase: "starting", percent: 0, message: "Preparando..." },
      });

      await ensureOffscreen();
      const settings = await getSettings();
      let response;
      try {
        response = await sendToOffscreen({
          target: "offscreen",
          type: "start-job",
          job: { ...next, status: "running" },
          options: {
            organizeByMonth: !!settings.organizeByMonth,
            driveBase: settings.debugDriveBase || "",
          },
        });
      } catch (error) {
        response = { ok: false, error: errorMessage(error) };
      }

      if (response && response.ok) break;

      if (response && response.busy && response.activeJobId) {
        // Já existe um download rodando (service worker acordou no meio): adota.
        activeJobId = response.activeJobId;
        await updateJob(next.id, { status: "queued" });
        break;
      }

      activeJobId = null;
      const message = (response && response.error) || "Não consegui iniciar o download.";
      await updateJob(next.id, {
        status: "error",
        error: message,
        code: (response && response.code) || "START_ERROR",
        progress: { phase: "error", percent: 0, message },
      });
      await notifyError(next, message, settings);
      // Continua o loop para tentar o próximo da fila.
    }
    await updateBadge();
  } finally {
    processing = false;
  }
}

function kickQueue() {
  setTimeout(() => {
    processQueue().catch((error) => console.error("Panda Audio: fila", error));
  }, 50);
}

// ---------------------------------------------------------------------------
// Badge e notificações
// ---------------------------------------------------------------------------

async function updateBadge() {
  try {
    const jobs = await getJobs();
    const active = jobs.find((j) => j.status === "running");
    const queued = jobs.filter((j) => j.status === "queued").length;
    let text = "";
    let color = "#7C3AED";
    let title = "Baixar Áudio Panda";

    if (active) {
      const p = active.progress || {};
      if (p.phase === "download" || p.phase === "upload" || p.phase === "save") {
        const pct = Math.round(Number(p.percent) || 0);
        text = String(Math.max(0, Math.min(100, pct)));
        title = `Baixar Áudio Panda — ${pct}%`;
      } else if (p.phase === "verify") {
        text = "…";
        title = "Baixar Áudio Panda — verificando";
      } else {
        text = "↓";
        title = "Baixar Áudio Panda — preparando";
      }
      color = p.phase === "upload" ? "#2563EB" : "#7C3AED";
    } else if (queued > 0) {
      text = String(Math.min(queued, 99));
      title = `Baixar Áudio Panda — ${queued} na fila`;
      color = "#F59E0B";
    }

    await chrome.action.setBadgeBackgroundColor({ color });
    await chrome.action.setBadgeText({ text });
    await chrome.action.setTitle({ title });
  } catch (e) {
    // Badge é cosmético; não deixa o download falhar por causa disso.
  }
}

async function notifyDone(job, result, settings) {
  if (!settings.notifications) return;
  try {
    const id = `done-${job.id}`;
    const where = job.destination === "drive" ? "Google Drive" : "Computador";
    const options = {
      type: "basic",
      iconUrl: "icons/icon128.png",
      title: "Áudio pronto 🎧",
      message: `${result.name} • ${formatBytes(result.size)} • ${where}`,
      priority: 1,
    };
    if (job.destination === "drive" && result.webViewLink) {
      options.buttons = [{ title: "Abrir no Drive" }];
    }
    await chrome.notifications.create(id, options);
  } catch (e) {
    // Sem permissão ou notificações desligadas no sistema: ignora.
  }
}

async function notifyError(job, message, settings) {
  if (!settings.notifications) return;
  try {
    await chrome.notifications.create(`error-${job.id}`, {
      type: "basic",
      iconUrl: "icons/icon128.png",
      title: "Não consegui baixar 😕",
      message: `${job.name || "Aula"}: ${message}`,
      priority: 0,
    });
  } catch (e) {
    // ignora
  }
}

chrome.notifications.onButtonClicked.addListener(async (notificationId, buttonIndex) => {
  if (!notificationId.startsWith("done-") || buttonIndex !== 0) return;
  const jobId = notificationId.slice("done-".length);
  const job = await getJob(jobId);
  if (job && job.result && job.result.webViewLink) {
    chrome.tabs.create({ url: job.result.webViewLink });
  }
  chrome.notifications.clear(notificationId);
});

chrome.notifications.onClicked.addListener(async (notificationId) => {
  if (notificationId.startsWith("done-")) {
    const jobId = notificationId.slice("done-".length);
    const job = await getJob(jobId);
    if (job && job.result && job.result.webViewLink) {
      chrome.tabs.create({ url: job.result.webViewLink });
    } else {
      chrome.runtime.openOptionsPage();
    }
  }
  chrome.notifications.clear(notificationId);
});

// ---------------------------------------------------------------------------
// Mensagens do offscreen
// ---------------------------------------------------------------------------

async function onProgress(msg) {
  const { jobId, progress } = msg;
  if (!jobId || !progress) return;
  if (!activeJobId) activeJobId = jobId;
  const job = await getJob(jobId);
  if (!job) return;
  await updateJob(jobId, { progress, status: "running" });
  await updateBadge();
}

async function onCheckpoint(msg) {
  const { jobId, resume } = msg;
  if (!jobId || !resume) return;
  const job = await getJob(jobId);
  if (!job) return;
  const merged = { ...(job.resume || {}), ...resume };
  if (resume.drive) merged.drive = { ...((job.resume && job.resume.drive) || {}), ...resume.drive };
  if (resume.download) merged.download = { ...((job.resume && job.resume.download) || {}), ...resume.download };
  await updateJob(jobId, { resume: merged });
}

async function onLog(msg) {
  const { jobId, line } = msg;
  if (!jobId || !line) return;
  const job = await getJob(jobId);
  if (!job) return;
  const log = Array.isArray(job.log) ? job.log.slice(-29) : [];
  log.push({ ts: Date.now(), line: String(line).slice(0, 300) });
  await updateJob(jobId, { log });
}

async function onDone(msg) {
  const { jobId, result } = msg;
  const job = await getJob(jobId);
  const settings = await getSettings();
  if (job) {
    await updateJob(jobId, {
      status: "done",
      result,
      error: null,
      finishedAt: Date.now(),
      progress: { phase: "done", percent: 100, message: "Pronto!" },
    });
    await addHistory({
      jobId,
      name: result.name,
      size: result.size,
      destination: job.destination,
      folder: result.folder || "",
      driveFileId: result.driveFileId || "",
      webViewLink: result.webViewLink || "",
      duration: result.duration || 0,
      elapsed: result.elapsed || 0,
      mime: result.mime || "",
      url: job.url,
      sourceName: job.name,
      sourceTitle: job.sourceTitle || "",
      quality: job.quality || "",
    });
    await notifyDone(job, result, settings);
  }
  if (activeJobId === jobId) activeJobId = null;
  await updateBadge();
  kickQueue();
}

async function onError(msg) {
  const { jobId, error, code } = msg;
  const job = await getJob(jobId);
  const settings = await getSettings();
  if (job) {
    const patch = {
      status: code === "CANCELED" ? "canceled" : "error",
      error: error || "Erro desconhecido.",
      code: code || "ERROR",
      finishedAt: Date.now(),
      progress: {
        phase: code === "CANCELED" ? "canceled" : "error",
        percent: (job.progress && job.progress.percent) || 0,
        message: error || "",
      },
    };
    if (code === "CANCELED") {
      // Cancelar descarta o temporário; tentar de novo começa do zero.
      patch.resume = { ...(job.resume || {}), download: {} };
    }
    await updateJob(jobId, patch);
    if (code !== "CANCELED") await notifyError(job, error || "Erro desconhecido.", settings);
  }
  if (activeJobId === jobId) activeJobId = null;
  await updateBadge();
  kickQueue();
}

// ---------------------------------------------------------------------------
// Ações pedidas pelo popup/opções
// ---------------------------------------------------------------------------

function asError(error) {
  return {
    ok: false,
    error: errorMessage(error),
    code: (error && error.code) || "ERROR",
  };
}

async function resolveDriveFolder(settings) {
  const token = await getAccessToken();
  const base = settings.debugDriveBase || undefined;
  let folder = null;

  if (settings.drive.folderId) {
    try {
      const existing = await getFile(token, settings.drive.folderId, { base });
      if (existing && !existing.trashed && existing.mimeType === "application/vnd.google-apps.folder") {
        folder = { id: existing.id, name: existing.name };
      }
    } catch (error) {
      if (error instanceof OAuthError || (error && error.code === "AUTH_REQUIRED")) throw error;
      // Se a pasta não existe mais, recria a padrão abaixo.
    }
  }

  if (!folder) {
    const wanted = settings.drive.folderName || "Panda Audio";
    folder = await ensureFolder(token, wanted, "", { base });
    await saveSettings({ drive: { folderId: folder.id, folderName: folder.name } });
  }
  return folder;
}

async function configureDriveFolder(payload = {}) {
  const settings = await getSettings();
  const base = settings.debugDriveBase || undefined;
  const token = await getAccessToken();
  let folder = null;

  if (payload.id) {
    const existing = await getFile(token, payload.id, { base });
    if (!existing || existing.trashed) {
      throw new DriveError("Essa pasta não existe mais no Google Drive (ou a conta conectada não tem acesso a ela).", 404, "FOLDER_NOT_FOUND");
    }
    if (existing.mimeType && existing.mimeType !== "application/vnd.google-apps.folder") {
      throw new DriveError("O item escolhido não é uma pasta do Google Drive.", 0, "NOT_FOLDER");
    }
    folder = { id: existing.id, name: existing.name };
  } else {
    const wanted = String(payload.name || settings.drive.folderName || "Panda Audio").trim() || "Panda Audio";
    if (settings.drive.folderId && settings.drive.folderName === wanted) {
      try {
        const existing = await getFile(token, settings.drive.folderId, { base });
        if (existing && !existing.trashed && existing.mimeType === "application/vnd.google-apps.folder") {
          folder = { id: existing.id, name: existing.name };
        }
      } catch (error) {
        if (error instanceof OAuthError) throw error;
      }
    }
    if (!folder) folder = await ensureFolder(token, wanted, "", { base });
  }

  await saveSettings({ drive: { folderId: folder.id, folderName: folder.name } });
  return { ok: true, folder };
}

async function driveFolders() {
  const settings = await getSettings();
  const base = settings.debugDriveBase || undefined;
  const token = await getAccessToken();
  const folders = await listFolders(token, { base });
  return {
    ok: true,
    folders: folders.map((f) => ({ id: f.id, name: f.name })),
  };
}

async function startJob(payload) {
  await recover();
  const settings = await getSettings();
  const url = String(payload.url || "").trim();
  const destination = payload.destination === "drive" ? "drive" : "local";

  if (!isHttpUrl(url)) return { ok: false, code: "BAD_URL", error: "A URL do áudio precisa começar com https://." };
  if (isVideoPlaylist(url)) {
    return { ok: false, code: "VIDEO_PLAYLIST", error: "Essa é a playlist de vídeo. Capture o audio.m3u8." };
  }

  const name = sanitizeName(payload.name || "Aula");
  const tabId = payload.tabId || null;
  let sourceTitle = cleanTitle(payload.sourceTitle || "");
  if (!sourceTitle && tabId) {
    try {
      const tab = await chrome.tabs.get(tabId);
      sourceTitle = cleanTitle(tab && tab.title);
    } catch (e) {
      // sem título da aba: segue só com o nome do arquivo
    }
  }
  const quality = String(payload.quality || "").trim().slice(0, 16) || audioQuality(url);
  const jobData = {
    url,
    name,
    destination,
    tabId,
    pageUrl: payload.pageUrl || "",
    sourceTitle,
    quality,
  };

  if (destination === "local") {
    if (!settings.localFolderName) {
      return {
        ok: false,
        code: "LOCAL_FOLDER_REQUIRED",
        error: "Escolha primeiro a pasta do computador onde o áudio será salvo.",
      };
    }
  } else {
    try {
      const folder = await resolveDriveFolder(settings);
      jobData.driveFolderId = folder.id;
      jobData.driveFolderName = folder.name;
    } catch (error) {
      return asError(error);
    }
  }

  // Evita enfileirar duas vezes exatamente a mesma coisa enquanto uma está ativa.
  const jobs = await getJobs();
  const duplicate = jobs.find(
    (j) =>
      j.url === url &&
      (j.status === "queued" || j.status === "running") &&
      j.destination === destination &&
      j.name === name
  );
  if (duplicate) return { ok: true, job: duplicate, duplicate: true };

  const job = await addJob(jobData);
  kickQueue();
  return { ok: true, job };
}

async function cancelJob(id) {
  const job = await getJob(id);
  if (!job) return { ok: false, error: "Esse download não existe mais." };
  if (job.status === "running" && activeJobId === id) {
    try {
      await sendToOffscreen({ target: "offscreen", type: "cancel-job", jobId: id }, 2);
    } catch (e) {
      // Se o offscreen já morreu, marca cancelado direto.
      activeJobId = null;
      await updateJob(id, {
        status: "canceled",
        resume: { ...(job.resume || {}), download: {} },
        progress: { phase: "canceled", percent: 0, message: "Cancelado." },
      });
      await updateBadge();
      kickQueue();
    }
    return { ok: true };
  }
  await updateJob(id, {
    status: "canceled",
    progress: { phase: "canceled", percent: (job.progress && job.progress.percent) || 0, message: "Cancelado." },
  });
  await updateBadge();
  return { ok: true };
}

async function retryJob(payload) {
  const job = await getJob(payload.id);
  if (!job) return { ok: false, error: "Esse download não existe mais." };
  if (job.status === "running") return { ok: false, error: "Esse download ainda está em andamento." };

  const patch = {
    status: "queued",
    error: null,
    code: null,
    progress: { phase: "queued", percent: 0, message: "Na fila..." },
  };
  if (payload.url && isHttpUrl(payload.url) && !isVideoPlaylist(payload.url)) {
    patch.url = String(payload.url).trim();
    patch.pageUrl = payload.pageUrl || job.pageUrl || "";
    patch.quality = audioQuality(patch.url);
  }
  await updateJob(payload.id, patch);
  kickQueue();
  return { ok: true };
}

async function removeJob(id) {
  const job = await getJob(id);
  if (!job) return { ok: true };
  if (job.status === "running" && activeJobId === id) {
    await cancelJob(id);
  }
  await removeJobFromStore(id);
  try {
    if (await hasOffscreen()) {
      await chrome.runtime.sendMessage({ target: "offscreen", type: "delete-temp", jobId: id });
    }
  } catch (e) {
    // O temporário é só limpeza; se o offscreen não estiver por aqui, ignora.
  }
  await updateBadge();
  return { ok: true };
}

async function saveSettingsFromPage(patch) {
  const current = await getSettings();
  let scopeChanged = false;
  if (patch && patch.drive && patch.drive.scope && patch.drive.scope !== current.drive.scope) {
    scopeChanged = true;
    patch = { ...patch, drive: { ...patch.drive, folderId: "" } };
    await clearDriveAuth();
  }
  const settings = await saveSettings(patch || {});
  return { ok: true, settings, scopeChanged };
}

async function getState() {
  await recover();
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const settings = await getSettings();
  const jobs = await getJobs();
  const history = await getHistory();
  const rawCaptures = tab ? await getCaptures(tab.id) : [];
  const metaOptions = metadataOptions(settings);
  const captures = [];
  for (const capture of rawCaptures) {
    const title = cleanTitle(capture.title) || "";
    const key = recordingInfo(capture.url).key;
    const hasMeta = capture.metaSource === "panda" && Boolean(title);
    const resolvable = canResolveMetadata(capture.url, metaOptions);
    const failedAt = key ? metaFailedAt.get(key) || 0 : 0;
    const failedRecently = failedAt > 0 && Date.now() - failedAt < META_FAILURE_TTL_MS;
    const metaPending = !hasMeta && resolvable && (metaInFlight.has(key) || !failedRecently);
    if (tab && !hasMeta && resolvable && !metaInFlight.has(key) && !failedRecently) {
      // Capturas antigas (ou feitas antes do service worker acordar) também
      // ganham os metadados; a próxima atualização do popup já mostra o título.
      ensureMetadata(tab.id, capture.url, settings).catch(() => {});
    }
    captures.push({
      ...capture,
      title,
      quality: capture.quality || audioQuality(capture.url),
      duration: Number(capture.duration) || 0,
      thumbnail: isHttpUrl(capture.thumbnail) ? capture.thumbnail : "",
      author: cleanTitle(capture.author || ""),
      metaPending,
    });
  }
  const drive = await getDriveStatus();

  // Se ficou algum job na fila (ex.: Chrome reaberto), garante que ele ande.
  if (!activeJobId && jobs.some((j) => j.status === "queued")) kickQueue();

  return {
    ok: true,
    tab: tab ? { id: tab.id, title: tab.title || "", url: tab.url || "" } : null,
    captures,
    settings,
    jobs: jobs.slice(0, 40),
    history: history.slice(0, 20),
    drive,
    extensionId: chrome.runtime.id,
    redirectUri: await getRedirectUri(),
    version: chrome.runtime.getManifest().version,
  };
}

async function handleMessage(msg) {
  switch (msg.type) {
    case "get-state":
      return getState();
    case "start-job":
      return startJob(msg);
    case "cancel-job":
      return cancelJob(msg.id);
    case "retry-job":
      return retryJob(msg);
    case "remove-job":
      return removeJob(msg.id);
    case "clear-finished": {
      const jobs = await getJobs();
      const keep = jobs.filter((j) => j.status === "queued" || j.status === "running");
      const removed = jobs.filter((j) => !(j.status === "queued" || j.status === "running"));
      await saveJobs(keep);
      try {
        if (removed.length && (await hasOffscreen())) {
          for (const job of removed) {
            // eslint-disable-next-line no-await-in-loop
            await chrome.runtime.sendMessage({ target: "offscreen", type: "delete-temp", jobId: job.id });
          }
        }
      } catch (e) {
        // limpeza best-effort
      }
      await updateBadge();
      return { ok: true };
    }
    case "get-history": {
      const history = await getHistory();
      return { ok: true, history };
    }
    case "clear-history":
      await clearHistory();
      return { ok: true };
    case "save-settings":
      return saveSettingsFromPage(msg.patch);
    case "forget-local-folder": {
      await clearLocalDir();
      const settings = await saveSettings({ localFolderName: "" });
      return { ok: true, settings };
    }
    case "get-settings":
      return { ok: true, settings: await getSettings() };
    case "ensure-drive-folder":
      return configureDriveFolder({ name: msg.name });
    case "set-drive-folder":
      return configureDriveFolder({ id: msg.id, name: msg.name });
    case "list-drive-folders":
      return driveFolders();
    case "get-drive-token": {
      try {
        const token = await getAccessToken();
        return { ok: true, token };
      } catch (error) {
        return asError(error);
      }
    }
    case "get-drive-status":
      return { ok: true, drive: await getDriveStatus() };
    case "open-options":
      chrome.runtime.openOptionsPage();
      return { ok: true };
    default:
      return { ok: false, error: `Ação desconhecida: ${msg.type || "?"}` };
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== "object") return false;
  if (msg.target === "offscreen") return false;

  if (msg.target === "background") {
    let promise;
    switch (msg.type) {
      case "progress": promise = onProgress(msg); break;
      case "checkpoint": promise = onCheckpoint(msg); break;
      case "log": promise = onLog(msg); break;
      case "done": promise = onDone(msg); break;
      case "error": promise = onError(msg); break;
      case "get-token":
        promise = getAccessToken()
          .then((token) => ({ ok: true, token }))
          .catch((error) => asError(error));
        break;
      case "refresh-token":
        promise = refreshAccessToken()
          .then((auth) => ({ ok: true, token: auth.accessToken }))
          .catch((error) => asError(error));
        break;
      default: promise = Promise.resolve({ ok: false });
    }
    Promise.resolve(promise)
      .then((result) => sendResponse(result || { ok: true }))
      .catch((error) => sendResponse({ ok: false, error: errorMessage(error) }));
    return true;
  }

  handleMessage(msg)
    .then(sendResponse)
    .catch((error) => sendResponse(asError(error)));
  return true;
});

// ---------------------------------------------------------------------------
// Ciclo de vida
// ---------------------------------------------------------------------------

chrome.runtime.onInstalled.addListener(async (details) => {
  try {
    await getSettings();
    if (details.reason === "install") chrome.runtime.openOptionsPage();
    await recover();
    kickQueue();
    await updateBadge();
  } catch (error) {
    console.error("Panda Audio: instalação", error);
  }
});

chrome.runtime.onStartup.addListener(async () => {
  try {
    await recover();
    kickQueue();
    await updateBadge();
  } catch (error) {
    console.error("Panda Audio: startup", error);
  }
});

// Acorda a fila caso o service worker tenha sido reiniciado com jobs pendentes.
recover()
  .then(() => {
    kickQueue();
    return updateBadge();
  })
  .catch(() => {});
