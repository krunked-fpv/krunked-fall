// ============================================================================
// KRUNKEDFALL — Weapon Mod Composition & Yggdrasil Skill Graph
// ============================================================================
// Composes ALL 76 mods from `src/data/mods.ts`, Golden Upgrades, and Yggdrasil
// Skill Tree passive nodes into deterministic effective weapon & player stats.

import type {
  ElementType,
  OutcastId,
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
  ammoSaveChance: number;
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
  chainJumpCount: number;
  magnetPull: boolean;
  magnetPullCount: number;
  sentientTurret: boolean;
  sentientTurretCount: number;
  meleeExtraAttack: boolean;
  meleeExtraAttackCount: number;
  meleeAutoAttack: boolean;
  selfDamageImmune: boolean;
  elementImmunities: ElementType[];
  goldBullet: boolean;
  teleportShot: boolean;
  etherealShot: boolean;
  ragnarokNova: boolean;
  // Signature transformer mechanics
  splitOnHitCount: number;
  onKillNovaElement: ElementType;
  critChainCount: number;
  orbitSatellites: number;
  boomerangReturn: boolean;
  cursedGlassMult: number;
  frostPuddleTrail: boolean;
  // Melee translations so ranged-oriented mods have genuine melee value
  meleeReachMult: number;
  meleeArmorPierce: number;
  meleeLungeBonus: number;
  meleePowerChargeBonus: number;
  meleeReflectBounceAdd: number;
  meleeReflectSpeedMult: number;
  meleeWaveProjectiles: number;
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
  // Track 3 — 10 Rule-Twisting Behavioral Mutators
  ragnarokEliteBonus: boolean;
  volatileDeathNovas: boolean;
  earlyFrostCrystal: boolean;
  mythicJuggernauts: boolean;
  valhallaHalvedHealing: boolean;
  roamingFrostZones: boolean;
  ironLegionShields: boolean;
  hyperTempoAdrenaline: boolean;
  greedMimicAmbush: boolean;
  shadowDualAffix: boolean;
}

/**
 * Computes the effective value for a Yggdrasil skill `effectKey` given current
 * `skillRanks`, strictly scoped by `outcastId` when provided so Outcast-exclusive
 * crown skills NEVER leak across clone swaps.
 * If unallocated (or belonging to a different Outcast), returns `defaultValue`.
 */
export function getSkillEffectValue(
  skillRanks: Record<string, number>,
  effectKey: string,
  defaultValue: number,
  outcastId?: OutcastId,
): number {
  for (let i = 0; i < SKILL_NODES.length; i++) {
    const node = SKILL_NODES[i];
    if (node.effectKey !== effectKey) continue;
    if (outcastId !== undefined && node.outcastId !== 'shared' && node.outcastId !== outcastId) {
      continue;
    }
    const rank = skillRanks[node.id] ?? 0;
    if (rank <= 0) continue;
    const clampedRank = Math.min(rank, node.valuesPerRank.length);
    return node.valuesPerRank[clampedRank - 1] ?? defaultValue;
  }
  return defaultValue;
}

/**
 * Returns the maximum number of mods attachable to a single weapon.
 */
export function getWeaponModLimit(
  skillRanks: Record<string, number>,
  bonusSockets = 0,
): number {
  return (
    BASE_WEAPON_MOD_LIMIT +
    Math.floor(getSkillEffectValue(skillRanks, 'weapon_mod_limit_add', 0)) +
    Math.max(0, Math.floor(bonusSockets))
  );
}

/**
 * Aggregates all active Run Modifiers from the Run Modifier Stone.
 */
