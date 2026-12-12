// ============================================================================
// KRUNKEDFALL — Weapon Mod Composition & Yggdrasil Skill Graph
// ============================================================================
// Composes ALL 76 mods from `src/data/mods.ts`, Golden Upgrades, and Yggdrasil
// Skill Tree passive nodes into deterministic effective weapon & player stats.

import type {
  ElementType,
  SimState,
  WeaponDef,
} from '../contracts/index.js';
import {
  MOD_BY_ID,
  RUN_MODIFIER_BY_ID,
  SKILL_NODES,
} from '../data/index.js';

export const BASE_WEAPON_MOD_LIMIT = 4;

export function recordShieldDamage(state: SimState, absorbed: number): void {
  if (absorbed <= 0) return;
  state.player.shieldDamageDebt = (state.player.shieldDamageDebt ?? 0) + absorbed;
}

export function recordShieldRegen(state: SimState, gained: number): void {
  if (gained <= 0) return;
  const prev = state.player.shieldDamageDebt ?? 0;
  state.player.shieldDamageDebt = prev <= gained ? 0 : prev - gained;
}

export function resetShieldDamageDebt(state: SimState): void {
  state.player.shieldDamageDebt = 0;
}

export interface EffectiveWeaponStats {
  cooldown: number;
  burstCount: number;
  burstCooldown: number;
  projectileAmount: number;
  projectileSpeed: number;
  projectileSpread: number; // degrees
  damage: number;
  projectileScale: number;
  extraBounces: number;
  pierce: number;
  heatseekingRate: number;
  overheatPerShot: number;
  ammoCost: number;
  lifeTicks: number;
  lifestealChance: number;
  refundChance: number;
  knockbackMult: number;
  critChanceBonus: number;
  burnTier: number;
  freezeTier: number;
  acidTier: number;
  explosiveTier: number;
  radioactiveTier: number;
  lightningTier: number;
  laserSight: boolean;
  chainJump: boolean;
  magnetPull: boolean;
  sentientTurret: boolean;
  meleeExtraAttack: boolean;
  meleeAutoAttack: boolean;
  selfDamageImmune: boolean;
  elementImmunities: ElementType[];
  goldBullet: boolean;
  teleportShot: boolean;
  etherealShot: boolean;
  ragnarokNova: boolean;
  // Passive bonuses granted to the player while wielding this weapon
  armorAdd: number;
  shieldAdd: number;
  speedMult: number;
  pickupRangeMult: number;
  passiveAmmoRegen: number;
}

export interface RunModifierSummary {
  enemyHpMult: number;
  enemySpeedMult: number;
  dropQualityBonus: number;
  freezeRateMult: number;
  scoreMult: number;
}

/**
 * Computes the effective value for a Yggdrasil skill `effectKey` given current
 * `skillRanks`. If unallocated, returns `defaultValue`.
 */
export function getSkillEffectValue(
  skillRanks: Record<string, number>,
  effectKey: string,
  defaultValue: number,
): number {
  for (let i = 0; i < SKILL_NODES.length; i++) {
    const node = SKILL_NODES[i];
    if (node.effectKey !== effectKey) continue;
    const rank = skillRanks[node.id] ?? 0;
    if (rank <= 0) return defaultValue;
    const clampedRank = Math.min(rank, node.valuesPerRank.length);
    return node.valuesPerRank[clampedRank - 1] ?? defaultValue;
  }
  return defaultValue;
}

/**
 * Returns the maximum number of mods attachable to a single weapon.
 */
export function getWeaponModLimit(skillRanks: Record<string, number>): number {
  return BASE_WEAPON_MOD_LIMIT + Math.floor(getSkillEffectValue(skillRanks, 'weapon_mod_limit_add', 0));
}

/**
 * Aggregates all active Run Modifiers from the Run Modifier Stone.
 */
