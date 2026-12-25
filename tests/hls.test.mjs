// Testes do parser, planejamento e downloader HLS (caminho rápido por byte range,
// segmentos, AES-128 via WebCrypto, retomada e verificação de integridade).

import http from "node:http";
import { createCipheriv, randomBytes } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  parseAttrs,
  parseByterange,
  isMasterPlaylist,
  parseMaster,
  parseMasterAudioVariants,
  parseMedia,
  planDownload,
  loadMediaInfo,
  downloadMedia,
  DownloadError,
} from "../extension/lib/hls.js";
import { verifyAudioFile } from "../extension/lib/verify.js";

// ---------------------------------------------------------------------------
// Ajudantes
// ---------------------------------------------------------------------------

class MemorySink {
  constructor(initial = new Uint8Array(0)) {
    this.data = new Uint8Array(initial);
    this.pos = 0;
  }
  async size() {
    return this.data.byteLength;
  }
  async open(offset) {
    if (offset < 0 || offset > this.data.byteLength) throw new Error(`offset inválido: ${offset}`);
    this.data = this.data.slice(0, offset);
    this.pos = offset;
  }
  async write(chunk) {
    const next = new Uint8Array(this.pos + chunk.byteLength);
    next.set(this.data.subarray(0, this.pos), 0);
    next.set(chunk, this.pos);
    this.data = next;
    this.pos += chunk.byteLength;
  }
  async close() {}
  async commit() {}
}

async function withServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function concat(chunks) {
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

function equalBytes(a, b) {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

// Arquivo fMP4 "de mentira", mas com a estrutura mínima que o verificador procura.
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
    bytes[i] = x & 0xff;
  }
  return bytes;
}

function sequenceIv(sequence) {
  const iv = Buffer.alloc(16);
  iv.writeUInt32BE(sequence >>> 0, 12);
  return iv;
}

// ---------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------

test("parseAttrs e parseByterange entendem os formatos do HLS", () => {
  const attrs = parseAttrs('#EXT-X-MAP:URI="audio.m4s",BYTERANGE="720@0"');
  assert.equal(attrs.URI, "audio.m4s");
  assert.equal(attrs.BYTERANGE, "720@0");
  assert.deepEqual(parseByterange("720@0"), { length: 720, offset: 0 });
  assert.deepEqual(parseByterange("500", 720), { length: 500, offset: 720 });
});

test("parseMaster prefere a faixa de áudio dedicada", () => {
  const master = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Português",URI="audio.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=800000,AUDIO="aud"
video.m3u8
`;
  assert.equal(isMasterPlaylist(master), true);
  assert.equal(parseMaster(master, "https://cdn.exemplo.com/aula/master.m3u8"), "https://cdn.exemplo.com/aula/audio.m3u8");
});

test("parseMasterAudioVariants lê as faixas de áudio 360p/480p/720p da mestre da Panda", () => {
  const master = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud-360p",NAME="360p",LANGUAGE="por",DEFAULT=NO,URI="360p/audio.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud-480p",NAME="480p",LANGUAGE="por",DEFAULT=NO,URI="480p/audio.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud-720p",NAME="720p",LANGUAGE="por",DEFAULT=YES,URI="720p/audio.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud-720p",NAME="720p",URI="720p/audio.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=1800000,AUDIO="aud-720p"
video.m3u8
`;
  const base = "https://b-vz-e8c5769c-5b3.tv.pandavideo.com.br/abc/playlist.m3u8";
  const variants = parseMasterAudioVariants(master, base);
  assert.deepEqual(
    variants.map((v) => [v.quality, v.url, v.name, v.language, v.default]),
    [
      ["360p", "https://b-vz-e8c5769c-5b3.tv.pandavideo.com.br/abc/360p/audio.m3u8", "360p", "por", false],
      ["480p", "https://b-vz-e8c5769c-5b3.tv.pandavideo.com.br/abc/480p/audio.m3u8", "480p", "por", false],
      ["720p", "https://b-vz-e8c5769c-5b3.tv.pandavideo.com.br/abc/720p/audio.m3u8", "720p", "por", true],
    ],
    "a faixa repetida não deve duplicar e a qualidade sai do caminho ou do GROUP-ID/NAME"
  );
});

