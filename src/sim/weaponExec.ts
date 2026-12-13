// ============================================================================
// KRUNKEDFALL — Full 221-Weapon Archetype & 4-Subclass Melee Execution Engine
// ============================================================================
// Maps all 91 projectileObject classes & 221 weapons into unmistakable ranged
// archetypes (piercing rail, wall-bouncing hitscan/tick beam, hold-to-charge
// bow, chain-lightning Galvanizer/Tesla, cone+puddle flame/acid/cryo spray,
// parabolic lobbed grenade, cluster/flak split, accelerating rocket, armed
// floor/spider/laser mines, innate bouncers, spinning sawblades, returning
// boomerangs, shatter splinters, Rat/Entangler/Pulverizer exotics, plasma BFG)
// and 4 distinct melee subclasses (multi-hit cleave, thrust/lunge, continuous
// hold-to-grind, charge-slam shockwave).

import type {
  AmmoType,
  InputFrame,
  MeleeWeaponArchetype,
  MineSubKind,
  ProjectileBehaviorKind,
  ProjectileState,
  RangedWeaponArchetype,
  SimState,
  WeaponArchetype,
  WeaponDef,
  WeaponInstance,
} from '../contracts/index.js';
import { getWeaponDef, weaponReflectsProjectiles } from '../data/index.js';
import { sweepProjectileVsTilemap, sweepSegmentVsCircle } from './collision.js';
import {
  addCameraTrauma,
  fireChainLightningZap,
  fireHitscanBeam,
  recordWeaponWarpFlash,
  reserveProjectileSlot,
  spawnWeaponHazard,
} from './combat.js';
import {
  computeEffectiveWeaponStats,
  computeRunModifiers,
  getSkillEffectValue,
  isMeleeWeaponDef,
  type EffectiveWeaponStats,
} from './modGraph.js';
import { chance, nextRange } from './rng.js';
import { findNearestWalkablePos } from './tilemap.js';

const NON_EXPLOSIVE_FUEL_PROJ_OBJECTS = new Set<number>([621, 737, 773, 630]);
const NON_EXPLOSIVE_FUEL_NAME_RE = /\b(TORCH|FLAMETHROWER|SAW|DRILL|BLADE|KNUCKLES|DRAKE)\b/i;

const MELEE_GRIND_IDS = new Set<number>([1010, 1011, 1012, 1243, 1244]);
const MELEE_SLAM_IDS = new Set<number>([1229, 1230, 1252, 1006, 1005, 1004]);
const MELEE_THRUST_IDS = new Set<number>([1000, 1234, 1174, 1165, 1204, 1134, 1250, 1013, 1014]);

const BEAM_PROJ_OBJECTS = new Set<number>([627, 628, 762, 764, 784, 818]);
const PIERCE_RAIL_PROJ_OBJECTS = new Set<number>([807, 817, 636, 752, 626, 758, 759, 637, 810, 798]);
const CHAIN_LIGHTNING_PROJ_OBJECTS = new Set<number>([823, 765]);
const FLAME_SPRAY_PROJ_OBJECTS = new Set<number>([737, 621, 773, 748]);
const LOBBED_GRENADE_PROJ_OBJECTS = new Set<number>([751, 793]);
const CLUSTER_FLAK_PROJ_OBJECTS = new Set<number>([643, 741, 743]);
const ROCKET_ACCEL_PROJ_OBJECTS = new Set<number>([811, 812, 755, 633]);
const FLOOR_MINE_PROJ_OBJECTS = new Set<number>([745, 742, 819, 815, 763]);
const BOUNCER_PROJ_OBJECTS = new Set<number>([638, 776, 786]);
const BOOMERANG_PROJ_OBJECTS = new Set<number>([856, 802, 859]);
const SHATTER_PROJ_OBJECTS = new Set<number>([822, 794]);
const PULVERIZER_PROJ_OBJECTS = new Set<number>([630, 623]);
const PLASMA_HEAVY_PROJ_OBJECTS = new Set<number>([757, 795, 797, 749, 771, 785]);

const DEG_TO_RAD = Math.PI / 180;

/**
 * Deterministic classifier mapping all 221 weapons (all 91 `projectileObject` IDs)
 * into their authentic mechanical archetype (18 ranged + 4 melee subclasses).
 */
export function resolveWeaponArchetype(
  def: Pick<WeaponDef, 'uniqueId' | 'class' | 'ammoType' | 'projectileObject' | 'projectileSpeed' | 'windupMax' | 'firingMode'>,
): WeaponArchetype {
  if (isMeleeWeaponDef(def)) {
    if (MELEE_GRIND_IDS.has(def.uniqueId) || (def.firingMode === 1 && def.windupMax > 0)) {
      return 'grind';
    }
    if (MELEE_SLAM_IDS.has(def.uniqueId) || (def.firingMode === 0 && def.windupMax > 0)) {
      return 'slam';
    }
    if (MELEE_THRUST_IDS.has(def.uniqueId)) {
      return 'thrust';
    }
    return 'cleave';
  }

  const obj = def.projectileObject;
  if (obj === 801) return 'charge_bow';
  if (BEAM_PROJ_OBJECTS.has(obj)) return 'beam';
  if (PIERCE_RAIL_PROJ_OBJECTS.has(obj)) return 'pierce_rail';
  if (CHAIN_LIGHTNING_PROJ_OBJECTS.has(obj)) return 'chain_lightning';
  if (FLAME_SPRAY_PROJ_OBJECTS.has(obj) || def.uniqueId === 1131) return 'flame_spray';
  if (LOBBED_GRENADE_PROJ_OBJECTS.has(obj)) return 'lobbed_grenade';
  if (CLUSTER_FLAK_PROJ_OBJECTS.has(obj)) return 'cluster_flak';
  if (ROCKET_ACCEL_PROJ_OBJECTS.has(obj)) return 'rocket_accel';
  if (FLOOR_MINE_PROJ_OBJECTS.has(obj)) return 'floor_mine';
  if (obj === 641) return 'sawblade';
  if (BOOMERANG_PROJ_OBJECTS.has(obj)) return 'boomerang';
  if (SHATTER_PROJ_OBJECTS.has(obj)) return 'shatter';
  if (obj === 808) return 'exotic_rat';
  if (obj === 722) return 'exotic_entangler';
  if (PULVERIZER_PROJ_OBJECTS.has(obj)) return 'exotic_pulverizer';
  if (BOUNCER_PROJ_OBJECTS.has(obj)) return 'bouncer';
  if (PLASMA_HEAVY_PROJ_OBJECTS.has(obj)) return 'plasma_heavy';
  return 'standard';
}

export function isChargeReleaseArchetype(arch: WeaponArchetype): boolean {
  return arch === 'charge_bow' || arch === 'slam';
}

function getChargeDurationTicks(def: WeaponDef, arch: WeaponArchetype): number {
  if (arch === 'charge_bow') {
    return def.windupMax > 0 ? Math.max(30, Math.min(60, Math.round(def.windupMax * 0.5))) : 50;
  }
  return def.windupMax > 0 ? Math.max(24, Math.min(40, Math.round(def.windupMax * 0.65))) : 30;
}

function resolveMineSubKind(def: WeaponDef): MineSubKind {
  switch (def.projectileObject) {
    case 742:
      return 'flak';
    case 819:
      return 'spider';
    case 815:
      return 'slugger';
    case 763:
      return 'laser';
    default:
      return 'frag';
  }
}

/**
 * Returns true when a ranged weapon carries an innate explosive warhead.
 */
export function hasInnateExplosivePayload(
  def: Pick<WeaponDef, 'ammoType' | 'damageType' | 'class' | 'projectileObject' | 'name'>,
): boolean {
  if (def.class === 1) return false;
  if (NON_EXPLOSIVE_FUEL_PROJ_OBJECTS.has(def.projectileObject)) return false;
  if (NON_EXPLOSIVE_FUEL_NAME_RE.test(def.name)) return false;
  if (def.damageType === 1) return true;
  if (def.ammoType !== 4) return false;
  return true;
}

export function createWeaponInstance(
  state: SimState,
  uniqueId: number,
  golden = false,
): WeaponInstance {
  const def = getWeaponDef(uniqueId);
  return {
    instanceId: state.nextEntityId++,
    uniqueId: def.uniqueId,
    golden,
    mods: [],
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
    chargeRatio: 0,
    wasFireHeld: false,
    meleeEchoRemaining: 0,
    meleeEchoTicks: 0,
    meleeEchoStep: 0,
    grindFuelTick: 0,
  };
}

function getProjectileVisuals(
  def: WeaponDef,
  stats: EffectiveWeaponStats,
  arch: WeaponArchetype,
): { color: string; spriteKey: string } {
  if (stats.ragnarokNova) return { color: '#ff2a00', spriteKey: 'proj_rocket' };
  if (arch === 'exotic_entangler') return { color: '#e0aaff', spriteKey: 'proj_energy' };
  if (arch === 'exotic_rat') return { color: '#ff9f1c', spriteKey: 'proj_bullet' };
  if (arch === 'exotic_pulverizer') return { color: '#90e0ef', spriteKey: 'proj_energy' };
  if (arch === 'sawblade') return { color: '#e6edf3', spriteKey: 'proj_shell' };
  if (arch === 'boomerang') return { color: def.ammoType === 5 ? '#00f5d4' : '#f4a261', spriteKey: 'proj_bolt' };
  if (arch === 'floor_mine') {
    const sub = resolveMineSubKind(def);
    return {
      color: sub === 'laser' ? '#ff3b5c' : sub === 'spider' ? '#ff6d00' : sub === 'slugger' ? '#ffbe0b' : '#ff4d6d',
      spriteKey: 'proj_rocket',
    };
  }
  if (stats.goldBullet) return { color: '#ffd700', spriteKey: def.ammoType === 5 ? 'proj_energy' : 'proj_bullet' };
  if (stats.lightningTier > 0 || arch === 'chain_lightning') return { color: '#5ce1e6', spriteKey: 'proj_energy' };
  if (stats.burnTier > 0) return { color: '#ff6d00', spriteKey: 'proj_energy' };
  if (stats.freezeTier > 0) return { color: '#72efdd', spriteKey: 'proj_frost' };
  if (stats.acidTier > 0) return { color: '#80ed99', spriteKey: 'proj_energy' };
  if (stats.radioactiveTier > 0) return { color: '#b5e48c', spriteKey: 'proj_energy' };

  const ammoSprite: Record<AmmoType, { color: string; spriteKey: string }> = {
    0: { color: '#e6edf3', spriteKey: 'proj_bullet' },
    1: { color: '#ffbe0b', spriteKey: 'proj_bullet' },
    2: { color: '#ff9f1c', spriteKey: 'proj_shell' },
    3: { color: '#a8dadc', spriteKey: 'proj_bolt' },
    4: { color: '#ff4d6d', spriteKey: 'proj_rocket' },
    5: { color: '#00f5d4', spriteKey: 'proj_energy' },
  };
  return ammoSprite[def.ammoType] ?? ammoSprite[1];
}

