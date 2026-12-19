import { fingeringsFor, comboOf, prettyCombo, soundingWritten } from './fingering.js';
import * as imp from './importer.js';
import * as lib from './library.js';
import { audio, perfToCtx, playNote, click, LiveVoice, setVolume } from './audio.js';
import { Editor, checkBars } from './editor.js';
import * as band from './band.js';

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];

// ======================= settings =======================
const DEFAULTS = {
  keys: { 1: 'KeyJ', 2: 'KeyK', 3: 'KeyL' },
  timing: 'normal', countIn: 1, alt: 'all', showTarget: true,
  pitch: 'written', vol: 0.8, offset: 0,
  metro: true, guide: false, mysound: true, labels: false,
  zoom: 1, mode: 'play',
};
let S = loadSettings();
function loadSettings() {
  let s;
  try { s = { ...DEFAULTS, ...JSON.parse(localStorage.getItem('tt-settings') || '{}') }; } catch { s = { ...DEFAULTS }; }
  if (typeof s.alt === 'boolean') s.alt = s.alt ? 'all' : 'none'; // older yes/no setting
  return s;
}
function saveSettings() { try { localStorage.setItem('tt-settings', JSON.stringify(S)); } catch {} }
const WINDOW_MS = { strict: 70, normal: 120, lenient: 200 };
const keyLabel = (code) => code.replace(/^Key|^Digit/, '').replace('Semicolon', ';').replace('Comma', ',').replace('Period', '.').replace('Slash', '/');

// ======================= state =======================
let osmd = null;
let rec = null;            // current score record
let steps = [];            // every cursor position: { q, pq, m, ev }
let events = [];           // notes to play: { midi, pq, durQ, m, note, fing, name, step }
let run = null;            // running session
let badBars = new Map();   // bars whose notes don't add up (likely PDF reading mistakes)
const valves = { 1: false, 2: false, 3: false };
let history = [{ p: -1e12, c: '0' }];
const live = new LiveVoice();

// ======================= helpers =======================
function toast(msg, ms = 4000) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => (t.hidden = true), ms);
}
/** Loading dialog. progress: 0–1, or null for an "unknown length" bar. */
function busy(text, progress = null, sub = '') {
  $('#busy-text').textContent = text;
  $('#busy-sub').textContent = sub;
  setBar(progress);
  if (!$('#dlg-busy').open) $('#dlg-busy').showModal();
}
function setBar(progress) {
  $('#busy-bar').classList.toggle('indeterminate', progress == null);
  $('#busy-fill').style.width = progress == null ? '' : `${Math.round(progress * 1000) / 10}%`;
  $('#busy-pct').textContent = progress == null ? '' : `${Math.round(progress * 100)}%`;
}
function unbusy() { if ($('#dlg-busy').open) $('#dlg-busy').close(); }
const nextFrame = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const anyDialogOpen = () => $$('dialog').some((d) => d.open);
const soundMidi = (written) => written - (S.pitch === 'concert' ? 2 : 0);

const FUND = { 0: 'C', 2: 'D', 4: 'E', 5: 'F', 7: 'G', 9: 'A', 11: 'B' };
function noteName(p) {
  const ht = p.getHalfTone();
  const fund = p.FundamentalNote;
  const oct = p.Octave + 3;
  const alter = ht - fund - 12 * (oct + 1) + 12; // OSMD halfTone: C4 = 48
  const acc = { 1: '♯', '-1': '♭', 2: '𝄪', '-2': '𝄫' }[alter] || '';
  return `${FUND[fund] ?? '?'}${acc}${oct}`;
}
const A5 = 81; // written A above the staff
const accepts = (ev, combo) => !!ev.fing && (
  combo === ev.fing.primary
  || (S.alt === 'all' && ev.fing.accepted.has(combo))
  || (S.alt === 'a3' && ev.midi === A5 && combo === '3'));

// ======================= library screen =======================
async function showLibrary() {
  stop(false);
  paintBand();
  $('#practice').hidden = true;
  $('#library').hidden = false;
  const list = await lib.allScores();
  const ul = $('#score-list');
  ul.innerHTML = '';
  $('#empty').hidden = list.length > 0;
  for (const s of list) {
    const li = document.createElement('li');
    const best = s.best ? `<span class="best">${s.best.acc}% <span class="muted">@ ${s.best.bpm}</span></span>` : '';
    li.innerHTML = `<div class="info"><div class="name"></div><div class="meta"></div></div>${best}<button class="del" title="Delete">✕</button>`;
    li.querySelector('.name').textContent = s.title;
    const part = /^(voice|part \d+|cornet)$/i.test((s.part || '').trim()) ? '' : s.part;
    li.querySelector('.meta').textContent = [part, s.concert ? 'transposed from concert pitch' : null, s.lastPlayed ? `played ${new Date(s.lastPlayed).toLocaleDateString()}` : null].filter(Boolean).join(' · ');
    if (s.pack) li.querySelector('.name').insertAdjacentHTML('beforeend', '<span class="tag">Band</span>');
    li.onclick = () => openScore(s.id);
    li.querySelector('.del').onclick = async (e) => {
      e.stopPropagation();
      if (!confirmDelete(li, s)) return;
      await lib.deleteScore(s.id);
      showLibrary();
    };
    ul.appendChild(li);
  }
}
// two-click delete instead of a browser confirm() dialog
function confirmDelete(li, s) {
  const b = li.querySelector('.del');
  if (b.dataset.armed) return true;
  b.dataset.armed = '1';
  b.textContent = 'Delete?';
  setTimeout(() => { delete b.dataset.armed; b.textContent = '✕'; }, 2500);
  return false;
}

// ======================= import =======================
const BRASS = /cornet|trumpet|trompet|kornett|flugel|flygel|flügel/i;

async function handleFile(file) {
  const ext = file.name.split('.').pop().toLowerCase();
  let mscx = null, xml = null, info, fromOmr = false, vector = false;
  try {
    if (ext === 'mscz' || ext === 'mscx') {
      mscx = ext === 'mscz' ? await imp.unzipMscz(await file.arrayBuffer()) : await file.text();
      info = imp.mscxInfo(mscx);
    } else if (ext === 'mxl') {
      xml = await imp.unzipMxl(await file.arrayBuffer());
    } else if (ext === 'musicxml' || ext === 'xml') {
      xml = await file.text();
    } else if (['pdf', 'png', 'jpg', 'jpeg'].includes(ext)) {
      const r = await omr(file);
      xml = r.xml;
      vector = r.reader === 'vector';
      fromOmr = !vector;
    } else {
      throw new Error('That file type is not supported. Use MuseScore, MusicXML, PDF or an image.');
    }
    if (xml) info = imp.xmlInfo(xml);
    if (!info.parts.length) throw new Error('No parts found in that file.');
  } catch (e) {
    unbusy();
    toast(e.message || String(e), 7000);
    return;
  }

  // ---- dialog ----
  const dlg = $('#dlg-import');
  $('#imp-title').value = info.title || file.name.replace(/\.[^.]+$/, '');
  const sel = $('#imp-part');
  sel.innerHTML = '';
  const dupNames = new Set(info.parts.map((p) => p.name)).size < info.parts.length;
  info.parts.forEach((p, i) => {
    const label = (dupNames ? `${p.name} ${i + 1}` : p.name) + (p.notes != null ? ` (${p.notes} notes)` : '');
    sel.add(new Option(label, i));
  });
  let pick = info.parts.findIndex((p) => BRASS.test(p.name));
  if (vector) pick = 0;
  else if (fromOmr || pick < 0) {
    // a PDF split into several "parts" (e.g. a staff that divides into two lines):
    // the one with the most notes is the one that runs through the whole piece
    pick = info.parts.reduce((best, p, i) => ((p.notes || 0) > (info.parts[best].notes || 0) ? i : best), 0);
  }
  sel.value = String(pick);
  $('#imp-part-row').hidden = info.parts.length < 2;
  const updateHint = () => {
    const p = info.parts[+sel.value];
    let written = true, hint = '';
    if (vector) hint = 'Read directly from the notation inside the PDF, so it should match the sheet exactly.' + (info.parts.length > 1 ? ' Where the part splits into two staves, pick the upper or lower line.' : '');
    else if (fromOmr && info.parts.length > 1) hint = 'The PDF reader split the music into several lines. This happens where a part divides into two staves. The one with the most notes usually holds the whole piece. Check the notes look right before practising.';
    else if (fromOmr) hint = 'Read from a PDF/image: check the notes look right before practising.';
    else if (p.chrom === -2) hint = 'Detected a B♭ instrument: the notes are already written for cornet.';
    else if (p.chrom !== 0) hint = 'Detected a transposing instrument: practising the written notes (fingerings are the same).';
    else if (BRASS.test(p.name)) hint = '';
    else if (mscx) { written = false; hint = `"${p.name}" is in concert pitch, so it will be moved up a whole tone for cornet.`; }
    $$('input[name=pitch]').forEach((r) => (r.checked = r.value === (written ? 'written' : 'concert')));
    $('#imp-hint').textContent = hint;
  };
  sel.onchange = updateHint;
  updateHint();
  dlg.returnValue = '';
  dlg.showModal();
  await new Promise((r) => dlg.addEventListener('close', r, { once: true }));
  if (dlg.returnValue !== 'ok') return;

  try {
    const pi = +sel.value;
    const part = info.parts[pi];
    const res = mscx ? imp.keepPart(imp.mscxToMusicXml(mscx, pi), 'P1') : imp.keepPart(xml, part.id);
    const title = $('#imp-title').value.trim() || 'Untitled';
    const score = {
      id: crypto.randomUUID ? crypto.randomUUID() : String(Date.now()),
      title,
      part: info.parts.length > 1 ? part.name : (fromOmr ? '' : part.name || ''),
      xml: imp.setTitle(res.xml, title),
      concert: $('input[name=pitch]:checked').value === 'concert',
      created: Date.now(),
    };
    await lib.putScore(score);
    openScore(score.id);
  } catch (e) {
    console.error(e);
    toast('Import failed: ' + (e.message || e), 7000);
  }
}

