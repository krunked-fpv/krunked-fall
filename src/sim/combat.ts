// ============================================================================
// KRUNKEDFALL — Combat Physics, Swept Projectiles, Statuses, Gore & Loot
// ============================================================================
// Handles swept projectile stepping, all 6 elemental status effects, crits,
// overkill sprite-split detection, micro-hitstop, XP/leveling, and drops.

import {
  TileKind,
  type ActiveWeaponBeam,
  type AmmoType,
  type BossId,
  type ElementType,
  type EnemyAffix,
  type EnemyDef,
  type EnemyGroundHazard,
  type EnemyState,
  type InputFrame,
  type KillTierBreakdown,
  type PickupState,
  type ProjectileState,
  type SimState,
  type StatusEffects,
  type WeaponGroundHazard,
  type WeaponLightningArc,
  type WeaponWarpFlash,
} from '../contracts/index.js';
import {
  ENEMY_BY_ID,
  MOD_BY_ID,
  MODS,
  WEAPONS,
  getEnemyDef,
  getLokiComment,
  getModDef,
  getOverworldNode,
  getWeaponDef,
  type LokiCommentTrigger,
} from '../data/index.js';
import {
  hasLineOfSight,
  resolveCircleVsTilemap,
  sweepProjectileVsTilemap,
  sweepSegmentVsCircle,
} from './collision.js';
import {
  computeEffectiveWeaponStats,
  computeRunModifiers,
  getSkillEffectValue,
  getWeaponModLimit,
  recordShieldDamage,
  syncPlayerDerivedStats,
} from './modGraph.js';
import { chance, nextFloat, nextInt, nextRange, pick } from './rng.js';
import {
  EMP_BARREL_RADIUS,
  EXPLOSIVE_BARREL_DAMAGE,
  EXPLOSIVE_BARREL_MAX_SELF_DAMAGE,
  EXPLOSIVE_BARREL_RADIUS,
  damageTile,
  damageTilesInRadius,
  findNearestWalkablePos,
  setBarrelDetonationHandler,
  setEmpBarrelDetonationHandler,
  setSecretWallRevealHandler,
} from './tilemap.js';
import { damageBossIcePillar, onBossDefeated, transitionBossToPhase2 } from './bosses.js';

export const MAX_PROJECTILES = 300;
export const MAX_PLAYER_RANGED_PROJECTILES = 210;
export const MAX_ENEMIES = 64;
export const MAX_PICKUPS = 96;
export const MAX_WEAPON_HAZARDS = 32;
export const MAX_ENEMY_HAZARDS = 28;
export const MAX_WEAPON_BEAMS = 24;
export const MAX_WEAPON_ARCS = 36;
export const MAX_WEAPON_WARPS = 16;

/**
 * Reserves a bounded slot in `state.projectiles` (strictly `<= MAX_PROJECTILES`)
 * so high-volume player bullet spam never starves enemy/boss/Fimbulwinter shots
 * or critical player melee slashes / emergency gun-butt bashes.
 */
export function reserveProjectileSlot(
  state: SimState,
  priority: 'critical' | 'enemy' | 'player',
  excludeProj?: ProjectileState,
): boolean {
  const projs = state.projectiles;

  const findDeadIdx = (): number => {
    for (let i = 0; i < projs.length; i++) {
      if (projs[i].lifeTicks <= 0 && projs[i] !== excludeProj) return i;
    }
    return -1;
  };

  const evictAt = (idx: number): boolean => {
    if (idx < 0 || idx >= projs.length) return false;
    const [evicted] = projs.splice(idx, 1);
    if (evicted) evicted.lifeTicks = 0;
    return true;
  };

  if (priority === 'critical' || priority === 'enemy') {
    if (projs.length < MAX_PROJECTILES) return true;
    const deadIdx = findDeadIdx();
    if (deadIdx >= 0) return evictAt(deadIdx);
    const evictIdx = projs.findIndex(
      (pr) => pr.owner === 'player' && !pr.isMelee && pr !== excludeProj,
    );
    if (evictIdx >= 0) return evictAt(evictIdx);
    return false;
  }

  // priority === 'player': cap live non-melee player bullets at MAX_PLAYER_RANGED_PROJECTILES
  // (recycling dead slots first, then oldest live player bullet) so >= 90 slots stay open
  // for enemy/boss/frost shots.
  let livePlayerRangedCount = 0;
  let oldestLivePlayerIdx = -1;
  for (let i = 0; i < projs.length; i++) {
    const pr = projs[i];
    if (pr.owner === 'player' && !pr.isMelee && pr.lifeTicks > 0) {
      if (oldestLivePlayerIdx < 0 && pr !== excludeProj) oldestLivePlayerIdx = i;
      livePlayerRangedCount += 1;
    }
  }
  if (livePlayerRangedCount >= MAX_PLAYER_RANGED_PROJECTILES) {
    if (oldestLivePlayerIdx >= 0) {
      return evictAt(oldestLivePlayerIdx);
    }
    return false;
  }
  if (projs.length < MAX_PROJECTILES) {
    return true;
  }
  const deadIdx = findDeadIdx();
  if (deadIdx >= 0) return evictAt(deadIdx);
  if (oldestLivePlayerIdx >= 0) {
    return evictAt(oldestLivePlayerIdx);
  }
  return false;
}
export const FLOOR_INTERACT_RADIUS = 24;
export const MOD_DETACH_HOLD_TICKS = 27; // 0.45s at 60 Hz
export const MELEE_DEFLECT_DAMAGE_MULT = 2.0;
export const MELEE_DEFLECT_STAGGER_TICKS = 18;
export const BOSS_REFLECT_DAMAGE_RESIST = 0.42;
export const BOSS_REFLECT_WINDOW_TICKS = 30;
export const BOSS_REFLECT_WINDOW_HP_CAP_RATIO = 0.045;
export const BOSS_BURST_WINDOW_TICKS = 30;
export const BOSS_BURST_SOFT_RATIO = 0.088;
export const BOSS_BURST_HARD_RATIO = 0.112;
export const TACTICAL_POST_DASH_MULT = 1.28;
export const TACTICAL_FLANK_MULT = 1.25;
const CHAIN_AGGRO_RANGE = 58;

function hasHitEnemy(p: ProjectileState, enemyId: number): boolean {
  return p.hitEnemyIds !== undefined && p.hitEnemyIds.includes(enemyId);
}

function recordHitEnemy(p: ProjectileState, enemyId: number): void {
  if (!p.hitEnemyIds) {
    p.hitEnemyIds = [enemyId];
  } else if (!p.hitEnemyIds.includes(enemyId)) {
    p.hitEnemyIds.push(enemyId);
  }
}

export function createEmptyStatus(): StatusEffects {
  return {
    burnTicks: 0,
    burnTier: 0,
    freezeTicks: 0,
    freezeTier: 0,
    acidTicks: 0,
    acidTier: 0,
    radTicks: 0,
    radTier: 0,
    shockTicks: 0,
    snareTicks: 0,
  };
}

/**
 * Spawns a bounded, deterministic player ground hazard puddle (fire/acid/cryo/rad)
 * without polluting the 300-projectile cap. Merges overlapping puddles of the same
 * kind within 14px to stay compact under sustained flamethrower/acid spray.
 */
export function spawnWeaponHazard(
  state: SimState,
  opts: {
    kind: WeaponGroundHazard['kind'];
    x: number;
    y: number;
    radius: number;
    damage: number;
    lifeTicks: number;
    tickInterval?: number;
    color?: string;
  },
): WeaponGroundHazard {
  if (!state.weaponHazards) {
    state.weaponHazards = [];
  }
  const list = state.weaponHazards;
  const safe = findNearestWalkablePos(state.map, opts.x, opts.y);

  // Merge/refresh nearby puddle of identical element so sustained spray stays bounded
  for (let i = 0; i < list.length; i++) {
    const hz = list[i];
    if (hz.kind === opts.kind && hz.roomNodeId === state.currentNodeId) {
      const d = Math.hypot(hz.x - safe.x, hz.y - safe.y);
      if (d <= 14) {
        hz.lifeTicks = Math.max(hz.lifeTicks, opts.lifeTicks);
        hz.maxLifeTicks = Math.max(hz.maxLifeTicks, opts.lifeTicks);
        hz.radius = Math.min(34, Math.max(hz.radius, opts.radius));
        hz.damage = Math.max(hz.damage, opts.damage);
        return hz;
      }
    }
  }

  if (list.length >= MAX_WEAPON_HAZARDS) {
    list.shift();
  }

  const defaultColor =
    opts.kind === 'fire'
      ? '#ff6d00'
      : opts.kind === 'acid'
        ? '#70e000'
        : opts.kind === 'cryo'
          ? '#72efdd'
          : '#b5e48c';

  const hz: WeaponGroundHazard = {
    id: state.nextEntityId++,
    kind: opts.kind,
    x: safe.x,
    y: safe.y,
    radius: Math.max(10, Math.min(34, opts.radius)),
    damage: Math.max(2, opts.damage),
    lifeTicks: Math.max(15, Math.round(opts.lifeTicks)),
    maxLifeTicks: Math.max(15, Math.round(opts.lifeTicks)),
    tickInterval: Math.max(6, Math.round(opts.tickInterval ?? 14)),
    color: opts.color ?? defaultColor,
    roomNodeId: state.currentNodeId,
  };
  list.push(hz);
  return hz;
}

/**
 * Spawns a bounded, deterministic hostile ground hazard puddle (acid/fire/spore/rad),
 * telegraphed mortar strike ring, or 35-tick volatile elite death nova.
 */
export function spawnEnemyHazard(
  state: SimState,
  opts: {
    kind: EnemyGroundHazard['kind'];
    x: number;
    y: number;
    radius: number;
    damage: number;
    lifeTicks: number;
    warmupTicks?: number;
    tickInterval?: number;
    color?: string;
    sourceDefId?: string;
    sourceBossId?: BossId;
    sourceEnemyId?: number;
    leavesPoolKind?: 'acid' | 'fire' | 'spore' | 'rad';
  },
): EnemyGroundHazard {
  if (!state.enemyHazards) {
    state.enemyHazards = [];
  }
  const list = state.enemyHazards;
  const safe = findNearestWalkablePos(state.map, opts.x, opts.y);
  const isBurst = opts.kind === 'mortar' || opts.kind === 'volatile_nova';

  if (!isBurst) {
    for (let i = 0; i < list.length; i++) {
      const hz = list[i];
      if (hz.kind === opts.kind && hz.roomNodeId === state.currentNodeId) {
        if (Math.hypot(hz.x - safe.x, hz.y - safe.y) <= 14) {
          hz.lifeTicks = Math.max(hz.lifeTicks, opts.lifeTicks);
          hz.maxLifeTicks = Math.max(hz.maxLifeTicks, opts.lifeTicks);
          hz.radius = Math.min(34, Math.max(hz.radius, opts.radius));
          hz.damage = Math.max(hz.damage, opts.damage);
          return hz;
        }
      }
    }
  }

  if (list.length >= MAX_ENEMY_HAZARDS) {
    // Prefer evicting an older puddle before evicting an active mortar/nova telegraph
    const poolIdx = list.findIndex((h) => h.kind !== 'mortar' && h.kind !== 'volatile_nova');
    if (poolIdx >= 0) {
      list.splice(poolIdx, 1);
    } else {
      list.shift();
    }
  }

  const defaultColor =
    opts.kind === 'fire'
      ? '#ff6d00'
      : opts.kind === 'acid'
        ? '#70e000'
        : opts.kind === 'spore'
          ? '#ff5d8f'
          : opts.kind === 'rad'
            ? '#9ef01a'
            : opts.kind === 'mortar'
              ? '#ff9f1c'
              : '#ff4d6d';

  const life = Math.max(12, Math.round(opts.lifeTicks));
  const hz: EnemyGroundHazard = {
    id: state.nextEntityId++,
    kind: opts.kind,
    x: safe.x,
    y: safe.y,
    radius: Math.max(12, Math.min(68, opts.radius)),
    damage: Math.max(3, Math.round(opts.damage)),
    lifeTicks: life,
    maxLifeTicks: life,
    tickInterval: Math.max(10, Math.round(opts.tickInterval ?? 22)),
    warmupTicks: Math.max(0, Math.round(opts.warmupTicks ?? (isBurst ? life - 1 : 16))),
    color: opts.color ?? defaultColor,
    roomNodeId: state.currentNodeId,
    sourceDefId: opts.sourceDefId,
    sourceBossId: opts.sourceBossId,
    sourceEnemyId: opts.sourceEnemyId,
    leavesPoolKind: opts.leavesPoolKind,
  };
  list.push(hz);
  return hz;
}

/**
 * Applies deterministic Loop 1–3 Elite Affixes to a non-boss enemy, initializing
 * rechargeable energy shields for `shielded` elites.
 */
export function applyEnemyAffixes(
  _state: SimState,
  enemy: EnemyState,
  affixes: readonly EnemyAffix[],
): void {
  if (enemy.isBoss || enemy.defId === 'training_dummy') return;
  const unique: EnemyAffix[] = [];
  for (let i = 0; i < affixes.length; i++) {
    const a = affixes[i];
    if (!unique.includes(a)) unique.push(a);
  }
  enemy.affixes = unique;
  enemy.isElite = unique.length > 0;
  if (unique.includes('shielded')) {
    const cap = Math.max(24, Math.round(enemy.maxHp * 0.45));
    enemy.maxShieldHp = cap;
    enemy.shieldHp = cap;
    enemy.shieldRegenDelayTicks = 0;
  }
}

/**
 * Triggers crimson vampiric self-healing when an enemy with the `vampiric` affix
 * deals damage to the player.
 */
export function triggerVampiricHeal(state: SimState, enemyId: number | undefined): void {
  if (enemyId === undefined) return;
  for (let i = 0; i < state.enemies.length; i++) {
    const e = state.enemies[i];
    if (e.id !== enemyId || e.hp <= 0) continue;
    if (!e.affixes || !e.affixes.includes('vampiric')) return;
    if (e.hp >= e.maxHp) return;
    const heal = Math.max(8, Math.round(e.maxHp * 0.12));
    e.hp = Math.min(e.maxHp, e.hp + heal);
    state.events.push({
      type: 'floating_text',
      x: e.x,
      y: e.y - e.radius - 8,
      text: `+${heal}`,
      color: '#ff2a6d',
      scale: 0.95,
    });
    return;
  }
}

/**
 * Steps hostile enemy ground hazards (acid/fire/spore/rad pools, telegraphed mortar
 * rings, and 35-tick volatile elite death novas).
 */
export function stepEnemyHazards(state: SimState): void {
  const list = state.enemyHazards;
  if (!list || list.length === 0) return;

  const p = state.player;
  const snapshot = list.slice();
  const kept: EnemyGroundHazard[] = [];
  const newlySpawned: EnemyGroundHazard[] = [];

  for (let i = 0; i < snapshot.length; i++) {
    const hz = snapshot[i];
    if (hz.roomNodeId !== state.currentNodeId || hz.lifeTicks <= 0) continue;
    hz.lifeTicks -= 1;

    const elem: ElementType =
      hz.kind === 'fire' || hz.kind === 'mortar'
        ? 'burn'
        : hz.kind === 'acid' || hz.kind === 'spore'
          ? 'acid'
          : hz.kind === 'rad'
            ? 'radioactive'
            : 'explosive';

    if (hz.kind === 'mortar' || hz.kind === 'volatile_nova') {
      if (hz.lifeTicks <= 0) {
        if (state.screenMode === 'combat') {
          const prevHp = p.hp;
          const prevShield = p.shield;
          triggerExplosion(state, hz.x, hz.y, hz.radius, hz.damage, elem, 'enemy', false);
          if (p.hp < prevHp || p.shield < prevShield) {
            triggerVampiricHeal(state, hz.sourceEnemyId);
          }
          if (hz.leavesPoolKind) {
            const poolColor =
              hz.leavesPoolKind === 'fire'
                ? '#ff6d00'
                : hz.leavesPoolKind === 'acid'
                  ? '#70e000'
                  : hz.leavesPoolKind === 'spore'
                    ? '#ff5d8f'
                    : '#9ef01a';
            newlySpawned.push({
              id: state.nextEntityId++,
              kind: hz.leavesPoolKind,
              x: hz.x,
              y: hz.y,
              radius: Math.max(15, Math.min(26, Math.round(hz.radius * 0.7))),
              damage: Math.max(5, Math.round(hz.damage * 0.35)),
              lifeTicks: 140,
              maxLifeTicks: 140,
              tickInterval: 22,
              warmupTicks: 12,
              color: poolColor,
              roomNodeId: state.currentNodeId,
              sourceDefId: hz.sourceDefId,
              sourceBossId: hz.sourceBossId,
              sourceEnemyId: hz.sourceEnemyId,
            });
          }
        }
        continue;
      }
      kept.push(hz);
      continue;
    }

    if (hz.lifeTicks <= 0) continue;

    const elapsed = hz.maxLifeTicks - hz.lifeTicks;
    if (
      state.screenMode === 'combat' &&
      !p.isInvisible &&
      elapsed > hz.warmupTicks &&
      hz.lifeTicks > 4 &&
      hz.lifeTicks % hz.tickInterval === 0 &&
      Math.hypot(p.x - hz.x, p.y - hz.y) <= hz.radius + p.radius * 0.55
    ) {
      const killerInfo: DamageKillerInfo = {
        defId: hz.sourceDefId,
        bossId: hz.sourceBossId,
        name: hz.sourceDefId ? getEnemyDef(hz.sourceDefId).name : undefined,
      };
      const dealt = applyDamageToPlayer(state, hz.damage, hz.x, hz.y, elem, killerInfo);
      if (dealt) {
        triggerVampiricHeal(state, hz.sourceEnemyId);
      }
    }
    kept.push(hz);
  }

  for (let i = 0; i < newlySpawned.length; i++) {
    if (kept.length >= MAX_ENEMY_HAZARDS) {
      kept.shift();
    }
    kept.push(newlySpawned[i]);
  }
  state.enemyHazards = kept;
}

/**
 * Records a bounded short-lived weapon beam for renderer core+bloom rendering and
 * emits a matching `beam_fire` SimEvent.
 */
export function recordWeaponBeam(
  state: SimState,
  segments: Array<{ x0: number; y0: number; x1: number; y1: number }>,
  width: number,
  color: string,
  lifeTicks = 6,
  prismatic = false,
): ActiveWeaponBeam {
  if (!state.weaponBeams) {
    state.weaponBeams = [];
  }
  const list = state.weaponBeams;
  if (list.length >= MAX_WEAPON_BEAMS) {
    list.shift();
  }
  const beam: ActiveWeaponBeam = {
    id: state.nextEntityId++,
    segments,
    width,
    color,
    lifeTicks: Math.max(2, lifeTicks),
    maxLifeTicks: Math.max(2, lifeTicks),
    prismatic,
    roomNodeId: state.currentNodeId,
  };
  list.push(beam);
  return beam;
}

/**
 * Records a bounded deterministic lightning arc segment on `state.weaponLightningArcs`
 * so the renderer draws crisp jagged electric bolts smoothly across frames.
 */
export function recordWeaponLightningArc(
  state: SimState,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  color = '#5ce1e6',
  width = 2.2,
  lifeTicks = 8,
): WeaponLightningArc {
  if (!state.weaponLightningArcs) {
    state.weaponLightningArcs = [];
  }
  const list = state.weaponLightningArcs;
  if (list.length >= MAX_WEAPON_ARCS) {
    list.shift();
  }
  const arc: WeaponLightningArc = {
    id: state.nextEntityId++,
    x0,
    y0,
    x1,
    y1,
    width,
    color,
    lifeTicks: Math.max(2, lifeTicks),
    maxLifeTicks: Math.max(2, lifeTicks),
    roomNodeId: state.currentNodeId,
  };
  list.push(arc);
  return arc;
}

/**
 * Records a bounded teleporter warp flash pair on `state.weaponWarpFlashes`.
 */
export function recordWeaponWarpFlash(
  state: SimState,
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
  color = '#c77dff',
  lifeTicks = 12,
): WeaponWarpFlash {
  if (!state.weaponWarpFlashes) {
    state.weaponWarpFlashes = [];
  }
  const list = state.weaponWarpFlashes;
  if (list.length >= MAX_WEAPON_WARPS) {
    list.shift();
  }
  const flash: WeaponWarpFlash = {
    id: state.nextEntityId++,
    fromX,
    fromY,
    toX,
    toY,
    color,
    lifeTicks: Math.max(3, lifeTicks),
    maxLifeTicks: Math.max(3, lifeTicks),
    roomNodeId: state.currentNodeId,
  };
  list.push(flash);
  return flash;
}

/**
 * Deterministically hops chain-lightning arcs across up to `maxJumps` nearby enemies
 * starting from `(originX, originY)` without mutating or aborting the source slash/shot.
 */
export function triggerChainLightningArcs(
  state: SimState,
  originX: number,
  originY: number,
  baseDamage: number,
  maxJumps: number,
  opts: {
    excludeIds?: number[];
    range?: number;
    color?: string;
    lightningTier?: number;
    weaponUniqueId?: number;
    goldDropBonus?: boolean;
    lifestealChance?: number;
    onKillNovaElement?: ElementType;
  } = {},
): number {
  const jumps = Math.max(0, Math.min(8, Math.floor(maxJumps)));
  if (jumps <= 0) return 0;

  const visited = new Set<number>(opts.excludeIds ?? []);
  const maxRangeSq = (opts.range ?? 145) * (opts.range ?? 145);
  const arcColor = opts.color ?? '#5ce1e6';
  let curX = originX;
  let curY = originY;
  let hits = 0;

  for (let hop = 0; hop < jumps; hop++) {
    let nextTarget: EnemyState | null = null;
    let bestDSq = maxRangeSq;
    for (let k = 0; k < state.enemies.length; k++) {
      const cand = state.enemies[k];
      if (cand.hp <= 0 || cand.aiState === 'phase_shift' || cand.aiState === 'burrowed' || visited.has(cand.id)) continue;
      const dSq = (cand.x - curX) * (cand.x - curX) + (cand.y - curY) * (cand.y - curY);
      if (dSq < bestDSq) {
        bestDSq = dSq;
        nextTarget = cand;
      }
    }
    if (!nextTarget) break;

    visited.add(nextTarget.id);
    recordWeaponLightningArc(
      state,
      curX,
      curY,
      nextTarget.x,
      nextTarget.y,
      arcColor,
      hop === 0 ? 2.2 : 1.7,
      8,
    );

    const hopDmg = Math.max(2, baseDamage * Math.pow(0.84, hop + 1));
    const dx = nextTarget.x - curX;
    const dy = nextTarget.y - curY;
    const len = Math.hypot(dx, dy) || 1;
    applyDamageToEnemy(state, nextTarget, hopDmg, {
      element: 'lightning',
      dirX: dx / len,
      dirY: dy / len,
      knockback: 1.4,
      fromProjectile: true,
      lightningTier: Math.max(1, opts.lightningTier ?? 1),
      lifestealChance: opts.lifestealChance,
      goldDropBonus: opts.goldDropBonus,
      weaponUniqueId: opts.weaponUniqueId,
      onKillNovaElement: opts.onKillNovaElement,
    });
    hits += 1;
    curX = nextTarget.x;
    curY = nextTarget.y;
  }

  return hits;
}

/**
 * Spawns deterministic non-recursive radial sub-munition shards/flak/splinters.
 */
