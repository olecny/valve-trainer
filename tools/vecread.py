#!/usr/bin/env python3
"""Read sheet music directly from a PDF made by notation software (no image recognition).

PDFs exported from Sibelius (Opus font) or Finale (Maestro-compatible fonts) contain
every notehead, rest, accidental and dot as a font glyph at an exact position, and
staff lines, barlines, stems and beams as vector lines. This script rebuilds the
music from that geometry and writes MusicXML, which is far more accurate than
optical music recognition on a picture of the page.

Usage: vecread.py input.pdf output.musicxml   (prints a JSON summary on stdout)
Exit code 2 = the PDF doesn't contain readable music glyphs (use OMR instead).
"""
import json
import math
import os
import re
import sys
from collections import defaultdict
from fractions import Fraction as F

import pymupdf

MUSIC_FONTS = ("OpusStd", "Maestro", "Opus", "Jazz", "Engraver", "Petrucci")
DIV = 1680  # divisions per quarter: divisible by 3, 5, 7 and 16

NOTEHEADS = {"œ": "black", "˙": "half", "w": "whole", "W": "breve"}
RESTS = {"Œ": F(1), "Ó": F(2), "‰": F(1, 2), "≈": F(1, 4), "®": F(1, 8), "Ô": F(4)}
WHOLE_BAR_REST = {"∑", "∏"}
AUG_DOTS = {"™", "."}   # Sibelius/Opus uses ™ (OpusSpecial) for rhythm dots, . for staccato
FLAGS = {"J": 1, "j": 1, "K": 2, "k": 2, "L": 3, "l": 3, "R": 3, "r": 3}
ACCIDENTALS = {"#": 1, "b": -1, "n": 0, "º": -2, "Ü": 2}
STEPS = "CDEFGAB"
TYPE_OF = {F(4): "whole", F(2): "half", F(1): "quarter", F(1, 2): "eighth", F(1, 4): "16th",
           F(1, 8): "32nd", F(1, 16): "64th", F(8): "breve"}


def log(*a):
    print(*a, file=sys.stderr)


# ------------------------------------------------------------------ page extraction
class Page:
    def __init__(self, page):
        self.glyphs = []   # dict(c, x, y, size, font, w)
        self.texts = []    # (text, x, y, size, font) for tempo marks
        self.hlines = []   # (x0, x1, y, width)
        self.vlines = []   # (x, y0, y1, width)
        self.beams = []    # (xl, yl, xr, yr, thickness)
        self.rects = []    # filled rects (x0, y0, x1, y1)
        self.curves = []   # (x0, y0, x1, y1)
        for b in page.get_text("rawdict")["blocks"]:
            for line in b.get("lines", []):
                for s in line["spans"]:
                    font = s["font"]
                    is_music = font.startswith(MUSIC_FONTS) and "Text" not in font
                    txt = "".join(c["c"] for c in s["chars"])
                    if not is_music:
                        if s["chars"]:
                            o = s["chars"][0]["origin"]
                            self.texts.append((txt, o[0], o[1], s["size"], font))
                    for c in s["chars"]:
                        if c["c"].isspace():
                            continue
                        x0, _, x1, _ = c["bbox"]
                        self.glyphs.append(dict(c=c["c"], x=c["origin"][0], y=c["origin"][1], size=s["size"],
                                                font=font, music=is_music, w=x1 - x0))
        for d in page.get_drawings():
            items = d["items"]
            if d["type"] == "s" and len(items) == 1 and items[0][0] == "l":
                p1, p2 = items[0][1], items[0][2]
                w = d.get("width") or 0
                if abs(p1.y - p2.y) < 0.05:
                    self.hlines.append((min(p1.x, p2.x), max(p1.x, p2.x), p1.y, w))
                elif abs(p1.x - p2.x) < 0.05:
                    self.vlines.append((p1.x, min(p1.y, p2.y), max(p1.y, p2.y), w))
            elif d["type"] == "f" and items and all(i[0] == "l" for i in items) and len(items) >= 3:
                pts = [i[1] for i in items] + [items[-1][2]]
                xs = [p.x for p in pts]
                xl, xr = min(xs), max(xs)
                if xr - xl < 1.5:
                    continue
                left = [p.y for p in pts if abs(p.x - xl) < 0.3]
                right = [p.y for p in pts if abs(p.x - xr) < 0.3]
                if not left or not right:
                    continue
                th = (max(left) - min(left) + max(right) - min(right)) / 2
                self.beams.append((xl, sum(left) / len(left), xr, sum(right) / len(right), th))
            elif d["type"] == "f" and items and all(i[0] == "re" for i in items):
                for i in items:
                    r = i[1]
                    self.rects.append((r.x0, r.y0, r.x1, r.y1))
            elif "c" in [i[0] for i in items]:
                r = d["rect"]
                self.curves.append((r.x0, r.y0, r.x1, r.y1))


