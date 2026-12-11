// ============================================================================
// KRUNKEDFALL — Wave 4E Regression & Quality Gate Tests
// ============================================================================
// Covers:
//   1. Anti-de-aggro straggler hunt (<= 4 non-boss enemies OR >= 300 quiet ticks)
//      and `computeTacticalTargetPings()` radar projections for off-screen edge
//      chevrons, on-screen overhead markers, training targets from tick 0, and
//      unlocked exit / training Return-to-Hub beacons.
//   2. Snappy combat-training `training_dummy` HP (40 HP vs Hub 500 HP),
//      exclusion of outdoor `prop_rusted_car` decals from training rooms & pickup
//      clearance, 64px exit hatch prompt/interact trigger, extended 80-tick
//      Bifrost port-in arrival (50-tick minimum settle breath), celebratory
//      6-tick clear hitstop / 33-tick beat, and 1.04s iris transition ledger.
//   3. 20-seed tight interlocking procedural cavern gate across Acts 1–3
//      (single-component BFS connectivity, active interior bbox walkable fill
//      within [0.34, 0.54], >= 4 chunky interior wall islands, zero isolated
//      unreachable pockets, sliver cleanup, spawn/exit safety clearance) and
//      `WELDING TORCH` (#1089) `explosiveTier === 0`.

import { describe, expect, it } from 'vitest';
import { resolveBiomeArtFamily } from '../src/assets/biomeTilesets.js';
import {
  LOGICAL_HEIGHT,
  LOGICAL_WIDTH,
  TILE_SIZE,
  TileKind,
  type InputFrame,
} from '../src/contracts/index.js';
import { WEAPONS, getOverworldNode, getWeaponDef } from '../src/data/index.js';
import {
  TARGET_PING_ENEMY_THRESHOLD,
  TARGET_PING_QUIET_TICKS,
  collectBiomeFloorProps,
  computeTacticalTargetPings,
} from '../src/render/index.js';
import {
  AREA_CLEAR_BEAT_TICKS,
  AREA_CLEAR_HITSTOP_TICKS,
  ENEMY_DEAGGRO_RANGE,
  EXIT_DWELL_REQUIRED_TICKS,
  EXIT_INTERACT_RADIUS,
  EXIT_PROMPT_RADIUS,
  PORT_IN_DURATION_TICKS,
  PORT_IN_EARLY_RELEASE_TICK,
  STRAGGLER_HUNT_THRESHOLD,
  STRAGGLER_QUIET_TICKS,
  TRAINING_DUMMY_COMBAT_HP,
  applyDamageToEnemy,
  computeReachableMask,
  countInteriorWallIslands,
  createEmptyTileMap,
  createEnemyState,
  createInitialSimState,
  createNeutralInput,
  createRngState,
  enterHub,
  enterNode,
  equipWeaponByUniqueId,
  generateNodeMap,
  getExitHatchPromptText,
  getHubReturnHatchPromptText,
  getTileAt,
  hasInnateExplosivePayload,
  isExplosiveBarrelTile,
  isStragglerHuntActive,
  isWalkableTile,
  setTileAt,
  stepSim,
  verifyMapConnectivity,
  worldToTile,
} from '../src/sim/index.js';
import {
  AREA_CLEAR_BANNER_FADE_MS,
  AREA_CLEAR_BANNER_HOLD_MS,
  SCREEN_TRANSITION_CLOSE_MS,
  SCREEN_TRANSITION_HOLD_MS,
  SCREEN_TRANSITION_OPEN_MS,
  SCREEN_TRANSITION_TOTAL_MS,
  formatTransitionDescriptor,
} from '../src/ui/index.js';

function makeInput(overrides: Partial<InputFrame> = {}): InputFrame {
  return { ...createNeutralInput(), ...overrides };
}

function isWall(kind: TileKind): boolean {
  return kind === TileKind.WallDestructible || kind === TileKind.WallBedrock;
}