export function computeRunModifiers(activeModifierIds: readonly string[]): RunModifierSummary {
  let enemyHpMult = 1;
  let enemySpeedMult = 1;
  let dropQualityBonus = 0;
  let freezeRateMult = 1;
  let scoreMult = 1;

  const activeSet = new Set<string>(activeModifierIds);

  for (let i = 0; i < activeModifierIds.length; i++) {
    const mod = RUN_MODIFIER_BY_ID.get(activeModifierIds[i]);
    if (!mod) continue;
    enemyHpMult *= mod.enemyHpMult;
    enemySpeedMult *= mod.enemySpeedMult;
    dropQualityBonus += mod.dropQualityBonus;
    freezeRateMult *= mod.freezeRateMult;
    scoreMult *= mod.scoreMult;
  }

  // Stacked Run Modifiers compound multiplicatively, so adding a modifier never makes
  // a run easier. Only extreme many-modifier stacks reach these ceilings, which prevent
  // 25x-HP walls and 2s Fimbulwinter instant-freeze softlocks.
  return {
    enemyHpMult: Math.min(RUN_MOD_MAX_ENEMY_HP_MULT, enemyHpMult),
    enemySpeedMult: Math.min(RUN_MOD_MAX_ENEMY_SPEED_MULT, enemySpeedMult),
    dropQualityBonus,
    freezeRateMult: Math.min(RUN_MOD_MAX_FREEZE_RATE_MULT, freezeRateMult),
    scoreMult: Math.min(RUN_MOD_MAX_SCORE_MULT, scoreMult),
    ragnarokEliteBonus: activeSet.has('mod_ragnarok_tide'),
    volatileDeathNovas: activeSet.has('mod_berserker_frenzy'),
    earlyFrostCrystal: activeSet.has('mod_fimbulwinter_surge'),
    mythicJuggernauts: activeSet.has('mod_mythic_hunt'),
    valhallaHalvedHealing: activeSet.has('mod_valhalla_gauntlet'),
    roamingFrostZones: activeSet.has('mod_blizzard_rush'),
    ironLegionShields: activeSet.has('mod_iron_legion'),
    hyperTempoAdrenaline: activeSet.has('mod_hyper_tempo'),
    greedMimicAmbush: activeSet.has('mod_greed_of_midgard'),
    shadowDualAffix: activeSet.has('mod_shadow_of_krunked'),
  };
}

