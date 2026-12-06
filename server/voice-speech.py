#!/usr/bin/env python3
"""Local mouth for the Personal Agent voice call.

Binds to 127.0.0.1 only. One model hears and speaks. That model is
higurashi-ai/Haru-4B, Apache-2.0, through haru_mlx on Apple silicon.
https://huggingface.co/higurashi-ai/Haru-4B
https://github.com/higurashi-ai/Haru

Every 133 ms the loop takes one frame of the caller and emits one frame
of speech and text. User audio, model audio, and model text are one
language-model position. The model learned when to stop. This process
does not time a silence gap and does not read a route word.

Weights are not in git. On the Mac Studio, from the repo:

  python3 server/download-voice-models.py

That writes the checkpoint under
~/Library/Application Support/yanylevin/voice-models/haru/.
Haru ships no voice. Put one clip beside the checkpoint:

  ~/Library/Application Support/yanylevin/voice-models/haru/voice.wav

Mono 16-bit WAV, 24 kHz, 3 seconds to 3 minutes. The LaunchAgent venv
installs the MLX package. The exact pip line is in
server/voice-speech-requirements.txt. Do not run the download anywhere
except the Mac Studio.

Nothing in this process calls a hosted speech API. Nothing here is a
second speaker.
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import queue
import struct
import sys
import threading
import traceback
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

DEFAULT_PORT = 3016
BIND_HOST = "127.0.0.1"
SAMPLE_RATE = 24000
FRAME_SAMPLES = 3200
FRAME_MS = 133
# One user frame is loud when its RMS is at least this. Used only to tell
# a model yield during the caller's frame from a yield during silence.
SPEAK_FLOOR = 0.02
MODEL_REPO = "higurashi-ai/Haru-4B"
MODEL_PAGE = "https://huggingface.co/higurashi-ai/Haru-4B"
MODEL_LICENSE = "Apache-2.0"
HARU_REV = "7fe6b7665f8bf035998f401f8cb779fbe53f2751"
QUANTIZE = 8
MAX_PCM_BYTES = 2_500_000
# Character card. Haru speaks this voice. It is not the Personal Agent.
CARD = (
    "You are the voice on Yan's phone call. "
    "Talk in short spoken sentences. "
    "You hold the conversation. You do not look things up."
)


class SpeechError(Exception):
    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


def weights_dir() -> Path:
    override = os.environ.get("VOICE_MODELS_DIR", "").strip()
    if override:
        return Path(override).expanduser()
    return Path.home() / "Library" / "Application Support" / "yanylevin" / "voice-models"


def haru_dir() -> Path:
    return weights_dir() / "haru"


def quantize_bits() -> int | None:
    raw = os.environ.get("VOICE_HARU_QUANTIZE", str(QUANTIZE)).strip().lower()
    if raw in ("", "none", "bf16", "0"):
        return None
    if raw == "8":
        return 8
    print(f"voice-speech quantize {raw} is not 8 or none, using 8", file=sys.stderr)
    return 8


def force_offline() -> None:
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["TRANSFORMERS_OFFLINE"] = "1"
    os.environ["HF_DATASETS_OFFLINE"] = "1"
    os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"


def s16le_to_floats(pcm: bytes) -> list[float]:
    if len(pcm) % 2 != 0:
        raise SpeechError("odd-pcm")
    count = len(pcm) // 2
    return [struct.unpack_from("<h", pcm, i * 2)[0] / 32768.0 for i in range(count)]


def floats_to_s16le(samples) -> bytes:
    out = bytearray(len(samples) * 2)
    for i, sample in enumerate(samples):
        value = float(sample)
        if value != value or value == float("inf") or value == float("-inf"):
            value = 0.0
        if value > 1.0:
            value = 1.0
        elif value < -1.0:
            value = -1.0
        struct.pack_into("<h", out, i * 2, int(round(value * 32767.0)))
    return bytes(out)


def pcm_rms(samples) -> float:
    count = len(samples)
    if count < 1:
        return 0.0
    total = 0.0
    for sample in samples:
        total += float(sample) * float(sample)
    return (total / count) ** 0.5


def resample(samples, src_rate: int, dst_rate: int) -> list[float]:
    if src_rate == dst_rate or not samples:
        return list(samples)
    if src_rate < 1 or dst_rate < 1:
        raise SpeechError("bad-sample-rate")
    out_len = int(round(len(samples) * dst_rate / src_rate))
    if out_len < 1:
        return []
    if len(samples) == 1:
        return [float(samples[0])] * out_len
    last = len(samples) - 1
    scale = last / (out_len - 1)
    out = []
    for i in range(out_len):
        pos = i * scale
        left = int(pos)
        if left >= last:
            out.append(float(samples[last]))
            continue
        frac = pos - left
        out.append(float(samples[left]) * (1.0 - frac) + float(samples[left + 1]) * frac)
    return out


def reference_ok(path: Path) -> bool:
    try:
        with wave.open(str(path), "rb") as handle:
            if handle.getnchannels() != 1 or handle.getsampwidth() != 2:
                return False
            rate = handle.getframerate()
            if rate < 1:
                return False
            seconds = handle.getnframes() / float(rate)
    except (wave.Error, OSError):
        return False
    return 3.0 <= seconds <= 180.0


def resolve_host(raw: str | None) -> str:
    host = (raw or os.environ.get("VOICE_SPEECH_HOST") or BIND_HOST).strip()
    if host != BIND_HOST:
        print(
            f"voice-speech binds to {BIND_HOST} only, not {host}",
            file=sys.stderr,
        )
        raise SystemExit(2)
    return host


def pack_frame(index: int, audio, text: str, speaking: bool, yielded: bool, cut: bool) -> dict:
    payload = {
        "index": index,
        "text": text or "",
        "sampleRate": SAMPLE_RATE,
        "speaking": bool(speaking),
        "yielded": bool(yielded),
        "cut": bool(cut),
        "audio": "",
    }
    if speaking and audio is not None:
        payload["audio"] = base64.b64encode(floats_to_s16le(audio)).decode("ascii")
    return payload


class FrameLoop:
    """Shared frame buffer. Subclasses only implement one 3200-sample step."""

    def __init__(self) -> None:
        self.pending: list[float] = []
        self.was_speaking = False
        self.index = 0

    def reset_buffer(self) -> None:
        self.pending = []
        self.was_speaking = False
        self.index = 0

    def open(self) -> list[dict]:
        raise NotImplementedError

    def close(self) -> None:
        self.reset_buffer()

    def step_frame(self, samples: list[float], user_rms: float) -> dict:
        raise NotImplementedError

    def push(self, pcm: bytes, sample_rate: int) -> list[dict]:
        if sample_rate < 1:
            raise SpeechError("bad-sample-rate")
        floats = resample(s16le_to_floats(pcm), sample_rate, SAMPLE_RATE)
        self.pending.extend(floats)
        frames = []
        while len(self.pending) >= FRAME_SAMPLES:
            chunk = self.pending[:FRAME_SAMPLES]
            del self.pending[:FRAME_SAMPLES]
            frames.append(self.step_frame(chunk, pcm_rms(chunk)))
        return frames

    def note(self, audio, text: str, user_rms: float) -> dict:
        samples = list(audio) if audio is not None else [0.0] * FRAME_SAMPLES
        model_rms = pcm_rms(samples)
        speaking = bool(text) or model_rms >= SPEAK_FLOOR
        yielded = self.was_speaking and not speaking
        cut = yielded and user_rms >= SPEAK_FLOOR
        self.was_speaking = speaking
        frame = pack_frame(self.index, samples if speaking else None, text, speaking, yielded, cut)
        self.index += 1
        return frame


class FakeLoop(FrameLoop):
    """Same shape as Haru's step, with no weights. Tests only."""

    reply_frames = 3

    def __init__(self) -> None:
        super().__init__()
        self.heard = False
        self.replied = False
        self.reply_left = 0

    def open(self) -> list[dict]:
        self.reset_buffer()
        self.heard = False
        self.replied = False
        self.reply_left = 0
        return [self.note([0.0] * FRAME_SAMPLES, "", 0.0)]

    def close(self) -> None:
        self.heard = False
        self.replied = False
        self.reply_left = 0
        super().close()

    def speak(self, text: str) -> bytes:
        words = " ".join(str(text or "").split())
        if not words:
            raise SpeechError("empty-text")
        return floats_to_s16le([0.2] * FRAME_SAMPLES)

    def step_frame(self, samples: list[float], user_rms: float) -> dict:
        loud = user_rms >= SPEAK_FLOOR
        if loud and self.was_speaking:
            self.reply_left = 0
            self.heard = True
            self.replied = False
            return self.note([0.0] * FRAME_SAMPLES, "", user_rms)
        if loud:
            self.heard = True
            self.replied = False
            self.reply_left = 0
            return self.note([0.0] * FRAME_SAMPLES, "", user_rms)
        if self.heard and not self.replied and self.reply_left == 0:
            self.reply_left = self.reply_frames
            self.replied = True
        if self.reply_left > 0:
            place = self.reply_frames - self.reply_left
            self.reply_left -= 1
            text = "from-haru" if place == 0 else ""
            tone = [0.2] * FRAME_SAMPLES
            return self.note(tone, text, user_rms)
        return self.note([0.0] * FRAME_SAMPLES, "", user_rms)


