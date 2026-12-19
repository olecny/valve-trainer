// Fingerings for Bb trumpet / cornet, in WRITTEN pitch (MIDI numbers).
//
// Built from the harmonic series instead of a hand-typed chart, so every
// real alternate fingering is accepted automatically:
//   written pitch of partial n  =  C3 (48) + 12*log2(n)
//   pressing valves lowers that partial by: 2 = 1, 1 = 2, 1-2 or 3 = 3,
//   2-3 = 4, 1-3 = 5, 1-2-3 = 6 semitones.
// Partials 7, 11, 13, 14 are too out of tune to be used, so they are skipped.

export const COMBOS = ['0', '2', '1', '12', '3', '23', '13', '123'];
export const SEMIS = { '0': 0, '2': 1, '1': 2, '12': 3, '3': 3, '23': 4, '13': 5, '123': 6 };
const PARTIALS = [2, 3, 4, 5, 6, 8, 9, 10, 12, 16];
const NOT_PRIMARY = new Set([9]); // above C6, charts use the 10th partial (D6 = 1, C#6 = 1-2)

export const partialPitch = (n) => 48 + 12 * Math.log2(n);
export const LOWEST = 54;  // F#3 (written), 1-2-3 on the 2nd partial
export const HIGHEST = 96; // C7

const cache = new Map();

/** { primary: '12', accepted: Map(combo -> partial) } or null if out of range. */
export function fingeringsFor(midi) {
  if (cache.has(midi)) return cache.get(midi);
  let result = null;
  if (midi >= LOWEST && midi <= HIGHEST) {
    const accepted = new Map();
    let primary = null, primaryPartial = null, best = 99;
    for (const p of PARTIALS) {
      const d = Math.round(partialPitch(p)) - midi;
      if (d < 0 || d > 6) continue;
      for (const c of COMBOS) {
        if (SEMIS[c] !== d || accepted.has(c)) continue;
        accepted.set(c, p);
      }
      if (!NOT_PRIMARY.has(p) && d < best) {
        best = d;
        primaryPartial = p;
        primary = COMBOS.find((c) => SEMIS[c] === d); // '12' comes before '3'
      }
    }
    // 1-2-3 is only ever the normal fingering (low C#/F#), never a sensible alternate
    if (primary !== '123') accepted.delete('123');
    if (primary) result = { primary, primaryPartial, accepted };
  }
  cache.set(midi, result);
  return result;
}

/** Valves held -> combo string, e.g. {1:true,3:true} -> '13'. */
export function comboOf(valves) {
  const s = (valves[1] ? '1' : '') + (valves[2] ? '2' : '') + (valves[3] ? '3' : '');
  return s || '0';
}

export const prettyCombo = (c) => (c === '0' ? 'open' : c.split('').join('-'));

/** The pitch a fingering produces, aiming at the partial the target note sits on. */
export function soundingWritten(targetMidi, combo) {
  const f = fingeringsFor(targetMidi);
  if (!f) return targetMidi;
  if (f.accepted.has(combo)) return targetMidi;
  return Math.round(partialPitch(f.primaryPartial)) - SEMIS[combo];
}