let serverCheck = null;
const hasServer = () => (serverCheck ??= fetch('api/status', { cache: 'no-store' }).then((r) => r.ok).catch(() => false));

/** Read a PDF in the browser (no server): exact for PDFs from notation software, not for scans. */
async function readPdfInBrowser(file) {
  busy('Reading the notes from your sheet music', null, 'Reading the PDF…');
  try {
    const { readPdf } = await import('./vecread.js');
    const r = await readPdf(await file.arrayBuffer(), (p, msg) => { setBar(p); if (msg) $('#busy-sub').textContent = msg; });
    unbusy();
    return { xml: r.xml, reader: 'vector', summary: r };
  } catch (e) {
    unbusy();
    if (e.code === 'NO_MUSIC') throw new Error('This PDF can\'t be read: it is a scan or photo, or made with a program the reader doesn\'t know yet (MuseScore 4, Dorico). PDFs from Sibelius work; for MuseScore, upload the .mscz file instead.');
    throw new Error('Could not read this PDF: ' + (e.message || e));
  }
}

async function omr(file) {
  if (!(await hasServer())) {
    if (!/\.pdf$/i.test(file.name)) throw new Error('Photos of sheet music can only be read in the Mac version. Use a PDF, MuseScore or MusicXML file.');
    return readPdfInBrowser(file);
  }
  const title = 'Reading the notes from your sheet music';
  busy(title, 0.01, 'Sending the file…');
  let r;
  try {
    r = await fetch('api/omr?name=' + encodeURIComponent(file.name), { method: 'POST', body: file });
  } catch {
    unbusy();
    throw new Error('Could not reach the local server. Start the app with start.command to read PDFs.');
  }
  const fail = async (resp, dflt) => {
    let msg = dflt;
    try { msg = (await resp.json()).error || msg; } catch {}
    unbusy();
    throw new Error(msg);
  };
  if (!r.ok) await fail(r, 'Could not read the notes from that file.');
  const { job } = await r.json();

  // poll the server; between updates, let the bar creep forward so it never looks stuck
  const t0 = performance.now();
  let st = { state: 'running', progress: 0.02, stage: 'Starting the PDF reader…', pages: 0 };
  let shown = 0.01, lastTarget = 0, lastChange = performance.now();
  let alive = true;
  const animate = () => {
    if (!alive) return;
    const target = st.progress;
    if (target !== lastTarget) { lastTarget = target; lastChange = performance.now(); }
    const pageShare = st.pages ? 0.88 / st.pages : 0.1;
    const creep = Math.min(pageShare * 0.9, ((performance.now() - lastChange) / 1000) * 0.004);
    const goal = Math.min(0.99, target + creep);
    shown += (goal - shown) * 0.1;
    setBar(shown);
    const secs = Math.round((performance.now() - t0) / 1000);
    $('#busy-sub').textContent = `${st.stage}  ·  ${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
    requestAnimationFrame(animate);
  };
  $('#busy-text').textContent = title;
  requestAnimationFrame(animate);
  try {
    while (st.state === 'running') {
      await sleep(600);
      const s = await fetch(`api/omr/${job}`);
      if (!s.ok) await fail(s, 'Lost track of the PDF reader.');
      st = await s.json();
    }
  } catch (e) {
    alive = false;
    unbusy();
    throw e.message ? e : new Error('Could not reach the local server.');
  }
  alive = false;
  if (st.state === 'error') { unbusy(); throw new Error(st.error || 'Could not read the notes from that file.'); }
  setBar(1);
  $('#busy-sub').textContent = 'Done';
  const res = await fetch(`api/omr/${job}/result`);
  if (!res.ok) await fail(res, 'Could not fetch the result.');
  const n = +(res.headers.get('X-Movements') || 1);
  const reader = res.headers.get('X-Reader') || 'omr';
  let summary = {};
  try { summary = JSON.parse(res.headers.get('X-Summary') || '{}'); } catch {}
  const isXml = res.headers.get('X-Format') === 'musicxml';
  const buf = await res.arrayBuffer();
  unbusy();
  if (n > 1) toast(`The PDF had ${n} pieces; only the first was imported.`, 6000);
  const xml = isXml ? new TextDecoder().decode(buf) : await imp.unzipMxl(buf);
  return { xml, reader, summary };
}

// ======================= practice screen =======================
let openToken = 0;
async function openScore(id) {
  const token = ++openToken;
  const r = await lib.getScore(id);
  if (!r || token !== openToken) return;
  stop(false);
  rec = r;
  $('#library').hidden = true;
  $('#practice').hidden = false;
  $('#p-title').textContent = rec.title + (rec.part ? ` · ${rec.part}` : '');
  if (!osmd) {
    osmd = new opensheetmusicdisplay.OpenSheetMusicDisplay('osmd', {
      autoResize: false, backend: 'svg', drawTitle: true, drawSubtitle: true, drawComposer: true,
      drawLyricist: false, drawCredits: false, drawPartNames: false, drawPartAbbreviations: false,
      drawMeasureNumbers: true, followCursor: true,
      cursorsOptions: [{ type: 0, color: '#c08a1e', alpha: 0.45, follow: true }],
    });
  }
  if (!(await loadView(`Opening ${rec.title}`)) || token !== openToken) return;
  // the sheet's tempo is in quarter notes; the BPM box counts the beat of the time signature
  const ts0 = osmd.Sheet.SourceMeasures[0]?.ActiveTimeSignature;
  const sheetBpm = Math.round((osmd.Sheet.DefaultStartTempoInBpm || 0) * ((ts0?.Denominator || 4) / 4));
  $('#bpm').value = rec.bpm || (sheetBpm >= 30 && sheetBpm <= 320 ? sheetBpm : 90);
  const last = lastBarNo();
  $('#bar-from').value = 1;
  $('#bar-to').value = last;
  paintPassages();
  applyPassageTempo();
  const ts = osmd.Sheet.SourceMeasures[0]?.ActiveTimeSignature;
  $('#bpm-label').textContent = (ts && ts.Denominator === 8 ? '♪' : ts && ts.Denominator === 2 ? '𝅗𝅥' : '♩') + ' =';
  resetMarks();
  showTarget(events[0]);
  $('#fb').textContent = ''; $('#fb').className = 'fb';
  $('#st-acc').textContent = rec.best ? `Best ${rec.best.acc}% @ ${rec.best.bpm}` : '–';
  $('#st-streak').textContent = '';
  rec.lastPlayed = Date.now();
  lib.putScore(rec);
}

/** The score as shown (repaired, and transposed if it was imported in concert pitch). */
const displayXml = () => {
  const fixed = imp.repairXml(rec.xml);
  return rec.concert ? imp.transposeXml(fixed, 2) : fixed;
};

/** Load, draw and analyse the current score. Returns false if it failed. */
async function loadView(title) {
  busy(title, 0.05, 'Preparing the score…');
  try {
    await nextFrame();
    const xml = displayXml();
    badBars = checkBars(xml);
    busy(title, 0.2, 'Reading the notes…');
    await nextFrame();
    await osmd.load(xml);
    busy(title, 0.45, 'Drawing the sheet music…');
    await nextFrame();
    render();
    busy(title, 0.85, 'Working out fingerings…');
    await nextFrame();
    buildTimeline(xml);
    addLabels();
    setBar(1);
  } catch (e) {
    console.error(e);
    unbusy();
    toast('Could not show this music: ' + (e.message || e), 8000);
    return false;
  }
  unbusy();
  const last = lastBarNo();
  $('#bar-from').max = last;
  $('#bar-to').max = last;
  const chip = $('#bad-chip');
  chip.hidden = badBars.size === 0;
  chip.textContent = `⚠ ${badBars.size} bar${badBars.size === 1 ? '' : 's'} to check`;
  return true;
}

/** Dashed red box around bars whose notes don't add up. Click one to fix it. */
function drawBadBars() {
  const svg = $('#osmd svg');
  if (!svg) return;
  svg.querySelectorAll('.bad-bar').forEach((e) => e.remove());
  for (const i of badBars.keys()) {
    try {
      const st = osmd.GraphicSheet.MeasureList[i]?.[0]?.getVFStave();
      if (!st) continue;
      const r = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
      r.setAttribute('x', st.getX()); r.setAttribute('y', st.getYForLine(0) - 14);
      r.setAttribute('width', st.getWidth()); r.setAttribute('height', st.getYForLine(4) - st.getYForLine(0) + 28);
      r.setAttribute('rx', 6); r.setAttribute('class', 'bad-bar');
      const t = document.createElementNS('http://www.w3.org/2000/svg', 'title');
      t.textContent = `Bar ${i + 1}: the notes don't add up. Click to fix.`;
      r.appendChild(t);
      r.addEventListener('click', () => openEditor(i));
      svg.appendChild(r);
    } catch {}
  }
}

