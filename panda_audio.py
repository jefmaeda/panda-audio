#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Baixar áudio de aulas em HLS (Panda Video) — versão 1.0

O que faz:
  - Lê a playlist .m3u8 da aula (a URL que você copia no F12 > Network)
  - Baixa SOMENTE o áudio (ignora o vídeo)
  - Junta tudo e salva um arquivo .m4a pronto para ouvir no celular

Uso com janela:
  python panda_audio.py

Uso pela linha de comando (para testes):
  python panda_audio.py --url "https://.../audio.m3u8" --out "C:\\Users\\SeuUsuario\\Downloads" --name Aula01
  python panda_audio.py --url "https://.../audio.m3u8" --info
"""

from __future__ import annotations

import argparse
import json
import os
import queue
import re
import shutil
import subprocess
import sys
import threading
import time
from dataclasses import dataclass
from datetime import timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Callable, Optional
from urllib.parse import urljoin, urlparse

import requests

try:
    import tkinter as tk
    from tkinter import ttk, filedialog, messagebox
except Exception:  # pragma: no cover - só acontece se o Python vier sem Tk
    tk = None


APP_NAME = "Baixar áudio — Panda"
UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/131.0.0.0 Safari/537.36"
)
CHUNK = 256 * 1024


class Cancelled(Exception):
    """Download cancelado pelo usuário."""


class DownloadError(Exception):
    """Erro amigável para mostrar na tela."""


@dataclass
class Segment:
    url: str
    length: Optional[int] = None
    offset: Optional[int] = None
    key: Optional[dict] = None


@dataclass
class MediaInfo:
    media_url: str
    init_url: Optional[str]
    init_range: Optional[tuple[int, int]]
    segments: list[Segment]
    duration: float
    encrypted: bool

    @property
    def total_bytes(self) -> int:
        total = 0
        if self.init_range:
            length, offset = self.init_range
            total = max(total, offset + length)
        for s in self.segments:
            if s.length is not None and s.offset is not None:
                total = max(total, s.offset + s.length)
        return total


# ---------------------------------------------------------------------------
# Utilidades
# ---------------------------------------------------------------------------

def safe_name(name: str) -> str:
    name = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", name or "").strip().strip(".")
    return name[:120] or "Aula"


def unique_path(path: Path) -> Path:
    if not path.exists():
        return path
    for i in range(2, 10000):
        candidate = path.with_name(f"{path.stem} ({i}){path.suffix}")
        if not candidate.exists():
            return candidate
    return path.with_name(f"{path.stem} ({int(time.time())}){path.suffix}")


def default_out_dir() -> Path:
    downloads = Path.home() / "Downloads"
    if not downloads.exists():
        downloads = Path.home()
    return downloads / "Panda Audio"


def human_size(n: Optional[int]) -> str:
    if not n:
        return "?"
    if n >= 1024 ** 3:
        return f"{n / 1024 ** 3:.2f} GB"
    if n >= 1024 ** 2:
        return f"{n / 1024 ** 2:.1f} MB"
    return f"{n / 1024:.0f} KB"


def human_time(seconds: float) -> str:
    seconds = max(0, int(seconds))
    return str(timedelta(seconds=seconds))


def parse_attrs(line: str) -> dict[str, str]:
    """Lê atributos de linhas tipo #EXT-X-KEY:METHOD=AES-128,URI="..." """
    attrs: dict[str, str] = {}
    body = line.split(":", 1)[1] if ":" in line else ""
    for m in re.finditer(r'([A-Z0-9-]+)=("([^"]*)"|[^,]*)', body):
        key = m.group(1)
        val = m.group(3) if m.group(3) is not None else m.group(2)
        attrs[key] = val
    return attrs


def parse_byterange(value: str, last_end: Optional[int] = None) -> tuple[int, int]:
    value = value.strip()
    if "@" in value:
        length_s, offset_s = value.split("@", 1)
        return int(length_s), int(offset_s)
    return int(value), int(last_end or 0)


# ---------------------------------------------------------------------------
# HTTP
# ---------------------------------------------------------------------------

