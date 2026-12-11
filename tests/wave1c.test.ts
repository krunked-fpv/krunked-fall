import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  LOGICAL_HEIGHT,
  LOGICAL_WIDTH,
  TILE_SIZE,
  TileKind,
  type PackManifest,
} from '../src/contracts/index.js';
import { resolveBiomeArtFamily } from '../src/assets/index.js';
import { getOverworldNode } from '../src/data/index.js';
import {
  MIN_RUSTED_CAR_MANHATTAN_TILES,
  SpriteBatch,
  collectBiomeFloorProps,
  computeRenderCamera,
  evaluateDynamicLightComposite,
} from '../src/render/index.js';
import {
  createInitialSimState,
  createRngState,
  enterNode,
  generateHubLayout,
  generateNodeMap,
  verifyMapConnectivity,
} from '../src/sim/index.js';

const MANIFEST_PATH = path.join(process.cwd(), 'public', 'art', 'builtin-raster-manifest.json');
const BANNED_BRAND_RE = new RegExp(['o', 'd', 'i', 'n'].join(''), 'i');

function readRasterManifest(): PackManifest {
  const raw = fs.readFileSync(MANIFEST_PATH, 'utf8');
  expect(BANNED_BRAND_RE.test(raw)).toBe(false);
  return JSON.parse(raw) as PackManifest;
}

function luma(rgb: readonly [number, number, number]): number {
  return 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2];
}

describe('Wave 1C — Track 1 Unified Raster Hub & World Props', () => {
  it('packs all 8 kf1x-hub-world-props sprites plus the 4-frame raster enemy_cactus strip', () => {
    const manifest = readRasterManifest();
    const expected: Array<{
      key: string;
      minW: number;
      maxW: number;
      minH: number;
      maxH: number;
      minFrames: number;
    }> = [
      { key: 'hub_bifrost_ring', minW: 80, maxW: 96, minH: 52, maxH: 68, minFrames: 4 },
      { key: 'hub_modifiers', minW: 26, maxW: 36, minH: 38, maxH: 48, minFrames: 2 },
      { key: 'hub_weapondex', minW: 38, maxW: 48, minH: 34, maxH: 44, minFrames: 2 },
      { key: 'hub_enemydex', minW: 24, maxW: 36, minH: 38, maxH: 48, minFrames: 2 },
      { key: 'hub_dummy', minW: 22, maxW: 34, minH: 34, maxH: 44, minFrames: 1 },
      { key: 'tile_crate', minW: 18, maxW: 26, minH: 18, maxH: 26, minFrames: 1 },
      { key: 'tile_crate_metal', minW: 22, maxW: 30, minH: 18, maxH: 26, minFrames: 1 },
      { key: 'prop_cactus', minW: 18, maxW: 26, minH: 24, maxH: 34, minFrames: 1 },
      { key: 'enemy_cactus', minW: 20, maxW: 30, minH: 26, maxH: 36, minFrames: 4 },
    ];

    for (const spec of expected) {
      const sp = manifest.sprites[spec.key];
      expect(sp, `missing sprite ${spec.key}`).toBeDefined();
      expect(sp.width, `${spec.key} width`).toBeGreaterThanOrEqual(spec.minW);
      expect(sp.width, `${spec.key} width`).toBeLessThanOrEqual(spec.maxW);
      expect(sp.height, `${spec.key} height`).toBeGreaterThanOrEqual(spec.minH);
      expect(sp.height, `${spec.key} height`).toBeLessThanOrEqual(spec.maxH);
      expect(sp.frames.length, `${spec.key} frames`).toBeGreaterThanOrEqual(spec.minFrames);
      expect(sp.originX).toBeGreaterThan(0);
      expect(sp.originX).toBeLessThan(sp.width);
      expect(sp.originY).toBeGreaterThan(0);
      expect(sp.originY).toBeLessThan(sp.height);
    }

    // Center pivot for the flat Bifrost rune ring, feet pivot for standing props/stations
    const ring = manifest.sprites.hub_bifrost_ring;
    expect(Math.abs(ring.originY - ring.height / 2)).toBeLessThanOrEqual(1);
    for (const standing of [
      'hub_modifiers',
      'hub_weapondex',
      'hub_enemydex',
      'hub_dummy',
      'tile_crate',
      'tile_crate_metal',
      'prop_cactus',
    ]) {
      const sp = manifest.sprites[standing];
      expect(sp.originY, `${standing} feet pivot`).toBeGreaterThanOrEqual(sp.height - 3);
    }
  });

  it('keeps the Hub courtyard clear of legacy corner wall blocks and snow-drift floor smudges', () => {
    const hub = generateHubLayout();
    for (const [px, py] of [
      [3, 5],
      [4, 5],
      [3, 19],
      [4, 19],
      [31, 5],
      [32, 5],
      [31, 19],
      [32, 19],
    ]) {
      expect(hub.map.tiles[py * hub.map.width + px]).toBe(TileKind.Floor);
    }
    const hubProps = collectBiomeFloorProps(hub.map, 'hub', true);
    expect(hubProps.some((p) => p.key === 'prop_snow_drift')).toBe(false);
  });
});

