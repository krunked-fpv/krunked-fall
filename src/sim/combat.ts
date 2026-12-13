// ============================================================================
// KRUNKEDFALL — Combat Physics, Swept Projectiles, Statuses, Gore & Loot
// ============================================================================
// Handles swept projectile stepping, all 6 elemental status effects, crits,
// overkill sprite-split detection, micro-hitstop, XP/leveling, and drops.

import {
  TileKind,
  type AmmoType,
  type BossId,
  type ElementType,
  type EnemyDef,
  type EnemyState,
  type InputFrame,
  type KillTierBreakdown,
  type PickupState,
  type ProjectileState,
  type SimState,
  type StatusEffects,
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
import { chance, nextInt, nextRange, pick } from './rng.js';
import {
  EXPLOSIVE_BARREL_DAMAGE,
  EXPLOSIVE_BARREL_MAX_SELF_DAMAGE,
  EXPLOSIVE_BARREL_RADIUS,
  damageTile,
  damageTilesInRadius,
  findNearestWalkablePos,
  setBarrelDetonationHandler,
} from './tilemap.js';
import { onBossDefeated, transitionBossToPhase2 } from './bosses.js';

export const MAX_PROJECTILES = 300;
export const MAX_PLAYER_RANGED_PROJECTILES = 210;
export const MAX_ENEMIES = 64;
export const MAX_PICKUPS = 96;

/**
 * Reserves a bounded slot in `state.projectiles` (strictly `<= MAX_PROJECTILES`)
 * so high-volume player bullet spam never starves enemy/boss/Fimbulwinter shots
 * or critical player melee slashes / emergency gun-butt bashes.
 */
export function reserveProjectileSlot(
  state: SimState,
  priority: 'critical' | 'enemy' | 'player',
): boolean {
  const projs = state.projectiles;
  if (priority === 'critical' || priority === 'enemy') {
    if (projs.length < MAX_PROJECTILES) return true;
    const evictIdx = projs.findIndex((pr) => pr.owner === 'player' && !pr.isMelee);
    if (evictIdx >= 0) {
      projs.splice(evictIdx, 1);
      return true;
    }
    return false;
  }

  // priority === 'player': cap non-melee player bullets at MAX_PLAYER_RANGED_PROJECTILES
  // (recycling oldest player bullet) so >= 90 slots stay open for enemy/boss/frost shots.
  let playerRangedCount = 0;
  let oldestPlayerIdx = -1;
  for (let i = 0; i < projs.length; i++) {
    const pr = projs[i];
    if (pr.owner === 'player' && !pr.isMelee) {
      if (oldestPlayerIdx < 0) oldestPlayerIdx = i;
      playerRangedCount += 1;
    }
  }
  if (playerRangedCount >= MAX_PLAYER_RANGED_PROJECTILES) {
    if (oldestPlayerIdx >= 0) {
      projs.splice(oldestPlayerIdx, 1);
      return true;
    }
    return false;
  }
  if (projs.length < MAX_PROJECTILES) {
    return true;
  }
  if (oldestPlayerIdx >= 0) {
    projs.splice(oldestPlayerIdx, 1);
    return true;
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
  };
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
  const connoisseur = getSkillEffectValue(state.skillRanks, 'loot_quality_bonus', 0);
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
  const connoisseur = getSkillEffectValue(state.skillRanks, 'loot_quality_bonus', 0);
  const bonusQuality = runMods.dropQualityBonus + connoisseur;
  const maxTier =
    node.act >= 3 || state.loopCount > 0 || bonusQuality >= 0.45
      ? 3
      : node.act >= 2
        ? 3
        : 2;
  const pool = MODS.filter((m) => m.tier <= maxTier);
  let chosen = pool.length > 0 ? pick(state, pool) : pick(state, MODS);
  if (bonusQuality > 0 && chance(state, Math.min(0.9, bonusQuality * 1.4))) {
    const elevatedPool = MODS.filter((m) => m.tier <= Math.min(3, maxTier + 1));
    if (elevatedPool.length > 0) {
      const candidate = pick(state, elevatedPool);
      if (candidate.tier >= chosen.tier) {
        chosen = candidate;
      }
    }
  }
  return chosen.id;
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
  // Invulnerable during boss Phase 1 -> Phase 2 transformation
  if (enemy.aiState === 'phase_shift') return 0;

  const p = state.player;
  const def = getEnemyDef(enemy.defId);
  const element = resolvePrimaryElement(opts);

  let dmg = rawDamage;

  // Elemental resistance check
  if (element !== 'none' && def.elementResist === element) {
    dmg *= 0.6;
  }

  // Acid armor shred: increases incoming damage by 25% and ignores armor
  const effectiveArmor = enemy.status.acidTicks > 0 ? 0 : enemy.armor;
  if (enemy.status.acidTicks > 0) {
    dmg *= 1.25;
  }

  // Boss reflection resistance & rolling 0.5s salvo diminishing returns so point-blank
  // melee reflection / Horn Shield volleys stay rewarding without sub-4s boss phase melts.
  const isBossReflected = Boolean(enemy.isBoss && opts.isDeflected);
  if (isBossReflected) {
    dmg *= BOSS_REFLECT_DAMAGE_RESIST;
  }

  // Britta Metal Berserk damage amplification (skip on boss-reflected orbs to avoid multiplicative melt spikes)
  if (p.outcastId === 'britta' && p.powerActiveTicks > 0 && !isBossReflected) {
    const berserkMult = getSkillEffectValue(state.skillRanks, 'berserk_damage_mult', 1.25);
    dmg *= berserkMult;
  }

  // Crit calculation (base 5% + Crit King + Gustaf Shadow Execution guaranteed 4x)
  let isCrit = Boolean(opts.forceCrit);
  let critMult = opts.critMultOverride ?? 1.75;

  if (
    !isBossReflected &&
    p.outcastId === 'gustaf' &&
    p.powerActiveTicks > 0 &&
    p.isInvisible &&
    !opts.preserveStealth &&
    (opts.fromProjectile || opts.isMelee)
  ) {
    isCrit = true;
    const shadowSkill = getSkillEffectValue(state.skillRanks, 'shadow_strike_mult', 1);
    critMult = Math.max(4.0, 4.0 * (shadowSkill > 1 ? shadowSkill * 0.55 : 1));
    p.isInvisible = false; // Direct Shadow Execution weapon strike breaks stealth on huge crit
  } else if (!isCrit && !isBossReflected) {
    const baseCrit =
      0.05 +
      (p.shopCritBonus ?? 0) +
      (opts.critChanceBonus ?? getSkillEffectValue(state.skillRanks, 'crit_chance_add', 0));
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
    (isCrit || element === 'explosive' || opts.isMelee)
  ) {
    dmg *= 1.3;
  }

  // Reward tactical follow-ups: post-dash ambush shots (1.28x) and flank/back hits (1.25x)
  let tacticalTag: 'dash' | 'flank' | null = null;
  if (!opts.isDeflected && (opts.fromProjectile || opts.isMelee) && enemy.defId !== 'training_dummy') {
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
  enemy.hp -= finalDamage;
  enemy.hitFlashTicks = 4;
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

  p.damageDealt += finalDamage;
  if (opts.fromProjectile) {
    p.shotsHit += 1;
  }

  // Build Power ultimate charge (keep boss-reflected orbs modest so deflecting a ring cannot loop ultimates)
  if (p.powerActiveTicks <= 0) {
    const chargeMult = isBossReflected ? 0.04 : 0.14;
    const chargeGain = Math.max(1, finalDamage * chargeMult);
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
    const healOnHit = getSkillEffectValue(state.skillRanks, 'berserk_heal_on_hit', 0);
    if (healOnHit > 0 && chance(state, 0.35)) {
      p.hp = Math.min(p.maxHp, p.hp + healOnHit);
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

  // Apply elemental status effects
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
    if (enemy.isBoss && enemy.bossPhase === 1 && enemy.bossId) {
      transitionBossToPhase2(state, enemy);
    } else {
      const isDirectPlayerKill = Boolean(opts.weaponUniqueId !== undefined || opts.isMelee);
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
  const activeWeapon = p.weapons[p.activeSlot];
  if (activeWeapon) {
    activeWeapon.kills += 1;
    // Killing Spree skill shaves cooldown on kill
    const killCdr = getSkillEffectValue(state.skillRanks, 'kill_cooldown_refund', 0);
    if (killCdr > 0 && activeWeapon.cooldownTicks > 0) {
      activeWeapon.cooldownTicks = Math.max(
        0,
        Math.floor(activeWeapon.cooldownTicks * (1 - killCdr)),
      );
    }
  }

  // Bonus Power charge on kill
  if (p.powerActiveTicks <= 0) {
    p.powerCharge = Math.min(p.powerChargeRequired, p.powerCharge + (enemy.isBoss ? 50 : 8));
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

  // Handle split-on-death enemies (e.g., Draug -> Draug Limbs, Roach Eggs -> Roaches)
  if (def.splitsOnDeath && (def.splitCount ?? 0) > 0 && state.enemies.length < MAX_ENEMIES - 4) {
    const count = Math.min(def.splitCount!, 4);
    for (let i = 0; i < count; i++) {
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

  // Drops: XP, Gold, Ammo, HP, Weapons, Mods (paced so 2-3 Act 1 rooms fund Bazaar weapon + boon/mod & Level 2-3)
  const actGoldMult = state.act <= 1 ? 1.28 : state.act === 2 ? 1.15 : 1.0;
  const actXpMult = state.act <= 1 ? 1.12 : state.act === 2 ? 1.05 : 1.0;
  const goldMult =
    getSkillEffectValue(state.skillRanks, 'gold_gain_mult', 1) *
    actGoldMult *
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
          ).ammoCost,
        )
      : 1;
  const isLowAmmo =
    activeAmmoType !== null &&
    (p.ammo[activeAmmoType] < minActiveAmmoCost ||
      p.ammo[activeAmmoType] < p.maxAmmo[activeAmmoType] * 0.4);
  const isDryAmmo = activeAmmoType !== null && p.ammo[activeAmmoType] < minActiveAmmoCost;

  const ammoDropMult = getSkillEffectValue(state.skillRanks, 'ammo_drop_mult', 1);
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

  const wepDropMult = getSkillEffectValue(state.skillRanks, 'weapon_drop_mult', 1);
  if (def.archetype === 'mimic' || chance(state, Math.min(0.5, 0.15 * wepDropMult))) {
    spawnPickup(state, 'weapon', enemy.x, enemy.y, {
      weaponUniqueId: pickRandomWeaponForNode(state),
      mods: chance(state, 0.35) ? [pickRandomModForNode(state)] : undefined,
    });
  }

  if (def.archetype === 'mimic' || chance(state, 0.16)) {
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

  // Elemental immunity check from equipped weapon mods
  const activeWeapon = p.weapons[p.activeSlot];
  if (activeWeapon && element !== 'none') {
    const stats = computeEffectiveWeaponStats(
      getWeaponDef(activeWeapon.uniqueId),
      activeWeapon.mods,
      activeWeapon.golden,
      state.skillRanks,
    );
    if (stats.elementImmunities.includes(element)) {
      state.events.push({
        type: 'floating_text',
        x: p.x,
        y: p.y - 12,
        text: 'IMMUNE',
        color: '#72efdd',
      });
      return false;
    }
  }

  let remaining = Math.max(1, Math.round(rawDamage - p.armor));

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
    const cdr = getSkillEffectValue(state.skillRanks, 'counterattack_cdr', 0);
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
    const reviveRatio = getSkillEffectValue(state.skillRanks, 'second_chance_ratio', 0);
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
      const selfResist = getSkillEffectValue(state.skillRanks, 'self_damage_resist', 0);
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
      const nextSpeed = Math.max(7.5, Math.min(22, curSpeed * 1.45));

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
      ep.lifeTicks = Math.max(ep.lifeTicks, 75);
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

function stepSingleProjectile(state: SimState, p: ProjectileState): void {
  const enemies = state.enemies;
  const player = state.player;

  p.prevX = p.x;
  p.prevY = p.y;
  p.lifeTicks -= 1;

  if (p.lifeTicks <= 0) {
    return;
  }

  // Heatseeking / homing steering
  if (p.heatseekingRate > 0) {
    let targetX: number | null = null;
    let targetY: number | null = null;

    if (p.owner === 'player') {
      let bestDistSq = 280 * 280;
      for (let j = 0; j < enemies.length; j++) {
        const e = enemies[j];
        if (e.hp <= 0 || e.aiState === 'phase_shift') continue;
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
      const maxTurn = Math.min(0.32, p.heatseekingRate * 0.014);
      const nextAngle = curAngle + Math.max(-maxTurn, Math.min(maxTurn, diff));
      p.vx = Math.cos(nextAngle) * curSpeed;
      p.vy = Math.sin(nextAngle) * curSpeed;
    }
  }

  const nx = p.x + p.vx;
  const ny = p.y + p.vy;

  // 1. Continuous swept DDA tilemap intersection (zero wall tunneling at any speed)
  const wallHit = p.isMelee
    ? null
    : sweepProjectileVsTilemap(state.map, p.x, p.y, nx, ny, p.radius, p.ethereal);
  const maxEntityT = wallHit ? wallHit.t : 1.0;

  let alive = true;
  let consumedByEntity = false;

  // 2. Continuous swept segment-vs-circle entity intersection
  if (p.owner === 'player') {
    // Melee cleave also damages destructible crates/walls along its reach
    if (p.isMelee) {
      damageTilesInRadius(state, nx, ny, Math.max(10, p.radius), Math.max(8, p.damage * 0.45));
    }

    // Collect all intersected enemies in parametric order along segment
    const hits: Array<{ enemy: EnemyState; t: number; hx: number; hy: number }> = [];
    for (let j = 0; j < enemies.length; j++) {
      const e = enemies[j];
      if (e.hp <= 0 || hasHitEnemy(p, e.id)) continue;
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
        hits.push({ enemy: e, t: hit.t, hx: hit.x, hy: hit.y });
      }
    }

    if (hits.length > 1) {
      hits.sort((a, b) => a.t - b.t);
    }

    const speedLen = Math.hypot(p.vx, p.vy) || 1;
    const dirX = p.vx / speedLen;
    const dirY = p.vy / speedLen;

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
      applyDamageToEnemy(state, h.enemy, p.damage, {
        dirX,
        dirY,
        knockback: (p.isDeflected ? 5.2 : p.isMelee ? 4.4 : rangedKb) * (p.knockbackMult ?? 1),
        isMelee: p.isMelee,
        isDeflected: p.isDeflected,
        fromProjectile: true,
        lifestealChance: p.lifestealChance,
        burnTier: p.burnTier,
        freezeTier: p.freezeTier,
        acidTier: p.acidTier,
        radioactiveTier: p.radioactiveTier,
        lightningTier: p.lightningTier,
        goldDropBonus: p.goldDropBonus,
        weaponUniqueId: p.weaponUniqueId,
      });

      // Explosive or Ragnarok Nova impact detonation
      if (p.explosiveTier > 0 || p.ragnarokNova) {
        const blastR = (p.ragnarokNova ? 68 : 34 + p.explosiveTier * 12) * Math.min(1.6, Math.max(0.8, p.scale));
        const blastDmg = p.ragnarokNova ? p.damage * 1.15 : p.damage * (0.55 + p.explosiveTier * 0.2);
        const activeWep = player.weapons[player.activeSlot];
        const activeStats = activeWep
          ? computeEffectiveWeaponStats(getWeaponDef(activeWep.uniqueId), activeWep.mods, activeWep.golden, state.skillRanks)
          : null;
        triggerExplosion(
          state,
          h.hx,
          h.hy,
          blastR,
          blastDmg,
          p.ragnarokNova ? 'burn' : p.lightningTier > 0 ? 'lightning' : 'explosive',
          'player',
          Boolean(p.selfDamageImmune || activeStats?.selfDamageImmune),
        );
      }

      // Chain-jump lightning/hunter redirection onto another nearby target
      if (p.chainJump) {
        let nextTarget: EnemyState | null = null;
        let bestDSq = 145 * 145;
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
          p.x = h.hx;
          p.y = h.hy;
          p.vx = Math.cos(ang) * spd;
          p.vy = Math.sin(ang) * spd;
          p.chainJump = false; // jump once cleanly per shot unless pierce remains
          p.lifeTicks = Math.max(p.lifeTicks, 24);
          consumedByEntity = true;
          break;
        }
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
      if (player.outcastId === 'leifi' && player.abilityActiveTicks > 0) {
        const reflectMult = getSkillEffectValue(state.skillRanks, 'horn_shield_reflect_mult', 1.75);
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
          text: 'REFLECT!',
          color: '#ff9f1c',
        });
        consumedByEntity = true;
      } else if (!player.isInvisible) {
        // Fimbulwinter anti-camping frost crystals deal true environmental damage so
        // mod_immunity_ice protects against Skadi & ice mobs without defeating Fimbulwinter.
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
        applyDamageToPlayer(state, p.damage, p.x, p.y, elem, killerInfo);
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

    // Damage destructible interior walls & crates (cover crates soak several enemy salvos cleanly)
    const wallDmg =
      p.explosiveTier > 0 || p.damageType === 1
        ? Math.max(35, p.damage * 1.4)
        : p.owner === 'enemy' || p.owner === 'frost'
          ? Math.max(5, p.damage * 0.45)
          : Math.max(8, p.damage * 0.65);
    damageTile(state, wallHit.tileX, wallHit.tileY, wallDmg);

    if (p.explosiveTier > 0 || p.ragnarokNova) {
      const blastR = p.ragnarokNova ? 64 : 36 + p.explosiveTier * 12;
      const activeWep = player.weapons[player.activeSlot];
      const activeStats = activeWep
        ? computeEffectiveWeaponStats(getWeaponDef(activeWep.uniqueId), activeWep.mods, activeWep.golden, state.skillRanks)
        : null;
      triggerExplosion(
        state,
        wallHit.x,
        wallHit.y,
        blastR,
        p.damage * 0.8,
        p.ragnarokNova ? 'burn' : 'explosive',
        p.owner === 'player' ? 'player' : 'enemy',
        Boolean(p.selfDamageImmune || activeStats?.selfDamageImmune),
      );
    }

    if (p.bouncesLeft > 0) {
      p.bouncesLeft -= 1;
      // Reflect velocity across hit surface normal
      const dot = p.vx * wallHit.normalX + p.vy * wallHit.normalY;
      p.vx = p.vx - 2 * dot * wallHit.normalX;
      p.vy = p.vy - 2 * dot * wallHit.normalY;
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

export function stepProjectiles(state: SimState): void {
  const projs = state.projectiles;

  // Enforce hard upper bound to guarantee bounded memory & frame time
  if (projs.length > MAX_PROJECTILES) {
    projs.splice(0, projs.length - MAX_PROJECTILES);
  }

  // Reflect incoming enemy/frost projectiles during active melee swing arcs before player hit tests
  reflectEnemyProjectilesWithMelee(state);

  const initialLen = projs.length;
  // Pass 1: Step player projectiles first (favor-the-player same-tick tie-break so boss
  // kills / Phase 2 transitions clear enemy projectiles before same-tick trade hits can land).
  for (let i = 0; i < initialLen; i++) {
    const p = projs[i];
    if (p.owner === 'player') {
      stepSingleProjectile(state, p);
    }
  }

  // Pass 2: Step remaining enemy & frost projectiles (any cleared mid-step already have lifeTicks = 0).
  for (let i = 0; i < initialLen; i++) {
    const p = projs[i];
    if (p.owner !== 'player') {
      stepSingleProjectile(state, p);
    }
  }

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
            applyDamageToEnemy(state, other, 6, { element: 'lightning' });
            break;
          }
        }
      }
    }
  }
  pruneDeadEnemies(state);
}

export function collectPickupNow(state: SimState, pk: PickupState): boolean {
  const p = state.player;
  const hpBonus = getSkillEffectValue(state.skillRanks, 'hp_pickup_bonus', 0);
  const ammoMult = getSkillEffectValue(state.skillRanks, 'ammo_pickup_mult', 1);

  switch (pk.kind) {
    case 'hp': {
      if (p.hp >= p.maxHp) return false;
      const heal = Math.round(pk.value + hpBonus);
      p.hp = Math.min(p.maxHp, p.hp + heal);
      state.events.push({ type: 'pickup_collect', kind: 'hp', x: pk.x, y: pk.y, label: `+${heal} HP` });
      state.events.push({ type: 'floating_text', x: pk.x, y: pk.y - 8, text: `+${heal} HP`, color: '#52b788' });
      return true;
    }
    case 'ammo': {
      const type: AmmoType = pk.ammoType ?? 1;
      if (type > 0 && p.ammo[type] >= p.maxAmmo[type]) return false;
      const gain = Math.max(4, Math.round(pk.value * ammoMult));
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
      const modLimit = getWeaponModLimit(state.skillRanks);
      if (activeWeapon && activeWeapon.mods.length < modLimit) {
        activeWeapon.mods.push(modId);
        state.runStats.modsAttached += 1;
        const stats = computeEffectiveWeaponStats(
          getWeaponDef(activeWeapon.uniqueId),
          activeWeapon.mods,
          activeWeapon.golden,
          state.skillRanks,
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
      const wepId = pickRandomWeaponForNode(state);
      spawnPickup(state, 'weapon', pk.x + 8, pk.y, { weaponUniqueId: wepId });
      spawnPickup(state, 'gold', pk.x - 8, pk.y, { value: 25 });
      state.events.push({ type: 'pickup_collect', kind: 'chest_weapon', x: pk.x, y: pk.y, label: 'WEAPON CHEST' });
      state.events.push({ type: 'floating_text', x: pk.x, y: pk.y - 14, text: 'WEAPON CHEST!', color: '#00f5d4' });
      return false;
    }
    case 'chest_mod': {
      if (pk.opened) return false;
      pk.opened = true;
      const modId = pickRandomModForNode(state);
      spawnPickup(state, 'mod', pk.x + 8, pk.y, { modId });
      spawnPickup(state, 'gold', pk.x - 8, pk.y, { value: 20 });
      state.events.push({ type: 'pickup_collect', kind: 'chest_mod', x: pk.x, y: pk.y, label: 'MOD CHEST' });
      state.events.push({ type: 'floating_text', x: pk.x, y: pk.y - 14, text: 'MOD CHEST!', color: '#c77dff' });
      return false;
    }
    case 'chest_gold': {
      if (pk.opened) return false;
      pk.opened = true;
      for (let k = 0; k < 4; k++) {
        spawnPickup(state, 'gold', pk.x, pk.y, { value: 20 + state.act * 10 });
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
    ? computeEffectiveWeaponStats(getWeaponDef(activeWeapon.uniqueId), activeWeapon.mods, activeWeapon.golden, state.skillRanks)
    : null;

  const skillRange = getSkillEffectValue(state.skillRanks, 'pickup_range_mult', 1);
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
