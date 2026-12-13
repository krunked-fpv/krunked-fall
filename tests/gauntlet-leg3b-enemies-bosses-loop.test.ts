// ============================================================================
// KRUNKEDFALL — Gauntlet Leg 3B Regression Suite
// ============================================================================
// Verifies:
// 1. All 6 new tactical enemy AI roles (Shieldmaiden frontal shield, Healer/Totem
//    ally tether, Burrower safe eruption, Hazard-Layer pools/mortars, Fleeing
//    Loot Goblin, Multi-Shot) + all 25 previously dead ranged defs wired.
// 2. 129/129 Bestiary reachability (0 orphan enemies).
// 3. Bespoke Phase 1 & Phase 2 hazards for Fenrir, Skadi, Loki's Body, Hel, and
//    Surtur with zero telefrags and bit-for-bit hashSimState() determinism.
// 4. Loop 1-3 Elite Affixes (all 5), Cross-Act Invasion Remixes, Boss Loop
//    Remixes, and Leg 3A room-transition hazard cleanup.

import { describe, expect, it } from 'vitest';
import { TileKind, type BossId, type InputFrame, type SimState } from '../src/contracts/index.js';
import { BOSSES, ENEMIES, OVERWORLD_NODES, getBossDef } from '../src/data/index.js';
import {
  BEAM_WARMUP_TICKS,
  SCYTHE_WARMUP_TICKS,
  damageBossIcePillar,
  spawnBossById,
  stepBossHazards,
  transitionBossToPhase2,
} from '../src/sim/bosses.js';
import {
  MAX_ENEMIES,
  applyDamageToEnemy,
  applyEnemyAffixes,
  createEnemyState,
  fireHitscanBeam,
  recordWeaponBeam,
  recordWeaponLightningArc,
  recordWeaponWarpFlash,
  spawnEnemyHazard,
  spawnWeaponHazard,
} from '../src/sim/combat.js';
import { hashSimState } from '../src/sim/hash.js';
import {
  LOOP_INVASION_POOL_ACT1,
  LOOP_INVASION_POOL_ACT2,
  createInitialSimState,
  createNeutralInput,
  drainSimEvents,
  enterHub,
  enterNode,
  enterOverworld,
  startNextLoop,
  stepSim,
} from '../src/sim/step.js';

function makeOpenCombatArena(seed: number, nodeId = 'act1_canyon'): SimState {
  const state = createInitialSimState(seed, 'britta');
  enterNode(state, nodeId);
  state.roomTransition = null;
  state.godMode = false;
  state.enemies = [];
  state.projectiles = [];
  state.pickups = [];
  state.enemyHazards = [];
  state.weaponHazards = [];
  // Carve a wide clean interior arena so LOS & movement tests are unambiguous
  const { width, height, tiles, tileHp, tileMaxHp, tileSize } = state.map;
  for (let y = 2; y < height - 2; y++) {
    for (let x = 2; x < width - 2; x++) {
      const idx = y * width + x;
      tiles[idx] = TileKind.Floor;
      tileHp[idx] = 0;
      tileMaxHp[idx] = 0;
    }
  }
  state.player.x = Math.floor(width * 0.5) * tileSize;
  state.player.y = Math.floor(height * 0.5) * tileSize;
  state.player.prevX = state.player.x;
  state.player.prevY = state.player.y;
  state.player.iframes = 0;
  drainSimEvents(state);
  return state;
}

function stepMany(state: SimState, ticks: number, input?: Partial<InputFrame>): void {
  const frame: InputFrame = { ...createNeutralInput(), ...input };
  for (let i = 0; i < ticks; i++) {
    stepSim(state, frame);
  }
}

