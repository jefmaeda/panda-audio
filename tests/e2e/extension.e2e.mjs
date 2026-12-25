#!/usr/bin/env node
// Teste de ponta a ponta da extensão no Chrome de verdade (headless via CDP).
//
// O que ele cobre:
//  - manifest com ID fixo (key) e redirect URI do OAuth
//  - captura de audio.m3u8 via webRequest (ignorando video.m3u8)
//  - fila + offscreen document: download HLS → OPFS → pasta "local" (handle do IndexedDB)
//  - nome único, organização por mês, verificação fMP4
//  - retomada após queda no meio do download (Tentar de novo sem baixar tudo)
//  - cancelamento (remove temporário e libera a fila)
//  - Google Drive simulado: refresh token, pasta Panda Audio, upload resumable, deduplicação
//  - popup e opções: fluxos principais via DOM (sem o seletor nativo de pasta)
//
// Uso: npm run test:e2e    (precisa do Chrome 138+ instalado; CHROME_PATH opcional)
//
// O único passo que não dá para automatizar é o login real no Google (OAuth);
// a troca do refresh token e o upload são testados contra um Drive simulado local.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import net from "node:net";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

import { startMockDrive } from "../helpers/mock-drive.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..", "..");
const EXT_SRC = path.join(ROOT, "extension");
const EXPECTED_ID = "pngbimafmmegopplhofnejnfenngojcm";
const EXPECTED_REDIRECT = `https://${EXPECTED_ID}.chromiumapp.org/oauth2`;

// Metadados simulados (oEmbed) usados pelo teste de ponta a ponta.
const E2E_ID_A = "11111111-1111-4111-8111-111111111111";
const E2E_ID_B = "22222222-2222-4222-8222-222222222222";
const E2E_ID_UNKNOWN = "33333333-3333-4333-8333-333333333333";
const META_AULA = "Aula 01 - Boas-vindas - Curso de Python";
const META_POPUP = "Expert João - Aula 02 - Configurando o Panda";
const META_A = "Expert João - Aula 03 - Boas-vindas ao curso";
const META_B = "Expert João - Aula 04 - Configurando o ambiente";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const J = (value) => JSON.stringify(value);
const sha256 = (buffer) => crypto.createHash("sha256").update(Buffer.from(buffer)).digest("hex");

function copyDirSync(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    if (entry.isDirectory()) copyDirSync(source, target);
    else fs.copyFileSync(source, target);
  }
}

// ---------------------------------------------------------------------------
// Descoberta do Chrome e portas
// ---------------------------------------------------------------------------

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Google", "Chrome", "Application", "chrome.exe") : "",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error("Chrome não encontrado. Defina a variável CHROME_PATH.");
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

// ---------------------------------------------------------------------------
// CDP
// ---------------------------------------------------------------------------

async function getJson(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(2000) });
  return response.json();
}

function connectCdp(wsUrl, onEvent) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let seq = 0;
    const pending = new Map();
    ws.onopen = () => resolve({
      send(method, params = {}) {
        return new Promise((res, rej) => {
          const id = ++seq;
          pending.set(id, { res, rej, method });
          ws.send(JSON.stringify({ id, method, params }));
        });
      },
      close() { try { ws.close(); } catch (e) { /* ignora */ } },
    });
    ws.onmessage = (ev) => {
      let message;
      try { message = JSON.parse(ev.data); } catch (e) { return; }
      if (message.id && pending.has(message.id)) {
        const item = pending.get(message.id);
        pending.delete(message.id);
        if (message.error) item.rej(new Error(`${item.method}: ${JSON.stringify(message.error)}`));
        else item.res(message.result);
      } else if (onEvent) {
        onEvent(message);
      }
    };
    ws.onerror = () => reject(new Error(`websocket CDP falhou: ${wsUrl}`));
  });
}

async function evaluate(cdp, expression, { awaitPromise = true } = {}) {
  const result = await cdp.send("Runtime.evaluate", { expression, awaitPromise, returnByValue: true });
  if (result.exceptionDetails) {
    const detail = result.exceptionDetails.exception && (result.exceptionDetails.exception.description || result.exceptionDetails.exception.value);
    throw new Error(`exceção na página: ${detail || JSON.stringify(result.exceptionDetails)}`);
  }
  return result.result ? result.result.value : undefined;
}

async function waitFor(fn, timeoutMs, label, intervalMs = 150) {
  const start = Date.now();
  let lastError = null;
  while (Date.now() - start < timeoutMs) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(intervalMs);
  }
  throw new Error(`tempo esgotado esperando ${label}${lastError ? ` (${lastError.message})` : ""}`);
}

async function waitForTarget(cdpPort, predicate, timeoutMs, label) {
  return waitFor(async () => {
    const list = await getJson(`http://127.0.0.1:${cdpPort}/json/list`);
    return list.find(predicate) || null;
  }, timeoutMs, label, 200);
}

// ---------------------------------------------------------------------------
// HLS simulado
// ---------------------------------------------------------------------------

function fakeFmp4(size, seed = "aula") {
  const bytes = new Uint8Array(size);
  bytes.set([0x00, 0x00, 0x00, 0x18], 0);
  bytes.set(Buffer.from("ftypisom"), 4);
  bytes.set(Buffer.from("moov"), 40);
  bytes.set(Buffer.from("moof"), 120);
  bytes.set(Buffer.from("mdat"), 200);
  let x = 7;
  for (let i = 0; i < seed.length; i += 1) x = (x * 31 + seed.charCodeAt(i)) >>> 0;
  for (let i = 300; i < size; i += 1) {
    x = (x * 1664525 + 1013904223) >>> 0;
    bytes[i] = (x >>> 24) & 0xff;
  }
  return bytes;
}

async function startMockHls() {
  const aula = fakeFmp4(1_500_000, "aula-e2e");
  const grande = fakeFmp4(9 * 1024 * 1024 + 777, "grande-e2e");
  const lento = fakeFmp4(2 * 1024 * 1024, "lento-e2e");
  const log = [];
  const oembedLog = [];
  let flakyFailures = 1;
  let flakyDestroys = 0;
  let slowServed = 0;

  function thumbSvg(label, color) {
    return `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="90" viewBox="0 0 160 90">
  <rect width="160" height="90" fill="${color}"/>
  <circle cx="34" cy="45" r="18" fill="#ffffff" fill-opacity="0.22"/>
  <path d="M33 36v18l15-9z" fill="#ffffff"/>
  <text x="62" y="50" fill="#ffffff" font-family="Arial, sans-serif" font-size="11" font-weight="700">${label}</text>
</svg>`;
  }

  const mediaPlaylist = (prefix) => `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:12
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-MAP:URI="${prefix}audio.m4s",BYTERANGE="800@0"
#EXTINF:12.0,
#EXT-X-BYTERANGE:500000@800
${prefix}audio.m4s
#EXTINF:12.0,
#EXT-X-BYTERANGE:500000@500800
${prefix}audio.m4s
#EXTINF:12.0,
#EXT-X-BYTERANGE:${aula.byteLength - 1000800}@1000800
${prefix}audio.m4s
#EXT-X-ENDLIST
`;

  // A mestre traz as três qualidades de áudio, como nas aulas reais da Panda.
  const masterPlaylist = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud-360p",NAME="360p",URI="360p/audio.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud-480p",NAME="480p",URI="480p/audio.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud-720p",NAME="720p",URI="720p/audio.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=1800000,AUDIO="aud-720p"
video.m3u8
`;

  function serveBuffer(buffer, req, res, type = "audio/mp4") {
    const match = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || "");
    if (match) {
      const start = Number(match[1]);
      const end = match[2] ? Math.min(Number(match[2]), buffer.byteLength - 1) : buffer.byteLength - 1;
      if (start >= buffer.byteLength || start > end) {
        res.writeHead(416, { "Content-Range": `bytes */${buffer.byteLength}` });
        res.end();
        return;
      }
      res.writeHead(206, {
        "Content-Type": type,
        "Content-Range": `bytes ${start}-${end}/${buffer.byteLength}`,
        "Content-Length": String(end - start + 1),
      });
      res.end(Buffer.from(buffer.subarray(start, end + 1)));
      return;
    }
    res.writeHead(200, { "Content-Type": type, "Content-Length": String(buffer.byteLength) });
    res.end(Buffer.from(buffer));
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const p = url.pathname;
    const range = req.headers.range || "";

    if (p === "/oembed") {
      const target = url.searchParams.get("url") || "";
      oembedLog.push(target);
      let entry = null;
      if (/\/aula\/(?:audio|\d{3}p\/audio|master)\.m3u8(?:\?|$)/.test(target)) {
        entry = { title: `${META_AULA}.mp4`, duration: 36, thumb: ["Panda Áudio", "#4c1d95"], upload: "2026-12-18T10:00:00.000Z", hls: "/aula/master.m3u8" };
      } else if (/\/popup\/(?:audio|\d{3}p\/audio|master)\.m3u8(?:\?|$)/.test(target)) {
        entry = { title: `${META_POPUP}.mp4`, duration: 726, thumb: ["Expert João", "#0369a1"], upload: "2026-12-20T09:00:00.000Z", hls: "/popup/master.m3u8" };
      } else if (target.includes(E2E_ID_A)) {
        entry = { title: `${META_A}.mp4`, duration: 900, thumb: ["Expert João", "#0369a1"], upload: "2026-12-16T12:00:00.000Z", hls: "" };
      } else if (target.includes(E2E_ID_B)) {
        entry = { title: `${META_B}.mp4`, duration: 5400, thumb: ["Aula 04", "#b45309"], upload: "2026-12-12T12:00:00.000Z", hls: "" };
      }
      if (!entry) {
        res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
        res.end('{"erro":"sem metadados"}');
        return;
      }
      const host = req.headers.host || "127.0.0.1";
      const slug = target.includes(E2E_ID_B) ? "aula04" : target.includes(E2E_ID_A) || /\/popup\//.test(target) ? "joao" : "aula";
      const payload = {
        title: entry.title,
        thumbnail_url: `http://${host}/thumb/${slug}.svg`,
        duration: entry.duration,
        author_name: target.includes(E2E_ID_A) || target.includes(E2E_ID_B) ? "Expert João" : "",
        upload_date: entry.upload,
      };
      if (entry.hls) payload.video_hls = `http://${host}${entry.hls}`;
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify(payload));
      return;
    }
    if (p.startsWith("/thumb/")) {
      const label = p.includes("joao") ? "Expert João" : p.includes("aula04") ? "Aula 04" : "Panda Áudio";
      const color = p.includes("joao") ? "#0369a1" : p.includes("aula04") ? "#b45309" : "#4c1d95";
      res.writeHead(200, { "Content-Type": "image/svg+xml; charset=utf-8", "Cache-Control": "no-store" });
      res.end(thumbSvg(label, color));
      return;
    }
    if (p === "/aula/master.m3u8" || p === "/popup/master.m3u8") {
      res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
      res.end(masterPlaylist);
      return;
    }
    if (/^\/(?:aula|popup)\/(?:(?:360|480|720)p\/)?audio\.m3u8$/.test(p)) {
      res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
      res.end(mediaPlaylist(p.startsWith("/popup") ? "/popup/" : "/aula/"));
      return;
    }
    if (p === "/aula/video.m3u8") {
      res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
      res.end("#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\nvideo.m4s\n#EXT-X-ENDLIST\n");
      return;
    }
    if (p === "/aula/audio.m4s" || p === "/popup/audio.m4s") {
      log.push({ path: p, range });
      serveBuffer(aula, req, res);
      return;
    }
    if (p === "/grande/audio.m3u8") {
      res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
      res.end("#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:600\n#EXTINF:600.0,\ngrande.m4s\n#EXT-X-ENDLIST\n");
      return;
    }
    if (p === "/grande/grande.m4s") {
      log.push({ path: p, range, flaky: flakyFailures > 0 && !range });
      if (!range && flakyFailures > 0) {
        flakyFailures -= 1;
        flakyDestroys += 1;
        res.writeHead(200, { "Content-Type": "audio/mp4", "Content-Length": String(grande.byteLength) });
        res.write(Buffer.from(grande.subarray(0, 5 * 1024 * 1024)));
        setTimeout(() => { try { res.destroy(); } catch (e) { /* ignora */ } }, 250);
        return;
      }
      serveBuffer(grande, req, res);
      return;
    }
    if (p === "/lento/audio.m3u8") {
      res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
      res.end("#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:40\n#EXTINF:40.0,\nlento.m4s\n#EXT-X-ENDLIST\n");
      return;
    }
    if (p === "/lento/lento.m4s") {
      log.push({ path: p, range });
      let start = 0;
      const match = /^bytes=(\d+)-(\d*)$/.exec(range);
      if (match) start = Number(match[1]);
      const total = lento.byteLength;
      if (start >= total) {
        res.writeHead(416, { "Content-Range": `bytes */${total}` });
        res.end();
        return;
      }
      const headers = { "Content-Type": "audio/mp4", "Content-Length": String(total - start) };
      if (start > 0) headers["Content-Range"] = `bytes ${start}-${total - 1}/${total}`;
      res.writeHead(start > 0 ? 206 : 200, headers);
      let at = start;
      const timer = setInterval(() => {
        if (res.destroyed || res.writableEnded) { clearInterval(timer); return; }
        const end = Math.min(at + 64 * 1024, total);
        res.write(Buffer.from(lento.subarray(at, end)));
        slowServed += end - at;
        at = end;
        if (at >= total) { clearInterval(timer); res.end(); }
      }, 110);
      res.on("close", () => clearInterval(timer));
      return;
    }
    if (p === "/player") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><meta charset="utf-8"><title>Aula E2E - Boas-vindas - Curso de Python | Panda</title></head><body>
