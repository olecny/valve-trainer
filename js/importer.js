// Turns uploaded files into a MusicXML string for one part.
//   .mscz / .mscx  -> parsed here (MuseScore 3/4 format), converted to MusicXML
//   .mxl           -> unzipped
//   .musicxml/.xml -> as is
//   .pdf / images  -> sent to the local server, which runs Audiveris (OMR)

const STEP_SEMI = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const FIFTHS_ORDER = 'FCGDAEB';

// ---------- small helpers ----------
const kids = (el, name) => [...el.children].filter((c) => c.tagName === name);
const kid = (el, name) => [...el.children].find((c) => c.tagName === name) || null;
const txt = (el, name, dflt = null) => { const k = el && kid(el, name); return k ? k.textContent.trim() : dflt; };
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function tpcToSpelling(tpc) {
  return { step: FIFTHS_ORDER[(((tpc + 1) % 7) + 7) % 7], alter: Math.floor((tpc + 1) / 7) - 2 };
}
function spellingToTpc(step, alter) {
  return FIFTHS_ORDER.indexOf(step) - 1 + 7 * (alter + 2);
}
function octaveFor(midi, step, alter) {
  return Math.floor((midi - alter - STEP_SEMI[step]) / 12) - 1;
}
/** semitones up -> change in key signature (fifths), e.g. +2 -> +2, +9 -> +3 */
function fifthsForSemis(s) {
  let f = (((s * 7) % 12) + 12) % 12;
  if (f > 6) f -= 12;
  return f;
}
function wrapKey(k) {
  while (k > 7) k -= 12;
  while (k < -7) k += 12;
  return k;
}
/** Simple spelling for a midi note in a key (used when no tpc is available). */
function spellMidi(midi, keyFifths) {
  const pc = ((midi % 12) + 12) % 12;
  const sharpNames = [['C', 0], ['C', 1], ['D', 0], ['D', 1], ['E', 0], ['F', 0], ['F', 1], ['G', 0], ['G', 1], ['A', 0], ['A', 1], ['B', 0]];
  const flatNames = [['C', 0], ['D', -1], ['D', 0], ['E', -1], ['E', 0], ['F', 0], ['G', -1], ['G', 0], ['A', -1], ['A', 0], ['B', -1], ['B', 0]];
  const [step, alter] = (keyFifths < 0 ? flatNames : sharpNames)[pc];
  return { step, alter, octave: octaveFor(midi, step, alter) };
}

// ---------- MuseScore ----------
const DUR = { long: 16, breve: 8, whole: 4, half: 2, quarter: 1, eighth: 0.5, '16th': 0.25, '32nd': 0.125, '64th': 0.0625, '128th': 0.03125 };
const GRACE = ['acciaccatura', 'appoggiatura', 'grace4', 'grace8after', 'grace16', 'grace16after', 'grace32', 'grace32after'];
const fracToQuarters = (s) => { const [a, b] = s.split('/').map(Number); return (a / b) * 4; };

function mscxScore(xmlText) {
  const doc = new DOMParser().parseFromString(xmlText, 'application/xml');
  if (doc.querySelector('parsererror')) throw new Error('Could not read the MuseScore file.');
  const root = doc.documentElement;
  const version = parseFloat(root.getAttribute('version') || '0');
  if (version && version < 3) throw new Error('This MuseScore file is from MuseScore 2 or older. Open it in MuseScore and save again, or export MusicXML.');
  const score = kid(root, 'Score');
  if (!score) throw new Error('No score found in the MuseScore file.');
  return { doc, score };
}

function mscxTitle(score) {
  const meta = kids(score, 'metaTag').find((m) => m.getAttribute('name') === 'workTitle');
  if (meta && meta.textContent.trim()) return meta.textContent.trim();
  for (const t of score.querySelectorAll('VBox > Text')) {
    const style = (txt(t, 'style') || '').toLowerCase();
    if (style === 'title') return (kid(t, 'text')?.textContent || '').trim();
  }
  return null;
}

export function mscxInfo(xmlText) {
  const { score } = mscxScore(xmlText);
  const parts = kids(score, 'Part').map((p, i) => {
    const inst = kid(p, 'Instrument');
    const name = txt(p, 'trackName') || txt(inst, 'longName') || `Part ${i + 1}`;
    const chrom = parseInt(txt(inst, 'transposeChromatic', '0'), 10) || 0;
    return { index: i, name, chrom };
  });
  return { parts, title: mscxTitle(score) };
}

