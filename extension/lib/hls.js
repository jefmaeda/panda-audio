// Parser e downloader HLS próprio (sem ffmpeg e sem bibliotecas de terceiros).
// Lê playlists mestre/mídia, escolhe a faixa de áudio, baixa por byte range ou
// por segmentos, descriptografa AES-128 (WebCrypto) e salva em um "sink" (arquivo temporário).

export class DownloadError extends Error {
  constructor(message, code = "DOWNLOAD_ERROR", status = 0) {
    super(message);
    this.name = "DownloadError";
    this.code = code;
    this.status = status;
  }
}

export class HttpError extends DownloadError {
  constructor(status, message) {
    super(message || httpMessage(status), status === 401 || status === 403 ? "URL_EXPIRED" : "HTTP_ERROR", status);
    this.name = "HttpError";
  }
}

export function httpMessage(status) {
  if (status === 401 || status === 403) {
    return `O servidor recusou o acesso (HTTP ${status}). A URL provavelmente expirou: volte à aula, dê play e capture de novo.`;
  }
  if (status === 404) return "O servidor respondeu 404 (não encontrado). A URL pode ter expirado.";
  if (status === 416) return "O servidor recusou o trecho pedido (HTTP 416).";
  if (status === 429) return "O servidor pediu para desacelerar (HTTP 429). Tente novamente em instantes.";
  if (status >= 500) return `O servidor da aula está com problemas (HTTP ${status}). Tente novamente em instantes.`;
  return `O servidor respondeu HTTP ${status}.`;
}

function abortError() {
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

// ---------------------------------------------------------------------------
// Leitura das playlists
// ---------------------------------------------------------------------------

export function parseAttrs(line) {
  const attrs = {};
  const body = line.includes(":") ? line.slice(line.indexOf(":") + 1) : "";
  const re = /([A-Z0-9-]+)=("([^"]*)"|[^,]*)/g;
  let m;
  while ((m = re.exec(body))) {
    attrs[m[1]] = (m[3] !== undefined ? m[3] : m[2]).trim();
  }
  return attrs;
}

export function parseByterange(value, lastEnd = 0) {
  const text = String(value || "").trim();
  if (text.includes("@")) {
    const [lengthS, offsetS] = text.split("@", 1 + 1);
    return { length: Number(lengthS), offset: Number(offsetS) };
  }
  return { length: Number(text), offset: Number(lastEnd || 0) };
}

