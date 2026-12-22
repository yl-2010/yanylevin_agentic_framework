"""
Eight seconds of score for animal.py, in D, with the harmony opening on the cut at 4.0 s.
Say animal_lines.json with voice.py into out/voice first.
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from music import *
s = Score(bpm=75, seconds=8.0, cuts=[4.0])       # a beat is 0.8 s, so the cut at 4.0 s is beat 5
s.part("strings", STRINGS, gain=-7, pan=-.15, room=.45, lo=120)
s.part("low", BASS, gain=-9, pan=.05, room=.2)
s.part("harp", HARP, gain=-6, pan=.35, room=.4)
s.part("celesta", CELESTA, gain=-11, pan=-.4, room=.5)
s.part("horns", HORNS, gain=-10, pan=.2, room=.5, hi=2500)
s.part("flute", FLUTE, gain=-10, pan=-.25, room=.5)
# before the cut: D with an added ninth, held back
s.play("strings", "D3 A3 E4 F#4", 0, 2.9, 48); s.play("strings", "B2 F#3 D4 A4", 3, 2, 54)
s.play("low", "D2", 0, 3, 55); s.play("low", "B1", 3, 2, 55)
for i, n in enumerate("D4 A4 E5 F#5 A5 E5 B4 F#5 A5 B5".split()): s.play("harp", n, i*.5, 1.5, 52+3*i)
s.play("celesta", "F#6", 2.5, 1, 45); s.play("celesta", "A6", 4, 1, 48)
# on the cut: the harmony opens, horns and flute arrive
c = s.beat(4.0)
s.play("strings", "G2 D3 B3 F#4 A4", c, 2.4, 66); s.play("strings", "A2 E3 C#4 E4 B4", c+2.5, 1, 60); s.play("strings", "D3 A3 D4 F#4", c+3.5, 2, 56)
s.play("low", "G1", c, 2.4, 62); s.play("low", "A1", c+2.5, 1, 58); s.play("low", "D2", c+3.5, 2, 58)
s.play("horns", "D3 B3", c, 2.4, 58); s.play("horns", "E3 A3", c+2.5, 1, 54); s.play("horns", "D3 F#3", c+3.5, 2, 50)
for i, n in enumerate("G4 B4 D5 F#5 A5".split()): s.play("harp", n, c+i*.12, 2, 66-3*i)
s.play("harp", "D4 A4 D5 F#5", c+3.5, 2, 55, strum=.07); s.play("celesta", "D6 F#6", c+3.5, 2, 46)
s.play("flute", "F#5", c+.5, 1, 58); s.play("flute", "E5", c+1.5, 1, 55); s.play("flute", "A5", c+2.5, 1, 58); s.play("flute", "F#5", c+3.5, 1.5, 50)
s.swell("strings", 0, 3.9, -9, 0); s.swell("strings", 4.0, 7.9, 1, -5); s.swell("horns", 4.0, 5.0, -8, 0)
s.sfx(wind(8, low=140), 0, -33); s.sfx(rustle(.5, 9), 1.0, -31); s.sfx(rustle(.35, 4), 3.75, -31); s.sfx(rustle(.4, 6), 6.2, -33)
s.say("out/voice/01.wav", .5); s.say("out/voice/02.wav", 4.35)
ok = s.mix("out/sound.wav"); print("clean" if ok else "not clean")
