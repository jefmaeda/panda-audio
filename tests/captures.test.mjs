// Testes do catálogo de aulas: agrupamento por gravação, variantes de
// qualidade, metadados, ordenação, poda e busca por número/título.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  MAX_LESSONS,
  VARIANTS_TTL_MS,
  addLessonCapture,
  addLessonEmbed,
  applyLessonMetadata,
  bestQuality,
  firstAudioUrl,
  isoDate,
  lessonMasterCandidates,
  lessonNumber,
  lessonQualities,
  matchesSearch,
  mergeLessonVariants,
  normalizeCatalog,
  normalizeQuality,
  normalizeText,
  pruneCatalog,
  qualityRank,
  searchLessons,
  setLessonDuration,
  sortLessons,
} from "../extension/lib/captures.js";
import { parsePandaEmbed } from "../extension/lib/util.js";

const ID = "c5f04069-1eb8-4a86-b709-724a6692f235";
const KEY = ID.replace(/-/g, "");
const ZONE = "vz-e8c5769c-5b3";
const EMBED_URL = `https://player-${ZONE}.tv.pandavideo.com.br/embed/?v=${ID}`;
const B = `https://b-${ZONE}.tv.pandavideo.com.br`;
const AUDIO_720 = `${B}/${ID}/720p/audio.m3u8?token=antigo`;
const MASTER = `${B}/${ID}/playlist.m3u8`;
const CLEAN_360 = `${B}/${ID}/360p/audio.m3u8`;
const CLEAN_480 = `${B}/${ID}/480p/audio.m3u8`;
const CLEAN_720 = `${B}/${ID}/720p/audio.m3u8`;

const OTHER_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_KEY = OTHER_ID.replace(/-/g, "");
const OTHER_AUDIO = `${B}/${OTHER_ID}/720p/audio.m3u8`;

function lesson(key, patch = {}) {
  return {
    key,
    title: "",
    author: "",
    uploadDate: "",
    audios: {},
    firstSeenAt: 0,
    lastSeenAt: 0,
    lastCapturedAt: 0,
    ...patch,
  };
}

test("agrupa embed, áudio e playlist mestre da mesma gravação num único cartão", () => {
  const catalog = {};
  const embed = parsePandaEmbed(EMBED_URL);
  const created = addLessonEmbed(
    catalog,
    { key: embed.key, id: embed.id, zone: embed.zone, metaUrl: embed.embedUrl },
    1000
  );
  assert.equal(Object.keys(catalog).length, 1);
  assert.equal(created.key, KEY);
  assert.equal(created.metaUrl, EMBED_URL);
  assert.equal(created.firstSeenAt, 1000);

  const audio = addLessonCapture(
    catalog,
    { url: AUDIO_720, kind: "audio", quality: "720p", pageTitle: "Gravações | Portal" },
    2000
  );
  const master = addLessonCapture(catalog, { url: MASTER, kind: "master", pageTitle: "Gravações | Portal" }, 3000);
  assert.equal(audio.key, KEY);
  assert.equal(master.key, KEY);
  assert.equal(Object.keys(catalog).length, 1, "mesma gravação continua sendo um único cartão");
  assert.equal(master.metaUrl, EMBED_URL, "a URL de metadados do embed é preservada");
  assert.equal(master.pageTitle, "Gravações | Portal");
  assert.equal(master.masterUrl, MASTER);
  assert.deepEqual(master.audios, { "720p": AUDIO_720 });
  assert.equal(master.firstSeenAt, 1000);
  assert.equal(master.lastCapturedAt, 3000);

  // Outra qualidade da mesma aula vira variante, não outro cartão.
  addLessonCapture(catalog, { url: `${B}/${ID}/480p/audio.m3u8`, kind: "audio", quality: "480p" }, 3500);
  assert.equal(Object.keys(catalog).length, 1);
  assert.deepEqual(Object.keys(catalog[KEY].audios).sort(), ["480p", "720p"]);

  // Outra gravação ganha cartão próprio.
  addLessonCapture(catalog, { url: OTHER_AUDIO, kind: "audio", quality: "720p" }, 4000);
  assert.equal(Object.keys(catalog).length, 2);
  assert.ok(catalog[OTHER_KEY]);
});

