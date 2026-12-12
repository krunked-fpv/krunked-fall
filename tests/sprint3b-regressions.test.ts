// ============================================================================
// KRUNKEDFALL — Playtest Swarm Sprint 3B Seed-Locked Regression Suite
// ============================================================================
// Locks every Sprint 3B two-phase boss & anti-cheese fix to deterministic seeds:
//   1. stepProjectiles array-aliasing & same-tick Victory->Gameover race
//   2. Krunked P1->P2 throne teleport & P2 / Loki's Body telegraphed blinks
//   3. Krunked molten flame lane & sweeping beam activation warmup telegraphs
//   4. Trulls Whirlpool phase_shift velocity slingshot guard
//   5. Boss melee-reflection & Leifi Horn Shield burst diminishing returns
//   6. Skadi blizzard_drift telegraphed AoE & boss perimeter/pillar anti-cheese
//   7. Bit-identical determinism across all 6 two-phase bosses

import { describe, expect, it } from 'vitest';
import {
  TILE_SIZE,
  type BossId,
  type EnemyState,
  type ProjectileState,
  type SimState,
} from '../src/contracts/index.js';
import { BOSSES, getBossDef } from '../src/data/index.js';
import {
  BEAM_WARMUP_TICKS,
  BOSS_REFLECT_WINDOW_HP_CAP_RATIO,
  FLAME_LANE_WARMUP_TICKS,
  applyDamageToEnemy,
  applyDamageToPlayer,
  attachModToWeapon,
  createEnemyState,
  createInitialSimState,
  createNeutralInput,
  drainSimEvents,
  enterNode,
  equipWeaponByUniqueId,
  hashSimState,
  setPlayerOutcast,
  startNextLoop,
  stepSim,
  transitionBossToPhase2,
  verifyMapConnectivity,
} from '../src/sim/index.js';

function skipPortIn(state: SimState): void {
  for (let i = 0; i < 90 && state.roomTransition; i++) {
    stepSim(state, createNeutralInput());
  }
  drainSimEvents(state);
}

function makeTestProjectile(overrides: Partial<ProjectileState>): ProjectileState {
  return {
    id: 90000,
    owner: 'player',
    weaponUniqueId: 1015,
    x: 0,
    y: 0,
    prevX: 0,
    prevY: 0,
    vx: 10,
    vy: 0,
    radius: 6,
    damage: 50,
    damageType: 0,
    speed: 10,
    lifeTicks: 30,
    maxLifeTicks: 30,
    scale: 1,
    bouncesLeft: 0,
    pierceLeft: 0,
    heatseekingRate: 0,
    isMelee: false,
    burnTier: 0,
    freezeTier: 0,
    acidTier: 0,
    explosiveTier: 0,
    radioactiveTier: 0,
    lightningTier: 0,
    lifestealChance: 0,
    chainJump: false,
    ethereal: false,
    teleportOwner: false,
    goldDropBonus: false,
    ragnarokNova: false,
    color: '#ffbe0b',
    spriteKey: 'proj_bullet',
    ...overrides,
  };
}

