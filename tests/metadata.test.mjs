// Testes dos metadados oficiais da Panda Video (oEmbed): endereços
// consultados, leitura da resposta e fallback quando uma consulta falha.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  canResolveMetadata,
  fetchPandaMetadata,
  PANDA_OEMBED_URL,
  pandaMetadataTargets,
  parsePandaOEmbed,
} from "../extension/lib/metadata.js";

const ID = "53bcfae7-38cb-4743-8625-8e723988ddd2";
const AUDIO_URL = `https://b-vz-d7522f7b-a3d.tv.pandavideo.com.br/${ID}/720p/audio.m3u8?token=abc`;
const MASTER_URL = `https://b-vz-d7522f7b-a3d.tv.pandavideo.com.br/${ID}/playlist.m3u8`;
const EMBED_URL = `https://player-vz-d7522f7b-a3d.tv.pandavideo.com.br/embed/?v=${ID}`;

function jsonResponse(payload, ok = true) {
  return { ok, json: async () => payload };
}

test("pandaMetadataTargets aponta para o player oficial da zona e mantém a URL original", () => {
  const audio = pandaMetadataTargets(AUDIO_URL);
  const master = pandaMetadataTargets(MASTER_URL);
  assert.deepEqual(audio, [EMBED_URL, AUDIO_URL]);
  assert.deepEqual(master, [EMBED_URL, MASTER_URL]);
  assert.equal(canResolveMetadata(AUDIO_URL), true);
  assert.equal(canResolveMetadata("https://cdn.exemplo.com/aula/audio.m3u8"), false);
  assert.equal(canResolveMetadata("não é url"), false);
});

test("pandaMetadataTargets só aceita outros domínios quando allowAnyHost está ligado (testes)", () => {
  const local = "http://127.0.0.1:9999/aula/audio.m3u8";
  assert.deepEqual(pandaMetadataTargets(local), []);
  assert.equal(canResolveMetadata(local), false);
  assert.deepEqual(pandaMetadataTargets(local, { allowAnyHost: true }), [local]);
  assert.equal(canResolveMetadata(local, { allowAnyHost: true }), true);
});

test("parsePandaOEmbed tira sufixo de vídeo, valida miniatura e arredonda duração", () => {
  const meta = parsePandaOEmbed({
    title: "  Expert João - Aula 03 - Boas-vindas.mp4  ",
    thumbnail_url: "https://cdn.pandavideo.com/vz-x/thumb.jpg",
    duration: 726.4,
    author_name: " Expert João ",
  });
  assert.deepEqual(meta, {
    title: "Expert João - Aula 03 - Boas-vindas",
    thumbnail: "https://cdn.pandavideo.com/vz-x/thumb.jpg",
    duration: 726,
    author: "Expert João",
  });
});

test("parsePandaOEmbed usa fallback seguro quando campos vêm inválidos ou vazios", () => {
  const meta = parsePandaOEmbed({ title: "Aula 01.mp4", thumbnail_url: "javascript:alert(1)", duration: -5 });
  assert.deepEqual(meta, { title: "Aula 01", thumbnail: "", duration: 0, author: "" });
  assert.equal(parsePandaOEmbed({ title: "   ", thumbnail_url: "https://cdn.exemplo.com/a.jpg" }), null);
  assert.deepEqual(parsePandaOEmbed({ title: "Aula 01", thumbnail_url: "ftp://cdn.exemplo.com/a.jpg" }), {
    title: "Aula 01",
    thumbnail: "",
    duration: 0,
    author: "",
  });
  assert.equal(parsePandaOEmbed(null), null);
  assert.equal(parsePandaOEmbed("texto"), null);
});

test("fetchPandaMetadata consulta o oEmbed oficial e devolve título, miniatura e duração", async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    return jsonResponse({
      title: "Expert João - Aula 03.mp4",
      thumbnail_url: "https://cdn.pandavideo.com/thumb.jpg",
      duration: 726,
      author_name: "Expert João",
    });
  };
  const meta = await fetchPandaMetadata(AUDIO_URL, { fetchImpl });
  assert.equal(calls.length, 1);
  assert.equal(calls[0], `${PANDA_OEMBED_URL}?url=${encodeURIComponent(EMBED_URL)}`);
  assert.equal(meta.title, "Expert João - Aula 03");
  assert.equal(meta.thumbnail, "https://cdn.pandavideo.com/thumb.jpg");
  assert.equal(meta.duration, 726);
  assert.equal(meta.author, "Expert João");
});

test("fetchPandaMetadata tenta a URL original quando o player oficial responde com erro", async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (calls.length === 1) return jsonResponse({}, false);
    if (calls.length === 2) return jsonResponse({ title: "Aula 03", duration: 60 });
    return jsonResponse({}, false);
  };
  const meta = await fetchPandaMetadata(AUDIO_URL, { fetchImpl });
  assert.equal(meta.title, "Aula 03");
  assert.equal(meta.thumbnail, "");
  assert.equal(calls.length, 2);
  assert.ok(calls[0].includes(encodeURIComponent(EMBED_URL)));
  assert.ok(calls[1].includes(encodeURIComponent(AUDIO_URL)));
});

test("fetchPandaMetadata devolve null sem lançar erro quando todas as consultas falham", async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    if (calls === 1) throw new Error("rede fora");
    return { ok: false };
  };
  assert.equal(await fetchPandaMetadata(AUDIO_URL, { fetchImpl }), null);
  assert.equal(calls, 2);
  assert.equal(await fetchPandaMetadata("https://cdn.exemplo.com/aula/audio.m3u8", { fetchImpl }), null);
});

test("fetchPandaMetadata usa base alternativa nos testes com allowAnyHost", async () => {
  const local = "http://127.0.0.1:9999/aula/audio.m3u8";
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    return jsonResponse({ title: "Aula local", duration: 36 });
  };
  const meta = await fetchPandaMetadata(local, { base: "http://127.0.0.1:9999/oembed", allowAnyHost: true, fetchImpl });
  assert.equal(meta.title, "Aula local");
  assert.equal(meta.duration, 36);
  assert.equal(calls[0], `http://127.0.0.1:9999/oembed?url=${encodeURIComponent(local)}`);
});
