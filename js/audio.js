// Web Audio: brass-like synth, metronome, and a "live" voice for your own fingering.
// Everything is synthesised, so no sound files and no internet are needed.

let ctx = null, master = null, brassWave = null;
const mtof = (m) => 440 * Math.pow(2, (m - 69) / 12);

export function audio() {
  if (!ctx) {
    ctx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'interactive' });
    master = ctx.createGain();
    master.gain.value = 0.8;
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -12;
    master.connect(comp).connect(ctx.destination);
    // brass spectrum: strong low harmonics, slowly falling
    const n = 24, real = new Float32Array(n), imag = new Float32Array(n);
    const amps = [0, 1, 0.85, 0.75, 0.62, 0.5, 0.42, 0.33, 0.27, 0.2, 0.16, 0.12, 0.1, 0.08, 0.06, 0.05, 0.04, 0.03, 0.025, 0.02, 0.016, 0.012, 0.01, 0.008];
    for (let i = 1; i < n; i++) imag[i] = amps[i];
    brassWave = ctx.createPeriodicWave(real, imag);
  }
  if (ctx.state === 'suspended') ctx.resume();
  return ctx;
}

export function setVolume(v) { audio(); master.gain.value = v; }

/** Map a performance.now() time (ms) to AudioContext time (s). */
export function perfToCtx(perfMs) {
  const c = audio();
  return c.currentTime + (perfMs - performance.now()) / 1000;
}

function brassVoice(t, vol) {
  const c = audio();
  const osc = c.createOscillator();
  osc.setPeriodicWave(brassWave);
  const vib = c.createOscillator(), vibGain = c.createGain();
  vib.frequency.value = 5.2;
  vibGain.gain.value = 0;
  vib.connect(vibGain).connect(osc.detune);
  const filt = c.createBiquadFilter();
  filt.type = 'lowpass';
  filt.Q.value = 1.2;
  const amp = c.createGain();
  amp.gain.value = 0;
  osc.connect(filt).connect(amp).connect(master);
  osc.start(t); vib.start(t);
  return { osc, vib, vibGain, filt, amp, vol };
}

function attack(v, t, midi) {
  const f = mtof(midi);
  v.osc.frequency.cancelScheduledValues(t);
  v.osc.frequency.setValueAtTime(f, t);
  v.filt.frequency.cancelScheduledValues(t);
  v.filt.frequency.setValueAtTime(f * 1.5, t);
  v.filt.frequency.linearRampToValueAtTime(Math.min(f * 7, 9000), t + 0.045);
  v.filt.frequency.exponentialRampToValueAtTime(Math.min(f * 4, 6000), t + 0.25);
  v.amp.gain.cancelScheduledValues(t);
  v.amp.gain.setValueAtTime(Math.max(v.amp.gain.value * 0.3, 0.0001), t);
  v.amp.gain.linearRampToValueAtTime(v.vol, t + 0.03);
  v.amp.gain.linearRampToValueAtTime(v.vol * 0.75, t + 0.15);
  v.vibGain.gain.cancelScheduledValues(t);
  v.vibGain.gain.setValueAtTime(0, t);
  v.vibGain.gain.linearRampToValueAtTime(0, t + 0.3);
  v.vibGain.gain.linearRampToValueAtTime(9, t + 0.7);
}

/** One complete note (for the melody guide / Listen mode). */
export function playNote(midi, t, dur, vol = 0.22) {
  const v = brassVoice(t, vol);
  attack(v, t, midi);
  const end = t + Math.max(dur * 0.92, 0.06);
  v.amp.gain.setValueAtTime(vol * 0.75, end - 0.04);
  v.amp.gain.linearRampToValueAtTime(0.0001, end + 0.04);
  v.osc.stop(end + 0.1); v.vib.stop(end + 0.1);
}

export function click(t, accent, vol = 0.5) {
  const c = audio();
  const o = c.createOscillator(), g = c.createGain();
  o.type = 'square';
  o.frequency.value = accent ? 1760 : 1175;
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(vol * (accent ? 0.5 : 0.32), t + 0.002);
  g.gain.exponentialRampToValueAtTime(0.0001, t + 0.05);
  o.connect(g).connect(master);
  o.start(t); o.stop(t + 0.06);
}

/** The sound of what YOU are fingering. Stays on while playing, re-attacks per note. */
export class LiveVoice {
  constructor() { this.v = null; this.midi = null; }
  start(vol = 0.2) {
    const c = audio();
    this.v = brassVoice(c.currentTime, vol);
  }
  /** new note: tongued attack */
  articulate(midi, t) {
    if (!this.v) return;
    clearTimeout(this.pending);
    this.midi = midi;
    attack(this.v, Math.max(t, audio().currentTime), midi);
  }
  /** valve change in the middle of a note: jump straight to the new pitch.
   *  A short settle time swallows fingers that don't land at exactly the same
   *  moment (1+3 pressed a few ms apart), so you never hear the in-between note.
   *  reattack=true (just after the note started) re-tongues instead, so a late
   *  finger sounds like a clean late note rather than a scoop. */
  slur(midi, reattack = false) {
    if (!this.v) return;
    clearTimeout(this.pending);
    this.pending = setTimeout(() => {
      if (!this.v || midi === this.midi) return;
      this.midi = midi;
      const t = audio().currentTime;
      if (reattack) { attack(this.v, t, midi); return; }
      this.v.osc.frequency.cancelScheduledValues(t);
      this.v.osc.frequency.setValueAtTime(mtof(midi), t);
    }, 25);
  }
  release(t) {
    if (!this.v) return;
    const now = Math.max(t ?? 0, audio().currentTime);
    this.v.amp.gain.cancelScheduledValues(now);
    this.v.amp.gain.setTargetAtTime(0.0001, now, 0.03);
  }
  stop() {
    if (!this.v) return;
    const t = audio().currentTime;
    this.v.amp.gain.cancelScheduledValues(t);
    this.v.amp.gain.setTargetAtTime(0.0001, t, 0.03);
    this.v.osc.stop(t + 0.3); this.v.vib.stop(t + 0.3);
    this.v = null;
  }
}