export function spawnRadialSubmunitions(
  state: SimState,
  originX: number,
  originY: number,
  count: number,
  opts: {
    damage: number;
    speed: number;
    lifeTicks: number;
    color: string;
    spriteKey?: string;
    scale?: number;
    baseAngle?: number;
    coneRad?: number;
    bouncesLeft?: number;
    pierceLeft?: number;
    explosiveTier?: number;
    burnTier?: number;
    freezeTier?: number;
    acidTier?: number;
    radioactiveTier?: number;
    lightningTier?: number;
    weaponUniqueId?: number;
    selfDamageImmune?: boolean;
    goldDropBonus?: boolean;
    excludeProj?: ProjectileState;
  },
): number {
  const safeCount = Math.max(1, Math.min(10, Math.round(count)));
  let spawned = 0;
  const cone = opts.coneRad ?? Math.PI * 2;
  const startAngle =
    opts.baseAngle !== undefined && cone < Math.PI * 1.99
      ? opts.baseAngle - cone * 0.5
      : opts.baseAngle ?? 0;

  for (let i = 0; i < safeCount; i++) {
    if (!reserveProjectileSlot(state, 'player', opts.excludeProj)) break;
    const ang =
      cone >= Math.PI * 1.99
        ? startAngle + (Math.PI * 2 * i) / safeCount
        : safeCount === 1
          ? opts.baseAngle ?? 0
          : startAngle + (cone * i) / (safeCount - 1);
    const spd = opts.speed;
    const sc = opts.scale ?? 0.65;
    const proj: ProjectileState = {
      id: state.nextEntityId++,
      owner: 'player',
      weaponUniqueId: opts.weaponUniqueId,
      x: originX + Math.cos(ang) * 3,
      y: originY + Math.sin(ang) * 3,
      prevX: originX,
      prevY: originY,
      vx: Math.cos(ang) * spd,
      vy: Math.sin(ang) * spd,
      radius: Math.max(2.2, 3.2 * sc),
      damage: Math.max(2, opts.damage),
      damageType: (opts.explosiveTier ?? 0) > 0 ? 1 : 0,
      speed: spd,
      lifeTicks: opts.lifeTicks,
      maxLifeTicks: opts.lifeTicks,
      scale: sc,
      bouncesLeft: opts.bouncesLeft ?? 0,
      pierceLeft: opts.pierceLeft ?? 0,
      heatseekingRate: 0,
      isMelee: false,
      burnTier: opts.burnTier ?? 0,
      freezeTier: opts.freezeTier ?? 0,
      acidTier: opts.acidTier ?? 0,
      explosiveTier: opts.explosiveTier ?? 0,
      radioactiveTier: opts.radioactiveTier ?? 0,
      lightningTier: opts.lightningTier ?? 0,
      lifestealChance: 0,
      chainJump: false,
      chainJumpCount: 0,
      ethereal: false,
      teleportOwner: false,
      goldDropBonus: Boolean(opts.goldDropBonus),
      ragnarokNova: false,
      selfDamageImmune: opts.selfDamageImmune,
      isSubmunition: true,
      projKind: 'bullet',
      color: opts.color,
      spriteKey: opts.spriteKey ?? 'proj_bullet',
    };
    state.projectiles.push(proj);
    spawned += 1;
  }
  return spawned;
}

/**
 * Fires a deterministic hitscan/tick raycast beam that reflects cleanly off walls
 * when `bounces > 0`, pierces up to `pierce` enemies, triggers elemental/mod hooks,
 * and records an `ActiveWeaponBeam` + `beam_fire` event.
 */
export function fireHitscanBeam(
  state: SimState,
  opts: {
    x: number;
    y: number;
    angle: number;
    maxRange: number;
    damage: number;
    width: number;
    color: string;
    bounces: number;
    pierce: number;
    ethereal: boolean;
    prismatic?: boolean;
    lifeTicks?: number;
    weaponUniqueId?: number;
    burnTier?: number;
    freezeTier?: number;
    acidTier?: number;
    explosiveTier?: number;
    radioactiveTier?: number;
    lightningTier?: number;
    lifestealChance?: number;
    knockbackMult?: number;
    critChanceBonus?: number;
    critChainCount?: number;
    chainJumpCount?: number;
    splitOnHitCount?: number;
    onKillNovaElement?: ElementType;
    frostPuddleTrail?: boolean;
    goldDropBonus?: boolean;
    ragnarokNova?: boolean;
    selfDamageImmune?: boolean;
  },
): number {
  const segments: Array<{ x0: number; y0: number; x1: number; y1: number }> = [];
  const hitEnemyIds = new Set<number>();
  let curX = opts.x;
  let curY = opts.y;
  let dirX = Math.cos(opts.angle);
  let dirY = Math.sin(opts.angle);
  let remainingRange = Math.max(48, opts.maxRange);
  let bouncesLeft = Math.max(0, Math.min(8, Math.floor(opts.bounces)));
  let pierceLeft = Math.max(0, Math.floor(opts.pierce));
  let totalHits = 0;

  for (let seg = 0; seg <= 8 && remainingRange > 4; seg++) {
    const endX = curX + dirX * remainingRange;
    const endY = curY + dirY * remainingRange;
    const wallHit = sweepProjectileVsTilemap(state.map, curX, curY, endX, endY, 0, opts.ethereal);
    let segEndX = wallHit ? wallHit.x : endX;
    let segEndY = wallHit ? wallHit.y : endY;
    let maxEntityT = wallHit ? wallHit.t : 1.0;

    // Skadi's active crystalline ice pillars block hitscan beams (unless ethereal) and take damage
    const pillars = state.bossHazards?.pillars;
    let hitPillar: { pillarIdx: number; t: number; hx: number; hy: number } | null = null;
    if (!opts.ethereal && pillars && pillars.length > 0) {
      for (let pi = 0; pi < pillars.length; pi++) {
        const pl = pillars[pi];
        if (pl.hp <= 0 || pl.warmupTicks > 0) continue;
        const ph = sweepSegmentVsCircle(curX, curY, endX, endY, pl.x, pl.y, Math.max(2, opts.width * 0.5) + pl.radius);
        if (ph && ph.t < maxEntityT) {
          maxEntityT = ph.t;
          segEndX = ph.x;
          segEndY = ph.y;
          hitPillar = { pillarIdx: pi, t: ph.t, hx: ph.x, hy: ph.y };
        }
      }
    }

    // Collect intersected enemies in strict parametric order along this ray segment
    const hits: Array<{ enemy: EnemyState; t: number; hx: number; hy: number }> = [];
    for (let j = 0; j < state.enemies.length; j++) {
      const e = state.enemies[j];
      if (e.hp <= 0 || e.aiState === 'phase_shift' || e.aiState === 'burrowed' || hitEnemyIds.has(e.id)) continue;
      const hit = sweepSegmentVsCircle(
        curX,
        curY,
        endX,
        endY,
        e.x,
        e.y,
        Math.max(3, opts.width * 0.65) + e.radius,
      );
      if (hit && hit.t <= maxEntityT + 1e-6) {
        hits.push({ enemy: e, t: hit.t, hx: hit.x, hy: hit.y });
      }
    }
    if (hits.length > 1) {
      hits.sort((a, b) => a.t - b.t);
    }

    let stoppedByEnemy = false;
    let stopX = segEndX;
    let stopY = segEndY;

    for (let hIdx = 0; hIdx < hits.length; hIdx++) {
      const h = hits[hIdx];
      hitEnemyIds.add(h.enemy.id);
      totalHits += 1;

      state.events.push({
        type: 'projectile_hit',
        x: h.hx,
        y: h.hy,
        normalX: -dirX,
        normalY: -dirY,
        color: opts.color,
        isWall: false,
      });

      applyDamageToEnemy(state, h.enemy, opts.damage, {
        element: opts.lightningTier ? 'lightning' : opts.burnTier ? 'burn' : opts.freezeTier ? 'freeze' : opts.acidTier ? 'acid' : 'none',
        dirX,
        dirY,
        knockback: 1.4 * (opts.knockbackMult ?? 1),
        fromProjectile: true,
        lifestealChance: opts.lifestealChance,
        critChanceBonus: opts.critChanceBonus,
        critChainCount: opts.critChainCount,
        burnTier: opts.burnTier,
        freezeTier: opts.freezeTier,
        acidTier: opts.acidTier,
        radioactiveTier: opts.radioactiveTier,
        lightningTier: opts.lightningTier,
        goldDropBonus: opts.goldDropBonus,
        weaponUniqueId: opts.weaponUniqueId,
        onKillNovaElement: opts.onKillNovaElement,
        piercesShield: true,
      });

      if ((opts.explosiveTier ?? 0) > 0 || opts.ragnarokNova) {
        triggerExplosion(
          state,
          h.hx,
          h.hy,
          opts.ragnarokNova ? 64 : 32 + (opts.explosiveTier ?? 0) * 10,
          opts.damage * (opts.ragnarokNova ? 1.1 : 0.65),
          opts.ragnarokNova ? 'burn' : 'explosive',
          'player',
          Boolean(opts.selfDamageImmune),
        );
      }

      if ((opts.chainJumpCount ?? 0) > 0) {
        triggerChainLightningArcs(state, h.hx, h.hy, opts.damage, opts.chainJumpCount!, {
          excludeIds: [h.enemy.id],
          color: opts.color,
          lightningTier: Math.max(1, opts.lightningTier ?? 1),
          weaponUniqueId: opts.weaponUniqueId,
          goldDropBonus: opts.goldDropBonus,
          lifestealChance: opts.lifestealChance,
          onKillNovaElement: opts.onKillNovaElement,
        });
      }

      if ((opts.splitOnHitCount ?? 0) > 0) {
        spawnRadialSubmunitions(state, h.hx, h.hy, opts.splitOnHitCount!, {
          damage: opts.damage * 0.48,
          speed: 10,
          lifeTicks: 24,
          color: opts.color,
          spriteKey: 'proj_energy',
          weaponUniqueId: opts.weaponUniqueId,
          selfDamageImmune: opts.selfDamageImmune,
        });
      }

      if (opts.frostPuddleTrail) {
        spawnWeaponHazard(state, {
          kind: 'cryo',
          x: h.hx,
          y: h.hy,
          radius: 18,
          damage: Math.max(3, opts.damage * 0.25),
          lifeTicks: 110,
        });
      }

      if (pierceLeft > 0) {
        pierceLeft -= 1;
      } else {
        stoppedByEnemy = true;
        stopX = h.hx;
        stopY = h.hy;
        break;
      }
    }

    segments.push({ x0: curX, y0: curY, x1: stopX, y1: stopY });

    if (!stoppedByEnemy && hitPillar && pillars && pillars[hitPillar.pillarIdx]) {
      const pl = pillars[hitPillar.pillarIdx];
      damageBossIcePillar(state, pl, Math.max(8, opts.damage));
      state.events.push({
        type: 'projectile_hit',
        x: hitPillar.hx,
        y: hitPillar.hy,
        normalX: -dirX,
        normalY: -dirY,
        color: '#90e0ef',
        isWall: true,
      });
      break;
    }

    if (stoppedByEnemy || !wallHit) {
      break;
    }

    // Wall impact & bounce reflection!
    state.events.push({
      type: 'projectile_hit',
      x: wallHit.x,
      y: wallHit.y,
      normalX: wallHit.normalX,
      normalY: wallHit.normalY,
      color: opts.color,
      isWall: true,
    });
    damageTile(state, wallHit.tileX, wallHit.tileY, Math.max(8, opts.damage * 0.7));

    if ((opts.explosiveTier ?? 0) > 0 || opts.ragnarokNova) {
      triggerExplosion(
        state,
        wallHit.x,
        wallHit.y,
        opts.ragnarokNova ? 58 : 30 + (opts.explosiveTier ?? 0) * 10,
        opts.damage * 0.7,
        opts.ragnarokNova ? 'burn' : 'explosive',
        'player',
        Boolean(opts.selfDamageImmune),
      );
    }

    if (bouncesLeft <= 0) break;
    bouncesLeft -= 1;
    const traveled = Math.hypot(wallHit.x - curX, wallHit.y - curY);
    remainingRange -= traveled;
    const dot = dirX * wallHit.normalX + dirY * wallHit.normalY;
    dirX = dirX - 2 * dot * wallHit.normalX;
    dirY = dirY - 2 * dot * wallHit.normalY;
    const dLen = Math.hypot(dirX, dirY) || 1;
    dirX /= dLen;
    dirY /= dLen;
    curX = wallHit.x + wallHit.normalX * 1.5;
    curY = wallHit.y + wallHit.normalY * 1.5;
  }

  recordWeaponBeam(state, segments, opts.width, opts.color, opts.lifeTicks ?? 6, Boolean(opts.prismatic));
  pruneDeadEnemies(state);
  return totalHits;
}

/**
 * Fires an instant Galvanizer / Storm Hammer forward chain-lightning zap that snaps
 * onto the nearest target inside a forward cone (or crackles to wall/range) and hops
 * across nearby foes with jagged cyan-white electric arc VFX.
 */
export function fireChainLightningZap(
  state: SimState,
  opts: {
    x: number;
    y: number;
    angle: number;
    range: number;
    damage: number;
    chainJumps: number;
    lightningTier: number;
    color?: string;
    ethereal?: boolean;
    weaponUniqueId?: number;
    critChanceBonus?: number;
    critChainCount?: number;
    lifestealChance?: number;
    goldDropBonus?: boolean;
    onKillNovaElement?: ElementType;
    burnTier?: number;
    freezeTier?: number;
    acidTier?: number;
    radioactiveTier?: number;
    explosiveTier?: number;
    selfDamageImmune?: boolean;
  },
): number {
  const color = opts.color ?? '#5ce1e6';
  const maxRange = Math.max(80, opts.range);
  const cosA = Math.cos(opts.angle);
  const sinA = Math.sin(opts.angle);

  // Pick nearest enemy inside generous forward arc (~±32°) with clear LOS
  let firstTarget: EnemyState | null = null;
  let bestScore = Infinity;
  for (let i = 0; i < state.enemies.length; i++) {
    const e = state.enemies[i];
    if (e.hp <= 0 || e.aiState === 'phase_shift' || e.aiState === 'burrowed') continue;
    const dx = e.x - opts.x;
    const dy = e.y - opts.y;
    const dist = Math.hypot(dx, dy);
    if (dist > maxRange + e.radius) continue;
    const ang = Math.atan2(dy, dx);
    const angDiff = Math.abs(normalizeAngleDiff(ang, opts.angle));
    if (angDiff > 0.56) continue;
    if (!opts.ethereal && !hasLineOfSight(state.map, opts.x, opts.y, e.x, e.y)) continue;
    const score = dist + angDiff * 70;
    if (score < bestScore) {
      bestScore = score;
      firstTarget = e;
    }
  }

  if (!firstTarget) {
    // Crackle forward into empty space or wall so firing always feels visceral & electric
    const endX = opts.x + cosA * maxRange;
    const endY = opts.y + sinA * maxRange;
    const wallHit = sweepProjectileVsTilemap(state.map, opts.x, opts.y, endX, endY, 0, Boolean(opts.ethereal));
    const tx = wallHit ? wallHit.x : endX;
    const ty = wallHit ? wallHit.y : endY;
    recordWeaponLightningArc(state, opts.x, opts.y, tx, ty, color, 2.5, 8);
    if (wallHit) {
      damageTile(state, wallHit.tileX, wallHit.tileY, Math.max(8, opts.damage * 0.6));
      state.events.push({
        type: 'projectile_hit',
        x: tx,
        y: ty,
        normalX: wallHit.normalX,
        normalY: wallHit.normalY,
        color,
        isWall: true,
      });
    }
    return 0;
  }

  recordWeaponLightningArc(state, opts.x, opts.y, firstTarget.x, firstTarget.y, color, 2.8, 9);

  const dx = firstTarget.x - opts.x;
  const dy = firstTarget.y - opts.y;
  const len = Math.hypot(dx, dy) || 1;
  applyDamageToEnemy(state, firstTarget, opts.damage, {
    element: 'lightning',
    dirX: dx / len,
    dirY: dy / len,
    knockback: 2.0,
    fromProjectile: true,
    lightningTier: Math.max(1, opts.lightningTier),
    burnTier: opts.burnTier,
    freezeTier: opts.freezeTier,
    acidTier: opts.acidTier,
    radioactiveTier: opts.radioactiveTier,
    critChanceBonus: opts.critChanceBonus,
    critChainCount: opts.critChainCount,
    lifestealChance: opts.lifestealChance,
    goldDropBonus: opts.goldDropBonus,
    weaponUniqueId: opts.weaponUniqueId,
    onKillNovaElement: opts.onKillNovaElement,
  });

  if ((opts.explosiveTier ?? 0) > 0) {
    triggerExplosion(
      state,
      firstTarget.x,
      firstTarget.y,
      30 + opts.explosiveTier! * 10,
      opts.damage * 0.65,
      'lightning',
      'player',
      Boolean(opts.selfDamageImmune),
    );
  }

  const chained = triggerChainLightningArcs(
    state,
    firstTarget.x,
    firstTarget.y,
    opts.damage,
    opts.chainJumps,
    {
      excludeIds: [firstTarget.id],
      range: 145,
      color,
      lightningTier: Math.max(1, opts.lightningTier),
      weaponUniqueId: opts.weaponUniqueId,
      goldDropBonus: opts.goldDropBonus,
      lifestealChance: opts.lifestealChance,
      onKillNovaElement: opts.onKillNovaElement,
    },
  );
  pruneDeadEnemies(state);
  return 1 + chained;
}

export function addCameraTrauma(
  state: SimState,
  amount: number,
  dirX = 0,
  dirY = 0,
): void {
  if (amount <= 0) return;
  const clamped = Math.min(1, state.camera.shakeTrauma + amount);
  state.camera.shakeTrauma = clamped;
  const len = Math.hypot(dirX, dirY);
  if (len > 1e-4) {
    state.camera.shakeDirX = dirX / len;
    state.camera.shakeDirY = dirY / len;
  }
  state.events.push({
    type: 'screen_shake',
    trauma: Math.min(1, amount),
    dirX: len > 1e-4 ? dirX / len : 0,
    dirY: len > 1e-4 ? dirY / len : 0,
  });
}

export function triggerHitstop(state: SimState, ticks: number): void {
  const clamped = Math.max(1, Math.min(6, Math.round(ticks)));
  if (clamped > state.hitstopTicks) {
    state.hitstopTicks = clamped;
    state.events.push({ type: 'hitstop', ticks: clamped });
  }
}

export function emitLokiComment(state: SimState, trigger: LokiCommentTrigger): void {
  const text = getLokiComment(trigger, state.tick + state.rngState);
  state.lokiToast = { text, ticksLeft: 240 };
  state.events.push({ type: 'loki_comment', text });
}

export function markNodeCleared(state: SimState, nodeId: string): void {
  if (!state.clearedNodeIds.includes(nodeId)) {
    state.clearedNodeIds.push(nodeId);
  }
  const node = getOverworldNode(nodeId);
  for (let i = 0; i < node.connections.length; i++) {
    const connId = node.connections[i];
    if (!state.unlockedNodeIds.includes(connId)) {
      state.unlockedNodeIds.push(connId);
    }
  }
}

export function resolveEnemyBloodColor(def: EnemyDef): string {
  if (def.archetype === 'turret' || def.spriteKey === 'enemy_robot') {
    return '#4cc9f0';
  }
  if (def.elementResist === 'acid') return '#70e000';
  if (def.elementResist === 'freeze') return '#90e0ef';
  return '#d90429';
}

export function createEnemyState(
  state: SimState,
  defId: string,
  x: number,
  y: number,
): EnemyState {
  const def = ENEMY_BY_ID.get(defId) ?? getEnemyDef(defId);
  const runMods = computeRunModifiers(state.activeModifiers);
  const loopHpMult = 1 + state.loopCount * 0.55;
  const scaledMaxHp = Math.max(
    1,
    Math.round(def.maxHp * (def.id === 'training_dummy' ? 1 : runMods.enemyHpMult * loopHpMult)),
  );
  const safe = findNearestWalkablePos(state.map, x, y);

  return {
    id: state.nextEntityId++,
    defId: def.id,
    x: safe.x,
    y: safe.y,
    prevX: safe.x,
    prevY: safe.y,
    vx: 0,
    vy: 0,
    radius: def.radius,
    hp: scaledMaxHp,
    maxHp: scaledMaxHp,
    armor: def.archetype === 'giant' ? 2 : def.isBoss ? 1 : 0,
    aimAngle: 0,
    facing: 1,
    aiState: def.isBoss ? 'chase' : 'idle',
    stateTimer: nextInt(state, 18, 48),
    attackCooldown: Math.max(22, Math.round(def.fireCooldownTicks * nextRange(state, 0.45, 0.95))),
    hitFlashTicks: 0,
    staggerTicks: 0,
    recoveryTicks: 0,
    telegraphTotal: 0,
    wanderAngle: nextRange(state, 0, Math.PI * 2),
    status: createEmptyStatus(),
    isBoss: Boolean(def.isBoss),
    bossId: def.bossId,
    bossPhase: def.bossPhase ?? 1,
    bossPatternIndex: 0,
    bossTelegraph: null,
    affixes: [],
    isElite: false,
    isMiniSplit: false,
    frontalShieldArc: def.tacticalRole === 'shield_bearer' ? 1.05 : 0,
    frontalShieldBrokenTicks: 0,
    burrowCooldown: def.tacticalRole === 'burrower' ? nextInt(state, 50, 105) : 0,
    animFrame: 0,
    animTimer: 0,
    tintColor: def.tintColor,
  };
}

export function spawnPickup(
  state: SimState,
  kind: PickupState['kind'],
  x: number,
  y: number,
  opts: {
    value?: number;
    ammoType?: AmmoType;
    weaponUniqueId?: number;
    golden?: boolean;
    mods?: string[];
    modId?: string;
    minWeaponTier?: number;
    vx?: number;
    vy?: number;
    lifeTicks?: number;
    excludeEvictId?: number;
  } = {},
): PickupState | null {
  if (state.pickups.length >= MAX_PICKUPS) {
    // Evict oldest minor pickup (xp/gold/ammo) first so important drops always spawn.
    let evictIdx = state.pickups.findIndex(
      (pk) =>
        pk.id !== opts.excludeEvictId &&
        (pk.kind === 'xp' || pk.kind === 'gold' || pk.kind === 'ammo'),
    );
    // For critical player-initiated drops (mods / swapped weapons), fall back only to
    // opened chests, hp packs, or the oldest plain (unmodded, non-golden) floor weapon.
    // Never evict golden weapons, weapons carrying attached mods, loose mods, or unopened chests.
    if (evictIdx < 0 && (kind === 'mod' || kind === 'weapon')) {
      evictIdx = state.pickups.findIndex(
        (pk) =>
          pk.id !== opts.excludeEvictId &&
          pk.kind.startsWith('chest_') &&
          Boolean(pk.opened),
      );
      if (evictIdx < 0) {
        evictIdx = state.pickups.findIndex(
          (pk) => pk.id !== opts.excludeEvictId && pk.kind === 'hp',
        );
      }
      if (evictIdx < 0) {
        evictIdx = state.pickups.findIndex(
          (pk) =>
            pk.id !== opts.excludeEvictId &&
            pk.kind === 'weapon' &&
            (!pk.mods || pk.mods.length === 0) &&
            !pk.golden,
        );
      }
    }
    if (evictIdx >= 0) {
      state.pickups.splice(evictIdx, 1);
    } else {
      return null;
    }
  }

  const safe = findNearestWalkablePos(state.map, x, y);
  const angle = nextRange(state, 0, Math.PI * 2);
  const burst = kind.startsWith('chest_') ? 0 : nextRange(state, 0.8, 2.2);

  const pickup: PickupState = {
    id: state.nextEntityId++,
    kind,
    x: safe.x,
    y: safe.y,
    prevX: safe.x,
    prevY: safe.y,
    vx: opts.vx ?? Math.cos(angle) * burst,
    vy: opts.vy ?? Math.sin(angle) * burst,
    value: opts.value ?? 10,
    ammoType: opts.ammoType,
    weaponUniqueId: opts.weaponUniqueId,
    golden: opts.golden,
    mods: opts.mods ? [...opts.mods] : undefined,
    modId: opts.modId,
    minWeaponTier: opts.minWeaponTier,
    opened: false,
    lifeTicks:
      opts.lifeTicks ??
      (kind.startsWith('chest_') || kind === 'weapon' || kind === 'mod' ? 36000 : 1800),
  };

  state.pickups.push(pickup);
  return pickup;
}