export function computeRunModifiers(activeModifierIds: readonly string[]): RunModifierSummary {
  let validCount = 0;
  let hpBonusSum = 0;
  let speedBonusSum = 0;
  let dropQualityBonus = 0;
  let freezeBonusSum = 0;
  let scoreBonusSum = 0;

  let singleSummary: RunModifierSummary | null = null;

  for (let i = 0; i < activeModifierIds.length; i++) {
    const mod = RUN_MODIFIER_BY_ID.get(activeModifierIds[i]);
    if (!mod) continue;
    validCount += 1;
    hpBonusSum += mod.enemyHpMult - 1;
    speedBonusSum += mod.enemySpeedMult - 1;
    dropQualityBonus += mod.dropQualityBonus;
    freezeBonusSum += mod.freezeRateMult - 1;
    scoreBonusSum += mod.scoreMult - 1;
    if (validCount === 1) {
      singleSummary = {
        enemyHpMult: mod.enemyHpMult,
        enemySpeedMult: mod.enemySpeedMult,
        dropQualityBonus: mod.dropQualityBonus,
        freezeRateMult: mod.freezeRateMult,
        scoreMult: mod.scoreMult,
      };
    }
  }

  if (validCount === 0) {
    return {
      enemyHpMult: 1,
      enemySpeedMult: 1,
      dropQualityBonus: 0,
      freezeRateMult: 1,
      scoreMult: 1,
    };
  }
  if (validCount === 1 && singleSummary) {
    return singleSummary;
  }

  // Combine stacked Run Modifiers additively above 1.0 with survival-preserving caps
  // so multi-modifier challenges stay intense without triggering 2s instant-freeze
  // or 25x HP unwinnable softlocks.
  return {
    enemyHpMult: Math.max(1, Math.min(5.5, 1 + hpBonusSum)),
    enemySpeedMult: Math.max(1, Math.min(1.85, 1 + speedBonusSum)),
    dropQualityBonus,
    freezeRateMult: Math.max(1, Math.min(3.0, 1 + freezeBonusSum)),
    scoreMult: Math.max(1, Math.min(12.0, Number((1 + scoreBonusSum * 1.35).toFixed(2)))),
  };
}

/**
 * Canonical melee classifier: true for dedicated `class === 1` melee weapons
 * (and legacy zero-ammo low-speed melee defs), never misclassifying ranged
 * `class === 0` armor-piercing firearms (`damageType === 3`, e.g. Anti-Tank Rifle
 * #1023 & Unmaker #1046) as short-range melee slashes.
 */
export function isMeleeWeaponDef(
  weaponDef: Pick<WeaponDef, 'class' | 'ammoType' | 'projectileSpeed'>,
): boolean {
  return weaponDef.class === 1 || (weaponDef.ammoType === 0 && weaponDef.projectileSpeed <= 3);
}

/**
 * Composes every attached ModDef, Golden Upgrade bonus (+35% damage, +15% fire
 * rate, -20% overheat), and Yggdrasil Skill Tree modifier into concrete weapon
 * execution parameters. Zero dead mods — all 76 mods in `src/data/mods.ts`
 * affect gameplay cleanly.
 */