// ======================= editor =======================
let editor = null;
function openEditor(barIndex) {
  if (!rec) return;
  stop(false);
  if (!editor) {
    editor = new Editor({
      container: $('#edit-osmd'),
      dock: $('#edit-dock'),
      getZoom: () => S.zoom,
      toast,
      onSave: (xml) => {
        rec.xml = xml;
        rec.concert = false; // the edited copy is already in cornet pitch
        rec.userEdited = true;
        lib.putScore(rec);
        const n = checkBars(xml).size;
        $('#bad-chip').hidden = n === 0;
        $('#bad-chip').textContent = `⚠ ${n} bar${n === 1 ? '' : 's'} to check`;
      },
      onClose: async () => {
        $('#practice').classList.remove('editing');
        $('#osmd').hidden = false;
        $('#btn-edit').innerHTML = '✎<span class="wide-only"> Edit notes</span>';
        if (await loadView('Updating the score')) {
          const last = lastBarNo();
          if (+$('#bar-to').value > last) $('#bar-to').value = last;
          if (+$('#bar-from').value > last) $('#bar-from').value = 1;
          resetMarks();
          showTarget(events[0]);
        }
      },
      playNotes: (list) => {
        const secPerQ = 60 / Math.max(20, +$('#bpm').value || 90);
        let t = audio().currentTime + 0.05;
        for (const n of list) {
          if (n.midi != null) playNote(soundMidi(n.midi), t, n.q * secPerQ, 0.25);
          t += n.q * secPerQ;
        }
        return t - audio().currentTime;
      },
    });
  }
  $('#practice').classList.add('editing');
  $('#osmd').hidden = true;
  $('#btn-edit').innerHTML = '♪<span class="wide-only"> Back to practice</span>';
  const start = barIndex ?? (badBars.size ? Math.min(...badBars.keys()) : Math.max(0, (+$('#bar-from').value || 1) - 1));
  editor.open(displayXml(), start, rec.id);
}

function render() {
  osmd.zoom = S.zoom;
  osmd.render();
  osmd.cursor.reset();
  osmd.cursor.show();
  $('#osmd').classList.toggle('no-labels', !S.labels);
}

/** Bar order with repeats and 1st/2nd endings followed. */
function playOrder(xmlText, n) {
  const doc = new DOMParser().parseFromString(xmlText, 'application/xml');
  const ms = [...doc.querySelectorAll('score-partwise > part')][0]?.querySelectorAll(':scope > measure') || [];
  const fwd = [], bwd = [], ending = [];
  let open = null;
  ms.forEach((m, i) => {
    for (const bl of m.querySelectorAll(':scope > barline')) {
      const rep = bl.querySelector('repeat');
      if (rep?.getAttribute('direction') === 'forward') fwd[i] = true;
      if (rep?.getAttribute('direction') === 'backward') bwd[i] = parseInt(rep.getAttribute('times') || '2', 10) || 2;
      const e = bl.querySelector('ending');
      if (e && e.getAttribute('type') === 'start') open = (e.getAttribute('number') || '1').split(/[,\s]+/).map(Number).filter(Boolean);
      if (open) ending[i] = open;
      if (e && e.getAttribute('type') !== 'start') open = null;
    }
    if (open) ending[i] = open;
  });
  const order = [];
  let i = 0, start = 0, pass = 1, inEnding = false, jumped = false, guard = 0;
  const count = {};
  while (i < n && guard++ < 20000) {
    if (fwd[i] && !jumped) { start = i; pass = 1; }
    const e = ending[i];
    if (e) {
      inEnding = true;
      if (!e.includes(pass)) { jumped = false; i++; continue; }
    } else if (inEnding) {
      inEnding = false;
      if (!jumped) { pass = 1; start = i; } // walked past the endings: new section
    }
    jumped = false;
    order.push(i);
    if (bwd[i]) {
      count[i] = (count[i] || 0) + 1;
      if (count[i] < bwd[i]) { pass++; i = start; jumped = true; continue; }
      if (!e) { start = i + 1; pass = 1; }
    }
    i++;
  }
  return order;
}

