// ============================================================================
// KRUNKEDFALL — Procedural Destructible Dungeon, Hub & Arena World Generator
// ============================================================================
// Generates deterministic, destructible tilemaps per BiomeNodeDef with:
//   - Indestructible outer WallBedrock perimeter (zero OOB escape)
//   - Destructible interior WallDestructible & CoverCrate clusters
//   - Dedicated Outpost Hub with all 8 HubInteractable landmarks
//   - Boss Arenas, Training Grounds, Shops, Campfires, Supply Stashes
//   - Verified BFS spawn-to-exit connectivity via `ensureMapConnectivity()`

import {
  TILE_SIZE,
  TileKind,
  type BiomeNodeDef,
  type HubInteractable,
  type ShopOffer,
  type ShopUpgradeCounts,
  type SimState,
  type SpikePlateState,
  type TileMapState,
} from '../contracts/index.js';
import { MODS, WEAPONS, getModDef, getOverworldNode, getWeaponDef, weaponReflectsProjectiles } from '../data/index.js';
import { computeRunModifiers, getSkillEffectValue } from './modGraph.js';
import { chance, nextInt, pick, type RngCarrier } from './rng.js';
import {
  DEFAULT_COVER_CRATE_HP,
  DEFAULT_DESTRUCTIBLE_WALL_HP,
  DEFAULT_EMP_BARREL_HP,
  DEFAULT_SECRET_WALL_HP,
  computeReachableMask,
  countInteriorWallIslands,
  createEmptyTileMap,
  enforceOuterBedrock,
  ensureMapConnectivity,
  ensureSingleWalkableComponent,
  isExplosiveBarrelCoord,
  isWalkableTile,
  setTileAt,
  thickenAndCleanWallSlivers,
  tileToWorldCenter,
  verifyMapConnectivity,
} from './tilemap.js';

export interface GeneratedWorld {
  map: TileMapState;
  spawnPoints: Array<{ x: number; y: number }>;
  chestPoints: Array<{ x: number; y: number }>;
  ammoPoints: Array<{ x: number; y: number }>;
  hubInteractables: HubInteractable[];
}

/**
 * Generates the dedicated Three-Rock Outpost Hub (`act0_hub`) with all 8
 * HubInteractable landmarks and an east-side Training Dummy shooting alcove.
 */
export function generateHubLayout(): GeneratedWorld {
  const width = 38;
  const height = 24;
  const map = createEmptyTileMap(width, height, 'hub', TileKind.Floor, TILE_SIZE);

  // East shooting range cover crates (corner wall-blocks removed for clean courtyard sightlines)
  for (let cy = 9; cy <= 14; cy += 2) {
    setTileAt(map, 28, cy, TileKind.CoverCrate, 35);
  }

  map.spawnX = tileToWorldCenter(17, TILE_SIZE);
  map.spawnY = tileToWorldCenter(13, TILE_SIZE);
  map.exitX = tileToWorldCenter(17, TILE_SIZE);
  map.exitY = tileToWorldCenter(4, TILE_SIZE);
  map.exitUnlocked = true;

  ensureMapConnectivity(map);

  const hubInteractables: HubInteractable[] = [
    {
      id: 'bifrost',
      label: 'BIFROST',
      x: tileToWorldCenter(17, TILE_SIZE),
      y: tileToWorldCenter(4, TILE_SIZE),
      radius: 26,
    },
    {
      id: 'loki',
      label: 'LOKI',
      x: tileToWorldCenter(11, TILE_SIZE),
      y: tileToWorldCenter(9, TILE_SIZE),
      radius: 24,
    },
    {
      id: 'jotunn_matic',
      label: 'CLONES',
      x: tileToWorldCenter(5, TILE_SIZE),
      y: tileToWorldCenter(13, TILE_SIZE),
      radius: 24,
    },
    {
      id: 'skill_tree',
      label: 'YGGDRASIL',
      x: tileToWorldCenter(23, TILE_SIZE),
      y: tileToWorldCenter(9, TILE_SIZE),
      radius: 26,
    },
    {
      id: 'modifiers',
      label: 'MODIFIERS',
      x: tileToWorldCenter(10, TILE_SIZE),
      y: tileToWorldCenter(18, TILE_SIZE),
      radius: 24,
    },
    {
      id: 'weapondex',
      label: 'ARSENAL',
      x: tileToWorldCenter(18, TILE_SIZE),
      y: tileToWorldCenter(18, TILE_SIZE),
      radius: 24,
    },
    {
      id: 'enemydex',
      label: 'BESTIARY',
      x: tileToWorldCenter(26, TILE_SIZE),
      y: tileToWorldCenter(18, TILE_SIZE),
      radius: 24,
    },
    {
      id: 'training_dummy',
      label: 'DUMMY',
      x: tileToWorldCenter(33, TILE_SIZE),
      y: tileToWorldCenter(12, TILE_SIZE),
      radius: 22,
    },
  ];

  return {
    map,
    spawnPoints: [{ x: tileToWorldCenter(33, TILE_SIZE), y: tileToWorldCenter(12, TILE_SIZE) }],
    chestPoints: [],
    ammoPoints: [],
    hubInteractables,
  };
}

function generateKrunkedThroneArena(node: BiomeNodeDef): GeneratedWorld {
  const width = 46;
  const height = 30;
  const map = createEmptyTileMap(width, height, node.biomeId, TileKind.Floor, TILE_SIZE);
  const midX = Math.floor(width / 2);

  // Diagonal obsidian throne chamfer walls framing the northern monolith crown
  for (let dy = 1; dy <= 4; dy++) {
    for (let dx = 1; dx <= 5; dx++) {
      if (dx + dy <= 6) {
        setTileAt(map, dx, dy, TileKind.WallDestructible, 120);
        setTileAt(map, width - 1 - dx, dy, TileKind.WallDestructible, 120);
      }
      if (dx + dy <= 5) {
        setTileAt(map, dx, height - 1 - dy, TileKind.WallDestructible, 100);
        setTileAt(map, width - 1 - dx, height - 1 - dy, TileKind.WallDestructible, 100);
      }
    }
  }

  // Flanking molten volcanic moat channels running along the outer colonnade flanks
  for (let y = 7; y <= height - 8; y++) {
    if (y === 14 || y === 15) continue; // twin mid-hall bridge crossings
    setTileAt(map, 3, y, TileKind.Lava);
    setTileAt(map, width - 4, y, TileKind.Lava);
  }

  // Royal gauntlet approach lined with destructible gilded Norse monolith cover pillars
  const gauntletPillars: Array<[number, number]> = [
    [10, 6], [width - 12, 6],
    [14, 10], [width - 16, 10],
    [14, 16], [width - 16, 16],
    [16, 21], [width - 18, 21],
  ];
  for (const [px, py] of gauntletPillars) {
    setTileAt(map, px, py, TileKind.WallDestructible, 95);
    setTileAt(map, px + 1, py, TileKind.WallDestructible, 95);
    setTileAt(map, px, py + 1, TileKind.WallDestructible, 80);
    setTileAt(map, px + 1, py + 1, TileKind.WallDestructible, 80);
  }

  // Flanking supply crates tucked beside the outer pillars
  const crateCoords: Array<[number, number]> = [
    [9, 13], [width - 10, 13],
    [9, 17], [width - 10, 17],
    [12, 23], [width - 13, 23],
  ];
  for (const [cx, cy] of crateCoords) {
    setTileAt(map, cx, cy, TileKind.CoverCrate, 38);
  }

  const bossAmmoTiles: Array<[number, number]> = [
    [7, 14],
    [width - 8, 14],
    [midX - 9, height - 5],
    [midX + 9, height - 5],
  ];
  for (const [ax, ay] of bossAmmoTiles) {
    setTileAt(map, ax, ay, TileKind.Floor);
  }

  map.spawnX = tileToWorldCenter(midX, TILE_SIZE);
  map.spawnY = tileToWorldCenter(height - 5, TILE_SIZE);
  map.exitX = tileToWorldCenter(midX, TILE_SIZE);
  map.exitY = tileToWorldCenter(5, TILE_SIZE);
  map.exitUnlocked = false;
  map.exitKind = 'end_run';

  ensureMapConnectivity(map);
  return {
    map,
    spawnPoints: [{ x: map.exitX, y: tileToWorldCenter(10, TILE_SIZE) }],
    chestPoints: [],
    ammoPoints: bossAmmoTiles.map(([ax, ay]) => ({
      x: tileToWorldCenter(ax, TILE_SIZE),
      y: tileToWorldCenter(ay, TILE_SIZE),
    })),
    hubInteractables: [],
  };
}

function generateBossArena(rng: RngCarrier, node: BiomeNodeDef): GeneratedWorld {
  if (node.bossId === 'krunked') {
    return generateKrunkedThroneArena(node);
  }
  const width = 42;
  const height = 28;
  const map = createEmptyTileMap(width, height, node.biomeId, TileKind.Floor, TILE_SIZE);

  // Chamfer outer arena corners with destructible rock
  for (let dy = 1; dy <= 3; dy++) {
    for (let dx = 1; dx <= 3; dx++) {
      if (dx + dy <= 4) {
        setTileAt(map, dx, dy, TileKind.WallDestructible, 90);
        setTileAt(map, width - 1 - dx, dy, TileKind.WallDestructible, 90);
        setTileAt(map, dx, height - 1 - dy, TileKind.WallDestructible, 90);
        setTileAt(map, width - 1 - dx, height - 1 - dy, TileKind.WallDestructible, 90);
      }
    }
  }

  // Symmetric destructible cover pillars bosses can smash during charges
  const pillarCoords: Array<[number, number]> = [
    [10, 9], [width - 12, 9],
    [10, height - 11], [width - 12, height - 11],
    [Math.floor(width / 2) - 5, Math.floor(height / 2) - 1],
    [Math.floor(width / 2) + 4, Math.floor(height / 2) - 1],
  ];
  for (const [px, py] of pillarCoords) {
    setTileAt(map, px, py, TileKind.WallDestructible, 75);
    setTileAt(map, px + 1, py, TileKind.WallDestructible, 75);
    setTileAt(map, px, py + 1, TileKind.CoverCrate, 35);
    setTileAt(map, px + 1, py + 1, TileKind.CoverCrate, 35);
  }

  // Optional lava / water accent pools on arena flanks
  if (node.palette.hasLavaLake || node.palette.hasWaterDistort) {
    const hazard = node.palette.hasLavaLake ? TileKind.Lava : TileKind.PitOrWater;
    for (let y = 12; y <= 15; y++) {
      setTileAt(map, 4, y, hazard);
      setTileAt(map, width - 5, y, hazard);
    }
  }

  // Scatter a few destructible crates (strictly spacing explosive barrels away from spawn & clusters)
  const bossSpawnTx = Math.floor(width / 2);
  const bossSpawnTy = height - 5;
  const bossPlacedBarrels: Array<{ tx: number; ty: number }> = [];
  for (let ty = 1; ty < height - 1; ty++) {
    for (let tx = 1; tx < width - 1; tx++) {
      if ((map.tiles[ty * width + tx] as TileKind) === TileKind.CoverCrate && isExplosiveBarrelCoord(tx, ty)) {
        bossPlacedBarrels.push({ tx, ty });
      }
    }
  }
  for (let i = 0; i < 6; i++) {
    const cx = nextInt(rng, 7, width - 8);
    const cy = nextInt(rng, 7, height - 8);
    if (Math.abs(cx - width / 2) > 4) {
      if (isExplosiveBarrelCoord(cx, cy)) {
        if (
          Math.hypot(cx - bossSpawnTx, cy - bossSpawnTy) < 6.5 ||
          bossPlacedBarrels.some((b) => Math.hypot(cx - b.tx, cy - b.ty) < 4.8)
        ) {
          continue;
        }
        bossPlacedBarrels.push({ tx: cx, ty: cy });
      }
      setTileAt(map, cx, cy, TileKind.CoverCrate, 30);
    }
  }

  // Guaranteed perimeter ammo supply crate positions (outside tick-1 spawn magnet radius)
  const bossAmmoTiles: Array<[number, number]> = [
    [6, Math.floor(height / 2)],
    [width - 7, Math.floor(height / 2)],
    [Math.floor(width / 2) - 8, height - 5],
  ];
  for (const [ax, ay] of bossAmmoTiles) {
    setTileAt(map, ax, ay, TileKind.Floor);
  }

  // Boss-arena signature flank hazards (Ice Slicks in Jotunheim, Shock/EMP in Darkcity, Acid/Spores in Lost Temple, Spike Plates in Helheim)
  if (node.biomeId === 'jotunheim') {
    for (let y = 10; y <= 16; y++) {
      if ((map.tiles[y * width + 8] as TileKind) === TileKind.Floor) setTileAt(map, 8, y, TileKind.IceSlick);
      if ((map.tiles[y * width + (width - 9)] as TileKind) === TileKind.Floor) setTileAt(map, width - 9, y, TileKind.IceSlick);
    }
  } else if (node.biomeId === 'darkcity') {
    for (let x = 14; x <= 17; x++) {
      if ((map.tiles[13 * width + x] as TileKind) === TileKind.Floor) setTileAt(map, x, 13, TileKind.ShockGrid);
      if ((map.tiles[13 * width + (width - 1 - x)] as TileKind) === TileKind.Floor) setTileAt(map, width - 1 - x, 13, TileKind.ShockGrid);
    }
    if ((map.tiles[11 * width + 7] as TileKind) === TileKind.Floor) setTileAt(map, 7, 11, TileKind.EmpBarrel, DEFAULT_EMP_BARREL_HP);
    if ((map.tiles[11 * width + (width - 8)] as TileKind) === TileKind.Floor) setTileAt(map, width - 8, 11, TileKind.EmpBarrel, DEFAULT_EMP_BARREL_HP);
  } else if (node.biomeId === 'losttemple') {
    for (const [tx, ty] of [[8, 12], [width - 9, 12], [8, 16], [width - 9, 16]] as const) {
      if ((map.tiles[ty * width + tx] as TileKind) === TileKind.Floor) setTileAt(map, tx, ty, TileKind.SporeVent);
    }
  } else if (node.biomeId === 'helheim') {
    const plates: SpikePlateState[] = [];
    for (const [tx, ty] of [[14, 10], [width - 15, 10], [14, 17], [width - 15, 17]] as const) {
      if ((map.tiles[ty * width + tx] as TileKind) === TileKind.Floor) {
        setTileAt(map, tx, ty, TileKind.SpikePlate);
        plates.push({ tx, ty, armTicks: 0, activeTicks: 0, cooldownTicks: 0 });
      }
    }
    map.spikePlates = plates;
  }

  map.spawnX = tileToWorldCenter(Math.floor(width / 2), TILE_SIZE);
  map.spawnY = tileToWorldCenter(height - 5, TILE_SIZE);
  map.exitX = tileToWorldCenter(Math.floor(width / 2), TILE_SIZE);
  map.exitY = tileToWorldCenter(4, TILE_SIZE);
  map.exitUnlocked = false;

  ensureMapConnectivity(map);
  return {
    map,
    spawnPoints: [{ x: map.exitX, y: tileToWorldCenter(9, TILE_SIZE) }],
    chestPoints: [],
    ammoPoints: bossAmmoTiles.map(([ax, ay]) => ({
      x: tileToWorldCenter(ax, TILE_SIZE),
      y: tileToWorldCenter(ay, TILE_SIZE),
    })),
    hubInteractables: [],
  };
}

