// ============================================================================
// KRUNKEDFALL — Wave 4D Regression & Quality Gate Tests
// ============================================================================
// Covers:
//   1. Training node Fimbulwinter immunity (3,600 idle ticks), crisp target HP,
//      always-open Return-to-Hub floor hatch (tick-0 [E] + 0.55s dwell), and
//      clean `TRAINING COMPLETE!` unlock + reward weapon chest drop.
//   2. 20-seed Nuclear Throne / Odinfall carved procedural dungeon quality gate
//      across Acts 1–3 (single-component BFS reachability, non-shoebox fill
//      ratio < 0.78 of interior bbox, >= 3 interior destructible wall islands,
//      >= 4.5-tile spawn clearance, overhang-free chests, distinct silhouettes,
//      and spaced rusted cars).
//   3. Swapped `AMMO_NAMES[4]` (`EXPLOSIVES` / `EXP`) vs `AMMO_NAMES[5]`
//      (`ENERGY` / `NRG`) alignment, `BASE_MAX_AMMO`, innate `explosiveTier`,
//      projectile visuals, and archetype mapping.

import { describe, expect, it } from 'vitest';
import { selectWeaponArchetypeKey } from '../src/assets/index.js';
import { resolveBiomeArtFamily } from '../src/assets/biomeTilesets.js';
import {
  AMMO_NAMES,
  TILE_SIZE,
  TileKind,
  type InputFrame,
  type RoomTransitionState,
} from '../src/contracts/index.js';
import {
  WEAPONS,
  getOverworldNode,
  getWeaponAmmoLabel,
} from '../src/data/index.js';
import {
  MIN_RUSTED_CAR_MANHATTAN_TILES,
  collectBiomeFloorProps,
  computeRenderCamera,
} from '../src/render/index.js';
import {
  BASE_MAX_AMMO,
  EXIT_DWELL_RADIUS,
  EXIT_DWELL_REQUIRED_TICKS,
  EXIT_INTERACT_RADIUS,
  PORT_OUT_DURATION_TICKS,
  TRAINING_DUMMY_COMBAT_HP,
  applyDamageToEnemy,
  computeReachableMask,
  countInteriorWallIslands,
  createInitialSimState,
  createNeutralInput,
  createRngState,
  drainSimEvents,
  enterHub,
  enterNode,
  equipWeaponByUniqueId,
  generateNodeMap,
  getHubReturnHatchPromptText,
  getTileAt,
  isExplosiveBarrelTile,
  isTrainingNodeId,
  isWalkableTile,
  stepSim,
  verifyMapConnectivity,
  worldToTile,
} from '../src/sim/index.js';

function makeInput(overrides: Partial<InputFrame> = {}): InputFrame {
  return { ...createNeutralInput(), ...overrides };
}

function isWall(kind: TileKind): boolean {
  return kind === TileKind.WallDestructible || kind === TileKind.WallBedrock;
}