def http_get(
    url: str,
    *,
    stream: bool = False,
    timeout: int = 60,
    range_header: Optional[str] = None,
):
    headers = {"User-Agent": UA, "Accept": "*/*"}
    if range_header:
        headers["Range"] = f"bytes={range_header}"

    response = requests.get(url, headers=headers, stream=stream, timeout=timeout)

    # Alguns servidores exigem Referer/Origin. Tentamos de novo antes de desistir.
    if response.status_code in (401, 403):
        parsed = urlparse(url)
        headers["Referer"] = f"{parsed.scheme}://{parsed.netloc}/"
        headers["Origin"] = f"{parsed.scheme}://{parsed.netloc}"
        response.close()
        response = requests.get(url, headers=headers, stream=stream, timeout=timeout)

    if response.status_code >= 400:
        response.close()
        if response.status_code in (401, 403):
            raise DownloadError(
                "O servidor recusou o acesso (HTTP %d).\n\n"
                "A URL provavelmente expirou. Volte na aula, copie de novo "
                "a URL do audio.m3u8 e tente outra vez." % response.status_code
            )
        raise DownloadError(f"O servidor respondeu HTTP {response.status_code}.")

    return response


def http_text(url: str) -> str:
    response = http_get(url)
    try:
        return response.text
    finally:
        response.close()


# ---------------------------------------------------------------------------
# Leitura das playlists
# ---------------------------------------------------------------------------

def _lines(text: str) -> list[str]:
    return [line.strip() for line in text.splitlines() if line.strip()]


def parse_master(text: str, base_url: str) -> str:
    lines = _lines(text)

    # Se existir uma faixa de áudio dedicada, é ela que queremos.
    for line in lines:
        if line.startswith("#EXT-X-MEDIA:") and "TYPE=AUDIO" in line:
            match = re.search(r'URI="([^"]+)"', line)
            if match:
                return urljoin(base_url, match.group(1))

    # Senão, pega a primeira variante (pode ser vídeo+áudio).
    for i, line in enumerate(lines):
        if line.startswith("#EXT-X-STREAM-INF"):
            for next_line in lines[i + 1:]:
                if not next_line.startswith("#"):
                    return urljoin(base_url, next_line)

    raise DownloadError("Playlist mestre sem faixa de áudio ou vídeo.")


def parse_media(text: str, base_url: str) -> MediaInfo:
    lines = _lines(text)

    duration = 0.0
    init_url: Optional[str] = None
    init_range: Optional[tuple[int, int]] = None
    current_key: Optional[dict] = None
    media_sequence = 0
    pending_range: Optional[str] = None
    last_end: dict[str, int] = {}
    segments: list[Segment] = []

    for line in lines:
        if line.startswith("#EXT-X-MEDIA-SEQUENCE:"):
            try:
                media_sequence = int(line.split(":", 1)[1].strip())
            except ValueError:
                media_sequence = 0

        elif line.startswith("#EXT-X-MAP:"):
            attrs = parse_attrs(line)
            if "URI" in attrs:
                init_url = urljoin(base_url, attrs["URI"])
                if "BYTERANGE" in attrs:
                    init_range = parse_byterange(attrs["BYTERANGE"], 0)

        elif line.startswith("#EXT-X-KEY:"):
            attrs = parse_attrs(line)
            method = attrs.get("METHOD", "NONE").upper()
            if method == "NONE":
                current_key = None
            elif method == "AES-128":
                current_key = {
                    "method": method,
                    "uri": urljoin(base_url, attrs["URI"]),
                    "iv": attrs.get("IV"),
                }
            else:
                raise DownloadError(
                    f"Este áudio usa proteção {method}, que não é suportada."
                )

        elif line.startswith("#EXTINF:"):
            try:
                duration += float(line.split(":", 1)[1].split(",", 1)[0])
            except ValueError:
                pass

        elif line.startswith("#EXT-X-BYTERANGE:"):
            pending_range = line.split(":", 1)[1].strip()

        elif not line.startswith("#"):
            seg_url = urljoin(base_url, line)
            if pending_range:
                length, offset = parse_byterange(pending_range, last_end.get(seg_url, 0))
                last_end[seg_url] = offset + length
            else:
                length, offset = None, None

            key = dict(current_key) if current_key else None
            if key and not key.get("iv"):
                # Pela especificação HLS, sem IV explícito usa-se o número de sequência.
                key["iv"] = f"0x{media_sequence:032x}"

            segments.append(Segment(seg_url, length, offset, key))
            pending_range = None
            media_sequence += 1

    if not segments:
        raise DownloadError("A playlist não contém segmentos de áudio.")

    return MediaInfo(
        media_url=segments[0].url,
        init_url=init_url,
        init_range=init_range,
        segments=segments,
        duration=duration,
        encrypted=any(s.key for s in segments),
    )