function linesOf(text) {
  return String(text || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function resolveUrl(baseUrl, value) {
  try {
    return new URL(value, baseUrl).toString();
  } catch (e) {
    throw new DownloadError(`URL inválida na playlist: ${value}`);
  }
}

export function isMasterPlaylist(text) {
  return linesOf(text).some(
    (line) => line.startsWith("#EXT-X-STREAM-INF") || line.startsWith("#EXT-X-MEDIA:")
  );
}

function qualityFromUrl(url) {
  try {
    const match = new URL(url).pathname.match(/(?:^|[\/_-])(\d{3,4}p)(?=[\/_.-]|$)/i);
    return match ? match[1].toLowerCase() : "";
  } catch (e) {
    return "";
  }
}

function qualityFromAttrs(attrs) {
  const text = `${(attrs && attrs.NAME) || ""} ${(attrs && attrs["GROUP-ID"]) || ""}`;
  const match = text.match(/(\d{3,4})p?\b/i);
  if (match && /p\b/i.test(match[0])) return `${match[1]}p`.toLowerCase();
  if (match && /^\s*\d{3,4}\s*$/.test(String((attrs && attrs.NAME) || ""))) return `${match[1]}p`;
  return "";
}

function qualityValue(quality) {
  const match = String(quality || "").match(/(\d{3,4})/);
  return match ? Number(match[1]) : 0;
}

// Todas as faixas de áudio declaradas na playlist mestre (ex.: 360p, 480p e
// 720p da Panda), na ordem em que aparecem, com a qualidade de cada uma.
export function parseMasterAudioVariants(text, baseUrl) {
  const variants = [];
  const seen = new Set();
  for (const line of linesOf(text)) {
    if (!line.startsWith("#EXT-X-MEDIA:")) continue;
    const attrs = parseAttrs(line);
    if (String(attrs.TYPE || "").toUpperCase() !== "AUDIO" || !attrs.URI) continue;
    let url;
    try {
      url = resolveUrl(baseUrl, attrs.URI);
    } catch (e) {
      continue;
    }
    if (seen.has(url)) continue;
    seen.add(url);
    const quality = qualityFromUrl(url) || qualityFromAttrs(attrs);
    variants.push({
      url,
      quality,
      name: String(attrs.NAME || ""),
      language: String(attrs.LANGUAGE || ""),
      default: String(attrs.DEFAULT || "").toUpperCase() === "YES",
    });
  }
  return variants;
}

export function parseMaster(text, baseUrl, options = {}) {
  const lines = linesOf(text);
  const wanted = String(options.quality || "").trim().toLowerCase();

  // Se existir faixa de áudio dedicada, é ela que queremos: a da qualidade
  // pedida ou, sem pedido, a de maior qualidade (empate mantém a ordem).
  const variants = parseMasterAudioVariants(text, baseUrl);
  if (variants.length) {
    if (wanted) {
      const hit = variants.find((variant) => variant.quality === wanted);
      if (hit) return hit.url;
    }
    const ranked = variants
      .map((variant, index) => ({ ...variant, index, rank: qualityValue(variant.quality) }))
      .sort((a, b) => b.rank - a.rank || a.index - b.index);
    return ranked[0].url;
  }

  // Senão, pega a primeira variante (pode ser vídeo+áudio).
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].startsWith("#EXT-X-STREAM-INF")) continue;
    for (let j = i + 1; j < lines.length; j += 1) {
      if (!lines[j].startsWith("#")) return resolveUrl(baseUrl, lines[j]);
    }
  }

  throw new DownloadError("A playlist mestre não tem faixa de áudio nem de vídeo.", "NO_MEDIA");
}

export function parseMedia(text, baseUrl) {
  const lines = linesOf(text);

  let duration = 0;
  let initUrl = null;
  let initRange = null;
  let currentKey = null;
  let mediaSequence = 0;
  let pendingRange = null;
  const lastEnd = new Map();
  const segments = [];

  for (const line of lines) {
    if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
      const parsed = Number(line.split(":").slice(1).join(":").trim());
      mediaSequence = Number.isFinite(parsed) ? parsed : 0;
    } else if (line.startsWith("#EXT-X-MAP:")) {
      const attrs = parseAttrs(line);
      if (attrs.URI) {
        initUrl = resolveUrl(baseUrl, attrs.URI);
        if (attrs.BYTERANGE) initRange = parseByterange(attrs.BYTERANGE, 0);
      }
    } else if (line.startsWith("#EXT-X-KEY:")) {
      const attrs = parseAttrs(line);
      const method = String(attrs.METHOD || "NONE").toUpperCase();
      if (method === "NONE") {
        currentKey = null;
      } else if (method === "AES-128") {
        if (!attrs.URI) throw new DownloadError("Playlist AES-128 sem URI da chave.");
        currentKey = {
          method,
          uri: resolveUrl(baseUrl, attrs.URI),
          iv: attrs.IV || null,
        };
      } else {
        throw new DownloadError(
          `Este áudio usa proteção ${method}, que não é suportada. O projeto não contorna DRM.`,
          "DRM_UNSUPPORTED"
        );
      }
    } else if (line.startsWith("#EXTINF:")) {
      const value = parseFloat(line.slice("#EXTINF:".length).split(",")[0]);
      if (Number.isFinite(value)) duration += value;
    } else if (line.startsWith("#EXT-X-BYTERANGE:")) {
      pendingRange = line.slice("#EXT-X-BYTERANGE:".length).trim();
    } else if (!line.startsWith("#")) {
      const url = resolveUrl(baseUrl, line);
      let length = null;
      let offset = null;
      if (pendingRange) {
        const range = parseByterange(pendingRange, lastEnd.get(url) || 0);
        length = range.length;
        offset = range.offset;
        lastEnd.set(url, offset + length);
      }

      let key = null;
      if (currentKey) {
        key = { ...currentKey };
        if (!key.iv) {
          // Pela especificação HLS, sem IV explícito usa-se o número de sequência.
          key.iv = `0x${mediaSequence.toString(16).padStart(32, "0")}`;
        }
      }

      segments.push({ url, length, offset, key });
      pendingRange = null;
      mediaSequence += 1;
    }
  }

  if (!segments.length) {
    throw new DownloadError("A playlist não contém segmentos de áudio.", "NO_SEGMENTS");
  }

  let totalBytes = 0;
  if (initRange) totalBytes = Math.max(totalBytes, initRange.offset + initRange.length);
  for (const seg of segments) {
    if (seg.length !== null && seg.offset !== null) {
      totalBytes = Math.max(totalBytes, seg.offset + seg.length);
    }
  }

  return {
    mediaUrl: segments[0].url,
    initUrl,
    initRange,
    segments,
    duration,
    encrypted: segments.some((s) => !!s.key),
    totalBytes,
  };
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