describe('Wave 4D — Track 1: Training Node Softlock Fix & Always-Open Return Hatch', () => {
  it('never triggers Fimbulwinter Freeze Storm across 3,600 idle ticks in any training node', () => {
    for (const nodeId of ['act0_easytraining', 'act0_mediumtraining', 'act0_hardtraining'] as const) {
      expect(isTrainingNodeId(nodeId)).toBe(true);
      const state = createInitialSimState(4401, 'britta');
      state.godMode = true;
      state.activeModifiers = ['mod_rapid_frost'];
      enterNode(state, nodeId);

      // Idle 3,600 ticks (60s at 60 Hz, well past the 2,700-tick storm onset)
      const idle = makeInput();
      for (let t = 0; t < 3600; t++) {
        stepSim(state, idle);
      }

      expect(state.screenMode, `${nodeId} departed unexpectedly while idle at spawn`).toBe('combat');
      expect(state.currentNodeId).toBe(nodeId);
      expect(state.freezeStorm.active, `${nodeId} activated Fimbulwinter`).toBe(false);
      expect(state.freezeStorm.intensity, `${nodeId} raised frost intensity`).toBe(0);
      expect(state.freezeStorm.timerTicks, `${nodeId} incremented frost timer`).toBe(0);
      expect(state.freezeStorm.warningShown, `${nodeId} emitted freeze warning`).toBe(false);
      expect(state.freezeStorm.crystals.length, `${nodeId} spawned frost crystals`).toBe(0);
    }
    expect(isTrainingNodeId('act1_canyon')).toBe(false);
  });

  it('exits cleanly back to Hub from tick 0 via [E] AND via 0.55s centered dwell on the Return-to-Hub hatch', () => {
    // 1. Immediate tick-0 [E] interaction right upon entering Easy Training
    const stateInteract = createInitialSimState(4402, 'britta');
    enterNode(stateInteract, 'act0_easytraining');
    const { hubReturnX, hubReturnY } = stateInteract.map;
    expect(hubReturnX).toBeDefined();
    expect(hubReturnY).toBeDefined();
    const spawnToHatch = Math.hypot(
      stateInteract.player.x - hubReturnX!,
      stateInteract.player.y - hubReturnY!,
    );
    expect(spawnToHatch).toBeLessThanOrEqual(EXIT_INTERACT_RADIUS);
    expect(spawnToHatch).toBeGreaterThan(EXIT_DWELL_RADIUS);
    expect(getHubReturnHatchPromptText(stateInteract, '[E]')).toBe('[E] RETURN TO HUB');
    expect(stateInteract.map.exitUnlocked).toBe(false);

    stepSim(stateInteract, makeInput({ interactPressed: true }));
    expect(stateInteract.roomTransition?.phase).toBe('port_out');
    expect(stateInteract.roomTransition?.destination).toBe('hub');

    for (let t = 0; t < PORT_OUT_DURATION_TICKS; t++) {
      stepSim(stateInteract, makeInput());
    }
    expect(stateInteract.screenMode).toBe('hub');
    expect(stateInteract.currentNodeId).toBe('act0_hub');

    // 2. Centered 0.55s (33-tick) dwell trigger with enemies still alive
    const stateDwell = createInitialSimState(4403, 'britta');
    enterNode(stateDwell, 'act0_easytraining');
    stateDwell.roomTransition = null;
    stateDwell.player.x = stateDwell.map.hubReturnX!;
    stateDwell.player.y = stateDwell.map.hubReturnY!;
    for (let t = 0; t < EXIT_DWELL_REQUIRED_TICKS - 1; t++) {
      stepSim(stateDwell, makeInput());
      expect(stateDwell.roomTransition).toBeNull();
    }
    stepSim(stateDwell, makeInput());
    const afterDwell = stateDwell.roomTransition as RoomTransitionState | null;
    expect(afterDwell?.phase).toBe('port_out');
    expect(afterDwell?.destination).toBe('hub');
    for (let t = 0; t < PORT_OUT_DURATION_TICKS; t++) {
      stepSim(stateDwell, makeInput());
    }
    expect(stateDwell.screenMode).toBe('hub');
    expect(stateDwell.currentNodeId).toBe('act0_hub');
  });

  it('gives training dummies destroyable HP, preserves Hub dummy reset, and unlocks completion with a reward chest', () => {
    const state = createInitialSimState(4404, 'britta');
    enterHub(state);
    const hubDummy = state.enemies.find((e) => e.defId === 'training_dummy');
    expect(hubDummy).toBeDefined();
    expect(hubDummy!.maxHp).toBe(500);

    enterNode(state, 'act0_easytraining');
    state.roomTransition = null;
    expect(state.enemies.length).toBe(3);
    expect(state.trainingTargetTotal).toBe(3);
    const rangeDummies = state.enemies.filter((e) => e.defId === 'training_dummy');
    expect(rangeDummies.length).toBeGreaterThanOrEqual(1);
    for (const d of rangeDummies) {
      expect(d.maxHp).toBe(TRAINING_DUMMY_COMBAT_HP);
    }

    const chestsBefore = state.pickups.filter((pk) => pk.kind === 'chest_weapon').length;
    drainSimEvents(state);
    for (const enemy of [...state.enemies]) {
      applyDamageToEnemy(state, enemy, 250, { fromProjectile: true });
      expect(enemy.hp).toBeLessThanOrEqual(0);
    }
    // Advance past any heavy-hit micro-hitstop so stepSim prunes dead targets and unlocks exit
    for (let t = 0; t < 6; t++) {
      stepSim(state, makeInput());
    }
    const evs = drainSimEvents(state);

    expect(state.enemies.length).toBe(0);
    expect(state.map.exitUnlocked).toBe(true);
    expect(state.clearedNodeIds).toContain('act0_easytraining');
    expect(state.pickups.filter((pk) => pk.kind === 'chest_weapon').length).toBe(chestsBefore + 1);
    expect(evs.some((e) => e.type === 'portal_open')).toBe(true);
    expect(evs.some((e) => e.type === 'floating_text' && e.text === 'TRAINING COMPLETE!')).toBe(true);
  });
});

