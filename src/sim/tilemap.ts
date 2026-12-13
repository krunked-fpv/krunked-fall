// ============================================================================
// KRUNKEDFALL — Tilemap Queries, Destructible Walls & BFS Connectivity
// ============================================================================
// Pure deterministic grid operations guaranteeing indestructible outer bedrock,
// progressive crack/shatter wall destruction, and verified BFS reachability.

import {
  TILE_SIZE,
  TileKind,
  type SimState,
  type TileMapState,
} from '../contracts/index.js';
import { getBiomePalette } from '../data/index.js';

export const DEFAULT_DESTRUCTIBLE_WALL_HP = 78;
export const DEFAULT_COVER_CRATE_HP = 52;
export const DEFAULT_EMP_BARREL_HP = 36;
export const DEFAULT_SECRET_WALL_HP = 45;
export const EXPLOSIVE_BARREL_RADIUS = 64;
export const EXPLOSIVE_BARREL_DAMAGE = 58;
export const EXPLOSIVE_BARREL_MAX_SELF_DAMAGE = 14;
export const EMP_BARREL_RADIUS = 112;

export type BarrelDetonationHandler = (state: SimState, worldX: number, worldY: number) => void;
export type SecretWallRevealHandler = (state: SimState, worldX: number, worldY: number) => void;
let barrelDetonationHandler: BarrelDetonationHandler | null = null;
let empBarrelDetonationHandler: BarrelDetonationHandler | null = null;
let secretWallRevealHandler: SecretWallRevealHandler | null = null;

/**
 * Registers the deterministic combat explosion callback invoked when an
 * explosive red barrel cover tile is shattered (avoids circular ESM imports).
 */
export function setBarrelDetonationHandler(handler: BarrelDetonationHandler): void {
  barrelDetonationHandler = handler;
}

/**
 * Registers the deterministic EMP shock-chain callback invoked when a blue
 * EMP barrel tile is detonated in Lab / Industrial / Darkcity biomes.
 */
export function setEmpBarrelDetonationHandler(handler: BarrelDetonationHandler): void {
  empBarrelDetonationHandler = handler;
}

/**
 * Registers the deterministic secret-alcove reward callback invoked when a
 * Cracked Secret-Stash Wall is breached by explosives, drills, hammers, or heavy ordnance.
 */
export function setSecretWallRevealHandler(handler: SecretWallRevealHandler): void {
  secretWallRevealHandler = handler;
}

/**
 * Returns true if `(tileX, tileY)` holds an armed blue EMP barrel.
 */
export function isEmpBarrelTile(map: TileMapState, tileX: number, tileY: number): boolean {
  if (map.biomeId === 'hub' || isOuterPerimeter(map, tileX, tileY)) return false;
  return getTileAt(map, tileX, tileY) === TileKind.EmpBarrel;
}

/**
 * Matches the deterministic tile hash used by the renderer so every red barrel
 * prop tile outside the Hub functions as a real explosive combat barrel.
 */
export function isExplosiveBarrelCoord(tileX: number, tileY: number): boolean {
  const tileHash = ((tileX * 73856093) ^ (tileY * 19349663)) >>> 0;
  return tileHash % 5 === 0;
}

/**
 * Returns true if `(tileX, tileY)` currently holds an armed explosive barrel tile.
 */
export function isExplosiveBarrelTile(map: TileMapState, tileX: number, tileY: number): boolean {
  if (map.biomeId === 'hub' || isOuterPerimeter(map, tileX, tileY)) return false;
  return getTileAt(map, tileX, tileY) === TileKind.CoverCrate && isExplosiveBarrelCoord(tileX, tileY);
}

export function createEmptyTileMap(
  width: number,
  height: number,
  biomeId: string,
  fillKind: TileKind = TileKind.Floor,
  tileSize = TILE_SIZE,
): TileMapState {
  const total = width * height;
  const tiles = new Uint8Array(total);
  const tileHp = new Uint16Array(total);
  const tileMaxHp = new Uint16Array(total);

  tiles.fill(fillKind);
  if (fillKind === TileKind.WallDestructible) {
    tileHp.fill(DEFAULT_DESTRUCTIBLE_WALL_HP);
    tileMaxHp.fill(DEFAULT_DESTRUCTIBLE_WALL_HP);
  } else if (fillKind === TileKind.CoverCrate) {
    tileHp.fill(DEFAULT_COVER_CRATE_HP);
    tileMaxHp.fill(DEFAULT_COVER_CRATE_HP);
  }

  const map: TileMapState = {
    width,
    height,
    tileSize,
    tiles,
    tileHp,
    tileMaxHp,
    biomeId,
    spawnX: tileToWorldCenter(2, tileSize),
    spawnY: tileToWorldCenter(Math.floor(height / 2), tileSize),
    exitX: tileToWorldCenter(width - 3, tileSize),
    exitY: tileToWorldCenter(Math.floor(height / 2), tileSize),
    exitUnlocked: false,
  };

  enforceOuterBedrock(map);
  return map;
}