function generateSanctuaryRoom(node: BiomeNodeDef): GeneratedWorld {
  const width = 28;
  const height = 20;
  const map = createEmptyTileMap(width, height, node.biomeId, TileKind.Floor, TILE_SIZE);

  // Decorative destructible crates in corners
  const corners: Array<[number, number]> = [
    [4, 4], [5, 4], [width - 5, 4], [width - 6, 4],
    [4, height - 5], [width - 5, height - 5],
  ];
  for (const [cx, cy] of corners) {
    setTileAt(map, cx, cy, TileKind.CoverCrate, 30);
  }

  map.spawnX = tileToWorldCenter(5, TILE_SIZE);
  map.spawnY = tileToWorldCenter(Math.floor(height / 2), TILE_SIZE);
  map.exitX = tileToWorldCenter(width - 5, TILE_SIZE);
  map.exitY = tileToWorldCenter(Math.floor(height / 2), TILE_SIZE);
  map.exitUnlocked = node.nodeType === 'shop' || node.nodeType === 'campfire' || node.nodeType === 'shrine';

  ensureMapConnectivity(map);

  const midX = tileToWorldCenter(Math.floor(width / 2), TILE_SIZE);
  const midY = tileToWorldCenter(Math.floor(height / 2), TILE_SIZE);

  const chestPoints =
    node.nodeType === 'stash'
      ? [
          { x: midX - 44, y: midY - 28 },
          { x: midX, y: midY - 28 },
          { x: midX + 44, y: midY - 28 },
        ]
      : [];

  const spawnPoints =
    node.nodeType === 'stash'
      ? [
          { x: midX - 36, y: midY + 40 },
          { x: midX + 36, y: midY + 40 },
        ]
      : [];

  return {
    map,
    spawnPoints,
    chestPoints,
    ammoPoints: [],
    hubInteractables: [],
  };
}

function generateTrainingRoom(node: BiomeNodeDef): GeneratedWorld {
  const width = 40;
  const height = 24;
  const map = createEmptyTileMap(width, height, node.biomeId, TileKind.Floor, TILE_SIZE);

  // Sculpted perimeter corner chamfers & mid-wall tactical bays so practice lanes read cleanly
  for (let dy = 1; dy <= 3; dy++) {
    for (let dx = 1; dx <= 4; dx++) {
      if (dx + dy <= 5) {
        setTileAt(map, dx, dy, TileKind.WallDestructible, DEFAULT_DESTRUCTIBLE_WALL_HP);
        setTileAt(map, width - 1 - dx, dy, TileKind.WallDestructible, DEFAULT_DESTRUCTIBLE_WALL_HP);
        setTileAt(map, dx, height - 1 - dy, TileKind.WallDestructible, DEFAULT_DESTRUCTIBLE_WALL_HP);
        setTileAt(map, width - 1 - dx, height - 1 - dy, TileKind.WallDestructible, DEFAULT_DESTRUCTIBLE_WALL_HP);
      }
    }
  }
  // North and south wall buttresses framing the west spawn plaza and east exit bay
  for (const bx of [11, 24, 25]) {
    setTileAt(map, bx, 1, TileKind.WallDestructible, DEFAULT_DESTRUCTIBLE_WALL_HP);
    setTileAt(map, bx, 2, TileKind.WallDestructible, DEFAULT_DESTRUCTIBLE_WALL_HP);
    setTileAt(map, bx, height - 2, TileKind.WallDestructible, DEFAULT_DESTRUCTIBLE_WALL_HP);
    setTileAt(map, bx, height - 3, TileKind.WallDestructible, DEFAULT_DESTRUCTIBLE_WALL_HP);
  }

  // Three staggered tactical shooting-range cover bays (destructible stone + crates)
  const northBay: Array<[number, number, TileKind]> = [
    [13, 6, TileKind.WallDestructible],
    [13, 7, TileKind.WallDestructible],
    [14, 6, TileKind.CoverCrate],
    [22, 6, TileKind.CoverCrate],
    [22, 5, TileKind.CoverCrate],
  ];
  const centerBay: Array<[number, number, TileKind]> = [
    [15, 11, TileKind.WallDestructible],
    [15, 12, TileKind.WallDestructible],
    [16, 12, TileKind.CoverCrate],
  ];
  const southBay: Array<[number, number, TileKind]> = [
    [13, 16, TileKind.WallDestructible],
    [13, 17, TileKind.WallDestructible],
    [14, 17, TileKind.CoverCrate],
    [22, 17, TileKind.CoverCrate],
    [23, 17, TileKind.CoverCrate],
  ];
  for (const [tx, ty, kind] of [...northBay, ...centerBay, ...southBay]) {
    setTileAt(
      map,
      tx,
      ty,
      kind,
      kind === TileKind.WallDestructible ? 64 : DEFAULT_COVER_CRATE_HP,
    );
  }

  // Place one deterministic explosive red barrel in the mid-range for safe live blast testing
  barrelSearch: for (let ty = 10; ty <= 14; ty++) {
    for (let tx = 19; tx <= 21; tx++) {
      if (isExplosiveBarrelCoord(tx, ty) && (map.tiles[ty * width + tx] as TileKind) === TileKind.Floor) {
        setTileAt(map, tx, ty, TileKind.CoverCrate, 36);
        break barrelSearch;
      }
    }
  }

  const spawnTx = 8;
  const spawnTy = 11;
  // Always-open glowing emerald Return-to-Hub hatch offset south-west of spawn
  // (dx = -32px, dy = +48px, dist = 57.7px): keeps the vertical emerald beacon pillar
  // completely clear of the player sprite at tick 0 while staying inside EXIT_INTERACT_RADIUS
  // (64px) for immediate [E] exit and well outside EXIT_DWELL_RADIUS (16px).
  const hubReturnTx = 6;
  const hubReturnTy = 14;
  const exitTx = width - 6;
  const exitTy = 11;

  clearCircularPlaza(map, spawnTx, spawnTy, 2.5);
  clearCircularPlaza(map, hubReturnTx, hubReturnTy, 2.2);
  clearCircularPlaza(map, exitTx, exitTy, 2.6);

  map.spawnX = tileToWorldCenter(spawnTx, TILE_SIZE);
  map.spawnY = tileToWorldCenter(spawnTy, TILE_SIZE);
  map.hubReturnX = tileToWorldCenter(hubReturnTx, TILE_SIZE);
  map.hubReturnY = tileToWorldCenter(hubReturnTy, TILE_SIZE);
  map.exitX = tileToWorldCenter(exitTx, TILE_SIZE);
  map.exitY = tileToWorldCenter(exitTy, TILE_SIZE);
  map.exitUnlocked = false;

  enforceOuterBedrock(map);
  ensureMapConnectivity(map);
  ensureSingleWalkableComponent(map);

  const spawnPoints = [
    { x: tileToWorldCenter(18, TILE_SIZE), y: tileToWorldCenter(7, TILE_SIZE) },
    { x: tileToWorldCenter(23, TILE_SIZE), y: tileToWorldCenter(12, TILE_SIZE) },
    { x: tileToWorldCenter(19, TILE_SIZE), y: tileToWorldCenter(16, TILE_SIZE) },
    { x: tileToWorldCenter(28, TILE_SIZE), y: tileToWorldCenter(7, TILE_SIZE) },
    { x: tileToWorldCenter(28, TILE_SIZE), y: tileToWorldCenter(16, TILE_SIZE) },
  ];

  return {
    map,
    spawnPoints,
    chestPoints: [{ x: tileToWorldCenter(28, TILE_SIZE), y: tileToWorldCenter(12, TILE_SIZE) }],
    ammoPoints: [{ x: tileToWorldCenter(11, TILE_SIZE), y: tileToWorldCenter(12, TILE_SIZE) }],
    hubInteractables: [],
  };
}

function isWallTileAt(map: TileMapState, tx: number, ty: number): boolean {
  if (tx < 0 || ty < 0 || tx >= map.width || ty >= map.height) return true;
  const k = map.tiles[ty * map.width + tx] as TileKind;
  return k === TileKind.WallDestructible || k === TileKind.WallBedrock;
}

function clearCircularPlaza(map: TileMapState, cx: number, cy: number, radius: number): void {
  const rCeil = Math.ceil(radius);
  for (let dy = -rCeil; dy <= rCeil; dy++) {
    for (let dx = -rCeil; dx <= rCeil; dx++) {
      if (Math.hypot(dx, dy) > radius) continue;
      const tx = cx + dx;
      const ty = cy + dy;
      if (tx < 2 || ty < 2 || tx >= map.width - 2 || ty >= map.height - 2) continue;
      setTileAt(map, tx, ty, TileKind.Floor);
    }
  }
}

function pickSpacedTiles(
  rng: RngCarrier,
  primary: ReadonlyArray<{ tx: number; ty: number }>,
  fallback: ReadonlyArray<{ tx: number; ty: number }>,
  count: number,
  minDist: number,
  avoid: ReadonlyArray<{ tx: number; ty: number }> = [],
  avoidDist = 0,
): Array<{ tx: number; ty: number }> {
  const chosen: Array<{ tx: number; ty: number }> = [];
  const pools = [primary, fallback];
  const distScales = [1.0, 0.72, 0.48, 0];

  for (const scale of distScales) {
    const reqSelf = minDist * scale;
    const reqAvoid = avoidDist * Math.max(0.5, scale);
    for (const pool of pools) {
      if (chosen.length >= count || pool.length === 0) continue;
      const attempts = Math.min(pool.length * 3, 240);
      for (let a = 0; a < attempts && chosen.length < count; a++) {
        const cand = pool[nextInt(rng, 0, pool.length - 1)];
        let ok = true;
        for (let i = 0; i < chosen.length; i++) {
          if (Math.hypot(cand.tx - chosen[i].tx, cand.ty - chosen[i].ty) < reqSelf) {
            ok = false;
            break;
          }
        }
        if (!ok) continue;
        if (reqAvoid > 0) {
          for (let i = 0; i < avoid.length; i++) {
            if (Math.hypot(cand.tx - avoid[i].tx, cand.ty - avoid[i].ty) < reqAvoid) {
              ok = false;
              break;
            }
          }
        }
        if (ok) chosen.push(cand);
      }
    }
    if (chosen.length >= count) break;
  }
  return chosen;
}

// Strictly chunky (>= 2 tiles thick along every arm) destructible rock island masses
// so procedural carving never introduces flimsy 1-tile-wide wall slivers.
const ISLAND_SHAPES: ReadonlyArray<ReadonlyArray<readonly [number, number]>> = [
  // 2x2 destructible bastion pillar (4 tiles)
  [
    [0, 0], [1, 0],
    [0, 1], [1, 1],
  ],
  // 3x2 canyon rib divider (6 tiles)
  [
    [0, 0], [1, 0], [2, 0],
    [0, 1], [1, 1], [2, 1],
  ],
  // 2x3 vertical chokepoint pier (6 tiles)
  [
    [0, 0], [1, 0],
    [0, 1], [1, 1],
    [0, 2], [1, 2],
  ],
  // 4x2 heavy canyon spine (8 tiles)
  [
    [0, 0], [1, 0], [2, 0], [3, 0],
    [0, 1], [1, 1], [2, 1], [3, 1],
  ],
  // 2x4 vertical monolith divider (8 tiles)
  [
    [0, 0], [1, 0],
    [0, 1], [1, 1],
    [0, 2], [1, 2],
    [0, 3], [1, 3],
  ],
  // Notched 3x3 organic rock mesas (8 tiles each, zero 1-tile arms)
  [
    [0, 0], [1, 0],
    [0, 1], [1, 1], [2, 1],
    [0, 2], [1, 2], [2, 2],
  ],
  [
    [1, 0], [2, 0],
    [0, 1], [1, 1], [2, 1],
    [0, 2], [1, 2], [2, 2],
  ],
  [
    [0, 0], [1, 0], [2, 0],
    [0, 1], [1, 1], [2, 1],
    [0, 2], [1, 2],
  ],
  [
    [0, 0], [1, 0], [2, 0],
    [0, 1], [1, 1], [2, 1],
    [1, 2], [2, 2],
  ],
];

