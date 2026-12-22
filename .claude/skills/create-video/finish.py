#!/usr/bin/env python3
"""
Frames and sound to a finished file, and a check of what came out. Needs only ffmpeg.

    python3 finish.py sheet  out/preview sheet.jpg                              # 24 frames on one page, to look at
    python3 finish.py encode out/final film.mp4 --fps 24 --audio out/sound.wav
    python3 finish.py check  film.mp4 --cuts 4.0 --seconds 8                    # also writes film.jpg

check prints ok, PROBLEM, or info for each thing, then you open the sheet it wrote. It shows
frames spread over the film, and the frame on each side of every cut.
"""
import argparse
import json
import re
import subprocess
import sys
import tempfile
from pathlib import Path


def run(*cmd):
    p = subprocess.run([str(c) for c in cmd], capture_output=True, text=True)
    if p.returncode:
        sys.exit(p.stderr.strip()[-2000:])
    return p.stderr + p.stdout


def frames(folder):
    """The numbered frames, after making sure that none is missing or empty."""
    fs = sorted(Path(folder).glob("[0-9][0-9][0-9][0-9].png"))
    if not fs:
        sys.exit(f"no frames in {folder}")
    have = {int(f.stem) for f in fs if f.stat().st_size}
    gaps = sorted(set(range(int(fs[0].stem), int(fs[-1].stem) + 1)) - have)
    return fs, gaps