export function isOuterPerimeter(map: TileMapState, tileX: number, tileY: number): boolean {
  return tileX <= 0 || tileY <= 0 || tileX >= map.width - 1 || tileY >= map.height - 1;
}

export function enforceOuterBedrock(map: TileMapState): void {
  const { width, height, tiles, tileHp, tileMaxHp } = map;
  for (let x = 0; x < width; x++) {
    const topIdx = x;
    const botIdx = (height - 1) * width + x;
    tiles[topIdx] = TileKind.WallBedrock;
    tileHp[topIdx] = 0;
    tileMaxHp[topIdx] = 0;
    tiles[botIdx] = TileKind.WallBedrock;
    tileHp[botIdx] = 0;
    tileMaxHp[botIdx] = 0;
  }
  for (let y = 0; y < height; y++) {
    const leftIdx = y * width;
    const rightIdx = y * width + (width - 1);
    tiles[leftIdx] = TileKind.WallBedrock;
    tileHp[leftIdx] = 0;
    tileMaxHp[leftIdx] = 0;
    tiles[rightIdx] = TileKind.WallBedrock;
    tileHp[rightIdx] = 0;
    tileMaxHp[rightIdx] = 0;
  }
}

export function isSolidTile(kind: TileKind): boolean {
  return (
    kind === TileKind.WallDestructible ||
    kind === TileKind.WallBedrock ||
    kind === TileKind.CoverCrate ||
    kind === TileKind.CrackedSecretWall ||
    kind === TileKind.EmpBarrel
  );
}

export function isBlockingForMover(kind: TileKind, isFlier = false): boolean {
  if (isSolidTile(kind)) return true;
  if (!isFlier && kind === TileKind.PitOrWater) return true;
  return false;
}

export function isWalkableTile(kind: TileKind): boolean {
  return (
    kind === TileKind.Floor ||
    kind === TileKind.Rubble ||
    kind === TileKind.IceSlick ||
    kind === TileKind.AcidFloor ||
    kind === TileKind.SporeVent ||
    kind === TileKind.ShockGrid ||
    kind === TileKind.SpikePlate
  );
}

export function isDestructibleTile(kind: TileKind): boolean {
  return (
    kind === TileKind.WallDestructible ||
    kind === TileKind.CoverCrate ||
    kind === TileKind.CrackedSecretWall ||
    kind === TileKind.EmpBarrel
  );
}

export function worldToTile(coord: number, tileSize = TILE_SIZE): number {
  return Math.floor(coord / tileSize);
}

export function tileToWorldCenter(tileCoord: number, tileSize = TILE_SIZE): number {
  return (tileCoord + 0.5) * tileSize;
}

export function getTileAt(map: TileMapState, tileX: number, tileY: number): TileKind {
  if (tileX < 0 || tileY < 0 || tileX >= map.width || tileY >= map.height) {
    return TileKind.WallBedrock;
  }
  return map.tiles[tileY * map.width + tileX] as TileKind;
}

export function setTileAt(
  map: TileMapState,
  tileX: number,
  tileY: number,
  kind: TileKind,
  customHp?: number,
): void {
  if (tileX < 0 || tileY < 0 || tileX >= map.width || tileY >= map.height) {
    return;
  }
  // Outer perimeter must always stay indestructible WallBedrock
  if (isOuterPerimeter(map, tileX, tileY) && kind !== TileKind.WallBedrock) {
    return;
  }
  const idx = tileY * map.width + tileX;
  map.tiles[idx] = kind;
  if (kind === TileKind.WallDestructible) {
    const hp = customHp ?? DEFAULT_DESTRUCTIBLE_WALL_HP;
    map.tileHp[idx] = hp;
    map.tileMaxHp[idx] = hp;
  } else if (kind === TileKind.CoverCrate) {
    const hp = customHp ?? DEFAULT_COVER_CRATE_HP;
    map.tileHp[idx] = hp;
    map.tileMaxHp[idx] = hp;
  } else if (kind === TileKind.EmpBarrel) {
    const hp = customHp ?? DEFAULT_EMP_BARREL_HP;
    map.tileHp[idx] = hp;
    map.tileMaxHp[idx] = hp;
  } else if (kind === TileKind.CrackedSecretWall) {
    const hp = customHp ?? DEFAULT_SECRET_WALL_HP;
    map.tileHp[idx] = hp;
    map.tileMaxHp[idx] = hp;
  } else {
    map.tileHp[idx] = 0;
    map.tileMaxHp[idx] = 0;
  }
}

/**
 * Applies damage to a single interior tile. Outer bedrock is strictly immune.
 * Emits `wall_crack` when crossing 66% / 33% HP thresholds and shatters to
 * `TileKind.Rubble` with `wall_shatter` when HP reaches 0.
 *
 * Returns `true` if the tile shattered on this hit.
 */
