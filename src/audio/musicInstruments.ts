// ============================================================================
// KRUNKEDFALL — Soundtrack Band: instruments, channel strips & deck mixing
// ============================================================================
// A `MusicDeck` is one performance of a theme: it owns a mixing desk of channel
// strips, every sounding voice, and its own equal-power fader, so crossfades and
// cleanup happen as a unit.
//
// Strings (lute, lyre, bass, guitar) are Karplus-Strong plucks rather than raw
// oscillators: real string decay is most of what separates "band" from "beeper".

import type { Instrument, NoteEvent } from './musicScore.js';

const SILENCE = 0.0001;
/** Pluck buffers: the master rolls off well below this rate's Nyquist. */
const PLUCK_RATE = 24000;

export function midiToHz(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

export function tanhCurve(drive: number): Float32Array<ArrayBuffer> {
  const n = 1025;
  const curve = new Float32Array(new ArrayBuffer(n * 4));
  const norm = Math.tanh(drive);
  for (let i = 0; i < n; i++) {
    curve[i] = Math.tanh(((i / (n - 1)) * 2 - 1) * drive) / norm;
  }
  return curve;
}

/** Seeded white noise source in [-1, 1]. */
export function makeNoise(seed: number): () => number {
  let s = seed | 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return ((s >>> 0) / 0xffffffff) * 2 - 1;
  };
}

// ----------------------------------------------------------------------------
// Karplus-Strong strings
// ----------------------------------------------------------------------------

interface PluckFlavor {
  seconds: number;
  /** Seconds to decay by 60 dB. */
  t60: number;
  /** Pick brightness 0..1. */
  bright: number;
  /** Loop damping 0..0.5: how fast highs die. */
  damp: number;
  /** Pick position along the string. */
  pick: number;
}

const PLUCKS = {
  lute: { seconds: 1.7, t60: 1.9, bright: 0.45, damp: 0.5, pick: 0.21 },
  lyre: { seconds: 2.6, t60: 3.6, bright: 0.38, damp: 0.42, pick: 0.31 },
  bass: { seconds: 1.4, t60: 1.8, bright: 0.28, damp: 0.5, pick: 0.17 },
  chug: { seconds: 0.45, t60: 0.5, bright: 0.5, damp: 0.5, pick: 0.11 },
  chord: { seconds: 3.2, t60: 4.5, bright: 0.6, damp: 0.35, pick: 0.13 },
} satisfies Record<string, PluckFlavor>;
export type PluckName = keyof typeof PLUCKS;

function renderPluck(ctx: BaseAudioContext, name: PluckName, midi: number): AudioBuffer {
  const f: PluckFlavor = PLUCKS[name];
  const hz = midiToHz(midi);
  const len = Math.floor(f.seconds * PLUCK_RATE);
  const buf = ctx.createBuffer(1, len, PLUCK_RATE);
  const out = buf.getChannelData(0);

  const period = PLUCK_RATE / hz;
  const delay = period - f.damp; // the damping filter itself adds ~`damp` samples
  const whole = Math.floor(delay);
  const frac = delay - whole;
  const feedback = Math.pow(10, (-3 * period) / (PLUCK_RATE * f.t60));

  // Pick burst: one period of softened noise, combed by pick position.
  const n = Math.ceil(period);
  const noise = makeNoise(0x2f6e2b1 + midi * 7919);
  const burst = new Float32Array(n);
  let lp = 0;
  let mean = 0;
  for (let i = 0; i < n; i++) {
    lp += f.bright * (noise() - lp);
    burst[i] = lp;
    mean += lp / n;
  }
  const tap = Math.max(1, Math.round(n * f.pick));

  let peak = 0;
  let prev = 0;
  for (let i = 0; i < len; i++) {
    const j = i - whole;
    const x0 = j >= 0 ? out[j] : 0;
    const x1 = j >= 1 ? out[j - 1] : 0;
    const read = x0 + (x1 - x0) * frac;
    const damped = read * (1 - f.damp) + prev * f.damp;
    prev = read;
    const excite = i < n ? burst[i] - mean - (i >= tap ? (burst[i - tap] - mean) * 0.8 : 0) : 0;
    const y = excite + damped * feedback;
    out[i] = y;
    const abs = y < 0 ? -y : y;
    if (abs > peak) peak = abs;
  }

  const scale = peak > 0 ? 0.9 / peak : 0;
  const tail = Math.floor(0.04 * PLUCK_RATE);
  for (let i = 0; i < len; i++) {
    out[i] *= scale * Math.min(1, (len - i) / tail);
  }
  return buf;
}

