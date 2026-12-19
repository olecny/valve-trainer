// Note editor: fix what the PDF reader got wrong.
// Works directly on the stored MusicXML. Shows a window of a few bars at a time
// (fast to redraw), outlines bars whose notes don't add up to the time signature,
// and lets you change length/pitch, swap note/rest, insert, delete and set time signatures.

const STEP_SEMI = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const TYPES = [['whole', 4], ['half', 2], ['quarter', 1], ['eighth', 0.5], ['16th', 0.25], ['32nd', 0.125]];
const TYPE_Q = Object.fromEntries(TYPES);
const TYPE_NAME = { whole: 'whole note', half: 'half note', quarter: 'quarter note', eighth: 'eighth note', '16th': '16th note', '32nd': '32nd note' };
const NOTE_ORDER = ['grace', 'cue', 'chord', 'pitch', 'unpitched', 'rest', 'duration', 'tie', 'instrument', 'voice', 'type', 'dot', 'accidental', 'time-modification', 'stem', 'notehead', 'notehead-text', 'staff', 'beam', 'notations', 'lyric', 'play'];
const ATTR_ORDER = ['footnote', 'level', 'divisions', 'key', 'time', 'staves', 'part-symbol', 'instruments', 'clef', 'staff-details', 'transpose', 'directive', 'measure-style'];
const WINDOW = 8; // bars shown while editing

const kids = (el, tag) => [...el.children].filter((c) => c.tagName === tag);
const kid = (el, tag) => [...el.children].find((c) => c.tagName === tag) || null;
const num = (el, tag, d = 0) => { const k = el && kid(el, tag); const v = k ? Number(k.textContent.trim()) : NaN; return Number.isFinite(v) ? v : d; };
const partOf = (doc) => doc.querySelector('score-partwise > part');
const measuresOf = (doc) => kids(partOf(doc), 'measure');
const parse = (text) => new DOMParser().parseFromString(text, 'application/xml');
// OSMD only accepts text that starts with the <?xml ...?> declaration (a cloned document loses it)
const serialize = (doc) => {
  const s = new XMLSerializer().serializeToString(doc);
  return s.startsWith('<?xml') ? s : '<?xml version="1.0" encoding="UTF-8"?>\n' + s;
};

// ---------------------------------------------------------------- analysis
/** Effective divisions / time / key at every bar. */
function attrsAt(measures) {
  let div = 1, beats = 4, bt = 4, fifths = 0;
  return measures.map((m) => {
    for (const a of kids(m, 'attributes')) {
      const d = num(a, 'divisions');
      if (d > 0) div = d;
      const k = kid(a, 'key');
      if (k && kid(k, 'fifths')) fifths = num(k, 'fifths');
      const t = kid(a, 'time');
      if (t) { beats = num(t, 'beats', beats) || beats; bt = num(t, 'beat-type', bt) || bt; }
    }
    return { div, beats, bt, fifths, want: (beats * 4 / bt) * div };
  });
}

/** How far the notes in a bar reach (in divisions). */
function contentLen(m) {
  let pos = 0, max = 0;
  for (const el of m.children) {
    if (el.tagName === 'note') {
      if (kid(el, 'grace') || kid(el, 'chord')) continue;
      pos += num(el, 'duration');
    } else if (el.tagName === 'backup') pos -= num(el, 'duration');
    else if (el.tagName === 'forward') pos += num(el, 'duration');
    else continue;
    max = Math.max(max, pos);
  }
  return max;
}

/** Bars whose notes don't add up to the time signature: Map(index -> {got, want} in beats). */
export function checkBars(xmlText) {
  const doc = typeof xmlText === 'string' ? parse(xmlText) : xmlText;
  const ms = measuresOf(doc);
  const at = attrsAt(ms);
  const bad = new Map();
  // a short first bar is a pickup only if the last bar makes up the difference
  const first = ms.length ? contentLen(ms[0]) : 0, lastLen = ms.length > 1 ? contentLen(ms[ms.length - 1]) : 0;
  const pickup = ms.length > 1 && first > 0 && first < at[0].want &&
    Math.abs(first + lastLen - at[ms.length - 1].want) < 1e-6;
  ms.forEach((m, i) => {
    const got = contentLen(m), { want, div, bt } = at[i];
    if (Math.abs(got - want) < 1e-6) return;
    if (pickup && i === 0) return;                                       // pickup bar
    if (pickup && i === ms.length - 1 && got < want && got > 0) return; // last bar completes the pickup
    if (m.getAttribute('implicit') === 'yes') return;                  // bar split by a repeat sign
    const beat = (4 / bt) * div;
    bad.set(i, { got: got / beat, want: want / beat });
  });
  return bad;
}

