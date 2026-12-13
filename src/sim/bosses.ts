// ============================================================================
// KRUNKEDFALL — All 6 Two-Phase Major Bosses
// ============================================================================
// Fenrir (Irradiated -> Meltdown), Skadi (Queen -> Warrior),
// Loki's Body (-> Overdrive), Hel (-> Hel Scorned),
// Surtur (-> Hate Incarnate), and Krunked (-> Corrupted Krunked).

import type {
  AmmoType,
  BossHazardState,
  BossId,
  EnemyState,
  ProjectileState,
  SimState,
} from '../contracts/index.js';
import { getBossDef, getWeaponDef } from '../data/index.js';
import { hasLineOfSight, resolveCircleVsTilemap } from './collision.js';
import {
  MAX_ENEMIES,
  addCameraTrauma,
  applyDamageToPlayer,
  createEnemyState,
  emitLokiComment,
  grantPlayerXp,
  markNodeCleared,
  pickRandomModForNode,
  pickRandomWeaponForNode,
  reserveProjectileSlot,
  spawnPickup,
  triggerExplosion,
  triggerHitstop,
} from './combat.js';
import { computeEffectiveWeaponStats, computeRunModifiers } from './modGraph.js';
import { BOSS_FREEZE_THRESHOLD_TICKS, resetFreezeStorm } from './freezeStorm.js';
import { nextRange } from './rng.js';
import {
  computeBfsDistanceField,
  damageTilesInRadius,
  findNearestWalkablePos,
  getTileAt,
  isBlockingForMover,
  sampleBfsDirection,
  worldToTile,
} from './tilemap.js';

const BOSS_AMMO_SUPPLY_INTERVAL_TICKS = 420;
const MAX_BOSS_FLAME_LANES = 5;
const MAX_BOSS_ARTILLERY_STRIKES = 6;
const MAX_BOSS_SWEEPING_BEAMS = 4;
export const FLAME_LANE_WARMUP_TICKS = 22;
export const BEAM_WARMUP_TICKS = 14;

/**
 * Safely clears matching projectiles without breaking an active `stepProjectiles`
 * loop that may hold a reference to the pre-filter array: marks every removed
 * projectile with `lifeTicks = 0` before replacing `state.projectiles`.
 */
function clearProjectilesMatching(
  state: SimState,
  predicate: (pr: ProjectileState) => boolean,
): void {
  const kept: ProjectileState[] = [];
  for (let i = 0; i < state.projectiles.length; i++) {
    const pr = state.projectiles[i];
    if (predicate(pr)) {
      pr.lifeTicks = 0;
    } else {
      kept.push(pr);
    }
  }
  state.projectiles = kept;
}

export function createEmptyBossHazards(): BossHazardState {
  return {
    flameLanes: [],
    strikes: [],
    beams: [],
  };
}

export function ensureBossHazards(state: SimState): BossHazardState {
  if (!state.bossHazards) {
    state.bossHazards = createEmptyBossHazards();
  }
  return state.bossHazards;
}

export function clearBossHazards(state: SimState): void {
  if (!state.bossHazards) {
    state.bossHazards = createEmptyBossHazards();
    return;
  }
  state.bossHazards.flameLanes.length = 0;
  state.bossHazards.strikes.length = 0;
  state.bossHazards.beams.length = 0;
}

function pointToSegmentDist(
  px: number,
  py: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): number {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-6) return Math.hypot(px - x0, py - y0);
  const t = Math.max(0, Math.min(1, ((px - x0) * dx + (py - y0) * dy) / lenSq));
  return Math.hypot(px - (x0 + dx * t), py - (y0 + dy * t));
}

function clampToArenaInterior(
  state: SimState,
  x: number,
  y: number,
  padTiles = 2.5,
): { x: number; y: number } {
  const ts = state.map.tileSize;
  const minX = ts * padTiles;
  const maxX = Math.max(minX + 16, state.map.width * ts - ts * padTiles);
  const minY = ts * padTiles;
  const maxY = Math.max(minY + 16, state.map.height * ts - ts * padTiles);
  return {
    x: Math.max(minX, Math.min(maxX, x)),
    y: Math.max(minY, Math.min(maxY, y)),
  };
}

function resolveBlinkCandidate(
  state: SimState,
  boss: EnemyState,
  rawX: number,
  rawY: number,
  padTiles: number,
): { x: number; y: number } | null {
  const clamped = clampToArenaInterior(state, rawX, rawY, padTiles);
  const walkable = findNearestWalkablePos(state.map, clamped.x, clamped.y);
  const cleared = resolveCircleVsTilemap(
    state.map,
    walkable.x,
    walkable.y,
    0,
    0,
    boss.radius,
    false,
  );
  const ts = state.map.tileSize;
  const tx = worldToTile(cleared.x, ts);
  const ty = worldToTile(cleared.y, ts);
  const tile = getTileAt(state.map, tx, ty);
  if (isBlockingForMover(tile, false)) return null;
  if (
    cleared.x < ts * 1.5 ||
    cleared.x > (state.map.width - 1.5) * ts ||
    cleared.y < ts * 1.5 ||
    cleared.y > (state.map.height - 1.5) * ts
  ) {
    return null;
  }
  return { x: cleared.x, y: cleared.y };
}

/**
 * Resolves a boss teleport/blink destination inside the arena while strictly
 * avoiding landing on walls/pillars or near the player's hitbox (zero telefrag).
 */
function pickSafeBossBlinkPos(
  state: SimState,
  boss: EnemyState,
  candX: number,
  candY: number,
  padTiles = 3.8,
): { x: number; y: number } {
  const p = state.player;
  const minDist = boss.radius + p.radius + 88;
  const first =
    resolveBlinkCandidate(state, boss, candX, candY, padTiles) ??
    findNearestWalkablePos(state.map, clampToArenaInterior(state, candX, candY, padTiles).x, clampToArenaInterior(state, candX, candY, padTiles).y);
  let best = first;
  let bestDist = Math.hypot(best.x - p.x, best.y - p.y);
  if (bestDist >= minDist) return best;

  const baseAngle = Math.atan2(best.y - p.y, best.x - p.x);
  const radii = [minDist + 24, minDist + 80, minDist + 140];
  for (let rIdx = 0; rIdx < radii.length; rIdx++) {
    const ringDist = radii[rIdx];
    for (let i = 0; i < 12; i++) {
      const ang = baseAngle + (Math.PI * 2 * i) / 12;
      const spot = resolveBlinkCandidate(
        state,
        boss,
        p.x + Math.cos(ang) * ringDist,
        p.y + Math.sin(ang) * ringDist,
        padTiles,
      );
      if (!spot) continue;
      const d = Math.hypot(spot.x - p.x, spot.y - p.y);
      if (d > bestDist) {
        best = spot;
        bestDist = d;
      }
      if (bestDist >= minDist) return best;
    }
  }

  // Fallback to interior quadrant anchors farthest from player
  const mapW = state.map.width * state.map.tileSize;
  const mapH = state.map.height * state.map.tileSize;
  const anchors: Array<[number, number]> = [
    [mapW * 0.25, mapH * 0.28],
    [mapW * 0.75, mapH * 0.28],
    [mapW * 0.25, mapH * 0.72],
    [mapW * 0.75, mapH * 0.72],
    [mapW * 0.5, mapH * 0.34],
  ];
  for (let i = 0; i < anchors.length; i++) {
    const spot = resolveBlinkCandidate(state, boss, anchors[i][0], anchors[i][1], 3.2);
    if (!spot) continue;
    const d = Math.hypot(spot.x - p.x, spot.y - p.y);
    if (d > bestDist) {
      best = spot;
      bestDist = d;
    }
  }
  return best;
}

function resolveLockedBlinkDestination(
  state: SimState,
  boss: EnemyState,
  padTiles: number,
  minSafeDist: number,
): { x: number; y: number } | null {
  const tg = boss.bossTelegraph;
  if (!tg) return null;
  const planned = resolveBlinkCandidate(state, boss, tg.targetX, tg.targetY, padTiles);
  if (!planned) return null;
  // Never silently snap far away from the telegraphed landing coordinate
  if (Math.hypot(planned.x - tg.targetX, planned.y - tg.targetY) > 16) return null;
  // Never telefrag the player if they rushed onto the locked mark during late windup
  const p = state.player;
  if (Math.hypot(planned.x - p.x, planned.y - p.y) < minSafeDist) return null;
  return planned;
}

