// Testes das utilidades de texto usadas na interface: título legível da aula
// (no lugar da URL) e qualidade extraída do caminho do HLS.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  audioQuality,
  cleanTitle,
  formatMinutes,
  labelCaptures,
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

test("labelCaptures não inventa numeração e usa o título real dos metadados", () => {
  const titulo = "Gravações | O Gaijin Milionário";
  const idA = "11111111-1111-4111-8111-111111111111";
  const idB = "22222222-2222-4222-8222-222222222222";
  // Lista vem da mais recente para a mais antiga, como no storage. A primeira
  // gravação já recebeu o título real; a segunda ainda não (metadados pendentes).
  const labels = labelCaptures(
    [
      {
        url: `https://cdn.exemplo.com/${idA}/360p/audio.m3u8`,
        kind: "audio",
        title: "Expert João - Aula 03 - Boas-vindas",
        pageTitle: titulo,
        metaSource: "panda",
      },
      {
        url: `https://cdn.exemplo.com/${idA}/playlist.m3u8`,
        kind: "master",
        title: "Expert João - Aula 03 - Boas-vindas",
        pageTitle: titulo,
        metaSource: "panda",
      },
      {
        url: `https://cdn.exemplo.com/${idB}/720p/audio.m3u8`,
        kind: "audio",
        title: titulo,
        pageTitle: titulo,
        metaPending: true,
      },
    ],
    titulo
  );
  assert.equal(labels[0].distinctRecordings, 2);
  assert.deepEqual(labels.map((l) => l.title), ["Expert João - Aula 03 - Boas-vindas", "Expert João - Aula 03 - Boas-vindas", ""]);
  assert.equal(labels[2].metaPending, true);
  assert.equal(labels[0].recordingKey, labels[1].recordingKey, "áudio e mestre da mesma gravação compartilham o título real");
  assert.notEqual(labels[0].recordingKey, labels[2].recordingKey);
  assert.ok(labels.every((l) => !/Gravação/.test(l.title)), "não deve inventar rótulos numerados");
});

test("labelCaptures esconde o título genérico repetido da página quando há mais de uma gravação", () => {
  const titulo = "Gravações | O Gaijin Milionário";
  const labels = labelCaptures(
    [
      { url: "https://cdn.exemplo.com/11111111-1111-4111-8111-111111111111/audio.m3u8", title: titulo, pageTitle: titulo },
      { url: "https://cdn.exemplo.com/22222222-2222-4222-8222-222222222222/audio.m3u8", title: titulo, pageTitle: titulo },
    ],
    titulo
  );
  assert.deepEqual(labels.map((l) => l.title), ["", ""]);
  assert.ok(labels.every((l) => !l.hasTitle));
});

test("labelCaptures mantém o título real quando só há uma gravação ou títulos diferentes", () => {
  const unico = labelCaptures(
    [{ url: "https://cdn.exemplo.com/aula1/720p/audio.m3u8", kind: "audio", title: "Aula 01 - Boas-vindas | Panda" }],
    "Página genérica"
  );
  assert.equal(unico[0].title, "Aula 01 - Boas-vindas");
  assert.equal(unico[0].distinctRecordings, 1);

  const diferentes = labelCaptures(
    [
      { url: "https://cdn.exemplo.com/video-a/audio.m3u8", title: "Aula 02 - Python" },
      { url: "https://cdn.exemplo.com/video-b/audio.m3u8", title: "Aula 01 - Introdução" },
    ],
    "Página genérica"
  );
  assert.deepEqual(diferentes.map((l) => l.title), ["Aula 02 - Python", "Aula 01 - Introdução"]);
});

test("labelCaptures dá prioridade ao título dos metadados oficiais mesmo quando é parecido com o da página", () => {
  const labels = labelCaptures(
    [
      {
        url: "https://cdn.exemplo.com/video-a/audio.m3u8",
        title: "Expert João - Aula 03",
        metaSource: "panda",
      },
      {
        url: "https://cdn.exemplo.com/video-b/audio.m3u8",
        title: "Expert João - Aula 04",
        metaSource: "panda",
      },
    ],
    "Página do curso"
  );
  assert.deepEqual(labels.map((l) => l.title), ["Expert João - Aula 03", "Expert João - Aula 04"]);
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