def load_media_info(url: str, log: Optional[Callable[[str], None]] = None) -> MediaInfo:
    for _ in range(4):
        text = http_text(url)
        stripped = _lines(text)
        is_master = any(
            line.startswith("#EXT-X-STREAM-INF") or line.startswith("#EXT-X-MEDIA:")
            for line in stripped
        )
        if not is_master:
            return parse_media(text, url)

        next_url = parse_master(text, url)
        if log:
            log("Playlist mestre encontrada; usando a faixa de áudio.")
        url = next_url

    raise DownloadError("Não foi possível chegar à playlist de áudio.")


# ---------------------------------------------------------------------------
# Download
# ---------------------------------------------------------------------------

_key_cache: dict[str, bytes] = {}


def _get_key(key_uri: str) -> bytes:
    if key_uri not in _key_cache:
        response = http_get(key_uri)
        try:
            _key_cache[key_uri] = response.content
        finally:
            response.close()
    return _key_cache[key_uri]


def _decrypt_aes128(data: bytes, key_info: dict) -> bytes:
    try:
        from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
    except ImportError as exc:
        raise DownloadError(
            "Este áudio usa AES-128, mas o pacote 'cryptography' não está instalado.\n"
            "Instale com:  pip install cryptography"
        ) from exc

    key = _get_key(key_info["uri"])
    iv_hex = (key_info.get("iv") or "0x" + "0" * 32).lower()
    if iv_hex.startswith("0x"):
        iv_hex = iv_hex[2:]
    iv = bytes.fromhex(iv_hex)

    decryptor = Cipher(algorithms.AES(key), modes.CBC(iv)).decryptor()
    plain = decryptor.update(data) + decryptor.finalize()

    pad = plain[-1] if plain else 0
    if 1 <= pad <= 16 and plain.endswith(bytes([pad]) * pad):
        plain = plain[:-pad]
    return plain


def _plan(info: MediaInfo) -> tuple[str, Optional[str], int]:
    """Decide entre baixar um arquivo único ou vários segmentos."""
    same_url = len({s.url for s in info.segments}) == 1

    if same_url and all(s.length is not None for s in info.segments):
        ranges: list[tuple[int, int]] = []
        if info.init_url == info.segments[0].url and info.init_range:
            length, offset = info.init_range
            ranges.append((offset, length))
        ranges.extend((s.offset, s.length) for s in info.segments if s.offset is not None)
        ranges.sort()

        contiguous = bool(ranges) and ranges[0][0] == 0
        for i in range(len(ranges) - 1):
            if ranges[i][0] + ranges[i][1] != ranges[i + 1][0]:
                contiguous = False
                break
        if contiguous:
            total = ranges[-1][0] + ranges[-1][1]
            return "single", info.segments[0].url, total

    if same_url and all(s.length is None for s in info.segments):
        return "single", info.segments[0].url, 0

    return "segments", None, 0


def _download_single(
    url: str,
    out_path: Path,
    progress: Optional[Callable[[int, int], None]],
    cancel: Optional[threading.Event],
    max_bytes: Optional[int],
) -> int:
    range_header = f"0-{max_bytes - 1}" if max_bytes else None
    response = http_get(url, stream=True, timeout=120, range_header=range_header)
    try:
        total = int(response.headers.get("Content-Length") or 0)
        if max_bytes:
            total = min(total, max_bytes) if total else max_bytes

        done = 0
        with open(out_path, "wb") as file:
            for chunk in response.iter_content(CHUNK):
                if cancel and cancel.is_set():
                    raise Cancelled()
                if not chunk:
                    continue
                if max_bytes and done + len(chunk) > max_bytes:
                    chunk = chunk[: max_bytes - done]
                file.write(chunk)
                done += len(chunk)
                if progress:
                    progress(done, total or done)
                if max_bytes and done >= max_bytes:
                    break
        return done
    finally:
        response.close()