export function mscxToMusicXml(xmlText, partIndex) {
  const { score } = mscxScore(xmlText);
  const part = kids(score, 'Part')[partIndex];
  const inst = kid(part, 'Instrument');
  const name = txt(part, 'trackName') || txt(inst, 'longName') || 'Part';
  const chrom = parseInt(txt(inst, 'transposeChromatic', '0'), 10) || 0;
  const diat = parseInt(txt(inst, 'transposeDiatonic', '0'), 10) || 0;
  const keyShift = fifthsForSemis(-chrom);
  const staffId = kid(part, 'Staff')?.getAttribute('id');
  const staff = kids(score, 'Staff').find((s) => s.getAttribute('id') === staffId);
  if (!staff) throw new Error('Could not find the notes for that part.');
  const stackMode = score.getElementsByTagName('endTuplet').length > 0; // MuseScore 4 style

  const DIV = 480;
  let timeN = 4, timeD = 4;
  const tupletDefs = {};
  let tupletSerial = 0;
  const measuresXml = [];

  kids(staff, 'Measure').forEach((measure, mi) => {
    const voice = kid(measure, 'voice') || measure;
    const attrs = [];
    const notes = []; // {xml parts, tupletKey}
    const barlines = [];
    if (kid(measure, 'startRepeat')) barlines.push('<barline location="left"><bar-style>heavy-light</bar-style><repeat direction="forward"/></barline>');
    if (kid(measure, 'endRepeat')) barlines.push('<barline location="right"><bar-style>light-heavy</bar-style><repeat direction="backward"/></barline>');
    const stack = [];

    for (const el of voice.children) {
      const tag = el.tagName;
      if (tag === 'KeySig') {
        const concert = parseInt(txt(el, 'concertKey') ?? txt(el, 'accidental') ?? '0', 10) || 0;
        attrs.push(`<key><fifths>${wrapKey(concert + keyShift)}</fifths></key>`);
      } else if (tag === 'TimeSig') {
        timeN = parseInt(txt(el, 'sigN', '4'), 10);
        timeD = parseInt(txt(el, 'sigD', '4'), 10);
        attrs.push(`<time><beats>${timeN}</beats><beat-type>${timeD}</beat-type></time>`);
      } else if (tag === 'Clef') {
        const t = txt(el, 'transposingClefType') || txt(el, 'concertClefType') || 'G';
        attrs.push(clefXml(t));
      } else if (tag === 'Tuplet') {
        const def = { normal: parseInt(txt(el, 'normalNotes', '2'), 10), actual: parseInt(txt(el, 'actualNotes', '3'), 10), key: ++tupletSerial };
        if (el.getAttribute('id')) tupletDefs[el.getAttribute('id')] = def;
        if (stackMode) stack.push(def);
      } else if (tag === 'endTuplet') {
        stack.pop();
      } else if (tag === 'Chord' || tag === 'Rest') {
        if (tag === 'Chord' && GRACE.some((g) => kid(el, g))) continue;
        const dt = txt(el, 'durationType', 'quarter');
        const dots = parseInt(txt(el, 'dots', '0'), 10) || 0;
        let tup = null;
        const ref = txt(el, 'Tuplet');
        if (ref && tupletDefs[ref]) tup = tupletDefs[ref];
        else if (stack.length) tup = stack[stack.length - 1];

        let q, type = dt, wholeMeasure = false;
        if (dt === 'measure') {
          q = txt(el, 'duration') ? fracToQuarters(txt(el, 'duration')) : (timeN / timeD) * 4;
          wholeMeasure = true;
        } else {
          q = (DUR[dt] ?? 1) * (2 - Math.pow(0.5, dots));
          if (tup) q *= tup.normal / tup.actual;
        }
        const dur = Math.round(q * DIV);
        const common = (inner) => {
          let x = `<duration>${dur}</duration>${inner.tie || ''}`;
          if (!wholeMeasure) {
            x += `<type>${type}</type>` + '<dot/>'.repeat(dots);
            if (tup) x += `<time-modification><actual-notes>${tup.actual}</actual-notes><normal-notes>${tup.normal}</normal-notes></time-modification>`;
          }
          return x;
        };
        if (tag === 'Rest') {
          notes.push({ xml: `<note><rest${wholeMeasure ? ' measure="yes"' : ''}/>${common({})}<voice>1</voice></note>`, tupKey: tup?.key, dur });
        } else {
          const ns = kids(el, 'Note');
          const parts = ns.map((n, i) => {
            const concertMidi = parseInt(txt(n, 'pitch', '60'), 10);
            const midi = concertMidi - chrom;
            const tpc2 = txt(n, 'tpc2'), tpc = txt(n, 'tpc');
            let sp;
            if (chrom !== 0 && tpc2 != null) sp = tpcToSpelling(parseInt(tpc2, 10));
            else if (tpc != null) sp = tpcToSpelling(parseInt(tpc, 10) + (chrom !== 0 ? keyShift : 0));
            if (!sp) sp = spellMidi(midi, 0);
            const oct = octaveFor(midi, sp.step, sp.alter);
            const tieStart = !!kid(n, 'Tie') || kids(n, 'Spanner').some((s) => s.getAttribute('type') === 'Tie' && kid(s, 'next'));
            const tieStop = kids(n, 'Spanner').some((s) => s.getAttribute('type') === 'Tie' && kid(s, 'prev')) || !!kid(n, 'endSpanner');
            let tie = '', tied = '';
            if (tieStop) { tie += '<tie type="stop"/>'; tied += '<tied type="stop"/>'; }
            if (tieStart) { tie += '<tie type="start"/>'; tied += '<tied type="start"/>'; }
            return `<note>${i ? '<chord/>' : ''}<pitch><step>${sp.step}</step>${sp.alter ? `<alter>${sp.alter}</alter>` : ''}<octave>${oct}</octave></pitch>${common({ tie })}<voice>1</voice>${tied ? `<notations>${tied}</notations>` : ''}</note>`;
          });
          if (parts.length) notes.push({ xml: parts.join(''), tupKey: tup?.key, dur });
        }
      }
    }

    // tuplet brackets: start/stop where the tuplet group begins/ends
    notes.forEach((n, i) => {
      if (!n.tupKey) return;
      const start = notes[i - 1]?.tupKey !== n.tupKey;
      const stop = notes[i + 1]?.tupKey !== n.tupKey;
      if (!start && !stop) return;
      const t = (start ? '<tuplet type="start"/>' : '') + (stop ? '<tuplet type="stop"/>' : '');
      n.xml = n.xml.replace(/<note>([\s\S]*?)<\/note>/, (m, inner) =>
        inner.includes('<notations>') ? `<note>${inner.replace('<notations>', `<notations>${t}`)}</note>` : `<note>${inner}<notations>${t}</notations></note>`);
    });

    if (!notes.length) {
      const dur = Math.round((timeN / timeD) * 4 * DIV);
      notes.push({ xml: `<note><rest measure="yes"/><duration>${dur}</duration><voice>1</voice></note>` });
    }
    let a = '';
    if (mi === 0) {
      const has = (s) => attrs.some((x) => x.startsWith(s));
      a = `<attributes><divisions>${DIV}</divisions>${has('<key') ? '' : `<key><fifths>${wrapKey(keyShift)}</fifths></key>`}${attrs.join('')}${has('<time') ? '' : '<time><beats>4</beats><beat-type>4</beat-type></time>'}${has('<clef') ? '' : '<clef><sign>G</sign><line>2</line></clef>'}${chrom ? `<transpose><diatonic>${diat}</diatonic><chromatic>${chrom}</chromatic></transpose>` : ''}</attributes>`;
      a = orderAttributes(a);
    } else if (attrs.length) {
      a = orderAttributes(`<attributes>${attrs.join('')}</attributes>`);
    }
    const left = barlines.filter((b) => b.includes('left')).join('');
    const right = barlines.filter((b) => b.includes('right')).join('');
    measuresXml.push(`<measure number="${mi + 1}">${left}${a}${notes.map((n) => n.xml).join('')}${right}</measure>`);
  });

  const title = mscxTitle(score);
  return `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="3.1">${title ? `<work><work-title>${esc(title)}</work-title></work>` : ''}
<part-list><score-part id="P1"><part-name>${esc(name)}</part-name></score-part></part-list>
<part id="P1">${measuresXml.join('\n')}</part></score-partwise>`;
}

