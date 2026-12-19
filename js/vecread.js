// Read sheet music directly from a PDF made by notation software (no image recognition).
//
// In-browser port of tools/vecread.py. PDFs exported from Sibelius (Opus font) or
// Finale (Maestro-compatible fonts) contain every notehead, rest, accidental and dot as
// a font glyph at an exact position, and staff lines, barlines, stems and beams as
// vector lines. pdf.js gives us the raw drawing operators; we rebuild the same glyph /
// line lists PyMuPDF gives the Python version, then rebuild the music and write MusicXML.
//
//   import { readPdf } from './vecread.js';
//   const { xml, parts, tempo, title } = await readPdf(arrayBuffer, p => ...);
//   // throws Error with .code === 'NO_MUSIC' for scans / PDFs without music glyphs
//
// The structure below mirrors vecread.py function by function (same names, same
// thresholds) so fixes there are easy to copy here.

import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';

pdfjs.GlobalWorkerOptions.workerSrc = new URL('../vendor/pdfjs/pdf.worker.min.mjs', import.meta.url).href;

const MUSIC_FONTS = ['OpusStd', 'Maestro', 'Opus', 'Jazz', 'Engraver', 'Petrucci'];
const DIV = 1680; // divisions per quarter: divisible by 3, 5, 7 and 16

// ------------------------------------------------------------------ exact fractions
// Small stand-in for Python's fractions.Fraction (numbers stay tiny here).
function gcd(a, b) { a = Math.abs(a); b = Math.abs(b); while (b) [a, b] = [b, a % b]; return a || 1; }
class Frac {
  constructor(n, d = 1) {
    if (d < 0) { n = -n; d = -d; }
    const g = gcd(n, d);
    this.n = n / g; this.d = d / g;
  }
  static of(x) { return x instanceof Frac ? x : new Frac(x, 1); }
  add(o) { o = Frac.of(o); return new Frac(this.n * o.d + o.n * this.d, this.d * o.d); }
  sub(o) { o = Frac.of(o); return new Frac(this.n * o.d - o.n * this.d, this.d * o.d); }
  mul(o) { o = Frac.of(o); return new Frac(this.n * o.n, this.d * o.d); }
  div(o) { o = Frac.of(o); return new Frac(this.n * o.d, this.d * o.n); }
  cmp(o) { o = Frac.of(o); return this.n * o.d - o.n * this.d; }
  eq(o) { return this.cmp(o) === 0; }
  lt(o) { return this.cmp(o) < 0; }
  key() { return `${this.n}/${this.d}`; }
  int() { return Math.trunc(this.n / this.d); }            // Python int(F)
  round() {                                                 // Python round(F): half to even
    const fl = Math.floor(this.n / this.d);
    const rem = this.sub(fl).cmp(new Frac(1, 2));
    if (rem < 0) return fl;
    if (rem > 0) return fl + 1;
    return fl % 2 === 0 ? fl : fl + 1;
  }
}
const F = (n, d = 1) => new Frac(n, d);
const fsum = (arr) => arr.reduce((s, x) => s.add(x), F(0));

const NOTEHEADS = { 'œ': 'black', '˙': 'half', 'w': 'whole', 'W': 'breve' };
const RESTS = { 'Œ': F(1), 'Ó': F(2), '‰': F(1, 2), '≈': F(1, 4), '®': F(1, 8), 'Ô': F(4) };
const WHOLE_BAR_REST = new Set(['∑', '∏']);
const AUG_DOTS = new Set(['™', '.']); // Sibelius/Opus uses ™ (OpusSpecial) for rhythm dots, . for staccato
const FLAGS = { J: 1, j: 1, K: 2, k: 2, L: 3, l: 3, R: 3, r: 3 };
const ACCIDENTALS = { '#': 1, 'b': -1, 'n': 0, 'º': -2, 'Ü': 2 };
const STEPS = 'CDEFGAB';
const TYPE_OF = {
  '4/1': 'whole', '2/1': 'half', '1/1': 'quarter', '1/2': 'eighth', '1/4': '16th',
  '1/8': '32nd', '1/16': '64th', '8/1': 'breve',
};

// ------------------------------------------------------------------ small Python helpers
const has = (obj, k) => Object.prototype.hasOwnProperty.call(obj, k);
const startsWithAny = (s, arr) => arr.some((p) => s.startsWith(p));
const isDigit = (c) => /^[0-9]$/.test(c);
const isSpace = (c) => c.length > 0 && /^\s+$/.test(c);
const sum = (a) => a.reduce((s, x) => s + x, 0);
const mod = (a, b) => ((a % b) + b) % b;
function pyRound(x) {                       // Python round(x): half to even
  const r = Math.round(x);
  return (Math.abs(x % 1) === 0.5 && r % 2 !== 0) ? r - 1 : r;
}
function pyRound1(x) {                      // Python round(x, 1)
  const s = x * 10;
  if (Number.isInteger(s * 2) && !Number.isInteger(s)) return pyRound(s) / 10;
  return parseFloat(x.toFixed(1));
}
function minBy(arr, key) {                  // first minimum, like Python min(key=)
  let best = null, bk = Infinity;
  for (const x of arr) { const k = key(x); if (best === null || k < bk) { best = x; bk = k; } }
  return best;
}
function maxBy(arr, key) {
  let best = null, bk = -Infinity;
  for (const x of arr) { const k = key(x); if (best === null || k > bk) { best = x; bk = k; } }
  return best;
}
const sortBy = (arr, key) => [...arr].sort((a, b) => key(a) - key(b));
const escape = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// ------------------------------------------------------------------ page extraction
// Matrix helpers ([a b c d e f], same convention as pdf.js Util.transform)
const mmul = (m1, m2) => [
  m1[0] * m2[0] + m1[2] * m2[1], m1[1] * m2[0] + m1[3] * m2[1],
  m1[0] * m2[2] + m1[2] * m2[3], m1[1] * m2[2] + m1[3] * m2[3],
  m1[0] * m2[4] + m1[2] * m2[5] + m1[4], m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
];
const apply = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
const ptEq = (p, q) => p[0] === q[0] && p[1] === q[1];