export function damageTile(
  state: SimState,
  tileX: number,
  tileY: number,
  damage: number,
  isHeavyBreach = false,
): boolean {
  const map = state.map;
  if (damage <= 0) return false;
  if (isOuterPerimeter(map, tileX, tileY)) return false;
  if (tileX < 0 || tileY < 0 || tileX >= map.width || tileY >= map.height) {
    return false;
  }

  const idx = tileY * map.width + tileX;
  const kind = map.tiles[idx] as TileKind;
  if (!isDestructibleTile(kind)) {
    return false;
  }

  // Cracked Secret-Stash Walls require explosives, drills, hammers/melee slam, or heavy ordnance
  // (damage >= 22 or explicit isHeavyBreach flag); light peashooter shots cannot breach them.
  if (kind === TileKind.CrackedSecretWall && !isHeavyBreach && damage < 22) {
    return false;
  }

  const maxHp = Math.max(
    1,
    map.tileMaxHp[idx] ||
      (kind === TileKind.CoverCrate
        ? DEFAULT_COVER_CRATE_HP
        : kind === TileKind.EmpBarrel
          ? DEFAULT_EMP_BARREL_HP
          : kind === TileKind.CrackedSecretWall
            ? DEFAULT_SECRET_WALL_HP
            : DEFAULT_DESTRUCTIBLE_WALL_HP),
  );
  const prevHp = map.tileHp[idx] > 0 ? map.tileHp[idx] : maxHp;
  const prevRatio = prevHp / maxHp;

  const effectiveDamage =
    kind === TileKind.CrackedSecretWall && isHeavyBreach ? Math.max(damage * 2, maxHp) : damage;
  const dmgInt = Math.max(1, Math.round(effectiveDamage));
  const nextHp = Math.max(0, prevHp - dmgInt);
  map.tileHp[idx] = nextHp;
  map.tileMaxHp[idx] = maxHp;

  const cx = tileToWorldCenter(tileX, map.tileSize);
  const cy = tileToWorldCenter(tileY, map.tileSize);

  const isBarrel =
    state.screenMode !== 'hub' &&
    kind === TileKind.CoverCrate &&
    map.biomeId !== 'hub' &&
    isExplosiveBarrelCoord(tileX, tileY);
  const isEmpBarrel = state.screenMode !== 'hub' && kind === TileKind.EmpBarrel && map.biomeId !== 'hub';
  const isSecretWall = kind === TileKind.CrackedSecretWall;

  if (nextHp <= 0) {
    map.tiles[idx] = TileKind.Rubble;
    map.tileHp[idx] = 0;
    state.runStats.wallsDestroyed += 1;
    const palette = getBiomePalette(map.biomeId);
    state.events.push({
      type: 'wall_shatter',
      tileX,
      tileY,
      x: cx,
      y: cy,
      color: isEmpBarrel
        ? '#38e0ff'
        : isSecretWall
          ? '#ffd166'
          : isBarrel
            ? '#e04f3a'
            : kind === TileKind.CoverCrate
              ? '#b07d4f'
              : palette.wallFaceColor,
    });
    if (isBarrel && barrelDetonationHandler) {
      barrelDetonationHandler(state, cx, cy);
    } else if (isEmpBarrel && empBarrelDetonationHandler) {
      empBarrelDetonationHandler(state, cx, cy);
    } else if (isSecretWall) {
      let rewardX = cx;
      let rewardY = cy;
      if (map.secretWall && !map.secretWall.revealed && map.secretWall.tx === tileX && map.secretWall.ty === tileY) {
        map.secretWall.revealed = true;
        let sumX = 0;
        let sumY = 0;
        let carved = 0;
        for (const a of map.secretWall.alcoveTiles) {
          if (isOuterPerimeter(map, a.tx, a.ty)) continue;
          const aIdx = a.ty * map.width + a.tx;
          map.tiles[aIdx] = TileKind.Rubble;
          map.tileHp[aIdx] = 0;
          map.tileMaxHp[aIdx] = 0;
          sumX += tileToWorldCenter(a.tx, map.tileSize);
          sumY += tileToWorldCenter(a.ty, map.tileSize);
          carved += 1;
        }
        if (carved > 0) {
          rewardX = sumX / carved;
          rewardY = sumY / carved;
        }
      }
      state.runStats.secretWallsOpened = (state.runStats.secretWallsOpened ?? 0) + 1;
      state.events.push({
        type: 'floating_text',
        x: rewardX,
        y: rewardY - 12,
        text: 'SECRET STASH!',
        color: '#ffd166',
        scale: 1.2,
      });
      if (secretWallRevealHandler) {
        secretWallRevealHandler(state, rewardX, rewardY);
      }
    }
    return true;
  }

  const nextRatio = nextHp / maxHp;
  if ((prevRatio > 0.66 && nextRatio <= 0.66) || (prevRatio > 0.33 && nextRatio <= 0.33)) {
    state.events.push({
      type: 'wall_crack',
      tileX,
      tileY,
      x: cx,
      y: cy,
      ratio: nextRatio,
    });
    if (
      (isBarrel || isEmpBarrel) &&
      Math.hypot(state.player.x - cx, state.player.y - cy) <= EXPLOSIVE_BARREL_RADIUS + 14
    ) {
      state.events.push({
        type: 'floating_text',
        x: cx,
        y: cy - 12,
        text: isEmpBarrel ? 'EMP DANGER!' : 'DANGER!',
        color: isEmpBarrel ? '#38e0ff' : '#ff9f1c',
        scale: 0.9,
      });
    }
  }

  return false;
}