def _download_segments(
    info: MediaInfo,
    out_path: Path,
    progress: Optional[Callable[[int, int], None]],
    cancel: Optional[threading.Event],
    max_bytes: Optional[int],
) -> int:
    from concurrent.futures import ThreadPoolExecutor, as_completed

    jobs: list[Segment] = []
    if info.init_url:
        jobs.append(
            Segment(
                info.init_url,
                info.init_range[0] if info.init_range else None,
                info.init_range[1] if info.init_range else None,
                None,
            )
        )
    jobs.extend(info.segments)

    # Se for o mesmo arquivo com pedaços fora de ordem, ordena por offset.
    if len({j.url for j in jobs}) == 1 and all(j.offset is not None for j in jobs):
        jobs.sort(key=lambda j: j.offset or 0)

    # Em modo de teste, não baixa o curso inteiro: só os pedaços que cabem no limite.
    if max_bytes:
        selected: list[Segment] = []
        used = 0
        for job in jobs:
            selected.append(job)
            used += job.length or 0
            if used >= max_bytes:
                break
        jobs = selected

    total = info.total_bytes
    if max_bytes:
        total = min(total, max_bytes) if total else max_bytes

    results: list[Optional[bytes]] = [None] * len(jobs)
    done = 0
    budget = max_bytes

    def fetch(index: int, job: Segment) -> tuple[int, bytes]:
        range_header = None
        if job.length is not None and job.offset is not None:
            range_header = f"{job.offset}-{job.offset + job.length - 1}"
        response = http_get(job.url, timeout=120, range_header=range_header)
        try:
            data = response.content
            status_code = response.status_code
        finally:
            response.close()

        # Se o servidor ignorar o Range, cortamos o pedaço na mão.
        if range_header and status_code == 200 and job.offset is not None:
            data = data[job.offset : job.offset + (job.length or len(data))]

        if job.key:
            data = _decrypt_aes128(data, job.key)
        return index, data

    with ThreadPoolExecutor(max_workers=4) as executor:
        futures = [executor.submit(fetch, i, job) for i, job in enumerate(jobs)]
        try:
            for future in as_completed(futures):
                if cancel and cancel.is_set():
                    raise Cancelled()
                index, data = future.result()
                if budget is not None:
                    if budget <= 0:
                        continue
                    data = data[:budget]
                    budget -= len(data)
                results[index] = data
                done += len(data)
                if progress:
                    progress(done, total or done)
        except Cancelled:
            for future in futures:
                future.cancel()
            raise

    with open(out_path, "wb") as file:
        for data in results:
            if data:
                file.write(data)
    return done


def download_audio(
    playlist_url: str,
    out_dir: Path,
    name: str,
    *,
    progress: Optional[Callable[[int, int], None]] = None,
    log: Optional[Callable[[str], None]] = None,
    cancel: Optional[threading.Event] = None,
    max_bytes: Optional[int] = None,
) -> Path:
    playlist_url = playlist_url.strip().strip('"').strip("'")
    parsed = urlparse(playlist_url)
    if parsed.scheme not in ("http", "https"):
        raise DownloadError("Cole uma URL que comece com https:// (a do audio.m3u8).")

    if re.search(r"/video\.m3u8(?:$|\?)", playlist_url, re.IGNORECASE):
        raise DownloadError(
            "Essa é a playlist de vídeo (video.m3u8).\n"
            "Copie a URL do audio.m3u8 para baixar só o áudio."
        )

    if log:
        log("Lendo a playlist...")
    info = load_media_info(playlist_url, log=log)

    if log:
        log(f"Duração: {human_time(info.duration)}")
        log(f"Segmentos: {len(info.segments)}")
        if info.total_bytes:
            log(f"Tamanho estimado: {human_size(info.total_bytes)}")
        log(f"Criptografia: {'sim (AES-128)' if info.encrypted else 'não'}")

    first_path = urlparse(info.segments[0].url).path.lower()
    if first_path.endswith(".ts"):
        extension = ".ts"
    elif first_path.endswith((".m4s", ".mp4", ".m4a", ".aac")):
        extension = ".m4a"
    else:
        extension = ".m4a" if info.init_url else ".ts"

    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    out_path = unique_path(out_dir / f"{safe_name(name)}{extension}")

    mode, single_url, single_total = _plan(info)

    if log:
        log(f"Salvando em: {out_path}")
        if mode == "single":
            log("O áudio é um arquivo único; baixando direto (mais rápido).")
        else:
            log("Baixando os pedaços e juntando no final...")

    started = time.time()
    try:
        if mode == "single" and single_url:
            _download_single(single_url, out_path, progress, cancel, max_bytes)
        else:
            _download_segments(info, out_path, progress, cancel, max_bytes)
    except BaseException:
        # Não deixa arquivo pela metade se o download falhar ou for cancelado.
        try:
            out_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise

    elapsed = max(0.1, time.time() - started)
    size = out_path.stat().st_size if out_path.exists() else 0
    if size == 0:
        out_path.unlink(missing_ok=True)
        raise DownloadError("O arquivo saiu vazio. A URL pode ter expirado; copie de novo.")

    if log:
        log(f"Pronto em {human_time(elapsed)} — {human_size(size)}")
    return out_path