def find_staves(pg):
    """Groups of 5 long, evenly spaced horizontal lines."""
    longs = sorted([h for h in pg.hlines if h[1] - h[0] > 120], key=lambda h: (round(h[2], 1), h[0]))
    # merge segments at the same y
    rows = []
    for h in longs:
        if rows and abs(rows[-1][2] - h[2]) < 0.2 and h[0] <= rows[-1][1] + 2:
            rows[-1] = (rows[-1][0], max(rows[-1][1], h[1]), rows[-1][2], h[3])
        else:
            rows.append(h)
    staves, i = [], 0
    while i + 4 < len(rows):
        grp = rows[i:i + 5]
        gaps = [grp[k + 1][2] - grp[k][2] for k in range(4)]
        if max(gaps) - min(gaps) < 0.3 and 2.5 < gaps[0] < 12 and abs(grp[0][0] - grp[4][0]) < 3:
            sp = (grp[4][2] - grp[0][2]) / 4
            staves.append(dict(top=grp[0][2], bot=grp[4][2], sp=sp, x0=min(g[0] for g in grp),
                               x1=max(g[1] for g in grp)))
            i += 5
        else:
            i += 1
    return staves


def group_systems(pg, staves):
    systems = []
    for st in staves:
        if systems:
            prev = systems[-1][-1]
            joined = any(abs(v[1] - prev["top"]) < 0.8 and abs(v[2] - st["bot"]) < 0.8 for v in pg.vlines)
            if joined and st["top"] - prev["bot"] < 24 * st["sp"]:
                systems[-1].append(st)
                continue
        systems.append([st])
    return systems


# ------------------------------------------------------------------ reading a staff
class Reader:
    def __init__(self, pdf_path):
        self.doc = pymupdf.open(pdf_path)
        self.warnings = []
        self.tempo = None

    def read(self):
        """Returns list of systems; each system = list of staves; each staff = list of bars."""
        out = []
        for pno, page in enumerate(self.doc):
            pg = Page(page)
            if self.tempo is None:
                self.tempo = find_tempo(pg)
            staves = find_staves(pg)
            self.page_staves = staves
            for sysi, system in enumerate(group_systems(pg, staves)):
                bars_per_staff = [self.read_staff(pg, system, st, pno) for st in system]
                out.append(bars_per_staff)
        return out

    # -- assign every glyph / line to its nearest staff in the system
    def owned(self, pg, system, st):
        def nearest(y):
            best, bd = None, 1e9
            for s in self.page_staves:   # the whole page: notes hanging below one line must not leak into the next
                d = 0 if s["top"] <= y <= s["bot"] else min(abs(y - s["top"]), abs(y - s["bot"]))
                if d < bd:
                    best, bd = s, d
            return best, bd
        glyphs = []
        for g in pg.glyphs:
            tuplet_digit = g["c"].isdigit() and g["font"].startswith(MUSIC_FONTS)
            if not (g["music"] or tuplet_digit) or not (st["x0"] - 2 <= g["x"] <= st["x1"] + 2):
                continue
            s, d = nearest(g["y"])
            if s is st and d < 9 * st["sp"]:
                glyphs.append(g)
        return glyphs

    def read_staff(self, pg, system, st, pno):
        sp = st["sp"]
        glyphs = self.owned(pg, system, st)
        sys_top, sys_bot = system[0]["top"], system[-1]["bot"]
        # barlines: vertical lines covering this staff top..bottom
        heads_here = [g for g in glyphs if g["c"] in NOTEHEADS]

        def is_stem(v):
            # a stem that happens to be exactly one staff tall: a notehead sits at one of its ends
            return any((abs(h["y"] - v[1]) < 0.7 * sp or abs(h["y"] - v[2]) < 0.7 * sp)
                       and -1.5 * sp - 1 <= h["x"] - v[0] <= 0.5 for h in heads_here)

        multi = len(system) > 1
        xs = sorted(v[0] for v in pg.vlines
                    if v[1] <= st["top"] + 0.6 and v[2] >= st["bot"] - 0.6
                    and v[1] >= sys_top - 0.6 and v[2] <= sys_bot + 0.6
                    # in a bracketed two-staff system real barlines run through both staves
                    and (not multi or (v[1] <= sys_top + 0.6 and v[2] >= sys_bot - 0.6))
                    and st["x0"] + 4 < v[0] <= st["x1"] + 0.6
                    and not is_stem(v))
        bars_x = []
        for x in xs:
            if bars_x and x - bars_x[-1] < 4:
                bars_x[-1] = x
            else:
                bars_x.append(x)
        edges = [st["x0"]] + bars_x
        def mine(y):
            best = min(self.page_staves, key=lambda s: 0 if s["top"] <= y <= s["bot"] else min(abs(y - s["top"]), abs(y - s["bot"])))
            return best is st
        stems = [v for v in pg.vlines if mine((v[1] + v[2]) / 2)
                 and True
                 if st["top"] - 7 * sp <= v[1] and v[2] <= st["bot"] + 7 * sp and 1.5 * sp < v[2] - v[1]
                 and not (v[1] <= st["top"] + 0.6 and v[2] >= st["bot"] - 0.6 and any(abs(v[0] - b) < 0.1 for b in bars_x))]
        beams = [b for b in pg.beams if mine((b[1] + b[3]) / 2) and st["top"] - 8 * sp < (b[1] + b[3]) / 2 < st["bot"] + 8 * sp
                 and st["x0"] <= b[0] and b[2] <= st["x1"] + 1]
        curves = [c for c in pg.curves if mine((c[1] + c[3]) / 2) and st["top"] - 6 * sp < (c[1] + c[3]) / 2 < st["bot"] + 6 * sp]
        bars = []
        for k in range(len(edges) - 1):
            a, b = edges[k], edges[k + 1]
            if b - a < 3:
                continue
            gs = [g for g in glyphs if a - 0.5 <= g["x"] < b - 0.5]
            bars.append(dict(x0=a, x1=b, glyphs=gs, staff=st, sys_start=(len(bars) == 0), stems=[s for s in stems if a <= s[0] < b + 0.5],
                             beams=beams, curves=curves, rects=[r for r in pg.rects if a <= r[0] and r[2] <= b + 0.5
                                                                and st["top"] - 2 * sp <= r[1] <= st["bot"] + 2 * sp],
                             last=(k == len(edges) - 2), page=pno))
        # anything after the last barline (courtesy key/time signature) is dropped
        return bars