export function updateWeaponTimers(
  state: SimState,
  weapon: WeaponInstance,
  isFiringHeld: boolean,
  isVenting: boolean,
): void {
  const def = getWeaponDef(weapon.uniqueId);
  const arch = resolveWeaponArchetype(def);

  weapon.prevRecoilOffset = weapon.recoilOffset;
  weapon.prevRecoilAngle = weapon.recoilAngle;

  if (weapon.cooldownTicks > 0) weapon.cooldownTicks -= 1;
  if (weapon.burstTicks > 0) weapon.burstTicks -= 1;
  if (weapon.flashTicks > 0) weapon.flashTicks -= 1;
  if ((weapon.meleeEchoTicks ?? 0) > 0) weapon.meleeEchoTicks = (weapon.meleeEchoTicks ?? 1) - 1;

  // Smooth spring decay on visual recoil
  weapon.recoilOffset *= 0.72;
  if (Math.abs(weapon.recoilOffset) < 0.05) weapon.recoilOffset = 0;
  weapon.recoilAngle *= 0.72;
  if (Math.abs(weapon.recoilAngle) < 0.05) weapon.recoilAngle = 0;

  // Overheat lockout & active/passive cooling
  if (weapon.overheatedLockTicks > 0) {
    weapon.overheatedLockTicks -= 1;
    weapon.overheat = Math.max(0, weapon.overheatedLockTicks / 70);
    if (weapon.overheatedLockTicks === 0) {
      weapon.overheat = 0;
    }
  } else if (weapon.overheat > 0) {
    const coolRate = isVenting ? 0.025 : isFiringHeld ? 0.003 : 0.011;
    weapon.overheat = Math.max(0, weapon.overheat - coolRate);
  }

  // Distinct charge-and-release vs rotary spin-up windup handling
  if (isChargeReleaseArchetype(arch)) {
    const chargeTicks = getChargeDurationTicks(def, arch);
    if (isFiringHeld && weapon.overheatedLockTicks <= 0 && weapon.cooldownTicks <= 0) {
      weapon.chargeRatio = Math.min(1, (weapon.chargeRatio ?? 0) + 1 / chargeTicks);
      weapon.windup = weapon.chargeRatio;
    } else if (!isFiringHeld && !weapon.wasFireHeld) {
      weapon.chargeRatio = Math.max(0, (weapon.chargeRatio ?? 0) - 0.12);
      weapon.windup = weapon.chargeRatio;
    }
  } else if (def.windupMax > 0) {
    // Miniguns & Chainsaws: rotary spin-up while trigger held
    const step = 1 / Math.max(4, def.windupMax);
    if (isFiringHeld && weapon.overheatedLockTicks <= 0) {
      weapon.windup = Math.min(1, weapon.windup + step);
    } else {
      weapon.windup = Math.max(0, weapon.windup - step * 1.8);
    }
  } else {
    weapon.windup = 1;
  }

  // Active vent feedback
  if (isVenting && weapon.overheat > 0.15 && state.tick % 18 === 0) {
    state.events.push({
      type: 'floating_text',
      x: state.player.x,
      y: state.player.y - 14,
      text: 'VENTING',
      color: '#72efdd',
      scale: 0.75,
    });
  }
}

function resolveTeleporterOrigin(
  state: SimState,
  muzzleX: number,
  muzzleY: number,
  aimAngle: number,
  aimWorldX: number,
  aimWorldY: number,
  pullBackPx: number,
): { spawnX: number; spawnY: number; aimAngle: number; targetX: number; targetY: number } {
  const p = state.player;
  const dx = aimWorldX - p.x;
  const dy = aimWorldY - p.y;
  const d = Math.hypot(dx, dy);
  const clampedDist = Math.min(240, d);
  let targetX = d > 1 ? p.x + (dx / d) * clampedDist : muzzleX + Math.cos(aimAngle) * 32;
  let targetY = d > 1 ? p.y + (dy / d) * clampedDist : muzzleY + Math.sin(aimAngle) * 32;

  // Snap target cleanly onto any living enemy within 22px of the crosshair point
  let bestEnemyDist = 22;
  for (let i = 0; i < state.enemies.length; i++) {
    const e = state.enemies[i];
    if (e.hp <= 0 || e.aiState === 'phase_shift') continue;
    const ed = Math.hypot(e.x - targetX, e.y - targetY);
    if (ed < bestEnemyDist + e.radius) {
      bestEnemyDist = ed;
      targetX = e.x;
      targetY = e.y;
    }
  }

  // Offset warp arrival slightly back toward the player so the swept shot passes
  // dead-center THROUGH the crosshair target instead of overshooting past it!
  const tdx = targetX - p.x;
  const tdy = targetY - p.y;
  const tLen = Math.hypot(tdx, tdy) || 1;
  const pull = Math.min(pullBackPx, Math.max(0, tLen - 10));
  const rawX = targetX - (tdx / tLen) * pull;
  const rawY = targetY - (tdy / tLen) * pull;
  const safe = findNearestWalkablePos(state.map, rawX, rawY);
  const toTargetAngle =
    Math.hypot(targetX - safe.x, targetY - safe.y) > 2
      ? Math.atan2(targetY - safe.y, targetX - safe.x)
      : aimAngle;

  recordWeaponWarpFlash(state, muzzleX, muzzleY, safe.x, safe.y, '#c77dff', 12);

  return {
    spawnX: safe.x,
    spawnY: safe.y,
    aimAngle: toTargetAngle,
    targetX,
    targetY,
  };
}

function executeMeleeStrike(
  state: SimState,
  originX: number,
  originY: number,
  aimAngle: number,
  damage: number,
  scale: number,
  stats: EffectiveWeaponStats,
  weaponUniqueId: number,
  color: string,
  canReflect: boolean,
  style: MeleeWeaponArchetype,
  chargeRatio = 0.5,
  kbScaleOverride = 1,
): void {
  const reachMult = stats.meleeReachMult || 1;
  let slashRadius = Math.max(22, Math.min(82, (18 + scale * 32) * reachMult));
  let slashArc = Math.min(Math.PI * 1.4, 1.55 + scale * 0.45);
  let speed = 2.2;
  let lifeTicks = canReflect ? 7 : 5;
  let hitboxRadius = Math.max(15, slashRadius * 0.66);

  if (style === 'thrust') {
    slashRadius = Math.max(28, Math.min(92, slashRadius * 1.44));
    slashArc = 0.68;
    speed = 4.6;
    hitboxRadius = Math.max(12, slashRadius * 0.44);
    lifeTicks = canReflect ? 7 : 6;
  } else if (style === 'grind') {
    slashRadius = Math.max(22, Math.min(54, slashRadius * 0.96));
    slashArc = 1.05;
    speed = 1.8;
    hitboxRadius = Math.max(14, slashRadius * 0.62);
    lifeTicks = 4;
  } else if (style === 'slam') {
    const chargeBoost = 0.72 + chargeRatio * 0.88;
    slashRadius = Math.max(28, Math.min(86, (30 + scale * 22) * reachMult * chargeBoost));
    slashArc = Math.PI * 2;
    speed = 0.4;
    hitboxRadius = slashRadius;
    lifeTicks = canReflect ? 8 : 6;

    addCameraTrauma(state, Math.min(0.45, 0.14 + chargeRatio * 0.24), Math.cos(aimAngle), Math.sin(aimAngle));
    // METEOR (#1252) ignites scorching magma puddles on charged slams!
    if (weaponUniqueId === 1252 && chargeRatio >= 0.35) {
      spawnWeaponHazard(state, {
        kind: 'fire',
        x: originX,
        y: originY,
        radius: Math.max(20, slashRadius * 0.55),
        damage: Math.max(5, damage * 0.24),
        lifeTicks: 165,
        color: '#ff6d00',
      });
    }
  }

  state.events.push({
    type: 'melee_slash',
    x: originX,
    y: originY,
    angle: aimAngle,
    radius: slashRadius,
    arc: slashArc,
    color,
    style,
    chargeRatio: style === 'slam' ? chargeRatio : undefined,
  });

  if (!reserveProjectileSlot(state, 'critical')) return;
  const proj: ProjectileState = {
    id: state.nextEntityId++,
    owner: 'player',
    weaponUniqueId,
    x: originX,
    y: originY,
    prevX: originX,
    prevY: originY,
    vx: Math.cos(aimAngle) * speed,
    vy: Math.sin(aimAngle) * speed,
    radius: hitboxRadius,
    damage,
    damageType: 3,
    speed,
    lifeTicks,
    maxLifeTicks: lifeTicks,
    scale,
    bouncesLeft: 0,
    pierceLeft: Math.max(8, stats.pierce),
    heatseekingRate: stats.heatseekingRate,
    isMelee: true,
    meleeArc: slashArc,
    meleeAngle: aimAngle,
    meleeStyle: style,
    meleeArmorPierce: stats.meleeArmorPierce,
    meleePowerChargeBonus: stats.meleePowerChargeBonus,
    meleeReflectBounceAdd: stats.meleeReflectBounceAdd,
    meleeReflectSpeedMult: stats.meleeReflectSpeedMult,
    meleeSlamRadius: style === 'slam' ? slashRadius : undefined,
    canReflect,
    burnTier: stats.burnTier,
    freezeTier: stats.freezeTier,
    acidTier: stats.acidTier,
    explosiveTier: stats.explosiveTier,
    radioactiveTier: stats.radioactiveTier,
    lightningTier: stats.lightningTier,
    lifestealChance: stats.lifestealChance,
    knockbackMult: stats.knockbackMult * (style === 'slam' ? 1.5 + chargeRatio * 1.6 : 1) * kbScaleOverride,
    critChanceBonus: stats.critChanceBonus,
    critChainCount: stats.critChainCount,
    splitOnHitCount: stats.splitOnHitCount,
    onKillNovaElement: stats.onKillNovaElement,
    frostPuddleTrail: stats.frostPuddleTrail,
    chainJump: stats.chainJump,
    chainJumpCount: stats.chainJumpCount,
    ethereal: stats.etherealShot,
    teleportOwner: stats.teleportShot,
    goldDropBonus: stats.goldBullet,
    ragnarokNova: stats.ragnarokNova,
    selfDamageImmune: true,
    color,
    spriteKey: 'proj_bullet',
  };
  state.projectiles.push(proj);
}

