// ============================================================================
// KRUNKEDFALL — Procedural Norse Soundtrack Engine
// ============================================================================
// Transport + mastering for the Built-In score: sample-accurate lookahead
// scheduling with swing and humanization, equal-power deck crossfades,
// beat-locked boss phase changes, a warm mastering chain, and ambience beds.
//
//   deck strips -> deck fader -+-> high-pass -> glue compressor -> soft clip ->
//                              |   warm tilt -> 5.2 kHz low-pass -> music bus
//   strip reverb sends --------+-> dark hall -^

import { MusicDeck, SoundBank, makeNoise, tanhCurve } from './musicInstruments.js';
import {
  compileSection,
  resolveSynthTheme,
  type CompiledSection,
  type MusicSection,
  type MusicStem,
  type MusicThemeDef,
} from './musicScore.js';

export type { MusicStem } from './musicScore.js';

/** Default crossfade when a caller does not specify one. */
export const MUSIC_CROSSFADE_SEC = 0.6;

const LOOKAHEAD_SEC = 0.2;
const TICK_MS = 25;
/** Seconds of reverb tail to let ring after a deck has faded. */
const DECK_LINGER_SEC = 0.15;

interface Performance {
  deck: MusicDeck;
  theme: MusicThemeDef;
  trackKey: string;
  stem: MusicStem;
  /** Stem to switch to on the next beat. */
  pendingStem: MusicStem | null;
  section: MusicSection;
  score: CompiledSection;
  step: number;
  nextStepTime: number;
}

function buildHallImpulse(ctx: BaseAudioContext): AudioBuffer {
  const sr = ctx.sampleRate || 44100;
  const seconds = 2.6;
  const len = Math.floor(sr * seconds);
  const buf = ctx.createBuffer(2, len, sr);
  for (let c = 0; c < 2; c++) {
    const data = buf.getChannelData(c);
    const noise = makeNoise(0x1a2b3c + c * 99991);
    let lp = 0;
    for (let i = 0; i < len; i++) {
      const t = i / len;
      // Highs die first, as they do in stone and timber.
      lp += (0.32 - 0.26 * t) * (noise() - lp);
      data[i] = lp * Math.exp(-5.2 * t) * Math.min(1, i / (sr * 0.012));
    }
  }
  return buf;
}

interface AmbienceBed {
  key: string;
  gain: GainNode;
  sources: AudioScheduledSourceNode[];
  nodes: AudioNode[];
}

/**
 * Performs the Built-In soundtrack into the music bus.
 */
export class SynthMusicEngine {
  private ctx: AudioContext | null = null;
  private musicBus: GainNode | null = null;
  private ambienceBus: GainNode | null = null;
  private bank: SoundBank | null = null;
  private mixIn: AudioNode | null = null;
  private reverbIn: AudioNode | null = null;
  private chain: AudioNode[] = [];

  private active: Performance | null = null;
  private fading: Array<{ deck: MusicDeck; disposeAt: number }> = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly scores = new WeakMap<MusicSection, CompiledSection>();
  private readonly humanize = makeNoise(0x6b7a11);

  private ambience: AmbienceBed | null = null;
  private readonly fadingAmbience = new Set<AmbienceBed>();

  private onStemAutoAdvance?: (trackKey: string, nextStem: MusicStem) => void;
  private onTrackEnded?: (trackKey: string) => void;

  public setStemAdvanceCallback(cb: (trackKey: string, nextStem: MusicStem) => void): void {
    this.onStemAutoAdvance = cb;
  }

  /** Fires once when a one-shot outro has played through. */
  public setTrackEndedCallback(cb: (trackKey: string) => void): void {
    this.onTrackEnded = cb;
  }

  public isPlaying(): boolean {
    return this.active !== null;
  }

  public getPlaying(): { themeKey: string; stem: MusicStem } | null {
    return this.active ? { themeKey: this.active.theme.id, stem: this.active.stem } : null;
  }

  public hasAmbience(): boolean {
    return this.ambience !== null;
  }

  public bindContext(ctx: AudioContext, musicBus: GainNode, ambienceBus: GainNode): void {
    if (this.ctx === ctx && this.musicBus === musicBus) return;
    this.ctx = ctx;
    this.musicBus = musicBus;
    this.ambienceBus = ambienceBus;
    this.bank = new SoundBank(ctx);
    this.buildMaster(ctx, musicBus);
  }