export function pickRandomWeaponForNode(state: SimState): number {
  const node = getOverworldNode(state.currentNodeId);
  const runMods = computeRunModifiers(state.activeModifiers);
  const connoisseur = getSkillEffectValue(
    state.skillRanks,
    'loot_quality_bonus',
    0,
    state.player.outcastId,
  );
  const qualityShift = runMods.dropQualityBonus + connoisseur + state.loopCount * 0.4;
  const loopTierFloorBoost = Math.min(3, state.loopCount);

  const baseTier = Math.max(1, Math.min(6, Math.ceil((node.difficultyTier || 1) * 0.6)));
  const maxTier = Math.max(baseTier, Math.min(6, Math.round(baseTier + 1 + qualityShift * 2)));
  const minTier = Math.max(
    1,
    Math.min(maxTier, Math.floor(baseTier - 0.5 + qualityShift) + loopTierFloorBoost),
  );

  const pool = WEAPONS.filter(
    (w) => w.weaponTier >= minTier && w.weaponTier <= maxTier,
  );
  let chosen = pool.length > 0 ? pick(state, pool) : pick(state, WEAPONS);

  // Continuous loot quality advantage roll so Connoisseur Rank 1 (+15%) and drop quality
  // bonuses measurably elevate weapon tier distribution across every Act.
  const bonusQuality = runMods.dropQualityBonus + connoisseur;
  if (bonusQuality > 0 && chance(state, Math.min(0.95, bonusQuality * 1.5))) {
    const elevatedMax = Math.min(6, maxTier + 1);
    const elevatedPool = WEAPONS.filter(
      (w) => w.weaponTier >= minTier && w.weaponTier <= elevatedMax,
    );
    if (elevatedPool.length > 0) {
      const candidate = pick(state, elevatedPool);
      if (candidate.weaponTier >= chosen.weaponTier) {
        chosen = candidate;
      }
    }
  }
  return chosen.uniqueId;
}

export function pickRandomModForNode(state: SimState): string {
  const node = getOverworldNode(state.currentNodeId);
  const runMods = computeRunModifiers(state.activeModifiers);
  const connoisseur = getSkillEffectValue(
    state.skillRanks,
    'loot_quality_bonus',
    0,
    state.player.outcastId,
  );
  const bonusQuality = Math.max(0, runMods.dropQualityBonus + connoisseur);

  // Act & Loop weighted tier probabilities (strictly escalating Act 1 -> Act 2 -> Act 3 -> Loop 1+)
  let w1: number;
  let w2: number;
  let w3: number;
  if (state.loopCount >= 2) {
    w1 = 0.0;
    w2 = 0.2;
    w3 = 0.8;
  } else if (state.loopCount === 1) {
    w1 = 0.03;
    w2 = 0.27;
    w3 = 0.7;
  } else if (node.act >= 3) {
    w1 = 0.08;
    w2 = 0.4;
    w3 = 0.52;
  } else if (node.act === 2) {
    w1 = 0.22;
    w2 = 0.52;
    w3 = 0.26;
  } else {
    w1 = 0.5;
    w2 = 0.42;
    w3 = 0.08;
  }

  // Shift tier probability smoothly upward with Connoisseur / Run Modifier drop quality bonuses
  if (bonusQuality > 0) {
    const shiftFromT1 = Math.min(w1, bonusQuality * 0.45);
    const shiftToT3 = Math.min(w2 + shiftFromT1, bonusQuality * 0.38);
    w1 -= shiftFromT1;
    w2 = Math.max(0.05, w2 + shiftFromT1 - shiftToT3);
    w3 += shiftToT3;
  }

  const total = w1 + w2 + w3;
  const roll = nextFloat(state) * total;
  const targetTier: 1 | 2 | 3 = roll < w1 ? 1 : roll < w1 + w2 ? 2 : 3;

  const tierPool = MODS.filter((m) => m.tier === targetTier);
  return (tierPool.length > 0 ? pick(state, tierPool) : pick(state, MODS)).id;
}

export function grantPlayerXp(state: SimState, amount: number): void {
  const p = state.player;
  p.xp += Math.max(0, Math.round(amount));
  while (p.xp >= p.xpToNext) {
    p.xp -= p.xpToNext;
    p.level += 1;
    p.skillPoints += 1;
    p.maxHp += 5;
    p.hp = Math.min(p.maxHp, p.hp + 15);
    p.xpToNext = Math.round(p.xpToNext * 1.28 + 30);

    state.events.push({ type: 'level_up', level: p.level, x: p.x, y: p.y });
    state.events.push({
      type: 'floating_text',
      x: p.x,
      y: p.y - 16,
      text: `LEVEL ${p.level}! +1 SP`,
      color: '#ffd700',
      scale: 1.25,
    });
    emitLokiComment(state, 'level_up');
  }
}

export interface EnemyDamageOpts {
  element?: ElementType;
  dirX?: number;
  dirY?: number;
  knockback?: number;
  isMelee?: boolean;
  isDeflected?: boolean;
  fromProjectile?: boolean;
  fromAbility?: boolean;
  fromEnvironment?: boolean;
  lifestealChance?: number;
  critChanceBonus?: number;
  forceCrit?: boolean;
  critMultOverride?: number;
  preserveStealth?: boolean;
  burnTier?: number;
  freezeTier?: number;
  acidTier?: number;
  radioactiveTier?: number;
  lightningTier?: number;
  goldDropBonus?: boolean;
  weaponUniqueId?: number;
  meleeArmorPierce?: number;
  meleePowerChargeBonus?: number;
  snareTicksOnHit?: number;
  critChainCount?: number;
  onKillNovaElement?: ElementType;
  fromKillNova?: boolean;
  piercesShield?: boolean;
  hasBounced?: boolean;
}

function resolvePrimaryElement(opts: EnemyDamageOpts): ElementType {
  if (opts.element && opts.element !== 'none') return opts.element;
  if ((opts.lightningTier ?? 0) > 0) return 'lightning';
  if ((opts.burnTier ?? 0) > 0) return 'burn';
  if ((opts.freezeTier ?? 0) > 0) return 'freeze';
  if ((opts.acidTier ?? 0) > 0) return 'acid';
  if ((opts.radioactiveTier ?? 0) > 0) return 'radioactive';
  return 'none';
}

export function applyDamageToEnemy(
  state: SimState,
  enemy: EnemyState,
  rawDamage: number,
  opts: EnemyDamageOpts = {},
): number {
  if (enemy.hp <= 0 || rawDamage <= 0) return 0;
  // Invulnerable during boss Phase 1 -> Phase 2 transformation or active burrow submersion
  if (enemy.aiState === 'phase_shift' || enemy.aiState === 'burrowed') return 0;

  const p = state.player;
  const def = getEnemyDef(enemy.defId);
  const element = resolvePrimaryElement(opts);
  const isEnv = Boolean(opts.fromEnvironment);

  let dmg = rawDamage;
  let blockedByFrontShield = false;

  // Directional frontal energy/iron shield-bearer (Shieldmaiden):
  // Deflects/reduces standard front-arc projectiles with metallic spark feedback;
  // counterable by flanking/dashing behind, piercing rails/beams, explosives, or melee guard-shatter.
  if (
    !enemy.isBoss &&
    (enemy.frontalShieldArc ?? 0) > 0 &&
    (enemy.frontalShieldBrokenTicks ?? 0) <= 0
  ) {
    const dirXIn = opts.dirX ?? 0;
    const dirYIn = opts.dirY ?? 0;
    if (dirXIn * dirXIn + dirYIn * dirYIn > 1e-4) {
      const incomingAngle = Math.atan2(-dirYIn, -dirXIn);
      const angDiff = Math.abs(normalizeAngleDiff(incomingAngle, enemy.aimAngle));
      if (angDiff <= (enemy.frontalShieldArc ?? 1.05)) {
        if (opts.isMelee) {
          // Melee strike shatters the frontal guard cleanly!
          enemy.frontalShieldBrokenTicks = 150;
          enemy.staggerTicks = Math.max(enemy.staggerTicks ?? 0, 18);
          state.events.push({
            type: 'projectile_deflected',
            x: enemy.x + Math.cos(enemy.aimAngle) * (enemy.radius + 2),
            y: enemy.y + Math.sin(enemy.aimAngle) * (enemy.radius + 2),
            angle: enemy.aimAngle,
            byMelee: true,
            color: '#7ef9ff',
          });
          state.events.push({
            type: 'floating_text',
            x: enemy.x,
            y: enemy.y - enemy.radius - 12,
            text: 'GUARD BREAK!',
            color: '#7ef9ff',
            scale: 1.05,
          });
        } else if (element === 'explosive') {
          enemy.frontalShieldBrokenTicks = 90;
          state.events.push({
            type: 'floating_text',
            x: enemy.x,
            y: enemy.y - enemy.radius - 10,
            text: 'SHIELD CRACK!',
            color: '#ff9f1c',
            scale: 0.95,
          });
        } else if (!opts.piercesShield && !opts.fromAbility && opts.fromProjectile) {
          blockedByFrontShield = true;
          dmg *= 0.14;
          const sx = enemy.x + Math.cos(enemy.aimAngle) * (enemy.radius + 3);
          const sy = enemy.y + Math.sin(enemy.aimAngle) * (enemy.radius + 3);
          state.events.push({
            type: 'projectile_deflected',
            x: sx,
            y: sy,
            angle: enemy.aimAngle,
            byMelee: false,
            color: '#a8dadc',
          });
          state.events.push({
            type: 'floating_text',
            x: sx,
            y: sy - 8,
            text: 'BLOCKED',
            color: '#a8dadc',
            scale: 0.85,
          });
        }
      }
    }
  }

  // Elemental resistance check
  if (element !== 'none' && def.elementResist === element) {
    dmg *= 0.6;
  }

  // Acid armor shred: increases incoming damage by 25% and ignores armor;
  // melee armor-pierce mods also shred enemy armor cleanly. Healer/totem aura adds +2 armor.
  const buffArmor = (enemy.buffedTicks ?? 0) > 0 ? 2 : 0;
  const piercedArmor = Math.max(0, enemy.armor + buffArmor - (opts.meleeArmorPierce ?? 0));
  const effectiveArmor = enemy.status.acidTicks > 0 ? 0 : piercedArmor;
  if (enemy.status.acidTicks > 0) {
    dmg *= 1.25;
  }

  // Boss reflection resistance & rolling 0.5s salvo diminishing returns so point-blank
  // melee reflection / Horn Shield volleys stay rewarding without sub-4s boss phase melts.
  const isBossReflected = Boolean(enemy.isBoss && opts.isDeflected);
  if (isBossReflected) {
    dmg *= BOSS_REFLECT_DAMAGE_RESIST;
  }

  // Britta Metal Berserk damage amplification (skip on boss-reflected orbs or pure biome traps)
  if (!isEnv && p.outcastId === 'britta' && p.powerActiveTicks > 0 && !isBossReflected) {
    const berserkMult = getSkillEffectValue(
      state.skillRanks,
      'berserk_damage_mult',
      1.25,
      p.outcastId,
    );
    dmg *= berserkMult;
  }

  // Outcast Innate Passives (combat damage hooks; never triggered by neutral biome floor traps):
  // - Trulls (Pack Hunter): +6% damage per living enemy within 140px (up to 5 foes)
  if (!isEnv && p.outcastId === 'trulls' && !isBossReflected) {
    let nearbyFoes = 0;
    for (let ti = 0; ti < state.enemies.length; ti++) {
      const te = state.enemies[ti];
      if (te.hp > 0 && Math.hypot(te.x - p.x, te.y - p.y) <= 140) {
        nearbyFoes += 1;
        if (nearbyFoes >= 5) break;
      }
    }
    if (nearbyFoes > 0) {
      dmg *= 1 + nearbyFoes * 0.06;
    }
  }
  // - Stellan (Kinetic Ricochet): bounced projectiles deal +22% kinetic bonus damage
  if (!isEnv && p.outcastId === 'stellan' && opts.hasBounced && !isBossReflected) {
    dmg *= 1.22;
  }
  // - Hilda (Sylvan Resonance): active companions amplify Hilda's elemental/status hits by +12% each
  if (!isEnv && p.outcastId === 'hilda' && element !== 'none' && !isBossReflected && state.companions.length > 0) {
    dmg *= 1 + Math.min(4, state.companions.length) * 0.12;
  }

  // Crit calculation (base 5% + Crit King + Memory Archive + Gustaf Ambush Predator + Shadow Execution)
  let isCrit = !isEnv && Boolean(opts.forceCrit);
  let critMult = opts.critMultOverride ?? 1.75;
  const fragmentCritBonus = Math.min(0.06, (state.unlockedMemoryFragments?.length ?? 0) * 0.01);

  if (
    !isEnv &&
    !isBossReflected &&
    p.outcastId === 'gustaf' &&
    p.powerActiveTicks > 0 &&
    p.isInvisible &&
    !opts.preserveStealth &&
    (opts.fromProjectile || opts.isMelee)
  ) {
    isCrit = true;
    const shadowSkill = getSkillEffectValue(
      state.skillRanks,
      'shadow_strike_mult',
      1,
      p.outcastId,
    );
    critMult = Math.max(4.0, 4.0 * (shadowSkill > 1 ? shadowSkill * 0.55 : 1));
    p.isInvisible = false; // Direct Shadow Execution weapon strike breaks stealth on huge crit
  } else if (
    !isEnv &&
    !isBossReflected &&
    p.outcastId === 'gustaf' &&
    (opts.fromProjectile || opts.isMelee) &&
    enemy.defId !== 'training_dummy' &&
    (enemy.aiState === 'idle' || enemy.hp >= enemy.maxHp - 0.5)
  ) {
    // Gustaf Innate Passive (Ambush Predator): first strike on unalerted/full-HP foe is a guaranteed ambush crit
    isCrit = true;
    critMult = Math.max(critMult, 1.45);
  } else if (!isEnv && !isCrit && !isBossReflected) {
    const baseCrit =
      0.05 +
      fragmentCritBonus +
      (p.shopCritBonus ?? 0) +
      (opts.critChanceBonus ?? getSkillEffectValue(state.skillRanks, 'crit_chance_add', 0, p.outcastId));
    if (chance(state, baseCrit)) {
      isCrit = true;
    }
  }

  if (isCrit) {
    dmg *= critMult;
  }

  // Freeze shatter bonus (+30% on crits, explosives, or melee hits)
  if (
    enemy.status.freezeTicks > 0 &&
    (isCrit || element === 'explosive' || (!isEnv && opts.isMelee))
  ) {
    dmg *= 1.3;
  }

  // Reward tactical follow-ups: post-dash ambush shots (1.28x) and flank/back hits (1.25x)
  let tacticalTag: 'dash' | 'flank' | null = null;
  if (!isEnv && !opts.isDeflected && (opts.fromProjectile || opts.isMelee) && enemy.defId !== 'training_dummy') {
    const dirXIn = opts.dirX ?? 0;
    const dirYIn = opts.dirY ?? 0;
    const hasDir = dirXIn * dirXIn + dirYIn * dirYIn > 0.01;
    if ((p.postDashBonusTicks ?? 0) > 0) {
      dmg *= TACTICAL_POST_DASH_MULT;
      tacticalTag = 'dash';
      // Keep a tiny 4-tick grace tail so simultaneous multi-pellet shotgun dashes all benefit
      if ((p.postDashBonusTicks ?? 0) > 4) {
        p.postDashBonusTicks = 4;
      }
    } else if (hasDir && enemy.aiState !== 'idle') {
      const flankDot = dirXIn * Math.cos(enemy.aimAngle) + dirYIn * Math.sin(enemy.aimAngle);
      if (flankDot > 0.45) {
        dmg *= TACTICAL_FLANK_MULT;
        tacticalTag = 'flank';
      }
    }
  }

  let finalDamage = Math.max(1, Math.round(dmg - effectiveArmor));
  const isCombatHit = Boolean(
    opts.fromProjectile ||
      opts.isMelee ||
      opts.fromAbility ||
      opts.weaponUniqueId !== undefined ||
      (opts.element !== undefined && opts.element !== 'none'),
  );
  if (isBossReflected) {
    if (
      enemy.bossReflectWindowTick === undefined ||
      state.tick - enemy.bossReflectWindowTick >= BOSS_REFLECT_WINDOW_TICKS
    ) {
      enemy.bossReflectWindowTick = state.tick;
      enemy.bossReflectDamageInWindow = 0;
    }
    const windowCap = Math.max(24, Math.round(enemy.maxHp * BOSS_REFLECT_WINDOW_HP_CAP_RATIO));
    const used = enemy.bossReflectDamageInWindow ?? 0;
    const diminish = 1 / (1 + (used / Math.max(1, windowCap)) * 2.5);
    const perHitCap = Math.max(10, Math.round(enemy.maxHp * 0.022));
    const remaining = Math.max(0, windowCap - used);
    const scaled = Math.min(perHitCap, Math.max(2, Math.round(finalDamage * diminish)));
    finalDamage = remaining > 0 ? Math.min(scaled, remaining) : 2;
    enemy.bossReflectDamageInWindow = used + finalDamage;

    // Also account reflected boss damage in the shared 0.5s boss burst budget so hybrid
    // reflect + hyper-modded weapon salvos cannot stack past the adaptive armor ceiling.
    if (
      enemy.bossBurstWindowTick === undefined ||
      state.tick - enemy.bossBurstWindowTick >= BOSS_BURST_WINDOW_TICKS
    ) {
      enemy.bossBurstWindowTick = state.tick;
      enemy.bossBurstDamageInWindow = 0;
    }
    enemy.bossBurstDamageInWindow = (enemy.bossBurstDamageInWindow ?? 0) + finalDamage;
  } else if (enemy.isBoss && isCombatHit) {
    // Rolling 0.5s boss adaptive burst-damage armor: normal builds stay 100% untouched below
    // BOSS_BURST_SOFT_RATIO (8% maxHp / 0.5s), while extreme stacked-mod/Golden/Ultimate
    // burst outliers smoothly damp toward BOSS_BURST_HARD_RATIO (10.5% maxHp / 0.5s) so no
    // weapon+mod combination melts a boss phase in 1-2s without playing its mechanics.
    if (
      enemy.bossBurstWindowTick === undefined ||
      state.tick - enemy.bossBurstWindowTick >= BOSS_BURST_WINDOW_TICKS
    ) {
      enemy.bossBurstWindowTick = state.tick;
      enemy.bossBurstDamageInWindow = 0;
    }
    const softCap = Math.max(48, Math.round(enemy.maxHp * BOSS_BURST_SOFT_RATIO));
    const hardCap = Math.max(softCap + 16, Math.round(enemy.maxHp * BOSS_BURST_HARD_RATIO));
    const used = enemy.bossBurstDamageInWindow ?? 0;
    if (used + finalDamage > softCap) {
      const remainingHard = Math.max(0, hardCap - used);
      if (remainingHard <= 0) {
        if (state.tick % 4 === 0 && enemy.bossBurstChipTick !== state.tick) {
          finalDamage = 1;
          enemy.bossBurstChipTick = state.tick;
        } else {
          finalDamage = 0;
        }
      } else {
        const freePortion = Math.max(0, softCap - used);
        const overflow = finalDamage - freePortion;
        const bandWidth = Math.max(1, hardCap - softCap);
        const overUsed = Math.max(0, used - softCap);
        const diminish = 1 / (1 + ((overUsed + overflow * 0.35) / bandWidth) * 2.2);
        const dampedOverflow = Math.round(overflow * diminish);
        finalDamage = Math.min(remainingHard, Math.max(1, freePortion + dampedOverflow));
      }
    }
    enemy.bossBurstDamageInWindow = used + finalDamage;
  }

  if (finalDamage <= 0) {
    enemy.hitFlashTicks = Math.max(enemy.hitFlashTicks, 2);
    state.combatQuietTicks = 0;
    if (opts.fromProjectile) {
      p.shotsHit += 1;
    }
    if ((opts.burnTier ?? 0) > 0 && def.elementResist !== 'burn') {
      enemy.status.burnTicks = Math.max(enemy.status.burnTicks, 180);
      enemy.status.burnTier = Math.max(enemy.status.burnTier, opts.burnTier!);
    }
    if ((opts.freezeTier ?? 0) > 0 && def.elementResist !== 'freeze') {
      enemy.status.freezeTicks = Math.max(enemy.status.freezeTicks, 150);
      enemy.status.freezeTier = Math.max(enemy.status.freezeTier, opts.freezeTier!);
    }
    if ((opts.acidTier ?? 0) > 0 && def.elementResist !== 'acid') {
      enemy.status.acidTicks = Math.max(enemy.status.acidTicks, 210);
      enemy.status.acidTier = Math.max(enemy.status.acidTier, opts.acidTier!);
    }
    if ((opts.radioactiveTier ?? 0) > 0 && def.elementResist !== 'radioactive') {
      enemy.status.radTicks = Math.max(enemy.status.radTicks, 210);
      enemy.status.radTier = Math.max(enemy.status.radTier, opts.radioactiveTier!);
    }
    if ((opts.lightningTier ?? 0) > 0 && def.elementResist !== 'lightning') {
      enemy.status.shockTicks = Math.max(enemy.status.shockTicks, 45 + opts.lightningTier! * 20);
    }
    return 0;
  }
  const prevHitFlash = enemy.hitFlashTicks;

  // Rechargeable outer energy shield shell (`shielded` Loop 1–3 Elite Affix)
  if ((enemy.shieldHp ?? 0) > 0) {
    enemy.shieldRegenDelayTicks = 180;
    const absorbed = Math.min(enemy.shieldHp!, finalDamage);
    enemy.shieldHp = Math.max(0, enemy.shieldHp! - absorbed);
    const spill = finalDamage - absorbed;
    if (enemy.shieldHp <= 0) {
      state.events.push({
        type: 'floating_text',
        x: enemy.x,
        y: enemy.y - enemy.radius - 12,
        text: 'SHIELD BREAK!',
        color: '#00f5d4',
        scale: 1.0,
      });
    }
    if (spill <= 0) {
      enemy.hitFlashTicks = 3;
      state.combatQuietTicks = 0;
      if (enemy.aiState === 'idle') {
        enemy.aiState = 'chase';
        enemy.recoveryTicks = 0;
      }
      p.damageDealt += absorbed;
      if (opts.fromProjectile) {
        p.shotsHit += 1;
      }
      state.events.push({
        type: 'enemy_hit',
        enemyId: enemy.id,
        x: enemy.x,
        y: enemy.y,
        damage: absorbed,
        isCrit,
        element,
        dirX: opts.dirX ?? 0,
        dirY: opts.dirY ?? 0,
        bloodColor: '#00f5d4',
      });
      state.events.push({
        type: 'floating_text',
        x: enemy.x + nextRange(state, -4, 4),
        y: enemy.y - enemy.radius - 4,
        text: `${absorbed}`,
        color: '#00f5d4',
        scale: 0.95,
      });
      return absorbed;
    }
    enemy.hp -= spill;
  } else {
    enemy.hp -= finalDamage;
  }
  enemy.hitFlashTicks = blockedByFrontShield ? 2 : 4;
  state.combatQuietTicks = 0;

  // Wake idle targets (including mimics) immediately when damaged, plus very close squadmates
  // with deterministic 0..18 tick stagger offsets so alerted pockets weave readable volleys.
  if (enemy.aiState === 'idle') {
    const chainStaggerSlots = [6, 12, 18, 3, 9, 15];
    let wokeCount = 0;
    enemy.aiState = 'chase';
    enemy.recoveryTicks = 0;
    for (let i = 0; i < state.enemies.length; i++) {
      const ally = state.enemies[i];
      if (ally.id === enemy.id || ally.hp <= 0 || ally.aiState !== 'idle') continue;
      if (getEnemyDef(ally.defId).archetype === 'mimic') continue;
      if (Math.hypot(ally.x - enemy.x, ally.y - enemy.y) <= CHAIN_AGGRO_RANGE) {
        const stagger = chainStaggerSlots[wokeCount % chainStaggerSlots.length];
        wokeCount += 1;
        ally.aiState = 'chase';
        ally.recoveryTicks = 0;
        const minCd = 24 + stagger;
        ally.attackCooldown = ally.attackCooldown < minCd ? minCd : ally.attackCooldown + stagger;
      }
    }
  }

  if (!isEnv) {
    p.damageDealt += finalDamage;
    if (opts.fromProjectile) {
      p.shotsHit += 1;
    }

    // Build Power ultimate charge (keep boss-reflected orbs modest so deflecting a ring cannot loop ultimates)
    if (p.powerActiveTicks <= 0) {
      const chargeMult = isBossReflected ? 0.04 : 0.14;
      const meleeChargeBonus = opts.isMelee ? (opts.meleePowerChargeBonus ?? 0) : 0;
      const chargeGain = Math.max(1, finalDamage * chargeMult) + meleeChargeBonus;
      p.powerCharge = Math.min(p.powerChargeRequired, p.powerCharge + chargeGain);
    }

    // Lifesteal & Britta Invigorating Berserk healing
    if ((opts.lifestealChance ?? 0) > 0 && chance(state, opts.lifestealChance!)) {
      const heal = Math.max(2, Math.round(finalDamage * 0.12));
      p.hp = Math.min(p.maxHp, p.hp + heal);
      state.events.push({
        type: 'floating_text',
        x: p.x,
        y: p.y - 12,
        text: `+${heal}`,
        color: '#52b788',
      });
    }
    if (p.outcastId === 'britta' && p.powerActiveTicks > 0) {
      const healOnHit = getSkillEffectValue(state.skillRanks, 'berserk_heal_on_hit', 0, p.outcastId);
      if (healOnHit > 0 && chance(state, 0.35)) {
        p.hp = Math.min(p.maxHp, p.hp + healOnHit);
      }
    }
  }

  // Apply punchy knockback impulse + brief 1-2 tick hit-stagger on light enemies
  const dirX = opts.dirX ?? 0;
  const dirY = opts.dirY ?? 0;
  const kbForce = opts.knockback ?? 0;
  if (kbForce > 0 && (dirX !== 0 || dirY !== 0)) {
    const kbResist = enemy.isBoss ? 0.08 : def.archetype === 'giant' || def.archetype === 'turret' ? 0.22 : 1.0;
    enemy.vx += dirX * kbForce * kbResist;
    enemy.vy += dirY * kbForce * kbResist;
    const maxKbVel = enemy.isBoss ? 3.5 : 6.5;
    const velMag = Math.hypot(enemy.vx, enemy.vy);
    if (velMag > maxKbVel && enemy.aiState !== 'charge') {
      const s = maxKbVel / velMag;
      enemy.vx *= s;
      enemy.vy *= s;
    }
  }
  const isLightEnemy =
    !enemy.isBoss &&
    def.archetype !== 'giant' &&
    def.archetype !== 'turret' &&
    def.archetype !== 'spawner' &&
    enemy.aiState !== 'charge';
  if (opts.isDeflected && !enemy.isBoss) {
    // Reflected enemy salvos slam foes into a heavy stagger and interrupt telegraphs
    enemy.staggerTicks = Math.max(enemy.staggerTicks ?? 0, MELEE_DEFLECT_STAGGER_TICKS);
    if (enemy.aiState === 'telegraph') {
      enemy.aiState = 'chase';
      enemy.telegraphTotal = 0;
      enemy.bossTelegraph = null;
      enemy.recoveryTicks = Math.max(enemy.recoveryTicks ?? 0, 24);
    }
  } else if (isLightEnemy && (opts.fromProjectile || opts.isMelee)) {
    const baseStagger = opts.isMelee ? 3 : finalDamage >= 6 ? 2 : prevHitFlash <= 1 ? 1 : 0;
    const tacticalBonus = tacticalTag !== null ? 4 : 0;
    const stagger = baseStagger + tacticalBonus;
    if (stagger > 0) {
      enemy.staggerTicks = Math.max(enemy.staggerTicks ?? 0, stagger);
    }
  }

  // Apply elemental status effects (Hilda Sylvan Resonance extends status durations by +25% on player hits)
  const statusDurMult = !isEnv && p.outcastId === 'hilda' ? 1.25 : 1.0;
  if ((opts.burnTier ?? 0) > 0 && def.elementResist !== 'burn') {
    enemy.status.burnTicks = Math.max(enemy.status.burnTicks, Math.round(180 * statusDurMult));
    enemy.status.burnTier = Math.max(enemy.status.burnTier, opts.burnTier!);
  }
  if ((opts.freezeTier ?? 0) > 0 && def.elementResist !== 'freeze') {
    enemy.status.freezeTicks = Math.max(enemy.status.freezeTicks, Math.round(150 * statusDurMult));
    enemy.status.freezeTier = Math.max(enemy.status.freezeTier, opts.freezeTier!);
  }
  if ((opts.acidTier ?? 0) > 0 && def.elementResist !== 'acid') {
    enemy.status.acidTicks = Math.max(enemy.status.acidTicks, Math.round(210 * statusDurMult));
    enemy.status.acidTier = Math.max(enemy.status.acidTier, opts.acidTier!);
  }
  if ((opts.radioactiveTier ?? 0) > 0 && def.elementResist !== 'radioactive') {
    enemy.status.radTicks = Math.max(enemy.status.radTicks, Math.round(210 * statusDurMult));
    enemy.status.radTier = Math.max(enemy.status.radTier, opts.radioactiveTier!);
  }
  if ((opts.lightningTier ?? 0) > 0 && def.elementResist !== 'lightning') {
    enemy.status.shockTicks = Math.max(
      enemy.status.shockTicks,
      Math.round((45 + opts.lightningTier! * 20) * statusDurMult),
    );
  }
  if ((opts.snareTicksOnHit ?? 0) > 0) {
    enemy.status.snareTicks = Math.max(enemy.status.snareTicks ?? 0, opts.snareTicksOnHit!);
  }

  // Crit-lightning arc transformer (mod_scope / mod_hyperfunnel / mod_bloodrune)
  if (isCrit && (opts.critChainCount ?? 0) > 0 && !opts.fromKillNova) {
    triggerChainLightningArcs(state, enemy.x, enemy.y, finalDamage * 0.58, opts.critChainCount!, {
      excludeIds: [enemy.id],
      range: 140,
      color: '#ffd166',
      lightningTier: Math.max(1, opts.lightningTier ?? 1),
      weaponUniqueId: opts.weaponUniqueId,
      goldDropBonus: opts.goldDropBonus,
      lifestealChance: opts.lifestealChance,
    });
  }

  const hitBloodColor = resolveEnemyBloodColor(def);
  state.events.push({
    type: 'enemy_hit',
    enemyId: enemy.id,
    x: enemy.x,
    y: enemy.y,
    damage: finalDamage,
    isCrit,
    element,
    dirX,
    dirY,
    bloodColor: hitBloodColor,
  });

  state.events.push({
    type: 'floating_text',
    x: enemy.x + nextRange(state, -5, 5),
    y: enemy.y - enemy.radius - 4,
    text: isCrit || opts.isDeflected ? `${finalDamage}!` : `${finalDamage}`,
    color: opts.isDeflected
      ? '#7ef9ff'
      : isCrit
        ? '#ffd700'
        : tacticalTag !== null
          ? '#ffe066'
          : element === 'burn'
            ? '#ff6d00'
            : element === 'freeze'
              ? '#72efdd'
              : element === 'acid'
                ? '#80ed99'
                : '#ffffff',
    scale: isCrit || opts.isDeflected ? 1.25 : tacticalTag !== null ? 1.12 : 1.0,
  });

  // Heavy crit & melee crit micro-hitstop
  if (isCrit && opts.isMelee) {
    triggerHitstop(state, 3);
  } else if (isCrit && finalDamage >= 45) {
    triggerHitstop(state, 2);
  }

  // Hub training dummy regenerates instead of permanently dying
  if (enemy.defId === 'training_dummy' && state.screenMode === 'hub') {
    if (enemy.hp <= 0) {
      enemy.hp = enemy.maxHp;
      state.events.push({
        type: 'floating_text',
        x: enemy.x,
        y: enemy.y - 18,
        text: 'DUMMY RESET',
        color: '#fee440',
      });
    }
    return finalDamage;
  }

  // Handle death or Boss Phase 1 -> Phase 2 transition
  if (enemy.hp <= 0) {
    // On-kill elemental nova transformer (mod_firerune, mod_icerune, mod_acidrune, mod_radioactive)
    if (!opts.fromKillNova && opts.onKillNovaElement && opts.onKillNovaElement !== 'none') {
      const novaEl = opts.onKillNovaElement;
      const novaRadius = 60;
      const novaDmg = Math.max(18, Math.round(finalDamage * 0.72));
      state.events.push({
        type: 'explosion',
        x: enemy.x,
        y: enemy.y,
        radius: novaRadius,
        element: novaEl,
        intensity: 0.9,
      });
      if (novaEl === 'burn' || novaEl === 'acid' || novaEl === 'freeze' || novaEl === 'radioactive') {
        spawnWeaponHazard(state, {
          kind: novaEl === 'burn' ? 'fire' : novaEl === 'freeze' ? 'cryo' : novaEl === 'acid' ? 'acid' : 'rad',
          x: enemy.x,
          y: enemy.y,
          radius: 24,
          damage: Math.max(4, Math.round(novaDmg * 0.25)),
          lifeTicks: 150,
        });
      }
      for (let ni = 0; ni < state.enemies.length; ni++) {
        const other = state.enemies[ni];
        if (other.id === enemy.id || other.hp <= 0) continue;
        const ndx = other.x - enemy.x;
        const ndy = other.y - enemy.y;
        const nd = Math.hypot(ndx, ndy);
        if (nd <= novaRadius + other.radius) {
          const nlen = nd || 1;
          applyDamageToEnemy(state, other, novaDmg, {
            element: novaEl,
            dirX: ndx / nlen,
            dirY: ndy / nlen,
            knockback: 2.4,
            burnTier: novaEl === 'burn' ? 2 : 0,
            freezeTier: novaEl === 'freeze' ? 2 : 0,
            acidTier: novaEl === 'acid' ? 2 : 0,
            radioactiveTier: novaEl === 'radioactive' ? 2 : 0,
            lightningTier: novaEl === 'lightning' ? 2 : 0,
            fromKillNova: true,
          });
        }
      }
    }

    if (enemy.isBoss && enemy.bossPhase === 1 && enemy.bossId) {
      transitionBossToPhase2(state, enemy);
    } else {
      const isDirectPlayerKill = !isEnv && Boolean(opts.weaponUniqueId !== undefined || opts.isMelee);
      handleEnemyDeath(
        state,
        enemy,
        finalDamage,
        dirX,
        dirY,
        element,
        Boolean(opts.goldDropBonus),
        isDirectPlayerKill,
      );
    }
  }

  return finalDamage;
}

