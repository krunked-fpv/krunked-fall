// ============================================================================
// KRUNKEDFALL — Deterministic State Digest (FNV-1a 32-bit)
// ============================================================================
// Produces a stable 8-character lowercase hex digest covering all gameplay-
// relevant fields in SimState while excluding transient `events`.

import type { ShopOffer, SimState, WeaponInstance } from '../contracts/index.js';

const FNV_OFFSET_BASIS = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

const f64Buf = new ArrayBuffer(8);
const f64View = new Float64Array(f64Buf);
const u32View = new Uint32Array(f64Buf);

function mixByte(h: number, b: number): number {
  return Math.imul((h ^ (b & 0xff)) >>> 0, FNV_PRIME) >>> 0;
}

function mixU32(h: number, v: number): number {
  const u = v >>> 0;
  h = mixByte(h, u & 0xff);
  h = mixByte(h, (u >>> 8) & 0xff);
  h = mixByte(h, (u >>> 16) & 0xff);
  h = mixByte(h, (u >>> 24) & 0xff);
  return h;
}

function mixFloat(h: number, v: number): number {
  // Normalize -0 to +0 and NaN to canonical sentinel for cross-engine stability.
  const norm = Number.isNaN(v) ? 0x7ff80000 : v === 0 ? 0 : v;
  f64View[0] = norm;
  h = mixU32(h, u32View[0]);
  h = mixU32(h, u32View[1]);
  return h;
}

function mixString(h: number, s: string): number {
  h = mixU32(h, s.length);
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    h = mixByte(h, code & 0xff);
    if (code > 0xff) {
      h = mixByte(h, (code >>> 8) & 0xff);
    }
  }
  return h;
}

function mixStringList(h: number, list: readonly string[]): number {
  h = mixU32(h, list.length);
  for (let i = 0; i < list.length; i++) {
    h = mixString(h, list[i]);
  }
  return h;
}

function mixWeapon(h: number, w: WeaponInstance | null): number {
  if (!w) return mixByte(h, 0);
  h = mixByte(h, 1);
  h = mixU32(h, w.instanceId);
  h = mixU32(h, w.uniqueId);
  h = mixByte(h, w.golden ? 1 : 0);
  h = mixStringList(h, w.mods);
  h = mixFloat(h, w.overheat);
  h = mixU32(h, w.overheatedLockTicks);
  h = mixFloat(h, w.windup);
  h = mixU32(h, w.cooldownTicks);
  h = mixU32(h, w.burstRemaining);
  h = mixU32(h, w.burstTicks);
  h = mixU32(h, w.kills);
  h = mixFloat(h, w.chargeRatio ?? 0);
  h = mixByte(h, w.wasFireHeld ? 1 : 0);
  h = mixFloat(h, w.chargeAimAngle ?? 0);
  h = mixFloat(h, w.chargeAimWorldX ?? 0);
  h = mixFloat(h, w.chargeAimWorldY ?? 0);
  h = mixU32(h, w.meleeEchoRemaining ?? 0);
  h = mixU32(h, w.meleeEchoTicks ?? 0);
  h = mixU32(h, w.meleeEchoStep ?? 0);
  h = mixU32(h, w.grindFuelTick ?? 0);
  h = mixU32(h, w.overclockLevel ?? 0);
  h = mixU32(h, w.bonusSockets ?? 0);
  return h;
}

function mixShopOffers(h: number, offers: readonly ShopOffer[]): number {
  h = mixU32(h, offers.length);
  for (let i = 0; i < offers.length; i++) {
    const o = offers[i];
    h = mixString(h, o.id);
    h = mixString(h, o.kind);
    h = mixU32(h, o.price);
    h = mixU32(h, o.weaponUniqueId ?? 0);
    h = mixString(h, o.modId ?? '');
    h = mixByte(h, o.purchased ? 1 : 0);
  }
  return h;
}

/**
 * Computes a deterministic 32-bit FNV-1a hex digest over all authoritative
 * fields of `SimState` (excluding transient `state.events`).
 */
