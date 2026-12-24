#!/usr/bin/env python3
"""
Music and sound effects written in code, mixed under a narrator. Runs in the voice
environment, "$V/venv/bin/python" (see voice.py).

    import music
    s = music.Score(bpm=72, seconds=8, cuts=[4.0])
    s.part("strings", music.STRINGS, gain=-6, pan=-0.2, room=0.35)
    s.play("strings", "D3 A3 F#4", at=0, beats=4, vel=55)
    s.swell("strings", 0, 4, -14, 0)                      # dB, from second 0 to second 4
    s.sfx(music.wind(8), at=0, gain=-30)
    s.say("out/voice/01.wav", at=0.4)
    s.mix("out/sound.wav")                                # mixes, then prints the check

`at` counts beats in play() and seconds everywhere else. s.beat(4.0) gives the beat of a
cut, so a chord can land on it.

For a web page, s.loop("bed.m4a") writes a bed that repeats with no seam. See sound.md.
"""
import json
import math
import os
import random
import re
import subprocess
import sys
from pathlib import Path

import numpy as np
import soundfile as sf

RATE = 48000
HERE = Path(__file__).resolve().parent
_L = "/Library/Application Support/Logic/Sampler Instruments/"
_G = "/Library/Application Support/GarageBand/Instrument Library/Sampler/Sampler Instruments/"
BANK = str(Path.home() / "Library/Application Support/yanylevin/instruments/MuseScore_General.sf2")


def _apple(name):
    """An orchestral recording that came with GarageBand. None if this Mac does not have it."""
    for root in (_L, _G):
        for dirpath, _, files in os.walk(root):
            if name + ".exs" in files:
                return os.path.join(dirpath, name + ".exs")
    return None


def gm(program):
    """Any General MIDI program from the soundfont, counting from 0."""
    return (BANK, program)


# Recorded sections first, the soundfont when GarageBand is missing
STRINGS = (_apple("String Ensemble") or BANK, 48)
HORNS = (_apple("French Horns+") or BANK, 60)
FLUTE = (_apple("Flute Solo+") or BANK, 73)
CLARINET = (_apple("Clarinet Solo+") or BANK, 71)
BASS = (_apple("Upright Jazz Bass") or BANK, 32)
BRASS = (_apple("Full Brass+") or BANK, 61)
PIANO, CELESTA, GLOCK, VIBES = gm(0), gm(8), gm(9), gm(11)
PIZZ, HARP, TIMPANI, CHOIR = gm(45), gm(46), gm(47), gm(52)

_STEP = dict(C=0, D=2, E=4, F=5, G=7, A=9, B=11)


def midi(name):
    m = re.fullmatch(r"([A-G])([#b]*)(-?\d)", name)
    return 12 * (int(m[3]) + 1) + _STEP[m[1]] + m[2].count("#") - m[2].count("b")


def db(x):
    return 10 ** (x / 20)


def level(a):
    return 20 * math.log10(float(np.sqrt(np.mean(np.square(a)))) + 1e-9) if len(a) else -180.0


def band(a, lo=None, hi=None, soft=0.3):
    """Smooth filter. soft is the width of the slope, in octaves times two."""
    n = len(a)
    f = np.fft.rfftfreq(n, 1 / RATE)
    g = np.ones_like(f)
    with np.errstate(divide="ignore"):
        o = np.log2(np.maximum(f, 1e-3))
    if lo:
        g *= 1 / (1 + np.exp(-(o - math.log2(lo)) / soft))
    if hi:
        g *= 1 / (1 + np.exp((o - math.log2(hi)) / soft))
    return np.fft.irfft(np.fft.rfft(a, axis=0) * (g[:, None] if a.ndim == 2 else g), n, axis=0)


def hall(seconds=2.4, seed=7):
    """A room, made from decaying noise. Highs die first, as they do in a real one."""
    rng = np.random.default_rng(seed)
    n = int(seconds * RATE * 1.3)
    t = np.arange(n) / RATE
    out = np.zeros((n, 2))
    for lo, hi, rt in ((90, 400, 1.1), (400, 1600, 1.0), (1600, 5000, 0.65), (5000, 12000, 0.3)):
        out += band(rng.normal(size=(n, 2)), lo, hi) * np.exp(-6.9 * t / (seconds * rt))[:, None]
    out *= np.minimum(t / 0.012, 1)[:, None]
    out = np.concatenate([np.zeros((int(0.022 * RATE), 2)), out])
    return out / np.sqrt((out ** 2).sum(0))


def convolve(a, ir):
    n = 1 << math.ceil(math.log2(len(a) + len(ir)))
    return np.fft.irfft(np.fft.rfft(a, n, axis=0) * np.fft.rfft(ir, n, axis=0), n, axis=0)[: len(a)]


