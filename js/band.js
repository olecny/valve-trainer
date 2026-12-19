// Band music: encrypted packs (packs/*.enc) unlocked in the browser with the band code.
// Format: "VTP1" + salt(16) + iv(12) + AES-256-GCM(gzip(JSON)); key = PBKDF2-SHA256(code, salt, 310 000).
import * as lib from './library.js';

const CODE_KEY = 'tt-band-code';
const ITER = 310000;

export const savedCode = () => { try { return localStorage.getItem(CODE_KEY) || ''; } catch { return ''; } };
const saveCode = (c) => { try { localStorage.setItem(CODE_KEY, c); } catch {} };

async function decrypt(buf, code) {
  const b = new Uint8Array(buf);
  if (String.fromCharCode(...b.slice(0, 4)) !== 'VTP1') throw new Error('Not a band pack');
  const salt = b.slice(4, 20), iv = b.slice(20, 32);
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(code.trim().toLowerCase()), 'PBKDF2', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: ITER, hash: 'SHA-256' }, base,
    { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
  let plain;
  try {
    plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, b.slice(32));
  } catch {
    const e = new Error('Wrong band code'); e.code = 'WRONG_CODE'; throw e;
  }
  const stream = new Blob([plain]).stream().pipeThrough(new DecompressionStream('gzip'));
  return JSON.parse(await new Response(stream).text());
}

/**
 * Unlock every pack with this code and put its parts in the library.
 * Existing parts keep their practice data (tempo, passages, best score); notes are only
 * replaced when the pack is newer and the player hasn't edited that part themselves.
 * Returns { added, updated, kept, packs }.
 */
export async function unlock(code, { quiet = false } = {}) {
  if (!crypto?.subtle) throw new Error('Band music needs a secure (https) page.');
  const idx = await (await fetch('packs/index.json', { cache: 'no-cache' })).json();
  const out = { added: 0, updated: 0, kept: 0, packs: [] };
  for (const p of idx.packs || []) {
    const buf = await (await fetch(`packs/${p.file}`, { cache: 'no-cache' })).arrayBuffer();
    const data = await decrypt(buf, code);
    out.packs.push(data.title);
    const now = Date.now();
    for (const [i, part] of data.parts.entries()) {
      const id = `pack:${data.pack}:${part.slug}`;
      const old = await lib.getScore(id);
      if (!old) {
        // newest first in the library, so give the first part the latest time: they list in score order
        await lib.putScore({ id, title: part.title, part: part.part, xml: part.xml, concert: false, created: now - i,
          bpm: part.bpm || undefined, pack: data.pack, packVersion: data.version });
        out.added++;
      } else if ((old.packVersion || 0) < data.version && !old.userEdited) {
        Object.assign(old, { title: part.title, part: part.part, xml: part.xml, packVersion: data.version });
        await lib.putScore(old);
        out.updated++;
      } else {
        out.kept++;
      }
    }
  }
  saveCode(code);
  return out;
}

/** Quietly fetch newer versions of the band packs if a code was entered before. */
export async function refresh() {
  const code = savedCode();
  if (!code) return null;
  try { return await unlock(code, { quiet: true }); } catch { return null; }
}
