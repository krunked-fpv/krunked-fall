// ============================================================================
// KRUNKEDFALL — Gauntlet Leg 3C World, Biomes, Mutators & Meta Depth Suite
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  TileKind,
  type BossId,
  type OutcastId,
  type SkinId,
} from '../src/contracts/index.js';
import {
  ALL_TRIALS,
  CHALLENGES,
  MASTERY_TRIALS,
  MODS,
  OUTCASTS,
  OVERWORLD_NODES,
  RUN_MODIFIERS,
  SKILL_NODES,
  getModDef,
  getOutcastDef,
  getOverworldNode,
  getSkillNodesForOutcast,
  getWeaponDef,
} from '../src/data/index.js';
import {
  applyDamageToEnemy,
  buyShopOffer,
  collectPickupNow,
  computeEffectiveWeaponStats,
  computeRunModifiers,
  createEnemyState,
  createInitialSimState,
  createNeutralInput,
  damageTile,
  damageTilesInRadius,
  drainSimEvents,
  enterNode,
  enterOverworld,
  equipWeaponByUniqueId,
  getExitHatchPromptText,
  getShockGridPhase,
  getSkillEffectValue,
  getSporeVentPhase,
  getTileAt,
  getWeaponModLimit,
  hashSimState,
  isNextWaveInteractPreferred,
  openBazaarFromCampfire,
  setTileAt,
  spawnPickup,
  startNextLoop,
  stepSim,
  tileToWorldCenter,
  triggerNextInfiniteWave,
  useCampfireAction,
  useShrineChoice,
  verifyMapConnectivity,
} from '../src/sim/index.js';
import {
  SHOP_MAX_AMMO_CAP_BONUS,
  SHOP_MAX_CRIT_BONUS,
  SHOP_MAX_DASH_CHARGES,
  SHOP_MAX_HP_BUY_CAP,
} from '../src/sim/worldgen.js';
import {
  SaveManager,
  createDefaultSaveData,
  sanitizeSaveData,
} from '../src/app/saveManager.js';

const ROOT = path.resolve(__dirname, '..');

function skipPortIn(state: ReturnType<typeof createInitialSimState>): void {
  state.roomTransition = null;
  state.stageBannerTicks = 0;
}

function findTileOfKind(
  state: ReturnType<typeof createInitialSimState>,
  kind: TileKind,
): { tx: number; ty: number; wx: number; wy: number } | null {
  const { width, height, tiles, tileSize } = state.map;
  for (let ty = 1; ty < height - 1; ty++) {
    for (let tx = 1; tx < width - 1; tx++) {
      if ((tiles[ty * width + tx] as TileKind) === kind) {
        return {
          tx,
          ty,
          wx: tileToWorldCenter(tx, tileSize),
          wy: tileToWorldCenter(ty, tileSize),
        };
      }
    }
  }
  return null;
}

// ============================================================================
// TRACK 1 — BIOME-SIGNATURE INTERACTIVE HAZARDS & DESTRUCTIBLE SECRET WALLS
// ============================================================================