<h1>Player simulado</h1>
<script>
  fetch("/aula/master.m3u8").then(r => r.text());
  fetch("/aula/audio.m3u8").then(r => r.text());
  fetch("/aula/video.m3u8").then(r => r.text()).catch(() => {});
</script></body></html>`);
      return;
    }
    res.writeHead(404);
    res.end("não encontrado");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    base: `http://127.0.0.1:${port}`,
    log,
    oembedLog,
    aula,
    grande,
    lento,
    get flakyDestroys() { return flakyDestroys; },
    get slowServed() { return slowServed; },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

// ---------------------------------------------------------------------------
// Utilidades de página (rodam dentro do contexto da extensão)
// ---------------------------------------------------------------------------

const BG = (cdp, message) => evaluate(cdp, `(async () => await chrome.runtime.sendMessage(${J(message)}))()`);
const getState = (cdp) => BG(cdp, { type: "get-state" });

async function waitForJob(cdp, jobId, { statuses = ["done", "error", "canceled"], timeoutMs = 30000, label = "job" } = {}) {
  let last = null;
  try {
    return await waitFor(async () => {
      const state = await getState(cdp);
      const job = (state.jobs || []).find((item) => item.id === jobId);
      last = job;
      return job && statuses.includes(job.status) ? job : null;
    }, timeoutMs, label, 180);
  } catch (error) {
    error.message += ` — último estado do job: ${J(last)}`;
    throw error;
  }
}

async function opfsFileInfo(cdp, dirName, fileName) {
  return evaluate(cdp, `(async () => {
    const root = await navigator.storage.getDirectory();
    let dir;
    try { dir = await root.getDirectoryHandle(${J(dirName)}); } catch (e) { return { exists: false, reason: "sem pasta" }; }
    let handle;
    try { handle = await dir.getFileHandle(${J(fileName)}); } catch (e) { return { exists: false, reason: "sem arquivo" }; }
    const file = await handle.getFile();
    const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
    const hash = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
    return { exists: true, size: file.size, hash };
  })()`);
}

async function opfsDirNames(cdp, dirName) {
  return evaluate(cdp, `(async () => {
    const root = await navigator.storage.getDirectory();
    const names = [];
    try {
      const dir = await root.getDirectoryHandle(${J(dirName)});
      for await (const name of dir.keys()) names.push(name);
    } catch (e) { /* pasta não existe */ }
    return names.sort();
  })()`);
}

async function opfsRootNames(cdp) {
  return evaluate(cdp, `(async () => {
    const root = await navigator.storage.getDirectory();
    const names = [];
    for await (const name of root.keys()) names.push(name);
    return names.sort();
  })()`);
}

function text(cdp, selector) {
  return evaluate(cdp, `(() => document.querySelector(${J(selector)})?.textContent?.trim() ?? null)()`, { awaitPromise: false });
}

function domEval(cdp, expression) {
  return evaluate(cdp, expression, { awaitPromise: false });
}

function setCatalog(catalog) {
  return evaluate(optionsCdp, `(async () => {
    await chrome.storage.local.set({ lessonCatalog: ${J(catalog)} });
    return true;
  })()`);
}

// Monta uma aula no formato do catálogo persistente (chrome.storage.local).
function catalogLesson(key, patch = {}) {
  return {
    key,
    id: "",
    zone: "",
    title: "",
    pageTitle: "",
    thumbnail: "",
    duration: 0,
    author: "",
    uploadDate: "",
    metaSource: "",
    metaFetchedAt: 0,
    metaUrl: "",
    videoHls: "",
    masterUrl: "",
    audios: {},
    variantsAt: 0,
    firstSeenAt: 0,
    lastSeenAt: 0,
    lastCapturedAt: 0,
    ...patch,
  };
}

// ---------------------------------------------------------------------------
// Programa principal
// ---------------------------------------------------------------------------

const results = [];
let chromeProcess = null;
let hls = null;
let drive = null;
let cdpPort = 0;
const logs = [];
let swCdp = null;
let optionsCdp = null;
let popupCdp = null;

async function step(name, fn) {
  const start = Date.now();
  try {
    const detail = await fn();
    results.push({ name, ok: true, ms: Date.now() - start });
    console.log(`  ✓ ${name} (${Date.now() - start} ms)${detail ? ` — ${detail}` : ""}`);
  } catch (error) {
    results.push({ name, ok: false, ms: Date.now() - start, error });
    console.log(`  ✗ ${name} (${Date.now() - start} ms)`);
    throw error;
  }
}

async function connectWithLogs(prefix, wsUrl) {
  const logsLocal = logs;
  const cdp = await connectCdp(wsUrl, (message) => {
    if (message.method === "Runtime.consoleAPICalled") {
      const textValue = (message.params.args || []).map((a) => a.value !== undefined ? String(a.value) : (a.description || a.type)).join(" ");
      logsLocal.push(`[${prefix}:${message.params.type}] ${textValue}`);
      if (logsLocal.length > 400) logsLocal.shift();
    } else if (message.method === "Runtime.exceptionThrown") {
      const detail = message.params.exceptionDetails;
      logsLocal.push(`[${prefix}:exception] ${(detail.exception && detail.exception.description) || detail.text}`);
      if (logsLocal.length > 400) logsLocal.shift();
    } else if (message.method === "Log.entryAdded") {
      logsLocal.push(`[${prefix}:log] ${message.params.entry.level}: ${message.params.entry.text}`);
      if (logsLocal.length > 400) logsLocal.shift();
    }
  });
  await cdp.send("Runtime.enable").catch(() => {});
  await cdp.send("Log.enable").catch(() => {});
  return cdp;
}