test("parseMaster usa a qualidade pedida ou a melhor faixa de áudio disponível", () => {
  const master = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud-360p",NAME="360p",URI="360p/audio.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud-480p",NAME="480p",URI="480p/audio.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud-720p",NAME="720p",URI="720p/audio.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=1800000,AUDIO="aud-720p"
video.m3u8
`;
  const base = "https://b-vz-e8c5769c-5b3.tv.pandavideo.com.br/abc/playlist.m3u8";
  assert.equal(parseMaster(master, base), "https://b-vz-e8c5769c-5b3.tv.pandavideo.com.br/abc/720p/audio.m3u8");
  assert.equal(parseMaster(master, base, { quality: "360p" }), "https://b-vz-e8c5769c-5b3.tv.pandavideo.com.br/abc/360p/audio.m3u8");
  assert.equal(parseMaster(master, base, { quality: "480P" }), "https://b-vz-e8c5769c-5b3.tv.pandavideo.com.br/abc/480p/audio.m3u8");
  assert.equal(
    parseMaster(master, base, { quality: "1080p" }),
    "https://b-vz-e8c5769c-5b3.tv.pandavideo.com.br/abc/720p/audio.m3u8",
    "qualidade ausente cai na melhor disponível"
  );
});

test("parseMaster usa a primeira variante quando não há faixa de áudio", () => {
  const master = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=400000
baixa/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=1200000
alta/index.m3u8
`;
  assert.equal(parseMaster(master, "https://cdn.exemplo.com/aula/master.m3u8"), "https://cdn.exemplo.com/aula/baixa/index.m3u8");
});

test("parseMaster reclama se a playlist mestre está vazia", () => {
  assert.throws(() => parseMaster("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n", "https://x/y.m3u8"), /não tem faixa de áudio/);
});

test("parseMedia lê mapa, byte ranges, sequência e IV padrão da chave", () => {
  const playlist = `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:6
#EXT-X-MEDIA-SEQUENCE:100
#EXT-X-MAP:URI="audio.m4s",BYTERANGE="720@0"
#EXT-X-KEY:METHOD=AES-128,URI="chave.bin"
#EXTINF:4.0,
#EXT-X-BYTERANGE:2000@720
audio.m4s
#EXTINF:6.0,
#EXT-X-BYTERANGE:2500
audio.m4s
#EXT-X-KEY:METHOD=NONE
#EXTINF:3.0,
#EXT-X-BYTERANGE:1000
audio.m4s
`;
  const info = parseMedia(playlist, "https://cdn.exemplo.com/aula/audio.m3u8");
  assert.equal(info.initUrl, "https://cdn.exemplo.com/aula/audio.m4s");
  assert.deepEqual(info.initRange, { length: 720, offset: 0 });
  assert.equal(info.segments.length, 3);
  assert.equal(info.duration, 13);
  assert.equal(info.segments[0].offset, 720);
  assert.equal(info.segments[0].key.uri, "https://cdn.exemplo.com/aula/chave.bin");
  assert.equal(info.segments[0].key.iv, "0x" + (100).toString(16).padStart(32, "0"));
  assert.equal(info.segments[1].offset, 2720);
  assert.equal(info.segments[1].key.iv, "0x" + (101).toString(16).padStart(32, "0"));
  assert.equal(info.segments[2].key, null);
  assert.equal(info.encrypted, true);
  assert.equal(info.totalBytes, 6220);
});

test("parseMedia rejeita proteção que não seja AES-128 (não contorna DRM)", () => {
  const playlist = `#EXTM3U
#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://chave"
#EXTINF:4.0,
audio.m4s
`;
  assert.throws(
    () => parseMedia(playlist, "https://cdn.exemplo.com/audio.m3u8"),
    (error) => error instanceof DownloadError && error.code === "DRM_UNSUPPORTED"
  );
});