/** Notes grouped per voice (a chord is one group): Map(voice -> [[noteEl, ...], ...]) */
function groupsOf(m) {
  const voices = new Map();
  let last = null;
  for (const el of m.children) {
    if (el.tagName !== 'note' || kid(el, 'grace')) continue;
    if (kid(el, 'chord') && last) { last.push(el); continue; }
    const v = num(el, 'voice', 1) || 1;
    if (!voices.has(v)) voices.set(v, []);
    last = [el];
    voices.get(v).push(last);
  }
  return voices;
}

function midiOf(note) {
  const p = kid(note, 'pitch');
  if (!p) return null;
  return (num(p, 'octave') + 1) * 12 + STEP_SEMI[kid(p, 'step').textContent.trim()] + Math.round(num(p, 'alter'));
}
function nameOf(note) {
  const p = kid(note, 'pitch');
  if (!p) return 'Rest';
  const alter = Math.round(num(p, 'alter'));
  return kid(p, 'step').textContent.trim() + (['𝄫', '♭', '', '♯', '𝄪'][alter + 2] ?? '') + num(p, 'octave');
}
function lengthName(note, div) {
  const type = kid(note, 'type')?.textContent;
  const dots = kids(note, 'dot').length;
  if (kid(note, 'rest')?.getAttribute('measure') === 'yes') return 'whole-bar rest';
  if (type && TYPE_NAME[type]) return (dots === 1 ? 'dotted ' : dots === 2 ? 'double-dotted ' : '') + TYPE_NAME[type] + (kid(note, 'time-modification') ? ' (tuplet)' : '');
  return `${+(num(note, 'duration') / div).toFixed(3)} beats`;
}

// ---------------------------------------------------------------- editing helpers
function insertOrdered(parent, el, order) {
  const idx = order.indexOf(el.tagName);
  for (const c of parent.children) {
    if (order.indexOf(c.tagName) > idx) { parent.insertBefore(el, c); return el; }
  }
  parent.appendChild(el);
  return el;
}
function setChild(note, tag, text) {
  let c = kid(note, tag);
  if (!c) c = insertOrdered(note, note.ownerDocument.createElement(tag), NOTE_ORDER);
  if (text != null) c.textContent = text;
  return c;
}
function removeKids(el, ...tags) { for (const t of tags) kids(el, t).forEach((k) => k.remove()); }
function stripTies(note) {
  removeKids(note, 'tie');
  const n = kid(note, 'notations');
  if (n) { removeKids(n, 'tied'); if (!n.children.length) n.remove(); }
}
function stripTuplet(note) {
  removeKids(note, 'time-modification');
  const n = kid(note, 'notations');
  if (n) { removeKids(n, 'tuplet'); if (!n.children.length) n.remove(); }
}

/** Spell a midi note in a key: notes of the key as written, others as sharps (sharp keys) or flats. */
function spell(midi, fifths, dir) {
  const pc = ((midi % 12) + 12) % 12;
  const keyAlter = {};
  const sharps = 'FCGDAEB', flats = 'BEADGCF';
  for (let i = 0; i < Math.abs(fifths); i++) keyAlter[(fifths > 0 ? sharps : flats)[i]] = fifths > 0 ? 1 : -1;
  for (const step of 'CDEFGAB') {
    const a = keyAlter[step] || 0;
    if ((((STEP_SEMI[step] + a) % 12) + 12) % 12 === pc) return { step, alter: a };
  }
  const useFlat = fifths < 0 || (fifths === 0 && dir < 0);
  for (const a of useFlat ? [0, -1, 1] : [0, 1, -1]) {
    for (const step of 'CDEFGAB') {
      if ((((STEP_SEMI[step] + a) % 12) + 12) % 12 === pc) return { step, alter: a };
    }
  }
  return { step: 'C', alter: 0 };
}
function setPitch(note, midi, fifths, dir) {
  const doc = note.ownerDocument;
  removeKids(note, 'rest', 'unpitched', 'accidental', 'stem');
  let p = kid(note, 'pitch');
  if (!p) p = insertOrdered(note, doc.createElement('pitch'), NOTE_ORDER);
  p.innerHTML = '';
  const { step, alter } = spell(midi, fifths, dir);
  const oct = Math.floor((midi - alter - STEP_SEMI[step]) / 12) - 1;
  const s = doc.createElement('step'); s.textContent = step; p.appendChild(s);
  if (alter) { const a = doc.createElement('alter'); a.textContent = alter; p.appendChild(a); }
  const o = doc.createElement('octave'); o.textContent = oct; p.appendChild(o);
}
function makeRest(note) {
  removeKids(note, 'pitch', 'unpitched', 'accidental', 'stem', 'beam', 'notations', 'notehead');
  if (!kid(note, 'rest')) insertOrdered(note, note.ownerDocument.createElement('rest'), NOTE_ORDER);
}