  private buildMaster(ctx: AudioContext, out: AudioNode): void {
    const now = ctx.currentTime;
    const filter = (type: BiquadFilterType, hz: number, q: number, db = 0): BiquadFilterNode => {
      const f = ctx.createBiquadFilter();
      f.type = type;
      f.frequency.setValueAtTime(hz, now);
      f.Q.setValueAtTime(q, now);
      if (db !== 0) f.gain.setValueAtTime(db, now);
      return f;
    };
    const gain = (v: number): GainNode => {
      const g = ctx.createGain();
      g.gain.setValueAtTime(v, now);
      return g;
    };

    const glue = ctx.createDynamicsCompressor();
    glue.threshold.setValueAtTime(-18, now);
    glue.knee.setValueAtTime(12, now);
    glue.ratio.setValueAtTime(2.5, now);
    glue.attack.setValueAtTime(0.012, now);
    glue.release.setValueAtTime(0.16, now);

    const softClip = ctx.createWaveShaper();
    softClip.curve = tanhCurve(1.4);
    softClip.oversample = '2x';

    const mixIn = gain(1);
    const master: AudioNode[] = [
      mixIn,
      filter('highpass', 30, 0.7),
      glue,
      softClip,
      filter('highshelf', 2400, 0.7, -4),
      filter('lowpass', 5200, 0.6),
      gain(0.38),
    ];
    master.forEach((n, i) => n.connect(master[i + 1] ?? out));

    const hall = ctx.createConvolver();
    hall.buffer = buildHallImpulse(ctx);
    const reverb: AudioNode[] = [gain(1), filter('highpass', 180, 0.6), hall, filter('lowpass', 2600, 0.5), gain(1)];
    reverb.forEach((n, i) => n.connect(reverb[i + 1] ?? mixIn));

    this.chain = [...master, ...reverb];
    this.mixIn = mixIn;
    this.reverbIn = reverb[0];
  }

  // ==========================================================================
  // TRANSPORT
  // ==========================================================================

  /**
   * Crossfade to a track + stem. Asking for what is already playing is a no-op,
   * and a boss phase change within one theme switches on the next beat with no
   * gap or fade.
   */
  public play(
    trackKey: string,
    stem: MusicStem = 'a',
    fadeOutSec = MUSIC_CROSSFADE_SEC,
    fadeInSec = fadeOutSec,
  ): void {
    const ctx = this.ctx;
    if (!ctx || !this.bank || !this.mixIn || !this.reverbIn) return;

    const theme = resolveSynthTheme(trackKey);
    const wanted: MusicStem = theme[stem] ? stem : 'a';

    const current = this.active;
    if (current && current.theme === theme) {
      const heading = current.pendingStem ?? current.stem;
      if (heading === wanted || (wanted === 'a' && heading === 'intro')) return;
      if (wanted === 'a' || wanted === 'b') {
        current.pendingStem = wanted === current.stem ? null : wanted;
        return;
      }
    }

    const now = ctx.currentTime;
    this.retireActive(now, fadeOutSec);

    const section = theme[wanted] ?? theme.a;
    const stepSec = 60 / section.bpm / 4;
    const deck = new MusicDeck(
      ctx,
      this.bank,
      { dry: this.mixIn, reverb: this.reverbIn },
      stepSec,
      theme.pump ?? 0,
    );
    deck.setOpen(section.open, now);
    deck.fadeTo(theme.gain, now, fadeInSec);

    this.active = {
      deck,
      theme,
      trackKey,
      stem: wanted,
      pendingStem: null,
      section,
      score: this.scoreFor(section, theme),
      step: 0,
      nextStepTime: now + 0.05,
    };
    if (this.timer === null) {
      this.timer = setInterval(() => this.tick(), TICK_MS);
    }
  }

  /** Fade the soundtrack out (e.g. when a Custom Pack .ogg takes over). */
  public stop(fadeSec = MUSIC_CROSSFADE_SEC): void {
    if (this.ctx) this.retireActive(this.ctx.currentTime, fadeSec);
  }

  private retireActive(now: number, fadeSec: number): void {
    const perf = this.active;
    if (!perf) return;
    this.active = null;
    perf.deck.fadeTo(0, now, fadeSec);
    this.fading.push({ deck: perf.deck, disposeAt: now + fadeSec + DECK_LINGER_SEC });
  }

  private scoreFor(section: MusicSection, theme: MusicThemeDef): CompiledSection {
    let score = this.scores.get(section);
    if (!score) {
      score = compileSection(section, theme.transpose ?? 0);
      this.scores.set(section, score);
    }
    return score;
  }

  private tick(): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const now = ctx.currentTime;

    this.fading = this.fading.filter((f) => {
      if (now < f.disposeAt) return true;
      f.deck.dispose();
      return false;
    });