/** Walk the score with OSMD's iterator, then lay the bars out in playing order. */
function buildTimeline(xmlText) {
  steps = []; events = [];
  const sheet = osmd.Sheet;
  const it = sheet.MusicPartManager.getIterator();
  const linear = [];
  let guard = 0;
  while (!it.EndReached && guard++ < 200000) {
    const q = it.currentTimeStamp.RealValue * 4;
    const m = it.CurrentMeasureIndex;
    const step = { q, m, si: linear.length, note: null };
    const all = (it.CurrentVoiceEntries || []).filter((v) => !v.Notes.every((n) => n.IsCueNote));
    const ves = all.filter((v) => !v.IsGrace)
      .sort((a, b) => (a.ParentVoice?.VoiceId ?? 0) - (b.ParentVoice?.VoiceId ?? 0));
    // grace notes (small notes before the beat), first voice only, in written order
    const v0 = ves[0]?.ParentVoice?.VoiceId;
    const graces = all.filter((v) => v.IsGrace && (v0 == null || v.ParentVoice?.VoiceId === v0)).map((v) => {
      const ns = v.Notes.filter((n) => n.Pitch && !n.isRest());
      if (!ns.length) return null;
      const top = ns.reduce((a, b) => (b.Pitch.getHalfTone() > a.Pitch.getHalfTone() ? b : a));
      const midi = top.Pitch.getHalfTone() + 12;
      return { midi, durQ: 0, note: top, fing: fingeringsFor(midi), name: noteName(top.Pitch) };
    }).filter(Boolean);
    for (const ve of ves) {
      const ns = ve.Notes.filter((n) => n.Pitch && !n.isRest());
      if (!ns.length) continue;
      const top = ns.reduce((a, b) => (b.Pitch.getHalfTone() > a.Pitch.getHalfTone() ? b : a));
      const tie = top.NoteTie;
      if (tie && tie.StartNote && tie.StartNote !== top) { step.tieCont = true; break; }
      const midi = top.Pitch.getHalfTone() + 12;
      let durQ = top.Length.RealValue * 4;
      if (tie && tie.Notes?.length) durQ = tie.Notes.reduce((s, n) => s + n.Length.RealValue * 4, 0);
      step.note = { midi, durQ, note: top, fing: fingeringsFor(midi), name: noteName(top.Pitch), graces };
      break;
    }
    linear.push(step);
    it.moveToNext();
  }
  // group by bar, then play the bars in order (repeats expanded)
  const n = sheet.SourceMeasures.length;
  const byBar = Array.from({ length: n }, () => []);
  linear.forEach((s) => byBar[s.m]?.push(s));
  const order = xmlText ? playOrder(xmlText, n) : [...Array(n).keys()];
  let barPq = 0;
  for (const m of order) {
    const sm = sheet.SourceMeasures[m];
    const startQ = sm.AbsoluteTimestamp.RealValue * 4;
    for (const s of byBar[m]) {
      const step = { q: s.q, m, si: s.si, pq: barPq + (s.q - startQ), ev: null };
      if (s.note) {
        const gs = s.note.graces || [];
        gs.forEach((g, k) => events.push({ ...g, m, pq: step.pq, step: steps.length, i: events.length, suspect: badBars.has(m), grace: gs.length - k }));
        step.ev = { ...s.note, m, pq: step.pq, step: steps.length, i: events.length, suspect: badBars.has(m) };
        events.push(step.ev);
      }
      steps.push(step);
    }
    barPq += sm.Duration.RealValue * 4;
  }
  steps.endPq = barPq;
}

/** Put the OSMD cursor on linear step `si`. */
function cursorTo(si) {
  osmd.cursor.reset();
  for (let i = 0; i < si; i++) osmd.cursor.iterator.moveToNext();
  osmd.cursor.update();
  osmd.cursor.show();
}

function gnoteEl(note) {
  try { return osmd.EngravingRules.GNote(note)?.getSVGGElement() || null; } catch { return null; }
}

function addLabels() {
  $$('.fing-label').forEach((x) => x.remove());
  const done = new Set();
  for (const ev of events) {
    if (!ev.fing || ev.grace || done.has(ev.note)) continue;
    done.add(ev.note);
    const gn = osmd.EngravingRules.GNote(ev.note);
    const el = gnoteEl(ev.note);
    if (!el || !el.ownerSVGElement) continue;
    const bb = el.getBBox();
    // same baseline under the staff; only notes below the staff (stems up) push it lower
    let y = bb.y + bb.height + 14;
    try {
      const base = gn.parentVoiceEntry.parentStaffEntry.parentMeasure.getVFStave().getYForLine(4) + 24;
      y = ev.midi < 64 ? Math.max(base, y) : base;
    } catch {}
    const t = document.createElementNS('http://www.w3.org/2000/svg', 'text');
    t.setAttribute('x', bb.x + bb.width / 2);
    t.setAttribute('y', y);
    t.setAttribute('text-anchor', 'middle');
    t.setAttribute('class', 'fing-label');
    t.textContent = ev.fing.primary;
    el.ownerSVGElement.appendChild(t);
  }
  drawBadBars();
}

const COLORS = { ok: '#1a9d4b', early: '#d98a00', late: '#d98a00', bad: '#d23a2f', retry: '#d98a00' };
function mark(ev, verdict) {
  const c = verdict ? COLORS[verdict] : '';
  const notes = ev.note.NoteTie?.Notes?.length ? ev.note.NoteTie.Notes : [ev.note];
  for (const n of notes) {
    const el = gnoteEl(n);
    if (el) el.querySelectorAll('path, rect').forEach((p) => { p.style.fill = c; p.style.stroke = c; });
  }
}
function resetMarks() { events.forEach((ev) => mark(ev, null)); }

function showTarget(ev) {
  const note = $('#t-note'), fing = $('#t-fing');
  if (!ev) { note.textContent = '–'; fing.innerHTML = ''; return; }
  note.textContent = ev.name;
  if (!ev.fing) { fing.innerHTML = '<span class="small muted">out of range</span>'; return; }
  if (!S.showTarget) { fing.innerHTML = ''; return; }
  const c = ev.fing.primary;
  fing.innerHTML = [1, 2, 3].map((v) => `<i class="${c.includes(String(v)) ? 'on' : ''}" title="valve ${v}"></i>`).join('');
}

function setFeedback(text, cls) {
  const fb = $('#fb');
  fb.textContent = text;
  fb.className = 'fb ' + (cls || '');
}

// ======================= passages (last tempo per bar range) =======================
const passageKey = (from, to) => `${from}-${to}`;
const lastBarNo = () => (steps.length ? steps[steps.length - 1].m + 1 : 1);
const passageName = (p) => (p.from === 1 && p.to === lastBarNo() ? 'Whole piece' : `Bars ${p.from}–${p.to}`);

function paintPassages() {
  const sel = $('#passages');
  const list = Object.values(rec?.passages || {}).sort((a, b) => b.at - a.at).slice(0, 15);
  sel.innerHTML = '';
  sel.add(new Option(list.length ? 'Recent passages…' : 'No passages yet', ''));
  for (const p of list) {
    sel.add(new Option(`${passageName(p)} · ${p.bpm} bpm${p.acc != null ? ` · ${p.acc}%` : ''}`, passageKey(p.from, p.to)));
  }
  sel.disabled = !list.length;
}

/** If these bars were practised before, bring back the tempo used last time. */
function applyPassageTempo() {
  const from = parseInt($('#bar-from').value, 10), to = parseInt($('#bar-to').value, 10);
  const p = rec?.passages?.[passageKey(from, to)];
  if (p) {
    $('#bpm').value = p.bpm;
    $('#bpm-hint').textContent = `Last time: ${p.bpm} bpm${p.acc != null ? `, ${p.acc}% right` : ''}, ${new Date(p.at).toLocaleDateString()}`;
  } else {
    $('#bpm-hint').textContent = '';
  }
}

function rememberPassage(from, to, bpm, acc) {
  rec.passages = rec.passages || {};
  const key = passageKey(from, to);
  const old = rec.passages[key] || {};
  // an accuracy only belongs to the tempo it was played at
  rec.passages[key] = { from, to, bpm, at: Date.now(), acc: acc ?? (old.bpm === bpm ? old.acc : undefined) };
  lib.putScore(rec);
  paintPassages();
}

// ======================= running =======================
function barRange() {
  const lastBar = steps.length ? steps[steps.length - 1].m + 1 : 1;
  let from = Math.max(1, Math.min(lastBar, parseInt($('#bar-from').value, 10) || 1));
  let to = Math.max(1, Math.min(lastBar, parseInt($('#bar-to').value, 10) || lastBar));
  if (to < from) [from, to] = [to, from];
  $('#bar-from').value = from; $('#bar-to').value = to;
  const a = steps.findIndex((s) => s.m >= from - 1);
  let b = a;
  while (b + 1 < steps.length && steps[b + 1].m <= to - 1 && steps[b + 1].m >= from - 1) b++;
  return { a, b, from, to };
}

function measureVisits(a, b) {
  // ordered list of measures passed through (handles repeats), with play-start positions
  const visits = [];
  for (let i = a; i <= b; i++) {
    const s = steps[i], prev = steps[i - 1];
    if (i === a || s.m !== prev.m || s.q < prev.q) {
      const sm = osmd.Sheet.SourceMeasures[s.m];
      const startQ = sm.AbsoluteTimestamp.RealValue * 4;
      visits.push({ m: s.m, pq: s.pq - (s.q - startQ), lenQ: sm.Duration.RealValue * 4, ts: sm.ActiveTimeSignature });
    }
  }
  return visits;
}