def tile(pictures, out, across=6, width=480):
    """Many pictures on one page."""
    across = min(across, len(pictures))
    with tempfile.TemporaryDirectory() as d:
        for i, p in enumerate(pictures):
            (Path(d) / f"{i:04d}{Path(p).suffix}").symlink_to(Path(p).resolve())
        rows = -(-len(pictures) // across)
        run("ffmpeg", "-v", "error", "-y", "-i", f"{d}/%04d{Path(pictures[0]).suffix}", "-vf",
            f"scale={width}:-2,tile={across}x{rows}:padding=6:color=gray", "-frames:v", 1, "-update", 1, "-q:v", 2, out)
    print(f"look at {out}")


def sheet(a):
    fs, gaps = frames(a.folder)
    if gaps and Path(a.folder).name != "stills":
        print(f"info    {len(gaps)} frames not rendered yet: {gaps[:12]}")
    step = max(len(fs) / 24, 1)
    tile([fs[int(i * step)] for i in range(min(24, len(fs)))], a.out)


def encode(a):
    fs, gaps = frames(a.folder)
    if gaps:
        sys.exit(f"{len(gaps)} frames are missing or empty, so the film would jump: {gaps[:20]}\nRun the render again. It fills only the gaps.")
    cmd = ["ffmpeg", "-v", "error", "-y", "-framerate", a.fps, "-start_number", int(fs[0].stem), "-i", f"{a.folder}/%04d.png"]
    if a.audio:
        cmd += ["-i", a.audio, "-c:a", "aac", "-b:a", "256k"]
    cmd += ["-frames:v", len(fs), "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2:out_color_matrix=bt709:out_range=tv,format=yuv420p",
            "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709",
            "-c:v", "libx264", "-preset", "slow", "-crf", a.crf, "-movflags", "+faststart", a.out]
    run(*cmd)
    print(f"{a.out}: {len(fs)} frames, {Path(a.out).stat().st_size / 1e6:.1f} MB")


def check(a):
    bad = 0

    def say(ok, text):
        nonlocal bad
        bad += not ok
        print(("ok      " if ok else "PROBLEM ") + text)

    info = json.loads(subprocess.run(["ffprobe", "-v", "error", "-count_frames", "-show_streams", "-show_format", "-of", "json", a.film],
                                     capture_output=True, text=True, check=True).stdout)
    v = next(s for s in info["streams"] if s["codec_type"] == "video")
    s = next((s for s in info["streams"] if s["codec_type"] == "audio"), None)
    n, (num, den) = int(v["nb_read_frames"]), map(int, v["avg_frame_rate"].split("/"))
    fps = num / den
    print(f"info    {v['width']}x{v['height']}, {fps:g} fps, {n} frames, {n / fps:.2f}s, {v['codec_name']} {v['pix_fmt']}, {int(info['format']['size']) / 1e6:.1f} MB")
    if a.seconds:
        say(abs(n / fps - a.seconds) < 1.5 / fps, f"runs {n / fps:.2f}s, planned {a.seconds:g}s")
    if s:
        say(abs(float(s["duration"]) - n / fps) < 0.15, f"sound runs {float(s['duration']):.2f}s against {n / fps:.2f}s of picture")
    else:
        print("info    no sound in the file")

    log = run("ffmpeg", "-hide_banner", "-i", a.film, "-vf", "blackdetect=d=0.05:pix_th=0.06,freezedetect=n=0.0003:d=0.25", "-an", "-f", "null", "-")
    black = re.findall(r"black_start:([\d.]+) black_end:([\d.]+)", log)
    still = re.findall(r"freeze_start: ([\d.]+)", log)
    say(not black, f"black at {', '.join('-'.join(b) for b in black)}s, fine if it is a planned fade" if black else "no black frames")
    say(not still, f"picture stands still from {', '.join(still)}s" if still else "no frozen frames")

    # A frame unlike both of its neighbours is a flash: a broken render, or a light that popped
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", a.film, "-vf", "scale=64:36,format=gray", "-f", "rawvideo", "-"], capture_output=True, check=True).stdout
    px = [raw[i:i + 2304] for i in range(0, len(raw), 2304)]
    gap = lambda p, q: sum(abs(x - y) for x, y in zip(p, q)) / 2304
    step = [gap(p, q) for p, q in zip(px, px[1:])]
    flash = [i for i in range(1, len(px) - 1) if min(step[i - 1], step[i]) > 3 and gap(px[i - 1], px[i + 1]) < 0.5 * min(step[i - 1], step[i])]
    say(not flash, f"flash at {', '.join(f'{i / fps:.2f}s' for i in flash)}" if flash else "no single-frame flashes")
    for c in a.cuts:
        i = round(c * fps) - 1
        near = [j for j in range(max(i - 6, 0), min(i + 7, len(step)))]
        if near:
            top = max(near, key=step.__getitem__)
            say(top == i, f"cut at {c:.2f}s is on its frame" if top == i else f"cut planned at {c:.2f}s, the biggest change nearby is at {(top + 1) / fps:.2f}s")

    if s:
        t = run("ffmpeg", "-hide_banner", "-i", a.film, "-vn", "-af", "ebur128=peak=true", "-f", "null", "-")
        t = t[t.rindex("Summary:"):]
        loud, peak = (float(re.search(rf"{k}:\s+(-?[\d.]+|-inf)", t)[1]) for k in ("I", "Peak"))
        say(-18 < loud < -13, f"loudness {loud:.1f} LUFS, wanted about -16")
        say(peak <= -1, f"true peak {peak:.1f} dB, wanted under -1")

    want = {round(i * (n - 1) / 17) for i in range(18)} | {j for c in a.cuts for j in (round(c * fps) - 1, round(c * fps))}
    want = sorted(j for j in want if 0 <= j < n)
    with tempfile.TemporaryDirectory() as d:
        pick = "+".join(f"eq(n\\,{j})" for j in want)
        run("ffmpeg", "-v", "error", "-y", "-i", a.film, "-vf", f"select='{pick}'", "-fps_mode", "passthrough", f"{d}/%04d.png")
        tile(sorted(Path(d).glob("*.png")), str(Path(a.film).with_suffix(".jpg")))
    return bad


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="do", required=True)
    p = sub.add_parser("sheet"); p.add_argument("folder"); p.add_argument("out")
    p = sub.add_parser("encode"); p.add_argument("folder"); p.add_argument("out")
    p.add_argument("--fps", type=float, default=24); p.add_argument("--audio"); p.add_argument("--crf", type=int, default=17)
    p = sub.add_parser("check"); p.add_argument("film"); p.add_argument("--seconds", type=float)
    p.add_argument("--cuts", type=lambda t: [float(x) for x in t.split(",")], default=[])
    a = ap.parse_args()
    sys.exit(1 if {"sheet": sheet, "encode": encode, "check": check}[a.do](a) else 0)
