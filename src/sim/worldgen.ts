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
  type SimState,
  type TileMapState,
} from '../contracts/index.js';
import { MODS, WEAPONS, getModDef, getWeaponDef, weaponReflectsProjectiles } from '../data/index.js';
import { pickRandomModForNode, pickRandomWeaponForNode } from './combat.js';
import { chance, nextInt, type RngCarrier } from './rng.js';
import {
  DEFAULT_COVER_CRATE_HP,
  DEFAULT_DESTRUCTIBLE_WALL_HP,
  computeReachableMask,
  countInteriorWallIslands,
  createEmptyTileMap,
  enforceOuterBedrock,
  ensureMapConnectivity,
  ensureSingleWalkableComponent,
  isExplosiveBarrelCoord,
  isWalkableTile,
  setTileAt,
  tileToWorldCenter,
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

  // Scatter a few destructible crates
  for (let i = 0; i < 6; i++) {
    const cx = nextInt(rng, 7, width - 8);
    const cy = nextInt(rng, 7, height - 8);
    if (Math.abs(cx - width / 2) > 4) {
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
  map.exitUnlocked = node.nodeType === 'shop' || node.nodeType === 'campfire';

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

  const spawnTx = 6;
  const spawnTy = 10;
  // Always-open glowing emerald Return-to-Hub hatch 3 tiles (48px) south of spawn:
  // inside EXIT_INTERACT_RADIUS (52px) for immediate [E] exit, outside EXIT_DWELL_RADIUS (16px)
  // so an idle player never departs accidentally.
  const hubReturnTx = 6;
  const hubReturnTy = 13;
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
    ammoPoints: [{ x: tileToWorldCenter(10, TILE_SIZE), y: tileToWorldCenter(12, TILE_SIZE) }],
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

const ISLAND_SHAPES: ReadonlyArray<ReadonlyArray<readonly [number, number]>> = [
  // 2x2 destructible bastion pillar
  [
    [0, 0], [1, 0],
    [0, 1], [1, 1],
  ],
  // 3x2 canyon rib divider
  [
    [0, 0], [1, 0], [2, 0],
    [0, 1], [1, 1], [2, 1],
  ],
  // 2x3 vertical chokepoint pier
  [
    [0, 0], [1, 0],
    [0, 1], [1, 1],
    [0, 2], [1, 2],
  ],
  // L-corner NE/SE/SW/NW (5 tiles each) for crisp peek-shooting pockets
  [
    [0, 0], [1, 0], [2, 0],
    [0, 1],
    [0, 2],
  ],
  [
    [0, 0], [1, 0], [2, 0],
    [2, 1],
    [2, 2],
  ],
  [
    [0, 0],
    [0, 1],
    [0, 2], [1, 2], [2, 2],
  ],
  [
    [2, 0],
    [2, 1],
    [0, 2], [1, 2], [2, 2],
  ],
  // Notched 3x3 organic rock mesa (7 tiles)
  [
    [1, 0], [2, 0],
    [0, 1], [1, 1], [2, 1],
    [0, 2], [1, 2],
  ],
  // T-spur ruin divider (5 tiles)
  [
    [0, 0], [1, 0], [2, 0],
    [1, 1],
    [1, 2],
  ],
];

const BARRICADE_SHAPES: ReadonlyArray<ReadonlyArray<readonly [number, number]>> = [
  [[0, 0], [1, 0]],
  [[0, 0], [0, 1]],
  [[0, 0], [1, 0], [2, 0]],
  [[0, 0], [0, 1], [0, 2]],
  [[0, 0], [1, 0], [0, 1]],
  [[0, 0], [1, 0], [1, 1]],
  [[0, 0], [0, 1], [1, 1]],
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

function carveOrganicLobe(
  rng: RngCarrier,
  map: TileMapState,
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  blockedMask?: Uint8Array,
): void {
  carveOrganicEllipse(map, cx, cy, rx, ry, blockedMask);
  // Twin offset cheek stamps break symmetry into natural cavern / canyon pockets
  const ox = nextInt(rng, -2, 2);
  const oy = nextInt(rng, -1, 1);
  carveOrganicEllipse(
    map,
    Math.max(3, Math.min(map.width - 4, cx + ox)),
    Math.max(3, Math.min(map.height - 4, cy + oy)),
    Math.max(1.8, rx * 0.78),
    Math.max(1.8, ry * 0.82),
    blockedMask,
  );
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
  interiorRatio: number;
  bboxRatio: number;
  minTx: number;
  maxTx: number;
  minTy: number;
  maxTy: number;
} {
  const { width, height, tiles } = map;
  let nonWallCount = 0;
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
    interiorRatio: nonWallCount / interiorTiles,
    bboxRatio: nonWallCount / bboxTiles,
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
  const width = isArena ? 46 : 46 + rc * 4;
  const height = isArena ? 28 : 30 + rc * 2;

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

    // Organic lobed coliseum perimeter ring + lively central brawling bowl
    const ringCount = 8;
    const phase = nextInt(rng, 0, 314) / 100;
    for (let i = 0; i < ringCount; i++) {
      const ang = (i / ringCount) * Math.PI * 2 + phase * 0.25;
      const wobble = 0.86 + ((i % 2 === 0 ? 1 : -1) * nextInt(rng, 4, 14)) / 100;
      const lx = clampX(midX + Math.cos(ang) * (width * 0.34) * wobble);
      const ly = clampY(midY + Math.sin(ang) * (height * 0.32) * wobble);
      lobes.push({ tx: lx, ty: ly });
      carveOrganicLobe(rng, map, lx, ly, nextInt(rng, 34, 46) / 10, nextInt(rng, 28, 38) / 10);
    }
    for (let i = 0; i < lobes.length; i++) {
      const a = lobes[i];
      const b = lobes[(i + 1) % lobes.length];
      carveWindingTunnel(rng, map, a.tx, a.ty, b.tx, b.ty, 1.9);
    }
    carveOrganicLobe(rng, map, midX, midY, 5.2, 3.8);
    carveWindingTunnel(rng, map, spawnTx, spawnTy, midX, midY, 2.0);
    carveWindingTunnel(rng, map, midX, midY, exitTx, exitTy, 2.0);
    carveWindingTunnel(rng, map, midX, clampY(5), midX, clampY(height - 6), 1.8);
  } else {
    // 4 distinct macro dungeon silhouettes + random Y mirror so every seed has a unique floorplan
    const archetype = nextInt(rng, 0, 3);
    spawnTx = nextInt(rng, 7, 10);
    exitTx = width - 1 - nextInt(rng, 7, 10);

    if (archetype === 0) {
      // Sweeping S-curve canyon with flanking overlook bays and cross-cut bypass
      spawnTy = Math.max(7, Math.min(height - 8, mapYFrac(0.28 + nextInt(rng, -5, 5) / 100)));
      exitTy = Math.max(7, Math.min(height - 8, mapYFrac(0.72 + nextInt(rng, -5, 5) / 100)));
      lobes.push(
        { tx: spawnTx, ty: spawnTy },
        { tx: clampX(width * 0.34), ty: mapYFrac(0.2) },
        { tx: clampX(width * 0.56), ty: mapYFrac(0.26) },
        { tx: clampX(width * 0.44), ty: mapYFrac(0.74) },
        { tx: clampX(width * 0.68), ty: mapYFrac(0.8) },
        { tx: exitTx, ty: exitTy },
        { tx: clampX(width * 0.78), ty: mapYFrac(0.28) },
        { tx: clampX(width * 0.24), ty: mapYFrac(0.74) },
      );
    } else if (archetype === 1) {
      // Twin-lane forked street/mesa loop meeting around wide cross-streets
      spawnTy = Math.max(7, Math.min(height - 8, mapYFrac(0.5 + nextInt(rng, -8, 8) / 100)));
      exitTy = Math.max(7, Math.min(height - 8, mapYFrac(0.5 + nextInt(rng, -8, 8) / 100)));
      lobes.push(
        { tx: spawnTx, ty: spawnTy },
        { tx: clampX(width * 0.34), ty: mapYFrac(0.2) },
        { tx: clampX(width * 0.66), ty: mapYFrac(0.2) },
        { tx: clampX(width * 0.34), ty: mapYFrac(0.8) },
        { tx: clampX(width * 0.66), ty: mapYFrac(0.8) },
        { tx: clampX(width * 0.5), ty: mapYFrac(0.5 + nextInt(rng, -10, 10) / 100) },
        { tx: exitTx, ty: exitTy },
      );
    } else if (archetype === 2) {
      // Central mesa courtyard ring with cantilevered side pockets
      spawnTy = Math.max(7, Math.min(height - 8, mapYFrac(0.58 + nextInt(rng, -8, 8) / 100)));
      exitTy = Math.max(7, Math.min(height - 8, mapYFrac(0.4 + nextInt(rng, -8, 8) / 100)));
      lobes.push(
        { tx: spawnTx, ty: spawnTy },
        { tx: clampX(width * 0.26), ty: mapYFrac(0.2) },
        { tx: clampX(width * 0.52), ty: mapYFrac(0.18) },
        { tx: clampX(width * 0.77), ty: mapYFrac(0.22) },
        { tx: exitTx, ty: exitTy },
        { tx: clampX(width * 0.74), ty: mapYFrac(0.8) },
        { tx: clampX(width * 0.48), ty: mapYFrac(0.82) },
        { tx: clampX(width * 0.25), ty: mapYFrac(0.78) },
      );
    } else {
      // Branched cross-cavern with asymmetric offset wing pockets
      spawnTy = Math.max(7, Math.min(height - 8, mapYFrac(0.68 + nextInt(rng, -6, 6) / 100)));
      exitTy = Math.max(7, Math.min(height - 8, mapYFrac(0.32 + nextInt(rng, -6, 6) / 100)));
      lobes.push(
        { tx: spawnTx, ty: spawnTy },
        { tx: clampX(width * 0.32), ty: mapYFrac(0.54) },
        { tx: clampX(width * 0.5), ty: mapYFrac(0.48) },
        { tx: clampX(width * 0.68), ty: mapYFrac(0.44) },
        { tx: exitTx, ty: exitTy },
        { tx: clampX(width * 0.42), ty: mapYFrac(0.18) },
        { tx: clampX(width * 0.62), ty: mapYFrac(0.82) },
        { tx: clampX(width * 0.24), ty: mapYFrac(0.26) },
      );
    }

    // Stamp rounded irregular anchor pockets (never large rectangular halls)
    for (let i = 0; i < lobes.length; i++) {
      const l = lobes[i];
      const rx = nextInt(rng, 32, 46) / 10;
      const ry = nextInt(rng, 26, 38) / 10;
      carveOrganicLobe(rng, map, l.tx, l.ty, rx, ry);
    }

    // Connect lobes with dashable 3-4 tile winding canyon passages & curved flanking loops
    const edges: ReadonlyArray<readonly [number, number]> =
      archetype === 0
        ? [[0, 1], [1, 2], [2, 3], [3, 4], [4, 5], [2, 6], [6, 5], [0, 7], [7, 3]]
        : archetype === 1
          ? [[0, 1], [1, 2], [2, 6], [0, 3], [3, 4], [4, 6], [1, 5], [5, 4], [3, 5]]
          : archetype === 2
            ? [[0, 1], [1, 2], [2, 3], [3, 4], [4, 5], [5, 6], [6, 7], [7, 0], [1, 6], [2, 5]]
            : [[0, 1], [1, 2], [2, 3], [3, 4], [1, 5], [5, 3], [1, 6], [6, 4], [0, 7], [7, 5]];
    for (const [ia, ib] of edges) {
      const a = lobes[ia];
      const b = lobes[ib];
      if (!a || !b) continue;
      carveWindingTunnel(rng, map, a.tx, a.ty, b.tx, b.ty, nextInt(rng, 16, 20) / 10);
    }

    // Multi-walker Nuclear Throne Drunkard's Walkers chip natural branching side nooks & juts
    const targetInitialFill = nextInt(rng, 58, 63) / 100;
    const walkerCount = 6 + rc;
    for (let w = 0; w < walkerCount; w++) {
      if (measureCarveRatios(map).interiorRatio >= targetInitialFill) break;
      const origin = lobes[nextInt(rng, 0, lobes.length - 1)];
      let wx = origin.tx;
      let wy = origin.ty;
      let dirIdx = nextInt(rng, 0, 3);
      const steps = nextInt(rng, 14, 24);
      for (let s = 0; s < steps; s++) {
        if (chance(rng, 0.42)) {
          dirIdx = nextInt(rng, 0, 3);
        }
        const [dx, dy] = CARDINAL_DIRS[dirIdx];
        wx = Math.max(3, Math.min(width - 4, wx + dx * 2));
        wy = Math.max(3, Math.min(height - 4, wy + dy * 2));
        const br = chance(rng, 0.4) ? 1.85 : 1.45;
        carveOrganicEllipse(map, wx, wy, br, br);
        if (s % 4 === 3 && measureCarveRatios(map).interiorRatio >= targetInitialFill) break;
      }
    }
  }

  // Guarantee generous circular breathing plaza around player spawn (>= 4.5 tiles clear) & exit
  clearCircularPlaza(map, spawnTx, spawnTy, 4.9);
  clearCircularPlaza(map, exitTx, exitTy, 3.0);

  map.spawnX = tileToWorldCenter(spawnTx, TILE_SIZE);
  map.spawnY = tileToWorldCenter(spawnTy, TILE_SIZE);
  map.exitX = tileToWorldCenter(exitTx, TILE_SIZE);
  map.exitY = tileToWorldCenter(exitTy, TILE_SIZE);

  removeSingleTileWallSpecks(map);

  // Stamp distinct breachable interior wall islands (bastions, L-corners, notched mesas, dividers)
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
  tryStampIslands(desiredIslands, 2, 7.0, 260);
  tryStampIslands(desiredIslands, 1, 5.5, 220);

  // If a winding floorplan left tight corridors without room for >= 3 detached interior islands,
  // hollow a clean organic mini-clearing around spaced candidates and raise a 2x2 destructible pillar.
  const minRequiredIslands = 4;
  for (let a = 0; a < 180 && countInteriorWallIslands(map, 2) < minRequiredIslands; a++) {
    const ax = nextInt(rng, 6, width - 8);
    const ay = nextInt(rng, 6, height - 8);
    if (Math.hypot(ax + 0.5 - spawnTx, ay + 0.5 - spawnTy) < 6.4) continue;
    if (Math.hypot(ax + 0.5 - exitTx, ay + 0.5 - exitTy) < 4.4) continue;
    if (placedIslands.some((c) => Math.hypot(ax + 0.5 - c.tx, ay + 0.5 - c.ty) < 6.5)) continue;
    // Carve a 2-tile flanking loop right around the 2x2 destructible pillar core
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
    if (canPlaceInteriorIsland(map, ax, ay, pillar, spawnTx, spawnTy, exitTx, exitTy, 1, placedIslands, 5.5)) {
      const center = stampInteriorIsland(map, ax, ay, pillar, islandMask, DEFAULT_DESTRUCTIBLE_WALL_HP);
      placedIslands.push(center);
      placedClusters.push({ tx: Math.round(center.tx), ty: Math.round(center.ty) });
    }
  }

  // Enforce single connected BFS component before balancing walkable fill ratio
  enforceOuterBedrock(map);
  ensureMapConnectivity(map);
  ensureSingleWalkableComponent(map);

  // Maintain healthy non-shoebox walkable fill ratio (target ~0.50–0.66 of interior & active bbox)
  for (let iter = 0; iter < 30; iter++) {
    const stats = measureCarveRatios(map);
    if (stats.interiorRatio >= 0.50 && stats.bboxRatio >= 0.50) break;
    const reachableNow = computeReachableMask(map);
    const frontier: Array<{ tx: number; ty: number }> = [];
    for (let ty = 3; ty < height - 3; ty++) {
      for (let tx = 3; tx < width - 3; tx++) {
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
    for (let s = 0; s < 5; s++) {
      carveOrganicEllipse(map, cur.tx, cur.ty, 1.45, 1.45, islandMask);
      const [dx, dy] = CARDINAL_DIRS[nextInt(rng, 0, 3)];
      cur = {
        tx: Math.max(3, Math.min(width - 4, cur.tx + dx)),
        ty: Math.max(3, Math.min(height - 4, cur.ty + dy)),
      };
    }
  }

  // Trim overly wide rooms with extra notched L-islands or perimeter cliff buttresses
  for (let iter = 0; iter < 18; iter++) {
    const stats = measureCarveRatios(map);
    if (stats.bboxRatio <= 0.66) break;
    const prevCount = placedIslands.length;
    tryStampIslands(prevCount + 1, 2, 5.2, 60);
    if (placedIslands.length > prevCount) continue;

    // Fallback: jut a destructible cliff buttress inward from an exposed perimeter rock face
    const fromTop = chance(rng, 0.5);
    const bx = nextInt(rng, 5, width - 8);
    const bw = nextInt(rng, 2, 3);
    const bh = nextInt(rng, 2, 4);
    const by0 = fromTop ? 2 : height - 2 - bh;
    let ok = true;
    for (let dy = 0; dy < bh && ok; dy++) {
      for (let dx = 0; dx < bw; dx++) {
        const tx = bx + dx;
        const ty = by0 + dy;
        if (Math.hypot(tx - spawnTx, ty - spawnTy) < 6.0 || Math.hypot(tx - exitTx, ty - exitTy) < 4.2) {
          ok = false;
          break;
        }
      }
    }
    if (!ok) continue;
    const snapshot: Array<[number, number, TileKind]> = [];
    for (let dy = 0; dy < bh; dy++) {
      for (let dx = 0; dx < bw; dx++) {
        const tx = bx + dx;
        const ty = by0 + dy;
        snapshot.push([tx, ty, map.tiles[ty * width + tx] as TileKind]);
        setTileAt(map, tx, ty, TileKind.WallDestructible, DEFAULT_DESTRUCTIBLE_WALL_HP);
      }
    }
    if (measureCarveRatios(map).interiorRatio < 0.49) {
      for (const [tx, ty, prev] of snapshot) {
        setTileAt(map, tx, ty, prev);
      }
      break;
    }
  }

  // Ensure spawn/exit breathing rooms survive any sculpting pass
  clearCircularPlaza(map, spawnTx, spawnTy, 4.9);
  clearCircularPlaza(map, exitTx, exitTy, 3.0);
  enforceOuterBedrock(map);
  ensureMapConnectivity(map);
  ensureSingleWalkableComponent(map);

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

  // Cluster 2-3 tile destructible CoverCrate barricades along island corners, doorways & sightlines
  const canPlaceBarricade = (
    ax: number,
    ay: number,
    shape: ReadonlyArray<readonly [number, number]>,
    minClusterDist: number,
  ): boolean => {
    if (placedClusters.some((c) => Math.hypot(ax - c.tx, ay - c.ty) < minClusterDist)) {
      return false;
    }
    for (let i = 0; i < shape.length; i++) {
      const tx = ax + shape[i][0];
      const ty = ay + shape[i][1];
      if (tx < 3 || ty < 3 || tx >= width - 3 || ty >= height - 3) return false;
      if (Math.hypot(tx - spawnTx, ty - spawnTy) < 5.6) return false;
      if (Math.hypot(tx - exitTx, ty - exitTy) < 3.4) return false;
      if ((map.tiles[ty * width + tx] as TileKind) !== TileKind.Floor) return false;
      // Keep a 1-tile open margin so barricades never plug corridors or stick awkwardly into walls
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const nx = tx + dx;
          const ny = ty + dy;
          if ((map.tiles[ny * width + nx] as TileKind) !== TileKind.Floor) return false;
        }
      }
    }
    return true;
  };

  const targetBarricades = isArena ? 4 : Math.min(8, 4 + rc);
  const maxBarrelFocusedBarricades = 2;
  let barricadesPlaced = 0;
  let barrelFocusedPlaced = 0;
  const anchorPoints = [...pocketCenters, ...placedIslands.map((p) => ({ tx: Math.round(p.tx), ty: Math.round(p.ty) }))];
  for (let pass = 0; pass < 2 && barricadesPlaced < targetBarricades; pass++) {
    const minDist = pass === 0 ? 4.4 : 3.6;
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
      if (!canPlaceBarricade(ax, ay, shape, minDist)) continue;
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
      placedClusters.push({ tx: ax, ty: ay });
      barricadesPlaced += 1;
      if (barrelCountInShape > 0) barrelFocusedPlaced += 1;
    }
  }

  // Guarantee up to 2 explosive red barrel traps right beside distinct enemy pockets
  let pocketBarrelsPlaced = 0;
  for (const center of pocketCenters) {
    if (pocketBarrelsPlaced >= 2) break;
    let placedBarrel = false;
    for (let dy = -3; dy <= 3 && !placedBarrel; dy++) {
      for (let dx = -3; dx <= 3 && !placedBarrel; dx++) {
        const dist = Math.hypot(dx, dy);
        if (dist < 1.5 || dist > 3.6) continue;
        const bx = center.tx + dx;
        const by = center.ty + dy;
        if (bx < 3 || by < 3 || bx >= width - 3 || by >= height - 3) continue;
        if (!isExplosiveBarrelCoord(bx, by)) continue;
        if (Math.hypot(bx - spawnTx, by - spawnTy) < 6.0) continue;
        if (Math.hypot(bx - exitTx, by - exitTy) < 3.4) continue;
        if ((map.tiles[by * width + bx] as TileKind) !== TileKind.Floor) continue;
        if (countWalkableNeighbors8(map, bx, by) < 8) continue;
        setTileAt(map, bx, by, TileKind.CoverCrate, 40);
        placedBarrel = true;
        pocketBarrelsPlaced += 1;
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
  clearCircularPlaza(map, spawnTx, spawnTy, 4.9);
  clearCircularPlaza(map, exitTx, exitTy, 2.6);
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

  return {
    map,
    spawnPoints,
    chestPoints,
    ammoPoints,
    hubInteractables: [],
  };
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
      return generateSanctuaryRoom(node);
    case 'training':
      return generateTrainingRoom(node);
    case 'combat':
    case 'arena':
    case 'infinite':
    case 'shrine':
      return generateCombatDungeon(rng, node);
  }
}

/**
 * Generates deterministic 3-stall Mid-Run Shop offers scaled to current Act & Loop:
 *   - Left Stall (`weapons`): 6 unique weapons (including at least 1 reflecting melee option)
 *   - Center Stall (`upgrades`): 3 run-upgrade cards
 *   - Right Stall (`mods`): 3 unique loose weapon mods
 */
export function generateShopOffers(state: SimState): ShopOffer[] {
  const offers: ShopOffer[] = [];

  // 1. Left Stall: 6 unique weapons
  const pickedWeaponIds = new Set<number>();
  const weaponIds: number[] = [];
  for (let attempt = 0; attempt < 36 && weaponIds.length < 5; attempt++) {
    const uid = pickRandomWeaponForNode(state);
    if (!pickedWeaponIds.has(uid)) {
      pickedWeaponIds.add(uid);
      weaponIds.push(uid);
    }
  }
  const hasReflectMelee = weaponIds.some((uid) => weaponReflectsProjectiles(getWeaponDef(uid)));
  if (!hasReflectMelee) {
    const maxTier = Math.max(2, Math.min(6, state.act + 2 + state.loopCount));
    const meleePool = WEAPONS.filter(
      (w) => weaponReflectsProjectiles(w) && w.weaponTier <= maxTier && !pickedWeaponIds.has(w.uniqueId),
    );
    if (meleePool.length > 0) {
      const chosenMelee = meleePool[nextInt(state, 0, meleePool.length - 1)];
      pickedWeaponIds.add(chosenMelee.uniqueId);
      weaponIds.push(chosenMelee.uniqueId);
    }
  }
  for (let attempt = 0; attempt < 24 && weaponIds.length < 6; attempt++) {
    const uid = pickRandomWeaponForNode(state);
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
    const tierPriceCap = 120 + w.weaponTier * 45 + state.loopCount * 40;
    offers.push({
      id: `shop_wep_${w.uniqueId}`,
      kind: 'weapon',
      stall: 'weapons',
      name: w.name,
      price: Math.max(70, Math.min(w.price, tierPriceCap)),
      weaponUniqueId: w.uniqueId,
      purchased: false,
    });
  }

  // 2. Center Stall: 3 run-upgrade cards
  const thirdRoll = nextInt(state, 0, 1);
  offers.push(
    {
      id: 'shop_upg_max_hp',
      kind: 'upgrade_max_hp',
      stall: 'upgrades',
      name: 'VALKYRIE HEART',
      description: 'Gain +25 MAX HP and restore 25 vitality immediately.',
      price: 85 + state.act * 25,
      purchased: false,
    },
    {
      id: 'shop_upg_dash',
      kind: 'upgrade_dash',
      stall: 'upgrades',
      name: 'SLEIPNIR CHARGE',
      description: 'Gain +1 Ability / Dash charge and reset cooldown instantly.',
      price: 120 + state.act * 35,
      purchased: false,
    },
    thirdRoll === 0
      ? {
          id: 'shop_upg_ammo_cap',
          kind: 'upgrade_ammo_cap',
          stall: 'upgrades',
          name: 'WARBAND BANDOLIER',
          description: 'Expand all ammo capacities by +30% and refill every reserve.',
          price: 75 + state.act * 20,
          purchased: false,
        }
      : {
          id: 'shop_upg_power',
          kind: 'upgrade_power',
          stall: 'upgrades',
          name: 'BERSERKER CORE',
          description: 'Gain +10% critical strike chance and charge Power to 100%.',
          price: 110 + state.act * 30,
          purchased: false,
        },
  );

  // 3. Right Stall: 3 unique loose weapon mods (prefer distinct categories for instant visual scan)
  const pickedModIds = new Set<string>();
  const pickedModCats = new Set<string>();
  const modIds: string[] = [];
  for (let attempt = 0; attempt < 30 && modIds.length < 3; attempt++) {
    const mid = pickRandomModForNode(state);
    if (pickedModIds.has(mid)) continue;
    const cat = getModDef(mid).category;
    if (attempt < 20 && pickedModCats.has(cat)) continue;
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
      price: Math.max(95, mod.price),
      modId: mod.id,
      purchased: false,
    });
  }

  return offers;
}