function start(opts = {}) {
  if (!steps.length || !events.length) { toast('No notes found in this score.'); return; }
  audio();
  document.activeElement?.blur?.();
  const bpm = Math.max(20, Math.min(320, parseInt($('#bpm').value, 10) || 90));
  $('#bpm').value = bpm;
  rec.bpm = bpm;
  const { a, b, from, to } = barRange();
  if (a < 0) return;

  const firstTs = osmd.Sheet.SourceMeasures[0].ActiveTimeSignature;
  const beatQ = 4 / (firstTs?.Denominator || 4);
  const secPerQ = 60 / bpm / beatQ;
  const base = steps[a].pq;
  const endPq = b + 1 < steps.length ? steps[b + 1].pq : steps.endPq;
  const t = (pq) => (pq - base) * secPerQ;

  const segEvents = events.filter((e) => e.step >= a && e.step <= b);
  segEvents.forEach((e, i) => { e.t = t(e.pq); e.waited = false; e.si = i; });
  for (let i = 0; i < segEvents.length; i++) {
    const e = segEvents[i];
    if (!e.grace) continue;
    const main = segEvents.slice(i).find((x) => !x.grace);
    let p = i - 1; while (p >= 0 && segEvents[p].grace) p--;
    const room = main ? (p >= 0 ? main.t - segEvents[p].t : 0.6) : 0;
    const n = e.grace + (i - p - 1); // graces in this group
    const g = Math.min(0.075, (room * 0.5) / Math.max(1, n));
    e.t = (main ? main.t : e.t) - e.grace * g;
    e.durQ = g / secPerQ;
  }
  const segSteps = [];
  for (let i = a; i <= b; i++) { steps[i].t = t(steps[i].pq); segSteps.push(i); }

  // metronome clicks
  const clicks = [];
  const visits = measureVisits(a, b);
  for (const v of visits) {
    const den = v.ts?.Denominator || 4, num = v.ts?.Numerator || 4;
    const bq = 4 / den;
    const nominal = num * bq;
    for (let k = 0; k < num; k++) {
      const pos = v.pq + v.lenQ - nominal + k * bq; // align from the end so pickup bars line up
      if (pos < v.pq - 1e-6) continue;
      clicks.push({ t: t(pos), accent: k === 0 && v.lenQ >= nominal - 1e-6 });
    }
  }
  // count-in in the time signature of the bar the passage starts in
  const segTs = osmd.Sheet.SourceMeasures[steps[a].m].ActiveTimeSignature || firstTs;
  const segBeatQ = 4 / (segTs?.Denominator || 4);
  const countBeats = (opts.noCountIn ? 0 : S.countIn) * (segTs?.Numerator || 4);
  const secPerBeat = segBeatQ * secPerQ;
  for (let k = 0; k < countBeats; k++) clicks.push({ t: -(countBeats - k) * secPerBeat, accent: k % (segTs?.Numerator || 4) === 0, countIn: true });
  clicks.sort((x, y) => x.t - y.t);

  const mode = S.mode;
  // a loop pass starts exactly where the previous one ended, so the beat never stumbles
  const startPerf = opts.startPerf ?? performance.now() + 120 + countBeats * secPerBeat * 1000;

  cursorTo(steps[a].si);

  if (!opts.keepMarks) segEvents.forEach((ev) => mark(ev, null));
  const prevStats = opts.stats;
  run = {
    mode, a, b, from, to, secPerQ, startPerf, pausedMs: 0, pauseStart: null, bpm, carry: opts.carry || [],
    endT: t(endPq), segEvents, clicks, clickIdx: 0,
    cursorStep: a, guideIdx: 0, onsetIdx: 0, judgeIdx: 0, current: null, released: true,
    stats: prevStats || { total: 0, ok: 0, early: 0, late: 0, bad: 0, retry: 0, streak: 0, bestStreak: 0, perBar: {} },
    passes: (opts.passes || 0) + 1,
  };
  if (!opts.carry) history = [{ p: -1e12, c: comboOf(valves) }];
  if (S.mysound && mode !== 'listen' && !opts.carry) { live.stop(); live.start(0.22); }
  $('#btn-start').innerHTML = 'Stop <kbd>Space</kbd>';
  $('#btn-start').classList.add('running');
  if (!opts.stats) { $('#st-acc').textContent = '–'; $('#st-streak').textContent = ''; }
  setFeedback(countBeats ? 'Get ready…' : '', 'cue');
  run.countBeats = countBeats;
  run.secPerBeat = secPerBeat;
  showTarget(segEvents[0]);
  run.timer = setInterval(tick, 10);
  tick();
}

function songNow() {
  const p = run.pauseStart ?? performance.now();
  return (p - run.startPerf - run.pausedMs) / 1000;
}
const evPerf = (ev) => run.startPerf + run.pausedMs + ev.t * 1000;

function tick() {
  if (!run) return;
  const now = songNow();
  const LOOK = 0.12;

  // --- metronome (count-in always, the rest if enabled)
  while (run.clickIdx < run.clicks.length && run.clicks[run.clickIdx].t < now + LOOK) {
    const c = run.clicks[run.clickIdx++];
    if (run.mode === 'wait' && !c.countIn && pendingWait() && c.t > pendingWait().t + 0.001) { run.clickIdx--; break; }
    if (c.countIn || S.metro) click(perfToCtx(run.startPerf + run.pausedMs + c.t * 1000), c.accent);
  }

  // count-in: show the beats
  if (run.countBeats && now < 0) {
    const beat = run.countBeats - Math.ceil(-now / run.secPerBeat - 1e-6) + 1;
    if (beat >= 1 && beat !== run.shownBeat) { run.shownBeat = beat; setFeedback(String(beat), 'cue'); }
  } else if (run.countBeats && run.shownBeat && now >= 0) { run.shownBeat = 0; setFeedback('', ''); }

  // --- melody guide / listen (scheduled ahead, except in wait mode)
  const guideOn = run.mode === 'listen' || S.guide;
  if (run.mode !== 'wait') {
    while (run.guideIdx < run.segEvents.length && run.segEvents[run.guideIdx].t < now + LOOK) {
      const ev = run.segEvents[run.guideIdx++];
      if (guideOn) playNote(soundMidi(ev.midi), perfToCtx(evPerf(ev)), ev.durQ * run.secPerQ, run.mode === 'listen' ? 0.25 : 0.13);
    }
  }

  // --- wait mode: stop the clock at a note until it's fingered right
  if (run.mode === 'wait') {
    const ev = pendingWait();
    if (ev && now >= ev.t) {
      if (!ev.fing || ev.suspect || accepts(ev, comboOf(valves))) {
        resolveWait(ev, !ev.waited);
      } else if (run.pauseStart == null) {
        run.pauseStart = performance.now();
        ev.waited = true;
        mark(ev, 'bad');
        setFeedback(S.showTarget ? `Finger ${ev.name}: ${prettyCombo(ev.fing.primary)}` : `Finger ${ev.name}`, 'cue');
        live.release();
      }
    }
  }

  // --- cursor
  while (run.cursorStep < run.b && steps[run.cursorStep + 1].t <= songNow()) {
    const from = steps[run.cursorStep].si, to = steps[run.cursorStep + 1].si;
    if (to === from + 1) osmd.cursor.next();
    else cursorTo(to); // repeat: jump back
    run.cursorStep++;
  }

  // --- onsets: your own sound + next target
  if (run.mode !== 'wait') {
    while (run.onsetIdx < run.segEvents.length && run.segEvents[run.onsetIdx].t <= now) {
      onset(run.segEvents[run.onsetIdx++]);
    }
  }
  if (run.held && run.held === run.current && !run.released
      && performance.now() > evPerf(run.held) + S.offset + lateFor(run.held)) {
    const ev = run.held; run.held = null;
    if (S.mysound) live.articulate(soundMidi(soundingWritten(ev.midi, comboOf(valves))), 0);
  }
  if (run.current && !run.released && songNow() > run.current.t + run.current.durQ * run.secPerQ * 0.94) {
    live.release();
    run.released = true;
  }

  // --- judging (play along)
  while (run.carry.length && performance.now() >= run.carry[0].center + run.carry[0].L) {
    const c = run.carry.shift();
    judge(c.ev, c.center, c.W, c.prevCenter, c.L);
  }
  if (run.mode === 'play') {
    while (run.judgeIdx < run.segEvents.length) {
      const ev = run.segEvents[run.judgeIdx];
      if (performance.now() < evPerf(ev) + S.offset + lateFor(ev)) break;
      judge(ev);
      run.judgeIdx++;
    }
  }

  // --- end (a loop hands over just before the end so the next pass can schedule ahead)
  const looping = $('#loop').checked && run.mode === 'play';
  if (looping && now > run.endT - 0.1) { finishPass(); return; }
  const allJudged = run.mode !== 'play' || (run.judgeIdx >= run.segEvents.length && !run.carry.length);
  if (now > run.endT + 0.25 && (run.mode !== 'wait' || !pendingWait()) && allJudged) finishPass();
}