// Rebuilds a path the way MuPDF + PyMuPDF's get_drawings() would see it:
// returns { items: [['l', p, q] | ['c', p, c1, c2, q] | ['re', rect] | ['qu', ...]], rect }
function tracePath(segs, ctm, isFill) {
  // 1. MuPDF path construction simplifications (path.c)
  const cmds = [];
  let cur = null, start = null;
  const last = () => (cmds.length ? cmds[cmds.length - 1][0] : null);
  for (const s of segs) {
    if (s[0] === 'm') {
      if (last() === 'm') cmds[cmds.length - 1] = ['m', s[1], s[2]];
      else cmds.push(['m', s[1], s[2]]);
      cur = start = [s[1], s[2]];
    } else if (s[0] === 'l') {
      if (!cur) continue;
      if (last() !== 'm' && cur[0] === s[1] && cur[1] === s[2]) continue;
      cmds.push(['l', s[1], s[2]]); cur = [s[1], s[2]];
    } else if (s[0] === 'c') {
      if (!cur) continue;
      const [x1, y1, x2, y2, x3, y3] = s.slice(1);
      if (x1 === cur[0] && y1 === cur[1] && x2 === x3 && y2 === y3) {   // really a line
        if (!(last() !== 'm' && cur[0] === x3 && cur[1] === y3)) cmds.push(['l', x3, y3]);
      } else cmds.push(['c', x1, y1, x2, y2, x3, y3]);
      cur = [x3, y3];
    } else if (s[0] === 'h') {
      if (!cur || last() === 'h') continue;
      cmds.push(['h']); cur = start;
    } else if (s[0] === 're') {
      const [x, y, w, h] = s.slice(1);
      cmds.push(['m', x, y], ['l', x + w, y], ['l', x + w, y + h], ['l', x, y + h], ['h']);
      cur = start = [x, y];
    }
  }
  // 2. PyMuPDF's trace walker (Walker + jm_checkrect / jm_checkquad)
  const items = [];
  let rect = null, linecount = 0, lastpoint = [0, 0], firstpoint = [0, 0], havemove = false;
  const include = (p) => { rect = [Math.min(rect[0], p[0]), Math.min(rect[1], p[1]), Math.max(rect[2], p[0]), Math.max(rect[3], p[1])]; };
  const checkquad = () => {
    const n = items.length, f = [];
    let lp = null;
    for (let i = 0; i < 4; i++) { const line = items[n - 4 + i]; f.push(line[1]); lp = line[2]; }
    if (!ptEq(lp, f[0])) return;
    linecount = 0;
    items.splice(n - 4, 4, ['qu', f]);
  };
  const checkrect = () => {
    linecount = 0;
    const n = items.length;
    const ll = items[n - 3][1], lr = items[n - 3][2], ur = items[n - 1][1], ul = items[n - 1][2];
    if (ll[1] !== lr[1] || ll[0] !== ul[0] || ur[1] !== ul[1] || ur[0] !== lr[0]) return false;
    lastpoint = ll;
    const r = ul[1] < lr[1] ? [ul[0], ul[1], lr[0], lr[1]] : [ll[0], ll[1], ur[0], ur[1]];
    // get_drawings() normalizes the rect
    items.splice(n - 3, 3, ['re', [Math.min(r[0], r[2]), Math.min(r[1], r[3]), Math.max(r[0], r[2]), Math.max(r[1], r[3])]]);
    return true;
  };
  for (const c of cmds) {
    if (c[0] === 'm') {
      lastpoint = apply(ctm, c[1], c[2]);
      if (!rect) rect = [lastpoint[0], lastpoint[1], lastpoint[0], lastpoint[1]];
      firstpoint = lastpoint; havemove = true; linecount = 0;
    } else if (c[0] === 'l') {
      const p = apply(ctm, c[1], c[2]);
      if (rect) include(p);
      items.push(['l', lastpoint, p]); lastpoint = p;
      linecount += 1;
      if (linecount === 4 && !isFill) checkquad();
    } else if (c[0] === 'c') {
      linecount = 0;
      const p1 = apply(ctm, c[1], c[2]), p2 = apply(ctm, c[3], c[4]), p3 = apply(ctm, c[5], c[6]);
      if (rect) { include(p1); include(p2); include(p3); }
      items.push(['c', lastpoint, p1, p2, p3]); lastpoint = p3;
    } else if (c[0] === 'h') {
      if (linecount === 3 && checkrect()) continue;
      linecount = 0;
      if (havemove) {
        if (!ptEq(lastpoint, firstpoint)) { items.push(['l', lastpoint, firstpoint]); lastpoint = firstpoint; }
      }
      havemove = false;
    }
  }
  return { items, rect: rect || [0, 0, 0, 0] };
}

const itemsEqual = (a, b) => JSON.stringify(a) === JSON.stringify(b);