describe('Wave 4D — Track 2: 20-Seed Carved Procedural Cover Dungeon Quality Gate', () => {
  const seeds = Array.from({ length: 20 }, (_, i) => 44100 + i * 977);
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

  it('meets BFS single-component, fill ratio, interior wall island, clearance, chest, and car-spacing invariants across 20 seeds', () => {
    for (let i = 0; i < seeds.length; i++) {
      const seed = seeds[i];
      const nodeId = nodePool[i % nodePool.length];
      const node = getOverworldNode(nodeId);
      const world = generateNodeMap(createRngState(seed), node);
      const { map } = world;

      // 1. Spawn -> exit connectivity & single connected component across ALL walkable tiles
      expect(verifyMapConnectivity(map), `${nodeId} seed=${seed} disconnected spawn->exit`).toBe(true);
      const reachable = computeReachableMask(map);
      for (let ty = 1; ty < map.height - 1; ty++) {
        for (let tx = 1; tx < map.width - 1; tx++) {
          const idx = ty * map.width + tx;
          if (isWalkableTile(map.tiles[idx] as TileKind)) {
            expect(reachable[idx], `${nodeId} seed=${seed} isolated walkable tile (${tx},${ty})`).toBe(1);
          }
        }
      }

      // 2. Every enemy, chest & ammo pickup resides on a BFS-reachable walkable tile
      for (const pt of [...world.spawnPoints, ...world.chestPoints, ...world.ammoPoints]) {
        const tx = worldToTile(pt.x, TILE_SIZE);
        const ty = worldToTile(pt.y, TILE_SIZE);
        expect(reachable[ty * map.width + tx], `${nodeId} seed=${seed} unreachable point (${tx},${ty})`).toBe(1);
      }

      // 3. Intact indestructible outer bedrock rim
      for (let x = 0; x < map.width; x++) {
        expect(getTileAt(map, x, 0)).toBe(TileKind.WallBedrock);
        expect(getTileAt(map, x, map.height - 1)).toBe(TileKind.WallBedrock);
      }
      for (let y = 0; y < map.height; y++) {
        expect(getTileAt(map, 0, y)).toBe(TileKind.WallBedrock);
        expect(getTileAt(map, map.width - 1, y)).toBe(TileKind.WallBedrock);
      }

      // 4. Non-shoebox carved fill ratio inside active interior bounding box
      let nonWall = 0;
      let coverCrates = 0;
      let barrels = 0;
      let minTx = map.width;
      let maxTx = -1;
      let minTy = map.height;
      let maxTy = -1;
      for (let ty = 1; ty < map.height - 1; ty++) {
        for (let tx = 1; tx < map.width - 1; tx++) {
          const k = getTileAt(map, tx, ty);
          if (!isWall(k)) {
            nonWall++;
            if (tx < minTx) minTx = tx;
            if (tx > maxTx) maxTx = tx;
            if (ty < minTy) minTy = ty;
            if (ty > maxTy) maxTy = ty;
          }
          if (k === TileKind.CoverCrate) {
            coverCrates++;
            if (isExplosiveBarrelTile(map, tx, ty)) barrels++;
          }
        }
      }
      const interiorRatio = nonWall / ((map.width - 2) * (map.height - 2));
      const bboxRatio = nonWall / ((maxTx - minTx + 1) * (maxTy - minTy + 1));
      expect(interiorRatio, `${nodeId} seed=${seed} interiorRatio=${interiorRatio.toFixed(3)}`).toBeGreaterThanOrEqual(0.25);
      expect(bboxRatio, `${nodeId} seed=${seed} bboxRatio=${bboxRatio.toFixed(3)} out of tight cavern range`).toBeGreaterThanOrEqual(0.34);
      expect(bboxRatio, `${nodeId} seed=${seed} bboxRatio=${bboxRatio.toFixed(3)} too open`).toBeLessThanOrEqual(0.55);

      // 5. Distinct detached destructible interior wall islands & tactical cover clusters
      const islands = countInteriorWallIslands(map, 2);
      expect(islands, `${nodeId} seed=${seed} islands=${islands}`).toBeGreaterThanOrEqual(3);
      expect(coverCrates, `${nodeId} seed=${seed} coverCrates=${coverCrates}`).toBeGreaterThanOrEqual(4);
      expect(barrels, `${nodeId} seed=${seed} barrels=${barrels}`).toBeGreaterThanOrEqual(1);

      // 6. Strict >= 4.5-tile spawn plaza clearance & >= 2-tile exit clearance
      const spawnTx = worldToTile(map.spawnX, TILE_SIZE);
      const spawnTy = worldToTile(map.spawnY, TILE_SIZE);
      for (let dy = -5; dy <= 5; dy++) {
        for (let dx = -5; dx <= 5; dx++) {
          if (Math.hypot(dx, dy) > 4.5) continue;
          const tx = spawnTx + dx;
          const ty = spawnTy + dy;
          expect(getTileAt(map, tx, ty), `${nodeId} seed=${seed} spawn blocked at (${tx},${ty})`).toBe(TileKind.Floor);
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

      // 7. Chests clear of immediate south 12px wall-cap overhang
      for (const ch of world.chestPoints) {
        const cx = worldToTile(ch.x, TILE_SIZE);
        const cy = worldToTile(ch.y, TILE_SIZE);
        expect(isWall(getTileAt(map, cx, cy + 1)), `${nodeId} seed=${seed} chest tucked behind south wall`).toBe(false);
      }

      // 8. Zero overlapping rusted car props
      const artFamily = resolveBiomeArtFamily(node.biomeId);
      const cars = collectBiomeFloorProps(map, artFamily, false).filter((p) => p.key === 'prop_rusted_car');
      for (let a = 0; a < cars.length; a++) {
        for (let b = a + 1; b < cars.length; b++) {
          const dist = Math.abs(cars[a].tx - cars[b].tx) + Math.abs(cars[a].ty - cars[b].ty);
          expect(dist).toBeGreaterThanOrEqual(Math.max(5, MIN_RUSTED_CAR_MANHATTAN_TILES));
        }
      }
    }
  });

  it('produces genuinely distinct organic silhouettes across seeds and keeps camera clamped tightly', () => {
    const canyon = getOverworldNode('act1_canyon');
    const a = generateNodeMap(createRngState(104729), canyon).map;
    const b = generateNodeMap(createRngState(224737), canyon).map;
    expect(a.width).toBe(b.width);
    expect(a.height).toBe(b.height);
    let diffs = 0;
    for (let i = 0; i < a.tiles.length; i++) {
      if (isWall(a.tiles[i] as TileKind) !== isWall(b.tiles[i] as TileKind)) diffs++;
    }
    expect(diffs / a.tiles.length).toBeGreaterThanOrEqual(0.12);

    const state = createInitialSimState(104729, 'britta');
    enterNode(state, 'act1_canyon');
    const cam = computeRenderCamera(state, 1, false);
    expect(Number.isFinite(cam.x)).toBe(true);
    expect(Number.isFinite(cam.y)).toBe(true);
    expect(cam.x).toBeGreaterThanOrEqual(320);
    expect(cam.x).toBeLessThanOrEqual(state.map.width * TILE_SIZE - 320);
  });
});

describe('Wave 4D — Track 3: AMMO_NAMES[4] (EXPLOSIVES) vs AMMO_NAMES[5] (ENERGY) Parity', () => {
  const byName = (name: string) => {
    const found = WEAPONS.find((w) => w.name === name);
    expect(found, `Missing weapon ${name}`).toBeDefined();
    return found!;
  };

  it('maps index 4 to EXPLOSIVES (EXP) and index 5 to ENERGY (NRG) with matching BASE_MAX_AMMO', () => {
    expect(AMMO_NAMES[4]).toBe('EXPLOSIVES');
    expect(AMMO_NAMES[5]).toBe('ENERGY');
    expect(BASE_MAX_AMMO[4]).toBe(64);
    expect(BASE_MAX_AMMO[5]).toBe(180);

    for (const name of ['ROCKET LAUNCHER', 'GRENADE LAUNCHER', 'FRAG MINE']) {
      const def = byName(name);
      expect(def.ammoType, `${name} should use ammoType 4`).toBe(4);
      expect(getWeaponAmmoLabel(def)).toBe('EXPLOSIVES');
      expect(getWeaponAmmoLabel(def, true)).toBe('EXP');
    }
    for (const name of ['LASER PISTOL', 'TESLA PISTOL', 'CRYO-PISTOL', 'PLASMA PISTOL']) {
      const def = byName(name);
      expect(def.ammoType, `${name} should use ammoType 5`).toBe(5);
      expect(getWeaponAmmoLabel(def)).toBe('ENERGY');
      expect(getWeaponAmmoLabel(def, true)).toBe('NRG');
    }

    expect(['wep_rocket', 'wep_grenade_launcher']).toContain(selectWeaponArchetypeKey(4, 0, 1075, false, 'ROCKET LAUNCHER'));
    expect(['wep_plasma', 'wep_laser', 'wep_railgun', 'wep_staff']).toContain(
      selectWeaponArchetypeKey(5, 0, 1098, false, 'LASER PISTOL'),
    );
  });

  it('grants innate explosiveTier + rocket sprites to launchers (ammoType 4) and clean energy bolts to energy guns (ammoType 5)', () => {
    for (const launcherName of ['ROCKET LAUNCHER', 'GRENADE LAUNCHER']) {
      const state = createInitialSimState(4490, 'britta');
      enterHub(state);
      const def = byName(launcherName);
      equipWeaponByUniqueId(state, def.uniqueId, 0);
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
      const proj = state.projectiles.find((pr) => pr.owner === 'player');
      expect(proj, `${launcherName} failed to fire`).toBeDefined();
      expect(proj!.explosiveTier, `${launcherName} should have innate explosiveTier`).toBeGreaterThanOrEqual(1);
      expect(proj!.spriteKey).toBe('proj_rocket');
    }

    for (const energyName of ['LASER PISTOL', 'TESLA PISTOL']) {
      const state = createInitialSimState(4491, 'britta');
      enterHub(state);
      const def = byName(energyName);
      equipWeaponByUniqueId(state, def.uniqueId, 0);
      state.player.ammo[5] = state.player.maxAmmo[5];
      stepSim(
        state,
        makeInput({
          aimWorldX: state.player.x + 120,
          aimWorldY: state.player.y,
          firePrimary: true,
          firePrimaryPressed: true,
        }),
      );
      const proj = state.projectiles.find((pr) => pr.owner === 'player');
      expect(proj, `${energyName} failed to fire`).toBeDefined();
      expect(proj!.explosiveTier, `${energyName} should not explode innately`).toBe(0);
      expect(proj!.spriteKey).toBe('proj_energy');
    }
  });
});