function onset(ev) {
  run.current = ev;
  run.released = false;
  if (S.mysound && run.mode !== 'listen') {
    const combo = comboOf(valves);
    if (!ev.fing || accepts(ev, combo)) { run.held = null; live.articulate(soundMidi(soundingWritten(ev.midi, combo)), perfToCtx(evPerf(ev))); }
    else {
      // fingers not there yet: stay silent and start the note the moment they are,
      // so a late finger never sounds as a wrong note that then jumps
      run.held = ev;
      live.release(perfToCtx(evPerf(ev)));
    }
  }
  const i = ev.si;
  showTarget(run.segEvents[i + 1] && run.mode !== 'listen' ? run.segEvents[i + 1] : ev);
  if (run.mode === 'listen') showTarget(ev);
}

function pendingWait() { return run.segEvents[run.judgeIdx] || null; }

function resolveWait(ev, firstTry) {
  if (run.pauseStart != null) {
    run.pausedMs += performance.now() - run.pauseStart;
    run.pauseStart = null;
  }
  run.judgeIdx++;
  onset(ev);
  if (S.guide) playNote(soundMidi(ev.midi), audio().currentTime, ev.durQ * run.secPerQ, 0.13);
  if (!ev.fing || ev.suspect) return;
  record(ev, firstTry ? 'ok' : 'retry');
}

function windowFor(ev) {
  let w = WINDOW_MS[S.timing] || 120;
  const i = ev.si;
  if (ev.grace) return Math.max(w, 120);
  let p = i - 1; while (p >= 0 && run.segEvents[p].grace) p--;
  let q = i + 1; while (q < run.segEvents.length && run.segEvents[q].grace) q++;
  const prev = run.segEvents[p], next = run.segEvents[q];
  if (prev) w = Math.min(w, (ev.t - prev.t) * 1000 * 0.45);
  if (next) w = Math.min(w, (next.t - ev.t) * 1000 * 0.45);
  return Math.max(w, 35);
}

/** How late a press may come and still count for this note (as "late"):
 *  most of the way to the next note, so one slow finger is never also
 *  blamed on the note after it. */
function lateFor(ev) {
  const W = windowFor(ev);
  if (ev.grace) {
    // a grace counts if its fingering shows up any time up to its main note
    const main = run.segEvents.slice(ev.si).find((x) => !x.grace);
    return main ? Math.max(30, (main.t - ev.t) * 1000 + windowFor(main) * 0.5) : W;
  }
  const next = run.segEvents[ev.si + 1]; // may be the next note's grace
  const gap = next ? (next.t - ev.t) * 1000 : ev.durQ * run.secPerQ * 1000;
  return Math.max(W, Math.min(gap * 0.8, 700));
}

/** True when a rest comes right before this note (or its graces): then the
 *  valves may be set early, ready for the entry, without counting as early. */
function afterBreak(ev) {
  let i = ev.si;
  while (i > 0 && run.segEvents[i - 1].grace) i--;
  const prev = run.segEvents[i - 1];
  if (!prev) return true;
  const first = run.segEvents[i];
  return first.t - (prev.t + prev.durQ * run.secPerQ) > 0.03;
}

function judge(ev, center = evPerf(ev) + S.offset, W = windowFor(ev), prevCenter, L = lateFor(ev)) {
  if (!ev.fing || ev.suspect) return; // out of range, or in a bar that needs checking
  const lo = center - W, hi = center + L;
  // valve states during the window (the first one may have started before it)
  let k = history.length - 1;
  while (k > 0 && history[k].p > lo) k--;
  const states = [];
  for (let j = k; j < history.length && history[j].p <= hi; j++) states.push(history[j]);
  const hit = states.find((s) => accepts(ev, s.c));
  let verdict = 'bad';
  if (hit) {
    if (hit.p >= lo) {
      const d = hit.p - center;
      verdict = Math.abs(d) <= W * 0.5 ? 'ok' : d < 0 ? (afterBreak(ev) ? 'ok' : 'early') : 'late';
    } else {
      const prev = run.segEvents[ev.si - 1];
      const pc = prevCenter ?? (prev ? evPerf(prev) + S.offset : null);
      verdict = prev && hit.p > pc && !accepts(prev, hit.c) && !afterBreak(ev) ? 'early' : 'ok';
    }
  }
  const pressed = states.length ? states[states.length - 1].c : comboOf(valves);
  record(ev, verdict, pressed);
}

function record(ev, verdict, pressed) {
  const st = run.stats;
  st.total++;
  if (verdict === 'bad' || verdict === 'retry') {
    st[verdict]++;
    st.streak = 0;
    st.perBar[ev.m] = (st.perBar[ev.m] || 0) + 1;
  } else {
    st.ok++;
    if (verdict !== 'ok') st[verdict]++;
    st.streak++;
    st.bestStreak = Math.max(st.bestStreak, st.streak);
  }
  mark(ev, verdict);
  const msg = {
    ok: '✓', early: 'Early', late: 'Late', retry: 'Got it',
    bad: `✗ ${ev.name} is ${prettyCombo(ev.fing.primary)}${pressed != null ? ` (you had ${prettyCombo(pressed)})` : ''}`,
  }[verdict];
  setFeedback(msg, verdict === 'ok' ? 'ok' : verdict === 'bad' ? 'bad' : 'warn');
  $('#st-acc').textContent = `${Math.round((100 * st.ok) / st.total)}%  (${st.ok}/${st.total})`;
  $('#st-streak').textContent = `Streak ${st.streak}`;
}

function finishPass() {
  if ($('#loop').checked && run.mode !== 'listen') {
    const old = run;
    clearInterval(old.timer);
    // notes of this pass that can't be judged yet are judged during the next pass
    const carry = [...old.carry];
    if (old.mode === 'play') {
      for (let i = old.judgeIdx; i < old.segEvents.length; i++) {
        const ev = old.segEvents[i], prev = old.segEvents[i - 1];
        carry.push({ ev, center: evPerf(ev) + S.offset, W: windowFor(ev), L: lateFor(ev), prevCenter: prev ? evPerf(prev) + S.offset : null });
      }
    }
    const next = old.mode === 'play' ? old.startPerf + old.pausedMs + old.endT * 1000 : undefined;
    run = null;
    start({ noCountIn: true, stats: old.stats, passes: old.passes, startPerf: next, carry: old.mode === 'play' ? carry : undefined });
    return;
  }
  stop(true);
}

function stop(showResults = true) {
  if (!run) return;
  clearInterval(run.timer);
  live.stop();
  const r = run;
  run = null;
  $('#btn-start').innerHTML = 'Start <kbd>Space</kbd>';
  $('#btn-start').classList.remove('running');
  // remember this passage's tempo once something was actually played
  const played = r.stats.total > 0 || (r.mode === 'listen' && performance.now() - r.startPerf > 3000);
  if (played && rec) {
    rememberPassage(r.from, r.to, r.bpm, r.mode !== 'listen' && r.stats.total > 0 ? Math.round((100 * r.stats.ok) / r.stats.total) : undefined);
    applyPassageTempo();
  }
  setFeedback('', '');
  if (showResults && r.mode !== 'listen' && r.stats.total > 0) results(r);
}

function restart() {
  if (run) stop(false);
  start();
}