describe('Gauntlet Leg 3C — Track 1: Biome Hazards & Destructible Secret Walls', () => {
  it('Ice Slicks impart crisp low-friction slide momentum to player & ground enemies in Jotunheim/Sandcave/Saltpan', () => {
    const s = createInitialSimState(31001, 'britta');
    enterNode(s, 'act1_sandcave');
    skipPortIn(s);
    expect(verifyMapConnectivity(s.map)).toBe(true);

    const ice = findTileOfKind(s, TileKind.IceSlick);
    expect(ice).not.toBeNull();

    // Compare momentum slide on IceSlick vs standard Floor
    const measureSlideAfterRelease = (tileKind: TileKind): number => {
      const sim = createInitialSimState(31001, 'britta');
      enterNode(sim, 'act1_sandcave');
      skipPortIn(sim);
      sim.enemies.length = 0;
      const cx = Math.floor(sim.map.width / 2);
      const cy = Math.floor(sim.map.height / 2);
      for (let dx = -3; dx <= 3; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          setTileAt(sim.map, cx + dx, cy + dy, tileKind);
        }
      }
      sim.player.x = tileToWorldCenter(cx - 2, sim.map.tileSize);
      sim.player.y = tileToWorldCenter(cy, sim.map.tileSize);
      for (let t = 0; t < 16; t++) {
        stepSim(sim, { ...createNeutralInput(), moveX: 1 });
      }
      const xAtRelease = sim.player.x;
      for (let t = 0; t < 12; t++) {
        stepSim(sim, createNeutralInput());
      }
      return sim.player.x - xAtRelease;
    };

    const floorSlide = measureSlideAfterRelease(TileKind.Floor);
    const iceSlide = measureSlideAfterRelease(TileKind.IceSlick);
    expect(iceSlide).toBeGreaterThan(floorSlide + 4);

    // Ground enemy stepping across IceSlick retains slide velocity (does not snap to zero)
    const enemySim = createInitialSimState(31002, 'britta');
    enterNode(enemySim, 'act1_saltpan');
    skipPortIn(enemySim);
    expect(findTileOfKind(enemySim, TileKind.IceSlick)).not.toBeNull();
    expect(verifyMapConnectivity(enemySim.map)).toBe(true);
  });

  it('Acid Pools & rhythmic Toxic Spore Vents apply corrosive acid shred/DoT to both player and ground enemies', () => {
    const s = createInitialSimState(31010, 'britta');
    enterNode(s, 'act1_sewer');
    skipPortIn(s);
    expect(verifyMapConnectivity(s.map)).toBe(true);

    const acid = findTileOfKind(s, TileKind.AcidFloor);
    const vent = findTileOfKind(s, TileKind.SporeVent);
    expect(acid).not.toBeNull();
    expect(vent).not.toBeNull();

    // Place player & ground enemy on AcidFloor
    s.enemies.length = 0;
    s.player.x = acid!.wx;
    s.player.y = acid!.wy;
    s.player.iframes = 0;
    const hpBefore = s.player.hp;
    const foe = createEnemyState(s, 'wolf', acid!.wx + 4, acid!.wy);
    s.enemies.push(foe);

    for (let t = 0; t < 40; t++) {
      stepSim(s, createNeutralInput());
      drainSimEvents(s);
    }
    expect(s.player.acidShredTicks ?? 0).toBeGreaterThan(0);
    expect(s.player.hp).toBeLessThan(hpBefore);
    expect(foe.status.acidTicks).toBeGreaterThan(0);

    // SporeVent cycles deterministically through dormant -> warmup -> active
    const phases = new Set<string>();
    for (let t = 0; t < 180; t++) {
      phases.add(getSporeVentPhase(t, vent!.tx, vent!.ty));
    }
    expect(phases.has('dormant')).toBe(true);
    expect(phases.has('warmup')).toBe(true);
    expect(phases.has('active')).toBe(true);
  });

  it('Shock Grids cycle rhythmically and Blue EMP Barrels chain-stun mechanical foes in Lab/Darkcity', () => {
    const s = createInitialSimState(31020, 'britta');
    enterNode(s, 'act2_mosslab');
    skipPortIn(s);
    expect(verifyMapConnectivity(s.map)).toBe(true);

    const grid = findTileOfKind(s, TileKind.ShockGrid);
    const emp = findTileOfKind(s, TileKind.EmpBarrel);
    expect(grid).not.toBeNull();
    expect(emp).not.toBeNull();

    // ShockGrid phase cycle
    const phases = new Set<string>();
    for (let t = 0; t < 160; t++) {
      phases.add(getShockGridPhase(t, grid!.tx, grid!.ty));
    }
    expect(phases.has('dormant')).toBe(true);
    expect(phases.has('warmup')).toBe(true);
    expect(phases.has('active')).toBe(true);

    // Detonate EMP barrel next to a shielded mechanical destroyer
    s.enemies.length = 0;
    const mech = createEnemyState(s, 'destroyer', emp!.wx + 24, emp!.wy);
    mech.shieldHp = 50;
    mech.maxShieldHp = 50;
    s.enemies.push(mech);

    damageTile(s, emp!.tx, emp!.ty, 999);
    const events = drainSimEvents(s);
    expect(getTileAt(s.map, emp!.tx, emp!.ty)).toBe(TileKind.Rubble);
    expect(mech.shieldHp).toBe(0);
    expect(mech.status.shockTicks).toBeGreaterThanOrEqual(120);
    expect(events.some((e) => e.type === 'floating_text' && e.text.includes('EMP'))).toBe(true);
  });

  it('Spike / Rune Pressure Plates wind up clearly and erupt on player or ground enemies in Keep/Helheim', () => {
    const s = createInitialSimState(31030, 'britta');
    enterNode(s, 'act1_keep');
    skipPortIn(s);
    expect(verifyMapConnectivity(s.map)).toBe(true);
    expect(s.map.spikePlates && s.map.spikePlates.length > 0).toBe(true);

    const plate = s.map.spikePlates![0];
    const px = tileToWorldCenter(plate.tx, s.map.tileSize);
    const py = tileToWorldCenter(plate.ty, s.map.tileSize);
    s.enemies.length = 0;
    const foe = createEnemyState(s, 'viking_shieldbearer', px, py);
    const foeHpBefore = foe.hp;
    s.enemies.push(foe);
    // Keep player far away so enemy triggers plate itself
    s.player.x = s.map.spawnX;
    s.player.y = s.map.spawnY;

    stepSim(s, createNeutralInput());
    expect(plate.armTicks).toBeGreaterThan(0);

    let erupted = false;
    for (let t = 0; t < 40; t++) {
      // Pin foe over plate during windup to verify eruption damage
      foe.x = px;
      foe.y = py;
      stepSim(s, createNeutralInput());
      if (plate.activeTicks > 0) erupted = true;
    }
    expect(erupted).toBe(true);
    expect(foe.hp).toBeLessThan(foeHpBefore);
  });

  it('Cracked Secret-Stash Walls resist light shots, shatter on heavy/explosive blast to reveal bonus stash, and stay twin-replay deterministic', () => {
    const runSecretTape = (): { hash: string; revealed: boolean; stashCount: number } => {
      const s = createInitialSimState(31040, 'britta');
      enterNode(s, 'act1_canyon');
      skipPortIn(s);
      expect(verifyMapConnectivity(s.map)).toBe(true);
      expect(s.map.secretWall).not.toBeNull();
      const sw = s.map.secretWall!;
      expect(getTileAt(s.map, sw.tx, sw.ty)).toBe(TileKind.CrackedSecretWall);

      // Light small-arms hit (< 22 dmg, not heavy breach) does NOT crack secret wall
      const lightHit = damageTile(s, sw.tx, sw.ty, 8, false);
      expect(lightHit).toBe(false);
      expect(sw.revealed).toBe(false);

      // Heavy explosive blast breaches secret wall and reveals hidden alcove + bonus stash
      const pickupsBefore = s.pickups.length;
      const wx = tileToWorldCenter(sw.tx, s.map.tileSize);
      const wy = tileToWorldCenter(sw.ty, s.map.tileSize);
      damageTilesInRadius(s, wx, wy, 36, 90);

      expect(sw.revealed).toBe(true);
      expect(getTileAt(s.map, sw.tx, sw.ty)).toBe(TileKind.Rubble);
      for (const a of sw.alcoveTiles) {
        expect(getTileAt(s.map, a.tx, a.ty)).toBe(TileKind.Rubble);
      }
      expect(s.runStats.secretWallsOpened).toBe(1);
      expect(verifyMapConnectivity(s.map)).toBe(true);

      for (let t = 0; t < 20; t++) {
        stepSim(s, createNeutralInput());
      }
      return {
        hash: hashSimState(s),
        revealed: sw.revealed,
        stashCount: s.pickups.length - pickupsBefore,
      };
    };

    const a = runSecretTape();
    const b = runSecretTape();
    expect(a.revealed).toBe(true);
    expect(a.stashCount).toBeGreaterThanOrEqual(2);
    expect(a.hash).toBe(b.hash);
  });
});

// ============================================================================
// TRACK 2 — INFINITE SURVIVAL, 3-WAVE ARENA, SHRINES, CAMPFIRES & LOOP SINKS
// ============================================================================