describe('Wave 4E — Track 1: Anti-De-Aggro Straggler Hunt & Red Ping Radar', () => {
  it('disables de-aggro and wakes distant occluded enemies (including mimics) whenever <= 4 remain', () => {
    expect(STRAGGLER_HUNT_THRESHOLD).toBe(4);
    const state = createInitialSimState(4501, 'britta');
    enterNode(state, 'act1_canyon');
    state.roomTransition = null;
    state.godMode = true;
    state.map = createEmptyTileMap(52, 20, 'canyon', TileKind.Floor);
    // Solid interior divider wall blocking line of sight completely
    for (let ty = 1; ty < 19; ty++) {
      setTileAt(state.map, 18, ty, TileKind.WallDestructible, 200);
    }
    state.player.x = 64;
    state.player.y = 160;

    const farX = state.player.x + ENEMY_DEAGGRO_RANGE + 140;
    const chasingStraggler = createEnemyState(state, 'bandit', farX, 120);
    chasingStraggler.aiState = 'chase';
    const idleStraggler = createEnemyState(state, 'bandit', farX + 16, 168);
    idleStraggler.aiState = 'idle';
    const idleMimic = createEnemyState(state, 'mimic', farX + 32, 216);
    idleMimic.aiState = 'idle';
    state.enemies = [chasingStraggler, idleStraggler, idleMimic];

    expect(isStragglerHuntActive(state)).toBe(true);
    for (let t = 0; t < 12; t++) {
      stepSim(state, makeInput());
    }
    expect(chasingStraggler.aiState).toBe('chase');
    expect(idleStraggler.aiState).toBe('chase');
    expect(idleMimic.aiState).toBe('chase');
  });

  it('wakes larger packs (> 4 enemies) after 300 quiet ticks (5s) with zero damage or LOS combat', () => {
    expect(STRAGGLER_QUIET_TICKS).toBe(300);
    const state = createInitialSimState(4502, 'britta');
    enterNode(state, 'act1_canyon');
    state.roomTransition = null;
    state.godMode = true;
    state.map = createEmptyTileMap(54, 22, 'canyon', TileKind.Floor);
    for (let ty = 1; ty < 21; ty++) {
      setTileAt(state.map, 18, ty, TileKind.WallDestructible, 200);
    }
    state.player.x = 64;
    state.player.y = 176;

    const farX = state.player.x + ENEMY_DEAGGRO_RANGE + 120;
    const squad = Array.from({ length: 6 }, (_, i) => {
      const e = createEnemyState(state, 'bandit', farX + (i % 2) * 24, 96 + Math.floor(i / 2) * 48);
      e.aiState = 'idle';
      return e;
    });
    state.enemies = squad;

    // Still idle prior to 300 quiet ticks
    for (let t = 0; t < 299; t++) {
      stepSim(state, makeInput());
    }
    expect(state.combatQuietTicks).toBe(299);
    expect(isStragglerHuntActive(state)).toBe(false);
    expect(squad.every((e) => e.aiState === 'idle')).toBe(true);

    // On tick 300 with zero damage / LOS, hunt triggers and wakes every straggler
    stepSim(state, makeInput());
    expect(state.combatQuietTicks).toBe(300);
    expect(isStragglerHuntActive(state)).toBe(true);
    expect(squad.every((e) => e.aiState === 'chase')).toBe(true);
  });

  it('emits edge and overhead tactical pings for <= 4 foes, all training targets from tick 0, quiet off-screen foes, and open hatches', () => {
    expect(TARGET_PING_ENEMY_THRESHOLD).toBe(4);
    expect(TARGET_PING_QUIET_TICKS).toBe(300);

    // 1. Combat room with 2 on-screen and 2 off-screen enemies (<= 4 total)
    const state = createInitialSimState(4503, 'britta');
    enterNode(state, 'act1_canyon');
    state.roomTransition = null;
    state.map.exitUnlocked = false;
    const onA = createEnemyState(state, 'bandit', 180, 180);
    const onB = createEnemyState(state, 'bandit', 420, 160);
    const offR = createEnemyState(state, 'bandit', 980, 180);
    const offB = createEnemyState(state, 'bandit', 320, 640);
    state.enemies = [onA, onB, offR, offB];

    const pings = computeTacticalTargetPings(state, 0, 0, LOGICAL_WIDTH, LOGICAL_HEIGHT, 20);
    expect(pings.length).toBe(4);
    const onScreenPings = pings.filter((p) => p.onScreen && p.kind === 'enemy');
    const offScreenPings = pings.filter((p) => !p.onScreen && p.kind === 'enemy');
    expect(onScreenPings).toHaveLength(2);
    expect(offScreenPings).toHaveLength(2);
    for (const p of offScreenPings) {
      expect(p.screenX).toBeGreaterThanOrEqual(19.9);
      expect(p.screenX).toBeLessThanOrEqual(LOGICAL_WIDTH - 19.9);
      expect(p.screenY).toBeGreaterThanOrEqual(19.9);
      expect(p.screenY).toBeLessThanOrEqual(LOGICAL_HEIGHT - 19.9);
    }

    // 2. Hard Training (5 living targets > 4) still emits pings for ALL targets at tick 0
    enterNode(state, 'act0_hardtraining');
    expect(state.enemies.length).toBe(5);
    const trainPings = computeTacticalTargetPings(state, 0, 0, LOGICAL_WIDTH, LOGICAL_HEIGHT, 20);
    expect(trainPings.filter((p) => p.kind === 'training_target')).toHaveLength(5);
    expect(trainPings.some((p) => p.kind === 'hub_return' && p.onScreen)).toBe(true);

    // 3. Large combat room (6 foes): silent at quietTicks = 0, emits off-screen edge pings at quietTicks = 300
    enterNode(state, 'act1_canyon');
    state.combatQuietTicks = 0;
    state.enemies = [
      createEnemyState(state, 'bandit', 200, 180),
      createEnemyState(state, 'bandit', 260, 180),
      createEnemyState(state, 'bandit', 860, 120),
      createEnemyState(state, 'bandit', 880, 220),
      createEnemyState(state, 'bandit', 900, 300),
      createEnemyState(state, 'bandit', 320, 620),
    ];
    expect(computeTacticalTargetPings(state, 0, 0, LOGICAL_WIDTH, LOGICAL_HEIGHT, 20)).toHaveLength(0);
    state.combatQuietTicks = 300;
    const quietPings = computeTacticalTargetPings(state, 0, 0, LOGICAL_WIDTH, LOGICAL_HEIGHT, 20);
    expect(quietPings).toHaveLength(4);
    expect(quietPings.every((p) => !p.onScreen)).toBe(true);

    // 4. Unlocked exit hatch emits labeled off-screen edge arrow when outside viewport, overhead when visible
    state.enemies = [];
    state.map.exitUnlocked = true;
    state.map.exitX = 940;
    state.map.exitY = 180;
    const exitOff = computeTacticalTargetPings(state, 0, 0, LOGICAL_WIDTH, LOGICAL_HEIGHT, 20);
    expect(exitOff).toHaveLength(1);
    expect(exitOff[0].kind).toBe('exit');
    expect(exitOff[0].onScreen).toBe(false);
    expect(exitOff[0].label).toBe('EXIT');
    state.map.exitX = 320;
    state.map.exitY = 180;
    const exitOn = computeTacticalTargetPings(state, 0, 0, LOGICAL_WIDTH, LOGICAL_HEIGHT, 20);
    expect(exitOn[0].kind).toBe('exit');
    expect(exitOn[0].onScreen).toBe(true);
  });
});