async function results(r) {
  const st = r.stats;
  const acc = Math.round((100 * st.ok) / st.total);
  const bpm = r.bpm;
  $('#r-head').textContent = acc >= 95 ? 'Excellent!' : acc >= 80 ? 'Nice work' : acc >= 60 ? 'Getting there' : 'Keep at it';
  $('#r-acc').textContent = `${acc}%`;
  const items = [
    `${st.ok} of ${st.total} notes right${r.mode === 'wait' ? ' first time' : ''}`,
    st.early || st.late ? `${st.early} early, ${st.late} late` : null,
    `Best streak: ${st.bestStreak}`,
    `Tempo: ${bpm} bpm${r.passes > 1 ? `, ${r.passes} times through` : ''}`,
  ].filter(Boolean);
  $('#r-list').innerHTML = items.map((x) => `<li>${x}</li>`).join('');
  const weak = Object.entries(st.perBar).sort((x, y) => y[1] - x[1]).slice(0, 3);
  $('#r-weak').innerHTML = weak.length ? `<p class="muted small">Most mistakes in bar${weak.length > 1 ? 's' : ''} ${weak.map(([m, n]) => `${+m + 1} (${n})`).join(', ')}</p>` : '';
  $('#r-weak-btn').hidden = !weak.length;
  // save best (only full-tempo "play along" counts as a record)
  if (r.mode === 'play' && r.a === 0 && r.b === steps.length - 1 && st.total >= 4) {
    if (!rec.best || acc > rec.best.acc || (acc === rec.best.acc && bpm > rec.best.bpm)) rec.best = { acc, bpm, at: Date.now() };
  }
  lib.putScore(rec);
  const dlg = $('#dlg-results');
  dlg.returnValue = '';
  dlg.showModal();
  await new Promise((res) => dlg.addEventListener('close', res, { once: true }));
  if (dlg.returnValue === 'again') start();
  else if (dlg.returnValue === 'weak' && weak.length) {
    const bars = Object.keys(st.perBar).map((m) => +m + 1);
    $('#bar-from').value = Math.max(1, Math.min(...bars));
    $('#bar-to').value = Math.max(...bars);
    $('#loop').checked = true;
    applyPassageTempo();
    const slower = Math.max(20, Math.round(bpm * 0.85));
    if (!rec.passages?.[passageKey(+$('#bar-from').value, +$('#bar-to').value)]) $('#bpm').value = slower;
    showRange();
    toast(`Looping bars ${$('#bar-from').value}–${$('#bar-to').value} at ${$('#bpm').value} bpm. ${matchMedia('(pointer: coarse)').matches ? 'Tap Start' : 'Press Space'} when ready.`, 6000);
  }
}

// ======================= valves & keys =======================
let rebinding = null;

function valveFor(code) {
  for (const v of [1, 2, 3]) if (S.keys[v] === code) return v;
  return 0;
}
function onValveChange() {
  $$('.valve').forEach((el) => el.classList.toggle('down', valves[el.dataset.v]));
  const combo = comboOf(valves);
  history.push({ p: performance.now(), c: combo });
  if (history.length > 4000) history.splice(0, 2000);
  if (!run) { setFeedback(prettyCombo(combo), ''); return; }
  if (run.mode === 'wait') {
    const ev = pendingWait();
    if (ev && run.pauseStart != null && accepts(ev, combo)) resolveWait(ev, false);
    else if (ev && run.pauseStart != null && combo !== '0') setFeedback(`${ev.name} isn't ${prettyCombo(combo)}${S.showTarget ? `: try ${prettyCombo(ev.fing.primary)}` : ''}`, 'bad');
  }
  if (S.mysound && run.current && !run.released && run.mode !== 'listen') {
    if (run.held === run.current) {
      if (accepts(run.current, combo)) { run.held = null; live.articulate(soundMidi(soundingWritten(run.current.midi, combo)), 0); }
    } else live.slur(soundMidi(soundingWritten(run.current.midi, combo)));
  }
}

window.addEventListener('keydown', (e) => {
  if (rebinding) {
    e.preventDefault();
    if (e.code !== 'Escape') {
      for (const v of [1, 2, 3]) if (S.keys[v] === e.code) S.keys[v] = S.keys[rebinding];
      S.keys[rebinding] = e.code;
      saveSettings();
    }
    rebinding = null;
    paintKeys();
    return;
  }
  if ($('#practice').hidden || editor?.isOpen || anyDialogOpen() || e.metaKey || e.ctrlKey || e.altKey) return;
  const v = valveFor(e.code);
  if (v) {
    e.preventDefault();
    if (e.repeat || valves[v]) return;
    valves[v] = true;
    onValveChange();
    return;
  }
  const typing = e.target.matches?.('input[type=number], input:not([type])');
  if (e.code === 'Space') {
    e.preventDefault();
    if (!e.repeat) (run ? stop(true) : start());
  } else if (e.code === 'KeyR' && !typing) {
    restart();
  } else if (e.code === 'Escape') {
    stop(false);
  }
});
window.addEventListener('keyup', (e) => {
  const v = valveFor(e.code);
  if (v && valves[v]) {
    valves[v] = false;
    onValveChange();
  }
});
window.addEventListener('blur', () => {
  if (valves[1] || valves[2] || valves[3]) { valves[1] = valves[2] = valves[3] = false; onValveChange(); }
});

function paintKeys() {
  $$('.valve').forEach((el) => (el.querySelector('.key').textContent = keyLabel(S.keys[el.dataset.v])));
  $$('.keybind').forEach((b) => {
    const v = b.dataset.v;
    b.classList.toggle('listening', rebinding === v);
    b.textContent = rebinding === v ? 'Press a key…' : `Valve ${v}: ${keyLabel(S.keys[v])}`;
  });
}