const BARRICADE_SHAPES: ReadonlyArray<ReadonlyArray<readonly [number, number]>> = [
  [[0, 0], [1, 0]],
  [[0, 0], [0, 1]],
  [[0, 0], [1, 0], [0, 1]],
  [[0, 0], [1, 0], [1, 1]],
  [[0, 0], [0, 1], [1, 1]],
  [[0, 0], [1, 0]],
  [[0, 0], [0, 1]],
];

const CARDINAL_DIRS: ReadonlyArray<readonly [number, number]> = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

function carveOrganicEllipse(
  map: TileMapState,
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  blockedMask?: Uint8Array,
): void {
  const rxCeil = Math.ceil(rx);
  const ryCeil = Math.ceil(ry);
  const invRxSq = 1 / Math.max(0.25, rx * rx);
  const invRySq = 1 / Math.max(0.25, ry * ry);
  for (let dy = -ryCeil; dy <= ryCeil; dy++) {
    const ty = cy + dy;
    if (ty < 2 || ty >= map.height - 2) continue;
    for (let dx = -rxCeil; dx <= rxCeil; dx++) {
      const tx = cx + dx;
      if (tx < 2 || tx >= map.width - 2) continue;
      if (dx * dx * invRxSq + dy * dy * invRySq > 1.06) continue;
      const idx = ty * map.width + tx;
      if (blockedMask && blockedMask[idx]) continue;
      setTileAt(map, tx, ty, TileKind.Floor);
    }
  }
}

function carveWindingTunnel(
  rng: RngCarrier,
  map: TileMapState,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  radius: number,
): void {
  let cx = Math.max(3, Math.min(map.width - 4, Math.round(x0)));
  let cy = Math.max(3, Math.min(map.height - 4, Math.round(y0)));
  const tx = Math.max(3, Math.min(map.width - 4, Math.round(x1)));
  const ty = Math.max(3, Math.min(map.height - 4, Math.round(y1)));
  const maxSteps = (map.width + map.height) * 3;

  for (let step = 0; step < maxSteps; step++) {
    carveOrganicEllipse(map, cx, cy, radius, radius);
    if (cx === tx && cy === ty) break;

    const dx = tx - cx;
    const dy = ty - cy;
    let nx = cx;
    let ny = cy;
    if (chance(rng, 0.74)) {
      if (Math.abs(dx) > Math.abs(dy) || (Math.abs(dx) === Math.abs(dy) && chance(rng, 0.5))) {
        nx += Math.sign(dx);
      } else {
        ny += Math.sign(dy);
      }
    } else {
      const [wx, wy] = CARDINAL_DIRS[nextInt(rng, 0, 3)];
      nx += wx;
      ny += wy;
    }
    cx = Math.max(3, Math.min(map.width - 4, nx));
    cy = Math.max(3, Math.min(map.height - 4, ny));
  }
}

function measureCarveRatios(map: TileMapState): {
  nonWallCount: number;
  walkableCount: number;
  interiorRatio: number;
  bboxRatio: number;
  walkableBboxRatio: number;
  minTx: number;
  maxTx: number;
  minTy: number;
  maxTy: number;
} {
  const { width, height, tiles } = map;
  let nonWallCount = 0;
  let walkableCount = 0;
  let minTx = width;
  let maxTx = -1;
  let minTy = height;
  let maxTy = -1;

  for (let ty = 1; ty < height - 1; ty++) {
    const rowOff = ty * width;
    for (let tx = 1; tx < width - 1; tx++) {
      const k = tiles[rowOff + tx] as TileKind;
      if (k !== TileKind.WallDestructible && k !== TileKind.WallBedrock) {
        nonWallCount += 1;
        if (isWalkableTile(k)) walkableCount += 1;
        if (tx < minTx) minTx = tx;
        if (tx > maxTx) maxTx = tx;
        if (ty < minTy) minTy = ty;
        if (ty > maxTy) maxTy = ty;
      }
    }
  }
  const interiorTiles = Math.max(1, (width - 2) * (height - 2));
  const bboxTiles =
    maxTx >= minTx && maxTy >= minTy
      ? Math.max(1, (maxTx - minTx + 1) * (maxTy - minTy + 1))
      : interiorTiles;
  return {
    nonWallCount,
    walkableCount,
    interiorRatio: nonWallCount / interiorTiles,
    bboxRatio: nonWallCount / bboxTiles,
    walkableBboxRatio: walkableCount / bboxTiles,
    minTx,
    maxTx,
    minTy,
    maxTy,
  };
}

function canPlaceInteriorIsland(
  map: TileMapState,
  ax: number,
  ay: number,
  shape: ReadonlyArray<readonly [number, number]>,
  spawnTx: number,
  spawnTy: number,
  exitTx: number,
  exitTy: number,
  margin: number,
  existingIslands: ReadonlyArray<{ tx: number; ty: number }>,
  minIslandSpacing: number,
): boolean {
  const { width, height, tiles } = map;
  if (existingIslands.some((c) => Math.hypot(ax + 1 - c.tx, ay + 1 - c.ty) < minIslandSpacing)) {
    return false;
  }
  for (let i = 0; i < shape.length; i++) {
    const tx = ax + shape[i][0];
    const ty = ay + shape[i][1];
    // Stay well detached from perimeter walls so outer border never fuses onto the island
    if (tx < 4 || ty < 4 || tx >= width - 4 || ty >= height - 4) return false;
    if (Math.hypot(tx - spawnTx, ty - spawnTy) < 5.7) return false;
    if (Math.hypot(tx - exitTx, ty - exitTy) < 3.8) return false;
  }
  for (let i = 0; i < shape.length; i++) {
    const bx = ax + shape[i][0];
    const by = ay + shape[i][1];
    for (let dy = -margin; dy <= margin; dy++) {
      for (let dx = -margin; dx <= margin; dx++) {
        const nx = bx + dx;
        const ny = by + dy;
        if (nx < 2 || ny < 2 || nx >= width - 2 || ny >= height - 2) return false;
        if ((tiles[ny * width + nx] as TileKind) !== TileKind.Floor) return false;
      }
    }
  }
  return true;
}

function stampInteriorIsland(
  map: TileMapState,
  ax: number,
  ay: number,
  shape: ReadonlyArray<readonly [number, number]>,
  islandMask: Uint8Array,
  hp = DEFAULT_DESTRUCTIBLE_WALL_HP,
): { tx: number; ty: number } {
  let sumX = 0;
  let sumY = 0;
  for (let i = 0; i < shape.length; i++) {
    const tx = ax + shape[i][0];
    const ty = ay + shape[i][1];
    setTileAt(map, tx, ty, TileKind.WallDestructible, hp);
    sumX += tx;
    sumY += ty;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const mx = tx + dx;
        const my = ty + dy;
        if (mx >= 0 && my >= 0 && mx < map.width && my < map.height) {
          islandMask[my * map.width + mx] = 1;
        }
      }
    }
  }
  return { tx: sumX / shape.length, ty: sumY / shape.length };
}

function removeSingleTileWallSpecks(map: TileMapState): void {
  const { width, height, tiles } = map;
  for (let ty = 2; ty < height - 2; ty++) {
    for (let tx = 2; tx < width - 2; tx++) {
      const idx = ty * width + tx;
      if ((tiles[idx] as TileKind) !== TileKind.WallDestructible) continue;
      if (
        isWalkableTile(tiles[idx - 1] as TileKind) &&
        isWalkableTile(tiles[idx + 1] as TileKind) &&
        isWalkableTile(tiles[idx - width] as TileKind) &&
        isWalkableTile(tiles[idx + width] as TileKind)
      ) {
        setTileAt(map, tx, ty, TileKind.Floor);
      }
    }
  }
}

function countWalkableNeighbors8(map: TileMapState, tx: number, ty: number): number {
  let count = 0;
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      if (dx === 0 && dy === 0) continue;
      const nx = tx + dx;
      const ny = ty + dy;
      if (nx <= 0 || ny <= 0 || nx >= map.width - 1 || ny >= map.height - 1) continue;
      if (isWalkableTile(map.tiles[ny * map.width + nx] as TileKind)) count += 1;
    }
  }
  return count;
}