function clefXml(t) {
  const map = { G: ['G', 2], G8vb: ['G', 2, -1], G8va: ['G', 2, 1], F: ['F', 4], F8vb: ['F', 4, -1], C1: ['C', 1], C2: ['C', 2], C3: ['C', 3], C4: ['C', 4], C5: ['C', 5], PERC: ['percussion', 2] };
  const [sign, line, oc] = map[t] || ['G', 2];
  return `<clef><sign>${sign}</sign><line>${line}</line>${oc ? `<clef-octave-change>${oc}</clef-octave-change>` : ''}</clef>`;
}
// MusicXML requires divisions, key, time, clef, transpose in that order
function orderAttributes(a) {
  const order = ['divisions', 'key', 'time', 'clef', 'transpose'];
  const inner = a.replace(/^<attributes>|<\/attributes>$/g, '');
  const pieces = inner.match(/<(\w+)>[\s\S]*?<\/\1>/g) || [];
  const seen = new Set();
  pieces.sort((x, y) => order.indexOf(x.match(/^<(\w+)/)[1]) - order.indexOf(y.match(/^<(\w+)/)[1]));
  return `<attributes>${pieces.filter((p) => { const k = p.match(/^<(\w+)/)[1]; if (k === 'clef' || k === 'key' || k === 'time') { if (seen.has(k)) return false; seen.add(k); } return true; }).join('')}</attributes>`;
}