# ---------------------------------------------------------------------------
# Servidor local para a extensão do Chrome
# ---------------------------------------------------------------------------

class HelperServer:
    """Recebe pedidos da extensão em http://127.0.0.1:8765 (ou porta seguinte)."""

    def __init__(self, app: "App", host: str = "127.0.0.1", ports=range(8765, 8770)) -> None:
        self.app = app
        self.host = host
        self.ports = list(ports)
        self.httpd: Optional[ThreadingHTTPServer] = None
        self.thread: Optional[threading.Thread] = None
        self.port: Optional[int] = None

    def start(self) -> Optional[int]:
        handler = _make_handler(self.app)
        for port in self.ports:
            try:
                httpd = ThreadingHTTPServer((self.host, port), handler)
            except OSError:
                continue
            self.httpd = httpd
            self.port = port
            self.thread = threading.Thread(
                target=httpd.serve_forever, name="panda-helper-http", daemon=True
            )
            self.thread.start()
            return port
        return None

    def stop(self) -> None:
        if self.httpd is not None:
            try:
                self.httpd.shutdown()
            except Exception:
                pass
            try:
                self.httpd.server_close()
            except Exception:
                pass
            self.httpd = None


def _make_handler(app: "App"):
    class Handler(BaseHTTPRequestHandler):
        server_version = "PandaAudioHelper/1.0"

        def log_message(self, fmt, *args):  # noqa: A002
            pass

        def _cors_origin(self) -> Optional[str]:
            """Aceita só a extensão do Chrome ou testes locais."""
            origin = self.headers.get("Origin", "")
            if not origin:
                return "*"
            if (
                origin.startswith("chrome-extension://")
                or origin.startswith("http://127.0.0.1")
                or origin.startswith("http://localhost")
            ):
                return origin
            return None

        def _send_json(self, status: int, payload: dict) -> None:
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            origin = self._cors_origin()
            if origin:
                self.send_header("Access-Control-Allow-Origin", origin)
                self.send_header("Vary", "Origin")
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")
            self.send_header("Access-Control-Allow-Private-Network", "true")
            self.end_headers()
            self.wfile.write(body)

        def do_OPTIONS(self) -> None:  # noqa: N802
            origin = self._cors_origin()
            if origin is None:
                self.send_response(403)
                self.end_headers()
                return
            self.send_response(204)
            self.send_header("Access-Control-Allow-Origin", origin)
            if origin != "*":
                self.send_header("Vary", "Origin")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")
            self.send_header("Access-Control-Allow-Private-Network", "true")
            self.send_header("Access-Control-Max-Age", "600")
            self.end_headers()

        def do_GET(self) -> None:  # noqa: N802
            path = self.path.split("?", 1)[0]
            if path == "/ping":
                self._send_json(200, {"ok": True, "app": "panda-audio", "version": "1.0"})
            elif path == "/status":
                busy = bool(app.worker and app.worker.is_alive())
                self._send_json(200, {"ok": True, "busy": busy})
            else:
                self._send_json(404, {"ok": False, "error": "not found"})

        def do_POST(self) -> None:  # noqa: N802
            if self.path.split("?", 1)[0] != "/download":
                self._send_json(404, {"ok": False, "error": "not found"})
                return

            if self._cors_origin() is None:
                self._send_json(403, {"ok": False, "error": "origem não permitida"})
                return

            try:
                length = int(self.headers.get("Content-Length") or "0")
            except ValueError:
                length = 0
            if length <= 0 or length > 65536:
                self._send_json(400, {"ok": False, "error": "corpo inválido"})
                return

            try:
                body = json.loads(self.rfile.read(length).decode("utf-8"))
            except Exception:
                self._send_json(400, {"ok": False, "error": "JSON inválido"})
                return

            url = str(body.get("url") or "").strip().strip('"').strip("'")
            name = str(body.get("name") or "").strip()

            if not re.match(r"^https?://", url, re.IGNORECASE) or ".m3u8" not in url.lower():
                self._send_json(400, {"ok": False, "error": "URL inválida (precisa ser um .m3u8)"})
                return

            if app.worker and app.worker.is_alive():
                self._send_json(409, {"ok": False, "error": "Já existe um download em andamento."})
                return

            app.external_queue.put({"url": url, "name": name[:120]})
            self._send_json(200, {"ok": True, "queued": True})

    return Handler


