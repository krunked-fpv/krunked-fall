// ============================================================================
// KRUNKEDFALL — Wave 5: Danger-Driven Norse Soundtrack
// ============================================================================

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BOSSES, OVERWORLD_NODES } from '../src/data/index.js';
import type { SimState } from '../src/contracts/index.js';
import {
  createInitialSimState,
  drainSimEvents,
  enterHub,
  enterNode,
  enterOverworld,
  triggerActiveBossPhase2,
} from '../src/sim/index.js';
import {
  AudioEngine,
  DEFAULT_AUDIO_SETTINGS,
  MusicDirector,
  SynthMusicEngine,
  MUSIC_THEMES,
  compileSection,
  resolveMusicCue,
  resolveSynthTheme,
  type MusicState,
  type MusicThemeDef,
} from '../src/audio/index.js';
import { SoundBank, midiToHz, type PluckName } from '../src/audio/musicInstruments.js';
import { FakeAudioContext } from './fakeAudioContext.js';

const BATTLE: ReadonlySet<MusicState> = new Set<MusicState>(['act1', 'act2', 'act3', 'boss']);

function freshState(): SimState {
  const s = createInitialSimState(4242, 'britta', 'original');
  drainSimEvents(s);
  return s;
}

function atNode(nodeId: string): SimState {
  const s = freshState();
  enterNode(s, nodeId);
  return s;
}

/** Mirrors the sim's room-clear outcome: last threat gone, hatch open. */
function clearRoom(s: SimState): void {
  s.enemies.length = 0;
  s.map.exitUnlocked = true;
  s.activeBossId = null;
}

describe('Wave 5 — danger-driven music cue mapping', () => {
  it('plays the aurora title theme on the title screen', () => {
    const s = freshState();
    s.screenMode = 'title';
    expect(resolveMusicCue(s).state).toBe('title');
  });

  it('plays the hub groove in the hub even though a training dummy is alive there', () => {
    const s = freshState();
    enterHub(s);
    expect(s.enemies.length).toBeGreaterThan(0);
    expect(resolveMusicCue(s).state).toBe('hub');
  });

  it('is always calm on the overworld map, even when abandoning a room mid-fight', () => {
    const s = atNode('act3_ashwastes');
    expect(s.enemies.length).toBeGreaterThan(0);
    enterOverworld(s);
    expect(s.enemies.length).toBeGreaterThan(0);
    expect(resolveMusicCue(s).state).toBe('overworld');
  });

  it('uses the warm hub groove in shops and campfires', () => {
    for (const id of ['act0_weaponshop', 'act1_campfire', 'act3_campfire']) {
      expect(resolveMusicCue(atNode(id)).state, id).toBe('hub');
    }
  });

  it('plays the realm battle track for every dangerous room in every act', () => {
    for (const node of OVERWORLD_NODES) {
      if (!['combat', 'arena', 'infinite', 'stash'].includes(node.nodeType)) continue;
      expect(resolveMusicCue(atNode(node.id)).state, node.id).toBe(`act${node.act}`);
    }
  });

  it('plays the light practice groove in every training ground', () => {
    for (const id of ['act0_easytraining', 'act0_mediumtraining', 'act0_hardtraining']) {
      expect(resolveMusicCue(atNode(id)).state, id).toBe('training');
    }
  });

  it('calms to cleared when the exit hatch unlocks, even if a straggler object remains', () => {
    const s = atNode('act1_canyon');
    s.map.exitUnlocked = true;
    expect(s.enemies.length).toBeGreaterThan(0);
    expect(resolveMusicCue(s).state).toBe('cleared');
  });

  it('calms to cleared when the last enemy drops, before the hatch flag flips', () => {
    const s = atNode('act2_forest');
    s.enemies.length = 0;
    expect(s.map.exitUnlocked).toBe(false);
    expect(resolveMusicCue(s).state).toBe('cleared');
  });

  it('never resolves any cleared room on the map to battle music', () => {
    for (const node of OVERWORLD_NODES) {
      const s = atNode(node.id);
      clearRoom(s);
      expect(BATTLE.has(resolveMusicCue(s).state), node.id).toBe(false);
    }
  });

  it('never leaves combat music behind the run summary', () => {
    const s = atNode('act3_ashwastes');
    s.screenMode = 'victory';
    expect(resolveMusicCue(s).state).toBe('victory');
    s.screenMode = 'gameover';
    expect(resolveMusicCue(s).state).toBe('gameover');
  });

  it('keeps the underlying screen music while the workbench is open', () => {
    const s = atNode('act1_canyon');
    s.screenMode = 'workbench';
    expect(resolveMusicCue(s, 'combat').state).toBe('act1');
    clearRoom(s);
    expect(resolveMusicCue(s, 'combat').state).toBe('cleared');
    expect(resolveMusicCue(s, 'overworld').state).toBe('overworld');
  });

  it('swells into battle slowly on Bifrost arrival but crossfades every state within 0.45-0.85s', () => {
    const arriving = atNode('act1_canyon');
    expect(arriving.roomTransition?.phase).toBe('port_in');
    expect(resolveMusicCue(arriving).swellSec).toBeGreaterThanOrEqual(1.2);

    const cleared = atNode('act1_canyon');
    clearRoom(cleared);
    const cue = resolveMusicCue(cleared);
    expect(cue.fadeSec).toBeCloseTo(0.8, 5);
    expect(cue.swellSec).toBeLessThanOrEqual(0.85);

    for (const node of OVERWORLD_NODES) {
      const f = resolveMusicCue(atNode(node.id)).fadeSec;
      expect(f, node.id).toBeGreaterThanOrEqual(0.45);
      expect(f, node.id).toBeLessThanOrEqual(0.85);
    }
  });

  it('keeps each room logical track key so an operator Custom Pack still resolves its own .ogg', () => {
    expect(resolveMusicCue(atNode('act1_sewer')).trackKey).toBe('music_sewer');
    const ow = freshState();
    enterOverworld(ow);
    expect(resolveMusicCue(ow).trackKey).toBe('music_worldmap');
  });
});