function networkMessage(error) {
  return `Não consegui conectar ao servidor da aula. Verifique a internet e tente de novo. (${error && error.message ? error.message : "falha de rede"})`;
}

async function readText(url, opts = {}) {
  const res = await fetchWithRetry(
    url,
    {
      method: "GET",
      headers: { Accept: "application/vnd.apple.mpegurl, application/x-mpegURL, */*" },
      signal: opts.signal,
      cache: "no-store",
    },
    opts
  );
  return res.text();
}

export async function fetchWithRetry(url, init = {}, opts = {}) {
  const fetchImpl = opts.fetchImpl || fetch;
  const maxRetries = opts.maxRetries === undefined ? 2 : opts.maxRetries;
  let lastError = null;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    checkAbort(opts.signal);
    try {
      const res = await fetchImpl(url, init);
      if (res.ok || res.status === 206 || res.status === 416) return res;
      if (res.status === 401 || res.status === 403) throw new HttpError(res.status);
      if (res.status === 429 || res.status >= 500) {
        lastError = new HttpError(res.status);
        try {
          if (res.body) await res.body.cancel();
        } catch (e) {
          // ignora
        }
      } else {
        throw new HttpError(res.status);
      }
    } catch (error) {
      if (isAbortError(error) || error instanceof HttpError) {
        if (error instanceof HttpError && (error.status === 401 || error.status === 403 || error.status < 429)) {
          throw error;
        }
        lastError = error;
      } else if (error && error.name === "AbortError") {
        throw error;
      } else {
        lastError = error;
      }
    }

    if (attempt < maxRetries) {
      const wait = 500 * (attempt + 1);
      if (typeof opts.onRetry === "function") {
        try { opts.onRetry(attempt + 1, wait); } catch (e) { /* ignora */ }
      }
      await sleep(wait);
    }
  }

  if (lastError instanceof DownloadError) throw lastError;
  throw new DownloadError(networkMessage(lastError), "NETWORK");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseContentRange(value) {
  const m = /bytes\s+(\d+)-(\d+)\/(\d+|\*)/i.exec(value || "");
  if (!m) return null;
  return {
    start: Number(m[1]),
    end: Number(m[2]),
    total: m[3] === "*" ? 0 : Number(m[3]),
  };
}