class Page {
  // Fills the same lists as Page in vecread.py from a pdf.js page.
  static async load(page) {
    const pg = new Page();
    pg.glyphs = [];   // {c, x, y, size, font, music, w}
    pg.texts = [];    // [text, x, y, size, font] for tempo marks / titles
    pg.hlines = [];   // [x0, x1, y, width]
    pg.vlines = [];   // [x, y0, y1, width]
    pg.beams = [];    // [xl, yl, xr, yr, thickness]
    pg.rects = [];    // filled rects [x0, y0, x1, y1]
    pg.curves = [];   // [x0, y0, x1, y1]
    const OPS = pdfjs.OPS;
    const ol = await page.getOperatorList();
    const vt = page.getViewport({ scale: 1 }).transform;   // PDF space -> top-left points
    const fontCache = new Map();
    const fontOf = (name) => {
      if (!fontCache.has(name)) {
        let f = null;
        try { f = page.commonObjs.get(name); } catch (e) { f = null; }
        fontCache.set(name, {
          name: ((f && f.name) || name).replace(/^[A-Z]{6}\+/, ''),
          matrix: (f && f.fontMatrix) || [0.001, 0, 0, 0.001, 0, 0],
          vertical: !!(f && f.vertical),
        });
      }
      return fontCache.get(name);
    };

    // graphics + text state
    let gs = { ctm: vt, lineWidth: 1, font: null, fontSize: 0, charSpacing: 0, wordSpacing: 0, hScale: 1, rise: 0, leading: 0 };
    const stack = [];
    let tm = [1, 0, 0, 1, 0, 0], tx = 0, ty = 0, lineX = 0, lineY = 0;
    let pathSegs = [];
    const drawings = [];   // like page.get_drawings(): {type, items, rect, width}

    // text spans, grouped roughly the way MuPDF's text device groups characters
    let span = null, pen = null;
    const endSpan = () => {
      if (span && span.chars.length) {
        const txt = span.chars.join('');
        if (!span.music) pg.texts.push([txt, span.x, span.y, span.size, span.font]);
      }
      span = null;
    };
    const addChar = (c, x, y, size, font, w, dir) => {
      const music = startsWithAny(font, MUSIC_FONTS) && !font.includes('Text');
      let newSpan = !span || span.font !== font || Math.abs(span.size - size) > 1e-3;
      let addSpace = false;
      if (!newSpan && pen) {
        const dx = x - pen[0], dy = y - pen[1];
        const spacing = dir[0] * dx + dir[1] * dy;
        const base = -dir[1] * dx + dir[0] * dy;
        if (Math.abs(base) >= 0.1 * size) newSpan = true;
        else if (Math.abs(spacing) < 0.15 * size) { /* same span */ }
        else if (spacing > 0 && spacing < 0.8 * size) addSpace = true;
        else newSpan = true;
      }
      if (newSpan) {
        endSpan();
        span = { chars: [], x, y, size, font, music };
      } else if (addSpace && !isSpace(span.chars[span.chars.length - 1] || '')) {
        span.chars.push(' ');
      }
      span.chars.push(c);
      pen = [x + w * dir[0], y + w * dir[1]];
      if (!isSpace(c)) pg.glyphs.push({ c, x, y, size, font, music, w });
    };

    const showText = (glyphs) => {
      if (!gs.font || gs.fontSize === 0) return;
      const font = fontOf(gs.font);
      let fontSize = gs.fontSize, fontDirection = 1;
      if (fontSize < 0) { fontSize = -fontSize; fontDirection = -1; }
      const textHScale = gs.hScale * fontDirection;
      const widthAdvanceScale = fontSize * font.matrix[0];
      const trmBase = mmul(gs.ctm, tm);   // text space -> page
      // size = expansion of the text rendering matrix (MuPDF fz_matrix_expansion)
      const m = mmul(trmBase, [fontSize * gs.hScale, 0, 0, fontSize, 0, 0]);
      const size = Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2]));
      const dirLen = Math.hypot(m[0], m[1]) || 1;
      const dir = [m[0] / dirLen, m[1] / dirLen];
      let x = 0;
      for (const g of glyphs) {
        if (typeof g === 'number') { x += (-g * fontSize) / 1000; continue; }
        const spacing = (g.isSpace ? gs.wordSpacing : 0) + gs.charSpacing;
        const adv = g.width * widthAdvanceScale;
        const o = apply(trmBase, tx + x * textHScale, ty + gs.rise);
        const e = apply(trmBase, tx + (x + adv) * textHScale, ty + gs.rise);
        const w = Math.hypot(e[0] - o[0], e[1] - o[1]);
        const c = g.unicode != null && g.unicode !== '' ? g.unicode : String.fromCharCode(g.originalCharCode);
        addChar(c, o[0], o[1], size, font.name, w, dir);
        x += adv + spacing * fontDirection;
      }
      tx += x * textHScale;
    };
    const moveText = (x, y) => { tx = lineX += x; ty = lineY += y; };

    const paint = (type) => {   // type: 'f' | 's' | 'fs'
      if (!pathSegs.length) return;
      const segs = pathSegs;
      pathSegs = [];
      const emit = (t) => {
        const { items, rect } = tracePath(segs, gs.ctm, t === 'f');
        if (!items.length) return;
        const d = { type: t, items, rect };
        if (t === 's') d.width = Math.sqrt(Math.abs(gs.ctm[0] * gs.ctm[3] - gs.ctm[1] * gs.ctm[2])) * gs.lineWidth;
        // jm_append_merge: a stroke right after a fill with the same items becomes one 'fs'
        const prev = drawings[drawings.length - 1];
        if (t === 's' && prev && prev.type === 'f' && itemsEqual(prev.items, items)) {
          prev.type = 'fs';
          if (prev.width === undefined) prev.width = d.width;
          return;
        }
        drawings.push(d);
      };
      if (type === 'fs') { emit('f'); emit('s'); } else emit(type);
    };

    const fn = ol.fnArray, args = ol.argsArray;
    for (let i = 0; i < fn.length; i++) {
      const op = fn[i], a = args[i];
      switch (op) {
        case OPS.save: stack.push({ ...gs }); break;
        case OPS.restore: if (stack.length) gs = stack.pop(); break;
        case OPS.transform: gs.ctm = mmul(gs.ctm, a); break;
        case OPS.paintFormXObjectBegin:
          stack.push({ ...gs });
          if (a && a[0]) gs.ctm = mmul(gs.ctm, a[0]);
          break;
        case OPS.paintFormXObjectEnd: if (stack.length) gs = stack.pop(); break;
        case OPS.setLineWidth: gs.lineWidth = a[0]; break;
        case OPS.setGState:
          for (const [k, v] of a[0]) {
            if (k === 'LW') gs.lineWidth = v;
            else if (k === 'Font') { gs.font = v[0]; gs.fontSize = v[1]; }
          }
          break;
        // ---- text
        case OPS.beginText: tm = [1, 0, 0, 1, 0, 0]; tx = ty = lineX = lineY = 0; break;
        case OPS.endText: break;
        case OPS.setFont: gs.font = a[0]; gs.fontSize = a[1]; break;
        case OPS.setCharSpacing: gs.charSpacing = a[0]; break;
        case OPS.setWordSpacing: gs.wordSpacing = a[0]; break;
        case OPS.setHScale: gs.hScale = a[0] / 100; break;
        case OPS.setTextRise: gs.rise = a[0]; break;
        case OPS.setLeading: gs.leading = -a[0]; break;
        case OPS.setTextMatrix: tm = [...a]; tx = ty = lineX = lineY = 0; break;
        case OPS.moveText: moveText(a[0], a[1]); break;
        case OPS.setLeadingMoveText: gs.leading = a[1]; moveText(a[0], a[1]); break;
        case OPS.nextLine: moveText(0, gs.leading); break;
        case OPS.showText: case OPS.showSpacedText: showText(a[0]); break;
        case OPS.nextLineShowText: moveText(0, gs.leading); showText(a[0]); break;
        case OPS.nextLineSetSpacingShowText:
          gs.wordSpacing = a[0]; gs.charSpacing = a[1]; moveText(0, gs.leading); showText(a[2]); break;
        // ---- paths
        case OPS.constructPath: {
          const [ops, coords] = a;
          let k = 0, cx = 0, cy = 0;
          for (const o of ops) {
            if (o === OPS.moveTo) { cx = coords[k++]; cy = coords[k++]; pathSegs.push(['m', cx, cy]); }
            else if (o === OPS.lineTo) { cx = coords[k++]; cy = coords[k++]; pathSegs.push(['l', cx, cy]); }
            else if (o === OPS.curveTo) {
              const c = coords.slice(k, k + 6); k += 6;
              pathSegs.push(['c', ...c]); cx = c[4]; cy = c[5];
            } else if (o === OPS.curveTo2) {          // 'v': first control point = current point
              const c = coords.slice(k, k + 4); k += 4;
              pathSegs.push(['c', cx, cy, c[0], c[1], c[2], c[3]]); cx = c[2]; cy = c[3];
            } else if (o === OPS.curveTo3) {          // 'y': second control point = end point
              const c = coords.slice(k, k + 4); k += 4;
              pathSegs.push(['c', c[0], c[1], c[2], c[3], c[2], c[3]]); cx = c[2]; cy = c[3];
            } else if (o === OPS.closePath) { pathSegs.push(['h']); }
            else if (o === OPS.rectangle) {
              const c = coords.slice(k, k + 4); k += 4;
              pathSegs.push(['re', ...c]); cx = c[0]; cy = c[1];
            }
          }
          break;
        }
        case OPS.stroke: paint('s'); break;
        case OPS.closeStroke: pathSegs.push(['h']); paint('s'); break;
        case OPS.fill: case OPS.eoFill: paint('f'); break;
        case OPS.fillStroke: case OPS.eoFillStroke: paint('fs'); break;
        case OPS.closeFillStroke: case OPS.closeEOFillStroke: pathSegs.push(['h']); paint('fs'); break;
        case OPS.endPath: pathSegs = []; break;
        default: break;
      }
    }
    endSpan();

    // ---- same classification as vecread.py Page.__init__
    for (const d of drawings) {
      const items = d.items;
      if (d.type === 's' && items.length === 1 && items[0][0] === 'l') {
        const p1 = items[0][1], p2 = items[0][2];
        const w = d.width || 0;
        if (Math.abs(p1[1] - p2[1]) < 0.05) pg.hlines.push([Math.min(p1[0], p2[0]), Math.max(p1[0], p2[0]), p1[1], w]);
        else if (Math.abs(p1[0] - p2[0]) < 0.05) pg.vlines.push([p1[0], Math.min(p1[1], p2[1]), Math.max(p1[1], p2[1]), w]);
      } else if (d.type === 'f' && items.length && items.every((i) => i[0] === 'l') && items.length >= 3) {
        const pts = items.map((i) => i[1]).concat([items[items.length - 1][2]]);
        const xs = pts.map((p) => p[0]);
        const xl = Math.min(...xs), xr = Math.max(...xs);
        if (xr - xl < 1.5) continue;
        const left = pts.filter((p) => Math.abs(p[0] - xl) < 0.3).map((p) => p[1]);
        const right = pts.filter((p) => Math.abs(p[0] - xr) < 0.3).map((p) => p[1]);
        if (!left.length || !right.length) continue;
        const th = (Math.max(...left) - Math.min(...left) + Math.max(...right) - Math.min(...right)) / 2;
        pg.beams.push([xl, sum(left) / left.length, xr, sum(right) / right.length, th]);
      } else if (d.type === 'f' && items.length && items.every((i) => i[0] === 're')) {
        for (const i of items) pg.rects.push([...i[1]]);
      } else if (items.some((i) => i[0] === 'c')) {
        pg.curves.push([...d.rect]);
      }
    }
    return pg;
  }
}

