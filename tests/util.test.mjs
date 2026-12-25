// Testes das utilidades de texto usadas na interface: título legível da aula
// (no lugar da URL) e qualidade extraída do caminho do HLS.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  audioQuality,
  cleanTitle,
  formatMinutes,
  parsePandaEmbed,
  recordingInfo,
  titleToName,
} from "../extension/lib/util.js";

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

test("recordingInfo agrupa áudio e playlist mestre pelo mesmo ID da gravação", () => {
  const id = "53bcfae7-38cb-4743-8625-8e723988ddd2";
  const audio360 = recordingInfo(`https://b-vz-d7522f7b-a3d.tv.pandavideo.com.br/${id}/360p/audio.m3u8`);
  const audio720 = recordingInfo(`https://b-vz-d7522f7b-a3d.tv.pandavideo.com.br/${id}/720p/audio.m3u8?token=abc`);
  const master = recordingInfo(`https://b-vz-d7522f7b-a3d.tv.pandavideo.com.br/${id}/playlist.m3u8`);
  const dub = recordingInfo(`https://b-vz-d7522f7b-a3d.tv.pandavideo.com.br/${id}/audio_alternative_en/audio.m3u8`);
  assert.equal(audio360.key, "53bcfae738cb474386258e723988ddd2");
  assert.equal(audio360.key, audio720.key);
  assert.equal(audio360.key, master.key);
  assert.equal(audio360.key, dub.key, "faixa de áudio alternativa pertence à mesma gravação");
  assert.equal(audio360.id, id);
  assert.equal(audio360.zone, "vz-d7522f7b-a3d");
  assert.equal(master.id, id);
  assert.equal(master.zone, "vz-d7522f7b-a3d");
  assert.equal(audio360.name, "", "UUID não deve virar título técnico");
  assert.equal(master.name, "");
  assert.equal(dub.name, "");

  const outra = recordingInfo("https://b-vz-d7522f7b-a3d.tv.pandavideo.com.br/9988aabb-ccdd-eeff-1122-334455667788/720p/audio.m3u8");
  assert.notEqual(outra.key, audio360.key);
});

test("recordingInfo usa nome legível quando o caminho traz um slug", () => {
  const info = recordingInfo("https://cdn.exemplo.com/curso-python/aula-01-boas-vindas/720p/audio.m3u8");
  assert.equal(info.key, "aula-01-boas-vindas");
  assert.equal(info.name, "Aula 01 Boas Vindas");
  assert.equal(recordingInfo("não é url").key, "");
});

test("parsePandaEmbed reconhece o player incorporado da Panda e extrai id e zona", () => {
  const id = "C5F04069-1EB8-4A86-B709-724A6692F235";
  const embed = parsePandaEmbed(`https://player-vz-e8c5769c-5b3.tv.pandavideo.com.br/embed/?v=${id}`);
  assert.deepEqual(embed, {
    key: "c5f040691eb84a86b709724a6692f235",
    id: id.toLowerCase(),
    zone: "vz-e8c5769c-5b3",
    embedUrl: `https://player-vz-e8c5769c-5b3.tv.pandavideo.com.br/embed/?v=${id}`,
  });

  const info = recordingInfo(embed.embedUrl);
  assert.equal(info.key, embed.key);
  assert.equal(info.id, id.toLowerCase());
  assert.equal(info.zone, "vz-e8c5769c-5b3");
  assert.equal(
    info.key,
    recordingInfo(`https://b-vz-e8c5769c-5b3.tv.pandavideo.com.br/${id}/playlist.m3u8`).key,
    "embed, áudio e mestre da mesma aula compartilham a chave"
  );
});

test("parsePandaEmbed ignora endereços que não são o embed oficial", () => {
  const id = "c5f04069-1eb8-4a86-b709-724a6692f235";
  assert.equal(parsePandaEmbed(`https://player-vz-e8c5769c-5b3.tv.pandavideo.com.br/embed/?v=${id}&autoplay=1`).key, "c5f040691eb84a86b709724a6692f235");
  assert.equal(parsePandaEmbed(`https://exemplo.com/embed/?v=${id}`), null, "host precisa ser da Panda");
  assert.equal(parsePandaEmbed(`https://player-vz-e8c5769c-5b3.tv.pandavideo.com.br/player/?v=${id}`), null);
  assert.equal(parsePandaEmbed("https://player-vz-e8c5769c-5b3.tv.pandavideo.com.br/embed/?v=123"), null);
  assert.equal(parsePandaEmbed(`https://b-vz-e8c5769c-5b3.tv.pandavideo.com.br/${id}/playlist.m3u8`), null);
  assert.equal(parsePandaEmbed("não é url"), null);
  assert.equal(parsePandaEmbed(""), null);
});

test("formatMinutes mostra durações amigáveis para os cartões", () => {
  assert.equal(formatMinutes(36), "1 min");
  assert.equal(formatMinutes(726), "12 min");
  assert.equal(formatMinutes(3900), "1 h 05 min");
  assert.equal(formatMinutes(5400), "1 h 30 min");
  assert.equal(formatMinutes(7200), "2 h");
  assert.equal(formatMinutes(0), "");
  assert.equal(formatMinutes(NaN), "");
});