function spawnMeleeShockwaveDiscs(
  state: SimState,
  originX: number,
  originY: number,
  aimAngle: number,
  count: number,
  damage: number,
  stats: EffectiveWeaponStats,
  weaponUniqueId: number,
  color: string,
): void {
  const safeCount = Math.max(1, Math.min(6, count));
  for (let i = 0; i < safeCount; i++) {
    if (!reserveProjectileSlot(state, 'player')) break;
    const frac = safeCount === 1 ? 0 : i / (safeCount - 1) - 0.5;
    const ang = aimAngle + frac * 0.48;
    const spd = Math.max(9, Math.min(18, 10.5 * (stats.meleeReflectSpeedMult || 1)));
    const proj: ProjectileState = {
      id: state.nextEntityId++,
      owner: 'player',
      weaponUniqueId,
      x: originX,
      y: originY,
      prevX: originX,
      prevY: originY,
      vx: Math.cos(ang) * spd,
      vy: Math.sin(ang) * spd,
      radius: 4.5,
      damage: Math.max(6, damage),
      damageType: 2,
      speed: spd,
      lifeTicks: 34 + stats.extraBounces * 10,
      maxLifeTicks: 34 + stats.extraBounces * 10,
      scale: 0.85,
      bouncesLeft: stats.extraBounces,
      pierceLeft: Math.max(1, stats.meleeArmorPierce),
      heatseekingRate: stats.heatseekingRate,
      isMelee: false,
      projKind: stats.boomerangReturn ? 'boomerang' : 'bullet',
      burnTier: stats.burnTier,
      freezeTier: stats.freezeTier,
      acidTier: stats.acidTier,
      explosiveTier: stats.explosiveTier,
      radioactiveTier: stats.radioactiveTier,
      lightningTier: stats.lightningTier,
      lifestealChance: stats.lifestealChance,
      knockbackMult: stats.knockbackMult,
      critChanceBonus: stats.critChanceBonus,
      critChainCount: stats.critChainCount,
      splitOnHitCount: stats.splitOnHitCount,
      onKillNovaElement: stats.onKillNovaElement,
      frostPuddleTrail: stats.frostPuddleTrail,
      chainJump: stats.chainJump,
      chainJumpCount: stats.chainJumpCount,
      ethereal: stats.etherealShot,
      teleportOwner: false,
      goldDropBonus: stats.goldBullet,
      ragnarokNova: stats.ragnarokNova,
      selfDamageImmune: true,
      isSubmunition: true,
      color,
      spriteKey: 'proj_energy',
    };
    state.projectiles.push(proj);
  }
}

function ensureOrbitSatellites(
  state: SimState,
  stats: EffectiveWeaponStats,
  weaponUniqueId: number,
  color: string,
): void {
  const desired = stats.orbitSatellites;
  if (desired <= 0) return;

  const existing = state.projectiles.filter((pr) => pr.owner === 'player' && pr.projKind === 'orbit');
  for (let i = 0; i < existing.length; i++) {
    existing[i].lifeTicks = Math.max(existing[i].lifeTicks, 150);
    existing[i].damage = Math.max(6, stats.damage * 0.55);
  }

  const p = state.player;
  for (let idx = existing.length; idx < desired; idx++) {
    if (!reserveProjectileSlot(state, 'player')) break;
    const baseAngle = (Math.PI * 2 * idx) / desired + state.tick * 0.05;
    const orbitR = 36 + (idx % 2) * 8;
    const ox = p.x + Math.cos(baseAngle) * orbitR;
    const oy = p.y + Math.sin(baseAngle) * orbitR;
    state.projectiles.push({
      id: state.nextEntityId++,
      owner: 'player',
      weaponUniqueId,
      x: ox,
      y: oy,
      prevX: ox,
      prevY: oy,
      vx: 0,
      vy: 0,
      radius: 5.5,
      damage: Math.max(6, stats.damage * 0.55),
      damageType: 2,
      speed: 5,
      lifeTicks: 180,
      maxLifeTicks: 180,
      scale: 0.85,
      bouncesLeft: 0,
      pierceLeft: 99,
      heatseekingRate: 0,
      isMelee: false,
      projKind: 'orbit',
      orbitAngle: baseAngle,
      orbitRadius: orbitR,
      hitResetTicks: 18,
      burnTier: stats.burnTier,
      freezeTier: stats.freezeTier,
      acidTier: stats.acidTier,
      explosiveTier: 0,
      radioactiveTier: stats.radioactiveTier,
      lightningTier: stats.lightningTier,
      lifestealChance: stats.lifestealChance,
      critChanceBonus: stats.critChanceBonus,
      critChainCount: stats.critChainCount,
      onKillNovaElement: stats.onKillNovaElement,
      chainJump: false,
      chainJumpCount: 0,
      ethereal: true,
      teleportOwner: false,
      goldDropBonus: stats.goldBullet,
      ragnarokNova: false,
      selfDamageImmune: true,
      isSubmunition: true,
      color,
      spriteKey: 'proj_energy',
    });
  }
}