/** Beam eighths and shorter together within each beat (dotted-quarter beats in 6/8, 9/8, 12/8). */
const BEAMABLE = new Set(['eighth', '16th', '32nd', '64th']);
function autoBeam(m, at) {
  m.querySelectorAll('note > beam').forEach((b) => b.remove());
  const compound = at.bt === 8 && at.beats % 3 === 0;
  const beatLen = compound ? 1.5 * at.div : (4 / at.bt) * at.div;
  for (const groups of groupsOf(m).values()) {
    let pos = 0, run = [], runBeat = null;
    const flush = () => {
      if (run.length > 1) {
        run.forEach((n, k) => {
          const b = n.ownerDocument.createElement('beam');
          b.setAttribute('number', '1');
          b.textContent = k === 0 ? 'begin' : k === run.length - 1 ? 'end' : 'continue';
          insertOrdered(n, b, NOTE_ORDER);
        });
      }
      run = [];
    };
    for (const g of groups) {
      const n = g[0];
      const beat = Math.floor((pos + 1e-6) / beatLen);
      const ok = kid(n, 'pitch') && BEAMABLE.has(kid(n, 'type')?.textContent);
      if (!ok || beat !== runBeat) flush();
      if (ok) { run.push(n); runBeat = beat; }
      pos += num(n, 'duration');
    }
    flush();
  }
}

// ---------------------------------------------------------------- the editor
export class Editor {
  /**
   * opts: { container, dock, getZoom(), onSave(xml), onClose(), playNotes(list of {midi, q}), toast(msg) }
   */
  constructor(opts) {
    this.o = opts;
    this.osmd = null;
    this.doc = null;
    this.undo = [];
    this.win = 0;          // first bar index shown
    this.sel = null;       // { m, v, j }
    this.map = [];         // clickable groups: { m, v, j, els, box }
    this.isOpen = false;
    this.wire();
  }

  // ---------- open / close
  async open(xmlText, barIndex = 0, key = null) {
    this.doc = parse(xmlText);
    // undo history survives leaving and re-opening the editor for the same score
    this.undoByKey = this.undoByKey || {};
    if (key !== this.key) this.undo = this.undoByKey[key] || [];
    this.key = key;
    this.undoByKey[key] = this.undo;
    this.isOpen = true;
    this.o.container.hidden = false;
    this.o.dock.hidden = false;
    if (!this.osmd) {
      this.osmd = new opensheetmusicdisplay.OpenSheetMusicDisplay(this.o.container, {
        autoResize: false, backend: 'svg', drawTitle: false, drawSubtitle: false, drawComposer: false,
        drawLyricist: false, drawCredits: false, drawPartNames: false, drawPartAbbreviations: false,
        drawMeasureNumbers: true, autoGenerateMultipleRestMeasuresFromRestMeasures: false,
      });
    }
    const n = measuresOf(this.doc).length;
    this.win = Math.max(0, Math.min(barIndex - 1, n - WINDOW));
    this.sel = { m: barIndex, v: this.firstVoice(barIndex), j: 0 };
    await this.redraw();
  }
  close() {
    this.isOpen = false;
    this.o.container.hidden = true;
    this.o.dock.hidden = true;
    this.o.onClose(serialize(this.doc));
  }

  // ---------- drawing
  windowXml() {
    const doc = this.doc.cloneNode(true);
    const ms = measuresOf(doc);
    const a = this.win, b = Math.min(ms.length - 1, this.win + WINDOW - 1);
    // carry the attributes in force at bar a into it
    const last = {};
    for (let i = 0; i < a; i++) for (const at of kids(ms[i], 'attributes')) for (const c of at.children) last[c.tagName] = c;
    let first = kid(ms[a], 'attributes');
    if (!first) {
      first = doc.createElement('attributes');
      const before = [...ms[a].children].find((c) => !(c.tagName === 'print' || (c.tagName === 'barline' && c.getAttribute('location') === 'left')));
      ms[a].insertBefore(first, before || null);
    }
    for (const tag of ['divisions', 'key', 'time', 'clef', 'transpose']) {
      if (!kid(first, tag) && last[tag]) insertOrdered(first, last[tag].cloneNode(true), ATTR_ORDER);
    }
    ms.forEach((m, i) => { if (i < a || i > b) m.remove(); });
    doc.querySelectorAll('work, movement-title, credit').forEach((e) => e.remove());
    return serialize(doc);
  }