describe('Wave 5 — MusicDirector transitions', () => {
  it('emits a cue once per change and stays silent while nothing changes', () => {
    const d = new MusicDirector();
    const s = atNode('act1_canyon');
    expect(d.next(s)?.state).toBe('act1');
    expect(d.next(s)).toBeNull();
    s.roomTransition = null; // arrival beat ends -> must not restart the track
    expect(d.next(s)).toBeNull();
    clearRoom(s);
    expect(d.next(s)?.state).toBe('cleared');
    expect(d.next(s)).toBeNull();
    enterOverworld(s);
    expect(d.next(s)?.state).toBe('overworld');
  });

  it('drives every boss intro -> A -> Phase 2 B -> outro -> cleared', () => {
    for (const boss of BOSSES) {
      const d = new MusicDirector();
      const s = atNode(boss.nodeId);

      const intro = d.next(s);
      expect(intro, boss.id).toMatchObject({
        state: 'boss',
        stem: 'intro',
        themeKey: `boss_${boss.id}`,
        trackKey: `music_${boss.id}`,
      });
      expect(d.next(s)).toBeNull();

      expect(triggerActiveBossPhase2(s)).toBe(true);
      expect(d.next(s), boss.id).toMatchObject({ state: 'boss', stem: 'b' });
      expect(d.next(s)).toBeNull();

      clearRoom(s);
      const outro = d.next(s);
      expect(outro, boss.id).toMatchObject({
        state: 'outro',
        stem: 'outro',
        themeKey: `boss_${boss.id}`,
      });
      expect(outro?.then?.state).toBe('cleared');
      expect(d.next(s)).toBeNull();
    }
  });

  it('cuts the boss outro short for calm map music when the player leaves early', () => {
    const d = new MusicDirector();
    const s = atNode('act1_darkcity');
    d.next(s);
    clearRoom(s);
    d.next(s);
    enterOverworld(s);
    expect(d.next(s)?.state).toBe('overworld');
  });

  it('goes to the elegy, not a triumphant outro, when the player dies to a boss', () => {
    const d = new MusicDirector();
    const s = atNode('act1_darkcity');
    d.next(s);
    s.screenMode = 'gameover';
    expect(d.next(s)?.state).toBe('gameover');
  });
});

// ----------------------------------------------------------------------------
// Compositions
// ----------------------------------------------------------------------------

const PITCH: Record<string, number> = { c: 0, d: 2, e: 4, f: 5, g: 7, a: 9, b: 11 };
function pitchClasses(scale: string): Set<number> {
  return new Set(
    scale.split(/\s+/).map((n) => {
      const acc = n[1] === '#' ? 1 : n[1] === 'b' ? -1 : 0;
      return (PITCH[n[0]] + acc + 12) % 12;
    }),
  );
}
function sectionsOf(t: MusicThemeDef) {
  return [t.intro, t.a, t.b, t.outro].filter((x): x is NonNullable<typeof x> => !!x);
}
function instrumentsOf(t: MusicThemeDef): Set<string> {
  return new Set(sectionsOf(t).flatMap((sec) => sec.parts.map((p) => p.inst)));
}

