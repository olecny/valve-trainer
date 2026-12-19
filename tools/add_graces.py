#!/usr/bin/env python3
"""Insert grace notes into a MusicXML file (for hand-checked band parts).

usage: add_graces.py graces.json in.musicxml out.musicxml

graces.json: a list of
  {"part": "P1", "bar": 218, "onsets": [1], "notes": ["Ab4", "Bb4", "C5"], "slash": false}
- onsets: which notes of the bar get the graces, counted from 0 over real notes
  (rests, chord members and existing graces are not counted)
- notes: written pitches, played in this order just before the main note
- slash: true for an acciaccatura (one crossed small note), false for a run
"""
import json
import re
import sys
import xml.etree.ElementTree as ET

TYPE_RUN = "32nd"


def pitch_el(name):
    m = re.fullmatch(r"([A-G])(bb|b|##|#|n)?(\d)", name)
    if not m:
        raise SystemExit(f"bad pitch {name}")
    step, acc, octv = m.groups()
    p = ET.Element("pitch")
    ET.SubElement(p, "step").text = step
    alter = {"b": -1, "bb": -2, "#": 1, "##": 2}.get(acc or "")
    if alter:
        ET.SubElement(p, "alter").text = str(alter)
    ET.SubElement(p, "octave").text = octv
    return p


def grace_note(name, main, slash, beam):
    n = ET.Element("note")
    g = ET.SubElement(n, "grace")
    if slash:
        g.set("slash", "yes")
    n.append(pitch_el(name))
    for tag in ("voice",):
        v = main.find(tag)
        if v is not None:
            ET.SubElement(n, tag).text = v.text
    ET.SubElement(n, "type").text = "eighth" if slash else TYPE_RUN
    ET.SubElement(n, "stem").text = "up"
    st = main.find("staff")
    if st is not None:
        ET.SubElement(n, "staff").text = st.text
    if beam:
        for lvl in (1, 2, 3):
            ET.SubElement(n, "beam", number=str(lvl)).text = beam
    return n


def main():
    spec = json.load(open(sys.argv[1]))
    tree = ET.parse(sys.argv[2])
    root = tree.getroot()
    done = 0
    for s in spec:
        part = root.find(f"part[@id='{s['part']}']")
        meas = next(m for m in part.findall("measure") if m.get("number") == str(s["bar"]))
        kids = list(meas)
        mains = [k for k in kids if k.tag == "note" and k.find("rest") is None
                 and k.find("chord") is None and k.find("grace") is None]
        for i in sorted(s["onsets"], reverse=True):
            target = mains[i]
            pos = list(meas).index(target)
            names = s["notes"]
            for j, name in enumerate(reversed(names)):
                k = len(names) - 1 - j
                beam = None
                if len(names) > 1:
                    beam = "begin" if k == 0 else "end" if k == len(names) - 1 else "continue"
                meas.insert(pos, grace_note(name, target, s.get("slash", False), beam))
            done += 1
    tree.write(sys.argv[3], encoding="UTF-8", xml_declaration=True)
    print(f"added graces before {done} notes")


if __name__ == "__main__":
    main()
