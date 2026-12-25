// Documento offscreen: faz o trabalho pesado em segundo plano.
// - Baixa a mídia HLS para um arquivo temporário no OPFS (Origin Private File System),
//   com retomada e verificação de integridade.
// - Entrega na pasta local escolhida (File System Access API + handle no IndexedDB)
//   ou envia ao Google Drive via upload resumable.
// O offscreen só tem chrome.runtime; configurações e token vêm do service worker.

import { loadMediaInfo, planDownload, downloadMedia, isAbortError } from "./lib/hls.js";
import { verifyAudioFile } from "./lib/verify.js";
import { uploadFile, uniqueName, ensureFolder, DriveError, DriveAuthError } from "./lib/drive.js";
import { loadLocalDir } from "./lib/idb.js";
import { baseName, formatBytes, monthFolder, errorMessage } from "./lib/util.js";

let active = null; // { jobId, controller }

// ---------------------------------------------------------------------------
// Comunicação com o service worker
// ---------------------------------------------------------------------------

async function notifyBackground(type, jobId, payload = {}) {
  try {
    return await chrome.runtime.sendMessage({ target: "background", type, jobId, ...payload });
  } catch (e) {
    return null;
  }
}

async function getToken(jobId, forceRefresh = false) {
  const first = await notifyBackground(forceRefresh ? "refresh-token" : "get-token", jobId, {});
  if (first && first.ok && first.token) return first.token;
  if (forceRefresh) {
    const second = await notifyBackground("get-token", jobId, {});
    if (second && second.ok && second.token) return second.token;
    throw new DriveError(
      (second && second.error) || (first && first.error) || "O acesso ao Google Drive expirou. Conecte de novo nas configurações.",
      401,
      "AUTH_REQUIRED"
    );
  }
  throw new DriveError((first && first.error) || "O Google Drive não está conectado.", 401, "AUTH_REQUIRED");
}

// ---------------------------------------------------------------------------
// Temporário no OPFS
// ---------------------------------------------------------------------------

function tempName(jobId) {
  return `panda-${jobId}.part`;
}

async function removeTemp(jobId) {
  try {
    const root = await navigator.storage.getDirectory();
    await root.removeEntry(tempName(jobId));
  } catch (e) {
    // já não existia
  }
}

class OpfsSink {
  constructor(fileName) {
    this.fileName = fileName;
    this.writer = null;
    this.written = 0;
  }

  async entry(create = true) {
    const root = await navigator.storage.getDirectory();
    return root.getFileHandle(this.fileName, { create });
  }

  async size() {
    try {
      const handle = await this.entry(false);
      const file = await handle.getFile();
      return file.size;
    } catch (e) {
      return 0;
    }
  }

  async open(offset) {
    if (this.writer) await this.close();
    const handle = await this.entry(true);
    this.writer = await handle.createWritable({ keepExistingData: true });
    await this.writer.truncate(offset);
    await this.writer.seek(offset);
    this.written = offset;
  }

  async write(chunk) {
    if (!this.writer) throw new Error("Temporário não está aberto para escrita.");
    await this.writer.write(chunk);
    this.written += chunk.byteLength;
  }

  // Confirma o que já foi escrito (o createWritable só grava no disco de verdade no close).
  async commit() {
    if (!this.writer) return;
    const position = this.written;
    await this.writer.close();
    this.writer = null;
    const handle = await this.entry(true);
    this.writer = await handle.createWritable({ keepExistingData: true });
    await this.writer.seek(position);
  }

  async close() {
    if (!this.writer) return;
    await this.writer.close();
    this.writer = null;
  }

  async getFile() {
    const handle = await this.entry(false);
    return handle.getFile();
  }
}

// ---------------------------------------------------------------------------
// Entrega local (pasta escolhida pelo usuário)
// ---------------------------------------------------------------------------