    if (this.active) {
      if (ctx.state === 'running') {
        this.pump(now);
      } else {
        this.active.nextStepTime = now + 0.05; // don't burst stale notes on resume
      }
    } else if (this.fading.length === 0 && this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Schedule every step that falls within the lookahead window. */
  private pump(now: number): void {
    const perf = this.active;
    if (!perf) return;

    // Long stall (backgrounded tab): pick the groove back up from here.
    if (perf.nextStepTime < now - 1) perf.nextStepTime = now + 0.05;

    while (perf.nextStepTime < now + LOOKAHEAD_SEC) {
      if (perf.pendingStem && perf.step % 4 === 0) {
        this.enterStem(perf, perf.pendingStem);
      }
      const stepSec = 60 / perf.section.bpm / 4;
      // After a short hitch, skip what was missed instead of firing it all at once.
      if (perf.nextStepTime >= now - 0.01) this.performStep(perf, stepSec, now);

      perf.nextStepTime += stepSec;
      perf.step++;
      if (perf.step < perf.score.steps) continue;

      perf.step = 0;
      if (perf.stem === 'intro') {
        const next = perf.pendingStem ?? 'a';
        this.enterStem(perf, next);
        this.onStemAutoAdvance?.(perf.trackKey, next);
      } else if (perf.stem === 'outro') {
        this.retireActive(now, 0.8);
        this.onTrackEnded?.(perf.trackKey);
        return;
      }
    }
  }

  private enterStem(perf: Performance, stem: MusicStem): void {
    perf.stem = stem;
    perf.pendingStem = null;
    perf.section = perf.theme[stem] ?? perf.theme.a;
    perf.score = this.scoreFor(perf.section, perf.theme);
    perf.step = 0;
    perf.deck.setOpen(perf.section.open, perf.nextStepTime);
  }

  private performStep(perf: Performance, stepSec: number, now: number): void {
    const events = perf.score.byStep[perf.step];
    const swung = perf.step % 2 === 1 ? perf.theme.swing * stepSec : 0;
    const progress = perf.step / perf.score.steps;
    for (const ev of events) {
      const loose = ev.notes.length > 0 ? 0.006 : 0.003;
      const time = Math.max(now, perf.nextStepTime + swung + this.humanize() * loose);
      const vel = ev.vel * (1 + this.humanize() * 0.08);
      perf.deck.perform(ev, time, stepSec, vel, progress);
    }
  }

  // ==========================================================================
  // AMBIENCE BED
  // ==========================================================================

  public setAmbience(ambienceKey: string | undefined, crossfadeSec = MUSIC_CROSSFADE_SEC): void {
    const ctx = this.ctx;
    const bus = this.ambienceBus;
    if (!ctx || !bus || !this.bank) return;

    const key = ambienceKey?.trim().toLowerCase() ?? '';
    if (this.ambience?.key === key) return;
    this.stopAmbience(crossfadeSec);
    if (!key) return;

    // [filter type, centre Hz, Q, gust depth Hz, gust rate Hz, level]
    type Bed = [BiquadFilterType, number, number, number, number, number];
    const bed: Bed = /snow|ice|frost|jotunheim/.test(key)
      ? ['bandpass', 820, 2.2, 260, 0.11, 0.09]
      : /lava|muspel|fire$/.test(key) && !key.includes('campfire')
        ? ['lowpass', 220, 0.7, 60, 0.16, 0.14]
        : /campfire|hub/.test(key)
          ? ['lowpass', 420, 0.7, 120, 0.4, 0.06]
          : /sewer|cave/.test(key)
            ? ['bandpass', 320, 2.2, 70, 0.08, 0.08]
            : key.includes('aurora')
              ? ['bandpass', 480, 1.3, 240, 0.06, 0.11]
              : ['bandpass', 560, 1.6, 220, 0.09, 0.07];
    const [type, hz, q, gustHz, gustRate, level] = bed;

    const now = ctx.currentTime;
    const src = ctx.createBufferSource();
    src.buffer = this.bank.noise;
    src.loop = true;
    const filter = ctx.createBiquadFilter();
    filter.type = type;
    filter.frequency.setValueAtTime(hz, now);
    filter.Q.setValueAtTime(q, now);
    const gust = ctx.createOscillator();
    gust.frequency.setValueAtTime(gustRate, now);
    const gustDepth = ctx.createGain();
    gustDepth.gain.setValueAtTime(gustHz, now);
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(level, now + Math.max(0.05, crossfadeSec));

    gust.connect(gustDepth);
    gustDepth.connect(filter.frequency);
    src.connect(filter);
    filter.connect(gain);
    gain.connect(bus);
    src.start(now);
    gust.start(now);

    this.ambience = { key, gain, sources: [src, gust], nodes: [src, filter, gust, gustDepth, gain] };
  }

  public stopAmbience(crossfadeSec = MUSIC_CROSSFADE_SEC): void {
    const bed = this.ambience;
    this.ambience = null;
    if (!bed || !this.ctx) return;

    const now = this.ctx.currentTime;
    const g = bed.gain.gain;
    const level = Math.max(0.0001, g.value);
    g.cancelScheduledValues(now);
    g.setValueAtTime(level, now);
    g.linearRampToValueAtTime(0.0001, now + Math.max(0.02, crossfadeSec));
    this.fadingAmbience.add(bed);
    bed.sources[0].onended = () => this.releaseAmbience(bed);
    for (const s of bed.sources) s.stop(now + crossfadeSec + 0.05);
  }

  private releaseAmbience(bed: AmbienceBed): void {
    for (const n of bed.nodes) n.disconnect();
    this.fadingAmbience.delete(bed);
  }

  public dispose(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.active?.deck.dispose();
    this.active = null;
    for (const f of this.fading) f.deck.dispose();
    this.fading = [];
    this.stopAmbience(0.02);
    for (const bed of [...this.fadingAmbience]) this.releaseAmbience(bed);
    for (const n of this.chain) n.disconnect();
    this.chain = [];
    this.mixIn = null;
    this.reverbIn = null;
    this.ctx = null;
    this.musicBus = null;
    this.ambienceBus = null;
    this.bank = null;
  }
}
