// ============================================================================
// KRUNKEDFALL — Built-In Soundtrack Score (100% original compositions)
// ============================================================================
// A tiny tracker notation, performed live by `synthMusic.ts`.
//
// Every part is a string of bars separated by `|`. A bar holds 1, 2, 4, 8 or 16
// equal tokens, and a part shorter than its section repeats.
//   Tonal:  `d3` note · `d3,a3` chord · `-` hold previous · `.` rest
//           suffix `!` accent, `?` ghost. An UPPERCASE note on `guitar` is an
//           open power chord; lowercase is a palm-muted chug.
//   Drums:  16 characters per bar: `X` accent · `x` hit · `o` ghost · `.` rest
//
// The whole score shares one motif (D-A-G-F, a falling fifth): tolled by the
// title bell, wandered by the overworld lyre, turned hopeful when a room is
// cleared, and mourned by the game-over tagelharpa.

export type MusicStem = 'intro' | 'a' | 'b' | 'outro';

export const DRUM_INSTRUMENTS = [
  'kick', 'snare', 'hat', 'rim', 'shaker', 'tom', 'anvil', 'crash',
] as const;
export type DrumInstrument = (typeof DRUM_INSTRUMENTS)[number];
export type TonalInstrument =
  | 'sub' | 'bass' | 'acid' | 'guitar' | 'lead' | 'lute' | 'lyre' | 'harpa'
  | 'horn' | 'choir' | 'flute' | 'bell' | 'pad' | 'pulse';
export type Instrument = DrumInstrument | TonalInstrument;

export interface MusicPart {
  inst: Instrument;
  seq: string;
  /** Level multiplier for this part (default 1). */
  vol?: number;
}

export interface MusicSection {
  bars: number;
  bpm: number;
  /** 0 = dark, 1 = wide open. Scales instrument filter brightness. */
  open: number;
  parts: MusicPart[];
}

export interface MusicThemeDef {
  id: string;
  /** Pitch classes the theme is written in (before transposition). */
  scale: string;
  /** Delay of off-beat 16ths as a fraction of a step. */
  swing: number;
  /** Overall level trim. */
  gain: number;
  /** Kick-driven ducking of sustained parts, 0..1. */
  pump?: number;
  /** Semitones applied to the whole theme. */
  transpose?: number;
  intro?: MusicSection;
  a: MusicSection;
  b?: MusicSection;
  outro?: MusicSection;
}

export interface NoteEvent {
  step: number;
  inst: Instrument;
  /** MIDI notes (empty for drums). */
  notes: number[];
  /** Duration in 16th steps. */
  dur: number;
  vel: number;
  /** Guitar: open power chord rather than a palm mute. */
  openChord: boolean;
}

export interface CompiledSection {
  steps: number;
  events: NoteEvent[];
  /** Events grouped by step for O(1) lookup while scheduling. */
  byStep: NoteEvent[][];
}

// ----------------------------------------------------------------------------
// Notation helpers & compiler
// ----------------------------------------------------------------------------

const b = (...bars: string[]): string => bars.join(' | ');
const rep = (s: string, n: number): string => Array<string>(n).fill(s).join(' | ');

/** Broken chords, one bar each, cycling through `patterns` (digits index the chord). */
function arps(patterns: string[], ...chords: string[]): string {
  return chords
    .map((chord, i) => {
      const notes = chord.split(' ');
      return [...patterns[i % patterns.length]]
        .map((c) => (c === '.' || c === '-' ? c : notes[Number(c)]))
        .join(' ');
    })
    .join(' | ');
}