export function computeEffectiveWeaponStats(
  weaponDef: WeaponDef,
  modIds: readonly string[],
  golden = false,
  skillRanks: Record<string, number> = {},
): EffectiveWeaponStats {
  const isMelee = isMeleeWeaponDef(weaponDef);

  let cooldownMult = 1;
  let burstCountAdd = 0;
  let projectileAmountAdd = 0;
  let projectileAmountMult = 1;
  let projectileSpeedMult = 1;
  let projectileSpreadAdd = 0;
  let projectileSpreadMult = 1;
  let damageMult = 1;
  let projectileScaleMult = 1;
  let extraBouncesAdd = 0;
  let pierceAdd = 0;
  let heatseekingAdd = 0;
  let overheatMult = 1;
  let lifestealAdd = 0;
  let refundChanceAdd = 0;
  let knockbackMult = 1;
  let ammoCostMult = 1;
  let lifeTicksMult = 1;

  let burnTier = weaponDef.burnTier;
  let freezeTier = weaponDef.freezeTier;
  let acidTier = weaponDef.acidTier;
  let explosiveTier = weaponDef.explosiveTier;
  let radioactiveTier = weaponDef.radioactiveTier;
  let lightningTier = 0;

  let laserSight = weaponDef.laserSight;
  let chainJump = false;
  let magnetPull = false;
  let sentientTurret = false;
  let meleeExtraAttack = false;
  let meleeAutoAttack = false;
  let selfDamageImmune = false;
  const elementImmunities: ElementType[] = [];
  let goldBullet = false;
  let teleportShot = false;
  let etherealShot = false;
  let ragnarokNova = false;

  let armorAdd = 0;
  let shieldAdd = 0;
  let speedMult = 1;
  let pickupRangeMult = 1;
  let passiveAmmoRegen = 0;

  for (let i = 0; i < modIds.length; i++) {
    const mod = MOD_BY_ID.get(modIds[i]);
    if (!mod) continue;
    const d = mod.modifiers;

    if (d.cooldownMult !== undefined) cooldownMult *= d.cooldownMult;
    if (d.burstCountAdd !== undefined) burstCountAdd += d.burstCountAdd;
    if (d.projectileAmountAdd !== undefined) projectileAmountAdd += d.projectileAmountAdd;
    if (d.projectileAmountMult !== undefined) projectileAmountMult *= d.projectileAmountMult;
    if (d.projectileSpeedMult !== undefined) projectileSpeedMult *= d.projectileSpeedMult;
    if (d.projectileSpreadAdd !== undefined) projectileSpreadAdd += d.projectileSpreadAdd;
    if (d.projectileSpreadMult !== undefined) projectileSpreadMult *= d.projectileSpreadMult;
    if (d.damageMult !== undefined) damageMult *= d.damageMult;
    if (d.projectileScaleMult !== undefined) projectileScaleMult *= d.projectileScaleMult;
    if (d.extraBouncesAdd !== undefined) extraBouncesAdd += d.extraBouncesAdd;
    if (d.pierceAdd !== undefined) pierceAdd += d.pierceAdd;
    if (d.heatseekingAdd !== undefined) heatseekingAdd += d.heatseekingAdd;
    if (d.overheatMult !== undefined) overheatMult *= d.overheatMult;
    if (d.lifestealAdd !== undefined) lifestealAdd += d.lifestealAdd;
    if (d.refundChanceAdd !== undefined) refundChanceAdd += d.refundChanceAdd;
    if (d.knockbackMult !== undefined) knockbackMult *= d.knockbackMult;
    if (d.ammoCostMult !== undefined) ammoCostMult *= d.ammoCostMult;
    if (d.lifeTicksMult !== undefined) lifeTicksMult *= d.lifeTicksMult;

    if (d.burnTierAdd !== undefined) burnTier += d.burnTierAdd;
    if (d.freezeTierAdd !== undefined) freezeTier += d.freezeTierAdd;
    if (d.acidTierAdd !== undefined) acidTier += d.acidTierAdd;
    if (d.explosiveTierAdd !== undefined) explosiveTier += d.explosiveTierAdd;
    if (d.radioactiveTierAdd !== undefined) radioactiveTier += d.radioactiveTierAdd;
    if (d.lightningTierAdd !== undefined) lightningTier += d.lightningTierAdd;

    if (d.laserSight) laserSight = true;
    if (d.chainJump) chainJump = true;
    if (d.magnetPull) magnetPull = true;
    if (d.sentientTurret) sentientTurret = true;
    if (d.meleeExtraAttack) meleeExtraAttack = true;
    if (d.meleeAutoAttack) meleeAutoAttack = true;
    if (d.selfDamageImmune) selfDamageImmune = true;
    if (d.elementImmune && !elementImmunities.includes(d.elementImmune)) {
      elementImmunities.push(d.elementImmune);
    }
    if (d.elementImmunes) {
      for (let ei = 0; ei < d.elementImmunes.length; ei++) {
        const el = d.elementImmunes[ei];
        if (!elementImmunities.includes(el)) {
          elementImmunities.push(el);
        }
      }
    }
    if (d.goldBullet) goldBullet = true;
    if (d.teleportShot) teleportShot = true;
    if (d.etherealShot) etherealShot = true;
    if (d.ragnarokNova) ragnarokNova = true;

    if (d.armorAdd !== undefined) armorAdd += d.armorAdd;
    if (d.shieldAdd !== undefined) shieldAdd += d.shieldAdd;
    if (d.speedMult !== undefined) speedMult *= d.speedMult;
    if (d.pickupRangeMult !== undefined) pickupRangeMult *= d.pickupRangeMult;
    if (d.passiveAmmoRegen !== undefined) passiveAmmoRegen += d.passiveAmmoRegen;
  }

  // Golden Weapon Upgrade: +35% damage, +15% fire rate, -20% overheat
  if (golden) {
    damageMult *= 1.35;
    cooldownMult /= 1.15;
    overheatMult *= 0.8;
  }

  // Yggdrasil Skill Tree bonuses
  const skillCooldownMult = getSkillEffectValue(skillRanks, 'weapon_cooldown_mult', 1);
  const gunNutMult = getSkillEffectValue(skillRanks, 'ammo_drop_mult', 1);
  const gunNutReloadMult =
    gunNutMult > 1 ? Math.max(0.82, 1 - (gunNutMult - 1) * 0.24) : 1;
  const skillSpreadMult = getSkillEffectValue(skillRanks, 'weapon_spread_mult', 1);
  const skillCritAdd = getSkillEffectValue(skillRanks, 'crit_chance_add', 0);
  const skillSelfResist = getSkillEffectValue(skillRanks, 'self_damage_resist', 0);
  if (skillSelfResist >= 1) {
    selfDamageImmune = true;
  }

  cooldownMult *= skillCooldownMult * gunNutReloadMult;
  // Prevent runaway multiplicative cooldown stacking (e.g. 4x crazy reloader)
  cooldownMult = Math.max(0.38, cooldownMult);
  projectileSpreadMult *= skillSpreadMult;

  if (isMelee) {
    const ghostBladeMult = getSkillEffectValue(skillRanks, 'melee_size_mult', 1);
    const sweepingMult = getSkillEffectValue(skillRanks, 'snare_radius_mult', 1);
    projectileScaleMult *= ghostBladeMult * (1 + (sweepingMult - 1) * 0.5);
  }

  const baseDamageFactor = weaponDef.damageFactor > 0 ? weaponDef.damageFactor : 1;
  const baseProjAmount = Math.max(1, weaponDef.projectileAmount);
  const baseBurstCount = Math.max(1, weaponDef.burstCount);
  const isStarterBaseline = weaponDef.uniqueId === 1015 || weaponDef.uniqueId === 1206;
  const applyEarlyTierTuning = weaponDef.weaponTier <= 2 && !isStarterBaseline;

  let tunedBaseCooldown = Math.max(1, weaponDef.cooldown);
  if (weaponDef.uniqueId === 1054) {
    // Tier 3 ROAD PIG outlier (320 DPS -> ~131 DPS, strong T3 autoshotgun without breaking T3-5)
    tunedBaseCooldown = 22;
  } else if (weaponDef.uniqueId === 1095) {
    // Tier 6 PLASMA CANNON outlier (5s reload 48 DPS -> 1.2s heavy BFG 200 DPS)
    tunedBaseCooldown = 72;
  } else if (applyEarlyTierTuning) {
    if (isMelee && tunedBaseCooldown > 48) {
      tunedBaseCooldown = Math.round(48 + (tunedBaseCooldown - 48) * 0.65);
    } else if (!isMelee && weaponDef.ammoType === 2 && tunedBaseCooldown >= 65) {
      tunedBaseCooldown = Math.max(1, Math.round(tunedBaseCooldown * 0.85));
    }
  }

  let tunedBaseDamage = Math.max(1, weaponDef.baseDamage * baseDamageFactor);
  if (applyEarlyTierTuning) {
    const tier1Floor =
      isMelee ? 52 : weaponDef.ammoType === 4 ? 54 : weaponDef.ammoType === 2 ? 50 : 48;
    const tier2Floor =
      isMelee ? 68 : weaponDef.ammoType === 4 ? 64 : weaponDef.ammoType === 2 ? 62 : weaponDef.ammoType === 1 ? 58 : 60;
    const minDps = weaponDef.weaponTier === 1 ? tier1Floor : tier2Floor;
    const baseDps = (tunedBaseDamage * baseProjAmount * baseBurstCount * 60) / tunedBaseCooldown;
    if (baseDps < minDps) {
      tunedBaseDamage = (minDps * tunedBaseCooldown) / (baseProjAmount * baseBurstCount * 60);
    }
  }
  const rawDamage = Math.max(1, tunedBaseDamage * damageMult);

  const rawProjAmount = Math.max(
    1,
    Math.round((baseProjAmount + projectileAmountAdd) * projectileAmountMult),
  );
  // Cap per-volley projectiles so extreme mod stacks stay fast and readable
  const projectileAmount = Math.min(24, rawProjAmount);

  const rawBaseSpeed =
    weaponDef.projectileSpeed > 0
      ? weaponDef.projectileSpeed
      : isMelee
        ? 1.5
        : 10;
  // Lift slower ballistic, air, bolt & rocket velocities into snappy combat bands
  // at runtime while keeping oracle-verified src/data/weapons.ts stats untouched.
  const baseSpeed =
    !isMelee && weaponDef.ammoType === 1 && rawBaseSpeed >= 5 && rawBaseSpeed < 11.5
      ? 11.5
      : !isMelee &&
          weaponDef.ammoType === 0 &&
          weaponDef.class === 0 &&
          rawBaseSpeed >= 5 &&
          rawBaseSpeed < 11
        ? 11
        : applyEarlyTierTuning && !isMelee && weaponDef.ammoType === 3 && rawBaseSpeed >= 3 && rawBaseSpeed < 8.5
          ? 8.5
          : applyEarlyTierTuning && !isMelee && weaponDef.ammoType === 4 && rawBaseSpeed >= 2.5 && rawBaseSpeed < 6.5
            ? 6.5
            : rawBaseSpeed;
  const projectileSpeed = Math.max(0.5, baseSpeed * projectileSpeedMult);

  let tunedBaseSpread = weaponDef.projectileSpread;
  if (applyEarlyTierTuning && !isMelee) {
    if (weaponDef.ammoType === 1 && baseProjAmount === 1 && tunedBaseSpread > 26) {
      tunedBaseSpread = 26 + (tunedBaseSpread - 26) * 0.55;
    } else if (weaponDef.ammoType === 2 && baseProjAmount > 1 && tunedBaseSpread > 18) {
      tunedBaseSpread = 18 + (tunedBaseSpread - 18) * 0.4;
    }
  }
  const projectileSpread = Math.max(
    0,
    Math.min(180, (tunedBaseSpread + projectileSpreadAdd) * projectileSpreadMult),
  );

  const cooldown = Math.max(1, tunedBaseCooldown * cooldownMult);
  const burstCount = Math.max(1, Math.min(12, baseBurstCount + burstCountAdd));
  const burstCooldown = Math.max(1, Math.round((weaponDef.burstCooldown || 4) * Math.min(1, cooldownMult)));

  const effectiveCycleTicks = Math.max(cooldown, burstCount * burstCooldown);
  const rawBaseOverheatPerShot =
    weaponDef.overheat > 0
      ? (weaponDef.overheat / Math.max(1, weaponDef.overheatFactor || 1)) * 0.45
      : 0;
  // Cap per-shot base heat against the weapon's effective burst cycle so rapid-fire
  // and burst-modded weapons sustain >= ~140 ticks of continuous fire before a 70-tick
  // lockout (avoiding 50-90% overheat freezes) while still overheating cleanly under
  // sustained fire or Overloader stacking.
  const maxRateBaseOverheat = (0.0098 * effectiveCycleTicks) / burstCount;
  const maxBurstBaseOverheat = 0.42 / burstCount;
  const baseOverheatPerShot =
    rawBaseOverheatPerShot > 0
      ? Math.min(rawBaseOverheatPerShot, maxRateBaseOverheat, maxBurstBaseOverheat)
      : 0;
  const overheatPerShot = Math.max(0, Math.min(0.65, baseOverheatPerShot * overheatMult));

  const rawDefAmmoCost = Math.max(1, weaponDef.ammoCost);
  let tunedBaseAmmoCost =
    applyEarlyTierTuning &&
    weaponDef.weaponTier === 1 &&
    !isMelee &&
    baseProjAmount === 1 &&
    baseBurstCount === 1 &&
    (weaponDef.ammoType === 1 || weaponDef.ammoType === 5)
      ? Math.min(2, rawDefAmmoCost)
      : rawDefAmmoCost;
  // Runtime ammo sustainability tuning for <4.5s dry-reserve outliers (keeps oracle weapons.ts intact)
  if (weaponDef.uniqueId === 1032) {
    tunedBaseAmmoCost = 1; // SMARTSTORM: 4.0s -> 8.0s sustained bullets
  } else if (weaponDef.uniqueId === 1045) {
    tunedBaseAmmoCost = 2; // GATLING GUN: 4.0s -> 12.0s sustained bullets
  } else if (weaponDef.uniqueId === 1192) {
    tunedBaseAmmoCost = 6; // FIRE DRAKE: 3.7s -> ~9.2s sustained explosives
  } else if (weaponDef.uniqueId === 1095) {
    tunedBaseAmmoCost = 12; // PLASMA CANNON: 6 -> 15 heavy energy shots per reserve
  }
  const rawAmmoCost = weaponDef.ammoType === 0 ? 0 : tunedBaseAmmoCost * ammoCostMult;
  const ammoCost = weaponDef.ammoType === 0 ? 0 : Math.max(1, Math.round(rawAmmoCost));

  const baseLifeTicks = isMelee
    ? 6
    : weaponDef.ammoType === 5
      ? 95
      : Math.max(36, Math.min(120, Math.round(420 / Math.max(2, baseSpeed))));
  const lifeTicks = Math.max(4, Math.round(baseLifeTicks * lifeTicksMult));

  return {
    cooldown,
    burstCount,
    burstCooldown,
    projectileAmount,
    projectileSpeed,
    projectileSpread,
    damage: rawDamage,
    projectileScale: Math.max(0.25, Math.min(3.5, (weaponDef.projectileScale || 1) * projectileScaleMult)),
    extraBounces: Math.max(0, weaponDef.extraProjectileBounces + extraBouncesAdd),
    pierce: Math.max(0, pierceAdd + (isMelee ? 8 : 0)),
    heatseekingRate: Math.max(0, weaponDef.heatseekingRate + heatseekingAdd),
    overheatPerShot,
    ammoCost,
    lifeTicks,
    lifestealChance: Math.max(0, Math.min(0.85, weaponDef.lifestealChance + lifestealAdd)),
    refundChance: Math.max(0, Math.min(0.95, weaponDef.refundChance + refundChanceAdd)),
    knockbackMult,
    critChanceBonus: skillCritAdd,
    burnTier,
    freezeTier,
    acidTier,
    explosiveTier,
    radioactiveTier,
    lightningTier,
    laserSight,
    chainJump,
    magnetPull,
    sentientTurret,
    meleeExtraAttack,
    meleeAutoAttack,
    selfDamageImmune,
    elementImmunities,
    goldBullet,
    teleportShot,
    etherealShot,
    ragnarokNova,
    armorAdd,
    shieldAdd,
    speedMult,
    pickupRangeMult,
    passiveAmmoRegen,
  };
}