# ---------------------------------------------------------------------------
# Janela
# ---------------------------------------------------------------------------

class App:
    def __init__(self, root: "tk.Tk") -> None:
        self.root = root
        self.queue: queue.Queue = queue.Queue()
        self.external_queue: queue.Queue = queue.Queue()
        self.cancel = threading.Event()
        self.worker: Optional[threading.Thread] = None
        self.last_path: Optional[Path] = None
        self._last_done = 0
        self._last_time = 0.0
        self._speed = 0.0
        self.server: Optional[HelperServer] = None

        self.root.title(APP_NAME)
        self.root.geometry("780x560")
        self.root.minsize(700, 480)
        self.root.protocol("WM_DELETE_WINDOW", self.on_close)

        self.url_var = tk.StringVar()
        self.out_var = tk.StringVar(value=str(default_out_dir()))
        self.name_var = tk.StringVar(value="Aula")
        self.status_var = tk.StringVar(value="Pronto.")
        self.helper_var = tk.StringVar(value="Extensão do Chrome: iniciando...")

        self._build()

        self.server = HelperServer(self)
        port = self.server.start()
        if port:
            self.helper_var.set(f"Extensão do Chrome: conectada na porta {port}")
            self.log(f"Extensão do Chrome: aguardando pedidos em http://127.0.0.1:{port}")
        else:
            self.helper_var.set("Extensão do Chrome: porta local indisponível")
            self.log("Aviso: não consegui abrir a porta local (8765-8769) para a extensão.")

    def _build(self) -> None:
        outer = ttk.Frame(self.root, padding=14)
        outer.pack(fill="both", expand=True)

        title = ttk.Label(
            outer,
            text="Baixar só o áudio da aula",
            font=("Segoe UI", 15, "bold"),
        )
        title.pack(anchor="w")

        help_text = (
            "Com a extensão do Chrome: dê play na aula e clique no ícone da extensão.\n"
            "Sem a extensão: F12 → Network → audio.m3u8 → botão direito → Copy URL → cole abaixo."
        )
        ttk.Label(outer, text=help_text, foreground="#555").pack(anchor="w", pady=(4, 4))
        ttk.Label(outer, textvariable=self.helper_var, foreground="#0b6b3a").pack(
            anchor="w", pady=(0, 10)
        )

        form = ttk.Frame(outer)
        form.pack(fill="x")

        ttk.Label(form, text="URL do audio.m3u8:").grid(row=0, column=0, sticky="w")
        url_entry = ttk.Entry(form, textvariable=self.url_var)
        url_entry.grid(row=1, column=0, columnspan=3, sticky="ew", pady=(2, 8))
        ttk.Button(form, text="Colar", width=8, command=self.paste_url).grid(
            row=1, column=3, padx=(6, 0), pady=(2, 8)
        )

        ttk.Label(form, text="Salvar em:").grid(row=2, column=0, sticky="w")
        ttk.Entry(form, textvariable=self.out_var).grid(
            row=3, column=0, columnspan=2, sticky="ew", pady=(2, 8)
        )
        ttk.Button(form, text="Escolher...", command=self.choose_folder).grid(
            row=3, column=2, sticky="w", padx=(6, 0), pady=(2, 8)
        )
        ttk.Button(form, text="Abrir pasta", command=self.open_folder).grid(
            row=3, column=3, sticky="w", padx=(6, 0), pady=(2, 8)
        )

        ttk.Label(form, text="Nome do arquivo:").grid(row=4, column=0, sticky="w")
        ttk.Entry(form, textvariable=self.name_var, width=32).grid(
            row=5, column=0, sticky="w", pady=(2, 10)
        )

        form.columnconfigure(0, weight=1)
        form.columnconfigure(1, weight=1)

        buttons = ttk.Frame(outer)
        buttons.pack(fill="x", pady=(2, 10))

        self.btn_download = ttk.Button(
            buttons, text="Baixar áudio", style="Accent.TButton", command=self.start
        )
        self.btn_download.pack(side="left")
        self.btn_cancel = ttk.Button(
            buttons, text="Cancelar", command=self.cancel_download, state="disabled"
        )
        self.btn_cancel.pack(side="left", padx=(8, 0))

        self.progress = ttk.Progressbar(outer, mode="determinate", maximum=100)
        self.progress.pack(fill="x", pady=(0, 6))

        ttk.Label(outer, textvariable=self.status_var).pack(anchor="w", pady=(0, 8))

        log_frame = ttk.LabelFrame(outer, text="Detalhes", padding=6)
        log_frame.pack(fill="both", expand=True)

        self.log_text = tk.Text(
            log_frame,
            height=8,
            wrap="word",
            state="disabled",
            font=("Consolas", 9),
        )
        scroll = ttk.Scrollbar(log_frame, command=self.log_text.yview)
        self.log_text.configure(yscrollcommand=scroll.set)
        self.log_text.pack(side="left", fill="both", expand=True)
        scroll.pack(side="right", fill="y")

        self.root.after(120, self.poll)
        url_entry.focus_set()

    # -- ações -------------------------------------------------------------

    def paste_url(self) -> None:
        try:
            self.url_var.set(self.root.clipboard_get().strip())
        except tk.TclError:
            pass

    def choose_folder(self) -> None:
        folder = filedialog.askdirectory(initialdir=self.out_var.get() or str(Path.home()))
        if folder:
            self.out_var.set(folder)

    def open_folder(self) -> None:
        folder = Path(self.out_var.get().strip() or default_out_dir())
        if not folder.exists():
            folder = default_out_dir()
        try:
            os.startfile(str(folder))  # type: ignore[attr-defined]
        except Exception:
            subprocess.Popen(["explorer", str(folder)])

    def log(self, message: str) -> None:
        self.log_text.configure(state="normal")
        self.log_text.insert("end", message.rstrip() + "\n")
        self.log_text.see("end")
        self.log_text.configure(state="disabled")

    def start(self) -> None:
        url = self.url_var.get().strip()
        if not url:
            messagebox.showwarning(APP_NAME, "Cole a URL do audio.m3u8 primeiro.")
            return

        out_dir = Path(self.out_var.get().strip() or default_out_dir())
        name = self.name_var.get().strip() or "Aula"

        self.cancel.clear()
        self._last_done = 0
        self._last_time = time.time()
        self._speed = 0.0
        self.last_path = None

        self.log_text.configure(state="normal")
        self.log_text.delete("1.0", "end")
        self.log_text.configure(state="disabled")

        self.btn_download.configure(state="disabled")
        self.btn_cancel.configure(state="normal")
        self.progress.configure(mode="indeterminate")
        self.progress.start(12)
        self.status_var.set("Iniciando...")

        self.worker = threading.Thread(
            target=self._work, args=(url, out_dir, name), daemon=True
        )
        self.worker.start()

    def cancel_download(self) -> None:
        self.cancel.set()
        self.status_var.set("Cancelando...")

    def _work(self, url: str, out_dir: Path, name: str) -> None:
        try:
            path = download_audio(
                url,
                out_dir,
                name,
                progress=lambda done, total: self.queue.put(("progress", done, total)),
                log=lambda message: self.queue.put(("log", message)),
                cancel=self.cancel,
            )
            self.queue.put(("done", str(path)))
        except Cancelled:
            self.queue.put(("cancelled", None))
        except Exception as exc:  # noqa: BLE001 - mostramos na tela
            self.queue.put(("error", f"{type(exc).__name__}: {exc}"))

    # -- fila de mensagens --------------------------------------------------

    def poll(self) -> None:
        self._handle_external()
        try:
            while True:
                message = self.queue.get_nowait()
                kind = message[0]
                if kind == "log":
                    self.log(message[1])
                elif kind == "progress":
                    self.update_progress(message[1], message[2])
                elif kind == "done":
                    self.finish(message[1])
                elif kind == "cancelled":
                    self.reset("Download cancelado.")
                elif kind == "error":
                    self.fail(message[1])
        except queue.Empty:
            pass
        self.root.after(120, self.poll)

    def _handle_external(self) -> None:
        """Pedidos que chegaram da extensão do Chrome."""
        try:
            while True:
                request = self.external_queue.get_nowait()
                if self.worker and self.worker.is_alive():
                    self.log("Pedido da extensão ignorado: já existe um download em andamento.")
                    continue
                url = str(request.get("url") or "").strip()
                if not url:
                    continue
                self.url_var.set(url)
                name = str(request.get("name") or "").strip()
                self.name_var.set(name if name else "Aula")
                try:
                    self.root.deiconify()
                    self.root.lift()
                except Exception:
                    pass
                self.start()
                self.log("Pedido recebido da extensão do Chrome.")
        except queue.Empty:
            pass

    def update_progress(self, done: int, total: int) -> None:
        if total:
            self.progress.stop()
            self.progress.configure(mode="determinate", maximum=total, value=done)
            percent = done * 100 / total
            now = time.time()
            delta = now - self._last_time
            if delta >= 0.4:
                speed = (done - self._last_done) / delta
                if speed > 0:
                    self._speed = speed
                self._last_done = done
                self._last_time = now
            speed_text = f" — {human_size(int(self._speed))}/s" if self._speed else ""
            self.status_var.set(
                f"Baixando... {percent:.0f}% — {human_size(done)} de {human_size(total)}{speed_text}"
            )
        else:
            self.status_var.set(f"Baixando... {human_size(done)}")

    def finish(self, path: str) -> None:
        self.progress.stop()
        self.progress.configure(mode="determinate", value=self.progress["maximum"])
        self.btn_download.configure(state="normal")
        self.btn_cancel.configure(state="disabled")
        self.last_path = Path(path)
        self.status_var.set(f"Concluído: {Path(path).name}")
        messagebox.showinfo(APP_NAME, f"Áudio salvo em:\n{path}")

    def fail(self, message: str) -> None:
        self.progress.stop()
        self.progress.configure(mode="determinate", value=0)
        self.btn_download.configure(state="normal")
        self.btn_cancel.configure(state="disabled")
        self.status_var.set("Erro. Veja os detalhes abaixo.")
        self.log("ERRO: " + message)
        messagebox.showerror(APP_NAME, message)

    def reset(self, status: str) -> None:
        self.progress.stop()
        self.progress.configure(mode="determinate", value=0)
        self.btn_download.configure(state="normal")
        self.btn_cancel.configure(state="disabled")
        self.status_var.set(status)

    def on_close(self) -> None:
        if self.worker and self.worker.is_alive():
            if not messagebox.askyesno(APP_NAME, "O download está em andamento. Cancelar e sair?"):
                return
            self.cancel.set()
        if self.server is not None:
            self.server.stop()
        self.root.destroy()