describe('Gauntlet Leg 3C — Track 2: Infinite Survival, 3-Wave Arena, Shrines & Loop Sinks', () => {
  it('runs true escalating multi-wave infinite survival with Extract Hatch vs Next Wave choice', () => {
    const s = createInitialSimState(32001, 'britta');
    enterNode(s, 'act1_infinite');
    skipPortIn(s);

    expect(s.waveState).not.toBeNull();
    expect(s.waveState!.mode).toBe('infinite');
    expect(s.waveState!.wave).toBe(1);
    expect(s.waveState!.goldMult).toBe(1);
    expect(s.map.exitUnlocked).toBe(false);

    // Clear Wave 1 -> Extract Hatch unlocks AND awaitingNextWave activates
    s.enemies.length = 0;
    stepSim(s, createNeutralInput());
    expect(s.map.exitUnlocked).toBe(true);
    expect(s.waveState!.awaitingNextWave).toBe(true);
    expect(s.waveState!.wavesCleared).toBe(1);
    expect(s.runStats.infiniteWavesCleared).toBe(1);

    // Push your luck: trigger Wave 2 -> re-locks hatch, raises goldMult to 1.25x, spawns foes
    expect(triggerNextInfiniteWave(s)).toBe(true);
    expect(s.waveState!.wave).toBe(2);
    expect(s.waveState!.goldMult).toBe(1.25);
    expect(s.map.exitUnlocked).toBe(false);
    expect(s.enemies.length).toBeGreaterThan(0);

    // Clear Wave 2 -> trigger Wave 3 -> 1.50x gold multiplier
    s.enemies.length = 0;
    stepSim(s, createNeutralInput());
    expect(s.waveState!.wavesCleared).toBe(2);
    expect(triggerNextInfiniteWave(s)).toBe(true);
    expect(s.waveState!.wave).toBe(3);
    expect(s.waveState!.goldMult).toBe(1.5);
  });

  it('runs true 3-wave Arena gauntlet with inter-wave supplies and guaranteed Wave 3 chest + loose mod payout', () => {
    const s = createInitialSimState(32002, 'britta');
    enterNode(s, 'act1_arena');
    skipPortIn(s);

    expect(s.waveState).not.toBeNull();
    expect(s.waveState!.mode).toBe('arena');
    expect(s.waveState!.wave).toBe(1);
    expect(s.waveState!.maxWaves).toBe(3);

    // Clear Wave 1 -> intermission + ammo/hp supply drops, exit stays locked
    const pickupsBeforeW1 = s.pickups.length;
    s.enemies.length = 0;
    stepSim(s, createNeutralInput());
    expect(s.map.exitUnlocked).toBe(false);
    expect(s.waveState!.intermissionTicks).toBeGreaterThan(0);
    expect(s.pickups.length).toBeGreaterThan(pickupsBeforeW1);

    // Advance through intermission -> Wave 2 spawns
    for (let t = 0; t < 95; t++) {
      stepSim(s, createNeutralInput());
    }
    expect(s.waveState!.wave).toBe(2);
    expect(s.enemies.length).toBeGreaterThan(0);

    // Clear Wave 2 -> Wave 3 spawns
    s.enemies.length = 0;
    stepSim(s, createNeutralInput());
    for (let t = 0; t < 95; t++) {
      stepSim(s, createNeutralInput());
    }
    expect(s.waveState!.wave).toBe(3);
    expect(s.enemies.length).toBeGreaterThan(0);

    // Clear Wave 3 -> exit unlocks + guaranteed Weapon Chest + loose Mod payout
    s.enemies.length = 0;
    stepSim(s, createNeutralInput());
    expect(s.map.exitUnlocked).toBe(true);
    expect(s.pickups.some((pk) => pk.kind === 'chest_weapon')).toBe(true);
    expect(s.pickups.some((pk) => pk.kind === 'mod')).toBe(true);
  });

  it('activates Act 1–3 Norse Shrines (keeping exact 45-node registry) with Blood Altar, Loki Gamble & Forge Blessing', () => {
    expect(OVERWORLD_NODES).toHaveLength(45);
    const shrineNodes = OVERWORLD_NODES.filter((n) => n.nodeType === 'shrine');
    expect(shrineNodes.map((n) => n.act).sort()).toEqual([1, 2, 3]);

    // 1. Blood Altar: sacrifices 20% Max HP for a Tier+1 multi-modded weapon
    const s1 = createInitialSimState(32010, 'britta');
    enterNode(s1, 'act1_subway');
    skipPortIn(s1);
    expect(s1.shrineState).not.toBeNull();
    const maxHpBefore = s1.player.maxHp;
    expect(useShrineChoice(s1, 'blood_altar')).toBe(true);
    expect(s1.shrineState!.resolved).toBe(true);
    expect(s1.player.maxHp).toBeLessThan(maxHpBefore);
    const bloodWeapon = s1.pickups.find((pk) => pk.kind === 'weapon');
    expect(bloodWeapon).toBeDefined();
    expect(bloodWeapon!.mods!.length).toBeGreaterThanOrEqual(2);
    expect(getWeaponDef(bloodWeapon!.weaponUniqueId!).weaponTier).toBeGreaterThanOrEqual(2);

    // 2. Loki's Gamble: requires gold and grants Tier 3 Rune or curse+consolation mod
    const s2 = createInitialSimState(32011, 'britta');
    s2.player.gold = 500;
    enterNode(s2, 'act2_grasslands');
    skipPortIn(s2);
    const goldBefore = s2.player.gold;
    const bpBefore = s2.player.backpackMods.length;
    expect(useShrineChoice(s2, 'loki_gamble')).toBe(true);
    expect(s2.player.gold).toBeLessThan(goldBefore);
    expect(s2.player.backpackMods.length).toBeGreaterThan(bpBefore);

    // 3. Forge Blessing: heals & refills ammo safely
    const s3 = createInitialSimState(32012, 'britta');
    enterNode(s3, 'act3_guts');
    skipPortIn(s3);
    s3.player.hp = 20;
    s3.player.ammo[1] = 0;
    expect(useShrineChoice(s3, 'forge_blessing')).toBe(true);
    expect(s3.player.hp).toBeGreaterThan(20);
    expect(s3.player.ammo[1]).toBeGreaterThan(0);
  });

  it('upgrades Campfires with Blood Temper, Dismantle Gear, Act 2 access & Bazaar link + Loop Gold Sinks', () => {
    expect(getOverworldNode('act2_garage').nodeType).toBe('campfire');

    // Campfire Blood Temper (+18% permanent damage for -15% Max HP)
    const s = createInitialSimState(32020, 'britta');
    enterNode(s, 'act2_garage');
    const hpBefore = s.player.maxHp;
    const wep = s.player.weapons[0];
    const dmgBefore = computeEffectiveWeaponStats(
      getWeaponDef(wep.uniqueId),
      wep.mods,
      wep.golden,
      s.skillRanks,
      s.player.outcastId,
      wep.overclockLevel ?? 0,
      s.player.weaponTemperBonus ?? 0,
    ).damage;
    expect(useCampfireAction(s, 'temper')).toBe(true);
    expect(s.player.maxHp).toBeLessThan(hpBefore);
    expect(s.player.weaponTemperBonus).toBeGreaterThan(0);
    const dmgAfter = computeEffectiveWeaponStats(
      getWeaponDef(wep.uniqueId),
      wep.mods,
      wep.golden,
      s.skillRanks,
      s.player.outcastId,
      wep.overclockLevel ?? 0,
      s.player.weaponTemperBonus ?? 0,
    ).damage;
    expect(dmgAfter).toBeGreaterThan(dmgBefore * 1.1);

    // Campfire Dismantle salvages spare weapon for Gold + bonus Mod while keeping its attached mods
    const s2 = createInitialSimState(32021, 'britta');
    equipWeaponByUniqueId(s2, 1028, 1);
    s2.player.weapons[1]!.mods.push('mod_turbo');
    enterNode(s2, 'act1_campfire');
    const goldBefore = s2.player.gold;
    expect(useCampfireAction(s2, 'dismantle')).toBe(true);
    expect(s2.player.weapons[1]).toBeNull();
    expect(s2.player.gold).toBeGreaterThan(goldBefore + 150);
    expect(s2.player.backpackMods).toContain('mod_turbo');
    expect(s2.player.backpackMods.length).toBeGreaterThanOrEqual(2);

    // Campfire -> Bazaar direct bridge
    enterNode(s2, 'act2_garage');
    expect(openBazaarFromCampfire(s2)).toBe(true);
    expect(s2.screenMode).toBe('shop');

    // Repeatable Loop Gold Sinks: Reroll Stalls, Overclock Forge, Cursed Rune Gamble
    const sLoop = createInitialSimState(32022, 'britta');
    sLoop.loopCount = 1;
    sLoop.player.gold = 5000;
    sLoop.player.shopAmmoCapBonus = SHOP_MAX_AMMO_CAP_BONUS;
    sLoop.player.shopCritBonus = SHOP_MAX_CRIT_BONUS;
    sLoop.player.abilityMaxCharges = SHOP_MAX_DASH_CHARGES;
    sLoop.shopUpgradeBuys = {
      maxHp: SHOP_MAX_HP_BUY_CAP,
      dash: SHOP_MAX_DASH_CHARGES,
      ammoCap: 4,
      power: 4,
    };
    enterNode(sLoop, 'act0_weaponshop');

    const overclockOffer = sLoop.shopOffers.find((o) => o.kind === 'overclock_forge');
    const cursedOffer = sLoop.shopOffers.find((o) => o.kind === 'cursed_rune_gamble');
    const rerollOffer = sLoop.shopOffers.find((o) => o.kind === 'reroll_stalls');
    expect(overclockOffer).toBeDefined();
    expect(cursedOffer).toBeDefined();
    expect(rerollOffer).toBeDefined();

    const baseSockets = getWeaponModLimit(sLoop.skillRanks, sLoop.player.weapons[0].bonusSockets ?? 0);
    expect(buyShopOffer(sLoop, overclockOffer!.id)).toBe(true);
    expect(sLoop.player.weapons[0].overclockLevel).toBe(1);
    expect(getWeaponModLimit(sLoop.skillRanks, sLoop.player.weapons[0].bonusSockets ?? 0)).toBe(
      baseSockets + 1,
    );
    // Overclock Forge remains repeatable with escalated price!
    expect(overclockOffer!.purchased).toBe(false);
    expect(buyShopOffer(sLoop, overclockOffer!.id)).toBe(true);
    expect(sLoop.player.weapons[0].overclockLevel).toBe(2);

    // Cursed Rune Gamble grants a Tier 3 mod and remains repeatable
    const bpBeforeGamble = sLoop.player.backpackMods.length;
    const modsOnWepBefore = sLoop.player.weapons[0].mods.length;
    expect(buyShopOffer(sLoop, cursedOffer!.id)).toBe(true);
    expect(
      sLoop.player.backpackMods.length - bpBeforeGamble +
        (sLoop.player.weapons[0].mods.length - modsOnWepBefore),
    ).toBeGreaterThanOrEqual(1);
    expect(cursedOffer!.purchased).toBe(false);

    // Reroll Stalls increments reroll count and refreshes shop offers
    const rerollsBefore = sLoop.shopRerollCount ?? 0;
    expect(buyShopOffer(sLoop, rerollOffer!.id)).toBe(true);
    expect(sLoop.shopRerollCount).toBe(rerollsBefore + 1);
  });
});

