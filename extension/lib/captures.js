// Catálogo persistente das aulas capturadas: uma entrada por gravação (não por
// qualidade), com título/miniatura/data oficiais, variantes de áudio e busca.
// Funções puras (sem chrome.*) para poderem ser testadas e reutilizadas.

import { audioQuality, cleanTitle, isHttpUrl, recordingInfo } from "./util.js";

export const MAX_LESSONS = 100;
export const VARIANTS_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function isoDate(value) {
  if (value === undefined || value === null || value === "") return "";
  const ms =
    typeof value === "number"
      ? value < 1e12
        ? value * 1000
        : value
      : Date.parse(String(value));
  if (!Number.isFinite(ms)) return "";
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? "" : date.toISOString();
}

export function normalizeQuality(value) {
  const raw = String(value || "").trim().toLowerCase();
  if (!raw) return "";
  const match = raw.match(/^(\d{3,4})p?$/);
  return match ? `${match[1]}p` : raw;
}

// Quanto maior, melhor a qualidade. Qualidade desconhecida (0) fica por último.
export function qualityRank(quality) {
  const match = String(quality || "").match(/(\d{3,4})/);
  return match ? Number(match[1]) : 0;
}

export function normalizeLesson(raw = {}) {
  const source = raw && typeof raw === "object" ? raw : {};
  const audios = {};
  const rawAudios = source.audios && typeof source.audios === "object" ? source.audios : {};
  for (const [quality, url] of Object.entries(rawAudios)) {
    if (typeof url === "string" && isHttpUrl(url)) audios[normalizeQuality(quality)] = url;
  }
  return {
    key: String(source.key || "").trim(),
    id: String(source.id || "").trim().toLowerCase(),
    zone: String(source.zone || "").trim().toLowerCase(),
    title: cleanTitle(source.title || ""),
    pageTitle: cleanTitle(source.pageTitle || ""),
    thumbnail: isHttpUrl(source.thumbnail) ? source.thumbnail : "",
    duration: Number(source.duration) > 0 ? Math.round(Number(source.duration)) : 0,
    author: cleanTitle(source.author || ""),
    uploadDate: isoDate(source.uploadDate),
    metaSource: source.metaSource === "panda" ? "panda" : "",
    metaFetchedAt: Number(source.metaFetchedAt) || 0,
    metaUrl: typeof source.metaUrl === "string" ? source.metaUrl : "",
    videoHls: isHttpUrl(source.videoHls) ? source.videoHls : "",
    masterUrl: isHttpUrl(source.masterUrl) ? source.masterUrl : "",
    audios,
    variantsAt: Number(source.variantsAt) || 0,
    firstSeenAt: Number(source.firstSeenAt) || 0,
    lastSeenAt: Number(source.lastSeenAt) || 0,
    lastCapturedAt: Number(source.lastCapturedAt) || 0,
  };
}

export function normalizeCatalog(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!value || typeof value !== "object") continue;
    const lesson = normalizeLesson({ ...value, key: value.key || key });
    if (lesson.key) out[lesson.key] = lesson;
  }
  return out;
}

// Qualidades disponíveis, da melhor para a pior (a desconhecida fica por último).
export function lessonQualities(lesson) {
  const audios = (lesson && lesson.audios) || {};
  return Object.entries(audios)
    .filter(([, url]) => Boolean(url))
    .map(([quality, url], index) => ({ quality, url, index }))
    .sort((a, b) => qualityRank(b.quality) - qualityRank(a.quality) || a.index - b.index)
    .map(({ quality, url }) => ({ quality, url }));
}

export function bestQuality(lesson) {
  const list = lessonQualities(lesson);
  return list.length ? list[0].quality : "";
}

export function firstAudioUrl(lesson) {
  const list = lessonQualities(lesson);
  return list.length ? list[0].url : "";
}

// Playlists mestres conhecidas para uma aula, na ordem de preferência: a
// oficial do oEmbed (estável, sem token de sessão) e depois a capturada.
export function lessonMasterCandidates(lesson) {
  const out = [];
  if (lesson && isHttpUrl(lesson.videoHls)) out.push(lesson.videoHls);
  if (lesson && isHttpUrl(lesson.masterUrl) && !out.includes(lesson.masterUrl)) out.push(lesson.masterUrl);
  return out;
}

function ensureLesson(catalog, key) {
  if (!catalog[key]) catalog[key] = normalizeLesson({ key });
  return catalog[key];
}

function touch(lesson, ts) {
  if (!lesson.firstSeenAt) lesson.firstSeenAt = ts;
  lesson.lastSeenAt = Math.max(lesson.lastSeenAt || 0, ts);
}

