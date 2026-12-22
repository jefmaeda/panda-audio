// Verificação básica de integridade do arquivo baixado (fMP4 ou MPEG-TS).
// Não substitui um player, mas pega arquivo vazio, truncado ou com cara de HTML/erro.

import { DownloadError } from "./hls.js";
import { formatBytes } from "./util.js";

function asciiAt(bytes, offset, text) {
  if (offset < 0 || offset + text.length > bytes.length) return false;
  for (let i = 0; i < text.length; i += 1) {
    if (bytes[offset + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

function findAscii(bytes, text) {
  const first = text.charCodeAt(0);
  const limit = bytes.length - text.length;
  for (let i = 0; i <= limit; i += 1) {
    if (bytes[i] !== first) continue;
    if (asciiAt(bytes, i, text)) return i;
  }
  return -1;
}

export async function verifyAudioFile(file, { ext = ".m4a", expectSize = 0, strictSize = false } = {}) {
  if (!file || !file.size) {
    throw new DownloadError("O arquivo saiu vazio. A URL pode ter expirado; capture de novo.", "EMPTY_FILE");
  }

  if (strictSize && expectSize && file.size !== expectSize) {
    throw new DownloadError(
      `O arquivo ficou com ${formatBytes(file.size)}, mas deveria ter ${formatBytes(expectSize)}. Tente retomar o download.`,
      "SIZE_MISMATCH"
    );
  }

  const headSize = Math.min(file.size, 1024 * 1024);
  const head = new Uint8Array(await file.slice(0, headSize).arrayBuffer());

  if (ext === ".ts") {
    if (head[0] !== 0x47) {
      throw new DownloadError("O arquivo não parece um MPEG-TS válido (bytes iniciais inesperados).", "INVALID_FILE");
    }
    return { ok: true, kind: "mpegts", size: file.size };
  }

  const isFtyp = asciiAt(head, 4, "ftyp");
  const hasMoov = findAscii(head, "moov") >= 0;
  const hasMoof = findAscii(head, "moof") >= 0;
  const hasMdat = findAscii(head, "mdat") >= 0;

  if (!isFtyp || !hasMoov || (!hasMoof && !hasMdat)) {
    throw new DownloadError(
      "O arquivo baixado não parece um áudio fMP4 válido (faltou ftyp/moov/moof). A URL pode ter expirado ou o servidor devolveu outra coisa.",
      "INVALID_FILE"
    );
  }

  return { ok: true, kind: "fmp4", size: file.size };
}