describe('Wave 5 — compositions', () => {
  it('gives every playable music state a real 8-16 bar composition', () => {
    const keys = [
      'title', 'hub', 'overworld', 'training', 'act1', 'act2', 'act3', 'cleared', 'victory',
      'gameover', ...BOSSES.map((b) => `boss_${b.id}`),
    ];
    for (const k of keys) {
      const t = MUSIC_THEMES[k];
      expect(t, k).toBeDefined();
      expect(t.a.bars, k).toBeGreaterThanOrEqual(8);
      expect(t.a.bars, k).toBeLessThanOrEqual(16);
    }
    for (const b of BOSSES) {
      const t = MUSIC_THEMES[`boss_${b.id}`];
      expect(t.intro && t.b && t.outro, b.id).toBeTruthy();
    }
  });

  it('varies from bar to bar instead of repeating a one-bar loop', () => {
    for (const [k, t] of Object.entries(MUSIC_THEMES)) {
      const events = compileSection(t.a).events;
      const barSig = (bar: number) =>
        JSON.stringify(
          events.filter((e) => Math.floor(e.step / 16) === bar).map((e) => [e.inst, e.step % 16, e.notes]),
        );
      const distinct = new Set(Array.from({ length: t.a.bars }, (_, i) => barSig(i)));
      expect(distinct.size, k).toBeGreaterThanOrEqual(4);
    }
  });

  it('writes every note inside the declared mode and a comfortable register', () => {
    for (const [k, t] of Object.entries(MUSIC_THEMES)) {
      const allowed = pitchClasses(t.scale);
      for (const sec of sectionsOf(t)) {
        for (const e of compileSection(sec, t.transpose).events) {
          expect(e.step, k).toBeLessThan(sec.bars * 16);
          for (const n of e.notes) {
            expect(allowed.has((((n - (t.transpose ?? 0)) % 12) + 12) % 12), `${k} ${e.inst} midi ${n}`).toBe(true);
            expect(n, `${k} ${e.inst}`).toBeGreaterThanOrEqual(24);
            expect(n, `${k} ${e.inst} is shrill`).toBeLessThanOrEqual(86);
          }
        }
      }
    }
  });

  it('keeps calm states free of battle percussion and distortion', () => {
    const aggressive = ['kick', 'snare', 'hat', 'crash', 'anvil', 'guitar', 'lead', 'acid'];
    for (const k of ['title', 'overworld', 'cleared', 'victory', 'gameover']) {
      const used = instrumentsOf(MUSIC_THEMES[k]);
      for (const a of aggressive) expect(used.has(a as never), `${k} uses ${a}`).toBe(false);
    }
    for (const k of ['hub', 'training']) {
      const used = instrumentsOf(MUSIC_THEMES[k]);
      for (const a of ['snare', 'crash', 'anvil', 'guitar', 'lead', 'acid']) {
        expect(used.has(a as never), `${k} uses ${a}`).toBe(false);
      }
    }
  });

  it('gives every battle state a driving rhythm section', () => {
    for (const k of ['act1', 'act2', 'act3', 'boss_fenrir', 'boss_krunked']) {
      const used = instrumentsOf(MUSIC_THEMES[k]);
      expect(used.has('kick') && used.has('snare'), k).toBe(true);
    }
  });

  it('never resolves a calm room track key to a battle theme', () => {
    expect(resolveSynthTheme('music_worldmap').id).toBe('overworld');
    for (const k of ['music_hub', 'music_safespace', 'music_secretshop', 'music_shop']) {
      expect(resolveSynthTheme(k).id, k).toBe('hub');
    }
    expect(resolveSynthTheme('music_fenrir_b').id).toBe('boss_fenrir');
    expect(resolveSynthTheme('music_helheim').id).toBe('act2');
  });
});

/** Fundamental of a steady tone near `expected` Hz, by refined autocorrelation. */
function measureHz(data: Float32Array, rate: number, expected: number): number {
  const start = Math.floor(rate * 0.08);
  const n = Math.min(data.length - start, Math.floor(rate * 0.3)) >> 1;
  const corr = (lag: number): number => {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += data[start + i] * data[start + i + lag];
    return sum;
  };
  const guess = rate / expected;
  let best = Math.round(guess);
  for (let lag = Math.floor(guess * 0.94); lag <= Math.ceil(guess * 1.06); lag++) {
    if (corr(lag) > corr(best)) best = lag;
  }
  const [l, c, r] = [corr(best - 1), corr(best), corr(best + 1)];
  return rate / (best + (0.5 * (l - r)) / (l - 2 * c + r));
}