test("mergeLessonVariants guarda 360p/480p/720p limpos e substitui URLs antigas com token", () => {
  const catalog = {};
  addLessonCapture(catalog, { url: AUDIO_720, kind: "audio", quality: "720p" }, 1000);
  // Captura genérica depois de uma qualidade conhecida não vira faixa extra.
  addLessonCapture(catalog, { url: `${B}/${ID}/audio.m3u8`, kind: "audio", quality: "" }, 1000);
  assert.deepEqual(Object.keys(catalog[KEY].audios), ["720p"]);
  // Catálogo antigo podia ter a captura sem qualidade junto das nomeadas; a
  // mescla com as faixas limpas da mestre remove essa sobra.
  catalog[KEY].audios[""] = `${B}/${ID}/audio.m3u8`;

  const merged = mergeLessonVariants(
    catalog,
    KEY,
    [
      { quality: "360p", url: CLEAN_360 },
      { quality: "480p", url: CLEAN_480 },
      { quality: "720p", url: CLEAN_720 },
      { quality: "1080p", url: "javascript:alert(1)" },
    ],
    5000
  );
  assert.equal(merged.variantsAt, 5000);
  assert.deepEqual(merged.audios, {
    "360p": CLEAN_360,
    "480p": CLEAN_480,
    "720p": CLEAN_720,
  });
  assert.equal(VARIANTS_TTL_MS, 7 * 24 * 60 * 60 * 1000);

  // Um audio.m3u8 genérico pedido depois pela mestre antiga não cria faixa extra.
  const late = addLessonCapture(catalog, { url: `${B}/${ID}/audio.m3u8`, kind: "audio", quality: "" }, 6000);
  assert.deepEqual(late.audios, {
    "360p": CLEAN_360,
    "480p": CLEAN_480,
    "720p": CLEAN_720,
  });
  assert.equal(late.lastCapturedAt, 6000, "a recência da captura continua sendo registrada");

  // Já numa aula sem qualidades conhecidas, a captura genérica entra (e sai
  // quando uma qualidade nomeada chega).
  const generica = `${B}/${OTHER_ID}/audio.m3u8`;
  const soGenerica = addLessonCapture(catalog, { url: generica, kind: "audio", quality: "" }, 7000);
  assert.deepEqual(soGenerica.audios, { "": generica });
  const nomeada = addLessonCapture(catalog, { url: `${B}/${OTHER_ID}/480p/audio.m3u8`, kind: "audio", quality: "480p" }, 8000);
  assert.deepEqual(nomeada.audios, { "480p": `${B}/${OTHER_ID}/480p/audio.m3u8` });
});

test("lessonQualities ordena da melhor para a pior e ignora qualidades vazias", () => {
  const item = lesson("k", {
    audios: {
      "360p": CLEAN_360,
      "": "https://cdn.exemplo.com/audio.m3u8",
      "720p": CLEAN_720,
      "480p": CLEAN_480,
    },
  });
  assert.deepEqual(
    lessonQualities(item).map((q) => q.quality),
    ["720p", "480p", "360p", ""]
  );
  assert.equal(bestQuality(item), "720p");
  assert.equal(firstAudioUrl(item), CLEAN_720);
  assert.equal(bestQuality({ audios: {} }), "");
  assert.equal(firstAudioUrl(null), "");

  assert.equal(normalizeQuality("720P"), "720p");
  assert.equal(normalizeQuality("480"), "480p");
  assert.equal(normalizeQuality(" audio "), "audio");
  assert.equal(normalizeQuality(""), "");
  assert.ok(qualityRank("720p") > qualityRank("480p"));
  assert.equal(qualityRank("desconhecida"), 0);
});

test("applyLessonMetadata preenche título, miniatura, duração, data e HLS oficiais", () => {
  const catalog = {};
  addLessonCapture(catalog, { url: AUDIO_720, kind: "audio", quality: "720p" }, 1000);
  const out = applyLessonMetadata(
    catalog,
    KEY,
    {
      title: "  CALL #265 | TESTE, CPA, CAMPANHA E OFERTA COM EXPERT JOÃO  ",
      thumbnail: "https://thumbs.tv.pandavideo.com.br/vz-e8c5769c-5b3/0acf65a6.png",
      duration: 4766.4,
      author: " Expert João ",
      uploadDate: "2026-12-22T18:07:34.000Z",
      videoHls: MASTER,
    },
    9000
  );
  assert.equal(out.title, "CALL #265 | TESTE, CPA, CAMPANHA E OFERTA COM EXPERT JOÃO");
  assert.equal(out.thumbnail, "https://thumbs.tv.pandavideo.com.br/vz-e8c5769c-5b3/0acf65a6.png");
  assert.equal(out.duration, 4766);
  assert.equal(out.author, "Expert João");
  assert.equal(out.uploadDate, "2026-12-22T18:07:34.000Z");
  assert.equal(out.videoHls, MASTER);
  assert.equal(out.metaSource, "panda");
  assert.equal(out.metaFetchedAt, 9000);

  // Campos inválidos não apagam o que já existia.
  applyLessonMetadata(
    catalog,
    KEY,
    { title: "CALL #265 | TESTE", thumbnail: "ftp://invalida", duration: -1, uploadDate: "nada", videoHls: "nada" },
    9500
  );
  assert.equal(out.thumbnail, "https://thumbs.tv.pandavideo.com.br/vz-e8c5769c-5b3/0acf65a6.png");
  assert.equal(out.duration, 4766);
  assert.equal(out.uploadDate, "2026-12-22T18:07:34.000Z");
  assert.equal(out.videoHls, MASTER);
  assert.equal(out.metaFetchedAt, 9500);

  // A duração lida da playlist só entra enquanto o oEmbed não trouxe a oficial.
  const outro = addLessonCapture(catalog, { url: OTHER_AUDIO, kind: "audio", quality: "720p" }, 1000);
  assert.equal(setLessonDuration(catalog, outro.key, 1234.6), true);
  assert.equal(outro.duration, 1235);
  assert.equal(setLessonDuration(catalog, outro.key, 999), false);
  assert.equal(outro.duration, 1235);

  assert.deepEqual(lessonMasterCandidates(out), [MASTER]);
  const capturedOnly = lesson("k", { masterUrl: `${B}/${OTHER_ID}/playlist.m3u8` });
  assert.deepEqual(lessonMasterCandidates(capturedOnly), [`${B}/${OTHER_ID}/playlist.m3u8`]);
});