function findStaves(pg) {
  // Groups of 5 long, evenly spaced horizontal lines.
  const longs = pg.hlines.filter((h) => h[1] - h[0] > 120)
    .sort((a, b) => (pyRound1(a[2]) - pyRound1(b[2])) || (a[0] - b[0]));
  // merge segments at the same y
  const rows = [];
  for (const h of longs) {
    const r = rows[rows.length - 1];
    if (r && Math.abs(r[2] - h[2]) < 0.2 && h[0] <= r[1] + 2) rows[rows.length - 1] = [r[0], Math.max(r[1], h[1]), r[2], h[3]];
    else rows.push(h);
  }
  const staves = [];
  let i = 0;
  while (i + 4 < rows.length) {
    const grp = rows.slice(i, i + 5);
    const gaps = [0, 1, 2, 3].map((k) => grp[k + 1][2] - grp[k][2]);
    if (Math.max(...gaps) - Math.min(...gaps) < 0.3 && gaps[0] > 2.5 && gaps[0] < 12 && Math.abs(grp[0][0] - grp[4][0]) < 3) {
      const sp = (grp[4][2] - grp[0][2]) / 4;
      staves.push({ top: grp[0][2], bot: grp[4][2], sp, x0: Math.min(...grp.map((g) => g[0])), x1: Math.max(...grp.map((g) => g[1])) });
      i += 5;
    } else i += 1;
  }
  return staves;
}

function groupSystems(pg, staves) {
  const systems = [];
  for (const st of staves) {
    if (systems.length) {
      const last = systems[systems.length - 1];
      const prev = last[last.length - 1];
      const joined = pg.vlines.some((v) => Math.abs(v[1] - prev.top) < 0.8 && Math.abs(v[2] - st.bot) < 0.8);
      if (joined && st.top - prev.bot < 24 * st.sp) { last.push(st); continue; }
    }
    systems.push([st]);
  }
  return systems;
}

// ------------------------------------------------------------------ reading a staff
const staffDist = (s, y) => (s.top <= y && y <= s.bot ? 0 : Math.min(Math.abs(y - s.top), Math.abs(y - s.bot)));

class Reader {
  constructor(pages) {
    this.pages = pages;   // extracted Page objects
    this.warnings = [];
    this.tempo = null;
  }

  read() {
    // Returns list of systems; each system = list of staves; each staff = list of bars.
    const out = [];
    this.pages.forEach((pg, pno) => {
      if (this.tempo === null) this.tempo = findTempo(pg);
      const staves = findStaves(pg);
      this.pageStaves = staves;
      for (const system of groupSystems(pg, staves)) {
        out.push(system.map((st) => this.readStaff(pg, system, st, pno)));
      }
    });
    return out;
  }

  // -- assign every glyph / line to its nearest staff in the system
  owned(pg, system, st) {
    const nearest = (y) => {
      let best = null, bd = 1e9;
      for (const s of this.pageStaves) {   // the whole page: notes hanging below one line must not leak into the next
        const d = staffDist(s, y);
        if (d < bd) { best = s; bd = d; }
      }
      return [best, bd];
    };
    const glyphs = [];
    for (const g of pg.glyphs) {
      const tupletDigit = isDigit(g.c) && startsWithAny(g.font, MUSIC_FONTS);
      if (!(g.music || tupletDigit) || !(st.x0 - 2 <= g.x && g.x <= st.x1 + 2)) continue;
      const [s, d] = nearest(g.y);
      if (s === st && d < 9 * st.sp) glyphs.push(g);
    }
    return glyphs;
  }

  readStaff(pg, system, st, pno) {
    const sp = st.sp;
    const glyphs = this.owned(pg, system, st);
    const sysTop = system[0].top, sysBot = system[system.length - 1].bot;
    // barlines: vertical lines covering this staff top..bottom
    const headsHere = glyphs.filter((g) => has(NOTEHEADS, g.c));
    const isStem = (v) => headsHere.some((h) => (Math.abs(h.y - v[1]) < 0.7 * sp || Math.abs(h.y - v[2]) < 0.7 * sp)
      && -1.5 * sp - 1 <= h.x - v[0] && h.x - v[0] <= 0.5);   // a stem exactly one staff tall: a notehead at one end
    const multi = system.length > 1;
    const xs = pg.vlines.filter((v) => v[1] <= st.top + 0.6 && v[2] >= st.bot - 0.6
      && v[1] >= sysTop - 0.6 && v[2] <= sysBot + 0.6
      // in a bracketed two-staff system real barlines run through both staves
      && (!multi || (v[1] <= sysTop + 0.6 && v[2] >= sysBot - 0.6))
      && st.x0 + 4 < v[0] && v[0] <= st.x1 + 0.6
      && !isStem(v)).map((v) => v[0]).sort((a, b) => a - b);
    const barsX = [];
    for (const x of xs) {
      if (barsX.length && x - barsX[barsX.length - 1] < 4) barsX[barsX.length - 1] = x;
      else barsX.push(x);
    }
    const edges = [st.x0, ...barsX];
    const mine = (y) => minBy(this.pageStaves, (s) => staffDist(s, y)) === st;
    const stems = pg.vlines.filter((v) => mine((v[1] + v[2]) / 2)
      && st.top - 7 * sp <= v[1] && v[2] <= st.bot + 7 * sp && 1.5 * sp < v[2] - v[1]
      && !(v[1] <= st.top + 0.6 && v[2] >= st.bot - 0.6 && barsX.some((b) => Math.abs(v[0] - b) < 0.1)));
    const beams = pg.beams.filter((b) => mine((b[1] + b[3]) / 2) && st.top - 8 * sp < (b[1] + b[3]) / 2 && (b[1] + b[3]) / 2 < st.bot + 8 * sp
      && st.x0 <= b[0] && b[2] <= st.x1 + 1);
    const curves = pg.curves.filter((c) => mine((c[1] + c[3]) / 2) && st.top - 6 * sp < (c[1] + c[3]) / 2 && (c[1] + c[3]) / 2 < st.bot + 6 * sp);
    const bars = [];
    for (let k = 0; k < edges.length - 1; k++) {
      const a = edges[k], b = edges[k + 1];
      if (b - a < 3) continue;
      const gs = glyphs.filter((g) => a - 0.5 <= g.x && g.x < b - 0.5);
      bars.push({
        x0: a, x1: b, glyphs: gs, staff: st, sys_start: bars.length === 0, stems: stems.filter((s) => a <= s[0] && s[0] < b + 0.5),
        beams, curves, rects: pg.rects.filter((r) => a <= r[0] && r[2] <= b + 0.5 && st.top - 2 * sp <= r[1] && r[1] <= st.bot + 2 * sp),
        last: k === edges.length - 2, page: pno,
      });
    }
    // anything after the last barline (courtesy key/time signature) is dropped
    return bars;
  }
}

function findTempo(pg) {
  // "q = 160": q is a quarter-note glyph in the music text font, followed by "= 160" in ordinary text
  for (const g of pg.glyphs) {
    if (g.c === 'q' && g.font.includes('Text')) {
      for (const t of pg.texts) {
        const m = /=\s*(\d{2,3})/.exec(t[0]);
        if (m && Math.abs(t[2] - g.y) < 3 && t[1] - g.x > 0 && t[1] - g.x < 30) return parseInt(m[1], 10);
      }
    }
  }
  for (const t of pg.texts) {
    const m = /=\s*(\d{2,3})/.exec(t[0]);
    if (m) return parseInt(m[1], 10);
  }
  return null;
}

// ------------------------------------------------------------------ turning a bar into events
class BarParser {
  constructor(bar, state, warn, prefer = 'up') {
    // prefer: which voice this line wants when one staff holds two ('up' = upper line, 'down' = lower line)
    this.bar = bar; this.st = bar.staff; this.state = state; this.warn = warn;
    this.sp = this.st.sp;
    this.prefer = prefer;
  }

  pos(y) {
    // staff position: 0 = bottom line, 1 = first space, ... (half spaces)
    return pyRound((this.st.bot - y) / (this.sp / 2));
  }

