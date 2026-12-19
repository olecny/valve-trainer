# Valve trainer

Practise cornet / trumpet **fingerings** along with your own sheet music: the notes move past, you press the valves, and every note turns green (right) or red (wrong). Works on phones, tablets and laptops, also offline once opened.

**Open it:** https://olecny.github.io/valve-trainer/

## For band members

1. Open the link (on a phone: *Share → Add to Home Screen*, then it works like an app and offline).
2. **Band music:** type the band code (ask in the band chat) and press *Unlock*. The checked parts for our pieces appear under *Your music*. New music appears by itself later.
3. Pick your part. Cornet parts that split into two staves have an **upper line** and a **lower line**: pick the one you play.
4. Press **Start**. Valves: the three round buttons (phone/tablet) or **J K L** on a keyboard. No air key: only the fingering counts.

### Practising
- **Play along**: the music moves at your tempo; each note is judged in a timing window (green = right, orange = early/late, red = wrong).
- **Wait for me**: the music stops at every note until you finger it right. Great for learning a new passage.
- **Listen**: plays the melody.
- **Tempo** with −1/+1 (or type it). **Options ▾ → Bars … to … + Loop** to drill a passage; the app remembers the last tempo you used for every passage.
- After a run, **Practise weak bars** loops exactly the bars you missed, a bit slower.
- **Hear my fingering** plays the note your valves would give, so a wrong fingering sounds wrong. *Melody guide* plays the right notes.
- Alternate fingerings (3 for 1-2, 1-3 for D/G…) count as right. Settings (⚙) can turn that off, change keys, timing window, count-in, sound and audio delay (Bluetooth headphones: about 150–250 ms).

### Your own music
*Add your own music* takes MuseScore (.mscz), MusicXML (.musicxml/.mxl) and **PDFs exported from notation software**. PDFs from Sibelius (like most publisher parts, e.g. BVT) are read exactly; Finale PDFs should work too. PDFs from MuseScore 4 or Dorico, scans and photos can't be read yet: for MuseScore, upload the .mscz file instead.

If a bar looks wrong, **✎ Edit notes** lets you fix it (bars that don't add up are marked with a red dashed box).

Everything is stored only on your own device.

---

## Technical notes (for maintaining it)

Static site (GitHub Pages) + an optional local server for the Mac.

| Part | File |
|---|---|
| App | `index.html`, `css/style.css`, `js/app.js` (practice, scoring, UI), `js/audio.js`, `js/fingering.js` |
| Import | `js/importer.js` (MuseScore → MusicXML, parts, transposition, repair), `js/vecread.js` (PDF reader in the browser, pdf.js) |
| Editor | `js/editor.js` |
| Library | `js/library.js` (IndexedDB) |
| Band music | `js/band.js` (unlock), `tools/make_pack.py` (build), `packs/*.enc` (encrypted) |
| Offline | `sw.js`, `manifest.webmanifest`, `icons/` |
| Mac only | `server.py` + `start.command` (localhost:8650; PDF reading in Python + Audiveris fallback for scans), `tools/vecread.py` (reference PDF reader, PyMuPDF in `tools/venv`) |

**PDF reading.** PDFs from notation software contain every notehead, rest, accidental and dot as a font glyph (Sibelius *Opus*, Finale *Maestro*-style fonts) and staff lines, barlines, stems and beams as vector lines. `vecread.py` / `vecread.js` rebuild the music from that geometry (tested on Sibelius/Opus PDFs; SMuFL fonts such as Bravura/Leland used by MuseScore 4 and Dorico are not mapped yet): staves/systems, bars, key and time signatures (incl. changes and courtesy signatures), pitches with accidentals carried through bars and ties, note values from noteheads + stems + beams + flags + dots, tuplets, ties vs slurs, multi-bar rests, two voices on one staff, divisi (upper/lower line), several parts in one PDF, and the tempo mark. `tools/parity_test.mjs` / `test/parity.html` check that the JS and Python readers give identical MusicXML.

**Band packs.** `tools/venv/bin/python tools/make_pack.py --pack NAME --title "Title" --version N --bpm 160 --code-file band-code.txt --out packs part1.musicxml …` encrypts every part (AES-256-GCM, key = PBKDF2-SHA256(code, 310 000 rounds)). Bump `--version` to push updates; players' tempo/passage history is kept, and parts a player edited themselves are not overwritten. The band code lives only in `band-code.txt` (git-ignored). The encryption keeps the publisher's parts away from casual visitors; anyone with the code can read them, so share it only inside the band.

**Limits.** Repeats/1st–2nd endings are followed (MusicXML/MuseScore); D.S./Coda jumps are not. Tempo changes inside a piece are ignored. With chords, the top note is scored (the lower line uses the lower note).
