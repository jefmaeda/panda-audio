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