  parse() {
    const sp = this.sp, gs = this.bar.glyphs;
    const big = gs.filter((g) => g.size > 14);           // skip grace / cue notes
    const heads = big.filter((g) => has(NOTEHEADS, g.c) && g.size < 18);
    const rests = big.filter((g) => has(RESTS, g.c));
    const accs = big.filter((g) => has(ACCIDENTALS, g.c));
    const dots = big.filter((g) => AUG_DOTS.has(g.c));
    const digits = gs.filter((g) => isDigit(g.c));
    const flags = big.filter((g) => has(FLAGS, g.c));
    const wholeRest = big.some((g) => WHOLE_BAR_REST.has(g.c));
    const headW = 1.33 * sp;

    // ---- clef
    for (const g of big) {
      if (g.c === '&') this.state.clef = 'G';
      else if (g.c === '?') this.state.clef = 'F';
    }
    // ---- accidentals attached to notes vs key signature
    // ---- key signature: accidentals right after the clef / barline, in the standard order
    // (flats B E A D G C F, sharps F C G D A E B), evenly spaced. Anything else is a note's own accidental.
    const firstHeadX = Math.min(...heads.map((h) => h.x), ...rests.map((r) => r.x), this.bar.x1);
    // an accidental belongs to a note when it is that notehead's nearest accidental on the same line
    const nearestAcc = new Set();
    for (const h of heads) {
      const near = accs.filter((a) => Math.abs(h.y - a.y) < 0.6 && h.x - a.x > 1.0 && h.x - a.x < 14);
      if (near.length) nearestAcc.add(minBy(near, (a) => h.x - a.x));
    }
    const ownNote = (a) => nearestAcc.has(a);
    const beforeFirst = sortBy(accs.filter((a) => a.x < firstHeadX), (a) => a.x);
    const ksCands = beforeFirst.filter((a) => !ownNote(a));
    const bottom = this.state.clef === 'G' ? 30 : 18;
    const FLAT_DN = this.state.clef === 'G' ? [34, 37, 33, 36, 32, 35, 31] : [20, 23, 19, 22, 18, 21, 17];
    const SHARP_DN = this.state.clef === 'G' ? [38, 35, 39, 36, 33, 37, 34] : [24, 21, 25, 22, 19, 23, 20];
    const runLen = (seq, order) => {
      let k = 0, lastX = null;
      for (const a of seq) {
        const dn = bottom + this.pos(a.y);
        if (k < 7 && (dn === order[k] || dn - 7 === order[k] || dn + 7 === order[k]) && (lastX === null || a.x - lastX < 1.4 * sp)) {
          k += 1; lastX = a.x;
        } else break;
      }
      return k;
    };
    const readKey = (cands) => {
      // signed key from accidentals in key-signature order (null if they don't start one) + those used
      const rest = cands.filter((a) => a.c !== 'n');
      if (!rest.length) return [null, []];
      const seq = rest.filter((a) => a.c === rest[0].c);
      if (rest[0].c === 'b') { const k = runLen(seq, FLAT_DN); return [k ? -k : null, seq.slice(0, k)]; }
      if (rest[0].c === '#') { const k = runLen(seq, SHARP_DN); return [k ? k : null, seq.slice(0, k)]; }
      return [null, []];
    };
    const [kAll, usedAll] = readKey(beforeFirst);    // every accidental before the first note
    const [kFree, usedFree] = readKey(ksCands);      // only those that don't belong to a note
    const natFree = ksCands.filter((a) => a.c === 'n');
    let newKey = null, ksUsed = [];
    if (this.bar.sys_start && kAll !== null && kAll === this.state.key) {
      newKey = kAll; ksUsed = usedAll;               // the usual repeat of the key at the start of each line
    } else if (kFree !== null) {
      newKey = kFree; ksUsed = usedFree;             // a real key change
    } else if (natFree.length || this.bar.sys_start) {
      newKey = 0;                                    // naturals cancelling the key, or a line with no key = C
    }
    // ---- each notehead takes the nearest remaining accidental just left of it on the same line
    const attached = new Map(), taken = new Set(ksUsed);
    for (const h of heads) {
      let best = null;
      for (const a of accs) {
        if (taken.has(a)) continue;
        const dx = h.x - a.x;
        if (Math.abs(h.y - a.y) < 0.6 && dx > 1.0 && dx < 14 && (best === null || dx < best[0])) best = [dx, a];
      }
      if (best) { attached.set(h, best[1]); taken.add(best[1]); }
    }
    const firstEventX = firstHeadX;
    let keyChanged = false;
    if (newKey !== null && newKey !== this.state.key) { this.state.key = newKey; keyChanged = true; }
    // ---- time signature: digits inside the staff, before the first note
    let timeChanged = false;
    const tdig = digits.filter((d) => Math.abs(d.size - 17.1) < 0.6 && this.st.top - 1 <= d.y && d.y <= this.st.bot + 1 && d.x < firstEventX);
    if (tdig.length) {
      const mid = (this.st.top + this.st.bot) / 2;
      const num = sortBy(tdig.filter((d) => d.y < mid), (d) => d.x).map((d) => d.c).join('');
      const den = sortBy(tdig.filter((d) => d.y >= mid), (d) => d.x).map((d) => d.c).join('');
      if (num && den) {
        const t = [parseInt(num, 10), parseInt(den, 10)];
        if (t[0] !== this.state.time[0] || t[1] !== this.state.time[1]) { this.state.time = t; timeChanged = true; }
      }
    }
    const [beats, bt] = this.state.time;
    const barLen = F(beats * 4, bt);
    this.state.bar_len = barLen;

    // ---- multi-bar rest: thick rect + big number above the staff
    // (big bold number above the staff in a bar without notes; the thick bar itself may be
    //  drawn as a rectangle or as a filled shape depending on the program)
    if (this.bar.rects.length || !heads.length) {
      const nums = digits.filter((d) => d.size > 18 && d.y < this.st.top + 1);
      if (nums.length && !heads.length) {
        const n = parseInt(sortBy(nums, (d) => d.x).map((d) => d.c).join(''), 10);
        return { multirest: n, key_changed: keyChanged, time_changed: timeChanged, bar_len: barLen };
      }
    }

    // ---- stems & note grouping
    const stems = this.bar.stems;
    const chords = [];  // each: {x, heads, stem: [x,y0,y1]|null, up}
    const used = new Set();
    for (const s of stems) {
      const [sx, y0, y1] = s;
      const members = [];
      for (const h of heads) {
        if (h.c === 'w' || used.has(h)) continue;
        if (y0 - 0.7 * sp <= h.y && h.y <= y1 + 0.7 * sp) {
          if (Math.abs(sx - h.x) < 1.3) members.push([h, false]);              // stem on the left: stem down
          else if (Math.abs(sx - (h.x + headW)) < 1.6) members.push([h, true]); // stem on the right: stem up
        }
      }
      // second-interval heads sit on the other side of the stem
      if (!members.length) continue;
      const up = members.filter((m) => m[1]).length >= members.filter((m) => !m[1]).length;
      const mh = members.map((m) => m[0]);
      const ext = up
        ? heads.filter((h) => !used.has(h) && !mh.includes(h) && Math.abs(h.x - sx) < 1.3 && y0 - 0.7 * sp <= h.y && h.y <= y1 + 0.7 * sp)
        : heads.filter((h) => !used.has(h) && !mh.includes(h) && Math.abs(h.x + headW - sx) < 1.6 && y0 - 0.7 * sp <= h.y && h.y <= y1 + 0.7 * sp);
      const hs = [...mh, ...ext];
      for (const h of hs) used.add(h);
      chords.push({ x: Math.min(...hs.map((h) => h.x)), heads: hs, stem: s, up });
    }
    for (const h of heads) {  // stemless (whole notes) or unmatched
      if (used.has(h)) continue;
      // whole notes a second apart are printed side by side: still one chord
      const near = chords.filter((c) => c.stem === null && Math.abs(c.x - h.x) < Math.max(headW, 1.15 * h.w)
        && Math.min(...c.heads.map((o) => Math.abs(o.y - h.y))) <= 6 * sp);
      if (near.length) near[0].heads.push(h);
      else chords.push({ x: h.x, heads: [h], stem: null, up: true });
      used.add(h);
    }

    // ---- base durations
    let events = [];
    for (const c of chords) {
      const kind = NOTEHEADS[c.heads[0].c];
      let d;
      if (kind === 'whole') d = F(4);
      else if (kind === 'breve') d = F(8);
      else if (kind === 'half') d = F(2);
      else {
        let n = 0;
        if (c.stem) {
          const [sx, y0, y1] = c.stem;
          const levels = [];   // beams touching this stem; a beam drawn in pieces counts once
          c.beam_ids = new Set();
          for (const b of this.bar.beams) {
            if (b[0] - 0.8 <= sx && sx <= b[2] + 0.8) {
              const yb = b[1] + (b[3] - b[1]) * (b[2] > b[0] ? (sx - b[0]) / (b[2] - b[0]) : 0);
              if (y0 - 1.2 <= yb && yb <= y1 + 1.2) {
                c.beam_ids.add(b);
                if (levels.every((l) => Math.abs(yb - l) > 0.6 * b[4] + 0.3)) levels.push(yb);
              }
            }
          }
          n = levels.length;
          if (n === 0) {
            const tipY = c.up ? y0 : y1;
            for (const f of flags) {
              if (Math.abs(f.x - sx) < 2.5 && Math.abs(f.y - tipY) < 4.5 * sp) n = Math.max(n, FLAGS[f.c]);
            }
          }
        }
        d = F(1, 2 ** n);
      }
      c.base = d;
      c.kind = 'note';
      events.push(c);
    }
    for (const r of rests) events.push({ x: r.x, kind: 'rest', base: RESTS[r.c], glyph: r, y: r.y });
    events = sortBy(events, (e) => e.x);

    // ---- dots. Staccato dots sit centred over/under a notehead (+1.9 pt);
    // rhythm dots sit to the right of the note (about +13 pt from its left edge).
    const articulation = (d) => heads.some((h) => d.x - h.x >= 1.0 && d.x - h.x <= 2.8 && Math.abs(d.y - h.y) >= 0.8 * sp);
    const rdots = sortBy(dots.filter((d) => !articulation(d)), (d) => d.x);
    for (const e of events) {
      let n = 0;
      if (e.kind === 'note') {
        const hx = Math.max(...e.heads.map((h) => h.x));
        // in a chord every notehead has its own dot: count dots per notehead row
        for (const y of e.heads.map((h) => h.y)) {
          let k = 0;
          for (const d of rdots) {
            const dx = d.x - hx;
            if (dx >= 1.6 * sp && dx <= 3.8 * sp + k * 0.9 * sp && d.y - y >= -0.8 * sp && d.y - y <= 0.45 * sp) k += 1;
          }
          n = Math.max(n, k);
        }
      } else {
        const rx = e.x, rw = e.glyph.w;
        for (const d of rdots) {
          if (rx + 0.5 * rw <= d.x && d.x <= rx + rw + 1.8 * sp + n * 0.9 * sp && Math.abs(d.y - e.y) <= 2.2 * sp) n += 1;
        }
      }
      e.dots = Math.min(n, 2);
      e.dur0 = e.base.mul(F(2).sub(F(1, 2 ** e.dots)));
      e.dur = e.dur0;
    }

    const tupDigits = gs.filter((d) => isDigit(d.c) && d.size < 12);
    // ---- pitches
    const clefBottom = this.state.clef === 'G' ? 30 : 18;   // diatonic index of the bottom line (E4 / G2)
    const carry = new Map();
    for (const e of events) {
      if (e.kind !== 'note') continue;
      const notes = [];
      for (const h of sortBy(e.heads, (h) => -h.y)) {
        const dn = clefBottom + this.pos(h.y);
        const step = STEPS[mod(dn, 7)], octv = Math.floor(dn / 7);
        const a = attached.get(h);
        const explicit = a !== undefined;
        let alter;
        if (a !== undefined) { alter = ACCIDENTALS[a.c]; carry.set(dn, alter); }
        else if (carry.has(dn)) alter = carry.get(dn);
        else alter = keyAlter(this.state.key, step);
        notes.push({ step, alter, octave: octv, x: h.x, y: h.y, dn, explicit });
      }
      e.notes = notes;
    }

    // ---- whole-bar rest
    if (!events.length || (wholeRest && events.every((e) => e.kind === 'rest'))) {
      events = [{ kind: 'rest', dur: barLen, base: barLen, dots: 0, x: this.bar.x0, measure: true }];
      return { events, total: barLen, bar_len: barLen, key_changed: keyChanged, time_changed: timeChanged };
    }

    // ---- try the bar as one voice; if it doesn't add up and there are two voices
    // (stems up and down), take the upper voice, then the lower one
    const mid = (this.st.top + this.st.bot) / 2;
    let options = [events];
    const ups = events.filter((e) => e.kind === 'note' && e.stem && e.up);
    const downs = events.filter((e) => e.kind === 'note' && e.stem && !e.up);
    const bare = events.filter((e) => e.kind === 'note' && !e.stem);          // whole notes
    const hiRests = events.filter((e) => e.kind === 'rest' && e.y < mid + 0.6 * sp);
    const loRests = events.filter((e) => e.kind === 'rest' && e.y > mid - 0.6 * sp);
    if ((ups.length && downs.length) || ((ups.length || downs.length) && bare.length)) {
      const byX = (evs) => sortBy(evs, (e) => e.x);
      const upOpts = [byX([...ups, ...hiRests]), byX([...ups, ...bare, ...hiRests])];
      const downOpts = [byX([...downs, ...loRests]), byX([...downs, ...bare, ...loRests]), byX([...bare, ...loRests])];
      // the lower line takes the lower voice first; the upper line the upper voice
      const voiceOpts = this.prefer === 'down' ? [...downOpts, ...upOpts] : [...upOpts, ...downOpts];
      // a single melody whose stems point both ways adds up as it is: only split voices when it doesn't
      options = [events, ...voiceOpts];
      options = options.filter((o) => o.length);
    }
    // two-note tremolo (e.g. A–B♭ "shake"): strokes float between two stems without touching them;
    // the pair together lasts as long as one of the notes
    const stemEvents = sortBy(events.filter((e) => e.kind === 'note' && e.stem), (e) => e.stem[0]);
    for (let i = 0; i + 1 < stemEvents.length; i++) {
      const e1 = stemEvents[i], e2 = stemEvents[i + 1];
      const x1s = e1.stem[0], x2s = e2.stem[0];
      const floating = this.bar.beams.filter((b) => x1s + 0.8 < b[0] && b[2] < x2s - 0.8 && b[2] - b[0] < x2s - x1s);
      const beamed = (e) => e.beam_ids && e.beam_ids.size;
      if (floating.length && e1.base.eq(e2.base) && !beamed(e1) && !beamed(e2)) {
        e1.dur0 = e1.dur0.div(2); e2.dur0 = e2.dur0.div(2);
        e1.base = e1.base.div(2); e2.base = e2.base.div(2);
      }
    }
    let chosen = null;
    for (let evs of options) {
      let total = this.applyTuplets(evs, tupDigits);
      if (wholeRest && total.lt(barLen)) {
        evs = [...evs, { kind: 'rest', dur: barLen.sub(total), base: barLen.sub(total), dots: 0, x: this.bar.x0 }];
        total = barLen;
      }
      if (total.eq(barLen)) { chosen = [evs, total]; break; }
    }
    if (chosen === null) {
      const evs = options[0];
      chosen = [evs, this.applyTuplets(evs, tupDigits)];
    }
    const [evs, total] = chosen;
    return { events: evs, total, bar_len: barLen, key_changed: keyChanged, time_changed: timeChanged };
  }