test("parseMedia falha em playlist sem segmentos", () => {
  assert.throws(() => parseMedia("#EXTM3U\n#EXT-X-ENDLIST\n", "https://x/y.m3u8"), /não contém segmentos/);
});

test("planDownload escolhe o caminho rápido só quando vale a pena", () => {
  const base = { initUrl: null, initRange: null, encrypted: false, totalBytes: 0 };
  const seg = (offset, length) => ({ url: "https://x/audio.m4s", offset, length });

  const single = planDownload({ ...base, segments: [seg(0, 100), seg(100, 150)] });
  assert.deepEqual(single, { mode: "single", url: "https://x/audio.m4s", total: 250 });

  const comInit = planDownload({
    ...base,
    initUrl: "https://x/audio.m4s",
    initRange: { offset: 0, length: 20 },
    segments: [seg(20, 100), seg(120, 80)],
  });
  assert.equal(comInit.mode, "single");
  assert.equal(comInit.total, 200);

  const buraco = planDownload({ ...base, segments: [seg(0, 100), seg(150, 100)] });
  assert.equal(buraco.mode, "segments");

  const criptografado = planDownload({ ...base, encrypted: true, segments: [seg(0, 100), seg(100, 100)] });
  assert.equal(criptografado.mode, "segments");

  const urlsDiferentes = planDownload({
    ...base,
    segments: [
      { url: "https://x/1.m4s", offset: null, length: null },
      { url: "https://x/2.m4s", offset: null, length: null },
    ],
  });
  assert.equal(urlsDiferentes.mode, "segments");
});

// ---------------------------------------------------------------------------
// Download: caminho rápido por byte range
// ---------------------------------------------------------------------------