function abortBossBlinkIntoRecovery(boss: EnemyState): boolean {
  boss.aiState = 'chase';
  boss.stateTimer = boss.bossPhase === 2 ? 12 : 16;
  boss.bossTelegraph = null;
  return false;
}

function isBlinkBossPattern(boss: EnemyState, pattern: string): boolean {
  if (boss.bossId === 'krunked') {
    const slot = boss.bossPatternIndex % 3;
    return boss.bossPhase === 2 && (slot === 0 || slot === 1);
  }
  return pattern.includes('blink') || pattern.includes('bifrost');
}

function computePlannedBossBlinkDest(
  state: SimState,
  boss: EnemyState,
  aimAngle: number,
): { x: number; y: number } {
  const p = state.player;
  const arenaMidX = state.map.width * state.map.tileSize * 0.5;
  const arenaH = state.map.height * state.map.tileSize;
  if (boss.bossId === 'krunked') {
    const slot = boss.bossPatternIndex % 3;
    if (slot === 0) {
      const blinkAngle = aimAngle + (boss.bossPatternIndex % 2 === 0 ? 1.35 : -1.35);
      return pickSafeBossBlinkPos(
        state,
        boss,
        arenaMidX + Math.cos(blinkAngle) * 140,
        arenaH * 0.44 + Math.sin(blinkAngle) * 78,
        4.2,
      );
    }
    const side = (boss.bossPatternIndex % 2 === 0 ? 1 : -1) * 96;
    return pickSafeBossBlinkPos(state, boss, arenaMidX + side, arenaH * 0.32, 4.0);
  }
  const angle = nextRange(state, 0, Math.PI * 2);
  return pickSafeBossBlinkPos(
    state,
    boss,
    p.x + Math.cos(angle) * 145,
    p.y + Math.sin(angle) * 145,
    3.4,
  );
}

function getBossLoopDamageMult(loopCount: number): number {
  return 1 + Math.min(4, Math.max(0, loopCount)) * 0.15;
}

function getBossFreezeThreshold(loopCount: number): number {
  return Math.round(BOSS_FREEZE_THRESHOLD_TICKS * (1 + Math.min(3, Math.max(0, loopCount)) * 0.15));
}

function getBossProjectileBaseSpeed(act: number, phase2: boolean): number {
  if (act <= 1) return phase2 ? 4.4 : 3.7;
  if (act === 2) return phase2 ? 4.8 : 4.1;
  return phase2 ? 5.2 : 4.5;
}

function spawnKrunkedFlameLane(
  state: SimState,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  phase: 1 | 2,
): void {
  const bh = ensureBossHazards(state);
  const a = clampToArenaInterior(state, x0, y0, 2.2);
  const b = clampToArenaInterior(state, x1, y1, 2.2);
  const color = phase === 2 ? '#ff3b5c' : '#ff8c24';
  const activeTicks = phase === 2 ? 165 : 140;
  const lifeTicks = activeTicks + FLAME_LANE_WARMUP_TICKS;
  if (bh.flameLanes.length >= MAX_BOSS_FLAME_LANES) {
    bh.flameLanes.shift();
  }
  const dmgScale = getBossLoopDamageMult(state.loopCount);
  bh.flameLanes.push({
    id: state.nextEntityId++,
    x0: a.x,
    y0: a.y,
    x1: b.x,
    y1: b.y,
    halfWidth: phase === 2 ? 8 : 7,
    lifeTicks,
    maxLifeTicks: lifeTicks,
    damage: Math.round((phase === 2 ? 16 : 12) * dmgScale),
    color,
  });
  state.events.push({
    type: 'boss_flame_lane',
    bossId: 'krunked',
    x0: a.x,
    y0: a.y,
    x1: b.x,
    y1: b.y,
    color,
    phase,
  });
}

function spawnKrunkedArtilleryCluster(
  state: SimState,
  boss: EnemyState,
  phase: 1 | 2,
): void {
  const bh = ensureBossHazards(state);
  const p = state.player;
  const count = phase === 2 ? 5 : 3;
  const baseDelay = phase === 2 ? 46 : 56;
  const radius = phase === 2 ? 42 : 36;
  const color = '#ff2846';
  const aimAngle = Math.atan2(p.y - boss.y, p.x - boss.x);

  for (let i = 0; i < count; i++) {
    let tx: number;
    let ty: number;
    if (i === 0) {
      tx = p.x + p.vx * 10;
      ty = p.y + p.vy * 10;
    } else {
      const ang = aimAngle + ((i - 1) / Math.max(1, count - 1)) * Math.PI * 2 + (phase === 2 ? 0.35 : 0);
      const dist = phase === 2 ? 68 + (i % 2) * 34 : 76;
      tx = p.x + Math.cos(ang) * dist;
      ty = p.y + Math.sin(ang) * dist;
    }
    const clamped = clampToArenaInterior(state, tx, ty, 3.0);
    const delayTicks = baseDelay + i * 7;
    if (bh.strikes.length >= MAX_BOSS_ARTILLERY_STRIKES) {
      bh.strikes.shift();
    }
    const strikeDmg = Math.round((phase === 2 ? 26 : 20) * getBossLoopDamageMult(state.loopCount));
    bh.strikes.push({
      id: state.nextEntityId++,
      x: clamped.x,
      y: clamped.y,
      radius,
      ticksLeft: delayTicks,
      maxTicks: delayTicks,
      damage: strikeDmg,
      color,
    });
    state.events.push({
      type: 'boss_artillery_mark',
      bossId: 'krunked',
      x: clamped.x,
      y: clamped.y,
      radius,
      delayTicks,
      color,
      phase,
    });
  }
}

function spawnKrunkedSweepingBeam(
  state: SimState,
  boss: EnemyState,
  aimAngle: number,
  phase: 1 | 2,
): void {
  const bh = ensureBossHazards(state);
  const beamCount = phase === 2 ? 2 : 1;
  const activeTicks = phase === 2 ? 68 : 58;
  const lifeTicks = activeTicks + BEAM_WARMUP_TICKS;
  const sweepDir = boss.bossPatternIndex % 2 === 0 ? 1 : -1;
  const sweepRad = (phase === 2 ? 1.82 : 1.38) * sweepDir;
  const angularVel = sweepRad / activeTicks;
  const length = phase === 2 ? 390 : 340;
  const halfWidth = phase === 2 ? 8 : 6.5;
  const color = phase === 2 ? '#ff1f5a' : '#ffd700';

  for (let i = 0; i < beamCount; i++) {
    const startAngle = aimAngle - sweepRad * 0.5 + (i === 1 ? Math.PI * 0.78 : 0);
    if (bh.beams.length >= MAX_BOSS_SWEEPING_BEAMS) {
      bh.beams.shift();
    }
    const beamDmg = Math.round((phase === 2 ? 24 : 18) * getBossLoopDamageMult(state.loopCount));
    bh.beams.push({
      id: state.nextEntityId++,
      originX: boss.x,
      originY: boss.y,
      angle: startAngle,
      angularVel,
      length,
      halfWidth,
      lifeTicks,
      maxLifeTicks: lifeTicks,
      damage: beamDmg,
      color,
      phase2: phase === 2,
    });
    state.events.push({
      type: 'boss_beam_sweep',
      bossId: 'krunked',
      x: boss.x,
      y: boss.y,
      startAngle,
      sweepRad,
      length,
      color,
      phase,
    });
  }
  addCameraTrauma(state, phase === 2 ? 0.48 : 0.32, Math.cos(aimAngle), Math.sin(aimAngle));
}