class RealLoop(FrameLoop):
    def __init__(self, root: Path):
        super().__init__()
        self.root = root
        self.model = None
        self.session = None
        self._load()

    def _load(self) -> None:
        force_offline()
        root = self.root / "haru"
        weights = root / "model.safetensors"
        config = root / "config.json"
        tokenizer = root / "tokenizer.json"
        voice = root / "voice.wav"
        for path in (weights, config, tokenizer):
            if not path.is_file():
                raise SpeechError("haru-not-loaded")
        if not reference_ok(voice):
            raise SpeechError("voice-missing")
        from haru_mlx import DuplexConfig, DuplexSession, HaruModel
        from haru_mlx.audio import load_audio, prepare_reference

        bits = quantize_bits()
        kwargs = {"quantize": bits} if bits else {}
        self.model = HaruModel.from_pretrained(str(root), **kwargs)
        self.reference = prepare_reference(load_audio(str(voice)))
        self.DuplexSession = DuplexSession
        self.DuplexConfig = DuplexConfig
        if len(self.reference) < SAMPLE_RATE:
            raise SpeechError("voice-missing")

    def open(self) -> list[dict]:
        self.reset_buffer()
        self.session = self.DuplexSession(
            self.model,
            system_prompt=CARD,
            reference=self.reference,
            config=self.DuplexConfig(seed=0),
        )
        return [self._from_model(self.session.start(), 0.0)]

    def close(self) -> None:
        self.session = None
        super().close()

    def step_frame(self, samples: list[float], user_rms: float) -> dict:
        if self.session is None:
            raise SpeechError("no-session")
        import numpy as np

        audio = np.asarray(samples, dtype=np.float32)
        return self._from_model(self.session.step(audio), user_rms)

    def _from_model(self, frame, user_rms: float) -> dict:
        audio = getattr(frame, "audio", None)
        if audio is not None and hasattr(audio, "reshape"):
            audio = audio.reshape(-1).tolist()
        text = getattr(frame, "text", "") or ""
        return self.note(audio, text, user_rms)

    def speak(self, text: str) -> bytes:
        words = " ".join(str(text or "").split())
        if not words:
            raise SpeechError("empty-text")
        if len(words) > 4000:
            words = words[:4000]
        import numpy as np

        self.reset_buffer()
        self.session = self.DuplexSession(
            self.model,
            system_prompt="Say these words, then stop. Do not add anything else. " + words,
            reference=self.reference,
            config=self.DuplexConfig(seed=1, speak_first=True, max_frames=160, temperature=0.4),
        )
        chunks: list[bytes] = []
        spoke = False
        quiet = 0

        def take(frame: dict) -> None:
            nonlocal spoke, quiet
            if frame.get("speaking") and frame.get("audio"):
                chunks.append(base64.b64decode(frame["audio"]))
                spoke = True
                quiet = 0
            elif spoke:
                quiet += 1

        take(self._from_model(self.session.start(), 0.0))
        silence = np.zeros(FRAME_SAMPLES, dtype=np.float32)
        for _ in range(160):
            if spoke and quiet >= 3:
                break
            take(self.step_frame(silence.tolist(), 0.0))
        self.session = None
        self.reset_buffer()
        if not chunks:
            raise SpeechError("no-audio")
        return b"".join(chunks)