export async function loadMediaInfo(url, opts = {}) {
  let current = String(url || "").trim();
  try {
    const parsed = new URL(current);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("scheme");
    }
  } catch (e) {
    throw new DownloadError("A URL do áudio precisa começar com https://.", "BAD_URL");
  }

  if (/\/video[^/]*\.m3u8$/i.test(new URL(current).pathname)) {
    throw new DownloadError(
      "Essa é a playlist de vídeo (video.m3u8). Capture a URL do audio.m3u8 para baixar só o áudio.",
      "VIDEO_PLAYLIST"
    );
  }

  for (let depth = 0; depth < 4; depth += 1) {
    const text = await readText(current, opts);
    if (!isMasterPlaylist(text)) {
      return parseMedia(text, current);
    }
    const next = parseMaster(text, current, { quality: opts.quality });
    if (opts.log) opts.log("Playlist mestre encontrada; seguindo para a faixa de áudio.");
    current = next;
  }

  throw new DownloadError("Não foi possível chegar à playlist de áudio.", "NO_MEDIA");
}

// ---------------------------------------------------------------------------
// Planejamento e download
// ---------------------------------------------------------------------------

export function planDownload(info) {
  const sameUrl = new Set(info.segments.map((s) => s.url)).size === 1;
  const allRanges = info.segments.every((s) => s.length !== null && s.offset !== null);
  const noRanges = info.segments.every((s) => s.length === null);

  if (!info.encrypted && sameUrl && allRanges) {
    const ranges = [];
    if (info.initUrl === info.segments[0].url && info.initRange) {
      ranges.push([info.initRange.offset, info.initRange.length]);
    }
    for (const seg of info.segments) ranges.push([seg.offset, seg.length]);
    ranges.sort((a, b) => a[0] - b[0]);

    let contiguous = ranges.length > 0 && ranges[0][0] === 0;
    for (let i = 0; i < ranges.length - 1 && contiguous; i += 1) {
      if (ranges[i][0] + ranges[i][1] !== ranges[i + 1][0]) contiguous = false;
    }
    if (contiguous) {
      const last = ranges[ranges.length - 1];
      return { mode: "single", url: info.segments[0].url, total: last[0] + last[1] };
    }
  }

  if (!info.encrypted && sameUrl && noRanges) {
    return { mode: "single", url: info.segments[0].url, total: 0 };
  }

  return { mode: "segments", url: null, total: info.totalBytes || 0 };
}

async function readBody(response, onChunk) {
  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength) await onChunk(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
    }
    return;
  }
  const buffer = await response.arrayBuffer();
  if (buffer.byteLength) await onChunk(new Uint8Array(buffer));
}

function makeCheckpointer(opts, sink) {
  let lastTime = 0;
  let lastBytes = 0;
  return async function checkpoint(payload, force = false) {
    if (!opts.onCheckpoint) return;
    const now = Date.now();
    if (!force && now - lastTime < 1500 && Math.abs((payload.offset || 0) - lastBytes) < 4 * 1024 * 1024) {
      return;
    }
    lastTime = now;
    lastBytes = payload.offset || 0;
    // Em arquivos OPFS, fechar e reabrir o writer confirma o trecho no disco
    // (o createWritable só grava de verdade no close). Assim a retomada sobrevive
    // se o Chrome for fechado no meio do download.
    if (sink && typeof sink.commit === "function") await sink.commit();
    await opts.onCheckpoint(payload);
  };
}

