#!/usr/bin/env python3
"""Replace the notes of selected bars in a MusicXML file with hand-checked corrections.

usage: apply_corrections.py corrections.json in.musicxml out.musicxml

corrections.json: { "<part index>": { "<bar number>": "<tokens>", ... }, ... }
Tokens, separated by spaces:
  C5/q      note (letter, optional # b n, octave) / value: w h q 8 16 32, add "." for dotted
  r/8       rest           A5+D6/h   chord        Bb4/8~   tied to the next note
  G4/16*5:4 tuplet (5 in the time of 4)
Each corrected bar must add up to its time signature (checked). Short notes are beamed per beat.
"""
import json
import re
import sys
import xml.etree.ElementTree as ET
from fractions import Fraction as F

VAL = {"w": F(4), "h": F(2), "q": F(1), "8": F(1, 2), "16": F(1, 4), "32": F(1, 8)}
TYPE = {"w": "whole", "h": "half", "q": "quarter", "8": "eighth", "16": "16th", "32": "32nd"}
STEP = {"C": 0, "D": 2, "E": 4, "F": 5, "G": 7, "A": 9, "B": 11}
TOK = re.compile(r"^(r|[A-G][#bn]?\d(?:\+[A-G][#bn]?\d)*)/(w|h|q|8|16|32)(\.*)(?:\*(\d+):(\d+))?(~?)$")


def pitch(p):
    m = re.match(r"([A-G])([#bn]?)(\d)", p)
    alter = {"#": 1, "b": -1, "n": 0, "": None}[m.group(2)]
    return m.group(1), alter, int(m.group(3))


def key_alter(fifths, step):
    sharps, flats = "FCGDAEB", "BEADGCF"
    if fifths > 0 and step in sharps[:fifths]:
        return 1
    if fifths < 0 and step in flats[:-fifths]:
        return -1
    return 0


def build(tokens, div, fifths, beat_q, tie_in):
    notes, total, pos = [], F(0), F(0)
    prev_tie = dict(tie_in)                       # pitch -> True if the previous note tied into it
    carry = {}
    items = []
    for t in tokens.split():
        m = TOK.match(t)
        if not m:
            raise SystemExit(f"bad token: {t}")
        what, v, dots, act, nor, tie = m.groups()
        d = VAL[v] * (F(2) - F(1, 2 ** len(dots)))
        if act:
            d = d * int(nor) / int(act)
        items.append((what, v, len(dots), (int(act), int(nor)) if act else None, bool(tie), d, pos))
        pos += d
        total += d
    # beams: consecutive short notes inside the same beat
    beams = [None] * len(items)
    i = 0
    while i < len(items):
        j = i
        def beamable(k):
            return items[k][0] != "r" and VAL[items[k][1]] <= F(1, 2)
        if beamable(i):
            beat = int(items[i][6] / beat_q)
            while j + 1 < len(items) and beamable(j + 1) and int(items[j + 1][6] / beat_q) == beat:
                j += 1
            if j > i:
                beams[i] = "begin"
                for k in range(i + 1, j):
                    beams[k] = "continue"
                beams[j] = "end"
        i = j + 1
    out_tie = {}
    for idx, (what, v, dots, tup, tie, d, _) in enumerate(items):
        dur = int(d * div)
        tm = f"<time-modification><actual-notes>{tup[0]}</actual-notes><normal-notes>{tup[1]}</normal-notes></time-modification>" if tup else ""
        typ = f"<type>{TYPE[v]}</type>" + "<dot/>" * dots
        if what == "r":
            notes.append(f"<note><rest/><duration>{dur}</duration><voice>1</voice>{typ}{tm}</note>")
            prev_tie = {}
            continue
        ps = what.split("+")
        now_tie = {}
        for k, p in enumerate(sorted(ps, key=lambda p: (int(p[-1]), STEP[p[0]]))):
            step, alter, octv = pitch(p)
            key = (step, octv)
            if alter is None:
                alter = carry.get(key, key_alter(fifths, step))
            else:
                carry[key] = alter
            stop = prev_tie.get(key, False)
            ties = ('<tie type="stop"/>' if stop else "") + ('<tie type="start"/>' if tie else "")
            tied = ('<tied type="stop"/>' if stop else "") + ('<tied type="start"/>' if tie else "")
            beam = f'<beam number="1">{beams[idx]}</beam>' if beams[idx] and k == 0 else ""
            notes.append(f"<note>{'<chord/>' if k else ''}<pitch><step>{step}</step>{f'<alter>{alter}</alter>' if alter else ''}"
                         f"<octave>{octv}</octave></pitch><duration>{dur}</duration>{ties}<voice>1</voice>{typ}{tm}{beam}"
                         f"{f'<notations>{tied}</notations>' if tied else ''}</note>")
            if tie:
                now_tie[key] = True
        prev_tie = now_tie
        out_tie = now_tie
    return notes, total, out_tie


def main():
    corr = json.load(open(sys.argv[1]))
    tree = ET.parse(sys.argv[2])
    root = tree.getroot()
    parts = root.findall("part")
    for pidx, bars in corr.items():
        part = parts[int(pidx)]
        div, fifths, beats, bt = 1, 0, 4, 4
        tie_in = {}
        for m in part.findall("measure"):
            a = m.find("attributes")
            if a is not None:
                if a.find("divisions") is not None:
                    div = int(a.find("divisions").text)
                if a.find("key/fifths") is not None:
                    fifths = int(a.find("key/fifths").text)
                if a.find("time") is not None:
                    beats, bt = int(a.find("time/beats").text), int(a.find("time/beat-type").text)
            num = m.get("number")
            if num in bars:
                beat_q = F(3, 2) if bt == 8 and beats % 3 == 0 else F(4, bt)
                notes, total, tie_out = build(bars[num], div, fifths, beat_q, tie_in)
                want = F(beats * 4, bt)
                if total != want:
                    raise SystemExit(f"part {pidx} bar {num}: corrected bar has {total} quarters, needs {want}")
                for el in list(m):
                    if el.tag in ("note", "backup", "forward"):
                        m.remove(el)
                right = [el for el in m if el.tag == "barline" and el.get("location") == "right"]
                for x in notes:
                    el = ET.fromstring(x)
                    if right:
                        m.insert(list(m).index(right[0]), el)
                    else:
                        m.append(el)
                tie_in = tie_out
                print(f"part {pidx} bar {num}: corrected")
            else:
                # ties from an uncorrected bar into a corrected one
                tie_in = {}
                last = [n for n in m.findall("note") if n.find("pitch") is not None]
                if last:
                    end = [n for n in m.findall("note") if n.find("pitch") is not None]
                    # every chord note of the last onset that starts a tie
                    for n in end[::-1]:
                        if n.find('tie[@type="start"]') is not None:
                            p = n.find("pitch")
                            tie_in[(p.find("step").text, int(p.find("octave").text))] = True
                        if n.find("chord") is None:
                            break
    tree.write(sys.argv[3], encoding="unicode", xml_declaration=True)


if __name__ == "__main__":
    main()