function fireSingleVolley(
  state: SimState,
  weapon: WeaponInstance,
  def: WeaponDef,
  stats: EffectiveWeaponStats,
  aimAngle: number,
  aimWorldX: number,
  aimWorldY: number,
  isOffhand = false,
  chargeRatio = 0.5,
): void {
  const p = state.player;
  const arch = resolveWeaponArchetype(def);
  const cosA = Math.cos(aimAngle);
  const sinA = Math.sin(aimAngle);

  // Recoil, muzzle flash, screenshake, and user knockback
  weapon.recoilOffset = def.spriteRecoil;
  weapon.recoilAngle = def.spriteRecoilAngle;
  weapon.flashTicks = Math.max(weapon.flashTicks, def.spriteFlashFrames);

  const isStill = Math.abs(p.vx) < 0.25 && Math.abs(p.vy) < 0.25;
  if (def.userKnockback !== 0 && (!def.knockbackOnlyWhenStill || isStill)) {
    const kb = def.userKnockback * 0.42 * (stats.knockbackMult > 1 ? 1 + (stats.knockbackMult - 1) * 0.25 : 1);
    p.vx -= cosA * kb;
    p.vy -= sinA * kb;
  }

  if (Math.abs(def.screenshakeAmount) > 0) {
    addCameraTrauma(
      state,
      Math.min(0.45, Math.abs(def.screenshakeAmount) * 0.04),
      -cosA,
      -sinA,
    );
  }

  // Wall-safe muzzle offset computation
  const isMelee = isMeleeWeaponDef(def);
  const rawOffset = isMelee
    ? arch === 'thrust'
      ? Math.max(18, Math.min(34, (def.projectileOffset || 28) * 0.72))
      : arch === 'slam'
        ? Math.max(18, Math.min(30, 18 + chargeRatio * 10))
        : Math.max(12, Math.min(26, (def.projectileOffset || 24) * 0.52))
    : Math.max(8, Math.min(26, def.projectileOffset || 14));
  let muzzleX = p.x + cosA * rawOffset + (isOffhand ? -sinA * 6 : 0);
  let muzzleY = p.y + sinA * rawOffset + (isOffhand ? cosA * 6 : 0);

  if (!def.projectileOffsetIgnoreWall && !stats.etherealShot) {
    const muzzleHit = sweepProjectileVsTilemap(state.map, p.x, p.y, muzzleX, muzzleY, 0, false);
    if (muzzleHit) {
      muzzleX = muzzleHit.x + muzzleHit.normalX * 2.5;
      muzzleY = muzzleHit.y + muzzleHit.normalY * 2.5;
    }
  }

  state.events.push({
    type: 'weapon_fire',
    x: muzzleX,
    y: muzzleY,
    angle: aimAngle,
    weaponUniqueId: def.uniqueId,
    ammoType: def.ammoType,
    soundKey: def.soundFire.soundKey,
    soundId: def.soundFire.soundId,
    volume: def.soundFire.volume,
    pitch: def.soundFire.pitch,
    flashFrames: def.spriteFlashFrames,
  });

  // Brass casing / shell ejection
  if (def.ejectionAmount > 0 && def.ejectionType > 0) {
    const ejectCount = Math.min(4, def.ejectionAmount);
    for (let e = 0; e < ejectCount; e++) {
      const side = p.facing >= 0 ? -1 : 1;
      const ejectAngle = aimAngle + side * (Math.PI * 0.5 + nextRange(state, -0.35, 0.35));
      const ejectSpd = nextRange(state, 1.4, 2.8);
      state.events.push({
        type: 'shell_eject',
        x: p.x + cosA * 6,
        y: p.y + sinA * 6,
        vx: Math.cos(ejectAngle) * ejectSpd,
        vy: Math.sin(ejectAngle) * ejectSpd - 0.8,
        kind: def.ejectionType,
      });
    }
  }

  const visuals = getProjectileVisuals(def, stats, arch);

  // Maintain orbiting satellite mods if socketed
  if (stats.orbitSatellites > 0) {
    ensureOrbitSatellites(state, stats, def.uniqueId, visuals.color);
  }

  // ==========================================================================
  // TRACK 2: 4 MELEE SUBCLASSES (cleave, thrust, grind, slam)
  // ==========================================================================
  if (isMelee) {
    const meleeStyle = arch as MeleeWeaponArchetype;
    const canReflect = weaponReflectsProjectiles(def);
    let slashOriginX = muzzleX;
    let slashOriginY = muzzleY;
    let effectiveAim = aimAngle;

    if (stats.teleportShot) {
      const warped = resolveTeleporterOrigin(state, muzzleX, muzzleY, aimAngle, aimWorldX, aimWorldY, 6);
      slashOriginX = warped.spawnX;
      slashOriginY = warped.spawnY;
      effectiveAim = warped.aimAngle;
    }

    // Thrust lunge / Homing micro-lunge forward step
    if (meleeStyle === 'thrust' || stats.meleeLungeBonus > 0) {
      let lungeAngle = effectiveAim;
      if (stats.meleeLungeBonus > 0) {
        // Magnetic lunge assist gently snaps toward nearest visible foe in front cone
        let bestEnemyDist = 115;
        for (let ei = 0; ei < state.enemies.length; ei++) {
          const e = state.enemies[ei];
          if (e.hp <= 0 || e.aiState === 'phase_shift') continue;
          const d = Math.hypot(e.x - p.x, e.y - p.y);
          if (d < bestEnemyDist && d > 10) {
            const ea = Math.atan2(e.y - p.y, e.x - p.x);
            let diff = ea - effectiveAim;
            while (diff > Math.PI) diff -= Math.PI * 2;
            while (diff < -Math.PI) diff += Math.PI * 2;
            if (Math.abs(diff) <= 0.65) {
              bestEnemyDist = d;
              lungeAngle = ea;
            }
          }
        }
      }
      const isLance = def.uniqueId === 1134 || def.uniqueId === 1250;
      const lungeBase = meleeStyle === 'thrust' ? (isLance ? 3.2 : 1.9) : 0;
      const lungeMag = Math.min(6.2, lungeBase + stats.meleeLungeBonus);
      if (lungeMag > 0) {
        p.vx += Math.cos(lungeAngle) * lungeMag;
        p.vy += Math.sin(lungeAngle) * lungeMag;
      }
    }

    // Damage & scale adjustments per melee subclass
    let strikeDamage = stats.damage;
    let strikeScale = stats.projectileScale;
    if (meleeStyle === 'slam') {
      strikeDamage = stats.damage * (0.8 + 1.65 * chargeRatio);
      strikeScale = stats.projectileScale * (0.9 + 0.45 * chargeRatio);
    } else if (meleeStyle === 'grind') {
      // Scale rapid continuous grind ticks fairly against long-cooldown chain weapons (Chain Axe/Spear)
      const grindCd = Math.max(3, Math.min(5, Math.round(stats.burstCooldown || stats.cooldown)));
      const cadenceRatio = stats.cooldown > 12 ? Math.min(1, (grindCd / stats.cooldown) * 1.4) : 1;
      strikeDamage = Math.max(4, stats.damage * cadenceRatio);
      // Forward spark spray for chainsaws & drills
      state.events.push({
        type: 'projectile_hit',
        x: slashOriginX + cosA * 10,
        y: slashOriginY + sinA * 10,
        normalX: -cosA,
        normalY: -sinA,
        color: '#ffd166',
        isWall: false,
      });
    } else if (meleeStyle === 'thrust' && (def.uniqueId === 1134 || def.uniqueId === 1250)) {
      // LANCE & HEAVY LANCE honor their innate bounces as heavy piercing lance rebound power
      strikeDamage *= 1.15;
    }

    const totalStrikes = Math.max(1, stats.projectileAmount + stats.meleeExtraAttackCount);
    // Keep non-final strikes in a multi-hit melee flurry from knocking foes out of the combo!
    const primaryKbScale = totalStrikes > 1 ? 0.22 : 1;

    executeMeleeStrike(
      state,
      slashOriginX,
      slashOriginY,
      effectiveAim,
      strikeDamage,
      strikeScale,
      stats,
      def.uniqueId,
      visuals.color,
      canReflect,
      meleeStyle,
      chargeRatio,
      primaryKbScale,
    );

    // Honor native multi-hit melee (`projectileAmount > 1`: Scythe x4, Fork x3, Spoon x3, Greataxe x2, Proton Axe x2)
    // AND multishot / extra-melee mods (`mod_doubler`, `mod_tripler`, `mod_barrage`, `rune_quad`, `rune_octuple`,
    // `rune_barrage`, `rune_flak`, `mod_bayonette`, `mod_extra_melee`) via crisp staggered combo echoes!
    if (totalStrikes > 1) {
      const queuedEchoes = Math.min(6, totalStrikes - 1);
      weapon.meleeEchoRemaining = Math.max(weapon.meleeEchoRemaining ?? 0, queuedEchoes);
      weapon.meleeEchoTicks = 2;
      weapon.meleeEchoStep = 1;
      // Convert any extra strikes beyond 6 echoes into forward shockwave blade arcs!
      const overflowWaves = Math.max(0, totalStrikes - 7);
      if (overflowWaves > 0) {
        spawnMeleeShockwaveDiscs(
          state,
          slashOriginX,
          slashOriginY,
          effectiveAim,
          overflowWaves,
          strikeDamage * 0.72,
          stats,
          def.uniqueId,
          visuals.color,
        );
      }
    }

    // Bounce / Choke / Lance shockwave discs on melee swing!
    const lanceWave = def.uniqueId === 1134 || def.uniqueId === 1250 ? 1 : 0;
    const waveCount = stats.meleeWaveProjectiles + lanceWave;
    if (waveCount > 0) {
      spawnMeleeShockwaveDiscs(
        state,
        slashOriginX,
        slashOriginY,
        effectiveAim,
        waveCount,
        strikeDamage * 0.58,
        stats,
        def.uniqueId,
        visuals.color,
      );
    }

    p.shotsFired += 1;
  } else {
    // ========================================================================
    // TRACK 1: ARCHETYPE-DRIVEN RANGED EXECUTION (ALL 91 projectileObject IDs)
    // ========================================================================
    const count = stats.projectileAmount;
    const spreadRad = stats.projectileSpread * DEG_TO_RAD;
    const projRadius = Math.max(2.5, Math.min(12, 3.8 * stats.projectileScale));

    let spawnBaseX = muzzleX;
    let spawnBaseY = muzzleY;
    let effectiveAim = aimAngle;

    if (stats.teleportShot) {
      const warped = resolveTeleporterOrigin(state, muzzleX, muzzleY, aimAngle, aimWorldX, aimWorldY, 16);
      spawnBaseX = warped.spawnX;
      spawnBaseY = warped.spawnY;
      effectiveAim = warped.aimAngle;
    } else {
      // Point-blank barrel sweep prevents shots, beams, lightning zaps, & mines from spawning behind touching enemies
      let minBarrelT = 1;
      for (let ei = 0; ei < state.enemies.length; ei++) {
        const enemy = state.enemies[ei];
        if (enemy.hp <= 0 || enemy.aiState === 'phase_shift') continue;
        const dotForward = (enemy.x - p.x) * cosA + (enemy.y - p.y) * sinA;
        if (dotForward < -enemy.radius * 0.35) continue;
        const barrelHit = sweepSegmentVsCircle(
          p.x,
          p.y,
          spawnBaseX,
          spawnBaseY,
          enemy.x,
          enemy.y,
          projRadius + enemy.radius,
        );
        if (barrelHit && barrelHit.t < minBarrelT) {
          minBarrelT = barrelHit.t;
        }
      }
      if (minBarrelT < 1) {
        const pullT = Math.max(0, minBarrelT);
        spawnBaseX = p.x + (spawnBaseX - p.x) * pullT;
        spawnBaseY = p.y + (spawnBaseY - p.y) * pullT;
      }
    }

    const explosiveTier = stats.explosiveTier + (hasInnateExplosivePayload(def) ? 1 : 0);

    // ---- ARCHETYPE A: HITSCAN / CONTINUOUS TICK BEAMS ----
    if (arch === 'beam') {
      const isNorthernLights = def.projectileObject === 784;
      const isLaserSniper = def.projectileObject === 818;
      const isContinuousBeam = def.projectileObject === 627 || def.projectileObject === 628 || isNorthernLights;
      const maxRange = Math.round(
        (isLaserSniper ? 440 : isNorthernLights ? 360 : isContinuousBeam ? 320 : 300) *
          Math.max(0.75, Math.min(1.8, stats.lifeTicks / 95)),
      );
      const beamWidth = isLaserSniper ? 3.4 : isNorthernLights ? 4.2 : isContinuousBeam ? 3.2 : 2.3;
      const beamColor = isNorthernLights
        ? '#5ce1e6'
        : isLaserSniper
          ? '#ff3b5c'
          : stats.burnTier > 0
            ? '#ff6d00'
            : stats.acidTier > 0
              ? '#80ed99'
              : '#00f5d4';

      for (let i = 0; i < count; i++) {
        let angleOffset = 0;
        if ((def.spreadType === 1 || count > 2) && count > 1) {
          const frac = i / (count - 1) - 0.5;
          angleOffset = frac * Math.max(spreadRad, 0.16);
        } else if (spreadRad > 0) {
          angleOffset = nextRange(state, -spreadRad * 0.5, spreadRad * 0.5);
        }
        fireHitscanBeam(state, {
          x: spawnBaseX,
          y: spawnBaseY,
          angle: effectiveAim + angleOffset,
          maxRange,
          damage: stats.damage,
          width: beamWidth * Math.max(0.8, Math.min(1.6, stats.projectileScale)),
          color: beamColor,
          bounces: stats.extraBounces,
          pierce: Math.max(isLaserSniper ? 4 : isContinuousBeam ? 2 : 1, stats.pierce),
          ethereal: stats.etherealShot,
          prismatic: isNorthernLights,
          lifeTicks: isLaserSniper ? 10 : isContinuousBeam ? 5 : 6,
          weaponUniqueId: def.uniqueId,
          burnTier: stats.burnTier,
          freezeTier: stats.freezeTier,
          acidTier: stats.acidTier,
          explosiveTier,
          radioactiveTier: stats.radioactiveTier,
          lightningTier: stats.lightningTier,
          lifestealChance: stats.lifestealChance,
          knockbackMult: stats.knockbackMult,
          critChanceBonus: stats.critChanceBonus,
          critChainCount: stats.critChainCount,
          chainJumpCount: stats.chainJumpCount,
          splitOnHitCount: stats.splitOnHitCount,
          onKillNovaElement: stats.onKillNovaElement,
          frostPuddleTrail: stats.frostPuddleTrail,
          goldDropBonus: stats.goldBullet,
          ragnarokNova: stats.ragnarokNova,
          selfDamageImmune: stats.selfDamageImmune,
        });
      }
      // Lightweight 2-tick beam pulse anchor marker (zero double-damage, preserves energy projectile telemetry)
      if (reserveProjectileSlot(state, 'player')) {
        state.projectiles.push({
          id: state.nextEntityId++,
          owner: 'player',
          weaponUniqueId: def.uniqueId,
          x: spawnBaseX,
          y: spawnBaseY,
          prevX: spawnBaseX,
          prevY: spawnBaseY,
          vx: Math.cos(effectiveAim) * 0.1,
          vy: Math.sin(effectiveAim) * 0.1,
          radius: 2,
          damage: 0,
          damageType: def.damageType,
          speed: 0.1,
          lifeTicks: 2,
          maxLifeTicks: 2,
          scale: 0.7,
          bouncesLeft: 0,
          pierceLeft: 0,
          heatseekingRate: 0,
          isMelee: false,
          projKind: 'beam_marker',
          burnTier: stats.burnTier,
          freezeTier: stats.freezeTier,
          acidTier: stats.acidTier,
          explosiveTier,
          radioactiveTier: stats.radioactiveTier,
          lightningTier: stats.lightningTier,
          lifestealChance: stats.lifestealChance,
          chainJump: false,
          chainJumpCount: 0,
          ethereal: stats.etherealShot,
          teleportOwner: stats.teleportShot,
          goldDropBonus: stats.goldBullet,
          ragnarokNova: stats.ragnarokNova,
          selfDamageImmune: stats.selfDamageImmune,
          color: beamColor,
          spriteKey: 'proj_energy',
        });
      }
      p.shotsFired += count;
    }
    // ---- ARCHETYPE B: GALVANIZER & STORM HAMMER INSTANT CHAIN-LIGHTNING ----
    else if (arch === 'chain_lightning' && def.projectileObject === 823) {
      const zapRange = def.uniqueId === 1096 || def.uniqueId === 1221 ? 210 : 175;
      for (let i = 0; i < count; i++) {
        let angleOffset = 0;
        if (count > 1) {
          const frac = i / (count - 1) - 0.5;
          angleOffset = frac * Math.max(spreadRad, 0.22);
        }
        fireChainLightningZap(state, {
          x: spawnBaseX,
          y: spawnBaseY,
          angle: effectiveAim + angleOffset,
          range: zapRange,
          damage: stats.damage,
          chainJumps: Math.max(2, stats.chainJumpCount),
          lightningTier: Math.max(1, stats.lightningTier),
          color: '#5ce1e6',
          ethereal: stats.etherealShot,
          weaponUniqueId: def.uniqueId,
          critChanceBonus: stats.critChanceBonus,
          critChainCount: stats.critChainCount,
          lifestealChance: stats.lifestealChance,
          goldDropBonus: stats.goldBullet,
          onKillNovaElement: stats.onKillNovaElement,
          burnTier: stats.burnTier,
          freezeTier: stats.freezeTier,
          acidTier: stats.acidTier,
          radioactiveTier: stats.radioactiveTier,
          explosiveTier,
          selfDamageImmune: stats.selfDamageImmune,
        });
      }
      // Lightweight 2-tick beam pulse anchor marker (zero double-damage, preserves energy projectile telemetry)
      if (reserveProjectileSlot(state, 'player')) {
        state.projectiles.push({
          id: state.nextEntityId++,
          owner: 'player',
          weaponUniqueId: def.uniqueId,
          x: spawnBaseX,
          y: spawnBaseY,
          prevX: spawnBaseX,
          prevY: spawnBaseY,
          vx: Math.cos(effectiveAim) * 0.1,
          vy: Math.sin(effectiveAim) * 0.1,
          radius: 2,
          damage: 0,
          damageType: def.damageType,
          speed: 0.1,
          lifeTicks: 2,
          maxLifeTicks: 2,
          scale: 0.7,
          bouncesLeft: 0,
          pierceLeft: 0,
          heatseekingRate: 0,
          isMelee: false,
          projKind: 'beam_marker',
          burnTier: stats.burnTier,
          freezeTier: stats.freezeTier,
          acidTier: stats.acidTier,
          explosiveTier,
          radioactiveTier: stats.radioactiveTier,
          lightningTier: stats.lightningTier,
          lifestealChance: stats.lifestealChance,
          chainJump: false,
          chainJumpCount: 0,
          ethereal: stats.etherealShot,
          teleportOwner: stats.teleportShot,
          goldDropBonus: stats.goldBullet,
          ragnarokNova: stats.ragnarokNova,
          selfDamageImmune: stats.selfDamageImmune,
          color: '#5ce1e6',
          spriteKey: 'proj_energy',
        });
      }
      p.shotsFired += count;
    }
    // ---- ARCHETYPE C: ALL PROJECTILE-BASED RANGED ARCHETYPES ----
    else {
      for (let i = 0; i < count; i++) {
        if (!reserveProjectileSlot(state, 'player')) break;

        let angleOffset = 0;
        if (def.spreadType === 1 && count > 1) {
          const frac = i / (count - 1) - 0.5;
          angleOffset = frac * Math.max(spreadRad, 0.14);
        } else if (spreadRad > 0) {
          angleOffset = nextRange(state, -spreadRad * 0.5, spreadRad * 0.5);
        }

        const shotAngle = effectiveAim + angleOffset;
        let spd = stats.projectileSpeed;
        let dmg = stats.damage;
        let life = stats.lifeTicks;
        let rad = projRadius;
        let scale = stats.projectileScale;
        let pierce = stats.pierce;
        let bounces = stats.extraBounces;
        let homing = stats.heatseekingRate;
        let kbMult = stats.knockbackMult;
        let projKind: ProjectileBehaviorKind = 'bullet';
        let mineSubKind: MineSubKind | undefined;
        let mineArmTicks: number | undefined;
        let z: number | undefined;
        let vz: number | undefined;
        let drag: number | undefined;
        let accelRate: number | undefined;
        let maxSpeed: number | undefined;
        let radiusGrowPerTick: number | undefined;
        let maxRadius: number | undefined;
        let hitResetTicks: number | undefined;
        let spawnHazardKind: ProjectileState['spawnHazardKind'];
        let snareTicksOnHit: number | undefined;

        switch (arch) {
          case 'pierce_rail':
            projKind = 'rail';
            spd = Math.max(20, spd);
            pierce = Math.max(2, pierce);
            break;

          case 'charge_bow':
            projKind = 'rail';
            dmg = stats.damage * (0.65 + 2.15 * chargeRatio);
            spd = 11 + 19 * chargeRatio;
            pierce = pierce + Math.round(chargeRatio * 4);
            scale = Math.max(0.85, scale * (0.85 + 0.65 * chargeRatio));
            life = Math.round(55 + 45 * chargeRatio);
            break;

          case 'chain_lightning':
            // Tesla weapons (obj 765): ultra-fast crackling chain-lightning bolts
            projKind = 'rail';
            spd = Math.max(18, spd);
            break;

          case 'flame_spray': {
            projKind = 'flame_plume';
            const isHeavyMagmaCannon = def.uniqueId === 1091 || def.uniqueId === 1192;
            spd = isHeavyMagmaCannon
              ? Math.max(10.5, spd * 0.92)
              : Math.max(4.5, Math.min(9.5, spd * 0.72));
            drag = isHeavyMagmaCannon ? 0.975 : 0.92;
            rad = Math.max(4.5, rad);
            radiusGrowPerTick = isHeavyMagmaCannon ? 0.3 : 0.42;
            maxRadius = def.uniqueId === 1091 ? 18 : 16;
            life = isHeavyMagmaCannon
              ? Math.max(36, Math.min(48, Math.round(40 * (stats.lifeTicks / 60))))
              : Math.max(18, Math.min(34, Math.round(24 * (stats.lifeTicks / 60))));
            pierce = Math.max(3, pierce);
            if (def.projectileObject === 621 || def.uniqueId === 1131) {
              spawnHazardKind = 'acid';
            } else if (def.projectileObject === 748) {
              spawnHazardKind = 'cryo';
            } else if (def.uniqueId === 1108) {
              spawnHazardKind = 'rad';
            } else {
              spawnHazardKind = 'fire';
            }
            break;
          }

          case 'lobbed_grenade':
            projKind = 'lobbed';
            spd = Math.max(4.8, Math.min(8.5, spd * 0.62));
            z = 7;
            vz = 3.2;
            life = Math.max(48, Math.min(90, life));
            bounces = Math.max(2, bounces);
            break;

          case 'cluster_flak':
            projKind = def.projectileObject === 643 ? 'cluster' : 'flak';
            spd = Math.max(7.5, Math.min(13, spd));
            life = Math.max(24, Math.min(48, Math.round(life * 0.62)));
            break;

          case 'rocket_accel':
            projKind = 'rocket';
            maxSpeed = Math.max(13, spd * 1.65);
            spd = Math.max(3.2, spd * 0.55);
            accelRate = 1.065;
            if (def.projectileObject === 812) {
              homing = Math.max(5, homing);
            }
            if (def.uniqueId === 1083) {
              spawnHazardKind = 'fire';
            }
            break;

          case 'floor_mine':
            projKind = 'mine';
            mineSubKind = resolveMineSubKind(def);
            mineArmTicks = 22;
            spd = 3.8;
            life = 420;
            rad = 6;
            bounces = 1;
            break;

          case 'bouncer':
            projKind = 'bullet';
            bounces = Math.max(3, bounces);
            life = Math.max(95, life);
            break;

          case 'sawblade':
            projKind = 'sawblade';
            spd = Math.max(5.5, Math.min(9.5, spd * 1.4));
            bounces = Math.max(4, bounces);
            pierce = Math.max(5, pierce);
            life = Math.max(110, life);
            rad = Math.max(6, rad * 1.35);
            hitResetTicks = 10;
            break;

          case 'boomerang':
            projKind = 'boomerang';
            spd = Math.max(8, Math.min(12.5, spd * 1.15));
            pierce = Math.max(4, pierce);
            life = Math.max(58, Math.min(84, life));
            rad = Math.max(5.5, rad * 1.25);
            break;

          case 'shatter':
            projKind = 'shatter';
            break;

          case 'exotic_rat':
            projKind = 'rat';
            spd = Math.max(4.5, Math.min(6.5, spd * 0.55));
            homing = Math.max(12, homing);
            bounces = Math.max(6, bounces);
            pierce = Math.max(3, pierce);
            life = 160;
            hitResetTicks = 14;
            break;

          case 'exotic_entangler':
            projKind = 'entangler';
            snareTicksOnHit = 150;
            rad = Math.max(5.5, rad * 1.25);
            break;

          case 'exotic_pulverizer':
            projKind = 'pulverizer';
            spd = Math.max(4.5, Math.min(7.5, spd * 1.4));
            rad = 10;
            radiusGrowPerTick = 2.4;
            maxRadius = 34;
            life = 16;
            pierce = Math.max(10, pierce);
            kbMult = Math.max(3.2, kbMult * 2.2);
            break;

          case 'plasma_heavy':
            if (def.uniqueId === 1095) {
              projKind = 'plasma_bfg';
              spd = Math.max(3.2, Math.min(5.0, spd));
              rad = Math.max(9, rad * 1.6);
              pierce = Math.max(4, pierce);
              life = Math.max(110, life);
            }
            break;

          default:
            break;
        }

        // Boomerang return transformer mod (`mod_bounce_accel` / `mod_stick`) converts standard shots
        if (stats.boomerangReturn && (projKind === 'bullet' || projKind === 'rail' || projKind === 'shatter')) {
          projKind = 'boomerang';
          pierce = Math.max(2, pierce);
          life = Math.max(56, Math.min(86, life));
        }

        const proj: ProjectileState = {
          id: state.nextEntityId++,
          owner: 'player',
          weaponUniqueId: def.uniqueId,
          x: spawnBaseX,
          y: spawnBaseY,
          prevX: spawnBaseX,
          prevY: spawnBaseY,
          vx: Math.cos(shotAngle) * spd,
          vy: Math.sin(shotAngle) * spd,
          radius: rad,
          damage: dmg,
          damageType: def.damageType,
          speed: spd,
          lifeTicks: life,
          maxLifeTicks: life,
          scale,
          bouncesLeft: bounces,
          pierceLeft: pierce,
          heatseekingRate: homing,
          isMelee: false,
          projKind,
          mineSubKind,
          mineArmTicks,
          z,
          vz,
          drag,
          accelRate,
          maxSpeed,
          radiusGrowPerTick,
          maxRadius,
          hitResetTicks,
          spawnHazardKind,
          snareTicksOnHit,
          spinAngle: shotAngle,
          burnTier: stats.burnTier,
          freezeTier: stats.freezeTier,
          acidTier: stats.acidTier,
          explosiveTier,
          radioactiveTier: stats.radioactiveTier,
          lightningTier: stats.lightningTier,
          lifestealChance: stats.lifestealChance,
          knockbackMult: kbMult,
          critChanceBonus: stats.critChanceBonus,
          critChainCount: stats.critChainCount,
          splitOnHitCount: stats.splitOnHitCount,
          onKillNovaElement: stats.onKillNovaElement,
          frostPuddleTrail: stats.frostPuddleTrail,
          chainJump: stats.chainJump,
          chainJumpCount: stats.chainJumpCount,
          ethereal: stats.etherealShot,
          teleportOwner: stats.teleportShot,
          goldDropBonus: stats.goldBullet,
          ragnarokNova: stats.ragnarokNova,
          selfDamageImmune: stats.selfDamageImmune,
          cursedGlass: stats.cursedGlassMult > 1,
          color: visuals.color,
          spriteKey: visuals.spriteKey,
        };
        state.projectiles.push(proj);
      }
      p.shotsFired += count;
    }

    // Bayonette / Extra Melee Strike triggers close-range slash(es) alongside gunfire (additive count!)
    for (let m = 0; m < stats.meleeExtraAttackCount; m++) {
      const angOff = m === 0 ? 0 : m % 2 === 1 ? 0.28 : -0.28;
      executeMeleeStrike(
        state,
        p.x + Math.cos(aimAngle + angOff) * 18,
        p.y + Math.sin(aimAngle + angOff) * 18,
        aimAngle + angOff,
        Math.max(12, stats.damage * 0.65),
        0.75,
        stats,
        def.uniqueId,
        '#e5e5e5',
        false,
        'cleave',
      );
    }
  }

  // Overheat accumulation
  if (stats.overheatPerShot > 0) {
    weapon.overheat = Math.min(1, weapon.overheat + stats.overheatPerShot);
    if (weapon.overheat >= 1) {
      weapon.overheatedLockTicks = 70;
      weapon.burstRemaining = 0;
      weapon.chargeRatio = 0;
      weapon.wasFireHeld = false;
      state.events.push({
        type: 'floating_text',
        x: p.x,
        y: p.y - 16,
        text: 'OVERHEAT!',
        color: '#ff4d6d',
      });
    }
  }
}

