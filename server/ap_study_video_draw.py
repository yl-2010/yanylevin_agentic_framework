#!/usr/bin/env python3
"""On-screen text and the final encode for the AP study video.

Draw a whole string in one call. Do not place letters one at a time.
The last cut top-aligned each glyph, so a period sat at the cap height and
looked like an apostrophe, and letters did not share a baseline.

encode_clip is the ffmpeg line. A hand-rolled encode at a high CRF turned
the thin type into mush.
"""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ARIAL = "/System/Library/Fonts/Supplemental/Arial.ttf"
ARIAL_BOLD = "/System/Library/Fonts/Supplemental/Arial Bold.ttf"
FFMPEG = "/opt/homebrew/bin/ffmpeg"


def load_font(size: int, bold: bool = False) -> ImageFont.FreeTypeFont:
    path = ARIAL_BOLD if bold else ARIAL
    return ImageFont.truetype(path, size)


def draw_text(draw: ImageDraw.ImageDraw, xy, text: str, font, fill, anchor: str = "ls") -> None:
    """One string, one baseline. A hairline stroke so orange type survives yuv420."""
    stroke = max(1, int(round(getattr(font, "size", 48) / 48)))
    draw.text(xy, text, font=font, fill=fill, anchor=anchor, stroke_width=stroke, stroke_fill=fill)


def text_block(draw, x: float, y: float, lines, font, fill, gap: int = 22, rule=None, rule_to: float | None = None) -> float:
    """Stack whole lines. A rule, when set, sits under the text box with a gap.

    Returns the y under the block.
    """
    sample = draw.textbbox((0, 0), "Mg", font=font, anchor="ls")
    body = sample[3] - sample[1]
    step = body + gap
    for i, line in enumerate(lines):
        if not str(line):
            y += step
            continue
        draw_text(draw, (x, y), str(line), font, fill)
        if rule is not None and i < len(lines) - 1:
            box = draw.textbbox((x, y), str(line), font=font, anchor="ls")
            ry = box[3] + max(10, gap // 2)
            x1 = rule_to if rule_to is not None else box[2]
            draw.line((x, ry, x1, ry), fill=rule, width=3)
        y += step
    return y


def encode_clip(png, wav, dest, ffmpeg: str = FFMPEG) -> None:
    """Still frame plus voice. CRF 16. Do not swap in a higher CRF."""
    dest = Path(dest)
    dest.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(
        [
            ffmpeg, "-y", "-hide_banner", "-loglevel", "error",
            "-loop", "1", "-framerate", "30",
            "-i", str(png),
            "-i", str(wav),
            "-vf", "scale=1920:1080:flags=lanczos,fps=30,format=yuv420p,setsar=1",
            "-c:v", "libx264", "-preset", "medium", "-crf", "16", "-tune", "stillimage",
            "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-b:a", "160k", "-ar", "48000", "-ac", "2",
            "-shortest", "-movflags", "+faststart",
            str(dest),
        ],
        check=True,
    )


def concat_clips(parts, dest, ffmpeg: str = FFMPEG) -> None:
    dest = Path(dest)
    listing = dest.with_suffix(".txt")
    lines = [f"file '{Path(p).resolve()}'" for p in parts]
    listing.write_text("\n".join(lines) + "\n")
    subprocess.run(
        [
            ffmpeg, "-y", "-hide_banner", "-loglevel", "error",
            "-f", "concat", "-safe", "0", "-i", str(listing),
            "-c", "copy", "-movflags", "+faststart",
            str(dest),
        ],
        check=True,
    )


def _runs(columns):
    """Group x positions that contain ink into horizontal runs."""
    runs = []
    current = []
    last = None
    for x, top, bot in columns:
        if last is None or x <= last + 2:
            current.append((x, top, bot))
        else:
            if current:
                runs.append(current)
            current = [(x, top, bot)]
        last = x
    if current:
        runs.append(current)
    return runs


def period_on_baseline(font_path: str = ARIAL) -> bool:
    """True when the dot in 2.9 sits down by the baseline, not up at the cap height."""
    im = Image.new("L", (480, 240), 255)
    draw = ImageDraw.Draw(im)
    font = ImageFont.truetype(font_path, 72)
    draw_text(draw, (40, 160), "2.9", font, 0)
    px = im.load()
    columns = []
    for x in range(im.width):
        ys = [y for y in range(im.height) if px[x, y] < 160]
        if ys:
            columns.append((x, min(ys), max(ys)))
    runs = [r for r in _runs(columns) if len(r) > 1]
    if len(runs) < 3:
        return False
    # Digit runs are tall. The period run is the short one between them.
    heights = [max(b for _, _, b in r) - min(t for _, t, _ in r) for r in runs]
    tall = [h for h in heights if h > 30]
    if len(tall) < 2:
        return False
    digit_top = min(min(t for _, t, _ in r) for r, h in zip(runs, heights) if h > 30)
    digit_bot = max(max(b for _, _, b in r) for r, h in zip(runs, heights) if h > 30)
    span = digit_bot - digit_top
    short = [r for r, h in zip(runs, heights) if h <= 30]
    if not short:
        return False
    period = max(short, key=len)
    center = (min(t for _, t, _ in period) + max(b for _, _, b in period)) / 2
    # Lower half of the digits. A top-aligned period sits in the upper third.
    return center > digit_top + span * 0.55


def check() -> int:
    if not period_on_baseline():
        print("period is not on the baseline", file=sys.stderr)
        return 1
    print("ok")
    return 0


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "check":
        sys.exit(check())
    print("import draw_text, text_block, encode_clip, concat_clips", file=sys.stderr)
    sys.exit(2)
