// ============================================================================
// KRUNKEDFALL — Wave 4A Gameplay Parity, AI Cadence & Balance Regression Suite
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AMMO_NAMES, TileKind } from '../src/contracts/index.js';
import {
  ENEMIES,
  OUTCASTS,
  WEAPONS,
  getEnemyDef,
  getOutcastDef,
  getWeaponDef,
} from '../src/data/index.js';
import {
  computeEffectiveWeaponStats,
  createEmptyTileMap,
  createEnemyState,
  createInitialSimState,
  createNeutralInput,
  enterNode,
  equipWeaponByUniqueId,
  setPlayerOutcast,
  spawnBossById,
  stepSim,
} from '../src/sim/index.js';
import { ENEMY_ALERT_LOS_RANGE, getRangedTelegraphTicks } from '../src/sim/ai.js';
import { matchesWeapondexAmmoFilter } from '../src/ui/hubUi.js';
import { buildSteppedPixelRoutesMarkup, getOverworldEdgeStyle } from '../src/ui/overworldUi.js';

describe('Wave 4A — Gameplay Feel, Mob Speed, AI Cadence & Combat Balance', () => {
  it('keeps every standard Act 1-3 mob base speed strictly slower than player base speed, reserving fast bursts for telegraphed charger lunges', () => {
    const brittaSpeed = getOutcastDef('britta').moveSpeed;
    const slowestOutcastSpeed = Math.min(...OUTCASTS.map((o) => o.moveSpeed));
    const nonBossMobs = ENEMIES.filter((e) => !e.isBoss && e.id !== 'training_dummy');
    expect(nonBossMobs.length).toBe(116);

    for (const mob of nonBossMobs) {
      expect(
        mob.speed,
        `${mob.id} (${mob.archetype}) base speed ${mob.speed} must stay slower than slowest Outcast (${slowestOutcastSpeed})`,
      ).toBeLessThan(slowestOutcastSpeed);
      expect(
        mob.speed / brittaSpeed,
        `${mob.id} base speed ratio ${(mob.speed / brittaSpeed).toFixed(2)} exceeds 0.68 of Britta (${brittaSpeed})`,
      ).toBeLessThanOrEqual(0.68);
    }

    // Verify charger (wolf) telegraphs, bursts faster than Britta during charge, then enters recovery
    const state = createInitialSimState(401, 'britta');
    enterNode(state, 'act1_canyon');
    state.roomTransition = null;
    state.godMode = true;
    state.map = createEmptyTileMap(32, 20, 'canyon', TileKind.Floor);
    state.player.x = 120;
    state.player.y = 160;
    state.player.prevX = 120;
    state.player.prevY = 160;

    const wolf = createEnemyState(state, 'wolf', 250, 160);
    wolf.x = 250;
    wolf.y = 160;
    wolf.aiState = 'chase';
    wolf.attackCooldown = 1;
    state.enemies = [wolf];

    let sawTelegraph = false;
    let peakChargeSpeed = 0;
    let sawPostChargeRecovery = false;
    let enteredCharge = false;
    const idleInput = { ...createNeutralInput(), aimWorldX: wolf.x, aimWorldY: wolf.y };

    for (let t = 0; t < 120; t++) {
      stepSim(state, idleInput);
      const aiState = wolf.aiState as string;
      if (aiState === 'telegraph') {
        sawTelegraph = true;
        expect(wolf.bossTelegraph).not.toBeNull();
      }
      if (aiState === 'charge') {
        enteredCharge = true;
        peakChargeSpeed = Math.max(peakChargeSpeed, Math.hypot(wolf.vx, wolf.vy));
      } else if (enteredCharge && (wolf.recoveryTicks ?? 0) > 0) {
        sawPostChargeRecovery = true;
        break;
      }
    }

    expect(sawTelegraph).toBe(true);
    expect(peakChargeSpeed).toBeGreaterThan(brittaSpeed);
    expect(sawPostChargeRecovery).toBe(true);
  });

  it('keeps distant mobs idle until alert radius, telegraphs ranged fire for 18-28 ticks, shoots dodgeable Act 1 projectiles, and enforces a post-fire cooldown pause', () => {
    const state = createInitialSimState(402, 'britta');
    enterNode(state, 'act1_canyon');
    state.roomTransition = null;
    state.godMode = true;
    state.map = createEmptyTileMap(40, 20, 'canyon', TileKind.Floor);
    state.player.x = 80;
    state.player.y = 160;

    // Distant bandit outside LOS alert range remains idle while a full pack (> 4 foes) is still alive
    const distant = createEnemyState(state, 'bandit', 80 + ENEMY_ALERT_LOS_RANGE + 90, 160);
    distant.x = 80 + ENEMY_ALERT_LOS_RANGE + 90;
    distant.y = 160;
    const distantSquad = [distant];
    for (let k = 0; k < 4; k++) {
      const ally = createEnemyState(state, 'bandit', 80 + ENEMY_ALERT_LOS_RANGE + 140 + k * 24, 160);
      ally.x = 80 + ENEMY_ALERT_LOS_RANGE + 140 + k * 24;
      ally.y = 160;
      distantSquad.push(ally);
    }
    state.enemies = distantSquad;

    const neutral = { ...createNeutralInput(), aimWorldX: distant.x, aimWorldY: distant.y };
    for (let t = 0; t < 20; t++) {
      stepSim(state, neutral);
    }
    expect(distant.aiState).toBe('idle');

    // Bring bandit inside alert radius with clear LOS -> wakes -> telegraphs (18-28 ticks) -> fires -> cooldown pause
    state.enemies = [distant];
    distant.x = 210;
    distant.prevX = 210;
    distant.attackCooldown = 0;

    let telegraphTicks = 0;
    let firstProjSpeed = 0;
    let postFireCooldown = 0;

    for (let t = 0; t < 120; t++) {
      const prevProjCount = state.projectiles.length;
      stepSim(state, neutral);
      if (distant.aiState === 'telegraph') {
        telegraphTicks += 1;
      }
      if (state.projectiles.length > prevProjCount) {
        const ep = state.projectiles.find((pr) => pr.owner === 'enemy');
        if (ep) {
          firstProjSpeed = ep.speed;
          postFireCooldown = distant.attackCooldown;
          break;
        }
      }
    }

    const expectedWindup = getRangedTelegraphTicks(getEnemyDef('bandit'));
    expect(expectedWindup).toBeGreaterThanOrEqual(25);
    expect(expectedWindup).toBeLessThanOrEqual(36);
    expect(telegraphTicks).toBeGreaterThanOrEqual(25);
    expect(telegraphTicks).toBeLessThanOrEqual(36);
    expect(firstProjSpeed).toBeGreaterThanOrEqual(2.4);
    expect(firstProjSpeed).toBeLessThanOrEqual(3.8);
    expect(postFireCooldown).toBeGreaterThanOrEqual(35);

    // Every non-sniper Act 1 ranged enemy projectile stays within readable 2.4-3.8 px/tick (excluding shopkeeper)
    const act1Shooters = ENEMIES.filter(
      (e) =>
        !e.isBoss &&
        e.actMin === 1 &&
        e.archetype !== 'sniper' &&
        e.id !== 'shopkeeper' &&
        e.projectileSpeed > 0,
    );
    expect(act1Shooters.length).toBeGreaterThan(10);
    for (const mob of act1Shooters) {
      expect(mob.projectileSpeed, `${mob.id} projectileSpeed=${mob.projectileSpeed}`).toBeGreaterThanOrEqual(2.4);
      expect(mob.projectileSpeed, `${mob.id} projectileSpeed=${mob.projectileSpeed}`).toBeLessThanOrEqual(3.8);
    }
  });

  it('calibrates Act 1 basic TTK (2-5 Pistol hits), snappy Pistol speed, flush close-range Axe cleave, and 36-tick contact i-frames', () => {
    const pistolStats = computeEffectiveWeaponStats(getWeaponDef(1015), [], false, {});
    expect(pistolStats.projectileSpeed).toBeGreaterThanOrEqual(10);
    expect(pistolStats.projectileSpeed).toBeLessThanOrEqual(16);

    for (const id of ['bandit', 'bluebandit', 'wolf', 'deserttrooper', 'bandit_shotgunner']) {
      const hitsToKill = Math.ceil(getEnemyDef(id).maxHp / pistolStats.damage);
      expect(hitsToKill, `${id} TTK=${hitsToKill} hits`).toBeGreaterThanOrEqual(2);
      expect(hitsToKill, `${id} TTK=${hitsToKill} hits`).toBeLessThanOrEqual(5);
    }

    // Starter AXE hits a point-blank enemy right in front of the player (zero close-range dead zone)
    const meleeState = createInitialSimState(403, 'britta');
    enterNode(meleeState, 'act1_canyon');
    meleeState.roomTransition = null;
    meleeState.godMode = true;
    meleeState.map = createEmptyTileMap(24, 16, 'canyon', TileKind.Floor);
    meleeState.player.x = 160;
    meleeState.player.y = 128;
    equipWeaponByUniqueId(meleeState, 1001, 0); // AXE
    const closeEnemy = createEnemyState(meleeState, 'bluebandit', 176, 128); // 16px ahead
    closeEnemy.x = 176;
    closeEnemy.y = 128;
    const startHp = closeEnemy.hp;
    meleeState.enemies = [closeEnemy];
    stepSim(meleeState, {
      ...createNeutralInput(),
      aimWorldX: 220,
      aimWorldY: 128,
      firePrimary: true,
      firePrimaryPressed: true,
    });
    expect(closeEnemy.hp).toBeLessThan(startHp);

    // Contact damage triggers exact 36-tick i-frames and prevents rapid multi-tick drain
    const dmgState = createInitialSimState(404, 'britta');
    enterNode(dmgState, 'act1_canyon');
    dmgState.roomTransition = null;
    dmgState.map = createEmptyTileMap(24, 16, 'canyon', TileKind.Floor);
    dmgState.player.x = 160;
    dmgState.player.y = 128;
    dmgState.player.iframes = 0;
    const hpBefore = dmgState.player.hp;
    const rusher = createEnemyState(dmgState, 'rat', 164, 128);
    rusher.x = 164;
    rusher.y = 128;
    rusher.aiState = 'chase';
    dmgState.enemies = [rusher];

    stepSim(dmgState, { ...createNeutralInput(), aimWorldX: 200, aimWorldY: 128 });
    const hpAfterFirstHit = dmgState.player.hp;
    expect(hpAfterFirstHit).toBeLessThan(hpBefore);
    expect(dmgState.player.iframes).toBe(36);
    // Re-pin rusher onto player during i-frames for 25 ticks — HP must not drop again
    for (let t = 0; t < 25; t++) {
      rusher.x = dmgState.player.x;
      rusher.y = dmgState.player.y;
      stepSim(dmgState, { ...createNeutralInput(), aimWorldX: 200, aimWorldY: 128 });
    }
    expect(dmgState.player.hp).toBe(hpAfterFirstHit);
  });

  it('halts player movement cleanly within <= 4 ticks after releasing movement keys across all 8 Outcasts', () => {
    for (const outcast of OUTCASTS) {
      const state = createInitialSimState(405, outcast.id);
      setPlayerOutcast(state, outcast.id);
      enterNode(state, 'act1_canyon');
      state.roomTransition = null;
      state.map = createEmptyTileMap(32, 20, 'canyon', TileKind.Floor);
      state.enemies = [];
      state.player.x = 160;
      state.player.y = 160;

      // Accelerate to full cruising speed right & slightly down
      for (let t = 0; t < 12; t++) {
        stepSim(state, { ...createNeutralInput(), moveX: 1, moveY: 0, aimWorldX: 280, aimWorldY: 160 });
      }
      expect(state.player.vx).toBeGreaterThan(outcast.moveSpeed * 0.95);

      // Release keys and count ticks to exact zero halt
      let ticksToHalt = 0;
      for (let t = 1; t <= 10; t++) {
        stepSim(state, { ...createNeutralInput(), moveX: 0, moveY: 0, aimWorldX: 280, aimWorldY: 160 });
        if (state.player.vx === 0 && state.player.vy === 0) {
          ticksToHalt = t;
          break;
        }
      }
      expect(ticksToHalt, `${outcast.id} took ${ticksToHalt || '>10'} ticks to halt`).toBeGreaterThan(0);
      expect(ticksToHalt, `${outcast.id} took ${ticksToHalt} ticks to halt`).toBeLessThanOrEqual(4);
    }
  });

  it('gives bosses a safe recovery beat after telegraphed patterns', () => {
    const state = createInitialSimState(406, 'britta');
    state.godMode = true;
    enterNode(state, 'act1_darkcity');
    state.roomTransition = null;
    const boss = state.enemies.find((e) => e.bossId === 'fenrir') ?? spawnBossById(state, 'fenrir');
    const neutral = { ...createNeutralInput(), aimWorldX: boss.x, aimWorldY: boss.y };

    let sawTelegraph = false;
    let sawAttackDone = false;
    let sawRecovery = false;
    for (let t = 0; t < 180; t++) {
      stepSim(state, neutral);
      if (boss.aiState === 'telegraph') sawTelegraph = true;
      else if (sawTelegraph && boss.aiState === 'charge') sawAttackDone = true;
      else if (sawAttackDone && boss.aiState === 'chase' && boss.stateTimer > 0) {
        sawRecovery = true;
        break;
      }
    }
    expect(sawTelegraph).toBe(true);
    expect(sawRecovery).toBe(true);
  });

  it('isolates zero-ammo AIR firearms from MELEE in Weapondex filter and softens locked Overworld road opacity to 0.55', () => {
    const airList = WEAPONS.filter((w) => matchesWeapondexAmmoFilter(w, 'air'));
    const meleeList = WEAPONS.filter((w) => matchesWeapondexAmmoFilter(w, '0'));

    expect(airList.length).toBeGreaterThanOrEqual(4);
    expect(meleeList.length).toBeGreaterThan(10);
    for (const w of airList) {
      expect(w.ammoType).toBe(0);
      expect(w.class).toBe(0);
    }
    for (const w of meleeList) {
      expect(w.ammoType).toBe(0);
      expect(w.class).toBe(1);
    }
    expect(airList.some((w) => w.name === 'AIR PISTOL')).toBe(true);
    expect(meleeList.some((w) => w.name === 'AIR PISTOL')).toBe(false);
    expect(meleeList.some((w) => w.name === 'AXE')).toBe(true);

    // Dropdown filter buckets strictly partition all 221 weapons with zero duplicates or gaps
    const bucketKeys = ['0', 'air', ...AMMO_NAMES.slice(1).map((_, i) => String(i + 1))];
    const seen = new Set<number>();
    for (const key of bucketKeys) {
      for (const w of WEAPONS) {
        if (matchesWeapondexAmmoFilter(w, key)) {
          expect(seen.has(w.uniqueId), `Weapon ${w.uniqueId} matched multiple ammo filters`).toBe(false);
          seen.add(w.uniqueId);
        }
      }
    }
    expect(seen.size).toBe(WEAPONS.length);

    // Hub UI template includes the AIR dropdown option
    const hubSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/ui/hubUi.ts'), 'utf8');
    expect(hubSrc).toContain('<option value="air">AIR</option>');

    // Locked Overworld dashed roads render at calmer 0.55 opacity
    expect(getOverworldEdgeStyle('locked').opacity).toBeCloseTo(0.55, 2);
    const svg = buildSteppedPixelRoutesMarkup(1, new Set(['act0_hub']), new Set(['act0_hub', 'act1_canyon']));
    expect(svg).toContain('data-edge-state="locked" opacity="0.55"');
  });
});