  applyTuplets(events, digits) {
    // Small numbers (3, 5, 6, 7…) over or under a group squeeze its notes. Returns the bar total.
    for (const e of events) { e.dur = e.dur0; delete e.tuplet; }
    const plain = fsum(events.map((e) => e.dur));
    if (plain.eq(this.state.bar_len)) return plain;  // already adds up: any nearby number isn't a tuplet of this bar
    const sp = this.sp;
    for (const d of sortBy(digits, (d) => d.x)) {
      const n = parseInt(d.c, 10);
      if (n < 2) continue;
      const normal = n === 3 ? 2 : [5, 6, 7].includes(n) ? 4 : (n >= 9 && n <= 15) ? 8 : 2;
      const cand = events.filter((e) => !e.tuplet);
      if (!cand.length) continue;
      // the written value of the notes under the number decides the group size
      const near = minBy(cand, (e) => Math.abs(e.x + 2 - d.x));
      const ny = near.kind === 'note' ? near.heads.map((h) => h.y) : [near.y];
      if (Math.abs(near.x - d.x) > 40 || Math.min(...ny.map((y) => Math.abs(d.y - y))) > 9 * sp) continue;
      const unit = near.base;
      const target = unit.mul(n);
      let best = null;
      for (let i = 0; i < cand.length; i++) {
        let tot = F(0), j = i;
        while (j < cand.length && tot.lt(target)) { tot = tot.add(cand[j].dur0); j += 1; }
        if (tot.eq(target)) {
          const run = cand.slice(i, j);
          if (!run.includes(near) && !(run[0].x - 6 <= d.x && d.x <= run[run.length - 1].x + 10)) continue;
          const cx = (run[0].x + run[run.length - 1].x) / 2;
          const dist = Math.abs(cx - d.x) + (run.includes(near) ? 0 : 20);
          if (best === null || dist < best[0]) best = [dist, run];
        }
      }
      if (best) {
        for (const e of best[1]) { e.tuplet = [n, normal]; e.dur = e.dur0.mul(normal).div(n); }
      }
    }
    return fsum(events.map((e) => e.dur));
  }
}