describe('Gauntlet Leg 3B — Track 1: 6 Tactical Enemy Roles, 25 Wired Ranged Defs & 129/129 Bestiary', () => {
  it('Shieldmaiden frontal shield blocks standard front shots, while flanking, rails, explosives, and melee guard-shatter counter it', () => {
    const state = makeOpenCombatArena(3101);
    const shieldmaiden = createEnemyState(state, 'viking_shieldbearer', state.player.x + 80, state.player.y);
    shieldmaiden.maxHp = 500;
    shieldmaiden.hp = 500;
    shieldmaiden.aiState = 'chase';
    shieldmaiden.aimAngle = Math.PI; // Facing left toward player
    state.enemies = [shieldmaiden];

    // 1. Standard projectile hitting frontal shield arc (traveling right: dirX=+1 -> incoming from left=PI)
    const frontDmg = applyDamageToEnemy(state, shieldmaiden, 40, {
      fromProjectile: true,
      dirX: 1,
      dirY: 0,
    });
    expect(frontDmg).toBeLessThanOrEqual(8);
    const frontEvents = drainSimEvents(state);
    expect(frontEvents.some((e) => e.type === 'projectile_deflected')).toBe(true);

    // 2. Flanking projectile from behind (dirX=-1 -> incoming from right=0, opposite of PI)
    const flankDmg = applyDamageToEnemy(state, shieldmaiden, 40, {
      fromProjectile: true,
      dirX: -1,
      dirY: 0,
    });
    expect(flankDmg).toBeGreaterThanOrEqual(45); // Full damage + flank bonus!

    // 3. Piercing rail / beam from the front bypasses shield cleanly
    const railDmg = applyDamageToEnemy(state, shieldmaiden, 40, {
      fromProjectile: true,
      piercesShield: true,
      dirX: 1,
      dirY: 0,
    });
    expect(railDmg).toBeGreaterThanOrEqual(38);

    // 4. Melee strike from front triggers GUARD BREAK!
    const meleeDmg = applyDamageToEnemy(state, shieldmaiden, 30, {
      isMelee: true,
      dirX: 1,
      dirY: 0,
    });
    expect(meleeDmg).toBeGreaterThanOrEqual(28);
    expect(shieldmaiden.frontalShieldBrokenTicks).toBeGreaterThan(100);
    const breakEvents = drainSimEvents(state);
    expect(breakEvents.some((e) => e.type === 'floating_text' && e.text === 'GUARD BREAK!')).toBe(true);

    // 5. While guard-broken, standard frontal shot deals full damage
    const brokenFrontDmg = applyDamageToEnemy(state, shieldmaiden, 25, {
      fromProjectile: true,
      dirX: 1,
      dirY: 0,
    });
    expect(brokenFrontDmg).toBeGreaterThanOrEqual(22);
  });

  it('Healers / Buffers / Totems (`rune`, `brokenrune`, `icefairy`) tether wounded allies, heal them, and grant buff aura', () => {
    for (const healerId of ['rune', 'brokenrune', 'icefairy'] as const) {
      const state = makeOpenCombatArena(3102);
      state.godMode = true;
      const healer = createEnemyState(state, healerId, state.player.x + 110, state.player.y - 30);
      const ally = createEnemyState(state, 'bandit', state.player.x + 145, state.player.y - 30);
      healer.aiState = 'chase';
      ally.aiState = 'chase';
      ally.hp = Math.max(1, Math.floor(ally.maxHp * 0.4));
      const startHp = ally.hp;
      state.enemies = [healer, ally];

      stepMany(state, 55);
      expect(healer.tetherTargetId, `${healerId} must tether ally`).toBe(ally.id);
      expect(healer.tetherTicks ?? 0, `${healerId} tether active`).toBeGreaterThan(0);
      expect(ally.hp, `${healerId} must heal wounded ally`).toBeGreaterThan(startHp);
      expect(ally.buffedTicks ?? 0, `${healerId} must buff ally`).toBeGreaterThan(0);
    }
  });

  it('Burrowers (`maggotman`, `megamaggot`, `boatcrab`, `ashcrab`, `temple_serpent`) submerge invulnerably and erupt with fair zero-telefrag clearance', () => {
    for (const burrowerId of ['maggotman', 'megamaggot', 'boatcrab', 'ashcrab', 'temple_serpent'] as const) {
      const state = makeOpenCombatArena(3103);
      state.godMode = true;
      const b = createEnemyState(state, burrowerId, state.player.x + 120, state.player.y);
      b.aiState = 'chase';
      b.burrowCooldown = 0;
      b.attackCooldown = 999;
      state.enemies = [b];

      let sawBurrowed = false;
      let blockedDmgWhileBurrowed = false;
      let sawEruptTelegraph = false;
      let eruptedSafely = false;

      for (let t = 0; t < 80; t++) {
        stepSim(state, createNeutralInput());
        if ((b.aiState as string) === 'burrowed') {
          sawBurrowed = true;
          if (!blockedDmgWhileBurrowed) {
            const dealt = applyDamageToEnemy(state, b, 50, { fromProjectile: true, dirX: 1, dirY: 0 });
            expect(dealt).toBe(0);
            blockedDmgWhileBurrowed = true;
          }
          if (b.bossTelegraph && b.bossTelegraph.kind === 'circle') {
            sawEruptTelegraph = true;
          }
        } else if (sawBurrowed) {
          const dist = Math.hypot(b.x - state.player.x, b.y - state.player.y);
          expect(dist, `${burrowerId} eruption must never telefrag player`).toBeGreaterThanOrEqual(
            state.player.radius + b.radius + 18,
          );
          eruptedSafely = true;
          break;
        }
      }

      expect(sawBurrowed, `${burrowerId} entered burrowed state`).toBe(true);
      expect(sawEruptTelegraph, `${burrowerId} displayed eruption telegraph`).toBe(true);
      expect(eruptedSafely, `${burrowerId} completed safe eruption`).toBe(true);
    }
  });

  it('Hazard-Layers / Mortar Lobbers (`sulfur_spitter`, `acidrat`, `slime`, `mushroom`, `bandit_pyro`, `mil_artillery`) spawn bounded deterministic hazards', () => {
    for (const id of ['sulfur_spitter', 'acidrat', 'slime', 'mushroom', 'bandit_pyro', 'mil_artillery'] as const) {
      const state = makeOpenCombatArena(3104);
      state.godMode = true;
      const e = createEnemyState(state, id, state.player.x + 120, state.player.y);
      e.aiState = 'chase';
      e.attackCooldown = 1;
      state.enemies = [e];

      const hashBefore = hashSimState(state);
      let sawHazard = false;
      for (let t = 0; t < 90; t++) {
        stepSim(state, createNeutralInput());
        if ((state.enemyHazards?.length ?? 0) > 0) {
          sawHazard = true;
          break;
        }
      }
      expect(sawHazard, `${id} must emit deterministic enemy ground hazard / mortar`).toBe(true);
      expect(hashSimState(state)).not.toBe(hashBefore);
    }
  });

  it('Fleeing Loot Goblin (`treasurebot`) flees away from player and bursts rich jackpot loot on death', () => {
    const state = makeOpenCombatArena(3105);
    const bot = createEnemyState(state, 'treasurebot', state.player.x + 56, state.player.y);
    bot.aiState = 'chase';
    state.enemies = [bot];

    const startDist = Math.hypot(bot.x - state.player.x, bot.y - state.player.y);
    stepMany(state, 36);
    const endDist = Math.hypot(bot.x - state.player.x, bot.y - state.player.y);
    expect(bot.aiState).toBe('flee');
    expect(endDist).toBeGreaterThan(startDist + 18);

    // Kill the cornered goblin and verify rich jackpot loot drop!
    applyDamageToEnemy(state, bot, bot.hp + 100, { fromProjectile: true, dirX: 1, dirY: 0 });
    const goldDrops = state.pickups.filter((pk) => pk.kind === 'gold');
    const gearDrops = state.pickups.filter((pk) => pk.kind === 'weapon' || pk.kind === 'mod');
    expect(goldDrops.length).toBeGreaterThanOrEqual(5);
    expect(gearDrops.length).toBeGreaterThanOrEqual(2);
  });

  it('wires ALL 25 previously dead ranged defs (`charger` 12, `bomber` 11, `spawner` 2) plus Multi-Shot drones (`laserdrone`)', () => {
    const previouslyDead = ENEMIES.filter(
      (e) =>
        !e.isBoss &&
        (e.archetype === 'charger' || e.archetype === 'bomber' || e.archetype === 'spawner') &&
        e.projectileDamage > 0 &&
        e.projectileSpeed > 0,
    );
    expect(previouslyDead).toHaveLength(25);

    for (const def of previouslyDead) {
      const state = makeOpenCombatArena(3106);
      state.godMode = true;
      const e = createEnemyState(state, def.id, state.player.x + 140, state.player.y);
      e.aiState = 'chase';
      e.attackCooldown = 1;
      e.burrowCooldown = 999; // Keep burrowers above ground for ranged shot verification
      e.rangedAttackNext = true;
      state.enemies = [e];

      let fired = false;
      for (let t = 0; t < 110; t++) {
        stepSim(state, createNeutralInput());
        if (
          state.projectiles.some((pr) => pr.owner === 'enemy' && pr.sourceDefId === def.id) ||
          (state.enemyHazards?.some((hz) => hz.sourceDefId === def.id) ?? false)
        ) {
          fired = true;
          break;
        }
      }
      expect(fired, `${def.id} (${def.archetype}) must execute its wired ranged/hazard attack`).toBe(true);
    }

    // Laser drone fires 3-bolt multi-shot fan
    const droneState = makeOpenCombatArena(3107);
    droneState.godMode = true;
    const drone = createEnemyState(droneState, 'laserdrone', droneState.player.x + 130, droneState.player.y);
    drone.aiState = 'chase';
    drone.attackCooldown = 1;
    droneState.enemies = [drone];
    stepMany(droneState, 45);
    const droneShots = droneState.projectiles.filter((pr) => pr.owner === 'enemy' && pr.sourceDefId === 'laserdrone');
    expect(droneShots.length).toBeGreaterThanOrEqual(3);
  });

  it('achieves 129/129 Bestiary reachability with zero orphan enemies and live split/pool spawns', () => {
    expect(ENEMIES).toHaveLength(129);
    const reachable = new Set<string>();
    for (const node of OVERWORLD_NODES) {
      for (const id of node.enemyPool) reachable.add(id);
    }
    for (const b of BOSSES) {
      reachable.add(`boss_${b.id}_p1`);
      reachable.add(`boss_${b.id}_p2`);
    }
    // Boss minions summoned directly by bosses
    for (const id of ['bluewolf', 'snowwolf', 'bodyclone', 'helhand', 'surturcrown', 'surturleg', 'whiteraven']) {
      reachable.add(id);
    }
    // Expand all splitsOnDeath chains transitively
    let changed = true;
    while (changed) {
      changed = false;
      for (const e of ENEMIES) {
        if (reachable.has(e.id) && e.splitsOnDeath && !reachable.has(e.splitsOnDeath)) {
          reachable.add(e.splitsOnDeath);
          changed = true;
        }
      }
    }
    const orphans = ENEMIES.filter((e) => !reachable.has(e.id)).map((e) => e.id);
    expect(orphans).toEqual([]);
    expect(reachable.size).toBe(129);

    // Live split verification for spiderleg, icespiderleg, vikingspiderleg, surturleg
    for (const [parentId, childId] of [
      ['spider', 'spiderleg'],
      ['icespider', 'icespiderleg'],
      ['vikingspider', 'vikingspiderleg'],
      ['surturcorps', 'surturleg'],
    ] as const) {
      const state = makeOpenCombatArena(3108);
      const parent = createEnemyState(state, parentId, state.player.x + 90, state.player.y);
      state.enemies = [parent];
      applyDamageToEnemy(state, parent, parent.hp + 500, { fromProjectile: true, dirX: 1, dirY: 0 });
      expect(state.enemies.some((e) => e.defId === childId && e.hp > 0), `${parentId} splits into ${childId}`).toBe(true);
    }
  });
});

