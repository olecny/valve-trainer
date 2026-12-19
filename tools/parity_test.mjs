// Parity test: run the in-browser PDF reader (js/vecread.js) under node and compare its
// MusicXML with tools/vecread.py, bar by bar.
//
//   node tools/parity_test.mjs in.pdf [python.musicxml] [--write js.musicxml]
//
// Without a reference file, the Python reader is run (tools/venv) into a temp dir.
import { readPdf } from '../js/vecread.js';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const wi = args.indexOf('--write');
const writeTo = wi >= 0 ? args.splice(wi, 2)[1] : null;
const [pdf, refArg] = args;
if (!pdf) { console.error('usage: node tools/parity_test.mjs in.pdf [python.musicxml] [--write js.musicxml]'); process.exit(1); }

let ref = refArg;
if (!ref) {
  ref = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'parity-')), 'py.musicxml');
  execFileSync(path.join(here, 'venv/bin/python'), [path.join(here, 'vecread.py'), pdf, ref], { stdio: ['ignore', 'ignore', 'inherit'] });
}

const t0 = Date.now();
const res = await readPdf(new Uint8Array(fs.readFileSync(pdf)));
const ms = Date.now() - t0;
if (writeTo) fs.writeFileSync(writeTo, res.xml);

// split a score into { partId: [measureXml, ...] }
function measures(xml) {
  const out = {};
  for (const m of xml.matchAll(/<part id="([^"]+)">([\s\S]*?)<\/part>/g)) {
    out[m[1]] = [...m[2].matchAll(/<measure number="\d+">[\s\S]*?<\/measure>/g)].map((x) => x[0]);
  }
  return out;
}
const a = measures(fs.readFileSync(ref, 'utf8'));
const b = measures(res.xml);
const head = (x) => x.slice(0, x.indexOf('</part-list>'));
let ok = head(fs.readFileSync(ref, 'utf8')) === head(res.xml);
console.log(`${path.basename(pdf)}: ${ms} ms, title=${res.title}, tempo=${res.tempo}`);
if (!ok) console.log('  header / part-list differs');
for (const pid of new Set([...Object.keys(a), ...Object.keys(b)])) {
  const pa = a[pid] || [], pb = b[pid] || [];
  const diff = [];
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) if (pa[i] !== pb[i]) diff.push(i + 1);
  console.log(`  ${pid}: python ${pa.length} bars, js ${pb.length} bars, ${diff.length} differing${diff.length ? ': ' + diff.slice(0, 30).join(' ') : ''}`);
  if (diff.length) ok = false;
  for (const n of diff.slice(0, 2)) {
    console.log(`    bar ${n}\n      py: ${(pa[n - 1] || '').slice(0, 600)}\n      js: ${(pb[n - 1] || '').slice(0, 600)}`);
  }
}
console.log(ok ? '  IDENTICAL' : '  DIFFERENT');
process.exit(ok ? 0 : 3);