/** Anti-softlock ceilings applied to the multiplicative product of stacked Run Modifiers. */
export const RUN_MOD_MAX_ENEMY_HP_MULT = 5.5;
export const RUN_MOD_MAX_ENEMY_SPEED_MULT = 1.85;
export const RUN_MOD_MAX_FREEZE_RATE_MULT = 3.0;
export const RUN_MOD_MAX_SCORE_MULT = 12.0;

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
  outcastId?: OutcastId,
  overclockLevel = 0,
  temperBonus = 0,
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
  let chainJumpCount = 0;
  let magnetPullCount = 0;
  let sentientTurretCount = 0;
  let meleeExtraAttackCount = 0;
  let meleeAutoAttack = false;
  let selfDamageImmune = false;
  const elementImmunities: ElementType[] = [];
  let goldBullet = false;
  let teleportShot = false;
  let etherealShot = false;
  let ragnarokNova = false;

  let modCritChanceAdd = 0;
  let splitOnHitCount = 0;
  let onKillNovaElement: ElementType = 'none';
  let critChainCount = 0;
  let orbitSatellites = 0;
  let boomerangReturn = false;
  let cursedGlassMult = 1;
  let frostPuddleTrail = false;

  let armorAdd = 0;
  let shieldAdd = 0;
  let speedMult = 1;
  let pickupRangeMult = 1;
  let passiveAmmoRegen = 0;

  // Innate weapon-family mechanical baselines (keeps oracle src/data/weapons.ts untouched)
  const projObj = weaponDef.projectileObject;
  let innateBounces = 0;
  let innatePierce = 0;
  let innateHoming = 0;
  if (projObj === 638) {
    // Bouncer Pistol / SMG / Rifle / Shotgun
    innateBounces = weaponDef.uniqueId === 1041 || weaponDef.uniqueId === 1039 ? 3 : 4;
  } else if (projObj === 641) {
    // Buzzer / Quad Buzzer / Homing Buzzer spinning saws
    innateBounces = 4;
    innatePierce = 5;
    if (weaponDef.uniqueId === 1171) innateHoming = 6;
  } else if (projObj === 807 || projObj === 818 || projObj === 752) {
    // Railgun, Laser Sniper, Heavy Ballista
    innatePierce = 4;
  } else if (projObj === 817) {
    // Anti-Tank Rifle (4) & Sniper Rifle (2)
    innatePierce = weaponDef.uniqueId === 1023 ? 4 : 2;
  } else if (projObj === 798) {
    // Plasma Sniper
    innatePierce = 3;
  } else if (projObj === 636 || projObj === 810 || projObj === 758 || projObj === 759 || projObj === 637) {
    // Arbalest / Ballistas / Hunting Rifle / Javelins
    innatePierce = 2;
  } else if (projObj === 626) {
    // Crossbows
    innatePierce = weaponDef.uniqueId === 1115 ? 2 : 1;
    if (weaponDef.uniqueId === 1223) innateHoming = 7;
  } else if (projObj === 627 || projObj === 628 || projObj === 784) {
    // Beam Rifle, Beam Pistol, Northern Lights
    innatePierce = projObj === 784 ? 3 : 2;
  } else if (projObj === 856 || projObj === 802 || projObj === 859) {
    // Throwing Axe, Proton Throwing Axe, Trident boomerangs
    innatePierce = 4;
    boomerangReturn = true;
  } else if (projObj === 823 || projObj === 765) {
    // Storm Hammer, 5x Galvanizers, 4x Teslas
    const isHeavyArc =
      weaponDef.uniqueId === 1096 ||
      weaponDef.uniqueId === 1221 ||
      weaponDef.uniqueId === 1110;
    lightningTier = Math.max(lightningTier, isHeavyArc ? 2 : 1);
    chainJumpCount += isHeavyArc ? 3 : 2;
  } else if (projObj === 737) {
    // Flamethrower, Welding Torch, Magma Cannon, Fire Drake
    burnTier = Math.max(burnTier, weaponDef.uniqueId === 1091 ? 2 : 1);
    innatePierce = 3;
  } else if (projObj === 621) {
    // Acid Blaster
    acidTier = Math.max(acidTier, 2);
    innatePierce = 3;
  } else if (projObj === 773) {
    // Microwave Gun, Thermal Rifle
    burnTier = Math.max(burnTier, 1);
    if (weaponDef.uniqueId === 1108) radioactiveTier = Math.max(radioactiveTier, 1);
    innatePierce = 3;
  } else if (projObj === 748) {
    // Cryo-Pistol, Cryo-Rifle
    freezeTier = Math.max(freezeTier, 1);
    innatePierce = 2;
  } else if (projObj === 649 || projObj === 749) {
    // Homing Bolters / Plasma Hunter
    innateHoming = Math.max(innateHoming, 7);
  } else if (projObj === 785 || weaponDef.uniqueId === 1232) {
    // Nuclear Pistol / Nuclear Sword
    radioactiveTier = Math.max(radioactiveTier, 1);
  } else if (projObj === 630) {
    // Pulverizer concussive shockwave
    innatePierce = 8;
  } else if (weaponDef.uniqueId === 1131) {
    // Spraycan
    acidTier = Math.max(acidTier, 1);
    innatePierce = 3;
  } else if (weaponDef.uniqueId === 1009) {
    // Gasoline Blade
    burnTier = Math.max(burnTier, 1);
  } else if (weaponDef.uniqueId === 1193) {
    // Frost Sword
    freezeTier = Math.max(freezeTier, 1);
  }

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
    if (d.chainJump) chainJumpCount += 1;
    if (d.magnetPull) magnetPullCount += 1;
    if (d.sentientTurret) sentientTurretCount += 1;
    if (d.meleeExtraAttack) meleeExtraAttackCount += 1;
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

    if (d.critChanceAdd !== undefined) modCritChanceAdd += d.critChanceAdd;
    if (d.splitOnHitCount !== undefined) splitOnHitCount += d.splitOnHitCount;
    if (d.onKillNovaElement && d.onKillNovaElement !== 'none') {
      onKillNovaElement = d.onKillNovaElement;
    }
    if (d.critChainCount !== undefined) critChainCount += d.critChainCount;
    if (d.orbitSatellites !== undefined) orbitSatellites += d.orbitSatellites;
    if (d.boomerangReturn) boomerangReturn = true;
    if (d.cursedGlassMult !== undefined) cursedGlassMult *= d.cursedGlassMult;
    if (d.frostPuddleTrail) frostPuddleTrail = true;

    if (d.armorAdd !== undefined) armorAdd += d.armorAdd;
    if (d.shieldAdd !== undefined) shieldAdd += d.shieldAdd;
    if (d.speedMult !== undefined) speedMult *= d.speedMult;
    if (d.pickupRangeMult !== undefined) pickupRangeMult *= d.pickupRangeMult;
    if (d.passiveAmmoRegen !== undefined) passiveAmmoRegen += d.passiveAmmoRegen;
  }

  // Clamp additive stacks cleanly to balanced bounds
  sentientTurretCount = Math.min(3, sentientTurretCount);
  chainJumpCount = Math.min(6, chainJumpCount);
  magnetPullCount = Math.min(4, magnetPullCount);
  meleeExtraAttackCount = Math.min(3, meleeExtraAttackCount);
  splitOnHitCount = Math.min(6, splitOnHitCount);
  critChainCount = Math.min(4, critChainCount);
  orbitSatellites = Math.min(4, orbitSatellites);
  cursedGlassMult = Math.min(1.85, Math.max(1, cursedGlassMult));

  // Golden Weapon Upgrade: +35% damage, +15% fire rate, -20% overheat
  if (golden) {
    damageMult *= 1.35;
    cooldownMult /= 1.15;
    overheatMult *= 0.8;
  }

  // Overclock Forge & Campfire Temper weapon scaling
  if (overclockLevel > 0) {
    damageMult *= 1 + Math.min(8, overclockLevel) * 0.12;
  }
  if (temperBonus > 0) {
    damageMult *= 1 + Math.min(0.9, temperBonus);
  }

  // Yggdrasil Skill Tree bonuses (strictly scoped by active outcastId when provided)
  const skillCooldownMult = getSkillEffectValue(skillRanks, 'weapon_cooldown_mult', 1, outcastId);
  const gunNutMult = getSkillEffectValue(skillRanks, 'ammo_drop_mult', 1, outcastId);
  const gunNutReloadMult =
    gunNutMult > 1 ? Math.max(0.82, 1 - (gunNutMult - 1) * 0.24) : 1;
  const skillSpreadMult = getSkillEffectValue(skillRanks, 'weapon_spread_mult', 1, outcastId);
  const skillCritAdd = getSkillEffectValue(skillRanks, 'crit_chance_add', 0, outcastId);
  const skillSelfResist = getSkillEffectValue(skillRanks, 'self_damage_resist', 0, outcastId);
  if (skillSelfResist >= 1) {
    selfDamageImmune = true;
  }

  // Outcast Innate Passives wired cleanly into weapon execution stats:
  // - Gunilla (Trigger Discipline): +14% weapon fire tempo & -25% overheat buildup (+30% ammo pickup yield in combat.ts)
  // - Stellan (Kinetic Ricochet): +1 innate projectile bounce on ranged weapons
  if (outcastId === 'gunilla') {
    cooldownMult *= 0.88;
    overheatMult *= 0.75;
  } else if (outcastId === 'stellan' && !isMelee) {
    extraBouncesAdd += 1;
  }

  let meleeReachMult = 1;
  let meleeArmorPierce = 0;
  let meleeLungeBonus = 0;
  let meleePowerChargeBonus = 0;
  let meleeReflectBounceAdd = 0;
  let meleeReflectSpeedMult = 1;
  let meleeWaveProjectiles = 0;
  let meleeCritBonus = 0;

  if (isMelee) {
    const ghostBladeMult = getSkillEffectValue(skillRanks, 'melee_size_mult', 1, outcastId);
    const sweepingMult = getSkillEffectValue(skillRanks, 'snare_radius_mult', 1, outcastId);
    projectileScaleMult *= ghostBladeMult * (1 + (sweepingMult - 1) * 0.5);

    // Eliminate melee no-ops: translate ranged mod stats into authentic melee mechanics
    if (lifeTicksMult > 1) {
      meleeReachMult *= 1 + (lifeTicksMult - 1) * 0.65;
      projectileScaleMult *= 1 + (lifeTicksMult - 1) * 0.22;
    }
    if (projectileSpreadMult < 1) {
      // Choke / Scope / Funnel tightens melee arcs into high-crit focused shockwave strikes
      const chokeFocus = 1 - Math.max(0.2, projectileSpreadMult);
      meleeCritBonus += chokeFocus * 0.28;
      damageMult *= 1 + chokeFocus * 0.2;
      meleeReachMult *= 1 + chokeFocus * 0.22;
    }
    if (extraBouncesAdd > 0) {
      meleeReflectBounceAdd = extraBouncesAdd;
      meleeReflectSpeedMult = 1 + extraBouncesAdd * 0.14;
      meleeWaveProjectiles += Math.min(3, Math.ceil(extraBouncesAdd / 2));
    }
    if (heatseekingAdd > 0) {
      meleeLungeBonus = Math.min(4.8, heatseekingAdd * 0.35);
    }
    if (pierceAdd > 0) {
      meleeArmorPierce = pierceAdd;
      damageMult *= 1 + pierceAdd * 0.08;
    }
    if (projectileSpeedMult > 1) {
      cooldownMult /= 1 + (projectileSpeedMult - 1) * 0.35;
      meleeReflectSpeedMult *= 1 + (projectileSpeedMult - 1) * 0.3;
    }
    if (weaponDef.ammoType === 0) {
      const ammoEff =
        refundChanceAdd * 1.4 +
        passiveAmmoRegen * 0.55 +
        (ammoCostMult < 1 ? (1 - ammoCostMult) * 1.25 : 0);
      if (ammoEff > 0) {
        meleePowerChargeBonus = ammoEff * 6.5;
        cooldownMult *= Math.max(0.84, 1 - ammoEff * 0.08);
      }
    }
  }

  cooldownMult *= skillCooldownMult * gunNutReloadMult;
  // Prevent runaway multiplicative cooldown stacking (e.g. 4x crazy reloader)
  cooldownMult = Math.max(0.38, cooldownMult);
  projectileSpreadMult *= skillSpreadMult;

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
    const baseBurstCd = Math.max(1, weaponDef.burstCooldown || 4);
    const baseCycleTicks = Math.max(tunedBaseCooldown, baseBurstCount * baseBurstCd);
    const baseDps = (tunedBaseDamage * baseProjAmount * baseBurstCount * 60) / baseCycleTicks;
    if (baseDps < minDps) {
      tunedBaseDamage = (minDps * baseCycleTicks) / (baseProjAmount * baseBurstCount * 60);
    }
  }
  const rawDamage = Math.max(1, tunedBaseDamage * damageMult);

  const rawProjAmount = Math.max(
    1,
    Math.round((baseProjAmount + projectileAmountAdd) * projectileAmountMult),
  );
  // Cap per-volley projectiles so extreme mod stacks stay fast and readable.
  // When a native high-pellet signature weapon (e.g. QUAD SHOTGUN x40) clamps to 24,
  // preserve its signature total volley punch proportionally without exceeding caps.
  const projectileAmount = Math.min(24, rawProjAmount);
  const clampedPelletDamageBoost =
    !isMelee && baseProjAmount > 24 && rawProjAmount > 24
      ? Math.min(1.68, rawProjAmount / projectileAmount)
      : 1;
  const finalDamage = rawDamage * clampedPelletDamageBoost;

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
  const fractionalAmmoSave =
    weaponDef.ammoType === 0 || rawAmmoCost <= 0
      ? 0
      : rawAmmoCost < 1
        ? Math.max(0, Math.min(0.85, 1 - rawAmmoCost))
        : rawAmmoCost < ammoCost
          ? Math.max(0, Math.min(0.5, (ammoCost - rawAmmoCost) / ammoCost))
          : 0;
  const baseRefundChance = Math.max(0, Math.min(0.95, weaponDef.refundChance + refundChanceAdd));
  const ammoSaveChance = Math.max(
    0,
    Math.min(0.95, 1 - (1 - baseRefundChance) * (1 - fractionalAmmoSave)),
  );

  const baseLifeTicks = isMelee
    ? 6
    : projObj === 638 || projObj === 641
      ? 110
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
    damage: finalDamage,
    projectileScale: Math.max(0.25, Math.min(3.5, (weaponDef.projectileScale || 1) * projectileScaleMult)),
    extraBounces: Math.max(0, weaponDef.extraProjectileBounces + innateBounces + extraBouncesAdd),
    pierce: Math.max(0, innatePierce + pierceAdd + (isMelee ? 8 : 0)),
    heatseekingRate: Math.max(0, weaponDef.heatseekingRate + innateHoming + heatseekingAdd),
    overheatPerShot,
    ammoCost,
    ammoSaveChance,
    lifeTicks,
    lifestealChance: Math.max(0, Math.min(0.85, weaponDef.lifestealChance + lifestealAdd)),
    refundChance: baseRefundChance,
    knockbackMult,
    critChanceBonus: Math.min(0.85, skillCritAdd + modCritChanceAdd + meleeCritBonus),
    burnTier,
    freezeTier,
    acidTier,
    explosiveTier,
    radioactiveTier,
    lightningTier,
    laserSight,
    chainJump: chainJumpCount > 0,
    chainJumpCount,
    magnetPull: magnetPullCount > 0,
    magnetPullCount,
    sentientTurret: sentientTurretCount > 0,
    sentientTurretCount,
    meleeExtraAttack: meleeExtraAttackCount > 0,
    meleeExtraAttackCount,
    meleeAutoAttack,
    selfDamageImmune,
    elementImmunities,
    goldBullet,
    teleportShot,
    etherealShot,
    ragnarokNova,
    splitOnHitCount,
    onKillNovaElement,
    critChainCount,
    orbitSatellites,
    boomerangReturn,
    cursedGlassMult,
    frostPuddleTrail,
    meleeReachMult,
    meleeArmorPierce,
    meleeLungeBonus,
    meleePowerChargeBonus,
    meleeReflectBounceAdd,
    meleeReflectSpeedMult,
    meleeWaveProjectiles,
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
  outcastId?: OutcastId,
): {
  equipped: EffectiveWeaponStats;
  candidate: EffectiveWeaponStats;
  rows: StatComparisonRow[];
} {
  const equipped = computeEffectiveWeaponStats(
    equippedDef,
    equippedMods,
    equippedGolden,
    skillRanks,
    outcastId,
  );
  const candidate = computeEffectiveWeaponStats(
    candidateDef,
    candidateMods,
    candidateGolden,
    skillRanks,
    outcastId,
  );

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
  outcastId?: OutcastId,
): ModAttachPreview {
  const current = computeEffectiveWeaponStats(weaponDef, currentMods, golden, skillRanks, outcastId);
  const next = computeEffectiveWeaponStats(weaponDef, [...currentMods, modId], golden, skillRanks, outcastId);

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
    if (d.splitOnHitCount) highlights.push(`+${d.splitOnHitCount} SPLIT SHARDS`);
    if (d.onKillNovaElement && d.onKillNovaElement !== 'none') {
      highlights.push(`${d.onKillNovaElement.toUpperCase()} KILL NOVA`);
    }
    if (d.critChainCount) highlights.push(`CRIT ARC x${d.critChainCount}`);
    if (d.orbitSatellites) highlights.push(`+${d.orbitSatellites} ORBITER`);
    if (d.boomerangReturn) highlights.push('BOOMERANG');
    if (d.frostPuddleTrail) highlights.push('FROST PUDDLE');
    if (d.critChanceAdd) highlights.push(`+${Math.round(d.critChanceAdd * 100)}% CRIT`);
    if (d.cursedGlassMult && d.cursedGlassMult > 1) {
      highlights.push(`CURSED +${Math.round((d.cursedGlassMult - 1) * 100)}% RISK`);
    }
  }

  return {
    modId,
    current,
    next,
    rows: changedRows,
    highlights,
  };
}