/** Sounds every deck on one AudioContext can share. */
export class SoundBank {
  public readonly noise: AudioBuffer;
  private readonly plucks = new Map<string, AudioBuffer>();

  constructor(private readonly ctx: BaseAudioContext) {
    const sr = ctx.sampleRate || 44100;
    this.noise = ctx.createBuffer(1, Math.floor(sr * 4), sr);
    const ch = this.noise.getChannelData(0);
    const next = makeNoise(0x517cc1b7);
    for (let i = 0; i < ch.length; i++) ch[i] = next();
  }

  public pluck(name: PluckName, midi: number): AudioBuffer {
    const key = `${name}:${midi}`;
    let buf = this.plucks.get(key);
    if (!buf) {
      buf = renderPluck(this.ctx, name, midi);
      this.plucks.set(key, buf);
    }
    return buf;
  }
}

// ----------------------------------------------------------------------------
// Channel strips
// ----------------------------------------------------------------------------

interface StripSpec {
  gain: number;
  pan?: number;
  reverb?: number;
  echo?: number;
  /** Ducked by the kick when the theme pumps. */
  duck?: boolean;
}

const STRIPS: Record<Instrument, StripSpec> = {
  kick: { gain: 0.36 },
  snare: { gain: 0.52, pan: -0.05, reverb: 0.16 },
  hat: { gain: 0.75, pan: 0.22, reverb: 0.05 },
  rim: { gain: 0.62, pan: -0.28, reverb: 0.22, echo: 0.1 },
  shaker: { gain: 0.55, pan: 0.3, reverb: 0.1 },
  tom: { gain: 0.24, pan: -0.12, reverb: 0.35 },
  anvil: { gain: 0.2, pan: 0.32, reverb: 0.4, echo: 0.15 },
  crash: { gain: 0.22, reverb: 0.3 },
  sub: { gain: 0.05, duck: true },
  bass: { gain: 0.17, reverb: 0.03 },
  acid: { gain: 0.11, reverb: 0.12, echo: 0.22, duck: true },
  guitar: { gain: 0.088, reverb: 0.09 },
  lead: { gain: 0.09, pan: 0.1, reverb: 0.28, echo: 0.3 },
  lute: { gain: 0.36, pan: -0.2, reverb: 0.25, echo: 0.12 },
  lyre: { gain: 0.3, pan: 0.18, reverb: 0.45, echo: 0.3 },
  harpa: { gain: 0.09, pan: -0.15, reverb: 0.4, echo: 0.2 },
  horn: { gain: 0.15, pan: 0.12, reverb: 0.45 },
  choir: { gain: 0.16, reverb: 0.5, duck: true },
  flute: { gain: 0.07, pan: 0.15, reverb: 0.45, echo: 0.2 },
  bell: { gain: 0.15, pan: 0.25, reverb: 0.55, echo: 0.35 },
  pad: { gain: 0.06, reverb: 0.4, duck: true },
  pulse: { gain: 0.08, reverb: 0.06 },
};

interface Strip {
  /** Voice inputs; stereo instruments have two, mono ones the same node twice. */
  left: AudioNode;
  right: AudioNode;
  /** Filters that brighten with the section's `open` value. */
  tones: Array<{ param: AudioParam; base: number; span: number }>;
}

/** Drop `param` to silence then raise it, click-free. */
function swell(param: AudioParam, t: number, peak: number, attack: number): void {
  param.setValueAtTime(SILENCE, t);
  param.linearRampToValueAtTime(Math.max(SILENCE, peak), t + attack);
}

/** Attack - hold - exponential release. Returns the time the voice is silent. */
function sustain(
  param: AudioParam,
  t: number,
  peak: number,
  attack: number,
  dur: number,
  release: number,
): number {
  const top = Math.max(SILENCE * 2, peak);
  const off = t + Math.max(attack + 0.01, dur);
  swell(param, t, top, attack);
  param.setValueAtTime(top, off);
  param.exponentialRampToValueAtTime(SILENCE, off + release);
  return off + release;
}