test("isoDate aceita ISO, timestamp em segundos/ms e devolve vazio para lixo", () => {
  assert.equal(isoDate("2026-12-22T18:07:34.000Z"), "2026-12-22T18:07:34.000Z");
  assert.equal(isoDate(1797962854000), "2026-12-22T18:07:34.000Z");
  assert.equal(isoDate(1797962854), "2026-12-22T18:07:34.000Z");
  assert.equal(isoDate(""), "");
  assert.equal(isoDate(null), "");
  assert.equal(isoDate("data inválida"), "");
});

test("normalizeCatalog descarta lixo, normaliza qualidades e URLs", () => {
  const catalog = normalizeCatalog({
    [KEY]: {
      key: KEY,
      title: "  CALL #265 | Teste  ",
      audios: {
        "720P": CLEAN_720,
        "360p": "javascript:alert(1)",
        "": "",
        "480p": CLEAN_480,
      },
      uploadDate: "2026-12-22T18:07:34.000Z",
      thumbnail: "ftp://ruim",
    },
    vazio: null,
    "  ": { title: "sem chave" },
    invalido: "texto",
  });
  assert.deepEqual(Object.keys(catalog), [KEY]);
  assert.equal(catalog[KEY].title, "CALL #265 | Teste");
  assert.deepEqual(catalog[KEY].audios, { "720p": CLEAN_720, "480p": CLEAN_480 });
  assert.equal(catalog[KEY].uploadDate, "2026-12-22T18:07:34.000Z");
  assert.equal(catalog[KEY].thumbnail, "");
  assert.deepEqual(normalizeCatalog(null), {});
  assert.deepEqual(normalizeCatalog([]), {});
});

test("lessonNumber lê CALL, Aula, #n e numeração inicial sem confundir com anos", () => {
  assert.equal(lessonNumber("CALL #265 | TESTE, CPA, CAMPANHA E OFERTA COM EXPERT JOÃO"), 265);
  assert.equal(lessonNumber("Aula 03 - Boas-vindas"), 3);
  assert.equal(lessonNumber("Expert João - Aula 12 - Configurando o Panda"), 12);
  assert.equal(lessonNumber("CALL 264 - Revisão"), 264);
  assert.equal(lessonNumber("#10 - Oferta"), 10);
  assert.equal(lessonNumber("10 - Oferta"), 10);
  assert.equal(lessonNumber("Aula nº 7"), 7);
  assert.equal(lessonNumber("Módulo 10"), null);
  assert.equal(lessonNumber("Gravações | Portal"), null);
  assert.equal(lessonNumber(""), null);
  assert.equal(lessonNumber(null), null);
});

