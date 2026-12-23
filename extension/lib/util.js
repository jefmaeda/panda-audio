// Utilidades compartilhadas pela extensão (popup, opções, offscreen e service worker).
// Nada aqui depende de APIs exclusivas de um contexto.

export const APP_NAME = "Baixar Áudio Panda";
export const M4A = ".m4a";
export const TS = ".ts";

export function formatBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toLocaleString("pt-BR", { maximumFractionDigits: 2 })} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toLocaleString("pt-BR", { maximumFractionDigits: 1 })} MB`;
  if (n >= 1024) return `${(n / 1024).toLocaleString("pt-BR", { maximumFractionDigits: 0 })} KB`;
  return `${Math.round(n)} B`;
}

export function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return "—";
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return `${m}:${String(s).padStart(2, "0")}`;
}

export function formatSpeed(bytesPerSecond) {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return "";
  return `${formatBytes(bytesPerSecond)}/s`;
}

export function formatEta(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return "";
  if (seconds < 60) return `${Math.ceil(seconds)} s restantes`;
  if (seconds < 3600) return `${Math.ceil(seconds / 60)} min restantes`;
  return `${(seconds / 3600).toLocaleString("pt-BR", { maximumFractionDigits: 1 })} h restantes`;
}

export function formatDate(ts) {
  if (!ts) return "";
  try {
    return new Date(ts).toLocaleString("pt-BR", {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch (e) {
    return "";
  }
}

export function sanitizeName(name) {
  let value = String(name || "")
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "")
    .replace(/\.+$/, "");
  if (!value) value = "Aula";
  if (value.length > 120) value = value.slice(0, 120).trim();
  return value || "Aula";
}

export function baseName(name) {
  return sanitizeName(name).replace(/\.(m4a|mp4|m4s|ts|aac)$/i, "");
}

export function titleToName(title) {
  return baseName(cleanTitle(title));
}

// Título legível para mostrar na interface: sem quebras de linha extras nem
// sufixos comuns de plataformas (ex.: "Aula 01 - Curso | Panda").
export function cleanTitle(title) {
  let value = String(title || "")
    .replace(/\s+/g, " ")
    .trim();
  value = value.replace(/\s*[|•]\s*(Panda|Panda Video|YouTube|Vimeo|Hotmart|Kajabi)\s*$/i, "");
  value = value.replace(/\s+-\s+(Panda|Panda Video)\s*$/i, "");
  return value.trim();
}

// Qualidade legível a partir da URL do HLS (ex.: ".../720p/audio.m3u8" → "720p").
export function audioQuality(url) {
  try {
    const match = new URL(url).pathname.match(/(?:^|[\/_-])(\d{3,4}p)(?=[\/_.-]|$)/i);
    return match ? match[1].toLowerCase() : "";
  } catch (e) {
    return "";
  }
}

// Duração curta e legível para cartões: "12 min", "1 h", "1 h 05 min".
export function formatMinutes(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return "";
  const total = Math.max(1, Math.round(seconds / 60));
  if (total < 60) return `${total} min`;
  const h = Math.floor(total / 60);
  const m = total % 60;
  return m ? `${h} h ${String(m).padStart(2, "0")} min` : `${h} h`;
}

// Identifica a gravação por trás da URL HLS. Em URLs da Panda Video o caminho é
// /{video_external_id}/{qualidade}/audio.m3u8 ou /{video_external_id}/playlist.m3u8:
// o ID muda a cada gravação, mesmo quando a aba é uma lista com o mesmo título.
export function recordingInfo(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch (e) {
    return { key: "", name: "" };
  }
  const parts = parsed.pathname
    .split("/")
    .filter(Boolean)
    .map((part) => {
      try {
        return decodeURIComponent(part);
      } catch (e) {
        return part;
      }
    });
  if (parts.length) parts.pop(); // nome do arquivo .m3u8

  // IDs técnicos (UUID/hex) podem aparecer antes de qualidade ou de faixas de
  // áudio alternativo (ex.: /{id}/audio_alternative_en/audio.m3u8).
  const uuid = parts.find((part) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(part));
  if (uuid) return { key: uuid.replace(/-/g, "").toLowerCase(), name: "" };
  while (parts.length && /^(?:\d{3,4}p|\d{3,4}x\d{3,4}|[248]k)$/i.test(parts[parts.length - 1])) parts.pop();
  while (parts.length > 1 && /^(?:audio|video|subtitle|playlist|master)[_-]/i.test(parts[parts.length - 1])) parts.pop();
  const id = (parts.length ? parts[parts.length - 1] : "").trim();
  if (!id) return { key: `${parsed.host}${parsed.pathname}`.toLowerCase(), name: "" };

  const compact = id.replace(/[-_]/g, "");
  const opaque = /^[0-9a-f]{16,}$/i.test(compact) || /^\d{6,}$/.test(compact) || id.length > 48;
  if (opaque) return { key: compact.toLowerCase(), name: "" };

  // Se o endereço trouxer um nome legível (ex.: "aula-01-boas-vindas"), usa como título.
  if (/[-_\s]/.test(id) && id.length >= 4) {
    const name = id
      .replace(/[-_]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/\b\p{L}/gu, (char) => char.toUpperCase());
    return { key: id.toLowerCase(), name };
  }
  return { key: id.toLowerCase(), name: "" };
}

// Dá um nome distinto a cada gravação capturada na mesma aba. Quando a aba é uma
// lista (ex.: "Gravações | O Gaijin Milionário") e todas as capturas têm o mesmo
// título, usa "Gravação 1", "Gravação 2"... pela ordem em que cada ID apareceu,
// mantendo o mesmo rótulo para o áudio e a playlist mestre da mesma gravação.
export function labelCaptures(captures, pageTitle = "") {
  const list = Array.isArray(captures) ? captures : [];
  const page = cleanTitle(pageTitle);
  const infos = list.map((capture) => recordingInfo(capture && capture.url));
  const numbers = new Map();
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const key = infos[i].key || `__${i}`;
    if (!numbers.has(key)) numbers.set(key, numbers.size + 1);
  }
  const distinctRecordings = numbers.size;
  const titles = new Set(
    list
      .map((capture, index) => cleanTitle((capture && capture.title) || "") || infos[index].name || page)
      .filter(Boolean)
  );
  const repeatedPageTitle = distinctRecordings > 1 && titles.size <= 1;

  return list.map((capture, index) => {
    const info = infos[index];
    const key = info.key || `__${index}`;
    const recordingNo = numbers.get(key) || 1;
    const fallbackTitle = info.name || `Gravação ${recordingNo}`;
    const title = repeatedPageTitle
      ? fallbackTitle
      : cleanTitle((capture && capture.title) || "") || page || fallbackTitle;
    return { capture, title, recordingNo, recordingKey: key, distinctRecordings, numbered: repeatedPageTitle };
  });
}

export function isHttpUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch (e) {
    return false;
  }
}

export function isVideoPlaylist(url) {
  try {
    return /\/video[^/]*\.m3u8$/i.test(new URL(url).pathname);
  } catch (e) {
    return false;
  }
}

export function monthFolder(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
}

export function escapeDriveQuery(value) {
  return String(value || "").replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

export function randomId() {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

export function deepMerge(base, patch) {
  if (Array.isArray(base) || Array.isArray(patch)) return patch === undefined ? base : patch;
  if (typeof base !== "object" || base === null) return patch === undefined ? base : patch;
  if (typeof patch !== "object" || patch === null) return patch === undefined ? base : patch;
  const out = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    out[key] = deepMerge(base[key], value);
  }
  return out;
}

export function bytesToHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function base64UrlEncode(bytes) {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function errorMessage(error) {
  if (!error) return "Erro desconhecido.";
  if (typeof error === "string") return error;
  return error.message || String(error);
}