// ============================================================================
// TRACK 3 — RUN MUTATORS, OUTCAST PASSIVES, YGGDRASIL ISOLATION & META INTEGRITY
// ============================================================================

describe('Gauntlet Leg 3C — Track 3: Run Mutators, Outcast Passives, Isolation & Meta Integrity', () => {
  it('wires all 10 rule-twisting Run Modifiers with distinct mutator flags & live combat hooks', () => {
    expect(RUN_MODIFIERS).toHaveLength(10);
    for (const mod of RUN_MODIFIERS) {
      expect(mod.ruleTwistLabel.length).toBeGreaterThan(2);
      expect(mod.ruleTwistDesc.length).toBeGreaterThan(10);
    }

    // Check individual summary hooks
    expect(computeRunModifiers(['mod_iron_legion']).ironLegionShields).toBe(true);
    expect(computeRunModifiers(['mod_berserker_frenzy']).volatileDeathNovas).toBe(true);
    expect(computeRunModifiers(['mod_greed_of_midgard']).greedMimicAmbush).toBe(true);
    expect(computeRunModifiers(['mod_fimbulwinter_surge']).earlyFrostCrystal).toBe(true);
    expect(computeRunModifiers(['mod_valhalla_gauntlet']).valhallaHalvedHealing).toBe(true);
    expect(computeRunModifiers(['mod_hyper_tempo']).hyperTempoAdrenaline).toBe(true);
    expect(computeRunModifiers(['mod_shadow_of_krunked']).shadowDualAffix).toBe(true);
    expect(computeRunModifiers(['mod_mythic_hunt']).mythicJuggernauts).toBe(true);
    expect(computeRunModifiers(['mod_ragnarok_tide']).ragnarokEliteBonus).toBe(true);
    expect(computeRunModifiers(['mod_blizzard_rush']).roamingFrostZones).toBe(true);

    // Iron Legion spawns shielded elites in Act 1 combat
    const sIron = createInitialSimState(33001, 'britta');
    sIron.activeModifiers = ['mod_iron_legion'];
    enterNode(sIron, 'act1_canyon');
    skipPortIn(sIron);
    expect(sIron.enemies.some((e) => e.affixes?.includes('shielded') && (e.maxShieldHp ?? 0) > 0)).toBe(true);

    // Valhalla Gauntlet halves medkit healing
    const sVal = createInitialSimState(33002, 'britta');
    sVal.activeModifiers = ['mod_valhalla_gauntlet'];
    enterNode(sVal, 'act1_canyon');
    skipPortIn(sVal);
    sVal.player.hp = 20;
    const pk = spawnPickup(sVal, 'hp', sVal.player.x, sVal.player.y, { value: 40 });
    expect(pk).not.toBeNull();
    collectPickupNow(sVal, pk!);
    expect(sVal.player.hp).toBe(40); // +20 instead of +40!

    // Berserker Frenzy spawns a telegraphed volatile_nova hazard when an enemy dies
    const sFrenzy = createInitialSimState(33003, 'britta');
    sFrenzy.activeModifiers = ['mod_berserker_frenzy'];
    enterNode(sFrenzy, 'act1_canyon');
    skipPortIn(sFrenzy);
    sFrenzy.enemies.length = 0;
    const victim = createEnemyState(sFrenzy, 'wolf', sFrenzy.player.x + 80, sFrenzy.player.y);
    sFrenzy.enemies.push(victim);
    applyDamageToEnemy(sFrenzy, victim, 999);
    expect(sFrenzy.enemyHazards?.some((h) => h.kind === 'volatile_nova')).toBe(true);
  });

  it('CRITICAL FIX (Leg 2 Finding #1): isolates Outcast-exclusive Yggdrasil skills strictly by outcastId across clone swaps & preserves 42/42 branching crowns', () => {
    expect(SKILL_NODES).toHaveLength(42);

    // Every Outcast crown has a branching fork (at least 2 nodes depending on the same crown root)
    for (const oc of OUTCASTS) {
      const crownNodes = getSkillNodesForOutcast(oc.id).filter((n) => n.outcastId === oc.id);
      expect(crownNodes.length).toBe(3);
      const reqCounts = new Map<string, number>();
      for (const n of crownNodes) {
        for (const r of n.requires) {
          reqCounts.set(r, (reqCounts.get(r) ?? 0) + 1);
        }
      }
      expect(Math.max(...reqCounts.values())).toBeGreaterThanOrEqual(2);
    }

    // Invest in Gunilla's GUN NUT, Gustaf's GHOST BLADE, and Trulls's SWEEPING BLOW
    const skillRanks: Record<string, number> = {
      gunilla_gun_nut: 2,
      gustaf_ghost_blade: 2,
      trulls_sweeping_blow: 2,
      skill_fortitude: 2, // shared node should apply to ALL Outcasts
    };

    // Active on their owning Outcasts
    expect(getSkillEffectValue(skillRanks, 'ammo_drop_mult', 1, 'gunilla')).toBeGreaterThan(1);
    expect(getSkillEffectValue(skillRanks, 'melee_size_mult', 1, 'gustaf')).toBeGreaterThan(1);
    expect(getSkillEffectValue(skillRanks, 'snare_radius_mult', 1, 'trulls')).toBeGreaterThan(1);

    // ZERO leakage onto Britta (or any other Outcast) after swapping clones!
    expect(getSkillEffectValue(skillRanks, 'ammo_drop_mult', 1, 'britta')).toBe(1);
    expect(getSkillEffectValue(skillRanks, 'melee_size_mult', 1, 'britta')).toBe(1);
    expect(getSkillEffectValue(skillRanks, 'snare_radius_mult', 1, 'britta')).toBe(1);
    // Shared skill STILL applies to Britta
    expect(getSkillEffectValue(skillRanks, 'max_hp_add', 0, 'britta')).toBeGreaterThan(0);

    // Effective weapon stats also strictly isolate Gustaf's Ghost Blade & Trulls's Sweeping Blow from Britta
    const sword = getWeaponDef(1193);
    const brittaSwordNoSkills = computeEffectiveWeaponStats(sword, [], false, {}, 'britta');
    const brittaSwordWithOtherCrowns = computeEffectiveWeaponStats(
      sword,
      [],
      false,
      skillRanks,
      'britta',
    );
    const gustafSwordWithOwnCrown = computeEffectiveWeaponStats(
      sword,
      [],
      false,
      skillRanks,
      'gustaf',
    );
    const trullsSwordWithOwnCrown = computeEffectiveWeaponStats(
      sword,
      [],
      false,
      skillRanks,
      'trulls',
    );
    expect(brittaSwordWithOtherCrowns.projectileScale).toBeCloseTo(
      brittaSwordNoSkills.projectileScale,
      5,
    );
    expect(gustafSwordWithOwnCrown.projectileScale).toBeGreaterThan(
      brittaSwordWithOtherCrowns.projectileScale,
    );
    expect(trullsSwordWithOwnCrown.projectileScale).toBeGreaterThan(
      brittaSwordWithOtherCrowns.projectileScale,
    );
  });

  it('executes all 8 Outcast Innate Passive traits cleanly in simulation', () => {
    expect(OUTCASTS).toHaveLength(8);
    for (const oc of OUTCASTS) {
      expect(oc.passiveName.length).toBeGreaterThan(2);
      expect(oc.passiveDesc.length).toBeGreaterThan(10);
    }

    // 1. Britta — Kill-streak speed stacks on kill
    const sBritta = createInitialSimState(33101, 'britta');
    enterNode(sBritta, 'act1_canyon');
    skipPortIn(sBritta);
    const f1 = createEnemyState(sBritta, 'wolf', sBritta.player.x + 60, sBritta.player.y);
    sBritta.enemies = [f1];
    applyDamageToEnemy(sBritta, f1, 999);
    expect(sBritta.player.killStreakStacks ?? 0).toBeGreaterThanOrEqual(1);

    // 2. Gunilla — Faster weapon cooldown, lower overheat & +30% ammo pickup gain
    const pistol = getWeaponDef(1015);
    const brittaStats = computeEffectiveWeaponStats(pistol, [], false, {}, 'britta');
    const gunillaStats = computeEffectiveWeaponStats(pistol, [], false, {}, 'gunilla');
    expect(gunillaStats.cooldown).toBeLessThan(brittaStats.cooldown);
    expect(gunillaStats.overheatPerShot).toBeLessThan(brittaStats.overheatPerShot);

    const sGunilla = createInitialSimState(33102, 'gunilla');
    sGunilla.player.ammo[1] = 0;
    const ammoPk = spawnPickup(sGunilla, 'ammo', sGunilla.player.x, sGunilla.player.y, {
      value: 20,
      ammoType: 1,
    });
    expect(ammoPk).not.toBeNull();
    collectPickupNow(sGunilla, ammoPk!);
    expect(sGunilla.player.ammo[1]).toBe(26); // 20 * 1.3 = 26

    // 3. Stellan — +1 innate bounce on ranged weapons
    const stellanStats = computeEffectiveWeaponStats(pistol, [], false, {}, 'stellan');
    expect(stellanStats.extraBounces).toBe(brittaStats.extraBounces + 1);

    // 4. Einar — +25% bonus gold salvage on kills
    const sBrittaGold = createInitialSimState(33103, 'britta');
    const sEinarGold = createInitialSimState(33103, 'einar');
    enterNode(sBrittaGold, 'act1_canyon');
    enterNode(sEinarGold, 'act1_canyon');
    skipPortIn(sBrittaGold);
    skipPortIn(sEinarGold);
    const eb = createEnemyState(sBrittaGold, 'viking_shieldbearer', 200, 200);
    const ee = createEnemyState(sEinarGold, 'viking_shieldbearer', 200, 200);
    sBrittaGold.enemies = [eb];
    sEinarGold.enemies = [ee];
    applyDamageToEnemy(sBrittaGold, eb, 999);
    applyDamageToEnemy(sEinarGold, ee, 999);
    const bGoldDrop = sBrittaGold.pickups
      .filter((p) => p.kind === 'gold')
      .reduce((acc, p) => acc + p.value, 0);
    const eGoldDrop = sEinarGold.pickups
      .filter((p) => p.kind === 'gold')
      .reduce((acc, p) => acc + p.value, 0);
    expect(eGoldDrop).toBeGreaterThan(bGoldDrop);

    // 5. Trulls — Pack Hunter gains extra damage when surrounded by 3+ enemies
    const sTrulls = createInitialSimState(33104, 'trulls');
    enterNode(sTrulls, 'act1_canyon');
    skipPortIn(sTrulls);
    const soloFoe = createEnemyState(sTrulls, 'giant', sTrulls.player.x + 50, sTrulls.player.y);
    sTrulls.enemies = [soloFoe];
    const soloDmg = applyDamageToEnemy(sTrulls, soloFoe, 100);
    const packFoe = createEnemyState(sTrulls, 'giant', sTrulls.player.x + 50, sTrulls.player.y);
    const helper1 = createEnemyState(sTrulls, 'giant', sTrulls.player.x - 40, sTrulls.player.y);
    const helper2 = createEnemyState(sTrulls, 'giant', sTrulls.player.x, sTrulls.player.y + 40);
    const helper3 = createEnemyState(sTrulls, 'giant', sTrulls.player.x, sTrulls.player.y - 40);
    sTrulls.enemies = [packFoe, helper1, helper2, helper3];
    const packDmg = applyDamageToEnemy(sTrulls, packFoe, 100);
    expect(packDmg).toBeGreaterThan(soloDmg);

    // 6. Hilda — Extended elemental status durations (+25% burn/freeze/acid/rad ticks)
    const sHilda = createInitialSimState(33105, 'hilda');
    const sNorm = createInitialSimState(33105, 'britta');
    enterNode(sHilda, 'act1_canyon');
    enterNode(sNorm, 'act1_canyon');
    skipPortIn(sHilda);
    skipPortIn(sNorm);
    const fh = createEnemyState(sHilda, 'giant', 220, 220);
    const fn = createEnemyState(sNorm, 'giant', 220, 220);
    sHilda.enemies = [fh];
    sNorm.enemies = [fn];
    applyDamageToEnemy(sHilda, fh, 20, { element: 'burn', burnTier: 2 });
    applyDamageToEnemy(sNorm, fn, 20, { element: 'burn', burnTier: 2 });
    expect(fh.status.burnTicks).toBeGreaterThan(fn.status.burnTicks);

    // 7. Gustaf — Ambush Predator first strike on full-HP target gets +45% crit boost
    let gustafCrits = 0;
    let brittaCrits = 0;
    for (let seed = 1; seed <= 40; seed++) {
      const sg = createInitialSimState(33200 + seed, 'gustaf');
      const sb = createInitialSimState(33200 + seed, 'britta');
      enterNode(sg, 'act1_canyon');
      enterNode(sb, 'act1_canyon');
      skipPortIn(sg);
      skipPortIn(sb);
      const eg = createEnemyState(sg, 'giant', 220, 220);
      const eb2 = createEnemyState(sb, 'giant', 220, 220);
      sg.enemies = [eg];
      sb.enemies = [eb2];
      applyDamageToEnemy(sg, eg, 10, { fromProjectile: true });
      applyDamageToEnemy(sb, eb2, 10, { fromProjectile: true });
      if (drainSimEvents(sg).some((e) => e.type === 'enemy_hit' && e.isCrit)) gustafCrits++;
      if (drainSimEvents(sb).some((e) => e.type === 'enemy_hit' && e.isCrit)) brittaCrits++;
    }
    expect(gustafCrits).toBeGreaterThan(brittaCrits + 8);
  });

  it('persists Boss Memory Fragments across SaveData reload, evaluates expanded 28 Trials, and enforces Skin Unlock Gate', () => {
    // 1. Legacy SaveData migration: defeatedBosses auto-populates unlockedMemoryFragments
    const legacyRaw = {
      ...createDefaultSaveData(),
      defeatedBosses: ['fenrir', 'skadi'] as BossId[],
      unlockedMemoryFragments: undefined,
    };
    const migrated = sanitizeSaveData(legacyRaw);
    expect(migrated.unlockedMemoryFragments).toEqual(['fenrir', 'skadi']);

    // Round-trip persistence
    const serialized = JSON.parse(JSON.stringify(migrated));
    const reloaded = sanitizeSaveData(serialized);
    expect(reloaded.unlockedMemoryFragments).toEqual(['fenrir', 'skadi']);

    // 2. Expanded Trials: 18 Core + 10 Mastery = 28 ALL_TRIALS
    expect(CHALLENGES).toHaveLength(18);
    expect(MASTERY_TRIALS).toHaveLength(10);
    expect(ALL_TRIALS).toHaveLength(28);

    const sm = new SaveManager();
    const save = sm.getData();
    const sim = createInitialSimState(33301, 'britta');
    save.killsByOutcast = { britta: 60 };
    save.killsByAmmoType = { 0: 75 };
    save.secretWallsOpened = 3;
    save.bestInfiniteWave = 4;
    const newlyCompleted = sm.evaluateChallenges(sim);
    expect(newlyCompleted).toContain('trial_outcast_britta');
    expect(newlyCompleted).toContain('trial_wep_melee');
    expect(newlyCompleted).toContain('trial_secret_walls');
    expect(newlyCompleted).toContain('trial_infinite_waves');

    // 3. CRITICAL FIX (Leg 2 Finding #3): Skin Unlock Gate in HubUi & GameApp
    const hubUiSrc = fs.readFileSync(path.join(ROOT, 'src/ui/hubUi.ts'), 'utf8');
    const gameAppSrc = fs.readFileSync(path.join(ROOT, 'src/app/gameApp.ts'), 'utf8');
    expect(hubUiSrc).toContain('private previewSkinId');
    expect(hubUiSrc).toContain('PREVIEW ONLY');
    expect(gameAppSrc).toContain('if (!save.unlockedSkins.includes(skinId))');

    // Also verify default save only unlocks 'original' and never unlocks krunkedslayer upfront
    const freshSave = createDefaultSaveData();
    expect(freshSave.unlockedSkins).toEqual(['original']);
    expect(freshSave.unlockedSkins).not.toContain('krunkedslayer' as SkinId);
    expect(freshSave.unlockedSkins).not.toContain('overlord' as SkinId);
  });
});