// Aula descoberta pelo player incorporado (embed): registra a gravação antes
// de qualquer áudio ser pedido.
export function addLessonEmbed(catalog, embed, ts = Date.now()) {
  const key = String((embed && (embed.key || recordingInfo(embed.metaUrl || "").key)) || "").trim();
  if (!key) return null;
  const lesson = ensureLesson(catalog, key);
  if (embed.id) lesson.id = String(embed.id).toLowerCase();
  if (embed.zone) lesson.zone = String(embed.zone).toLowerCase();
  if (!lesson.metaUrl && isHttpUrl(embed.metaUrl)) lesson.metaUrl = embed.metaUrl;
  if (embed.pageTitle) lesson.pageTitle = cleanTitle(embed.pageTitle);
  touch(lesson, ts);
  return lesson;
}

// Captura de audio.m3u8 (kind "audio") ou da playlist mestre (kind "master").
// Cada qualidade vira uma variante dentro da mesma aula; a URL mais recente
// daquela qualidade substitui a anterior.
export function addLessonCapture(catalog, capture, ts = Date.now()) {
  const url = String((capture && capture.url) || "");
  const info = recordingInfo(url);
  if (!info.key) return null;
  const lesson = ensureLesson(catalog, info.key);
  if (info.id && !lesson.id) lesson.id = String(info.id).toLowerCase();
  if (info.zone && !lesson.zone) lesson.zone = String(info.zone).toLowerCase();
  if (!lesson.metaUrl) lesson.metaUrl = url;
  if (capture.pageTitle) lesson.pageTitle = cleanTitle(capture.pageTitle);
  touch(lesson, ts);
  lesson.lastCapturedAt = Math.max(lesson.lastCapturedAt || 0, ts);

  if (capture.kind === "master") {
    lesson.masterUrl = url;
    return lesson;
  }

  const quality = normalizeQuality(capture.quality || audioQuality(url));
  // A mestre já listou as qualidades reais desta aula: um audio.m3u8 genérico
  // (sem qualidade no caminho) que o player pedir depois não vira uma faixa
  // "padrão" extra no seletor.
  if (!quality && Object.keys(lesson.audios).some((item) => item)) return lesson;
  for (const [existingQuality, existingUrl] of Object.entries(lesson.audios)) {
    if (existingUrl === url && existingQuality !== quality) delete lesson.audios[existingQuality];
  }
  // Se a qualidade antiga era desconhecida e agora sabemos qual é, a nova manda.
  if (quality && lesson.audios[""] && lesson.audios[""] !== url) delete lesson.audios[""];
  lesson.audios[quality] = url;
  return lesson;
}

// Junta as faixas de áudio (360p/480p/720p...) lidas da playlist mestre. As
// URLs derivadas da mestre (sem token de sessão) substituem as capturadas
// antes, que podem expirar quando o usuário volta à aula dias depois.
export function mergeLessonVariants(catalog, key, variants, ts = Date.now()) {
  const lesson = ensureLesson(catalog, key);
  const list = Array.isArray(variants) ? variants : [];
  let merged = 0;
  for (const variant of list) {
    const url = variant && variant.url;
    if (!isHttpUrl(url)) continue;
    const quality = normalizeQuality(variant.quality || audioQuality(url));
    if (!quality) continue;
    if (lesson.audios[quality] === url) continue;
    for (const [existingQuality, existingUrl] of Object.entries(lesson.audios)) {
      if (existingUrl === url && existingQuality !== quality) delete lesson.audios[existingQuality];
    }
    lesson.audios[quality] = url;
    merged += 1;
  }
  // A mestre listou as faixas com qualidade: a captura antiga sem qualidade
  // definida (mesma gravação) vira ruído duplicado e sai do seletor.
  if (merged > 0 && lesson.audios[""]) delete lesson.audios[""];
  lesson.variantsAt = ts;
  return lesson;
}

export function applyLessonMetadata(catalog, key, meta, ts = Date.now()) {
  const lesson = ensureLesson(catalog, key);
  if (meta.title) lesson.title = cleanTitle(meta.title);
  if (isHttpUrl(meta.thumbnail)) lesson.thumbnail = meta.thumbnail;
  if (Number(meta.duration) > 0) lesson.duration = Math.round(Number(meta.duration));
  if (meta.author) lesson.author = cleanTitle(meta.author);
  const uploadDate = isoDate(meta.uploadDate);
  if (uploadDate) lesson.uploadDate = uploadDate;
  if (isHttpUrl(meta.videoHls)) lesson.videoHls = meta.videoHls;
  if (meta.title) {
    lesson.metaSource = "panda";
    lesson.metaFetchedAt = ts;
  }
  return lesson;
}