/**
 * Re-synchronizes derived passive stats (armor, maxShield) on `state.player`
 * from equipped active weapon mods and skill tree ranks.
 */
export function syncPlayerDerivedStats(
  state: SimState,
  activeStats: EffectiveWeaponStats,
): void {
  const p = state.player;
  p.armor = Math.max(0, activeStats.armorAdd);
  const nextMaxShield = Math.max(0, activeStats.shieldAdd);
  if (nextMaxShield > p.maxShield) {
    const debt = p.shieldDamageDebt ?? 0;
    const maxAllowed = Math.max(0, nextMaxShield - debt);
    p.shield = Math.min(maxAllowed, p.shield + (nextMaxShield - p.maxShield));
  }
  p.maxShield = nextMaxShield;
  if (p.shield > p.maxShield) {
    p.shield = p.maxShield;
  }
}

export interface StatComparisonRow {
  key: 'damage' | 'cooldown' | 'spread' | 'projectiles' | 'ammoCost' | 'burst' | 'speed' | 'overheat' | 'pierce';
  label: string;
  current: number;
  candidate: number;
  delta: number;
  currentText: string;
  candidateText: string;
  deltaText: string;
  sentiment: 'pos' | 'neg' | 'neutral';
}

export interface ModAttachPreview {
  modId: string;
  current: EffectiveWeaponStats;
  next: EffectiveWeaponStats;
  rows: StatComparisonRow[];
  highlights: string[];
}