function localError(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

async function saveLocal(job, tempFile, ext, options, report) {
  const handle = await loadLocalDir();
  if (!handle) {
    throw localError(
      "Nenhuma pasta do computador foi escolhida. Abra o popup ou as configurações, clique em Escolher pasta e tente de novo (o áudio já baixado será salvo sem baixar outra vez).",
      "LOCAL_FOLDER_REQUIRED"
    );
  }

  let permission = await handle.queryPermission({ mode: "readwrite" });
  if (permission !== "granted") {
    try {
      permission = await handle.requestPermission({ mode: "readwrite" });
    } catch (e) {
      // offscreen não tem gesto do usuário; a reautorização precisa ser feita no popup/opções
    }
  }
  if (permission !== "granted") {
    throw localError(
      "O Chrome precisa que você autorize a pasta de novo. Abra o popup (ou as configurações) e clique em Reautorizar pasta; depois clique em Tentar de novo — o áudio já baixado será salvo direto, sem baixar de novo.",
      "LOCAL_PERMISSION"
    );
  }

  let directory = handle;
  let folderLabel = handle.name;
  if (options.organizeByMonth) {
    const month = monthFolder();
    directory = await handle.getDirectoryHandle(month, { create: true });
    folderLabel = `${handle.name}/${month}`;
  }

  const base = baseName(job.name);
  const existing = new Set();
  for await (const name of directory.keys()) existing.add(String(name).toLowerCase());

  let filename = `${base}${ext}`;
  for (let i = 2; existing.has(filename.toLowerCase()) && i < 1000; i += 1) {
    filename = `${base} (${i})${ext}`;
  }

  await report("save", 93, `Salvando em ${folderLabel}...`);

  const fileHandle = await directory.getFileHandle(filename, { create: true });
  const writable = await fileHandle.createWritable();
  try {
    await tempFile.stream().pipeTo(writable);
  } catch (error) {
    try { await writable.abort(); } catch (e) { /* ignora */ }
    throw localError(`Não consegui salvar o arquivo na pasta "${folderLabel}". ${errorMessage(error)}`, "LOCAL_WRITE");
  }

  return { name: filename, folder: folderLabel, size: tempFile.size };
}

// ---------------------------------------------------------------------------
// Entrega no Google Drive
// ---------------------------------------------------------------------------

async function uploadToDrive(job, tempFile, ext, options, signal, report) {
  const base = options.driveBase || undefined;
  const driveOpts = { base, signal };
  const mimeType = ext === ".ts" ? "video/mp2t" : "audio/mp4";
  let folderId = job.driveFolderId;
  let folderLabel = job.driveFolderName || "Google Drive";
  if (!folderId) {
    throw new DriveError("A pasta do Google Drive não foi definida. Abra as configurações e confirme a pasta.", 0, "NO_FOLDER");
  }

  let token = await getToken(job.id, false);
  const resumeDrive = (job.resume && job.resume.drive) || {};
  let plannedName = resumeDrive.name || "";

  async function runWithTokenRetry(operation) {
    try {
      return await operation(token);
    } catch (error) {
      if (error instanceof DriveAuthError) {
        token = await getToken(job.id, true);
        return operation(token);
      }
      throw error;
    }
  }

  if (options.organizeByMonth) {
    const month = monthFolder();
    const monthFolderInfo = await runWithTokenRetry((tk) => ensureFolder(tk, month, folderId, driveOpts));
    folderId = monthFolderInfo.id;
    folderLabel = `${folderLabel}/${month}`;
  }

  if (!plannedName) {
    plannedName = await runWithTokenRetry((tk) =>
      uniqueName(tk, baseName(job.name), ext, folderId, driveOpts)
    );
    await notifyBackground("checkpoint", job.id, { resume: { drive: { name: plannedName } } });
  }

  let lastCheckpointAt = 0;
  const file = await uploadFile({
    token,
    file: tempFile,
    name: plannedName,
    folderId,
    mimeType,
    signal,
    resume: { sessionUrl: resumeDrive.sessionUrl || "", offset: resumeDrive.offset || 0 },
    opts: driveOpts,
    getToken: () => getToken(job.id, true),
    onProgress: (sent, total) => {
      const ratio = total ? sent / total : 0;
      report("upload", 75 + Math.min(1, Math.max(0, ratio)) * 24, `Enviando para o Google Drive: ${formatBytes(sent)} de ${formatBytes(total)}`);
    },
    onCheckpoint: async (checkpoint) => {
      const now = Date.now();
      const finished = checkpoint.done || checkpoint.offset >= tempFile.size;
      if (!finished && checkpoint.offset !== 0 && now - lastCheckpointAt < 800) return;
      lastCheckpointAt = now;
      await notifyBackground("checkpoint", job.id, {
        resume: {
          drive: {
            name: plannedName,
            sessionUrl: checkpoint.sessionUrl,
            offset: checkpoint.offset || 0,
          },
        },
      });
    },
  });

  return {
    name: (file && file.name) || plannedName,
    folder: folderLabel,
    size: file && file.size ? Number(file.size) : tempFile.size,
    driveFileId: (file && file.id) || "",
    webViewLink: (file && file.webViewLink) || "",
    mime: mimeType,
  };
}

// ---------------------------------------------------------------------------
// Execução de um download
// ---------------------------------------------------------------------------

async function runJob(job, options, controller) {
  const jobId = job.id;
  const signal = controller.signal;
  const startedAt = Date.now();
  let sink = null;

  let lastProgress = { phase: "", percent: -100, at: 0 };
  async function report(phase, percent, message) {
    const now = Date.now();
    const rounded = Math.round(Math.max(0, Math.min(100, percent)) * 10) / 10;
    if (phase === lastProgress.phase && now - lastProgress.at < 500 && Math.abs(rounded - lastProgress.percent) < 0.6) return;
    if (phase === lastProgress.phase && now - lastProgress.at < 150) return;
    lastProgress = { phase, percent: rounded, at: now };
    await notifyBackground("progress", jobId, { progress: { phase, percent: rounded, message } });
  }

  const log = (line) => { notifyBackground("log", jobId, { line }); };

  try {
    await report("playlist", 1, "Lendo a playlist...");
    const info = await loadMediaInfo(job.url, {
      signal,
      quality: job.quality || "",
      log,
      onRetry: (attempt, wait) => log(`Tentando de novo em ${Math.round(wait / 1000)}s (tentativa ${attempt})...`),
    });
    const plan = planDownload(info);
    log(
      plan.mode === "single"
        ? `Playlist de arquivo único (${formatBytes(plan.total || 0)}).`
        : `Playlist com ${info.segments.length} trechos${info.encrypted ? " (AES-128)" : ""}.`
    );

    const isDrive = job.destination === "drive";
    const resumeDownload = (job.resume && job.resume.download) || {};
    sink = new OpfsSink(tempName(jobId));

    // Se não há retomada, começa do zero (descarta um temporário antigo, se houver).
    const downloadStart = 3;
    const downloadEnd = isDrive ? 70 : 85;
    const downloadSpan = downloadEnd - downloadStart;

    await report("download", 0, "Baixando o áudio...");

    await downloadMedia(info, plan, sink, {
      signal,
      resume: resumeDownload,
      log,
      onRetry: (attempt, wait) => log(`Tentando de novo em ${Math.round(wait / 1000)}s (tentativa ${attempt})...`),
      onProgress: ({ downloaded, total }) => {
        if (total > 0) {
          const ratio = Math.min(1, Math.max(0, downloaded / total));
          report("download", downloadStart + ratio * downloadSpan, `Baixando ${formatBytes(downloaded)} de ${formatBytes(total)}`);
        } else {
          report("download", 0, `Baixando ${formatBytes(downloaded)}...`);
        }
      },
      onCheckpoint: async (payload) => {
        await notifyBackground("checkpoint", jobId, { resume: { download: payload } });
      },
    });
    await sink.close();

    // Confere o arquivo antes de entregar.
    await report("verify", isDrive ? 72 : 87, "Conferindo o arquivo...");
    let tempFile = await sink.getFile();
    const firstByte = new Uint8Array(await tempFile.slice(0, 1).arrayBuffer());
    const ext = firstByte[0] === 0x47 ? ".ts" : ".m4a";
    await verifyAudioFile(tempFile, {
      ext,
      expectSize: plan.mode === "single" && plan.total ? plan.total : 0,
      strictSize: plan.mode === "single" && !!plan.total && !info.encrypted,
    });
    tempFile = await sink.getFile();
    log(`Arquivo conferido: ${formatBytes(tempFile.size)} (${ext === ".ts" ? "MPEG-TS" : "fMP4/M4A"}).`);

    let result;
    if (isDrive) {
      const delivered = await uploadToDrive(job, tempFile, ext, options, signal, report);
      result = { ...delivered, destination: "drive" };
    } else {
      const delivered = await saveLocal(job, tempFile, ext, options, report);
      result = { ...delivered, destination: "local" };
    }

    await removeTemp(jobId);
    sink = null;

    return {
      type: "done",
      result: {
        ...result,
        duration: info.duration || 0,
        elapsed: Math.max(0, Date.now() - startedAt),
        mode: plan.mode,
        encrypted: !!info.encrypted,
      },
    };
  } catch (error) {
    try {
      if (sink) await sink.close();
    } catch (e) {
      // ignora
    }
    const aborted = isAbortError(error) || controller.signal.aborted;
    if (aborted) {
      await removeTemp(jobId);
      return { type: "error", error: "Download cancelado.", code: "CANCELED" };
    }
    // Mantém o temporário para permitir "Tentar de novo" sem baixar tudo de novo.
    const message = errorMessage(error);
    log(`Erro: ${message}`);
    return {
      type: "error",
      error: message,
      code: (error && error.code) || "ERROR",
    };
  }
}

function startJob(job, options) {
  if (active) return { ok: false, busy: true, activeJobId: active.jobId };
  if (!job || !job.id) return { ok: false, error: "Trabalho inválido." };
  const controller = new AbortController();
  active = { jobId: job.id, controller };

  (async () => {
    let terminal;
    try {
      terminal = await runJob(job, options || {}, controller);
    } catch (error) {
      terminal = { type: "error", error: errorMessage(error), code: (error && error.code) || "ERROR" };
    }
    // Libera o offscreen ANTES de avisar o background, para o próximo da fila já poder começar.
    if (active && active.jobId === job.id) active = null;
    if (terminal.type === "done") {
      await notifyBackground("done", job.id, { result: terminal.result });
    } else {
      await notifyBackground("error", job.id, { error: terminal.error, code: terminal.code });
    }
  })().catch((error) => {
    console.error("Panda Audio (offscreen):", error);
  });

  return { ok: true, jobId: job.id };
}

// ---------------------------------------------------------------------------
// Mensagens do service worker
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== "object" || msg.target !== "offscreen") return false;

  switch (msg.type) {
    case "start-job": {
      let response;
      try {
        response = startJob(msg.job, msg.options);
      } catch (error) {
        response = { ok: false, error: errorMessage(error), code: (error && error.code) || "START_ERROR" };
      }
      sendResponse(response);
      return false;
    }
    case "cancel-job": {
      if (active && active.jobId === msg.jobId) {
        active.controller.abort();
        sendResponse({ ok: true });
      } else {
        sendResponse({ ok: false, error: "Esse download não está mais rodando." });
      }
      return false;
    }
    case "get-status": {
      sendResponse({ ok: true, activeJobId: active ? active.jobId : null });
      return false;
    }
    case "delete-temp": {
      if (active && active.jobId === msg.jobId) {
        sendResponse({ ok: false, error: "Download em andamento." });
        return false;
      }
      removeTemp(msg.jobId).then(() => sendResponse({ ok: true })).catch((error) => sendResponse({ ok: false, error: errorMessage(error) }));
      return true;
    }
    default:
      sendResponse({ ok: false, error: `Ação desconhecida no offscreen: ${msg.type || "?"}` });
      return false;
  }
});

// Expõe apenas para diagnóstico em testes automatizados.
globalThis.__pandaOffscreen = {
  get activeJobId() {
    return active ? active.jobId : null;
  },
  startJob,
  removeTemp,
};
