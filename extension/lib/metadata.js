// Metadados oficiais da Panda Video (oEmbed): título, miniatura e duração de
// cada gravação. A consulta é pública (não precisa de token), usa somente
// leitura e serve para identificar qual áudio pertence a qual aula.

import { cleanTitle, isHttpUrl, recordingInfo } from "./util.js";

export const PANDA_OEMBED_URL = "https://api-v2.pandavideo.com.br/oembed";
export const METADATA_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isPandaHost(hostname) {
  return /(^|\.)tv\.pandavideo\.com\.br$/i.test(String(hostname || ""));
}

// Endereços que o oEmbed da Panda entende para uma captura. Em produção só
// consulta domínios da própria Panda; allowAnyHost existe apenas para os testes
// automatizados (servidor local).
export function pandaMetadataTargets(url, { allowAnyHost = false } = {}) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch (e) {
    return [];
  }
  const info = recordingInfo(url);
  if (!info.key) return [];
  const panda = isPandaHost(parsed.hostname);
  if (!panda && !allowAnyHost) return [];

  const targets = [];
  if (panda && info.zone && UUID_RE.test(info.id)) {
    targets.push(`https://player-${info.zone}.tv.pandavideo.com.br/embed/?v=${encodeURIComponent(info.id)}`);
  }
  // A URL original fica como reserva (e é a única no modo de teste).
  targets.push(parsed.href);
  return Array.from(new Set(targets));
}

export function canResolveMetadata(url, options = {}) {
  return pandaMetadataTargets(url, options).length > 0;
}

function oembedEndpoint(base, target) {
  const value = String(base || PANDA_OEMBED_URL);
  return `${value}${value.includes("?") ? "&" : "?"}url=${encodeURIComponent(target)}`;
}

function metadataTitle(value) {
  let title = String(value || "").replace(/\s+/g, " ").trim();
  title = title.replace(/\.(?:mp4|m4v|mov|webm|mkv|avi)$/i, "");
  return cleanTitle(title);
}

function metadataDate(value) {
  if (value === undefined || value === null || value === "") return "";
  const ms = typeof value === "number" ? (value < 1e12 ? value * 1000 : value) : Date.parse(String(value));
  if (!Number.isFinite(ms)) return "";
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? "" : date.toISOString();
}

export function parsePandaOEmbed(payload) {
  if (!payload || typeof payload !== "object") return null;
  const title = metadataTitle(payload.title);
  if (!title) return null;

  const thumbnailRaw = typeof payload.thumbnail_url === "string" ? payload.thumbnail_url.trim() : "";
  const thumbnail = thumbnailRaw && isHttpUrl(thumbnailRaw) ? thumbnailRaw : "";
  const durationRaw = Number(payload.duration);
  const duration = Number.isFinite(durationRaw) && durationRaw > 0 ? Math.round(durationRaw) : 0;
  const author = metadataTitle(payload.author_name);
  const uploadDate = metadataDate(payload.upload_date !== undefined ? payload.upload_date : payload.uploadDate);
  const hlsRaw = typeof payload.video_hls === "string" ? payload.video_hls.trim() : "";
  const videoHls = hlsRaw && isHttpUrl(hlsRaw) ? hlsRaw : "";
  return { title, thumbnail, duration, author, uploadDate, videoHls };
}

export async function fetchPandaMetadata(url, options = {}) {
  const { base = PANDA_OEMBED_URL, fetchImpl = fetch, timeoutMs = 8000, allowAnyHost = false } = options;
  const targets = pandaMetadataTargets(url, { allowAnyHost });
  if (!targets.length) return null;

  for (const target of targets) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(oembedEndpoint(base, target), {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: controller.signal,
        cache: "no-store",
      });
      if (!res || !res.ok) continue;
      const data = await res.json();
      const meta = parsePandaOEmbed(data);
      if (meta) return meta;
    } catch (e) {
      // Rede fora, JSON inválido ou timeout: tenta o próximo endereço e, se
      // todos falharem, o download continua sem bloquear.
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}