def run_gui() -> None:
    if tk is None:
        raise SystemExit("Tkinter não está disponível neste Python.")
    root = tk.Tk()
    try:
        style = ttk.Style(root)
        if "vista" in style.theme_names():
            style.theme_use("vista")
        style.configure("Accent.TButton", font=("Segoe UI", 10, "bold"))
    except Exception:
        pass
    App(root)
    root.mainloop()


# ---------------------------------------------------------------------------
# Linha de comando
# ---------------------------------------------------------------------------

def _cli_progress(done: int, total: int) -> None:
    if total:
        percent = done * 100 / total
        sys.stdout.write(f"\rBaixando... {percent:5.1f}%  {human_size(done)} / {human_size(total)}")
    else:
        sys.stdout.write(f"\rBaixando... {human_size(done)}")
    sys.stdout.flush()


def main() -> None:
    parser = argparse.ArgumentParser(description="Baixar só o áudio de uma aula HLS.")
    parser.add_argument("--url", help="URL do audio.m3u8")
    parser.add_argument("--out", default=str(default_out_dir()), help="Pasta de saída")
    parser.add_argument("--name", default="Aula", help="Nome do arquivo")
    parser.add_argument("--max-bytes", type=int, help="Limite de bytes (para teste)")
    parser.add_argument("--info", action="store_true", help="Só mostrar informações")
    args = parser.parse_args()

    if not args.url:
        run_gui()
        return

    try:
        if args.info:
            info = load_media_info(args.url, log=print)
            print(f"Duração: {human_time(info.duration)}")
            print(f"Segmentos: {len(info.segments)}")
            print(f"Tamanho estimado: {human_size(info.total_bytes)}")
            print(f"Criptografia: {'sim' if info.encrypted else 'não'}")
            print(f"Arquivo de mídia: {info.media_url}")
            return

        path = download_audio(
            args.url,
            Path(args.out),
            args.name,
            progress=_cli_progress,
            log=print,
            max_bytes=args.max_bytes,
        )
        print(f"\nSalvo em: {path}")
    except Exception as exc:  # noqa: BLE001
        print(f"\nERRO: {exc}")
        raise SystemExit(1)


if __name__ == "__main__":
    main()