/** Instant attack - exponential decay. Returns the time the voice is silent. */
function strike(param: AudioParam, t: number, peak: number, decay: number, attack = 0.002): number {
  swell(param, t, Math.max(SILENCE * 2, peak), attack);
  param.exponentialRampToValueAtTime(SILENCE, t + attack + decay);
  return t + attack + decay;
}

interface Voice {
  sources: AudioScheduledSourceNode[];
  nodes: AudioNode[];
}

export interface DeckOutputs {
  /** Mastering chain input. */
  dry: AudioNode;
  /** Shared reverb input. */
  reverb: AudioNode;
}

export class MusicDeck {
  private readonly dry: GainNode;
  private readonly wet: GainNode;
  private readonly duck: GainNode;
  private readonly echoIn: GainNode;
  private readonly fixtures: AudioNode[] = [];
  private readonly strips = new Map<Instrument, Strip>();
  private readonly voices = new Set<Voice>();
  private open = 0.5;
  private fade = { from: 0, to: 0, start: 0, dur: 0 };
  private disposed = false;

  constructor(
    private readonly ctx: BaseAudioContext,
    private readonly bank: SoundBank,
    outputs: DeckOutputs,
    stepSec: number,
    private readonly pump = 0,
  ) {
    this.dry = this.fix(ctx.createGain());
    this.wet = this.fix(ctx.createGain());
    this.dry.gain.setValueAtTime(SILENCE, ctx.currentTime);
    this.wet.gain.setValueAtTime(SILENCE, ctx.currentTime);
    this.dry.connect(outputs.dry);
    this.wet.connect(outputs.reverb);

    this.duck = this.fix(ctx.createGain());
    this.duck.connect(this.dry);

    // Dark ping-pong echo locked to a dotted 8th.
    this.echoIn = this.fix(ctx.createGain());
    const tone = this.fix(this.filter('lowpass', 1700, 0.5));
    const a = this.fix(ctx.createDelay(2));
    const c = this.fix(ctx.createDelay(2));
    const panA = this.fix(ctx.createStereoPanner());
    const panC = this.fix(ctx.createStereoPanner());
    const feedback = this.fix(ctx.createGain());
    a.delayTime.setValueAtTime(stepSec * 3, ctx.currentTime);
    c.delayTime.setValueAtTime(stepSec * 3, ctx.currentTime);
    panA.pan.setValueAtTime(-0.6, ctx.currentTime);
    panC.pan.setValueAtTime(0.6, ctx.currentTime);
    feedback.gain.setValueAtTime(0.32, ctx.currentTime);
    this.echoIn.connect(tone);
    tone.connect(a);
    a.connect(panA);
    a.connect(c);
    c.connect(panC);
    c.connect(feedback);
    feedback.connect(a);
    panA.connect(this.dry);
    panC.connect(this.dry);
  }

  // -- fader ------------------------------------------------------------------

  /** Fader position right now (0..1), derived rather than read back from the param. */
  public level(now: number): number {
    const { from, to, start, dur } = this.fade;
    const x = dur <= 0 ? 1 : Math.min(1, Math.max(0, (now - start) / dur));
    const rising = to > from;
    const shape = rising ? Math.sin((x * Math.PI) / 2) : 1 - Math.cos((x * Math.PI) / 2);
    return from + (to - from) * shape;
  }

  /** Equal-power fade from wherever the fader is. */
  public fadeTo(to: number, now: number, seconds: number): void {
    const from = this.level(now);
    const dur = Math.max(0.02, seconds);
    this.fade = { from, to, start: now, dur };
    for (const g of [this.dry.gain, this.wet.gain]) {
      g.cancelScheduledValues(now);
      g.setValueAtTime(Math.max(SILENCE, from), now);
      for (let i = 1; i <= 12; i++) {
        const t = now + (dur * i) / 12;
        g.linearRampToValueAtTime(Math.max(SILENCE, this.level(t)), t);
      }
    }
  }