class Mouth:
    """One MLX thread owns the session. HTTP handlers only enqueue."""

    def __init__(self, root: Path, fake: bool):
        self.root = root
        self.fake = fake
        self.loading = True
        self.ready = False
        self.reference = False
        self.error = ""
        self._loop = FakeLoop() if fake else None
        self._q: queue.Queue = queue.Queue()
        if fake:
            self.reference = True
            self.ready = True
            self.loading = False
        self._thread = threading.Thread(target=self._run, name="haru-mouth", daemon=True)
        self._thread.start()

    def _run(self) -> None:
        if not self.fake:
            try:
                self._loop = RealLoop(self.root)
                self.reference = True
                self.ready = True
            except SpeechError as exc:
                self.error = exc.code
                print(f"haru load failed: {exc.code}", file=sys.stderr)
            except Exception as exc:
                self.error = "haru-not-loaded"
                print(f"haru load failed: {exc}", file=sys.stderr)
                traceback.print_exc()
            self.loading = False
            print(
                "voice-speech model "
                f"haru={'yes' if self.ready else 'no'} "
                f"reference={'yes' if self.reference else 'no'}",
                flush=True,
            )
        while True:
            fn, box = self._q.get()
            try:
                box.put((fn(), None))
            except Exception as exc:
                box.put((None, exc))

    def call(self, fn):
        box: queue.Queue = queue.Queue(1)
        self._q.put((fn, box))
        value, err = box.get()
        if err is not None:
            raise err
        return value

    def open(self) -> list[dict]:
        if not self.ready or self._loop is None:
            raise SpeechError(self.error or "haru-not-loaded")

        def run():
            return self._loop.open()

        return self.call(run)

    def push(self, pcm: bytes, sample_rate: int) -> list[dict]:
        if not self.ready or self._loop is None:
            raise SpeechError(self.error or "haru-not-loaded")

        def run():
            return self._loop.push(pcm, sample_rate)

        return self.call(run)

    def speak(self, text: str) -> bytes:
        if not self.ready or self._loop is None:
            raise SpeechError(self.error or "haru-not-loaded")

        def run():
            return self._loop.speak(text)

        return self.call(run)

    def close(self) -> None:
        if self._loop is None:
            return

        def run():
            self._loop.close()
            return None

        self.call(run)