function makeComparisonRow(
  key: StatComparisonRow['key'],
  label: string,
  current: number,
  candidate: number,
  decimals: number,
  higherIsBetter: boolean,
  suffix = '',
): StatComparisonRow {
  const delta = candidate - current;
  const eps = decimals === 0 ? 0.5 : Math.pow(10, -decimals) * 0.5;
  const changed = Math.abs(delta) >= eps;
  const sentiment: StatComparisonRow['sentiment'] = !changed
    ? 'neutral'
    : (higherIsBetter ? delta > 0 : delta < 0)
      ? 'pos'
      : 'neg';
  const sign = delta > 0 ? '+' : '';
  return {
    key,
    label,
    current,
    candidate,
    delta,
    currentText: `${current.toFixed(decimals)}${suffix}`,
    candidateText: `${candidate.toFixed(decimals)}${suffix}`,
    deltaText: changed ? `${sign}${delta.toFixed(decimals)}${suffix}` : '0',
    sentiment,
  };
}

/**
 * Computes deterministic, side-by-side stat comparison rows between a candidate
 * weapon (ground drop or shop item) and the player's currently equipped weapon.
 */
export function computeWeaponComparison(
  candidateDef: WeaponDef,
  candidateMods: readonly string[],
  candidateGolden: boolean,
  equippedDef: WeaponDef,
  equippedMods: readonly string[],
  equippedGolden: boolean,
  skillRanks: Record<string, number> = {},
): {
  equipped: EffectiveWeaponStats;
  candidate: EffectiveWeaponStats;
  rows: StatComparisonRow[];
} {
  const equipped = computeEffectiveWeaponStats(equippedDef, equippedMods, equippedGolden, skillRanks);
  const candidate = computeEffectiveWeaponStats(candidateDef, candidateMods, candidateGolden, skillRanks);

  const rows: StatComparisonRow[] = [
    makeComparisonRow('damage', 'DAMAGE', equipped.damage, candidate.damage, 0, true),
    makeComparisonRow('cooldown', 'COOLDOWN', equipped.cooldown / 60, candidate.cooldown / 60, 2, false, 's'),
    makeComparisonRow('spread', 'SPREAD', equipped.projectileSpread, candidate.projectileSpread, 0, false, '°'),
    makeComparisonRow('projectiles', 'PROJ', equipped.projectileAmount, candidate.projectileAmount, 0, true),
  ];

  if (equipped.ammoCost !== candidate.ammoCost) {
    rows.push(
      makeComparisonRow('ammoCost', 'AMMO COST', equipped.ammoCost, candidate.ammoCost, 0, false),
    );
  }

  return { equipped, candidate, rows };
}