describe('Wave 4E — Track 2: Training Dummy HP, Clean Floor, 64px Hatch Prompt & Transitions', () => {
  it('spawns combat training dummies at 40 HP (Hub dummy stays 500 HP) and removes rusted cars from training floors', () => {
    expect(TRAINING_DUMMY_COMBAT_HP).toBe(40);
    const state = createInitialSimState(4504, 'britta');
    enterHub(state);
    const hubDummy = state.enemies.find((e) => e.defId === 'training_dummy');
    expect(hubDummy?.maxHp).toBe(500);

    for (const nodeId of ['act0_easytraining', 'act0_mediumtraining', 'act0_hardtraining'] as const) {
      enterNode(state, nodeId);
      const dummies = state.enemies.filter((e) => e.defId === 'training_dummy');
      expect(dummies.length).toBeGreaterThanOrEqual(1);
      for (const d of dummies) {
        expect(d.maxHp).toBe(40);
        expect(d.hp).toBe(40);
      }
      const props = collectBiomeFloorProps(state.map, resolveBiomeArtFamily(state.map.biomeId), false, state.pickups);
      expect(props.some((p) => p.key === 'prop_rusted_car')).toBe(false);
    }

    // Rusted cars stay clear of pickup/chest coordinates passed via avoidWorldPoints
    const wideDark = createEmptyTileMap(56, 36, 'darkcity', TileKind.Floor);
    const baselineCars = collectBiomeFloorProps(wideDark, 'darkcity', false).filter(
      (p) => p.key === 'prop_rusted_car',
    );
    if (baselineCars.length > 0) {
      const blocked = [{ x: baselineCars[0].x, y: baselineCars[0].y }];
      const filtered = collectBiomeFloorProps(wideDark, 'darkcity', false, blocked).filter(
        (p) => p.key === 'prop_rusted_car',
      );
      expect(filtered.some((c) => Math.hypot(c.x - blocked[0].x, c.y - blocked[0].y) < 48)).toBe(false);
    }
  });

  it('widens exit hatch prompt & interact trigger to 64px while preserving dwell pacing, 80/50 port-in, clear hitstop & 1.04s iris timing', () => {
    expect(EXIT_PROMPT_RADIUS).toBe(64);
    expect(EXIT_INTERACT_RADIUS).toBe(64);
    expect(EXIT_DWELL_REQUIRED_TICKS).toBe(33);
    expect(PORT_IN_DURATION_TICKS).toBe(80);
    expect(PORT_IN_EARLY_RELEASE_TICK).toBe(50);
    expect(AREA_CLEAR_HITSTOP_TICKS).toBe(6);
    expect(AREA_CLEAR_BEAT_TICKS).toBe(33);

    expect(SCREEN_TRANSITION_CLOSE_MS).toBe(380);
    expect(SCREEN_TRANSITION_HOLD_MS).toBe(260);
    expect(SCREEN_TRANSITION_OPEN_MS).toBe(400);
    expect(SCREEN_TRANSITION_TOTAL_MS).toBe(1040);
    expect(AREA_CLEAR_BANNER_HOLD_MS).toBe(2200);
    expect(AREA_CLEAR_BANNER_FADE_MS).toBe(450);

    expect(formatTransitionDescriptor('hub', 'act0_hub').title).toBe('THREE-ROCK OUTPOST');
    expect(formatTransitionDescriptor('overworld', 'act1_canyon').title).toBe('BIFROST OVERWORLD');
    expect(formatTransitionDescriptor('combat', 'act1_canyon').title).toBe('BANDIT CANYON · ACT I');
    expect(formatTransitionDescriptor('combat', 'act1_darkcity').title).toBe("FENRIR'S DEN · ACT I");

    const state = createInitialSimState(4505, 'britta');
    enterNode(state, 'act1_canyon');
    state.roomTransition = null;
    state.map.exitUnlocked = false;

    const lastFoe = createEnemyState(state, 'bandit', state.player.x + 48, state.player.y);
    lastFoe.hp = 5;
    state.enemies = [lastFoe];
    applyDamageToEnemy(state, lastFoe, 20, { fromProjectile: true, critChanceBonus: -1 });
    state.hitstopTicks = 0;
    stepSim(state, makeInput());
    expect(state.map.exitUnlocked).toBe(true);
    expect(state.hitstopTicks).toBeGreaterThanOrEqual(6);
    expect(state.areaClearBeatTicks).toBe(33);

    state.player.x = state.map.exitX - 60;
    state.player.y = state.map.exitY;
    expect(getExitHatchPromptText(state, '[E]')).toBe('[E] DESCEND');

    state.player.x = state.map.exitX - 70;
    expect(getExitHatchPromptText(state, '[E]')).toBe('EXIT');

    enterNode(state, 'act0_easytraining');
    state.player.x = state.map.hubReturnX! + 60;
    state.player.y = state.map.hubReturnY!;
    expect(getHubReturnHatchPromptText(state, '[E]')).toBe('[E] RETURN TO HUB');
  });
});