function executeKrunkedPattern(
  state: SimState,
  boss: EnemyState,
  aimAngle: number,
  baseDmg: number,
  baseSpd: number,
  color: string,
): boolean {
  const p = state.player;
  const p2 = boss.bossPhase === 2;
  const phase: 1 | 2 = p2 ? 2 : 1;
  const slot = boss.bossPatternIndex % 3;
  const elemOpts = { burnTier: 2, radius: 5.5, lifeTicks: 112 };

  if (slot === 0) {
    // Reposition across the throne gauntlet leaving crisscrossing molten flame trails
    const prevX = boss.x;
    const prevY = boss.y;
    const arenaMidX = state.map.width * state.map.tileSize * 0.5;
    const arenaMidY = state.map.height * state.map.tileSize * 0.44;
    if (p2) {
      const minSafe = boss.radius + p.radius + 58;
      const dest = resolveLockedBlinkDestination(state, boss, 3.6, minSafe);
      if (!dest) {
        // Player rushed onto locked blink mark after late-windup freeze: abort cleanly instead of untelegraphed warp
        return abortBossBlinkIntoRecovery(boss);
      }
      boss.x = dest.x;
      boss.y = dest.y;
      boss.prevX = dest.x;
      boss.prevY = dest.y;
      // Twin teleport wake flame scar
      const perpX = -(dest.y - prevY);
      const perpY = dest.x - prevX;
      const plen = Math.hypot(perpX, perpY) || 1;
      const ox = (perpX / plen) * 14;
      const oy = (perpY / plen) * 14;
      spawnKrunkedFlameLane(state, prevX + ox, prevY + oy, dest.x + ox, dest.y + oy, 2);
      spawnKrunkedFlameLane(state, prevX - ox, prevY - oy, dest.x - ox, dest.y - oy, 2);
      addCameraTrauma(state, 0.38, 0, 1);
    }

    // Crisscrossing molten X-lanes centered near the player's combat lane
    const cx = p.x * 0.65 + arenaMidX * 0.35;
    const cy = p.y * 0.65 + arenaMidY * 0.35;
    const span = p2 ? 175 : 148;
    spawnKrunkedFlameLane(state, cx - span, cy - span * 0.62, cx + span, cy + span * 0.62, phase);
    spawnKrunkedFlameLane(state, cx - span, cy + span * 0.62, cx + span, cy - span * 0.62, phase);
    if (p2) {
      spawnKrunkedArtilleryCluster(state, boss, 2);
    }

    const fanCount = p2 ? 8 : 5;
    for (let i = 0; i < fanCount; i++) {
      const frac = i / (fanCount - 1) - 0.5;
      fireBossProjectile(state, boss, aimAngle + frac * 1.15, baseSpd, baseDmg * 0.9, color, elemOpts);
    }
    boss.aiState = 'chase';
    boss.stateTimer = p2 ? 18 : 26;
    boss.bossTelegraph = null;
    return true;
  }

  if (slot === 1) {
    // Sweeping golden (P1) or twin crimson (P2) Ragnarok energy beam
    if (p2) {
      const prevX = boss.x;
      const prevY = boss.y;
      const minSafe = boss.radius + p.radius + 58;
      const dest = resolveLockedBlinkDestination(state, boss, 3.6, minSafe);
      if (!dest) {
        // Player rushed onto locked blink mark after late-windup freeze: abort cleanly instead of untelegraphed warp
        return abortBossBlinkIntoRecovery(boss);
      }
      boss.x = dest.x;
      boss.y = dest.y;
      boss.prevX = dest.x;
      boss.prevY = dest.y;
      spawnKrunkedFlameLane(state, prevX, prevY, dest.x, dest.y, 2);
    }
    const updatedAim = Math.atan2(p.y - boss.y, p.x - boss.x);
    spawnKrunkedSweepingBeam(state, boss, updatedAim, phase);
    if (p2) {
      spawnKrunkedArtilleryCluster(state, boss, 2);
    }
    for (let k = -1; k <= 1; k++) {
      fireBossProjectile(state, boss, updatedAim + k * 0.42, baseSpd * 0.95, baseDmg * 0.85, color, elemOpts);
    }
    boss.aiState = 'chase';
    boss.stateTimer = p2 ? 24 : 32;
    boss.bossTelegraph = null;
    return true;
  }

  // Slot 2: Red ground-reticle artillery salvo + flame corridor cross + thunder ring
  spawnKrunkedArtilleryCluster(state, boss, phase);
  const dx = Math.cos(aimAngle) * 165;
  const dy = Math.sin(aimAngle) * 165;
  spawnKrunkedFlameLane(state, boss.x, boss.y, boss.x + dx, boss.y + dy, phase);
  if (p2) {
    spawnKrunkedFlameLane(state, boss.x - dy * 0.72, boss.y + dx * 0.72, boss.x + dy * 0.72, boss.y - dx * 0.72, 2);
  }
  const ringCount = p2 ? 14 : 10;
  const offset = (state.tick * 0.11) % (Math.PI * 2);
  for (let i = 0; i < ringCount; i++) {
    const a = offset + (Math.PI * 2 * i) / ringCount;
    fireBossProjectile(state, boss, a, baseSpd * 0.88, baseDmg * 0.9, color, elemOpts);
  }
  boss.aiState = 'chase';
  boss.stateTimer = p2 ? 20 : 28;
  boss.bossTelegraph = null;
  return true;
}

/**
 * Steps persistent deterministic boss hazards (Krunked's molten flame lanes,
 * shrinking ground-reticle artillery strikes, and sweeping energy beams).
 */
export function stepBossHazards(state: SimState): void {
  const bh = state.bossHazards;
  if (!bh) return;
  const p = state.player;
  const activeBoss = state.enemies.find((e) => e.isBoss && e.hp > 0);
  const bossDef = state.activeBossId ? getBossDef(state.activeBossId) : null;
  const killerName = bossDef
    ? activeBoss?.bossPhase === 2
      ? bossDef.phase2Name
      : bossDef.phase1Name
    : 'CORRUPTED KRUNKED';
  const killerInfo = {
    defId: activeBoss?.defId ?? 'boss_krunked_p2',
    bossId: state.activeBossId ?? ('krunked' as BossId),
    name: killerName,
  };

  // 1. Molten flame hazard lanes (ignite after crisp FLAME_LANE_WARMUP_TICKS telegraph)
  for (let i = bh.flameLanes.length - 1; i >= 0; i--) {
    const fl = bh.flameLanes[i];
    fl.lifeTicks -= 1;
    const elapsed = fl.maxLifeTicks - fl.lifeTicks;
    if (
      state.screenMode === 'combat' &&
      elapsed > FLAME_LANE_WARMUP_TICKS &&
      fl.lifeTicks > 8 &&
      pointToSegmentDist(p.x, p.y, fl.x0, fl.y0, fl.x1, fl.y1) <= fl.halfWidth + p.radius * 0.6
    ) {
      applyDamageToPlayer(state, fl.damage, (fl.x0 + fl.x1) * 0.5, (fl.y0 + fl.y1) * 0.5, 'burn', killerInfo);
    }
    if (fl.lifeTicks <= 0) {
      bh.flameLanes.splice(i, 1);
    }
  }

  // 2. Ground-reticle artillery strikes
  for (let i = bh.strikes.length - 1; i >= 0; i--) {
    const st = bh.strikes[i];
    st.ticksLeft -= 1;
    if (st.ticksLeft <= 0) {
      if (state.screenMode === 'combat') {
        triggerExplosion(state, st.x, st.y, st.radius, st.damage, 'burn', 'enemy', false);
        if ((state.screenMode as string) === 'gameover' && !state.runStats.killerBossId && state.activeBossId) {
          state.runStats.killerBossId = killerInfo.bossId;
          state.runStats.killerDefId = killerInfo.defId;
          state.runStats.killerName = killerInfo.name;
        }
      }
      bh.strikes.splice(i, 1);
    }
  }

  // 3. Sweeping golden / crimson energy beams (charge-up warmup before sweeping & burning)
  for (let i = bh.beams.length - 1; i >= 0; i--) {
    const bm = bh.beams[i];
    bm.lifeTicks -= 1;
    const elapsed = bm.maxLifeTicks - bm.lifeTicks;
    if (activeBoss) {
      bm.originX = activeBoss.x;
      bm.originY = activeBoss.y;
    }
    if (elapsed > BEAM_WARMUP_TICKS) {
      bm.angle += bm.angularVel;
    }
    const endX = bm.originX + Math.cos(bm.angle) * bm.length;
    const endY = bm.originY + Math.sin(bm.angle) * bm.length;
    if (
      state.screenMode === 'combat' &&
      elapsed > BEAM_WARMUP_TICKS &&
      bm.lifeTicks > 2 &&
      pointToSegmentDist(p.x, p.y, bm.originX, bm.originY, endX, endY) <= bm.halfWidth + p.radius * 0.55
    ) {
      applyDamageToPlayer(state, bm.damage, bm.originX, bm.originY, 'burn', killerInfo);
    }
    if (bm.lifeTicks <= 0) {
      bh.beams.splice(i, 1);
    }
  }
}