function keyAlter(key, step) {
  const sharps = 'FCGDAEB', flats = 'BEADGCF';
  if (key > 0 && sharps.slice(0, key).includes(step)) return 1;
  if (key < 0 && flats.slice(0, -key).includes(step)) return -1;
  return 0;
}

// ------------------------------------------------------------------ ties
function linkTies(parsedStaff) {
  // parsedStaff: list of [bar, result]. Marks note.tie_start / note.tie_stop.
  // A tie is a curve that starts just right of a chord and ends just before the next chord,
  // joining notes on the same line/space. Each curve belongs to the chord note nearest to it
  // vertically. A curve to a note with its own, different accidental is a slur, not a tie.
  const flat = [];
  for (const [bar, res] of parsedStaff) for (const e of res.events || []) flat.push([bar, e]);
  flat.forEach(([bar, e], i) => {
    if (e.kind !== 'note') return;
    const sp = bar.staff.sp;
    // measure from the whole printed chord (the lower line may keep only one of its notes)
    const xs = e.heads && e.heads.length ? e.heads.map((h) => h.x) : e.notes.map((n) => n.x);
    const left = Math.min(...xs), right = Math.max(...xs) + 1.33 * sp;
    const nxt = flat.slice(i + 1).find((f) => f[1].kind === 'note' || f[1].measure);
    if (!nxt || nxt[1].kind !== 'note') return;
    const [nb, ne] = nxt;
    const nextLeft = Math.min(...(ne.heads && ne.heads.length ? ne.heads.map((h) => h.x) : ne.notes.map((m) => m.x)));
    for (const c of bar.curves) {
      const [x0, y0, x1, y1] = c;
      if (!(left - 1 <= x0 && x0 <= right + 5 && x1 - x0 > 3)) continue;
      const cy = (y0 + y1) / 2;
      const n = minBy(e.notes, (n) => Math.abs(n.y - cy));
      if (Math.abs(n.y - cy) > 2.2 * sp || n.tie_start) continue;
      const same = ne.notes.filter((m) => m.dn === n.dn);
      if (!same.length) continue;
      const m = same[0];
      if (m.explicit && m.alter !== n.alter) continue;  // different printed accidental: a slur
      const endsAtNext = nb.page === bar.page && nb.staff === bar.staff && Math.abs(x1 - nextLeft) < 7;
      // a tie at the end of a line stops at the last barline and continues on the next line
      const runsOff = bar.last && x1 >= bar.x1 - 8 && nb.staff !== bar.staff;
      if (endsAtNext || runsOff) {
        n.tie_start = true;
        m.tie_stop = true;
        m.alter = n.alter;   // the tie carries the accidental over the barline
      }
    }
  });
}

// ------------------------------------------------------------------ MusicXML
function markBeams(events) {
  // Notes whose stems share a beam in the PDF are grouped: begin / continue / end.
  const notes = events.filter((e) => e.kind === 'note');
  for (const e of notes) delete e.beam;
  const shares = (a, b) => {
    if (!a.beam_ids || !a.beam_ids.size || !b.beam_ids) return false;
    for (const x of a.beam_ids) if (b.beam_ids.has(x)) return true;
    return false;
  };
  let i = 0;
  while (i < notes.length) {
    let j = i;
    while (j + 1 < notes.length && shares(notes[j], notes[j + 1])) j += 1;
    if (j > i) {
      notes[i].beam = 'begin';
      for (let k = i + 1; k < j; k++) notes[k].beam = 'continue';
      notes[j].beam = 'end';
    }
    i = j + 1;
  }
}

const noteType = (base) => TYPE_OF[base.key()] || 'quarter';

function buildPartXml(bars) {
  const out = [];
  let num = 0;
  bars.forEach((b, k) => {
    const res = b.res;
    const reps = has(res, 'multirest') ? res.multirest : 1;
    for (let r = 0; r < reps; r++) {
      num += 1;
      let attrs = '';
      if (k === 0 && r === 0) {
        attrs = `<attributes><divisions>${DIV}</divisions><key><fifths>${b.key}</fifths></key>`
          + `<time><beats>${b.time[0]}</beats><beat-type>${b.time[1]}</beat-type></time>`
          + `<clef><sign>${b.clef === 'G' ? 'G' : 'F'}</sign><line>${b.clef === 'G' ? 2 : 4}</line></clef></attributes>`;
      } else if (r === 0 && (res.key_changed || res.time_changed)) {
        attrs = '<attributes>';
        if (res.key_changed) attrs += `<key><fifths>${b.key}</fifths></key>`;
        if (res.time_changed) attrs += `<time><beats>${b.time[0]}</beats><beat-type>${b.time[1]}</beat-type></time>`;
        attrs += '</attributes>';
      }
      let body = '';
      if (k === 0 && r === 0 && b.tempo) {
        body += `<direction placement="above"><direction-type><metronome><beat-unit>quarter</beat-unit>`
          + `<per-minute>${b.tempo}</per-minute></metronome></direction-type><sound tempo="${b.tempo}"/></direction>`;
      }
      const barLen = res.bar_len;
      if (has(res, 'multirest')) {
        body += `<note><rest measure="yes"/><duration>${barLen.mul(DIV).int()}</duration><voice>1</voice></note>`;
      } else {
        markBeams(res.events);
        for (const e of res.events) {
          const dur = e.dur.mul(DIV).round();
          if (dur <= 0) continue;
          const tm = e.tuplet ? `<time-modification><actual-notes>${e.tuplet[0]}</actual-notes><normal-notes>${e.tuplet[1]}</normal-notes></time-modification>` : '';
          if (e.kind === 'rest') {
            const measure = e.measure ? ' measure="yes"' : '';
            const typ = e.measure ? '' : `<type>${noteType(e.base)}</type>` + '<dot/>'.repeat(e.dots);
            body += `<note><rest${measure}/><duration>${dur}</duration><voice>1</voice>${typ}${tm}</note>`;
            continue;
          }
          sortBy(e.notes, (n) => n.dn).forEach((n, i) => {
            const alter = n.alter ? `<alter>${n.alter}</alter>` : '';
            const tie = (n.tie_stop ? '<tie type="stop"/>' : '') + (n.tie_start ? '<tie type="start"/>' : '');
            const tied = (n.tie_stop ? '<tied type="stop"/>' : '') + (n.tie_start ? '<tied type="start"/>' : '');
            const beam = e.beam && !i ? `<beam number="1">${e.beam}</beam>` : '';
            body += `<note>${i ? '<chord/>' : ''}<pitch><step>${n.step}</step>${alter}<octave>${n.octave}</octave></pitch>`
              + `<duration>${dur}</duration>${tie}<voice>1</voice><type>${noteType(e.base)}</type>${'<dot/>'.repeat(e.dots)}`
              + `${tm}<stem>${e.up ? 'up' : 'down'}</stem>${beam}${tied ? `<notations>${tied}</notations>` : ''}</note>`;
          });
        }
      }
      out.push(`<measure number="${num}">${attrs}${body}</measure>`);
    }
  });
  return out.join('\n');
}