function executeEmergencyGunButtBash(
  state: SimState,
  originX: number,
  originY: number,
  aimAngle: number,
  damage: number,
  weaponUniqueId: number,
): void {
  const slashRadius = 26;
  const slashArc = 1.5;

  state.events.push({
    type: 'melee_slash',
    x: originX,
    y: originY,
    angle: aimAngle,
    radius: slashRadius,
    arc: slashArc,
    color: '#ffbe0b',
    style: 'cleave',
  });

  if (!reserveProjectileSlot(state, 'critical')) return;
  const proj: ProjectileState = {
    id: state.nextEntityId++,
    owner: 'player',
    weaponUniqueId,
    x: originX,
    y: originY,
    prevX: originX,
    prevY: originY,
    vx: Math.cos(aimAngle) * 2.2,
    vy: Math.sin(aimAngle) * 2.2,
    radius: 16,
    damage,
    damageType: 3,
    speed: 2.2,
    lifeTicks: 4,
    maxLifeTicks: 4,
    scale: 0.9,
    bouncesLeft: 0,
    pierceLeft: 6,
    heatseekingRate: 0,
    isMelee: true,
    meleeArc: slashArc,
    meleeAngle: aimAngle,
    meleeStyle: 'cleave',
    canReflect: false,
    burnTier: 0,
    freezeTier: 0,
    acidTier: 0,
    explosiveTier: 0,
    radioactiveTier: 0,
    lightningTier: 0,
    lifestealChance: 0,
    chainJump: false,
    chainJumpCount: 0,
    ethereal: false,
    teleportOwner: false,
    goldDropBonus: false,
    ragnarokNova: false,
    selfDamageImmune: true,
    color: '#ffbe0b',
    spriteKey: 'proj_bullet',
  };
  state.projectiles.push(proj);
}