async function downloadSingle(info, plan, sink, opts) {
  const url = plan.url;
  const signal = opts.signal;
  const checkpoint = makeCheckpointer(opts, sink);
  let total = Number(plan.total) || 0;
  let offset = Math.max(0, Number(opts.resume && opts.resume.offset) || 0);

  if (total && offset >= total) {
    const current = await sink.size();
    if (current >= total) {
      if (opts.onProgress) await opts.onProgress({ downloaded: total, total });
      return { downloaded: total, total, mode: "single" };
    }
    offset = 0;
  }
  if (offset > 0) {
    const current = await sink.size();
    if (current < offset) offset = 0;
  }

  await sink.open(offset);

  const headers = { Accept: "*/*" };
  if (offset > 0) headers.Range = `bytes=${offset}-`;
  let res = await fetchWithRetry(url, { method: "GET", headers, signal }, opts);

  if (res.status === 416) {
    const current = await sink.size();
    if (total && current >= total) {
      await sink.open(total);
      await sink.close();
      if (opts.onProgress) await opts.onProgress({ downloaded: total, total });
      return { downloaded: total, total, mode: "single" };
    }
    // O pedido de retomada não bateu com o arquivo do servidor: recomeça do zero.
    offset = 0;
    total = 0;
    await sink.open(0);
    res = await fetchWithRetry(url, { method: "GET", headers: { Accept: "*/*" }, signal }, opts);
    if (res.status === 416) throw new HttpError(416);
  }

  const status = res.status;
  if (status === 200 && offset > 0) {
    // O servidor ignorou o Range e mandou o arquivo inteiro: recomeça do zero.
    offset = 0;
    await sink.open(0);
  }

  if (status === 200) {
    const length = Number(res.headers.get("Content-Length") || 0);
    if (length) total = length;
  } else if (status === 206) {
    const range = parseContentRange(res.headers.get("Content-Range"));
    if (range && range.total) total = range.total;
    else {
      const length = Number(res.headers.get("Content-Length") || 0);
      if (length) total = offset + length;
    }
  }

  let downloaded = offset;
  try {
    await readBody(res, async (chunk) => {
      checkAbort(signal);
      await sink.write(chunk);
      downloaded += chunk.byteLength;
      if (opts.onProgress) await opts.onProgress({ downloaded, total: total || downloaded });
      await checkpoint({ offset: downloaded }, false);
    });
  } finally {
    await sink.close();
  }

  await checkpoint({ offset: downloaded }, true);

  if (total && downloaded < total) {
    throw new DownloadError(
      `O download parou antes do esperado (${downloaded} de ${total} bytes). Tente retomar.`,
      "INCOMPLETE"
    );
  }

  return { downloaded, total: total || downloaded, mode: "single" };
}

// ---------------------------------------------------------------------------
// AES-128 (WebCrypto)
// ---------------------------------------------------------------------------