def find_tempo(pg):
    # "q = 160": q is a quarter-note glyph in the music text font, followed by "= 160" in ordinary text
    qs = [t for t in pg.texts if False]
    for g in pg.glyphs:
        if g["c"] == "q" and "Text" in g["font"]:
            for t in pg.texts:
                m = re.search(r"=\s*(\d{2,3})", t[0])
                if m and abs(t[2] - g["y"]) < 3 and 0 < t[1] - g["x"] < 30:
                    return int(m.group(1))
    for t in pg.texts:
        m = re.search(r"=\s*(\d{2,3})", t[0])
        if m:
            return int(m.group(1))
    return None


# ------------------------------------------------------------------ turning a bar into events
class BarParser:
    def __init__(self, bar, state, warn, prefer="up"):
        # prefer: which voice this line wants when one staff holds two ("up" = upper line, "down" = lower line)
        self.bar, self.st, self.state, self.warn = bar, bar["staff"], state, warn
        self.sp = self.st["sp"]
        self.prefer = prefer

    def pos(self, y):
        """staff position: 0 = bottom line, 1 = first space, ... (half spaces)"""
        return round((self.st["bot"] - y) / (self.sp / 2))

    def parse(self):
        sp, gs = self.sp, self.bar["glyphs"]
        big = [g for g in gs if g["size"] > 14]           # skip grace / cue notes
        heads = [g for g in big if g["c"] in NOTEHEADS and g["size"] < 18]
        rests = [g for g in big if g["c"] in RESTS]
        accs = [g for g in big if g["c"] in ACCIDENTALS]
        dots = [g for g in big if g["c"] in AUG_DOTS]
        digits = [g for g in gs if g["c"].isdigit()]
        flags = [g for g in big if g["c"] in FLAGS]
        whole_rest = any(g["c"] in WHOLE_BAR_REST for g in big)
        head_w = 1.33 * sp

        # ---- clef
        for g in big:
            if g["c"] == "&":
                self.state["clef"] = "G"
            elif g["c"] == "?":
                self.state["clef"] = "F"
        # ---- accidentals attached to notes vs key signature
        # ---- key signature: accidentals right after the clef / barline, in the standard order
        # (flats B E A D G C F, sharps F C G D A E B), evenly spaced. Anything else is a note's own accidental.
        first_head_x = min([h["x"] for h in heads] + [r["x"] for r in rests] + [self.bar["x1"]])
        # an accidental belongs to a note when it is that notehead's nearest accidental on the same line
        nearest_acc = set()
        for h in heads:
            near = [a for a in accs if abs(h["y"] - a["y"]) < 0.6 and 1.0 < h["x"] - a["x"] < 14]
            if near:
                nearest_acc.add(id(min(near, key=lambda a: h["x"] - a["x"])))
        def own_note(a):
            return id(a) in nearest_acc
        before_first = sorted([a for a in accs if a["x"] < first_head_x], key=lambda a: a["x"])
        ks_cands = [a for a in before_first if not own_note(a)]
        bottom = 30 if self.state["clef"] == "G" else 18
        FLAT_DN = [34, 37, 33, 36, 32, 35, 31] if self.state["clef"] == "G" else [20, 23, 19, 22, 18, 21, 17]
        SHARP_DN = [38, 35, 39, 36, 33, 37, 34] if self.state["clef"] == "G" else [24, 21, 25, 22, 19, 23, 20]
        def run_len(seq, order):
            k, last_x = 0, None
            for a in seq:
                dn = bottom + self.pos(a["y"])
                if k < 7 and (dn == order[k] or dn - 7 == order[k] or dn + 7 == order[k]) and (last_x is None or a["x"] - last_x < 1.4 * sp):
                    k += 1
                    last_x = a["x"]
                else:
                    break
            return k
        def read_key(cands):
            """Signed key from accidentals in key-signature order (None if they don't start one) + those used."""
            rest = [a for a in cands if a["c"] != "n"]
            if not rest:
                return None, []
            seq = [a for a in rest if a["c"] == rest[0]["c"]]
            if rest[0]["c"] == "b":
                k = run_len(seq, FLAT_DN)
                return (-k if k else None), seq[:k]
            if rest[0]["c"] == "#":
                k = run_len(seq, SHARP_DN)
                return (k if k else None), seq[:k]
            return None, []
        k_all, used_all = read_key(before_first)      # every accidental before the first note
        k_free, used_free = read_key(ks_cands)        # only those that don't belong to a note
        nat_free = [a for a in ks_cands if a["c"] == "n"]
        new_key, ks_used = None, []
        if self.bar.get("sys_start") and k_all is not None and k_all == self.state["key"]:
            new_key, ks_used = k_all, used_all        # the usual repeat of the key at the start of each line
        elif k_free is not None:
            new_key, ks_used = k_free, used_free      # a real key change
        elif nat_free or self.bar.get("sys_start"):
            new_key = 0                               # naturals cancelling the key, or a line with no key = C
        # ---- each notehead takes the nearest remaining accidental just left of it on the same line
        attached, taken = {}, set(id(a) for a in ks_used)
        for h in heads:
            best = None
            for a in accs:
                if id(a) in taken:
                    continue
                dx = h["x"] - a["x"]
                if abs(h["y"] - a["y"]) < 0.6 and 1.0 < dx < 14 and (best is None or dx < best[0]):
                    best = (dx, a)
            if best:
                attached[id(h)] = best[1]
                taken.add(id(best[1]))
        first_event_x = first_head_x
        key_changed = False
        if new_key is not None and new_key != self.state["key"]:
            self.state["key"] = new_key
            key_changed = True
        # ---- time signature: digits inside the staff, before the first note
        time_changed = False
        tdig = [d for d in digits if abs(d["size"] - 17.1) < 0.6 and self.st["top"] - 1 <= d["y"] <= self.st["bot"] + 1
                and d["x"] < first_event_x]
        if tdig:
            mid = (self.st["top"] + self.st["bot"]) / 2
            num = "".join(d["c"] for d in sorted([d for d in tdig if d["y"] < mid], key=lambda d: d["x"]))
            den = "".join(d["c"] for d in sorted([d for d in tdig if d["y"] >= mid], key=lambda d: d["x"]))
            if num and den:
                t = (int(num), int(den))
                if t != self.state["time"]:
                    self.state["time"] = t
                    time_changed = True
        beats, bt = self.state["time"]
        bar_len = F(beats * 4, bt)
        self.state["bar_len"] = bar_len

        # ---- multi-bar rest: thick rect + big number above the staff
        # (big bold number above the staff in a bar without notes; the thick bar itself may be
        #  drawn as a rectangle or as a filled shape depending on the program)
        if self.bar["rects"] or not heads:
            nums = [d for d in digits if d["size"] > 18 and d["y"] < self.st["top"] + 1]
            if nums and not heads:
                n = int("".join(d["c"] for d in sorted(nums, key=lambda d: d["x"])))
                return dict(multirest=n, key_changed=key_changed, time_changed=time_changed, bar_len=bar_len)

        # ---- stems & note grouping
        stems = self.bar["stems"]
        chords = []  # each: dict(x, heads=[...], stem=(x,y0,y1)|None, up=bool)
        used = set()
        for s in stems:
            sx, y0, y1 = s[0], s[1], s[2]
            members = []
            for h in heads:
                if h["c"] == "w" or id(h) in used:
                    continue
                if y0 - 0.7 * sp <= h["y"] <= y1 + 0.7 * sp:
                    if abs(sx - h["x"]) < 1.3:          # stem on the left: stem down
                        members.append((h, False))
                    elif abs(sx - (h["x"] + head_w)) < 1.6:   # stem on the right: stem up
                        members.append((h, True))
            # second-interval heads sit on the other side of the stem
            if not members:
                continue
            up = sum(1 for _, u in members if u) >= sum(1 for _, u in members if not u)
            if up:
                ext = [h for h in heads if id(h) not in used and h not in [m[0] for m in members]
                       and abs(h["x"] - sx) < 1.3 and y0 - 0.7 * sp <= h["y"] <= y1 + 0.7 * sp]
            else:
                ext = [h for h in heads if id(h) not in used and h not in [m[0] for m in members]
                       and abs(h["x"] + head_w - sx) < 1.6 and y0 - 0.7 * sp <= h["y"] <= y1 + 0.7 * sp]
            hs = [m[0] for m in members] + ext
            for h in hs:
                used.add(id(h))
            chords.append(dict(x=min(h["x"] for h in hs), heads=hs, stem=s, up=up))
        for h in heads:  # stemless (whole notes) or unmatched
            if id(h) in used:
                continue
            # whole notes a second apart are printed side by side: still one chord
            near = [c for c in chords if c["stem"] is None and abs(c["x"] - h["x"]) < max(head_w, 1.15 * h["w"])
                    and min(abs(o["y"] - h["y"]) for o in c["heads"]) <= 6 * sp]
            if near:
                near[0]["heads"].append(h)
            else:
                chords.append(dict(x=h["x"], heads=[h], stem=None, up=True))
            used.add(id(h))

        # ---- base durations
        events = []
        for c in chords:
            kind = NOTEHEADS[c["heads"][0]["c"]]
            if kind == "whole":
                d = F(4)
            elif kind == "breve":
                d = F(8)
            elif kind == "half":
                d = F(2)
            else:
                n = 0
                if c["stem"]:
                    sx, y0, y1 = c["stem"][:3]
                    levels = []   # beams touching this stem; a beam drawn in pieces counts once
                    c["beam_ids"] = set()
                    for b in self.bar["beams"]:
                        if b[0] - 0.8 <= sx <= b[2] + 0.8:
                            yb = b[1] + (b[3] - b[1]) * ((sx - b[0]) / (b[2] - b[0]) if b[2] > b[0] else 0)
                            if y0 - 1.2 <= yb <= y1 + 1.2:
                                c["beam_ids"].add(id(b))
                                if all(abs(yb - l) > 0.6 * b[4] + 0.3 for l in levels):
                                    levels.append(yb)
                    n = len(levels)
                    if n == 0:
                        tip_y = y0 if c["up"] else y1
                        for f in flags:
                            if abs(f["x"] - sx) < 2.5 and abs(f["y"] - tip_y) < 4.5 * sp:
                                n = max(n, FLAGS[f["c"]])
                d = F(1) / (2 ** n)
            c["base"] = d
            c["kind"] = "note"
            events.append(c)
        for r in rests:
            events.append(dict(x=r["x"], kind="rest", base=RESTS[r["c"]], glyph=r, y=r["y"]))
        events.sort(key=lambda e: e["x"])

        # ---- dots. Staccato dots sit centred over/under a notehead (+1.9 pt);
        # rhythm dots sit to the right of the note (about +13 pt from its left edge).
        def articulation(d):
            return any(1.0 <= d["x"] - h["x"] <= 2.8 and abs(d["y"] - h["y"]) >= 0.8 * sp for h in heads)
        rdots = [d for d in dots if not articulation(d)]
        for e in events:
            n = 0
            if e["kind"] == "note":
                hx = max(h["x"] for h in e["heads"])
                # in a chord every notehead has its own dot: count dots per notehead row
                for y in [h["y"] for h in e["heads"]]:
                    k = 0
                    for d in sorted(rdots, key=lambda d: d["x"]):
                        dx = d["x"] - hx
                        if 1.6 * sp <= dx <= 3.8 * sp + k * 0.9 * sp and -0.8 * sp <= d["y"] - y <= 0.45 * sp:
                            k += 1
                    n = max(n, k)
            else:
                rx, rw = e["x"], e["glyph"]["w"]
                for d in sorted(rdots, key=lambda d: d["x"]):
                    if rx + 0.5 * rw <= d["x"] <= rx + rw + 1.8 * sp + n * 0.9 * sp and abs(d["y"] - e["y"]) <= 2.2 * sp:
                        n += 1
            e["dots"] = min(n, 2)
            e["dur0"] = e["base"] * (F(2) - F(1, 2 ** e["dots"]))
            e["dur"] = e["dur0"]

        tup_digits = [d for d in gs if d["c"].isdigit() and d["size"] < 12]
        # ---- pitches
        clef_bottom = 30 if self.state["clef"] == "G" else 18   # diatonic index of the bottom line (E4 / G2)
        carry = {}
        for e in events:
            if e["kind"] != "note":
                continue
            notes = []
            for h in sorted(e["heads"], key=lambda h: -h["y"]):
                dn = clef_bottom + self.pos(h["y"])
                step, octv = STEPS[dn % 7], dn // 7
                a = attached.get(id(h))
                explicit = a is not None
                if a is not None:
                    alter = ACCIDENTALS[a["c"]]
                    carry[dn] = alter
                elif dn in carry:
                    alter = carry[dn]
                else:
                    alter = key_alter(self.state["key"], step)
                notes.append(dict(step=step, alter=alter, octave=octv, x=h["x"], y=h["y"], dn=dn, explicit=explicit))
            e["notes"] = notes

        # ---- whole-bar rest
        if not events or (whole_rest and all(e["kind"] == "rest" for e in events)):
            events = [dict(kind="rest", dur=bar_len, base=bar_len, dots=0, x=self.bar["x0"], measure=True)]
            return dict(events=events, total=bar_len, bar_len=bar_len, key_changed=key_changed, time_changed=time_changed)

        # ---- try the bar as one voice; if it doesn't add up and there are two voices
        # (stems up and down), take the upper voice, then the lower one
        mid = (self.st["top"] + self.st["bot"]) / 2
        options = [events]
        ups = [e for e in events if e["kind"] == "note" and e["stem"] and e["up"]]
        downs = [e for e in events if e["kind"] == "note" and e["stem"] and not e["up"]]
        bare = [e for e in events if e["kind"] == "note" and not e["stem"]]          # whole notes
        hi_rests = [e for e in events if e["kind"] == "rest" and e["y"] < mid + 0.6 * sp]
        lo_rests = [e for e in events if e["kind"] == "rest" and e["y"] > mid - 0.6 * sp]
        if (ups and downs) or ((ups or downs) and bare):
            by_x = lambda evs: sorted(evs, key=lambda e: e["x"])
            up_opts = [by_x(ups + hi_rests), by_x(ups + bare + hi_rests)]
            down_opts = [by_x(downs + lo_rests), by_x(downs + bare + lo_rests), by_x(bare + lo_rests)]
            # the lower line takes the lower voice first; the upper line the upper voice
            voice_opts = down_opts + up_opts if self.prefer == "down" else up_opts + down_opts
            # a single melody whose stems point both ways adds up as it is: only split voices when it doesn't
            options = [events] + voice_opts
            options = [o for o in options if o]
        # two-note tremolo (e.g. A–B♭ "shake"): strokes float between two stems without touching them;
        # the pair together lasts as long as one of the notes
        stem_events = sorted([e for e in events if e["kind"] == "note" and e["stem"]], key=lambda e: e["stem"][0])
        for e1, e2 in zip(stem_events, stem_events[1:]):
            x1s, x2s = e1["stem"][0], e2["stem"][0]
            floating = [b for b in self.bar["beams"] if x1s + 0.8 < b[0] and b[2] < x2s - 0.8 and b[2] - b[0] < x2s - x1s]
            if floating and e1["base"] == e2["base"] and not e1.get("beam_ids") and not e2.get("beam_ids"):
                e1["dur0"] = e1["dur0"] / 2
                e2["dur0"] = e2["dur0"] / 2
                e1["base"] = e1["base"] / 2
                e2["base"] = e2["base"] / 2
        chosen = None
        for evs in options:
            total = self.apply_tuplets(evs, tup_digits)
            if whole_rest and total < bar_len:
                evs = evs + [dict(kind="rest", dur=bar_len - total, base=bar_len - total, dots=0, x=self.bar["x0"])]
                total = bar_len
            if total == bar_len:
                chosen = (evs, total)
                break
        if chosen is None:
            evs = options[0]
            chosen = (evs, self.apply_tuplets(evs, tup_digits))
        events, total = chosen
        return dict(events=events, total=total, bar_len=bar_len, key_changed=key_changed, time_changed=time_changed)

    def apply_tuplets(self, events, digits):
        """Small numbers (3, 5, 6, 7…) over or under a group squeeze its notes. Returns the bar total."""
        for e in events:
            e["dur"] = e["dur0"]
            e.pop("tuplet", None)
        plain = sum((e["dur"] for e in events), F(0))
        if plain == self.state["bar_len"]:
            return plain  # already adds up: any nearby number isn't a tuplet of this bar
        sp = self.sp
        for d in sorted(digits, key=lambda d: d["x"]):
            n = int(d["c"])
            if n < 2:
                continue
            normal = 2 if n == 3 else 4 if n in (5, 6, 7) else 8 if n in (9, 10, 11, 12, 13, 14, 15) else 2
            cand = [e for e in events if not e.get("tuplet")]
            if not cand:
                continue
            # the written value of the notes under the number decides the group size
            near = min(cand, key=lambda e: abs(e["x"] + 2 - d["x"]))
            ny = [h["y"] for h in near["heads"]] if near["kind"] == "note" else [near["y"]]
            if abs(near["x"] - d["x"]) > 40 or min(abs(d["y"] - y) for y in ny) > 9 * sp:
                continue
            unit = near["base"]
            best = None
            for i in range(len(cand)):
                tot, j = F(0), i
                while j < len(cand) and tot < n * unit:
                    tot += cand[j]["dur0"]
                    j += 1
                if tot == n * unit:
                    run = cand[i:j]
                    if near not in run and not (run[0]["x"] - 6 <= d["x"] <= run[-1]["x"] + 10):
                        continue
                    cx = (run[0]["x"] + run[-1]["x"]) / 2
                    dist = abs(cx - d["x"]) + (0 if near in run else 20)
                    if best is None or dist < best[0]:
                        best = (dist, run)
            if best:
                for e in best[1]:
                    e["tuplet"] = (n, normal)
                    e["dur"] = e["dur0"] * normal / n
        return sum((e["dur"] for e in events), F(0))