  redraw() {
    // queue redraws so an older drawing can never finish after a newer one
    this.drawQ = (this.drawQ || Promise.resolve()).then(() => this._redraw()).catch((e) => console.error(e));
    return this.drawQ;
  }
  async _redraw() {
    const ms = measuresOf(this.doc);
    this.bad = checkBars(this.doc);
    await this.osmd.load(this.windowXml());
    this.osmd.zoom = Math.max(1, this.o.getZoom() * 1.25);
    this.osmd.render();
    this.buildMap();
    this.decorate();
    this.paintPanel();
    const last = Math.min(ms.length, this.win + WINDOW);
    this.o.dock.querySelector('#ed-range').textContent = `Bars ${this.win + 1}–${last} of ${ms.length}`;
  }

  /** Link every drawn note back to its XML note (same voice, same order). */
  buildMap() {
    this.map = [];
    const ms = measuresOf(this.doc);
    const rules = this.osmd.EngravingRules;
    this.osmd.Sheet.SourceMeasures.forEach((sm, i) => {
      const m = this.win + i;
      if (!ms[m]) return;
      const xmlGroups = groupsOf(ms[m]);
      const drawn = new Map();
      for (const c of sm.VerticalSourceStaffEntryContainers) {
        const se = c.StaffEntries[0];
        if (!se) continue;
        for (const ve of se.VoiceEntries) {
          if (ve.IsGrace) continue;
          const v = ve.ParentVoice?.VoiceId ?? 1;
          if (!drawn.has(v)) drawn.set(v, []);
          drawn.get(v).push(ve);
        }
      }
      for (const [v, groups] of xmlGroups) {
        const ves = drawn.get(v) || [];
        groups.forEach((g, j) => {
          const ve = ves[j];
          if (!ve) return;
          const els = ve.Notes.map((n) => { try { return rules.GNote(n)?.getSVGGElement(); } catch { return null; } }).filter(Boolean);
          if (!els.length) return;
          const bb = els.map((e) => e.getBBox());
          const box = { x: Math.min(...bb.map((r) => r.x)), y: Math.min(...bb.map((r) => r.y)) };
          box.r = Math.max(...bb.map((r) => r.x + r.width));
          box.b = Math.max(...bb.map((r) => r.y + r.height));
          this.map.push({ m, v, j, els, box });
        });
      }
    });
  }

  staveBox(i) {
    try {
      const gm = this.osmd.GraphicSheet.MeasureList[i - this.win]?.[0];
      const st = gm.getVFStave();
      return { x: st.getX(), y: st.getYForLine(0) - 14, w: st.getWidth(), h: st.getYForLine(4) - st.getYForLine(0) + 28 };
    } catch { return null; }
  }

  decorate() {
    const svg = this.o.container.querySelector('svg');
    if (!svg) return;
    svg.querySelectorAll('.ed-mark').forEach((e) => e.remove());
    const NS = 'http://www.w3.org/2000/svg';
    const rect = (b, cls) => {
      const r = document.createElementNS(NS, 'rect');
      r.setAttribute('x', b.x); r.setAttribute('y', b.y); r.setAttribute('width', b.w); r.setAttribute('height', b.h);
      r.setAttribute('rx', 6); r.setAttribute('class', 'ed-mark ' + cls);
      svg.insertBefore(r, svg.firstChild);
    };
    for (let i = this.win; i < this.win + WINDOW; i++) {
      const b = this.staveBox(i);
      if (!b) continue;
      if (this.bad.has(i)) rect(b, 'ed-bad');
      if (this.sel && this.sel.m === i) rect(b, 'ed-selbar');
    }
    for (const g of this.map) {
      const on = this.sel && g.m === this.sel.m && g.v === this.sel.v && g.j === this.sel.j;
      g.els.forEach((e) => e.querySelectorAll('path, rect').forEach((p) => { p.style.fill = on ? '#1f6feb' : ''; p.style.stroke = on ? '#1f6feb' : ''; }));
    }
  }