export type EnemyKillTier = keyof KillTierBreakdown;

export interface DamageKillerInfo {
  defId?: string;
  name?: string;
  bossId?: BossId;
}

export function classifyEnemyKillTier(def: EnemyDef): EnemyKillTier {
  if (def.isBoss || def.archetype === 'boss') return 'boss';
  if (def.maxHp >= 145 || def.scoreValue >= 220 || def.archetype === 'giant') {
    return 'legendary';
  }
  if (
    def.maxHp >= 75 ||
    def.scoreValue >= 100 ||
    def.archetype === 'summoner' ||
    def.archetype === 'spawner' ||
    def.archetype === 'mimic' ||
    def.archetype === 'sniper'
  ) {
    return 'elite';
  }
  return 'normal';
}

function handleEnemyDeath(
  state: SimState,
  enemy: EnemyState,
  killingDamage: number,
  dirX: number,
  dirY: number,
  element: ElementType,
  goldDropBonus: boolean,
  isDirectPlayerKill: boolean,
): void {
  // Holographic boss decoys (Loki's Body) shatter cleanly on hit without full loot/tier spam
  if (enemy.isBossDecoy) {
    state.events.push({
      type: 'enemy_death',
      enemyId: enemy.id,
      defId: enemy.defId,
      x: enemy.x,
      y: enemy.y,
      overkill: false,
      dirX,
      dirY,
      bloodColor: '#c77dff',
      isBoss: false,
    });
    state.events.push({
      type: 'floating_text',
      x: enemy.x,
      y: enemy.y - enemy.radius - 8,
      text: 'DECOY!',
      color: '#c77dff',
      scale: 1.0,
    });
    return;
  }

  const p = state.player;
  const def = getEnemyDef(enemy.defId);
  const runMods = computeRunModifiers(state.activeModifiers);
  const overkill = !enemy.isBoss && killingDamage >= enemy.maxHp * 0.45;

  p.kills += 1;
  if (!state.runStats.killsByTier) {
    state.runStats.killsByTier = { normal: 0, elite: 0, legendary: 0, boss: 0 };
  }
  const killTier: EnemyKillTier = enemy.isBoss ? 'boss' : classifyEnemyKillTier(def);
  state.runStats.killsByTier[killTier] += 1;
  // Track Outcast & weapon ammo-class mastery kills for Trials
  if (!state.runStats.killsByOutcast) state.runStats.killsByOutcast = {};
  state.runStats.killsByOutcast[p.outcastId] = (state.runStats.killsByOutcast[p.outcastId] ?? 0) + 1;
  const activeWeapon = p.weapons[p.activeSlot];
  if (activeWeapon) {
    const killWepDef = getWeaponDef(activeWeapon.uniqueId);
    if (!state.runStats.killsByAmmoType) state.runStats.killsByAmmoType = {};
    state.runStats.killsByAmmoType[killWepDef.ammoType] =
      (state.runStats.killsByAmmoType[killWepDef.ammoType] ?? 0) + 1;
    activeWeapon.kills += 1;
    // Killing Spree skill shaves cooldown on kill
    const killCdr = getSkillEffectValue(
      state.skillRanks,
      'kill_cooldown_refund',
      0,
      p.outcastId,
    );
    if (killCdr > 0 && activeWeapon.cooldownTicks > 0) {
      activeWeapon.cooldownTicks = Math.max(
        0,
        Math.floor(activeWeapon.cooldownTicks * (1 - killCdr)),
      );
    }
  }

  // Britta Innate Passive (Cyber-Momentum): kills grant stacking 4s move speed burst (+8% x 3)
  if (p.outcastId === 'britta') {
    p.killStreakStacks = Math.min(3, (p.killStreakStacks ?? 0) + 1);
    p.killStreakTicks = 240;
  }

  // Bonus Power charge on kill (Trulls Pack Hunter grants +15% power charge per nearby foe)
  if (p.powerActiveTicks <= 0) {
    let powerGain = enemy.isBoss ? 50 : 8;
    if (p.outcastId === 'trulls') {
      let nearby = 0;
      for (let ti = 0; ti < state.enemies.length; ti++) {
        const te = state.enemies[ti];
        if (te.hp > 0 && te.id !== enemy.id && Math.hypot(te.x - p.x, te.y - p.y) <= 140) {
          nearby += 1;
          if (nearby >= 5) break;
        }
      }
      powerGain = Math.round(powerGain * (1 + nearby * 0.15));
    }
    p.powerCharge = Math.min(p.powerChargeRequired, p.powerCharge + powerGain);
  }

  state.runStats.score += Math.round(def.scoreValue * runMods.scoreMult * (1 + state.loopCount * 0.35));

  const bloodColor = resolveEnemyBloodColor(def);

  state.events.push({
    type: 'enemy_death',
    enemyId: enemy.id,
    defId: enemy.defId,
    x: enemy.x,
    y: enemy.y,
    overkill,
    dirX,
    dirY,
    bloodColor,
    isBoss: enemy.isBoss,
  });

  const activeDef = activeWeapon ? getWeaponDef(activeWeapon.uniqueId) : null;
  const isRapidFire = Boolean(activeDef && activeDef.class === 0 && activeDef.cooldown <= 8);
  const ticksSinceKillStop = state.tick - (state.lastKillHitstopTick ?? -999);

  if (overkill) {
    if (!isRapidFire || ticksSinceKillStop >= 18) {
      triggerHitstop(state, 2);
      state.lastKillHitstopTick = state.tick;
    }
    addCameraTrauma(state, 0.16, dirX, dirY);
    if (chance(state, 0.2)) {
      emitLokiComment(state, 'overkill');
    }
  } else if (element === 'explosive') {
    if (!isRapidFire || ticksSinceKillStop >= 18) {
      triggerHitstop(state, 2);
      state.lastKillHitstopTick = state.tick;
    }
  } else if (isDirectPlayerKill && !isRapidFire && ticksSinceKillStop >= 14) {
    triggerHitstop(state, 2);
    state.lastKillHitstopTick = state.tick;
  }

  // Handle split-on-death enemies (e.g., Draug -> Draug Limbs, Spiders -> Spider Legs, Surtur's Corpse -> Surtur Limbs)
  if (def.splitsOnDeath && (def.splitCount ?? 0) > 0 && state.enemies.length < MAX_ENEMIES - 4) {
    const count = Math.min(def.splitCount!, 4);
    for (let i = 0; i < count; i++) {
      if (state.enemies.length >= MAX_ENEMIES) break;
      const a = (Math.PI * 2 * i) / count + nextRange(state, -0.3, 0.3);
      const child = createEnemyState(
        state,
        def.splitsOnDeath,
        enemy.x + Math.cos(a) * 14,
        enemy.y + Math.sin(a) * 14,
      );
      child.aiState = 'chase';
      state.enemies.push(child);
    }
  }

  // Loop 1–3 `splitter` Elite Affix: splits into 2 smaller weaker mini-adds on death (strictly non-recursive & bounded!)
  if (
    !enemy.isBoss &&
    !enemy.isMiniSplit &&
    enemy.affixes?.includes('splitter') &&
    state.enemies.length < MAX_ENEMIES - 2
  ) {
    for (let s = 0; s < 2; s++) {
      if (state.enemies.length >= MAX_ENEMIES) break;
      const a = (s === 0 ? 0.65 : Math.PI + 0.65) + nextRange(state, -0.25, 0.25);
      const miniRadius = Math.max(5, Math.round(enemy.radius * 0.78));
      const slid = resolveCircleVsTilemap(
        state.map,
        enemy.x,
        enemy.y,
        Math.cos(a) * 13,
        Math.sin(a) * 13,
        miniRadius,
        false,
      );
      const mini = createEnemyState(
        state,
        enemy.defId,
        slid.x,
        slid.y,
      );
      mini.isMiniSplit = true;
      mini.affixes = [];
      mini.isElite = false;
      mini.maxHp = Math.max(8, Math.round(enemy.maxHp * 0.36));
      mini.hp = mini.maxHp;
      mini.radius = miniRadius;
      mini.aiState = 'chase';
      state.enemies.push(mini);
    }
    state.events.push({
      type: 'floating_text',
      x: enemy.x,
      y: enemy.y - enemy.radius - 10,
      text: 'SPLIT!',
      color: '#80ed99',
      scale: 0.95,
    });
  }

  // Loop 1–3 `volatile` Elite Affix OR Run Modifier `mod_berserker_frenzy`:
  // emits a crisp 35-tick expanding telegraphed radial shock/nova blast on death
  if (!enemy.isBoss && (enemy.affixes?.includes('volatile') || runMods.volatileDeathNovas)) {
    const novaDmg = Math.round((20 + state.act * 4) * (1 + state.loopCount * 0.15));
    spawnEnemyHazard(state, {
      kind: 'volatile_nova',
      x: enemy.x,
      y: enemy.y,
      radius: 56,
      damage: novaDmg,
      lifeTicks: 35,
      warmupTicks: 34,
      color: '#ff4d6d',
      sourceDefId: enemy.defId,
    });
    state.events.push({
      type: 'floating_text',
      x: enemy.x,
      y: enemy.y - enemy.radius - 12,
      text: 'VOLATILE!',
      color: '#ff4d6d',
      scale: 1.0,
    });
  }

  // Hazard-Layer death puddles (acidrat, slime, sulfur_spitter, mushroom, bandit_pyro)
  if (!enemy.isBoss && def.tacticalRole === 'hazard_layer' && def.id !== 'mil_artillery') {
    const poolKind: 'acid' | 'fire' | 'spore' =
      def.id === 'bandit_pyro' ? 'fire' : def.id === 'mushroom' ? 'spore' : 'acid';
    spawnEnemyHazard(state, {
      kind: poolKind,
      x: enemy.x,
      y: enemy.y,
      radius: 20,
      damage: Math.max(6, Math.round((def.projectileDamage || 10) * 0.5)),
      lifeTicks: 165,
      warmupTicks: 16,
      sourceDefId: enemy.defId,
    });
  }

  // Fleeing Loot Goblin (`treasurebot`) rich jackpot loot burst when cornered and killed!
  if (def.tacticalRole === 'loot_goblin') {
    for (let g = 0; g < 5; g++) {
      const ang = (Math.PI * 2 * g) / 5 + nextRange(state, -0.18, 0.18);
      spawnPickup(state, 'gold', enemy.x, enemy.y, {
        value: Math.max(15, Math.round(20 * (1 + state.act * 0.35 + state.loopCount * 0.25))),
        vx: Math.cos(ang) * 2.8,
        vy: Math.sin(ang) * 2.8,
      });
    }
    spawnPickup(state, 'mod', enemy.x + 6, enemy.y - 4, {
      modId: pickRandomModForNode(state),
    });
    spawnPickup(state, 'weapon', enemy.x - 6, enemy.y + 4, {
      weaponUniqueId: pickRandomWeaponForNode(state),
      mods: [pickRandomModForNode(state)],
    });
    state.events.push({
      type: 'floating_text',
      x: enemy.x,
      y: enemy.y - enemy.radius - 14,
      text: 'JACKPOT!',
      color: '#ffd700',
      scale: 1.25,
    });
  }

  // Drops: XP, Gold, Ammo, HP, Weapons, Mods (paced so 2-3 Act 1 rooms fund Bazaar weapon + boon/mod & Level 2-3)
  const actGoldMult = state.act <= 1 ? 1.28 : state.act === 2 ? 1.15 : 1.0;
  const actXpMult = state.act <= 1 ? 1.12 : state.act === 2 ? 1.05 : 1.0;
  const einarGoldMult = p.outcastId === 'einar' ? 1.25 : 1.0;
  const greedGoldMult = runMods.greedMimicAmbush ? 1.5 : 1.0;
  const waveGoldMult = state.waveState?.goldMult ?? 1.0;
  const fragmentGoldMult = 1 + Math.min(6, state.unlockedMemoryFragments?.length ?? 0) * 0.02;
  const goldMult =
    getSkillEffectValue(state.skillRanks, 'gold_gain_mult', 1, p.outcastId) *
    actGoldMult *
    einarGoldMult *
    greedGoldMult *
    waveGoldMult *
    fragmentGoldMult *
    (goldDropBonus ? 1.85 : 1);
  const goldAmount = Math.max(1, Math.round(def.goldValue * goldMult));
  const xpAmount = Math.max(1, Math.round(def.xpValue * actXpMult));
  spawnPickup(state, 'gold', enemy.x, enemy.y, { value: goldAmount });
  spawnPickup(state, 'xp', enemy.x, enemy.y, { value: xpAmount });

  const secondaryWeapon = p.weapons[p.activeSlot === 0 ? 1 : 0];
  const secondaryDef = secondaryWeapon ? getWeaponDef(secondaryWeapon.uniqueId) : null;
  const targetRangedWeapon =
    activeWeapon && activeDef && activeDef.ammoType !== 0
      ? activeWeapon
      : secondaryWeapon && secondaryDef && secondaryDef.ammoType !== 0
        ? secondaryWeapon
        : null;
  const targetRangedDef =
    activeDef && activeDef.ammoType !== 0
      ? activeDef
      : secondaryDef && secondaryDef.ammoType !== 0
        ? secondaryDef
        : null;
  const activeAmmoType: AmmoType | null = targetRangedDef ? targetRangedDef.ammoType : null;
  const minActiveAmmoCost =
    targetRangedWeapon && targetRangedDef
      ? Math.max(
          1,
          computeEffectiveWeaponStats(
            targetRangedDef,
            targetRangedWeapon.mods,
            targetRangedWeapon.golden,
            state.skillRanks,
            p.outcastId,
            targetRangedWeapon.overclockLevel ?? 0,
            p.weaponTemperBonus ?? 0,
          ).ammoCost,
        )
      : 1;
  const isLowAmmo =
    activeAmmoType !== null &&
    (p.ammo[activeAmmoType] < minActiveAmmoCost ||
      p.ammo[activeAmmoType] < p.maxAmmo[activeAmmoType] * 0.4);
  const isDryAmmo = activeAmmoType !== null && p.ammo[activeAmmoType] < minActiveAmmoCost;

  const ammoDropMult = getSkillEffectValue(state.skillRanks, 'ammo_drop_mult', 1, p.outcastId);
  const emergencyAmmoBonus = isLowAmmo ? 0.3 : 0;
  if (isDryAmmo || chance(state, Math.min(0.92, 0.34 * ammoDropMult + emergencyAmmoBonus))) {
    const ammoType: AmmoType = activeAmmoType ?? (nextInt(state, 1, 5) as AmmoType);
    const ammoValue = isLowAmmo
      ? Math.max(24, minActiveAmmoCost * 2, Math.round(p.maxAmmo[ammoType] * 0.28))
      : Math.max(18, Math.round(p.maxAmmo[ammoType] * 0.18));
    spawnPickup(state, 'ammo', enemy.x, enemy.y, { value: ammoValue, ammoType });
  }

  if (chance(state, p.hp < p.maxHp * 0.4 ? 0.44 : 0.14)) {
    spawnPickup(state, 'hp', enemy.x, enemy.y, { value: 20 });
  }

  const wepDropMult = getSkillEffectValue(state.skillRanks, 'weapon_drop_mult', 1, p.outcastId);
  if (def.archetype === 'mimic' || chance(state, Math.min(0.5, 0.15 * wepDropMult))) {
    spawnPickup(state, 'weapon', enemy.x, enemy.y, {
      weaponUniqueId: pickRandomWeaponForNode(state),
      mods: chance(state, 0.35) ? [pickRandomModForNode(state)] : undefined,
    });
  }

  const bonusModChance =
    (runMods.ironLegionShields ? 0.14 : 0) + (runMods.ragnarokEliteBonus ? 0.1 : 0);
  if (def.archetype === 'mimic' || chance(state, Math.min(0.65, 0.16 + bonusModChance))) {
    spawnPickup(state, 'mod', enemy.x, enemy.y, {
      modId: pickRandomModForNode(state),
    });
  }

  if (enemy.isBoss && enemy.bossId) {
    onBossDefeated(state, enemy);
  }
}