  /** Glide every brightness-aware filter to a section's openness. */
  public setOpen(open: number, time: number): void {
    this.open = open;
    for (const strip of this.strips.values()) {
      for (const t of strip.tones) t.param.setTargetAtTime(t.base + t.span * open, time, 0.12);
    }
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const v of [...this.voices]) {
      for (const s of v.sources) {
        s.onended = null;
        try {
          s.stop();
        } catch {
          // Already stopped
        }
      }
      for (const n of v.nodes) n.disconnect();
    }
    this.voices.clear();
    for (const n of this.fixtures) n.disconnect();
    this.fixtures.length = 0;
    this.strips.clear();
  }

  // -- node helpers -----------------------------------------------------------

  private fix<T extends AudioNode>(node: T): T {
    this.fixtures.push(node);
    return node;
  }

  private filter(type: BiquadFilterType, hz: number, q: number, gainDb = 0): BiquadFilterNode {
    const f = this.ctx.createBiquadFilter();
    const t = this.ctx.currentTime;
    f.type = type;
    f.frequency.setValueAtTime(hz, t);
    f.Q.setValueAtTime(q, t);
    if (gainDb !== 0) f.gain.setValueAtTime(gainDb, t);
    return f;
  }

  private osc(type: OscillatorType, hz: number, t: number, cents = 0): OscillatorNode {
    const o = this.ctx.createOscillator();
    o.type = type;
    o.frequency.setValueAtTime(hz, t);
    if (cents !== 0) o.detune.setValueAtTime(cents, t);
    return o;
  }

  private noise(): AudioBufferSourceNode {
    const n = this.ctx.createBufferSource();
    n.buffer = this.bank.noise;
    n.loop = true;
    return n;
  }

  private string(name: PluckName, midi: number, t: number, cents = 0): AudioBufferSourceNode {
    const s = this.ctx.createBufferSource();
    s.buffer = this.bank.pluck(name, midi);
    if (cents !== 0) s.playbackRate.setValueAtTime(Math.pow(2, cents / 1200), t);
    return s;
  }

  /** Delayed vibrato on every oscillator given. */
  private vibrato(oscs: OscillatorNode[], t: number, rate: number, cents: number): Voice {
    const lfo = this.osc('sine', rate, t);
    const depth = this.ctx.createGain();
    depth.gain.setValueAtTime(0, t + 0.12);
    depth.gain.linearRampToValueAtTime(cents, t + 0.5);
    lfo.connect(depth);
    for (const o of oscs) depth.connect(o.detune);
    return { sources: [lfo], nodes: [lfo, depth] };
  }

  /** Start a voice, and guarantee it is torn down when it ends. */
  private sound(sources: AudioScheduledSourceNode[], nodes: AudioNode[], t: number, end: number): void {
    const voice: Voice = { sources, nodes: [...sources, ...nodes] };
    this.voices.add(voice);
    let running = sources.length;
    for (const s of sources) {
      s.onended = () => {
        if (--running > 0) return;
        for (const n of voice.nodes) n.disconnect();
        this.voices.delete(voice);
      };
      s.start(t);
      s.stop(end + 0.02);
    }
  }

  // -- channel strips ---------------------------------------------------------

  private strip(inst: Instrument): Strip {
    const existing = this.strips.get(inst);
    if (existing) return existing;

    const ctx = this.ctx;
    const spec = STRIPS[inst];
    const out = this.fix(ctx.createGain());
    out.gain.setValueAtTime(spec.gain, ctx.currentTime);

    let tail: AudioNode = out;
    if (spec.pan) {
      const p = this.fix(ctx.createStereoPanner());
      p.pan.setValueAtTime(spec.pan, ctx.currentTime);
      out.connect(p);
      tail = p;
    }
    tail.connect(spec.duck ? this.duck : this.dry);
    const send = (amount: number | undefined, dest: AudioNode): void => {
      if (!amount) return;
      const g = this.fix(ctx.createGain());
      g.gain.setValueAtTime(amount, ctx.currentTime);
      tail.connect(g);
      g.connect(dest);
    };
    send(spec.reverb, this.wet);
    send(spec.echo, this.echoIn);

    const tones: Strip['tones'] = [];
    const tone = (f: BiquadFilterNode, base: number, span: number): BiquadFilterNode => {
      f.frequency.setValueAtTime(base + span * this.open, ctx.currentTime);
      tones.push({ param: f.frequency, base, span });
      return f;
    };
    /** Wire nodes in series into `dest`, returning the first. */
    const chain = (dest: AudioNode, ...nodes: AudioNode[]): AudioNode => {
      nodes.forEach((n, i) => {
        this.fix(n);
        n.connect(nodes[i + 1] ?? dest);
      });
      return nodes[0];
    };
    const shaper = (drive: number): WaveShaperNode => {
      const s = ctx.createWaveShaper();
      s.curve = tanhCurve(drive);
      s.oversample = '2x';
      return s;
    };
    const side = (pan: number): StereoPannerNode => {
      const p = ctx.createStereoPanner();
      p.pan.setValueAtTime(pan, ctx.currentTime);
      return p;
    };

    let left: AudioNode = out;
    let right: AudioNode = out;
    switch (inst) {
      case 'guitar': {
        // Double-tracked amp: tighten lows, drive, speaker cabinet.
        const amp = (pan: number): AudioNode =>
          chain(
            out,
            this.filter('highpass', 85, 0.7),
            this.filter('peaking', 620, 0.8, 4),
            shaper(7),
            tone(this.filter('lowpass', 2000, 0.8), 1500, 1500),
            this.filter('lowpass', 3400, 0.6),
            this.filter('peaking', 380, 1, -3),
            side(pan),
          );
        left = amp(-0.62);
        right = amp(0.62);
        break;
      }
      case 'pad': {
        const wash = (pan: number, rate: number): AudioNode => {
          const f = tone(this.filter('lowpass', 800, 0.5), 420, 900);
          const drift = this.osc('sine', rate, ctx.currentTime);
          const depth = ctx.createGain();
          depth.gain.setValueAtTime(130, ctx.currentTime);
          drift.connect(depth);
          depth.connect(f.frequency);
          drift.start();
          this.voices.add({ sources: [drift], nodes: [drift, depth] });
          return chain(out, f, side(pan));
        };
        left = wash(-0.55, 0.07);
        right = wash(0.55, 0.093);
        break;
      }
      case 'choir': {
        // "Aah": three vocal formants in parallel.
        const input = this.fix(ctx.createGain());
        const formants: Array<[number, number, number]> = [[620, 3, 1], [1080, 4.5, 0.55], [2450, 6, 0.12]];
        for (const [hz, q, amount] of formants) {
          const g = ctx.createGain();
          g.gain.setValueAtTime(amount, ctx.currentTime);
          input.connect(chain(out, this.filter('bandpass', hz, q), g));
        }
        left = right = input;
        break;
      }
      case 'harpa':
        // Bowed wooden box.
        left = right = chain(
          out,
          this.filter('highpass', 160, 0.7),
          this.filter('peaking', 480, 1.6, 5),
          this.filter('peaking', 1150, 2, 3),
          tone(this.filter('lowpass', 2200, 0.6), 1600, 900),
        );
        break;
      case 'lead':
        left = right = chain(out, shaper(3.5), tone(this.filter('lowpass', 2400, 0.7), 1400, 1300));
        break;
      case 'acid':
        left = right = chain(out, this.filter('highpass', 95, 0.7), shaper(2.2), this.filter('lowpass', 2600, 0.6));
        break;
      case 'bass':
        left = right = chain(out, shaper(2.4), this.filter('lowpass', 1000, 0.6));
        break;
      case 'lute':
      case 'lyre':
        left = right = chain(out, this.filter('peaking', 260, 1.2, 2.5), this.filter('lowpass', 3600, 0.5));
        break;
      default:
        break;
    }

    const strip: Strip = { left, right, tones };
    this.strips.set(inst, strip);
    return strip;
  }

  // -- performance ------------------------------------------------------------

  /**
   * Play one score event. `progress` (0..1) is the position within the section,
   * used for slow filter journeys.
   */
  public perform(ev: NoteEvent, t: number, stepSec: number, vel: number, progress: number): void {
    const strip = this.strip(ev.inst);
    const out = strip.left;
    const dur = ev.dur * stepSec;
    const ctx = this.ctx;
    const root = ev.notes[0] ?? 0;

    switch (ev.inst) {
      // ---------------------------------------------------------------- drums
      case 'kick': {
        const o = this.osc('sine', 120, t);
        o.frequency.exponentialRampToValueAtTime(47, t + 0.075);
        const g = ctx.createGain();
        const end = strike(g.gain, t, vel, 0.26, 0.003);
        o.connect(g).connect(out);
        this.sound([o], [g], t, end);
        this.noiseHit(out, t, vel * 0.2, 'lowpass', 1500, 0.5, 0.018);
        if (this.pump > 0) {
          this.duck.gain.setTargetAtTime(1 - this.pump * vel, t, 0.012);
          this.duck.gain.setTargetAtTime(1, t + 0.07, 0.1);
        }
        return;
      }
      case 'snare': {
        const o = this.osc('triangle', 196, t);
        o.frequency.exponentialRampToValueAtTime(142, t + 0.05);
        const g = ctx.createGain();
        const end = strike(g.gain, t, vel * 0.75, 0.12);
        o.connect(g).connect(out);
        this.sound([o], [g], t, end);
        this.noiseHit(out, t, vel * 2.4, 'bandpass', 1350, 0.6, 0.07 + vel * 0.1);
        return;
      }
      case 'hat':
        this.noiseHit(out, t, vel, 'bandpass', 5200, 0.9, 0.03 + vel * 0.03);
        return;
      case 'shaker':
        this.noiseHit(out, t, vel, 'bandpass', 4200, 1.2, 0.06, 0.018);
        return;
      case 'rim': {
        const o = this.osc('sine', 640, t);
        o.frequency.exponentialRampToValueAtTime(430, t + 0.03);
        const g = ctx.createGain();
        const end = strike(g.gain, t, vel * 0.8, 0.06, 0.001);
        o.connect(g).connect(out);
        this.sound([o], [g], t, end);
        this.noiseHit(out, t, vel * 0.4, 'bandpass', 1500, 1.5, 0.03);
        return;
      }
      case 'tom': {
        // Skin drum: deep falling tone with a soft beater thump.
        const o = this.osc('sine', 132, t);
        o.frequency.exponentialRampToValueAtTime(76, t + 0.16);
        const g = ctx.createGain();
        const end = strike(g.gain, t, vel, 0.48, 0.004);
        o.connect(g).connect(out);
        this.sound([o], [g], t, end);
        this.noiseHit(out, t, vel * 0.3, 'lowpass', 520, 0.6, 0.07);
        return;
      }
      case 'anvil': {
        const partials: Array<[number, number, number]> = [
          [517, 1, 0.5], [1163, 0.6, 0.34], [1721, 0.35, 0.22], [2687, 0.16, 0.12],
        ];
        for (const [hz, amount, decay] of partials) {
          const o = this.osc('sine', hz, t);
          const g = ctx.createGain();
          const end = strike(g.gain, t, vel * amount, decay, 0.001);
          o.connect(g).connect(out);
          this.sound([o], [g], t, end);
        }
        return;
      }
      case 'crash':
        this.noiseHit(out, t, vel, 'bandpass', 3000, 0.35, 1.7, 0.004);
        return;

      // ----------------------------------------------------------------- lows
      case 'sub': {
        const hz = midiToHz(root);
        const o1 = this.osc('sine', hz, t);
        const o2 = this.osc('triangle', hz * 2, t);
        const g2 = ctx.createGain();
        g2.gain.setValueAtTime(0.22, t); // an octave up, so small speakers hear it
        const g = ctx.createGain();
        const end = sustain(g.gain, t, vel, Math.min(0.4, dur * 0.2), Math.max(dur * 0.8, dur - 0.1), 0.3);
        o1.connect(g);
        o2.connect(g2).connect(g);
        g.connect(out);
        this.sound([o1, o2], [g2, g], t, end);
        return;
      }
      case 'bass': {
        const s = this.string('bass', root, t);
        const o = this.osc('sine', midiToHz(root), t);
        const og = ctx.createGain();
        og.gain.setValueAtTime(0.22, t);
        const g = ctx.createGain();
        const end = sustain(g.gain, t, vel, 0.005, dur * 0.85, 0.08);
        s.connect(g);
        o.connect(og).connect(g);
        g.connect(out);
        this.sound([s, o], [og, g], t, end);
        return;
      }
      case 'pulse': {
        const hz = midiToHz(root);
        const o1 = this.osc('sine', hz, t);
        const o2 = this.osc('sine', hz * 2, t);
        const g2 = ctx.createGain();
        g2.gain.setValueAtTime(0.8, t);
        const g = ctx.createGain();
        const end = strike(g.gain, t, vel, 0.7, 0.03);
        o1.connect(g);
        o2.connect(g2).connect(g);
        g.connect(out);
        this.sound([o1, o2], [g2, g], t, end);
        return;
      }
      case 'acid': {
        // The filter opens and closes over the section like something breathing.
        const breath = 0.5 - 0.5 * Math.cos(progress * Math.PI * 4);
        const floor = 300 + 420 * breath;
        const o = this.osc('sawtooth', midiToHz(root), t);
        const o2 = this.osc('sawtooth', midiToHz(root) * 2, t, 4);
        const f = this.filter('lowpass', floor, 6);
        f.frequency.setValueAtTime(Math.min(2400, floor * (1.6 + 2.4 * vel)), t);
        f.frequency.exponentialRampToValueAtTime(floor, t + 0.2);
        const g = ctx.createGain();
        const end = sustain(g.gain, t, vel, 0.004, Math.min(dur * 0.9, 0.22), 0.06);
        o.connect(f);
        o2.connect(f);
        f.connect(g).connect(out);
        this.sound([o, o2], [f, g], t, end);
        return;
      }

      // -------------------------------------------------------------- strings
      case 'guitar': {
        const notes = ev.openChord ? [root, root + 7, root + 12] : [root];
        const name: PluckName = ev.openChord ? 'chord' : 'chug';
        const len = ev.openChord ? dur * 0.95 : Math.min(dur * 0.9, 0.2);
        for (const [dest, cents, late] of [
          [strip.left, -5, 0],
          [strip.right, 5, 0.009],
        ] as const) {
          const g = ctx.createGain();
          const at = t + late;
          const end = sustain(g.gain, at, vel * (ev.openChord ? 0.55 : 0.9), 0.003, len, 0.06);
          const strings = notes.map((n) => this.string(name, n, at, cents));
          for (const s of strings) s.connect(g);
          g.connect(dest);
          this.sound(strings, [g], at, end);
        }
        return;
      }
      case 'lute':
      case 'lyre':
        for (const note of ev.notes) {
          const s = this.string(ev.inst, note, t);
          const f = this.filter('lowpass', 900 + 2000 * vel, 0.5);
          const g = ctx.createGain();
          const end = sustain(g.gain, t, vel, 0.002, ev.inst === 'lute' ? 1.0 : 1.9, 0.5);
          s.connect(f).connect(g).connect(out);
          this.sound([s], [f, g], t, end);
        }
        return;

      // ------------------------------------------------------------- melodies
      case 'harpa': {
        const hz = midiToHz(root);
        const o1 = this.osc('sawtooth', hz, t, -3);
        const o2 = this.osc('sawtooth', hz, t, 5);
        const vib = this.vibrato([o1, o2], t, 5.1, 11);
        const g = ctx.createGain();
        const end = sustain(g.gain, t, vel * 0.6, 0.075, dur * 0.95, 0.16);
        o1.connect(g);
        o2.connect(g);
        g.connect(out);
        this.sound([o1, o2, ...vib.sources], [g, ...vib.nodes], t, end);
        return;
      }
      case 'lead': {
        const hz = midiToHz(root);
        const o1 = this.osc('sawtooth', hz, t, -8);
        const o2 = this.osc('sawtooth', hz, t, 8);
        const vib = this.vibrato([o1, o2], t, 5.6, 16);
        const g = ctx.createGain();
        const end = sustain(g.gain, t, vel * 0.42, 0.02, dur * 0.94, 0.12);
        o1.connect(g);
        o2.connect(g);
        g.connect(out);
        this.sound([o1, o2, ...vib.sources], [g, ...vib.nodes], t, end);
        return;
      }
      case 'horn':
        for (const note of ev.notes) {
          const hz = midiToHz(note);
          const oscs = [
            this.osc('sawtooth', hz, t, -6),
            this.osc('sawtooth', hz, t, 6),
            this.osc('triangle', hz, t),
          ];
          const f = this.filter('lowpass', 260, 0.8);
          const bloom = 600 + 900 * this.open * vel;
          f.frequency.linearRampToValueAtTime(bloom, t + 0.28);
          f.frequency.linearRampToValueAtTime(bloom * 0.6, t + Math.max(0.4, dur));
          const g = ctx.createGain();
          const end = sustain(g.gain, t, (vel * 0.5) / Math.sqrt(ev.notes.length), 0.12, dur * 0.92, 0.5);
          for (const o of oscs) o.connect(f);
          f.connect(g).connect(out);
          this.sound(oscs, [f, g], t, end);
        }
        return;
      case 'flute': {
        const hz = midiToHz(root);
        const o1 = this.osc('sine', hz, t);
        const o2 = this.osc('triangle', hz, t);
        const vib = this.vibrato([o1, o2], t, 4.6, 9);
        const g2 = ctx.createGain();
        g2.gain.setValueAtTime(0.35, t);
        const breath = this.noise();
        const bf = this.filter('bandpass', hz * 1.5, 1.6);
        const bg = ctx.createGain();
        bg.gain.setValueAtTime(0.05, t);
        const g = ctx.createGain();
        const end = sustain(g.gain, t, vel, 0.08, dur * 0.93, 0.18);
        o1.connect(g);
        o2.connect(g2).connect(g);
        breath.connect(bf).connect(bg).connect(g);
        g.connect(out);
        this.sound([o1, o2, breath, ...vib.sources], [g2, bf, bg, g, ...vib.nodes], t, end);
        return;
      }
      case 'bell': {
        const partials: Array<[number, number, number]> = [
          [1, 1, 2.6], [2.0, 0.38, 1.6], [3.01, 0.16, 0.9], [4.23, 0.07, 0.5],
        ];
        for (const [ratio, amount, decay] of partials) {
          const hz = midiToHz(root) * ratio;
          if (hz > 4200) continue;
          const o = this.osc('sine', hz, t);
          const g = ctx.createGain();
          const end = strike(g.gain, t, vel * amount, decay, 0.004);
          o.connect(g).connect(out);
          this.sound([o], [g], t, end);
        }
        return;
      }

      // --------------------------------------------------------------- chords
      case 'choir': {
        const attack = vel > 0.85 ? 0.06 : Math.min(0.4, dur * 0.3);
        const g = ctx.createGain();
        const end = sustain(g.gain, t, (vel * 0.8) / Math.sqrt(ev.notes.length), attack, dur * 0.95, 0.45);
        const oscs = ev.notes.flatMap((n) => [
          this.osc('sawtooth', midiToHz(n), t, -9),
          this.osc('sawtooth', midiToHz(n), t, 9),
        ]);
        for (const o of oscs) o.connect(g);
        g.connect(out);
        this.sound(oscs, [g], t, end);
        return;
      }
      case 'pad': {
        const attack = Math.min(0.9, dur * 0.22);
        const peak = vel / Math.sqrt(ev.notes.length);
        for (const [dest, cents] of [
          [strip.left, -7],
          [strip.right, 7],
        ] as const) {
          const g = ctx.createGain();
          const end = sustain(g.gain, t, peak, attack, dur, 1.1);
          const oscs = ev.notes.flatMap((n) => [
            this.osc('sawtooth', midiToHz(n), t, cents),
            this.osc('triangle', midiToHz(n), t, -cents * 0.4),
          ]);
          for (const o of oscs) o.connect(g);
          g.connect(dest);
          this.sound(oscs, [g], t, end);
        }
        return;
      }
      default: {
        const _exhaustive: never = ev.inst;
        void _exhaustive;
      }
    }
  }

  private noiseHit(
    dest: AudioNode,
    t: number,
    peak: number,
    type: BiquadFilterType,
    hz: number,
    q: number,
    decay: number,
    attack = 0.002,
  ): void {
    const n = this.noise();
    const f = this.filter(type, hz, q);
    const g = this.ctx.createGain();
    const end = strike(g.gain, t, peak, decay, attack);
    n.connect(f).connect(g).connect(dest);
    const voice: AudioNode[] = [f, g];
    this.sound([n], voice, t, end);
  }
}