  // ---------- selection
  firstVoice(m) {
    const ms = measuresOf(this.doc);
    if (!ms[m]) return 1;
    const v = [...groupsOf(ms[m]).keys()];
    return v.length ? Math.min(...v) : 1;
  }
  selGroup() {
    if (!this.sel) return null;
    const m = measuresOf(this.doc)[this.sel.m];
    return m ? groupsOf(m).get(this.sel.v)?.[this.sel.j] || null : null;
  }
  async select(m, v, j) {
    const n = measuresOf(this.doc).length;
    m = Math.max(0, Math.min(n - 1, m));
    this.sel = { m, v: v ?? this.firstVoice(m), j: j ?? 0 };
    if (m < this.win || m >= this.win + WINDOW) {
      this.win = Math.max(0, Math.min(m - 1, n - WINDOW));
      await this.redraw();
    } else {
      this.decorate();
      this.paintPanel();
    }
  }
  /** Next/previous note in the same voice, crossing bars. */
  async step(dir) {
    const ms = measuresOf(this.doc);
    let { m, v, j } = this.sel || { m: this.win, v: 1, j: -1 };
    const groups = groupsOf(ms[m]).get(v) || [];
    j += dir;
    if (j >= 0 && j < groups.length) return this.select(m, v, j);
    m += dir;
    while (m >= 0 && m < ms.length) {
      const fv = this.firstVoice(m);
      const g = groupsOf(ms[m]).get(fv) || [];
      if (g.length) return this.select(m, fv, dir > 0 ? 0 : g.length - 1);
      m += dir;
    }
  }

  onClick(ev) {
    const svg = this.o.container.querySelector('svg');
    if (!svg) return;
    const pt = svg.createSVGPoint();
    pt.x = ev.clientX; pt.y = ev.clientY;
    const p = pt.matrixTransform(svg.getScreenCTM().inverse());
    let best = null, bestD = 1e9;
    for (const g of this.map) {
      const cx = Math.max(g.box.x, Math.min(p.x, g.box.r));
      const cy = Math.max(g.box.y, Math.min(p.y, g.box.b));
      const d = Math.abs(p.x - cx) * 1.5 + Math.abs(p.y - cy) * 0.6;
      if (d < bestD) { bestD = d; best = g; }
    }
    if (best && bestD < 40) return this.select(best.m, best.v, best.j);
    // clicked on a bar but not near a note: select the bar
    for (let i = this.win; i < this.win + WINDOW; i++) {
      const b = this.staveBox(i);
      if (b && p.x >= b.x && p.x <= b.x + b.w && p.y >= b.y - 30 && p.y <= b.y + b.h + 30) return this.select(i);
    }
  }

  // ---------- edits
  async edit(fn, { rhythm = false } = {}) {
    if (this.busy) return;           // one edit at a time (holding a key must not pile up redraws)
    this.busy = true;
    try {
      const before = serialize(this.doc);
      const ok = fn();
      if (ok === false) return;
      this.undo.push(before);
      if (this.undo.length > 100) this.undo.shift();
      const m = measuresOf(this.doc)[this.sel.m];
      if (m) this.normalize(m, rhythm || this.rhythmNext);
      this.o.onSave(serialize(this.doc));
      await this.redraw();
    } finally {
      this.busy = false;
      this.rhythmNext = false;
    }
  }
  async undoLast() {
    const prev = this.undo.pop();
    if (!prev) { this.o.toast('Nothing to undo'); return; }
    this.doc = parse(prev);
    this.o.onSave(prev);
    await this.redraw();
  }

  /** Tidy a bar after an edit so the renderer stays happy. */
  normalize(m, rhythm) {
    // only when lengths changed or notes were added/removed do the old beams stop fitting
    const at = attrsAt(measuresOf(this.doc))[this.sel.m];
    if (rhythm) autoBeam(m, at);
    // an emptied bar becomes a whole-bar rest
    if (!m.querySelector(':scope > note')) {
      const n = m.ownerDocument.createElement('note');
      n.innerHTML = `<rest measure="yes"/><duration>${Math.round(at.want)}</duration><voice>1</voice>`;
      m.appendChild(n);
    }
    // backups/forwards that lead nowhere, or that go back past the start
    let pos = 0;
    const items = [...m.children];
    const lastNote = items.map((c) => c.tagName).lastIndexOf('note');
    items.forEach((el, i) => {
      if (el.tagName === 'note') { if (!kid(el, 'chord') && !kid(el, 'grace')) pos += num(el, 'duration'); return; }
      if (el.tagName !== 'backup' && el.tagName !== 'forward') return;
      if (i > lastNote) { el.remove(); return; }
      const d = num(el, 'duration');
      if (el.tagName === 'backup') {
        // a backup after a voice's last note returns to the start of the bar
        const prevEl = el.previousElementSibling;
        if (prevEl && prevEl.tagName === 'note' && d !== pos && Math.abs(d - pos) <= Math.max(d, pos)) kid(el, 'duration').textContent = pos;
        else if (d > pos) kid(el, 'duration').textContent = pos;
        pos -= Math.min(d, pos);
        if (num(el, 'duration') <= 0) el.remove();
      } else pos += d;
    });
    // a "whole-bar rest" that now shares the bar with other notes becomes a normal rest
    const groups = groupsOf(m);
    for (const gs of groups.values()) {
      if (gs.length > 1) gs.forEach((g) => { const r = kid(g[0], 'rest'); if (r?.getAttribute('measure') === 'yes') r.removeAttribute('measure'); });
    }
  }

