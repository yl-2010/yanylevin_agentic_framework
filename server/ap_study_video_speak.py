#!/usr/bin/env python3
"""Speak AP study lines with the one Kokoro voice.

The voice id is AP_STUDY_VIDEO_VOICE_ID in server/ap-study-video-voice.js.
This script reads that file. A different id on the command line is an error.
Every line uses that same voice, so the accent cannot change between clips.
"""

from __future__ import annotations

import json
import os
import re
import sys
from pathlib import Path

os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")
os.environ.setdefault("HF_DATASETS_OFFLINE", "1")
os.environ.setdefault("PYTORCH_ENABLE_MPS_FALLBACK", "1")

ROOT = Path(__file__).resolve().parent
VOICE_JS = ROOT / "ap-study-video-voice.js"
WEIGHTS = Path.home() / "Library/Application Support/yanylevin/voice-models/kokoro/kokoro-v1_0.pth"
CONFIG = Path.home() / "Library/Application Support/yanylevin/voice-models/kokoro/config.json"
VOICES = Path.home() / "Library/Application Support/yanylevin/voice-models/kokoro/voices"
REPO_ID = "hexgrad/Kokoro-82M"
SAMPLE_RATE = 24000


def voice_id() -> str:
    text = VOICE_JS.read_text()
    match = re.search(r'AP_STUDY_VIDEO_VOICE_ID\s*=\s*"([^"]+)"', text)
    if not match:
        sys.exit(f"no AP_STUDY_VIDEO_VOICE_ID in {VOICE_JS}")
    return match.group(1)


def lang_code(voice: str) -> str:
    if voice.startswith("a"):
        return "a"
    if voice.startswith("b"):
        return "b"
    sys.exit(f"voice {voice} needs a lang code this script knows")


def load(voice: str):
    import numpy as np
    import torch
    from kokoro import KModel, KPipeline

    pack_path = VOICES / f"{voice}.pt"
    if not pack_path.is_file():
        sys.exit(f"missing voice pack {pack_path}")
    devices = ["mps", "cpu"] if torch.backends.mps.is_available() else ["cpu"]
    last = None
    for device in devices:
        try:
            model = KModel(repo_id=REPO_ID, config=str(CONFIG), model=str(WEIGHTS)).to(device).eval()
            pipeline = KPipeline(lang_code=lang_code(voice), repo_id=REPO_ID, model=model)
            pack = torch.load(str(pack_path), map_location="cpu", weights_only=True)
            pipeline.voices[voice] = pack
            return pipeline, torch, np
        except Exception as error:
            last = error
            print(f"device {device} failed: {error}", file=sys.stderr)
    sys.exit(f"could not start Kokoro: {last}")


def synthesize(pipeline, torch_module, np, voice: str, text: str):
    chunks = []
    for result in pipeline(text, voice=voice, speed=1):
        audio = result[2] if isinstance(result, tuple) else getattr(result, "audio", None)
        if audio is None:
            continue
        if hasattr(audio, "detach"):
            audio = audio.detach().cpu().numpy()
        chunks.append(np.asarray(audio, dtype="float32").reshape(-1))
    if not chunks:
        sys.exit("Kokoro returned no audio")
    return np.concatenate(chunks)


def speak_lines(lines, out_dir: Path) -> None:
    voice = voice_id()
    for line in lines:
        other = str(line.get("voice") or line.get("voiceId") or "").strip()
        if other and other != voice:
            sys.exit(f"line {line.get('id')} asked for {other}. The only voice is {voice}.")
    pipeline, torch_module, np = load(voice)
    import soundfile as sf

    out_dir.mkdir(parents=True, exist_ok=True)
    for line in lines:
        text = str(line.get("text") or line.get("say") or "").strip()
        line_id = str(line.get("id") or "").strip()
        if not line_id:
            sys.exit("a line is missing id")
        dest = out_dir / f"{line_id}.wav"
        if not text:
            seconds = float(line.get("seconds") or 0.6)
            sf.write(dest, np.zeros(int(SAMPLE_RATE * seconds), dtype="float32"), SAMPLE_RATE)
            continue
        audio = synthesize(pipeline, torch_module, np, voice, text)
        if audio.size < SAMPLE_RATE * 0.3:
            sys.exit(f"{line_id} came back too short ({audio.size} samples)")
        sf.write(dest, audio, SAMPLE_RATE)
        print(f"{line_id} {audio.size / SAMPLE_RATE:.2f}s", flush=True)


def main(argv) -> int:
    if len(argv) >= 2 and argv[1] == "check":
        voice = voice_id()
        pipeline, torch_module, np = load(voice)
        audio = synthesize(pipeline, torch_module, np, voice, "On the crate, forty newtons is not enough, so it stays put.")
        seconds = audio.size / SAMPLE_RATE
        print(f"{voice} {lang_code(voice)} {seconds:.2f}s")
        if seconds < 1.5:
            print("check clip was too short", file=sys.stderr)
            return 1
        return 0
    if len(argv) != 3:
        print("usage: ap_study_video_speak.py lines.json outdir", file=sys.stderr)
        return 2
    lines = json.loads(Path(argv[1]).read_text())
    if isinstance(lines, dict):
        lines = lines.get("script") or lines.get("lines") or []
    speak_lines(lines, Path(argv[2]))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