function generateCombatDungeon(rng: RngCarrier, node: BiomeNodeDef): GeneratedWorld {
  const isArena = node.nodeType === 'arena';
  const rc = Math.max(1, Math.min(4, node.roomCount || 2));
  const width = isArena ? 44 : 44 + rc * 3;
  const height = isArena ? 26 : 27 + rc * 2;

  // Begin packed with destructible rock/masonry so Nuclear Throne-style brush walkers
  // carve authentic irregular caverns, canyons, loops, and breachable interior dividers.
  const map = createEmptyTileMap(
    width,
    height,
    node.biomeId,
    TileKind.WallDestructible,
    TILE_SIZE,
  );
  const islandMask = new Uint8Array(width * height);
  const placedIslands: Array<{ tx: number; ty: number }> = [];
  const placedClusters: Array<{ tx: number; ty: number }> = [];
  const flipY = chance(rng, 0.5) ? 1 : -1;
  const clampX = (v: number): number => Math.max(4, Math.min(width - 5, Math.round(v)));
  const clampY = (v: number): number => Math.max(4, Math.min(height - 5, Math.round(v)));
  const mapYFrac = (f: number): number => {
    const mapped = flipY === 1 ? f : 1 - f;
    return clampY(2 + mapped * (height - 5));
  };

  let spawnTx: number;
  let spawnTy: number;
  let exitTx: number;
  let exitTy: number;
  const lobes: Array<{ tx: number; ty: number }> = [];

  if (isArena) {
    const midX = Math.floor(width / 2);
    const midY = Math.floor(height / 2);
    spawnTx = 8;
    spawnTy = Math.max(7, Math.min(height - 8, midY + nextInt(rng, -2, 2)));
    exitTx = width - 9;
    exitTy = Math.max(7, Math.min(height - 8, midY + nextInt(rng, -2, 2)));

    // Tight clover/coliseum perimeter ring + compact central brawling pocket framed by chunky pillars
    const ringCount = 6;
    const phase = nextInt(rng, 0, 314) / 100;
    for (let i = 0; i < ringCount; i++) {
      const ang = (i / ringCount) * Math.PI * 2 + phase * 0.22;
      const wobble = 0.92 + ((i % 2 === 0 ? 1 : -1) * nextInt(rng, 2, 7)) / 100;
      const lx = clampX(midX + Math.cos(ang) * (width * 0.39) * wobble);
      const ly = clampY(midY + Math.sin(ang) * (height * 0.36) * wobble);
      lobes.push({ tx: lx, ty: ly });
      carveOrganicEllipse(map, lx, ly, nextInt(rng, 22, 28) / 10, nextInt(rng, 18, 23) / 10);
    }
    for (let i = 0; i < lobes.length; i++) {
      const a = lobes[i];
      const b = lobes[(i + 1) % lobes.length];
      carveWindingTunnel(rng, map, a.tx, a.ty, b.tx, b.ty, 1.32);
    }
    carveOrganicEllipse(map, midX, midY, 3.3, 2.5);
    carveWindingTunnel(rng, map, spawnTx, spawnTy, midX, midY, 1.35);
    carveWindingTunnel(rng, map, midX, midY, exitTx, exitTy, 1.35);
    carveWindingTunnel(rng, map, midX, clampY(5), midX, clampY(height - 6), 1.25);
  } else {
    // 4 distinct tight interlocking cavern silhouettes (3-5 compact combat chambers separated by thick rock)
    const archetype = nextInt(rng, 0, 3);
    spawnTx = nextInt(rng, 7, 9);
    exitTx = width - 1 - nextInt(rng, 7, 9);

    if (archetype === 0) {
      // Snaking S-curve warren with twin flanking ambush pockets
      spawnTy = Math.max(7, Math.min(height - 8, mapYFrac(0.27 + nextInt(rng, -4, 4) / 100)));
      exitTy = Math.max(7, Math.min(height - 8, mapYFrac(0.73 + nextInt(rng, -4, 4) / 100)));
      lobes.push(
        { tx: spawnTx, ty: spawnTy },
        { tx: clampX(width * 0.36), ty: mapYFrac(0.19) },
        { tx: clampX(width * 0.72), ty: mapYFrac(0.24) },
        { tx: clampX(width * 0.28), ty: mapYFrac(0.78) },
        { tx: clampX(width * 0.62), ty: mapYFrac(0.8) },
        { tx: clampX(width * 0.5), ty: mapYFrac(0.5 + nextInt(rng, -6, 6) / 100) },
        { tx: exitTx, ty: exitTy },
      );
    } else if (archetype === 1) {
      // Twin-lane forked cavern loop framing heavy breachable central mesas
      spawnTy = Math.max(7, Math.min(height - 8, mapYFrac(0.5 + nextInt(rng, -7, 7) / 100)));
      exitTy = Math.max(7, Math.min(height - 8, mapYFrac(0.5 + nextInt(rng, -7, 7) / 100)));
      lobes.push(
        { tx: spawnTx, ty: spawnTy },
        { tx: clampX(width * 0.35), ty: mapYFrac(0.18) },
        { tx: clampX(width * 0.68), ty: mapYFrac(0.19) },
        { tx: clampX(width * 0.35), ty: mapYFrac(0.82) },
        { tx: clampX(width * 0.68), ty: mapYFrac(0.81) },
        { tx: clampX(width * 0.51), ty: mapYFrac(0.5 + nextInt(rng, -7, 7) / 100) },
        { tx: exitTx, ty: exitTy },
      );
    } else if (archetype === 2) {
      // Outer mesa ring cavern with tight cross-cut choke chamber
      spawnTy = Math.max(7, Math.min(height - 8, mapYFrac(0.56 + nextInt(rng, -6, 6) / 100)));
      exitTy = Math.max(7, Math.min(height - 8, mapYFrac(0.42 + nextInt(rng, -6, 6) / 100)));
      lobes.push(
        { tx: spawnTx, ty: spawnTy },
        { tx: clampX(width * 0.28), ty: mapYFrac(0.18) },
        { tx: clampX(width * 0.58), ty: mapYFrac(0.17) },
        { tx: clampX(width * 0.78), ty: mapYFrac(0.24) },
        { tx: exitTx, ty: exitTy },
        { tx: clampX(width * 0.72), ty: mapYFrac(0.82) },
        { tx: clampX(width * 0.4), ty: mapYFrac(0.82) },
      );
    } else {
      // Offset spine tunnel with recessed north/south flank alcoves
      spawnTy = Math.max(7, Math.min(height - 8, mapYFrac(0.68 + nextInt(rng, -5, 5) / 100)));
      exitTy = Math.max(7, Math.min(height - 8, mapYFrac(0.32 + nextInt(rng, -5, 5) / 100)));
      lobes.push(
        { tx: spawnTx, ty: spawnTy },
        { tx: clampX(width * 0.34), ty: mapYFrac(0.54) },
        { tx: clampX(width * 0.64), ty: mapYFrac(0.45) },
        { tx: exitTx, ty: exitTy },
        { tx: clampX(width * 0.44), ty: mapYFrac(0.17) },
        { tx: clampX(width * 0.58), ty: mapYFrac(0.83) },
        { tx: clampX(width * 0.24), ty: mapYFrac(0.23) },
      );
    }

    // Stamp snug irregular pocket chambers (zero sprawling open halls)
    for (let i = 0; i < lobes.length; i++) {
      const l = lobes[i];
      const rx = nextInt(rng, 22, 30) / 10;
      const ry = nextInt(rng, 18, 25) / 10;
      carveOrganicEllipse(map, l.tx, l.ty, rx, ry);
      const ox = nextInt(rng, -1, 1);
      const oy = nextInt(rng, -1, 1);
      carveOrganicEllipse(
        map,
        Math.max(3, Math.min(width - 4, l.tx + ox)),
        Math.max(3, Math.min(height - 4, l.ty + oy)),
        Math.max(1.6, rx * 0.72),
        Math.max(1.5, ry * 0.74),
      );
    }

    // Connect pockets with snug 2.5-3.5 tile winding tunnels forming thick-walled flanking loops
    const edges: ReadonlyArray<readonly [number, number]> =
      archetype === 0
        ? [[0, 1], [1, 2], [2, 6], [0, 3], [3, 4], [4, 6], [1, 5], [5, 4]]
        : archetype === 1
          ? [[0, 1], [1, 2], [2, 6], [0, 3], [3, 4], [4, 6], [1, 5], [5, 4]]
          : archetype === 2
            ? [[0, 1], [1, 2], [2, 3], [3, 4], [4, 5], [5, 6], [6, 0], [2, 6]]
            : [[0, 1], [1, 2], [2, 3], [1, 4], [4, 2], [1, 5], [5, 3], [0, 6], [6, 4]];
    for (const [ia, ib] of edges) {
      const a = lobes[ia];
      const b = lobes[ib];
      if (!a || !b) continue;
      carveWindingTunnel(rng, map, a.tx, a.ty, b.tx, b.ty, nextInt(rng, 12, 15) / 10);
    }

    // Short constrained drunkard's walkers carve rugged side alcoves without inflating open fill
    const targetInitialBbox = nextInt(rng, 41, 46) / 100;
    const walkerCount = 3 + Math.floor(rc / 2);
    for (let w = 0; w < walkerCount; w++) {
      if (measureCarveRatios(map).walkableBboxRatio >= targetInitialBbox) break;
      const origin = lobes[nextInt(rng, 0, lobes.length - 1)];
      let wx = origin.tx;
      let wy = origin.ty;
      let dirIdx = nextInt(rng, 0, 3);
      const steps = nextInt(rng, 6, 11);
      for (let s = 0; s < steps; s++) {
        if (chance(rng, 0.45)) {
          dirIdx = nextInt(rng, 0, 3);
        }
        const [dx, dy] = CARDINAL_DIRS[dirIdx];
        wx = Math.max(3, Math.min(width - 4, wx + dx * 2));
        wy = Math.max(3, Math.min(height - 4, wy + dy * 2));
        const br = chance(rng, 0.35) ? 1.42 : 1.24;
        carveOrganicEllipse(map, wx, wy, br, br);
        if (s % 3 === 2 && measureCarveRatios(map).walkableBboxRatio >= targetInitialBbox) break;
      }
    }
  }

  // Guarantee clean spawn breathing plaza (>= 4.5 tiles clear) & exit pocket (>= 2.5 tiles)
  clearCircularPlaza(map, spawnTx, spawnTy, 4.65);
  clearCircularPlaza(map, exitTx, exitTy, 2.55);

  map.spawnX = tileToWorldCenter(spawnTx, TILE_SIZE);
  map.spawnY = tileToWorldCenter(spawnTy, TILE_SIZE);
  map.exitX = tileToWorldCenter(exitTx, TILE_SIZE);
  map.exitY = tileToWorldCenter(exitTy, TILE_SIZE);

  // Clean awkward 1-tile-wide wall slivers before counting/ensuring chunky interior rock islands
  thickenAndCleanWallSlivers(map, spawnTx, spawnTy, exitTx, exitTy, 2);

  // Stamp distinct chunky (>= 2 tiles thick) breachable interior wall islands where chambers allow
  const desiredIslands = isArena ? 4 : Math.min(7, 4 + Math.floor(rc / 2));
  const tryStampIslands = (goal: number, margin: number, spacing: number, attempts: number): void => {
    for (let a = 0; a < attempts && placedIslands.length < goal; a++) {
      const shape = ISLAND_SHAPES[nextInt(rng, 0, ISLAND_SHAPES.length - 1)];
      const ax = nextInt(rng, 4, width - 7);
      const ay = nextInt(rng, 4, height - 7);
      if (
        !canPlaceInteriorIsland(
          map,
          ax,
          ay,
          shape,
          spawnTx,
          spawnTy,
          exitTx,
          exitTy,
          margin,
          placedIslands,
          spacing,
        )
      ) {
        continue;
      }
      const center = stampInteriorIsland(map, ax, ay, shape, islandMask, DEFAULT_DESTRUCTIBLE_WALL_HP);
      placedIslands.push(center);
      placedClusters.push({ tx: Math.round(center.tx), ty: Math.round(center.ty) });
    }
  };
  tryStampIslands(desiredIslands, 1, 5.4, 240);

  // Guarantee >= 4 chunky detached interior wall islands (>= 4 tiles each) across tight caverns
  const minRequiredIslands = 4;
  for (let a = 0; a < 240 && countInteriorWallIslands(map, 4) < minRequiredIslands; a++) {
    const ax = nextInt(rng, 5, width - 8);
    const ay = nextInt(rng, 5, height - 8);
    if (Math.hypot(ax + 0.5 - spawnTx, ay + 0.5 - spawnTy) < 6.4) continue;
    if (Math.hypot(ax + 0.5 - exitTx, ay + 0.5 - exitTy) < 4.4) continue;
    if (placedIslands.some((c) => Math.hypot(ax + 0.5 - c.tx, ay + 0.5 - c.ty) < 5.8)) continue;
    // Prefer candidates sitting adjacent to existing carved cavern space so the ring stays compact
    let touchesCarved = false;
    for (let dy = -2; dy <= 3 && !touchesCarved; dy++) {
      for (let dx = -2; dx <= 3; dx++) {
        if (isWalkableTile(map.tiles[(ay + dy) * width + (ax + dx)] as TileKind)) {
          touchesCarved = true;
          break;
        }
      }
    }
    if (!touchesCarved && a < 160) continue;
    const before: Array<[number, number, TileKind]> = [];
    for (let dy = -1; dy <= 2; dy++) {
      for (let dx = -1; dx <= 2; dx++) {
        const tx = ax + dx;
        const ty = ay + dy;
        if (tx >= 2 && ty >= 2 && tx < width - 2 && ty < height - 2) {
          before.push([tx, ty, map.tiles[ty * width + tx] as TileKind]);
          if (!islandMask[ty * width + tx]) {
            setTileAt(map, tx, ty, TileKind.Floor);
          }
        }
      }
    }
    const pillar = ISLAND_SHAPES[0];
    if (canPlaceInteriorIsland(map, ax, ay, pillar, spawnTx, spawnTy, exitTx, exitTy, 1, placedIslands, 5.2)) {
      const center = stampInteriorIsland(map, ax, ay, pillar, islandMask, DEFAULT_DESTRUCTIBLE_WALL_HP);
      if (verifyMapConnectivity(map)) {
        placedIslands.push(center);
        placedClusters.push({ tx: Math.round(center.tx), ty: Math.round(center.ty) });
      } else {
        for (const [tx, ty, prev] of before) setTileAt(map, tx, ty, prev);
      }
    } else {
      for (const [tx, ty, prev] of before) setTileAt(map, tx, ty, prev);
    }
  }

  // Fallback wider 2-tile flanking loop carve only if dense rock still fell shy of 4 chunky islands
  for (let a = 0; a < 160 && countInteriorWallIslands(map, 4) < minRequiredIslands; a++) {
    const ax = nextInt(rng, 6, width - 8);
    const ay = nextInt(rng, 6, height - 8);
    if (Math.hypot(ax + 0.5 - spawnTx, ay + 0.5 - spawnTy) < 6.4) continue;
    if (Math.hypot(ax + 0.5 - exitTx, ay + 0.5 - exitTy) < 4.4) continue;
    if (placedIslands.some((c) => Math.hypot(ax + 0.5 - c.tx, ay + 0.5 - c.ty) < 5.6)) continue;
    for (let dy = -2; dy <= 3; dy++) {
      for (let dx = -2; dx <= 3; dx++) {
        const tx = ax + dx;
        const ty = ay + dy;
        if (tx >= 2 && ty >= 2 && tx < width - 2 && ty < height - 2 && !islandMask[ty * width + tx]) {
          setTileAt(map, tx, ty, TileKind.Floor);
        }
      }
    }
    const pillar = ISLAND_SHAPES[0];
    if (canPlaceInteriorIsland(map, ax, ay, pillar, spawnTx, spawnTy, exitTx, exitTy, 1, placedIslands, 5.0)) {
      const center = stampInteriorIsland(map, ax, ay, pillar, islandMask, DEFAULT_DESTRUCTIBLE_WALL_HP);
      placedIslands.push(center);
      placedClusters.push({ tx: Math.round(center.tx), ty: Math.round(center.ty) });
    }
  }

  // Enforce single connected BFS component before balancing tight cavern bbox fill ratio
  enforceOuterBedrock(map);
  ensureMapConnectivity(map);
  ensureSingleWalkableComponent(map);

  // Target tight claustrophobic Nuclear Throne / tactical cavern bbox fill ratio: 0.42–0.49
  const minTargetBbox = 0.42;
  const maxTargetBbox = 0.49;

  for (let iter = 0; iter < 36; iter++) {
    const stats = measureCarveRatios(map);
    if (stats.walkableBboxRatio >= minTargetBbox) break;
    const reachableNow = computeReachableMask(map);
    const frontier: Array<{ tx: number; ty: number }> = [];
    const xLo = Math.max(3, stats.minTx + 1);
    const xHi = Math.min(width - 4, stats.maxTx - 1);
    const yLo = Math.max(3, stats.minTy + 1);
    const yHi = Math.min(height - 4, stats.maxTy - 1);
    for (let ty = yLo; ty <= yHi; ty++) {
      for (let tx = xLo; tx <= xHi; tx++) {
        const idx = ty * width + tx;
        if (!reachableNow[idx] || islandMask[idx]) continue;
        if (
          isWallTileAt(map, tx + 1, ty) ||
          isWallTileAt(map, tx - 1, ty) ||
          isWallTileAt(map, tx, ty + 1) ||
          isWallTileAt(map, tx, ty - 1)
        ) {
          frontier.push({ tx, ty });
        }
      }
    }
    if (frontier.length === 0) break;
    let cur = frontier[nextInt(rng, 0, frontier.length - 1)];
    for (let s = 0; s < 4; s++) {
      carveOrganicEllipse(map, cur.tx, cur.ty, 1.32, 1.32, islandMask);
      const [dx, dy] = CARDINAL_DIRS[nextInt(rng, 0, 3)];
      cur = {
        tx: Math.max(xLo, Math.min(xHi, cur.tx + dx)),
        ty: Math.max(yLo, Math.min(yHi, cur.ty + dy)),
      };
    }
  }

  for (let iter = 0; iter < 90; iter++) {
    const stats = measureCarveRatios(map);
    if (stats.bboxRatio <= maxTargetBbox && stats.walkableBboxRatio <= maxTargetBbox) break;
    const prevCount = placedIslands.length;
    tryStampIslands(prevCount + 1, 1, 4.8, 36);
    if (placedIslands.length > prevCount) continue;

    // Thicken an interior or perimeter rock face inward with a chunky 2x2 or 3x2 rock block
    const bw = chance(rng, 0.5) ? 2 : 3;
    const bh = bw === 2 && chance(rng, 0.5) ? 3 : 2;
    const bx = nextInt(rng, Math.max(2, stats.minTx), Math.min(width - 3 - bw, stats.maxTx));
    const by = nextInt(rng, Math.max(2, stats.minTy), Math.min(height - 3 - bh, stats.maxTy));
    let touchesWall = false;
    let floorReplaced = 0;
    let ok = true;
    for (let dy = 0; dy < bh && ok; dy++) {
      for (let dx = 0; dx < bw; dx++) {
        const tx = bx + dx;
        const ty = by + dy;
        if (Math.hypot(tx - spawnTx, ty - spawnTy) < 5.3 || Math.hypot(tx - exitTx, ty - exitTy) < 3.2) {
          ok = false;
          break;
        }
        if (isWalkableTile(map.tiles[ty * width + tx] as TileKind)) {
          floorReplaced += 1;
        }
        if (
          isWallTileAt(map, tx - 1, ty) ||
          isWallTileAt(map, tx + 1, ty) ||
          isWallTileAt(map, tx, ty - 1) ||
          isWallTileAt(map, tx, ty + 1)
        ) {
          touchesWall = true;
        }
      }
    }
    if (!ok || !touchesWall || floorReplaced < 2) continue;

    const snapshot: Array<[number, number, TileKind]> = [];
    for (let dy = 0; dy < bh; dy++) {
      for (let dx = 0; dx < bw; dx++) {
        const tx = bx + dx;
        const ty = by + dy;
        snapshot.push([tx, ty, map.tiles[ty * width + tx] as TileKind]);
        setTileAt(map, tx, ty, TileKind.WallDestructible, DEFAULT_DESTRUCTIBLE_WALL_HP);
      }
    }
    const nextStats = measureCarveRatios(map);
    const keepConnected = verifyMapConnectivity(map) && countInteriorWallIslands(map, 4) >= minRequiredIslands;
    if (!keepConnected || nextStats.walkableBboxRatio < minTargetBbox - 0.02) {
      for (const [tx, ty, prev] of snapshot) {
        setTileAt(map, tx, ty, prev);
      }
      continue;
    }
    // Also reject stamping if it disconnected a large playable pocket
    const reachAfter = computeReachableMask(map);
    let unreachableFloor = 0;
    for (let ty = 1; ty < height - 1; ty++) {
      const rowOff = ty * width;
      for (let tx = 1; tx < width - 1; tx++) {
        const idx = rowOff + tx;
        if (!reachAfter[idx] && isWalkableTile(map.tiles[idx] as TileKind)) {
          unreachableFloor += 1;
        }
      }
    }
    if (unreachableFloor > 8) {
      for (const [tx, ty, prev] of snapshot) {
        setTileAt(map, tx, ty, prev);
      }
    } else if (unreachableFloor > 0) {
      ensureSingleWalkableComponent(map);
    }
  }

  // Final wall-sliver cleanup (keeping >= 4 chunky islands intact) + spawn/exit clearances + single BFS component
  const preSliverTiles = map.tiles.slice();
  const preSliverHp = map.tileHp.slice();
  const preSliverMaxHp = map.tileMaxHp.slice();
  thickenAndCleanWallSlivers(map, spawnTx, spawnTy, exitTx, exitTy, 1);
  removeSingleTileWallSpecks(map);
  if (countInteriorWallIslands(map, 4) < minRequiredIslands) {
    map.tiles.set(preSliverTiles);
    map.tileHp.set(preSliverHp);
    map.tileMaxHp.set(preSliverMaxHp);
    removeSingleTileWallSpecks(map);
  }
  clearCircularPlaza(map, spawnTx, spawnTy, 4.65);
  clearCircularPlaza(map, exitTx, exitTy, 2.55);
  enforceOuterBedrock(map);
  ensureMapConnectivity(map);
  ensureSingleWalkableComponent(map);
  // Final safety check in case plaza clearing merged a border-adjacent pillar
  for (let a = 0; a < 120 && countInteriorWallIslands(map, 4) < minRequiredIslands; a++) {
    const ax = nextInt(rng, 5, width - 8);
    const ay = nextInt(rng, 5, height - 8);
    if (Math.hypot(ax + 0.5 - spawnTx, ay + 0.5 - spawnTy) < 6.4) continue;
    if (Math.hypot(ax + 0.5 - exitTx, ay + 0.5 - exitTy) < 4.4) continue;
    if (placedIslands.some((c) => Math.hypot(ax + 0.5 - c.tx, ay + 0.5 - c.ty) < 5.0)) continue;
    for (let dy = -1; dy <= 2; dy++) {
      for (let dx = -1; dx <= 2; dx++) {
        const tx = ax + dx;
        const ty = ay + dy;
        if (tx >= 2 && ty >= 2 && tx < width - 2 && ty < height - 2 && !islandMask[ty * width + tx]) {
          setTileAt(map, tx, ty, TileKind.Floor);
        }
      }
    }
    const pillar = ISLAND_SHAPES[0];
    if (canPlaceInteriorIsland(map, ax, ay, pillar, spawnTx, spawnTy, exitTx, exitTy, 1, placedIslands, 4.8)) {
      const center = stampInteriorIsland(map, ax, ay, pillar, islandMask, DEFAULT_DESTRUCTIBLE_WALL_HP);
      placedIslands.push(center);
      placedClusters.push({ tx: Math.round(center.tx), ty: Math.round(center.ty) });
      ensureSingleWalkableComponent(map);
    }
  }

  // Pre-select distinct enemy pocket anchors guarding carved islands and canyon flanks
  const preReachable = computeReachableMask(map);
  const preSightline: Array<{ tx: number; ty: number }> = [];
  const preFallback: Array<{ tx: number; ty: number }> = [];
  for (let ty = 3; ty < height - 3; ty++) {
    for (let tx = 3; tx < width - 3; tx++) {
      const idx = ty * width + tx;
      if (!preReachable[idx] || (map.tiles[idx] as TileKind) !== TileKind.Floor) continue;
      const distSpawn = Math.hypot(tx - spawnTx, ty - spawnTy);
      if (distSpawn < 7.8) continue;
      const pt = { tx, ty };
      preFallback.push(pt);
      if (!isWallTileAt(map, tx, ty + 1)) preSightline.push(pt);
    }
  }
  const pocketCount = isArena ? 3 : rc <= 1 ? 3 : 4;
  const nearIslandPocketCandidates =
    placedIslands.length > 0
      ? preSightline.filter((pt) =>
          placedIslands.some((isl) => {
            const d = Math.hypot(pt.tx - isl.tx, pt.ty - isl.ty);
            return d >= 2.2 && d <= 5.2;
          }),
        )
      : preSightline;
  const pocketCenters = pickSpacedTiles(
    rng,
    nearIslandPocketCandidates.length >= pocketCount ? nearIslandPocketCandidates : preSightline,
    preFallback,
    pocketCount,
    9.0,
  ).sort((a, b) => a.tx - b.tx);

  // Cluster 2-3 tile destructible CoverCrate barricades along chamber mouths, corners & enemy pockets
  // Enforce strict explosive barrel spawn standoff (>= 6.5 tiles) and inter-barrel spacing (>= 4.8 tiles,
  // strictly outside 72px chain-detonation reach) so tight rooms never spawn unfair multi-barrel traps.
  const BARREL_SPAWN_MIN_TILES = 6.5;
  const BARREL_MIN_SPACING_TILES = 4.8;
  const placedBarrels: Array<{ tx: number; ty: number }> = [];
  const isSafeBarrelTile = (tx: number, ty: number): boolean => {
    if (Math.hypot(tx - spawnTx, ty - spawnTy) < BARREL_SPAWN_MIN_TILES) return false;
    for (let i = 0; i < placedBarrels.length; i++) {
      if (Math.hypot(tx - placedBarrels[i].tx, ty - placedBarrels[i].ty) < BARREL_MIN_SPACING_TILES) {
        return false;
      }
    }
    return true;
  };

  const canPlaceBarricade = (
    ax: number,
    ay: number,
    shape: ReadonlyArray<readonly [number, number]>,
    minClusterDist: number,
    requireFullRing: boolean,
  ): boolean => {
    if (placedClusters.some((c) => Math.hypot(ax - c.tx, ay - c.ty) < minClusterDist)) {
      return false;
    }
    let shapeBarrelCount = 0;
    for (let i = 0; i < shape.length; i++) {
      const tx = ax + shape[i][0];
      const ty = ay + shape[i][1];
      if (tx < 3 || ty < 3 || tx >= width - 3 || ty >= height - 3) return false;
      if (Math.hypot(tx - spawnTx, ty - spawnTy) < 5.2) return false;
      if (Math.hypot(tx - exitTx, ty - exitTy) < 3.0) return false;
      if ((map.tiles[ty * width + tx] as TileKind) !== TileKind.Floor) return false;
      if (isExplosiveBarrelCoord(tx, ty)) {
        shapeBarrelCount += 1;
        if (shapeBarrelCount > 1 || !isSafeBarrelTile(tx, ty)) return false;
      }
      if (requireFullRing) {
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const nx = tx + dx;
            const ny = ty + dy;
            if ((map.tiles[ny * width + nx] as TileKind) !== TileKind.Floor) return false;
          }
        }
      } else if (countWalkableNeighbors8(map, tx, ty) < 5) {
        return false;
      }
    }
    return true;
  };

  const targetBarricades = isArena ? 4 : Math.min(8, 4 + rc);
  const maxBarrelFocusedBarricades = 2;
  let barricadesPlaced = 0;
  let barrelFocusedPlaced = 0;
  const anchorPoints = [...pocketCenters, ...placedIslands.map((p) => ({ tx: Math.round(p.tx), ty: Math.round(p.ty) }))];
  for (let pass = 0; pass < 3 && barricadesPlaced < targetBarricades; pass++) {
    const minDist = pass === 0 ? 4.2 : pass === 1 ? 3.4 : 2.8;
    const requireFullRing = pass < 2;
    for (let attempt = 0; attempt < 220 && barricadesPlaced < targetBarricades; attempt++) {
      const shape = BARRICADE_SHAPES[nextInt(rng, 0, BARRICADE_SHAPES.length - 1)];
      let ax: number;
      let ay: number;
      if (anchorPoints.length > 0 && chance(rng, 0.78)) {
        const anchor = anchorPoints[nextInt(rng, 0, anchorPoints.length - 1)];
        ax = Math.max(3, Math.min(width - 6, anchor.tx + nextInt(rng, -5, 5)));
        ay = Math.max(3, Math.min(height - 6, anchor.ty + nextInt(rng, -4, 4)));
      } else {
        ax = nextInt(rng, 4, width - 6);
        ay = nextInt(rng, 4, height - 6);
      }
      if (!canPlaceBarricade(ax, ay, shape, minDist, requireFullRing)) continue;
      let barrelCountInShape = 0;
      for (const [dx, dy] of shape) {
        if (isExplosiveBarrelCoord(ax + dx, ay + dy)) barrelCountInShape += 1;
      }
      if (pass === 0) {
        if (barrelCountInShape > 1) continue;
        const wantBarrel = barrelFocusedPlaced < maxBarrelFocusedBarricades;
        if (wantBarrel && barrelCountInShape === 0) continue;
      }
      for (const [dx, dy] of shape) {
        setTileAt(map, ax + dx, ay + dy, TileKind.CoverCrate, DEFAULT_COVER_CRATE_HP);
      }
      if (!requireFullRing && !verifyMapConnectivity(map)) {
        for (const [dx, dy] of shape) {
          setTileAt(map, ax + dx, ay + dy, TileKind.Floor);
        }
        continue;
      }
      for (const [dx, dy] of shape) {
        if (isExplosiveBarrelCoord(ax + dx, ay + dy)) {
          placedBarrels.push({ tx: ax + dx, ty: ay + dy });
        }
      }
      placedClusters.push({ tx: ax, ty: ay });
      barricadesPlaced += 1;
      if (barrelCountInShape > 0) barrelFocusedPlaced += 1;
    }
  }

  // Guarantee at least 2 well-spaced explosive red barrel traps tucked beside enemy pockets / chamber mouths
  let pocketBarrelsPlaced = 0;
  for (const center of pocketCenters) {
    if (pocketBarrelsPlaced >= 2) break;
    let placedBarrel = false;
    for (let dy = -3; dy <= 3 && !placedBarrel; dy++) {
      for (let dx = -3; dx <= 3 && !placedBarrel; dx++) {
        const dist = Math.hypot(dx, dy);
        if (dist < 1.2 || dist > 3.8) continue;
        const bx = center.tx + dx;
        const by = center.ty + dy;
        if (bx < 3 || by < 3 || bx >= width - 3 || by >= height - 3) continue;
        if (!isExplosiveBarrelCoord(bx, by)) continue;
        if (!isSafeBarrelTile(bx, by)) continue;
        if (Math.hypot(bx - exitTx, by - exitTy) < 3.0) continue;
        if ((map.tiles[by * width + bx] as TileKind) !== TileKind.Floor) continue;
        if (countWalkableNeighbors8(map, bx, by) < 6) continue;
        setTileAt(map, bx, by, TileKind.CoverCrate, 40);
        if (!verifyMapConnectivity(map)) {
          setTileAt(map, bx, by, TileKind.Floor);
          continue;
        }
        placedBarrels.push({ tx: bx, ty: by });
        placedBarrel = true;
        pocketBarrelsPlaced += 1;
      }
    }
  }
  if (placedBarrels.length === 0) {
    barrelFallback: for (let ty = 3; ty < height - 3; ty++) {
      for (let tx = 3; tx < width - 3; tx++) {
        if (!isExplosiveBarrelCoord(tx, ty)) continue;
        if (!isSafeBarrelTile(tx, ty)) continue;
        if (Math.hypot(tx - exitTx, ty - exitTy) < 3.0) continue;
        if ((map.tiles[ty * width + tx] as TileKind) !== TileKind.Floor) continue;
        if (countWalkableNeighbors8(map, tx, ty) < 6) continue;
        setTileAt(map, tx, ty, TileKind.CoverCrate, 40);
        if (!verifyMapConnectivity(map)) {
          setTileAt(map, tx, ty, TileKind.Floor);
          continue;
        }
        placedBarrels.push({ tx, ty });
        break barrelFallback;
      }
    }
  }

  // Biome hazards (Lava pools / Water pits) placed sparingly away from spawn, exit & lanes
  if (!isArena && (node.palette.hasLavaLake || node.palette.hasWaterDistort)) {
    const hazard = node.palette.hasLavaLake ? TileKind.Lava : TileKind.PitOrWater;
    const poolCount = nextInt(rng, 1, 3);
    for (let p = 0; p < poolCount; p++) {
      const origin = lobes[nextInt(rng, 0, lobes.length - 1)];
      if (!origin) continue;
      const px = Math.max(4, Math.min(width - 6, origin.tx + nextInt(rng, -3, 3)));
      const py = Math.max(4, Math.min(height - 5, origin.ty + nextInt(rng, -2, 2)));
      if (Math.hypot(px - spawnTx, py - spawnTy) < 6.2) continue;
      if (Math.hypot(px - exitTx, py - exitTy) < 4.2) continue;
      if (
        (map.tiles[py * width + px] as TileKind) === TileKind.Floor &&
        (map.tiles[py * width + px + 1] as TileKind) === TileKind.Floor &&
        countWalkableNeighbors8(map, px, py) >= 7 &&
        countWalkableNeighbors8(map, px + 1, py) >= 7
      ) {
        setTileAt(map, px, py, hazard);
        setTileAt(map, px + 1, py, hazard);
      }
    }
  }

  // Final guaranteed spawn/exit clearances + single connected BFS component pass
  clearCircularPlaza(map, spawnTx, spawnTy, 4.65);
  clearCircularPlaza(map, exitTx, exitTy, 2.55);
  enforceOuterBedrock(map);
  ensureMapConnectivity(map);
  ensureSingleWalkableComponent(map);

  // Collect verified BFS-reachable spawn & chest points (strictly >= 6.5 tiles from player spawn)
  const reachable = computeReachableMask(map);
  const openSightlineTiles: Array<{ tx: number; ty: number }> = [];
  const allReachableTiles: Array<{ tx: number; ty: number }> = [];

  for (let ty = 2; ty < height - 2; ty++) {
    for (let tx = 2; tx < width - 2; tx++) {
      const idx = ty * width + tx;
      if (!reachable[idx] || (map.tiles[idx] as TileKind) !== TileKind.Floor) continue;
      if (Math.hypot(tx - spawnTx, ty - spawnTy) < 6.5) continue;
      const pt = { tx, ty };
      allReachableTiles.push(pt);
      // Prefer tiles clear of raised 12 px south wall overhangs so foes & chests read immediately
      if (!isWallTileAt(map, tx, ty + 1)) {
        openSightlineTiles.push(pt);
      }
    }
  }
  if (allReachableTiles.length === 0) {
    for (let ty = 2; ty < height - 2; ty++) {
      for (let tx = 2; tx < width - 2; tx++) {
        const idx = ty * width + tx;
        if (!reachable[idx] || !isWalkableTile(map.tiles[idx] as TileKind)) continue;
        if (Math.hypot(tx - spawnTx, ty - spawnTy) < 5.0) continue;
        allReachableTiles.push({ tx, ty });
      }
    }
  }

  const spawnPoints: Array<{ x: number; y: number }> = [];
  const chestPoints: Array<{ x: number; y: number }> = [];
  const ammoPoints: Array<{ x: number; y: number }> = [];

  if (isArena) {
    // 3 guaranteed BFS-reachable perimeter ammo supply pickups for Combat Arenas
    const arenaAmmoCandidates = openSightlineTiles.filter(
      (pt) => Math.hypot(pt.tx - exitTx, pt.ty - exitTy) >= 3.2,
    );
    const pickedArenaAmmo = pickSpacedTiles(rng, arenaAmmoCandidates, allReachableTiles, 3, 9.0);
    for (const chosen of pickedArenaAmmo) {
      ammoPoints.push({
        x: tileToWorldCenter(chosen.tx, TILE_SIZE),
        y: tileToWorldCenter(chosen.ty, TILE_SIZE),
      });
    }
  }

  if (allReachableTiles.length > 0) {
    const desiredSpawns = Math.min(20, Math.max(9, Math.floor(allReachableTiles.length / 32)));
    let pickedSpawns: Array<{ tx: number; ty: number }> = [];
    if (pocketCenters.length > 0) {
      const farPrimary = openSightlineTiles.filter(
        (pt) => Math.hypot(pt.tx - spawnTx, pt.ty - spawnTy) >= 7.5,
      );
      const perPocket = Math.max(3, Math.ceil(desiredSpawns / pocketCenters.length));
      const pocketBuckets: Array<Array<{ tx: number; ty: number }>> = [];
      const priorPocketTiles: Array<{ tx: number; ty: number }> = [];
      for (const center of pocketCenters) {
        const localPrimary = farPrimary.filter(
          (pt) => Math.hypot(pt.tx - center.tx, pt.ty - center.ty) <= 4.8,
        );
        const localFallback = allReachableTiles.filter(
          (pt) => Math.hypot(pt.tx - center.tx, pt.ty - center.ty) <= 7.4,
        );
        const squad = pickSpacedTiles(
          rng,
          localPrimary,
          localFallback,
          perPocket,
          2.4,
          priorPocketTiles,
          4.2,
        );
        pocketBuckets.push(squad);
        priorPocketTiles.push(...squad);
      }
      // Interleave round-robin across pockets so every carved zone stays evenly populated
      for (let slot = 0; slot < perPocket && pickedSpawns.length < desiredSpawns; slot++) {
        for (let b = 0; b < pocketBuckets.length && pickedSpawns.length < desiredSpawns; b++) {
          const tile = pocketBuckets[b][slot];
          if (tile) pickedSpawns.push(tile);
        }
      }
    }
    if (pickedSpawns.length === 0) {
      pickedSpawns = pickSpacedTiles(rng, openSightlineTiles, allReachableTiles, desiredSpawns, 4.0);
    }
    for (const chosen of pickedSpawns) {
      spawnPoints.push({
        x: tileToWorldCenter(chosen.tx, TILE_SIZE),
        y: tileToWorldCenter(chosen.ty, TILE_SIZE),
      });
    }

    // Place 1-2 well-separated treasure chests clear of spawn, exit, and 12 px south wall overhangs
    const chestCount = isArena ? 1 : 2;
    const chestPool = openSightlineTiles.filter(
      (pt) =>
        Math.hypot(pt.tx - exitTx, pt.ty - exitTy) >= 3.2 &&
        !isWallTileAt(map, pt.tx, pt.ty - 1) &&
        !isWallTileAt(map, pt.tx, pt.ty + 1) &&
        countWalkableNeighbors8(map, pt.tx, pt.ty) >= 6,
    );
    const chestFallback = openSightlineTiles.filter(
      (pt) => Math.hypot(pt.tx - exitTx, pt.ty - exitTy) >= 2.5,
    );
    const pickedChests = pickSpacedTiles(
      rng,
      chestPool,
      chestFallback.length > 0 ? chestFallback : allReachableTiles,
      chestCount,
      8.0,
      pickedSpawns,
      2.4,
    );
    for (const chosen of pickedChests) {
      chestPoints.push({
        x: tileToWorldCenter(chosen.tx, TILE_SIZE),
        y: tileToWorldCenter(chosen.ty, TILE_SIZE),
      });
    }

    // Place 2-3 guaranteed spaced BFS-reachable ammo supply pickups in non-arena combat dungeons
    if (!isArena) {
      const ammoCount = rc >= 3 ? 3 : 2;
      const pickedAmmo = pickSpacedTiles(
        rng,
        openSightlineTiles.filter(
          (pt) => !isWallTileAt(map, pt.tx, pt.ty - 1) && countWalkableNeighbors8(map, pt.tx, pt.ty) >= 5,
        ),
        openSightlineTiles.length > 0 ? openSightlineTiles : allReachableTiles,
        ammoCount,
        7.0,
        pickedChests,
        3.0,
      );
      for (const chosen of pickedAmmo) {
        ammoPoints.push({
          x: tileToWorldCenter(chosen.tx, TILE_SIZE),
          y: tileToWorldCenter(chosen.ty, TILE_SIZE),
        });
      }
    }
  }

  if (spawnPoints.length === 0) {
    spawnPoints.push({ x: map.exitX, y: map.exitY });
  }

  // Biome-signature interactive hazards (Ice Slicks, Acid/Spore Vents, Shock Grids & EMP Barrels,
  // Spike/Rune Pressure Plates) + 1 optional Cracked Secret-Stash Wall in combat rooms.
  // Placed via an isolated deterministic sub-PRNG after spawn/chest selection so all seed-locked
  // enemy/chest rolls stay 100% invariant and hazards never block initial spawns or chests.
  const reservedTiles = new Set<number>();
  for (const pt of [...spawnPoints, ...chestPoints, ...ammoPoints]) {
    const rtx = Math.floor(pt.x / TILE_SIZE);
    const rty = Math.floor(pt.y / TILE_SIZE);
    reservedTiles.add(rty * width + rtx);
  }
  populateBiomeSignatureHazards(rng, map, node, spawnTx, spawnTy, exitTx, exitTy, isArena, reservedTiles);

  return {
    map,
    spawnPoints,
    chestPoints,
    ammoPoints,
    hubInteractables: [],
  };
}