  /** Make sure `q` beats can be written with whole-number divisions. */
  ensureDivisions(q) {
    const ms = measuresOf(this.doc);
    const div = attrsAt(ms)[this.sel.m].div;
    let k = 1;
    while (!Number.isInteger(Math.round(q * div * k * 1e6) / 1e6) && k < 64) k *= 2;
    if (k === 1) return;
    this.doc.querySelectorAll('divisions, note > duration, backup > duration, forward > duration').forEach((d) => {
      d.textContent = Math.round(Number(d.textContent) * k);
    });
  }

  setLength(type) {
    const g = this.selGroup();
    if (!g) return;
    const dots = this.pendingDot ? 1 : 0;
    this.pendingDot = false;
    this.rhythmNext = true; // lengths / notes change: regroup beams
    return this.edit(() => {
      const q = TYPE_Q[type] * (2 - Math.pow(0.5, dots));
      this.ensureDivisions(q);
      const div = attrsAt(measuresOf(this.doc))[this.sel.m].div;
      for (const n of g) {
        setChild(n, 'duration', Math.round(q * div));
        setChild(n, 'type', type);
        removeKids(n, 'dot');
        for (let i = 0; i < dots; i++) insertOrdered(n, n.ownerDocument.createElement('dot'), NOTE_ORDER);
        stripTuplet(n);
        kid(n, 'rest')?.removeAttribute('measure');
      }
    });
  }
  toggleDot() {
    const g = this.selGroup();
    if (!g) return;
    const type = kid(g[0], 'type')?.textContent;
    if (!type || !TYPE_Q[type]) { this.pendingDot = true; this.o.toast('Pick a length to make it dotted'); return; }
    const dotted = kids(g[0], 'dot').length > 0;
    this.pendingDot = !dotted;
    return this.setLength(type);
  }
  movePitch(semis) {
    const g = this.selGroup();
    if (!g) return;
    return this.edit(() => {
      const fifths = attrsAt(measuresOf(this.doc))[this.sel.m].fifths;
      const n = g[0];
      const midi = midiOf(n);
      if (midi == null) return false;
      this.unlinkTies(g);
      setPitch(n, midi + semis, fifths, semis);
      stripTies(n);
    });
  }
  toggleRest() {
    const g = this.selGroup();
    if (!g) return;
    this.rhythmNext = true; // lengths / notes change: regroup beams
    return this.edit(() => {
      const n = g[0];
      this.unlinkTies(g);
      if (kid(n, 'rest')) {
        const fifths = attrsAt(measuresOf(this.doc))[this.sel.m].fifths;
        setPitch(n, this.nearbyPitch() ?? 71, fifths, 0);
        kid(n, 'rest')?.remove();
      } else {
        g.slice(1).forEach((x) => x.remove());
        makeRest(n);
      }
    });
  }
  nearbyPitch() {
    const ms = measuresOf(this.doc);
    for (let m = this.sel.m; m >= 0; m--) {
      const notes = [...ms[m].querySelectorAll(':scope > note')].filter((n) => kid(n, 'pitch'));
      if (notes.length) return midiOf(notes[notes.length - 1]);
    }
    return null;
  }
  insertAfter(asRest) {
    const g = this.selGroup();
    if (!g) return;
    this.rhythmNext = true; // lengths / notes change: regroup beams
    return this.edit(() => {
      const n = g[0].cloneNode(true);
      removeKids(n, 'chord', 'beam');
      stripTies(n);
      stripTuplet(n);
      kid(n, 'rest')?.removeAttribute('measure');
      if (asRest) makeRest(n);
      else if (!kid(n, 'pitch')) {
        const fifths = attrsAt(measuresOf(this.doc))[this.sel.m].fifths;
        setPitch(n, this.nearbyPitch() ?? 71, fifths, 0);
        kid(n, 'rest')?.remove();
      }
      const lastEl = g[g.length - 1];
      lastEl.parentNode.insertBefore(n, lastEl.nextSibling);
      this.sel.j += 1;
    });
  }
  deleteSel() {
    const g = this.selGroup();
    if (!g) return;
    this.rhythmNext = true; // lengths / notes change: regroup beams
    return this.edit(() => {
      this.unlinkTies(g);
      g.forEach((n) => n.remove());
      const left = groupsOf(measuresOf(this.doc)[this.sel.m]).get(this.sel.v) || [];
      if (!left.length) this.sel.v = this.firstVoice(this.sel.m);
      this.sel.j = Math.max(0, Math.min(this.sel.j, left.length - 1));
    });
  }
  setTime(beats, bt, onlyThisBar) {
    this.rhythmNext = true; // lengths / notes change: regroup beams
    return this.edit(() => {
      const ms = measuresOf(this.doc);
      const i = this.sel.m;
      const at = attrsAt(ms);
      const prevAfter = at[i];
      const put = (m, b, t) => {
        let a = kid(m, 'attributes');
        if (!a) {
          a = m.ownerDocument.createElement('attributes');
          const firstMusic = [...m.children].find((c) => ['note', 'backup', 'forward', 'direction'].includes(c.tagName));
          m.insertBefore(a, firstMusic || null);
        }
        removeKids(a, 'time');
        const time = m.ownerDocument.createElement('time');
        time.innerHTML = `<beats>${b}</beats><beat-type>${t}</beat-type>`;
        insertOrdered(a, time, ATTR_ORDER);
      };
      put(ms[i], beats, bt);
      if (onlyThisBar && ms[i + 1]) {
        const next = kid(ms[i + 1], 'attributes');
        if (!next || !kid(next, 'time')) put(ms[i + 1], prevAfter.beats, prevAfter.bt);
      }
    });
  }