/**
 * Damages all destructible tiles overlapping a world-space blast circle.
 * Returns the number of tiles shattered.
 */
export function damageTilesInRadius(
  state: SimState,
  worldX: number,
  worldY: number,
  radius: number,
  damage: number,
): number {
  const map = state.map;
  const ts = map.tileSize;
  const minTx = Math.max(1, Math.floor((worldX - radius) / ts));
  const maxTx = Math.min(map.width - 2, Math.floor((worldX + radius) / ts));
  const minTy = Math.max(1, Math.floor((worldY - radius) / ts));
  const maxTy = Math.min(map.height - 2, Math.floor((worldY + radius) / ts));
  const rSq = (radius + ts * 0.5) * (radius + ts * 0.5);

  let shattered = 0;
  for (let ty = minTy; ty <= maxTy; ty++) {
    const cy = tileToWorldCenter(ty, ts);
    for (let tx = minTx; tx <= maxTx; tx++) {
      const cx = tileToWorldCenter(tx, ts);
      const dx = cx - worldX;
      const dy = cy - worldY;
      const dSq = dx * dx + dy * dy;
      if (dSq > rSq) continue;
      const dist = Math.sqrt(dSq);
      const falloff = Math.max(0.35, 1 - dist / (radius + ts));
      if (damageTile(state, tx, ty, damage * falloff, true)) {
        shattered += 1;
      }
    }
  }
  return shattered;
}

/**
 * Runs a 4-neighbor BFS from `(map.spawnX, map.spawnY)` to `(map.exitX, map.exitY)`
 * across walkable tiles (`Floor` / `Rubble`) to prove zero-softlock connectivity.
 */
export function verifyMapConnectivity(map: TileMapState): boolean {
  const { width, height, tileSize } = map;
  if (width < 3 || height < 3) return false;

  const sx = worldToTile(map.spawnX, tileSize);
  const sy = worldToTile(map.spawnY, tileSize);
  const ex = worldToTile(map.exitX, tileSize);
  const ey = worldToTile(map.exitY, tileSize);

  if (sx <= 0 || sy <= 0 || sx >= width - 1 || sy >= height - 1) return false;
  if (ex <= 0 || ey <= 0 || ex >= width - 1 || ey >= height - 1) return false;

  if (!isWalkableTile(getTileAt(map, sx, sy))) return false;
  if (!isWalkableTile(getTileAt(map, ex, ey))) return false;
  if (sx === ex && sy === ey) return true;

  const total = width * height;
  const visited = new Uint8Array(total);
  const queue = new Int32Array(total);
  let head = 0;
  let tail = 0;

  const startIdx = sy * width + sx;
  const targetIdx = ey * width + ex;
  visited[startIdx] = 1;
  queue[tail++] = startIdx;

  while (head < tail) {
    const cur = queue[head++];
    if (cur === targetIdx) return true;

    const cx = cur % width;
    const cy = (cur - cx) / width;

    // 4 cardinal neighbors
    if (cx > 1) {
      const nIdx = cur - 1;
      if (!visited[nIdx] && isWalkableTile(map.tiles[nIdx] as TileKind)) {
        visited[nIdx] = 1;
        queue[tail++] = nIdx;
      }
    }
    if (cx < width - 2) {
      const nIdx = cur + 1;
      if (!visited[nIdx] && isWalkableTile(map.tiles[nIdx] as TileKind)) {
        visited[nIdx] = 1;
        queue[tail++] = nIdx;
      }
    }
    if (cy > 1) {
      const nIdx = cur - width;
      if (!visited[nIdx] && isWalkableTile(map.tiles[nIdx] as TileKind)) {
        visited[nIdx] = 1;
        queue[tail++] = nIdx;
      }
    }
    if (cy < height - 2) {
      const nIdx = cur + width;
      if (!visited[nIdx] && isWalkableTile(map.tiles[nIdx] as TileKind)) {
        visited[nIdx] = 1;
        queue[tail++] = nIdx;
      }
    }
  }

  return false;
}

/**
 * Computes a Uint8Array reachability mask (1 = reachable from spawn) across the
 * tilemap using 4-neighbor BFS over walkable tiles.
 */