test("loadMediaInfo + downloadMedia: master → áudio, arquivo único com Range e retomada", async () => {
  const file = fakeFmp4(300 * 1024, "single");
  const ranges = [
    [0, 800],
    [800, 50 * 1024],
    [800 + 50 * 1024, 100 * 1024],
    [800 + 150 * 1024, file.byteLength - (800 + 150 * 1024)],
  ];
  const requests = [];
  const { base, close } = await withServer((req, res) => {
    requests.push({ url: req.url, range: req.headers.range || "" });
    if (req.url === "/aula/master.m3u8") {
      res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
      res.end(`#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="audio",URI="audio.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=500000,AUDIO="a"
video.m3u8
`);
      return;
    }
    if (req.url === "/aula/audio.m3u8") {
      const lines = ["#EXTM3U", "#EXT-X-VERSION:7", "#EXT-X-TARGETDURATION:6", `#EXT-X-MAP:URI="audio.m4s",BYTERANGE="${ranges[0][1]}@${ranges[0][0]}"`];
      for (let i = 1; i < ranges.length; i += 1) {
        lines.push("#EXTINF:5.0,", `#EXT-X-BYTERANGE:${ranges[i][1]}@${ranges[i][0]}`, "audio.m4s");
      }
      res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
      res.end(lines.join("\n") + "\n");
      return;
    }
    if (req.url === "/aula/audio.m4s") {
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || "");
      if (range) {
        const start = Number(range[1]);
        const end = range[2] ? Math.min(Number(range[2]), file.byteLength - 1) : file.byteLength - 1;
        if (start >= file.byteLength) {
          res.writeHead(416, { "Content-Range": `bytes */${file.byteLength}` });
          res.end();
          return;
        }
        res.writeHead(206, {
          "Content-Type": "audio/mp4",
          "Content-Range": `bytes ${start}-${end}/${file.byteLength}`,
          "Content-Length": String(end - start + 1),
        });
        res.end(Buffer.from(file.subarray(start, end + 1)));
        return;
      }
      res.writeHead(200, { "Content-Type": "audio/mp4", "Content-Length": String(file.byteLength) });
      res.end(Buffer.from(file));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const info = await loadMediaInfo(`${base}/aula/master.m3u8`);
    assert.equal(info.segments.length, 3);

    const plan = planDownload(info);
    assert.equal(plan.mode, "single");
    assert.equal(plan.total, file.byteLength);

    // 1) Do zero.
    const sink = new MemorySink();
    const progress = [];
    const checkpoints = [];
    const result = await downloadMedia(info, plan, sink, {
      onProgress: (p) => progress.push(p),
      onCheckpoint: (c) => checkpoints.push(c),
    });
    assert.equal(result.downloaded, file.byteLength);
    assert.equal(equalBytes(sink.data, file), true);
    assert.ok(progress.length > 0);
    assert.equal(progress[progress.length - 1].downloaded, file.byteLength);
    assert.equal(checkpoints[checkpoints.length - 1].offset, file.byteLength);
    assert.equal(requests.some((r) => r.url === "/aula/video.m3u8"), false, "não deve baixar video.m3u8");

    // 2) Retomando de 100 KB (o servidor devolve 206 e só o restante).
    const partial = file.slice(0, 100 * 1024);
    const resumed = new MemorySink(partial);
    requests.length = 0;
    await downloadMedia(info, plan, resumed, {
      resume: { offset: partial.byteLength },
      onCheckpoint: () => {},
    });
    assert.equal(equalBytes(resumed.data, file), true);
    const rangeRequests = requests.filter((r) => r.url === "/aula/audio.m4s");
    assert.equal(rangeRequests.length, 1);
    assert.equal(rangeRequests[0].range, `bytes=${partial.byteLength}-`);

    // 3) Já completo: não faz nenhuma requisição de mídia.
    const done = new MemorySink(file);
    requests.length = 0;
    const again = await downloadMedia(info, plan, done, { resume: { offset: file.byteLength } });
    assert.equal(again.downloaded, file.byteLength);
    assert.equal(requests.filter((r) => r.url === "/aula/audio.m4s").length, 0);
  } finally {
    await close();
  }
});

test("loadMediaInfo respeita a qualidade escolhida ao seguir a playlist mestre", async () => {
  const { base, close } = await withServer((req, res) => {
    const send = (body) => {
      res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
      res.end(body);
    };
    if (req.url === "/aula/master.m3u8") {
      send(`#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud-360p",NAME="360p",URI="360p/audio.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud-480p",NAME="480p",URI="480p/audio.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud-720p",NAME="720p",URI="720p/audio.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=1800000,AUDIO="aud-720p"
video.m3u8
`);
      return;
    }
    const match = /^\/aula\/(360|480|720)p\/audio\.m3u8$/.exec(req.url);
    if (match) {
      const dur = match[1] === "720" ? 6 : match[1] === "480" ? 4 : 2;
      send(`#EXTM3U\n#EXT-X-TARGETDURATION:${dur}\n#EXTINF:${dur}.0,\nsegment.m4s\n#EXT-X-ENDLIST\n`);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  try {
    const best = await loadMediaInfo(`${base}/aula/master.m3u8`);
    assert.equal(best.duration, 6);
    assert.equal(best.mediaUrl, `${base}/aula/720p/segment.m4s`);
    const wanted = await loadMediaInfo(`${base}/aula/master.m3u8`, { quality: "480p" });
    assert.equal(wanted.duration, 4);
    assert.equal(wanted.mediaUrl, `${base}/aula/480p/segment.m4s`);
    const missing = await loadMediaInfo(`${base}/aula/master.m3u8`, { quality: "1080p" });
    assert.equal(missing.duration, 6, "qualidade indisponível cai na melhor");
  } finally {
    await close();
  }
});

test("downloadMedia single: servidor ignora Range e devolve 200 → recomeça do zero", async () => {
  const file = fakeFmp4(64 * 1024, "norange");
  let rangeSeen = "";
  const { base, close } = await withServer((req, res) => {
    rangeSeen = req.headers.range || "";
    res.writeHead(200, { "Content-Type": "audio/mp4", "Content-Length": String(file.byteLength) });
    res.end(Buffer.from(file));
  });

  try {
    const info = parseMedia(`#EXTM3U\n#EXTINF:5,\n${base}/audio.m4s\n`, `${base}/audio.m3u8`);
    const plan = planDownload(info);
    assert.equal(plan.mode, "single");
    const partial = file.slice(0, 1000);
    const sink = new MemorySink(partial);
    await downloadMedia(info, plan, sink, { resume: { offset: 1000 } });
    assert.ok(rangeSeen.startsWith("bytes=1000-"));
    assert.equal(equalBytes(sink.data, file), true);
  } finally {
    await close();
  }
});

test("downloadMedia single: 416 com arquivo local incompleto recomeça do zero", async () => {
  const file = fakeFmp4(32 * 1024, "416");
  const { base, close } = await withServer((req, res) => {
    if (req.headers.range) {
      res.writeHead(416, { "Content-Range": `bytes */${file.byteLength}` });
      res.end();
      return;
    }
    res.writeHead(200, { "Content-Length": String(file.byteLength) });
    res.end(Buffer.from(file));
  });

  try {
    const info = parseMedia(`#EXTM3U\n#EXTINF:5,\n${base}/audio.m4s\n`, `${base}/audio.m3u8`);
    const plan = planDownload(info);
    // Arquivo local maior que o total real do servidor (ex.: temporário antigo).
    const sink = new MemorySink(new Uint8Array(50000));
    const result = await downloadMedia(info, plan, sink, { resume: { offset: 50000 } });
    assert.equal(result.downloaded, file.byteLength);
    assert.equal(equalBytes(sink.data, file), true);
  } finally {
    await close();
  }
});

test("downloadMedia single: 404 gera erro claro", async () => {
  const { base, close } = await withServer((req, res) => {
    res.writeHead(404);
    res.end();
  });
  try {
    const info = parseMedia(`#EXTM3U\n#EXTINF:5,\n${base}/sumiu.m4s\n`, `${base}/audio.m3u8`);
    const plan = planDownload(info);
    await assert.rejects(
      downloadMedia(info, plan, new MemorySink()),
      (error) => error instanceof DownloadError && error.code === "HTTP_ERROR" && error.status === 404
    );
  } finally {
    await close();
  }
});

test("loadMediaInfo recusa video.m3u8 e URL inválida", async () => {
  await assert.rejects(loadMediaInfo("https://cdn.exemplo.com/video.m3u8"), (error) => error.code === "VIDEO_PLAYLIST");
  await assert.rejects(loadMediaInfo("ftp://exemplo.com/audio.m3u8"), (error) => error.code === "BAD_URL");
});

// ---------------------------------------------------------------------------
// Download: segmentos + AES-128
// ---------------------------------------------------------------------------

async function makeEncryptedHlsServer() {
  const key = randomBytes(16);
  const init = fakeFmp4(2048, "init");
  const plainSegments = [0, 1, 2, 3, 4].map((i) => fakeFmp4(4096 + i * 513, `seg${i}`));
  const encrypted = plainSegments.map((plain, i) => {
    const cipher = createCipheriv("aes-128-cbc", key, sequenceIv(10 + i));
    return concat([new Uint8Array(cipher.update(plain)), new Uint8Array(cipher.final())]);
  });
  const counts = new Map();
  let keyFetches = 0;

  const { base, close } = await withServer((req, res) => {
    counts.set(req.url, (counts.get(req.url) || 0) + 1);
    if (req.url === "/audio.m3u8") {
      const lines = [
        "#EXTM3U",
        "#EXT-X-VERSION:7",
        "#EXT-X-TARGETDURATION:6",
        "#EXT-X-MEDIA-SEQUENCE:10",
        '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
        '#EXT-X-MAP:URI="init.mp4"',
      ];
      for (let i = 0; i < 5; i += 1) lines.push("#EXTINF:4.0,", `seg${i}.m4s`);
      lines.push("#EXT-X-ENDLIST");
      res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
      res.end(lines.join("\n") + "\n");
      return;
    }
    if (req.url === "/key.bin") {
      keyFetches += 1;
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(key);
      return;
    }
    if (req.url === "/init.mp4") {
      res.writeHead(200, { "Content-Type": "audio/mp4" });
      res.end(Buffer.from(init));
      return;
    }
    const m = /^\/seg(\d)\.m4s$/.exec(req.url);
    if (m) {
      res.writeHead(200, { "Content-Type": "audio/mp4" });
      res.end(Buffer.from(encrypted[Number(m[1])]));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const expected = concat([init, ...plainSegments]);
  return { base, close, expected, counts, plainSegments, encrypted, getKeyFetches: () => keyFetches };
}

test("downloadMedia segmentos AES-128: descriptografa (PKCS#7) e monta o arquivo na ordem", async () => {
  const srv = await makeEncryptedHlsServer();
  try {
    const info = await loadMediaInfo(`${srv.base}/audio.m3u8`);
    assert.equal(info.encrypted, true);
    assert.equal(info.segments.length, 5);
    const plan = planDownload(info);
    assert.equal(plan.mode, "segments");

    const sink = new MemorySink();
    const progress = [];
    const checkpoints = [];
    const result = await downloadMedia(info, plan, sink, {
      concurrency: 2,
      onProgress: (p) => progress.push({ ...p }),
      onCheckpoint: (c) => checkpoints.push({ ...c }),
    });

    assert.equal(result.mode, "segments");
    assert.equal(result.segments, 6);
    assert.equal(result.downloaded, srv.expected.byteLength);
    assert.equal(equalBytes(sink.data, srv.expected), true);
    assert.equal(srv.getKeyFetches(), 1, "a chave deve ser baixada uma única vez");
    for (const p of progress) assert.equal(p.total, 0, "sem byte ranges o total é desconhecido");
    assert.equal(checkpoints[checkpoints.length - 1].nextIndex, 6);
    assert.equal(checkpoints[checkpoints.length - 1].offset, srv.expected.byteLength);

    // O resultado descriptografado precisa passar na verificação de integridade.
    const check = await verifyAudioFile(new Blob([sink.data]), { ext: ".m4a" });
    assert.equal(check.kind, "fmp4");
  } finally {
    await srv.close();
  }
});

test("downloadMedia segmentos: retoma pelo nextIndex/offset sem baixar de novo os anteriores", async () => {
  const srv = await makeEncryptedHlsServer();
  try {
    const info = await loadMediaInfo(`${srv.base}/audio.m3u8`);
    const plan = planDownload(info);

    // Supõe que init + seg0 + seg1 já estão no temporário.
    const prefix = concat([srv.expected.subarray(0, 0), fakeFmp4(2048, "init"), srv.plainSegments[0], srv.plainSegments[1]]);
    // Reconstrói o prefixo exato a partir dos dados que o servidor tem.
    const full = srv.expected;
    // Tamanhos: init(2048) + seg0 + seg1.
    const seenBefore = new MemorySink();
    await downloadMedia(info, plan, seenBefore, { concurrency: 1, onProgress: () => {}, onCheckpoint: () => {} });
    assert.equal(equalBytes(full, srv.expected), true);
    const offsetAfterTwo = 2048 + srv.plainSegments[0].byteLength + srv.plainSegments[1].byteLength;
    assert.ok(prefix.byteLength === offsetAfterTwo);

    srv.counts.clear();
    const sink = new MemorySink(srv.expected.slice(0, offsetAfterTwo));
    const checkpoints = [];
    const result = await downloadMedia(info, plan, sink, {
      concurrency: 2,
      resume: { offset: offsetAfterTwo, nextIndex: 3 },
      onProgress: () => {},
      onCheckpoint: (c) => checkpoints.push({ ...c }),
    });

    assert.equal(equalBytes(sink.data, srv.expected), true);
    assert.equal(result.downloaded, srv.expected.byteLength);
    assert.equal(srv.counts.get("/init.mp4") || 0, 0, "init não deve ser baixado de novo");
    assert.equal(srv.counts.get("/seg0.m4s") || 0, 0, "seg0 não deve ser baixado de novo");
    assert.equal(srv.counts.get("/seg1.m4s") || 0, 0, "seg1 não deve ser baixado de novo");
    assert.equal(srv.counts.get("/seg2.m4s"), 1);
    assert.equal(srv.counts.get("/seg3.m4s"), 1);
    assert.equal(srv.counts.get("/seg4.m4s"), 1);
    assert.equal(checkpoints[checkpoints.length - 1].nextIndex, 6);
  } finally {
    await srv.close();
  }
});

test("downloadMedia segmentos: offset de retomada maior que o temporário recomeça do zero", async () => {
  const srv = await makeEncryptedHlsServer();
  try {
    const info = await loadMediaInfo(`${srv.base}/audio.m3u8`);
    const plan = planDownload(info);
    const sink = new MemorySink(new Uint8Array(10)); // temporário sumiu/encolheu
    await downloadMedia(info, plan, sink, {
      concurrency: 2,
      resume: { offset: 123456, nextIndex: 4 },
      onProgress: () => {},
      onCheckpoint: () => {},
    });
    assert.equal(equalBytes(sink.data, srv.expected), true);
    assert.equal(srv.counts.get("/init.mp4"), 1);
  } finally {
    await srv.close();
  }
});

// ---------------------------------------------------------------------------
// Verificação de integridade
// ---------------------------------------------------------------------------

test("verifyAudioFile aceita fMP4 e MPEG-TS válidos e recusa lixo/vazio/tamanho errado", async () => {
  const fmp4 = fakeFmp4(4096, "verify");
  const ok = await verifyAudioFile(new Blob([fmp4]), { ext: ".m4a", expectSize: 4096, strictSize: true });
  assert.equal(ok.ok, true);
  assert.equal(ok.kind, "fmp4");

  const ts = new Uint8Array(2048);
  for (let i = 0; i < ts.length; i += 188) ts[i] = 0x47;
  const tsOk = await verifyAudioFile(new Blob([ts]), { ext: ".ts" });
  assert.equal(tsOk.kind, "mpegts");

  await assert.rejects(
    verifyAudioFile(new Blob(["<html>erro 403</html>"]), { ext: ".m4a" }),
    (error) => error.code === "INVALID_FILE"
  );
  await assert.rejects(verifyAudioFile(new Blob([]), { ext: ".m4a" }), (error) => error.code === "EMPTY_FILE");
  await assert.rejects(
    verifyAudioFile(new Blob([fmp4]), { ext: ".m4a", expectSize: 9999, strictSize: true }),
    (error) => error.code === "SIZE_MISMATCH"
  );
});

// ---------------------------------------------------------------------------
// Retentativas de rede
// ---------------------------------------------------------------------------

test("respostas 503 passageiras são repetidas e o download termina", async () => {
  const file = fakeFmp4(8192, "retry");
  let playlistCalls = 0;
  let mediaCalls = 0;
  const { base, close } = await withServer((req, res) => {
    if (req.url === "/audio.m3u8") {
      playlistCalls += 1;
      if (playlistCalls === 1) {
        res.writeHead(503);
        res.end("tente de novo");
        return;
      }
      res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
      res.end("#EXTM3U\n#EXTINF:5.0,\naudio.m4s\n#EXT-X-ENDLIST\n");
      return;
    }
    mediaCalls += 1;
    if (mediaCalls === 1) {
      res.writeHead(503);
      res.end("tente de novo");
      return;
    }
    res.writeHead(200, { "Content-Length": String(file.byteLength) });
    res.end(Buffer.from(file));
  });
  try {
    const retries = [];
    const info = await loadMediaInfo(`${base}/audio.m3u8`, {
      onRetry: (attempt, wait) => retries.push({ attempt, wait }),
    });
    const plan = planDownload(info);
    const sink = new MemorySink();
    await downloadMedia(info, plan, sink, { onRetry: (attempt, wait) => retries.push({ attempt, wait }) });
    assert.equal(equalBytes(sink.data, file), true);
    assert.equal(playlistCalls, 2);
    assert.equal(mediaCalls, 2);
    assert.equal(retries.length, 2);
    assert.equal(retries[0].attempt, 1);
  } finally {
    await close();
  }
});