export function pruneDeadEnemies(state: SimState): void {
  let writeIdx = 0;
  for (let i = 0; i < state.enemies.length; i++) {
    if (state.enemies[i].hp > 0) {
      state.enemies[writeIdx++] = state.enemies[i];
    }
  }
  state.enemies.length = writeIdx;
}

export function applyDamageToPlayer(
  state: SimState,
  rawDamage: number,
  sourceX: number,
  sourceY: number,
  element: ElementType = 'none',
  killer?: DamageKillerInfo,
): boolean {
  const p = state.player;
  if (
    rawDamage <= 0 ||
    state.godMode ||
    p.isInvulnerable ||
    p.iframes > 0 ||
    p.dashTicks > 0 ||
    state.roomTransition?.phase === 'port_in' ||
    state.roomTransition?.phase === 'port_out'
  ) {
    return false;
  }
  if (state.screenMode !== 'combat') {
    return false;
  }

  // Elemental immunity & Cursed Glass-Cannon risk multiplier from equipped weapon mods
  const activeWeapon = p.weapons[p.activeSlot];
  let cursedIncomingMult = 1;
  if (activeWeapon) {
    const stats = computeEffectiveWeaponStats(
      getWeaponDef(activeWeapon.uniqueId),
      activeWeapon.mods,
      activeWeapon.golden,
      state.skillRanks,
      p.outcastId,
      activeWeapon.overclockLevel ?? 0,
      p.weaponTemperBonus ?? 0,
    );
    if (element !== 'none' && stats.elementImmunities.includes(element)) {
      state.events.push({
        type: 'floating_text',
        x: p.x,
        y: p.y - 12,
        text: 'IMMUNE',
        color: '#72efdd',
      });
      return false;
    }
    cursedIncomingMult = stats.cursedGlassMult;
  }

  const acidShredMult = (p.acidShredTicks ?? 0) > 0 ? 1.25 : 1.0;
  const effectivePlayerArmor = p.armor + ((p.tempArmorTicks ?? 0) > 0 ? p.tempArmor ?? 0 : 0);
  let remaining = Math.max(
    1,
    Math.round(rawDamage * cursedIncomingMult * acidShredMult - effectivePlayerArmor),
  );

  // Absorb with regenerative energy shield first
  if (p.shield > 0) {
    const absorbed = Math.min(p.shield, remaining);
    p.shield -= absorbed;
    remaining -= absorbed;
    recordShieldDamage(state, absorbed);
  }

  if (remaining > 0) {
    p.hp -= remaining;
  }

  p.iframes = 36; // Exact 36-tick hit invulnerability duration
  p.hitFlashTicks = 8;

  const dx = p.x - sourceX;
  const dy = p.y - sourceY;
  const len = Math.hypot(dx, dy) || 1;
  p.vx += (dx / len) * 3.2;
  p.vy += (dy / len) * 3.2;

  // Stellan Counterattack skill reduces weapon cooldowns by 30%/50% for 4 seconds when hit
  if (p.outcastId === 'stellan') {
    const cdr = getSkillEffectValue(state.skillRanks, 'counterattack_cdr', 0, p.outcastId);
    if (cdr > 0) {
      p.counterattackTicks = 240;
      if (activeWeapon) {
        activeWeapon.cooldownTicks = Math.floor(activeWeapon.cooldownTicks * (1 - cdr));
      }
    }
  }

  state.events.push({ type: 'player_hit', x: p.x, y: p.y, damage: Math.max(1, remaining) });
  state.events.push({
    type: 'floating_text',
    x: p.x,
    y: p.y - 14,
    text: `-${Math.max(1, remaining)}`,
    color: '#ff4d6d',
    scale: 1.1,
  });
  addCameraTrauma(state, 0.42, dx / len, dy / len);

  if (p.hp > 0 && p.hp <= p.maxHp * 0.25 && chance(state, 0.35)) {
    emitLokiComment(state, 'low_hp');
  }

  if (p.hp <= 0) {
    // Second Chance skill revives once per run
    const reviveRatio = getSkillEffectValue(
      state.skillRanks,
      'second_chance_ratio',
      0,
      p.outcastId,
    );
    if (reviveRatio > 0 && !p.secondChanceUsed) {
      p.secondChanceUsed = true;
      p.hp = Math.max(1, Math.round(p.maxHp * reviveRatio));
      p.iframes = 90;
      triggerHitstop(state, 4);
      state.events.push({
        type: 'explosion',
        x: p.x,
        y: p.y,
        radius: 85,
        element: 'lightning',
        intensity: 0.9,
      });
      state.events.push({
        type: 'floating_text',
        x: p.x,
        y: p.y - 18,
        text: 'SECOND CHANCE!',
        color: '#ffd700',
        scale: 1.35,
      });
      return true;
    }

    p.hp = 0;
    p.modDetach = null;
    state.runStats.killerDefId = killer?.defId ?? (state.activeBossId ? `boss_${state.activeBossId}_p2` : null);
    state.runStats.killerBossId = killer?.bossId ?? state.activeBossId ?? null;
    state.runStats.killerName =
      killer?.name ??
      (killer?.defId ? getEnemyDef(killer.defId).name : element === 'burn' ? 'MOLTEN FLAMES' : 'THE WASTELAND');
    state.screenMode = 'gameover';
    state.events.push({ type: 'player_death', x: p.x, y: p.y });
    addCameraTrauma(state, 0.85, 0, 1);
  }

  return true;
}

export function triggerExplosion(
  state: SimState,
  x: number,
  y: number,
  radius: number,
  damage: number,
  element: ElementType,
  owner: 'player' | 'enemy',
  selfDamageImmune = false,
  opts: { knockbackMult?: number; maxSelfDamage?: number } = {},
): void {
  const intensity = Math.max(0.35, Math.min(1.4, radius / 64));
  const kbScale = opts.knockbackMult ?? 1;
  state.events.push({
    type: 'explosion',
    x,
    y,
    radius,
    element,
    intensity,
  });
  addCameraTrauma(state, Math.min(0.65, 0.22 + intensity * 0.28), 0, 1);

  // Shatter destructible interior walls & crates inside blast radius (outer bedrock stays immune)
  damageTilesInRadius(state, x, y, radius, Math.max(30, damage * 1.45));

  // Explosions also shatter Skadi's destructible crystalline ice pillars inside blast radius
  const pillars = state.bossHazards?.pillars;
  if (pillars && pillars.length > 0 && owner === 'player') {
    for (let pi = pillars.length - 1; pi >= 0; pi--) {
      const pl = pillars[pi];
      if (pl.hp <= 0 || pl.warmupTicks > 0) continue;
      if (Math.hypot(pl.x - x, pl.y - y) <= radius + pl.radius) {
        damageBossIcePillar(state, pl, Math.max(20, damage));
      }
    }
  }

  // Damage enemies within radius
  if (owner === 'player') {
    for (let i = 0; i < state.enemies.length; i++) {
      const e = state.enemies[i];
      if (e.hp <= 0) continue;
      const dx = e.x - x;
      const dy = e.y - y;
      const dist = Math.hypot(dx, dy);
      if (dist <= radius + e.radius) {
        const falloff = Math.max(0.45, 1 - dist / (radius + e.radius + 8));
        const len = dist || 1;
        applyDamageToEnemy(state, e, damage * falloff, {
          element: element === 'none' ? 'explosive' : element,
          dirX: dx / len,
          dirY: dy / len,
          knockback: 3.6 * kbScale * falloff,
          burnTier: element === 'burn' ? 2 : 0,
          lightningTier: element === 'lightning' ? 2 : 0,
          acidTier: element === 'acid' ? 2 : 0,
        });
      }
    }
    pruneDeadEnemies(state);
  }

  // Damage player if enemy blast or non-immune player self-blast (Ghost Walk phases through blast hazards)
  const p = state.player;
  const distP = Math.hypot(p.x - x, p.y - y);
  if (!p.isInvisible && distP <= radius + p.radius) {
    if (owner === 'enemy') {
      const falloff = Math.max(0.4, 1 - distP / (radius + p.radius + 8));
      applyDamageToPlayer(state, damage * falloff, x, y, element === 'none' ? 'explosive' : element);
    } else if (!selfDamageImmune) {
      const selfResist = getSkillEffectValue(
        state.skillRanks,
        'self_damage_resist',
        0,
        p.outcastId,
      );
      if (selfResist < 1) {
        const cap = opts.maxSelfDamage ?? 22;
        const baseSelfDmg = Math.min(cap, Math.floor(p.maxHp * 0.25), Math.round(damage * 0.3));
        const selfDmg = Math.round(baseSelfDmg * (1 - selfResist));
        if (selfDmg >= 1) {
          applyDamageToPlayer(state, selfDmg, x, y, 'explosive');
        }
      }
    }
  }
}

setBarrelDetonationHandler((state, x, y) => {
  state.events.push({
    type: 'floating_text',
    x,
    y: y - 14,
    text: 'BOOM!',
    color: '#ff6d00',
    scale: 1.2,
  });
  triggerExplosion(
    state,
    x,
    y,
    EXPLOSIVE_BARREL_RADIUS,
    EXPLOSIVE_BARREL_DAMAGE,
    'explosive',
    'player',
    false,
    { knockbackMult: 1.45, maxSelfDamage: EXPLOSIVE_BARREL_MAX_SELF_DAMAGE },
  );
});

const MECHANICAL_ENEMY_IDS = new Set<string>([
  'laserdrone',
  'militarywalker',
  'lab_cyborg',
  'mil_railgunner',
  'mil_artillery',
  'bunker',
  'bluebunker',
  'destroyer',
  'treasurebot',
  'wireroach',
  'wireroachegg',
  'warhead',
  'boss_loki_body_p1',
  'boss_loki_body_p2',
]);

export function isMechanicalEnemyDef(defId: string): boolean {
  if (MECHANICAL_ENEMY_IDS.has(defId)) return true;
  const def = ENEMY_BY_ID.get(defId);
  return def?.archetype === 'turret';
}

setEmpBarrelDetonationHandler((state, x, y) => {
  state.events.push({
    type: 'explosion',
    x,
    y,
    radius: EMP_BARREL_RADIUS,
    element: 'lightning',
    intensity: 1.05,
  });
  state.events.push({
    type: 'floating_text',
    x,
    y: y - 14,
    text: 'EMP SURGE!',
    color: '#38e0ff',
    scale: 1.25,
  });
  addCameraTrauma(state, 0.36, 0, 1);

  let chained = 0;
  for (let i = 0; i < state.enemies.length; i++) {
    const e = state.enemies[i];
    if (e.hp <= 0 || e.aiState === 'burrowed') continue;
    const dist = Math.hypot(e.x - x, e.y - y);
    if (dist > EMP_BARREL_RADIUS + e.radius) continue;
    const isMech = isMechanicalEnemyDef(e.defId);
    const empDmg = isMech ? 62 : 28;
    const empStunTicks = isMech ? 120 : 54;
    e.status.shockTicks = Math.max(e.status.shockTicks, empStunTicks);
    if (!e.isBoss) {
      e.staggerTicks = Math.max(e.staggerTicks ?? 0, isMech ? 90 : 30);
      if (e.aiState === 'telegraph') {
        e.aiState = 'chase';
        e.telegraphTotal = 0;
        e.bossTelegraph = null;
      }
    }
    if (e.shieldHp && e.shieldHp > 0) {
      e.shieldHp = 0; // EMP strips energy shields cleanly
      e.shieldRegenDelayTicks = 240;
    }
    applyDamageToEnemy(state, e, empDmg, {
      element: 'lightning',
      lightningTier: isMech ? 3 : 2,
      fromAbility: true,
      piercesShield: true,
    });
    if (chained < 6) {
      recordWeaponLightningArc(state, x, y, e.x, e.y, '#38e0ff', 2.4, 16);
      chained += 1;
    }
    if (isMech) {
      state.events.push({
        type: 'floating_text',
        x: e.x,
        y: e.y - e.radius - 10,
        text: 'EMP STUN!',
        color: '#38e0ff',
        scale: 1.0,
      });
    }
  }
  pruneDeadEnemies(state);
});

setSecretWallRevealHandler((state, x, y) => {
  // Spawn a guaranteed bonus chest + loose mod & gold cache inside the freshly exposed alcove
  const roll = nextInt(state, 0, 2);
  if (roll === 0) {
    spawnPickup(state, 'chest_weapon', x, y, {});
    spawnPickup(state, 'mod', x + 10, y + 6, { modId: pickRandomModForNode(state) });
  } else if (roll === 1) {
    spawnPickup(state, 'chest_mod', x, y, {});
    spawnPickup(state, 'gold', x - 10, y + 6, { value: 45 + state.act * 20 });
  } else {
    spawnPickup(state, 'chest_gold', x, y, {});
    spawnPickup(state, 'mod', x + 10, y - 6, { modId: pickRandomModForNode(state) });
  }
});

function hasMeleeWallClearance(
  map: SimState['map'],
  playerX: number,
  playerY: number,
  slashX: number,
  slashY: number,
  enemyX: number,
  enemyY: number,
  enemyRadius: number,
  ethereal: boolean,
  teleported: boolean,
): boolean {
  const ox = teleported ? slashX : playerX;
  const oy = teleported ? slashY : playerY;
  if (ethereal) {
    return sweepProjectileVsTilemap(map, ox, oy, enemyX, enemyY, 0, true) === null;
  }
  if (hasLineOfSight(map, ox, oy, enemyX, enemyY)) {
    return true;
  }
  // Allow crisp wall-corner peek cleaves when an enemy's flank protrudes past a corner
  const dx = enemyX - ox;
  const dy = enemyY - oy;
  const len = Math.hypot(dx, dy);
  if (len > 1e-3) {
    const rRim = Math.min(enemyRadius * 0.5, 4.5);
    const perpX = (-dy / len) * rRim;
    const perpY = (dx / len) * rRim;
    if (
      hasLineOfSight(map, ox, oy, enemyX + perpX, enemyY + perpY) ||
      hasLineOfSight(map, ox, oy, enemyX - perpX, enemyY - perpY)
    ) {
      return true;
    }
  }
  return false;
}

function normalizeAngleDiff(a: number, b: number): number {
  let diff = a - b;
  while (diff > Math.PI) diff -= Math.PI * 2;
  while (diff < -Math.PI) diff += Math.PI * 2;
  return diff;
}

function reflectEnemyProjectilesWithMelee(state: SimState): void {
  const projs = state.projectiles;
  const player = state.player;

  for (let i = 0; i < projs.length; i++) {
    const slash = projs[i];
    if (slash.owner !== 'player' || !slash.isMelee || !slash.canReflect || slash.lifeTicks <= 0) {
      continue;
    }
    const slashAngle = slash.meleeAngle ?? Math.atan2(slash.vy, slash.vx);
    const halfArc = (slash.meleeArc ?? 1.55) * 0.5 + 0.35;
    const deflectRadius = slash.radius + 4;
    const slashReach = Math.hypot(slash.x - player.x, slash.y - player.y) + deflectRadius;

    for (let j = 0; j < projs.length; j++) {
      if (i === j) continue;
      const ep = projs[j];
      if ((ep.owner !== 'enemy' && ep.owner !== 'frost') || ep.isMelee || ep.lifeTicks <= 0) {
        continue;
      }
      const nextX = ep.x + ep.vx;
      const nextY = ep.y + ep.vy;
      let hit = sweepSegmentVsCircle(ep.x, ep.y, nextX, nextY, slash.x, slash.y, deflectRadius + ep.radius);
      if (!hit) {
        const closeHit = sweepSegmentVsCircle(ep.x, ep.y, nextX, nextY, player.x, player.y, slashReach + ep.radius);
        if (closeHit) {
          const angFromPlayer = Math.atan2(closeHit.y - player.y, closeHit.x - player.x);
          if (Math.abs(normalizeAngleDiff(angFromPlayer, slashAngle)) <= halfArc) {
            hit = closeHit;
          }
        }
      } else {
        const distFromPlayer = Math.hypot(hit.x - player.x, hit.y - player.y);
        if (distFromPlayer > 12) {
          const angFromPlayer = Math.atan2(hit.y - player.y, hit.x - player.x);
          if (Math.abs(normalizeAngleDiff(angFromPlayer, slashAngle)) > halfArc + 0.25) {
            hit = null;
          }
        }
      }
      if (!hit) continue;

      const redirectAngle = player.aimAngle;
      const cosR = Math.cos(redirectAngle);
      const sinR = Math.sin(redirectAngle);
      const curSpeed = Math.hypot(ep.vx, ep.vy) || ep.speed || 4;
      const reflectSpdMult = slash.meleeReflectSpeedMult ?? 1;
      const nextSpeed = Math.max(7.5, Math.min(26, curSpeed * 1.45 * reflectSpdMult));

      ep.owner = 'player';
      ep.speed = nextSpeed;
      ep.vx = cosR * nextSpeed;
      ep.vy = sinR * nextSpeed;
      ep.x = hit.x + cosR * 3;
      ep.y = hit.y + sinR * 3;
      ep.prevX = hit.x;
      ep.prevY = hit.y;
      ep.damage = Math.max(22, Math.round(ep.damage * MELEE_DEFLECT_DAMAGE_MULT));
      ep.isDeflected = true;
      ep.bouncesLeft = Math.max(ep.bouncesLeft, slash.meleeReflectBounceAdd ?? 0);
      ep.heatseekingRate = Math.max(ep.heatseekingRate, slash.heatseekingRate);
      ep.lifeTicks = Math.max(ep.lifeTicks, 75 + (slash.meleeReflectBounceAdd ?? 0) * 18);
      ep.maxLifeTicks = Math.max(ep.maxLifeTicks, ep.lifeTicks);
      ep.color = '#7ef9ff';
      ep.spriteKey = 'proj_energy';
      ep.hitEnemyIds = undefined;

      state.events.push({
        type: 'projectile_deflected',
        x: hit.x,
        y: hit.y,
        angle: redirectAngle,
        byMelee: true,
        color: '#7ef9ff',
      });
      state.events.push({
        type: 'floating_text',
        x: hit.x,
        y: hit.y - 10,
        text: 'DEFLECT!',
        color: '#7ef9ff',
        scale: 0.95,
      });
      triggerHitstop(state, 2);
      addCameraTrauma(state, 0.12, cosR, sinR);
    }
  }
}

function sweepLobbedVsTilemap(
  map: SimState['map'],
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  radius: number,
  ethereal: boolean,
  z: number,
) {
  if (z <= 6 || ethereal) {
    return sweepProjectileVsTilemap(map, x0, y0, x1, y1, radius, ethereal);
  }
  // Airborne lobbed grenades arc cleanly over low CoverCrate tiles; only solid walls stop them.
  let curX = x0;
  let curY = y0;
  const totalDx = x1 - x0;
  const totalDy = y1 - y0;
  const totalLen = Math.hypot(totalDx, totalDy);
  if (totalLen < 1e-5) return null;
  for (let step = 0; step < 4; step++) {
    const hit = sweepProjectileVsTilemap(map, curX, curY, x1, y1, radius, false);
    if (!hit) return null;
    if (hit.tileKind !== TileKind.CoverCrate) {
      const distFromStart = Math.hypot(hit.x - x0, hit.y - y0);
      return { ...hit, t: Math.min(1, distFromStart / totalLen) };
    }
    // Step past the low crate tile and keep sweeping along the airborne arc
    curX = hit.x + (totalDx / totalLen) * 3.5;
    curY = hit.y + (totalDy / totalLen) * 3.5;
    if (Math.hypot(curX - x0, curY - y0) >= totalLen) return null;
  }
  return null;
}