export function computeReachableMask(map: TileMapState): Uint8Array {
  const { width, height, tileSize } = map;
  const total = width * height;
  const visited = new Uint8Array(total);
  const sx = Math.max(1, Math.min(width - 2, worldToTile(map.spawnX, tileSize)));
  const sy = Math.max(1, Math.min(height - 2, worldToTile(map.spawnY, tileSize)));
  if (!isWalkableTile(getTileAt(map, sx, sy))) {
    return visited;
  }

  const queue = new Int32Array(total);
  let head = 0;
  let tail = 0;
  const startIdx = sy * width + sx;
  visited[startIdx] = 1;
  queue[tail++] = startIdx;

  while (head < tail) {
    const cur = queue[head++];
    const cx = cur % width;
    const cy = (cur - cx) / width;

    const neighbors = [
      cx > 1 ? cur - 1 : -1,
      cx < width - 2 ? cur + 1 : -1,
      cy > 1 ? cur - width : -1,
      cy < height - 2 ? cur + width : -1,
    ];
    for (let i = 0; i < 4; i++) {
      const nIdx = neighbors[i];
      if (nIdx >= 0 && !visited[nIdx] && isWalkableTile(map.tiles[nIdx] as TileKind)) {
        visited[nIdx] = 1;
        queue[tail++] = nIdx;
      }
    }
  }
  return visited;
}

/**
 * Guarantees connectivity between spawn and exit by clearing safe 3x3 pads and
 * carving a fallback 2-tile-wide interior corridor whenever BFS fails.
 */
export function ensureMapConnectivity(map: TileMapState): boolean {
  const { width, height, tileSize } = map;
  const sx = Math.max(2, Math.min(width - 3, worldToTile(map.spawnX, tileSize)));
  const sy = Math.max(2, Math.min(height - 3, worldToTile(map.spawnY, tileSize)));
  const ex = Math.max(2, Math.min(width - 3, worldToTile(map.exitX, tileSize)));
  const ey = Math.max(2, Math.min(height - 3, worldToTile(map.exitY, tileSize)));

  map.spawnX = tileToWorldCenter(sx, tileSize);
  map.spawnY = tileToWorldCenter(sy, tileSize);
  map.exitX = tileToWorldCenter(ex, tileSize);
  map.exitY = tileToWorldCenter(ey, tileSize);

  // Clear 3x3 pads around spawn and exit
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      setTileAt(map, sx + dx, sy + dy, TileKind.Floor);
      setTileAt(map, ex + dx, ey + dy, TileKind.Floor);
    }
  }

  if (verifyMapConnectivity(map)) {
    enforceOuterBedrock(map);
    return true;
  }

  // Fallback corridor carving (2 tiles wide so movers never snag)
  let cx = sx;
  let cy = sy;
  while (cx !== ex) {
    setTileAt(map, cx, cy, TileKind.Floor);
    if (cy + 1 < height - 1) setTileAt(map, cx, cy + 1, TileKind.Floor);
    cx += cx < ex ? 1 : -1;
  }
  while (cy !== ey) {
    setTileAt(map, cx, cy, TileKind.Floor);
    if (cx + 1 < width - 1) setTileAt(map, cx + 1, cy, TileKind.Floor);
    cy += cy < ey ? 1 : -1;
  }
  setTileAt(map, ex, ey, TileKind.Floor);
  enforceOuterBedrock(map);
  return verifyMapConnectivity(map);
}

/**
 * Seals any interior walkable tile (`Floor` / `Rubble`) that is unreachable via
 * 4-neighbor BFS from `(map.spawnX, map.spawnY)` into `WallDestructible`,
 * guaranteeing every walkable tile in the dungeon forms one connected component.
 * Returns the number of disconnected tiles sealed.
 */
export function ensureSingleWalkableComponent(map: TileMapState): number {
  const reachable = computeReachableMask(map);
  const { width, height, tiles } = map;
  let sealed = 0;
  for (let ty = 1; ty < height - 1; ty++) {
    const rowOff = ty * width;
    for (let tx = 1; tx < width - 1; tx++) {
      const idx = rowOff + tx;
      if (!reachable[idx] && isWalkableTile(tiles[idx] as TileKind)) {
        setTileAt(map, tx, ty, TileKind.WallDestructible, DEFAULT_DESTRUCTIBLE_WALL_HP);
        sealed += 1;
      }
    }
  }
  return sealed;
}

/**
 * Eliminates awkward 1-tile-thick interior `WallDestructible` wall slivers by
 * thickening each sliver toward a roomy adjacent floor side (keeping corridors
 * at least 2 tiles wide and honoring spawn/exit safety radii), or trimming the
 * shard back to `Floor` when thickening would pinch a doorway.
 * Returns the number of modified tiles.
 */