describe('Wave 1C — Track 2 Breathable Rooms, Spawn Clearance, Car Spacing & Camera Clamp', () => {
  const combatNodes = ['act1_canyon', 'act1_sandcity', 'act2_forest', 'act2_milbase', 'act3_redhall'];
  const seeds = [101, 202, 303, 404, 505, 606, 707, 808, 909, 1010];

  it('generates breathable connected Act 1-3 rooms with >= 4 tile player spawn clearance across 10 seeds', () => {
    for (const nodeId of combatNodes) {
      const node = getOverworldNode(nodeId);
      for (const seed of seeds) {
        const world = generateNodeMap(createRngState(seed), node);
        const { map } = world;
        expect(verifyMapConnectivity(map), `${nodeId} seed=${seed} disconnected`).toBe(true);

        const interiorTiles = (map.width - 2) * (map.height - 2);
        let floorCount = 0;
        for (let ty = 1; ty < map.height - 1; ty++) {
          for (let tx = 1; tx < map.width - 1; tx++) {
            const k = map.tiles[ty * map.width + tx] as TileKind;
            if (k !== TileKind.WallDestructible && k !== TileKind.WallBedrock) {
              floorCount++;
            }
          }
        }
        const openRatio = floorCount / interiorTiles;
        expect(openRatio, `${nodeId} seed=${seed} openRatio=${openRatio.toFixed(2)}`).toBeGreaterThanOrEqual(0.45);

        // Spawn plaza stays clear of cover & walls within 4 tiles
        const spawnTx = Math.floor(map.spawnX / TILE_SIZE);
        const spawnTy = Math.floor(map.spawnY / TILE_SIZE);
        for (let dy = -4; dy <= 4; dy++) {
          for (let dx = -4; dx <= 4; dx++) {
            if (Math.hypot(dx, dy) > 4.0) continue;
            const tx = spawnTx + dx;
            const ty = spawnTy + dy;
            if (tx <= 1 || ty <= 1 || tx >= map.width - 2 || ty >= map.height - 2) continue;
            expect(
              map.tiles[ty * map.width + tx],
              `${nodeId} seed=${seed} blocked spawn tile (${tx},${ty})`,
            ).toBe(TileKind.Floor);
          }
        }

        // Every enemy spawn stays comfortably outside the 4-tile breathing radius
        const state = createInitialSimState(seed, 'britta', 'original');
        enterNode(state, nodeId);
        for (const enemy of state.enemies) {
          const distTiles = Math.hypot(enemy.x - state.player.x, enemy.y - state.player.y) / TILE_SIZE;
          expect(
            distTiles,
            `${nodeId} seed=${seed} enemy ${enemy.defId} too close (${distTiles.toFixed(2)} tiles)`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });

  it('enforces minimum Manhattan spacing between prop_rusted_car placements across 10 seeds', () => {
    expect(MIN_RUSTED_CAR_MANHATTAN_TILES).toBeGreaterThanOrEqual(5);
    for (const nodeId of ['act1_canyon', 'act1_sandcity', 'act2_milbase']) {
      const node = getOverworldNode(nodeId);
      const artFamily = resolveBiomeArtFamily(node.biomeId);
      for (const seed of seeds) {
        const world = generateNodeMap(createRngState(seed), node);
        const props = collectBiomeFloorProps(world.map, artFamily, false);
        const cars = props.filter((p) => p.key === 'prop_rusted_car');
        for (let i = 0; i < cars.length; i++) {
          for (let j = i + 1; j < cars.length; j++) {
            const manhattan = Math.abs(cars[i].tx - cars[j].tx) + Math.abs(cars[i].ty - cars[j].ty);
            expect(
              manhattan,
              `${nodeId} seed=${seed} overlapping cars at (${cars[i].tx},${cars[i].ty}) & (${cars[j].tx},${cars[j].ty})`,
            ).toBeGreaterThanOrEqual(MIN_RUSTED_CAR_MANHATTAN_TILES);
          }
        }
      }
    }
  });

  it('clamps computeRenderCamera tightly to active playable room bounds', () => {
    const state = createInitialSimState(101, 'britta', 'original');
    enterNode(state, 'act1_canyon');
    state.camera.x = -250;
    state.camera.prevX = -250;
    state.camera.y = -250;
    state.camera.prevY = -250;
    const topLeftCam = computeRenderCamera(state, 1, false);
    expect(topLeftCam.x).toBeGreaterThanOrEqual(LOGICAL_WIDTH * 0.5);
    expect(topLeftCam.y).toBeGreaterThanOrEqual(LOGICAL_HEIGHT * 0.5);

    const mapW = state.map.width * state.map.tileSize;
    const mapH = state.map.height * state.map.tileSize;
    state.camera.x = mapW + 300;
    state.camera.prevX = mapW + 300;
    state.camera.y = mapH + 300;
    state.camera.prevY = mapH + 300;
    const botRightCam = computeRenderCamera(state, 1, false);
    expect(botRightCam.x).toBeLessThanOrEqual(mapW - LOGICAL_WIDTH * 0.5);
    expect(botRightCam.y).toBeLessThanOrEqual(mapH - LOGICAL_HEIGHT * 0.5);
  });
});

describe('Wave 1C — Track 4 Linear Additive 2D Dynamic Lighting', () => {
  it('uses true additive gl.blendFunc(ONE, ONE) for premultiplied Pass 5 point lights', () => {
    const blendFunc = vi.fn();
    const mockGl = {
      BLEND: 0x0be2,
      ONE: 1,
      SRC_ALPHA: 0x0302,
      ONE_MINUS_SRC_ALPHA: 0x0303,
      ARRAY_BUFFER: 0x8892,
      ELEMENT_ARRAY_BUFFER: 0x8893,
      DYNAMIC_DRAW: 0x88e8,
      STATIC_DRAW: 0x88e4,
      FLOAT: 0x1406,
      createVertexArray: () => ({}),
      createBuffer: () => ({}),
      bindVertexArray: () => {},
      bindBuffer: () => {},
      bufferData: () => {},
      enableVertexAttribArray: () => {},
      vertexAttribPointer: () => {},
      enable: () => {},
      blendFunc,
      deleteVertexArray: () => {},
      deleteBuffer: () => {},
    } as unknown as WebGL2RenderingContext;

    const batch = new SpriteBatch(mockGl);
    batch.setBlend('additive_one');
    expect(blendFunc).toHaveBeenCalledWith(mockGl.ONE, mockGl.ONE);
    batch.dispose();
  });

  it('brightens lit focal areas vs lighting OFF across Act 1, Hub braziers, Bifrost & Fenrir P2', () => {
    const canyonFloor: [number, number, number] = [0.49, 0.34, 0.23];
    const hubStone: [number, number, number] = [0.24, 0.31, 0.29];
    const darkcityAsphalt: [number, number, number] = [0.20, 0.22, 0.22];

    const act1NearPlayer = evaluateDynamicLightComposite(canyonFloor, [0.82, 0.70, 0.68], [
      { r: 1.0, g: 0.94, b: 0.84, intensity: 0.48, falloff: 1.0 },
    ]);
    expect(luma(act1NearPlayer)).toBeGreaterThan(luma(canyonFloor));

    const hubNearBrazier = evaluateDynamicLightComposite(hubStone, [0.62, 0.67, 0.76], [
      { r: 1.0, g: 0.56, b: 0.16, intensity: 0.84, falloff: 1.0 },
    ]);
    expect(luma(hubNearBrazier)).toBeGreaterThan(luma(hubStone));
    expect(hubNearBrazier[0]).toBeGreaterThan(hubNearBrazier[2]); // warm amber shift

    const hubNearBifrost = evaluateDynamicLightComposite(hubStone, [0.62, 0.67, 0.76], [
      { r: 0.16, g: 0.88, b: 1.0, intensity: 0.80, falloff: 1.0 },
    ]);
    expect(luma(hubNearBifrost)).toBeGreaterThan(luma(hubStone));
    expect(hubNearBifrost[2]).toBeGreaterThan(hubNearBifrost[0]); // cool cyan shift

    const fenrirP2Core = evaluateDynamicLightComposite(darkcityAsphalt, [0.58, 0.62, 0.64], [
      { r: 1.0, g: 0.42, b: 0.10, intensity: 0.98, falloff: 1.0 },
      { r: 1.0, g: 0.82, b: 0.28, intensity: 0.68, falloff: 1.0 },
    ]);
    expect(luma(fenrirP2Core)).toBeGreaterThan(luma(darkcityAsphalt) * 1.4);
    expect(fenrirP2Core[0]).toBeGreaterThan(fenrirP2Core[2]); // molten warm orange shift
  });
});