def key_alter(key, step):
    sharps, flats = "FCGDAEB", "BEADGCF"
    if key > 0 and step in sharps[:key]:
        return 1
    if key < 0 and step in flats[:-key]:
        return -1
    return 0


# ------------------------------------------------------------------ ties
def link_ties(parsed_staff):
    """parsed_staff: list of (bar, result). Marks note['tie_start'] / ['tie_stop'].

    A tie is a curve that starts just right of a chord and ends just before the next chord,
    joining notes on the same line/space. Each curve belongs to the chord note nearest to it
    vertically. A curve to a note with its own, different accidental is a slur, not a tie.
    """
    flat = []
    for bar, res in parsed_staff:
        for e in res.get("events", []):
            flat.append((bar, e))
    for i, (bar, e) in enumerate(flat):
        if e["kind"] != "note":
            continue
        sp = bar["staff"]["sp"]
        # measure from the whole printed chord (the lower line may keep only one of its notes)
        xs = [h["x"] for h in e.get("heads", [])] or [n["x"] for n in e["notes"]]
        left, right = min(xs), max(xs) + 1.33 * sp
        nxt = next((f for f in flat[i + 1:] if f[1]["kind"] == "note" or f[1].get("measure")), None)
        if not nxt or nxt[1]["kind"] != "note":
            continue
        nb, ne = nxt
        next_left = min([h["x"] for h in ne.get("heads", [])] or [m["x"] for m in ne["notes"]])
        for c in bar["curves"]:
            x0, y0, x1, y1 = c
            if not (left - 1 <= x0 <= right + 5 and x1 - x0 > 3):
                continue
            cy = (y0 + y1) / 2
            n = min(e["notes"], key=lambda n: abs(n["y"] - cy))
            if abs(n["y"] - cy) > 2.2 * sp or n.get("tie_start"):
                continue
            same = [m for m in ne["notes"] if m["dn"] == n["dn"]]
            if not same:
                continue
            m = same[0]
            if m.get("explicit") and m["alter"] != n["alter"]:
                continue  # different printed accidental: a slur
            ends_at_next = nb["page"] == bar["page"] and nb["staff"] is bar["staff"] and abs(x1 - next_left) < 7
            # a tie at the end of a line stops at the last barline and continues on the next line
            runs_off = bar.get("last") and x1 >= bar["x1"] - 8 and (nb["staff"] is not bar["staff"])
            if ends_at_next or runs_off:
                n["tie_start"] = True
                m["tie_stop"] = True
                m["alter"] = n["alter"]   # the tie carries the accidental over the barline