// ======================= UI wiring =======================
function wire() {
  $('#file').onchange = (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) handleFile(f); };
  const drop = $('#drop');
  ['dragenter', 'dragover'].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.remove('over'); }));
  drop.addEventListener('drop', (e) => { const f = e.dataTransfer.files[0]; if (f) handleFile(f); });
  document.addEventListener('dragover', (e) => e.preventDefault());
  document.addEventListener('drop', (e) => e.preventDefault());

  $('#btn-back').onclick = () => {
    if (editor?.isOpen) { editor.isOpen = false; $('#edit-osmd').hidden = true; $('#edit-dock').hidden = true; $('#practice').classList.remove('editing'); $('#osmd').hidden = false; $('#btn-edit').innerHTML = '✎<span class="wide-only"> Edit notes</span>'; }
    showLibrary();
  };
  $('#btn-edit').onclick = () => (editor?.isOpen ? editor.close() : openEditor());
  $('#bad-chip').onclick = () => openEditor();
  $('#btn-start').onclick = () => (run ? stop(true) : start());
  $('#btn-restart').onclick = restart;
  $$('.step[data-bpm]').forEach((b) => (b.onclick = () => { $('#bpm').value = Math.max(20, Math.min(320, (+$('#bpm').value || 90) + +b.dataset.bpm)); saveBpm(); }));
  $('#bpm').onchange = saveBpm;
  $('#bar-from').onchange = () => { barRange(); applyPassageTempo(); showRange(); };
  $('#bar-to').onchange = () => { barRange(); applyPassageTempo(); showRange(); };
  $('#passages').onchange = (e) => {
    const p = rec?.passages?.[e.target.value];
    e.target.value = '';
    if (!p) return;
    if (run) stop(false);
    $('#bar-from').value = p.from;
    $('#bar-to').value = p.to;
    applyPassageTempo();
    showRange();
  };
  $('#btn-more').onclick = () => {
    const open = $('.controls').classList.toggle('open');
    $('#btn-more').setAttribute('aria-expanded', open);
    $('#btn-more').textContent = open ? 'Options ▴' : 'Options ▾';
  };
  $('#btn-sample').onclick = loadSample;
  $('#band-form').onsubmit = (e) => { e.preventDefault(); unlockBand($('#band-code').value); };
  setupTouch();
  let taps = [];
  $('#btn-tap').onclick = () => {
    const now = performance.now();
    taps = taps.filter((t) => now - t < 2500);
    taps.push(now);
    if (taps.length >= 3) {
      const iv = (taps[taps.length - 1] - taps[0]) / (taps.length - 1);
      $('#bpm').value = Math.round(60000 / iv);
      saveBpm();
    }
  };

  $$('#mode button').forEach((b) => (b.onclick = () => {
    if (run) stop(false);
    S.mode = b.dataset.mode; saveSettings(); paintMode();
  }));
  const tog = (id, key, after) => {
    const el = $(id);
    el.checked = S[key];
    el.onchange = () => { S[key] = el.checked; saveSettings(); after?.(); };
  };
  tog('#t-metro', 'metro');
  tog('#t-guide', 'guide');
  tog('#t-mysound', 'mysound', () => { if (!S.mysound) live.stop(); else if (run && run.mode !== 'listen') live.start(0.22); });
  tog('#t-labels', 'labels', () => $('#osmd').classList.toggle('no-labels', !S.labels));

  const zoom = (d) => {
    if (run || !osmd || editor?.isOpen) return;
    S.zoom =Math.max(0.5, Math.min(2.2, +(S.zoom + d).toFixed(2)));
    saveSettings();
    render(); addLabels();
  };
  $('#btn-zoom-in').onclick = () => zoom(0.15);
  $('#btn-zoom-out').onclick = () => zoom(-0.15);
  let rt;
  window.addEventListener('resize', () => { clearTimeout(rt); rt = setTimeout(() => { if (osmd && rec && !run && !editor?.isOpen && !$('#practice').hidden) { render(); addLabels(); } }, 300); });

  // settings dialog
  const openSettings = () => {
    if (run) stop(false);
    $('#s-timing').value = S.timing;
    $('#s-countin').value = String(S.countIn);
    $('#s-alt').value = S.alt;
    $('#s-showtarget').checked = S.showTarget;
    $('#s-pitch').value = S.pitch;
    $('#s-vol').value = S.vol;
    $('#s-offset').value = S.offset;
    paintKeys();
    $('#dlg-settings').showModal();
  };
  $('#btn-settings').onclick = openSettings;
  $('#btn-settings-lib').onclick = openSettings;
  $$('.keybind').forEach((b) => (b.onclick = () => { rebinding = b.dataset.v; paintKeys(); }));
  $('#dlg-settings').addEventListener('close', () => {
    rebinding = null;
    S.timing = $('#s-timing').value;
    S.countIn = +$('#s-countin').value;
    S.alt = $('#s-alt').value;
    S.showTarget = $('#s-showtarget').checked;
    S.pitch = $('#s-pitch').value;
    S.vol = +$('#s-vol').value;
    S.offset = Math.max(0, Math.min(500, +$('#s-offset').value || 0));
    saveSettings();
    setVolume(S.vol);
    paintKeys();
    if (rec && events.length) showTarget(events[0]);
  });

  paintMode();
  paintKeys();
}
/** Light shading over the chosen bars, and the cursor moved to the first one. */
function showRange() {
  const svg = $('#osmd svg');
  if (!svg || !steps.length || run) return;
  svg.querySelectorAll('.range-shade').forEach((e) => e.remove());
  const { a, from, to } = barRange();
  const whole = from === 1 && to === lastBarNo();
  if (a >= 0) cursorTo(steps[a].si);
  if (whole) return;
  for (let m = from - 1; m <= to - 1; m++) {
    try {
      const st = osmd.GraphicSheet.MeasureList[m]?.[0]?.getVFStave();
      if (!st) continue;
      const r = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
      r.setAttribute('x', st.getX()); r.setAttribute('y', st.getYForLine(0) - 22);
      r.setAttribute('width', st.getWidth()); r.setAttribute('height', st.getYForLine(4) - st.getYForLine(0) + 44);
      r.setAttribute('class', 'range-shade');
      svg.insertBefore(r, svg.firstChild);
    } catch {}
  }
}

/** A public-domain sample so first-time users can try the app straight away. */
async function loadSample() {
  const existing = await lib.getScore('sample-ode');
  if (!existing) {
    const xml = await (await fetch('samples/ode-to-joy.musicxml')).text();
    await lib.putScore({ id: 'sample-ode', title: 'Ode to Joy (sample)', part: '', xml, concert: false, created: Date.now(), bpm: 80 });
  }
  openScore('sample-ode');
}

// ======================= touch valves & audio unlock =======================
async function paintBand() {
  const code = band.savedCode();
  $('#band-locked').hidden = !!code;
  $('#band-open').hidden = !code;
  if (code) {
    const n = (await lib.allScores()).filter((x) => x.pack).length;
    $('#band-status').innerHTML = `Unlocked: ${n} band part${n === 1 ? '' : 's'} are in <b>Your music</b> below. New band music appears here automatically. <button type="button" class="ghost small-btn" id="band-relock">Use another code</button>`;
    $('#band-relock').onclick = () => { try { localStorage.removeItem('tt-band-code'); } catch {} paintBand(); };
  }
}

async function unlockBand(code) {
  const msg = $('#band-msg');
  msg.textContent = ''; msg.className = 'small';
  if (!code.trim()) { msg.textContent = 'Type the band code first.'; msg.className = 'small bad'; return; }
  busy('Unlocking band music', null, 'Checking the code…');
  try {
    const r = await band.unlock(code);
    unbusy();
    toast(`Band music unlocked: ${r.added} new part${r.added === 1 ? '' : 's'}${r.updated ? `, ${r.updated} updated` : ''}.`, 5000);
    await showLibrary();
  } catch (e) {
    unbusy();
    msg.textContent = e.code === 'WRONG_CODE' ? 'That code is not right. Check it with the band.' : 'Could not load the band music: ' + (e.message || e);
    msg.className = 'small bad';
  }
}

function setupTouch() {
  // the round valve buttons work with fingers (several at once) and with the mouse
  $$('.valve').forEach((el) => {
    const v = +el.dataset.v;
    const press = (down) => { if (valves[v] === down) return; valves[v] = down; onValveChange(); };
    el.addEventListener('pointerdown', (e) => { e.preventDefault(); audio(); try { el.setPointerCapture(e.pointerId); } catch {} press(true); });
    ['pointerup', 'pointercancel', 'lostpointercapture'].forEach((t) => el.addEventListener(t, () => press(false)));
    el.addEventListener('contextmenu', (e) => e.preventDefault());
  });
  // iOS/Safari only allow sound after a touch: unlock on the first one, and keep sound on with the mute switch
  const unlock = () => { audio(); try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch {} };
  window.addEventListener('pointerdown', unlock, { once: true, capture: true });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) audio(); else if (run) stop(false); });
}

function saveBpm() {
  if (!rec) return;
  const v = parseInt($('#bpm').value, 10);
  const ok = Math.max(20, Math.min(320, v || rec.bpm || 90));
  if (v !== ok) { $('#bpm').value = ok; toast(Number.isFinite(v) ? `Tempo must be 20–320 bpm, so it's set to ${ok}.` : "That isn't a number: tempo unchanged."); }
  rec.bpm = ok;
  lib.putScore(rec);
}
function paintMode() { $$('#mode button').forEach((b) => b.classList.toggle('on', b.dataset.mode === S.mode)); }

// the dialog's own keydown capture stops propagation, so handle rebinding there too
document.addEventListener('keydown', (e) => {
  if (!rebinding || !$('#dlg-settings').open) return;
  e.preventDefault();
  if (e.code !== 'Escape') {
    for (const v of [1, 2, 3]) if (S.keys[v] === e.code) S.keys[v] = S.keys[rebinding];
    S.keys[rebinding] = e.code;
    saveSettings();
  }
  rebinding = null;
  paintKeys();
}, true);

wire();
showLibrary();
// fetch newer versions of the band music in the background (if this device has the code)
band.refresh().then((r) => { if (r && (r.added || r.updated)) { toast(`Band music updated (${r.added + r.updated} part${r.added + r.updated === 1 ? '' : 's'}).`); if (!$('#library').hidden) showLibrary(); } });
// keep the library on this device (browsers may otherwise clear it when space is short)
try { navigator.storage?.persist?.(); } catch {}
// offline support on the hosted site
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
// for testing from the console
window.__tt = { get editor() { return editor; }, openEditor: (i) => openEditor(i), get run() { return run; }, get events() { return events; }, get steps() { return steps; }, valves, onValveChange };