function getEquippedRangedAmmoTypes(state: SimState): AmmoType[] {
  const p = state.player;
  const types: AmmoType[] = [];
  const order: Array<0 | 1> = p.activeSlot === 0 ? [0, 1] : [1, 0];
  for (let i = 0; i < order.length; i++) {
    const wep = p.weapons[order[i]];
    if (!wep) continue;
    const def = getWeaponDef(wep.uniqueId);
    if (def.ammoType !== 0 && !types.includes(def.ammoType)) {
      types.push(def.ammoType);
    }
  }
  return types.length > 0 ? types : [1];
}

function computeBossAmmoPackValue(
  state: SimState,
  ammoType: AmmoType,
  fraction = 0.35,
): number {
  const maxVal = state.player.maxAmmo[ammoType] || 36;
  return Math.max(24, Math.round(maxVal * fraction));
}

function fireBossProjectile(
  state: SimState,
  boss: EnemyState,
  angle: number,
  speed: number,
  damage: number,
  color: string,
  opts: {
    radius?: number;
    lifeTicks?: number;
    burnTier?: number;
    freezeTier?: number;
    acidTier?: number;
    explosiveTier?: number;
    radioactiveTier?: number;
    heatseekingRate?: number;
    bouncesLeft?: number;
  } = {},
): void {
  if (!reserveProjectileSlot(state, 'enemy')) return;
  const proj: ProjectileState = {
    id: state.nextEntityId++,
    owner: 'enemy',
    sourceDefId: boss.defId,
    sourceBossId: boss.bossId,
    x: boss.x + Math.cos(angle) * (boss.radius + 4),
    y: boss.y + Math.sin(angle) * (boss.radius + 4),
    prevX: boss.x,
    prevY: boss.y,
    vx: Math.cos(angle) * speed,
    vy: Math.sin(angle) * speed,
    radius: opts.radius ?? 5,
    damage,
    damageType: opts.explosiveTier ? 1 : 2,
    speed,
    lifeTicks: opts.lifeTicks ?? 110,
    maxLifeTicks: opts.lifeTicks ?? 110,
    scale: 1.15,
    bouncesLeft: opts.bouncesLeft ?? 0,
    pierceLeft: 0,
    heatseekingRate: opts.heatseekingRate ?? 0,
    isMelee: false,
    burnTier: opts.burnTier ?? 0,
    freezeTier: opts.freezeTier ?? 0,
    acidTier: opts.acidTier ?? 0,
    explosiveTier: opts.explosiveTier ?? 0,
    radioactiveTier: opts.radioactiveTier ?? 0,
    lightningTier: 0,
    lifestealChance: 0,
    chainJump: false,
    ethereal: false,
    teleportOwner: false,
    goldDropBonus: false,
    ragnarokNova: false,
    color,
    spriteKey: 'proj_enemy',
  };
  state.projectiles.push(proj);
}

/**
 * Spawns one of the 6 Major Bosses in Phase 1, emitting `boss_spawn` and
 * boss music intro stem.
 */
export function spawnBossById(state: SimState, bossId: BossId): EnemyState {
  const bossDef = getBossDef(bossId);
  const runMods = computeRunModifiers(state.activeModifiers);
  const loopMult = 1 + state.loopCount * 0.55;

  // Remove any previous active boss instance and clear stale non-boss bottom toast
  state.lokiToast = null;
  state.enemies = state.enemies.filter((e) => !e.isBoss);

  const arenaMidX = state.map.width * state.map.tileSize * 0.5;
  const arenaUpperY = Math.max(
    state.map.tileSize * 4,
    state.map.height * state.map.tileSize * 0.3,
  );
  const safe = findNearestWalkablePos(state.map, arenaMidX, arenaUpperY);

  const p1DefId = `boss_${bossId}_p1`;
  const boss = createEnemyState(state, p1DefId, safe.x, safe.y);
  const scaledHp = Math.round(bossDef.phase1Hp * runMods.enemyHpMult * loopMult);
  boss.hp = scaledHp;
  boss.maxHp = scaledHp;
  boss.radius = bossDef.radius;
  boss.isBoss = true;
  boss.bossId = bossId;
  boss.bossPhase = 1;
  boss.bossPatternIndex = 0;
  boss.bossTelegraph = null;
  boss.aiState = 'chase';
  boss.stateTimer = 36;
  boss.attackCooldown = bossId === 'krunked' ? 46 : 52;
  boss.tintColor = bossDef.accentColor;

  state.enemies.push(boss);
  state.activeBossId = bossId;
  state.map.exitUnlocked = false;
  resetFreezeStorm(state, getBossFreezeThreshold(state.loopCount));
  if (state.screenMode !== 'combat') {
    state.screenMode = 'combat';
  }

  state.events.push({
    type: 'boss_spawn',
    bossId,
    name: bossDef.phase1Name,
    x: boss.x,
    y: boss.y,
  });
  state.events.push({
    type: 'music_change',
    trackKey: bossDef.musicKeyIntro,
    stem: 'intro',
  });
  state.events.push({
    type: 'floating_text',
    x: boss.x,
    y: boss.y - boss.radius - 14,
    text: bossDef.phase1Name,
    color: bossDef.accentColor,
    scale: 1.4,
  });
  addCameraTrauma(state, 0.5, 0, 1);

  return boss;
}

/**
 * Mid-fight Phase 1 -> Phase 2 boss transformation:
 * Refills HP to Phase 2 pool, activates invulnerable `phase_shift` burst,
 * shatters nearby cover, emits `boss_phase2` + `music_change` stem `'b'` + hitstop.
 */
