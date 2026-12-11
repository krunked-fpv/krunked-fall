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
  computeReachableMask,
  createEmptyTileMap,
  enforceOuterBedrock,
  ensureMapConnectivity,
  isWalkableTile,
  setTileAt,
  tileToWorldCenter,
  worldToTile,
} from './tilemap.js';

export interface GeneratedWorld {
  map: TileMapState;
  spawnPoints: Array<{ x: number; y: number }>;
  chestPoints: Array<{ x: number; y: number }>;
  ammoPoints: Array<{ x: number; y: number }>;
  hubInteractables: HubInteractable[];
}

interface RoomRect {
  x: number;
  y: number;
  w: number;
  h: number;
  cx: number;
  cy: number;
}

function carveRect(map: TileMapState, x0: number, y0: number, w: number, h: number): void {
  const xStart = Math.max(1, x0);
  const yStart = Math.max(1, y0);
  const xEnd = Math.min(map.width - 2, x0 + w - 1);
  const yEnd = Math.min(map.height - 2, y0 + h - 1);
  for (let y = yStart; y <= yEnd; y++) {
    for (let x = xStart; x <= xEnd; x++) {
      setTileAt(map, x, y, TileKind.Floor);
    }
  }
}

function carveCorridor(
  map: TileMapState,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  halfWidth = 1,
): void {
  let cx = Math.max(2, Math.min(map.width - 3, x0));
  let cy = Math.max(2, Math.min(map.height - 3, y0));
  const tx = Math.max(2, Math.min(map.width - 3, x1));
  const ty = Math.max(2, Math.min(map.height - 3, y1));

  while (cx !== tx) {
    for (let dy = -halfWidth; dy <= halfWidth; dy++) {
      setTileAt(map, cx, cy + dy, TileKind.Floor);
    }
    cx += cx < tx ? 1 : -1;
  }
  while (cy !== ty) {
    for (let dx = -halfWidth; dx <= halfWidth; dx++) {
      setTileAt(map, cx + dx, cy, TileKind.Floor);
    }
    cy += cy < ty ? 1 : -1;
  }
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
  const width = 36;
  const height = 22;
  const map = createEmptyTileMap(width, height, node.biomeId, TileKind.Floor, TILE_SIZE);

  // Firing range lanes with destructible barriers & cover crates
  for (let laneY = 6; laneY <= 16; laneY += 5) {
    setTileAt(map, 14, laneY, TileKind.WallDestructible, 60);
    setTileAt(map, 14, laneY + 1, TileKind.CoverCrate, 30);
    setTileAt(map, 22, laneY, TileKind.CoverCrate, 30);
  }

  map.spawnX = tileToWorldCenter(4, TILE_SIZE);
  map.spawnY = tileToWorldCenter(Math.floor(height / 2), TILE_SIZE);
  map.exitX = tileToWorldCenter(width - 4, TILE_SIZE);
  map.exitY = tileToWorldCenter(Math.floor(height / 2), TILE_SIZE);
  map.exitUnlocked = false;

  ensureMapConnectivity(map);

  const spawnPoints = [
    { x: tileToWorldCenter(18, TILE_SIZE), y: tileToWorldCenter(6, TILE_SIZE) },
    { x: tileToWorldCenter(25, TILE_SIZE), y: tileToWorldCenter(11, TILE_SIZE) },
    { x: tileToWorldCenter(18, TILE_SIZE), y: tileToWorldCenter(16, TILE_SIZE) },
    { x: tileToWorldCenter(28, TILE_SIZE), y: tileToWorldCenter(7, TILE_SIZE) },
    { x: tileToWorldCenter(28, TILE_SIZE), y: tileToWorldCenter(15, TILE_SIZE) },
  ];

  return {
    map,
    spawnPoints,
    chestPoints: [{ x: tileToWorldCenter(26, TILE_SIZE), y: tileToWorldCenter(11, TILE_SIZE) }],
    ammoPoints: [],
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

function generateCombatDungeon(rng: RngCarrier, node: BiomeNodeDef): GeneratedWorld {
  const isArena = node.nodeType === 'arena';
  const rc = Math.max(1, Math.min(4, node.roomCount || 2));
  const width = isArena ? 42 : 38 + rc * 5;
  const height = isArena ? 26 : 24 + rc * 3;

  // Start filled with destructible stone walls so combat feels richly carved & breachable
  const map = createEmptyTileMap(
    width,
    height,
    node.biomeId,
    isArena ? TileKind.Floor : TileKind.WallDestructible,
    TILE_SIZE,
  );

  const rooms: RoomRect[] = [];
  const placedClusters: Array<{ tx: number; ty: number }> = [];

  if (isArena) {
    // Open coliseum with radial destructible cover rings
    for (let i = 0; i < 4; i++) {
      const rx = i % 2 === 0 ? 10 : width - 13;
      const ry = i < 2 ? 7 : height - 10;
      setTileAt(map, rx, ry, TileKind.WallDestructible, 70);
      setTileAt(map, rx + 1, ry, TileKind.WallDestructible, 70);
      setTileAt(map, rx, ry + 1, TileKind.CoverCrate, 48);
      setTileAt(map, rx + 1, ry + 1, TileKind.CoverCrate, 48);
    }
    map.spawnX = tileToWorldCenter(6, TILE_SIZE);
    map.spawnY = tileToWorldCenter(Math.floor(height / 2), TILE_SIZE);
    map.exitX = tileToWorldCenter(width - 6, TILE_SIZE);
    map.exitY = tileToWorldCenter(Math.floor(height / 2), TILE_SIZE);
  } else {
    const addRoom = (rx: number, ry: number, rw: number, rh: number): RoomRect => {
      const cw = Math.min(rw, width - 4);
      const ch = Math.min(rh, height - 4);
      const cx0 = Math.max(2, Math.min(width - cw - 2, rx));
      const cy0 = Math.max(2, Math.min(height - ch - 2, ry));
      carveRect(map, cx0, cy0, cw, ch);
      const room: RoomRect = {
        x: cx0,
        y: cy0,
        w: cw,
        h: ch,
        cx: Math.floor(cx0 + cw / 2),
        cy: Math.floor(cy0 + ch / 2),
      };
      rooms.push(room);
      return room;
    };

    // Three wide anchor halls spanning west -> center -> east so active arenas fill 640x360 cleanly
    const westW = nextInt(rng, 16, 20);
    const westH = nextInt(rng, 14, 18);
    const startRoom = addRoom(
      nextInt(rng, 2, 4),
      Math.floor((height - westH) / 2) + nextInt(rng, -2, 2),
      westW,
      westH,
    );

    const midW = nextInt(rng, 18, 24);
    const midH = nextInt(rng, 14, Math.min(20, height - 4));
    addRoom(
      Math.floor((width - midW) / 2) + nextInt(rng, -2, 2),
      Math.floor((height - midH) / 2) + nextInt(rng, -2, 2),
      midW,
      midH,
    );

    const eastW = nextInt(rng, 16, 20);
    const eastH = nextInt(rng, 14, 18);
    const endRoom = addRoom(
      width - eastW - nextInt(rng, 2, 4),
      Math.floor((height - eastH) / 2) + nextInt(rng, -2, 2),
      eastW,
      eastH,
    );

    // Carve generous flanking alcoves for organic canyon/ruin wall silhouettes
    const extraRooms = Math.max(2, rc + 1);
    for (let i = 0; i < extraRooms; i++) {
      const rw = nextInt(rng, 13, 18);
      const rh = nextInt(rng, 10, 14);
      const rx = nextInt(rng, 2, Math.max(2, width - rw - 2));
      const ry =
        i % 2 === 0
          ? nextInt(rng, 2, Math.max(2, Math.floor((height - rh) * 0.45)))
          : nextInt(rng, Math.max(2, Math.floor((height - rh) * 0.55)), Math.max(2, height - rh - 2));
      addRoom(rx, ry, rw, rh);
    }

    // Wide 5-tile corridors & flanking loops prevent cramped closets or dead pockets
    const sortedRooms = [...rooms].sort((a, b) => a.cx - b.cx);
    for (let i = 1; i < sortedRooms.length; i++) {
      carveCorridor(map, sortedRooms[i - 1].cx, sortedRooms[i - 1].cy, sortedRooms[i].cx, sortedRooms[i].cy, 2);
      if (i >= 2 && chance(rng, 0.7)) {
        carveCorridor(map, sortedRooms[i - 2].cx, sortedRooms[i - 2].cy, sortedRooms[i].cx, sortedRooms[i].cy, 2);
      }
    }

    const spawnTileX = Math.max(5, Math.min(width - 6, startRoom.cx));
    const spawnTileY = Math.max(5, Math.min(height - 6, startRoom.cy));
    const exitTileX = Math.max(5, Math.min(width - 6, endRoom.cx));
    const exitTileY = Math.max(5, Math.min(height - 6, endRoom.cy));

    // Guarantee open breathing plaza around player spawn (>= 4.5 tiles clear) & exit
    clearCircularPlaza(map, spawnTileX, spawnTileY, 4.8);
    clearCircularPlaza(map, exitTileX, exitTileY, 3.6);

    map.spawnX = tileToWorldCenter(spawnTileX, TILE_SIZE);
    map.spawnY = tileToWorldCenter(spawnTileY, TILE_SIZE);
    map.exitX = tileToWorldCenter(exitTileX, TILE_SIZE);
    map.exitY = tileToWorldCenter(exitTileY, TILE_SIZE);

    // Count walkable floor to size spaced tactical cover clusters cleanly (no confetti clutter)
    let floorCount = 0;
    for (let i = 0; i < map.tiles.length; i++) {
      if ((map.tiles[i] as TileKind) === TileKind.Floor) floorCount++;
    }
    const targetClusters = Math.max(
      4,
      Math.min(11, Math.round((floorCount / 115) * (0.85 + Math.min(0.6, node.destructibleRatio * 0.5)))),
    );
    const hasOpenClusterFootprint = (ax: number, ay: number): boolean => {
      for (let dy = -1; dy <= 2; dy++) {
        for (let dx = -1; dx <= 2; dx++) {
          const tx = ax + dx;
          const ty = ay + dy;
          if (tx < 3 || ty < 3 || tx >= width - 3 || ty >= height - 3) return false;
          if ((map.tiles[ty * width + tx] as TileKind) !== TileKind.Floor) return false;
        }
      }
      return true;
    };

    const clusterAttempts = targetClusters * 28;
    for (let attempt = 0; attempt < clusterAttempts && placedClusters.length < targetClusters; attempt++) {
      const ax = nextInt(rng, 4, width - 6);
      const ay = nextInt(rng, 4, height - 6);
      // Keep >= 5.5 tiles clear of player spawn and >= 4.5 tiles clear of exit
      if (Math.hypot(ax + 0.5 - spawnTileX, ay + 0.5 - spawnTileY) < 5.8) continue;
      if (Math.hypot(ax + 0.5 - exitTileX, ay + 0.5 - exitTileY) < 4.5) continue;
      if (placedClusters.some((c) => Math.hypot(ax - c.tx, ay - c.ty) < 5.5)) continue;
      if (!hasOpenClusterFootprint(ax, ay)) continue;

      if (chance(rng, 0.42)) {
        // Chunky 2x2 destructible pillar with wide firing lanes on all four sides
        setTileAt(map, ax, ay, TileKind.WallDestructible, 78);
        setTileAt(map, ax + 1, ay, TileKind.WallDestructible, 78);
        setTileAt(map, ax, ay + 1, TileKind.WallDestructible, 78);
        setTileAt(map, ax + 1, ay + 1, TileKind.WallDestructible, 78);
      } else {
        // Compact 2-3 piece cover crate/barrel cluster sturdy enough to soak enemy salvos
        const shape = nextInt(rng, 0, 2);
        setTileAt(map, ax, ay, TileKind.CoverCrate, 52);
        if (shape === 0) {
          setTileAt(map, ax + 1, ay, TileKind.CoverCrate, 52);
        } else if (shape === 1) {
          setTileAt(map, ax, ay + 1, TileKind.CoverCrate, 52);
        } else {
          setTileAt(map, ax + 1, ay, TileKind.CoverCrate, 52);
          setTileAt(map, ax, ay + 1, TileKind.CoverCrate, 52);
        }
      }
      placedClusters.push({ tx: ax, ty: ay });
    }

    // Biome hazards (Lava pools / Water pits) placed sparingly away from spawn & exit
    if (node.palette.hasLavaLake || node.palette.hasWaterDistort) {
      const hazard = node.palette.hasLavaLake ? TileKind.Lava : TileKind.PitOrWater;
      const poolCount = nextInt(rng, 1, 3);
      for (let p = 0; p < poolCount; p++) {
        const rm = rooms[nextInt(rng, 0, rooms.length - 1)];
        const px = nextInt(rng, rm.x + 2, Math.max(rm.x + 2, rm.x + rm.w - 4));
        const py = nextInt(rng, rm.y + 2, Math.max(rm.y + 2, rm.y + rm.h - 4));
        if (Math.hypot(px - spawnTileX, py - spawnTileY) < 6) continue;
        if (Math.hypot(px - exitTileX, py - exitTileY) < 4.5) continue;
        setTileAt(map, px, py, hazard);
        setTileAt(map, px + 1, py, hazard);
      }
    }
  }

  enforceOuterBedrock(map);
  ensureMapConnectivity(map);

  // Collect verified BFS-reachable spawn & chest points (strictly >= 6 tiles from player spawn)
  const reachable = computeReachableMask(map);
  const openSightlineTiles: Array<{ tx: number; ty: number }> = [];
  const allReachableTiles: Array<{ tx: number; ty: number }> = [];
  const spawnTx = worldToTile(map.spawnX, TILE_SIZE);
  const spawnTy = worldToTile(map.spawnY, TILE_SIZE);
  const exitTx = worldToTile(map.exitX, TILE_SIZE);
  const exitTy = worldToTile(map.exitY, TILE_SIZE);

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
    // 3 guaranteed perimeter ammo supply pickups for Combat Arenas
    const arenaAmmoTiles: Array<[number, number]> = [
      [Math.floor(width / 2), 4],
      [Math.floor(width / 2), height - 5],
      [width - 9, 8],
    ];
    for (const [ax, ay] of arenaAmmoTiles) {
      setTileAt(map, ax, ay, TileKind.Floor);
      ammoPoints.push({
        x: tileToWorldCenter(ax, TILE_SIZE),
        y: tileToWorldCenter(ay, TILE_SIZE),
      });
    }
  }

  if (allReachableTiles.length > 0) {
    const desiredSpawns = Math.min(20, Math.max(9, Math.floor(allReachableTiles.length / 28)));
    let pickedSpawns: Array<{ tx: number; ty: number }> = [];
    if (!isArena) {
      // Distribute enemies into 2-3 distinct tactical pockets guarding cover clusters/alcoves
      const pocketCount = rc <= 1 ? 2 : 3;
      const farPrimary = openSightlineTiles.filter(
        (pt) => Math.hypot(pt.tx - spawnTx, pt.ty - spawnTy) >= 8.0,
      );
      const farFallback = allReachableTiles.filter(
        (pt) => Math.hypot(pt.tx - spawnTx, pt.ty - spawnTy) >= 7.0,
      );
      const nearCoverPrimary =
        placedClusters.length > 0
          ? farPrimary.filter((pt) =>
              placedClusters.some((c) => {
                const d = Math.hypot(pt.tx - (c.tx + 0.5), pt.ty - (c.ty + 0.5));
                return d >= 2.0 && d <= 4.8;
              }),
            )
          : farPrimary;
      const pocketCenters = pickSpacedTiles(
        rng,
        nearCoverPrimary.length >= pocketCount ? nearCoverPrimary : farPrimary,
        farFallback.length > 0 ? farFallback : allReachableTiles,
        pocketCount,
        10.5,
      ).sort((a, b) => a.tx - b.tx);

      const perPocket = Math.max(3, Math.ceil(desiredSpawns / Math.max(1, pocketCenters.length)));
      const pocketBuckets: Array<Array<{ tx: number; ty: number }>> = [];
      const priorPocketTiles: Array<{ tx: number; ty: number }> = [];
      for (const center of pocketCenters) {
        const localPrimary = farPrimary.filter(
          (pt) => Math.hypot(pt.tx - center.tx, pt.ty - center.ty) <= 4.8,
        );
        const localFallback = allReachableTiles.filter(
          (pt) => Math.hypot(pt.tx - center.tx, pt.ty - center.ty) <= 7.2,
        );
        const squad = pickSpacedTiles(
          rng,
          localPrimary,
          localFallback,
          perPocket,
          2.6,
          priorPocketTiles,
          4.8,
        );
        pocketBuckets.push(squad);
        priorPocketTiles.push(...squad);
      }
      // Interleave round-robin across pockets so even trimmed Act 1 rooms populate every pocket evenly
      for (let slot = 0; slot < perPocket && pickedSpawns.length < desiredSpawns; slot++) {
        for (let b = 0; b < pocketBuckets.length && pickedSpawns.length < desiredSpawns; b++) {
          const tile = pocketBuckets[b][slot];
          if (tile) pickedSpawns.push(tile);
        }
      }
    }
    if (pickedSpawns.length === 0) {
      pickedSpawns = pickSpacedTiles(rng, openSightlineTiles, allReachableTiles, desiredSpawns, 4.2);
    }
    for (const chosen of pickedSpawns) {
      spawnPoints.push({
        x: tileToWorldCenter(chosen.tx, TILE_SIZE),
        y: tileToWorldCenter(chosen.ty, TILE_SIZE),
      });
    }

    // Place 1-2 well-separated treasure chests clear of spawn, exit, and immediate south walls
    const chestCount = isArena ? 1 : 2;
    const chestPool = openSightlineTiles.filter(
      (pt) => Math.hypot(pt.tx - exitTx, pt.ty - exitTy) > 3.5 && !isWallTileAt(map, pt.tx, pt.ty - 1),
    );
    const chestFallback = allReachableTiles.filter(
      (pt) => Math.hypot(pt.tx - exitTx, pt.ty - exitTy) > 2.5,
    );
    const pickedChests = pickSpacedTiles(rng, chestPool, chestFallback, chestCount, 8.0, pickedSpawns, 2.5);
    for (const chosen of pickedChests) {
      chestPoints.push({
        x: tileToWorldCenter(chosen.tx, TILE_SIZE),
        y: tileToWorldCenter(chosen.ty, TILE_SIZE),
      });
    }

    // Place 2-3 guaranteed spaced BFS-reachable ammo supply pickups in non-arena combat dungeons
    if (!isArena) {
      const ammoCount = rc >= 3 ? 3 : 2;
      const pickedAmmo = pickSpacedTiles(rng, openSightlineTiles, allReachableTiles, ammoCount, 7.0, pickedChests, 3.0);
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
