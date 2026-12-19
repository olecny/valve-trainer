#!/usr/bin/env python3
"""Build an encrypted band pack that the web app unlocks with the band code.

usage:
  make_pack.py --pack bipolarity --title "Bipolarity" --version 1 --code-file band-code.txt \
               --out ../packs  score1.musicxml [score2.musicxml ...]

Every <part> of every MusicXML file becomes one practice score. The pack is
gzip(JSON) encrypted with AES-256-GCM; the key comes from PBKDF2-SHA256
(310 000 rounds) over the band code (trimmed, lower-case).

File layout: b"VTP1" + salt(16) + iv(12) + ciphertext+tag.
packs/index.json lists only public metadata (name, file, version) — never notes.
The band code itself must never be committed.
"""
import argparse
import copy
import gzip
import json
import os
import re
import sys
import xml.etree.ElementTree as ET

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC

ITER = 310_000


def split_parts(path):
    tree = ET.parse(path)
    root = tree.getroot()
    title = (root.findtext("work/work-title") or root.findtext("movement-title") or "").strip()
    parts = []
    for sp in root.findall("part-list/score-part"):
        pid = sp.get("id")
        name = (sp.findtext("part-name") or pid).strip()
        r2 = copy.deepcopy(root)
        pl = r2.find("part-list")
        for x in list(pl):
            if x.tag != "score-part" or x.get("id") != pid:
                pl.remove(x)
        for p in r2.findall("part"):
            if p.get("id") != pid:
                r2.remove(p)
        xml = '<?xml version="1.0" encoding="UTF-8"?>\n' + ET.tostring(r2, encoding="unicode")
        parts.append(dict(name=name, xml=xml))
    return title, parts


def slugify(s):
    s = s.replace("♭", "b").replace("♯", "#")
    return re.sub(r"[^a-z0-9]+", "-", s.lower()).strip("-")


def encrypt(plain: bytes, code: str) -> bytes:
    salt, iv = os.urandom(16), os.urandom(12)
    kdf = PBKDF2HMAC(algorithm=hashes.SHA256(), length=32, salt=salt, iterations=ITER)
    key = kdf.derive(code.strip().lower().encode())
    return b"VTP1" + salt + iv + AESGCM(key).encrypt(iv, plain, None)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--pack", required=True)
    ap.add_argument("--title", required=True)
    ap.add_argument("--version", type=int, required=True)
    ap.add_argument("--code-file", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--bpm", type=int, default=None)
    ap.add_argument("files", nargs="+")
    a = ap.parse_args()
    code = open(a.code_file).read().strip()
    scores = []
    for f in a.files:
        _, parts = split_parts(f)
        for p in parts:
            scores.append(dict(slug=slugify(p["name"]), title=a.title, part=p["name"], xml=p["xml"], bpm=a.bpm))
    payload = dict(v=1, pack=a.pack, title=a.title, version=a.version, parts=scores)
    blob = encrypt(gzip.compress(json.dumps(payload, ensure_ascii=False).encode()), code)
    os.makedirs(a.out, exist_ok=True)
    fn = f"{a.pack}.enc"
    with open(os.path.join(a.out, fn), "wb") as f:
        f.write(blob)
    idx_path = os.path.join(a.out, "index.json")
    idx = json.load(open(idx_path)) if os.path.exists(idx_path) else {"packs": []}
    idx["packs"] = [p for p in idx["packs"] if p["pack"] != a.pack] + [
        dict(pack=a.pack, title=a.title, file=fn, version=a.version, parts=len(scores))]
    json.dump(idx, open(idx_path, "w"), indent=1)
    print(f"wrote {fn}: {len(scores)} parts, {len(blob)//1024} KB, version {a.version}")
    for s in scores:
        print("  ", s["part"])


if __name__ == "__main__":
    sys.exit(main())