/**
 * Places deterministic biome-signature interactive hazards and 1 Cracked Secret-Stash Wall
 * in combat dungeons without violating spawn/exit Floor clearances, BFS connectivity,
 * walkableFill bounds, or detached interior wall island counts.
 */
function populateBiomeSignatureHazards(
  rng: RngCarrier,
  map: TileMapState,
  node: BiomeNodeDef,
  spawnTx: number,
  spawnTy: number,
  exitTx: number,
  exitTy: number,
  isArena: boolean,
  reservedTiles?: ReadonlySet<number>,
): void {
  // Isolate hazard placement onto a deterministic sub-PRNG derived from the
  // room RNG state so existing seed-locked enemy/loot rolls stay 100% stable.
  const localRng: RngCarrier = {
    rngState: (((rng.rngState ^ 0x9e3779b9) + map.width * 73856093 + map.height * 19349663) >>> 0) || 1,
  };
  const { width, height, tiles } = map;
  const biome = node.biomeId.toLowerCase();
  const reachable = computeReachableMask(map);

  const safeFloorCandidates: Array<{ tx: number; ty: number }> = [];
  for (let ty = 3; ty < height - 3; ty++) {
    for (let tx = 3; tx < width - 3; tx++) {
      const idx = ty * width + tx;
      if (!reachable[idx] || (tiles[idx] as TileKind) !== TileKind.Floor) continue;
      if (Math.hypot(tx - spawnTx, ty - spawnTy) < 5.8) continue;
      if (Math.hypot(tx - exitTx, ty - exitTy) < 3.6) continue;
      if (countWalkableNeighbors8(map, tx, ty) < 6) continue;
      safeFloorCandidates.push({ tx, ty });
    }
  }

  const pickClusterSeeds = (count: number, minSep: number): Array<{ tx: number; ty: number }> => {
    const chosen: Array<{ tx: number; ty: number }> = [];
    if (safeFloorCandidates.length === 0) return chosen;
    for (let attempt = 0; attempt < count * 28 && chosen.length < count; attempt++) {
      const cand = safeFloorCandidates[nextInt(localRng, 0, safeFloorCandidates.length - 1)];
      if (chosen.some((p) => Math.hypot(p.tx - cand.tx, p.ty - cand.ty) < minSep)) continue;
      chosen.push(cand);
    }
    return chosen;
  };

  const canPaintFloorHazard = (tx: number, ty: number): boolean => {
    if (tx <= 2 || ty <= 2 || tx >= width - 3 || ty >= height - 3) return false;
    const idx = ty * width + tx;
    if (reservedTiles?.has(idx)) return false;
    if (!reachable[idx] || (tiles[idx] as TileKind) !== TileKind.Floor) return false;
    if (Math.hypot(tx - spawnTx, ty - spawnTy) < 5.4) return false;
    if (Math.hypot(tx - exitTx, ty - exitTy) < 3.2) return false;
    return true;
  };

  map.spikePlates = [];
  map.secretWall = null;

  // 1. Ice Slicks (Jotunheim / Sandcave / Saltpan)
  if (biome === 'jotunheim' || biome === 'sandcave' || biome === 'saltpan') {
    const seeds = pickClusterSeeds(biome === 'jotunheim' ? 5 : 4, 5.2);
    for (const s of seeds) {
      const shape: Array<[number, number]> = [
        [0, 0],
        [1, 0],
        [0, 1],
        [1, 1],
        [nextInt(localRng, -1, 2), nextInt(localRng, 0, 1)],
      ];
      for (const [dx, dy] of shape) {
        if (canPaintFloorHazard(s.tx + dx, s.ty + dy)) {
          setTileAt(map, s.tx + dx, s.ty + dy, TileKind.IceSlick);
        }
      }
    }
  }

  // 2. Acid Pools & Toxic Spore Vents (Sewer / Mushroom / Lost Temple marsh; sparse spore vents in Forest)
  if (biome === 'sewer' || biome === 'mushroom' || biome === 'losttemple') {
    const acidSeeds = pickClusterSeeds(biome === 'sewer' ? 4 : 3, 5.5);
    for (const s of acidSeeds) {
      const patch: Array<[number, number]> = [
        [0, 0],
        [1, 0],
        [0, 1],
      ];
      for (const [dx, dy] of patch) {
        if (canPaintFloorHazard(s.tx + dx, s.ty + dy)) {
          setTileAt(map, s.tx + dx, s.ty + dy, TileKind.AcidFloor);
        }
      }
    }
    const ventSeeds = pickClusterSeeds(biome === 'mushroom' ? 4 : 3, 6.0);
    for (const v of ventSeeds) {
      if (canPaintFloorHazard(v.tx, v.ty)) {
        setTileAt(map, v.tx, v.ty, TileKind.SporeVent);
      }
    }
  } else if (biome === 'forest') {
    const ventSeeds = pickClusterSeeds(2, 7.0);
    for (const v of ventSeeds) {
      if (canPaintFloorHazard(v.tx, v.ty)) {
        setTileAt(map, v.tx, v.ty, TileKind.SporeVent);
      }
    }
  }

  // 3. Shock Grids & Blue EMP Barrels (Lab / Industrial / Darkcity)
  if (biome === 'lab' || biome === 'darkcity') {
    const gridSeeds = pickClusterSeeds(3, 6.2);
    for (let i = 0; i < gridSeeds.length; i++) {
      const s = gridSeeds[i];
      const horiz = (i + s.tx) % 2 === 0;
      for (let step = 0; step < 3; step++) {
        const tx = s.tx + (horiz ? step : 0);
        const ty = s.ty + (horiz ? 0 : step);
        if (canPaintFloorHazard(tx, ty)) {
          setTileAt(map, tx, ty, TileKind.ShockGrid);
        }
      }
    }
    // Place 2-3 blue EMP barrels safely in open bays without breaking connectivity or red barrel counts
    const empSeeds = pickClusterSeeds(3, 6.8);
    let placedEmp = 0;
    for (const e of empSeeds) {
      if (placedEmp >= 2) break;
      if (!canPaintFloorHazard(e.tx, e.ty)) continue;
      if (countWalkableNeighbors8(map, e.tx, e.ty) < 7) continue;
      setTileAt(map, e.tx, e.ty, TileKind.EmpBarrel, DEFAULT_EMP_BARREL_HP);
      if (!verifyMapConnectivity(map)) {
        setTileAt(map, e.tx, e.ty, TileKind.Floor);
        continue;
      }
      placedEmp += 1;
    }
  }

  // 4. Spike / Rune Pressure Plates (Keep / Citadel / Helheim / Shrine / Ashwastes / Lavaland / Muspelheim / Canyon / Desert)
  const isPlatePrimary =
    biome === 'keep' ||
    biome === 'helheim' ||
    biome === 'shrine' ||
    biome === 'ashwastes' ||
    biome === 'lavaland' ||
    biome === 'muspelheim';
  const isPlateSecondary = biome === 'canyon' || biome === 'desert';
  if (isPlatePrimary || isPlateSecondary) {
    const plateCount = isPlatePrimary ? 5 : 3;
    const plateSeeds = pickClusterSeeds(plateCount, 5.0);
    for (const p of plateSeeds) {
      if (canPaintFloorHazard(p.tx, p.ty)) {
        setTileAt(map, p.tx, p.ty, TileKind.SpikePlate);
        map.spikePlates.push({
          tx: p.tx,
          ty: p.ty,
          armTicks: 0,
          activeTicks: 0,
          cooldownTicks: 0,
        });
      }
    }
  }

  // 5. Cracked Secret-Stash Wall (1 fractured perimeter wall seam per non-arena combat room)
  // Restricted strictly to perimeter-connected wall masses (touching WallBedrock) so detached
  // interior wall islands are NEVER reduced and BFS room connectivity is 100% invariant.
  if (!isArena) {
    const total = width * height;
    const perimMask = new Uint8Array(total);
    const queue = new Int32Array(total);
    let head = 0;
    let tail = 0;
    for (let ty = 0; ty < height; ty++) {
      for (let tx = 0; tx < width; tx++) {
        const idx = ty * width + tx;
        if ((tiles[idx] as TileKind) === TileKind.WallBedrock) {
          perimMask[idx] = 1;
          queue[tail++] = idx;
        }
      }
    }
    while (head < tail) {
      const cur = queue[head++];
      const cx = cur % width;
      const cy = (cur - cx) / width;
      const dirs: Array<[number, number]> = [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ];
      for (const [dx, dy] of dirs) {
        const nx = cx + dx;
        const ny = cy + dy;
        if (nx <= 0 || ny <= 0 || nx >= width - 1 || ny >= height - 1) continue;
        const nIdx = ny * width + nx;
        if (perimMask[nIdx]) continue;
        if ((tiles[nIdx] as TileKind) === TileKind.WallDestructible) {
          perimMask[nIdx] = 1;
          queue[tail++] = nIdx;
        }
      }
    }

    interface SecretCand {
      tx: number;
      ty: number;
      alcove: Array<{ tx: number; ty: number }>;
    }
    const secretCandidates: SecretCand[] = [];
    const cardinals: Array<[number, number]> = [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ];
    for (let ty = 2; ty < height - 2; ty++) {
      for (let tx = 2; tx < width - 2; tx++) {
        const idx = ty * width + tx;
        if ((tiles[idx] as TileKind) !== TileKind.WallDestructible || !perimMask[idx]) continue;
        if (Math.hypot(tx - spawnTx, ty - spawnTy) < 6.0) continue;
        if (Math.hypot(tx - exitTx, ty - exitTy) < 4.0) continue;

        let openDir: [number, number] | null = null;
        let openCount = 0;
        for (const [dx, dy] of cardinals) {
          const nx = tx + dx;
          const ny = ty + dy;
          const nIdx = ny * width + nx;
          if (reachable[nIdx] && isWalkableTile(tiles[nIdx] as TileKind)) {
            openDir = [dx, dy];
            openCount += 1;
          }
        }
        if (openCount !== 1 || !openDir) continue;
        // Look directly behind the wall opposite openDir for 2 interior WallDestructible tiles
        const bx = tx - openDir[0];
        const by = ty - openDir[1];
        if (bx <= 1 || by <= 1 || bx >= width - 2 || by >= height - 2) continue;
        if ((tiles[by * width + bx] as TileKind) !== TileKind.WallDestructible) continue;

        const alcove: Array<{ tx: number; ty: number }> = [{ tx: bx, ty: by }];
        const perpA: [number, number] = openDir[0] === 0 ? [1, 0] : [0, 1];
        const perpB: [number, number] = [-perpA[0], -perpA[1]];
        for (const [px, py] of [perpA, perpB, [-openDir[0], -openDir[1]] as [number, number]]) {
          const ax = bx + px;
          const ay = by + py;
          if (ax <= 1 || ay <= 1 || ax >= width - 2 || ay >= height - 2) continue;
          if ((tiles[ay * width + ax] as TileKind) !== TileKind.WallDestructible) continue;
          // Ensure this alcove backing tile doesn't touch walkable floor elsewhere (stays hidden until blasted!)
          let touchesOpen = false;
          for (const [cx, cy] of cardinals) {
            const tx2 = ax + cx;
            const ty2 = ay + cy;
            if (tx2 === tx && ty2 === ty) continue;
            if (reachable[ty2 * width + tx2] && isWalkableTile(tiles[ty2 * width + tx2] as TileKind)) {
              touchesOpen = true;
              break;
            }
          }
          if (!touchesOpen) {
            alcove.push({ tx: ax, ty: ay });
            if (alcove.length >= 2) break;
          }
        }
        if (alcove.length >= 2) {
          secretCandidates.push({ tx, ty, alcove });
        }
      }
    }

    // Fallback: single-tile thick perimeter shelf still works if room is very open
    if (secretCandidates.length === 0) {
      for (let ty = 2; ty < height - 2; ty++) {
        for (let tx = 2; tx < width - 2; tx++) {
          const idx = ty * width + tx;
          if ((tiles[idx] as TileKind) !== TileKind.WallDestructible || !perimMask[idx]) continue;
          if (Math.hypot(tx - spawnTx, ty - spawnTy) < 5.5) continue;
          for (const [dx, dy] of cardinals) {
            if (reachable[(ty + dy) * width + (tx + dx)] && isWalkableTile(tiles[(ty + dy) * width + (tx + dx)] as TileKind)) {
              const bx = tx - dx;
              const by = ty - dy;
              if (
                bx >= 2 &&
                by >= 2 &&
                bx <= width - 3 &&
                by <= height - 3 &&
                (tiles[by * width + bx] as TileKind) === TileKind.WallDestructible
              ) {
                secretCandidates.push({ tx, ty, alcove: [{ tx: bx, ty: by }] });
                break;
              }
            }
          }
        }
      }
    }

    if (secretCandidates.length > 0) {
      const picked = secretCandidates[nextInt(localRng, 0, secretCandidates.length - 1)];
      setTileAt(map, picked.tx, picked.ty, TileKind.CrackedSecretWall, DEFAULT_SECRET_WALL_HP);
      map.secretWall = {
        tx: picked.tx,
        ty: picked.ty,
        alcoveTiles: picked.alcove,
        revealed: false,
      };
    }
  }
}