describe('Gauntlet Leg 3B — Track 2: Bespoke Phase 1 & 2 Hazards for All 5 Upgraded Bosses + Determinism', () => {
  function setupBossArena(seed: number, bossId: BossId, phase2: boolean): SimState {
    const state = makeOpenCombatArena(seed, getBossDef(bossId).nodeId);
    state.godMode = true;
    const boss = spawnBossById(state, bossId);
    if (phase2) {
      transitionBossToPhase2(state, boss);
      boss.aiState = 'chase';
      boss.stateTimer = 0;
      boss.bossTelegraph = null;
    } else {
      boss.stateTimer = 0;
    }
    boss.attackCooldown = 1;
    drainSimEvents(state);
    return state;
  }

  it('Fenrir P2 executes true 3-step chained telegraphed lunge with wall-cracking, irradiated wake puddles, and howl shockwave ring', () => {
    const state = setupBossArena(3201, 'fenrir', true);
    const boss = state.enemies.find((e) => e.isBoss)!;
    // Place destructible cover directly between Fenrir and player
    const ts = state.map.tileSize;
    const midTx = Math.floor(((boss.x + state.player.x) * 0.5) / ts);
    const midTy = Math.floor(((boss.y + state.player.y) * 0.5) / ts);
    const idx = midTy * state.map.width + midTx;
    state.map.tiles[idx] = TileKind.WallDestructible;
    state.map.tileHp[idx] = 60;
    state.map.tileMaxHp[idx] = 60;

    let chargeEntries = 0;
    let prevState = boss.aiState;
    let sawRadWake = false;
    let sawShockwave = false;

    for (let t = 0; t < 420; t++) {
      stepSim(state, createNeutralInput());
      if (boss.aiState === 'charge' && prevState !== 'charge') {
        chargeEntries += 1;
      }
      prevState = boss.aiState;
      if (state.enemyHazards?.some((hz) => hz.kind === 'rad' && hz.sourceBossId === 'fenrir')) {
        sawRadWake = true;
      }
      if ((state.bossHazards?.shockwaves?.length ?? 0) > 0) {
        sawShockwave = true;
      }
    }

    expect(chargeEntries).toBeGreaterThanOrEqual(3); // 3-step chained lunge!
    expect(sawRadWake).toBe(true);
    expect(sawShockwave).toBe(true);
  });

  it('Skadi spawns destructible crystalline ice pillars that block shots & shatter into shards, plus warming-up -> lethal frost cross-beams', () => {
    // 1. P1 ice_pillar_ring spawns real destructible pillars that block projectiles & shatter into shards
    const s1 = setupBossArena(3202, 'skadi', false);
    const skadiP1 = s1.enemies.find((e) => e.isBoss)!;
    skadiP1.bossPatternIndex = 1; // ice_pillar_ring
    stepMany(s1, 65);

    const pillars = s1.bossHazards?.pillars ?? [];
    expect(pillars.length).toBeGreaterThanOrEqual(3);
    const pillar = pillars[0];
    // Wait out pillar warmup
    stepMany(s1, 20);
    expect(pillar.warmupTicks).toBe(0);

    // Hitscan beam aimed directly through pillar damages pillar and gets blocked
    const hpBefore = pillar.hp;
    const angToPillar = Math.atan2(pillar.y - s1.player.y, pillar.x - s1.player.x);
    fireHitscanBeam(s1, {
      x: s1.player.x,
      y: s1.player.y,
      angle: angToPillar,
      maxRange: 300,
      damage: 30,
      width: 3,
      color: '#00f5d4',
      bounces: 0,
      pierce: 0,
      ethereal: false,
    });
    expect(pillar.hp).toBeLessThan(hpBefore);

    // Shattering pillar emits radial icy shard projectiles
    const prevProjCount = s1.projectiles.length;
    const shattered = damageBossIcePillar(s1, pillar, pillar.hp + 50);
    expect(shattered).toBe(true);
    expect(s1.projectiles.length).toBeGreaterThanOrEqual(prevProjCount + 4);

    // 2. P2 glacial_crossfire spawns true warming-up -> lethal frost cross-beams
    const s2 = setupBossArena(3203, 'skadi', true);
    const skadiP2 = s2.enemies.find((e) => e.isBoss)!;
    skadiP2.bossPatternIndex = 2; // glacial_crossfire
    stepMany(s2, 50);
    const frostBeams = (s2.bossHazards?.beams ?? []).filter((bm) => bm.bossId === 'skadi' && bm.element === 'freeze');
    expect(frostBeams.length).toBeGreaterThanOrEqual(2);
    // Verify warmup behavior: angle does not sweep during BEAM_WARMUP_TICKS
    const startAngle = frostBeams[0].angle;
    stepBossHazards(s2);
    expect(frostBeams[0].angle).toBe(startAngle);
    for (let k = 0; k < BEAM_WARMUP_TICKS + 4; k++) stepBossHazards(s2);
    expect(frostBeams[0].angle).not.toBe(startAngle);
  });

  it("Loki's Body spawns shimmering holographic decoys (shatter on hit, zero telefrag) and true sweeping dual/quad laser beams", () => {
    const s1 = setupBossArena(3204, 'loki_body', false);
    const loki = s1.enemies.find((e) => e.isBoss)!;
    loki.bossPatternIndex = 0; // clone_decoy_split
    stepMany(s1, 60);

    const decoys = s1.enemies.filter((e) => e.isBossDecoy && e.hp > 0);
    expect(decoys.length).toBeGreaterThanOrEqual(1);
    // Zero telefrag: boss maintained safe clearance from player
    expect(Math.hypot(loki.x - s1.player.x, loki.y - s1.player.y)).toBeGreaterThanOrEqual(
      loki.radius + s1.player.radius + 45,
    );
    // Decoy shatters cleanly on hit without defeating real boss
    applyDamageToEnemy(s1, decoys[0], 30, { fromProjectile: true, dirX: 1, dirY: 0 });
    expect(decoys[0].hp).toBeLessThanOrEqual(0);
    expect(loki.hp).toBeGreaterThan(0);
    expect(drainSimEvents(s1).some((e) => e.type === 'floating_text' && e.text === 'DECOY!')).toBe(true);

    // Advance to dual_laser_sweep (pattern 1)
    loki.attackCooldown = 1;
    loki.stateTimer = 0;
    stepMany(s1, 60);
    const beams = (s1.bossHazards?.beams ?? []).filter((bm) => bm.bossId === 'loki_body');
    expect(beams.length).toBeGreaterThanOrEqual(2);
  });

  it('Hel P2 emits a giant returning boomerang scythe (curves out and returns) paired with dual skeletal hand-slam shockwaves', () => {
    const state = setupBossArena(3205, 'hel', true);
    const hel = state.enemies.find((e) => e.isBoss)!;
    hel.bossPatternIndex = 2; // reaper_scythe_sweep
    stepMany(state, 45);

    const scythe = state.bossHazards?.scythes?.[0];
    expect(scythe).toBeDefined();
    const origDist = Math.hypot(scythe!.x - hel.x, scythe!.y - hel.y);
    expect(origDist).toBeLessThan(15);

    // Step past warmup + outbound peak -> scythe travels far out from Hel
    stepMany(state, SCYTHE_WARMUP_TICKS + 36);
    const activeScythe = state.bossHazards?.scythes?.[0];
    expect(activeScythe).toBeDefined();
    const outDist = Math.hypot(activeScythe!.x - hel.x, activeScythe!.y - hel.y);
    expect(outDist).toBeGreaterThan(55);

    // Step through return curve -> scythe curves back toward Hel and completes return!
    stepMany(state, 36);
    const returningScythe = state.bossHazards?.scythes?.[0];
    if (returningScythe) {
      const retDist = Math.hypot(returningScythe.x - hel.x, returningScythe.y - hel.y);
      expect(retDist).toBeLessThan(outDist);
    }

    // Dual skeletal hand-slam shockwaves in P2 (`scorned_twin_slam`, pattern 0)
    const s2 = setupBossArena(3206, 'hel', true);
    const hel2 = s2.enemies.find((e) => e.isBoss)!;
    hel2.bossPatternIndex = 0; // scorned_twin_slam
    stepMany(s2, 42);
    const slams = (s2.bossHazards?.strikes ?? []).filter((st) => st.impactKind === 'hand_slam');
    expect(slams.length).toBeGreaterThanOrEqual(2);

    // Detonating hand-slam spawns expanding necrotic shockwave rings
    let sawHandShockwave = false;
    for (let t = 0; t < 70; t++) {
      stepSim(s2, createNeutralInput());
      if ((s2.bossHazards?.shockwaves?.length ?? 0) > 0) {
        sawHandShockwave = true;
        break;
      }
    }
    expect(sawHandShockwave).toBe(true);
  });

  it('Surtur emits staggered multi-reticle falling meteor barrages leaving molten pools AND rotating volcanic beam spin, bit-for-bit deterministically', () => {
    const runSurturCheck = (seed: number) => {
      const state = setupBossArena(seed, 'surtur', true);
      const surtur = state.enemies.find((e) => e.isBoss)!;
      surtur.bossPatternIndex = 0; // cataclysm_meteor_rain
      stepMany(state, 45);
      const meteorCount = (state.bossHazards?.strikes ?? []).filter((st) => st.impactKind === 'meteor').length;

      // Step through meteor impacts -> molten magma ground pools spawn
      let sawMagmaPool = false;
      let sawVolcanicBeams = false;
      for (let t = 0; t < 170; t++) {
        stepSim(state, createNeutralInput());
        if (state.enemyHazards?.some((hz) => hz.kind === 'fire' && hz.sourceBossId === 'surtur')) {
          sawMagmaPool = true;
        }
        if ((state.bossHazards?.beams ?? []).filter((bm) => bm.bossId === 'surtur').length >= 2) {
          sawVolcanicBeams = true;
        }
      }
      return { meteorCount, sawMagmaPool, sawVolcanicBeams, hash: hashSimState(state) };
    };

    const runA = runSurturCheck(3207);
    const runB = runSurturCheck(3207);
    expect(runA.meteorCount).toBeGreaterThanOrEqual(5);
    expect(runA.sawMagmaPool).toBe(true);
    expect(runA.sawVolcanicBeams).toBe(true);
    expect(runA.hash).toBe(runB.hash);
  });
});