// ---------- MusicXML ----------
export async function unzipMxl(buf) {
  const zip = await JSZip.loadAsync(buf);
  let path = null;
  const container = zip.file('META-INF/container.xml');
  if (container) {
    const c = new DOMParser().parseFromString(await container.async('string'), 'application/xml');
    path = c.querySelector('rootfile')?.getAttribute('full-path');
  }
  if (!path) path = Object.keys(zip.files).find((f) => /\.(musicxml|xml)$/i.test(f) && !f.startsWith('META-INF'));
  if (!path) throw new Error('No MusicXML inside the .mxl file.');
  return zip.file(path).async('string');
}

export async function unzipMscz(buf) {
  const zip = await JSZip.loadAsync(buf);
  const path = Object.keys(zip.files).find((f) => /\.mscx$/i.test(f) && !f.includes('/')) ||
               Object.keys(zip.files).find((f) => /\.mscx$/i.test(f) && !/excerpts\//i.test(f));
  if (!path) throw new Error('No score inside the .mscz file.');
  return zip.file(path).async('string');
}

function parseXml(text) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.querySelector('parsererror')) throw new Error('The MusicXML file could not be read.');
  if (doc.documentElement.tagName === 'score-timewise') throw new Error('Timewise MusicXML is not supported. Export as partwise (the normal kind).');
  return doc;
}

export function xmlInfo(text) {
  const doc = parseXml(text);
  const parts = [...doc.querySelectorAll('part-list > score-part')].map((sp, i) => {
    const id = sp.getAttribute('id');
    const part = [...doc.querySelectorAll('score-partwise > part')].find((p) => p.getAttribute('id') === id);
    const chrom = parseInt(part?.querySelector('transpose > chromatic')?.textContent || '0', 10) || 0;
    const name = (sp.querySelector('part-name')?.textContent || '').trim() || `Part ${i + 1}`;
    const notes = part ? part.querySelectorAll('note > pitch').length : 0;
    return { index: i, id, name, chrom, notes };
  });
  const title = (doc.querySelector('work > work-title')?.textContent || doc.querySelector('movement-title')?.textContent || '').trim();
  return { parts, title };
}

/** Keep one part, return { xml, title, transposeChromatic } */
export function keepPart(text, partId) {
  const doc = parseXml(text);
  doc.querySelectorAll('part-list > score-part').forEach((sp) => { if (sp.getAttribute('id') !== partId) sp.remove(); });
  doc.querySelectorAll('part-list > part-group').forEach((g) => g.remove());
  doc.querySelectorAll('score-partwise > part').forEach((p) => { if (p.getAttribute('id') !== partId) p.remove(); });
  const part = doc.querySelector('score-partwise > part');
  repairDurations(part);
  // only keep staff 1 if the part has several staves
  part.querySelectorAll('note').forEach((n) => { const s = n.querySelector('staff'); if (s && s.textContent.trim() !== '1') n.remove(); });
  const chrom = parseInt(part.querySelector('transpose > chromatic')?.textContent || '0', 10) || 0;
  const title = (doc.querySelector('work > work-title')?.textContent || doc.querySelector('movement-title')?.textContent || '').trim();
  return { xml: new XMLSerializer().serializeToString(doc), title, transposeChromatic: chrom };
}

/**
 * PDF reading (OMR) sometimes writes notes/rests with a missing or zero duration,
 * which makes the sheet renderer crash. Whole-bar rests get the bar's length,
 * other broken notes are dropped.
 */