export function tryFireWeapon(
  state: SimState,
  weapon: WeaponInstance,
  aimAngle: number,
  aimWorldX: number,
  aimWorldY: number,
  opts: { isOffhand?: boolean; freeAmmo?: boolean; suppressDryBash?: boolean; chargeRatio?: number } = {},
): boolean {
  const p = state.player;
  if (weapon.cooldownTicks > 0 || weapon.overheatedLockTicks > 0 || weapon.burstRemaining > 0) {
    return false;
  }

  const def = getWeaponDef(weapon.uniqueId);
  const arch = resolveWeaponArchetype(def);
  const stats = computeEffectiveWeaponStats(
    def,
    weapon.mods,
    weapon.golden,
    state.skillRanks,
    p.outcastId,
    weapon.overclockLevel ?? 0,
    p.weaponTemperBonus ?? 0,
  );
  const chargeRatio = opts.chargeRatio ?? 0.5;

  // Spin-up gating for rotary windup weapons (miniguns & saws — NOT charge-release bows/hammers!)
  const windupMult =
    def.windupMax > 0 && !isChargeReleaseArchetype(arch)
      ? 1.8 - weapon.windup * 0.8
      : 1;

  // Ammo check (ammoType === 0 melee is always free; grind melee paces fuel every 4 ticks)
  const isMagicLeafFree = p.outcastId === 'gunilla' && p.powerActiveTicks > 0;
  let effectiveAmmoCost = stats.ammoCost;
  let payAmmoThisTick = def.ammoType !== 0 && !opts.freeAmmo && !isMagicLeafFree;

  if (payAmmoThisTick && arch === 'grind') {
    const tickCount = weapon.grindFuelTick ?? 0;
    weapon.grindFuelTick = tickCount + 1;
    effectiveAmmoCost = Math.max(1, Math.min(2, stats.ammoCost));
    if (tickCount % 4 !== 0 && p.ammo[def.ammoType] >= effectiveAmmoCost) {
      payAmmoThisTick = false;
    }
  }

  if (payAmmoThisTick) {
    if (p.ammo[def.ammoType] < effectiveAmmoCost) {
      if (opts.isOffhand || opts.suppressDryBash) {
        return false;
      }
      // Emergency Melee Gun-Butt Bash when completely dry (prevents ammo softlocks)
      const bashDamage = 18 + p.level * 2;
      const cosA = Math.cos(aimAngle);
      const sinA = Math.sin(aimAngle);
      const bashX = p.x + cosA * 14;
      const bashY = p.y + sinA * 14;

      weapon.cooldownTicks = 22;
      weapon.recoilOffset = -8;
      weapon.recoilAngle = 0.25;
      addCameraTrauma(state, 0.1, cosA, sinA);

      executeEmergencyGunButtBash(state, bashX, bashY, aimAngle, bashDamage, def.uniqueId);
      p.shotsFired += 1;

      state.events.push({
        type: 'floating_text',
        x: p.x,
        y: p.y - 16,
        text: 'DRY! BASH',
        color: '#ff9f1c',
        scale: 0.85,
      });
      return true;
    }
    if (!chance(state, stats.ammoSaveChance)) {
      p.ammo[def.ammoType] = Math.max(0, p.ammo[def.ammoType] - effectiveAmmoCost);
    }
  }

  // Outcast fire-rate bonuses (Britta Metal Berserk, Gunilla Dual Wield, Stellan Counterattack) + Hyper Tempo Run Modifier
  let outcastCdr = 1;
  if (p.outcastId === 'britta' && p.powerActiveTicks > 0) {
    outcastCdr *= 0.55;
  }
  if (p.outcastId === 'gunilla' && p.abilityActiveTicks > 0) {
    outcastCdr *= getSkillEffectValue(
      state.skillRanks,
      'dual_wield_cooldown_mult',
      0.92,
      p.outcastId,
    );
  }
  if (p.outcastId === 'stellan' && (p.counterattackTicks ?? 0) > 0) {
    const counterCdr = getSkillEffectValue(
      state.skillRanks,
      'counterattack_cdr',
      0,
      p.outcastId,
    );
    if (counterCdr > 0) {
      outcastCdr *= Math.max(0.35, 1 - counterCdr);
    }
  }
  if (computeRunModifiers(state.activeModifiers).hyperTempoAdrenaline) {
    outcastCdr *= 0.87;
  }

  let computedCooldown = stats.cooldown * windupMult * outcastCdr;
  if (arch === 'charge_bow') {
    computedCooldown = Math.max(16, stats.cooldown * (0.28 + 0.52 * chargeRatio) * outcastCdr);
  } else if (arch === 'slam') {
    computedCooldown = Math.max(14, stats.cooldown * (0.45 + 0.4 * chargeRatio) * outcastCdr);
  } else if (arch === 'grind') {
    const grindBaseCd = Math.max(3, Math.min(5, stats.burstCooldown || stats.cooldown));
    const extraBurst = Math.max(0, stats.burstCount - Math.max(1, def.burstCount));
    const burstRateMult = extraBurst > 0 ? Math.max(0.65, 1 - extraBurst * 0.08) : 1;
    computedCooldown = Math.max(2, grindBaseCd * windupMult * outcastCdr * burstRateMult);
  }

  weapon.cooldownTicks = Math.max(1, Math.round(computedCooldown));
  weapon.burstRemaining = arch === 'grind' ? 0 : Math.max(0, stats.burstCount - 1);
  weapon.burstTicks = arch === 'grind' ? 0 : stats.burstCooldown;

  fireSingleVolley(
    state,
    weapon,
    def,
    stats,
    aimAngle,
    aimWorldX,
    aimWorldY,
    Boolean(opts.isOffhand),
    chargeRatio,
  );
  return true;
}