# ------------------------------------------------------------------ MusicXML
def mark_beams(events):
    """Notes whose stems share a beam in the PDF are grouped: begin / continue / end."""
    notes = [e for e in events if e["kind"] == "note"]
    for e in notes:
        e.pop("beam", None)
    i = 0
    while i < len(notes):
        j = i
        while j + 1 < len(notes) and notes[j].get("beam_ids") and notes[j]["beam_ids"] & notes[j + 1].get("beam_ids", set()):
            j += 1
        if j > i:
            notes[i]["beam"] = "begin"
            for k in range(i + 1, j):
                notes[k]["beam"] = "continue"
            notes[j]["beam"] = "end"
        i = j + 1


def note_type(base):
    return TYPE_OF.get(base, "quarter")


def build_part_xml(bars, pid):
    out = []
    num = 0
    for k, b in enumerate(bars):
        res = b["res"]
        reps = res.get("multirest", 1) if "multirest" in res else 1
        for r in range(reps):
            num += 1
            attrs = ""
            if k == 0 and r == 0:
                attrs = (f"<attributes><divisions>{DIV}</divisions><key><fifths>{b['key']}</fifths></key>"
                         f"<time><beats>{b['time'][0]}</beats><beat-type>{b['time'][1]}</beat-type></time>"
                         f"<clef><sign>{'G' if b['clef'] == 'G' else 'F'}</sign><line>{2 if b['clef'] == 'G' else 4}</line></clef></attributes>")
            elif r == 0 and (res.get("key_changed") or res.get("time_changed")):
                attrs = "<attributes>"
                if res.get("key_changed"):
                    attrs += f"<key><fifths>{b['key']}</fifths></key>"
                if res.get("time_changed"):
                    attrs += f"<time><beats>{b['time'][0]}</beats><beat-type>{b['time'][1]}</beat-type></time>"
                attrs += "</attributes>"
            body = ""
            if k == 0 and r == 0 and b.get("tempo"):
                body += (f'<direction placement="above"><direction-type><metronome><beat-unit>quarter</beat-unit>'
                         f'<per-minute>{b["tempo"]}</per-minute></metronome></direction-type><sound tempo="{b["tempo"]}"/></direction>')
            bar_len = res["bar_len"]
            if "multirest" in res:
                body += f'<note><rest measure="yes"/><duration>{int(bar_len * DIV)}</duration><voice>1</voice></note>'
            else:
                mark_beams(res["events"])
                for e in res["events"]:
                    dur = int(round(e["dur"] * DIV))
                    if dur <= 0:
                        continue
                    if e["kind"] == "rest":
                        measure = ' measure="yes"' if e.get("measure") else ""
                        typ = "" if e.get("measure") else f"<type>{note_type(e['base'])}</type>" + "<dot/>" * e["dots"]
                        tm = (f"<time-modification><actual-notes>{e['tuplet'][0]}</actual-notes><normal-notes>{e['tuplet'][1]}</normal-notes></time-modification>"
                              if e.get("tuplet") else "")
                        body += f"<note><rest{measure}/><duration>{dur}</duration><voice>1</voice>{typ}{tm}</note>"
                        continue
                    for i, n in enumerate(sorted(e["notes"], key=lambda n: n["dn"])):
                        alter = f"<alter>{n['alter']}</alter>" if n["alter"] else ""
                        tie = ("<tie type=\"stop\"/>" if n.get("tie_stop") else "") + ("<tie type=\"start\"/>" if n.get("tie_start") else "")
                        tied = ("<tied type=\"stop\"/>" if n.get("tie_stop") else "") + ("<tied type=\"start\"/>" if n.get("tie_start") else "")
                        tm = (f"<time-modification><actual-notes>{e['tuplet'][0]}</actual-notes><normal-notes>{e['tuplet'][1]}</normal-notes></time-modification>"
                              if e.get("tuplet") else "")
                        beam = f'<beam number="1">{e["beam"]}</beam>' if e.get("beam") and not i else ""
                        body += (f"<note>{'<chord/>' if i else ''}<pitch><step>{n['step']}</step>{alter}<octave>{n['octave']}</octave></pitch>"
                                 f"<duration>{dur}</duration>{tie}<voice>1</voice><type>{note_type(e['base'])}</type>{'<dot/>' * e['dots']}"
                                 f"{tm}<stem>{'up' if e.get('up') else 'down'}</stem>{beam}{f'<notations>{tied}</notations>' if tied else ''}</note>")
            out.append(f'<measure number="{num}">{attrs}{body}</measure>')
    return "\n".join(out)