function triggerSubmunitionBurst(
  state: SimState,
  p: ProjectileState,
  x: number,
  y: number,
  baseAngle: number,
): void {
  if (p.isSubmunition) return;
  const excludeProj = p.lifeTicks > 0 ? p : undefined;
  const selfImmune = Boolean(p.isMelee || p.selfDamageImmune);
  if (p.projKind === 'cluster') {
    spawnRadialSubmunitions(state, x, y, 6, {
      damage: p.damage * 0.42,
      speed: 5.2,
      lifeTicks: 22,
      color: '#ff6d00',
      spriteKey: 'proj_rocket',
      scale: 0.72,
      explosiveTier: Math.max(1, p.explosiveTier),
      burnTier: p.burnTier,
      weaponUniqueId: p.weaponUniqueId,
      selfDamageImmune: selfImmune,
      goldDropBonus: p.goldDropBonus,
      excludeProj,
    });
  } else if (p.projKind === 'flak') {
    spawnRadialSubmunitions(state, x, y, 7, {
      damage: p.damage * 0.36,
      speed: 11.5,
      lifeTicks: 20,
      color: '#ff9f1c',
      spriteKey: 'proj_shell',
      scale: 0.65,
      baseAngle,
      coneRad: 1.55,
      bouncesLeft: 1,
      weaponUniqueId: p.weaponUniqueId,
      selfDamageImmune: selfImmune,
      goldDropBonus: p.goldDropBonus,
      excludeProj,
    });
  } else if (p.projKind === 'shatter') {
    spawnRadialSubmunitions(state, x, y, 6, {
      damage: p.damage * 0.42,
      speed: 10.5,
      lifeTicks: 24,
      color: p.color,
      spriteKey: 'proj_bolt',
      scale: 0.65,
      pierceLeft: 1,
      weaponUniqueId: p.weaponUniqueId,
      selfDamageImmune: selfImmune,
      goldDropBonus: p.goldDropBonus,
      excludeProj,
    });
  }
  if ((p.splitOnHitCount ?? 0) > 0) {
    spawnRadialSubmunitions(state, x, y, p.splitOnHitCount!, {
      damage: p.damage * 0.44,
      speed: 10.2,
      lifeTicks: 24,
      color: p.color,
      spriteKey: p.spriteKey,
      scale: 0.62,
      bouncesLeft: Math.min(1, p.bouncesLeft),
      burnTier: p.burnTier,
      freezeTier: p.freezeTier,
      acidTier: p.acidTier,
      lightningTier: p.lightningTier,
      weaponUniqueId: p.weaponUniqueId,
      selfDamageImmune: selfImmune,
      goldDropBonus: p.goldDropBonus,
      excludeProj,
    });
  }
}

function detonateMineProjectile(state: SimState, p: ProjectileState): void {
  if (p.mineTriggered) return;
  p.mineTriggered = true;
  p.lifeTicks = 0;

  const activeWep = state.player.weapons[state.player.activeSlot];
  const activeStats = activeWep
    ? computeEffectiveWeaponStats(
        getWeaponDef(activeWep.uniqueId),
        activeWep.mods,
        activeWep.golden,
        state.skillRanks,
        state.player.outcastId,
        activeWep.overclockLevel ?? 0,
        state.player.weaponTemperBonus ?? 0,
      )
    : null;
  const selfImmune = Boolean(p.selfDamageImmune || activeStats?.selfDamageImmune);
  const sub = p.mineSubKind ?? 'frag';

  if (sub === 'flak') {
    triggerExplosion(state, p.x, p.y, 44, p.damage * 0.9, 'explosive', 'player', selfImmune);
    spawnRadialSubmunitions(state, p.x, p.y, 8, {
      damage: p.damage * 0.48,
      speed: 11.5,
      lifeTicks: 26,
      color: '#ff9f1c',
      spriteKey: 'proj_shell',
      bouncesLeft: 1,
      weaponUniqueId: p.weaponUniqueId,
      selfDamageImmune: selfImmune,
    });
  } else if (sub === 'slugger') {
    triggerExplosion(state, p.x, p.y, 38, p.damage * 0.85, 'explosive', 'player', selfImmune);
    spawnRadialSubmunitions(state, p.x, p.y, 6, {
      damage: p.damage * 0.65,
      speed: 13.5,
      lifeTicks: 32,
      color: '#ffbe0b',
      spriteKey: 'proj_shell',
      scale: 0.85,
      pierceLeft: 1,
      weaponUniqueId: p.weaponUniqueId,
      selfDamageImmune: selfImmune,
    });
  } else if (sub === 'laser') {
    triggerExplosion(state, p.x, p.y, 46, p.damage * 1.05, 'lightning', 'player', selfImmune);
    for (let k = 0; k < 4; k++) {
      fireHitscanBeam(state, {
        x: p.x,
        y: p.y,
        angle: (p.spinAngle ?? 0) + (Math.PI * 0.5 * k),
        maxRange: 96,
        damage: p.damage * 0.65,
        width: 2.2,
        color: '#ff3b5c',
        bounces: 0,
        pierce: 2,
        ethereal: false,
        lifeTicks: 8,
        weaponUniqueId: p.weaponUniqueId,
        selfDamageImmune: selfImmune,
      });
    }
  } else {
    // frag or spider mine
    const radius = sub === 'spider' ? 54 : 64;
    triggerExplosion(state, p.x, p.y, radius, p.damage * 1.25, 'explosive', 'player', selfImmune);
  }
}

function stepSingleProjectile(state: SimState, p: ProjectileState): void {
  const enemies = state.enemies;
  const player = state.player;

  p.prevX = p.x;
  p.prevY = p.y;
  p.lifeTicks -= 1;

  // Lightweight visual/telemetry beam anchor marker (damage already resolved by hitscan raycast)
  if (p.projKind === 'beam_marker') {
    return;
  }

  // Handle expiry detonations / hazards before discarding
  if (p.lifeTicks <= 0) {
    if (p.owner === 'player') {
      if (p.projKind === 'mine') {
        detonateMineProjectile(state, p);
      } else if (p.projKind === 'lobbed' || p.projKind === 'cluster' || p.projKind === 'flak') {
        const activeWep = player.weapons[player.activeSlot];
        const activeStats = activeWep
          ? computeEffectiveWeaponStats(
              getWeaponDef(activeWep.uniqueId),
              activeWep.mods,
              activeWep.golden,
              state.skillRanks,
              player.outcastId,
              activeWep.overclockLevel ?? 0,
              player.weaponTemperBonus ?? 0,
            )
          : null;
        if (p.explosiveTier > 0 || p.projKind === 'lobbed' || p.projKind === 'cluster') {
          triggerExplosion(
            state,
            p.x,
            p.y,
            42 + p.explosiveTier * 10,
            p.damage * 0.95,
            p.burnTier > 0 ? 'burn' : 'explosive',
            'player',
            Boolean(p.selfDamageImmune || activeStats?.selfDamageImmune),
          );
        }
        triggerSubmunitionBurst(state, p, p.x, p.y, Math.atan2(p.vy, p.vx));
      } else if (p.projKind === 'flame_plume' && p.spawnHazardKind) {
        spawnWeaponHazard(state, {
          kind: p.spawnHazardKind,
          x: p.x,
          y: p.y,
          radius: Math.max(15, Math.min(28, p.radius * 1.25)),
          damage: Math.max(3, p.damage * 0.4),
          lifeTicks: 135,
          color: p.color,
        });
      }
    }
    return;
  }

  // ---- SPECIAL ARCHETYPE KINEMATICS ----

  // A. Orbiting Shot Satellites (mod_slowhoming / rune_wind / mod_magnet_core)
  if (p.projKind === 'orbit' && p.owner === 'player') {
    p.orbitAngle = (p.orbitAngle ?? 0) + 0.16;
    const rad = p.orbitRadius ?? 38;
    const targetX = player.x + Math.cos(p.orbitAngle) * rad;
    const targetY = player.y + Math.sin(p.orbitAngle) * rad;
    p.vx = targetX - p.x;
    p.vy = targetY - p.y;
    p.spinAngle = (p.spinAngle ?? 0) + 0.35;
    if (p.hitResetTicks !== undefined) {
      p.hitResetTicks -= 1;
      if (p.hitResetTicks <= 0) {
        p.hitEnemyIds = undefined;
        p.hitResetTicks = 18;
      }
    }
  }

  // B. Deployable Armed Floor Mines (frag, flak, spider, slugger, laser)
  if (p.projKind === 'mine' && p.owner === 'player') {
    p.vx *= 0.84;
    p.vy *= 0.84;
    if (Math.hypot(p.vx, p.vy) < 0.08) {
      p.vx = 0;
      p.vy = 0;
    }

    if ((p.mineArmTicks ?? 0) > 0) {
      p.mineArmTicks = (p.mineArmTicks ?? 1) - 1;
      const nextX = p.x + p.vx;
      const nextY = p.y + p.vy;
      // Direct toss impact into a touching/close enemy detonates immediately instead of whiffing!
      for (let j = 0; j < enemies.length; j++) {
        const e = enemies[j];
        if (e.hp <= 0 || e.aiState === 'phase_shift' || e.aiState === 'burrowed') continue;
        if (sweepSegmentVsCircle(p.x, p.y, nextX, nextY, e.x, e.y, p.radius + e.radius + 2)) {
          detonateMineProjectile(state, p);
          return;
        }
      }
      const wallMine = sweepProjectileVsTilemap(state.map, p.x, p.y, nextX, nextY, p.radius, false);
      if (wallMine) {
        const dot = p.vx * wallMine.normalX + p.vy * wallMine.normalY;
        p.vx = (p.vx - 2 * dot * wallMine.normalX) * 0.5;
        p.vy = (p.vy - 2 * dot * wallMine.normalY) * 0.5;
        p.x = wallMine.x + wallMine.normalX * 2;
        p.y = wallMine.y + wallMine.normalY * 2;
      } else {
        p.x = nextX;
        p.y = nextY;
      }
      return;
    }

    // Armed mine logic!
    if (p.mineSubKind === 'spider') {
      let nearest: EnemyState | null = null;
      let bestD = 175;
      for (let j = 0; j < enemies.length; j++) {
        const e = enemies[j];
        if (e.hp <= 0 || e.aiState === 'phase_shift' || e.aiState === 'burrowed') continue;
        const d = Math.hypot(e.x - p.x, e.y - p.y);
        if (d < bestD) {
          bestD = d;
          nearest = e;
        }
      }
      if (nearest) {
        const ang = Math.atan2(nearest.y - p.y, nearest.x - p.x);
        const res = resolveCircleVsTilemap(state.map, p.x, p.y, Math.cos(ang) * 2.8, Math.sin(ang) * 2.8, 5, false);
        p.x = res.x;
        p.y = res.y;
        p.spinAngle = ang;
        if (Math.hypot(nearest.x - p.x, nearest.y - p.y) <= 18 + nearest.radius) {
          detonateMineProjectile(state, p);
          return;
        }
      }
    } else if (p.mineSubKind === 'laser') {
      p.spinAngle = (p.spinAngle ?? 0) + 0.04;
      const tripLen = 74;
      const tx1 = p.x + Math.cos(p.spinAngle) * tripLen;
      const ty1 = p.y + Math.sin(p.spinAngle) * tripLen;
      const wallTrip = sweepProjectileVsTilemap(state.map, p.x, p.y, tx1, ty1, 0, false);
      const endX = wallTrip ? wallTrip.x : tx1;
      const endY = wallTrip ? wallTrip.y : ty1;
      for (let j = 0; j < enemies.length; j++) {
        const e = enemies[j];
        if (e.hp <= 0 || e.aiState === 'phase_shift' || e.aiState === 'burrowed') continue;
        if (sweepSegmentVsCircle(p.x, p.y, endX, endY, e.x, e.y, e.radius + 3)) {
          detonateMineProjectile(state, p);
          return;
        }
      }
    } else {
      // Frag / Flak / Slugger proximity trigger
      const triggerR = 38;
      for (let j = 0; j < enemies.length; j++) {
        const e = enemies[j];
        if (e.hp <= 0 || e.aiState === 'phase_shift' || e.aiState === 'burrowed') continue;
        if (Math.hypot(e.x - p.x, e.y - p.y) <= triggerR + e.radius) {
          detonateMineProjectile(state, p);
          return;
        }
      }
    }
    return;
  }

  // C. Parabolic Lobbed Grenades / Cucumber Launcher
  if (p.projKind === 'lobbed') {
    p.z = (p.z ?? 6) + (p.vz ?? 0);
    p.vz = (p.vz ?? 0) - 0.22;
    p.spinAngle = (p.spinAngle ?? 0) + 0.22;
    if (p.z <= 0) {
      p.z = 0;
      const bounceVz = Math.abs(p.vz) * 0.52;
      p.vx *= 0.78;
      p.vy *= 0.78;
      if (bounceVz < 0.75) {
        p.vz = 0;
        p.lifeTicks = Math.min(p.lifeTicks, 12);
      } else {
        p.vz = bounceVz;
        state.events.push({
          type: 'projectile_hit',
          x: p.x,
          y: p.y,
          normalX: 0,
          normalY: -1,
          color: p.color,
          isWall: false,
        });
      }
    }
  }

  // D. Expanding Flame / Acid / Cryo / Microwave Plumes & Pulverizer Shockwaves
  if (p.drag !== undefined && p.drag < 1) {
    p.vx *= p.drag;
    p.vy *= p.drag;
  }
  if (p.radiusGrowPerTick !== undefined && p.radiusGrowPerTick > 0) {
    p.radius = Math.min(p.maxRadius ?? 28, p.radius + p.radiusGrowPerTick);
  }

  // E. Accelerating Rockets / Missiles
  if (p.accelRate !== undefined && p.accelRate > 1) {
    const curSpd = Math.hypot(p.vx, p.vy) || p.speed || 2;
    const nextSpd = Math.min(p.maxSpeed ?? 20, curSpd * p.accelRate);
    const scale = nextSpd / curSpd;
    p.vx *= scale;
    p.vy *= scale;
    p.speed = nextSpd;
  }

  // F. Spinning Sawblades & Seeking Rats (periodic re-hit reset!)
  if (p.projKind === 'sawblade' || p.projKind === 'rat') {
    p.spinAngle = (p.spinAngle ?? 0) + (p.projKind === 'sawblade' ? 0.55 : 0.25);
    if (p.hitResetTicks !== undefined) {
      p.hitResetTicks -= 1;
      if (p.hitResetTicks <= 0) {
        p.hitEnemyIds = undefined;
        p.hitResetTicks = p.projKind === 'sawblade' ? 10 : 14;
      }
    }
  }

  // G. Returning Boomerang Out-and-Back Physics (Throwing Axe, Proton Axe, Trident, mod_bounce_accel, mod_stick)
  if (p.projKind === 'boomerang' && p.owner === 'player') {
    p.spinAngle = (p.spinAngle ?? 0) + 0.44;
    if (!p.boomerangReturning) {
      p.vx *= 0.965;
      p.vy *= 0.965;
      if (p.lifeTicks <= Math.floor(p.maxLifeTicks * 0.52) || Math.hypot(p.vx, p.vy) < 1.6) {
        p.boomerangReturning = true;
        if (!p.boomerangFlipped) {
          p.boomerangFlipped = true;
          p.hitEnemyIds = undefined; // Pierces enemies AGAIN on return!
        }
      }
    } else {
      const dxP = player.x - p.x;
      const dyP = player.y - p.y;
      const distP = Math.hypot(dxP, dyP);
      if (distP <= 15) {
        p.lifeTicks = 0;
        return;
      }
      const retSpd = Math.max(8.5, Math.min(14, (p.speed || 8) * 1.2));
      const desVx = (dxP / distP) * retSpd;
      const desVy = (dyP / distP) * retSpd;
      p.vx = p.vx * 0.72 + desVx * 0.28;
      p.vy = p.vy * 0.72 + desVy * 0.28;
    }
  }

  // H. Plasma Cannon BFG Tendril Zaps in Flight
  if (p.projKind === 'plasma_bfg' && p.owner === 'player' && p.lifeTicks % 8 === 0) {
    triggerChainLightningArcs(state, p.x, p.y, Math.max(10, p.damage * 0.32), 2, {
      range: 84,
      color: '#00f5d4',
      lightningTier: 1,
      weaponUniqueId: p.weaponUniqueId,
    });
  }

  // Heatseeking / homing steering (skipped while boomerang is returning to player or orbiting)
  if (p.heatseekingRate > 0 && p.projKind !== 'orbit' && !p.boomerangReturning) {
    let targetX: number | null = null;
    let targetY: number | null = null;

    if (p.owner === 'player') {
      let bestDistSq = 280 * 280;
      for (let j = 0; j < enemies.length; j++) {
        const e = enemies[j];
        if (e.hp <= 0 || e.aiState === 'phase_shift' || e.aiState === 'burrowed') continue;
        const dSq = (e.x - p.x) * (e.x - p.x) + (e.y - p.y) * (e.y - p.y);
        if (dSq < bestDistSq) {
          bestDistSq = dSq;
          targetX = e.x;
          targetY = e.y;
        }
      }
    } else if (!player.isInvisible) {
      targetX = player.x;
      targetY = player.y;
    }

    if (targetX !== null && targetY !== null) {
      const curSpeed = Math.hypot(p.vx, p.vy) || p.speed || 4;
      const curAngle = Math.atan2(p.vy, p.vx);
      const desiredAngle = Math.atan2(targetY - p.y, targetX - p.x);
      let diff = desiredAngle - curAngle;
      while (diff > Math.PI) diff -= Math.PI * 2;
      while (diff < -Math.PI) diff += Math.PI * 2;
      const maxTurn = Math.min(0.36, p.heatseekingRate * 0.015);
      const nextAngle = curAngle + Math.max(-maxTurn, Math.min(maxTurn, diff));
      p.vx = Math.cos(nextAngle) * curSpeed;
      p.vy = Math.sin(nextAngle) * curSpeed;
    }
  }

  const nx = p.x + p.vx;
  const ny = p.y + p.vy;

  // 1. Continuous swept DDA tilemap intersection (zero wall tunneling at any speed)
  const wallHit =
    p.isMelee || p.projKind === 'orbit'
      ? null
      : p.projKind === 'lobbed'
        ? sweepLobbedVsTilemap(state.map, p.x, p.y, nx, ny, p.radius, p.ethereal, p.z ?? 0)
        : sweepProjectileVsTilemap(state.map, p.x, p.y, nx, ny, p.radius, p.ethereal);
  let maxEntityT = wallHit ? wallHit.t : 1.0;

  // Skadi's active destructible crystalline ice pillars block both player & enemy shots (and take damage from player hits)
  const icePillars = state.bossHazards?.pillars;
  let pillarHit: { pillarIdx: number; t: number; hx: number; hy: number } | null = null;
  if (
    !p.ethereal &&
    p.projKind !== 'orbit' &&
    (p.projKind !== 'lobbed' || (p.z ?? 0) < 14) &&
    icePillars &&
    icePillars.length > 0
  ) {
    if (p.isMelee) {
      for (let pi = icePillars.length - 1; pi >= 0; pi--) {
        const pl = icePillars[pi];
        if (pl.hp <= 0 || pl.warmupTicks > 0) continue;
        const hit = sweepSegmentVsCircle(p.x, p.y, nx, ny, pl.x, pl.y, p.radius + pl.radius);
        if (hit && hit.t <= maxEntityT + 1e-6) {
          damageBossIcePillar(state, pl, Math.max(12, p.damage));
        }
      }
    } else {
      for (let pi = 0; pi < icePillars.length; pi++) {
        const pl = icePillars[pi];
        if (pl.hp <= 0 || pl.warmupTicks > 0) continue;
        const hit = sweepSegmentVsCircle(p.x, p.y, nx, ny, pl.x, pl.y, p.radius + pl.radius);
        if (hit && hit.t <= maxEntityT + 1e-6) {
          if (!pillarHit || hit.t < pillarHit.t) {
            pillarHit = { pillarIdx: pi, t: hit.t, hx: hit.x, hy: hit.y };
          }
        }
      }
    }
    if (pillarHit) {
      maxEntityT = Math.min(maxEntityT, pillarHit.t);
    }
  }

  let alive = true;
  let consumedByEntity = false;

  // 2. Continuous swept segment-vs-circle entity intersection
  if (p.owner === 'player') {
    // Parry-brace guard arcs (damage <= 0) exist strictly to reflect incoming enemy shots while charging slams
    if (p.isMelee && p.damage <= 0) {
      p.x = nx;
      p.y = ny;
      return;
    }
    // Melee cleave & Pulverizer shockwaves also damage destructible crates/walls along reach
    if (p.isMelee) {
      const wallMul = p.meleeStyle === 'slam' ? 1.4 : p.meleeStyle === 'grind' ? 0.85 : 0.45;
      damageTilesInRadius(state, nx, ny, Math.max(10, p.radius), Math.max(8, p.damage * wallMul));
    } else if (p.projKind === 'pulverizer') {
      damageTilesInRadius(state, nx, ny, Math.max(14, p.radius), Math.max(22, p.damage * 0.9));
      // Concussive air/pulverizer blast clears nearby incoming enemy bullets!
      for (let ej = state.projectiles.length - 1; ej >= 0; ej--) {
        const ep = state.projectiles[ej];
        if (ep.owner === 'enemy' && ep.lifeTicks > 0 && Math.hypot(ep.x - nx, ep.y - ny) <= p.radius + ep.radius) {
          ep.lifeTicks = 0;
        }
      }
    }

    // Airborne high-arc grenades fly over enemies until descending below z < 14
    const canHitEnemies = p.projKind !== 'lobbed' || (p.z ?? 0) < 14;

    const hits: Array<{ enemy: EnemyState; t: number; hx: number; hy: number }> = [];
    if (canHitEnemies) {
      for (let j = 0; j < enemies.length; j++) {
        const e = enemies[j];
        if (e.hp <= 0 || e.aiState === 'burrowed' || hasHitEnemy(p, e.id)) continue;
        const hit = sweepSegmentVsCircle(p.x, p.y, nx, ny, e.x, e.y, p.radius + e.radius);
        if (hit && hit.t <= maxEntityT + 1e-6) {
          if (p.isMelee) {
            if (
              !hasMeleeWallClearance(
                state.map,
                player.x,
                player.y,
                p.x,
                p.y,
                e.x,
                e.y,
                e.radius,
                p.ethereal,
                p.teleportOwner,
              )
            ) {
              continue;
            }
            if (p.meleeStyle !== 'slam') {
              const distFromPlayer = Math.hypot(e.x - player.x, e.y - player.y);
              if (distFromPlayer > player.radius + e.radius + 6) {
                const slashAngle = p.meleeAngle ?? Math.atan2(p.vy, p.vx);
                const halfArc = (p.meleeArc ?? 1.7) * 0.5 + 0.35;
                const angFromPlayer = Math.atan2(e.y - player.y, e.x - player.x);
                if (Math.abs(normalizeAngleDiff(angFromPlayer, slashAngle)) > halfArc) {
                  continue;
                }
              }
            }
          }
          hits.push({ enemy: e, t: hit.t, hx: hit.x, hy: hit.y });
        }
      }
    }

    if (hits.length > 1) {
      hits.sort((a, b) => a.t - b.t);
    }

    const speedLen = Math.hypot(p.vx, p.vy) || 1;
    const dirX = p.vx / speedLen;
    const dirY = p.vy / speedLen;
    const activeWep = player.weapons[player.activeSlot];
    const activeStats = activeWep
      ? computeEffectiveWeaponStats(
          getWeaponDef(activeWep.uniqueId),
          activeWep.mods,
          activeWep.golden,
          state.skillRanks,
          player.outcastId,
          activeWep.overclockLevel ?? 0,
          player.weaponTemperBonus ?? 0,
        )
      : null;

    for (let hIdx = 0; hIdx < hits.length; hIdx++) {
      const h = hits[hIdx];
      recordHitEnemy(p, h.enemy.id);

      state.events.push({
        type: 'projectile_hit',
        x: h.hx,
        y: h.hy,
        normalX: -dirX,
        normalY: -dirY,
        color: p.color,
        isWall: false,
      });

      const rangedKb = Math.max(1.5, Math.min(4.4, 1.35 + p.damage * 0.1));
      const baseKb = p.isDeflected
        ? 5.2
        : p.isMelee
          ? p.meleeStyle === 'slam'
            ? 7.2
            : p.meleeStyle === 'grind'
              ? 0.45
              : 4.4
          : rangedKb;
      applyDamageToEnemy(state, h.enemy, p.damage, {
        dirX,
        dirY,
        knockback: baseKb * (p.knockbackMult ?? 1),
        isMelee: p.isMelee,
        isDeflected: p.isDeflected,
        fromProjectile: true,
        lifestealChance: p.lifestealChance,
        critChanceBonus: p.critChanceBonus,
        critChainCount: p.critChainCount,
        burnTier: p.burnTier,
        freezeTier: p.freezeTier,
        acidTier: p.acidTier,
        radioactiveTier: p.radioactiveTier,
        lightningTier: p.lightningTier,
        goldDropBonus: p.goldDropBonus,
        weaponUniqueId: p.weaponUniqueId,
        meleeArmorPierce: p.meleeArmorPierce,
        meleePowerChargeBonus: p.meleePowerChargeBonus,
        snareTicksOnHit: p.snareTicksOnHit,
        onKillNovaElement: p.onKillNovaElement,
        piercesShield: p.projKind === 'rail' || p.pierceLeft > 0 || p.ethereal,
        hasBounced: p.hasBounced,
      });

      // Explosive, Lobbed, or Ragnarok Nova impact detonation.
      // Melee contact blasts (e.g. Flak Rune / Frag Rune / Ragnarok on a Warhammer or Sword)
      // detonate inside melee reach and must never self-damage the wielder.
      if (p.explosiveTier > 0 || p.ragnarokNova || p.projKind === 'lobbed') {
        const blastR = (p.ragnarokNova ? 68 : 34 + Math.max(1, p.explosiveTier) * 12) * Math.min(1.6, Math.max(0.8, p.scale));
        const blastDmg = p.ragnarokNova ? p.damage * 1.15 : p.damage * (0.55 + Math.max(1, p.explosiveTier) * 0.2);
        triggerExplosion(
          state,
          h.hx,
          h.hy,
          blastR,
          blastDmg,
          p.ragnarokNova ? 'burn' : p.lightningTier > 0 ? 'lightning' : 'explosive',
          'player',
          Boolean(p.isMelee || p.selfDamageImmune || activeStats?.selfDamageImmune),
        );
      }

      // Flame/Acid/Cryo/Rad ground puddle drops (flamethrowers, acid blaster, cryo vent, napalm)
      if (p.spawnHazardKind) {
        spawnWeaponHazard(state, {
          kind: p.spawnHazardKind,
          x: h.hx,
          y: h.hy,
          radius: Math.max(16, Math.min(28, p.radius * 1.35)),
          damage: Math.max(3, p.damage * 0.42),
          lifeTicks: 150,
          color: p.color,
        });
      }
      if (p.frostPuddleTrail) {
        spawnWeaponHazard(state, {
          kind: 'cryo',
          x: h.hx,
          y: h.hy,
          radius: 18,
          damage: Math.max(3, p.damage * 0.25),
          lifeTicks: 110,
        });
      }

      // Cluster / Flak / Shatter / Split-on-hit sub-munition bursts
      triggerSubmunitionBurst(state, p, h.hx, h.hy, Math.atan2(dirY, dirX));

      // Chain-jump handling:
      // 1) On MELEE: NEVER abort the cleave or drag the slash away! Spawn independent
      //    deterministic lightning arcs from every cleaved enemy while letting the slash
      //    finish hitting every enemy in its arc!
      // 2) On RANGED: additive chainJumpCount jumps! Electric/piercing shots emit instant
      //    jagged chain-lightning hops without losing pierce; pure kinetic hunter chips
      //    ricochet the shot cleanly across multiple chained targets!
      const jumpsLeft = p.chainJumpCount ?? (p.chainJump ? 1 : 0);
      if (jumpsLeft > 0) {
        if (p.isMelee || p.lightningTier > 0 || p.pierceLeft > 0) {
          triggerChainLightningArcs(state, h.hx, h.hy, p.damage * 0.72, jumpsLeft, {
            excludeIds: [h.enemy.id, ...(p.hitEnemyIds ?? [])],
            range: 145,
            color: p.lightningTier > 0 ? '#5ce1e6' : p.color,
            lightningTier: Math.max(1, p.lightningTier),
            weaponUniqueId: p.weaponUniqueId,
            goldDropBonus: p.goldDropBonus,
            lifestealChance: p.lifestealChance,
            onKillNovaElement: p.onKillNovaElement,
          });
          if (!p.isMelee) {
            p.chainJumpCount = 0;
            p.chainJump = false;
          }
        } else {
          let nextTarget: EnemyState | null = null;
          let bestDSq = 155 * 155;
          for (let k = 0; k < enemies.length; k++) {
            const cand = enemies[k];
            if (cand.hp <= 0 || hasHitEnemy(p, cand.id) || cand.id === h.enemy.id) continue;
            const dSq = (cand.x - h.hx) * (cand.x - h.hx) + (cand.y - h.hy) * (cand.y - h.hy);
            if (dSq < bestDSq) {
              bestDSq = dSq;
              nextTarget = cand;
            }
          }
          if (nextTarget) {
            const spd = Math.hypot(p.vx, p.vy) || p.speed || 8;
            const ang = Math.atan2(nextTarget.y - h.hy, nextTarget.x - h.hx);
            recordWeaponLightningArc(state, h.hx, h.hy, nextTarget.x, nextTarget.y, p.color, 1.6, 7);
            p.x = h.hx;
            p.y = h.hy;
            p.vx = Math.cos(ang) * spd;
            p.vy = Math.sin(ang) * spd;
            p.chainJumpCount = jumpsLeft - 1;
            p.chainJump = p.chainJumpCount > 0;
            p.lifeTicks = Math.max(p.lifeTicks, 24);
            consumedByEntity = true;
            break;
          }
        }
      }

      if (p.projKind === 'orbit') {
        // Orbiting satellites persist through contact until duration expires
        continue;
      }

      if (p.pierceLeft > 0) {
        p.pierceLeft -= 1;
      } else {
        alive = false;
        p.lifeTicks = 0;
        consumedByEntity = true;
        break;
      }
    }
  } else if (state.screenMode === 'combat') {
    // Enemy or Frost Crystal projectile vs Player
    const hitP = sweepSegmentVsCircle(p.x, p.y, nx, ny, player.x, player.y, p.radius + player.radius);
    if (hitP && hitP.t <= maxEntityT + 1e-6) {
      // Leifi Horn Shield reflects incoming enemy projectiles back!
      // Leifi Innate Passive (Aegis Deflect): deflecting grants +2 temp armor & shockwave ring!
      if (player.outcastId === 'leifi' && player.abilityActiveTicks > 0) {
        const reflectMult = getSkillEffectValue(
          state.skillRanks,
          'horn_shield_reflect_mult',
          1.75,
          player.outcastId,
        );
        p.owner = 'player';
        p.vx = -p.vx * 1.25;
        p.vy = -p.vy * 1.25;
        p.x = hitP.x + Math.sign(p.vx) * 2;
        p.y = hitP.y + Math.sign(p.vy) * 2;
        p.damage = Math.round(p.damage * reflectMult);
        p.isDeflected = true;
        p.lifeTicks = Math.max(p.lifeTicks, 60);
        p.color = '#ff9f1c';
        p.hitEnemyIds = undefined;
        player.tempArmor = Math.min(6, (player.tempArmor ?? 0) + 2);
        player.tempArmorTicks = 240;
        for (let ei = 0; ei < state.enemies.length; ei++) {
          const foe = state.enemies[ei];
          if (foe.hp <= 0 || foe.aiState === 'burrowed') continue;
          const sdx = foe.x - player.x;
          const sdy = foe.y - player.y;
          const sd = Math.hypot(sdx, sdy);
          if (sd <= 72 + foe.radius) {
            const slen = sd || 1;
            applyDamageToEnemy(state, foe, 16 + state.act * 4, {
              dirX: sdx / slen,
              dirY: sdy / slen,
              knockback: 4.5,
              fromAbility: true,
            });
          }
        }
        state.events.push({
          type: 'explosion',
          x: player.x,
          y: player.y,
          radius: 56,
          element: 'none',
          intensity: 0.55,
        });
        state.events.push({
          type: 'projectile_deflected',
          x: hitP.x,
          y: hitP.y,
          angle: Math.atan2(p.vy, p.vx),
          byMelee: false,
          color: '#ff9f1c',
        });
        state.events.push({
          type: 'floating_text',
          x: player.x,
          y: player.y - 14,
          text: 'AEGIS REFLECT!',
          color: '#ff9f1c',
        });
        consumedByEntity = true;
      } else if (!player.isInvisible) {
        const elem: ElementType =
          p.owner === 'frost'
            ? 'none'
            : p.freezeTier > 0
              ? 'freeze'
              : p.burnTier > 0
                ? 'burn'
                : p.acidTier > 0
                  ? 'acid'
                  : p.radioactiveTier > 0
                    ? 'radioactive'
                    : p.explosiveTier > 0
                      ? 'explosive'
                      : 'none';
        const killerInfo: DamageKillerInfo | undefined =
          p.sourceBossId || p.sourceDefId
            ? {
                defId: p.sourceDefId,
                bossId: p.sourceBossId,
                name: p.sourceDefId ? getEnemyDef(p.sourceDefId).name : undefined,
              }
            : p.owner === 'frost'
              ? { name: 'FIMBULWINTER CRYSTAL' }
              : undefined;
        const dealtToPlayer = applyDamageToPlayer(state, p.damage, p.x, p.y, elem, killerInfo);
        if (dealtToPlayer && p.sourceEnemyId !== undefined) {
          triggerVampiricHeal(state, p.sourceEnemyId);
        }
        if (p.explosiveTier > 0) {
          triggerExplosion(state, hitP.x, hitP.y, 38, p.damage * 0.7, 'explosive', 'enemy', false);
        }
        state.events.push({
          type: 'projectile_hit',
          x: hitP.x,
          y: hitP.y,
          normalX: 0,
          normalY: -1,
          color: p.color,
          isWall: false,
        });
        alive = false;
        p.lifeTicks = 0;
        consumedByEntity = true;
      }
    }
  }

  // 2b. Skadi crystalline ice pillar impact (blocks enemy & player non-melee shots; player shots damage & shatter it!)
  if (alive && !consumedByEntity && pillarHit && icePillars && icePillars[pillarHit.pillarIdx]) {
    const pl = icePillars[pillarHit.pillarIdx];
    const ndx = pillarHit.hx - pl.x;
    const ndy = pillarHit.hy - pl.y;
    const nlen = Math.hypot(ndx, ndy) || 1;
    const normX = ndx / nlen;
    const normY = ndy / nlen;
    state.events.push({
      type: 'projectile_hit',
      x: pillarHit.hx,
      y: pillarHit.hy,
      normalX: normX,
      normalY: normY,
      color: '#90e0ef',
      isWall: true,
    });
    if (p.owner === 'player') {
      damageBossIcePillar(state, pl, Math.max(6, p.damage));
    }
    if (p.bouncesLeft > 0) {
      p.bouncesLeft -= 1;
      p.hasBounced = true;
      const dot = p.vx * normX + p.vy * normY;
      p.vx = p.vx - 2 * dot * normX;
      p.vy = p.vy - 2 * dot * normY;
      p.x = pillarHit.hx + normX * 2;
      p.y = pillarHit.hy + normY * 2;
      return;
    }
    alive = false;
    p.lifeTicks = 0;
    consumedByEntity = true;
  }

  // 3. Wall impact / ricochet handling
  if (alive && !consumedByEntity && wallHit) {
    state.events.push({
      type: 'projectile_hit',
      x: wallHit.x,
      y: wallHit.y,
      normalX: wallHit.normalX,
      normalY: wallHit.normalY,
      color: p.color,
      isWall: true,
    });

    // Damage destructible interior walls & crates
    const isHeavyOrdnance =
      p.owner === 'player' &&
      (p.explosiveTier > 0 ||
        p.damageType === 1 ||
        p.projKind === 'lobbed' ||
        p.projKind === 'rail' ||
        p.projKind === 'pulverizer' ||
        (p.isMelee && (p.meleeStyle === 'slam' || p.meleeStyle === 'grind')));
    const wallDmg =
      p.explosiveTier > 0 || p.damageType === 1 || p.projKind === 'lobbed'
        ? Math.max(35, p.damage * 1.4)
        : p.owner === 'enemy' || p.owner === 'frost'
          ? Math.max(5, p.damage * 0.45)
          : Math.max(8, p.damage * 0.65);
    damageTile(state, wallHit.tileX, wallHit.tileY, wallDmg, isHeavyOrdnance);

    if (p.owner === 'player' && p.spawnHazardKind) {
      spawnWeaponHazard(state, {
        kind: p.spawnHazardKind,
        x: wallHit.x + wallHit.normalX * 5,
        y: wallHit.y + wallHit.normalY * 5,
        radius: 20,
        damage: Math.max(3, p.damage * 0.4),
        lifeTicks: 135,
        color: p.color,
      });
    }
    if (p.owner === 'player' && p.frostPuddleTrail) {
      spawnWeaponHazard(state, {
        kind: 'cryo',
        x: wallHit.x + wallHit.normalX * 5,
        y: wallHit.y + wallHit.normalY * 5,
        radius: 18,
        damage: Math.max(3, p.damage * 0.25),
        lifeTicks: 100,
      });
    }

    // Boomerangs hitting a wall flip straight into return flight instead of vanishing!
    if (p.projKind === 'boomerang' && !p.boomerangReturning) {
      p.boomerangReturning = true;
      if (!p.boomerangFlipped) {
        p.boomerangFlipped = true;
        p.hitEnemyIds = undefined;
      }
      const dot = p.vx * wallHit.normalX + p.vy * wallHit.normalY;
      p.vx = p.vx - 2 * dot * wallHit.normalX;
      p.vy = p.vy - 2 * dot * wallHit.normalY;
      p.x = wallHit.x + wallHit.normalX * 2;
      p.y = wallHit.y + wallHit.normalY * 2;
      return;
    }

    if (p.explosiveTier > 0 || p.ragnarokNova) {
      if (p.projKind !== 'lobbed' || p.bouncesLeft <= 0) {
        const blastR = p.ragnarokNova ? 64 : 36 + p.explosiveTier * 12;
        const activeWep = player.weapons[player.activeSlot];
        const activeStats = activeWep
          ? computeEffectiveWeaponStats(
              getWeaponDef(activeWep.uniqueId),
              activeWep.mods,
              activeWep.golden,
              state.skillRanks,
              player.outcastId,
              activeWep.overclockLevel ?? 0,
              player.weaponTemperBonus ?? 0,
            )
          : null;
        triggerExplosion(
          state,
          wallHit.x,
          wallHit.y,
          blastR,
          p.damage * 0.8,
          p.ragnarokNova ? 'burn' : 'explosive',
          p.owner === 'player' ? 'player' : 'enemy',
          Boolean(p.isMelee || p.selfDamageImmune || activeStats?.selfDamageImmune),
        );
      }
    }

    if (p.owner === 'player' && (p.projKind === 'shatter' || p.projKind === 'flak' || p.projKind === 'cluster')) {
      triggerSubmunitionBurst(state, p, wallHit.x + wallHit.normalX * 3, wallHit.y + wallHit.normalY * 3, Math.atan2(wallHit.normalY, wallHit.normalX));
    }

    if (p.bouncesLeft > 0) {
      p.bouncesLeft -= 1;
      p.hasBounced = true;
      const dot = p.vx * wallHit.normalX + p.vy * wallHit.normalY;
      const damp = p.projKind === 'lobbed' ? 0.72 : 1.0;
      p.vx = (p.vx - 2 * dot * wallHit.normalX) * damp;
      p.vy = (p.vy - 2 * dot * wallHit.normalY) * damp;
      p.x = wallHit.x + wallHit.normalX * 1.5;
      p.y = wallHit.y + wallHit.normalY * 1.5;
    } else {
      alive = false;
      p.lifeTicks = 0;
    }
  } else if (alive && !consumedByEntity) {
    if (p.isMelee && !p.ethereal) {
      const meleeStop = sweepProjectileVsTilemap(state.map, p.x, p.y, nx, ny, 0, false);
      if (meleeStop) {
        p.x = meleeStop.x + meleeStop.normalX * 1.5;
        p.y = meleeStop.y + meleeStop.normalY * 1.5;
      } else {
        p.x = nx;
        p.y = ny;
      }
    } else {
      p.x = nx;
      p.y = ny;
    }
  }
}

