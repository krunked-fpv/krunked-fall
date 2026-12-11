// ============================================================================
// KRUNKEDFALL — Danger-Driven Music Director
// ============================================================================
// Derives the soundtrack purely from game state: battle music exists only while
// living threats do. The sim's own `music_change` events announce where the
// player went, but never that danger ended, so they cannot drive this alone.

import type { BossId, EnemyState, ScreenMode, SimState } from '../contracts/index.js';
import { getOverworldNode } from '../data/index.js';
import type { MusicStem } from './synthMusic.js';

export type MusicState =
  | 'title'
  | 'hub'
  | 'overworld'
  | 'training'
  | 'act1'
  | 'act2'
  | 'act3'
  | 'boss'
  | 'outro'
  | 'cleared'
  | 'victory'
  | 'gameover';

export interface MusicCue {
  state: MusicState;
  /** Built-In composition to perform. */
  themeKey: string;
  /** Logical key an operator's Custom Pack resolves to its own .ogg. */
  trackKey: string;
  stem: MusicStem;
  /** Ambience bed key ('' = silence). */
  ambienceKey: string;
  /** Seconds to fade out whatever was playing. */
  fadeSec: number;
  /** Seconds for this cue to rise to full level. */
  swellSec: number;
  /** Cue that takes over once this one ends by itself (boss outro -> cleared). */
  then?: MusicCue;
}

export type MusicSnapshot = Pick<
  SimState,
  'screenMode' | 'act' | 'currentNodeId' | 'enemies' | 'roomTransition'
> & { map: Pick<SimState['map'], 'exitUnlocked'> };

/** Bifrost arrival: ease into the groove across the beam-down beat. */
const ARRIVAL_SWELL_SEC = 1.6;

function cue(
  state: MusicState,
  trackKey: string,
  ambienceKey: string,
  fadeSec: number,
  extra?: Partial<MusicCue>,
): MusicCue {
  return {
    state,
    themeKey: state,
    trackKey,
    stem: 'a',
    ambienceKey,
    fadeSec,
    swellSec: fadeSec,
    ...extra,
  };
}

function findBoss(enemies: readonly EnemyState[]): EnemyState | undefined {
  for (let i = 0; i < enemies.length; i++) {
    if (enemies[i].isBoss && enemies[i].bossId) return enemies[i];
  }
  return undefined;
}

function resolveCombatCue(s: MusicSnapshot): MusicCue {
  const node = getOverworldNode(s.currentNodeId);
  const ambience = node.ambienceKey ?? '';

  if (s.map.exitUnlocked || s.enemies.length === 0) {
    return cue('cleared', 'music_safespace', ambience, 0.8);
  }

  const boss = findBoss(s.enemies);
  if (boss) {
    const bossId = boss.bossId as BossId;
    return cue('boss', `music_${bossId}`, ambience, 0.45, {
      themeKey: `boss_${bossId}`,
      stem: boss.bossPhase === 2 ? 'b' : 'a',
    });
  }

  const arriving = s.roomTransition?.phase === 'port_in';
  const state: MusicState =
    node.nodeType === 'training'
      ? 'training'
      : s.act === 3
        ? 'act3'
        : s.act === 2
          ? 'act2'
          : 'act1';
  return cue(state, node.musicKey, ambience, 0.75, {
    swellSec: arriving ? ARRIVAL_SWELL_SEC : 0.75,
  });
}

/**
 * Pure mapping from game state to the music that should be playing.
 * `underlying` is the screen the Workbench overlay was opened from.
 */
export function resolveMusicCue(
  s: MusicSnapshot,
  underlying: ScreenMode = s.screenMode,
): MusicCue {
  const mode = s.screenMode === 'workbench' ? underlying : s.screenMode;
  switch (mode) {
    case 'combat':
      return resolveCombatCue(s);
    case 'overworld':
      return cue('overworld', 'music_worldmap', 'ambience_highland_wind', 0.8);
    case 'shop':
    case 'campfire':
      return cue('hub', getOverworldNode(s.currentNodeId).musicKey, 'ambience_campfire', 0.8);
    case 'hub':
      return cue('hub', 'music_hub', 'ambience_hub', 0.8);
    case 'victory':
      return cue('victory', 'music_credits', '', 0.85);
    case 'gameover':
      return cue('gameover', 'music_safespace', 'ambience_highland_wind', 0.85);
    case 'title':
    case 'workbench':
    default:
      return cue('title', 'music_menu', 'ambience_aurora_wind', 0.85);
  }
}

/** Tracks what is already playing and emits a cue only when the music must change. */
export class MusicDirector {
  private current: MusicCue | null = null;
  private currentNodeId = '';

  /** Returns the cue to start now, or null when the current music still fits. */
  public next(s: MusicSnapshot, underlying?: ScreenMode): MusicCue | null {
    const target = resolveMusicCue(s, underlying);
    const prev = this.current;
    const sameNode = this.currentNodeId === s.currentNodeId;
    if (
      prev &&
      prev.state === target.state &&
      prev.themeKey === target.themeKey &&
      prev.trackKey === target.trackKey &&
      prev.stem === target.stem &&
      prev.ambienceKey === target.ambienceKey
    ) {
      this.currentNodeId = s.currentNodeId;
      return null;
    }
    this.current = target;
    this.currentNodeId = s.currentNodeId;

    if (target.state === 'boss' && target.stem === 'a' && prev?.themeKey !== target.themeKey) {
      return { ...target, stem: 'intro' };
    }
    if (target.state === 'cleared' && prev?.state === 'boss' && sameNode) {
      return {
        ...prev,
        state: 'outro',
        stem: 'outro',
        ambienceKey: target.ambienceKey,
        swellSec: 0.05,
        then: target,
      };
    }
    return target;
  }
}