function repairDurations(part) {
  let divisions = 1, beats = 4, beatType = 4;
  const valid = (el) => {
    const d = el.querySelector(':scope > duration');
    const v = d ? Number(d.textContent.trim()) : NaN;
    return Number.isFinite(v) && v > 0;
  };
  for (const m of part.querySelectorAll(':scope > measure')) {
    const div = m.querySelector('attributes > divisions');
    if (div && Number(div.textContent) > 0) divisions = Number(div.textContent);
    const time = m.querySelector('attributes > time');
    if (time) {
      beats = Number(time.querySelector('beats')?.textContent) || beats;
      beatType = Number(time.querySelector('beat-type')?.textContent) || beatType;
    }
    const barLen = Math.round((beats * 4 / beatType) * divisions);
    const items = [...m.children].filter((c) => c.tagName === 'note' || c.tagName === 'backup' || c.tagName === 'forward');
    for (const el of items) {
      if (el.tagName === 'note' && el.querySelector(':scope > grace')) continue;
      if (valid(el)) continue;
      const rest = el.tagName === 'note' && el.querySelector(':scope > rest');
      const onlyNote = items.filter((x) => x.tagName === 'note').length === 1;
      if (rest && (rest.getAttribute('measure') === 'yes' || onlyNote)) {
        let d = el.querySelector(':scope > duration');
        if (!d) { d = el.ownerDocument.createElement('duration'); el.insertBefore(d, el.querySelector(':scope > voice')); }
        d.textContent = barLen;
        el.querySelector(':scope > type')?.remove();
      } else {
        el.remove();
      }
    }
    if (!m.querySelector(':scope > note')) {
      const n = m.ownerDocument.createElement('note');
      n.innerHTML = `<rest measure="yes"/><duration>${barLen}</duration><voice>1</voice>`;
      m.appendChild(n);
    }
  }
}

/** Repair a stored score (older imports were saved before the repair existed). */
export function repairXml(text) {
  const doc = parseXml(text);
  doc.querySelectorAll('score-partwise > part').forEach(repairDurations);
  // "8va/8vb" lines: the PDF reader invents these; cornet parts practically never use them
  doc.querySelectorAll('direction').forEach((d) => { if (d.querySelector('direction-type > octave-shift')) d.remove(); });
  return new XMLSerializer().serializeToString(doc);
}

/** Put the chosen title on the score (and drop OMR leftovers like "Untitled Score"). */
export function setTitle(text, title) {
  const doc = parseXml(text);
  const root = doc.documentElement;
  doc.querySelectorAll('movement-title, work, credit').forEach((e) => e.remove());
  const work = doc.createElement('work');
  const wt = doc.createElement('work-title');
  wt.textContent = title;
  work.appendChild(wt);
  root.insertBefore(work, root.firstElementChild);
  return new XMLSerializer().serializeToString(doc);
}

/** Shift all pitches and keys by `semis` (concert pitch -> written for Bb: +2). */
export function transposeXml(text, semis) {
  if (!semis) return text;
  const doc = parseXml(text);
  const df = fifthsForSemis(semis);
  doc.querySelectorAll('pitch').forEach((p) => {
    const step = p.querySelector('step').textContent.trim();
    const alterEl = p.querySelector('alter');
    const alter = alterEl ? Math.round(parseFloat(alterEl.textContent)) : 0;
    const oct = parseInt(p.querySelector('octave').textContent, 10);
    const midi = (oct + 1) * 12 + STEP_SEMI[step] + alter + semis;
    let sp = tpcToSpelling(spellingToTpc(step, alter) + df);
    if (Math.abs(sp.alter) > 2) sp = spellMidi(midi, 0);
    p.querySelector('step').textContent = sp.step;
    if (sp.alter) {
      if (alterEl) alterEl.textContent = sp.alter;
      else { const a = doc.createElement('alter'); a.textContent = sp.alter; p.insertBefore(a, p.querySelector('octave')); }
    } else if (alterEl) alterEl.remove();
    p.querySelector('octave').textContent = octaveFor(midi, sp.step, sp.alter);
  });
  doc.querySelectorAll('key > fifths').forEach((f) => { f.textContent = wrapKey(parseInt(f.textContent, 10) + df); });
  doc.querySelectorAll('note > accidental').forEach((a) => a.remove());
  doc.querySelectorAll('harmony').forEach((h) => h.remove());
  return new XMLSerializer().serializeToString(doc);
}