# ------------------------------------------------------------ sound effects


def _shape(n, points):
    """Volume curve from (second, dB) points."""
    t, v = zip(*points)
    return 10 ** (np.interp(np.arange(n) / RATE, t, v) / 20)[:, None]


def wind(seconds, seed=1, low=120, high=900):
    rng = np.random.default_rng(seed)
    n = int(seconds * RATE)
    slow = np.interp(np.arange(n) / RATE, np.arange(0, seconds + 1, 0.7), rng.uniform(0.25, 1, len(np.arange(0, seconds + 1, 0.7))))
    a = band(rng.normal(size=(n, 2)), low, high) + 0.35 * band(rng.normal(size=(n, 2)), 900, 3500) * slow[:, None]
    return _peak(a * slow[:, None])


def whoosh(seconds=0.8, peak=0.6, seed=2):
    """Something passing. peak is where it is loudest, 0 to 1."""
    rng = np.random.default_rng(seed)
    n = int(seconds * RATE)
    x = np.arange(n) / n
    env = np.where(x < peak, (x / peak) ** 2.5, ((1 - x) / (1 - peak)) ** 1.6)
    lo, hi = band(rng.normal(size=(n, 2)), 150, 700), band(rng.normal(size=(n, 2)), 900, 5000)
    return _peak((lo + hi * env[:, None]) * env[:, None])


def hit(seconds=1.6, pitch=48, seed=3):
    """A low, soft impact for a cut or a title."""
    t = np.arange(int(seconds * RATE)) / RATE
    body = np.sin(2 * np.pi * (pitch * t + 14 * (1 - np.exp(-t * 18)) / 18)) * np.exp(-t * 3.4)
    air = band(np.random.default_rng(seed).normal(size=len(t)), 200, 2200) * np.exp(-t * 26)
    return _peak(np.stack([body + 0.25 * air] * 2, 1))


def rustle(seconds=0.35, seed=4, grains=60):
    """Fur, cloth, leaves, footsteps in grass: many tiny clicks of filtered noise."""
    rng = np.random.default_rng(seed)
    n = int(seconds * RATE)
    a = np.zeros((n, 2))
    for _ in range(grains):
        k = int(rng.uniform(0.002, 0.012) * RATE)
        i = int(np.clip(rng.beta(2, 3), 0, 1) * (n - k))
        a[i:i + k] += (rng.normal(size=(k, 1)) * np.hanning(k)[:, None]) * rng.uniform(0.2, 1, (1, 2))
    return _peak(band(a, 1400, 7000))


def tick(seed=5, pitch=3100):
    t = np.arange(int(0.12 * RATE)) / RATE
    a = sum(g * np.sin(2 * np.pi * pitch * r * t) * np.exp(-t * d) for r, g, d in ((1, 1, 90), (1.83, 0.5, 130), (2.71, 0.3, 180)))
    a += 0.5 * np.random.default_rng(seed).normal(size=len(t)) * np.exp(-t * 700)
    return _peak(np.stack([a, a], 1))


def _peak(a, to=0.9):
    return a * to / (np.abs(a).max() + 1e-9)


# ------------------------------------------------------------ score