/**
 * Generates the tilemap, verified spawn points, chest spots, and Hub landmarks
 * for any Overworld `BiomeNodeDef`.
 */
export function generateNodeMap(rng: RngCarrier, node: BiomeNodeDef): GeneratedWorld {
  switch (node.nodeType) {
    case 'hub':
      return generateHubLayout();
    case 'boss':
      return generateBossArena(rng, node);
    case 'shop':
    case 'campfire':
    case 'stash':
    case 'shrine':
      return generateSanctuaryRoom(node);
    case 'training':
      return generateTrainingRoom(node);
    case 'combat':
    case 'arena':
    case 'infinite':
      return generateCombatDungeon(rng, node);
  }
}

export type { ShopUpgradeCounts };

export const SHOP_MAX_HP_BUY_CAP = 4;
export const SHOP_MAX_DASH_CHARGES = 5;
export const SHOP_MAX_AMMO_CAP_BONUS = 0.9;
export const SHOP_MAX_CRIT_BONUS = 0.3;

function getEffectiveShopAct(state: SimState): number {
  let effectiveAct: number = state.act;
  for (let i = 0; i < state.clearedNodeIds.length; i++) {
    const node = getOverworldNode(state.clearedNodeIds[i]);
    if (node.act > effectiveAct) {
      effectiveAct = node.act;
    }
  }
  return Math.max(0, Math.min(3, effectiveAct));
}