export function setLessonDuration(catalog, key, duration) {
  const lesson = catalog[key];
  const seconds = Number(duration);
  if (!lesson || !Number.isFinite(seconds) || seconds <= 0 || lesson.duration) return false;
  lesson.duration = Math.round(seconds);
  return true;
}

// ---------------------------------------------------------------------------
// Ordenação: aula mais recente primeiro, decrescendo pelo número.
// ---------------------------------------------------------------------------

export function lessonNumber(title) {
  const text = String(title || "");
  const patterns = [
    /\b(?:call|aula|lesson|epis[oó]dio|episodio|ep|encontro)\s*(?:n[ºo°.]*\s*)?#?\s*(\d{1,4})\b/i,
    /#\s*(\d{1,4})\b/,
    /^\s*(\d{1,4})\s*[-–—:.)|]/,
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match) return Number(match[1]);
  }
  return null;
}

function lessonDateMs(lesson) {
  const ms = Date.parse((lesson && lesson.uploadDate) || "");
  return Number.isFinite(ms) ? ms : 0;
}

function lessonSeenAt(lesson) {
  return Math.max(
    Number(lesson && lesson.lastCapturedAt) || 0,
    Number(lesson && lesson.lastSeenAt) || 0,
    Number(lesson && lesson.firstSeenAt) || 0
  );
}

// Aulas identificadas (data oficial ou número no título) vêm primeiro:
// data de publicação decrescente; sem data, número decrescente; sem nenhum
// dos dois, recência da captura. Assim a aula mais recente (#265) fica no topo
// mesmo enquanto outra captura ainda está sem metadados.
export function sortLessons(list) {
  const rows = (Array.isArray(list) ? list : []).map((lesson, index) => {
    const date = lessonDateMs(lesson);
    const number = lessonNumber(lesson && lesson.title);
    return {
      lesson,
      index,
      date,
      number,
      rank: date ? 2 : number !== null ? 1 : 0,
      seen: lessonSeenAt(lesson),
    };
  });
  rows.sort((a, b) => {
    if (a.date && b.date && a.date !== b.date) return b.date - a.date;
    if (a.number !== null && b.number !== null && a.number !== b.number) return b.number - a.number;
    if (a.rank !== b.rank) return b.rank - a.rank;
    const aKey = a.date || a.seen;
    const bKey = b.date || b.seen;
    if (aKey !== bKey) return bKey - aKey;
    if (a.index !== b.index) return a.index - b.index;
    return String(a.lesson.key || "").localeCompare(String(b.lesson.key || ""));
  });
  return rows.map((row) => row.lesson);
}

// Mantém só as aulas mais recentes no catálogo (as mais antigas saem primeiro).
// A poda usa a recência de captura, não a ordem de exibição: uma aula recém
// descoberta ainda sem título não pode ser descartada por isso.
export function pruneCatalog(catalog, max = MAX_LESSONS) {
  const rows = Object.values(catalog || {});
  const limit = Math.max(0, Number.isFinite(max) ? max : MAX_LESSONS);
  if (rows.length <= limit) return catalog;
  const kept = rows
    .slice()
    .sort((a, b) => {
      const diff = lessonSeenAt(b) - lessonSeenAt(a);
      if (diff) return diff;
      return String(a.key || "").localeCompare(String(b.key || ""));
    })
    .slice(0, limit);
  const out = {};
  for (const lesson of kept) out[lesson.key] = lesson;
  return out;
}

// ---------------------------------------------------------------------------
// Busca por número ou texto (sem diferenciar acentos nem maiúsculas)
// ---------------------------------------------------------------------------

export function normalizeText(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

export function matchesSearch(lesson, query) {
  const normalized = normalizeText(query);
  if (!normalized) return true;
  const title = normalizeText(lesson && lesson.title);
  const author = normalizeText(lesson && lesson.author);
  const haystack = `${title} ${author}`;
  const number = lessonNumber(lesson && lesson.title);

  for (const token of normalized.split(" ").filter(Boolean)) {
    const digits = token.replace(/^#/, "");
    if (/^\d+$/.test(digits)) {
      const wanted = Number(digits);
      if (number === wanted) continue;
      // Número no meio do título (ex.: "Módulo 10") sem casar "100" com "10".
      if (new RegExp(`(^|\\D)${digits}(?!\\d)`).test(title)) continue;
      return false;
    }
    if (!haystack.includes(token)) return false;
  }
  return true;
}

export function searchLessons(list, query) {
  const source = Array.isArray(list) ? list : [];
  if (!String(query || "").trim()) return source.slice();
  return source.filter((lesson) => matchesSearch(lesson, query));
}