test("sortLessons: identificadas primeiro; data decrescente; sem data, número decrescente; genéricas por recência", () => {
  const list = [
    lesson("generica-recente", { lastCapturedAt: 9000 }),
    lesson("generica-antiga", { lastCapturedAt: 8000 }),
    lesson("antiga", { title: "CALL #248 | Antiga", uploadDate: "2026-12-01T00:00:00.000Z", lastCapturedAt: 5000 }),
    lesson("nova", { title: "CALL #265 | Nova", uploadDate: "2026-12-22T18:07:34.000Z", lastCapturedAt: 1000 }),
    lesson("meio", { title: "CALL #260 | Meio", uploadDate: "2026-12-10T00:00:00.000Z", lastCapturedAt: 7000 }),
  ];
  assert.deepEqual(
    sortLessons(list).map((l) => l.key),
    ["nova", "meio", "antiga", "generica-recente", "generica-antiga"]
  );
  assert.deepEqual(list.map((l) => l.key).slice(0, 2), ["generica-recente", "generica-antiga"], "não altera a lista original");

  const semData = [
    lesson("g", { lastCapturedAt: 99999 }),
    lesson("n263", { title: "CALL #263 | Uma" }),
    lesson("n265", { title: "CALL #265 | Outra" }),
    lesson("n264", { title: "CALL #264 | Mais uma" }),
  ];
  assert.deepEqual(sortLessons(semData).map((l) => l.key), ["n265", "n264", "n263", "g"]);

  // Uma aula numerada sem data ainda fica à frente de uma numerada mais antiga.
  const mistas = [
    lesson("n264", { title: "CALL #264 | Com data", uploadDate: "2026-12-20T00:00:00.000Z" }),
    lesson("n265", { title: "CALL #265 | Sem data" }),
  ];
  assert.deepEqual(sortLessons(mistas).map((l) => l.key), ["n265", "n264"]);
});

test("pruneCatalog mantém as mais recentes pela captura, mesmo sem título", () => {
  assert.equal(MAX_LESSONS, 100);
  const catalog = {
    a: lesson("a", { title: "CALL #1 | Antiga", firstSeenAt: 1000, lastSeenAt: 1000 }),
    b: lesson("b", { title: "CALL #2 | Nova", firstSeenAt: 2000, lastSeenAt: 2000 }),
    c: lesson("c", { firstSeenAt: 4000, lastSeenAt: 4000 }),
    d: lesson("d", { title: "CALL #3 | Recente", firstSeenAt: 3000, lastSeenAt: 3500 }),
  };
  const pruned = pruneCatalog(catalog, 2);
  assert.deepEqual(Object.keys(pruned).sort(), ["c", "d"]);
  assert.equal(Object.keys(catalog).length, 4, "não altera o catálogo original");
  assert.equal(pruneCatalog(catalog, 10), catalog, "sem excesso devolve o mesmo objeto");
  assert.deepEqual(pruneCatalog(catalog, 0), {});
});

test("normalizeText e matchesSearch ignoram acentos e maiúsculas", () => {
  assert.equal(normalizeText("  Configuração   de OFERTA  "), "configuracao de oferta");
  const a = lesson("a", { title: "CALL #10 | Configuração de Oferta", author: "João Silva" });
  assert.equal(matchesSearch(a, "configuracao"), true);
  assert.equal(matchesSearch(a, "CONFIGURAÇÃO"), true);
  assert.equal(matchesSearch(a, "joao oferta"), true);
  assert.equal(matchesSearch(a, "  "), true);
  assert.equal(matchesSearch(a, "campanha"), false);
  assert.equal(matchesSearch(lesson("v", {}), "10"), false);
});

test("searchLessons encontra por número (10, #10, call 10), pelo título e não casa 10 com 100", () => {
  const list = [
    lesson("a", { title: "CALL #10 | Configuração de Oferta", author: "João Silva" }),
    lesson("b", { title: "CALL #100 | Configuração Avançada", author: "João Silva" }),
    lesson("c", { title: "Aula 03 - Módulo 10", author: "" }),
    lesson("d", { title: "CALL #265 | TESTE, CPA, CAMPANHA E OFERTA COM EXPERT JOÃO", author: "" }),
    lesson("e", { title: "", author: "João" }),
    lesson("f", { title: "Aula 04 - Módulo 100" }),
  ];
  const keys = (query) => searchLessons(list, query).map((l) => l.key);

  assert.deepEqual(keys("10"), ["a", "c"]);
  assert.deepEqual(keys("#10"), ["a", "c"]);
  assert.deepEqual(keys("call 10"), ["a"]);
  assert.deepEqual(keys("call #10"), ["a"]);
  assert.deepEqual(keys("  CALL   #10  "), ["a"]);
  assert.deepEqual(keys("265"), ["d"]);
  assert.deepEqual(keys("call 265"), ["d"]);
  assert.deepEqual(keys("configuracao"), ["a", "b"]);
  assert.deepEqual(keys("JOAO"), ["a", "b", "d", "e"]);
  assert.deepEqual(keys("modulo 10"), ["c"]);
  assert.deepEqual(keys("oferta"), ["a", "d"]);
  assert.deepEqual(keys("aula 03"), ["c"]);
  assert.deepEqual(keys("999"), []);
  assert.deepEqual(keys(""), ["a", "b", "c", "d", "e", "f"]);
  assert.notEqual(searchLessons(list, ""), list, "sem filtro devolve uma cópia");
  assert.deepEqual(searchLessons(null, "10"), []);
});