export function thickenAndCleanWallSlivers(
  map: TileMapState,
  spawnTx: number,
  spawnTy: number,
  exitTx: number,
  exitTy: number,
  passes = 2,
): number {
  const { width, height, tiles } = map;
  const isFloorKind = (tx: number, ty: number): boolean => {
    if (tx <= 0 || ty <= 0 || tx >= width - 1 || ty >= height - 1) return false;
    return isWalkableTile(tiles[ty * width + tx] as TileKind);
  };
  const canThickenInto = (tx: number, ty: number, dx: number, dy: number): boolean => {
    if (tx < 2 || ty < 2 || tx >= width - 2 || ty >= height - 2) return false;
    if ((tiles[ty * width + tx] as TileKind) !== TileKind.Floor) return false;
    if (Math.hypot(tx - spawnTx, ty - spawnTy) < 4.9) return false;
    if (Math.hypot(tx - exitTx, ty - exitTy) < 2.8) return false;
    // Leave at least a 2-tile-wide walkable passage beyond the thickened face
    return isFloorKind(tx + dx, ty + dy) && isFloorKind(tx + dx * 2, ty + dy * 2);
  };

  let modified = 0;
  for (let pass = 0; pass < passes; pass++) {
    let passChanges = 0;
    for (let ty = 2; ty < height - 2; ty++) {
      for (let tx = 2; tx < width - 2; tx++) {
        const idx = ty * width + tx;
        if ((tiles[idx] as TileKind) !== TileKind.WallDestructible) continue;
        const openL = isFloorKind(tx - 1, ty);
        const openR = isFloorKind(tx + 1, ty);
        const openU = isFloorKind(tx, ty - 1);
        const openD = isFloorKind(tx, ty + 1);
        const horizSliver = openL && openR;
        const vertSliver = openU && openD;
        if (!horizSliver && !vertSliver) continue;

        if (horizSliver && vertSliver) {
          setTileAt(map, tx, ty, TileKind.Floor);
          passChanges += 1;
          continue;
        }

        if (horizSliver) {
          if (canThickenInto(tx + 1, ty, 1, 0)) {
            setTileAt(map, tx + 1, ty, TileKind.WallDestructible, DEFAULT_DESTRUCTIBLE_WALL_HP);
          } else if (canThickenInto(tx - 1, ty, -1, 0)) {
            setTileAt(map, tx - 1, ty, TileKind.WallDestructible, DEFAULT_DESTRUCTIBLE_WALL_HP);
          } else {
            setTileAt(map, tx, ty, TileKind.Floor);
          }
          passChanges += 1;
        } else if (vertSliver) {
          if (canThickenInto(tx, ty - 1, 0, -1)) {
            setTileAt(map, tx, ty - 1, TileKind.WallDestructible, DEFAULT_DESTRUCTIBLE_WALL_HP);
          } else if (canThickenInto(tx, ty + 1, 0, 1)) {
            setTileAt(map, tx, ty + 1, TileKind.WallDestructible, DEFAULT_DESTRUCTIBLE_WALL_HP);
          } else {
            setTileAt(map, tx, ty, TileKind.Floor);
          }
          passChanges += 1;
        }
      }
    }
    modified += passChanges;
    if (passChanges === 0) break;
  }

  // Final speck sweep so zero isolated 1x1 wall dots remain after trimming/thickening
  for (let ty = 2; ty < height - 2; ty++) {
    for (let tx = 2; tx < width - 2; tx++) {
      const idx = ty * width + tx;
      if ((tiles[idx] as TileKind) !== TileKind.WallDestructible) continue;
      if (
        isFloorKind(tx - 1, ty) &&
        isFloorKind(tx + 1, ty) &&
        isFloorKind(tx, ty - 1) &&
        isFloorKind(tx, ty + 1)
      ) {
        setTileAt(map, tx, ty, TileKind.Floor);
        modified += 1;
      }
    }
  }
  return modified;
}

/**
 * Counts distinct 4-connected interior solid-wall islands (`WallDestructible`
 * or `WallBedrock` of at least `minTiles` tiles) that do not touch the outer
 * map perimeter.
 */
export function countInteriorWallIslands(map: TileMapState, minTiles = 2): number {
  const { width, height, tiles } = map;
  const total = width * height;
  const visited = new Uint8Array(total);
  const queue = new Int32Array(total);
  const isWall = (idx: number): boolean => {
    const k = tiles[idx] as TileKind;
    return k === TileKind.WallDestructible || k === TileKind.WallBedrock;
  };

  let islands = 0;
  for (let ty = 1; ty < height - 1; ty++) {
    for (let tx = 1; tx < width - 1; tx++) {
      const start = ty * width + tx;
      if (visited[start] || !isWall(start)) continue;
      let head = 0;
      let tail = 0;
      let count = 0;
      let touchesBorder = false;
      visited[start] = 1;
      queue[tail++] = start;
      while (head < tail) {
        const cur = queue[head++];
        count += 1;
        const cx = cur % width;
        const cy = (cur - cx) / width;
        if (cx <= 0 || cy <= 0 || cx >= width - 1 || cy >= height - 1) {
          touchesBorder = true;
        }
        const n0 = cx > 0 ? cur - 1 : -1;
        const n1 = cx < width - 1 ? cur + 1 : -1;
        const n2 = cy > 0 ? cur - width : -1;
        const n3 = cy < height - 1 ? cur + width : -1;
        if (n0 >= 0 && !visited[n0] && isWall(n0)) {
          visited[n0] = 1;
          queue[tail++] = n0;
        }
        if (n1 >= 0 && !visited[n1] && isWall(n1)) {
          visited[n1] = 1;
          queue[tail++] = n1;
        }
        if (n2 >= 0 && !visited[n2] && isWall(n2)) {
          visited[n2] = 1;
          queue[tail++] = n2;
        }
        if (n3 >= 0 && !visited[n3] && isWall(n3)) {
          visited[n3] = 1;
          queue[tail++] = n3;
        }
      }
      if (!touchesBorder && count >= minTiles) {
        islands += 1;
      }
    }
  }
  return islands;
}