export function transitionBossToPhase2(state: SimState, boss: EnemyState): void {
  if (!boss.bossId || boss.bossPhase === 2) return;
  const bossDef = getBossDef(boss.bossId);
  const runMods = computeRunModifiers(state.activeModifiers);
  const loopMult = 1 + state.loopCount * 0.55;

  const p2Hp = Math.round(bossDef.phase2Hp * runMods.enemyHpMult * loopMult);
  boss.bossPhase = 2;
  boss.defId = `boss_${boss.bossId}_p2`;
  boss.hp = p2Hp;
  boss.maxHp = p2Hp;
  boss.tintColor = bossDef.phase2Color;
  boss.aiState = 'phase_shift';
  boss.vx = 0;
  boss.vy = 0;
  boss.stateTimer = 54;
  boss.attackCooldown = 36;
  boss.bossPatternIndex = 0;
  boss.bossReflectWindowTick = undefined;
  boss.bossReflectDamageInWindow = 0;
  boss.bossBurstWindowTick = undefined;
  boss.bossBurstDamageInWindow = 0;
  boss.bossBurstChipTick = undefined;

  // Clear incoming enemy projectiles, prior boss hazards, and reset Phase 2 Fimbulwinter window
  clearProjectilesMatching(state, (pr) => pr.owner !== 'player');
  clearBossHazards(state);
  resetFreezeStorm(state, getBossFreezeThreshold(state.loopCount));

  if (boss.bossId === 'krunked') {
    const midX = state.map.width * state.map.tileSize * 0.5;
    const throneY = Math.max(state.map.tileSize * 6, state.map.height * state.map.tileSize * 0.34);
    const centerSpot = pickSafeBossBlinkPos(state, boss, midX, throneY, 3.6);
    boss.x = centerSpot.x;
    boss.y = centerSpot.y;
    boss.prevX = centerSpot.x;
    boss.prevY = centerSpot.y;
    state.events.push({
      type: 'floating_text',
      x: boss.x,
      y: boss.y - boss.radius - 30,
      text: 'ARMOR SHATTERED!',
      color: '#ffd700',
      scale: 1.25,
    });
  }

  boss.bossTelegraph = {
    kind: 'ring',
    x: boss.x,
    y: boss.y,
    targetX: boss.x,
    targetY: boss.y,
    radius: 110,
    progress: 0,
    color: bossDef.phase2Color,
  };

  // Dramatic shockwave burst shattering nearby walls
  damageTilesInRadius(state, boss.x, boss.y, 88, 120);
  state.events.push({
    type: 'explosion',
    x: boss.x,
    y: boss.y,
    radius: 115,
    element: boss.bossId === 'skadi' ? 'freeze' : boss.bossId === 'fenrir' ? 'radioactive' : 'explosive',
    intensity: 1.35,
  });

  triggerHitstop(state, 4);
  addCameraTrauma(state, 0.9, 0, 1);

  state.events.push({
    type: 'boss_phase2',
    bossId: boss.bossId,
    name: bossDef.phase2Name,
    x: boss.x,
    y: boss.y,
  });
  state.events.push({
    type: 'music_change',
    trackKey: bossDef.musicKeyB,
    stem: 'b',
  });
  state.events.push({
    type: 'floating_text',
    x: boss.x,
    y: boss.y - boss.radius - 16,
    text: bossDef.phase2Name,
    color: bossDef.phase2Color,
    scale: 1.5,
  });

  // Drop 3 generous ammo supply pickups matching the player's equipped ranged weapon ammo types
  const p = state.player;
  const ammoTypes = getEquippedRangedAmmoTypes(state);
  const toPlayerAngle = Math.atan2(p.y - boss.y, p.x - boss.x);
  for (let i = 0; i < 3; i++) {
    const ammoType = ammoTypes[i % ammoTypes.length];
    const value = computeBossAmmoPackValue(state, ammoType, 0.35);
    if (i === 0) {
      // Launch one supply pack toward the player's side so long-range kiters receive Phase 2 resupply
      const dropX = p.x - Math.cos(toPlayerAngle) * 32;
      const dropY = p.y - Math.sin(toPlayerAngle) * 32;
      spawnPickup(state, 'ammo', dropX, dropY, { value, ammoType, lifeTicks: 36000 });
    } else {
      const spreadAngle = toPlayerAngle + (i === 1 ? 0.95 : -0.95);
      const dropX = boss.x + Math.cos(spreadAngle) * (boss.radius + 26);
      const dropY = boss.y + Math.sin(spreadAngle) * (boss.radius + 26);
      spawnPickup(state, 'ammo', dropX, dropY, { value, ammoType, lifeTicks: 36000 });
    }
  }
}

/**
 * Debug / Playtest helper to force the currently active boss into Phase 2.
 */
export function triggerActiveBossPhase2(state: SimState): boolean {
  const boss = state.enemies.find(
    (e) => e.isBoss && (state.activeBossId ? e.bossId === state.activeBossId : true),
  );
  if (!boss || boss.bossPhase === 2) return false;
  transitionBossToPhase2(state, boss);
  return true;
}

/**
 * Handles final Phase 2 boss defeat: records kill, unlocks Bifrost exit portal,
 * plays outro stem, drops celebratory loot, and triggers Victory on Krunked defeat.
 */
export function onBossDefeated(state: SimState, boss: EnemyState): void {
  if (!boss.bossId) return;
  const bossId = boss.bossId;
  const bossDef = getBossDef(bossId);

  if (!state.runStats.bossesDefeated.includes(bossId)) {
    state.runStats.bossesDefeated.push(bossId);
  }
  state.activeBossId = null;
  state.map.exitUnlocked = true;
  state.map.exitKind = bossId === 'krunked' ? 'end_run' : 'exit';
  state.runStats.roomsCleared += 1;

  // Clear remaining boss projectiles, hazards, Fimbulwinter & summons cleanly
  if (bossId === 'krunked') {
    clearProjectilesMatching(state, () => true);
    state.companions.length = 0;
    resetFreezeStorm(state);
  } else {
    clearProjectilesMatching(state, (pr) => pr.owner !== 'player');
    resetFreezeStorm(state, getBossFreezeThreshold(state.loopCount));
  }
  clearBossHazards(state);
  for (let i = 0; i < state.enemies.length; i++) {
    const other = state.enemies[i];
    if (other.id !== boss.id && !other.isBoss && other.hp > 0) {
      other.hp = 0;
      state.events.push({
        type: 'enemy_death',
        enemyId: other.id,
        defId: other.defId,
        x: other.x,
        y: other.y,
        overkill: false,
        dirX: 0,
        dirY: -1,
        bloodColor: '#c77dff',
        isBoss: false,
      });
    }
  }
  markNodeCleared(state, state.currentNodeId);

  if (bossId !== 'krunked') {
    triggerHitstop(state, 4);
  } else {
    state.hitstopTicks = 0;
    state.roomTransition = null;
    state.exitDwellTicks = 0;
    state.hubReturnDwellTicks = 0;
    state.areaClearBeatTicks = 0;
    state.combatQuietTicks = 0;
    state.stageBannerTicks = 0;
  }
  addCameraTrauma(state, 0.95, 0, 1);

  state.events.push({
    type: 'explosion',
    x: boss.x,
    y: boss.y,
    radius: 130,
    element: 'explosive',
    intensity: 1.4,
  });
  state.events.push({
    type: 'boss_defeated',
    bossId,
    name: bossDef.phase2Name,
    x: boss.x,
    y: boss.y,
  });
  state.events.push({
    type: 'music_change',
    trackKey: bossDef.musicKeyOutro,
    stem: 'outro',
  });
  state.events.push({
    type: 'portal_open',
    x: state.map.exitX,
    y: state.map.exitY,
  });
  state.events.push({
    type: 'floating_text',
    x: boss.x,
    y: boss.y - 20,
    text: `${bossDef.phase2Name} DEFEATED!`,
    color: '#ffd700',
    scale: 1.45,
  });
  state.events.push({
    type: 'floating_text',
    x: state.map.exitX,
    y: state.map.exitY - 22,
    text: bossId === 'krunked' ? 'LEVEL CLEAR — END RUN HATCH!' : 'LEVEL CLEAR!',
    color: '#3df299',
    scale: 1.25,
  });

  // Juicy radial post-kill loot fountain bursting outward across 360 degrees
  const isFinale = bossId === 'krunked';
  const goldCount = isFinale ? 20 : 12;
  for (let i = 0; i < goldCount; i++) {
    const a = (Math.PI * 2 * i) / goldCount + nextRange(state, -0.14, 0.14);
    const spd = nextRange(state, 2.0, isFinale ? 4.6 : 3.8);
    spawnPickup(state, 'gold', boss.x, boss.y, {
      value: 18 + bossDef.act * 9,
      vx: Math.cos(a) * spd,
      vy: Math.sin(a) * spd,
    });
  }
  const xpCount = isFinale ? 16 : 10;
  for (let i = 0; i < xpCount; i++) {
    const a = (Math.PI * 2 * i) / xpCount + Math.PI / xpCount + nextRange(state, -0.14, 0.14);
    const spd = nextRange(state, 1.8, isFinale ? 4.2 : 3.5);
    spawnPickup(state, 'xp', boss.x, boss.y, {
      value: 18 + bossDef.act * 8,
      vx: Math.cos(a) * spd,
      vy: Math.sin(a) * spd,
    });
  }
  const looseDrops = isFinale ? 2 : 1;
  for (let i = 0; i < looseDrops; i++) {
    const wa = -Math.PI * 0.78 + i * 0.48;
    const ma = -Math.PI * 0.22 - i * 0.48;
    spawnPickup(state, 'weapon', boss.x, boss.y, {
      weaponUniqueId: pickRandomWeaponForNode(state),
      golden: isFinale && i === 0,
      mods: [pickRandomModForNode(state)],
      vx: Math.cos(wa) * 3.1,
      vy: Math.sin(wa) * 3.1,
    });
    spawnPickup(state, 'mod', boss.x, boss.y, {
      modId: pickRandomModForNode(state),
      vx: Math.cos(ma) * 3.1,
      vy: Math.sin(ma) * 3.1,
    });
  }
  spawnPickup(state, 'chest_weapon', boss.x - 28, boss.y + 14, { vx: -1.4, vy: 0.9 });
  spawnPickup(state, 'chest_mod', boss.x + 28, boss.y + 14, { vx: 1.4, vy: 0.9 });
  spawnPickup(state, 'hp', boss.x - 10, boss.y + 22, { value: 35, vx: -0.9, vy: 1.8 });
  spawnPickup(state, 'hp', boss.x + 10, boss.y + 22, { value: 35, vx: 0.9, vy: 1.8 });

  if (bossId === 'krunked') {
    // Credit Krunked's victory bounty immediately so entering Loop Mode preserves gold & XP
    // even though Victory CRT opens right after Corrupted Krunked falls.
    const finaleGold = goldCount * (18 + bossDef.act * 9);
    const finaleXp = xpCount * (18 + bossDef.act * 8);
    state.player.gold += finaleGold;
    state.runStats.goldCollected = (state.runStats.goldCollected ?? 0) + finaleGold;
    state.runStats.score += finaleGold * 2;
    grantPlayerXp(state, finaleXp);
    emitLokiComment(state, 'krunked_defeat');
    state.screenMode = 'victory';
  } else {
    emitLokiComment(state, 'boss_kill');
  }
}