const PITCH: Record<string, number> = { c: 0, d: 2, e: 4, f: 5, g: 7, a: 9, b: 11 };
const NOTE_RE = /^([a-gA-G])([#b]?)(\d)$/;

function parseNote(token: string): number {
  const m = NOTE_RE.exec(token);
  if (!m) throw new Error(`Bad note "${token}" in soundtrack score`);
  const accidental = m[2] === '#' ? 1 : m[2] === 'b' ? -1 : 0;
  return 12 * (Number(m[3]) + 1) + PITCH[m[1].toLowerCase()] + accidental;
}

function isDrum(inst: Instrument): inst is DrumInstrument {
  return (DRUM_INSTRUMENTS as readonly string[]).includes(inst);
}

function compilePart(part: MusicPart, section: MusicSection, transpose: number): NoteEvent[] {
  const out: NoteEvent[] = [];
  const bars = part.seq.split('|').map((s) => s.trim());
  const vol = part.vol ?? 1;
  const drum = isDrum(part.inst);
  let held: NoteEvent | null = null;

  for (let bar = 0; bar < section.bars; bar++) {
    if (bar % bars.length === 0) held = null; // never tie across the part's own repeat
    const src = bars[bar % bars.length];
    const tokens = drum ? [...src.replace(/\s+/g, '')] : src.split(/\s+/);
    if (16 % tokens.length !== 0) {
      throw new Error(`Bar of ${tokens.length} tokens for ${part.inst}: "${src}"`);
    }
    const span = 16 / tokens.length;

    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      const step = bar * 16 + i * span;
      if (tok === '.') {
        held = null;
      } else if (tok === '-') {
        if (held) held.dur += span;
      } else if (drum) {
        const vel = tok === 'X' ? 1 : tok === 'x' ? 0.78 : 0.4;
        out.push({ step, inst: part.inst, notes: [], dur: 1, vel: vel * vol, openChord: false });
      } else {
        const accent = tok.endsWith('!');
        const ghost = tok.endsWith('?');
        const body = accent || ghost ? tok.slice(0, -1) : tok;
        held = {
          step,
          inst: part.inst,
          notes: body.split(',').map((n) => parseNote(n) + transpose),
          dur: span,
          vel: (accent ? 1 : ghost ? 0.5 : 0.78) * vol,
          openChord: /^[A-G]/.test(body),
        };
        out.push(held);
      }
    }
  }
  return out;
}

export function compileSection(section: MusicSection, transpose = 0): CompiledSection {
  const steps = section.bars * 16;
  const events = section.parts
    .flatMap((p) => compilePart(p, section, transpose))
    .sort((x, y) => x.step - y.step);
  const byStep: NoteEvent[][] = Array.from({ length: steps }, () => []);
  for (const e of events) byStep[e.step].push(e);
  return { steps, events, byStep };
}

/** Empty bars. */
const REST = '. . . . . . . .';
const REST16 = '................';

// ----------------------------------------------------------------------------
// CALM STATES
// ----------------------------------------------------------------------------

/** Title — D Aeolian, 60 BPM. A frozen aurora over an empty wasteland. */
const TITLE: MusicThemeDef = {
  id: 'title',
  scale: 'd e f g a bb c',
  swing: 0,
  gain: 1,
  a: {
    bars: 16,
    bpm: 60,
    open: 0.35,
    parts: [
      {
        inst: 'sub',
        seq: b('d2', '-', 'bb1', '-', 'g1', '-', 'a1', '-', 'd2', '-', 'f1', '-', 'c2', '-', 'd2', '-'),
      },
      {
        inst: 'pad',
        seq: b(
          'd3,a3,e4,f4', '-', 'bb2,f3,a3,d4', '-', 'g2,d3,bb3,f4', '-', 'a2,e3,a3,d4', 'a2,e3,g3,c4',
          'd3,a3,c4,f4', '-', 'f2,c3,a3,e4', '-', 'c3,g3,d4,e4', '-', 'd3,a3,d4,e4', '-',
        ),
      },
      {
        inst: 'horn',
        vol: 0.8,
        seq: b(
          '. .', '. .', '. .', 'f3 d3', 'd3 -', '. .', '. e3', 'a3 -',
          '. .', 'd3,a3 -', 'c3,f3 -', '. .', 'c3,g3 -', '- .', 'd3,a3 -', '- .',
        ),
      },
      {
        inst: 'bell',
        seq: b(
          '. . . . d5 . . .', '. . a5 . . . . .', 'g5 . . . f5 . . .', REST,
          '. . . . d5 . . .', '. . bb5 . . . a5 .', '. . e5 . . . . .', REST,
          'd5 . . a5 . . . .', '. . g5 . . . f5 .', '. . . . e5 . . .', 'c5 . . . . . . .',
          '. . g5 . . . . .', '. . e5 . . . . .', 'd5 . . . . . . .', REST,
        ),
      },
      {
        inst: 'harpa',
        vol: 0.8,
        seq: b(
          rep(REST, 4),
          '. . . . a3 - - -', '- - f4 - e4 - d4 -', 'e4 - - - - - - .', REST,
          rep(REST, 4),
          '. . . . g4 - - -', 'e4 - - - d4 - - -', '- - - - . . . .', REST,
        ),
      },
      { inst: 'tom', vol: 0.7, seq: b('x.....o.........', REST16, REST16, REST16) },
    ],
  },
};

/** Hub / shop / campfire — D Aeolian, 84 BPM swung. Lute by the fire. */
const HUB: MusicThemeDef = {
  id: 'hub',
  scale: 'd e f g a bb c',
  swing: 0.2,
  gain: 1,
  a: {
    bars: 16,
    bpm: 84,
    open: 0.45,
    parts: [
      {
        inst: 'lute',
        seq: arps(
          ['0..2.3.1.2.4.3.2', '0..2.3.4.3.2.1..'],
          'd3 a3 d4 f4 a4', 'c3 g3 c4 e4 g4', 'bb2 f3 a3 d4 f4', 'a2 f3 a3 c4 f4',
          'd3 a3 d4 f4 a4', 'g2 d3 g3 bb3 f4', 'bb2 f3 a3 d4 f4', 'a2 e3 a3 d4 e4',
        ),
      },
      {
        inst: 'bass',
        seq: b(
          'd2 - . d2? a2 - . .', 'c2 - . c2? g2 - . .', 'bb1 - . bb1? f2 - . .', 'a1 - . a1? f2 - e2 .',
          'd2 - . d2? a2 - . .', 'g1 - . g1? d2 - . .', 'bb1 - . bb1? f2 - . .', 'a1 - . . a1 - c2 .',
        ),
      },
      {
        inst: 'pad',
        vol: 0.6,
        seq: b(
          'd3,f3,a3', 'c3,e3,g3', 'bb2,d3,f3,a3', 'a2,c3,f3',
          'd3,f3,a3', 'g2,bb2,d3,f3', 'bb2,d3,f3,a3', 'a2,d3,e3',
        ),
      },
      {
        inst: 'flute',
        seq: b(
          rep(REST, 8),
          'a4 - - g4 f4 - d4 -', 'e4 - - f4 g4 - - -', 'f4 - - e4 d4 - bb3 -', 'c4 - - - . . . .',
          'a4 - - g4 f4 - g4 a4', 'bb4 - - a4 g4 - - -', 'f4 - e4 - d4 - - -', 'e4 - - - . . . .',
        ),
      },
      { inst: 'kick', vol: 0.55, seq: b('x.......o.x.....', 'x.......o.......') },
      { inst: 'rim', vol: 0.6, seq: b('....x.......x...', '....x.......x..o') },
      { inst: 'shaker', vol: 0.6, seq: 'o.x.o.x.o.x.o.x.' },
    ],
  },
};

/** Overworld — D Dorian, 64 BPM. Unrolling an old map; a heartbeat far away. */
const OVERWORLD: MusicThemeDef = {
  id: 'overworld',
  scale: 'd e f g a b c',
  swing: 0,
  gain: 1,
  a: {
    bars: 16,
    bpm: 64,
    open: 0.4,
    parts: [
      {
        inst: 'pad',
        seq: b(
          'd3,a3,e4,f4', '-', 'c3,g3,d4,e4', '-', 'f2,c3,a3,e4', '-', 'g2,d3,b3,d4', '-',
          'a2,e3,c4,g4', '-', 'f2,c3,g3,a3', '-', 'c3,g3,b3,e4', '-', 'd3,a3,d4,g4', 'd3,a3,d4,f4',
        ),
      },
      {
        inst: 'sub',
        vol: 0.8,
        seq: b('d2', '-', 'c2', '-', 'f1', '-', 'g1', '-', 'a1', '-', 'f1', '-', 'c2', '-', 'd2', '-'),
      },
      { inst: 'tom', vol: 0.6, seq: b('x..o............', 'o...............') },
      {
        inst: 'horn',
        vol: 0.7,
        seq: b(
          '. .', '. .', 'c3,g3 -', '- .', '. .', '. .', 'g3,d4 -', '- .',
          '. .', '. .', '. .', 'f3,c4 -', 'c3,g3 -', '- .', 'd3,a3 -', '- .',
        ),
      },
      {
        inst: 'lyre',
        seq: b(
          'd4 . . . a4 . . .', 'g4 . f4 . . . . .', '. . e4 . . . g4 .', 'd4 . . . . . . .',
          '. . a4 . c5 . . .', 'a4 . . g4 . . . .', '. . b4 . . . d5 .', REST,
          'e4 . . . c5 . . .', 'b4 . g4 . . . . .', 'a4 . . . f4 . . .', 'g4 . . . . . . .',
          '. . e4 . g4 . . .', 'd5 . . . b4 . . .', 'a4 . . g4 . . . .', 'd4 . . . . . . .',
        ),
      },
    ],
  },
};

/** Cleared — F major, 76 BPM. Emerald dawn: the threat is gone, breathe. */
const CLEARED: MusicThemeDef = {
  id: 'cleared',
  scale: 'f g a bb c d e',
  swing: 0.08,
  gain: 1,
  a: {
    bars: 16,
    bpm: 76,
    open: 0.5,
    parts: [
      {
        inst: 'pad',
        seq: b(
          'f3,a3,c4,g4', 'e3,g3,c4,g4', 'd3,a3,c4,f4', 'bb2,f3,a3,d4',
          'a2,f3,c4,e4', 'g2,d3,bb3,f4', 'bb2,f3,c4,d4', 'c3,g3,c4,f4',
        ),
      },
      { inst: 'sub', vol: 0.75, seq: b('f2', 'e2', 'd2', 'bb1', 'a1', 'g1', 'bb1', 'c2') },
      {
        inst: 'lyre',
        seq: arps(
          ['0..1..2...3.1...'],
          'f3 c4 g4 a4', 'e3 c4 g4 c5', 'd3 a3 f4 a4', 'bb2 f3 d4 a4',
          'a2 f3 c4 g4', 'g2 d3 bb3 f4', 'bb2 f3 c4 d4', 'c3 g3 c4 f4',
        ),
      },
      {
        inst: 'pulse',
        seq: b(
          'f2 . f2? .', 'e2 . e2? .', 'd2 . d2? .', 'bb1 . bb1? .',
          'a1 . a1? .', 'g1 . g1? .', 'bb1 . bb1? .', 'c2 . c2? .',
        ),
      },
      {
        inst: 'bell',
        vol: 0.7,
        seq: b(
          '. . c5 . . . g5 .', REST, '. . . . a5 . . .', REST,
          '. . g5 . . . c6? .', REST, '. . . . f5 . . .', REST,
        ),
      },
      {
        inst: 'flute',
        vol: 0.75,
        seq: b(
          rep(REST, 8),
          'c5 - - - a4 - g4 -', 'g4 - - - . . . .', 'a4 - - - f4 - g4 -', 'd4 - - - . . . .',
          'c5 - - - d5 - c5 -', 'bb4 - a4 - g4 - - -', 'f4 - - - g4 - a4 -', 'g4 - - - . . . .',
        ),
      },
    ],
  },
};

/** Training — D Dorian, 92 BPM. Steady yard drills: wood, skin and strings. */
const TRAINING: MusicThemeDef = {
  id: 'training',
  scale: 'd e f g a b c',
  swing: 0.15,
  gain: 1,
  a: {
    bars: 8,
    bpm: 92,
    open: 0.45,
    parts: [
      {
        inst: 'lute',
        seq: arps(
          ['0.2.3.2.0.2.1.2.', '0.2.3.1.0.2.3.2.'],
          'd3 a3 d4 f4', 'd3 a3 d4 e4', 'g2 d3 g3 b3', 'd3 a3 d4 f4',
          'f2 c3 f3 a3', 'c3 g3 c4 e4', 'g2 d3 g3 b3', 'd3 a3 d4 a4',
        ),
      },
      {
        inst: 'bass',
        seq: b(
          'd2 - . . a2 - d2? .', 'd2 - . . a2 - c3 .', 'g1 - . . d2 - g1? .', 'd2 - . . a2 - d2? .',
          'f2 - . . c2 - f2? .', 'c2 - . . g2 - c2? .', 'g1 - . . d2 - g1? .', 'd2 - . . d2 - . .',
        ),
      },
      {
        inst: 'pad',
        vol: 0.45,
        seq: b('d3,f3,a3', '-', 'g2,b2,d3', 'd3,f3,a3', 'f2,a2,c3', 'c3,e3,g3', 'g2,b2,d3', 'd3,a3'),
      },
      { inst: 'tom', vol: 0.6, seq: b('x.....o.x..o....', 'x.....o.x.......', 'x.....o.x..o....', 'x.....o.x..o..o.') },
      { inst: 'rim', vol: 0.7, seq: '....x.......x...' },
      { inst: 'shaker', vol: 0.7, seq: 'x.o.x.o.x.o.x.o.' },
    ],
  },
};

/** Victory — D Mixolydian hymn, 72 BPM. Dignified, never a battle loop. */
const VICTORY: MusicThemeDef = {
  id: 'victory',
  scale: 'd e f# g a b c',
  swing: 0,
  gain: 1,
  a: {
    bars: 8,
    bpm: 72,
    open: 0.55,
    parts: [
      {
        inst: 'pad',
        seq: b(
          'd3,a3,d4,f#4', 'c3,g3,c4,e4', 'g2,d3,b3,d4', 'd3,a3,d4,f#4',
          'b2,f#3,b3,d4', 'g2,d3,b3,d4', 'a2,e3,a3,d4', 'd3,a3,d4,f#4',
        ),
      },
      { inst: 'sub', vol: 0.8, seq: b('d2', 'c2', 'g1', 'd2', 'b1', 'g1', 'a1', 'd2') },
      {
        inst: 'horn',
        seq: b(
          'a3 - d4 -', 'e4 - c4 -', 'b3 - d4 -', 'a3 - - -',
          'f#4 - e4 d4', 'b3 - g3 -', 'a3 - b3 c4', 'd4 - - -',
        ),
      },
      {
        inst: 'lyre',
        vol: 0.8,
        seq: arps(
          ['0...1...2...3...'],
          'd3 a3 d4 f#4', 'c3 g3 c4 e4', 'g2 d3 g3 b3', 'd3 a3 d4 a4',
          'b2 f#3 b3 d4', 'g2 d3 g3 d4', 'a2 e3 a3 e4', 'd3 a3 d4 a4',
        ),
      },
      { inst: 'bell', vol: 0.7, seq: b('. . . . a5 . . .', REST, '. . d5 . . . . .', '. . . . f#5 . . .') },
      { inst: 'tom', vol: 0.6, seq: b('x...............', REST16, 'x.......o.......', REST16) },
    ],
  },
};

/** Game over — D Aeolian elegy, 54 BPM. One bowed string for the fallen. */
const GAMEOVER: MusicThemeDef = {
  id: 'gameover',
  scale: 'd e f g a bb c',
  swing: 0,
  gain: 1,
  a: {
    bars: 8,
    bpm: 54,
    open: 0.3,
    parts: [
      { inst: 'pad', seq: b('d3,a3,f4', '-', 'bb2,f3,d4', '-', 'g2,d3,bb3', '-', 'a2,e3,c4', 'd3,a3,d4') },
      { inst: 'sub', vol: 0.8, seq: b('d2', '-', 'bb1', '-', 'g1', '-', 'a1', 'd2') },
      {
        inst: 'harpa',
        seq: b(
          'a4 - - g4 f4 - - -', 'd4 - - - . . . .', 'f4 - - e4 d4 - - -', 'bb3 - - - . . . .',
          'd4 - - e4 f4 - g4 -', 'f4 - d4 - - - . .', 'e4 - - d4 c4 - - -', 'd4 - - - - - - .',
        ),
      },
      { inst: 'tom', vol: 0.5, seq: b('x..o............', REST16) },
      { inst: 'bell', vol: 0.6, seq: b(REST, '. . . . d5 . . .', REST, '. . . . f5 . . .') },
    ],
  },
};

// ----------------------------------------------------------------------------
// REALM BATTLE STATES
// ----------------------------------------------------------------------------

const A1_R1 = 'd2! . d2 d2 . F2 . d2 . d2 . G2 . F2 . d2';
const A1_R2 = 'd2! . d2 d2 . F2 . G2 - Ab2 G2 . F2 . C2 -';
const A1_R3 = 'f2! . f2 f2 . G2 . f2 . f2 . A2 . G2 . f2';
const A1_R4 = 'g2! . g2 g2 . A2 . C3 - A2 G2 . F2 . D2 -';
const A1_B1 = 'd2! - . d2 . f2 . d2? . d2 . g2 . f2 . .';
const A1_B2 = 'd2! - . d2 . f2 . g2 - ab2 g2 . f2 . c2 -';
const A1_B3 = 'f2! - . f2 . g2 . f2? . f2 . a2 . g2 . .';
const A1_B4 = 'g2! - . g2 . a2 . c3 - a2 g2 . f2 . d2 -';
const A1_WALK = 'd2! - - . . . f2 . g2 - . f2 . d2 . .';

/** Act 1 — D blues, 100 BPM swung. Swamp-boot swagger across the wasteland. */
const ACT1: MusicThemeDef = {
  id: 'act1',
  scale: 'd f g ab a c',
  swing: 0.24,
  gain: 1,
  a: {
    bars: 16,
    bpm: 100,
    open: 0.5,
    parts: [
      {
        inst: 'guitar',
        seq: b(
          rep(b(A1_R1, A1_R2), 4),
          A1_R3, A1_R1, A1_R4, A1_R2,
          'D2! - - - - - - - . . . . . . . .', REST, REST, A1_R2,
        ),
      },
      {
        inst: 'bass',
        seq: b(rep(b(A1_B1, A1_B2), 4), A1_B3, A1_B1, A1_B4, A1_B2, A1_WALK, A1_WALK, A1_WALK, A1_B2),
      },
      {
        inst: 'kick',
        seq: b(
          rep(b('X..x..x...x..x..', 'X..x......x.x...'), 6),
          'X.........x.....', 'X.....x...x.....', 'X.........x.....', 'X..x..x...x.x.x.',
        ),
      },
      {
        inst: 'snare',
        seq: b(
          rep(b('....X..o.o..X...', '....X..o....X.oo'), 3), '....X..o.o..X...', '....X..o.xoXoxXX',
          rep(b('....X..o.o..X...', '....X..o....X.oo'), 2),
          '........X.......', '........X......o', '........X.......', '....X..o.xoXxxXX',
        ),
      },
      { inst: 'hat', seq: b('x.o.x.oox.o.x.o.', 'x.o.x.o.x.oox.o.') },
      {
        inst: 'harpa',
        vol: 1.1,
        seq: b(
          rep(REST, 4),
          'd4 - - f4 g4 - f4 d4', '. . c4 - d4 - - .', 'd4 - - f4 g4 - ab4 g4', 'f4 - d4 - - - . .',
          'a4 - - g4 f4 - g4 -', 'd4 - - - . . . .', 'c5 - - a4 g4 - f4 -', 'g4 - f4 d4 - - . .',
          rep(REST, 4),
        ),
      },
      { inst: 'horn', vol: 0.7, seq: b(rep('. .', 12), 'd3,a3 -', '- .', 'c3,g3 -', 'd3,a3 -') },
      { inst: 'pad', vol: 0.4, seq: b(rep('.', 12), 'd3,a3,c4', '-', 'd3,f3,c4', '-') },
      {
        inst: 'tom',
        vol: 0.7,
        seq: b(
          rep(REST16, 7), '..........x.x.x.', rep(REST16, 4),
          'x.....o.........', 'x.....o...o.....', 'x.....o.........', '........x.x.xxxx',
        ),
      },
    ],
  },
};

const A2_A = 'e2! . e2 e2 . f2 e2 . e2? . g2 . f2 . e2 .';
const A2_B = 'e2! . e2 e2 . f2 e2 . d2 . e2 . a2! . g2 f2';

/** Act 2 — E Phrygian, 104 BPM. The serpent coils: hypnotic pulse, wet metal. */
const ACT2: MusicThemeDef = {
  id: 'act2',
  scale: 'e f g a b c d',
  swing: 0.06,
  gain: 1,
  pump: 0.45,
  a: {
    bars: 16,
    bpm: 104,
    open: 0.5,
    parts: [
      { inst: 'acid', seq: b(A2_A, A2_A, A2_A, A2_B) },
      {
        inst: 'sub',
        vol: 0.8,
        seq: b('e2 . . . e2 . f2 .', 'e2 . . . e2 . . .', 'e2 . . . e2 . f2 .', 'e2 . . . d2 . a1 .'),
      },
      { inst: 'kick', vol: 0.9, seq: b('X...x...X...x...', 'X...x...X...x.o.') },
      { inst: 'snare', vol: 0.75, seq: b('....x.......x...', '....x.......x..o') },
      { inst: 'hat', seq: b('..x...x...x...x.', '..x...x.o.x..ox.') },
      { inst: 'anvil', vol: 0.75, seq: b('......x.......o.', '...x............', '......x.......o.', '...x......x.....') },
      { inst: 'rim', vol: 0.5, seq: 'o..o..o..o..o.o.' },
      { inst: 'pad', vol: 0.8, seq: b('e3,g3,b3', '-', 'f3,a3,c4', '-', 'e3,g3,b3', '-', 'f3,a3,c4', 'd3,f3,a3') },
      {
        inst: 'bell',
        vol: 0.8,
        seq: b(
          rep(REST, 4),
          'b4 . . . . c5 . .', REST, 'b4 . . g4 . . f4 .', REST,
          rep(REST, 2), 'b4 . . . . c5 . .', rep(REST, 5),
        ),
      },
      {
        inst: 'harpa',
        seq: b(
          rep(REST, 8),
          'e4 - f4 - - - e4 -', 'd4 - - - e4 - - .', 'g4 - f4 - e4 - f4 -', 'e4 - - - - - . .',
          'b4 - - a4 - g4 a4 -', 'b4 - c5 - b4 - - -', 'a4 - g4 - f4 - g4 -', 'e4 - - - - - . .',
        ),
      },
    ],
  },
};

const A3_G1 = 'D2! - d2 d2 . d2 d2 . d2 d2 Eb2! - d2 d2 F2! -';
const A3_G2 = 'D2! - d2 d2 . d2 d2 . Ab2! - G2 - F2 - Eb2 -';
const A3_C1 = 'Bb1! - - bb1 bb1 . bb1 . bb1 bb1 . bb1 C2! - - -';
const A3_C2 = 'D2! - - d2 d2 . d2 . d2 d2 . d2 F2! - Eb2 -';
const A3_RIFF = b(rep(b(A3_G1, A3_G2), 4), rep(b(A3_C1, A3_C2), 2), rep(b(A3_G1, A3_G2), 2));

/** Act 3 — drop-D Phrygian, 126 BPM. Industrial Norse metal. */
const ACT3: MusicThemeDef = {
  id: 'act3',
  scale: 'd eb f g ab a bb c',
  swing: 0,
  gain: 1,
  a: {
    bars: 16,
    bpm: 126,
    open: 0.6,
    parts: [
      { inst: 'guitar', seq: A3_RIFF },
      { inst: 'bass', seq: A3_RIFF.toLowerCase() },
      { inst: 'kick', seq: b('X.xx..x.X.xx..x.', 'X.xx..x.X..x..x.') },
      {
        inst: 'snare',
        seq: b(
          rep('....X.......X...', 7), '....X...X.x.XxXX',
          rep('....X.......X..o', 7), '....X.x.X.xxXXXX',
        ),
      },
      { inst: 'hat', seq: 'x.o.x.o.x.o.x.o.' },
      { inst: 'anvil', vol: 0.8, seq: b('x...............', '..........x.....') },
      { inst: 'tom', seq: b(rep(REST16, 3), '..........x.x.xx', rep(REST16, 3), '........x.xx..xx') },
      { inst: 'crash', seq: b('x...............', rep(REST16, 7)) },
      {
        inst: 'choir',
        seq: b(
          rep(REST, 4),
          'd3,a3,d4! - . . . . . .', '. . . . eb3,bb3! - f3,c4 -',
          'd3,a3,d4! - . . . . . .', '. . . . ab3,eb4! - g3,d4 -',
          rep(b('bb2,f3,d4 - - - c3,g3,eb4 - - -', 'd3,a3,f4 - - - - - - -'), 2),
          rep(b('d3,a3,d4! - . . . . . .', '. . . . ab3,eb4! - g3,d4 -'), 2),
        ),
      },
      {
        inst: 'horn',
        seq: b(
          rep(REST, 8),
          'd4 - - f4 eb4 - d4 -', 'a3 - - - . . . .', 'd4 - - f4 g4 - ab4 -', 'a4 - - - - - . .',
          rep(REST, 4),
        ),
      },
    ],
  },
};

// ----------------------------------------------------------------------------
// BOSSES
// ----------------------------------------------------------------------------

const BO_1 = 'd2! . d2 d2 . d2 Ab2! . G2! . d2 d2 . F2 Eb2 .';
const BO_2 = 'd2! . d2 d2 . d2 Ab2! . A2! . Ab2 G2 F2 . Eb2 .';
const BO_3 = 'F2! - f2 f2 . f2 Ab2! . G2! . f2 f2 . Eb2 . f2';
const BO_4 = 'Eb2! - eb2 eb2 . eb2 F2! . Ab2! - G2 - F2 - Eb2 -';
const BOSS_RIFF = b(BO_1, BO_2, BO_1, BO_2, BO_3, BO_4, BO_1, BO_2);

/** One riff, six monsters: each boss gets its own key, tempo and signature layer. */
function makeBoss(
  id: string,
  transpose: number,
  bpm: number,
  colourA: MusicPart[],
  colourB: MusicPart[] = colourA,
): MusicThemeDef {
  return {
    id: `boss_${id}`,
    scale: 'd eb e f f# g ab a bb c',
    swing: 0,
    gain: 1,
    transpose,
    intro: {
      bars: 4,
      bpm,
      open: 0.3,
      parts: [
        { inst: 'tom', seq: b('X.....x.X.....x.', 'X.....x.X.....x.', 'X..x..x.X..x..x.', 'x.x.x.x.xxxxXXXX') },
        { inst: 'horn', seq: b('d3,a3', 'eb3,bb3', 'd3,ab3', 'a3,eb4') },
        { inst: 'sub', seq: b('d2', 'eb2', 'd2', 'a1') },
        {
          inst: 'guitar',
          seq: b(
            'D2! - - - - - - - . . . . . . . .', 'Eb2! - - - - - - - . . . . . . . .',
            'D2! - - - . . . . Ab2! - - - . . . .',
            'd2? d2? d2? d2? d2? d2? d2 d2 d2 d2 d2 d2 d2! d2! d2! d2!',
          ),
        },
        { inst: 'anvil', vol: 0.8, seq: b('x...............', 'x...............', 'x.......x.......', 'x...x...x...x...') },
      ],
    },
    a: {
      bars: 8,
      bpm,
      open: 0.5,
      parts: [
        { inst: 'guitar', seq: BOSS_RIFF },
        { inst: 'bass', seq: BOSS_RIFF.toLowerCase() },
        { inst: 'kick', seq: b('X..x..x.X..x.x..', 'X..x..x.X.x..x.x') },
        { inst: 'snare', seq: b('....X.......X...', '....X.......X..o', '....X.......X...', '....X.......X.xx') },
        { inst: 'hat', seq: 'x.o.x.o.x.o.x.o.' },
        { inst: 'tom', vol: 0.8, seq: b(REST16, '..........x.x...', REST16, '........x.x.x.x.') },
        { inst: 'crash', seq: b('x...............', rep(REST16, 7)) },
        { inst: 'horn', vol: 0.9, seq: b(rep('. .', 4), 'f3,c4 -', 'eb3,bb3 -', 'd3,a3 -', 'd3,ab3 -') },
        ...colourA,
      ],
    },
    b: {
      bars: 8,
      bpm: bpm + 6,
      open: 1,
      parts: [
        { inst: 'guitar', vol: 1.1, seq: BOSS_RIFF },
        { inst: 'bass', vol: 1.1, seq: BOSS_RIFF.toLowerCase() },
        { inst: 'kick', seq: 'XoxoXoxoXoxoXoxo' },
        { inst: 'snare', seq: b('....X.......X...', '....X.......X.oo', '....X.......X...', '....X..x.x..XxXX') },
        { inst: 'hat', vol: 1.1, seq: 'X.x.X.x.X.x.X.x.' },
        { inst: 'crash', seq: b('X...............', rep(REST16, 3)) },
        { inst: 'anvil', vol: 0.7, seq: b('x.......x.......', 'x.......x...x...') },
        {
          inst: 'lead',
          seq: b(
            'd5 - - f5 eb5 - d5 -', 'a4 - - - ab4 - g4 -', 'd5 - - f5 g5 - f5 eb5', 'd5 - - - - - . .',
            'f5 - - eb5 f5 - g5 -', 'ab5 - - g5 f5 - eb5 -', 'd5 - c5 - bb4 - a4 -', 'ab4 - - - a4 - - -',
          ),
        },
        {
          inst: 'choir',
          vol: 0.9,
          seq: b(
            'd3,a3,d4,f4', '-', 'd3,bb3,d4,g4', '-',
            'f3,c4,f4,ab4', 'eb3,bb3,eb4,g4', 'd3,a3,d4,f4', 'd3,ab3,d4,f4',
          ),
        },
        ...colourB,
      ],
    },
    // bVI - bVII - I major: the horns finally let the light in.
    outro: {
      bars: 4,
      bpm: 100,
      open: 0.6,
      parts: [
        { inst: 'horn', seq: b('bb2,f3,f4! - c3,g3,g4! -', 'd3,a3,a4! - - -', '- - - -', '. . . .') },
        { inst: 'pad', seq: b('bb2,f3,bb3,d4 c3,g3,c4,e4', 'd3,a3,d4,f#4 -', '- -', '- -') },
        { inst: 'sub', seq: b('bb1 c2', 'd2 -', '- -', '- .') },
        {
          inst: 'guitar',
          vol: 0.9,
          seq: b(
            'Bb1! - - - - - - - C2! - - - - - - -', 'D2! - - - - - - - - - - - - - - -',
            '- - - - - - - - . . . . . . . .', REST,
          ),
        },
        { inst: 'tom', seq: b('X.......X.x.x.xx', 'X...............', 'x.....o.........', REST16) },
        { inst: 'kick', seq: b('X.......X.......', 'X...............', REST16, REST16) },
        { inst: 'crash', seq: b('X.......X.......', 'X...............', REST16, REST16) },
        { inst: 'bell', seq: b(REST, '. . d5 . f#5 . a5 .', '. . . . d5 . . .', REST) },
      ],
    },
  };
}

const BOSS_THEMES: MusicThemeDef[] = [
  // Fenrir — the wolf's howl
  makeBoss('fenrir', 0, 132, [
    {
      inst: 'harpa',
      seq: b(
        rep(REST, 2), 'd4 - - - f4 - - -', 'ab4 - - - g4 - f4 -',
        rep(REST, 2), 'a4 - - - - - g4 -', 'ab4 - - - f4 - eb4 -',
      ),
    },
  ]),
  // Skadi — falling ice
  makeBoss('skadi', 2, 126, [
    { inst: 'bell', vol: 0.8, seq: b('d5 . a4 . f5 . a4 .', '. . ab4 . d5 . . .') },
  ]),
  // Loki — something grinning in the wires
  makeBoss('loki_body', 3, 138, [
    {
      inst: 'acid',
      vol: 0.7,
      seq: b('d3 . d3 eb3 . d3 . ab3 . d3 . g3 . eb3 . .', 'd3 . d3 eb3 . d3 . a3 . ab3 . g3 . f3 . .'),
    },
  ]),
  // Hel — a procession of the dead
  makeBoss('hel', -2, 118, [
    {
      inst: 'choir',
      vol: 0.9,
      seq: b('d3,f3,a3', '-', 'd3,g3,bb3', '-', 'f3,ab3,c4', 'eb3,g3,bb3', 'd3,f3,a3', 'd3,f3,ab3'),
    },
  ], []),
  // Surtur — the forge
  makeBoss('surtur', -1, 136, [
    { inst: 'anvil', vol: 0.85, seq: b('X...x...X...x.x.', 'X...x...X.x.x...') },
  ], [
    { inst: 'tom', vol: 0.9, seq: 'x..x..x.x..x..x.' },
  ]),
  // Krunked — everything at once
  makeBoss('krunked', 0, 144, [
    {
      inst: 'choir',
      vol: 0.8,
      seq: b('d3,a3,d4', '-', 'd3,bb3,d4', '-', 'f3,c4,f4', 'eb3,bb3,eb4', 'd3,a3,d4', 'd3,ab3,d4'),
    },
    { inst: 'bell', vol: 0.7, seq: b('d5 . . . ab4 . . .', REST) },
  ], [
    { inst: 'horn', vol: 0.9, seq: b(rep('. .', 4), 'f3,c4 -', 'eb3,bb3 -', 'd3,a3 -', 'd3,ab3 -') },
  ]),
];

export const MUSIC_THEMES: Readonly<Record<string, MusicThemeDef>> = Object.fromEntries(
  [TITLE, HUB, OVERWORLD, TRAINING, CLEARED, VICTORY, GAMEOVER, ACT1, ACT2, ACT3, ...BOSS_THEMES].map(
    (t) => [t.id, t],
  ),
);

// ----------------------------------------------------------------------------
// Logical track key -> theme
// ----------------------------------------------------------------------------

const KEYWORD_THEMES: ReadonlyArray<[RegExp, string]> = [
  [/krunked/, 'boss_krunked'],
  [/fenrir/, 'boss_fenrir'],
  [/skadi/, 'boss_skadi'],
  [/loki/, 'boss_loki_body'],
  [/surtur/, 'boss_surtur'],
  [/(^|_)hel(_(intro|a|b|outro))?$/, 'boss_hel'],
  [/victory|credits/, 'victory'],
  [/gameover/, 'gameover'],
  [/cleared/, 'cleared'],
  [/training/, 'training'],
  [/menu|title/, 'title'],
  [/hub|shop|campfire|safespace/, 'hub'],
  [/worldmap|overworld/, 'overworld'],
  [/ashwastes|lavaland|muspelheim|shrine|cindercity|redhall|sulfurlake|trenches|act3/, 'act3'],
  [/forest|losttemple|helheim|mushroom|deadlands|stonyfield|wildcity|garage|grassland|lab|military|act2/, 'act2'],
];

/** Resolve any logical KRUNKEDFALL music key to its Built-In composition. */
export function resolveSynthTheme(trackKey: string): MusicThemeDef {
  const key = trackKey.trim().toLowerCase();
  if (MUSIC_THEMES[key]) return MUSIC_THEMES[key];
  for (const [re, id] of KEYWORD_THEMES) {
    if (re.test(key)) return MUSIC_THEMES[id];
  }
  return MUSIC_THEMES.act1;
}