function stepPendingMeleeEchoes(
  state: SimState,
  weapon: WeaponInstance,
  aimAngle: number,
  aimWorldX: number,
  aimWorldY: number,
): void {
  if ((weapon.meleeEchoRemaining ?? 0) <= 0 || (weapon.meleeEchoTicks ?? 0) > 0) {
    return;
  }
  const def = getWeaponDef(weapon.uniqueId);
  if (!isMeleeWeaponDef(def)) {
    weapon.meleeEchoRemaining = 0;
    return;
  }
  const stats = computeEffectiveWeaponStats(
    def,
    weapon.mods,
    weapon.golden,
    state.skillRanks,
    state.player.outcastId,
    weapon.overclockLevel ?? 0,
    state.player.weaponTemperBonus ?? 0,
  );
  const arch = resolveWeaponArchetype(def) as MeleeWeaponArchetype;
  const visuals = getProjectileVisuals(def, stats, arch);
  const stepIdx = weapon.meleeEchoStep ?? 1;
  const isFinalEcho = (weapon.meleeEchoRemaining ?? 1) <= 1;
  const sign = stepIdx % 2 === 1 ? 1 : -1;
  const fanAngle = aimAngle + sign * (0.16 + Math.min(2, Math.floor((stepIdx - 1) / 2)) * 0.12);
  const nativeBonus = stepIdx < Math.max(1, def.projectileAmount);
  const echoDmg = stats.damage * (nativeBonus ? 1.0 : 0.82);
  const p = state.player;
  const rawOffset = Math.max(14, Math.min(30, (def.projectileOffset || 24) * 0.56 + stepIdx * 1.5));
  let ox = p.x + Math.cos(fanAngle) * rawOffset;
  let oy = p.y + Math.sin(fanAngle) * rawOffset;

  if (stats.teleportShot) {
    const warped = resolveTeleporterOrigin(state, ox, oy, fanAngle, aimWorldX, aimWorldY, 6);
    ox = warped.spawnX;
    oy = warped.spawnY;
  }

  executeMeleeStrike(
    state,
    ox,
    oy,
    fanAngle,
    echoDmg,
    stats.projectileScale * 0.96,
    stats,
    def.uniqueId,
    visuals.color,
    weaponReflectsProjectiles(def),
    arch === 'slam' ? 'cleave' : arch,
    0.5,
    isFinalEcho ? 1.0 : 0.22,
  );

  weapon.meleeEchoRemaining = (weapon.meleeEchoRemaining ?? 1) - 1;
  weapon.meleeEchoStep = stepIdx + 1;
  weapon.meleeEchoTicks = 2;
}