describe('Wave 5 — string instruments', () => {
  it('plays every pluck in tune across the range the score uses', () => {
    const bank = new SoundBank(new FakeAudioContext() as any);
    const ranges: Array<[PluckName, number, number]> = [
      ['lute', 40, 70], ['lyre', 40, 74], ['bass', 33, 52], ['chug', 33, 52], ['chord', 33, 64],
    ];
    for (const [name, lo, hi] of ranges) {
      for (let midi = lo; midi <= hi; midi++) {
        const buf = bank.pluck(name, midi);
        const hz = measureHz(buf.getChannelData(0), buf.sampleRate, midiToHz(midi));
        const cents = 1200 * Math.log2(hz / midiToHz(midi));
        expect(Math.abs(cents), `${name} midi ${midi} is ${cents.toFixed(1)} cents off`).toBeLessThan(10);
      }
    }
  });
});

// ----------------------------------------------------------------------------
// Web Audio engine
// ----------------------------------------------------------------------------

const realAudioContext = (globalThis as any).AudioContext;

/** Run the scheduler and the audio clock together, as a browser would. */
function play(ctx: FakeAudioContext, seconds: number): void {
  const stepMs = 25;
  for (let t = 0; t < seconds * 1000; t += stepMs) {
    ctx.advance(stepMs / 1000);
    vi.advanceTimersByTime(stepMs);
  }
}

function startSynth(): { ctx: FakeAudioContext; synth: SynthMusicEngine; bus: any } {
  const ctx = new FakeAudioContext();
  const bus = ctx.createGain();
  const synth = new SynthMusicEngine();
  synth.bindContext(ctx as any, bus, ctx.createGain());
  return { ctx, synth, bus };
}