function hexToBytes(hex) {
  let text = String(hex || "").trim().replace(/^0x/i, "");
  if (text.length % 2) text = `0${text}`;
  text = text.padStart(32, "0");
  if (text.length > 32) text = text.slice(-32);
  const out = new Uint8Array(text.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = parseInt(text.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

async function makeDecryptor(opts) {
  const keyCache = new Map();
  const cryptoKeyCache = new Map();

  async function getKeyBytes(uri) {
    if (keyCache.has(uri)) return keyCache.get(uri);
    const res = await fetchWithRetry(uri, { method: "GET", signal: opts.signal }, opts);
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength !== 16) {
      throw new DownloadError("A chave AES-128 recebida não tem 16 bytes.", "AES_KEY");
    }
    keyCache.set(uri, bytes);
    return bytes;
  }

  async function getCryptoKey(uri) {
    if (cryptoKeyCache.has(uri)) return cryptoKeyCache.get(uri);
    const bytes = await getKeyBytes(uri);
    const key = await crypto.subtle.importKey("raw", bytes, { name: "AES-CBC" }, false, ["decrypt"]);
    cryptoKeyCache.set(uri, key);
    return key;
  }

  return async function decrypt(data, keyInfo) {
    if (!keyInfo) return data;
    if (data.byteLength === 0 || data.byteLength % 16 !== 0) {
      throw new DownloadError("O segmento criptografado tem tamanho inválido.", "AES_DATA");
    }
    try {
      const key = await getCryptoKey(keyInfo.uri);
      const iv = hexToBytes(keyInfo.iv || "0x0");
      // O WebCrypto do Chrome já remove o padding PKCS#7 ao descriptografar AES-CBC.
      const plain = await crypto.subtle.decrypt({ name: "AES-CBC", iv }, key, data);
      return new Uint8Array(plain);
    } catch (error) {
      if (error instanceof DownloadError) throw error;
      throw new DownloadError("Não consegui descriptografar um segmento AES-128.", "AES_DECRYPT");
    }
  };
}

async function fetchSegment(job, opts, decrypt) {
  const headers = { Accept: "*/*" };
  const hasRange = job.length !== null && job.offset !== null;
  if (hasRange) headers.Range = `bytes=${job.offset}-${job.offset + job.length - 1}`;

  const res = await fetchWithRetry(job.url, { method: "GET", headers, signal: opts.signal }, opts);
  if (res.status === 416) throw new HttpError(416);

  const chunks = [];
  let size = 0;
  await readBody(res, async (chunk) => {
    const copy = new Uint8Array(chunk.byteLength);
    copy.set(chunk);
    chunks.push(copy);
    size += copy.byteLength;
  });

  let data = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    data.set(chunk, at);
    at += chunk.byteLength;
  }

  // Se o servidor ignorou o Range, cortamos o pedaço na mão.
  if (hasRange && res.status === 200) {
    data = data.slice(job.offset, job.offset + job.length);
  }

  if (job.key) data = await decrypt(data, job.key);
  return data;
}

async function downloadSegments(info, plan, sink, opts) {
  const signal = opts.signal;
  const checkpoint = makeCheckpointer(opts, sink);
  const decrypt = await makeDecryptor(opts);

  const jobs = [];
  if (info.initUrl) {
    jobs.push({
      url: info.initUrl,
      length: info.initRange ? info.initRange.length : null,
      offset: info.initRange ? info.initRange.offset : null,
      key: null,
    });
  }
  jobs.push(...info.segments);

  const sameUrl = new Set(jobs.map((j) => j.url)).size === 1;
  if (sameUrl && jobs.every((j) => j.offset !== null)) {
    jobs.sort((a, b) => a.offset - b.offset);
  }

  let nextIndex = Math.min(Math.max(0, Number(opts.resume && opts.resume.nextIndex) || 0), jobs.length);
  let offset = Math.max(0, Number(opts.resume && opts.resume.offset) || 0);
  if (offset > 0) {
    const current = await sink.size();
    if (current < offset) {
      offset = 0;
      nextIndex = 0;
    }
  }
  await sink.open(offset);

  const concurrency = Math.max(1, opts.concurrency || 4);
  const total = plan.total || 0;

  if (opts.onProgress) await opts.onProgress({ downloaded: offset, total });

  for (let i = nextIndex; i < jobs.length; i += concurrency) {
    checkAbort(signal);
    const batch = jobs.slice(i, i + concurrency);
    const results = await Promise.all(batch.map((job) => fetchSegment(job, opts, decrypt)));
    for (let j = 0; j < results.length; j += 1) {
      checkAbort(signal);
      const data = results[j];
      await sink.write(data);
      offset += data.byteLength;
      nextIndex = i + j + 1;
      if (opts.onProgress) await opts.onProgress({ downloaded: offset, total });
      await checkpoint({ offset, nextIndex }, false);
    }
  }

  await sink.close();
  await checkpoint({ offset, nextIndex }, true);
  return { downloaded: offset, total: total || offset, mode: "segments", segments: jobs.length };
}

/**
 * Baixa a mídia para o sink.
 * O sink precisa ter: open(offset), write(Uint8Array), close(), size().
 * Em caso de retomada, o sink.open(offset) deve truncar o arquivo em offset e
 * posicionar a escrita nesse ponto.
 */
export async function downloadMedia(info, plan, sink, opts = {}) {
  if (!sink) throw new DownloadError("Destino temporário inválido.");
  const options = { ...opts };
  if (plan.mode === "single") return downloadSingle(info, plan, sink, options);
  return downloadSegments(info, plan, sink, options);
}