/**
 * Computes exact before -> after stat delta rows for attaching a single loose
 * mod (ground pickup or shop offer) directly onto a weapon instance.
 */
export function computeModAttachPreview(
  weaponDef: WeaponDef,
  currentMods: readonly string[],
  golden: boolean,
  modId: string,
  skillRanks: Record<string, number> = {},
): ModAttachPreview {
  const current = computeEffectiveWeaponStats(weaponDef, currentMods, golden, skillRanks);
  const next = computeEffectiveWeaponStats(weaponDef, [...currentMods, modId], golden, skillRanks);

  const allRows: StatComparisonRow[] = [
    makeComparisonRow('projectiles', 'PROJECTILES', current.projectileAmount, next.projectileAmount, 0, true),
    makeComparisonRow('ammoCost', 'AMMO COST', current.ammoCost, next.ammoCost, 0, false),
    makeComparisonRow('damage', 'DAMAGE', current.damage, next.damage, 0, true),
    makeComparisonRow('cooldown', 'COOLDOWN', current.cooldown / 60, next.cooldown / 60, 2, false, 's'),
    makeComparisonRow('spread', 'SPREAD', current.projectileSpread, next.projectileSpread, 0, false, '°'),
    makeComparisonRow('burst', 'BURST', current.burstCount, next.burstCount, 0, true),
    makeComparisonRow('speed', 'VELOCITY', current.projectileSpeed, next.projectileSpeed, 1, true),
    makeComparisonRow('overheat', 'HEAT', current.overheatPerShot * 100, next.overheatPerShot * 100, 0, false, '%'),
    makeComparisonRow(
      'pierce',
      'BOUNCE/PIERCE',
      current.extraBounces + current.pierce,
      next.extraBounces + next.pierce,
      0,
      true,
    ),
  ];

  const changedRows = allRows.filter((r) => r.sentiment !== 'neutral');
  const highlights: string[] = [];
  const mod = MOD_BY_ID.get(modId);
  if (mod) {
    const d = mod.modifiers;
    if (d.burnTierAdd) highlights.push(`+BURN ${d.burnTierAdd}`);
    if (d.freezeTierAdd) highlights.push(`+CRYO ${d.freezeTierAdd}`);
    if (d.acidTierAdd) highlights.push(`+ACID ${d.acidTierAdd}`);
    if (d.explosiveTierAdd) highlights.push(`+BLAST ${d.explosiveTierAdd}`);
    if (d.radioactiveTierAdd) highlights.push(`+RAD ${d.radioactiveTierAdd}`);
    if (d.lightningTierAdd) highlights.push(`+SHOCK ${d.lightningTierAdd}`);
    if (d.lifestealAdd) highlights.push(`+${Math.round(d.lifestealAdd * 100)}% LIFESTEAL`);
    if (d.refundChanceAdd) highlights.push(`+${Math.round(d.refundChanceAdd * 100)}% AMMO REFUND`);
    if (d.heatseekingAdd) highlights.push(`+HOMING`);
    if (d.chainJump) highlights.push('CHAIN LIGHTNING');
    if (d.laserSight) highlights.push('LASER SIGHT');
    if (d.magnetPull) highlights.push('MAGNET PULL');
    if (d.sentientTurret) highlights.push('GUN DRONE');
    if (d.meleeExtraAttack) highlights.push('EXTRA SLASH');
    if (d.meleeAutoAttack) highlights.push('AUTO MELEE');
    if (d.selfDamageImmune) highlights.push('BLAST IMMUNE');
    if (d.elementImmunes && d.elementImmunes.length > 1) {
      highlights.push('ALL ELEMENT IMMUNE');
    } else if (d.elementImmune) {
      highlights.push(`${d.elementImmune.toUpperCase()} IMMUNE`);
    }
    if (d.armorAdd) highlights.push(`+${d.armorAdd} ARMOR`);
    if (d.shieldAdd) highlights.push(`+${d.shieldAdd} SHIELD`);
    if (d.speedMult && d.speedMult !== 1) {
      const pct = Math.round((d.speedMult - 1) * 100);
      highlights.push(`${pct > 0 ? '+' : ''}${pct}% MOVE SPD`);
    }
    if (d.passiveAmmoRegen) highlights.push('AMMO REGEN');
    if (d.goldBullet) highlights.push('+GOLD DROPS');
    if (d.teleportShot) highlights.push('WARP SHOTS');
    if (d.etherealShot) highlights.push('WALL PHASE');
    if (d.ragnarokNova) highlights.push('RAGNAROK NOVA');
  }

  return {
    modId,
    current,
    next,
    rows: changedRows,
    highlights,
  };
}