function pickShopWeaponForAct(state: SimState, shopAct: number): number {
  const runMods = computeRunModifiers(state.activeModifiers);
  const connoisseur = getSkillEffectValue(
    state.skillRanks,
    'loot_quality_bonus',
    0,
    state.player.outcastId,
  );
  const bonusQuality = runMods.dropQualityBonus + connoisseur;
  const qualityShift = bonusQuality + state.loopCount * 0.5;
  const loopTierFloorBoost = Math.min(3, state.loopCount);

  const baseMinTier =
    shopAct === 0 ? 1 : shopAct === 1 ? 1 : shopAct === 2 ? 2 : 4;
  const minTier = Math.max(1, Math.min(5, baseMinTier + loopTierFloorBoost));
  const maxTier = Math.max(
    minTier,
    Math.min(
      6,
      Math.round(
        (shopAct === 0 ? 2 : shopAct === 1 ? 3 : shopAct === 2 ? 4 : 6) + qualityShift,
      ),
    ),
  );
  const pool = WEAPONS.filter((w) => w.weaponTier >= minTier && w.weaponTier <= maxTier);
  let chosen = pool.length > 0 ? pick(state, pool) : pick(state, WEAPONS);
  if (bonusQuality > 0 && chance(state, Math.min(0.95, bonusQuality * 1.5))) {
    const elevatedPool = WEAPONS.filter(
      (w) => w.weaponTier >= minTier && w.weaponTier <= Math.min(6, maxTier + 1),
    );
    if (elevatedPool.length > 0) {
      const candidate = pick(state, elevatedPool);
      if (candidate.weaponTier >= chosen.weaponTier) {
        chosen = candidate;
      }
    }
  }
  return chosen.uniqueId;
}