class Score:
    def __init__(self, bpm=80, seconds=10, cuts=(), seed=1):
        self.bpm, self.seconds, self.cuts = bpm, seconds, list(cuts)
        self.parts, self.fx, self.voice = {}, [], []
        self.rng = random.Random(seed)

    def beat(self, second):
        return second * self.bpm / 60

    def second(self, beat):
        return beat * 60 / self.bpm

    def part(self, name, instrument, gain=0, pan=0.0, room=0.25, lo=None, hi=None):
        """gain in dB, pan -1 to 1, room 0 to 1. lo and hi filter it, to leave space for the voice."""
        self.parts[name] = dict(instrument=instrument, gain=gain, pan=pan, room=room, lo=lo, hi=hi, notes=[], swells=[])

    def play(self, part, notes, at, beats, vel=70, strum=0.0, loose=0.012):
        """notes: "D4" or a chord, "D3 A3 F#4". strum spreads a chord, in seconds. loose is human timing."""
        for i, n in enumerate(notes.split()):
            t = self.second(at) + i * strum + self.rng.uniform(0, loose)
            self.parts[part]["notes"].append([max(t, 0), self.second(beats) * 0.98, midi(n), vel + self.rng.randint(-5, 5)])

    def swell(self, part, start, end, a, b):
        self.parts[part]["swells"].append((start, end, a, b))

    def sfx(self, audio, at, gain=-18, room=0.1):
        """Lands so its loudest point is at `at` when the sound builds, otherwise starts there."""
        self.fx.append((audio, at, gain, room))

    def say(self, wav, at, gain=0):
        self.voice.append((wav, at, gain))

    def _stems(self, work):
        exe = Path.home() / ".cache/yanylevin-play"
        src = HERE / "play.swift"
        if not exe.exists() or exe.stat().st_mtime < src.stat().st_mtime:
            exe.parent.mkdir(exist_ok=True)
            subprocess.run(["swiftc", "-O", str(src), "-o", str(exe)], check=True)
        used = {k: p for k, p in self.parts.items() if p["notes"]}
        stems = [dict(name=k, instrument=p["instrument"][0], program=p["instrument"][1], notes=p["notes"]) for k, p in used.items()]
        (work / "score.json").write_text(json.dumps(dict(seconds=self.seconds + 1, stems=stems)))
        subprocess.run([str(exe), str(work / "score.json"), str(work)], check=True, stdout=subprocess.DEVNULL)
        return {k: sf.read(work / f"{k}.wav")[0] for k in used}

    def _bed(self, work):
        """The music in its room, with the effects apart, for self.seconds."""
        work.mkdir(parents=True, exist_ok=True)
        n = int(self.seconds * RATE)
        clock = np.arange(n) / RATE
        dry, wet = np.zeros((n, 2)), np.zeros((n, 2))
        for k, a in self._stems(work).items():
            p = self.parts[k]
            a = a[:n]
            # level every instrument to the same place first, so gain means the same for all of them
            loud = a[np.abs(a).max(1) > 1e-4]
            a = a * db(-21 - level(loud)) if len(loud) else a
            if p["lo"] or p["hi"]:
                a = band(a, p["lo"], p["hi"])
            if p["swells"]:
                pts = sorted((t, v) for s, e, x, y in p["swells"] for t, v in ((s, x), (e, y)))
                a = a * db(1) ** np.interp(clock, *zip(*pts))[:, None]
            a = a * db(p["gain"]) * np.array([math.cos((p["pan"] + 1) * math.pi / 4), math.sin((p["pan"] + 1) * math.pi / 4)]) * math.sqrt(2)
            dry += a * (1 - 0.5 * p["room"])
            wet += a * p["room"]
        fx = np.zeros((n, 2))
        for a, at, gain, room in self.fx:
            i = int(at * RATE)
            m = min(len(a), n - i)
            if m > 0:
                fx[i:i + m] += a[:m] * db(gain)
                wet[i:i + m] += a[:m] * db(gain) * room
        return dry + convolve(wet, hall()), fx

    def loop(self, out, loudness=-20, ring=8, lap=0.25):
        """
        A track that repeats every self.seconds with no seam, as .m4a. Make that a whole number of bars.
        What still rings after the end, up to `ring` seconds, is laid over the start. The file also carries
        `lap` seconds of the other end on each side, so the silence an encoder adds stays outside the loop.
        Play it from `lap` to `lap` + self.seconds. Leave its volume, and mix layers in the page.
        """
        out, length = Path(out), self.seconds
        n = round(length * RATE)
        try:
            self.seconds = length + ring
            bed, fx = self._bed(out.parent / "stems" / out.stem)
        finally:
            self.seconds = length
        whole = bed + fx
        a = whole[:n].copy()
        for i in range(n, len(whole), n):
            rest = whole[i:i + n]
            a[:len(rest)] += rest
        k = round(lap * RATE)
        raw = out.parent / "stems" / out.stem / "_loop.wav"
        sf.write(raw, a, RATE, subtype="FLOAT")
        meter = _loudness(raw)
        a = a * db(min(loudness - meter["I"], -1.5 - meter["Peak"]))
        sf.write(raw, np.concatenate([a[-k:], a, a[:k]]), RATE, subtype="FLOAT")
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", str(raw), "-c:a", "aac_at", "-b:a", "112k", str(out)], check=True)
        # Listen across the seam: what follows the end of the loop has to be what the loop starts with
        back = raw.with_name("_back.wav")
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", str(out), "-ar", str(RATE), "-c:a", "pcm_f32le", str(back)], check=True)
        b = sf.read(back)[0]
        w = round(lap * RATE * 0.8)
        start, after = b[k:k + w], b[k + n:k + n + w]
        ok = len(after) == w and level(after - start) < level(start) - 12
        m = _loudness(out)
        print(("ok      " if ok else "PROBLEM ") + f"the end runs into the start, off by {level(after - start) - level(start) if len(after) == w else 0:.0f} dB, wanted under -12")
        print(f"info    {out.name}: loudness {m['I']:.1f} LUFS, true peak {m['Peak']:.1f} dB. Play from {lap} to {lap + length:g} seconds")
        return ok

    def mix(self, out, loudness=-16, duck=-9):
        """Writes the finished track, and its music and voice alone beside it."""
        out = Path(out)
        work = out.parent / "stems"
        n = int(self.seconds * RATE)
        clock = np.arange(n) / RATE
        bed, fx = self._bed(work)
        voice = np.zeros((n, 2))
        spans = []
        for wav, at, gain in self.voice:
            a, r = sf.read(wav, always_2d=True)
            a = a.mean(1)
            x = np.arange(int(len(a) * RATE / r)) * r / RATE
            a = np.interp(x, np.arange(len(a)), a)
            a = band(a, 75)
            a = a * db(-19 + gain - level(a[np.abs(a) > 0.02]))
            i = int(at * RATE)
            m = min(len(a), n - i)
            if m < len(a) - RATE * 0.1:
                print(f"PROBLEM {wav} runs {(len(a) - m) / RATE:.1f}s past the end")
            voice[i:i + m] += a[:m, None]
            spans.append((at, at + m / RATE, wav))
        # the music steps back just before each line, and comes up slowly after it
        target = np.zeros(n)
        for s, e, _ in spans:
            target[int(max(s - 0.15, 0) * RATE): int((e + 0.1) * RATE)] = duck
        step = RATE // 100
        env, cur = [], 0.0
        for v in target[::step]:
            cur += (v - cur) * (0.10 if v < cur else 0.025)
            env.append(cur)
        gain = db(1) ** np.interp(np.arange(n), np.arange(len(env)) * step, env)[:, None]
        bed = (bed + fx) * gain
        tail = np.minimum((self.seconds - clock) / 0.6, 1)[:, None]
        for name, a in (("music", bed * tail), ("voice", voice)):
            sf.write(work / f"_{name}.wav", a, RATE, subtype="FLOAT")
        raw = work / "_mix.wav"
        sf.write(raw, (bed + voice) * tail, RATE, subtype="FLOAT")
        meter = _loudness(raw)
        g = loudness - meter["I"]
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", str(raw), "-af",
                        f"volume={g:.2f}dB,alimiter=limit=0.84:level=false:attack=3:release=80", "-ar", str(RATE), "-c:a", "pcm_s24le", str(out)], check=True)
        return self.check(out, bed, voice, spans)

    def check(self, out, bed, voice, spans):
        """What an agent that cannot hear can still know. Then open the picture it writes."""
        m, bad = _loudness(out), 0

        def say(ok, text):
            nonlocal bad
            bad += not ok
            print(("ok      " if ok else "PROBLEM ") + text)

        say(abs(m["I"] + 16) < 1.5, f"loudness {m['I']:.1f} LUFS, wanted -16")
        say(m["Peak"] <= -1, f"true peak {m['Peak']:.1f} dB, wanted under -1")
        for s, e, wav in spans:
            i, j = int(s * RATE), int(e * RATE)
            d = level(voice[i:j]) - level(band(bed[i:j], 300, 4000))
            say(d >= 10, f"{Path(wav).name} is {d:.0f} dB over the music where speech lives, wanted 10 or more")
        mono = bed.mean(1)
        say(level(mono) > level(bed) - 4, "music keeps its level in mono, as on a phone")
        for c in self.cuts:
            i, w = int(c * RATE), int(0.25 * RATE)
            print(f"info    cut at {c:.2f}s: music goes from {level(bed[max(i - w, 0):i]):.0f} to {level(bed[i:i + w]):.0f} dB")
        lines = "".join(f",drawbox=x=iw*{c / self.seconds:.4f}:y=0:w=2:h=ih:color=white@0.8:t=fill" for c in self.cuts)
        pic = out.with_suffix(".png")
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", str(out), "-lavfi",
                        f"[0:a]asplit[a][b];[a]showspectrumpic=s=1600x500:legend=0:stop=10000:scale=log[s];[b]showwavespic=s=1600x200[w];[s][w]vstack{lines}",
                        "-frames:v", "1", str(pic)], check=True)
        print(f"info    look at {pic}")
        return bad == 0


def _loudness(path):
    t = subprocess.run(["ffmpeg", "-hide_banner", "-i", str(path), "-af", "ebur128=peak=true", "-f", "null", "-"], capture_output=True, text=True).stderr
    t = t[t.rindex("Summary:"):]
    return {k: float(re.search(rf"{k}:\s+(-?[\d.]+|-inf)", t)[1]) for k in ("I", "Peak")}


if __name__ == "__main__":
    print(__doc__)
    for k, v in list(globals().items()):
        if k.isupper() and isinstance(v, tuple):
            print(f"{k:9} {'missing' if not os.path.exists(v[0]) else os.path.basename(v[0])}")
    sys.exit(0 if os.path.exists(BANK) else "The soundfont is missing. The skill says where to get it.")