export function stepWeapons(
  state: SimState,
  input: InputFrame,
  activeStats: EffectiveWeaponStats,
): void {
  const p = state.player;
  const activeWeapon = p.weapons[p.activeSlot];
  const offhandSlot: 0 | 1 = p.activeSlot === 0 ? 1 : 0;
  const offhandWeapon = p.weapons[offhandSlot];

  const isDualWielding = p.outcastId === 'gunilla' && p.abilityActiveTicks > 0;
  const wantsFire = input.firePrimary || p.bufferedInput.fire > 0;

  const consumeBurstFollowupAmmo = (
    weapon: WeaponInstance,
    def: WeaponDef,
    stats: EffectiveWeaponStats,
  ): boolean => {
    if (def.ammoType === 0) return true;
    if (p.outcastId === 'gunilla' && p.powerActiveTicks > 0) return true;
    const nativeBurst = Math.max(1, Math.min(12, def.burstCount));
    const shotIndexInBurst = stats.burstCount - weapon.burstRemaining;
    if (shotIndexInBurst < nativeBurst) return true;
    const perBurstCost = Math.max(1, Math.round(stats.ammoCost / nativeBurst));
    if (p.ammo[def.ammoType] < perBurstCost) {
      weapon.burstRemaining = 0;
      return false;
    }
    if (!chance(state, stats.ammoSaveChance)) {
      p.ammo[def.ammoType] = Math.max(0, p.ammo[def.ammoType] - perBurstCost);
    }
    return true;
  };

  const isMagicLeafFree = p.outcastId === 'gunilla' && p.powerActiveTicks > 0;
  let offhandLive = false;
  if (isDualWielding && offhandWeapon && offhandWeapon.overheatedLockTicks <= 0) {
    const offDef = getWeaponDef(offhandWeapon.uniqueId);
    const offStats = computeEffectiveWeaponStats(
      offDef,
      offhandWeapon.mods,
      offhandWeapon.golden,
      state.skillRanks,
      p.outcastId,
      offhandWeapon.overclockLevel ?? 0,
      p.weaponTemperBonus ?? 0,
    );
    offhandLive =
      offDef.ammoType === 0 ||
      isMagicLeafFree ||
      offhandWeapon.burstRemaining > 0 ||
      p.ammo[offDef.ammoType] >= offStats.ammoCost;
  }

  const spawnSlamParryBrace = (
    def: WeaponDef,
    stats: EffectiveWeaponStats,
  ): void => {
    if (!reserveProjectileSlot(state, 'critical')) return;
    const cosP = Math.cos(p.aimAngle);
    const sinP = Math.sin(p.aimAngle);
    state.projectiles.push({
      id: state.nextEntityId++,
      owner: 'player',
      weaponUniqueId: def.uniqueId,
      x: p.x + cosP * 14,
      y: p.y + sinP * 14,
      prevX: p.x + cosP * 14,
      prevY: p.y + sinP * 14,
      vx: cosP * 1.2,
      vy: sinP * 1.2,
      radius: 22,
      damage: 0,
      damageType: 3,
      speed: 1.2,
      lifeTicks: 6,
      maxLifeTicks: 6,
      scale: stats.projectileScale,
      bouncesLeft: 0,
      pierceLeft: 0,
      heatseekingRate: stats.heatseekingRate,
      isMelee: true,
      meleeArc: 1.9,
      meleeAngle: p.aimAngle,
      meleeStyle: 'cleave',
      meleeReflectBounceAdd: stats.meleeReflectBounceAdd,
      meleeReflectSpeedMult: stats.meleeReflectSpeedMult,
      canReflect: true,
      burnTier: 0,
      freezeTier: 0,
      acidTier: 0,
      explosiveTier: 0,
      radioactiveTier: 0,
      lightningTier: 0,
      lifestealChance: 0,
      chainJump: false,
      chainJumpCount: 0,
      ethereal: false,
      teleportOwner: false,
      goldDropBonus: false,
      ragnarokNova: false,
      selfDamageImmune: true,
      color: '#7ef9ff',
      spriteKey: 'proj_bullet',
    });
  };

  if (activeWeapon) {
    const activeDef = getWeaponDef(activeWeapon.uniqueId);
    const activeArch = resolveWeaponArchetype(activeDef);
    const isChargeWeapon = isChargeReleaseArchetype(activeArch);

    updateWeaponTimers(state, activeWeapon, wantsFire, input.reloadOrVentPressed);

    // Continuous hold-to-grind weapons halt immediately upon trigger release
    if (activeArch === 'grind' && !wantsFire && activeWeapon.burstRemaining > 0) {
      activeWeapon.burstRemaining = 0;
      activeWeapon.burstTicks = 0;
    }

    // Execute queued staggered melee combo echoes (Scythe x4, Fork x3, Spoon x3, multishot melee!)
    stepPendingMeleeEchoes(state, activeWeapon, p.aimAngle, input.aimWorldX, input.aimWorldY);

    // Continue queued burst shots
    let firedBurstThisTick = false;
    if (activeWeapon.burstRemaining > 0 && activeWeapon.burstTicks <= 0 && activeWeapon.overheatedLockTicks <= 0) {
      const stats = computeEffectiveWeaponStats(
        activeDef,
        activeWeapon.mods,
        activeWeapon.golden,
        state.skillRanks,
        p.outcastId,
        activeWeapon.overclockLevel ?? 0,
        p.weaponTemperBonus ?? 0,
      );
      if (consumeBurstFollowupAmmo(activeWeapon, activeDef, stats)) {
        activeWeapon.burstRemaining -= 1;
        activeWeapon.burstTicks = stats.burstCooldown;
        fireSingleVolley(state, activeWeapon, activeDef, stats, p.aimAngle, input.aimWorldX, input.aimWorldY, false);
        firedBurstThisTick = true;
        if (activeWeapon.burstRemaining === 0 && activeWeapon.cooldownTicks < stats.burstCooldown) {
          activeWeapon.cooldownTicks = stats.burstCooldown;
        }
      }
    }

    const canMirrorDualWield =
      activeDef.ammoType === 0 ||
      isMagicLeafFree ||
      p.ammo[activeDef.ammoType] >= activeStats.ammoCost;

    // Hold-to-charge & Release-to-fire path (PROTON BOW & Charge-Slam Warhammers/Meteor)
    if (isChargeWeapon) {
      if (wantsFire && activeWeapon.overheatedLockTicks <= 0 && activeWeapon.cooldownTicks <= 0) {
        const justStartedCharge = !activeWeapon.wasFireHeld;
        activeWeapon.wasFireHeld = true;
        activeWeapon.chargeAimAngle = p.aimAngle;
        activeWeapon.chargeAimWorldX = input.aimWorldX;
        activeWeapon.chargeAimWorldY = input.aimWorldY;
        p.bufferedInput.fire = 0;

        // Reflecting Charge-Slam weapons raise a responsive defensive parry-brace on press
        // so players can still reflect point-blank incoming bullets while charging up a slam!
        if (justStartedCharge && activeArch === 'slam' && weaponReflectsProjectiles(activeDef)) {
          spawnSlamParryBrace(activeDef, activeStats);
        }
      } else if (!wantsFire && activeWeapon.wasFireHeld) {
        const releasedCharge = Math.max(0.15, activeWeapon.chargeRatio ?? 0.15);
        const isNeutralAim = input.aimWorldX === 0 && input.aimWorldY === 0;
        const releaseAim = isNeutralAim ? (activeWeapon.chargeAimAngle ?? p.aimAngle) : p.aimAngle;
        const releaseWorldX = isNeutralAim ? (activeWeapon.chargeAimWorldX ?? p.x + Math.cos(releaseAim) * 80) : input.aimWorldX;
        const releaseWorldY = isNeutralAim ? (activeWeapon.chargeAimWorldY ?? p.y + Math.sin(releaseAim) * 80) : input.aimWorldY;
        activeWeapon.wasFireHeld = false;
        activeWeapon.chargeRatio = 0;
        activeWeapon.windup = 0;
        if (!firedBurstThisTick) {
          if (
            tryFireWeapon(state, activeWeapon, releaseAim, releaseWorldX, releaseWorldY, {
              chargeRatio: releasedCharge,
              suppressDryBash: offhandLive,
            }) &&
            isDualWielding &&
            !offhandWeapon &&
            canMirrorDualWield
          ) {
            const mirrorFree = activeDef.ammoType === 0 || isMagicLeafFree;
            if (mirrorFree || p.ammo[activeDef.ammoType] >= activeStats.ammoCost) {
              if (!mirrorFree && !chance(state, activeStats.ammoSaveChance)) {
                p.ammo[activeDef.ammoType] = Math.max(0, p.ammo[activeDef.ammoType] - activeStats.ammoCost);
              }
              fireSingleVolley(
                state,
                activeWeapon,
                activeDef,
                activeStats,
                releaseAim + 0.06,
                releaseWorldX,
                releaseWorldY,
                true,
                releasedCharge,
              );
            }
          }
        }
      }
    } else if (wantsFire) {
      // Standard / Spin-up / Continuous-grind trigger path
      if (!firedBurstThisTick) {
        if (
          tryFireWeapon(state, activeWeapon, p.aimAngle, input.aimWorldX, input.aimWorldY, {
            suppressDryBash: offhandLive,
          })
        ) {
          p.bufferedInput.fire = 0;
          if (isDualWielding && !offhandWeapon && canMirrorDualWield) {
            const mirrorFree = activeDef.ammoType === 0 || isMagicLeafFree;
            if (mirrorFree || p.ammo[activeDef.ammoType] >= activeStats.ammoCost) {
              if (!mirrorFree && !chance(state, activeStats.ammoSaveChance)) {
                p.ammo[activeDef.ammoType] = Math.max(0, p.ammo[activeDef.ammoType] - activeStats.ammoCost);
              }
              fireSingleVolley(state, activeWeapon, activeDef, activeStats, p.aimAngle + 0.06, input.aimWorldX, input.aimWorldY, true);
            }
          }
        }
      }
    } else if (!firedBurstThisTick && activeStats.meleeAutoAttack && activeWeapon.cooldownTicks <= 0) {
      let nearest: { x: number; y: number } | null = null;
      let bestDSq = 58 * 58;
      for (let i = 0; i < state.enemies.length; i++) {
        const e = state.enemies[i];
        if (e.hp <= 0) continue;
        const dSq = (e.x - p.x) * (e.x - p.x) + (e.y - p.y) * (e.y - p.y);
        if (dSq < bestDSq) {
          bestDSq = dSq;
          nearest = e;
        }
      }
      if (nearest) {
        const activeIsMelee = isMeleeWeaponDef(activeDef);
        const autoAngle = Math.atan2(nearest.y - p.y, nearest.x - p.x);
        if (activeIsMelee) {
          tryFireWeapon(state, activeWeapon, autoAngle, nearest.x, nearest.y, { chargeRatio: 0.45 });
        } else {
          activeWeapon.cooldownTicks = Math.max(16, Math.min(24, Math.round(activeStats.cooldown)));
          executeMeleeStrike(
            state,
            p.x + Math.cos(autoAngle) * 16,
            p.y + Math.sin(autoAngle) * 16,
            autoAngle,
            Math.max(14, activeStats.damage * 0.65),
            0.8,
            activeStats,
            activeDef.uniqueId,
            '#f77f00',
            false,
            'cleave',
          );
        }
      }
    }
  }

  if (offhandWeapon) {
    const offhandDef = getWeaponDef(offhandWeapon.uniqueId);
    const offhandArch = resolveWeaponArchetype(offhandDef);
    const offhandIsCharge = isChargeReleaseArchetype(offhandArch);

    // Clear any held-trigger charge latch or pending burst immediately when a weapon is stowed
    // (or when Dual Wield ends) so swapping back later never fires a stale stored charge.
    if (!isDualWielding) {
      offhandWeapon.burstRemaining = 0;
      offhandWeapon.burstTicks = 0;
      if (offhandWeapon.wasFireHeld || (offhandWeapon.chargeRatio ?? 0) > 0) {
        offhandWeapon.wasFireHeld = false;
        offhandWeapon.chargeRatio = 0;
        if (offhandIsCharge) {
          offhandWeapon.windup = 0;
        }
      }
    }

    updateWeaponTimers(state, offhandWeapon, isDualWielding && wantsFire, input.reloadOrVentPressed);
    stepPendingMeleeEchoes(state, offhandWeapon, p.aimAngle, input.aimWorldX, input.aimWorldY);

    if (isDualWielding) {
      if (offhandArch === 'grind' && !wantsFire && offhandWeapon.burstRemaining > 0) {
        offhandWeapon.burstRemaining = 0;
        offhandWeapon.burstTicks = 0;
      }

      let offhandBurstFiredThisTick = false;
      if (offhandWeapon.burstRemaining > 0 && offhandWeapon.burstTicks <= 0 && offhandWeapon.overheatedLockTicks <= 0) {
        const stats = computeEffectiveWeaponStats(
          offhandDef,
          offhandWeapon.mods,
          offhandWeapon.golden,
          state.skillRanks,
          p.outcastId,
          offhandWeapon.overclockLevel ?? 0,
          p.weaponTemperBonus ?? 0,
        );
        if (consumeBurstFollowupAmmo(offhandWeapon, offhandDef, stats)) {
          offhandWeapon.burstRemaining -= 1;
          offhandWeapon.burstTicks = stats.burstCooldown;
          fireSingleVolley(state, offhandWeapon, offhandDef, stats, p.aimAngle, input.aimWorldX, input.aimWorldY, true);
          offhandBurstFiredThisTick = true;
          if (offhandWeapon.burstRemaining === 0 && offhandWeapon.cooldownTicks < stats.burstCooldown) {
            offhandWeapon.cooldownTicks = stats.burstCooldown;
          }
        }
      }

      if (offhandIsCharge) {
        if (wantsFire && offhandWeapon.overheatedLockTicks <= 0 && offhandWeapon.cooldownTicks <= 0) {
          const justStartedCharge = !offhandWeapon.wasFireHeld;
          offhandWeapon.wasFireHeld = true;
          offhandWeapon.chargeAimAngle = p.aimAngle;
          offhandWeapon.chargeAimWorldX = input.aimWorldX;
          offhandWeapon.chargeAimWorldY = input.aimWorldY;
          p.bufferedInput.fire = 0;

          if (justStartedCharge && offhandArch === 'slam' && weaponReflectsProjectiles(offhandDef)) {
            const offStats = computeEffectiveWeaponStats(
              offhandDef,
              offhandWeapon.mods,
              offhandWeapon.golden,
              state.skillRanks,
              p.outcastId,
              offhandWeapon.overclockLevel ?? 0,
              p.weaponTemperBonus ?? 0,
            );
            spawnSlamParryBrace(offhandDef, offStats);
          }
        } else if (!wantsFire && offhandWeapon.wasFireHeld) {
          const releasedCharge = Math.max(0.15, offhandWeapon.chargeRatio ?? 0.15);
          const isNeutralAim = input.aimWorldX === 0 && input.aimWorldY === 0;
          const releaseAim = isNeutralAim ? (offhandWeapon.chargeAimAngle ?? p.aimAngle) : p.aimAngle;
          const releaseWorldX = isNeutralAim ? (offhandWeapon.chargeAimWorldX ?? p.x + Math.cos(releaseAim) * 80) : input.aimWorldX;
          const releaseWorldY = isNeutralAim ? (offhandWeapon.chargeAimWorldY ?? p.y + Math.sin(releaseAim) * 80) : input.aimWorldY;
          offhandWeapon.wasFireHeld = false;
          offhandWeapon.chargeRatio = 0;
          offhandWeapon.windup = 0;
          if (!offhandBurstFiredThisTick) {
            tryFireWeapon(state, offhandWeapon, releaseAim, releaseWorldX, releaseWorldY, {
              isOffhand: true,
              chargeRatio: releasedCharge,
            });
          }
        }
      } else if (wantsFire && !offhandBurstFiredThisTick) {
        tryFireWeapon(state, offhandWeapon, p.aimAngle, input.aimWorldX, input.aimWorldY, {
          isOffhand: true,
        });
      }
    }
  }

  // Additive Magnet Pull vortex (scales radius & force cleanly with stacked magnet mods!)
  if (activeStats.magnetPullCount > 0 && state.tick % 4 === 0) {
    const pullRadius = 135 + (activeStats.magnetPullCount - 1) * 42;
    const pullForce = 0.35 + (activeStats.magnetPullCount - 1) * 0.24;
    for (let i = 0; i < state.enemies.length; i++) {
      const e = state.enemies[i];
      if (e.hp <= 0 || e.isBoss) continue;
      const dx = p.x - e.x;
      const dy = p.y - e.y;
      const dist = Math.hypot(dx, dy);
      if (dist > 34 && dist < pullRadius) {
        e.vx += (dx / dist) * pullForce;
        e.vy += (dy / dist) * pullForce;
      }
    }
  }

  // Additive Sentient Gun Drones (mod_gun_drone / rune_soul / mod_sentient_ai -> up to 3 simultaneous drones!)
  if (activeStats.sentientTurretCount > 0) {
    const desiredDrones = Math.min(3, activeStats.sentientTurretCount);
    const existingDrones = state.companions.filter((c) => c.kind === 'gun_drone');
    const droneDmg = Math.max(8, Math.round(activeStats.damage * 0.55));

    for (let i = 0; i < existingDrones.length; i++) {
      existingDrones[i].lifeTicks = Math.max(existingDrones[i].lifeTicks, 90);
      existingDrones[i].damage = droneDmg;
    }

    for (let idx = existingDrones.length; idx < desiredDrones; idx++) {
      if (state.companions.length >= 16) break;
      const orbitAngle = (Math.PI * 2 * idx) / desiredDrones;
      const dx = p.x + Math.cos(orbitAngle) * 24;
      const dy = p.y + Math.sin(orbitAngle) * 24;
      state.companions.push({
        id: state.nextEntityId++,
        kind: 'gun_drone',
        x: dx,
        y: dy,
        prevX: dx,
        prevY: dy,
        vx: 0,
        vy: 0,
        angle: orbitAngle,
        radius: 6,
        lifeTicks: 120,
        fireCooldown: 14 + idx * 6,
        damage: droneDmg,
      });
    }
  }
}