function pickShopModForAct(state: SimState, shopAct: number): string {
  const runMods = computeRunModifiers(state.activeModifiers);
  const connoisseur = getSkillEffectValue(
    state.skillRanks,
    'loot_quality_bonus',
    0,
    state.player.outcastId,
  );
  const bonusQuality = runMods.dropQualityBonus + connoisseur;
  const minTier = shopAct >= 2 || state.loopCount > 0 ? 2 : 1;
  const maxTier =
    shopAct >= 2 || state.loopCount > 0 || bonusQuality >= 0.3
      ? 3
      : 2;
  const pool = MODS.filter((m) => m.tier >= minTier && m.tier <= maxTier);
  let chosen = pool.length > 0 ? pick(state, pool) : pick(state, MODS);
  if (bonusQuality > 0 && chance(state, Math.min(0.9, bonusQuality * 1.4))) {
    const elevatedPool = MODS.filter(
      (m) => m.tier >= minTier && m.tier <= Math.min(3, maxTier + 1),
    );
    if (elevatedPool.length > 0) {
      const candidate = pick(state, elevatedPool);
      if (candidate.tier >= chosen.tier) {
        chosen = candidate;
      }
    }
  }
  return chosen.id;
}

/**
 * Generates deterministic 3-stall Mid-Run Shop offers scaled to current Act & Loop:
 *   - Left Stall (`weapons`): 6 unique weapons (including at least 1 reflecting melee option)
 *   - Center Stall (`upgrades`): 3 run-upgrade cards
 *   - Right Stall (`mods`): 3 unique loose weapon mods
 */
export function generateShopOffers(
  state: SimState,
  upgradeCounts: ShopUpgradeCounts = { maxHp: 0, dash: 0, ammoCap: 0, power: 0 },
): ShopOffer[] {
  const offers: ShopOffer[] = [];
  const shopAct = getEffectiveShopAct(state);

  // 1. Left Stall: 6 unique weapons scaled to effective campaign Act
  const pickedWeaponIds = new Set<number>();
  const weaponIds: number[] = [];
  for (let attempt = 0; attempt < 36 && weaponIds.length < 5; attempt++) {
    const uid = pickShopWeaponForAct(state, shopAct);
    if (!pickedWeaponIds.has(uid)) {
      pickedWeaponIds.add(uid);
      weaponIds.push(uid);
    }
  }
  const hasReflectMelee = weaponIds.some((uid) => weaponReflectsProjectiles(getWeaponDef(uid)));
  if (!hasReflectMelee) {
    const minMeleeTier = shopAct >= 3 ? 3 : shopAct >= 2 ? 2 : 1;
    const maxMeleeTier = Math.max(2, Math.min(6, shopAct + 2 + state.loopCount));
    const meleePool = WEAPONS.filter(
      (w) =>
        weaponReflectsProjectiles(w) &&
        w.weaponTier >= minMeleeTier &&
        w.weaponTier <= maxMeleeTier &&
        !pickedWeaponIds.has(w.uniqueId),
    );
    const fallbackMeleePool =
      meleePool.length > 0
        ? meleePool
        : WEAPONS.filter(
            (w) =>
              weaponReflectsProjectiles(w) &&
              w.weaponTier <= maxMeleeTier &&
              !pickedWeaponIds.has(w.uniqueId),
          );
    if (fallbackMeleePool.length > 0) {
      const chosenMelee = fallbackMeleePool[nextInt(state, 0, fallbackMeleePool.length - 1)];
      pickedWeaponIds.add(chosenMelee.uniqueId);
      weaponIds.push(chosenMelee.uniqueId);
    }
  }
  for (let attempt = 0; attempt < 24 && weaponIds.length < 6; attempt++) {
    const uid = pickShopWeaponForAct(state, shopAct);
    if (!pickedWeaponIds.has(uid)) {
      pickedWeaponIds.add(uid);
      weaponIds.push(uid);
    }
  }
  for (let i = 0; i < WEAPONS.length && weaponIds.length < 6; i++) {
    if (!pickedWeaponIds.has(WEAPONS[i].uniqueId)) {
      pickedWeaponIds.add(WEAPONS[i].uniqueId);
      weaponIds.push(WEAPONS[i].uniqueId);
    }
  }

  for (let i = 0; i < weaponIds.length; i++) {
    const w = getWeaponDef(weaponIds[i]);
    const tierPriceCap = 175 + w.weaponTier * 95 + state.loopCount * 60;
    offers.push({
      id: `shop_wep_${w.uniqueId}`,
      kind: 'weapon',
      stall: 'weapons',
      name: w.name,
      price: Math.max(115, Math.min(w.price, tierPriceCap)),
      weaponUniqueId: w.uniqueId,
      purchased: false,
    });
  }

  // 2. Center Stall: 3 run-upgrade cards (scaled by campaign Act & prior purchases).
  // Never leave the Center Stall completely dead once permanent caps are reached:
  // prefer unmaxed permanent boons, then offer active Bazaar Forge / Resupply services.
  const p = state.player;
  const ammoCapMaxed = (p.shopAmmoCapBonus ?? 0) >= SHOP_MAX_AMMO_CAP_BONUS - 1e-6;
  const critMaxed = (p.shopCritBonus ?? 0) >= SHOP_MAX_CRIT_BONUS - 1e-6;
  const thirdRoll = nextInt(state, 0, 1);

  const activeWep = p.weapons[p.activeSlot];
  const activeDef = activeWep ? getWeaponDef(activeWep.uniqueId) : null;
  const maxHpMaxed = upgradeCounts.maxHp >= SHOP_MAX_HP_BUY_CAP;
  const dashMaxed = p.abilityMaxCharges >= SHOP_MAX_DASH_CHARGES;
  const allPermanentMaxed = maxHpMaxed && dashMaxed && ammoCapMaxed && critMaxed;
  const rerollCount = state.shopRerollCount ?? 0;

  const makeOverclockOffer = (): ShopOffer => ({
    id: `shop_sink_overclock_${activeWep?.overclockLevel ?? 0}`,
    kind: 'overclock_forge',
    stall: 'upgrades',
    name: 'OVERCLOCK FORGE',
    description: activeDef
      ? `Overclock ${activeDef.name} (+14% DMG & +1 bonus socket on Lv1/Lv3).`
      : 'Overclock your active weapon (+14% DMG & +1 bonus socket).',
    price: 210 + (activeWep?.overclockLevel ?? 0) * 110 + state.loopCount * 40,
    purchased: false,
  });

  const makeCursedRuneOffer = (): ShopOffer => ({
    id: `shop_sink_cursed_rune_${rerollCount}`,
    kind: 'cursed_rune_gamble',
    stall: 'upgrades',
    name: 'CURSED RUNE GAMBLE',
    description: 'Wager gold for a guaranteed Tier 3 Transformer Rune in your backpack.',
    price: 230 + shopAct * 45 + state.loopCount * 50,
    purchased: false,
  });

  const makePrimaryServiceOffer = (): ShopOffer => {
    if (activeWep && !activeWep.golden && activeDef) {
      return {
        id: 'shop_upg_golden_forge',
        kind: 'golden_upgrade',
        stall: 'upgrades',
        name: 'GILDED FORGE',
        description: `Upgrade ${activeDef.name} to Golden (+35% DMG, +15% Fire Rate, -20% Heat).`,
        price: Math.max(220, Math.min(480, (activeDef.goldenCost || 5) * 45)),
        purchased: false,
      };
    }
    if (p.hp < p.maxHp) {
      return {
        id: 'shop_upg_field_repair',
        kind: 'heal',
        stall: 'upgrades',
        name: 'VALKYRIE SALVE',
        description: 'Restore vitality to 100% Max HP immediately.',
        price: 110 + shopAct * 30,
        purchased: false,
      };
    }
    return {
      id: 'shop_upg_ammo_crate',
      kind: 'ammo',
      stall: 'upgrades',
      name: 'SUPPLY CRATE',
      description: 'Refill all 5 finite ammunition reserves to 100% immediately.',
      price: 95 + shopAct * 25,
      purchased: false,
    };
  };

  let firstOffer: ShopOffer;
  let secondOffer: ShopOffer;
  let thirdOffer: ShopOffer;

  if (allPermanentMaxed) {
    // All 4 permanent stat caps reached: active Forge/Resupply + 2 repeatable Loop Gold Sinks
    firstOffer = makePrimaryServiceOffer();
    secondOffer = makeOverclockOffer();
    thirdOffer = makeCursedRuneOffer();
  } else {
    // Slot 1: VALKYRIE HEART (in Loop 1+ switches to Overclock Forge once capped; Loop 0 shows owned card)
    firstOffer =
      maxHpMaxed && state.loopCount > 0
        ? makeOverclockOffer()
        : {
            id: 'shop_upg_max_hp',
            kind: 'upgrade_max_hp',
            stall: 'upgrades',
            name: 'VALKYRIE HEART',
            description: 'Gain +25 MAX HP and restore 25 vitality immediately.',
            price: 145 + shopAct * 55 + upgradeCounts.maxHp * 45,
            purchased: maxHpMaxed,
          };

    // Slot 2: SLEIPNIR CHARGE -> once capped, repeatable Cursed Rune Gamble
    secondOffer = dashMaxed
      ? makeCursedRuneOffer()
      : {
          id: 'shop_upg_dash',
          kind: 'upgrade_dash',
          stall: 'upgrades',
          name: 'SLEIPNIR CHARGE',
          description: 'Gain +1 Ability / Dash charge and reset cooldown instantly.',
          price: 185 + shopAct * 65 + upgradeCounts.dash * 60,
          purchased: false,
        };

    // Slot 3: Bandolier / Berserker Core -> Overclock Forge / Gilded Forge once capped
    if (!ammoCapMaxed && (critMaxed || thirdRoll === 0)) {
      thirdOffer = {
        id: 'shop_upg_ammo_cap',
        kind: 'upgrade_ammo_cap',
        stall: 'upgrades',
        name: 'WARBAND BANDOLIER',
        description: 'Expand all ammo capacities by +30% and refill every reserve.',
        price: 135 + shopAct * 45 + upgradeCounts.ammoCap * 45,
        purchased: false,
      };
    } else if (!critMaxed) {
      thirdOffer = {
        id: 'shop_upg_power',
        kind: 'upgrade_power',
        stall: 'upgrades',
        name: 'BERSERKER CORE',
        description: 'Gain +10% critical strike chance and charge Power to 100%.',
        price: 175 + shopAct * 60 + upgradeCounts.power * 55,
        purchased: false,
      };
    } else if (state.loopCount > 0) {
      thirdOffer = makeOverclockOffer();
    } else {
      thirdOffer = makePrimaryServiceOffer();
    }
  }

  offers.push(firstOffer, secondOffer, thirdOffer);

  // Repeatable Bazaar Stall Reroll Sink (rendered in Bazaar header; always available!)
  offers.push({
    id: 'shop_reroll_stalls',
    kind: 'reroll_stalls',
    name: 'REROLL STALLS',
    description: 'Restock all 6 weapons and 3 loose mods with fresh Bazaar inventory.',
    price: 85 + rerollCount * 50,
    purchased: false,
  });

  // 3. Right Stall: 3 unique loose weapon mods (scaled by campaign Act, prefer distinct categories)
  const pickedModIds = new Set<string>();
  const pickedModCats = new Set<string>();
  const modIds: string[] = [];
  for (let attempt = 0; attempt < 36 && modIds.length < 3; attempt++) {
    const mid = pickShopModForAct(state, shopAct);
    if (pickedModIds.has(mid)) continue;
    const cat = getModDef(mid).category;
    if (attempt < 22 && pickedModCats.has(cat)) continue;
    pickedModIds.add(mid);
    pickedModCats.add(cat);
    modIds.push(mid);
  }
  for (let i = 0; i < MODS.length && modIds.length < 3; i++) {
    if (!pickedModIds.has(MODS[i].id)) {
      pickedModIds.add(MODS[i].id);
      modIds.push(MODS[i].id);
    }
  }

  for (let i = 0; i < modIds.length; i++) {
    const mod = getModDef(modIds[i]);
    offers.push({
      id: `shop_mod_${mod.id}`,
      kind: 'mod',
      stall: 'mods',
      name: mod.name,
      description: mod.description,
      price: Math.max(125, Math.round(mod.price * (1 + shopAct * 0.12))),
      modId: mod.id,
      purchased: false,
    });
  }

  return offers;
}