  /** When a note's pitch changes or it disappears, its tie partners must let go too. */
  unlinkTies(g) {
    const m = measuresOf(this.doc)[this.sel.m];
    const groups = groupsOf(m).get(this.sel.v) || [];
    const j = groups.indexOf(g);
    const dropTie = (note, type) => {
      if (!note) return;
      note.querySelectorAll(`:scope > tie[type="${type}"], :scope > notations > tied[type="${type}"]`).forEach((t) => t.remove());
      const n = kid(note, 'notations');
      if (n && !n.children.length) n.remove();
    };
    if (kid(g[0], 'tie') || g[0].querySelector('notations > tied')) {
      dropTie(groups[j - 1]?.[0], 'start');
      dropTie(groups[j + 1]?.[0], 'stop');
    }
  }

  async deleteBar() {
    const ms = measuresOf(this.doc);
    if (ms.length < 2) return this.o.toast('A score needs at least one bar');
    const i = this.sel?.m ?? this.win;
    this.rhythmNext = true;
    await this.edit(() => {
      const m = ms[i];
      // keep key/time/clef changes that started in this bar
      const at = kid(m, 'attributes');
      const next = ms[i + 1];
      if (at && next && !kid(next, 'attributes')) next.insertBefore(at, next.firstChild);
      m.remove();
      measuresOf(this.doc).forEach((x, k) => x.setAttribute('number', k + 1));
      this.sel = { m: Math.min(i, ms.length - 2), v: 1, j: 0 };
      this.sel.v = this.firstVoice(this.sel.m);
    });
  }

  // ---------- hearing
  hearBar() {
    const m = measuresOf(this.doc)[this.sel?.m ?? this.win];
    if (!m) return;
    const div = attrsAt(measuresOf(this.doc))[this.sel?.m ?? this.win].div;
    const v = this.sel?.v ?? 1;
    const list = (groupsOf(m).get(v) || []).map((g) => ({ midi: midiOf(g[0]), q: num(g[0], 'duration') / div }));
    const btn = this.o.dock.querySelector('#ed-hear');
    const secs = this.o.playNotes(list) || 1;
    btn.classList.add('playing');
    clearTimeout(this.hearT);
    this.hearT = setTimeout(() => btn.classList.remove('playing'), secs * 1000);
  }