/**
 * Finds the nearest walkable tile center to `(worldX, worldY)` so entities,
 * chests, and crystals never spawn inside walls.
 */
export function findNearestWalkablePos(
  map: TileMapState,
  worldX: number,
  worldY: number,
): { x: number; y: number } {
  const ts = map.tileSize;
  const tx0 = Math.max(1, Math.min(map.width - 2, worldToTile(worldX, ts)));
  const ty0 = Math.max(1, Math.min(map.height - 2, worldToTile(worldY, ts)));

  if (isWalkableTile(getTileAt(map, tx0, ty0))) {
    return { x: tileToWorldCenter(tx0, ts), y: tileToWorldCenter(ty0, ts) };
  }

  const maxRing = Math.max(map.width, map.height);
  for (let r = 1; r <= maxRing; r++) {
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        if (Math.abs(dx) !== r && Math.abs(dy) !== r) continue;
        const tx = tx0 + dx;
        const ty = ty0 + dy;
        if (tx <= 0 || ty <= 0 || tx >= map.width - 1 || ty >= map.height - 1) continue;
        if (isWalkableTile(getTileAt(map, tx, ty))) {
          return { x: tileToWorldCenter(tx, ts), y: tileToWorldCenter(ty, ts) };
        }
      }
    }
  }

  return { x: map.spawnX, y: map.spawnY };
}

/**
 * Computes a deterministic 4-neighbor BFS hop-distance field from `(goalTx, goalTy)`
 * across all non-blocking mover tiles (`!isBlockingForMover(kind, false)`).
 * Unreachable or solid tiles have distance `-1`.
 */
export function computeBfsDistanceField(
  map: TileMapState,
  goalTx: number,
  goalTy: number,
): Int16Array {
  const { width, height, tiles, tileSize } = map;
  const total = width * height;
  const dist = new Int16Array(total);
  dist.fill(-1);

  let gx = Math.max(1, Math.min(width - 2, goalTx));
  let gy = Math.max(1, Math.min(height - 2, goalTy));
  if (isBlockingForMover(tiles[gy * width + gx] as TileKind, false)) {
    const safe = findNearestWalkablePos(map, tileToWorldCenter(gx, tileSize), tileToWorldCenter(gy, tileSize));
    gx = Math.max(1, Math.min(width - 2, worldToTile(safe.x, tileSize)));
    gy = Math.max(1, Math.min(height - 2, worldToTile(safe.y, tileSize)));
    if (isBlockingForMover(tiles[gy * width + gx] as TileKind, false)) {
      return dist;
    }
  }

  const queue = new Int32Array(total);
  let head = 0;
  let tail = 0;
  const startIdx = gy * width + gx;
  dist[startIdx] = 0;
  queue[tail++] = startIdx;

  while (head < tail) {
    const cur = queue[head++];
    const nextDist = dist[cur] + 1;
    const cx = cur % width;
    const cy = (cur - cx) / width;

    if (cx > 1) {
      const n = cur - 1;
      if (dist[n] === -1 && !isBlockingForMover(tiles[n] as TileKind, false)) {
        dist[n] = nextDist;
        queue[tail++] = n;
      }
    }
    if (cx < width - 2) {
      const n = cur + 1;
      if (dist[n] === -1 && !isBlockingForMover(tiles[n] as TileKind, false)) {
        dist[n] = nextDist;
        queue[tail++] = n;
      }
    }
    if (cy > 1) {
      const n = cur - width;
      if (dist[n] === -1 && !isBlockingForMover(tiles[n] as TileKind, false)) {
        dist[n] = nextDist;
        queue[tail++] = n;
      }
    }
    if (cy < height - 2) {
      const n = cur + width;
      if (dist[n] === -1 && !isBlockingForMover(tiles[n] as TileKind, false)) {
        dist[n] = nextDist;
        queue[tail++] = n;
      }
    }
  }

  return dist;
}

/**
 * Samples a snag-free unit steering vector along a precomputed BFS distance field
 * from `(fromX, fromY)` toward the lowest-distance open neighbor (allowing safe
 * corner-cut diagonals only when both adjacent cardinal tiles are open).
 */