function getPatternKind(pattern: string): 'charge' | 'cone' | 'ring' | 'aoe' | 'beam' | 'summon' {
  if (
    pattern.includes('charge') ||
    pattern.includes('dash') ||
    pattern.includes('wall_shatter') ||
    pattern.includes('spear_lance')
  ) {
    return 'charge';
  }
  if (
    pattern.includes('cone') ||
    pattern.includes('fan') ||
    pattern.includes('volley') ||
    pattern.includes('blade') ||
    pattern.includes('scythe')
  ) {
    return 'cone';
  }
  if (
    pattern.includes('ring') ||
    pattern.includes('spiral') ||
    pattern.includes('star') ||
    pattern.includes('nova') ||
    pattern.includes('bifrost_storm')
  ) {
    return 'ring';
  }
  if (
    pattern.includes('slam') ||
    pattern.includes('meteor') ||
    pattern.includes('eruption') ||
    pattern.includes('salvo') ||
    pattern.includes('cataclysm')
  ) {
    return 'aoe';
  }
  if (
    pattern.includes('beam') ||
    pattern.includes('laser') ||
    pattern.includes('crossfire') ||
    pattern.includes('blink')
  ) {
    return 'beam';
  }
  return 'summon';
}

function executeBossPattern(
  state: SimState,
  boss: EnemyState,
  pattern: string,
  color: string,
): boolean {
  const p = state.player;
  const p2 = boss.bossPhase === 2;
  const loopDmgScale = getBossLoopDamageMult(state.loopCount);
  const baseDmg = Math.round((p2 ? 22 + state.act * 3 : 16 + state.act * 2) * loopDmgScale);
  const baseSpd = getBossProjectileBaseSpeed(state.act, p2);
  let aimAngle = Math.atan2(p.y - boss.y, p.x - boss.x);
  if (boss.bossId === 'krunked') {
    return executeKrunkedPattern(state, boss, aimAngle, baseDmg, baseSpd, color);
  }
  const kind = getPatternKind(pattern);

  const isFreeze = boss.bossId === 'skadi';
  const isRad = boss.bossId === 'fenrir';
  const isBurn = boss.bossId === 'surtur';
  const elemOpts = {
    burnTier: isBurn ? 2 : 0,
    freezeTier: isFreeze ? 2 : 0,
    radioactiveTier: isRad ? 2 : 0,
  };

  switch (kind) {
    case 'charge': {
      // Honor locked telegraph aim angle so dodging past windup cleanly evades the charge
      const chargeAngle = boss.bossTelegraph
        ? Math.atan2(boss.bossTelegraph.targetY - boss.y, boss.bossTelegraph.targetX - boss.x)
        : aimAngle;
      const chargeSpeed = p2 ? 6.6 : 5.2;
      boss.vx = Math.cos(chargeAngle) * chargeSpeed;
      boss.vy = Math.sin(chargeAngle) * chargeSpeed;
      boss.aiState = 'charge';
      boss.stateTimer = p2 ? 30 : 26;
      boss.bossTelegraph = null;
      addCameraTrauma(state, 0.25, Math.cos(chargeAngle), Math.sin(chargeAngle));
      // Also fire flanking projectiles in Phase 2
      if (p2) {
        for (let k = -2; k <= 2; k++) {
          fireBossProjectile(state, boss, chargeAngle + k * 0.28, baseSpd, baseDmg * 0.85, color, elemOpts);
        }
      }
      return true;
    }

    case 'cone': {
      const count = p2 ? 9 : 6;
      const spread = p2 ? 1.15 : 0.85;
      for (let i = 0; i < count; i++) {
        const frac = count > 1 ? i / (count - 1) - 0.5 : 0;
        const a = aimAngle + frac * spread;
        fireBossProjectile(state, boss, a, baseSpd * (0.9 + (i % 2) * 0.18), baseDmg, color, {
          ...elemOpts,
          bouncesLeft: boss.bossId === 'skadi' ? 1 : 0,
        });
      }
      boss.aiState = 'chase';
      boss.stateTimer = p2 ? 24 : 34;
      boss.bossTelegraph = null;
      return true;
    }

    case 'ring': {
      const count = p2 ? 18 : 12;
      const offset = (state.tick * 0.13) % (Math.PI * 2);
      for (let i = 0; i < count; i++) {
        const a = offset + (Math.PI * 2 * i) / count;
        fireBossProjectile(state, boss, a, baseSpd * 0.92, baseDmg, color, {
          ...elemOpts,
          radius: 5.5,
          lifeTicks: 120,
        });
      }
      if (p2) {
        // Secondary offset spiral wave
        for (let i = 0; i < count; i++) {
          const a = offset + Math.PI / count + (Math.PI * 2 * i) / count;
          fireBossProjectile(state, boss, a, baseSpd * 0.65, baseDmg * 0.85, color, elemOpts);
        }
      }
      boss.aiState = 'chase';
      boss.stateTimer = p2 ? 26 : 38;
      boss.bossTelegraph = null;
      return true;
    }

    case 'aoe': {
      const tx = boss.bossTelegraph?.targetX ?? p.x;
      const ty = boss.bossTelegraph?.targetY ?? p.y;
      const blastR = p2 ? 68 : 54;
      triggerExplosion(
        state,
        tx,
        ty,
        blastR,
        baseDmg * 1.15,
        isBurn ? 'burn' : isFreeze ? 'freeze' : 'explosive',
        'enemy',
        false,
      );
      // Radial shrapnel from blast center
      const shards = p2 ? 8 : 5;
      for (let i = 0; i < shards; i++) {
        const a = (Math.PI * 2 * i) / shards;
        fireBossProjectile(state, boss, a, baseSpd * 0.9, baseDmg * 0.8, color, elemOpts);
      }
      boss.aiState = 'chase';
      boss.stateTimer = p2 ? 24 : 36;
      boss.bossTelegraph = null;
      return true;
    }

    case 'beam': {
      // Telegraphed Bifrost blink reposition for Loki's Body: strictly honors locked telegraph mark;
      // aborts into a brief recovery beat if player rushed onto the locked mark during late windup.
      if (pattern.includes('blink') || pattern.includes('bifrost')) {
        const minSafe = boss.radius + p.radius + 54;
        const dest = resolveLockedBlinkDestination(state, boss, 3.2, minSafe);
        if (!dest) {
          return abortBossBlinkIntoRecovery(boss);
        }
        boss.x = dest.x;
        boss.y = dest.y;
        boss.prevX = dest.x;
        boss.prevY = dest.y;
        aimAngle = Math.atan2(p.y - boss.y, p.x - boss.x);
      }
      const arms = p2 ? 4 : 2;
      for (let arm = 0; arm < arms; arm++) {
        const a = aimAngle + (Math.PI * 2 * arm) / arms;
        for (let k = 0; k < 4; k++) {
          fireBossProjectile(state, boss, a, baseSpd * (1.05 + k * 0.22), baseDmg, color, {
            ...elemOpts,
            radius: 6,
            lifeTicks: 95,
          });
        }
      }
      boss.aiState = 'chase';
      boss.stateTimer = p2 ? 22 : 34;
      boss.bossTelegraph = null;
      return true;
    }

    case 'summon': {
      // Summon boss-themed minion(s) while keeping arena count bounded
      const minionId =
        boss.bossId === 'fenrir'
          ? 'bluewolf'
          : boss.bossId === 'skadi'
            ? 'snowwolf'
            : boss.bossId === 'loki_body'
              ? 'bodyclone'
              : boss.bossId === 'hel'
                ? 'helhand'
                : boss.bossId === 'surtur'
                  ? 'surturcrown'
                  : 'whiteraven';

      const maxSummons = p2 ? 2 : 1;
      const existingNonBoss = state.enemies.filter((e) => !e.isBoss).length;
      if (existingNonBoss < 6 && state.enemies.length < MAX_ENEMIES - 2) {
        for (let s = 0; s < maxSummons; s++) {
          const a = aimAngle + (s === 0 ? 1.1 : -1.1);
          const m = createEnemyState(
            state,
            minionId,
            boss.x + Math.cos(a) * (boss.radius + 26),
            boss.y + Math.sin(a) * (boss.radius + 26),
          );
          m.aiState = 'chase';
          state.enemies.push(m);
        }
      }
      // Honor Skadi's telegraphed blizzard_drift frost circle so projectile-deleting builds still must reposition
      if (pattern === 'blizzard_drift') {
        const tx = boss.bossTelegraph?.targetX ?? p.x;
        const ty = boss.bossTelegraph?.targetY ?? p.y;
        triggerExplosion(state, tx, ty, 52, baseDmg * 0.95, 'freeze', 'enemy', false);
      }
      // Accompany summon with a pressure volley
      for (let i = -2; i <= 2; i++) {
        fireBossProjectile(state, boss, aimAngle + i * 0.22, baseSpd, baseDmg * 0.9, color, elemOpts);
      }
      boss.aiState = 'chase';
      boss.stateTimer = p2 ? 30 : 42;
      boss.bossTelegraph = null;
      return true;
    }
  }
}