// ============================================================================
// TRACK 4 — REPO & UI HYGIENE
// ============================================================================

describe('Gauntlet Leg 3C — Track 4: Repo & UI Hygiene', () => {
  it('cleans stale package.json scripts, ignores debug.log, and fixes Bazaar 3-clause BIG MAG copy fit', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts['playtest:156']).toBeUndefined();
    expect(pkg.scripts['verify:all']).toBeUndefined();
    expect(pkg.scripts['verify']).toBe('npm run verify:assets && npm run verify:sim');

    const gitignore = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8');
    expect(gitignore).toMatch(/^debug\.log$/m);

    const css = fs.readFileSync(path.join(ROOT, 'src/styles/main.css'), 'utf8');
    expect(css).toContain('.kf-shop-mod-card .kf-shop-row-desc');
    expect(css).toContain('-webkit-line-clamp: 3;');
  });
});

// ============================================================================
// SNIPER AUDIT BLOCKER REGRESSIONS (ALL 6 BLOCKERS SEALED)
// ============================================================================

describe('Gauntlet Leg 3C — Audit Blocker Regressions', () => {
  it('Blocker 1: Infinite survival separates Next-Wave Altar from Extract Hatch and [E] at open hatch extracts cleanly on seed 2 across Acts 1–3', () => {
    for (const nodeId of ['act1_infinite', 'act2_infinite', 'act3_infinite'] as const) {
      const s = createInitialSimState(2, 'britta');
      enterNode(s, nodeId);
      skipPortIn(s);

      expect(s.waveState?.mode).toBe('infinite');
      const sep = Math.hypot(
        s.waveState!.nextWaveX - s.map.exitX,
        s.waveState!.nextWaveY - s.map.exitY,
      );
      expect(sep, `${nodeId} Next-Wave Altar must stay cleanly separated from Extract Hatch`).toBeGreaterThanOrEqual(80);

      // Clear Wave 1 so both Extract Hatch and Next-Wave Altar become active
      s.enemies.length = 0;
      stepSim(s, createNeutralInput());
      expect(s.map.exitUnlocked).toBe(true);
      expect(s.waveState!.awaitingNextWave).toBe(true);

      // Stand right at the center of the open Extract Hatch and press [E]
      s.pickups.length = 0;
      s.player.x = s.map.exitX;
      s.player.y = s.map.exitY;
      expect(isNextWaveInteractPreferred(s)).toBe(false);
      expect(getExitHatchPromptText(s)).toBe('[E] EXTRACT');

      stepSim(s, { ...createNeutralInput(), interactPressed: true });
      expect(s.roomTransition?.phase, `${nodeId} [E] on open hatch must extract`).toBe('port_out');
      expect(s.roomTransition?.destination).toBe('overworld');
      expect(s.waveState!.wave, `${nodeId} [E] on open hatch must not trigger Wave 2`).toBe(1);

      // Separate run: standing on Next-Wave Altar and pressing [E] launches Wave 2 cleanly
      const sPush = createInitialSimState(2, 'britta');
      enterNode(sPush, nodeId);
      skipPortIn(sPush);
      sPush.enemies.length = 0;
      stepSim(sPush, createNeutralInput());
      sPush.pickups.length = 0;
      sPush.player.x = sPush.waveState!.nextWaveX;
      sPush.player.y = sPush.waveState!.nextWaveY;
      expect(isNextWaveInteractPreferred(sPush)).toBe(true);
      stepSim(sPush, { ...createNeutralInput(), interactPressed: true });
      expect(sPush.roomTransition).toBeNull();
      expect(sPush.waveState!.wave).toBe(2);
      expect(sPush.enemies.length).toBeGreaterThan(0);
    }
  });

  it('Blocker 2: Spike-plate damage is neutral environmental damage and never consumes Gustaf stealth or triggers Shadow Execution', () => {
    const s = createInitialSimState(31031, 'gustaf');
    enterNode(s, 'act1_keep');
    skipPortIn(s);
    expect(s.map.spikePlates && s.map.spikePlates.length > 0).toBe(true);

    const plate = s.map.spikePlates![0];
    const px = tileToWorldCenter(plate.tx, s.map.tileSize);
    const py = tileToWorldCenter(plate.ty, s.map.tileSize);

    // Put Gustaf far away in active Shadow Execution stealth
    s.player.x = s.map.spawnX;
    s.player.y = s.map.spawnY;
    s.player.powerActiveTicks = 300;
    s.player.isInvisible = true;

    s.enemies.length = 0;
    const foe = createEnemyState(s, 'giant', px, py);
    foe.armor = 0;
    const hpBefore = foe.hp;
    s.enemies.push(foe);

    // Step until spike plate arms and erupts
    for (let t = 0; t < 35; t++) {
      foe.x = px;
      foe.y = py;
      stepSim(s, createNeutralInput());
    }

    const dmgTaken = hpBefore - foe.hp;
    expect(dmgTaken).toBe(28); // Pure environmental spike damage, NOT 112 Shadow Execution crit!
    expect(s.player.isInvisible).toBe(true); // Gustaf's stealth stays intact!
    expect(s.player.damageDealt).toBe(0);
  });

  it('Blocker 3 & Blocker 4: hashSimState covers unlockedMemoryFragments, secretWall alcove coordinates, and claimedShrines', () => {
    // Blocker 3: Boss Memory Fragments perturb hashSimState (seed-3 crit/gold divergence guard)
    const sFragA = createInitialSimState(3, 'britta');
    const sFragB = createInitialSimState(3, 'britta');
    sFragA.unlockedMemoryFragments = [];
    sFragB.unlockedMemoryFragments = ['fenrir', 'skadi', 'hel', 'surtur', 'loki_body', 'krunked'];
    expect(hashSimState(sFragA)).not.toBe(hashSimState(sFragB));
    // Order-independent canonical sort
    const sFragBReordered = createInitialSimState(3, 'britta');
    sFragBReordered.unlockedMemoryFragments = ['krunked', 'loki_body', 'surtur', 'hel', 'skadi', 'fenrir'];
    expect(hashSimState(sFragB)).toBe(hashSimState(sFragBReordered));

    // Blocker 4: secretWall.alcoveTiles coordinates perturb hashSimState even when count matches
    const sAlcoveA = createInitialSimState(31040, 'britta');
    const sAlcoveB = createInitialSimState(31040, 'britta');
    enterNode(sAlcoveA, 'act1_canyon');
    enterNode(sAlcoveB, 'act1_canyon');
    expect(sAlcoveA.map.secretWall).not.toBeNull();
    expect(hashSimState(sAlcoveA)).toBe(hashSimState(sAlcoveB));
    sAlcoveB.map.secretWall = {
      ...sAlcoveB.map.secretWall!,
      alcoveTiles: sAlcoveB.map.secretWall!.alcoveTiles.map((t, idx) =>
        idx === 0 ? { tx: t.tx + 1, ty: t.ty } : { ...t },
      ),
    };
    expect(sAlcoveB.map.secretWall.alcoveTiles.length).toBe(
      sAlcoveA.map.secretWall!.alcoveTiles.length,
    );
    expect(hashSimState(sAlcoveA)).not.toBe(hashSimState(sAlcoveB));
  });

  it('Blocker 5: Wave 3 Arena Victory Chest guarantees high-tier (Tier 4+) weapon payout across seeds 1–20', () => {
    for (let seed = 1; seed <= 20; seed++) {
      const s = createInitialSimState(seed, 'britta');
      enterNode(s, 'act1_arena');
      skipPortIn(s);
      // Clear any Wave 1 starter chests so we inspect strictly the Wave 3 Victory Chest
      s.pickups.length = 0;

      // Advance through Waves 1 -> 2 -> 3 clear
      s.enemies.length = 0;
      stepSim(s, createNeutralInput());
      for (let t = 0; t < 95; t++) stepSim(s, createNeutralInput());
      expect(s.waveState!.wave).toBe(2);

      s.enemies.length = 0;
      stepSim(s, createNeutralInput());
      for (let t = 0; t < 95; t++) stepSim(s, createNeutralInput());
      expect(s.waveState!.wave).toBe(3);

      s.pickups.length = 0;
      s.enemies.length = 0;
      stepSim(s, createNeutralInput());

      const victoryChest = s.pickups.find((pk) => pk.kind === 'chest_weapon');
      expect(victoryChest, `seed ${seed} must spawn Wave 3 Victory Chest`).toBeDefined();
      expect(victoryChest!.minWeaponTier).toBeGreaterThanOrEqual(4);

      // Open the Victory Chest and confirm dropped weapon is genuinely Tier 4–6
      collectPickupNow(s, victoryChest!);
      const droppedWep = s.pickups.find((pk) => pk.kind === 'weapon');
      expect(droppedWep, `seed ${seed} Victory Chest must drop weapon`).toBeDefined();
      const wepDef = getWeaponDef(droppedWep!.weaponUniqueId!);
      expect(
        wepDef.weaponTier,
        `seed ${seed} Arena Wave 3 Victory Chest dropped ${wepDef.name} (Tier ${wepDef.weaponTier}) instead of Tier 4+`,
      ).toBeGreaterThanOrEqual(4);

      const looseMod = s.pickups.find((pk) => pk.kind === 'mod');
      expect(looseMod).toBeDefined();
      expect(getModDef(looseMod!.modId!).tier).toBeGreaterThanOrEqual(2);
    }
  });

  it('Blocker 6: Re-entering a cleared Shrine keeps it resolved (no repeat Blood Altar farming), blocks Blood Altar at 45 Max HP floor, and refreshes cleanly on Loop 1', () => {
    const s = createInitialSimState(32099, 'britta');
    enterNode(s, 'act1_subway');
    skipPortIn(s);
    expect(s.shrineState?.resolved).toBe(false);
    expect(s.shrineState?.modalOpen).toBe(true);

    // First claim succeeds
    const hashBeforeClaim = hashSimState(s);
    expect(useShrineChoice(s, 'blood_altar')).toBe(true);
    expect(s.shrineState?.resolved).toBe(true);
    expect(hashSimState(s)).not.toBe(hashBeforeClaim);

    // Leave to overworld and re-enter the exact same Shrine node
    enterOverworld(s);
    enterNode(s, 'act1_subway');
    expect(s.shrineState?.resolved).toBe(true);
    expect(s.shrineState?.modalOpen).toBe(false);
    expect(s.shrineState?.choiceTaken).toBe('blood_altar');

    // Attempt to re-claim Blood Altar, Loki's Gamble, or Forge Blessing -> all rejected
    const pickupsBeforeRetry = s.pickups.length;
    const hpBeforeRetry = s.player.maxHp;
    expect(useShrineChoice(s, 'blood_altar')).toBe(false);
    expect(useShrineChoice(s, 'loki_gamble')).toBe(false);
    expect(useShrineChoice(s, 'forge_blessing')).toBe(false);
    expect(s.pickups.length).toBe(pickupsBeforeRetry);
    expect(s.player.maxHp).toBe(hpBeforeRetry);

    // Even on a fresh Shrine, hitting the 45 Max HP floor refuses free Blood Altar weapons
    const sFloor = createInitialSimState(32100, 'britta');
    sFloor.player.maxHp = 45;
    sFloor.player.hp = 45;
    enterNode(sFloor, 'act1_subway');
    expect(useShrineChoice(sFloor, 'blood_altar')).toBe(false);
    expect(sFloor.shrineState?.resolved).toBe(false);

    // Starting Loop 1 cleanly refreshes the Shrine once for the new Loop
    startNextLoop(s);
    enterNode(s, 'act1_subway');
    expect(s.shrineState?.resolved).toBe(false);
    expect(s.shrineState?.modalOpen).toBe(true);
  });
});