export function sampleBfsDirection(
  map: TileMapState,
  distField: Int16Array,
  fromX: number,
  fromY: number,
  radius = 6,
): { dx: number; dy: number } | null {
  const { width, height, tiles, tileSize } = map;
  const tx = Math.max(1, Math.min(width - 2, worldToTile(fromX, tileSize)));
  const ty = Math.max(1, Math.min(height - 2, worldToTile(fromY, tileSize)));
  const curIdx = ty * width + tx;
  const curDist = distField[curIdx];
  if (curDist === 0) return null;

  let bestTx = -1;
  let bestTy = -1;
  let bestDist = curDist >= 0 ? curDist : 32767;

  // Cardinal neighbors first
  const cardinals: readonly [number, number][] = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ];
  for (let i = 0; i < 4; i++) {
    const nx = tx + cardinals[i][0];
    const ny = ty + cardinals[i][1];
    if (nx <= 0 || ny <= 0 || nx >= width - 1 || ny >= height - 1) continue;
    const d = distField[ny * width + nx];
    if (d >= 0 && d < bestDist) {
      bestDist = d;
      bestTx = nx;
      bestTy = ny;
    }
  }

  // Safe diagonal shortcuts (only when both orthogonal flank tiles are non-blocking)
  const diagonals: readonly [number, number][] = [
    [1, 1],
    [1, -1],
    [-1, 1],
    [-1, -1],
  ];
  for (let i = 0; i < 4; i++) {
    const ox = diagonals[i][0];
    const oy = diagonals[i][1];
    const nx = tx + ox;
    const ny = ty + oy;
    if (nx <= 0 || ny <= 0 || nx >= width - 1 || ny >= height - 1) continue;
    if (
      isBlockingForMover(tiles[ty * width + nx] as TileKind, false) ||
      isBlockingForMover(tiles[ny * width + tx] as TileKind, false)
    ) {
      continue;
    }
    const d = distField[ny * width + nx];
    if (d >= 0 && d < bestDist) {
      bestDist = d;
      bestTx = nx;
      bestTy = ny;
    }
  }

  if (bestTx < 0) return null;

  // Center-align laterally within the current tile (and offset away from single-flank walls
  // for wider r >= 8 movers) before entering a flanked cardinal doorway/corner so circular
  // movers never snag shoulders or ping-pong on corners.
  const curCenterX = tileToWorldCenter(tx, tileSize);
  const curCenterY = tileToWorldCenter(ty, tileSize);
  const stepDx = bestTx - tx;
  const stepDy = bestTy - ty;
  let targetX = tileToWorldCenter(bestTx, tileSize);
  let targetY = tileToWorldCenter(bestTy, tileSize);
  const extraClearance = Math.max(0, radius - tileSize * 0.5 + 1.5);

  if (stepDx === 0 && stepDy !== 0) {
    const flankL = isBlockingForMover(getTileAt(map, bestTx - 1, bestTy), false);
    const flankR = isBlockingForMover(getTileAt(map, bestTx + 1, bestTy), false);
    const desiredX =
      flankL && !flankR && !isBlockingForMover(getTileAt(map, tx + 1, ty), false)
        ? curCenterX + extraClearance
        : flankR && !flankL && !isBlockingForMover(getTileAt(map, tx - 1, ty), false)
          ? curCenterX - extraClearance
          : curCenterX;
    const offX = fromX - desiredX;
    if ((offX < -1.5 && flankL) || (offX > 1.5 && flankR)) {
      targetX = desiredX;
      targetY = flankL && flankR ? fromY + stepDy * 1.5 : curCenterY;
    } else if (Math.abs(offX) > 2.0 && (flankL || flankR)) {
      targetX = desiredX;
      targetY = fromY + stepDy * 4;
    } else if (extraClearance > 0 && flankL !== flankR) {
      targetX = desiredX;
    }
  } else if (stepDy === 0 && stepDx !== 0) {
    const flankU = isBlockingForMover(getTileAt(map, bestTx, bestTy - 1), false);
    const flankD = isBlockingForMover(getTileAt(map, bestTx, bestTy + 1), false);
    const desiredY =
      flankU && !flankD && !isBlockingForMover(getTileAt(map, tx, ty + 1), false)
        ? curCenterY + extraClearance
        : flankD && !flankU && !isBlockingForMover(getTileAt(map, tx, ty - 1), false)
          ? curCenterY - extraClearance
          : curCenterY;
    const offY = fromY - desiredY;
    if ((offY < -1.5 && flankU) || (offY > 1.5 && flankD)) {
      targetX = flankU && flankD ? fromX + stepDx * 1.5 : curCenterX;
      targetY = desiredY;
    } else if (Math.abs(offY) > 2.0 && (flankU || flankD)) {
      targetX = fromX + stepDx * 4;
      targetY = desiredY;
    } else if (extraClearance > 0 && flankU !== flankD) {
      targetY = desiredY;
    }
  }

  const dx = targetX - fromX;
  const dy = targetY - fromY;
  const len = Math.hypot(dx, dy);
  if (len < 1e-4) return null;
  return { dx: dx / len, dy: dy / len };
}