def convert(pdf_path, out_path):
    rd = Reader(pdf_path)
    systems = rd.read()
    if not systems:
        return None
    title, sections = find_sections(rd.doc)
    # group systems by section (a section starts on a page that repeats the title)
    by_section = []
    for system in systems:
        page = system[0][0]["page"] if system and system[0] else 0
        sec = max(i for i, s in enumerate(sections) if s["page"] <= page)
        while len(by_section) <= sec:
            by_section.append([])
        by_section[sec].append(system)

    part_xml, part_list, summary = [], [], []
    debug_locs = []
    for si, sys_list in enumerate(by_section):
        if not sys_list:
            continue
        label = sections[si]["label"] or (f"Part {si + 1}" if len(sections) > 1 else "Cornet")
        n_parts = max(len(s) for s in sys_list)
        parts = [[] for _ in range(n_parts)]
        parsed = [[] for _ in range(n_parts)]
        states = [dict(key=0, time=(4, 4), clef="G") for _ in range(n_parts)]
        for system in sys_list:
            for p in range(n_parts):
                staff_bars = system[p] if len(system) > p else system[0]   # single-staff systems feed every line
                for bar in staff_bars:
                    res = BarParser(bar, states[p], rd.warnings, prefer="down" if p == 1 else "up").parse()
                    if p == 1 and n_parts > 1:
                        # the lower line plays the lowest note of divisi chords
                        for e in res.get("events", []):
                            if e["kind"] == "note" and len(e["notes"]) > 1:
                                e["notes"] = [min(e["notes"], key=lambda n: n["dn"])]
                    parsed[p].append((bar, res))
                    parts[p].append(dict(res=res, key=states[p]["key"], time=states[p]["time"], clef=states[p]["clef"],
                                         tempo=rd.tempo, loc=(bar["page"], bar["x0"], bar["x1"], bar["staff"]["top"], bar["staff"]["bot"])))
        for p in range(n_parts):
            link_ties(parsed[p])
            bars, bad = 0, []
            for b in parts[p]:
                if "multirest" in b["res"]:
                    bars += b["res"]["multirest"]
                    continue
                bars += 1
                if b["res"]["total"] != b["res"]["bar_len"] and bars > 1:
                    bad.append(bars)
            name = label if n_parts == 1 else f"{label} · {['upper line', 'lower line', 'line 3', 'line 4'][p]}"
            pid = f"P{len(part_list) + 1}"
            part_list.append(f'<score-part id="{pid}"><part-name>{escape(name)}</part-name></score-part>')
            part_xml.append(f'<part id="{pid}">' + build_part_xml(parts[p], p) + "</part>")
            summary.append(dict(name=name, bars=bars, bad_bars=len(bad), bad=bad[:50]))
            num = 0
            for b in parts[p]:
                for _ in range(b["res"].get("multirest", 1)):
                    num += 1
                    debug_locs.append(dict(part=len(part_list) - 1, n=num, loc=b["loc"]))
    if os.environ.get("VEC_DEBUG"):
        with open(os.environ["VEC_DEBUG"], "w") as f:
            json.dump(debug_locs, f)
    xml = ['<?xml version="1.0" encoding="UTF-8"?>', '<score-partwise version="3.1">']
    if title:
        xml.append(f"<work><work-title>{escape(title)}</work-title></work>")
    xml.append("<part-list>" + "".join(part_list) + "</part-list>")
    xml.extend(part_xml)
    xml.append("</score-partwise>")
    with open(out_path, "w", encoding="utf-8") as f:
        f.write("\n".join(xml))
    return dict(parts=summary, tempo=rd.tempo, title=title, pages=len(rd.doc))


