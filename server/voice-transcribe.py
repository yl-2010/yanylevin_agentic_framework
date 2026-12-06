#!/usr/bin/env python3
"""Local transcript for a finished recording.

Binds to 127.0.0.1 only. The weights are the Parakeet checkpoint already
on this Mac, under voice-models/parakeet/. Nothing here calls a hosted
speech API, gpt-oss, or LM Studio.

  ~/Library/Application Support/yanylevin/voice-speech-venv/bin/python3 \
    server/voice-transcribe.py
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

BIND_HOST = "127.0.0.1"
DEFAULT_PORT = 3017
MAX_WAV_BYTES = 32_000_000


class TranscribeError(Exception):
    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


def weights_dir() -> Path:
    override = os.environ.get("VOICE_MODELS_DIR", "").strip()
    if override:
        return Path(override).expanduser()
    return Path.home() / "Library" / "Application Support" / "yanylevin" / "voice-models"


def parakeet_path() -> Path:
    return weights_dir() / "parakeet" / "parakeet-tdt-0.6b-v3.nemo"


def as_text(value) -> str:
    if value is None:
        return ""
    if isinstance(value, str):
        return value.strip()
    text = getattr(value, "text", None)
    if isinstance(text, str):
        return text.strip()
    if isinstance(value, (list, tuple)):
        return " ".join(part for part in (as_text(item) for item in value) if part).strip()
    return str(value).strip()


class Ear:
    def __init__(self, path: Path):
        self.path = path
        self.model = None
        self.error = ""
        self.ready = False
        if not path.is_file():
            self.error = "parakeet-missing"
            print(f"voice-transcribe missing {path}", file=sys.stderr)
            return
        try:
            import nemo.collections.asr as nemo_asr

            self.model = nemo_asr.models.ASRModel.restore_from(str(path))
            self.model.eval()
            self.ready = True
        except Exception as exc:
            self.error = "parakeet-not-loaded"
            print(f"voice-transcribe load failed: {exc}", file=sys.stderr)
        print(
            "voice-transcribe model "
            f"parakeet={'yes' if self.ready else 'no'}",
            flush=True,
        )

    def transcribe(self, wav: bytes) -> str:
        if not self.ready or self.model is None:
            raise TranscribeError(self.error or "parakeet-not-loaded")
        if not wav:
            raise TranscribeError("empty-audio")
        dest = Path(os.environ.get("TMPDIR") or "/tmp") / f"yl-voice-{os.getpid()}.wav"
        dest.write_bytes(wav)
        try:
            result = self.model.transcribe(
                [str(dest)],
                batch_size=1,
                num_workers=0,
                verbose=False,
                return_hypotheses=False,
            )
        finally:
            dest.unlink(missing_ok=True)
        return as_text(result)


def make_handler(ear: Ear):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt: str, *args) -> None:
            sys.stderr.write("voice-transcribe " + (fmt % args) + "\n")

        def _local(self) -> bool:
            host = self.client_address[0]
            return host == BIND_HOST or host == "::1"

        def _read_body(self, limit: int) -> bytes | None:
            raw = self.headers.get("Content-Length")
            if raw is None:
                self._send_json(411, {"error": "length-required"})
                return None
            try:
                length = int(raw)
            except ValueError:
                self._send_json(400, {"error": "bad-length"})
                return None
            if length < 0 or length > limit:
                self._send_json(413, {"error": "too-large"})
                return None
            data = self.rfile.read(length)
            if len(data) != length:
                self._send_json(400, {"error": "short-body"})
                return None
            return data

        def _send_json(self, status: int, payload: dict) -> None:
            body = json.dumps(payload).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self) -> None:
            if not self._local():
                self._send_json(403, {"error": "localhost-only"})
                return
            if self.path.split("?", 1)[0] != "/health":
                self._send_json(404, {"error": "not-found"})
                return
            self._send_json(
                200,
                {
                    "ok": True,
                    "ready": bool(ear.ready),
                    "host": BIND_HOST,
                    "model": "nvidia/parakeet-tdt-0.6b-v3",
                    "reason": ear.error,
                },
            )

        def do_POST(self) -> None:
            if not self._local():
                self._send_json(403, {"error": "localhost-only"})
                return
            if self.path.split("?", 1)[0] != "/transcribe":
                self._send_json(404, {"error": "not-found"})
                return
            data = self._read_body(MAX_WAV_BYTES)
            if data is None:
                return
            try:
                text = ear.transcribe(data)
            except TranscribeError as exc:
                status = 400 if exc.code == "empty-audio" else 503
                self._send_json(status, {"error": exc.code})
                return
            except Exception as exc:
                print(f"voice-transcribe failed: {exc}", file=sys.stderr)
                self._send_json(500, {"error": "transcribe-failed"})
                return
            self._send_json(200, {"ok": True, "text": text})

    return Handler


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Parakeet transcripts on 127.0.0.1")
    parser.add_argument("--host", default=BIND_HOST)
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    args = parser.parse_args(argv)
    if args.host != BIND_HOST:
        print(f"voice-transcribe binds to {BIND_HOST} only", file=sys.stderr)
        return 2
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["TRANSFORMERS_OFFLINE"] = "1"
    ear = Ear(parakeet_path())
    httpd = ThreadingHTTPServer((BIND_HOST, args.port), make_handler(ear))
    httpd.daemon_threads = True
    print(f"voice-transcribe listening on {BIND_HOST}:{httpd.server_address[1]}", flush=True)
    try:
        httpd.serve_forever()
    finally:
        httpd.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