describe('Wave 5 — procedural music engine under mocked Web Audio', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    (globalThis as any).AudioContext = FakeAudioContext;
  });
  afterEach(() => {
    vi.useRealTimers();
    (globalThis as any).AudioContext = realAudioContext;
    FakeAudioContext.last = null;
  });

  it('performs every stem of every theme without a Web Audio error', () => {
    for (const [key, theme] of Object.entries(MUSIC_THEMES)) {
      for (const stem of ['intro', 'a', 'b', 'outro'] as const) {
        if (!theme[stem]) continue;
        const { ctx, synth } = startSynth();
        synth.play(key, stem, 0.5);
        expect(() => play(ctx, 12), `${key}:${stem}`).not.toThrow();
        expect(ctx.nodes('osc').length + ctx.nodes('buffer').length).toBeGreaterThan(4);
        synth.dispose();
      }
    }
  }, 60000);

  it('does not accumulate nodes while a battle loop plays for minutes', () => {
    const { ctx, synth } = startSynth();
    synth.play('act3', 'a', 0.5);
    const loopSec = (MUSIC_THEMES.act3.a.bars * 4 * 60) / MUSIC_THEMES.act3.a.bpm;
    play(ctx, loopSec * 2 + 3);
    const early = ctx.connected.size;
    play(ctx, loopSec * 2);
    expect(ctx.connected.size).toBeLessThanOrEqual(early + 4);
    synth.dispose();
  }, 60000);

  it('releases a faded-out track completely', () => {
    const { ctx, synth } = startSynth();
    const idle = ctx.connected.size;
    synth.play('title', 'a', 0.5); // long sustained drones are the worst case
    play(ctx, 6);
    expect(ctx.live.size).toBeGreaterThan(0);
    synth.stop(0.5);
    play(ctx, 3);
    expect(ctx.live.size).toBe(0);
    expect(ctx.connected.size).toBe(idle);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('dispose stops every voice and timer immediately', () => {
    const { ctx, synth } = startSynth();
    synth.play('boss_krunked', 'b', 0.5);
    synth.setAmbience('ambience_highland_wind');
    play(ctx, 4);
    synth.dispose();
    ctx.advance(0.1);
    expect(ctx.live.size).toBe(0);
    expect(ctx.connected.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('sends music through tone shaping, saturation, glue compression and reverb', () => {
    const { ctx, bus } = startSynth();
    expect(ctx.nodes('compressor').length).toBe(1);
    expect(ctx.nodes('shaper').length).toBeGreaterThanOrEqual(1);
    expect(ctx.nodes('convolver').length).toBe(1);
    const lowpass = ctx
      .nodes('biquad')
      .find((f) => f.type === 'lowpass' && f.outs.size > 0 && f.frequency.value <= 5500);
    expect(lowpass).toBeDefined();
    const feedsBus = ctx.created.filter((n) => n.outs.has(bus));
    expect(feedsBus.length).toBe(1); // one mastered feed, nothing bypassing the chain
  });

  it('keeps the same track running when asked for what is already playing', () => {
    const { ctx, synth } = startSynth();
    synth.play('hub', 'a', 0.5);
    play(ctx, 2);
    const before = ctx.created.length;
    synth.play('hub', 'a', 0.5);
    expect(ctx.created.length).toBe(before);
  });

  it('steps boss phase 1 into phase 2 on the beat without restarting the deck', () => {
    const { ctx, synth } = startSynth();
    const stems: string[] = [];
    synth.setStemAdvanceCallback((_k, stem) => stems.push(stem));
    synth.play('boss_fenrir', 'intro', 0.45);
    const t = MUSIC_THEMES.boss_fenrir;
    play(ctx, (t.intro!.bars * 4 * 60) / t.intro!.bpm + 0.5);
    expect(stems).toEqual(['a']);
    expect(synth.getPlaying()).toEqual({ themeKey: 'boss_fenrir', stem: 'a' });
    synth.play('boss_fenrir', 'b', 0.45);
    play(ctx, 0.8);
    expect(synth.getPlaying()).toEqual({ themeKey: 'boss_fenrir', stem: 'b' });
  });

  it('reports the end of a boss outro exactly once', () => {
    const { ctx, synth } = startSynth();
    const ended = vi.fn();
    synth.setTrackEndedCallback(ended);
    synth.play('boss_hel', 'outro', 0.45);
    const t = MUSIC_THEMES.boss_hel.outro!;
    play(ctx, (t.bars * 4 * 60) / t.bpm + 2);
    expect(ended).toHaveBeenCalledTimes(1);
    expect(synth.isPlaying()).toBe(false);
  });

  it('does not schedule a burst of stale notes after the main thread stalls', () => {
    const { ctx, synth } = startSynth();
    synth.play('act3', 'a', 0.5);
    play(ctx, 2);
    ctx.advance(0.24); // hitch while a room generates
    const before = ctx.created.length;
    vi.advanceTimersByTime(25);
    const late = ctx.created
      .slice(before)
      .filter((n: any) => n.startedAt !== undefined && n.startedAt !== null);
    // every freshly scheduled note lands at or after "now", spread over time
    const atNow = late.filter((n: any) => n.startedAt <= ctx.currentTime + 1e-6);
    expect(atNow.length).toBeLessThan(12);
  });
});

// ----------------------------------------------------------------------------
// Audio engine routing
// ----------------------------------------------------------------------------

describe('Wave 5 — AudioEngine follows danger', () => {
  let engine: AudioEngine;
  beforeEach(() => {
    vi.useFakeTimers();
    (globalThis as any).AudioContext = FakeAudioContext;
    engine = new AudioEngine({ ...DEFAULT_AUDIO_SETTINGS });
  });
  afterEach(() => {
    engine.dispose();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    (globalThis as any).AudioContext = realAudioContext;
    FakeAudioContext.last = null;
  });

  it('goes battle -> cleared -> overworld as danger ends and the player leaves', () => {
    engine.unlock();
    const s = atNode('act1_canyon');
    engine.syncMusic(s);
    expect(engine.getMusicState()).toBe('act1');
    clearRoom(s);
    engine.syncMusic(s);
    expect(engine.getMusicState()).toBe('cleared');
    enterOverworld(s);
    engine.syncMusic(s);
    expect(engine.getMusicState()).toBe('overworld');
  });

  it('ignores sim music events once danger drives the music', () => {
    const s = atNode('act1_canyon');
    engine.syncMusic(s);
    clearRoom(s);
    engine.syncMusic(s);
    engine.handleEvents(
      [
        { type: 'music_change', trackKey: 'music_canyon', stem: 'a' },
        { type: 'boss_phase2', bossId: 'fenrir', name: 'X', x: 0, y: 0 },
      ],
      0,
    );
    expect(engine.getMusicState()).toBe('cleared');
    expect(engine.getActiveTrack().trackKey).not.toBe('music_canyon');
  });

  it('plays the boss outro, then settles into cleared by itself', () => {
    engine.unlock();
    const ctx = FakeAudioContext.last!;
    const s = atNode('act1_darkcity');
    engine.syncMusic(s);
    play(ctx, 1);
    clearRoom(s);
    engine.syncMusic(s);
    expect(engine.getMusicState()).toBe('outro');
    const outro = MUSIC_THEMES.boss_fenrir.outro!;
    play(ctx, (outro.bars * 4 * 60) / outro.bpm + 1);
    engine.syncMusic(s);
    expect(engine.getMusicState()).toBe('cleared');
  });

  it('does not replay a finished outro on the next click', () => {
    engine.unlock();
    const ctx = FakeAudioContext.last!;
    engine.setMusic('music_fenrir_outro');
    const outro = MUSIC_THEMES.boss_fenrir.outro!;
    play(ctx, (outro.bars * 4 * 60) / outro.bpm + 3);
    const before = ctx.created.length;
    engine.unlock();
    expect(ctx.created.length).toBe(before);
  });

  it('starts music requested before the first user gesture', () => {
    engine.syncMusic({ ...freshState(), screenMode: 'title' });
    engine.unlock();
    play(FakeAudioContext.last!, 1);
    expect(FakeAudioContext.last!.live.size).toBeGreaterThan(0);
  });

  it('keeps music on the music bus so master, music volume and mute still apply', () => {
    engine.unlock();
    const ctx = FakeAudioContext.last!;
    engine.syncMusic(atNode('act1_canyon'));
    engine.applySettings({ masterVolume: 0.5, musicVolume: 0.25, sfxVolume: 0.9, muted: false });
    const gains = () => ctx.nodes('gain').map((g) => g.gain.value);
    expect(gains()).toContain(0.5);
    expect(gains()).toContain(0.25);
    engine.applySettings({ masterVolume: 0.5, musicVolume: 0.25, sfxVolume: 0.9, muted: true });
    expect(gains()).not.toContain(0.5);
  });

  it('gives an operator Custom Pack .ogg precedence over the built-in synth', async () => {
    vi.stubGlobal('fetch', async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) }));
    engine.unlock();
    const ctx = FakeAudioContext.last!;
    const asked: string[] = [];
    engine.setPackSource('custom', (key, kind) => {
      if (kind === 'music') asked.push(key);
      return kind === 'music' && key === 'music_canyon' ? `/pack/${key}.ogg` : null;
    });
    const s = atNode('act1_canyon');
    engine.syncMusic(s);
    await vi.advanceTimersByTimeAsync(5);
    const ogg = [...ctx.live].filter((n) => n.buffer?.duration === 30);
    expect(ogg.length).toBe(1);
    expect(asked).toContain('music_canyon');
    play(ctx, 2);
    // Only the looping .ogg and the two-source wind ambience bed are left sounding.
    const others = [...ctx.live].filter((n) => n !== ogg[0]);
    expect(others.length).toBeLessThanOrEqual(2);
  });

  it('silences a battle .ogg at once on clear even while the calm .ogg is still loading', async () => {
    let hang = false;
    vi.stubGlobal('fetch', (url: string) =>
      hang && url.includes('safespace')
        ? new Promise(() => {})
        : Promise.resolve({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) }),
    );
    engine.unlock();
    const ctx = FakeAudioContext.last!;
    engine.setPackSource('custom', (key, kind) =>
      kind === 'music' && /^music_(canyon|safespace)$/.test(key) ? `/pack/${key}.ogg` : null,
    );
    const s = atNode('act1_canyon');
    engine.syncMusic(s);
    await vi.advanceTimersByTimeAsync(5);
    const battle = [...ctx.live].find((n) => n.buffer?.duration === 30)!;
    expect(battle).toBeDefined();
    hang = true;
    clearRoom(s);
    engine.syncMusic(s);
    play(ctx, 1.2);
    expect(ctx.live.has(battle)).toBe(false);
  });

  it('survives rapid state flapping without errors or lingering decks', () => {
    engine.unlock();
    const ctx = FakeAudioContext.last!;
    const fight = atNode('act2_forest');
    const calm = freshState();
    enterOverworld(calm);
    for (let i = 0; i < 20; i++) {
      engine.syncMusic(i % 2 ? calm : fight);
      play(ctx, 0.1);
    }
    play(ctx, 4);
    expect(engine.getMusicState()).toBe('overworld');
    const settled = ctx.connected.size;
    play(ctx, 60);
    expect(ctx.connected.size).toBeLessThan(settled + 40);
  });
});