function convert(pages) {
  const rd = new Reader(pages);
  const systems = rd.read();
  if (!systems.length) return null;
  const [title, sections] = findSections(pages);
  // group systems by section (a section starts on a page that repeats the title)
  const bySection = [];
  for (const system of systems) {
    const page = system.length && system[0].length ? system[0][0].page : 0;
    let sec = 0;
    sections.forEach((s, i) => { if (s.page <= page) sec = Math.max(sec, i); });
    while (bySection.length <= sec) bySection.push([]);
    bySection[sec].push(system);
  }

  const partXml = [], partList = [], summary = [];
  bySection.forEach((sysList, si) => {
    if (!sysList.length) return;
    const label = sections[si].label || (sections.length > 1 ? `Part ${si + 1}` : 'Cornet');
    const nParts = Math.max(...sysList.map((s) => s.length));
    const parts = Array.from({ length: nParts }, () => []);
    const parsed = Array.from({ length: nParts }, () => []);
    const states = Array.from({ length: nParts }, () => ({ key: 0, time: [4, 4], clef: 'G' }));
    for (const system of sysList) {
      for (let p = 0; p < nParts; p++) {
        const staffBars = system.length > p ? system[p] : system[0];   // single-staff systems feed every line
        for (const bar of staffBars) {
          const res = new BarParser(bar, states[p], rd.warnings, p === 1 ? 'down' : 'up').parse();
          if (p === 1 && nParts > 1) {
            // the lower line plays the lowest note of divisi chords
            for (const e of res.events || []) {
              if (e.kind === 'note' && e.notes.length > 1) e.notes = [minBy(e.notes, (n) => n.dn)];
            }
          }
          parsed[p].push([bar, res]);
          parts[p].push({ res, key: states[p].key, time: states[p].time, clef: states[p].clef, tempo: rd.tempo });
        }
      }
    }
    for (let p = 0; p < nParts; p++) {
      linkTies(parsed[p]);
      let bars = 0;
      const bad = [];
      for (const b of parts[p]) {
        if (has(b.res, 'multirest')) { bars += b.res.multirest; continue; }
        bars += 1;
        if (!b.res.total.eq(b.res.bar_len) && bars > 1) bad.push(bars);
      }
      const name = nParts === 1 ? label : `${label} · ${['upper line', 'lower line', 'line 3', 'line 4'][p]}`;
      const pid = `P${partList.length + 1}`;
      partList.push(`<score-part id="${pid}"><part-name>${escape(name)}</part-name></score-part>`);
      partXml.push(`<part id="${pid}">` + buildPartXml(parts[p]) + '</part>');
      summary.push({ name, bars, bad_bars: bad.length, bad: bad.slice(0, 50) });
    }
  });
  const xml = ['<?xml version="1.0" encoding="UTF-8"?>', '<score-partwise version="3.1">'];
  if (title) xml.push(`<work><work-title>${escape(title)}</work-title></work>`);
  xml.push('<part-list>' + partList.join('') + '</part-list>');
  xml.push(...partXml);
  xml.push('</score-partwise>');
  return { xml: xml.join('\n'), parts: summary, tempo: rd.tempo, title, pages: pages.length };
}

function headerLine(pg) {
  // Instrument label at the top left of a page, e.g. 'B♭ Solo Cornet 1-2'.
  const spans = pg.texts.filter((t) => t[2] < 95 && t[1] < 260)
    .sort((a, b) => (pyRound(a[2]) - pyRound(b[2])) || (a[1] - b[1]));
  if (!spans.length) return null;
  const y = spans[0][2];
  const parts = [];
  for (const t of sortBy(spans.filter((t) => Math.abs(t[2] - y) < 3), (t) => t[1])) {
    let txt = t[0];
    if (t[4].includes('Text')) txt = txt.replace(/b/g, '♭').replace(/#/g, '♯');
    parts.push(txt);
  }
  const label = parts.join('').replace(/\s+/g, ' ').trim();
  return label || null;
}

function findSections(pages) {
  // Title of the piece, and the pages where a new part starts (the title is repeated there).
  const pg0 = pages[0];
  const cands = pg0.texts.filter((t) => t[0].trim().length > 2 && t[2] < 120);
  const title = cands.length ? maxBy(cands, (t) => t[3]) : null;
  const sections = [{ page: 0, label: headerLine(pg0) }];
  if (title) {
    for (let i = 1; i < pages.length; i++) {
      const pg = pages[i];
      if (pg.texts.some((t) => t[0].trim() === title[0].trim() && t[3] >= title[3] * 0.9)) sections.push({ page: i, label: headerLine(pg) });
    }
  }
  return [title ? title[0].trim() : null, sections];
}

function hasMusicGlyphs(pages) {
  let n = 0;
  for (const pg of pages.slice(0, 2)) {
    for (const g of pg.glyphs) if (startsWithAny(g.font, MUSIC_FONTS) && has(NOTEHEADS, g.c)) n += 1;
  }
  return n >= 10;
}

// ------------------------------------------------------------------ public API
function noMusic(msg) {
  const err = new Error(msg);
  err.code = 'NO_MUSIC';
  return err;
}

/** Extract the raw glyph / line lists of every page (exported for debugging / parity tests). */
export async function extractPages(arrayBuffer, onProgress) {
  // copy: pdf.js may transfer (detach) the buffer to its worker, and rejects node Buffers
  const view = ArrayBuffer.isView(arrayBuffer)
    ? new Uint8Array(arrayBuffer.buffer, arrayBuffer.byteOffset, arrayBuffer.byteLength)
    : new Uint8Array(arrayBuffer);
  const data = view.slice();
  const doc = await pdfjs.getDocument({ data, isEvalSupported: false, disableFontFace: true, useSystemFonts: false }).promise;
  try {
    const pages = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      pages.push(await Page.load(page));
      page.cleanup();
      if (onProgress) onProgress({ page: i, pages: doc.numPages });
    }
    return pages;
  } finally {
    doc.destroy();
  }
}

/**
 * Read a notation-software PDF and return MusicXML.
 * @param {ArrayBuffer|Uint8Array} arrayBuffer
 * @param {(p:{page:number,pages:number})=>void} [onProgress]
 * @returns {Promise<{xml:string, parts:{name:string,bars:number,bad_bars:number,bad:number[]}[], tempo:number|null, title:string|null}>}
 */
export async function readPdf(arrayBuffer, onProgress) {
  const pages = await extractPages(arrayBuffer, onProgress);
  if (!hasMusicGlyphs(pages)) throw noMusic('no music glyphs');
  const info = convert(pages);
  if (!info) throw noMusic('no staves found');
  return { xml: info.xml, parts: info.parts, tempo: info.tempo, title: info.title };
}