async function main() {
  const chromePath = findChrome();
  cdpPort = await freePort();
  const runId = `${Date.now()}`;
  const workDir = path.join(os.tmpdir(), `panda-audio-e2e-${runId}`);
  const extDir = path.join(workDir, "ext");
  const profileDir = path.join(workDir, "profile");
  fs.mkdirSync(workDir, { recursive: true });
  // A extensão é copiada para um caminho sem acentos/espaços (o Chrome no Windows reclama de "Padrão").
  // Cópia manual: fs.cpSync quebra (crash nativo) nesta versão do Node com caminhos acentuados no Windows.
  copyDirSync(EXT_SRC, extDir);

  hls = await startMockHls();
  drive = await startMockDrive({ token: "good" });

  console.log("Panda Audio — teste de ponta a ponta");
  console.log(`  Chrome: ${chromePath}`);
  console.log(`  Extensão: ${extDir}`);
  console.log(`  HLS simulado: ${hls.base}   Drive simulado: ${drive.base}\n`);

  chromeProcess = spawn(chromePath, [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-component-update",
    "--enable-unsafe-extension-debugging",
    "--hide-scrollbars",
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${cdpPort}`,
    "--remote-allow-origins=*",
    "about:blank",
  ], { stdio: "ignore" });

  let failed = false;
  try {
    // ---------------------------------------------------------------- Chrome
    const version = await waitFor(() => getJson(`http://127.0.0.1:${cdpPort}/json/version`), 20000, "CDP do Chrome", 250);
    const browserCdp = await connectCdp(version.webSocketDebuggerUrl);
    const loaded = await browserCdp.send("Extensions.loadUnpacked", { path: extDir });
    const extensionId = loaded && loaded.id;

    const optionsUrl = `chrome-extension://${extensionId}/options.html`;
    const popupUrl = `chrome-extension://${extensionId}/popup.html`;

    await step("manifest: ID fixo pela chave e service worker carregado", async () => {
      assert.equal(extensionId, EXPECTED_ID, "o ID da extensão precisa ser o mesmo do redirect URI cadastrado no Google Cloud");
      const swTarget = await waitForTarget(cdpPort, (t) => t.type === "service_worker" && t.url === `chrome-extension://${extensionId}/background.js`, 15000, "service worker");
      swCdp = await connectWithLogs("sw", swTarget.webSocketDebuggerUrl);
      const manifest = await waitFor(async () => {
        const value = await evaluate(swCdp, "self.chrome && chrome.runtime && chrome.runtime.getManifest ? chrome.runtime.getManifest() : null").catch(() => null);
        return value || null;
      }, 8000, "service worker responder", 150);
      assert.equal(manifest.version, "2.3.0");
      assert.ok(manifest.permissions.includes("offscreen"));
      assert.ok(manifest.permissions.includes("identity"));
      return `id ${extensionId}`;
    });

    await step("opções abre sozinha na instalação e mostra ID/redirect URI corretos", async () => {
      const target = await waitForTarget(cdpPort, (t) => t.type === "page" && t.url.startsWith(optionsUrl), 6000, "aba de opções");
      optionsCdp = await connectWithLogs("options", target.webSocketDebuggerUrl);
      await waitFor(() => domEval(optionsCdp, `(() => { const e = document.getElementById("redirectUri"); return !!e && e.textContent.startsWith("https://"); })()`), 10000, "opções renderizar", 150);
      const info = await domEval(optionsCdp, `(() => ({ redirect: document.getElementById("redirectUri").textContent, id: document.getElementById("extensionId").textContent }))()`);
      assert.equal(info.redirect, EXPECTED_REDIRECT);
      assert.equal(info.id, extensionId);
      return info.redirect;
    });

    // ------------------------------------------------------- estado inicial
    await step("preparar estado limpo (configurações, fila, histórico, OPFS e pasta PastaTeste)", async () => {
      const state = await getState(optionsCdp);
      for (const job of state.jobs || []) await BG(optionsCdp, { type: "remove-job", id: job.id });
      await BG(optionsCdp, { type: "clear-history" });
      await BG(optionsCdp, {
        type: "save-settings",
        patch: {
          localFolderName: "",
          autoName: true,
          organizeByMonth: false,
          notifications: false,
          defaultDestination: "local",
          debugDriveBase: drive.base,
          debugTokenUrl: `${drive.base}/token`,
          debugOembedBase: `${hls.base}/oembed`,
          drive: {
            clientId: "cid-e2e.apps.googleusercontent.com",
            clientSecret: "segredo-e2e",
            scope: "drive.file",
            folderId: "",
            folderName: "Panda Audio",
            email: "",
          },
        },
      });
      await evaluate(optionsCdp, `(async () => {
        const all = await chrome.storage.local.get(null);
        const keys = Object.keys(all).filter((k) => k === "lessonCatalog" || k.startsWith("recordingMeta:"));
        if (keys.length) await chrome.storage.local.remove(keys);
        await chrome.storage.local.remove("driveAuth");
        return keys.length;
      })()`);
      const created = await evaluate(optionsCdp, `(async () => {
        const { saveLocalDir } = await import("./lib/idb.js");
        const root = await navigator.storage.getDirectory();
        for await (const name of root.keys()) { try { await root.removeEntry(name, { recursive: true }); } catch (e) {} }
        const dir = await root.getDirectoryHandle("PastaTeste", { create: true });
        await saveLocalDir(dir);
        return dir.name;
      })()`);
      assert.equal(created, "PastaTeste");
      const saved = await BG(optionsCdp, { type: "save-settings", patch: { localFolderName: "PastaTeste" } });
      assert.equal(saved.settings.localFolderName, "PastaTeste");
      await waitFor(() => domEval(optionsCdp, `document.getElementById("localFolderName").textContent === "PastaTeste" && document.getElementById("localState").textContent === "Pronta"`), 8000, "painel da pasta local", 200);
      return null;
    });

    // ------------------------------------------------------------- captura
    await step("captura: áudio + mestre + variantes viram uma aula só no catálogo; video.m3u8 é ignorado", async () => {
      const tab = await evaluate(optionsCdp, `chrome.tabs.create({ url: ${J(`${hls.base}/player`)}, active: true })`);
      let found = null;
      try {
        found = await waitFor(async () => {
          const state = await getState(optionsCdp);
          const item = (state.lessons || []).find((l) => l.key === "aula");
          if (!item) return null;
          const qualities = item.qualities || [];
          const ready = item.title === META_AULA
            && item.metaSource === "panda"
            && item.thumbnail === `${hls.base}/thumb/aula.svg`
            && item.duration === 36
            && item.uploadDate === "2026-12-18T10:00:00.000Z"
            && item.masterUrl === `${hls.base}/aula/master.m3u8`
            && item.bestQuality === "720p"
            && qualities.length === 3;
          return ready ? item : null;
        }, 15000, "aula capturada com metadados e variantes", 200);
      } finally {
        await evaluate(optionsCdp, `chrome.tabs.remove(${tab.id}).catch(() => {})`).catch(() => {});
      }
      assert.deepEqual(found.qualities.map((q) => q.quality), ["720p", "480p", "360p"]);
      assert.equal(found.qualities[0].url, `${hls.base}/aula/720p/audio.m3u8`);
      assert.equal(found.qualities[1].url, `${hls.base}/aula/480p/audio.m3u8`);
      assert.equal(found.qualities[2].url, `${hls.base}/aula/360p/audio.m3u8`);
      assert.equal(found.number, 1);

      const stored = await evaluate(optionsCdp, `(async () => (await chrome.storage.local.get("lessonCatalog")).lessonCatalog || null)()`);
      assert.deepEqual(Object.keys(stored), ["aula"], "áudio, mestre e variações da qualidade ficam numa única aula");
      assert.deepEqual(Object.keys(stored.aula.audios).sort(), ["360p", "480p", "720p"]);
      assert.equal(stored.aula.masterUrl, `${hls.base}/aula/master.m3u8`);
      assert.equal(stored.aula.videoHls, `${hls.base}/aula/master.m3u8`);
      assert.ok(!J(stored).includes("video.m3u8"), "video.m3u8 não pode entrar no catálogo");
      assert.ok(hls.oembedLog.some((u) => /\/aula\/(?:audio|master)\.m3u8$/.test(u)), "o oEmbed simulado deveria ter sido consultado");
      return "1 aula com título real, miniatura, data, duração e 3 qualidades (720p/480p/360p)";
    });

    // --------------------------------------------------- download local
    let localJob1 = null;
    await step("download local (caminho rápido por byte range) vai para a pasta escolhida no OPFS", async () => {
      const before = hls.log.length;
      const started = await BG(optionsCdp, { type: "start-job", url: `${hls.base}/aula/master.m3u8`, name: "Aula E2E Local", destination: "local" });
      assert.equal(started.ok, true, `start-job falhou: ${J(started)}`);
      assert.equal(started.job.destination, "local");
      localJob1 = await waitForJob(optionsCdp, started.job.id, { label: "download local" });
      if (localJob1.status !== "done") throw new Error(`job local terminou como ${localJob1.status}: ${localJob1.error || ""}`);
      assert.equal(localJob1.result.name, "Aula E2E Local.m4a");
      assert.equal(localJob1.result.folder, "PastaTeste");
      assert.equal(localJob1.result.size, hls.aula.byteLength);
      assert.equal(localJob1.result.destination, "local");
      assert.equal(localJob1.result.mode, "single");
      assert.equal(localJob1.progress.percent, 100);

      const file = await opfsFileInfo(optionsCdp, "PastaTeste", "Aula E2E Local.m4a");
      assert.equal(file.exists, true);
      assert.equal(file.size, hls.aula.byteLength);
      assert.equal(file.hash, sha256(hls.aula));

      const roots = await opfsRootNames(optionsCdp);
      assert.equal(roots.some((n) => n.startsWith("panda-") && n.endsWith(".part")), false, `temporário não foi limpo: ${J(roots)}`);

      const state = await getState(optionsCdp);
      assert.equal(state.history[0].name, "Aula E2E Local.m4a");
      assert.equal(state.history[0].destination, "local");
      assert.equal(state.history[0].folder, "PastaTeste");
      assert.equal(state.history[0].size, hls.aula.byteLength);

      const requests = hls.log.slice(before);
      assert.ok(requests.some((r) => r.path === "/aula/audio.m4s"), "deveria baixar audio.m4s");
      assert.ok(!requests.some((r) => r.path.includes("video")), "não pode baixar vídeo");
      return `${localJob1.result.size} bytes, sha256 confere`;
    });

    await step("mesmo nome de novo vira 'Aula E2E Local (2).m4a' (não sobrescreve)", async () => {
      const started = await BG(optionsCdp, { type: "start-job", url: `${hls.base}/aula/master.m3u8`, name: "Aula E2E Local", destination: "local" });
      const job = await waitForJob(optionsCdp, started.job.id, { label: "segundo download local" });
      assert.equal(job.status, "done", job.error || "");
      assert.equal(job.result.name, "Aula E2E Local (2).m4a");
      const second = await opfsFileInfo(optionsCdp, "PastaTeste", "Aula E2E Local (2).m4a");
      assert.equal(second.exists, true);
      assert.equal(second.hash, sha256(hls.aula));
      const first = await opfsFileInfo(optionsCdp, "PastaTeste", "Aula E2E Local.m4a");
      assert.equal(first.hash, sha256(hls.aula));
      return null;
    });

    // -------------------------------------------------- retomada
    await step("queda no meio do download → botão Tentar de novo retoma com Range e completa o arquivo", async () => {
      const started = await BG(optionsCdp, { type: "start-job", url: `${hls.base}/grande/audio.m3u8`, name: "Aula E2E Retomada", destination: "local" });
      assert.equal(started.ok, true, J(started));
      const jobId = started.job.id;
      const failedJob = await waitForJob(optionsCdp, jobId, { label: "primeira tentativa (deve falhar)" });
      assert.equal(failedJob.status, "error", `esperava erro na primeira tentativa, veio ${failedJob.status}`);
      const savedOffset = Number(failedJob.resume && failedJob.resume.download && failedJob.resume.download.offset) || 0;
      assert.ok(savedOffset >= 4 * 1024 * 1024, `checkpoint deveria ter ~4 MB, veio ${savedOffset}`);
      assert.ok(savedOffset < hls.grande.byteLength);
      const rootsBefore = await opfsRootNames(optionsCdp);
      assert.ok(rootsBefore.includes(`panda-${jobId}.part`), "temporário precisa ficar guardado para a retomada");
      assert.ok(!hls.log.some((r) => r.path === "/grande/grande.m4s" && r.range), "primeira tentativa não deveria usar Range");

      const retried = await BG(optionsCdp, { type: "retry-job", id: jobId });
      assert.equal(retried.ok, true);
      const doneJob = await waitForJob(optionsCdp, jobId, { timeoutMs: 40000, label: "retomada" });
      assert.equal(doneJob.status, "done", doneJob.error || "");
      assert.equal(doneJob.result.size, hls.grande.byteLength);

      const file = await opfsFileInfo(optionsCdp, "PastaTeste", "Aula E2E Retomada.m4a");
      assert.equal(file.exists, true);
      assert.equal(file.hash, sha256(hls.grande));
      const rootsAfter = await opfsRootNames(optionsCdp);
      assert.equal(rootsAfter.some((n) => n.startsWith("panda-")), false, `temporário ficou para trás: ${J(rootsAfter)}`);

      const ranges = hls.log.filter((r) => r.path === "/grande/grande.m4s" && r.range).map((r) => r.range);
      assert.equal(ranges.length, 1, `esperava 1 requisição com Range, veio ${J(ranges)}`);
      assert.equal(ranges[0], `bytes=${savedOffset}-`, "a retomada deve começar exatamente do checkpoint");
      return `retomou de ${(savedOffset / 1024 / 1024).toFixed(2)} MB`;
    });

    // -------------------------------------------------- cancelamento
    await step("cancelar no meio remove o temporário, marca Cancelado e libera a fila", async () => {
      const started = await BG(optionsCdp, { type: "start-job", url: `${hls.base}/lento/audio.m3u8`, name: "Aula E2E Cancelar", destination: "local" });
      const jobId = started.job.id;
      await waitForJob(optionsCdp, jobId, { statuses: ["running"], label: "download lento começar" });
      await waitFor(async () => {
        const state = await getState(optionsCdp);
        const job = (state.jobs || []).find((j) => j.id === jobId);
        return job && job.progress && job.progress.phase === "download" && job.progress.percent > 4;
      }, 10000, "progresso do download lento", 150);
      const cancel = await BG(optionsCdp, { type: "cancel-job", id: jobId });
      assert.equal(cancel.ok, true);
      const job = await waitForJob(optionsCdp, jobId, { statuses: ["canceled", "done", "error"], label: "cancelamento" });
      assert.equal(job.status, "canceled", `esperava canceled, veio ${job.status}`);
      assert.equal(job.code, "CANCELED");
      assert.deepEqual(job.resume.download || {}, {});
      const roots = await opfsRootNames(optionsCdp);
      assert.equal(roots.some((n) => n.startsWith("panda-")), false, `temporário do cancelado ficou: ${J(roots)}`);
      const names = await opfsDirNames(optionsCdp, "PastaTeste");
      assert.ok(!names.includes("Aula E2E Cancelar.m4a"));
      return null;
    });

    // -------------------------------------------------- Drive
    let driveFolderId = "";
    await step("Google Drive: refresh token vencido é renovado, pasta Panda Audio é criada e o upload conclui", async () => {
      await evaluate(optionsCdp, `(async () => {
        await chrome.storage.local.set({ driveAuth: ${J({
          accessToken: "expirado",
          refreshToken: "refresh-1",
          expiresAt: Date.now() - 60000,
          scope: "https://www.googleapis.com/auth/drive.file",
          email: "teste@exemplo.com",
          connectedAt: Date.now(),
        })} });
        return true;
      })()`);
      const beforeRefresh = drive.state.refreshCalls;
      const stateBefore = await getState(optionsCdp);
      assert.equal(stateBefore.drive.configured, true);
      assert.equal(stateBefore.drive.connected, true);

      const started = await BG(optionsCdp, {
        type: "start-job",
        url: `${hls.base}/aula/master.m3u8`,
        name: "Aula E2E Drive",
        destination: "drive",
        sourceTitle: "Aula E2E - Boas-vindas - Curso de Python",
        quality: "720p",
      });
      assert.equal(started.ok, true, `start-job drive falhou: ${J(started)}`);
      assert.equal(started.job.sourceTitle, "Aula E2E - Boas-vindas - Curso de Python");
      assert.equal(started.job.quality, "720p");
      const job = await waitForJob(optionsCdp, started.job.id, { timeoutMs: 40000, label: "upload Drive" });
      if (job.status !== "done") throw new Error(`job drive terminou como ${job.status}: ${job.error || ""}`);
      assert.equal(job.result.name, "Aula E2E Drive.m4a");
      assert.equal(job.result.destination, "drive");
      assert.equal(job.result.folder, "Panda Audio");
      assert.equal(job.result.size, hls.aula.byteLength);
      assert.match(job.result.webViewLink, /^https:\/\/drive\.google\.com\/file\/d\/.+\/view$/);

      assert.equal(drive.state.refreshCalls, beforeRefresh + 1, "o token vencido precisa ser renovado via refresh_token");
      const auth = await evaluate(optionsCdp, `(async () => (await chrome.storage.local.get("driveAuth")).driveAuth)()`);
      assert.equal(auth.accessToken, "good");
      assert.ok(auth.expiresAt > Date.now());
      assert.equal(auth.refreshToken, "refresh-1");

      const folders = [...drive.state.folders.values()];
      const panda = folders.find((f) => f.name === "Panda Audio");
      assert.ok(panda, "pasta Panda Audio deveria existir no Drive simulado");
      driveFolderId = panda.id;
      const storedSettings = (await getState(optionsCdp)).settings.drive;
      assert.equal(storedSettings.folderId, panda.id);

      assert.equal(drive.state.files.size, 1);
      const uploaded = [...drive.state.files.values()][0];
      assert.equal(uploaded.name, "Aula E2E Drive.m4a");
      assert.equal(uploaded.parents[0], panda.id);
      assert.equal(sha256(drive.state.fileContents.get(uploaded.id)), sha256(hls.aula));
      assert.equal(uploaded.id, job.result.driveFileId);

      const history = (await getState(optionsCdp)).history[0];
      assert.equal(history.destination, "drive");
      assert.equal(history.webViewLink, job.result.webViewLink);
      assert.equal(history.sourceTitle, "Aula E2E - Boas-vindas - Curso de Python");
      assert.equal(history.quality, "720p");
      return `pasta ${panda.id}, arquivo ${uploaded.id}`;
    });

    await step("Google Drive: segundo arquivo com o mesmo nome vira 'Aula E2E Drive (2).m4a'", async () => {
      const started = await BG(optionsCdp, { type: "start-job", url: `${hls.base}/aula/master.m3u8`, name: "Aula E2E Drive", destination: "drive" });
      const job = await waitForJob(optionsCdp, started.job.id, { timeoutMs: 40000, label: "segundo upload Drive" });
      assert.equal(job.status, "done", job.error || "");
      assert.equal(job.result.name, "Aula E2E Drive (2).m4a");
      const names = [...drive.state.files.values()].map((f) => f.name).sort();
      assert.deepEqual(names, ["Aula E2E Drive (2).m4a", "Aula E2E Drive.m4a"]);
      assert.equal([...drive.state.folders.values()].filter((f) => f.name === "Panda Audio").length, 1, "não pode duplicar a pasta");
      return null;
    });

    const month = await (async () => {
      const now = new Date();
      return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
    })();

    await step("organização por mês: subpasta AAAA-MM no Drive e na pasta local", async () => {
      const saved = await BG(optionsCdp, { type: "save-settings", patch: { organizeByMonth: true } });
      assert.equal(saved.settings.organizeByMonth, true);

      // Drive
      const startedDrive = await BG(optionsCdp, { type: "start-job", url: `${hls.base}/aula/master.m3u8`, name: "Aula E2E Mes", destination: "drive" });
      const driveJob = await waitForJob(optionsCdp, startedDrive.job.id, { timeoutMs: 40000, label: "upload Drive por mês" });
      assert.equal(driveJob.status, "done", driveJob.error || "");
      assert.equal(driveJob.result.folder, `Panda Audio/${month}`);
      assert.equal(driveJob.result.name, "Aula E2E Mes.m4a");
      const monthFolder = [...drive.state.folders.values()].find((f) => f.name === month);
      assert.ok(monthFolder, `subpasta ${month} deveria existir no Drive`);
      assert.equal(monthFolder.parents[0], driveFolderId);
      const driveFile = [...drive.state.files.values()].find((f) => f.name === "Aula E2E Mes.m4a");
      assert.equal(driveFile.parents[0], monthFolder.id);
      assert.equal(sha256(drive.state.fileContents.get(driveFile.id)), sha256(hls.aula));

      // Local
      const startedLocal = await BG(optionsCdp, { type: "start-job", url: `${hls.base}/aula/master.m3u8`, name: "Aula E2E MesLocal", destination: "local" });
      const localJob = await waitForJob(optionsCdp, startedLocal.job.id, { label: "download local por mês" });
      assert.equal(localJob.status, "done", localJob.error || "");
      assert.equal(localJob.result.folder, `PastaTeste/${month}`);
      const file = await opfsFileInfo(optionsCdp, "PastaTeste", "Aula E2E MesLocal.m4a");
      assert.equal(file.exists, false, "o arquivo deve ficar dentro da subpasta do mês, não na raiz da pasta");
      const nestedInfo = await evaluate(optionsCdp, `(async () => {
        const root = await navigator.storage.getDirectory();
        const base = await root.getDirectoryHandle("PastaTeste");
        const dir = await base.getDirectoryHandle(${J(month)});
        const handle = await dir.getFileHandle("Aula E2E MesLocal.m4a");
        const buffer = await (await handle.getFile()).arrayBuffer();
        const digest = await crypto.subtle.digest("SHA-256", buffer);
        return { size: buffer.byteLength, hash: Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("") };
      })()`);
      assert.equal(nestedInfo.size, hls.aula.byteLength);
      assert.equal(nestedInfo.hash, sha256(hls.aula));

      await BG(optionsCdp, { type: "save-settings", patch: { organizeByMonth: false } });
      return `subpasta ${month}`;
    });

    await step("Google Drive: refresh token revogado → erro claro e conta desconectada", async () => {
      await evaluate(optionsCdp, `(async () => {
        await chrome.storage.local.set({ driveAuth: ${J({
          accessToken: "expirado",
          refreshToken: "revoked",
          expiresAt: Date.now() - 60000,
          scope: "https://www.googleapis.com/auth/drive.file",
          email: "teste@exemplo.com",
          connectedAt: Date.now(),
        })} });
        return true;
      })()`);
      const response = await BG(optionsCdp, { type: "start-job", url: `${hls.base}/aula/master.m3u8`, name: "Aula Sem Token", destination: "drive" });
      assert.equal(response.ok, false);
      assert.equal(response.code, "AUTH_REQUIRED");
      assert.match(response.error, /expirou ou foi revogada/i);
      const state = await getState(optionsCdp);
      assert.equal(state.drive.connected, false);
      assert.equal(state.jobs.some((j) => j.name === "Aula Sem Token"), false, "não pode enfileirar sem autorização");
      return null;
    });

    // ------------------------------------------------ opções (DOM)
    await step("opções: conta reconectada aparece como Conectado; credenciais, pasta e escopo funcionam pela interface", async () => {
      // Reconecta (simulando o retorno do OAuth) e atualiza a interface.
      await evaluate(optionsCdp, `(async () => {
        await chrome.storage.local.set({ driveAuth: ${J({
          accessToken: "good",
          refreshToken: "refresh-1",
          expiresAt: Date.now() + 3600000,
          scope: "https://www.googleapis.com/auth/drive.file",
          email: "teste@exemplo.com",
          connectedAt: Date.now(),
        })} });
        return true;
      })()`);
      await waitFor(() => domEval(optionsCdp, `document.getElementById("driveState").textContent === "Conectado" && document.getElementById("connectBtn").textContent.trim() === "Conectar Google Drive" || document.getElementById("driveState").textContent === "Conectado"`), 8000, "painel do Drive conectado", 200);
      assert.match(await text(optionsCdp, "#driveAccountTitle"), /teste@exemplo\.com/);
      assert.equal(await domEval(optionsCdp, `document.getElementById("disconnectBtn").hidden`), false);

      // Salvar credenciais pela interface.
      await domEval(optionsCdp, `(() => {
        const id = document.getElementById("clientId");
        id.value = "cid-ui.apps.googleusercontent.com";
        id.dispatchEvent(new Event("input", { bubbles: true }));
        const secret = document.getElementById("clientSecret");
        secret.value = "segredo-ui";
        secret.dispatchEvent(new Event("input", { bubbles: true }));
        document.getElementById("saveCredentialsBtn").click();
        return true;
      })()`);
      await waitFor(async () => (await getState(optionsCdp)).settings.drive.clientId === "cid-ui.apps.googleusercontent.com", 5000, "credenciais salvas pela UI", 150);
      assert.equal((await getState(optionsCdp)).settings.drive.clientSecret, "segredo-ui");
      await waitFor(() => domEval(optionsCdp, `document.getElementById("credentialsNote").textContent.includes("salvas")`), 5000, "aviso de credenciais salvas", 150);

      // Criar / usar pasta com outro nome.
      await domEval(optionsCdp, `(() => {
        const input = document.getElementById("driveFolderName");
        input.value = "Cursos Panda";
        input.dispatchEvent(new Event("input", { bubbles: true }));
        document.getElementById("applyFolderBtn").click();
        return true;
      })()`);
      await waitFor(async () => (await getState(optionsCdp)).settings.drive.folderName === "Cursos Panda", 8000, "nova pasta do Drive aplicada", 180);
      const cursos = [...drive.state.folders.values()].find((f) => f.name === "Cursos Panda");
      assert.ok(cursos, "a pasta Cursos Panda deveria ter sido criada");
      const afterApply = await getState(optionsCdp);
      assert.equal(afterApply.settings.drive.folderId, cursos.id);
      await waitFor(() => domEval(optionsCdp, `document.getElementById("driveAccountNote").textContent.includes("Cursos Panda")`), 6000, "nota da pasta atualizada", 150);

      // Listar pastas existentes e escolher a pasta Panda Audio de volta.
      await domEval(optionsCdp, `document.getElementById("listFoldersBtn").click()`);
      const folderRows = await waitFor(async () => {
        const rows = await evaluate(optionsCdp, `(() => { const box = document.getElementById("folderList"); if (box.hidden) return null; return Array.from(box.querySelectorAll("button[data-folder-id]")).map((b) => ({ id: b.dataset.folderId, name: b.dataset.folderName, disabled: b.disabled })); })()`);
        return rows && rows.length >= 2 ? rows : null;
      }, 8000, "lista de pastas do Drive", 200);
      const pandaRow = folderRows.find((r) => r.name === "Panda Audio");
      assert.ok(pandaRow, `Panda Audio deveria estar na lista: ${J(folderRows)}`);
      await evaluate(optionsCdp, `(() => { const b = Array.from(document.querySelectorAll("#folderList button[data-folder-id]")).find((x) => x.dataset.folderName === "Panda Audio"); b.click(); return true; })()`);
      await waitFor(async () => (await getState(optionsCdp)).settings.drive.folderId === driveFolderId, 8000, "voltar para a pasta Panda Audio", 180);

      // Trocar o escopo desconecta e limpa a pasta; voltar o escopo não reconecta sozinho.
      await domEval(optionsCdp, `(() => { const r = document.querySelector('input[name="scope"][value="drive"]'); r.checked = true; r.dispatchEvent(new Event("change", { bubbles: true })); return true; })()`);
      await waitFor(async () => {
        const s = await getState(optionsCdp);
        return s.settings.drive.scope === "drive" && s.drive.connected === false && s.settings.drive.folderId === "";
      }, 6000, "troca de escopo", 180);
      const authAfterScope = await evaluate(optionsCdp, `(async () => (await chrome.storage.local.get("driveAuth")).driveAuth || null)()`);
      assert.equal(authAfterScope, null, "trocar de escopo precisa apagar o token antigo");
      await waitFor(() => domEval(optionsCdp, `document.getElementById("driveState").textContent === "Desconectado" && document.getElementById("disconnectBtn").hidden`), 6000, "UI refletir desconexão", 150);

      await domEval(optionsCdp, `(() => { const r = document.querySelector('input[name="scope"][value="drive.file"]'); r.checked = true; r.dispatchEvent(new Event("change", { bubbles: true })); return true; })()`);
      await waitFor(async () => (await getState(optionsCdp)).settings.drive.scope === "drive.file", 5000, "voltar escopo drive.file", 150);
      return "credenciais, pasta, lista de pastas e escopo OK";
    });

    await step("opções: preferências salvam sozinhas e histórico mostra os downloads", async () => {
      // Destino padrão
      await domEval(optionsCdp, `document.getElementById("prefDestDrive").click()`);
      await waitFor(async () => (await getState(optionsCdp)).settings.defaultDestination === "drive", 4000, "destino padrão drive", 120);
      await domEval(optionsCdp, `document.getElementById("prefDestLocal").click()`);
      await waitFor(async () => (await getState(optionsCdp)).settings.defaultDestination === "local", 4000, "destino padrão local", 120);

      // Checkbox de notificações
      await domEval(optionsCdp, `(() => { const el = document.getElementById("prefNotifications"); el.checked = true; el.dispatchEvent(new Event("change", { bubbles: true })); return true; })()`);
      await waitFor(async () => (await getState(optionsCdp)).settings.notifications === true, 4000, "notificações ligadas", 120);
      await domEval(optionsCdp, `(() => { const el = document.getElementById("prefNotifications"); el.checked = false; el.dispatchEvent(new Event("change", { bubbles: true })); return true; })()`);
      await waitFor(async () => (await getState(optionsCdp)).settings.notifications === false, 4000, "notificações desligadas", 120);

      // Nome automático
      await domEval(optionsCdp, `(() => { const el = document.getElementById("prefAutoName"); el.checked = false; el.dispatchEvent(new Event("change", { bubbles: true })); return true; })()`);
      await waitFor(async () => (await getState(optionsCdp)).settings.autoName === false, 4000, "nome automático desligado", 120);
      await domEval(optionsCdp, `(() => { const el = document.getElementById("prefAutoName"); el.checked = true; el.dispatchEvent(new Event("change", { bubbles: true })); return true; })()`);
      await waitFor(async () => (await getState(optionsCdp)).settings.autoName === true, 4000, "nome automático ligado", 120);

      // Histórico na tela
      const history = await evaluate(optionsCdp, `(() => Array.from(document.querySelectorAll("#historyList .history-item")).map((el) => ({ name: el.querySelector(".history-name").textContent, origin: el.querySelector(".history-origin")?.textContent || "", meta: el.querySelector(".history-meta").textContent, link: el.querySelector(".history-link")?.href || "" })))()`);
      assert.ok(history.length >= 6, `histórico deveria ter vários itens, veio ${history.length}`);
      assert.ok(history.some((h) => h.name === "Aula E2E Drive.m4a" && h.link.startsWith("https://drive.google.com/")));
      const driveHistory = history.find((h) => h.name === "Aula E2E Drive.m4a");
      assert.match(driveHistory.origin, /Origem: Aula E2E - Boas-vindas - Curso de Python/);
      assert.match(driveHistory.meta, /720p/);
      assert.ok(history.some((h) => h.name === "Aula E2E Local.m4a" && h.meta.includes("Computador")));
      return `${history.length} itens no histórico (com origem da aula)`;
    });

    // -------------------------------------------------- popup (DOM)
    let popupTabId = 0;
    await step("popup: aula identificada aparece com qualidades, nome é editável, baixar salva no OPFS e a fila atualiza", async () => {
      // Catálogo começa com uma aula ainda sem metadados (como se tivesse sido
      // capturada antes): o título genérico deve dar lugar ao real vindo do oEmbed.
      const genericTitle = "Gravações | Portal do curso";
      const now = Date.now();
      await evaluate(optionsCdp, `(async () => {
        await chrome.storage.local.set({ lessonCatalog: { popup: {
          key: "popup", id: "", zone: "",
          title: "", pageTitle: ${J(genericTitle)},
          thumbnail: "", duration: 0, author: "", uploadDate: "",
          metaSource: "", metaFetchedAt: 0,
          metaUrl: ${J(`${hls.base}/popup/audio.m3u8`)},
          videoHls: "", masterUrl: "",
          audios: { "720p": ${J(`${hls.base}/popup/audio.m3u8`)} },
          variantsAt: 0,
          firstSeenAt: ${now}, lastSeenAt: ${now}, lastCapturedAt: ${now},
        } } });
        return true;
      })()`);

      const created = await evaluate(optionsCdp, `chrome.tabs.create({ url: ${J(popupUrl)}, active: true })`);
      popupTabId = created.id;
      const popupTarget = await waitForTarget(cdpPort, (t) => t.type === "page" && t.url.startsWith(popupUrl), 8000, "aba do popup");
      popupCdp = await connectWithLogs("popup", popupTarget.webSocketDebuggerUrl);
      await waitFor(() => domEval(popupCdp, `document.readyState === "complete" && !!document.getElementById("captures")`), 8000, "popup carregar", 150);

      const ready = `(() => {
        const cards = document.querySelectorAll("#captures .capture");
        const card = document.querySelector('#captures .capture[data-key="popup"]');
        if (cards.length !== 1 || !card) return false;
        const title = card.querySelector(".capture-title").textContent;
        const img = card.querySelector(".capture-thumb img");
        const chips = card.querySelectorAll('[data-action="quality"]');
        const input = document.getElementById("name");
        return title === ${J(META_POPUP)}
          && !!img && img.complete && img.naturalWidth > 0
          && chips.length === 3
          && input.value === "Expert João - Aula 02 - Configurando o Panda";
      })()`;
      await waitFor(() => domEval(popupCdp, ready), 12000, "cartão da aula com título real, miniatura e qualidades", 200);

      const cardInfo = await evaluate(popupCdp, `(() => {
        const card = document.querySelector('#captures .capture[data-key="popup"]');
        const img = card.querySelector(".capture-thumb img");
        return {
          number: card.querySelector(".lesson-number").textContent,
          title: card.querySelector(".capture-title").textContent,
          sub: card.querySelector(".capture-sub").textContent,
          chips: Array.from(card.querySelectorAll('[data-action="quality"]')).map((c) => ({
            label: c.textContent,
            pressed: c.getAttribute("aria-pressed"),
            active: c.classList.contains("active"),
          })),
          img: img ? { src: img.getAttribute("src"), width: img.naturalWidth, height: img.naturalHeight } : null,
        };
      })()`);
      assert.equal(cardInfo.number, "#2");
      assert.equal(cardInfo.title, META_POPUP);
      assert.deepEqual(cardInfo.chips.map((c) => c.label), ["720p", "480p", "360p"]);
      assert.deepEqual(cardInfo.chips.map((c) => c.pressed), ["true", "false", "false"], "a melhor qualidade vem selecionada por padrão");
      assert.match(cardInfo.sub, /12 min/);
      assert.match(cardInfo.sub, /3 qualidades/);
      assert.equal(cardInfo.img && cardInfo.img.src, `${hls.base}/thumb/joao.svg`);
      assert.ok(cardInfo.img && cardInfo.img.width > 0, "a miniatura deveria ter carregado no cartão");

      // A URL crua não aparece mais na interface (só continua no botão Copiar URL).
      assert.equal(await domEval(popupCdp, `document.querySelectorAll("#captures .capture-url").length`), 0);
      const capturesText = await text(popupCdp, "#captures");
      assert.ok(!capturesText.includes("audio.m3u8") && !capturesText.includes("http") && !capturesText.includes("Gravações | Portal"), `o cartão não deveria mostrar URL nem título genérico: ${capturesText}`);
      assert.ok(!capturesText.includes("Gravação"), "não deve aparecer rótulo numerado");
      assert.equal(await domEval(popupCdp, `document.getElementById("tabAudio").classList.contains("active")`), true);
      assert.equal(await domEval(popupCdp, `document.getElementById("tabMaster").classList.contains("active")`), false);
      assert.equal(await text(popupCdp, "#countAudio"), "1");
      assert.equal(await text(popupCdp, "#countMaster"), "1");
      assert.equal(await domEval(popupCdp, `document.getElementById("empty").hidden`), true);
      assert.equal(await domEval(popupCdp, `document.getElementById("destLocal").classList.contains("active")`), true);
      assert.match(await text(popupCdp, "#destInfo"), /PastaTeste/);
      assert.equal(await domEval(popupCdp, `document.getElementById("jobs").querySelector(".job.done") !== null || document.getElementById("jobs").querySelector(".jobs-empty") !== null`), true);

      // Seletor de qualidade: escolher 480p atualiza o estado pressionado e mantém o foco.
      await domEval(popupCdp, `document.querySelector('#captures .capture[data-key="popup"] [data-action="quality"][data-quality="480p"]').click()`);
      await waitFor(() => domEval(popupCdp, `(() => {
        const card = document.querySelector('#captures .capture[data-key="popup"]');
        if (!card) return false;
        const b480 = card.querySelector('[data-action="quality"][data-quality="480p"]');
        const b720 = card.querySelector('[data-action="quality"][data-quality="720p"]');
        const focused = document.activeElement;
        return !!b480 && b480.getAttribute("aria-pressed") === "true" && b480.classList.contains("active")
          && !!b720 && b720.getAttribute("aria-pressed") === "false"
          && !!focused && focused.dataset && focused.dataset.quality === "480p";
      })()`), 4000, "chip 480p selecionado", 100);

      // Nome editável + botão de baixar: usa a qualidade escolhida (480p).
      await domEval(popupCdp, `(() => {
        const input = document.getElementById("name");
        input.value = "Aula pelo Popup";
        input.dispatchEvent(new Event("input", { bubbles: true }));
        document.querySelector('#captures .capture[data-key="popup"] [data-action="download"]').click();
        return true;
      })()`);
      const finished = await waitFor(async () => {
        const state = await getState(optionsCdp);
        return (state.jobs || []).find((j) => j.name === "Aula pelo Popup" && j.status === "done");
      }, 30000, "download iniciado pelo popup");
      assert.equal(finished.sourceTitle, META_POPUP, "o job deveria guardar o título real vindo dos metadados");
      assert.equal(finished.quality, "480p", "o job deveria usar a qualidade escolhida no cartão");
      assert.ok(finished.url === `${hls.base}/popup/480p/audio.m3u8`, `URL do job inesperada: ${finished.url}`);
      const savedHistory = (await getState(optionsCdp)).history[0];
      assert.equal(savedHistory.sourceTitle, META_POPUP);
      assert.equal(savedHistory.quality, "480p");
      await waitFor(() => domEval(popupCdp, `(() => { const done = Array.from(document.querySelectorAll("#jobs .job.done")).map((e) => e.querySelector(".job-name").textContent); return done.includes("Aula pelo Popup.m4a"); })()`), 10000, "job concluído aparecer no popup", 250);
      const status = await text(popupCdp, "#jobs .job.done .job-status");
      assert.equal(status, "Pronto");
      assert.match(await text(popupCdp, "#jobs .job.done .job-origin"), new RegExp(`Origem: ${META_POPUP.replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&")} • 480p`));
      const jobsText = await text(popupCdp, "#jobs");
      assert.ok(!jobsText.includes("audio.m3u8") && !jobsText.includes("http"), `a fila não deveria mostrar a URL: ${jobsText}`);
      const file = await opfsFileInfo(optionsCdp, "PastaTeste", "Aula pelo Popup.m4a");
      assert.equal(file.exists, true);
      assert.equal(file.hash, sha256(hls.aula));
      return "cartão agrupado → chip 480p → clique → arquivo salvo";
    });

    await step("popup: trocar para Google Drive, baixar e ver o link Abrir no Drive", async () => {
      // O teste anterior trocou o escopo (o que desconecta o Drive de propósito); reconecta antes de usar o popup.
      await evaluate(optionsCdp, `(async () => {
        await chrome.storage.local.set({ driveAuth: ${J({
          accessToken: "good",
          refreshToken: "refresh-1",
          expiresAt: Date.now() + 3600000,
          scope: "https://www.googleapis.com/auth/drive.file",
          email: "teste@exemplo.com",
          connectedAt: Date.now(),
        })} });
        return true;
      })()`);
      await waitFor(async () => (await getState(optionsCdp)).drive.connected === true, 5000, "Drive reconectado", 150);
      await domEval(popupCdp, `document.getElementById("destDrive").click()`);
      await waitFor(async () => (await getState(optionsCdp)).settings.defaultDestination === "drive", 5000, "popup salvar destino drive", 150);
      await waitFor(() => domEval(popupCdp, `document.getElementById("destDrive").classList.contains("active") && document.getElementById("destInfo").textContent.includes("Panda Audio")`), 6000, "destInfo do Drive", 200);
      await domEval(popupCdp, `(() => {
        const input = document.getElementById("name");
        input.value = "Aula Popup Drive";
        input.dispatchEvent(new Event("input", { bubbles: true }));
        document.querySelector('#captures [data-action="download"]').click();
        return true;
      })()`);
      const state = await waitFor(async () => {
        const s = await getState(optionsCdp);
        const job = (s.jobs || []).find((j) => j.name === "Aula Popup Drive");
        return job && job.status === "done" ? job : (job && job.status === "error" ? Promise.reject(new Error(`job drive pelo popup falhou: ${job.error}`)) : null);
      }, 30000, "download Drive pelo popup");
      assert.equal(state.result.name, "Aula Popup Drive.m4a");
      assert.equal(state.result.folder, "Panda Audio");
      await waitFor(() => domEval(popupCdp, `(() => { const done = Array.from(document.querySelectorAll("#jobs .job.done")).find((el) => el.querySelector(".job-name").textContent === "Aula Popup Drive.m4a"); return !!done && !!done.querySelector('[data-action="open-drive"]'); })()`), 10000, "botão Abrir no Drive no popup", 250);
      const linkButtonText = await domEval(popupCdp, `(() => { const done = Array.from(document.querySelectorAll("#jobs .job.done")).find((el) => el.querySelector(".job-name").textContent === "Aula Popup Drive.m4a"); return done.querySelector('[data-action="open-drive"]').textContent; })()`);
      assert.match(linkButtonText, /Abrir no Drive/);
      const uploaded = [...drive.state.files.values()].find((f) => f.name === "Aula Popup Drive.m4a");
      assert.ok(uploaded, "arquivo do popup deveria estar no Drive simulado");
      assert.equal(sha256(drive.state.fileContents.get(uploaded.id)), sha256(hls.aula));

      // Remove o job concluído pelo botão "Remover".
      await domEval(popupCdp, `(() => { const done = Array.from(document.querySelectorAll("#jobs .job.done")).find((el) => el.querySelector(".job-name").textContent === "Aula Popup Drive.m4a"); done.querySelector('[data-action="remove"]').click(); return true; })()`);
      await waitFor(async () => !(await getState(optionsCdp)).jobs.some((j) => j.name === "Aula Popup Drive"), 5000, "remover job pelo popup", 150);
      // Volta o destino padrão para local pela interface do popup.
      await domEval(popupCdp, `document.getElementById("destLocal").click()`);
      await waitFor(async () => (await getState(optionsCdp)).settings.defaultDestination === "local", 5000, "popup voltar destino local", 150);
      return null;
    });

    await step("popup: várias gravações mostram título real e miniatura; a playlist mestre fica em outra aba", async () => {
      const sharedTitle = "Gravações | O Gaijin Milionário";
      const now = Date.now();
      const keyA = E2E_ID_A.replace(/-/g, "");
      const keyB = E2E_ID_B.replace(/-/g, "");
      await setCatalog({
        [keyA]: catalogLesson(keyA, {
          id: E2E_ID_A,
          pageTitle: sharedTitle,
          metaUrl: `${hls.base}/${E2E_ID_A}/360p/audio.m3u8`,
          masterUrl: `${hls.base}/${E2E_ID_A}/playlist.m3u8`,
          audios: { "360p": `${hls.base}/${E2E_ID_A}/360p/audio.m3u8` },
          firstSeenAt: now - 1000,
          lastSeenAt: now - 1000,
          lastCapturedAt: now - 1000,
        }),
        [keyB]: catalogLesson(keyB, {
          id: E2E_ID_B,
          pageTitle: sharedTitle,
          metaUrl: `${hls.base}/${E2E_ID_B}/720p/audio.m3u8`,
          audios: { "720p": `${hls.base}/${E2E_ID_B}/720p/audio.m3u8` },
          firstSeenAt: now - 300000,
          lastSeenAt: now - 300000,
          lastCapturedAt: now - 300000,
        }),
      });
      const cardsReady = `(() => {
        const cards = Array.from(document.querySelectorAll("#captures .capture"));
        if (cards.length !== 2) return false;
        const byKey = Object.fromEntries(cards.map((c) => [c.dataset.key, c]));
        const a = byKey[${J(keyA)}];
        const b = byKey[${J(keyB)}];
        if (!a || !b) return false;
        const titleOf = (c) => c.querySelector(".capture-title").textContent;
        const imgOk = (c) => { const img = c.querySelector(".capture-thumb img"); return !!img && img.complete && img.naturalWidth > 0; };
        const chipsOf = (c) => Array.from(c.querySelectorAll('[data-action="quality"]')).map((x) => x.textContent);
        return titleOf(a) === ${J(META_A)} && titleOf(b) === ${J(META_B)} && imgOk(a) && imgOk(b)
          && chipsOf(a).join(",") === "360p" && chipsOf(b).join(",") === "720p"
          && a.querySelector(".lesson-number").textContent === "#3"
          && b.querySelector(".lesson-number").textContent === "#4"
          && document.getElementById("countAudio").textContent === "2"
          && document.getElementById("countMaster").textContent === "1"
          && document.getElementById("tabAudio").classList.contains("active")
          && document.getElementById("tabAudio").getAttribute("aria-selected") === "true"
          && !document.getElementById("tabMaster").classList.contains("active")
          && document.getElementById("masterInfo").hidden;
      })()`;
      await waitFor(() => domEval(popupCdp, cardsReady), 12000, "cartões com títulos reais, miniaturas e abas", 200);
      const cards = await evaluate(popupCdp, `Array.from(document.querySelectorAll("#captures .capture")).map((el) => ({
        key: el.dataset.key,
        number: el.querySelector(".lesson-number").textContent,
        title: el.querySelector(".capture-title").textContent,
        sub: el.querySelector(".capture-sub").textContent,
        thumb: el.querySelector(".capture-thumb img") ? el.querySelector(".capture-thumb img").getAttribute("src") : "",
        chips: Array.from(el.querySelectorAll('[data-action="quality"]')).map((c) => c.textContent),
        source: el.dataset.source,
      }))`);
      assert.deepEqual(cards.map((c) => c.key), [keyA, keyB], "a aula mais recente (data do oEmbed) vem primeiro");
      assert.deepEqual(cards.map((c) => c.number), ["#3", "#4"]);
      assert.deepEqual(cards.map((c) => c.title), [META_A, META_B]);
      assert.deepEqual(cards.map((c) => c.chips), [["360p"], ["720p"]]);
      assert.deepEqual(cards.map((c) => c.source), ["audio", "audio"]);
      assert.match(cards[0].sub, /Expert João/);
      assert.match(cards[0].sub, /15 min/);
      assert.match(cards[0].sub, /1 qualidade/);
      assert.match(cards[1].sub, /Expert João/);
      assert.match(cards[1].sub, /1 h 30 min/);
      assert.equal(cards[0].thumb, `${hls.base}/thumb/joao.svg`);
      assert.equal(cards[1].thumb, `${hls.base}/thumb/aula04.svg`);
      let allText = await text(popupCdp, "#captures");
      assert.ok(!allText.includes("http") && !allText.includes("m3u8") && !allText.includes(E2E_ID_A) && !allText.includes(E2E_ID_B), `os cartões não deveriam mostrar URL/ID técnico: ${allText}`);
      assert.ok(!allText.includes("Gravação"), `não deve aparecer numeração: ${allText}`);

      // Aba "Playlist mestre": só a mestre da gravação A, com o aviso explicativo.
      await domEval(popupCdp, `document.getElementById("tabMaster").click()`);
      const masterReady = `(() => {
        const cards = Array.from(document.querySelectorAll("#captures .capture"));
        return cards.length === 1
          && document.getElementById("tabMaster").classList.contains("active")
          && document.getElementById("tabMaster").getAttribute("aria-selected") === "true"
          && !document.getElementById("tabAudio").classList.contains("active")
          && !document.getElementById("masterInfo").hidden
          && document.getElementById("empty").hidden
          && cards[0].dataset.key === ${J(keyA)}
          && cards[0].dataset.source === "master"
          && cards[0].querySelector(".capture-title").textContent === ${J(META_A)};
      })()`;
      await waitFor(() => domEval(popupCdp, masterReady), 6000, "aba da playlist mestre", 150);
      assert.equal(await text(popupCdp, "#captures .capture .lesson-number"), "#3");
      assert.deepEqual(
        await evaluate(popupCdp, `Array.from(document.querySelectorAll("#captures .capture .quality-chip")).map((c) => c.textContent)`),
        ["360p"],
        "o seletor de qualidade também aparece na aba da playlist mestre"
      );
      const masterSub = await text(popupCdp, "#captures .capture .capture-sub");
      assert.match(masterSub, /Expert João/);
      assert.match(masterSub, /15 min/);
      assert.match(masterSub, /1 qualidade/);
      assert.doesNotMatch(masterSub, /Pronto para baixar/);
      assert.match(await text(popupCdp, "#masterInfo"), /não tem som/i);
      const masterThumb = await evaluate(popupCdp, `(() => { const img = document.querySelector("#captures .capture .capture-thumb img"); return img ? { src: img.getAttribute("src"), width: img.naturalWidth } : null; })()`);
      assert.equal(masterThumb && masterThumb.src, `${hls.base}/thumb/joao.svg`);
      assert.ok(masterThumb && masterThumb.width > 0);
      allText = await text(popupCdp, "#captures");
      assert.ok(!allText.includes("http") && !allText.includes("m3u8") && !allText.includes(E2E_ID_A) && !allText.includes("Gravação"));

      // Voltar para Áudios: mostra só os dois áudios e some o aviso da mestre.
      await domEval(popupCdp, `document.getElementById("tabAudio").click()`);
      await waitFor(() => domEval(popupCdp, `(() => {
        const cards = Array.from(document.querySelectorAll("#captures .capture"));
        return cards.length === 2
          && document.getElementById("tabAudio").classList.contains("active")
          && document.getElementById("masterInfo").hidden
          && cards.every((c) => c.dataset.source === "audio")
          && document.getElementById("countAudio").textContent === "2"
          && document.getElementById("countMaster").textContent === "1";
      })()`), 6000, "voltar para a aba de áudios", 150);
      return "2 aulas na aba Áudios, 1 na aba Playlist mestre (cartões únicos por aula)";
    });

    await step("popup: quando os metadados falham, mostra 'Aula sem título' sem inventar numeração nem mostrar ID/URL", async () => {
      const sharedTitle = "Gravações | O Gaijin Milionário";
      const now = Date.now();
      const keyA = E2E_ID_A.replace(/-/g, "");
      const keyU = E2E_ID_UNKNOWN.replace(/-/g, "");
      await setCatalog({
        [keyA]: catalogLesson(keyA, {
          id: E2E_ID_A,
          pageTitle: sharedTitle,
          metaUrl: `${hls.base}/${E2E_ID_A}/360p/audio.m3u8`,
          audios: { "360p": `${hls.base}/${E2E_ID_A}/360p/audio.m3u8` },
          firstSeenAt: now - 1000,
          lastSeenAt: now - 1000,
          lastCapturedAt: now - 1000,
        }),
        [keyU]: catalogLesson(keyU, {
          id: E2E_ID_UNKNOWN,
          pageTitle: sharedTitle,
          metaUrl: `${hls.base}/${E2E_ID_UNKNOWN}/720p/audio.m3u8`,
          audios: { "720p": `${hls.base}/${E2E_ID_UNKNOWN}/720p/audio.m3u8` },
          firstSeenAt: now - 500,
          lastSeenAt: now - 500,
          lastCapturedAt: now - 500,
        }),
      });
      const fallbackReady = `(() => {
        const cards = Array.from(document.querySelectorAll("#captures .capture"));
        if (cards.length !== 2) return false;
        const texts = cards.map((c) => ({
          key: c.dataset.key,
          title: c.querySelector(".capture-title").textContent,
          pending: c.querySelector(".capture-title").classList.contains("pending"),
          chips: Array.from(c.querySelectorAll('[data-action="quality"]')).map((x) => x.textContent),
        }));
        const a = texts.find((t) => t.key === ${J(keyA)});
        const u = texts.find((t) => t.key === ${J(keyU)});
        return !!a && !!u
          && a.title === ${J(META_A)} && a.chips.join(",") === "360p"
          && u.title === "Aula sem título" && !u.pending && u.chips.join(",") === "720p";
      })()`;
      await waitFor(() => domEval(popupCdp, fallbackReady), 12000, "fallback de metadados ausentes", 200);
      const order = await evaluate(popupCdp, `Array.from(document.querySelectorAll("#captures .capture")).map((c) => c.dataset.key)`);
      assert.deepEqual(order, [keyA, keyU], "a aula identificada fica antes da aula sem metadados");
      const allText = await text(popupCdp, "#captures");
      assert.ok(!allText.includes(E2E_ID_UNKNOWN) && !allText.includes(E2E_ID_A) && !allText.includes("http") && !allText.includes("m3u8"));
      assert.ok(!allText.includes("Gravação") && !allText.includes("Identificando"), `não deve ficar em numeração/pendente: ${allText}`);
      assert.ok(allText.includes("Aula sem título"));
      assert.ok(hls.oembedLog.includes(`${hls.base}/${E2E_ID_UNKNOWN}/720p/audio.m3u8`), "o oEmbed deveria ter sido consultado para a gravação sem metadados");
      return "título real + fallback 'Aula sem título'";
    });

    await step("popup: ordena #265 → #264 → #263 → sem título, busca por número/título, filtra as duas abas e explica a limitação", async () => {
      const now = Date.now();
      const ID265 = "66666666-6666-4666-8666-666666666666";
      const ID264 = "77777777-7777-4777-8777-777777777777";
      const ID263 = "88888888-8888-4888-8888-888888888888";
      const k265 = ID265.replace(/-/g, "");
      const k264 = ID264.replace(/-/g, "");
      const k263 = ID263.replace(/-/g, "");
      const T265 = "CALL #265 | TESTE, CPA, CAMPANHA E OFERTA";
      const T264 = "CALL #264 | Revisão de oferta";
      const T263 = "CALL #263 | Campanha antiga";
      await evaluate(optionsCdp, `(async () => { await chrome.storage.local.remove("recordingMeta:semmeta"); return true; })()`);
      await setCatalog({
        [k265]: catalogLesson(k265, {
          id: ID265,
          title: T265,
          thumbnail: `${hls.base}/thumb/joao.svg`,
          duration: 4766,
          author: "Expert João",
          uploadDate: "2026-12-22T18:07:34.000Z",
          metaSource: "panda",
          metaFetchedAt: now,
          metaUrl: `${hls.base}/${ID265}/720p/audio.m3u8`,
          masterUrl: `${hls.base}/${ID265}/playlist.m3u8`,
          audios: {
            "360p": `${hls.base}/${ID265}/360p/audio.m3u8`,
            "480p": `${hls.base}/${ID265}/480p/audio.m3u8`,
            "720p": `${hls.base}/${ID265}/720p/audio.m3u8`,
          },
          variantsAt: now,
          firstSeenAt: now - 1000,
          lastSeenAt: now - 1000,
          lastCapturedAt: now - 1000,
        }),
        [k264]: catalogLesson(k264, {
          id: ID264,
          title: T264,
          thumbnail: `${hls.base}/thumb/aula04.svg`,
          duration: 600,
          uploadDate: "2026-12-18T18:07:34.000Z",
          metaSource: "panda",
          metaFetchedAt: now,
          metaUrl: `${hls.base}/${ID264}/720p/audio.m3u8`,
          audios: { "720p": `${hls.base}/${ID264}/720p/audio.m3u8` },
          variantsAt: now,
          firstSeenAt: now - 2000,
          lastSeenAt: now - 2000,
          lastCapturedAt: now - 2000,
        }),
        [k263]: catalogLesson(k263, {
          id: ID263,
          title: T263,
          metaSource: "panda",
          metaFetchedAt: now,
          metaUrl: `${hls.base}/${ID263}/360p/audio.m3u8`,
          audios: { "360p": `${hls.base}/${ID263}/360p/audio.m3u8` },
          variantsAt: now,
          firstSeenAt: now - 3000,
          lastSeenAt: now - 3000,
          lastCapturedAt: now - 3000,
        }),
        semmeta: catalogLesson("semmeta", {
          pageTitle: "Gravações | Portal do curso",
          metaUrl: `${hls.base}/semmeta/audio.m3u8`,
          audios: { "720p": `${hls.base}/semmeta/audio.m3u8` },
          firstSeenAt: now + 5000,
          lastSeenAt: now + 5000,
          lastCapturedAt: now + 5000,
        }),
      });

      const catalogReady = `(() => {
        const cards = Array.from(document.querySelectorAll("#captures .capture"));
        if (cards.length !== 4) return false;
        const titles = cards.map((c) => c.querySelector(".capture-title").textContent);
        return titles.join("|") === ${J([T265, T264, T263, "Aula sem título"].join("|"))}
          && document.getElementById("countAudio").textContent === "4"
          && document.getElementById("countMaster").textContent === "1";
      })()`;
      await waitFor(() => domEval(popupCdp, catalogReady), 12000, "lista ordenada com 4 aulas", 200);
      const listed = await evaluate(popupCdp, `Array.from(document.querySelectorAll("#captures .capture")).map((c) => ({
        key: c.dataset.key,
        number: c.querySelector(".lesson-number").textContent,
        chips: Array.from(c.querySelectorAll('[data-action="quality"]')).map((x) => ({ label: x.textContent, pressed: x.getAttribute("aria-pressed") })),
      }))`);
      assert.deepEqual(listed.map((l) => l.number), ["#265", "#264", "#263", "Áudio"], "número decrescente e fallback 'Áudio' na sem título");
      assert.deepEqual(listed.map((l) => l.key), [k265, k264, k263, "semmeta"], "a aula sem metadados fica por último mesmo sendo a captura mais recente");
      assert.deepEqual(listed[0].chips, [
        { label: "720p", pressed: "true" },
        { label: "480p", pressed: "false" },
        { label: "360p", pressed: "false" },
      ]);

      const typeSearch = (value) => domEval(popupCdp, `(() => {
        const input = document.getElementById("search");
        input.value = ${J(value)};
        input.dispatchEvent(new Event("input", { bubbles: true }));
        return true;
      })()`);
      const snapshot = () => evaluate(popupCdp, `(() => ({
        cards: Array.from(document.querySelectorAll("#captures .capture")).map((c) => ({ key: c.dataset.key, source: c.dataset.source, title: c.querySelector(".capture-title").textContent })),
        countAudio: document.getElementById("countAudio").textContent,
        countMaster: document.getElementById("countMaster").textContent,
        searchHidden: document.getElementById("searchMeta").hidden,
        searchCount: document.getElementById("searchCount").textContent,
        clearHidden: document.getElementById("clearSearch").hidden,
        emptyHidden: document.getElementById("empty").hidden,
        emptyTitle: document.getElementById("emptyTitle").textContent,
        emptyText: document.getElementById("emptyText").textContent,
        masterInfoHidden: document.getElementById("masterInfo").hidden,
      }))()`);

      // Número ausente no catálogo local: explica a limitação.
      await typeSearch("10");
      let snap = await snapshot();
      assert.equal(snap.cards.length, 0);
      assert.equal(snap.emptyHidden, false);
      assert.equal(snap.emptyTitle, "Nenhuma aula salva com esse número.");
      assert.match(snap.emptyText, /catálogo local/);
      assert.match(snap.emptyText, /só guarda aulas já carregadas/);
      assert.equal(snap.searchHidden, false);
      assert.equal(snap.searchCount, "Mostrando 0 de 4 aulas");
      assert.equal(snap.countAudio, "0");
      assert.equal(snap.countMaster, "0");
      assert.equal(snap.clearHidden, false);

      // "call 265" acha a #265 e filtra as duas abas ao mesmo tempo.
      await typeSearch("call 265");
      snap = await snapshot();
      assert.deepEqual(snap.cards.map((c) => c.key), [k265]);
      assert.equal(snap.cards[0].title, T265);
      assert.equal(snap.emptyHidden, true);
      assert.equal(snap.searchHidden, false);
      assert.equal(snap.searchCount, "Mostrando 1 de 4 aulas");
      assert.equal(snap.countAudio, "1");
      assert.equal(snap.countMaster, "1");

      await domEval(popupCdp, `document.getElementById("tabMaster").click()`);
      await waitFor(() => domEval(popupCdp, `document.getElementById("tabMaster").classList.contains("active")`), 3000, "aba mestre com filtro", 100);
      snap = await snapshot();
      assert.deepEqual(snap.cards.map((c) => c.key), [k265]);
      assert.equal(snap.cards[0].source, "master");
      assert.equal(snap.masterInfoHidden, false);
      assert.equal(snap.countAudio, "1", "o contador da outra aba também reflete o filtro");
      assert.equal(snap.countMaster, "1");
      assert.equal(snap.searchCount, "Mostrando 1 de 1 aula");

      await domEval(popupCdp, `document.getElementById("tabAudio").click()`);
      await waitFor(() => domEval(popupCdp, `document.getElementById("tabAudio").classList.contains("active")`), 3000, "voltar para áudios", 100);

      // Busca sem acento e sem diferenciar maiúsculas.
      await typeSearch("revisao");
      snap = await snapshot();
      assert.deepEqual(snap.cards.map((c) => c.key), [k264]);
      assert.equal(snap.searchCount, "Mostrando 1 de 4 aulas");
      assert.equal(snap.countAudio, "1");
      assert.equal(snap.countMaster, "0");
      assert.equal(snap.emptyHidden, true);

      // Botão limpar devolve a lista inteira e o foco à busca.
      await domEval(popupCdp, `document.getElementById("clearSearch").click()`);
      await waitFor(() => domEval(popupCdp, `document.querySelectorAll("#captures .capture").length === 4`), 4000, "limpar busca", 100);
      snap = await snapshot();
      assert.equal(snap.searchHidden, true);
      assert.equal(snap.clearHidden, true);
      assert.equal(snap.emptyHidden, true);
      assert.equal(snap.countAudio, "4");
      assert.equal(snap.countMaster, "1");
      const cleared = await evaluate(popupCdp, `({ value: document.getElementById("search").value, focused: document.activeElement && document.activeElement.id })`);
      assert.deepEqual(cleared, { value: "", focused: "search" });

      // Atalho "/" foca a busca; Escape limpa.
      await domEval(popupCdp, `(() => { document.activeElement && document.activeElement.blur(); document.dispatchEvent(new KeyboardEvent("keydown", { key: "/", bubbles: true })); return true; })()`);
      assert.equal(await domEval(popupCdp, `document.activeElement && document.activeElement.id`), "search");
      await typeSearch("264");
      await waitFor(() => domEval(popupCdp, `document.querySelectorAll("#captures .capture").length === 1`), 3000, "busca por 264", 100);
      await domEval(popupCdp, `document.getElementById("search").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
      await waitFor(() => domEval(popupCdp, `document.querySelectorAll("#captures .capture").length === 4`), 3000, "Escape limpar busca", 100);

      // Seletor de qualidade na #265 (o download com a escolha já foi testado no primeiro passo do popup).
      await domEval(popupCdp, `document.querySelector('#captures .capture[data-key="${k265}"] [data-action="quality"][data-quality="360p"]').click()`);
      await waitFor(() => domEval(popupCdp, `(() => {
        const card = document.querySelector('#captures .capture[data-key="${k265}"]');
        const b = card && card.querySelector('[data-action="quality"][data-quality="360p"]');
        return !!b && b.getAttribute("aria-pressed") === "true" && b.classList.contains("active");
      })()`), 3000, "chip 360p selecionado", 100);
      return "4 aulas ordenadas, filtro nas duas abas, busca sem acento e limpeza";
    });

    await step("popup: botão Atualizar gira o ícone, fica ocupado e confirma com toast; catálogo persiste ao recarregar", async () => {
      const immediate = await evaluate(popupCdp, `(() => {
        const b = document.getElementById("refreshBtn");
        b.click();
        return { busy: b.classList.contains("is-refreshing"), aria: b.getAttribute("aria-busy"), disabled: b.disabled };
      })()`);
      assert.deepEqual(immediate, { busy: true, aria: "true", disabled: true }, "o clique em atualizar precisa dar feedback imediato");
      await waitFor(() => domEval(popupCdp, `(() => {
        const b = document.getElementById("refreshBtn");
        const t = document.getElementById("toast");
        return !b.classList.contains("is-refreshing")
          && !b.disabled
          && b.getAttribute("aria-busy") === null
          && t.classList.contains("show")
          && t.classList.contains("ok")
          && t.textContent === "Lista atualizada — 4 aulas";
      })()`), 6000, "fim do refresh manual com toast", 100);

      // Recarregar o popup relê o catálogo persistente (chrome.storage.local).
      await domEval(popupCdp, `(() => { setTimeout(() => location.reload(), 50); return true; })()`);
      await sleep(600);
      await waitFor(() => domEval(popupCdp, `(() => {
        if (document.readyState !== "complete") return false;
        const cards = Array.from(document.querySelectorAll("#captures .capture"));
        return cards.length === 4
          && cards[0].querySelector(".capture-title").textContent === "CALL #265 | TESTE, CPA, CAMPANHA E OFERTA"
          && document.getElementById("countAudio").textContent === "4"
          && document.getElementById("tabAudio").classList.contains("active");
      })()`), 10000, "popup recarregado com o catálogo persistido", 200);
      return "spinner + aria-busy + toast e catálogo persistente após recarregar";
    });

    await step("popup: botão Limpar concluídos e estado vazio sem aulas", async () => {
      await waitFor(() => domEval(popupCdp, `!document.getElementById("clearFinished").disabled`), 5000, "botão limpar habilitado", 150);
      await domEval(popupCdp, `document.getElementById("clearFinished").click()`);
      await waitFor(async () => {
        const state = await getState(optionsCdp);
        return state.jobs.length === 0;
      }, 6000, "fila limpa pelo popup", 180);
      await waitFor(() => domEval(popupCdp, `document.getElementById("jobs").querySelector(".jobs-empty") !== null`), 6000, "estado vazio da fila no popup", 200);
      assert.equal(await domEval(popupCdp, `document.getElementById("clearFinished").disabled`), true);

      // Sem aulas no catálogo → mostra o recado de "dê play na aula".
      await evaluate(optionsCdp, `(async () => { await chrome.storage.local.remove("lessonCatalog"); return true; })()`);
      await waitFor(() => domEval(popupCdp, `(() => {
        return document.getElementById("empty").hidden === false
          && document.querySelectorAll("#captures .capture").length === 0
          && document.getElementById("emptyTitle").textContent === "Nenhuma aula capturada ainda."
          && document.getElementById("countAudio").textContent === "0"
          && document.getElementById("countMaster").textContent === "0";
      })()`), 8000, "estado vazio de aulas", 250);
      // Fecha a aba do popup.
      await evaluate(optionsCdp, `chrome.tabs.remove(${popupTabId}).catch(() => {})`).catch(() => {});
      return null;
    });

    console.log(`\nTudo certo: ${results.length} verificações de ponta a ponta passaram.`);
  } catch (error) {
    failed = true;
    console.error("\nFALHOU:", error && error.stack ? error.stack : error);
    if (logs.length) {
      console.error("\n--- últimas linhas de console da extensão ---");
      for (const line of logs.slice(-40)) console.error("  " + line);
    }
    try {
      const state = await getState(optionsCdp || swCdp);
      console.error("\n--- estado dos jobs ---");
      console.error(J((state.jobs || []).slice(0, 8).map((j) => ({ name: j.name, status: j.status, error: j.error, code: j.code, progress: j.progress, resume: j.resume })), null, 2));
      console.error("\n--- histórico ---");
      console.error(J((state.history || []).slice(0, 8).map((h) => ({ name: h.name, destination: h.destination, folder: h.folder })), null, 2));
      console.error("\n--- aulas no catálogo ---");
      console.error(J((state.lessons || []).slice(0, 8).map((l) => ({ key: l.key, title: l.title, duration: l.duration, uploadDate: l.uploadDate, qualities: (l.qualities || []).map((q) => q.quality), masterUrl: l.masterUrl, metaSource: l.metaSource, metaPending: l.metaPending })), null, 2));
    } catch (e) {
      console.error("(não consegui ler o estado:", e.message, ")");
    }
  } finally {
    try { if (swCdp) swCdp.close(); } catch (e) { /* ignora */ }
    try { if (optionsCdp) optionsCdp.close(); } catch (e) { /* ignora */ }
    try { if (popupCdp) popupCdp.close(); } catch (e) { /* ignora */ }
    try { if (chromeProcess) chromeProcess.kill(); } catch (e) { /* ignora */ }
    await sleep(400);
    try { if (hls) await hls.close(); } catch (e) { /* ignora */ }
    try { if (drive) await drive.close(); } catch (e) { /* ignora */ }
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (e) { /* ignora */ }
  }

  if (failed) process.exit(1);
}

main().catch((error) => {
  console.error("Erro inesperado:", error);
  process.exit(1);
});