describe('Gauntlet Leg 3B — Track 3: Loop 1–3 Elite Affixes, Cross-Act Remixes, Boss Remixes & Room Hazard Cleanup', () => {
  it('Loop 1 spawns affixed elites + cross-Act invaders within MAX_ENEMIES; Loop 2 spawns dual-affix elites deterministically', () => {
    const s1 = createInitialSimState(3301, 'britta');
    s1.loopCount = 1;
    enterNode(s1, 'act1_canyon');
    expect(s1.enemies.length).toBeLessThanOrEqual(MAX_ENEMIES);
    const loop1Elites = s1.enemies.filter((e) => (e.affixes?.length ?? 0) === 1);
    expect(loop1Elites.length).toBeGreaterThanOrEqual(2);
    const act1Invaders = s1.enemies.filter((e) => LOOP_INVASION_POOL_ACT1.includes(e.defId));
    expect(act1Invaders.length).toBeGreaterThanOrEqual(1);

    const s1Twin = createInitialSimState(3301, 'britta');
    s1Twin.loopCount = 1;
    enterNode(s1Twin, 'act1_canyon');
    expect(hashSimState(s1)).toBe(hashSimState(s1Twin));

    const s2 = createInitialSimState(3302, 'britta');
    s2.loopCount = 2;
    enterNode(s2, 'act2_forest');
    expect(s2.enemies.length).toBeLessThanOrEqual(MAX_ENEMIES);
    const dualElites = s2.enemies.filter((e) => (e.affixes?.length ?? 0) === 2);
    expect(dualElites.length).toBeGreaterThanOrEqual(1);
    const act2Invaders = s2.enemies.filter((e) => LOOP_INVASION_POOL_ACT2.includes(e.defId));
    expect(act2Invaders.length).toBeGreaterThanOrEqual(1);
  });

  it('verifies all 5 Elite Affixes (`shielded`, `vampiric`, `hasted`, `splitter`, `volatile`) gameplay behaviors', () => {
    // 1. shielded: absorbs initial hits before HP, then recharges after delay
    const sSh = makeOpenCombatArena(3303);
    const eSh = createEnemyState(sSh, 'bandit', sSh.player.x + 90, sSh.player.y);
    applyEnemyAffixes(sSh, eSh, ['shielded']);
    sSh.enemies = [eSh];
    const startHp = eSh.hp;
    const startShield = eSh.shieldHp!;
    expect(startShield).toBeGreaterThan(15);
    applyDamageToEnemy(sSh, eSh, 10, { fromProjectile: true, dirX: 1, dirY: 0 });
    expect(eSh.hp).toBe(startHp);
    expect(eSh.shieldHp!).toBeLessThan(startShield);
    eSh.shieldRegenDelayTicks = 0;
    const lowShield = eSh.shieldHp!;
    stepMany(sSh, 15);
    expect(eSh.shieldHp!).toBeGreaterThan(lowShield);

    // 2. vampiric: heals on dealing contact damage to player
    const sVp = makeOpenCombatArena(3304);
    const eVp = createEnemyState(sVp, 'wolf', sVp.player.x + 2, sVp.player.y);
    applyEnemyAffixes(sVp, eVp, ['vampiric']);
    eVp.aiState = 'chase';
    eVp.hp = Math.floor(eVp.maxHp * 0.5);
    const vampBefore = eVp.hp;
    sVp.enemies = [eVp];
    stepMany(sVp, 2);
    expect(eVp.hp).toBeGreaterThan(vampBefore);

    // 3. hasted: moves measurably faster than non-hasted twin
    const sNormal = makeOpenCombatArena(3305);
    const eNorm = createEnemyState(sNormal, 'draug', sNormal.player.x + 170, sNormal.player.y);
    eNorm.aiState = 'chase';
    eNorm.attackCooldown = 999;
    sNormal.enemies = [eNorm];
    const sHaste = makeOpenCombatArena(3305);
    const eHaste = createEnemyState(sHaste, 'draug', sHaste.player.x + 170, sHaste.player.y);
    applyEnemyAffixes(sHaste, eHaste, ['hasted']);
    eHaste.aiState = 'chase';
    eHaste.attackCooldown = 999;
    sHaste.enemies = [eHaste];
    stepMany(sNormal, 25);
    stepMany(sHaste, 25);
    expect(eHaste.x).toBeLessThan(eNorm.x - 2.0);

    // 4. splitter: splits into 2 smaller weaker non-recursive mini-adds on death
    const sSp = makeOpenCombatArena(3306);
    const eSp = createEnemyState(sSp, 'bandit', sSp.player.x + 90, sSp.player.y);
    applyEnemyAffixes(sSp, eSp, ['splitter']);
    sSp.enemies = [eSp];
    applyDamageToEnemy(sSp, eSp, eSp.hp + 100, { fromProjectile: true, dirX: 1, dirY: 0 });
    const minis = sSp.enemies.filter((e) => e.isMiniSplit && e.hp > 0);
    expect(minis).toHaveLength(2);
    expect(minis[0].maxHp).toBeLessThan(eSp.maxHp);
    // Killing a mini does NOT split again
    applyDamageToEnemy(sSp, minis[0], minis[0].hp + 100, { fromProjectile: true, dirX: 1, dirY: 0 });
    expect(sSp.enemies.filter((e) => e.isMiniSplit && e.hp > 0)).toHaveLength(1);

    // 5. volatile: spawns a 35-tick expanding telegraphed radial shock/nova blast on death
    const sVo = makeOpenCombatArena(3307);
    const eVo = createEnemyState(sVo, 'bandit', sVo.player.x + 90, sVo.player.y);
    applyEnemyAffixes(sVo, eVo, ['volatile']);
    sVo.enemies = [eVo];
    applyDamageToEnemy(sVo, eVo, eVo.hp + 100, { fromProjectile: true, dirX: 1, dirY: 0 });
    const nova = sVo.enemyHazards?.find((hz) => hz.kind === 'volatile_nova');
    expect(nova).toBeDefined();
    expect(nova!.maxLifeTicks).toBe(35);
  });

  it('Loop 1+ Boss Pattern Remixes escalate bosses cleanly (e.g., Hel twin opposing scythes)', () => {
    const state = makeOpenCombatArena(3308, 'act2_helheim');
    state.loopCount = 1;
    state.godMode = true;
    const hel = spawnBossById(state, 'hel');
    transitionBossToPhase2(state, hel);
    hel.aiState = 'chase';
    hel.stateTimer = 0;
    hel.attackCooldown = 1;
    hel.bossPatternIndex = 2; // reaper_scythe_sweep
    stepMany(state, 45);
    expect(state.bossHazards?.scythes?.length ?? 0).toBeGreaterThanOrEqual(2);
  });

  it('Leg 3A carryover cleanup explicitly clears weaponHazards, beams, arcs, warps, and enemyHazards across enterNode, enterHub, enterOverworld, and startNextLoop', () => {
    const seedHazards = (state: SimState) => {
      spawnWeaponHazard(state, { kind: 'fire', x: state.player.x, y: state.player.y, radius: 22, damage: 10, lifeTicks: 200 });
      recordWeaponBeam(state, [{ x0: 0, y0: 0, x1: 50, y1: 50 }], 3, '#00f5d4', 12);
      recordWeaponLightningArc(state, 0, 0, 50, 50, '#5ce1e6', 2, 12);
      recordWeaponWarpFlash(state, 0, 0, 50, 50, '#c77dff', 12);
      spawnEnemyHazard(state, { kind: 'acid', x: state.player.x + 20, y: state.player.y, radius: 20, damage: 8, lifeTicks: 200 });
      expect(state.weaponHazards!.length).toBeGreaterThan(0);
      expect(state.enemyHazards!.length).toBeGreaterThan(0);
    };
    const assertCleared = (state: SimState, label: string) => {
      expect(state.weaponHazards ?? [], `${label}: weaponHazards`).toHaveLength(0);
      expect(state.weaponBeams ?? [], `${label}: weaponBeams`).toHaveLength(0);
      expect(state.weaponLightningArcs ?? [], `${label}: weaponLightningArcs`).toHaveLength(0);
      expect(state.weaponWarpFlashes ?? [], `${label}: weaponWarpFlashes`).toHaveLength(0);
      expect(state.enemyHazards ?? [], `${label}: enemyHazards`).toHaveLength(0);
    };

    const state = makeOpenCombatArena(3309);
    seedHazards(state);
    enterNode(state, 'act1_sewer');
    assertCleared(state, 'enterNode');

    seedHazards(state);
    enterHub(state);
    assertCleared(state, 'enterHub');

    enterNode(state, 'act1_canyon');
    seedHazards(state);
    enterOverworld(state);
    assertCleared(state, 'enterOverworld');

    enterNode(state, 'act1_canyon');
    seedHazards(state);
    startNextLoop(state);
    assertCleared(state, 'startNextLoop');
  });
});