describe('Wave 4E — Track 3: 20-Seed Tight Cavern Gate & Welding Torch Explosive Hygiene', () => {
  const seeds = Array.from({ length: 20 }, (_, i) => 45100 + i * 1013);
  const nodePool = [
    'act1_canyon',
    'act1_sandcity',
    'act1_sewer',
    'act1_arena',
    'act2_forest',
    'act2_milbase',
    'act3_ashwastes',
    'act3_redhall',
  ];

  it('holds tight active bbox walkable fill [0.34, 0.54], 100% single-component BFS, and >= 4 chunky wall islands across 20 seeds', () => {
    for (let i = 0; i < seeds.length; i++) {
      const seed = seeds[i];
      const nodeId = nodePool[i % nodePool.length];
      const node = getOverworldNode(nodeId);
      const world = generateNodeMap(createRngState(seed), node);
      const { map } = world;

      expect(verifyMapConnectivity(map), `${nodeId} seed=${seed} disconnected`).toBe(true);
      const reachable = computeReachableMask(map);
      let walkable = 0;
      let minTx = map.width;
      let maxTx = -1;
      let minTy = map.height;
      let maxTy = -1;
      let crates = 0;
      let barrels = 0;

      for (let ty = 1; ty < map.height - 1; ty++) {
        for (let tx = 1; tx < map.width - 1; tx++) {
          const idx = ty * map.width + tx;
          const k = map.tiles[idx] as TileKind;
          if (!isWall(k)) {
            if (tx < minTx) minTx = tx;
            if (tx > maxTx) maxTx = tx;
            if (ty < minTy) minTy = ty;
            if (ty > maxTy) maxTy = ty;
          }
          if (isWalkableTile(k)) {
            expect(reachable[idx], `${nodeId} seed=${seed} unreachable floor (${tx},${ty})`).toBe(1);
            walkable += 1;
          } else if (k === TileKind.CoverCrate) {
            crates += 1;
            if (isExplosiveBarrelTile(map, tx, ty)) barrels += 1;
          }
        }
      }

      const bboxTiles = (maxTx - minTx + 1) * (maxTy - minTy + 1);
      const walkableFill = walkable / bboxTiles;
      expect(walkableFill, `${nodeId} seed=${seed} fill=${walkableFill.toFixed(3)} too cramped`).toBeGreaterThanOrEqual(0.34);
      expect(walkableFill, `${nodeId} seed=${seed} fill=${walkableFill.toFixed(3)} too open`).toBeLessThanOrEqual(0.54);

      const chunkyIslands = countInteriorWallIslands(map, 4);
      expect(chunkyIslands, `${nodeId} seed=${seed} chunkyIslands=${chunkyIslands}`).toBeGreaterThanOrEqual(4);
      expect(crates, `${nodeId} seed=${seed} crates=${crates}`).toBeGreaterThanOrEqual(4);
      expect(barrels, `${nodeId} seed=${seed} barrels=${barrels}`).toBeGreaterThanOrEqual(1);

      for (const pt of [...world.spawnPoints, ...world.chestPoints, ...world.ammoPoints]) {
        const tx = worldToTile(pt.x, TILE_SIZE);
        const ty = worldToTile(pt.y, TILE_SIZE);
        expect(reachable[ty * map.width + tx], `${nodeId} seed=${seed} unreachable anchor`).toBe(1);
      }

      // Verify >= 4-tile spawn clearance & >= 2-tile exit clearance
      const spawnTx = worldToTile(map.spawnX, TILE_SIZE);
      const spawnTy = worldToTile(map.spawnY, TILE_SIZE);
      for (let dy = -4; dy <= 4; dy++) {
        for (let dx = -4; dx <= 4; dx++) {
          if (Math.hypot(dx, dy) > 4.0) continue;
          expect(getTileAt(map, spawnTx + dx, spawnTy + dy)).toBe(TileKind.Floor);
        }
      }
      const exitTx = worldToTile(map.exitX, TILE_SIZE);
      const exitTy = worldToTile(map.exitY, TILE_SIZE);
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          if (Math.hypot(dx, dy) > 2.0) continue;
          expect(getTileAt(map, exitTx + dx, exitTy + dy)).toBe(TileKind.Floor);
        }
      }
    }
  });

  it('does not grant innate explosiveTier = 1 to WELDING TORCH (#1089) or non-explosive fuel tools without damageType === 1', () => {
    const torch = getWeaponDef(1089);
    expect(torch.name).toBe('WELDING TORCH');
    expect(torch.ammoType).toBe(4);
    expect(torch.damageType).not.toBe(1);
    expect(hasInnateExplosivePayload(torch)).toBe(false);

    const state = createInitialSimState(4520, 'britta');
    enterHub(state);
    equipWeaponByUniqueId(state, 1089, 0);
    state.player.ammo[4] = state.player.maxAmmo[4];
    stepSim(
      state,
      makeInput({
        aimWorldX: state.player.x + 120,
        aimWorldY: state.player.y,
        firePrimary: true,
        firePrimaryPressed: true,
      }),
    );
    const torchProj = state.projectiles.find((pr) => pr.owner === 'player');
    expect(torchProj).toBeDefined();
    expect(torchProj!.explosiveTier).toBe(0);

    // Other non-explosive fuel tools without damageType === 1 stay non-explosive
    expect(hasInnateExplosivePayload(getWeaponDef(1192))).toBe(false); // FIRE DRAKE
    expect(hasInnateExplosivePayload(getWeaponDef(1135))).toBe(false); // ACID BLASTER

    // Explosive launchers retain innate payload
    const rocket = WEAPONS.find((w) => w.name === 'ROCKET LAUNCHER')!;
    const grenade = WEAPONS.find((w) => w.name === 'GRENADE LAUNCHER')!;
    expect(hasInnateExplosivePayload(rocket)).toBe(true);
    expect(hasInnateExplosivePayload(grenade)).toBe(true);
  });
});