export function hashSimState(state: SimState): string {
  let h = FNV_OFFSET_BASIS;

  // Core simulation & progression counters
  h = mixU32(h, state.seed);
  h = mixU32(h, state.rngState);
  h = mixU32(h, state.tick);
  h = mixU32(h, state.hitstopTicks);
  h = mixString(h, state.screenMode);
  h = mixString(h, state.hubPanel);
  h = mixByte(h, state.paused ? 1 : 0);
  h = mixU32(h, state.act);
  h = mixU32(h, state.loopCount);
  h = mixString(h, state.currentNodeId);
  h = mixStringList(h, state.clearedNodeIds);
  h = mixStringList(h, state.unlockedNodeIds);
  h = mixStringList(h, state.activeModifiers);
  const memoryFragments = state.unlockedMemoryFragments
    ? [...state.unlockedMemoryFragments].sort()
    : [];
  h = mixStringList(h, memoryFragments);
  h = mixString(h, state.activeBossId ?? '');
  h = mixU32(h, state.exitDwellTicks ?? 0);
  h = mixU32(h, state.hubReturnDwellTicks ?? 0);
  h = mixU32(h, state.trainingTargetTotal ?? 0);
  h = mixU32(h, state.stageBannerTicks ?? 0);
  h = mixU32(h, state.combatQuietTicks ?? 0);
  h = mixU32(h, state.areaClearBeatTicks ?? 0);
  h = mixU32(h, state.combatDryTicks ?? 0);
  h = mixU32(h, (state.lastKillHitstopTick ?? -999) | 0);
  if (state.roomTransition) {
    h = mixByte(h, 1);
    h = mixString(h, state.roomTransition.phase);
    h = mixU32(h, state.roomTransition.ticksElapsed);
    h = mixU32(h, state.roomTransition.durationTicks);
    h = mixString(h, state.roomTransition.destination ?? '');
  } else {
    h = mixByte(h, 0);
  }
  h = mixByte(h, state.godMode ? 1 : 0);
  h = mixU32(h, state.nextEntityId);

  // Skill ranks (sorted keys for map insertion-order independence)
  const skillKeys = Object.keys(state.skillRanks).sort();
  h = mixU32(h, skillKeys.length);
  for (let i = 0; i < skillKeys.length; i++) {
    const k = skillKeys[i];
    h = mixString(h, k);
    h = mixU32(h, state.skillRanks[k] ?? 0);
  }

  // Player state
  const p = state.player;
  h = mixFloat(h, p.x);
  h = mixFloat(h, p.y);
  h = mixFloat(h, p.vx);
  h = mixFloat(h, p.vy);
  h = mixFloat(h, p.aimAngle);
  h = mixByte(h, p.facing === 1 ? 1 : 0);
  h = mixFloat(h, p.hp);
  h = mixFloat(h, p.maxHp);
  h = mixFloat(h, p.shield);
  h = mixFloat(h, p.maxShield);
  h = mixFloat(h, p.armor);
  h = mixString(h, p.outcastId);
  h = mixString(h, p.skinId);
  h = mixU32(h, p.xp);
  h = mixU32(h, p.xpToNext);
  h = mixU32(h, p.level);
  h = mixU32(h, p.gold);
  h = mixU32(h, p.skillPoints);
  for (let i = 0; i < 6; i++) {
    h = mixU32(h, p.ammo[i]);
    h = mixU32(h, p.maxAmmo[i]);
  }
  h = mixByte(h, p.activeSlot);
  h = mixWeapon(h, p.weapons[0]);
  h = mixWeapon(h, p.weapons[1]);
  h = mixStringList(h, p.backpackMods);
  h = mixU32(h, p.abilityCooldown);
  h = mixU32(h, p.abilityCharges);
  h = mixU32(h, p.abilityMaxCharges);
  h = mixU32(h, p.abilityActiveTicks);
  h = mixFloat(h, p.powerCharge);
  h = mixU32(h, p.powerChargeRequired);
  h = mixU32(h, p.powerActiveTicks);
  h = mixU32(h, p.iframes);
  h = mixU32(h, p.dashTicks);
  h = mixU32(h, p.postDashBonusTicks ?? 0);
  h = mixByte(h, p.isInvisible ? 1 : 0);
  h = mixByte(h, p.isInvulnerable ? 1 : 0);
  h = mixU32(h, p.kills);
  h = mixU32(h, p.shotsFired);
  h = mixU32(h, p.shotsHit);
  h = mixFloat(h, p.damageDealt);
  h = mixFloat(h, p.shopCritBonus ?? 0);
  h = mixFloat(h, p.shopAmmoCapBonus ?? 0);
  h = mixFloat(h, p.shieldDamageDebt ?? 0);
  h = mixByte(h, p.secondChanceUsed ? 1 : 0);
  h = mixU32(h, p.counterattackTicks ?? 0);
  h = mixU32(h, p.mooseMuscleClears ?? 0);
  h = mixU32(h, p.killStreakStacks ?? 0);
  h = mixU32(h, p.killStreakTicks ?? 0);
  h = mixFloat(h, p.tempArmor ?? 0);
  h = mixU32(h, p.tempArmorTicks ?? 0);
  h = mixFloat(h, p.weaponTemperBonus ?? 0);
  h = mixU32(h, p.acidShredTicks ?? 0);
  h = mixU32(h, p.shockSlowTicks ?? 0);
  if (p.modDetach) {
    h = mixByte(h, 1);
    h = mixString(h, p.modDetach.targetKind);
    h = mixU32(h, p.modDetach.pickupId ?? 0);
    h = mixString(h, p.modDetach.modId);
    h = mixU32(h, p.modDetach.ticksHeld);
  } else {
    h = mixByte(h, 0);
  }

  // Enemies
  const enemies = state.enemies;
  h = mixU32(h, enemies.length);
  for (let i = 0; i < enemies.length; i++) {
    const e = enemies[i];
    h = mixU32(h, e.id);
    h = mixString(h, e.defId);
    h = mixFloat(h, e.x);
    h = mixFloat(h, e.y);
    h = mixFloat(h, e.vx);
    h = mixFloat(h, e.vy);
    h = mixFloat(h, e.radius);
    h = mixFloat(h, e.hp);
    h = mixFloat(h, e.maxHp);
    h = mixFloat(h, e.armor);
    h = mixFloat(h, e.aimAngle);
    h = mixByte(h, e.facing === 1 ? 1 : 0);
    h = mixString(h, e.aiState);
    h = mixU32(h, e.stateTimer);
    h = mixU32(h, e.attackCooldown);
    h = mixU32(h, e.staggerTicks ?? 0);
    h = mixU32(h, e.recoveryTicks ?? 0);
    h = mixU32(h, e.telegraphTotal ?? 0);
    h = mixByte(h, e.isBoss ? 1 : 0);
    h = mixByte(h, e.bossPhase);
    h = mixU32(h, e.bossPatternIndex);
    h = mixU32(h, e.bossReflectWindowTick ?? 0);
    h = mixU32(h, e.bossReflectDamageInWindow ?? 0);
    h = mixU32(h, e.bossBurstWindowTick ?? 0);
    h = mixU32(h, e.bossBurstDamageInWindow ?? 0);
    h = mixU32(h, e.bossBurstChipTick ?? 0);
    h = mixU32(h, e.status.burnTicks);
    h = mixU32(h, e.status.freezeTicks);
    h = mixU32(h, e.status.acidTicks);
    h = mixU32(h, e.status.radTicks);
    h = mixU32(h, e.status.shockTicks);
    h = mixU32(h, e.status.snareTicks ?? 0);
    h = mixStringList(h, e.affixes ?? []);
    h = mixByte(h, e.isElite ? 1 : 0);
    h = mixByte(h, e.isMiniSplit ? 1 : 0);
    h = mixFloat(h, e.shieldHp ?? 0);
    h = mixFloat(h, e.maxShieldHp ?? 0);
    h = mixU32(h, e.shieldRegenDelayTicks ?? 0);
    h = mixFloat(h, e.frontalShieldArc ?? 0);
    h = mixU32(h, e.frontalShieldBrokenTicks ?? 0);
    h = mixU32(h, e.tetherTargetId ?? 0);
    h = mixU32(h, e.tetherTicks ?? 0);
    h = mixU32(h, e.buffedTicks ?? 0);
    h = mixU32(h, e.burrowCooldown ?? 0);
    h = mixFloat(h, e.burrowEruptX ?? 0);
    h = mixFloat(h, e.burrowEruptY ?? 0);
    h = mixU32(h, e.burrowSubmergeTicks ?? 0);
    h = mixU32(h, e.dashChainRemaining ?? 0);
    h = mixByte(h, e.rangedAttackNext ? 1 : 0);
    h = mixByte(h, e.isBossDecoy ? 1 : 0);
    h = mixU32(h, e.decoyOwnerId ?? 0);
    if (e.bossTelegraph) {
      h = mixByte(h, 1);
      h = mixString(h, e.bossTelegraph.kind);
      h = mixFloat(h, e.bossTelegraph.x);
      h = mixFloat(h, e.bossTelegraph.y);
      h = mixFloat(h, e.bossTelegraph.targetX);
      h = mixFloat(h, e.bossTelegraph.targetY);
      h = mixFloat(h, e.bossTelegraph.radius);
      h = mixFloat(h, e.bossTelegraph.progress);
    } else {
      h = mixByte(h, 0);
    }
  }

  // Projectiles
  const projs = state.projectiles;
  h = mixU32(h, projs.length);
  for (let i = 0; i < projs.length; i++) {
    const pr = projs[i];
    h = mixU32(h, pr.id);
    h = mixString(h, pr.owner);
    h = mixString(h, pr.sourceDefId ?? '');
    h = mixString(h, pr.sourceBossId ?? '');
    h = mixU32(h, pr.sourceEnemyId ?? 0);
    h = mixFloat(h, pr.x);
    h = mixFloat(h, pr.y);
    h = mixFloat(h, pr.vx);
    h = mixFloat(h, pr.vy);
    h = mixFloat(h, pr.damage);
    h = mixU32(h, pr.lifeTicks);
    h = mixU32(h, pr.bouncesLeft);
    h = mixU32(h, pr.pierceLeft);
    h = mixByte(h, pr.selfDamageImmune ? 1 : 0);
    h = mixString(h, pr.projKind ?? 'bullet');
    h = mixString(h, pr.mineSubKind ?? '');
    h = mixByte(h, pr.mineTriggered ? 1 : 0);
    h = mixFloat(h, pr.radius);
    h = mixFloat(h, pr.z ?? 0);
    h = mixFloat(h, pr.vz ?? 0);
    h = mixU32(h, pr.mineArmTicks ?? 0);
    h = mixByte(h, pr.boomerangReturning ? 1 : 0);
    h = mixByte(h, pr.boomerangFlipped ? 1 : 0);
    h = mixByte(h, pr.isSubmunition ? 1 : 0);
    h = mixU32(h, pr.chainJumpCount ?? (pr.chainJump ? 1 : 0));
    h = mixU32(h, pr.splitOnHitCount ?? 0);
    h = mixU32(h, pr.critChainCount ?? 0);
    h = mixString(h, pr.onKillNovaElement ?? 'none');
    h = mixString(h, pr.spawnHazardKind ?? '');
    h = mixU32(h, pr.snareTicksOnHit ?? 0);
    h = mixString(h, pr.meleeStyle ?? '');
    h = mixFloat(h, pr.orbitAngle ?? 0);
    h = mixByte(h, pr.hasBounced ? 1 : 0);
    const hitIds = pr.hitEnemyIds;
    if (hitIds && hitIds.length > 0) {
      h = mixU32(h, hitIds.length);
      for (let j = 0; j < hitIds.length; j++) {
        h = mixU32(h, hitIds[j]);
      }
    } else {
      h = mixU32(h, 0);
    }
  }

  // Pickups
  const pickups = state.pickups;
  h = mixU32(h, pickups.length);
  for (let i = 0; i < pickups.length; i++) {
    const pk = pickups[i];
    h = mixU32(h, pk.id);
    h = mixString(h, pk.kind);
    h = mixFloat(h, pk.x);
    h = mixFloat(h, pk.y);
    h = mixU32(h, pk.value);
    h = mixU32(h, pk.ammoType ?? 0);
    h = mixU32(h, pk.weaponUniqueId ?? 0);
    h = mixString(h, pk.modId ?? '');
    h = mixU32(h, pk.minWeaponTier ?? 0);
    h = mixByte(h, pk.opened ? 1 : 0);
    h = mixByte(h, pk.golden ? 1 : 0);
    if (pk.mods && pk.mods.length > 0) {
      h = mixStringList(h, pk.mods);
    } else {
      h = mixU32(h, 0);
    }
  }

  // Companions
  const comps = state.companions;
  h = mixU32(h, comps.length);
  for (let i = 0; i < comps.length; i++) {
    const c = comps[i];
    h = mixU32(h, c.id);
    h = mixString(h, c.kind);
    h = mixFloat(h, c.x);
    h = mixFloat(h, c.y);
    h = mixU32(h, c.lifeTicks);
  }

  // Map tilemap & destructible tile HP checksum
  const m = state.map;
  h = mixU32(h, m.width);
  h = mixU32(h, m.height);
  h = mixU32(h, m.tileSize);
  h = mixString(h, m.biomeId);
  h = mixFloat(h, m.spawnX);
  h = mixFloat(h, m.spawnY);
  h = mixFloat(h, m.exitX);
  h = mixFloat(h, m.exitY);
  h = mixByte(h, m.exitUnlocked ? 1 : 0);
  h = mixString(h, m.exitKind ?? 'exit');
  if (m.hubReturnX !== undefined && m.hubReturnY !== undefined) {
    h = mixByte(h, 1);
    h = mixFloat(h, m.hubReturnX);
    h = mixFloat(h, m.hubReturnY);
  } else {
    h = mixByte(h, 0);
  }
  const tileCount = m.tiles.length;
  h = mixU32(h, tileCount);
  for (let i = 0; i < tileCount; i++) {
    h = mixByte(h, m.tiles[i]);
    if (m.tileHp[i] !== 0) {
      h = mixU32(h, (i << 16) ^ m.tileHp[i]);
    }
  }
  const spikePlates = m.spikePlates ?? [];
  h = mixU32(h, spikePlates.length);
  for (let i = 0; i < spikePlates.length; i++) {
    const sp = spikePlates[i];
    h = mixU32(h, sp.tx);
    h = mixU32(h, sp.ty);
    h = mixU32(h, sp.armTicks);
    h = mixU32(h, sp.activeTicks);
    h = mixU32(h, sp.cooldownTicks);
  }
  if (m.secretWall) {
    h = mixByte(h, 1);
    h = mixU32(h, m.secretWall.tx);
    h = mixU32(h, m.secretWall.ty);
    h = mixByte(h, m.secretWall.revealed ? 1 : 0);
    h = mixU32(h, m.secretWall.alcoveTiles.length);
    for (let i = 0; i < m.secretWall.alcoveTiles.length; i++) {
      const a = m.secretWall.alcoveTiles[i];
      h = mixU32(h, a.tx);
      h = mixU32(h, a.ty);
    }
  } else {
    h = mixByte(h, 0);
  }

  // Freeze storm state
  const fs = state.freezeStorm;
  h = mixFloat(h, fs.timerTicks);
  h = mixU32(h, fs.thresholdTicks);
  h = mixFloat(h, fs.intensity);
  h = mixByte(h, fs.active ? 1 : 0);
  h = mixByte(h, fs.warningShown ? 1 : 0);
  h = mixU32(h, fs.crystals.length);
  for (let i = 0; i < fs.crystals.length; i++) {
    const cr = fs.crystals[i];
    h = mixU32(h, cr.id);
    h = mixFloat(h, cr.x);
    h = mixFloat(h, cr.y);
    h = mixU32(h, cr.fireCooldown);
  }

  // Boss arena hazards (flame lanes, artillery reticles, sweeping beams)
  const bh = state.bossHazards;
  if (bh) {
    h = mixU32(h, bh.flameLanes.length);
    for (let i = 0; i < bh.flameLanes.length; i++) {
      const fl = bh.flameLanes[i];
      h = mixU32(h, fl.id);
      h = mixFloat(h, fl.x0);
      h = mixFloat(h, fl.y0);
      h = mixFloat(h, fl.x1);
      h = mixFloat(h, fl.y1);
      h = mixFloat(h, fl.halfWidth);
      h = mixU32(h, fl.lifeTicks);
      h = mixU32(h, fl.maxLifeTicks);
      h = mixFloat(h, fl.damage);
      h = mixString(h, fl.element ?? '');
      h = mixString(h, fl.bossId ?? '');
    }
    h = mixU32(h, bh.strikes.length);
    for (let i = 0; i < bh.strikes.length; i++) {
      const st = bh.strikes[i];
      h = mixU32(h, st.id);
      h = mixFloat(h, st.x);
      h = mixFloat(h, st.y);
      h = mixFloat(h, st.radius);
      h = mixU32(h, st.ticksLeft);
      h = mixU32(h, st.maxTicks);
      h = mixFloat(h, st.damage);
      h = mixString(h, st.element ?? '');
      h = mixString(h, st.bossId ?? '');
      h = mixString(h, st.leavesPoolKind ?? '');
      h = mixString(h, st.impactKind ?? '');
      h = mixByte(h, st.impactShockwave ? 1 : 0);
    }
    h = mixU32(h, bh.beams.length);
    for (let i = 0; i < bh.beams.length; i++) {
      const bm = bh.beams[i];
      h = mixU32(h, bm.id);
      h = mixFloat(h, bm.originX);
      h = mixFloat(h, bm.originY);
      h = mixFloat(h, bm.angle);
      h = mixFloat(h, bm.angularVel);
      h = mixFloat(h, bm.length);
      h = mixFloat(h, bm.halfWidth);
      h = mixU32(h, bm.lifeTicks);
      h = mixU32(h, bm.maxLifeTicks);
      h = mixFloat(h, bm.damage);
      h = mixByte(h, bm.phase2 ? 1 : 0);
      h = mixString(h, bm.element ?? '');
      h = mixString(h, bm.bossId ?? '');
      h = mixByte(h, bm.anchorToBoss === false ? 0 : 1);
    }
    const pillars = bh.pillars ?? [];
    h = mixU32(h, pillars.length);
    for (let i = 0; i < pillars.length; i++) {
      const pl = pillars[i];
      h = mixU32(h, pl.id);
      h = mixFloat(h, pl.x);
      h = mixFloat(h, pl.y);
      h = mixFloat(h, pl.radius);
      h = mixFloat(h, pl.hp);
      h = mixFloat(h, pl.maxHp);
      h = mixU32(h, pl.lifeTicks);
      h = mixU32(h, pl.maxLifeTicks);
      h = mixU32(h, pl.warmupTicks);
    }
    const scythes = bh.scythes ?? [];
    h = mixU32(h, scythes.length);
    for (let i = 0; i < scythes.length; i++) {
      const sc = scythes[i];
      h = mixU32(h, sc.id);
      h = mixU32(h, sc.ownerId);
      h = mixFloat(h, sc.originX);
      h = mixFloat(h, sc.originY);
      h = mixFloat(h, sc.x);
      h = mixFloat(h, sc.y);
      h = mixFloat(h, sc.targetX);
      h = mixFloat(h, sc.targetY);
      h = mixByte(h, sc.curveSide > 0 ? 1 : 0);
      h = mixFloat(h, sc.radius);
      h = mixFloat(h, sc.spinAngle);
      h = mixU32(h, sc.elapsedTicks);
      h = mixU32(h, sc.warmupTicks);
      h = mixU32(h, sc.outboundTicks);
      h = mixU32(h, sc.returnTicks);
      h = mixFloat(h, sc.damage);
    }
    const shockwaves = bh.shockwaves ?? [];
    h = mixU32(h, shockwaves.length);
    for (let i = 0; i < shockwaves.length; i++) {
      const sw = shockwaves[i];
      h = mixU32(h, sw.id);
      h = mixFloat(h, sw.x);
      h = mixFloat(h, sw.y);
      h = mixFloat(h, sw.radius);
      h = mixFloat(h, sw.maxRadius);
      h = mixFloat(h, sw.thickness);
      h = mixU32(h, sw.elapsedTicks);
      h = mixU32(h, sw.warmupTicks);
      h = mixU32(h, sw.activeTicks);
      h = mixFloat(h, sw.damage);
      h = mixString(h, sw.element);
      h = mixByte(h, sw.hitPlayer ? 1 : 0);
    }
  } else {
    h = mixU32(h, 0);
  }

  // Hostile enemy ground hazards (acid/fire/spore/rad pools, mortar strikes, volatile death novas)
  const eh = state.enemyHazards;
  if (eh && eh.length > 0) {
    h = mixU32(h, eh.length);
    for (let i = 0; i < eh.length; i++) {
      const hz = eh[i];
      h = mixU32(h, hz.id);
      h = mixString(h, hz.kind);
      h = mixFloat(h, hz.x);
      h = mixFloat(h, hz.y);
      h = mixFloat(h, hz.radius);
      h = mixFloat(h, hz.damage);
      h = mixU32(h, hz.lifeTicks);
      h = mixU32(h, hz.maxLifeTicks);
      h = mixU32(h, hz.tickInterval);
      h = mixU32(h, hz.warmupTicks);
      h = mixString(h, hz.roomNodeId);
      h = mixString(h, hz.sourceDefId ?? '');
      h = mixString(h, hz.sourceBossId ?? '');
      h = mixU32(h, hz.sourceEnemyId ?? 0);
      h = mixString(h, hz.leavesPoolKind ?? '');
    }
  } else {
    h = mixU32(h, 0);
  }

  // Player weapon ground hazards & active beam trails
  const wh = state.weaponHazards;
  if (wh && wh.length > 0) {
    h = mixU32(h, wh.length);
    for (let i = 0; i < wh.length; i++) {
      const hz = wh[i];
      h = mixU32(h, hz.id);
      h = mixString(h, hz.kind);
      h = mixFloat(h, hz.x);
      h = mixFloat(h, hz.y);
      h = mixFloat(h, hz.radius);
      h = mixFloat(h, hz.damage);
      h = mixU32(h, hz.lifeTicks);
      h = mixU32(h, hz.maxLifeTicks);
      h = mixU32(h, hz.tickInterval);
      h = mixString(h, hz.roomNodeId);
    }
  } else {
    h = mixU32(h, 0);
  }
  const wb = state.weaponBeams;
  if (wb && wb.length > 0) {
    h = mixU32(h, wb.length);
    for (let i = 0; i < wb.length; i++) {
      const bm = wb[i];
      h = mixU32(h, bm.id);
      h = mixU32(h, bm.lifeTicks);
      h = mixU32(h, bm.maxLifeTicks);
      h = mixFloat(h, bm.width);
      h = mixByte(h, bm.prismatic ? 1 : 0);
      h = mixString(h, bm.roomNodeId);
      h = mixU32(h, bm.segments.length);
      for (let s = 0; s < bm.segments.length; s++) {
        const seg = bm.segments[s];
        h = mixFloat(h, seg.x0);
        h = mixFloat(h, seg.y0);
        h = mixFloat(h, seg.x1);
        h = mixFloat(h, seg.y1);
      }
    }
  } else {
    h = mixU32(h, 0);
  }
  const wa = state.weaponLightningArcs;
  if (wa && wa.length > 0) {
    h = mixU32(h, wa.length);
    for (let i = 0; i < wa.length; i++) {
      const ar = wa[i];
      h = mixU32(h, ar.id);
      h = mixFloat(h, ar.x0);
      h = mixFloat(h, ar.y0);
      h = mixFloat(h, ar.x1);
      h = mixFloat(h, ar.y1);
      h = mixU32(h, ar.lifeTicks);
      h = mixString(h, ar.roomNodeId);
    }
  } else {
    h = mixU32(h, 0);
  }
  const ww = state.weaponWarpFlashes;
  if (ww && ww.length > 0) {
    h = mixU32(h, ww.length);
    for (let i = 0; i < ww.length; i++) {
      const wf = ww[i];
      h = mixU32(h, wf.id);
      h = mixFloat(h, wf.fromX);
      h = mixFloat(h, wf.fromY);
      h = mixFloat(h, wf.toX);
      h = mixFloat(h, wf.toY);
      h = mixU32(h, wf.lifeTicks);
      h = mixString(h, wf.roomNodeId);
    }
  } else {
    h = mixU32(h, 0);
  }

  // Shop stock, upgrade history, claimed campfire rewards & contact-hit cooldowns
  h = mixShopOffers(h, state.shopOffers);
  if (state.shopStockCache) {
    h = mixByte(h, 1);
    h = mixString(h, state.shopStockCache.key);
    h = mixShopOffers(h, state.shopStockCache.offers);
  } else {
    h = mixByte(h, 0);
  }
  const buys = state.shopUpgradeBuys;
  h = mixU32(h, buys?.maxHp ?? 0);
  h = mixU32(h, buys?.dash ?? 0);
  h = mixU32(h, buys?.ammoCap ?? 0);
  h = mixU32(h, buys?.power ?? 0);
  h = mixU32(h, state.shopRerollCount ?? 0);
  if (state.waveState) {
    const ws = state.waveState;
    h = mixByte(h, 1);
    h = mixString(h, ws.mode);
    h = mixU32(h, ws.wave);
    h = mixU32(h, ws.maxWaves ?? 0);
    h = mixU32(h, ws.wavesCleared);
    h = mixByte(h, ws.awaitingNextWave ? 1 : 0);
    h = mixU32(h, ws.intermissionTicks);
    h = mixFloat(h, ws.nextWaveX);
    h = mixFloat(h, ws.nextWaveY);
    h = mixU32(h, ws.nextWaveDwellTicks);
    h = mixFloat(h, ws.goldMult);
  } else {
    h = mixByte(h, 0);
  }
  if (state.shrineState) {
    const ss = state.shrineState;
    h = mixByte(h, 1);
    h = mixFloat(h, ss.altarX);
    h = mixFloat(h, ss.altarY);
    h = mixByte(h, ss.resolved ? 1 : 0);
    h = mixByte(h, ss.modalOpen ? 1 : 0);
    h = mixString(h, ss.choiceTaken ?? '');
    h = mixU32(h, ss.gambleCost);
    h = mixU32(h, ss.bloodCostHp);
  } else {
    h = mixByte(h, 0);
  }
  const claimedCampfires = state.claimedCampfireRewards
    ? [...state.claimedCampfireRewards].sort()
    : [];
  h = mixStringList(h, claimedCampfires);
  const claimedShrines = state.claimedShrines;
  if (claimedShrines) {
    const shrineKeys = Object.keys(claimedShrines).sort();
    h = mixU32(h, shrineKeys.length);
    for (let i = 0; i < shrineKeys.length; i++) {
      const k = shrineKeys[i];
      h = mixString(h, k);
      h = mixString(h, claimedShrines[k] ?? '');
    }
  } else {
    h = mixU32(h, 0);
  }
  const contactTable = state.contactHitLastTicks;
  if (contactTable) {
    const contactKeys = Object.keys(contactTable).sort();
    h = mixU32(h, contactKeys.length);
    for (let i = 0; i < contactKeys.length; i++) {
      const k = contactKeys[i];
      h = mixString(h, k);
      h = mixU32(h, contactTable[k] ?? 0);
    }
  } else {
    h = mixU32(h, 0);
  }

  // Run stats
  const rs = state.runStats;
  h = mixU32(h, rs.elapsedTicks);
  h = mixU32(h, rs.roomsCleared);
  h = mixStringList(h, rs.bossesDefeated);
  h = mixU32(h, rs.wallsDestroyed);
  h = mixU32(h, rs.modsAttached);
  h = mixU32(h, rs.score);
  h = mixU32(h, rs.goldCollected ?? 0);
  h = mixU32(h, rs.secretWallsOpened ?? 0);
  h = mixU32(h, rs.infiniteWavesCleared ?? 0);
  if (rs.killsByTier) {
    h = mixU32(h, rs.killsByTier.normal);
    h = mixU32(h, rs.killsByTier.elite);
    h = mixU32(h, rs.killsByTier.legendary);
    h = mixU32(h, rs.killsByTier.boss);
  }

  return (h >>> 0).toString(16).padStart(8, '0');
}