/**
 * Runs 1 tick of multi-pattern two-phase Boss AI for all 6 Major Bosses.
 */
export function stepBossAI(state: SimState, boss: EnemyState): void {
  if (!boss.bossId) return;
  const bossDef = getBossDef(boss.bossId);
  const p = state.player;

  // Periodic boss-fight ammo supply pack every ~420 ticks (7s) when active weapon ammo < 25% of max
  if (state.tick > 0 && state.tick % BOSS_AMMO_SUPPLY_INTERVAL_TICKS === 0) {
    const activeWep = p.weapons[p.activeSlot];
    const activeDef = activeWep ? getWeaponDef(activeWep.uniqueId) : null;
    const secondaryWep = p.weapons[p.activeSlot === 0 ? 1 : 0];
    const secondaryDef = secondaryWep ? getWeaponDef(secondaryWep.uniqueId) : null;
    const targetWeapon =
      activeWep && activeDef && activeDef.ammoType !== 0
        ? activeWep
        : secondaryWep && secondaryDef && secondaryDef.ammoType !== 0
          ? secondaryWep
          : null;
    const targetDef =
      activeDef && activeDef.ammoType !== 0
        ? activeDef
        : secondaryDef && secondaryDef.ammoType !== 0
          ? secondaryDef
          : null;

    if (targetWeapon && targetDef && targetDef.ammoType !== 0) {
      const aType = targetDef.ammoType;
      const effAmmoCost = Math.max(
        1,
        computeEffectiveWeaponStats(
          targetDef,
          targetWeapon.mods,
          targetWeapon.golden,
          state.skillRanks,
        ).ammoCost,
      );
      const threshold = Math.max(effAmmoCost, p.maxAmmo[aType] * 0.25);
      if (p.ammo[aType] < threshold) {
        const dropAngle = Math.atan2(boss.y - p.y, boss.x - p.x) + Math.PI * 0.45;
        const dropX = p.x + Math.cos(dropAngle) * 30;
        const dropY = p.y + Math.sin(dropAngle) * 30;
        const value = Math.max(
          effAmmoCost * 2,
          computeBossAmmoPackValue(state, aType, 0.35),
        );
        spawnPickup(state, 'ammo', dropX, dropY, { value, ammoType: aType, lifeTicks: 36000 });
        state.events.push({
          type: 'floating_text',
          x: dropX,
          y: dropY - 12,
          text: 'AMMO SUPPLY!',
          color: '#ffbe0b',
          scale: 0.9,
        });
      }
    }
  }

  const runMods = computeRunModifiers(state.activeModifiers);
  const p2 = boss.bossPhase === 2;
  const color = p2 ? bossDef.phase2Color : bossDef.accentColor;

  const patterns = p2 ? bossDef.phase2Patterns : bossDef.phase1Patterns;
  const pattern = patterns[boss.bossPatternIndex % patterns.length] ?? 'lunge_charge';

  const dx = p.x - boss.x;
  const dy = p.y - boss.y;
  const dist = Math.hypot(dx, dy) || 1;
  boss.aimAngle = Math.atan2(dy, dx);
  boss.facing = dx >= 0 ? 1 : -1;

  // Phase 1 -> Phase 2 transformation invulnerable interval
  if (boss.aiState === 'phase_shift') {
    boss.vx = 0;
    boss.vy = 0;
    boss.stateTimer -= 1;
    if (boss.bossTelegraph) {
      boss.bossTelegraph.x = boss.x;
      boss.bossTelegraph.y = boss.y;
      boss.bossTelegraph.progress = Math.min(1, 1 - boss.stateTimer / 54);
    }
    if (boss.stateTimer <= 0) {
      boss.aiState = 'chase';
      boss.vx = 0;
      boss.vy = 0;
      boss.bossTelegraph = null;
      boss.stateTimer = boss.bossId === 'krunked' ? 12 : 24;
      boss.attackCooldown = boss.bossId === 'krunked' ? 10 : 28;
      if (boss.bossId === 'krunked') {
        const span = 160;
        spawnKrunkedFlameLane(state, boss.x - span, boss.y - 44, boss.x + span, boss.y + 108, 2);
        spawnKrunkedFlameLane(state, boss.x + span, boss.y - 44, boss.x - span, boss.y + 108, 2);
      }
    }
    return;
  }

  const freezeMult = boss.status.freezeTicks > 0 ? 0.72 : 1;
  const shockMult = boss.status.shockTicks > 0 ? 0.55 : 1;
  const speedScale = runMods.enemySpeedMult * freezeMult * shockMult;

  // Charging state: high speed, smashes interior destructible walls (Fenrir/Surtur/Krunked/Skadi)
  if (boss.aiState === 'charge') {
    boss.stateTimer -= 1;
    // Destroy interior destructible walls & cover crates in path
    damageTilesInRadius(state, boss.x + boss.vx * 2, boss.y + boss.vy * 2, boss.radius + 8, 95);

    const res = resolveCircleVsTilemap(
      state.map,
      boss.x,
      boss.y,
      boss.vx * freezeMult,
      boss.vy * freezeMult,
      boss.radius,
      false,
    );
    boss.x = res.x;
    boss.y = res.y;

    if (res.hitX || res.hitY || boss.stateTimer <= 0) {
      boss.vx *= 0.25;
      boss.vy *= 0.25;
      boss.aiState = 'chase';
      boss.stateTimer = p2 ? 28 : 42;
      boss.attackCooldown = p2 ? 40 : 56;
      if (res.hitX || res.hitY) {
        addCameraTrauma(state, 0.35, 0, 1);
      }
    }

    // Contact collision with player during charge
    if (Math.hypot(p.x - boss.x, p.y - boss.y) <= boss.radius + p.radius) {
      applyDamageToPlayer(state, Math.round((p2 ? 32 : 24) * getBossLoopDamageMult(state.loopCount)), boss.x, boss.y, 'none', {
        defId: boss.defId,
        bossId: boss.bossId,
        name: p2 ? bossDef.phase2Name : bossDef.phase1Name,
      });
    }
    return;
  }

  // Telegraph windup state: clear visual warning before unleashing pattern
  if (boss.aiState === 'telegraph') {
    const isKrunked = boss.bossId === 'krunked';
    const windupTotal = isKrunked ? (p2 ? 22 : 30) : (p2 ? 34 : 46);
    const isBlink = isBlinkBossPattern(boss, pattern);
    boss.stateTimer -= 1;
    if (boss.bossTelegraph) {
      boss.bossTelegraph.x = boss.x;
      boss.bossTelegraph.y = boss.y;
      boss.bossTelegraph.progress = Math.max(0, Math.min(1, 1 - boss.stateTimer / windupTotal));
      if (isBlink) {
        // Keep blink landing zone strictly telegraphed: only allow re-marking during early windup
        // (progress < 0.55) so the new mark still receives generous telegraph time; once locked in
        // late windup, execution aborts into a brief recovery beat rather than teleporting untelegraphed.
        if (
          boss.bossTelegraph.progress < 0.55 &&
          Math.hypot(p.x - boss.bossTelegraph.targetX, p.y - boss.bossTelegraph.targetY) <
            boss.radius + p.radius + 72
        ) {
          const safeDest = pickSafeBossBlinkPos(
            state,
            boss,
            boss.bossTelegraph.targetX,
            boss.bossTelegraph.targetY,
            3.6,
          );
          boss.bossTelegraph.targetX = safeDest.x;
          boss.bossTelegraph.targetY = safeDest.y;
        }
      } else if (boss.bossTelegraph.progress < 0.55 && boss.bossTelegraph.kind !== 'ring') {
        // Track player slightly during first half of windup for line/cone/circle patterns
        boss.bossTelegraph.targetX = p.x;
        boss.bossTelegraph.targetY = p.y;
      }
    }

    if (boss.stateTimer <= 0) {
      const patternKind = getPatternKind(pattern);
      const executed = executeBossPattern(state, boss, pattern, color);
      boss.bossPatternIndex = (boss.bossPatternIndex + 1) % patterns.length;
      if (!executed) {
        boss.attackCooldown = isKrunked ? 16 : 22;
      } else if (patternKind !== 'charge' || isKrunked) {
        boss.attackCooldown = isKrunked ? (p2 ? 28 : 40) : (p2 ? 46 : 62);
      }
    }
    return;
  }

  // Default chase / reposition state (honors boss.stateTimer as a brief post-attack punish window)
  const inRecovery = boss.stateTimer > 0;
  if (inRecovery) {
    boss.stateTimer -= 1;
  }
  boss.attackCooldown -= 1;
  const recoveryScale = inRecovery ? 0.22 : 1;
  const baseMoveSpeed = (p2 ? 1.8 : 1.4) * speedScale * recoveryScale;
  const desiredDist = boss.bossId === 'fenrir' || boss.bossId === 'surtur' ? 95 : 145;
  const strafeDir = boss.bossPatternIndex % 2 === 0 ? 1 : -1;

  let moveX = 0;
  let moveY = 0;
  if (!p.isInvisible) {
    if (dist > desiredDist + 16) {
      if (hasLineOfSight(state.map, boss.x, boss.y, p.x, p.y)) {
        moveX = (dx / dist) * baseMoveSpeed;
        moveY = (dy / dist) * baseMoveSpeed;
      } else {
        // Route cleanly around destructible pillars and flank moats so corner camping cannot snag the boss
        const ts = state.map.tileSize;
        const field = computeBfsDistanceField(
          state.map,
          worldToTile(p.x, ts),
          worldToTile(p.y, ts),
        );
        const bfsDir = sampleBfsDirection(state.map, field, boss.x, boss.y, boss.radius);
        if (bfsDir) {
          moveX = bfsDir.dx * baseMoveSpeed;
          moveY = bfsDir.dy * baseMoveSpeed;
        } else {
          moveX = (dx / dist) * baseMoveSpeed;
          moveY = (dy / dist) * baseMoveSpeed;
        }
      }
    } else if (dist < desiredDist - 24) {
      const ts = state.map.tileSize;
      const mapW = state.map.width * ts;
      const mapH = state.map.height * ts;
      const nearPerimeter =
        boss.x < ts * 3.5 ||
        boss.x > mapW - ts * 3.5 ||
        boss.y < ts * 3.5 ||
        boss.y > mapH - ts * 3.5;
      if (nearPerimeter) {
        // Pivot into tangential flank-strafing instead of backing flat into the outer bedrock wall
        moveX = (-dy / dist) * baseMoveSpeed * 0.9 * strafeDir;
        moveY = (dx / dist) * baseMoveSpeed * 0.9 * strafeDir;
      } else {
        moveX = -(dx / dist) * baseMoveSpeed * 0.6;
        moveY = -(dy / dist) * baseMoveSpeed * 0.6;
      }
    } else {
      // Strafe menacingly
      moveX = (-dy / dist) * baseMoveSpeed * 0.75 * strafeDir;
      moveY = (dx / dist) * baseMoveSpeed * 0.75 * strafeDir;
    }
  }

  boss.vx = boss.vx * 0.75 + moveX * 0.25;
  boss.vy = boss.vy * 0.75 + moveY * 0.25;
  const res = resolveCircleVsTilemap(state.map, boss.x, boss.y, boss.vx, boss.vy, boss.radius, false);
  boss.x = res.x;
  boss.y = res.y;
  boss.vx = res.vx;
  boss.vy = res.vy;

  // Contact damage
  if (Math.hypot(p.x - boss.x, p.y - boss.y) <= boss.radius + p.radius) {
    applyDamageToPlayer(state, Math.round((p2 ? 28 : 20) * getBossLoopDamageMult(state.loopCount)), boss.x, boss.y, 'none', {
      defId: boss.defId,
      bossId: boss.bossId,
      name: p2 ? bossDef.phase2Name : bossDef.phase1Name,
    });
  }

  // Begin telegraphed attack pattern
  if (boss.attackCooldown <= 0 && !p.isInvisible) {
    const isKrunked = boss.bossId === 'krunked';
    const kind = getPatternKind(pattern);
    const windupTotal = isKrunked ? (p2 ? 22 : 30) : (p2 ? 34 : 46);
    const kSlot = boss.bossPatternIndex % 3;
    const isBlink = isBlinkBossPattern(boss, pattern);

    let telegraphKind: 'line' | 'circle' | 'cone' | 'ring';
    let targetX = p.x;
    let targetY = p.y;
    let radius: number;

    if (isBlink) {
      const dest = computePlannedBossBlinkDest(state, boss, boss.aimAngle);
      targetX = dest.x;
      targetY = dest.y;
      telegraphKind = isKrunked ? 'line' : 'circle';
      radius = isKrunked ? 140 : boss.radius + 18;
    } else {
      telegraphKind = isKrunked
        ? kSlot === 1
          ? 'line'
          : kSlot === 2
            ? 'circle'
            : 'ring'
        : kind === 'charge' || kind === 'beam'
          ? 'line'
          : kind === 'cone'
            ? 'cone'
            : kind === 'ring'
              ? 'ring'
              : 'circle';
      radius = telegraphKind === 'ring' ? 105 : telegraphKind === 'circle' ? (p2 ? 68 : 54) : 140;
    }

    boss.aiState = 'telegraph';
    boss.stateTimer = windupTotal;
    boss.bossTelegraph = {
      kind: telegraphKind,
      x: boss.x,
      y: boss.y,
      targetX,
      targetY,
      radius,
      progress: 0,
      color,
    };
  }
}
