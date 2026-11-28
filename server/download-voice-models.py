#!/usr/bin/env python3
"""Download Haru-4B once, on the Mac Studio only.

Exact command, from the repo, on the Mac Studio:

  python3 server/download-voice-models.py

Weights go to ~/Library/Application Support/yanylevin/voice-models/haru/.
On his account that is
/Users/yanlevin/Library/Application Support/yanylevin/voice-models/haru/.
They are not committed and they are not copied to the public mirror.

higurashi-ai/Haru-4B, Apache-2.0, about 10 GB.
https://huggingface.co/higurashi-ai/Haru-4B

Haru ships no voice clip. After the download, put one file beside it:

  ~/Library/Application Support/yanylevin/voice-models/haru/voice.wav

Mono 16-bit WAV, 24 kHz, 3 seconds to 3 minutes. One speaker. A voice
he has the right to use. The mouth will not start without that file,
and it will not substitute another speaker.

Any other machine, including this repo's cloud agents, exits without
touching the network.
"""

from __future__ import annotations

import argparse
import json
import os
import socket
import subprocess
import sys
from pathlib import Path

MODEL_REPO = "higurashi-ai/Haru-4B"
MODEL_PAGE = "https://huggingface.co/higurashi-ai/Haru-4B"
MODEL_LICENSE = "Apache-2.0"
HARU_FILES = ("config.json", "model.safetensors", "tokenizer.json")
# bfloat16 checkpoint is about 10 GB. A Git LFS pointer is a few hundred bytes.
MIN_WEIGHT_BYTES = 5_000_000_000


def read_computer_name() -> str:
    if sys.platform != "darwin":
        return ""
    try:
        return subprocess.check_output(
            ["scutil", "--get", "ComputerName"],
            text=True,
            stderr=subprocess.DEVNULL,
            timeout=2,
        ).strip()
    except (OSError, subprocess.SubprocessError):
        return ""


def is_mac_studio(platform=None, hostname=None, computer_name=None) -> bool:
    platform = sys.platform if platform is None else platform
    if platform != "darwin":
        return False
    if hostname is None:
        hostname = socket.gethostname()
    if computer_name is None:
        computer_name = read_computer_name()
    blob = f"{hostname}\n{computer_name}".lower()
    return "mac-studio" in blob or "mac studio" in blob


def weights_dir() -> Path:
    override = os.environ.get("VOICE_MODELS_DIR", "").strip()
    if override:
        return Path(override).expanduser()
    return Path.home() / "Library" / "Application Support" / "yanylevin" / "voice-models"


def weights_ready(root: Path) -> bool:
    haru = root / "haru"
    model = haru / "model.safetensors"
    try:
        return (
            all((haru / name).is_file() for name in HARU_FILES)
            and model.stat().st_size > MIN_WEIGHT_BYTES
        )
    except OSError:
        return False


def download(root: Path) -> None:
    if not is_mac_studio():
        raise SystemExit("refusing to download voice weights off the Mac Studio")
    from huggingface_hub import snapshot_download

    dest = root / "haru"
    dest.mkdir(parents=True, exist_ok=True)
    snapshot_download(
        repo_id=MODEL_REPO,
        local_dir=str(dest),
        allow_patterns=[*HARU_FILES, "README.md"],
    )
    manifest = {
        "model": MODEL_REPO,
        "license": MODEL_LICENSE,
        "page": MODEL_PAGE,
        "runtime": "haru_mlx",
        "voice": "voice.wav",
        "voiceNote": "Mono 16-bit WAV, 24 kHz, 3 seconds to 3 minutes. Not downloaded.",
    }
    (root / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Download Haru-4B on the Mac Studio")
    parser.add_argument(
        "--check",
        action="store_true",
        help="Print whether a download would run. Never downloads.",
    )
    args = parser.parse_args(argv)
    if not is_mac_studio():
        print("download=no")
        print("reason=not-mac-studio")
        print(f"command=python3 server/download-voice-models.py")
        return 0
    root = weights_dir()
    if weights_ready(root):
        print("download=no")
        print("reason=already-present")
        print(f"path={root / 'haru'}")
        return 0
    if args.check:
        print("download=yes")
        print(f"path={root / 'haru'}")
        print(f"repo={MODEL_REPO}")
        return 0
    download(root)
    print("download=done")
    print(f"path={root / 'haru'}")
    print("voice=put voice.wav next to the checkpoint")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
