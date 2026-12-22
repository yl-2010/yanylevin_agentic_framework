#!/usr/bin/env python3
"""
A natural narrator, on this Mac, for free. Qwen3-TTS 1.7B through mlx-audio.

    V="$HOME/Library/Application Support/yanylevin/voice-models/qwen3-tts"
    "$V/venv/bin/python" voice.py cast  out/voice "A warm, low woman in her forties. Close mic, unhurried."
    "$V/venv/bin/python" voice.py speak out/voice lines.json --take 2
    "$V/venv/bin/python" voice.py check out/voice lines.json

cast   writes take1.wav to take3.wav, three voices from the one description. Pick one.
speak  says every line in that same voice. lines.json is [{"id": "01", "text": "..."}, ...].
       Writes 01.wav and so on, plus times.json: the length and the start of every word.
check  listens back with Whisper and prints any line that does not match its text.
hear   prints what Whisper hears in any file, with times: voice.py hear film.mp4

No model on this Mac yet, or it was deleted:  voice.py install   (9 GB, Apache-2.0, no account)
"""
import argparse
import difflib
import json
import os
import re
import subprocess
import sys
from pathlib import Path

HOME = Path.home() / "Library/Application Support/yanylevin/voice-models/qwen3-tts"
REPO = "mlx-community/Qwen3-TTS-12Hz-1.7B-{}-bf16"
RATE = 24000
AUDITION = (
    "Some things are so small that nobody thinks to look at them. "
    "But if you wait, and you are very quiet, you start to notice how much is going on."
)


def install():
    py = HOME / "venv/bin/python"
    HOME.mkdir(parents=True, exist_ok=True)
    if not py.exists():
        subprocess.run(["uv", "venv", "--python", "3.12", str(HOME / "venv")], check=True)
        subprocess.run(["uv", "pip", "install", "-p", str(py), "mlx-audio", "soundfile", "numpy", "huggingface_hub", "faster-whisper"], check=True)
    for part in ("VoiceDesign", "Base"):
        code = f"from huggingface_hub import snapshot_download as d; d({REPO.format(part)!r}, local_dir={str(HOME / part.lower())!r})"
        subprocess.run([str(py), "-c", code], check=True)


def model(part):
    if not (HOME / part / "config.json").exists():
        sys.exit(f"{HOME / part} is missing. Run: python3 voice.py install")
    from mlx_audio.tts.utils import load_model

    return load_model(str(HOME / part))


def audio(chunks):
    import numpy as np

    a = np.concatenate([np.array(c.audio, dtype="float32").reshape(-1) for c in chunks])
    loud = np.flatnonzero(np.abs(a) > 0.01)  # trim dead air, keep a breath at each end
    pad = int(RATE * 0.08)
    a = a[max(loud[0] - pad, 0): loud[-1] + pad] if len(loud) else a
    fade = np.linspace(0, 1, int(RATE * 0.01), dtype="float32")
    a[: len(fade)] *= fade
    a[-len(fade):] *= fade[::-1]
    return a


def cast(out, description, count):
    import mlx.core as mx
    import soundfile as sf

    m = model("voicedesign")
    for i in range(1, count + 1):
        mx.random.seed(i * 11)
        a = audio(m.generate_voice_design(text=AUDITION, instruct=description, language="English"))
        sf.write(out / f"take{i}.wav", a, RATE)
        print(f"take{i}.wav {len(a) / RATE:.1f}s")
    (out / "voice.txt").write_text(description)


def speak(out, lines, take, only):
    import mlx.core as mx
    import soundfile as sf

    m = model("base")
    for n, line in enumerate(lines):
        if only and line["id"] not in only:
            continue
        mx.random.seed(line.get("seed", 100 + n))
        a = audio(m.generate(text=line["text"], ref_audio=str(out / f"take{take}.wav"), ref_text=AUDITION, lang_code="English"))
        sf.write(out / f"{line['id']}.wav", a, RATE)
        print(f"{line['id']} {len(a) / RATE:.2f}s", flush=True)


def listener():
    """A function that turns a sound or video file into Whisper's segments and info."""
    import numpy as np
    from faster_whisper import WhisperModel

    w = WhisperModel("small.en", device="cpu", compute_type="int8")

    def listen(path):
        raw = subprocess.run(["ffmpeg", "-v", "error", "-i", str(path), "-vn", "-ar", "16000", "-ac", "1", "-f", "f32le", "-"],
                             capture_output=True, check=True).stdout
        return w.transcribe(np.frombuffer(raw, "float32"), word_timestamps=True)

    return listen


def check(out, lines):
    listen = listener()
    plain = lambda s: re.sub(r"[^a-z0-9' ]", " ", s.lower()).split()
    times, bad = {}, 0
    for line in lines:
        segs, info = listen(out / f"{line['id']}.wav")
        words = [(x.word.strip(), round(x.start, 2), round(x.end, 2)) for s in segs for x in s.words]
        times[line["id"]] = {"seconds": round(info.duration, 2), "words": words}
        heard = [p for x in words for p in plain(x[0])]
        same = difflib.SequenceMatcher(None, plain(line["text"]), heard).ratio()
        flag = "" if same > 0.9 else "   LISTEN, heard: " + " ".join(heard)
        bad += bool(flag)
        print(f"{line['id']} {info.duration:.2f}s match {same:.2f}{flag}")
    (out / "times.json").write_text(json.dumps(times, indent=1))
    return bad


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("what", choices=["install", "cast", "speak", "check", "hear"])
    ap.add_argument("out", nargs="?", type=Path)
    ap.add_argument("arg", nargs="?", help="the voice description, or lines.json")
    ap.add_argument("--take", type=int, default=1)
    ap.add_argument("--count", type=int, default=3)
    ap.add_argument("--only", help="ids to say again, with a comma between")
    a = ap.parse_args()
    if a.what == "install":
        return install()
    if a.what == "hear" and a.out:
        for x in listener()(a.out)[0]:
            print(f"{x.start:6.2f} {x.end:6.2f} {x.text.strip()}")
        return
    if not a.out or not a.arg:
        ap.error("this needs a folder and a description or lines.json")
    a.out.mkdir(parents=True, exist_ok=True)
    if a.what == "cast":
        return cast(a.out, a.arg, a.count)
    lines = json.loads(Path(a.arg).read_text())
    if a.what == "speak":
        speak(a.out, lines, a.take, a.only.split(",") if a.only else None)
    sys.exit(1 if check(a.out, lines) else 0)


if __name__ == "__main__":
    main()