def make_handler(mouth: Mouth, bound: dict):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt: str, *args) -> None:
            sys.stderr.write("voice-speech " + (fmt % args) + "\n")

        def _local_client(self) -> bool:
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

        def _send_empty(self, status: int) -> None:
            self.send_response(status)
            self.send_header("Content-Length", "0")
            self.end_headers()

        def _reject_remote(self) -> bool:
            if self._local_client():
                return False
            self._send_json(403, {"error": "localhost-only"})
            return True

        def _health(self) -> dict:
            return {
                "ok": True,
                "host": BIND_HOST,
                "port": bound["port"],
                "loading": bool(mouth.loading),
                "ready": bool(mouth.ready),
                "model": MODEL_REPO,
                "license": MODEL_LICENSE,
                "page": MODEL_PAGE,
                "runtime": "haru_mlx",
                "revision": HARU_REV,
                "quantize": quantize_bits() or 0,
                "sampleRate": SAMPLE_RATE,
                "frameSamples": FRAME_SAMPLES,
                "frameMs": FRAME_MS,
                "voice": "reference",
                "reference": bool(mouth.reference),
                "fake": bool(mouth.fake),
                "reason": mouth.error,
            }

        def do_GET(self) -> None:
            if self._reject_remote():
                return
            path = self.path.split("?", 1)[0]
            if path != "/health":
                self._send_json(404, {"error": "not-found"})
                return
            self._send_json(200, self._health())

        def do_POST(self) -> None:
            if self._reject_remote():
                return
            path = self.path.split("?", 1)[0]
            if path == "/mouth/open":
                self._open()
                return
            if path == "/mouth/step":
                self._step()
                return
            if path == "/mouth/close":
                self._close()
                return
            if path == "/speak":
                self._speak()
                return
            self._send_json(404, {"error": "not-found"})

        def _open(self) -> None:
            if self._read_body(0) is None:
                return
            try:
                frames = mouth.open()
            except SpeechError as exc:
                self._send_json(503, {"error": exc.code})
                return
            except Exception:
                traceback.print_exc()
                self._send_json(500, {"error": "haru-failed"})
                return
            self._send_json(200, {"ok": True, "frames": frames})

        def _step(self) -> None:
            data = self._read_body(MAX_PCM_BYTES)
            if data is None:
                return
            if not data:
                self._send_json(400, {"error": "empty-audio"})
                return
            rate_raw = self.headers.get("X-Sample-Rate")
            try:
                rate = int(rate_raw) if rate_raw else SAMPLE_RATE
            except ValueError:
                self._send_json(400, {"error": "bad-sample-rate"})
                return
            try:
                frames = mouth.push(data, rate)
            except SpeechError as exc:
                status = 409 if exc.code == "no-session" else 503
                if exc.code == "odd-pcm":
                    status = 400
                self._send_json(status, {"error": exc.code})
                return
            except Exception:
                traceback.print_exc()
                self._send_json(500, {"error": "haru-failed"})
                return
            self._send_json(200, {"ok": True, "frames": frames})

        def _speak(self) -> None:
            data = self._read_body(64_000)
            if data is None:
                return
            try:
                payload = json.loads(data.decode("utf-8"))
            except (UnicodeError, json.JSONDecodeError):
                self._send_json(400, {"error": "bad-json"})
                return
            text = payload.get("text") if isinstance(payload, dict) else ""
            try:
                pcm = mouth.speak(str(text or ""))
            except SpeechError as exc:
                status = 400 if exc.code == "empty-text" else 503
                self._send_json(status, {"error": exc.code})
                return
            except Exception:
                traceback.print_exc()
                self._send_json(500, {"error": "haru-failed"})
                return
            self._send_json(
                200,
                {
                    "ok": True,
                    "sampleRate": SAMPLE_RATE,
                    "audio": base64.b64encode(pcm).decode("ascii"),
                },
            )

        def _close(self) -> None:
            if self._read_body(0) is None:
                return
            try:
                mouth.close()
            except SpeechError as exc:
                self._send_json(503, {"error": exc.code})
                return
            except Exception:
                traceback.print_exc()
                self._send_json(500, {"error": "haru-failed"})
                return
            self._send_empty(204)

    return Handler


def serve(host: str, port: int, mouth: Mouth) -> None:
    bound = {"port": port}
    httpd = ThreadingHTTPServer((host, port), make_handler(mouth, bound))
    httpd.daemon_threads = True
    bound["port"] = httpd.server_address[1]
    print(f"voice-speech listening on {host}:{bound['port']}", flush=True)

    def stop(_signum, _frame) -> None:
        threading.Thread(target=httpd.shutdown, daemon=True).start()

    import signal

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    try:
        httpd.serve_forever()
    finally:
        httpd.server_close()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Haru duplex mouth on 127.0.0.1")
    parser.add_argument("--host", default=None)
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument(
        "--fake",
        action="store_true",
        help="Skip the real model. Tests only. Do not use this in the LaunchAgent.",
    )
    args = parser.parse_args(argv)
    host = resolve_host(args.host)
    force_offline()
    serve(host, args.port, Mouth(weights_dir(), fake=args.fake))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
