// Testes das utilidades de texto usadas na interface: título legível da aula
// (no lugar da URL) e qualidade extraída do caminho do HLS.

import { test } from "node:test";
import assert from "node:assert/strict";

import { audioQuality, cleanTitle, titleToName } from "../extension/lib/util.js";

test("audioQuality extrai 720p/480p/1080p do caminho do audio.m3u8", () => {
  assert.equal(audioQuality("https://b-vz.tv.pandavideo.com.br/curso/720p/audio.m3u8"), "720p");
  assert.equal(audioQuality("https://b-vz.tv.pandavideo.com.br/curso/480p/audio.m3u8"), "480p");
  assert.equal(audioQuality("https://cdn.exemplo.com/aula/1080p/audio.m3u8?token=abc"), "1080p");
  assert.equal(audioQuality("https://cdn.exemplo.com/aula/audio-720p.m3u8"), "720p");
  assert.equal(audioQuality("https://cdn.exemplo.com/aula/audio_480p.m3u8"), "480p");
});

test("audioQuality devolve vazio quando não há qualidade no caminho", () => {
  assert.equal(audioQuality("https://cdn.exemplo.com/aula/master.m3u8"), "");
  assert.equal(audioQuality("https://cdn.exemplo.com/audio.m3u8"), "");
  assert.equal(audioQuality("não é url"), "");
  assert.equal(audioQuality(""), "");
});

test("cleanTitle tira espaços extras, quebras de linha e sufixos de plataforma", () => {
  assert.equal(cleanTitle("  Aula 01 - Boas-vindas  "), "Aula 01 - Boas-vindas");
  assert.equal(cleanTitle("Aula 02:\n  Configurando o ambiente"), "Aula 02: Configurando o ambiente");
  assert.equal(cleanTitle("Aula 03 - Curso de Python | Panda"), "Aula 03 - Curso de Python");
  assert.equal(cleanTitle("Aula 04 - Curso de Python • Panda Video"), "Aula 04 - Curso de Python");
  assert.equal(cleanTitle("Aula 05 - Curso de Python - Panda Video"), "Aula 05 - Curso de Python");
  assert.equal(cleanTitle("Aula | YouTube"), "Aula");
  assert.equal(cleanTitle(""), "");
  assert.equal(cleanTitle(null), "");
});

test("titleToName continua gerando um nome de arquivo limpo a partir do título", () => {
  assert.equal(titleToName("Aula 01: Introdução | Panda"), "Aula 01_ Introdução");
  assert.equal(titleToName("  Aula 02 - Boas-vindas  "), "Aula 02 - Boas-vindas");
  assert.equal(titleToName(""), "Aula");
});