  // ---------- panel
  paintPanel() {
    const d = this.o.dock;
    const ms = measuresOf(this.doc);
    const i = this.sel?.m ?? this.win;
    const at = attrsAt(ms)[i];
    const bad = this.bad.get(i);
    d.querySelector('#ed-bar').textContent = `Bar ${ms[i]?.getAttribute('number') || i + 1}  ·  ${at.beats}/${at.bt}`;
    const st = d.querySelector('#ed-status');
    const fmt = (x) => +x.toFixed(2);
    st.textContent = bad ? `Notes add up to ${fmt(bad.got)} of ${fmt(bad.want)} beats` : 'Bar adds up ✓';
    st.className = bad ? 'ed-bad-text' : 'ed-ok-text';
    const g = this.selGroup();
    d.querySelector('#ed-note').textContent = g
      ? `${nameOf(g[0])}${g.length > 1 ? ` (+${g.length - 1} in chord)` : ''} · ${lengthName(g[0], at.div)}${this.sel.v !== this.firstVoice(i) ? ` · voice ${this.sel.v}` : ''}`
      : 'Click a note';
    d.querySelector('#ed-time-beats').value = at.beats;
    d.querySelector('#ed-time-type').value = String(at.bt);
    const type = g && kid(g[0], 'type')?.textContent;
    d.querySelectorAll('[data-len]').forEach((b) => b.classList.toggle('on', b.dataset.len === type));
    d.querySelector('#ed-dot').classList.toggle('on', !!g && kids(g[0], 'dot').length > 0);
    const badList = [...this.bad.keys()];
    d.querySelector('#ed-next-bad').textContent = badList.length ? `Next bar to check (${badList.length}) ▶` : 'All bars add up ✓';
    d.querySelector('#ed-next-bad').disabled = !badList.length;
  }

  nextBad(dir = 1) {
    const list = [...this.bad.keys()].sort((a, b) => a - b);
    if (!list.length) return;
    const cur = this.sel?.m ?? -1;
    const target = dir > 0 ? list.find((x) => x > cur) ?? list[0] : [...list].reverse().find((x) => x < cur) ?? list[list.length - 1];
    return this.select(target);
  }

  // ---------- wiring
  wire() {
    const d = this.o.dock;
    this.o.container.addEventListener('click', (e) => this.onClick(e));
    d.querySelectorAll('[data-len]').forEach((b) => (b.onclick = () => this.setLength(b.dataset.len)));
    d.querySelector('#ed-dot').onclick = () => this.toggleDot();
    d.querySelector('#ed-up').onclick = () => this.movePitch(1);
    d.querySelector('#ed-down').onclick = () => this.movePitch(-1);
    d.querySelector('#ed-rest').onclick = () => this.toggleRest();
    d.querySelector('#ed-add-note').onclick = () => this.insertAfter(false);
    d.querySelector('#ed-add-rest').onclick = () => this.insertAfter(true);
    d.querySelector('#ed-delete').onclick = () => this.deleteSel();
    d.querySelector('#ed-delete-bar').onclick = () => this.deleteBar();
    d.querySelector('#ed-undo').onclick = () => this.undoLast();
    d.querySelector('#ed-hear').onclick = () => this.hearBar();
    d.querySelector('#ed-prev').onclick = () => this.select(Math.max(0, this.win - WINDOW + 1));
    d.querySelector('#ed-next').onclick = () => this.select(this.win + WINDOW - 1);
    d.querySelector('#ed-next-bad').onclick = () => this.nextBad(1);
    d.querySelector('#ed-done').onclick = () => this.close();
    const timeSet = (only) => {
      const b = parseInt(d.querySelector('#ed-time-beats').value, 10);
      const t = parseInt(d.querySelector('#ed-time-type').value, 10);
      if (!(b >= 1 && b <= 32)) return this.o.toast('Beats must be 1–32');
      this.setTime(b, t, only);
    };
    d.querySelector('#ed-time-bar').onclick = () => timeSet(true);
    d.querySelector('#ed-time-on').onclick = () => timeSet(false);

    window.addEventListener('keydown', (e) => {
      if (!this.isOpen || document.querySelector('dialog[open]')) return;
      if (e.target.matches?.('input, select')) return;
      const k = e.key;
      const mod = e.metaKey || e.ctrlKey;
      let handled = true;
      if (mod && k.toLowerCase() === 'z') this.undoLast();
      else if (mod) handled = false;
      else if (k === 'ArrowUp') this.movePitch(e.shiftKey ? 12 : 1);
      else if (k === 'ArrowDown') this.movePitch(e.shiftKey ? -12 : -1);
      else if (k === 'ArrowRight') this.step(1);
      else if (k === 'ArrowLeft') this.step(-1);
      else if (k >= '1' && k <= '6') this.setLength(TYPES[+k - 1][0]);
      else if (k === '.') this.toggleDot();
      else if (k === 'r' || k === 'R') this.toggleRest();
      else if (k === 'n' || k === 'N') this.insertAfter(false);
      else if (k === 'Backspace' || k === 'Delete') this.deleteSel();
      else if (k === 'h' || k === 'H' || k === ' ') this.hearBar();
      else if (k === 'Escape') this.close();
      else handled = false;
      if (handled) { e.preventDefault(); e.stopImmediatePropagation(); }
    }, true);
  }
}
