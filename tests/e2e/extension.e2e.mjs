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
      if (/\/aula\/(?:audio|master)\.m3u8(?:\?|$)/.test(target)) {
        entry = { title: `${META_AULA}.mp4`, duration: 36, thumb: ["Panda Áudio", "#4c1d95"] };
      } else if (/\/popup\/audio\.m3u8(?:\?|$)/.test(target)) {
        entry = { title: `${META_POPUP}.mp4`, duration: 726, thumb: ["Expert João", "#0369a1"] };
      } else if (target.includes(E2E_ID_A)) {
        entry = { title: `${META_A}.mp4`, duration: 900, thumb: ["Expert João", "#0369a1"] };
      } else if (target.includes(E2E_ID_B)) {
        entry = { title: `${META_B}.mp4`, duration: 5400, thumb: ["Aula 04", "#b45309"] };
      }
      if (!entry) {
        res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
        res.end('{"erro":"sem metadados"}');
        return;
      }
      const host = req.headers.host || "127.0.0.1";
      const slug = target.includes(E2E_ID_B) ? "aula04" : target.includes(E2E_ID_A) || /\/popup\//.test(target) ? "joao" : "aula";
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify({
        title: entry.title,
        thumbnail_url: `http://${host}/thumb/${slug}.svg`,
        duration: entry.duration,
        author_name: target.includes(E2E_ID_A) || target.includes(E2E_ID_B) ? "Expert João" : "",
      }));
      return;
    }
    if (p.startsWith("/thumb/")) {
      const label = p.includes("joao") ? "Expert João" : p.includes("aula04") ? "Aula 04" : "Panda Áudio";
      const color = p.includes("joao") ? "#0369a1" : p.includes("aula04") ? "#b45309" : "#4c1d95";
      res.writeHead(200, { "Content-Type": "image/svg+xml; charset=utf-8", "Cache-Control": "no-store" });
      res.end(thumbSvg(label, color));
      return;
    }
    if (p === "/aula/master.m3u8") {
      res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
      res.end(`#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Audio",URI="audio.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=64000,AUDIO="aud"
video.m3u8
`);
      return;
    }
    if (p === "/aula/audio.m3u8" || p === "/popup/audio.m3u8") {
      res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
      res.end(`#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:12
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-MAP:URI="audio.m4s",BYTERANGE="800@0"
#EXTINF:12.0,
#EXT-X-BYTERANGE:500000@800
audio.m4s
#EXTINF:12.0,
#EXT-X-BYTERANGE:500000@500800
audio.m4s
#EXTINF:12.0,
#EXT-X-BYTERANGE:${aula.byteLength - 1000800}@1000800
audio.m4s
#EXT-X-ENDLIST
`);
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
      assert.equal(manifest.version, "2.2.0");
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
      await evaluate(optionsCdp, `(async () => { await chrome.storage.local.remove("driveAuth"); return true; })()`);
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
    await step("captura por aba: audio.m3u8 e master.m3u8 entram; video.m3u8 é ignorado", async () => {
      const tab = await evaluate(optionsCdp, `chrome.tabs.create({ url: ${J(`${hls.base}/player`)}, active: true })`);
      let stored = null;
      let found = null;
      try {
        found = await waitFor(async () => {
          stored = await evaluate(optionsCdp, `(async () => (await chrome.storage.session.get("tab_${tab.id}"))["tab_${tab.id}"] || null)()`);
          const captures = (stored && stored.captures) || [];
          const audio = captures.find((c) => c.url.endsWith("/aula/audio.m3u8"));
          const master = captures.find((c) => c.url.endsWith("/aula/master.m3u8"));
          const ready = audio && master
            && audio.metaSource === "panda" && master.metaSource === "panda"
            && audio.title === META_AULA && master.title === META_AULA
            && audio.thumbnail === `${hls.base}/thumb/aula.svg`
            && master.thumbnail === `${hls.base}/thumb/aula.svg`
            && audio.duration === 36 && master.duration === 36;
          return ready ? captures : null;
        }, 12000, "capturas da aba do player (com metadados e duração)", 200);
      } finally {
        await evaluate(optionsCdp, `chrome.tabs.remove(${tab.id}).catch(() => {})`).catch(() => {});
      }
      const urls = found.map((c) => c.url);
      assert.ok(urls.some((u) => u.endsWith("/aula/audio.m3u8")), "audio.m3u8 deveria ter sido capturado");
      assert.ok(urls.some((u) => u.endsWith("/aula/master.m3u8")), "master.m3u8 deveria ter sido capturado");
      assert.ok(!urls.some((u) => u.includes("video.m3u8")), "video.m3u8 não pode ser capturado");
      assert.equal(found.find((c) => c.url.endsWith("/aula/audio.m3u8")).kind, "audio");
      const audioCapture = found.find((c) => c.url.endsWith("/aula/audio.m3u8"));
      const masterCapture = found.find((c) => c.url.endsWith("/aula/master.m3u8"));
      assert.equal(audioCapture.title, META_AULA, "o título real deveria vir do oEmbed da Panda");
      assert.equal(masterCapture.title, META_AULA, "áudio e playlist mestre da mesma gravação recebem o mesmo título real");
      assert.equal(audioCapture.metaSource, "panda");
      assert.equal(audioCapture.thumbnail, `${hls.base}/thumb/aula.svg`);
      assert.equal(masterCapture.thumbnail, `${hls.base}/thumb/aula.svg`);
      assert.equal(audioCapture.duration, 36, "a duração viria dos metadados oficiais");
      assert.equal(masterCapture.duration, 36);
      assert.ok(hls.oembedLog.some((u) => u.endsWith("/aula/audio.m3u8") || u.endsWith("/aula/master.m3u8")), "o oEmbed simulado deveria ter sido consultado");
      return `${found.length} capturas com título real, miniatura e duração (36 s)`;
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
    await step("popup: captura aparece, nome é editável, baixar pelo botão salva no OPFS e a fila atualiza", async () => {
      const created = await evaluate(optionsCdp, `chrome.tabs.create({ url: ${J(popupUrl)}, active: true })`);
      popupTabId = created.id;
      const popupTarget = await waitForTarget(cdpPort, (t) => t.type === "page" && t.url.startsWith(popupUrl), 8000, "aba do popup");
      popupCdp = await connectWithLogs("popup", popupTarget.webSocketDebuggerUrl);
      await waitFor(() => domEval(popupCdp, `document.readyState === "complete" && !!document.getElementById("captures")`), 8000, "popup carregar", 150);

      // Simula uma captura antiga (sem metadados) da aba do popup, como se o
      // player tivesse tocado nela. O título genérico deve dar lugar ao real.
      const genericTitle = "Gravações | Portal do curso";
      await evaluate(optionsCdp, `(async () => {
        await chrome.storage.session.set({ ${J(`tab_${popupTabId}`)}: { captures: [{ url: ${J(`${hls.base}/popup/audio.m3u8`)}, kind: "audio", ts: Date.now(), title: ${J(genericTitle)}, pageTitle: ${J(genericTitle)}, quality: "720p" }] } });
        return true;
      })()`);
      await waitFor(() => domEval(popupCdp, `(() => {
        const card = document.querySelector("#captures .capture");
        if (!card) return false;
        const title = card.querySelector(".capture-title").textContent;
        const img = card.querySelector(".capture-thumb img");
        const input = document.getElementById("name");
        return title === ${J(META_POPUP)}
          && !!img && img.complete && img.naturalWidth > 0
          && input.value === "Expert João - Aula 02 - Configurando o Panda";
      })()`), 10000, "card de captura com título real e miniatura", 200);
      assert.match(await text(popupCdp, "#captures .capture .pill"), /ÁUDIO/);
      assert.match(await text(popupCdp, "#captures .capture .pill"), /720p/);
      assert.equal(await text(popupCdp, "#captures .capture .capture-title"), META_POPUP);
      const subPopup = await text(popupCdp, "#captures .capture .capture-sub");
      assert.match(subPopup, /12 min/);
      assert.match(subPopup, /Pronto para baixar/);
      const thumbInfo = await evaluate(popupCdp, `(() => {
        const img = document.querySelector("#captures .capture .capture-thumb img");
        return img ? { src: img.getAttribute("src"), width: img.naturalWidth, height: img.naturalHeight } : null;
      })()`);
      assert.equal(thumbInfo && thumbInfo.src, `${hls.base}/thumb/joao.svg`);
      assert.ok(thumbInfo && thumbInfo.width > 0, "a miniatura deveria ter carregado no cartão");
      // A URL crua não aparece mais na interface (só continua no botão Copiar URL).
      assert.equal(await domEval(popupCdp, `document.querySelectorAll("#captures .capture-url").length`), 0);
      const capturesText = await text(popupCdp, "#captures");
      assert.ok(!capturesText.includes("audio.m3u8") && !capturesText.includes("http") && !capturesText.includes("Gravações | Portal"), `a captura não deveria mostrar URL nem título genérico: ${capturesText}`);
      assert.ok(!capturesText.includes("Gravação"), "não deve aparecer rótulo numerado");
      assert.equal(await domEval(popupCdp, `document.getElementById("tabAudio").classList.contains("active")`), true);
      assert.equal(await domEval(popupCdp, `document.getElementById("tabMaster").classList.contains("active")`), false);
      assert.equal(await domEval(popupCdp, `document.getElementById("empty").hidden`), true);
      assert.equal(await domEval(popupCdp, `document.getElementById("destLocal").classList.contains("active")`), true);
      assert.match(await text(popupCdp, "#destInfo"), /PastaTeste/);
      assert.equal(await domEval(popupCdp, `document.getElementById("jobs").querySelector(".job.done") !== null || document.getElementById("jobs").querySelector(".jobs-empty") !== null`), true);

      // Nome editável + botão de baixar.
      await domEval(popupCdp, `(() => {
        const input = document.getElementById("name");
        input.value = "Aula pelo Popup";
        input.dispatchEvent(new Event("input", { bubbles: true }));
        document.querySelector('#captures [data-action="download"]').click();
        return true;
      })()`);
      const finished = await waitFor(async () => {
        const state = await getState(optionsCdp);
        return (state.jobs || []).find((j) => j.name === "Aula pelo Popup" && j.status === "done");
      }, 30000, "download iniciado pelo popup");
      assert.equal(finished.sourceTitle, META_POPUP, "o job deveria guardar o título real vindo dos metadados");
      assert.equal(finished.quality, "720p");
      const savedHistory = (await getState(optionsCdp)).history[0];
      assert.equal(savedHistory.sourceTitle, META_POPUP);
      assert.equal(savedHistory.quality, "720p");
      await waitFor(() => domEval(popupCdp, `(() => { const done = Array.from(document.querySelectorAll("#jobs .job.done")).map((e) => e.querySelector(".job-name").textContent); return done.includes("Aula pelo Popup.m4a"); })()`), 10000, "job concluído aparecer no popup", 250);
      const status = await text(popupCdp, "#jobs .job.done .job-status");
      assert.equal(status, "Pronto");
      assert.match(await text(popupCdp, "#jobs .job.done .job-origin"), new RegExp(`Origem: ${META_POPUP.replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&")} • 720p`));
      const jobsText = await text(popupCdp, "#jobs");
      assert.ok(!jobsText.includes("audio.m3u8") && !jobsText.includes("http"), `a fila não deveria mostrar a URL: ${jobsText}`);
      const file = await opfsFileInfo(optionsCdp, "PastaTeste", "Aula pelo Popup.m4a");
      assert.equal(file.exists, true);
      assert.equal(file.hash, sha256(hls.aula));
      return "captura → clique → arquivo salvo";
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
      await evaluate(optionsCdp, `(async () => {
        await chrome.storage.session.set({ ${J(`tab_${popupTabId}`)}: { captures: [
          { url: ${J(`${hls.base}/${E2E_ID_A}/360p/audio.m3u8`)}, kind: "audio", ts: ${now - 1000}, title: ${J(sharedTitle)}, pageTitle: ${J(sharedTitle)}, quality: "360p" },
          { url: ${J(`${hls.base}/${E2E_ID_A}/playlist.m3u8`)}, kind: "master", ts: ${now - 2000}, title: ${J(sharedTitle)}, pageTitle: ${J(sharedTitle)} },
          { url: ${J(`${hls.base}/${E2E_ID_B}/720p/audio.m3u8`)}, kind: "audio", ts: ${now - 300000}, title: ${J(sharedTitle)}, pageTitle: ${J(sharedTitle)}, quality: "720p" },
        ] } });
        return true;
      })()`);
      const cardsReady = `(() => {
        const cards = Array.from(document.querySelectorAll("#captures .capture"));
        if (cards.length !== 2) return false;
        const titles = cards.map((c) => c.querySelector(".capture-title").textContent);
        const imgsOk = cards.every((c) => { const img = c.querySelector(".capture-thumb img"); return !!img && img.complete && img.naturalWidth > 0; });
        return titles.includes(${J(META_A)}) && titles.includes(${J(META_B)}) && imgsOk
          && document.getElementById("countAudio").textContent === "2"
          && document.getElementById("countMaster").textContent === "1"
          && document.getElementById("tabAudio").classList.contains("active")
          && document.getElementById("tabAudio").getAttribute("aria-selected") === "true"
          && !document.getElementById("tabMaster").classList.contains("active")
          && document.getElementById("masterInfo").hidden;
      })()`;
      await waitFor(() => domEval(popupCdp, cardsReady), 10000, "cartões com títulos reais, miniaturas e abas", 200);
      const cards = await evaluate(popupCdp, `Array.from(document.querySelectorAll("#captures .capture")).map((el) => ({
        pill: el.querySelector(".pill").textContent,
        title: el.querySelector(".capture-title").textContent,
        sub: el.querySelector(".capture-sub").textContent,
        thumb: el.querySelector(".capture-thumb img") ? el.querySelector(".capture-thumb img").getAttribute("src") : "",
      }))`);
      assert.deepEqual(cards.map((c) => c.pill), ["ÁUDIO • 360p", "ÁUDIO • 720p"]);
      assert.deepEqual(cards.map((c) => c.title), [META_A, META_B]);
      assert.match(cards[0].sub, /Expert João/);
      assert.match(cards[0].sub, /15 min/);
      assert.match(cards[0].sub, /Pronto para baixar/);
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
          && cards[0].querySelector(".capture-title").textContent === ${J(META_A)};
      })()`;
      await waitFor(() => domEval(popupCdp, masterReady), 6000, "aba da playlist mestre", 150);
      assert.equal(await text(popupCdp, "#captures .capture .pill"), "PLAYLIST MESTRE");
      assert.equal(await text(popupCdp, "#captures .capture .capture-sub"), "Expert João • 15 min • Índice do player: não tem som.");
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
          && cards.every((c) => c.querySelector(".pill").textContent.startsWith("ÁUDIO"));
      })()`), 6000, "voltar para a aba de áudios", 150);
      return "2 áudios na aba Áudios, 1 mestre na aba Playlist mestre";
    });

    await step("popup: quando os metadados falham, mostra 'Aula sem título' sem inventar numeração nem mostrar ID/URL", async () => {
      const sharedTitle = "Gravações | O Gaijin Milionário";
      const now = Date.now();
      await evaluate(optionsCdp, `(async () => {
        await chrome.storage.session.set({ ${J(`tab_${popupTabId}`)}: { captures: [
          { url: ${J(`${hls.base}/${E2E_ID_A}/360p/audio.m3u8`)}, kind: "audio", ts: ${now - 1000}, title: ${J(sharedTitle)}, pageTitle: ${J(sharedTitle)}, quality: "360p" },
          { url: ${J(`${hls.base}/${E2E_ID_UNKNOWN}/720p/audio.m3u8`)}, kind: "audio", ts: ${now - 2000}, title: ${J(sharedTitle)}, pageTitle: ${J(sharedTitle)}, quality: "720p" },
        ] } });
        return true;
      })()`);
      const fallbackReady = `(() => {
        const cards = Array.from(document.querySelectorAll("#captures .capture"));
        if (cards.length !== 2) return false;
        const texts = cards.map((c) => ({ title: c.querySelector(".capture-title").textContent, pill: c.querySelector(".pill").textContent }));
        return texts.some((c) => c.title === ${J(META_A)} && c.pill === "ÁUDIO • 360p")
          && texts.some((c) => c.title === "Aula sem título" && c.pill === "ÁUDIO • 720p");
      })()`;
      await waitFor(() => domEval(popupCdp, fallbackReady), 12000, "fallback de metadados ausentes", 200);
      const allText = await text(popupCdp, "#captures");
      assert.ok(!allText.includes(E2E_ID_UNKNOWN) && !allText.includes(E2E_ID_A) && !allText.includes("http") && !allText.includes("m3u8"));
      assert.ok(!allText.includes("Gravação") && !allText.includes("Identificando"), `não deve ficar em numeração/pendente: ${allText}`);
      assert.ok(allText.includes("Aula sem título"));
      assert.ok(hls.oembedLog.includes(`${hls.base}/${E2E_ID_UNKNOWN}/720p/audio.m3u8`), "o oEmbed deveria ter sido consultado para a gravação sem metadados");
      return "título real + fallback 'Aula sem título'";
    });

    await step("popup: botão Limpar concluídos e estado vazio sem capturas", async () => {
      await waitFor(() => domEval(popupCdp, `!document.getElementById("clearFinished").disabled`), 5000, "botão limpar habilitado", 150);
      await domEval(popupCdp, `document.getElementById("clearFinished").click()`);
      await waitFor(async () => {
        const state = await getState(optionsCdp);
        return state.jobs.length === 0;
      }, 6000, "fila limpa pelo popup", 180);
      await waitFor(() => domEval(popupCdp, `document.getElementById("jobs").querySelector(".jobs-empty") !== null`), 6000, "estado vazio da fila no popup", 200);
      assert.equal(await domEval(popupCdp, `document.getElementById("clearFinished").disabled`), true);

      // Sem capturas na aba → mostra o recado de "dê play na aula".
      await evaluate(optionsCdp, `(async () => { await chrome.storage.session.remove("tab_${popupTabId}"); return true; })()`);
      await waitFor(() => domEval(popupCdp, `document.getElementById("empty").hidden === false && document.querySelectorAll("#captures .capture").length === 0`), 8000, "estado vazio de capturas", 250);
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