function stepWeaponHazardsAndBeams(state: SimState): void {
  const hazards = state.weaponHazards;
  if (hazards && hazards.length > 0) {
    let writeIdx = 0;
    for (let i = 0; i < hazards.length; i++) {
      const hz = hazards[i];
      if (hz.roomNodeId !== state.currentNodeId || hz.lifeTicks <= 0) continue;
      hz.lifeTicks -= 1;
      if (hz.lifeTicks <= 0) continue;

      if (hz.lifeTicks % hz.tickInterval === 0) {
        const elem: ElementType =
          hz.kind === 'fire'
            ? 'burn'
            : hz.kind === 'acid'
              ? 'acid'
              : hz.kind === 'cryo'
                ? 'freeze'
                : 'radioactive';
        for (let j = 0; j < state.enemies.length; j++) {
          const e = state.enemies[j];
          if (e.hp <= 0 || e.aiState === 'phase_shift') continue;
          if (Math.hypot(e.x - hz.x, e.y - hz.y) <= hz.radius + e.radius) {
            applyDamageToEnemy(state, e, hz.damage, {
              element: elem,
              burnTier: hz.kind === 'fire' ? 1 : 0,
              acidTier: hz.kind === 'acid' ? 1 : 0,
              freezeTier: hz.kind === 'cryo' ? 1 : 0,
              radioactiveTier: hz.kind === 'rad' ? 1 : 0,
            });
          }
        }
      }
      hazards[writeIdx++] = hz;
    }
    hazards.length = writeIdx;
  }

  const beams = state.weaponBeams;
  if (beams && beams.length > 0) {
    let writeIdx = 0;
    for (let i = 0; i < beams.length; i++) {
      const bm = beams[i];
      if (bm.roomNodeId !== state.currentNodeId || bm.lifeTicks <= 0) continue;
      bm.lifeTicks -= 1;
      if (bm.lifeTicks > 0) {
        beams[writeIdx++] = bm;
      }
    }
    beams.length = writeIdx;
  }

  const arcs = state.weaponLightningArcs;
  if (arcs && arcs.length > 0) {
    let writeIdx = 0;
    for (let i = 0; i < arcs.length; i++) {
      const ar = arcs[i];
      if (ar.roomNodeId !== state.currentNodeId || ar.lifeTicks <= 0) continue;
      ar.lifeTicks -= 1;
      if (ar.lifeTicks > 0) {
        arcs[writeIdx++] = ar;
      }
    }
    arcs.length = writeIdx;
  }

  const warps = state.weaponWarpFlashes;
  if (warps && warps.length > 0) {
    let writeIdx = 0;
    for (let i = 0; i < warps.length; i++) {
      const wf = warps[i];
      if (wf.roomNodeId !== state.currentNodeId || wf.lifeTicks <= 0) continue;
      wf.lifeTicks -= 1;
      if (wf.lifeTicks > 0) {
        warps[writeIdx++] = wf;
      }
    }
    warps.length = writeIdx;
  }
}

export function stepProjectiles(state: SimState): void {
  const projs = state.projectiles;

  // Enforce hard upper bound to guarantee bounded memory & frame time
  if (projs.length > MAX_PROJECTILES) {
    projs.splice(0, projs.length - MAX_PROJECTILES);
  }

  // Step active player weapon ground hazards & beam trail decay first (player-first)
  stepWeaponHazardsAndBeams(state);

  // Reflect incoming enemy/frost projectiles during active melee swing arcs before player hit tests
  reflectEnemyProjectilesWithMelee(state);

  // Snapshot initial projectiles before stepping so submunition slot eviction inside
  // `reserveProjectileSlot` can never shift loop indices and skip surviving projectiles.
  const snapshot = projs.slice();
  // Pass 1: Step player projectiles first (favor-the-player same-tick tie-break so boss
  // kills / Phase 2 transitions clear enemy projectiles & hostile hazards before trade hits land).
  for (let i = 0; i < snapshot.length; i++) {
    const p = snapshot[i];
    if (p.owner === 'player' && p.lifeTicks > 0) {
      stepSingleProjectile(state, p);
    }
  }

  // Pass 2: Step remaining enemy & frost projectiles (any cleared mid-step already have lifeTicks = 0).
  for (let i = 0; i < snapshot.length; i++) {
    const p = snapshot[i];
    if (p.owner !== 'player' && p.lifeTicks > 0) {
      stepSingleProjectile(state, p);
    }
  }

  // Pass 3: Step hostile enemy ground hazards AFTER player projectiles so same-tick boss
  // kills / Phase 2 transitions clear boss pools before lethal trade damage can resolve.
  stepEnemyHazards(state);

  // Compact active `state.projectiles` in-place so consumed killing bullets and cleared shots never linger.
  let compactIdx = 0;
  for (let k = 0; k < state.projectiles.length; k++) {
    if (state.projectiles[k].lifeTicks > 0) {
      state.projectiles[compactIdx++] = state.projectiles[k];
    }
  }
  state.projectiles.length = compactIdx;
  pruneDeadEnemies(state);
}