def header_line(pg):
    """Instrument label at the top left of a page, e.g. 'B♭ Solo Cornet 1-2'."""
    spans = sorted([t for t in pg.texts if t[2] < 95 and t[1] < 260], key=lambda t: (round(t[2]), t[1]))
    if not spans:
        return None
    y = spans[0][2]
    parts = []
    for t in sorted([t for t in spans if abs(t[2] - y) < 3], key=lambda t: t[1]):
        txt = t[0]
        if "Text" in t[4]:
            txt = txt.replace("b", "♭").replace("#", "♯")
        parts.append(txt)
    label = re.sub(r"\s+", " ", "".join(parts)).strip()
    return label or None


def find_sections(doc):
    """Title of the piece, and the pages where a new part starts (the title is repeated there)."""
    pg0 = Page(doc[0])
    cands = [t for t in pg0.texts if len(t[0].strip()) > 2 and t[2] < 120]
    title = max(cands, key=lambda t: t[3]) if cands else None
    sections = [dict(page=0, label=header_line(pg0))]
    if title:
        for i in range(1, len(doc)):
            pg = Page(doc[i])
            if any(t[0].strip() == title[0].strip() and t[3] >= title[3] * 0.9 for t in pg.texts):
                sections.append(dict(page=i, label=header_line(pg)))
    return (title[0].strip() if title else None), sections


def escape(s):
    return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def has_music_glyphs(pdf_path):
    doc = pymupdf.open(pdf_path)
    n = 0
    for page in list(doc)[:2]:
        for b in page.get_text("rawdict")["blocks"]:
            for line in b.get("lines", []):
                for s in line["spans"]:
                    if s["font"].startswith(MUSIC_FONTS):
                        n += sum(1 for c in s["chars"] if c["c"] in NOTEHEADS)
    return n >= 10


if __name__ == "__main__":
    src, dst = sys.argv[1], sys.argv[2]
    if not has_music_glyphs(src):
        print(json.dumps({"error": "no music glyphs"}))
        sys.exit(2)
    info = convert(src, dst)
    if not info:
        print(json.dumps({"error": "no staves found"}))
        sys.exit(2)
    print(json.dumps(info))