describe('Playtest Swarm Sprint 3B — All 6 Two-Phase Bosses & Anti-Cheese Regressions', () => {
  it('[Seed 9001] prevents stepProjectiles aliasing race, zombie killer bullet, and same-tick Victory->Gameover flip in both projectile orders', () => {
    for (const enemyFirst of [false, true]) {
      const s = createInitialSimState(9001, 'britta');
      enterNode(s, 'act3_shrine');
      skipPortIn(s);

      const boss = s.enemies.find((e) => e.isBoss)!;
      boss.bossPhase = 2;
      boss.defId = 'boss_krunked_p2';
      boss.hp = 1;
      s.player.hp = 10;
      s.player.iframes = 0;
      s.freezeStorm.active = true;
      s.freezeStorm.intensity = 0.8;

      const playerKiller = makeTestProjectile({
        id: 99001,
        owner: 'player',
        x: boss.x - 10,
        y: boss.y,
        prevX: boss.x - 10,
        prevY: boss.y,
        vx: 15,
        vy: 0,
        speed: 15,
        damage: 50,
      });
      const enemyFatal = makeTestProjectile({
        id: 99002,
        owner: 'enemy',
        sourceBossId: 'krunked',
        sourceDefId: 'boss_krunked_p2',
        x: s.player.x - 4,
        y: s.player.y,
        prevX: s.player.x - 4,
        prevY: s.player.y,
        vx: 6,
        vy: 0,
        speed: 6,
        damage: 25,
        damageType: 2,
        color: '#ff2a85',
        spriteKey: 'proj_enemy',
      });

      s.projectiles.length = 0;
      if (enemyFirst) {
        s.projectiles.push(enemyFatal, playerKiller);
      } else {
        s.projectiles.push(playerKiller, enemyFatal);
      }

      drainSimEvents(s);
      stepSim(s, createNeutralInput());

      expect(s.screenMode).toBe('victory');
      expect(s.runStats.bossesDefeated).toContain('krunked');
      expect(s.projectiles.length).toBe(0);
      expect(s.projectiles.some((pr) => pr.id === 99001)).toBe(false);
      expect(s.freezeStorm.active).toBe(false);
      expect(s.freezeStorm.crystals.length).toBe(0);
      expect(s.hitstopTicks).toBe(0);

      // Verify clean Loop 1 handoff after Victory
      startNextLoop(s);
      expect(s.loopCount).toBe(1);
      expect(s.screenMode).toBe('combat');
      expect(s.activeBossId).toBeNull();
      expect(s.hitstopTicks).toBe(0);
      expect(s.projectiles.length).toBe(0);
      expect(verifyMapConnectivity(s.map)).toBe(true);
    }
  });

  it('[Seed 9040] blocks lava and environmental player damage once Krunked defeat transitions screenMode to victory', () => {
    const s = createInitialSimState(9040, 'britta');
    enterNode(s, 'act3_shrine');
    skipPortIn(s);

    // Align to a lava-check tick (tick % 24 === 0)
    while ((s.tick + 1) % 24 !== 0) {
      stepSim(s, createNeutralInput());
    }

    const boss = s.enemies.find((e) => e.isBoss)!;
    boss.bossPhase = 2;
    boss.defId = 'boss_krunked_p2';
    boss.hp = 1;
    // Place player on Krunked arena lava moat (tile 3, 10) with high XP threshold so level-up cannot mask damage
    s.player.x = 3.5 * TILE_SIZE;
    s.player.y = 10.5 * TILE_SIZE;
    s.player.xpToNext = 999999;
    s.player.hp = 5;
    s.player.iframes = 0;

    s.projectiles.push(
      makeTestProjectile({
        id: 99100,
        owner: 'player',
        x: boss.x - 5,
        y: boss.y,
        prevX: boss.x - 5,
        prevY: boss.y,
        vx: 10,
        vy: 0,
        damage: 50,
      }),
    );

    stepSim(s, createNeutralInput());
    expect(s.screenMode).toBe('victory');
    expect(s.player.hp).toBe(5);

    // Direct damage calls while outside 'combat' (e.g., victory/overworld) are strictly rejected
    expect(applyDamageToPlayer(s, 999, s.player.x, s.player.y, 'burn')).toBe(false);
    expect(s.screenMode).toBe('victory');
    expect(s.player.hp).toBe(5);
  });

  it('[Seed 31502] prevents Krunked P1->P2 throne telefrag and telegraphs every Krunked P2 & Loki Body P2 blink', () => {
    // 1. Krunked P1 -> P2 throne reposition must NEVER telefrag a player standing on the throne center
    const ks = createInitialSimState(31502, 'britta');
    enterNode(ks, 'act3_shrine');
    skipPortIn(ks);
    const kBoss = ks.enemies.find((e) => e.isBoss)!;
    const midX = ks.map.width * TILE_SIZE * 0.5;
    const throneY = Math.max(TILE_SIZE * 6, ks.map.height * TILE_SIZE * 0.34);
    ks.player.x = midX;
    ks.player.y = throneY;
    kBoss.x = midX + 110;
    kBoss.y = throneY + 110;

    transitionBossToPhase2(ks, kBoss);
    const p2Dist = Math.hypot(kBoss.x - ks.player.x, kBoss.y - ks.player.y);
    expect(p2Dist).toBeGreaterThanOrEqual(kBoss.radius + ks.player.radius + 70);

    // 2. Krunked P2 blink patterns must lock destination telegraphs and maintain anti-telefrag clearance
    ks.godMode = true;
    let krunkedBlinks = 0;
    let prevX = kBoss.x;
    let prevY = kBoss.y;
    let prevTg = kBoss.bossTelegraph ? { ...kBoss.bossTelegraph } : null;
    for (let t = 0; t < 420; t++) {
      stepSim(ks, createNeutralInput());
      const jump = Math.hypot(kBoss.x - prevX, kBoss.y - prevY);
      if (jump > 36) {
        krunkedBlinks += 1;
        const pDist = Math.hypot(ks.player.x - kBoss.x, ks.player.y - kBoss.y);
        expect(pDist).toBeGreaterThanOrEqual(kBoss.radius + ks.player.radius + 48);
        expect(prevTg).not.toBeNull();
        expect(Math.hypot(prevTg!.targetX - kBoss.x, prevTg!.targetY - kBoss.y)).toBeLessThan(40);
      }
      prevX = kBoss.x;
      prevY = kBoss.y;
      prevTg = kBoss.bossTelegraph ? { ...kBoss.bossTelegraph } : null;
    }
    expect(krunkedBlinks).toBeGreaterThanOrEqual(2);

    // 3. Loki's Body P2 bifrost_blink_barrage must telegraph its circle destination and never telefrag
    const ls = createInitialSimState(31201, 'einar');
    enterNode(ls, 'act2_losttemple');
    skipPortIn(ls);
    ls.godMode = true;
    const lBoss = ls.enemies.find((e) => e.isBoss)!;
    transitionBossToPhase2(ls, lBoss);
    for (let t = 0; t < 65; t++) stepSim(ls, createNeutralInput());

    let lokiBlinks = 0;
    let lPrevX = lBoss.x;
    let lPrevY = lBoss.y;
    let lPrevTg = lBoss.bossTelegraph ? { ...lBoss.bossTelegraph } : null;
    for (let t = 0; t < 500; t++) {
      stepSim(ls, createNeutralInput());
      const jump = Math.hypot(lBoss.x - lPrevX, lBoss.y - lPrevY);
      if (jump > 36) {
        lokiBlinks += 1;
        const pDist = Math.hypot(ls.player.x - lBoss.x, ls.player.y - lBoss.y);
        expect(pDist).toBeGreaterThanOrEqual(lBoss.radius + ls.player.radius + 48);
        expect(lPrevTg).not.toBeNull();
        expect(lPrevTg!.kind).toBe('circle');
        expect(Math.hypot(lPrevTg!.targetX - lBoss.x, lPrevTg!.targetY - lBoss.y)).toBeLessThan(40);
      }
      lPrevX = lBoss.x;
      lPrevY = lBoss.y;
      lPrevTg = lBoss.bossTelegraph ? { ...lBoss.bossTelegraph } : null;
    }
    expect(lokiBlinks).toBeGreaterThanOrEqual(1);
  });

  it('[Seed 31510] enforces activation warmup telegraph on Krunked flame lanes and sweeping beams before dealing damage', () => {
    // Flame lane warmup check
    const s = createInitialSimState(31510, 'stellan');
    enterNode(s, 'act3_shrine');
    skipPortIn(s);
    const boss = s.enemies.find((e) => e.isBoss)!;
    boss.bossPatternIndex = 0;
    boss.attackCooldown = 1;

    let laneSpawnTick = -1;
    let firstLaneHitTick = -1;
    for (let t = 0; t < 120; t++) {
      // Remove enemy bullets so only the flame lane can damage the player
      s.projectiles = s.projectiles.filter((pr) => pr.owner === 'player');
      stepSim(s, createNeutralInput());
      const evs = drainSimEvents(s);
      if (laneSpawnTick < 0 && (s.bossHazards?.flameLanes.length ?? 0) > 0) {
        laneSpawnTick = s.tick;
        const fl = s.bossHazards!.flameLanes[0];
        s.player.x = (fl.x0 + fl.x1) * 0.5;
        s.player.y = (fl.y0 + fl.y1) * 0.5;
        s.player.iframes = 0;
      }
      if (laneSpawnTick >= 0 && evs.some((e) => e.type === 'player_hit')) {
        firstLaneHitTick = s.tick;
        break;
      }
    }
    expect(laneSpawnTick).toBeGreaterThan(0);
    expect(firstLaneHitTick).toBeGreaterThan(0);
    expect(firstLaneHitTick - laneSpawnTick).toBe(FLAME_LANE_WARMUP_TICKS);

    // Sweeping beam warmup check: angle stays locked & deals zero damage during BEAM_WARMUP_TICKS, then sweeps
    const bs = createInitialSimState(31511, 'britta');
    enterNode(bs, 'act3_shrine');
    skipPortIn(bs);
    const bBoss = bs.enemies.find((e) => e.isBoss)!;
    bBoss.bossPatternIndex = 1; // sweeping golden beam slot
    bBoss.attackCooldown = 1;

    let beamStartAngle: number | null = null;
    let warmupMoved = false;
    let sweptAfterWarmup = false;
    let beamAge = 0;
    for (let t = 0; t < 120; t++) {
      bs.projectiles = bs.projectiles.filter((pr) => pr.owner === 'player');
      stepSim(bs, createNeutralInput());
      const bm = bs.bossHazards?.beams[0];
      if (bm) {
        beamAge += 1;
        if (beamStartAngle === null) {
          beamStartAngle = bm.angle;
        } else if (beamAge <= BEAM_WARMUP_TICKS) {
          if (Math.abs(bm.angle - beamStartAngle) > 1e-6) warmupMoved = true;
        } else if (Math.abs(bm.angle - beamStartAngle) > 1e-4) {
          sweptAfterWarmup = true;
          break;
        }
      }
    }
    expect(beamStartAngle).not.toBeNull();
    expect(warmupMoved).toBe(false);
    expect(sweptAfterWarmup).toBe(true);
  });

  it('[Seed 31013] blocks Trulls Whirlpool velocity accumulation during invulnerable boss phase_shift', () => {
    const s = createInitialSimState(31013, 'trulls');
    enterNode(s, 'act1_darkcity');
    skipPortIn(s);
    const boss = s.enemies.find((e) => e.isBoss)!;
    transitionBossToPhase2(s, boss);

    // Advance past Phase 2 hitstop, then cast Whirlpool right beside the phase-shifting boss
    for (let h = 0; h < 6 && s.hitstopTicks > 0; h++) {
      stepSim(s, createNeutralInput());
    }
    stepSim(s, {
      ...createNeutralInput(),
      aimWorldX: boss.x + 28,
      aimWorldY: boss.y,
      abilityPressed: true,
    });
    expect(s.companions.some((c) => c.kind === 'whirlpool')).toBe(true);

    let maxVelDuringShift = 0;
    let exitVel = 0;
    for (let t = 0; t < 65; t++) {
      const wasShift = boss.aiState === 'phase_shift';
      stepSim(s, createNeutralInput());
      const vel = Math.hypot(boss.vx, boss.vy);
      if (boss.aiState === 'phase_shift') {
        if (vel > maxVelDuringShift) maxVelDuringShift = vel;
      } else if (wasShift) {
        exitVel = vel;
        break;
      }
    }
    expect(maxVelDuringShift).toBe(0);
    expect(exitVel).toBeLessThan(3.0);
  });

  it('[Seed 9010] caps boss melee-reflection & Horn Shield burst melts while preserving full 2x normal-enemy deflect', () => {
    // 1. Normal enemy still takes full deflected projectile damage (no mob nerf)
    const mobState = createInitialSimState(9010, 'britta');
    enterNode(mobState, 'act1_canyon');
    skipPortIn(mobState);
    const bandit = createEnemyState(mobState, 'bandit', mobState.player.x + 60, mobState.player.y);
    bandit.armor = 0;
    bandit.hp = 200;
    bandit.maxHp = 200;
    mobState.enemies = [bandit];
    const mobDmg = applyDamageToEnemy(mobState, bandit, 40, {
      isDeflected: true,
      fromProjectile: true,
      critChanceBonus: -1,
    });
    expect(mobDmg).toBe(40);

    // 2. Boss hit by a rapid 12-orb deflected volley stays bounded by the 30-tick rolling cap
    const bossState = createInitialSimState(9010, 'britta');
    enterNode(bossState, 'act2_helheim');
    skipPortIn(bossState);
    const hel = bossState.enemies.find((e) => e.isBoss)!;
    hel.bossPhase = 2;
    hel.defId = 'boss_hel_p2';
    hel.hp = 2300;
    hel.maxHp = 2300;
    let volleyTotal = 0;
    for (let i = 0; i < 12; i++) {
      volleyTotal += applyDamageToEnemy(bossState, hel, 56, {
        isDeflected: true,
        fromProjectile: true,
      });
    }
    const expectedWindowCap = Math.round(hel.maxHp * BOSS_REFLECT_WINDOW_HP_CAP_RATIO);
    // 12 reflected orbs in the same tick cannot exceed cap + small 2-dmg feedback floor per extra hit
    expect(volleyTotal).toBeGreaterThan(20);
    expect(volleyTotal).toBeLessThanOrEqual(expectedWindowCap + 24);

    // 3. Point-blank Proton Sword + double turbo reflection vs Fenrir P2 & Hel P2 must stay >= 4.0s (240 ticks)
    for (const bossId of ['fenrir', 'hel'] as BossId[]) {
      const s = createInitialSimState(9010, 'britta');
      enterNode(s, getBossDef(bossId).nodeId);
      equipWeaponByUniqueId(s, 1003, 0); // Proton Sword (reflects)
      attachModToWeapon(s, 'mod_turbo', 0, false);
      attachModToWeapon(s, 'mod_turborune', 0, false);
      skipPortIn(s);
      s.godMode = true;
      const b = s.enemies.find((e) => e.isBoss)!;
      b.hp = 1;
      let p2Start = -1;
      let p2End = -1;
      for (let t = 0; t < 1200; t++) {
        const cur = s.enemies.find((e) => e.isBoss && e.hp > 0);
        if (!cur) {
          p2End = s.tick;
          break;
        }
        if (cur.bossPhase === 2 && cur.aiState !== 'phase_shift' && p2Start < 0) {
          p2Start = s.tick;
        }
        const dx = cur.x - s.player.x;
        const dy = cur.y - s.player.y;
        const d = Math.hypot(dx, dy) || 1;
        stepSim(s, {
          ...createNeutralInput(),
          aimWorldX: cur.x,
          aimWorldY: cur.y,
          moveX: d > 50 ? dx / d : d < 38 ? -dx / d : 0,
          moveY: d > 50 ? dy / d : d < 38 ? -dy / d : 0,
          firePrimary: true,
          firePrimaryPressed: true,
        });
      }
      expect(p2Start).toBeGreaterThan(0);
      expect(p2End).toBeGreaterThan(p2Start);
      expect(p2End - p2Start).toBeGreaterThanOrEqual(240);
    }
  });

  it('[Seed 31110] triggers Skadi blizzard_drift telegraphed frost burst and prevents boss bedrock wall pinning', () => {
    const s = createInitialSimState(31110, 'stellan');
    enterNode(s, 'act1_jotunheim');
    skipPortIn(s);
    const skadi = s.enemies.find((e) => e.isBoss)!;

    // 1. Trigger Skadi's blizzard_drift (pattern index 2) and confirm telegraphed freeze AoE detonates
    skadi.bossPatternIndex = 2;
    skadi.attackCooldown = 1;
    let sawBlizzardExplosion = false;
    for (let t = 0; t < 65; t++) {
      stepSim(s, createNeutralInput());
      const evs = drainSimEvents(s);
      if (evs.some((e) => e.type === 'explosion' && e.element === 'freeze')) {
        sawBlizzardExplosion = true;
        break;
      }
    }
    expect(sawBlizzardExplosion).toBe(true);

    // 2. When pressed close to north perimeter bedrock wall with player below, Skadi pivots laterally instead of pinning
    skadi.aiState = 'chase';
    skadi.stateTimer = 0;
    skadi.attackCooldown = 300;
    skadi.x = s.map.width * TILE_SIZE * 0.5;
    skadi.y = TILE_SIZE * 2.4;
    skadi.vx = 0;
    skadi.vy = 0;
    s.player.x = skadi.x;
    s.player.y = skadi.y + 85;
    const startX = skadi.x;
    for (let t = 0; t < 45; t++) {
      stepSim(s, createNeutralInput());
    }
    expect(Math.abs(skadi.x - startX)).toBeGreaterThan(15);
  });

  it('[Seed 31555] maintains bit-identical deterministic hashSimState across all 6 bosses', () => {
    const runBossSample = (bossId: BossId, seed: number): string => {
      const s = createInitialSimState(seed, 'britta');
      setPlayerOutcast(s, 'britta');
      enterNode(s, getBossDef(bossId).nodeId);
      skipPortIn(s);
      s.godMode = true;
      const boss = s.enemies.find((e) => e.isBoss)! as EnemyState;
      for (let t = 0; t < 90; t++) {
        stepSim(s, {
          ...createNeutralInput(),
          aimWorldX: boss.x,
          aimWorldY: boss.y,
          firePrimary: t % 2 === 0,
          firePrimaryPressed: t % 12 === 0,
        });
      }
      transitionBossToPhase2(s, boss);
      for (let t = 0; t < 160; t++) {
        stepSim(s, {
          ...createNeutralInput(),
          aimWorldX: boss.x,
          aimWorldY: boss.y,
          moveX: Math.cos(t * 0.05),
          moveY: Math.sin(t * 0.05),
        });
      }
      return hashSimState(s);
    };

    for (let i = 0; i < BOSSES.length; i++) {
      const id = BOSSES[i].id;
      const h1 = runBossSample(id, 31555 + i);
      const h2 = runBossSample(id, 31555 + i);
      expect(h1).toBe(h2);
    }
  });

  it('[Seed 31601] aborts Krunked P2 and Loki Body P2 blinks into recovery instead of untelegraphed warps when player rushes onto a locked late-windup mark', () => {
    // 1. Krunked P2 blink slots 0 & 1
    for (const slot of [0, 1] as const) {
      const s = createInitialSimState(31601 + slot, 'britta');
      enterNode(s, 'act3_shrine');
      skipPortIn(s);
      s.godMode = true;
      const boss = s.enemies.find((e) => e.isBoss)!;
      transitionBossToPhase2(s, boss);
      for (let t = 0; t < 65 && (boss.aiState === 'phase_shift' || s.hitstopTicks > 0); t++) {
        stepSim(s, createNeutralInput());
      }

      boss.aiState = 'chase';
      boss.stateTimer = 0;
      boss.bossPatternIndex = slot;
      boss.attackCooldown = 1;

      // Advance into late windup (progress >= 0.6, strictly past the 0.55 freeze threshold)
      let lockedTarget: { x: number; y: number } | null = null;
      for (let t = 0; t < 40; t++) {
        stepSim(s, createNeutralInput());
        if ((boss.aiState as string) === 'telegraph' && boss.bossTelegraph && boss.bossTelegraph.progress >= 0.6) {
          lockedTarget = { x: boss.bossTelegraph.targetX, y: boss.bossTelegraph.targetY };
          break;
        }
      }
      expect(lockedTarget).not.toBeNull();

      // Rush player directly onto the locked blink mark after late-windup tracking freezes
      const bossBefore = { x: boss.x, y: boss.y };
      s.player.x = lockedTarget!.x;
      s.player.y = lockedTarget!.y;
      s.player.prevX = lockedTarget!.x;
      s.player.prevY = lockedTarget!.y;

      let aborted = false;
      for (let t = 0; t < 30; t++) {
        const tgBefore = boss.bossTelegraph ? { ...boss.bossTelegraph } : null;
        stepSim(s, createNeutralInput());
        if ((boss.aiState as string) === 'telegraph' && boss.bossTelegraph && tgBefore) {
          // Locked late-windup mark must never silently jump while still telegraphing
          expect(Math.hypot(boss.bossTelegraph.targetX - lockedTarget!.x, boss.bossTelegraph.targetY - lockedTarget!.y)).toBeLessThan(1e-3);
        } else {
          aborted = true;
          break;
        }
      }

      expect(aborted).toBe(true);
      // Boss stayed in place (no untelegraphed warp) and entered a short recovery beat
      expect(Math.hypot(boss.x - bossBefore.x, boss.y - bossBefore.y)).toBeLessThan(12);
      expect(Math.hypot(boss.x - s.player.x, boss.y - s.player.y)).toBeGreaterThanOrEqual(
        boss.radius + s.player.radius + 20,
      );
      expect(boss.aiState).toBe('chase');
      expect(boss.bossTelegraph).toBeNull();
      expect(boss.stateTimer).toBeGreaterThan(0);
    }

    // 2. Loki's Body P2 bifrost_blink_barrage
    const ls = createInitialSimState(31610, 'einar');
    enterNode(ls, 'act2_losttemple');
    skipPortIn(ls);
    ls.godMode = true;
    const lBoss = ls.enemies.find((e) => e.isBoss)!;
    transitionBossToPhase2(ls, lBoss);
    for (let t = 0; t < 65 && (lBoss.aiState === 'phase_shift' || ls.hitstopTicks > 0); t++) {
      stepSim(ls, createNeutralInput());
    }

    const blinkIdx = getBossDef('loki_body').phase2Patterns.findIndex(
      (pat) => pat.includes('blink') || pat.includes('bifrost'),
    );
    expect(blinkIdx).toBeGreaterThanOrEqual(0);
    lBoss.aiState = 'chase';
    lBoss.stateTimer = 0;
    lBoss.bossPatternIndex = blinkIdx;
    lBoss.attackCooldown = 1;

    let lokiLocked: { x: number; y: number } | null = null;
    for (let t = 0; t < 50; t++) {
      stepSim(ls, createNeutralInput());
      if ((lBoss.aiState as string) === 'telegraph' && lBoss.bossTelegraph && lBoss.bossTelegraph.progress >= 0.6) {
        lokiLocked = { x: lBoss.bossTelegraph.targetX, y: lBoss.bossTelegraph.targetY };
        break;
      }
    }
    expect(lokiLocked).not.toBeNull();

    const lokiBefore = { x: lBoss.x, y: lBoss.y };
    ls.player.x = lokiLocked!.x;
    ls.player.y = lokiLocked!.y;
    ls.player.prevX = lokiLocked!.x;
    ls.player.prevY = lokiLocked!.y;

    let lokiAborted = false;
    for (let t = 0; t < 35; t++) {
      stepSim(ls, createNeutralInput());
      if ((lBoss.aiState as string) === 'telegraph' && lBoss.bossTelegraph) {
        expect(Math.hypot(lBoss.bossTelegraph.targetX - lokiLocked!.x, lBoss.bossTelegraph.targetY - lokiLocked!.y)).toBeLessThan(1e-3);
      } else {
        lokiAborted = true;
        break;
      }
    }

    expect(lokiAborted).toBe(true);
    expect(Math.hypot(lBoss.x - lokiBefore.x, lBoss.y - lokiBefore.y)).toBeLessThan(12);
    expect(Math.hypot(lBoss.x - ls.player.x, lBoss.y - ls.player.y)).toBeGreaterThanOrEqual(
      lBoss.radius + ls.player.radius + 20,
    );
    expect(lBoss.aiState).toBe('chase');
    expect(lBoss.bossTelegraph).toBeNull();
    expect(lBoss.stateTimer).toBeGreaterThan(0);
  });

  it('[Seed 31620] clears victory hitstopTicks and residual boss-kill flags so Loop 1 advances crisply on tick 0', () => {
    const s = createInitialSimState(31620, 'britta');
    enterNode(s, 'act3_shrine');
    skipPortIn(s);

    const boss = s.enemies.find((e) => e.isBoss)!;
    boss.bossPhase = 2;
    boss.defId = 'boss_krunked_p2';
    boss.hp = 1;

    // Kill Corrupted Krunked with a heavy overkill melee crit (which requests hitstop before onBossDefeated)
    applyDamageToEnemy(s, boss, 250, {
      isMelee: true,
      critChanceBonus: 1,
      fromProjectile: true,
      element: 'explosive',
    });

    expect(s.screenMode).toBe('victory');
    expect(s.hitstopTicks).toBe(0);
    expect(s.roomTransition).toBeNull();
    expect(s.areaClearBeatTicks).toBe(0);
    expect(s.exitDwellTicks).toBe(0);

    // Even if residual hitstop or boss-kill transition flags are injected before starting Loop 1,
    // startNextLoop must reset all of them cleanly so tick 0 of Loop 1 never stalls.
    s.hitstopTicks = 6;
    s.areaClearBeatTicks = 24;
    s.exitDwellTicks = 18;
    s.player.hitFlashTicks = 9;
    s.player.bufferedInput = { fire: 5, ability: 4, power: 3, swap: 2 };
    s.runStats.killerDefId = 'boss_krunked_p2';
    s.runStats.killerBossId = 'krunked';
    s.runStats.killerName = 'CORRUPTED KRUNKED';

    startNextLoop(s);
    expect(s.loopCount).toBe(1);
    expect(s.screenMode).toBe('combat');
    expect(s.hitstopTicks).toBe(0);
    expect(s.activeBossId).toBeNull();
    expect(s.areaClearBeatTicks).toBe(0);
    expect(s.exitDwellTicks).toBe(0);
    expect(s.player.hitFlashTicks).toBe(0);
    expect(s.player.bufferedInput).toEqual({ fire: 0, ability: 0, power: 0, swap: 0 });
    expect(s.runStats.killerBossId).toBeNull();
    expect(s.runStats.killerDefId).toBeNull();

    // First stepSim in Loop 1 must advance state.tick immediately (zero hitstop freeze on tick 0)
    const tickBefore = s.tick;
    stepSim(s, createNeutralInput());
    expect(s.tick).toBe(tickBefore + 1);
    expect(s.hitstopTicks).toBe(0);
  });
});