export function stepStatusEffects(state: SimState): void {
  const enemies = state.enemies;
  for (let i = 0; i < enemies.length; i++) {
    const e = enemies[i];
    if (e.hp <= 0) continue;
    const st = e.status;

    if (st.burnTicks > 0) {
      st.burnTicks -= 1;
      if (st.burnTicks % 20 === 0) {
        applyDamageToEnemy(state, e, 4 + st.burnTier * 3, { element: 'burn' });
      }
      if (st.burnTicks === 0) st.burnTier = 0;
    }

    if (e.hp > 0 && st.acidTicks > 0) {
      st.acidTicks -= 1;
      if (st.acidTicks % 24 === 0) {
        applyDamageToEnemy(state, e, 3 + st.acidTier * 2.5, { element: 'acid' });
      }
      if (st.acidTicks === 0) st.acidTier = 0;
    }

    if (e.hp > 0 && st.radTicks > 0) {
      st.radTicks -= 1;
      if (st.radTicks % 25 === 0) {
        applyDamageToEnemy(state, e, 3 + st.radTier * 2, { element: 'radioactive' });
        // Radioactive contagion spreads to nearby foes
        for (let j = 0; j < enemies.length; j++) {
          const other = enemies[j];
          if (other.id === e.id || other.hp <= 0) continue;
          const dSq = (other.x - e.x) * (other.x - e.x) + (other.y - e.y) * (other.y - e.y);
          if (dSq <= 54 * 54 && other.status.radTicks < 60) {
            other.status.radTicks = 90;
            other.status.radTier = Math.max(other.status.radTier, 1);
          }
        }
      }
      if (st.radTicks === 0) st.radTier = 0;
    }

    if (st.freezeTicks > 0) {
      st.freezeTicks -= 1;
      if (st.freezeTicks === 0) st.freezeTier = 0;
    }

    if (e.hp > 0 && st.shockTicks > 0) {
      st.shockTicks -= 1;
      if (st.shockTicks % 30 === 0) {
        // Arc lightning to a nearby foe
        for (let j = 0; j < enemies.length; j++) {
          const other = enemies[j];
          if (other.id === e.id || other.hp <= 0) continue;
          const dSq = (other.x - e.x) * (other.x - e.x) + (other.y - e.y) * (other.y - e.y);
          if (dSq <= 68 * 68) {
            recordWeaponLightningArc(state, e.x, e.y, other.x, other.y, '#5ce1e6', 1.6, 7);
            applyDamageToEnemy(state, other, 6, { element: 'lightning' });
            break;
          }
        }
      }
    }

    // Entangler web snare: heavily slows movement while glowing web rings bind the target
    if (e.hp > 0 && (st.snareTicks ?? 0) > 0) {
      st.snareTicks = (st.snareTicks ?? 1) - 1;
      const keep = e.isBoss ? 0.55 : 0.25;
      e.x = e.prevX + (e.x - e.prevX) * keep;
      e.y = e.prevY + (e.y - e.prevY) * keep;
      e.vx *= keep;
      e.vy *= keep;
    }
  }
  pruneDeadEnemies(state);
}

export function collectPickupNow(state: SimState, pk: PickupState): boolean {
  const p = state.player;
  const runMods = computeRunModifiers(state.activeModifiers);
  const hpBonus = getSkillEffectValue(state.skillRanks, 'hp_pickup_bonus', 0, p.outcastId);
  const ammoMult = getSkillEffectValue(state.skillRanks, 'ammo_pickup_mult', 1, p.outcastId);

  switch (pk.kind) {
    case 'hp': {
      if (p.hp >= p.maxHp) return false;
      const rawHeal = pk.value + hpBonus;
      const heal = Math.max(1, Math.round(rawHeal * (runMods.valhallaHalvedHealing ? 0.5 : 1)));
      p.hp = Math.min(p.maxHp, p.hp + heal);
      state.events.push({ type: 'pickup_collect', kind: 'hp', x: pk.x, y: pk.y, label: `+${heal} HP` });
      state.events.push({ type: 'floating_text', x: pk.x, y: pk.y - 8, text: `+${heal} HP`, color: '#52b788' });
      return true;
    }
    case 'ammo': {
      const type: AmmoType = pk.ammoType ?? 1;
      if (type > 0 && p.ammo[type] >= p.maxAmmo[type]) return false;
      const gunillaAmmoBonus = p.outcastId === 'gunilla' ? 1.3 : 1;
      const gain = Math.max(4, Math.round(pk.value * ammoMult * gunillaAmmoBonus));
      if (type > 0) {
        p.ammo[type] = Math.min(p.maxAmmo[type], p.ammo[type] + gain);
      }
      state.events.push({ type: 'pickup_collect', kind: 'ammo', x: pk.x, y: pk.y, label: `+${gain} AMMO` });
      state.events.push({ type: 'floating_text', x: pk.x, y: pk.y - 8, text: `+${gain} AMMO`, color: '#ffbe0b' });
      return true;
    }
    case 'gold': {
      p.gold += pk.value;
      state.runStats.goldCollected = (state.runStats.goldCollected ?? 0) + pk.value;
      state.runStats.score += pk.value * 2;
      state.events.push({ type: 'pickup_collect', kind: 'gold', x: pk.x, y: pk.y, label: `+${pk.value}G` });
      return true;
    }
    case 'xp': {
      grantPlayerXp(state, pk.value);
      state.events.push({ type: 'pickup_collect', kind: 'xp', x: pk.x, y: pk.y, label: `+${pk.value} XP` });
      return true;
    }
    case 'mod': {
      const modId = pk.modId && MOD_BY_ID.has(pk.modId) ? pk.modId : pickRandomModForNode(state);
      const mDef = getModDef(modId);
      const activeWeapon = p.weapons[p.activeSlot];
      const modLimit = getWeaponModLimit(state.skillRanks, activeWeapon?.bonusSockets ?? 0);
      if (activeWeapon && activeWeapon.mods.length < modLimit) {
        activeWeapon.mods.push(modId);
        state.runStats.modsAttached += 1;
        const stats = computeEffectiveWeaponStats(
          getWeaponDef(activeWeapon.uniqueId),
          activeWeapon.mods,
          activeWeapon.golden,
          state.skillRanks,
          p.outcastId,
          activeWeapon.overclockLevel ?? 0,
          p.weaponTemperBonus ?? 0,
        );
        syncPlayerDerivedStats(state, stats);
        state.events.push({ type: 'pickup_collect', kind: 'mod', x: pk.x, y: pk.y, label: `+${mDef.name}` });
        state.events.push({ type: 'floating_text', x: pk.x, y: pk.y - 10, text: `+${mDef.name}`, color: mDef.accentColor });
        emitLokiComment(state, 'mod_attach');
        return true;
      }
      state.events.push({
        type: 'floating_text',
        x: pk.x,
        y: pk.y - 12,
        text: 'SOCKETS FULL!',
        color: '#ff9c2a',
        scale: 0.9,
      });
      return false;
    }
    case 'weapon': {
      const uniqueId = pk.weaponUniqueId ?? pickRandomWeaponForNode(state);
      const def = getWeaponDef(uniqueId);
      const targetSlot: 0 | 1 = p.weapons[1] === null ? 1 : p.activeSlot;
      const replaced = p.weapons[targetSlot];
      p.weapons[targetSlot] = {
        instanceId: state.nextEntityId++,
        uniqueId: def.uniqueId,
        golden: Boolean(pk.golden),
        mods: pk.mods ? [...pk.mods] : [],
        overheat: 0,
        overheatedLockTicks: 0,
        windup: 0,
        cooldownTicks: 0,
        burstRemaining: 0,
        burstTicks: 0,
        recoilOffset: 0,
        recoilAngle: 0,
        prevRecoilOffset: 0,
        prevRecoilAngle: 0,
        flashTicks: 0,
        kills: 0,
      };
      if (replaced) {
        // Player-dropped weapons carry value=0 so swapping back and forth cannot farm infinite ammo.
        const dropped = spawnPickup(state, 'weapon', pk.x, pk.y, {
          value: 0,
          weaponUniqueId: replaced.uniqueId,
          golden: replaced.golden,
          mods: [...replaced.mods],
          vx: 0,
          vy: 0,
          lifeTicks: 36000,
          excludeEvictId: pk.id,
        });
        if (!dropped && replaced.mods.length > 0) {
          for (let m = 0; m < replaced.mods.length; m++) {
            p.backpackMods.push(replaced.mods[m]);
          }
        }
      }
      if (def.ammoType !== 0 && pk.value > 0) {
        p.ammo[def.ammoType] = Math.min(p.maxAmmo[def.ammoType], p.ammo[def.ammoType] + 24);
      }
      const nextActive = p.weapons[p.activeSlot];
      if (nextActive) {
        const stats = computeEffectiveWeaponStats(
          getWeaponDef(nextActive.uniqueId),
          nextActive.mods,
          nextActive.golden,
          state.skillRanks,
          p.outcastId,
          nextActive.overclockLevel ?? 0,
          p.weaponTemperBonus ?? 0,
        );
        syncPlayerDerivedStats(state, stats);
      }
      state.events.push({ type: 'pickup_collect', kind: 'weapon', x: pk.x, y: pk.y, label: def.name });
      state.events.push({ type: 'floating_text', x: pk.x, y: pk.y - 12, text: def.name, color: '#00f5d4' });
      return true;
    }
    case 'chest_weapon': {
      if (pk.opened) return false;
      pk.opened = true;
      let wepId = pk.weaponUniqueId ?? pickRandomWeaponForNode(state);
      // Enforce guaranteed high-tier floor (e.g. Wave 3 Arena Victory Chest Tier 4+ or Mythic Hunt Tier 5-6)
      const effectiveMinTier = Math.max(
        pk.minWeaponTier ?? 0,
        runMods.mythicJuggernauts ? 5 : 0,
      );
      if (effectiveMinTier > 0) {
        const curDef = getWeaponDef(wepId);
        if (curDef.weaponTier < effectiveMinTier) {
          const highPool = WEAPONS.filter((w) => w.weaponTier >= effectiveMinTier);
          if (highPool.length > 0) wepId = pick(state, highPool).uniqueId;
        }
      }
      spawnPickup(state, 'weapon', pk.x + 8, pk.y, {
        weaponUniqueId: wepId,
        golden: pk.golden,
        mods: pk.mods && pk.mods.length > 0 ? [...pk.mods] : undefined,
      });
      spawnPickup(state, 'gold', pk.x - 8, pk.y, {
        value: runMods.greedMimicAmbush ? 42 : 25,
      });
      // Run Modifier `mod_greed_of_midgard`: mimic-chest ambush risk + gilded bonus gold
      if (runMods.greedMimicAmbush && state.enemies.length < MAX_ENEMIES && chance(state, 0.38)) {
        const mimic = createEnemyState(state, 'weaponmimic', pk.x, pk.y + 10);
        mimic.aiState = 'chase';
        state.enemies.push(mimic);
        state.events.push({ type: 'floating_text', x: pk.x, y: pk.y - 22, text: 'GREED MIMIC!', color: '#ff4d6d', scale: 1.15 });
      }
      state.events.push({ type: 'pickup_collect', kind: 'chest_weapon', x: pk.x, y: pk.y, label: 'WEAPON CHEST' });
      state.events.push({
        type: 'floating_text',
        x: pk.x,
        y: pk.y - 14,
        text: (pk.minWeaponTier ?? 0) >= 4 ? 'CHAMPION CHEST!' : 'WEAPON CHEST!',
        color: (pk.minWeaponTier ?? 0) >= 4 ? '#ffd700' : '#00f5d4',
      });
      return false;
    }
    case 'chest_mod': {
      if (pk.opened) return false;
      pk.opened = true;
      const modId = pickRandomModForNode(state);
      spawnPickup(state, 'mod', pk.x + 8, pk.y, { modId });
      spawnPickup(state, 'gold', pk.x - 8, pk.y, {
        value: runMods.greedMimicAmbush ? 36 : 20,
      });
      if (runMods.greedMimicAmbush && state.enemies.length < MAX_ENEMIES && chance(state, 0.38)) {
        const mimic = createEnemyState(state, 'modmimic', pk.x, pk.y + 10);
        mimic.aiState = 'chase';
        state.enemies.push(mimic);
        state.events.push({ type: 'floating_text', x: pk.x, y: pk.y - 22, text: 'GREED MIMIC!', color: '#ff4d6d', scale: 1.15 });
      }
      state.events.push({ type: 'pickup_collect', kind: 'chest_mod', x: pk.x, y: pk.y, label: 'MOD CHEST' });
      state.events.push({ type: 'floating_text', x: pk.x, y: pk.y - 14, text: 'MOD CHEST!', color: '#c77dff' });
      return false;
    }
    case 'chest_gold': {
      if (pk.opened) return false;
      pk.opened = true;
      const coinCount = runMods.greedMimicAmbush ? 6 : 4;
      for (let k = 0; k < coinCount; k++) {
        spawnPickup(state, 'gold', pk.x, pk.y, { value: 20 + state.act * 10 });
      }
      if (runMods.greedMimicAmbush && state.enemies.length < MAX_ENEMIES && chance(state, 0.38)) {
        const mimic = createEnemyState(state, 'moneymimic', pk.x, pk.y + 10);
        mimic.aiState = 'chase';
        state.enemies.push(mimic);
        state.events.push({ type: 'floating_text', x: pk.x, y: pk.y - 22, text: 'GREED MIMIC!', color: '#ff4d6d', scale: 1.15 });
      }
      state.events.push({ type: 'pickup_collect', kind: 'chest_gold', x: pk.x, y: pk.y, label: 'GOLD CHEST' });
      state.events.push({ type: 'floating_text', x: pk.x, y: pk.y - 14, text: 'TREASURE!', color: '#ffd700' });
      return false;
    }
  }
}

/**
 * Returns the closest interactive loose floor weapon or mod pickup within
 * reach (`player.radius + FLOOR_INTERACT_RADIUS`), tie-breaking by lowest `id`.
 */
export function findNearestFloorInteractable(
  state: SimState,
  extraRadius = FLOOR_INTERACT_RADIUS,
): PickupState | null {
  const p = state.player;
  const maxDist = p.radius + extraRadius;
  let best: PickupState | null = null;
  let bestDist = Infinity;

  for (let i = 0; i < state.pickups.length; i++) {
    const pk = state.pickups[i];
    if (pk.kind !== 'weapon' && pk.kind !== 'mod') continue;
    if (pk.kind === 'weapon' && pk.weaponUniqueId === undefined) continue;
    if (pk.kind === 'mod' && !pk.modId) continue;
    const d = Math.hypot(pk.x - p.x, pk.y - p.y);
    if (d <= maxDist && (d < bestDist - 1e-6 || (Math.abs(d - bestDist) <= 1e-6 && best !== null && pk.id < best.id))) {
      bestDist = d;
      best = pk;
    }
  }
  return best;
}

export interface ModDetachTarget {
  targetKind: 'ground_weapon' | 'active_weapon';
  pickupId?: number;
  modId: string;
  x: number;
  y: number;
}

/**
 * Resolves the deterministic hold-to-detach (`[F]`) target: prefers the closest
 * dropped floor weapon carrying attached mods; otherwise targets the player's
 * currently equipped active weapon if modded.
 */
export function findModDetachTarget(state: SimState): ModDetachTarget | null {
  const p = state.player;
  const maxDist = p.radius + FLOOR_INTERACT_RADIUS;
  let bestGround: PickupState | null = null;
  let bestDist = Infinity;

  for (let i = 0; i < state.pickups.length; i++) {
    const pk = state.pickups[i];
    if (pk.kind !== 'weapon' || !pk.mods || pk.mods.length === 0) continue;
    const d = Math.hypot(pk.x - p.x, pk.y - p.y);
    if (d <= maxDist && (d < bestDist - 1e-6 || (Math.abs(d - bestDist) <= 1e-6 && bestGround !== null && pk.id < bestGround.id))) {
      bestDist = d;
      bestGround = pk;
    }
  }

  if (bestGround && bestGround.mods && bestGround.mods.length > 0) {
    return {
      targetKind: 'ground_weapon',
      pickupId: bestGround.id,
      modId: bestGround.mods[bestGround.mods.length - 1],
      x: bestGround.x,
      y: bestGround.y,
    };
  }

  const active = p.weapons[p.activeSlot];
  if (active && active.mods.length > 0) {
    return {
      targetKind: 'active_weapon',
      modId: active.mods[active.mods.length - 1],
      x: p.x,
      y: p.y,
    };
  }

  return null;
}

function stepHoldModDetach(state: SimState, input: InputFrame): void {
  const p = state.player;
  if (!input.detachModHeld) {
    p.modDetach = null;
    return;
  }

  const target = findModDetachTarget(state);
  if (!target) {
    p.modDetach = null;
    return;
  }

  const cur = p.modDetach;
  if (
    cur &&
    cur.targetKind === target.targetKind &&
    cur.pickupId === target.pickupId &&
    cur.modId === target.modId
  ) {
    cur.ticksHeld += 1;
    cur.x = target.x;
    cur.y = target.y;
  } else {
    p.modDetach = {
      targetKind: target.targetKind,
      pickupId: target.pickupId,
      modId: target.modId,
      ticksHeld: 1,
      requiredTicks: MOD_DETACH_HOLD_TICKS,
      x: target.x,
      y: target.y,
    };
  }

  const activeDetach = p.modDetach;
  if (!activeDetach || activeDetach.ticksHeld < activeDetach.requiredTicks) {
    return;
  }

  // Pop mod cleanly onto the floor as a live interactive mod pickup
  let detachedModId: string | undefined;
  let originX = target.x;
  let originY = target.y;

  if (target.targetKind === 'ground_weapon' && target.pickupId !== undefined) {
    const pk = state.pickups.find((item) => item.id === target.pickupId);
    if (pk && pk.mods && pk.mods.length > 0) {
      detachedModId = pk.mods.pop();
      originX = pk.x;
      originY = pk.y;
    }
  } else {
    const active = p.weapons[p.activeSlot];
    if (active && active.mods.length > 0) {
      detachedModId = active.mods.pop();
      originX = p.x;
      originY = p.y;
      const stats = computeEffectiveWeaponStats(
        getWeaponDef(active.uniqueId),
        active.mods,
        active.golden,
        state.skillRanks,
        p.outcastId,
        active.overclockLevel ?? 0,
        p.weaponTemperBonus ?? 0,
      );
      syncPlayerDerivedStats(state, stats);
    }
  }

  p.modDetach = null;
  if (!detachedModId) return;

  const mDef = getModDef(detachedModId);
  const popAngle = nextRange(state, 0, Math.PI * 2);
  const popX = originX + Math.cos(popAngle) * 16;
  const popY = originY + Math.sin(popAngle) * 14;
  const spawned = spawnPickup(state, 'mod', popX, popY, {
    modId: detachedModId,
    vx: Math.cos(popAngle) * 0.9,
    vy: Math.sin(popAngle) * 0.9,
    lifeTicks: 36000,
    excludeEvictId: target.pickupId,
  });
  if (!spawned) {
    // Guarantee zero mod destruction even if all MAX_PICKUPS slots hold unopened chests
    p.backpackMods.push(detachedModId);
  }

  const fxX = spawned ? spawned.x : originX;
  const fxY = spawned ? spawned.y : originY;
  state.events.push({
    type: 'mod_detached',
    x: fxX,
    y: fxY,
    modId: detachedModId,
    color: mDef.accentColor,
  });
  state.events.push({
    type: 'floating_text',
    x: fxX,
    y: fxY - 14,
    text: spawned ? `DETACHED ${mDef.name}` : `STASHED ${mDef.name}`,
    color: mDef.accentColor,
    scale: 0.9,
  });
}

export function stepPickups(state: SimState, input: InputFrame): void {
  const p = state.player;
  const activeWeapon = p.weapons[p.activeSlot];
  const activeStats = activeWeapon
    ? computeEffectiveWeaponStats(
        getWeaponDef(activeWeapon.uniqueId),
        activeWeapon.mods,
        activeWeapon.golden,
        state.skillRanks,
        p.outcastId,
        activeWeapon.overclockLevel ?? 0,
        p.weaponTemperBonus ?? 0,
      )
    : null;

  const skillRange = getSkillEffectValue(state.skillRanks, 'pickup_range_mult', 1, p.outcastId);
  const magnetRadius = 56 * skillRange * (activeStats?.pickupRangeMult ?? 1);

  const nearestInteractId = input.interactPressed
    ? (findNearestFloorInteractable(state)?.id ?? -1)
    : -1;

  const initialPickups = state.pickups.slice();
  const removePickup = (target: PickupState): void => {
    const idx = state.pickups.indexOf(target);
    if (idx >= 0) {
      state.pickups.splice(idx, 1);
    }
  };

  for (let i = 0; i < initialPickups.length; i++) {
    const pk = initialPickups[i];
    if (!state.pickups.includes(pk)) continue;
    pk.prevX = pk.x;
    pk.prevY = pk.y;
    pk.lifeTicks -= 1;
    if (pk.lifeTicks <= 0) {
      removePickup(pk);
      continue;
    }

    // Velocity damping + tilemap bounds containment
    if (Math.abs(pk.vx) > 0.05 || Math.abs(pk.vy) > 0.05) {
      const res = resolveCircleVsTilemap(state.map, pk.x, pk.y, pk.vx, pk.vy, 5, false);
      pk.x = res.x;
      pk.y = res.y;
      pk.vx = res.vx * 0.84;
      pk.vy = res.vy * 0.84;
    }

    const dx = p.x - pk.x;
    const dy = p.y - pk.y;
    const dist = Math.hypot(dx, dy);

    const isChest = pk.kind.startsWith('chest_');
    const pkAmmoType = pk.kind === 'ammo' ? (pk.ammoType ?? 1) : 0;
    const canAutoCollect =
      pk.kind === 'gold' ||
      pk.kind === 'xp' ||
      (pk.kind === 'hp' && p.hp < p.maxHp) ||
      (pk.kind === 'ammo' && pkAmmoType > 0 && p.ammo[pkAmmoType] < p.maxAmmo[pkAmmoType]);

    // Magnet pull toward player for needed consumable/currency pickups (leave full HP/ammo waiting on floor).
    // Once a combat room is cleared, sweep loose gold & XP across the entire room so fast clears never forfeit currency.
    const isRoomClearCurrencySweep =
      state.screenMode === 'combat' &&
      state.map.exitUnlocked &&
      state.enemies.length === 0 &&
      (pk.kind === 'gold' || pk.kind === 'xp');
    const isUrgentAmmo =
      pk.kind === 'ammo' &&
      pkAmmoType > 0 &&
      p.ammo[pkAmmoType] < Math.max(10, p.maxAmmo[pkAmmoType] * 0.25);
    const effectiveMagnetRadius = isRoomClearCurrencySweep
      ? 2400
      : isUrgentAmmo
        ? magnetRadius * 2.1
        : magnetRadius;
    if (canAutoCollect && dist < effectiveMagnetRadius && dist > 1) {
      const pull = isRoomClearCurrencySweep
        ? 8.5
        : Math.min(6.2, 1.8 + (1 - dist / effectiveMagnetRadius) * 4.4);
      pk.x += (dx / dist) * pull;
      pk.y += (dy / dist) * pull;
    }

    if (canAutoCollect && dist <= p.radius + 10) {
      if (collectPickupNow(state, pk)) {
        removePickup(pk);
      }
    } else if (isChest && !pk.opened && dist <= p.radius + 18) {
      collectPickupNow(state, pk);
    } else if (pk.kind === 'weapon' && pk.id === nearestInteractId) {
      // Remove the picked-up weapon first so the swapped-out weapon reclaims its slot
      // even when MAX_PICKUPS is saturated with golden/modded weapons.
      const prevIdx = state.pickups.indexOf(pk);
      if (prevIdx >= 0) state.pickups.splice(prevIdx, 1);
      if (!collectPickupNow(state, pk) && prevIdx >= 0) {
        state.pickups.splice(prevIdx, 0, pk);
      }
    } else if (pk.kind === 'mod' && pk.id === nearestInteractId) {
      if (collectPickupNow(state, pk)) {
        removePickup(pk);
      }
    }
  }

  // Process deterministic hold-to-detach ([F]) over ground weapon or active gun
  stepHoldModDetach(state, input);
}

export function checkPlayerLavaHazard(state: SimState): void {
  const p = state.player;
  if (p.isInvisible) return;
  if (state.tick % 24 !== 0) return;
  const tx = Math.floor(p.x / state.map.tileSize);
  const ty = Math.floor(p.y / state.map.tileSize);
  if (tx > 0 && ty > 0 && tx < state.map.width - 1 && ty < state.map.height - 1) {
    const kind = state.map.tiles[ty * state.map.width + tx] as TileKind;
    if (kind === TileKind.Lava) {
      applyDamageToPlayer(state, 10, p.x, p.y, 'burn');
    }
  }
}
