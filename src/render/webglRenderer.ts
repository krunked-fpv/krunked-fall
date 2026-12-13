// ============================================================================
// KRUNKEDFALL — 6-Pass 640x360 Multi-Pass WebGL2 Pixel-Art Renderer
// ============================================================================
// Pass 1: Scene World FBO (640x360 NEAREST) — Biome tiles, 3D walls + cracks,
//         lava/water shaders, Bifrost portal, Hub landmarks
// Pass 2: Persistent Floor Decal FBO (1024x1024 ping-pong) — Blood splatters,
//         scorch craters, acid/rad pools, spent casings, rubble, footsteps,
//         periodic smooth decay (sh_trails_fade parity)
// Pass 3: Grounded Shadow Surface FBO (640x360) — Soft unified shadows under
//         walls, entities, projectiles, pickups, companions
// Pass 4: Y-Sorted Entities, Weapons, Gore & Telegraphs — Exact (originX,Y)
//         pivots, interpAlpha / pixelSnap60, 1-tick pure-white hit flash,
//         elemental tints, held/stashed weapons, laser sights, muzzle flash,
//         slash arc ribbons, sprite-split overkill gibs, crisp pixel text
// Pass 5: Dynamic 2D Additive Lighting & Emissives FBO (640x360) — Ambient
//         biome tint + additive point lights + glowing enemy/boss eyes
// Pass 6: Screen-Space Post FX & Crisp Nearest-Neighbor Upscaler — Title Menu
//         Aurora, radial shockwave ripples, Fimbulwinter frost border & snow
//         gusts, trauma screenshake, aspect-preserving 16:9 presentation.
// ZERO per-frame GPU texture/FBO/buffer allocations.

import {
  LOGICAL_HEIGHT,
  LOGICAL_WIDTH,
  TILE_SIZE,
  TileKind,
  type BiomePalette,
  type BossDef,
  type BossTelegraph,
  type CompanionState,
  type EnemyDef,
  type EnemyState,
  type MeleeWeaponArchetype,
  type PickupState,
  type RenderSettings,
  type RenderTelemetry,
  type SimEvent,
  type SimState,
  type SkinDef,
  type SkinId,
  type TileMapState,
  type WeaponDef,
  type WeaponInstance,
} from '../contracts/index';
import {
  getBuiltinFontAtlas,
  measurePixelText,
  resolveBiomeArtFamily,
  selectWeaponArchetypeKey,
  type BiomeArtFamily,
} from '../assets/index';
import { STRAGGLER_HUNT_THRESHOLD, STRAGGLER_QUIET_TICKS } from '../sim/ai';
import {
  BEAM_WARMUP_TICKS,
  FLAME_LANE_WARMUP_TICKS,
  PILLAR_WARMUP_TICKS,
  SCYTHE_WARMUP_TICKS,
  SHOCKWAVE_WARMUP_TICKS,
  computeBossBeamEndpoint,
} from '../sim/bosses';
import { isTrainingNodeId } from '../sim/freezeStorm';
import { computeEffectiveWeaponStats } from '../sim/modGraph';
import {
  EXIT_PROMPT_RADIUS,
  getExitHatchPromptText,
  getHubReturnHatchPromptText,
  getShockGridPhase,
  getSporeVentPhase,
  isNextWaveInteractPreferred,
} from '../sim/step';
import { isExplosiveBarrelCoord } from '../sim/tilemap';
import { isChargeReleaseArchetype, resolveWeaponArchetype } from '../sim/weaponExec';
import {
  FX_MODE_BIFROST,
  FX_MODE_GIB_GLOW,
  FX_MODE_GOLDEN,
  FX_MODE_LAVA,
  FX_MODE_NORMAL,
  FX_MODE_OVERDRIVE,
  FX_MODE_SHADOW,
  FX_MODE_WATER,
  LIGHTMAP_RANGE,
  createShaderSuite,
  type ShaderSuite,
} from './shaders';
import { SpriteBatch, makeOrthoMatrix } from './spriteBatch';
import type { PackManager, ResolvedSprite } from './packManager';

export interface ViewportRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface RendererDataResolvers {
  getWeaponDef?: (uniqueId: number) => WeaponDef | undefined;
  getEnemyDef?: (defId: string) => EnemyDef | undefined;
  getBossDef?: (bossId: string) => BossDef | undefined;
  getBiomePalette?: (biomeId: string) => BiomePalette | undefined;
  getSkinDef?: (skinId: SkinId) => SkinDef | undefined;
}

interface FboTarget {
  fbo: WebGLFramebuffer;
  tex: WebGLTexture;
  width: number;
  height: number;
  isHdr?: boolean;
}

interface Particle {
  active: boolean;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  size: number;
  rotation: number;
  vRot: number;
  life: number;
  maxLife: number;
  r: number;
  g: number;
  b: number;
  a: number;
  kind: 'spark' | 'blood' | 'gib' | 'debris' | 'casing' | 'smoke' | 'rune';
  variant: number;
  stampDecalOnLand: boolean;
}

interface SlashArc {
  active: boolean;
  x: number;
  y: number;
  angle: number;
  radius: number;
  arc: number;
  life: number;
  maxLife: number;
  r: number;
  g: number;
  b: number;
  style?: MeleeWeaponArchetype;
}

interface ExplosionFx {
  active: boolean;
  x: number;
  y: number;
  radius: number;
  life: number;
  maxLife: number;
  r: number;
  g: number;
  b: number;
}

interface ShockwaveFx {
  active: boolean;
  worldX: number;
  worldY: number;
  radius: number;
  maxRadius: number;
  strength: number;
  life: number;
  maxLife: number;
}

interface FloatingTextFx {
  active: boolean;
  x: number;
  y: number;
  vy: number;
  text: string;
  r: number;
  g: number;
  b: number;
  scale: number;
  life: number;
  maxLife: number;
  outlinePx?: number;
}

interface FlashLightFx {
  active: boolean;
  x: number;
  y: number;
  radius: number;
  r: number;
  g: number;
  b: number;
  intensity: number;
  life: number;
  maxLife: number;
}

interface DecalStamp {
  x: number;
  y: number;
  scale: number;
  rotation: number;
  r: number;
  g: number;
  b: number;
  a: number;
  kind: 'splat' | 'hazard_pool' | 'scorch' | 'rubble' | 'casing' | 'step';
  variant: number;
}

const MAX_PERSISTENT_NON_BLOOD_DECALS = 256;

// Single source of truth for Hub courtyard brazier tile coordinates (bowls + Pass 5 lights).
// Upper pair sits symmetrically 5.5 tiles outward from the Runic Bifrost center (tx = 17.5).
const HUB_BRAZIER_TILES: readonly (readonly [number, number])[] = [
  [12.0, 5.2],
  [23.0, 5.2],
  [6.8, 17.5],
  [29.5, 17.5],
];

/**
 * Single source of truth for Boss Arena corner fire brazier world coordinates
 * (shared by Pass 1 animated bowls and Pass 5 additive flame lights).
 * Upper braziers sit inward & slightly downward so the upper-left bowl clears
 * the top-left HUD HP/ammo cluster on initial boss arena framing.
 */
export function getBossArenaBrazierCoords(
  mapWidth: number,
  mapHeight: number,
  tileSize = TILE_SIZE,
): readonly (readonly [number, number])[] {
  const arenaW = mapWidth * tileSize;
  const arenaH = mapHeight * tileSize;
  const insetX = tileSize * 8.2;
  const upperInsetY = tileSize * 7.6;
  const lowerInsetY = tileSize * 5.2;
  return [
    [insetX, upperInsetY],
    [arenaW - insetX, upperInsetY],
    [insetX, arenaH - lowerInsetY],
    [arenaW - insetX, arenaH - lowerInsetY],
  ];
}

/**
 * Shortest-arc angular interpolation for smooth 90/120 Hz weapon rotation.
 */
export function lerpAngleShortest(prev: number, curr: number, alpha: number): number {
  let diff = curr - prev;
  while (diff > Math.PI) diff -= Math.PI * 2;
  while (diff < -Math.PI) diff += Math.PI * 2;
  return prev + diff * alpha;
}

export const TARGET_PING_ENEMY_THRESHOLD = STRAGGLER_HUNT_THRESHOLD;
export const TARGET_PING_QUIET_TICKS = STRAGGLER_QUIET_TICKS;

export interface TacticalRadarPing {
  kind: 'enemy' | 'training_target' | 'exit' | 'hub_return';
  id: number;
  worldX: number;
  worldY: number;
  onScreen: boolean;
  screenX: number;
  screenY: number;
  angle: number;
  label: string | null;
  isEndRun?: boolean;
  isDamaged?: boolean;
  radius?: number;
}

/**
 * Pure tactical radar projection shared by Pass 4 rendering and deterministic
 * unit tests. Emits on-screen overhead markers and padded off-screen edge
 * chevron pointers for:
 *   - Unlocked exit hatch (and always-open Training Return-to-Hub overhead ping)
 *   - All living training targets in training rooms from tick 0
 *   - All living enemies whenever `<= 4` remain
 *   - Any off-screen living enemy after `>= 300` quiet ticks (5s at 60 Hz)
 */
export function computeTacticalTargetPings(
  state: Pick<SimState, 'screenMode' | 'currentNodeId' | 'map' | 'enemies' | 'combatQuietTicks'>,
  viewLeft: number,
  viewTop: number,
  viewW: number,
  viewH: number,
  margin = 20,
): TacticalRadarPing[] {
  if (state.screenMode !== 'combat') return [];
  const out: TacticalRadarPing[] = [];
  const vcx = viewLeft + viewW * 0.5;
  const vcy = viewTop + viewH * 0.5;
  const halfW = Math.max(16, viewW * 0.5 - margin);
  const halfH = Math.max(16, viewH * 0.5 - margin);

  const isVisible = (wx: number, wy: number): boolean =>
    wx >= viewLeft + 8 &&
    wx <= viewLeft + viewW - 8 &&
    wy >= viewTop + 10 &&
    wy <= viewTop + viewH - 8;

  const projectToEdge = (wx: number, wy: number): { x: number; y: number; angle: number } => {
    const dx = wx - vcx;
    const dy = wy - vcy;
    const angle = Math.atan2(dy, dx);
    const scaleX = Math.abs(dx) > 0.001 ? halfW / Math.abs(dx) : 1e6;
    const scaleY = Math.abs(dy) > 0.001 ? halfH / Math.abs(dy) : 1e6;
    const t = Math.min(scaleX, scaleY);
    return {
      x: vcx + dx * t,
      y: vcy + dy * t,
      angle,
    };
  };

  const { map } = state;
  if (map.hubReturnX !== undefined && map.hubReturnY !== undefined) {
    if (isVisible(map.hubReturnX, map.hubReturnY)) {
      out.push({
        kind: 'hub_return',
        id: -2,
        worldX: map.hubReturnX,
        worldY: map.hubReturnY,
        onScreen: true,
        screenX: map.hubReturnX,
        screenY: map.hubReturnY - 40,
        angle: Math.PI * 0.5,
        label: null,
        isEndRun: false,
      });
    }
  }

  if (map.exitUnlocked) {
    const isEndRun = map.exitKind === 'end_run';
    if (isVisible(map.exitX, map.exitY)) {
      out.push({
        kind: 'exit',
        id: -1,
        worldX: map.exitX,
        worldY: map.exitY,
        onScreen: true,
        screenX: map.exitX,
        screenY: map.exitY - 40,
        angle: Math.PI * 0.5,
        label: null,
        isEndRun,
      });
    } else {
      const edge = projectToEdge(map.exitX, map.exitY);
      out.push({
        kind: 'exit',
        id: -1,
        worldX: map.exitX,
        worldY: map.exitY,
        onScreen: false,
        screenX: edge.x,
        screenY: edge.y,
        angle: edge.angle,
        label: isEndRun ? 'END RUN' : 'EXIT',
        isEndRun,
      });
    }
  }

  const isTrainingRoom =
    (map.biomeId || '').toLowerCase() === 'training' || isTrainingNodeId(state.currentNodeId);
  const living: EnemyState[] = [];
  for (let i = 0; i < state.enemies.length; i++) {
    const e = state.enemies[i];
    if (e.hp > 0) living.push(e);
  }
  if (living.length === 0) return out;

  const showAllTargets = isTrainingRoom || living.length <= TARGET_PING_ENEMY_THRESHOLD;
  const quietActive = (state.combatQuietTicks ?? 0) >= TARGET_PING_QUIET_TICKS;

  for (let i = 0; i < living.length; i++) {
    const e = living[i];
    const onScreen = isVisible(e.x, e.y);
    if (!showAllTargets && !(quietActive && !onScreen)) continue;
    const kind: TacticalRadarPing['kind'] = isTrainingRoom ? 'training_target' : 'enemy';
    if (onScreen) {
      const isDamaged = e.hp < e.maxHp;
      const headLift = e.isBoss ? e.radius + 30 : Math.max(20, e.radius + 17) + (isDamaged ? 5 : 0);
      out.push({
        kind,
        id: e.id,
        worldX: e.x,
        worldY: e.y,
        onScreen: true,
        screenX: e.x,
        screenY: e.y - headLift,
        angle: Math.PI * 0.5,
        label: null,
        isDamaged,
        radius: e.radius,
      });
    } else {
      const edge = projectToEdge(e.x, e.y);
      out.push({
        kind,
        id: e.id,
        worldX: e.x,
        worldY: e.y,
        onScreen: false,
        screenX: edge.x,
        screenY: edge.y,
        angle: edge.angle,
        label: null,
        radius: e.radius,
      });
    }
  }

  return out;
}

export const MIN_RUSTED_CAR_MANHATTAN_TILES = 6;

export interface BiomeFloorProp {
  tx: number;
  ty: number;
  x: number;
  y: number;
  key: string;
  alpha: number;
  tall: boolean;
}

/**
 * Deterministically collects scenic biome props across the full map once per room
 * so camera scrolling never pops props and multi-tile `prop_rusted_car` wrecks
 * stay separated by at least `MIN_RUSTED_CAR_MANHATTAN_TILES` tiles.
 */
export function collectBiomeFloorProps(
  map: TileMapState,
  artFamily: BiomeArtFamily,
  isHub: boolean,
  avoidWorldPoints: ReadonlyArray<{ x: number; y: number }> = [],
): BiomeFloorProp[] {
  // Keep the Three-Rock Hub flagstones crisp & unobstructed (zero white snow-drift smudges)
  if (isHub || artFamily === 'hub') return [];
  const isTraining = (map.biomeId || '').toLowerCase() === 'training';

  const ts = map.tileSize || TILE_SIZE;
  const isFloor = (tx: number, ty: number): boolean => {
    if (tx < 1 || ty < 1 || tx >= map.width - 1 || ty >= map.height - 1) return false;
    return (map.tiles[ty * map.width + tx] as TileKind) === TileKind.Floor;
  };
  const isSolid = (tx: number, ty: number): boolean => {
    if (tx < 0 || ty < 0 || tx >= map.width || ty >= map.height) return true;
    const tk = map.tiles[ty * map.width + tx] as TileKind;
    return tk === TileKind.WallDestructible || tk === TileKind.WallBedrock;
  };
  const hasWallOrCrateNearby = (tx: number, ty: number): boolean =>
    !isFloor(tx, ty - 1) || !isFloor(tx, ty + 1) || !isFloor(tx - 1, ty) || !isFloor(tx + 1, ty);
  const canFitRustedCar = (tx: number, ty: number): boolean => {
    for (let dy = -1; dy <= 0; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (!isFloor(tx + dx, ty + dy)) return false;
      }
    }
    return !isSolid(tx - 1, ty + 1) && !isSolid(tx, ty + 1) && !isSolid(tx + 1, ty + 1);
  };

  const out: BiomeFloorProp[] = [];
  const cars: Array<{ tx: number; ty: number }> = [];
  const tallProps: Array<{ tx: number; ty: number }> = [];
  const isBossSized = map.width === 42 && map.height === 28;
  const maxCars = isBossSized ? 2 : 3;
  const maxCacti = 5;
  let cactusCount = 0;

  for (let ty = 2; ty < map.height - 2; ty++) {
    const rowOffset = ty * map.width;
    for (let tx = 2; tx < map.width - 2; tx++) {
      if ((map.tiles[rowOffset + tx] as TileKind) !== TileKind.Floor) continue;
      if (hasWallOrCrateNearby(tx, ty)) continue;
      const wx = tx * ts + ts * 0.5;
      const wy = ty * ts + ts * 0.5;
      if (Math.hypot(wx - map.spawnX, wy - map.spawnY) < 76) continue;
      if (Math.hypot(wx - map.exitX, wy - map.exitY) < 72) continue;
      if (isBossSized && Math.abs(tx - 21) <= 5 && Math.abs(ty - 11) <= 5) continue;

      const propHash = (((tx * 374761393) ^ (ty * 668265263) ^ 0x5bd1e995) >>> 0) % 1000;
      let propKey: string | null = null;
      let tall = false;

      if (artFamily === 'jotunheim') {
        if (propHash < 12) propKey = 'prop_snow_drift';
        else if (propHash >= 994) propKey = 'prop_bone_fragments';
      } else if (artFamily === 'darkcity') {
        if (propHash < 12 && cars.length < maxCars) {
          propKey = 'prop_rusted_car';
          tall = true;
        } else if (propHash >= 12 && propHash < 21) {
          propKey = 'prop_sewer_grate';
        } else if (propHash >= 995) {
          propKey = 'prop_tech_pad';
        }
      } else if (artFamily === 'forest') {
        if (propHash < 14) propKey = 'prop_moss_cluster';
        else if (propHash >= 995) propKey = 'prop_broken_pillar';
      } else if (artFamily === 'sewer') {
        if (propHash < 11) propKey = 'prop_sewer_grate';
        else if (propHash < 18) propKey = 'prop_moss_cluster';
      } else if (artFamily === 'helheim') {
        if (propHash < 9) propKey = 'prop_skull_pile';
        else if (propHash < 17) propKey = 'prop_bone_fragments';
      } else if (artFamily === 'muspelheim') {
        if (propHash < 10) propKey = 'prop_ember_vent';
        else if (propHash >= 994) propKey = 'prop_skull_pile';
      } else {
        // canyon / desert (warm cohesive props only — omit cool-grey broken pillar blocks)
        if (propHash < 8) propKey = 'prop_bone_fragments';
        else if (propHash < 12) propKey = 'prop_skull_pile';
        else if (propHash >= 988 && cars.length < maxCars) {
          propKey = 'prop_rusted_car';
          tall = true;
        } else if (propHash >= 972 && propHash < 988 && cactusCount < maxCacti) {
          propKey = 'prop_cactus';
          tall = true;
        }
      }

      if (!propKey) continue;

      if (propKey === 'prop_rusted_car') {
        // Keep indoor training floors clean of outdoor wrecked vehicles and never sit under chests/pickups
        if (isTraining) continue;
        if (Math.hypot(wx - map.spawnX, wy - map.spawnY) < 92) continue;
        if (avoidWorldPoints.some((pt) => Math.hypot(wx - pt.x, wy - pt.y) < 48)) continue;
        if (!canFitRustedCar(tx, ty)) continue;
        if (cars.some((c) => Math.abs(tx - c.tx) + Math.abs(ty - c.ty) < MIN_RUSTED_CAR_MANHATTAN_TILES)) {
          continue;
        }
        if (tallProps.some((p) => Math.abs(tx - p.tx) + Math.abs(ty - p.ty) < 4)) continue;
        cars.push({ tx, ty });
        tallProps.push({ tx, ty });
      } else if (propKey === 'prop_cactus') {
        if (Math.hypot(wx - map.spawnX, wy - map.spawnY) < 84) continue;
        if (tallProps.some((p) => Math.abs(tx - p.tx) + Math.abs(ty - p.ty) < 5)) continue;
        cactusCount++;
        tallProps.push({ tx, ty });
      } else if (out.some((p) => Math.abs(tx - p.tx) + Math.abs(ty - p.ty) < 3)) {
        continue;
      }

      out.push({
        tx,
        ty,
        x: wx,
        y: tall ? ty * ts + ts - 2 : wy,
        key: propKey,
        alpha: propKey === 'prop_snow_drift' ? 0.85 : 1.0,
        tall,
      });
    }
  }

  return out;
}

interface WeatherMote {
  x: number;
  y: number;
  speed: number;
  size: number;
  phase: number;
}

interface YSortItem {
  sortY: number;
  kind: 'player' | 'enemy' | 'pickup' | 'companion' | 'crystal' | 'wall_row' | 'crate_row' | 'tall_prop';
  index: number;
}

interface AfterimageFx {
  active: boolean;
  x: number;
  y: number;
  spriteKey: string;
  frame: number;
  facing: number;
  r: number;
  g: number;
  b: number;
  life: number;
  maxLife: number;
}

interface TracerBeamFx {
  active: boolean;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  width: number;
  r: number;
  g: number;
  b: number;
  life: number;
  maxLife: number;
}

interface PulseRingFx {
  active: boolean;
  x: number;
  y: number;
  startRadius: number;
  endRadius: number;
  thickness: number;
  r: number;
  g: number;
  b: number;
  life: number;
  maxLife: number;
}

const DECAL_FBO_SIZE = 1024;
const MAX_PARTICLES = 640;
const MAX_SLASHES = 32;
const MAX_EXPLOSIONS = 36;
const MAX_SHOCKWAVES = 8;
const MAX_FLOATING_TEXTS = 64;
const MAX_FLASH_LIGHTS = 56;
const MAX_PENDING_DECALS = 320;
const MAX_AFTERIMAGES = 24;
const MAX_TRACERS = 48;
const MAX_PULSE_RINGS = 16;
const WEATHER_COUNT = 110;

// ============================================================================
// COLOR & PALETTE FALLBACK HELPERS (ZERO EXTERNAL DATA DEPENDENCY REQUIRED)
// ============================================================================

const colorCache = new Map<string, [number, number, number]>();

function parseHexRgb(hex: string | undefined, fallback: [number, number, number]): [number, number, number] {
  if (!hex || hex.length < 4) return fallback;
  const cached = colorCache.get(hex);
  if (cached) return cached;
  const clean = hex.charCodeAt(0) === 35 ? hex.slice(1) : hex;
  let r = fallback[0];
  let g = fallback[1];
  let b = fallback[2];
  if (clean.length === 3) {
    r = parseInt(clean[0] + clean[0], 16) / 255;
    g = parseInt(clean[1] + clean[1], 16) / 255;
    b = parseInt(clean[2] + clean[2], 16) / 255;
  } else if (clean.length >= 6) {
    r = parseInt(clean.slice(0, 2), 16) / 255;
    g = parseInt(clean.slice(2, 4), 16) / 255;
    b = parseInt(clean.slice(4, 6), 16) / 255;
  }
  const out: [number, number, number] = [
    Number.isFinite(r) ? r : fallback[0],
    Number.isFinite(g) ? g : fallback[1],
    Number.isFinite(b) ? b : fallback[2],
  ];
  colorCache.set(hex, out);
  return out;
}

const DEFAULT_BIOMES: Record<string, BiomePalette> = {
  hub: {
    floorColorA: '#3e4756',
    floorColorB: '#353e4c',
    wallTopColor: '#5c697d',
    wallFaceColor: '#3a4352',
    ambientColor: [0.58, 0.62, 0.72, 1.0],
    accentGlow: [0.22, 0.92, 1.0],
    weather: 'snow',
  },
  canyon: {
    floorColorA: '#8c5f43',
    floorColorB: '#7a5138',
    wallTopColor: '#a66e49',
    wallFaceColor: '#694028',
    ambientColor: [0.68, 0.56, 0.48, 1.0],
    accentGlow: [1.0, 0.62, 0.25],
    weather: 'sand',
  },
  dunes: {
    floorColorA: '#a37b4b',
    floorColorB: '#8f6b40',
    wallTopColor: '#b88f5a',
    wallFaceColor: '#755632',
    ambientColor: [0.72, 0.64, 0.50, 1.0],
    accentGlow: [1.0, 0.78, 0.32],
    weather: 'sand',
  },
  sewer: {
    floorColorA: '#384d42',
    floorColorB: '#2e4037',
    wallTopColor: '#4c6658',
    wallFaceColor: '#293830',
    ambientColor: [0.42, 0.54, 0.46, 1.0],
    accentGlow: [0.42, 1.0, 0.35],
    weather: 'spores',
    hasWaterDistort: true,
  },
  jotunheim: {
    floorColorA: '#54738c',
    floorColorB: '#47637a',
    wallTopColor: '#7aa2bf',
    wallFaceColor: '#3d5870',
    ambientColor: [0.50, 0.64, 0.80, 1.0],
    accentGlow: [0.35, 0.92, 1.0],
    weather: 'snow',
    hasWaterDistort: true,
  },
  darkcity: {
    floorColorA: '#3b424d',
    floorColorB: '#313740',
    wallTopColor: '#566070',
    wallFaceColor: '#2d333d',
    ambientColor: [0.44, 0.52, 0.46, 1.0],
    accentGlow: [0.45, 1.0, 0.30],
    weather: 'ash',
  },
  forest: {
    floorColorA: '#3b573c',
    floorColorB: '#324a33',
    wallTopColor: '#53734f',
    wallFaceColor: '#2f452d',
    ambientColor: [0.48, 0.60, 0.50, 1.0],
    accentGlow: [0.25, 0.98, 0.60],
    weather: 'spores',
  },
  helheim: {
    floorColorA: '#3d304f',
    floorColorB: '#322642',
    wallTopColor: '#5e4878',
    wallFaceColor: '#2e203d',
    ambientColor: [0.44, 0.36, 0.60, 1.0],
    accentGlow: [0.78, 0.36, 1.0],
    weather: 'ash',
    hasWaterDistort: true,
  },
  lost_temple: {
    floorColorA: '#345448',
    floorColorB: '#2b473d',
    wallTopColor: '#667d5e',
    wallFaceColor: '#2d4034',
    ambientColor: [0.45, 0.58, 0.52, 1.0],
    accentGlow: [0.18, 1.0, 0.65],
    weather: 'spores',
  },
  muspelheim: {
    floorColorA: '#4a2b2b',
    floorColorB: '#3d2222',
    wallTopColor: '#6e3a32',
    wallFaceColor: '#381c19',
    ambientColor: [0.58, 0.38, 0.34, 1.0],
    accentGlow: [1.0, 0.42, 0.14],
    weather: 'lava',
    hasLavaLake: true,
  },
  ash_wastes: {
    floorColorA: '#4c464a',
    floorColorB: '#403b3e',
    wallTopColor: '#6b5e63',
    wallFaceColor: '#383033',
    ambientColor: [0.54, 0.46, 0.48, 1.0],
    accentGlow: [1.0, 0.52, 0.28],
    weather: 'ash',
  },
  shrine: {
    floorColorA: '#3c3e59',
    floorColorB: '#31334a',
    wallTopColor: '#7a7194',
    wallFaceColor: '#322f47',
    ambientColor: [0.48, 0.46, 0.66, 1.0],
    accentGlow: [0.30, 0.90, 1.0],
    weather: 'snow',
  },
};

const SKIN_TINTS: Record<SkinId, [number, number, number]> = {
  original: [1.0, 1.0, 1.0],
  wastelander: [1.05, 0.92, 0.78],
  frost_walker: [0.78, 0.96, 1.15],
  warlord: [1.15, 0.80, 0.78],
  fire_walker: [1.18, 0.88, 0.68],
  snakecharmer: [0.80, 1.12, 0.84],
  ascended: [1.12, 1.12, 1.25],
  champion: [1.18, 1.08, 0.74],
  overlord: [1.04, 0.78, 1.18],
  krunkedslayer: [1.22, 0.95, 1.18],
};

function resolveFallbackBiome(biomeId: string): BiomePalette {
  const key = biomeId.toLowerCase();
  if (DEFAULT_BIOMES[key]) return DEFAULT_BIOMES[key];
  if (key.includes('ice') || key.includes('cold') || key.includes('salt') || key.includes('jotun')) {
    return DEFAULT_BIOMES.jotunheim;
  }
  if (key.includes('lava') || key.includes('muspel') || key.includes('cinder') || key.includes('red') || key.includes('sulfur')) {
    return DEFAULT_BIOMES.muspelheim;
  }
  if (key.includes('hel') || key.includes('dead')) return DEFAULT_BIOMES.helheim;
  if (key.includes('forest') || key.includes('grass') || key.includes('pine') || key.includes('mush')) {
    return DEFAULT_BIOMES.forest;
  }
  if (key.includes('sewer') || key.includes('maggot')) return DEFAULT_BIOMES.sewer;
  if (key.includes('temple')) return DEFAULT_BIOMES.lost_temple;
  if (key.includes('shrine')) return DEFAULT_BIOMES.shrine;
  if (key.includes('ash') || key.includes('trench')) return DEFAULT_BIOMES.ash_wastes;
  if (key.includes('dune') || key.includes('desert') || key.includes('sand')) return DEFAULT_BIOMES.dunes;
  if (key.includes('city') || key.includes('lab') || key.includes('mil') || key.includes('sub')) {
    return DEFAULT_BIOMES.darkcity;
  }
  return DEFAULT_BIOMES.canyon;
}

function inferEnemySpriteKey(enemy: EnemyState, def?: EnemyDef): string {
  if (enemy.isBoss && enemy.bossId) {
    return `boss_${enemy.bossId}_p${enemy.bossPhase}`;
  }
  const id = enemy.defId.toLowerCase();
  if (id === 'training_dummy') return 'hub_dummy';
  if (id.includes('bear')) return 'enemy_bear';
  if (id.includes('walker') || id.includes('ganger')) return 'enemy_walker';
  if (id.includes('trooper') || id === 'bluebandit') return 'enemy_trooper';
  if (id.includes('cactus')) return 'enemy_cactus';
  if (id.includes('mushroom') || id.includes('shroom')) return 'enemy_mushroom';
  if (id.includes('snowman')) return 'enemy_snowman';
  if (id.includes('bat') || id.includes('raven') || id.includes('fly') || id.includes('fairy') || id.includes('valkyrie') || id.includes('drone') || id.includes('spirit')) {
    return 'enemy_flier';
  }
  if (def?.spriteKey && def.spriteKey !== 'enemy_default') return def.spriteKey;
  if (id.includes('wolf') || id.includes('hound')) return 'enemy_wolf';
  if (id.includes('viking') || id.includes('berserk') || id.includes('raider') || id.includes('nog') || id.includes('axe')) return 'enemy_viking';
  if (id.includes('robot') || id.includes('mech') || id.includes('droid') || id.includes('cyborg') || id.includes('sentinel') || id.includes('destroyer')) return 'enemy_robot';
  if (id.includes('turret') || id.includes('cannon') || id.includes('bunker') || id.includes('torch') || id.includes('rune')) return 'enemy_turret';
  if (id.includes('giant') || id.includes('jotunn') || id.includes('brute') || id.includes('troll') || id.includes('crab') || id.includes('mega')) return 'enemy_giant';
  if (id.includes('spider') || id.includes('arach')) return 'enemy_spider';
  if (id.includes('roach') || id.includes('bug') || id.includes('roly')) return 'enemy_roach';
  if (id.includes('slime') || id.includes('ooze') || id.includes('blob') || id.includes('maggot') || id.includes('axolotl') || id.includes('plurch') || id.includes('saltwit') || id.includes('spitter')) return 'enemy_slime';
  if (id.includes('rat') || id.includes('rodent') || id.includes('mouse')) return 'enemy_rat';
  if (id.includes('skel') || id.includes('draug') || id.includes('bone') || id.includes('ghoul') || id.includes('cursed') || id.includes('necro')) return 'enemy_skeleton';
  if (id.includes('mimic')) return 'enemy_mimic';
  if (id.includes('bomb') || id.includes('kamikaze') || id.includes('barrel') || id.includes('warhead') || id.includes('pyro') || id.includes('cone') || id.includes('pumpkin')) return 'enemy_bomber';
  if (id.includes('sniper') || id.includes('scout') || id.includes('archer') || id.includes('railgun')) return 'enemy_sniper';
  if (id.includes('bandit') || id.includes('scav') || id.includes('cannibal')) return 'enemy_bandit';
  return 'enemy_default';
}

function createFbo(gl: WebGL2RenderingContext, width: number, height: number): FboTarget {
  const tex = gl.createTexture();
  const fbo = gl.createFramebuffer();
  if (!tex || !fbo) {
    throw new Error('[Krunkedfall WebGL2] Failed to allocate FBO target');
  }
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);

  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
  const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
  if (status !== gl.FRAMEBUFFER_COMPLETE) {
    throw new Error(`[Krunkedfall WebGL2] Incomplete FBO (${width}x${height}): 0x${status.toString(16)}`);
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.bindTexture(gl.TEXTURE_2D, null);
  return { fbo, tex, width, height, isHdr: false };
}

/**
 * Allocates an `RGBA16F` half-float lightmap FBO when the WebGL2 context supports
 * float/half-float color render targets so additive lights accumulate true HDR
 * radiance above `LIGHTMAP_RANGE`, falling back seamlessly to `RGBA8` otherwise.
 */
function createLightFbo(gl: WebGL2RenderingContext, width: number, height: number): FboTarget {
  const canRenderHalfFloat = Boolean(
    gl.getExtension('EXT_color_buffer_half_float') || gl.getExtension('EXT_color_buffer_float'),
  );
  if (canRenderHalfFloat) {
    // Drain any unrelated prior error so the probe verdict reflects only RGBA16F attachment setup
    while (gl.getError() !== gl.NO_ERROR) {
      // clear queue
    }
    const tex = gl.createTexture();
    const fbo = gl.createFramebuffer();
    if (tex && fbo) {
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, width, height, 0, gl.RGBA, gl.HALF_FLOAT, null);

      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
      const err = gl.getError();
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.bindTexture(gl.TEXTURE_2D, null);
      if (status === gl.FRAMEBUFFER_COMPLETE && err === gl.NO_ERROR) {
        return { fbo, tex, width, height, isHdr: true };
      }
    }
    if (fbo) gl.deleteFramebuffer(fbo);
    if (tex) gl.deleteTexture(tex);
    while (gl.getError() !== gl.NO_ERROR) {
      // discard fallback probe error before allocating RGBA8 lightFbo
    }
  }
  return createFbo(gl, width, height);
}

export function computeRenderCamera(
  state: SimState,
  alpha = 1,
  pixelSnap = false,
): { x: number; y: number; zoom: number } {
  const a = pixelSnap ? 1.0 : Math.max(0, Math.min(1, alpha));
  let camX = state.camera.prevX + (state.camera.x - state.camera.prevX) * a;
  let camY = state.camera.prevY + (state.camera.y - state.camera.prevY) * a;
  const zoom = Math.max(0.65, Math.min(1.6, state.camera.zoom || 1));
  const viewW = LOGICAL_WIDTH / zoom;
  const viewH = LOGICAL_HEIGHT / zoom;

  // Viewport-aware clamping to active playable room bounds so the camera never drifts far into dead bedrock
  const map = state.map;
  if (map && map.width > 0 && map.height > 0 && map.tiles.length >= map.width * map.height) {
    const ts = map.tileSize || TILE_SIZE;
    let minTx = map.width;
    let maxTx = -1;
    let minTy = map.height;
    let maxTy = -1;
    for (let ty = 0; ty < map.height; ty++) {
      const rowOff = ty * map.width;
      for (let tx = 0; tx < map.width; tx++) {
        const tk = map.tiles[rowOff + tx] as TileKind;
        if (tk !== TileKind.WallDestructible && tk !== TileKind.WallBedrock) {
          if (tx < minTx) minTx = tx;
          if (tx > maxTx) maxTx = tx;
          if (ty < minTy) minTy = ty;
          if (ty > maxTy) maxTy = ty;
        }
      }
    }
    if (maxTx >= minTx && maxTy >= minTy) {
      const mapW = map.width * ts;
      const mapH = map.height * ts;
      const boundMinX = Math.max(0, (minTx - 1.0) * ts);
      const boundMaxX = Math.min(mapW, (maxTx + 2.0) * ts);
      const boundMinY = Math.max(0, (minTy - 1.5) * ts);
      const boundMaxY = Math.min(mapH, (maxTy + 2.0) * ts);
      const minCamX = boundMinX + viewW * 0.5;
      const maxCamX = boundMaxX - viewW * 0.5;
      camX = minCamX <= maxCamX ? Math.max(minCamX, Math.min(maxCamX, camX)) : (boundMinX + boundMaxX) * 0.5;
      const minCamY = boundMinY + viewH * 0.5;
      const maxCamY = boundMaxY - viewH * 0.5;
      camY = minCamY <= maxCamY ? Math.max(minCamY, Math.min(maxCamY, camY)) : (boundMinY + boundMaxY) * 0.5;
    }
  }

  // Cinematic Boss Framing: gently bias render camera toward active boss (zero sim mutation!)
  // while clamping vertical pull so the player never slips behind bottom/top HUD chrome.
  if (state.screenMode === 'combat') {
    const boss = state.enemies.find((e) => e.isBoss && e.hp > 0);
    if (boss) {
      const bx = boss.prevX + (boss.x - boss.prevX) * a;
      const by = boss.prevY + (boss.y - boss.prevY) * a - 28;
      const py = state.player.prevY + (state.player.y - state.player.prevY) * a;
      const mapW = map ? map.width * (map.tileSize || TILE_SIZE) : 0;
      const mapH = map ? map.height * (map.tileSize || TILE_SIZE) : 0;
      camX += Math.max(-64, Math.min(64, (bx - camX) * 0.24));
      camY += Math.max(-44, Math.min(32, (by - camY) * 0.28));
      if (mapW > viewW) {
        camX = Math.max(viewW * 0.5, Math.min(mapW - viewW * 0.5, camX));
      }
      if (mapH > viewH) {
        camY = Math.max(viewH * 0.5, Math.min(mapH - viewH * 0.5, camY));
      }
      const bottomSafeMargin = 38;
      const topSafeMargin = 48;
      const minCamY = py - (viewH * 0.5 - bottomSafeMargin);
      const maxCamY = py + (viewH * 0.5 - topSafeMargin);
      if (minCamY <= maxCamY) {
        camY = Math.max(minCamY, Math.min(maxCamY, camY));
      }
    }
  }

  if (pixelSnap) {
    camX = Math.round(camX);
    camY = Math.round(camY);
  }
  return { x: camX, y: camY, zoom };
}

export function computeEnemyHpFillWidth(
  hp: number,
  maxHp: number,
  barWidth: number,
): number {
  if (hp <= 0 || maxHp <= 0 || barWidth <= 0) return 0;
  const ratio = Math.max(0, Math.min(1, hp / maxHp));
  return Math.min(barWidth, Math.max(3, Math.round(barWidth * ratio)));
}

// ============================================================================
// MAIN WEBGL2 RENDERER CLASS
// ============================================================================

export class WebGL2Renderer {
  private readonly canvas: HTMLCanvasElement;
  private readonly packManager: PackManager;
  private resolvers: RendererDataResolvers;

  private gl: WebGL2RenderingContext | null = null;
  private shaders: ShaderSuite | null = null;
  private batch: SpriteBatch | null = null;
  private emptyVao: WebGLVertexArrayObject | null = null;

  // Pre-allocated FBOs (created ONCE in init, zero per-frame allocations!)
  private sceneFbo: FboTarget | null = null;
  private decalFboA: FboTarget | null = null;
  private decalFboB: FboTarget | null = null;
  private decalActiveIndex: 0 | 1 = 0;
  private shadowFbo: FboTarget | null = null;
  private lightFbo: FboTarget | null = null;
  private litFbo: FboTarget | null = null;

  // Viewport geometry (CSS pixels for getViewportRect/screenToWorld + physical pixels for gl.viewport)
  private clientWidth = LOGICAL_WIDTH;
  private clientHeight = LOGICAL_HEIGHT;
  private dpr = 1;
  private cssViewport: ViewportRect = { x: 0, y: 0, width: LOGICAL_WIDTH, height: LOGICAL_HEIGHT };
  private glViewport: ViewportRect = { x: 0, y: 0, width: LOGICAL_WIDTH, height: LOGICAL_HEIGHT };

  // Pre-allocated matrices & uniform buffers
  private readonly worldProj = new Float32Array(16);
  private readonly decalProj = new Float32Array(16);
  private readonly titleProj = new Float32Array(16);
  private readonly shockwaveUniformData = new Float32Array(MAX_SHOCKWAVES * 4);

  // Room tracking for automatic Decal FBO clearing & cached scenic props
  private lastRoomKey = '';
  private cachedPropsRoomKey = '';
  private cachedFloorProps: BiomeFloorProp[] = [];
  private decalWorldW = 1024;
  private decalWorldH = 1024;
  private decalFadeAccum = 0;
  private lastTimeSec = 0;
  private damageFlash = 0;
  private healFlash = 0;
  private frostPulse = 0;
  private prevPlayerHp = -1;
  private afterimageCooldown = 0;
  private visualRng = 0x5f3759df;

  // Pre-allocated bounded FX pools (zero per-frame heap churn)
  private readonly particles: Particle[];
  private readonly slashArcs: SlashArc[];
  private readonly explosions: ExplosionFx[];
  private readonly shockwaves: ShockwaveFx[];
  private readonly floatingTexts: FloatingTextFx[];
  private readonly flashLights: FlashLightFx[];
  private readonly afterimages: AfterimageFx[];
  private readonly tracers: TracerBeamFx[];
  private readonly pulseRings: PulseRingFx[];
  private readonly pendingDecals: DecalStamp[] = [];
  private readonly persistentNonBloodDecals: DecalStamp[] = [];
  private bloodEnabled = true;
  private lastPixelSnap = false;
  private lastInterpAlpha = 1;
  private lastRenderTelemetry: RenderTelemetry = {
    tick: 0,
    interpAlpha: 1,
    pixelSnap60: false,
    sceneFboWidth: LOGICAL_WIDTH,
    sceneFboHeight: LOGICAL_HEIGHT,
    cameraX: 0,
    cameraY: 0,
    subpixelOffsetX: 0,
    subpixelOffsetY: 0,
    playerX: 0,
    playerY: 0,
    aimAngle: 0,
    recoilOffset: 0,
    recoilAngle: 0,
    projectile: null,
    enemyLight: null,
    pickup: null,
  };
  private hubInteractGlyph = '[E]';
  private readonly weather: WeatherMote[];
  private readonly ySortBuffer: YSortItem[] = [];

  constructor(
    canvas: HTMLCanvasElement,
    packManager: PackManager,
    dataResolvers: RendererDataResolvers = {}
  ) {
    this.canvas = canvas;
    this.packManager = packManager;
    this.resolvers = dataResolvers;

    this.particles = Array.from({ length: MAX_PARTICLES }, () => ({
      active: false,
      x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0,
      size: 2, rotation: 0, vRot: 0, life: 0, maxLife: 1,
      r: 1, g: 1, b: 1, a: 1, kind: 'spark', variant: 0, stampDecalOnLand: false,
    }));
    this.slashArcs = Array.from({ length: MAX_SLASHES }, () => ({
      active: false, x: 0, y: 0, angle: 0, radius: 24, arc: 1.5, life: 0, maxLife: 1, r: 1, g: 1, b: 1,
    }));
    this.explosions = Array.from({ length: MAX_EXPLOSIONS }, () => ({
      active: false, x: 0, y: 0, radius: 24, life: 0, maxLife: 1, r: 1, g: 0.6, b: 0.2,
    }));
    this.shockwaves = Array.from({ length: MAX_SHOCKWAVES }, () => ({
      active: false, worldX: 0, worldY: 0, radius: 0, maxRadius: 0.25, strength: 1, life: 0, maxLife: 1,
    }));
    this.floatingTexts = Array.from({ length: MAX_FLOATING_TEXTS }, () => ({
      active: false, x: 0, y: 0, vy: -24, text: '', r: 1, g: 1, b: 1, scale: 1, life: 0, maxLife: 1,
    }));
    this.flashLights = Array.from({ length: MAX_FLASH_LIGHTS }, () => ({
      active: false, x: 0, y: 0, radius: 48, r: 1, g: 0.8, b: 0.4, intensity: 1, life: 0, maxLife: 0.1,
    }));
    this.afterimages = Array.from({ length: MAX_AFTERIMAGES }, () => ({
      active: false, x: 0, y: 0, spriteKey: 'outcast_britta', frame: 0, facing: 1,
      r: 0.3, g: 0.96, b: 1.0, life: 0, maxLife: 0.22,
    }));
    this.tracers = Array.from({ length: MAX_TRACERS }, () => ({
      active: false, x0: 0, y0: 0, x1: 0, y1: 0, width: 2, r: 1, g: 0.94, b: 0.72, life: 0, maxLife: 0.08,
    }));
    this.pulseRings = Array.from({ length: MAX_PULSE_RINGS }, () => ({
      active: false, x: 0, y: 0, startRadius: 4, endRadius: 24, thickness: 2, r: 0.5, g: 0.96, b: 1, life: 0, maxLife: 0.25,
    }));
    makeOrthoMatrix(0, LOGICAL_WIDTH, LOGICAL_HEIGHT, 0, this.titleProj);
    this.weather = Array.from({ length: WEATHER_COUNT }, (_, i) => ({
      x: ((i * 73) % LOGICAL_WIDTH),
      y: ((i * 137) % LOGICAL_HEIGHT),
      speed: 28 + (i % 7) * 11,
      size: i % 5 === 0 ? 2 : 1,
      phase: i * 0.61,
    }));
  }

  setDataResolvers(resolvers: RendererDataResolvers): void {
    this.resolvers = { ...this.resolvers, ...resolvers };
  }

  async init(): Promise<void> {
    const gl = this.canvas.getContext('webgl2', {
      antialias: false,
      alpha: false,
      depth: false,
      stencil: false,
      powerPreference: 'high-performance',
      preserveDrawingBuffer: true,
    });
    if (!gl) {
      throw new Error('[Krunkedfall WebGL2] WebGL2 context unavailable on this browser/GPU.');
    }
    this.gl = gl;
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);

    this.shaders = createShaderSuite(gl);
    this.batch = new SpriteBatch(gl);
    this.emptyVao = gl.createVertexArray();

    // Allocate all 6-pass FBO targets ONCE
    this.sceneFbo = createFbo(gl, LOGICAL_WIDTH, LOGICAL_HEIGHT);
    this.decalFboA = createFbo(gl, DECAL_FBO_SIZE, DECAL_FBO_SIZE);
    this.decalFboB = createFbo(gl, DECAL_FBO_SIZE, DECAL_FBO_SIZE);
    this.shadowFbo = createFbo(gl, LOGICAL_WIDTH, LOGICAL_HEIGHT);
    this.lightFbo = createLightFbo(gl, LOGICAL_WIDTH, LOGICAL_HEIGHT);
    this.litFbo = createFbo(gl, LOGICAL_WIDTH, LOGICAL_HEIGHT);

    this.packManager.attachGL(gl);
    this.clearRoomDecals();

    const rect = this.canvas.getBoundingClientRect();
    const cw = rect.width > 0 ? rect.width : this.canvas.clientWidth || LOGICAL_WIDTH;
    const ch = rect.height > 0 ? rect.height : this.canvas.clientHeight || LOGICAL_HEIGHT;
    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
    this.resize(cw, ch, dpr);

    this.checkGlError('init');
  }

  private checkGlError(stage: string): void {
    if (!this.gl) return;
    const err = this.gl.getError();
    if (err !== this.gl.NO_ERROR) {
      throw new Error(`[Krunkedfall WebGL2] GL error at ${stage}: 0x${err.toString(16)}`);
    }
  }

  private nextRand(): number {
    let x = this.visualRng | 0;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.visualRng = x;
    return (x >>> 0) / 4294967295;
  }

  resize(clientWidth: number, clientHeight: number, dpr: number): void {
    const cw = Math.max(1, Math.floor(clientWidth));
    const ch = Math.max(1, Math.floor(clientHeight));
    const safeDpr = Math.max(1, Math.min(4, dpr || 1));
    this.clientWidth = cw;
    this.clientHeight = ch;
    this.dpr = safeDpr;

    const backingW = Math.max(1, Math.round(cw * safeDpr));
    const backingH = Math.max(1, Math.round(ch * safeDpr));
    if (this.canvas.width !== backingW || this.canvas.height !== backingH) {
      this.canvas.width = backingW;
      this.canvas.height = backingH;
    }

    // Aspect-preserving 16:9 letterboxed viewport (crisp integer scale when clean)
    const targetAspect = LOGICAL_WIDTH / LOGICAL_HEIGHT;
    const containerAspect = cw / ch;
    let vpW: number;
    let vpH: number;
    if (containerAspect > targetAspect) {
      vpH = ch;
      vpW = Math.round(ch * targetAspect);
    } else {
      vpW = cw;
      vpH = Math.round(cw / targetAspect);
    }
    const vpX = Math.floor((cw - vpW) * 0.5);
    const vpY = Math.floor((ch - vpH) * 0.5);

    this.cssViewport = { x: vpX, y: vpY, width: vpW, height: vpH };

    const gW = Math.max(1, Math.round(vpW * safeDpr));
    const gH = Math.max(1, Math.round(vpH * safeDpr));
    const gX = Math.floor((backingW - gW) * 0.5);
    const gY = Math.floor((backingH - gH) * 0.5);
    this.glViewport = { x: gX, y: gY, width: gW, height: gH };
  }

  getViewportRect(): ViewportRect {
    return { ...this.cssViewport };
  }

  getLastRenderTelemetry(): RenderTelemetry {
    return {
      ...this.lastRenderTelemetry,
      projectile: this.lastRenderTelemetry.projectile ? { ...this.lastRenderTelemetry.projectile } : null,
      enemyLight: this.lastRenderTelemetry.enemyLight ? { ...this.lastRenderTelemetry.enemyLight } : null,
      pickup: this.lastRenderTelemetry.pickup ? { ...this.lastRenderTelemetry.pickup } : null,
    };
  }

  screenToWorld(clientX: number, clientY: number, state: SimState): { x: number; y: number } {
    const rect = this.canvas.getBoundingClientRect();
    const vp = this.cssViewport;
    const localX = clientX - rect.left - vp.x;
    const localY = clientY - rect.top - vp.y;
    const normX = vp.width > 0 ? localX / vp.width : 0.5;
    const normY = vp.height > 0 ? localY / vp.height : 0.5;
    const logicalX = normX * LOGICAL_WIDTH;
    const logicalY = normY * LOGICAL_HEIGHT;
    const cam = computeRenderCamera(state, this.lastInterpAlpha, this.lastPixelSnap);
    return {
      x: cam.x + (logicalX - LOGICAL_WIDTH * 0.5) / cam.zoom,
      y: cam.y + (logicalY - LOGICAL_HEIGHT * 0.5) / cam.zoom,
    };
  }

  worldToScreen(worldX: number, worldY: number, state: SimState): { x: number; y: number } {
    const rect = this.canvas.getBoundingClientRect();
    const vp = this.cssViewport;
    const cam = computeRenderCamera(state, this.lastInterpAlpha, this.lastPixelSnap);
    const logicalX = (worldX - cam.x) * cam.zoom + LOGICAL_WIDTH * 0.5;
    const logicalY = (worldY - cam.y) * cam.zoom + LOGICAL_HEIGHT * 0.5;
    const normX = logicalX / LOGICAL_WIDTH;
    const normY = logicalY / LOGICAL_HEIGHT;
    return {
      x: rect.left + vp.x + normX * vp.width,
      y: rect.top + vp.y + normY * vp.height,
    };
  }

  private clearDecalFramebuffers(): void {
    const gl = this.gl;
    if (gl && this.decalFboA && this.decalFboB) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.decalFboA.fbo);
      gl.viewport(0, 0, DECAL_FBO_SIZE, DECAL_FBO_SIZE);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);

      gl.bindFramebuffer(gl.FRAMEBUFFER, this.decalFboB.fbo);
      gl.viewport(0, 0, DECAL_FBO_SIZE, DECAL_FBO_SIZE);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);

      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }
    this.decalActiveIndex = 0;
    this.decalFadeAccum = 0;
  }

  setBloodEnabled(enabled: boolean): void {
    const next = Boolean(enabled);
    if (this.bloodEnabled && !next) {
      this.clearBloodAndGore();
    }
    this.bloodEnabled = next;
  }

  clearBloodAndGore(): void {
    for (let i = 0; i < this.particles.length; i++) {
      const p = this.particles[i];
      if (p.active && (p.kind === 'blood' || p.kind === 'gib')) {
        p.active = false;
      }
    }
    this.clearDecalFramebuffers();
    this.pendingDecals.length = 0;
    for (let i = 0; i < this.persistentNonBloodDecals.length; i++) {
      if (this.pendingDecals.length >= MAX_PENDING_DECALS) break;
      this.pendingDecals.push({ ...this.persistentNonBloodDecals[i] });
    }
  }

  clearRoomDecals(): void {
    this.clearDecalFramebuffers();
    this.pendingDecals.length = 0;
    this.persistentNonBloodDecals.length = 0;
    for (let i = 0; i < this.particles.length; i++) this.particles[i].active = false;
    for (let i = 0; i < this.slashArcs.length; i++) this.slashArcs[i].active = false;
    for (let i = 0; i < this.explosions.length; i++) this.explosions[i].active = false;
    for (let i = 0; i < this.shockwaves.length; i++) this.shockwaves[i].active = false;
    for (let i = 0; i < this.flashLights.length; i++) this.flashLights[i].active = false;
    for (let i = 0; i < this.floatingTexts.length; i++) this.floatingTexts[i].active = false;
    for (let i = 0; i < this.afterimages.length; i++) this.afterimages[i].active = false;
    for (let i = 0; i < this.tracers.length; i++) this.tracers[i].active = false;
  }

  // ==========================================================================
  // EVENT INGESTION -> DECALS, GIBS, SHOCKWAVES, SLASHES, LIGHTS, FLOAT TEXT
  // ==========================================================================

  ingestEvents(events: readonly SimEvent[], _state: SimState): void {
    for (let i = 0; i < events.length; i++) {
      const ev = events[i];
      switch (ev.type) {
        case 'weapon_fire': {
          const muzzleX = ev.x + Math.cos(ev.angle) * 16;
          const muzzleY = ev.y - 10 + Math.sin(ev.angle) * 16;
          const wDef = this.resolvers.getWeaponDef?.(ev.weaponUniqueId);
          const col: readonly [number, number, number] =
            wDef && (wDef.acidTier > 0 || wDef.radioactiveTier > 0)
              ? [0.46, 1.0, 0.24]
              : wDef && wDef.freezeTier > 0
                ? [0.34, 0.94, 1.0]
                : wDef && wDef.burnTier > 0
                  ? [1.0, 0.48, 0.14]
                  : ev.ammoType === 4
                    ? [1.0, 0.54, 0.16]
                    : ev.ammoType === 5
                      ? [0.3, 0.94, 1.0]
                      : [1.0, 0.84, 0.38];
          this.spawnFlashLight(muzzleX, muzzleY, 86, col[0], col[1], col[2], 1.72, 0.11);
          // Crisp incandescent white-hot tracer streak radiating along shot trajectory (heavy-metal punch!)
          const tracerLen = ev.ammoType === 2 ? 78 : ev.ammoType === 5 ? 115 : 96;
          const spreadAng = ev.angle + (this.nextRand() - 0.5) * 0.08;
          this.spawnTracer(
            muzzleX,
            muzzleY,
            muzzleX + Math.cos(spreadAng) * tracerLen,
            muzzleY + Math.sin(spreadAng) * tracerLen,
            ev.ammoType === 2 ? 2.4 : 1.8,
            col[0] * 0.35 + 0.65,
            col[1] * 0.35 + 0.65,
            col[2] * 0.35 + 0.65,
            0.075,
          );
          // Fast directional muzzle pixel sparks spraying tightly ahead of the barrel
          const sparkCount = ev.ammoType === 2 ? 6 : 4;
          for (let sp = 0; sp < sparkCount; sp++) {
            const spread = ev.angle + (this.nextRand() - 0.5) * 0.52;
            const spd = 110 + this.nextRand() * 115;
            const hot = sp === 0 ? 0.65 : 0.2;
            this.spawnParticle(
              muzzleX, muzzleY, 5,
              Math.cos(spread) * spd, Math.sin(spread) * spd, 12 + this.nextRand() * 20,
              1.6, 0.10 + this.nextRand() * 0.08,
              col[0] + (1 - col[0]) * hot,
              col[1] + (1 - col[1]) * hot,
              col[2] + (1 - col[2]) * hot,
              1.0, 'spark', false,
            );
          }
          for (let s = 0; s < 4; s++) {
            const spread = ev.angle + (this.nextRand() - 0.5) * 0.85;
            const spd = 28 + this.nextRand() * 55;
            this.spawnParticle(
              muzzleX, muzzleY, 5,
              Math.cos(spread) * spd, Math.sin(spread) * spd, 14,
              2.2, 0.22, 0.78, 0.76, 0.80, 0.58, 'smoke', false,
            );
          }
          break;
        }
        case 'mod_detached': {
          const rgb = parseHexRgb(ev.color, [0.76, 0.47, 1.0]);
          this.spawnPulseRing(ev.x, ev.y, 4, 26, 2.2, rgb[0], rgb[1], rgb[2], 0.28);
          this.spawnFlashLight(ev.x, ev.y, 52, rgb[0], rgb[1], rgb[2], 1.05, 0.18);
          for (let p = 0; p < 10; p++) {
            const a = (p / 10) * Math.PI * 2 + this.nextRand() * 0.25;
            const spd = 28 + this.nextRand() * 48;
            this.spawnParticle(
              ev.x, ev.y, 5,
              Math.cos(a) * spd, Math.sin(a) * spd, 24 + this.nextRand() * 24,
              2.0, 0.28 + this.nextRand() * 0.14,
              rgb[0], rgb[1], rgb[2], 1.0, 'rune', false,
            );
          }
          break;
        }
        case 'projectile_deflected': {
          const rgb = parseHexRgb(ev.color, [0.49, 0.98, 1.0]);
          this.spawnPulseRing(ev.x, ev.y, 3, 22, 2.5, 0.92, 1.0, 1.0, 0.18);
          this.spawnFlashLight(ev.x, ev.y, 64, rgb[0], rgb[1], rgb[2], 1.45, 0.13);
          this.spawnTracer(
            ev.x,
            ev.y,
            ev.x + Math.cos(ev.angle) * 44,
            ev.y + Math.sin(ev.angle) * 44,
            2.6,
            0.94,
            1.0,
            1.0,
            0.09,
          );
          for (let p = 0; p < 12; p++) {
            const a = ev.angle + (this.nextRand() - 0.5) * 2.1;
            const spd = 55 + this.nextRand() * 115;
            const whiteMix = p % 2 === 0 ? 0.85 : 0.2;
            this.spawnParticle(
              ev.x, ev.y, 5,
              Math.cos(a) * spd, Math.sin(a) * spd, 22 + this.nextRand() * 38,
              2.2, 0.18 + this.nextRand() * 0.14,
              rgb[0] + (1 - rgb[0]) * whiteMix,
              rgb[1] + (1 - rgb[1]) * whiteMix,
              rgb[2] + (1 - rgb[2]) * whiteMix,
              1.0, 'spark', false,
            );
          }
          break;
        }
        case 'melee_slash': {
          const rgb = parseHexRgb(ev.color, [0.95, 0.98, 1.0]);
          if (ev.style === 'slam') {
            this.spawnPulseRing(ev.x, ev.y, 6, Math.max(28, ev.radius), 3.6, rgb[0], rgb[1], rgb[2], 0.28);
            this.spawnPulseRing(ev.x, ev.y, 4, Math.max(18, ev.radius * 0.65), 2.2, 1.0, 0.94, 0.72, 0.22);
            this.spawnShockwave(ev.x, ev.y, Math.min(0.28, 0.1 + ev.radius * 0.0022), 0.75 + (ev.chargeRatio ?? 0.5) * 0.55, 0.28);
            this.spawnFlashLight(ev.x, ev.y, Math.max(64, ev.radius * 1.8), rgb[0], rgb[1], rgb[2], 1.35, 0.18);
          } else {
            this.spawnSlashArc(
              ev.x,
              ev.y,
              ev.angle,
              Math.max(16, ev.radius),
              Math.max(0.55, ev.arc),
              rgb[0],
              rgb[1],
              rgb[2],
              ev.style,
            );
            this.spawnFlashLight(ev.x + Math.cos(ev.angle) * 14, ev.y + Math.sin(ev.angle) * 14, 42, rgb[0], rgb[1], rgb[2], 0.85, 0.12);
          }
          break;
        }
        case 'projectile_hit': {
          const rgb = parseHexRgb(ev.color, [1.0, 0.85, 0.4]);
          this.spawnFlashLight(ev.x, ev.y, 34, rgb[0], rgb[1], rgb[2], 0.78, 0.07);
          const baseAng = Math.atan2(ev.normalY, ev.normalX);
          for (let p = 0; p < 7; p++) {
            const a = baseAng + (this.nextRand() - 0.5) * (ev.isWall ? 1.55 : 1.3);
            const spd = 56 + this.nextRand() * 115;
            const hot = p < 2 ? 0.72 : 0.15;
            this.spawnParticle(
              ev.x, ev.y, 4,
              Math.cos(a) * spd, Math.sin(a) * spd, 22 + this.nextRand() * 34,
              p < 2 ? 1.8 : 2.1, 0.16 + this.nextRand() * 0.15,
              rgb[0] + (1 - rgb[0]) * hot,
              rgb[1] + (1 - rgb[1]) * hot,
              rgb[2] + (1 - rgb[2]) * hot,
              1.0, 'spark', false
            );
          }
          if (ev.isWall) {
            this.queueDecal(ev.x, ev.y, 0.45, this.nextRand() * 6.28, 0.1, 0.08, 0.1, 0.6, 'scorch', 0);
          }
          break;
        }
        case 'enemy_hit': {
          const elemCol = this.elementColor(ev.element, ev.isCrit);
          const dmgLabel = ev.isCrit ? `${Math.round(ev.damage)}!` : `${Math.round(ev.damage)}`;
          this.spawnFloatingText(
            ev.x + (this.nextRand() - 0.5) * 8,
            ev.y - 12,
            dmgLabel,
            elemCol[0], elemCol[1], elemCol[2],
            ev.isCrit ? 1.35 : 1.0,
            0.65
          );
          if (this.bloodEnabled) {
            const hitBlood = parseHexRgb(ev.bloodColor, [0.85, 0.08, 0.16]);
            for (let p = 0; p < (ev.isCrit ? 8 : 4); p++) {
              const a = Math.atan2(ev.dirY, ev.dirX) + (this.nextRand() - 0.5) * 1.1;
              const spd = 45 + this.nextRand() * 85;
              this.spawnParticle(
                ev.x, ev.y, 5,
                Math.cos(a) * spd, Math.sin(a) * spd, 30 + this.nextRand() * 40,
                2, 0.35 + this.nextRand() * 0.2,
                hitBlood[0], hitBlood[1], hitBlood[2], 0.95, 'blood', p < 2
              );
            }
          }
          break;
        }
        case 'enemy_death': {
          if (this.bloodEnabled) {
            const blood = parseHexRgb(ev.bloodColor, [0.82, 0.10, 0.16]);
            const splatCount = ev.isBoss ? 8 : ev.overkill ? 4 : 2;
            for (let s = 0; s < splatCount; s++) {
              this.queueDecal(
                ev.x + (this.nextRand() - 0.5) * (ev.isBoss ? 36 : 16),
                ev.y + (this.nextRand() - 0.5) * (ev.isBoss ? 28 : 12),
                (ev.isBoss ? 1.4 : 0.8) + this.nextRand() * 0.65,
                this.nextRand() * 6.28,
                blood[0], blood[1], blood[2], 0.88, 'splat',
                Math.floor(this.nextRand() * 4)
              );
            }
            // Sprite-split overkill gibs! (sh_sprite_split parity)
            const gibCount = ev.isBoss ? 20 : ev.overkill ? 12 : 4;
            const baseAng = Math.atan2(ev.dirY, ev.dirX);
            for (let g = 0; g < gibCount; g++) {
              const a = ev.overkill
                ? baseAng + (this.nextRand() - 0.5) * 2.2
                : this.nextRand() * Math.PI * 2;
              const spd = (ev.overkill ? 75 : 40) + this.nextRand() * 110;
              this.spawnParticle(
                ev.x, ev.y, 6,
                Math.cos(a) * spd, Math.sin(a) * spd, 55 + this.nextRand() * 75,
                ev.overkill ? 1.15 : 0.85,
                0.7 + this.nextRand() * 0.55,
                blood[0], blood[1], blood[2], 1.0,
                ev.overkill || ev.isBoss ? 'gib' : 'blood',
                true
              );
            }
          }
          if (ev.overkill) {
            this.spawnShockwave(ev.x, ev.y, 0.12, 0.45, 0.25);
          }
          break;
        }
        case 'wall_crack': {
          for (let p = 0; p < 4; p++) {
            const a = this.nextRand() * Math.PI * 2;
            const spd = 20 + this.nextRand() * 45;
            this.spawnParticle(
              ev.x, ev.y, 6, Math.cos(a) * spd, Math.sin(a) * spd, 35,
              2, 0.4, 0.68, 0.66, 0.72, 0.9, 'debris', false
            );
          }
          break;
        }
        case 'wall_shatter': {
          const col = parseHexRgb(ev.color, [0.58, 0.56, 0.62]);
          this.queueDecal(ev.x, ev.y, 1.0, 0, col[0], col[1], col[2], 0.9, 'rubble', 0);
          for (let p = 0; p < 12; p++) {
            const a = this.nextRand() * Math.PI * 2;
            const spd = 35 + this.nextRand() * 85;
            this.spawnParticle(
              ev.x, ev.y, 8, Math.cos(a) * spd, Math.sin(a) * spd, 45 + this.nextRand() * 55,
              3, 0.55 + this.nextRand() * 0.3,
              col[0], col[1], col[2], 1.0, 'debris', false
            );
          }
          this.spawnShockwave(ev.x, ev.y, 0.16, 0.72, 0.28);
          break;
        }
        case 'explosion': {
          const elem = this.elementColor(ev.element, false);
          this.spawnExplosion(ev.x, ev.y, Math.max(22, ev.radius), elem[0], elem[1], elem[2]);
          this.spawnShockwave(
            ev.x,
            ev.y,
            Math.min(0.48, 0.18 + ev.radius * 0.0024),
            Math.min(1.55, 0.85 + ev.intensity * 0.55),
            0.34
          );
          this.spawnFlashLight(ev.x, ev.y, Math.max(122, ev.radius * 3.3), elem[0], elem[1], elem[2], 2.15, 0.32);
          this.queueDecal(ev.x, ev.y, Math.max(0.9, ev.radius / 18), this.nextRand() * 6.28, 1, 1, 1, 0.88, 'scorch', 0);
          if (ev.element === 'acid' || ev.element === 'radioactive') {
            this.queueDecal(ev.x, ev.y, Math.max(1.1, ev.radius / 16), this.nextRand() * 6.28, elem[0], elem[1], elem[2], 0.76, 'hazard_pool', 2);
          }
          for (let p = 0; p < 16; p++) {
            const a = this.nextRand() * Math.PI * 2;
            const spd = 65 + this.nextRand() * 145;
            const hot = p < 5 ? 0.62 : 0.12;
            this.spawnParticle(
              ev.x, ev.y, 6, Math.cos(a) * spd, Math.sin(a) * spd, 45 + this.nextRand() * 60,
              2.4, 0.28 + this.nextRand() * 0.28,
              elem[0] + (1 - elem[0]) * hot,
              elem[1] + (1 - elem[1]) * hot,
              elem[2] + (1 - elem[2]) * hot,
              1.0, 'spark', false
            );
          }
          break;
        }
        case 'player_hit': {
          this.damageFlash = 1.0;
          this.spawnFloatingText(ev.x, ev.y - 16, `-${Math.round(ev.damage)}`, 1.0, 0.25, 0.3, 1.2, 0.75);
          this.spawnFlashLight(ev.x, ev.y, 70, 1.0, 0.2, 0.25, 1.2, 0.18);
          break;
        }
        case 'player_death': {
          this.damageFlash = 1.0;
          this.spawnShockwave(ev.x, ev.y, 0.42, 1.2, 0.6);
          this.spawnExplosion(ev.x, ev.y, 44, 1.0, 0.2, 0.25);
          break;
        }
        case 'ability_trigger': {
          this.spawnShockwave(ev.x, ev.y, 0.16, 0.55, 0.28);
          this.spawnFlashLight(ev.x, ev.y, 82, 0.3, 0.94, 1.0, 1.25, 0.24);
          this.spawnAfterimage(
            ev.x,
            ev.y,
            `outcast_${ev.outcastId}`,
            _state.player.animFrame,
            _state.player.facing,
            0.32,
            0.96,
            1.0,
            0.28,
          );
          for (let p = 0; p < 12; p++) {
            const a = ev.angle + (this.nextRand() - 0.5) * 3.14;
            const spd = 40 + this.nextRand() * 82;
            this.spawnParticle(
              ev.x, ev.y, 5, Math.cos(a) * spd, Math.sin(a) * spd, 22,
              2.2, 0.34, 0.3, 0.95, 1.0, 0.95, 'rune', false
            );
          }
          break;
        }
        case 'power_trigger': {
          this.spawnShockwave(ev.x, ev.y, 0.34, 1.0, 0.48);
          this.spawnFlashLight(ev.x, ev.y, 120, 1.0, 0.82, 0.28, 1.6, 0.45);
          this.spawnFloatingText(ev.x, ev.y - 20, 'OVERDRIVE!', 1.0, 0.88, 0.28, 1.35, 1.0);
          break;
        }
        case 'pickup_collect': {
          if (ev.kind === 'hp') {
            this.healFlash = 1.0;
          }
          const col =
            ev.kind === 'hp'
              ? ([0.20, 0.98, 0.58] as const)
              : ev.kind === 'gold'
                ? ([1.0, 0.86, 0.25] as const)
                : ev.kind === 'xp'
                  ? ([0.32, 0.92, 1.0] as const)
                  : ([0.65, 1.0, 0.55] as const);
          if (ev.label) {
            this.spawnFloatingText(ev.x, ev.y - 10, ev.label, col[0], col[1], col[2], 0.95, 0.72);
          }
          this.spawnFlashLight(ev.x, ev.y, ev.kind === 'hp' ? 54 : 38, col[0], col[1], col[2], ev.kind === 'hp' ? 0.98 : 0.75, 0.16);
          break;
        }
        case 'level_up': {
          this.spawnShockwave(ev.x, ev.y, 0.36, 0.95, 0.5);
          this.spawnFlashLight(ev.x, ev.y, 130, 1.0, 0.9, 0.35, 1.7, 0.55);
          this.spawnFloatingText(ev.x, ev.y - 22, `LEVEL ${ev.level}!`, 1.0, 0.92, 0.35, 1.45, 1.3);
          for (let p = 0; p < 16; p++) {
            const a = (p / 16) * Math.PI * 2;
            this.spawnParticle(
              ev.x, ev.y, 6, Math.cos(a) * 65, Math.sin(a) * 65, 65,
              2.5, 0.65, 1.0, 0.9, 0.3, 1.0, 'rune', false
            );
          }
          break;
        }
        case 'boss_spawn': {
          this.spawnShockwave(ev.x, ev.y, 0.44, 1.32, 0.48);
          this.spawnFlashLight(ev.x, ev.y, 172, 1.0, 0.32, 0.42, 1.75, 0.55);
          this.spawnFloatingText(ev.x, ev.y - 36, ev.name, 1.0, 0.42, 0.42, 1.35, 1.6);
          break;
        }
        case 'boss_phase2': {
          this.spawnShockwave(ev.x, ev.y, 0.56, 1.62, 0.56);
          this.spawnPulseRing(ev.x, ev.y, 12, 128, 4.0, 1.0, 0.22, 0.56, 0.42);
          this.spawnExplosion(ev.x, ev.y, 64, 1.0, 0.25, 0.68);
          this.spawnFlashLight(ev.x, ev.y, 212, 1.0, 0.22, 0.65, 2.2, 0.65);
          if (ev.bossId === 'krunked') {
            for (let s = 0; s < 18; s++) {
              const a = (s / 18) * Math.PI * 2 + this.nextRand() * 0.2;
              const spd = 65 + this.nextRand() * 95;
              this.spawnParticle(
                ev.x, ev.y, 12,
                Math.cos(a) * spd, Math.sin(a) * spd, 45 + this.nextRand() * 50,
                2.8, 0.55 + this.nextRand() * 0.28,
                1.0, 0.84, 0.24, 1.0, 'spark', false,
              );
            }
          }
          this.spawnFloatingText(ev.x, ev.y - 38, ev.name, 1.0, 0.28, 0.72, 1.45, 1.8, 2);
          break;
        }
        case 'boss_flame_lane': {
          const rgb = parseHexRgb(ev.color, [1.0, 0.45, 0.16]);
          const mx = (ev.x0 + ev.x1) * 0.5;
          const my = (ev.y0 + ev.y1) * 0.5;
          this.spawnFlashLight(mx, my, 106, rgb[0], rgb[1], rgb[2], 1.25, 0.28);
          if (ev.phase === 2) {
            this.spawnShockwave(mx, my, 0.18, 0.62, 0.22);
          }
          break;
        }
        case 'boss_artillery_mark': {
          this.spawnPulseRing(ev.x, ev.y, ev.radius * 1.05, Math.max(6, ev.radius * 0.35), 1.8, 1.0, 0.18, 0.28, 0.25);
          break;
        }
        case 'boss_beam_sweep': {
          const rgb = parseHexRgb(ev.color, ev.phase === 2 ? [1.0, 0.16, 0.42] : [1.0, 0.85, 0.2]);
          this.spawnShockwave(ev.x, ev.y, 0.36, 1.08, 0.34);
          this.spawnFlashLight(ev.x, ev.y, 158, rgb[0], rgb[1], rgb[2], 1.9, 0.36);
          break;
        }
        case 'boss_defeated': {
          this.spawnShockwave(ev.x, ev.y, 0.56, 1.45, 0.75);
          this.spawnPulseRing(ev.x, ev.y, 10, 140, 4.5, 1.0, 0.88, 0.28, 0.48);
          this.spawnExplosion(ev.x, ev.y, 74, 1.0, 0.85, 0.25);
          this.spawnFlashLight(ev.x, ev.y, 215, 1.0, 0.9, 0.4, 2.2, 0.8);
          this.spawnFloatingText(ev.x, ev.y - 34, `${ev.name} SLAIN!`, 1.0, 0.92, 0.35, 1.4, 2.0, 2);
          break;
        }
        case 'portal_open': {
          this.spawnShockwave(ev.x, ev.y, 0.46, 1.18, 0.58);
          this.spawnPulseRing(ev.x, ev.y, 6, 88, 3.6, 0.24, 1.0, 0.64, 0.55);
          this.spawnPulseRing(ev.x, ev.y, 12, 134, 2.4, 0.62, 1.0, 0.84, 0.68);
          this.spawnFlashLight(ev.x, ev.y - 6, 220, 0.2, 1.0, 0.64, 2.15, 0.85);
          for (let p = 0; p < 18; p++) {
            const a = (p / 18) * Math.PI * 2 + this.nextRand() * 0.2;
            const spd = 28 + this.nextRand() * 68;
            const bright = p % 3 === 0;
            this.spawnParticle(
              ev.x + Math.cos(a) * 6,
              ev.y + Math.sin(a) * 5,
              4,
              Math.cos(a) * spd,
              Math.sin(a) * spd * 0.72,
              48 + this.nextRand() * 78,
              bright ? 2.4 : 1.9,
              0.52 + this.nextRand() * 0.36,
              bright ? 0.76 : 0.22,
              1.0,
              bright ? 0.92 : 0.66,
              1.0,
              'rune',
              false,
            );
          }
          break;
        }
        case 'bifrost_port_in': {
          this.spawnShockwave(ev.x, ev.y, 0.38, 0.95, 0.46);
          this.spawnPulseRing(ev.x, ev.y, 4, 46, 2.8, 0.32, 0.96, 1.0, 0.46);
          this.spawnPulseRing(ev.x, ev.y, 8, 34, 2.0, 1.0, 0.86, 0.36, 0.38);
          this.spawnFlashLight(ev.x, ev.y - 10, 190, 0.38, 0.94, 1.0, 1.9, 0.65);
          this.spawnFlashLight(ev.x, ev.y - 4, 110, 1.0, 0.86, 0.38, 1.35, 0.52);
          for (let p = 0; p < 18; p++) {
            const a = (p / 18) * Math.PI * 2 + this.nextRand() * 0.18;
            const spd = 22 + this.nextRand() * 58;
            const isGold = p % 3 === 0;
            this.spawnParticle(
              ev.x + Math.cos(a) * 4,
              ev.y + Math.sin(a) * 3,
              4 + this.nextRand() * 14,
              Math.cos(a) * spd,
              Math.sin(a) * spd * 0.65,
              52 + this.nextRand() * 88,
              isGold ? 2.2 : 1.8,
              0.42 + this.nextRand() * 0.34,
              isGold ? 1.0 : 0.34,
              isGold ? 0.88 : 0.96,
              isGold ? 0.38 : 1.0,
              1.0,
              'rune',
              false,
            );
          }
          break;
        }
        case 'bifrost_port_out': {
          this.spawnShockwave(ev.x, ev.y, 0.32, 0.85, 0.38);
          this.spawnPulseRing(ev.x, ev.y, 38, 4, 2.6, 0.28, 1.0, 0.68, 0.36);
          this.spawnFlashLight(ev.x, ev.y - 6, 165, 0.26, 1.0, 0.66, 1.75, 0.45);
          for (let p = 0; p < 14; p++) {
            const a = (p / 14) * Math.PI * 2;
            const isGold = p % 3 === 0;
            this.spawnParticle(
              ev.x + Math.cos(a) * 10,
              ev.y + Math.sin(a) * 7,
              2,
              -Math.cos(a) * 18,
              -Math.sin(a) * 14,
              75 + this.nextRand() * 90,
              2.0,
              0.32 + this.nextRand() * 0.2,
              isGold ? 1.0 : 0.28,
              isGold ? 0.9 : 1.0,
              isGold ? 0.42 : 0.68,
              1.0,
              'rune',
              false,
            );
          }
          break;
        }
        case 'freeze_warning': {
          this.frostPulse = 0.78;
          this.spawnFloatingText(
            _state.player.x,
            _state.player.y - 26,
            'FIMBULWINTER!',
            0.55, 0.94, 1.0, 1.25, 1.4
          );
          break;
        }
        case 'freeze_crystal_spawn': {
          this.spawnShockwave(ev.x, ev.y, 0.16, 0.6, 0.32);
          this.spawnFlashLight(ev.x, ev.y, 84, 0.45, 0.92, 1.0, 1.35, 0.32);
          break;
        }
        case 'floating_text': {
          const isDeflect = ev.text.trim().toUpperCase() === 'DEFLECT!';
          if (isDeflect) {
            // Lift clearly above the additive parry glow core with bold dark contour & icy cyan-white fill
            this.spawnFloatingText(ev.x, ev.y - 22, 'DEFLECT!', 0.88, 1.0, 1.0, 1.0, 0.96, 2);
          } else {
            const col = parseHexRgb(ev.color, [1, 1, 1]);
            const isHeroCallout = (ev.scale ?? 1.0) >= 1.2;
            this.spawnFloatingText(ev.x, ev.y, ev.text, col[0], col[1], col[2], ev.scale ?? 1.0, 0.85, isHeroCallout ? 1 : 0);
          }
          break;
        }
        case 'shell_eject': {
          this.spawnParticle(
            ev.x, ev.y, 7,
            ev.vx * 36 + (this.nextRand() - 0.5) * 18,
            ev.vy * 36 + (this.nextRand() - 0.5) * 18,
            45 + this.nextRand() * 25,
            1.0, 0.55,
            0.96, 0.78, 0.25, 1.0, 'casing', true
          );
          break;
        }
        case 'footstep': {
          this.queueDecal(ev.x, ev.y + 2, 0.32, 0, 0.08, 0.07, 0.1, 0.34, 'step', 0);
          break;
        }
        default:
          break;
      }
    }
  }

  private elementColor(elem: string, isCrit: boolean): [number, number, number] {
    if (isCrit) return [1.0, 0.92, 0.24];
    switch (elem) {
      case 'burn': return [1.0, 0.48, 0.14];
      case 'freeze': return [0.42, 0.92, 1.0];
      case 'acid': return [0.58, 1.0, 0.24];
      case 'radioactive': return [0.86, 1.0, 0.22];
      case 'explosive': return [1.0, 0.62, 0.18];
      case 'lightning': return [0.72, 0.88, 1.0];
      default: return [1.0, 1.0, 1.0];
    }
  }

  private spawnParticle(
    x: number, y: number, z: number,
    vx: number, vy: number, vz: number,
    size: number, maxLife: number,
    r: number, g: number, b: number, a: number,
    kind: Particle['kind'], stampDecalOnLand: boolean
  ): void {
    for (let i = 0; i < this.particles.length; i++) {
      const p = this.particles[i];
      if (!p.active) {
        p.active = true;
        p.x = x; p.y = y; p.z = z;
        p.vx = vx; p.vy = vy; p.vz = vz;
        p.size = size;
        p.rotation = this.nextRand() * 6.28;
        p.vRot = (this.nextRand() - 0.5) * 14;
        p.life = maxLife;
        p.maxLife = maxLife;
        p.r = r; p.g = g; p.b = b; p.a = a;
        p.kind = kind;
        p.variant = Math.floor(this.nextRand() * 4);
        p.stampDecalOnLand = stampDecalOnLand;
        return;
      }
    }
  }

  private spawnSlashArc(
    x: number, y: number, angle: number, radius: number, arc: number,
    r: number, g: number, b: number, style?: MeleeWeaponArchetype
  ): void {
    for (let i = 0; i < this.slashArcs.length; i++) {
      const s = this.slashArcs[i];
      if (!s.active) {
        s.active = true;
        s.x = x; s.y = y; s.angle = angle; s.radius = radius; s.arc = arc;
        s.life = style === 'grind' ? 0.09 : 0.16;
        s.maxLife = style === 'grind' ? 0.09 : 0.16;
        s.r = r; s.g = g; s.b = b;
        s.style = style;
        return;
      }
    }
  }

  private spawnExplosion(x: number, y: number, radius: number, r: number, g: number, b: number): void {
    for (let i = 0; i < this.explosions.length; i++) {
      const e = this.explosions[i];
      if (!e.active) {
        e.active = true;
        e.x = x; e.y = y; e.radius = radius;
        e.life = 0.34; e.maxLife = 0.34;
        e.r = r; e.g = g; e.b = b;
        return;
      }
    }
  }

  private spawnShockwave(
    worldX: number, worldY: number, maxRadius: number, strength: number, maxLife: number
  ): void {
    let slot = this.shockwaves[0];
    for (let i = 0; i < this.shockwaves.length; i++) {
      if (!this.shockwaves[i].active) {
        slot = this.shockwaves[i];
        break;
      }
      if (this.shockwaves[i].life < slot.life) slot = this.shockwaves[i];
    }
    slot.active = true;
    slot.worldX = worldX;
    slot.worldY = worldY;
    slot.radius = 0.01;
    slot.maxRadius = maxRadius;
    slot.strength = strength;
    slot.life = maxLife;
    slot.maxLife = maxLife;
  }

  private spawnFloatingText(
    x: number, y: number, text: string,
    r: number, g: number, b: number, scale: number, maxLife: number,
    outlinePx = 0
  ): void {
    let slot = this.floatingTexts[0];
    for (let i = 0; i < this.floatingTexts.length; i++) {
      if (!this.floatingTexts[i].active) {
        slot = this.floatingTexts[i];
        break;
      }
      if (this.floatingTexts[i].life < slot.life) slot = this.floatingTexts[i];
    }
    slot.active = true;
    slot.x = x;
    slot.y = y;
    slot.vy = outlinePx >= 2 ? -30 : -26;
    slot.text = text;
    slot.r = r; slot.g = g; slot.b = b;
    slot.scale = scale;
    slot.life = maxLife;
    slot.maxLife = maxLife;
    slot.outlinePx = outlinePx;
  }

  private spawnFlashLight(
    x: number, y: number, radius: number,
    r: number, g: number, b: number, intensity: number, maxLife: number
  ): void {
    for (let i = 0; i < this.flashLights.length; i++) {
      const fl = this.flashLights[i];
      if (!fl.active) {
        fl.active = true;
        fl.x = x; fl.y = y; fl.radius = radius;
        fl.r = r; fl.g = g; fl.b = b;
        fl.intensity = intensity;
        fl.life = maxLife; fl.maxLife = maxLife;
        return;
      }
    }
  }

  private spawnAfterimage(
    x: number, y: number, spriteKey: string, frame: number, facing: number,
    r: number, g: number, b: number, maxLife: number
  ): void {
    let slot = this.afterimages[0];
    for (let i = 0; i < this.afterimages.length; i++) {
      if (!this.afterimages[i].active) {
        slot = this.afterimages[i];
        break;
      }
      if (this.afterimages[i].life < slot.life) slot = this.afterimages[i];
    }
    slot.active = true;
    slot.x = x;
    slot.y = y;
    slot.spriteKey = spriteKey;
    slot.frame = frame;
    slot.facing = facing;
    slot.r = r;
    slot.g = g;
    slot.b = b;
    slot.life = maxLife;
    slot.maxLife = maxLife;
  }

  private spawnTracer(
    x0: number, y0: number, x1: number, y1: number, width: number,
    r: number, g: number, b: number, maxLife: number
  ): void {
    let slot = this.tracers[0];
    for (let i = 0; i < this.tracers.length; i++) {
      if (!this.tracers[i].active) {
        slot = this.tracers[i];
        break;
      }
      if (this.tracers[i].life < slot.life) slot = this.tracers[i];
    }
    slot.active = true;
    slot.x0 = x0;
    slot.y0 = y0;
    slot.x1 = x1;
    slot.y1 = y1;
    slot.width = width;
    slot.r = r;
    slot.g = g;
    slot.b = b;
    slot.life = maxLife;
    slot.maxLife = maxLife;
  }

  private queueDecal(
    x: number, y: number, scale: number, rotation: number,
    r: number, g: number, b: number, a: number,
    kind: DecalStamp['kind'], variant: number
  ): void {
    if (!this.bloodEnabled && kind === 'splat') return;
    const stamp: DecalStamp = { x, y, scale, rotation, r, g, b, a, kind, variant };
    if (kind !== 'splat') {
      if (this.persistentNonBloodDecals.length >= MAX_PERSISTENT_NON_BLOOD_DECALS) {
        this.persistentNonBloodDecals.shift();
      }
      this.persistentNonBloodDecals.push(stamp);
    }
    if (this.pendingDecals.length >= MAX_PENDING_DECALS) return;
    this.pendingDecals.push(stamp);
  }

  // ==========================================================================
  // PER-FRAME TRANSIENT FX STEP (SMOOTH AT 30 / 60 / 120 FPS)
  // ==========================================================================

  private stepVisualEffects(safeDt: number, weatherKind: BiomePalette['weather']): void {
    const dt60 = safeDt * 60;
    const smokeDrag = Math.pow(0.94, dt60);
    const slideFriction = Math.pow(0.8, dt60);
    const textDamp = Math.pow(0.92, dt60);
    this.damageFlash = Math.max(0, this.damageFlash - safeDt * 3.4);
    this.healFlash = Math.max(0, this.healFlash - safeDt * 3.2);
    this.frostPulse = Math.max(0, this.frostPulse - safeDt * 1.9);

    // Particles (with gravity + ground bounce + dt60-normalized drag/friction + decal stamp on landing)
    for (let i = 0; i < this.particles.length; i++) {
      const p = this.particles[i];
      if (!p.active) continue;
      if (!this.bloodEnabled && (p.kind === 'blood' || p.kind === 'gib')) {
        p.active = false;
        continue;
      }
      p.life -= safeDt;
      if (p.life <= 0) {
        p.active = false;
        continue;
      }
      p.x += p.vx * safeDt;
      p.y += p.vy * safeDt;
      p.rotation += p.vRot * safeDt;

      if (p.kind === 'smoke') {
        p.vx *= smokeDrag;
        p.vy *= smokeDrag;
        p.z += 12 * safeDt;
      } else {
        p.vz -= 260 * safeDt;
        p.z += p.vz * safeDt;
        if (p.z <= 0) {
          p.z = 0;
          if (p.vz < -25) {
            p.vz = -p.vz * 0.42;
            p.vx *= 0.62;
            p.vy *= 0.62;
          } else {
            p.vz = 0;
            p.vx *= slideFriction;
            p.vy *= slideFriction;
            if (p.stampDecalOnLand) {
              p.stampDecalOnLand = false;
              if (p.kind === 'casing') {
                this.queueDecal(p.x, p.y, 1.0, p.rotation, 1, 1, 1, 0.96, 'casing', 0);
                p.active = false;
              } else if ((p.kind === 'blood' || p.kind === 'gib') && this.bloodEnabled) {
                this.queueDecal(p.x, p.y, p.kind === 'gib' ? 0.65 : 0.42, p.rotation, p.r, p.g, p.b, 0.86, 'splat', p.variant);
              }
            }
          }
        }
      }
    }

    // Pulse rings (mod detach & melee deflect ripples)
    for (let i = 0; i < this.pulseRings.length; i++) {
      const pr = this.pulseRings[i];
      if (!pr.active) continue;
      pr.life -= safeDt;
      if (pr.life <= 0) pr.active = false;
    }

    // Slash arcs
    for (let i = 0; i < this.slashArcs.length; i++) {
      const s = this.slashArcs[i];
      if (!s.active) continue;
      s.life -= safeDt;
      if (s.life <= 0) s.active = false;
    }

    // Explosions
    for (let i = 0; i < this.explosions.length; i++) {
      const e = this.explosions[i];
      if (!e.active) continue;
      e.life -= safeDt;
      if (e.life <= 0) e.active = false;
    }

    // Shockwaves
    for (let i = 0; i < this.shockwaves.length; i++) {
      const sw = this.shockwaves[i];
      if (!sw.active) continue;
      sw.life -= safeDt;
      if (sw.life <= 0) {
        sw.active = false;
      } else {
        const t = 1 - sw.life / sw.maxLife;
        sw.radius = sw.maxRadius * t;
      }
    }

    // Floating texts
    for (let i = 0; i < this.floatingTexts.length; i++) {
      const ft = this.floatingTexts[i];
      if (!ft.active) continue;
      ft.life -= safeDt;
      if (ft.life <= 0) {
        ft.active = false;
      } else {
        ft.y += ft.vy * safeDt;
        ft.vy *= textDamp;
      }
    }

    // Transient flash lights
    for (let i = 0; i < this.flashLights.length; i++) {
      const fl = this.flashLights[i];
      if (!fl.active) continue;
      fl.life -= safeDt;
      if (fl.life <= 0) fl.active = false;
    }

    // Ghost afterimages
    this.afterimageCooldown = Math.max(0, this.afterimageCooldown - safeDt);
    for (let i = 0; i < this.afterimages.length; i++) {
      const af = this.afterimages[i];
      if (!af.active) continue;
      af.life -= safeDt;
      if (af.life <= 0) af.active = false;
    }

    // White-hot weapon tracer rays
    for (let i = 0; i < this.tracers.length; i++) {
      const tr = this.tracers[i];
      if (!tr.active) continue;
      tr.life -= safeDt;
      if (tr.life <= 0) tr.active = false;
    }

    // Biome Weather particles
    if (weatherKind !== 'none') {
      for (let i = 0; i < this.weather.length; i++) {
        const w = this.weather[i];
        if (weatherKind === 'snow') {
          w.x -= w.speed * 0.65 * safeDt;
          w.y += w.speed * 0.85 * safeDt;
        } else if (weatherKind === 'rain') {
          w.x -= w.speed * 0.45 * safeDt;
          w.y += w.speed * 2.8 * safeDt;
        } else if (weatherKind === 'sand') {
          w.x -= w.speed * 2.2 * safeDt;
          w.y += Math.sin(w.phase + this.lastTimeSec * 3) * 14 * safeDt;
        } else if (weatherKind === 'lava') {
          w.x += Math.sin(w.phase + this.lastTimeSec * 2) * 18 * safeDt;
          w.y -= w.speed * 0.55 * safeDt;
        } else {
          // ash / spores
          w.x += Math.sin(w.phase + this.lastTimeSec * 1.5) * 16 * safeDt;
          w.y += w.speed * 0.35 * safeDt;
        }
        if (w.x < 0) w.x += LOGICAL_WIDTH;
        if (w.x >= LOGICAL_WIDTH) w.x -= LOGICAL_WIDTH;
        if (w.y < 0) w.y += LOGICAL_HEIGHT;
        if (w.y >= LOGICAL_HEIGHT) w.y -= LOGICAL_HEIGHT;
      }
    }
  }

  // ==========================================================================
  // MAIN 6-PASS RENDER ENTRYPOINT
  // ==========================================================================

  render(
    state: SimState,
    interpAlpha: number,
    settings: RenderSettings,
    timeSec: number,
    interactGlyph = '[E]',
  ): void {
    this.setBloodEnabled(settings.bloodEnabled);
    const trimmedGlyph = interactGlyph.trim() || 'E';
    this.hubInteractGlyph =
      trimmedGlyph.startsWith('[') && trimmedGlyph.endsWith(']')
        ? trimmedGlyph
        : `[${trimmedGlyph}]`;
    const gl = this.gl;
    const shaders = this.shaders;
    const batch = this.batch;
    if (
      !gl || !shaders || !batch ||
      !this.sceneFbo || !this.decalFboA || !this.decalFboB ||
      !this.shadowFbo || !this.lightFbo || !this.litFbo
    ) {
      return;
    }

    const dt = this.lastTimeSec > 0 ? timeSec - this.lastTimeSec : 1 / 60;
    const safeDt = Math.max(0.001, Math.min(0.05, dt));
    this.lastTimeSec = timeSec;

    // Detect room change and reset persistent floor decals cleanly
    const roomKey = `${state.screenMode}:${state.currentNodeId}:${state.map.width}x${state.map.height}:${state.map.spawnX},${state.map.spawnY}`;
    if (roomKey !== this.lastRoomKey) {
      this.lastRoomKey = roomKey;
      this.prevPlayerHp = state.player.hp;
      this.decalWorldW = Math.max(LOGICAL_WIDTH, state.map.width * state.map.tileSize);
      this.decalWorldH = Math.max(LOGICAL_HEIGHT, state.map.height * state.map.tileSize);
      this.clearRoomDecals();
    } else if (this.prevPlayerHp > 0 && state.player.hp > this.prevPlayerHp) {
      this.healFlash = Math.max(this.healFlash, 0.92);
      this.prevPlayerHp = state.player.hp;
    } else {
      this.prevPlayerHp = state.player.hp;
    }

    // ------------------------------------------------------------------------
    // TITLE SCREEN FAST-PATH: Live Aurora Sky + Hand-Crafted 320x180 Pixel Vista
    // ------------------------------------------------------------------------
    if (state.screenMode === 'title') {
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.litFbo.fbo);
      gl.viewport(0, 0, LOGICAL_WIDTH, LOGICAL_HEIGHT);
      gl.disable(gl.BLEND);
      gl.useProgram(shaders.aurora.program);
      gl.uniform1f(shaders.aurora.uniforms.uTime, timeSec);
      gl.uniform2f(shaders.aurora.uniforms.uResolution, LOGICAL_WIDTH, LOGICAL_HEIGHT);
      gl.bindVertexArray(this.emptyVao);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      // Composite crisp 320x180 pixel-art Arctic Viking wasteland panorama cleanly at 2x (= 640x360)!
      const vista = this.packManager.resolveBuiltinSprite('title_vista_px', 0);
      batch.begin(shaders.sprite, this.titleProj, timeSec, 'normal');
      batch.drawQuad(
        vista.pageTexture,
        0,
        0,
        LOGICAL_WIDTH,
        LOGICAL_HEIGHT,
        vista.u0,
        vista.v0,
        vista.u1,
        vista.v1,
        1,
        1,
        1,
        1,
      );
      batch.flush();

      // Upscale 640x360 title vista crisp NEAREST to viewport
      this.renderPass6PostFx(state, settings, timeSec, 0, 0, LOGICAL_WIDTH, LOGICAL_HEIGHT, 0, 0, 0, 0);
      return;
    }

    // Resolve biome palette
    const biome =
      this.resolvers.getBiomePalette?.(state.map.biomeId) ??
      resolveFallbackBiome(state.map.biomeId);

    this.stepVisualEffects(safeDt, biome.weather);

    // Spawn sleek ghost afterimages during fast dash, invisibility, or Overdrive!
    const pSpd = Math.hypot(state.player.vx, state.player.vy);
    const shouldTrail =
      state.screenMode === 'combat' &&
      (pSpd > 3.6 || state.player.powerActiveTicks > 0 || state.player.isInvulnerable);
    if (shouldTrail && this.afterimageCooldown <= 0) {
      this.afterimageCooldown = 0.038;
      const trailCol =
        state.player.powerActiveTicks > 0
          ? ([1.0, 0.85, 0.28] as const)
          : ([0.34, 0.98, 0.82] as const);
      this.spawnAfterimage(
        state.player.x,
        state.player.y,
        `outcast_${state.player.outcastId}`,
        state.player.animFrame,
        state.player.facing,
        trailCol[0],
        trailCol[1],
        trailCol[2],
        0.24,
      );
    }

    // Smooth camera (90/120 Hz sub-tick interpolation OR Classic 60 Hz Native Pixel-Snap)
    const pixelSnap = settings.pixelSnap60;
    const alpha = pixelSnap ? 1.0 : Math.max(0, Math.min(1, interpAlpha));
    this.lastPixelSnap = pixelSnap;
    this.lastInterpAlpha = alpha;
    const renderCam = computeRenderCamera(state, alpha, pixelSnap);
    const camX = renderCam.x;
    const camY = renderCam.y;
    const zoom = renderCam.zoom;
    const viewW = LOGICAL_WIDTH / zoom;
    const viewH = LOGICAL_HEIGHT / zoom;

    const projCamX = Math.round(camX);
    const projCamY = Math.round(camY);
    const subpixelOffsetX = pixelSnap ? 0 : Math.max(-0.5, Math.min(0.5, (camX - projCamX) * zoom));
    const subpixelOffsetY = pixelSnap ? 0 : Math.max(-0.5, Math.min(0.5, (camY - projCamY) * zoom));

    const shakeMag =
      Math.max(0, state.camera.shakeTrauma) *
      Math.max(0, state.camera.shakeTrauma) *
      9.0 *
      Math.max(0, settings.screenshakeScale);
    const rawShakeX =
      shakeMag > 0.05
        ? (state.camera.shakeDirX * 0.6 + Math.sin(timeSec * 83.0) * 0.4) * shakeMag
        : 0;
    const rawShakeY =
      shakeMag > 0.05
        ? (state.camera.shakeDirY * 0.6 + Math.cos(timeSec * 97.0) * 0.4) * shakeMag
        : 0;
    const shakeX = pixelSnap ? Math.round(rawShakeX) : rawShakeX;
    const shakeY = pixelSnap ? Math.round(rawShakeY) : rawShakeY;

    const viewLeft = projCamX - viewW * 0.5;
    const viewTop = projCamY - viewH * 0.5;

    // Record exact interpolated transforms rendered on this frame for diagnostics & sub-tick QA
    const activeWep = state.player.weapons[state.player.activeSlot] ?? state.player.weapons[0];
    const samplePlayerX = this.interpCoord(state.player.prevX, state.player.x, alpha, pixelSnap);
    const samplePlayerY = this.interpCoord(state.player.prevY, state.player.y, alpha, pixelSnap);
    const sampleAimAngle = pixelSnap
      ? state.player.aimAngle
      : lerpAngleShortest(state.player.prevAimAngle ?? state.player.aimAngle, state.player.aimAngle, alpha);
    const sampleRecoilOff = activeWep
      ? this.interpCoord(activeWep.prevRecoilOffset ?? activeWep.recoilOffset, activeWep.recoilOffset, alpha, pixelSnap)
      : 0;
    const sampleRecoilAng = activeWep
      ? this.interpCoord(activeWep.prevRecoilAngle ?? activeWep.recoilAngle, activeWep.recoilAngle, alpha, pixelSnap)
      : 0;
    const firstProj = state.projectiles.find((pr) => !pr.isMelee) ?? null;
    const firstEnemy = state.enemies.find((e) => e.hp > 0 && e.defId !== 'training_dummy') ?? state.enemies[0] ?? null;
    const firstPickup = state.pickups[0] ?? null;
    this.lastRenderTelemetry = {
      tick: state.tick,
      interpAlpha: alpha,
      pixelSnap60: pixelSnap,
      sceneFboWidth: this.sceneFbo?.width ?? LOGICAL_WIDTH,
      sceneFboHeight: this.sceneFbo?.height ?? LOGICAL_HEIGHT,
      cameraX: camX,
      cameraY: camY,
      subpixelOffsetX,
      subpixelOffsetY,
      playerX: samplePlayerX,
      playerY: samplePlayerY,
      aimAngle: sampleAimAngle,
      recoilOffset: sampleRecoilOff,
      recoilAngle: sampleRecoilAng,
      projectile: firstProj
        ? {
            id: firstProj.id,
            x: this.interpCoord(firstProj.prevX, firstProj.x, alpha, pixelSnap),
            y: this.interpCoord(firstProj.prevY, firstProj.y, alpha, pixelSnap),
            shadowX: this.interpCoord(firstProj.prevX, firstProj.x, alpha, pixelSnap),
            shadowY: this.interpCoord(firstProj.prevY, firstProj.y, alpha, pixelSnap) + 6,
            lightX: this.interpCoord(firstProj.prevX, firstProj.x, alpha, pixelSnap),
            lightY: this.interpCoord(firstProj.prevY, firstProj.y, alpha, pixelSnap),
          }
        : null,
      enemyLight: firstEnemy
        ? {
            id: firstEnemy.id,
            x: this.interpCoord(firstEnemy.prevX, firstEnemy.x, alpha, pixelSnap),
            y: this.interpCoord(firstEnemy.prevY, firstEnemy.y, alpha, pixelSnap) - (firstEnemy.isBoss ? 14 : 10),
          }
        : null,
      pickup: firstPickup
        ? {
            id: firstPickup.id,
            x: this.interpCoord(firstPickup.prevX ?? firstPickup.x, firstPickup.x, alpha, pixelSnap),
            y: this.interpCoord(firstPickup.prevY ?? firstPickup.y, firstPickup.y, alpha, pixelSnap),
            shadowX: this.interpCoord(firstPickup.prevX ?? firstPickup.x, firstPickup.x, alpha, pixelSnap),
            shadowY: this.interpCoord(firstPickup.prevY ?? firstPickup.y, firstPickup.y, alpha, pixelSnap) + 3,
          }
        : null,
    };

    makeOrthoMatrix(viewLeft, viewLeft + viewW, viewTop + viewH, viewTop, this.worldProj);
    makeOrthoMatrix(0, this.decalWorldW, this.decalWorldH, 0, this.decalProj);

    // ------------------------------------------------------------------------
    // PASS 2: PERSISTENT FLOOR DECAL FBO UPDATE (Stamp + Gentle Trail Fade)
    // ------------------------------------------------------------------------
    this.renderPass2Decals(settings, timeSec, safeDt);

    // ------------------------------------------------------------------------
    // PASS 1: SCENE WORLD FBO (Floors, Decals, 3D Walls+Cracks, Portals, Hub)
    // ------------------------------------------------------------------------
    this.renderPass1World(state, biome, viewLeft, viewTop, viewW, viewH, timeSec);

    // ------------------------------------------------------------------------
    // PASS 3: GROUNDED SHADOW SURFACE FBO -> Unified Composite onto Scene FBO
    // ------------------------------------------------------------------------
    this.renderPass3Shadows(state, alpha, settings.pixelSnap60, viewLeft, viewTop, viewW, viewH, timeSec);

    // ------------------------------------------------------------------------
    // PASS 4: Y-SORTED ENTITIES, WEAPONS, GORE, TELEGRAPHS, WEATHER & TEXT
    // ------------------------------------------------------------------------
    this.renderPass4Entities(state, biome, alpha, settings.pixelSnap60, viewLeft, viewTop, viewW, viewH, timeSec);

    // ------------------------------------------------------------------------
    // PASS 5: DYNAMIC 2D ADDITIVE LIGHTING & EMISSIVES FBO -> litFbo
    // ------------------------------------------------------------------------
    this.renderPass5Lighting(state, biome, settings, alpha, viewLeft, viewTop, viewW, viewH, timeSec);

    // ------------------------------------------------------------------------
    // PASS 6: POST FX (Shockwaves, Frost, Snow Gusts, Vignette) & CRISP UPSCALE
    // ------------------------------------------------------------------------
    const frostIntensity = Math.max(0, Math.min(1, state.freezeStorm.intensity + this.frostPulse * 0.28));
    const snowIntensity = Math.max(
      frostIntensity,
      biome.weather === 'snow' ? 0.28 : 0
    );
    const lowHpRatio = state.player.maxHp > 0 ? state.player.hp / state.player.maxHp : 1;
    const lowHpPulse = state.screenMode === 'combat' && lowHpRatio <= 0.28 ? 1 - lowHpRatio / 0.28 : 0;
    const powerGlow = state.player.powerActiveTicks > 0 ? Math.min(1, state.player.powerActiveTicks / 30) : 0;

    this.renderPass6PostFx(
      state,
      settings,
      timeSec,
      viewLeft,
      viewTop,
      viewW,
      viewH,
      shakeX,
      shakeY,
      frostIntensity,
      snowIntensity,
      lowHpPulse,
      powerGlow,
      subpixelOffsetX,
      subpixelOffsetY
    );
  }

  // --------------------------------------------------------------------------
  // PASS 2 IMPLEMENTATION
  // --------------------------------------------------------------------------

  private renderPass2Decals(settings: RenderSettings, timeSec: number, safeDt: number): void {
    const gl = this.gl!;
    const shaders = this.shaders!;
    const batch = this.batch!;

    // Frame-rate-independent gentle decal decay (every 36 60-Hz equivalents at 30/60/90/120 FPS)
    const DECAL_FADE_INTERVAL_60 = 36;
    this.decalFadeAccum += safeDt * 60;
    let fadeSteps = 0;
    while (this.decalFadeAccum >= DECAL_FADE_INTERVAL_60 && fadeSteps < 2) {
      this.decalFadeAccum -= DECAL_FADE_INTERVAL_60;
      fadeSteps++;
      const src = this.decalActiveIndex === 0 ? this.decalFboA! : this.decalFboB!;
      const dst = this.decalActiveIndex === 0 ? this.decalFboB! : this.decalFboA!;
      gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fbo);
      gl.viewport(0, 0, DECAL_FBO_SIZE, DECAL_FBO_SIZE);
      gl.disable(gl.BLEND);
      gl.useProgram(shaders.decalFade.program);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, src.tex);
      gl.uniform1i(shaders.decalFade.uniforms.uTex, 0);
      gl.uniform1f(shaders.decalFade.uniforms.uDecay, 0.995);
      gl.bindVertexArray(this.emptyVao);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      this.decalActiveIndex = this.decalActiveIndex === 0 ? 1 : 0;
    }

    if (this.pendingDecals.length === 0) return;

    const target = this.decalActiveIndex === 0 ? this.decalFboA! : this.decalFboB!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
    gl.viewport(0, 0, DECAL_FBO_SIZE, DECAL_FBO_SIZE);
    batch.begin(shaders.sprite, this.decalProj, timeSec, 'decal');

    for (let i = 0; i < this.pendingDecals.length; i++) {
      const d = this.pendingDecals[i];
      if (!settings.bloodEnabled && d.kind === 'splat') continue;
      let sp: ResolvedSprite;
      let u0: number;
      let u1: number;
      let drawW: number;
      let drawH: number;
      let originX: number;
      let originY: number;
      if (d.kind === 'scorch') {
        sp = this.packManager.resolveSprite('fx_decal_scorch', 0);
      } else if (d.kind === 'rubble') {
        sp = this.packManager.resolveSprite('tile_rubble', 0);
      } else if (d.kind === 'casing') {
        sp = this.packManager.resolveSprite('fx_casing', 0);
      } else {
        sp = this.packManager.resolveSprite('fx_decal_splat', d.variant);
      }
      u0 = sp.u0;
      u1 = sp.u1;
      drawW = sp.width;
      drawH = sp.height;
      originX = sp.originX;
      originY = sp.originY;
      // Slice horizontal multi-tile strip cleanly if rubble resolves to a custom FloorBroken strip
      if (d.kind === 'rubble' && sp.width >= 32 && sp.height <= 24) {
        const sliceW = sp.height >= 16 && sp.width % sp.height === 0 ? sp.height : 16;
        const count = Math.max(1, Math.floor(sp.width / sliceW));
        const idx = (((Math.floor(d.x) * 73856093) ^ (Math.floor(d.y) * 19349663)) >>> 0) % count;
        const du = sp.u1 - sp.u0;
        u0 = sp.u0 + du * (idx / count);
        u1 = sp.u0 + du * ((idx + 1) / count);
        drawW = sliceW;
        originX = sliceW * 0.5;
        originY = sp.height * 0.5;
      }
      const isCustomRubble = d.kind === 'rubble' && sp.sourcePack === 'custom';
      batch.drawSprite(
        sp.pageTexture,
        d.x,
        d.y,
        drawW,
        drawH,
        originX,
        originY,
        d.scale,
        d.scale,
        d.rotation,
        u0,
        sp.v0,
        u1,
        sp.v1,
        isCustomRubble ? 1 : d.r,
        isCustomRubble ? 1 : d.g,
        isCustomRubble ? 1 : d.b,
        d.a
      );
    }

    batch.flush();
    this.pendingDecals.length = 0;
  }

  // --------------------------------------------------------------------------
  // PASS 1 IMPLEMENTATION (Tilemap + Decals + 3D Walls + Cracks + Hub + Portal)
  // --------------------------------------------------------------------------

  private renderPass1World(
    state: SimState,
    biome: BiomePalette,
    viewLeft: number,
    viewTop: number,
    viewW: number,
    viewH: number,
    timeSec: number
  ): void {
    const gl = this.gl!;
    const shaders = this.shaders!;
    const batch = this.batch!;
    const map = state.map;
    const ts = map.tileSize || TILE_SIZE;

    gl.bindFramebuffer(gl.FRAMEBUFFER, this.sceneFbo!.fbo);
    gl.viewport(0, 0, LOGICAL_WIDTH, LOGICAL_HEIGHT);
    gl.clearColor(0.04, 0.04, 0.07, 1.0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    const floorA = parseHexRgb(biome.floorColorA, [0.35, 0.35, 0.40]);
    const floorB = parseHexRgb(biome.floorColorB, [0.28, 0.28, 0.33]);
    const wallTopCol = parseHexRgb(biome.wallTopColor, [0.52, 0.54, 0.62]);
    const wallFaceCol = parseHexRgb(biome.wallFaceColor, [0.32, 0.34, 0.40]);

    const minTx = Math.max(0, Math.floor(viewLeft / ts) - 1);
    const maxTx = Math.min(map.width - 1, Math.ceil((viewLeft + viewW) / ts) + 1);
    const minTy = Math.max(0, Math.floor(viewTop / ts) - 2);
    const maxTy = Math.min(map.height - 1, Math.ceil((viewTop + viewH) / ts) + 2);

    const biomeId = (map.biomeId || 'canyon').toLowerCase();
    const artFamily: BiomeArtFamily = resolveBiomeArtFamily(biomeId);
    const isCustomMode = this.packManager.getMode() === 'custom';
    const floorBiomeKey = isCustomMode ? `tile_floor_${biomeId}` : `tile_floor_${artFamily}`;
    const wallFaceBiomeKey = isCustomMode ? `tile_wall_face_${biomeId}` : `tile_wall_face_${artFamily}`;
    const rubbleBiomeKey = `tile_rubble_${biomeId}`;
    const animFrame4 = Math.floor(timeSec * 5) % 4;
    const white = this.packManager.getWhitePixel();

    const isSolidWall = (tx: number, ty: number): boolean => {
      if (tx < 0 || ty < 0 || tx >= map.width || ty >= map.height) return true;
      const tk = map.tiles[ty * map.width + tx] as TileKind;
      return (
        tk === TileKind.WallDestructible ||
        tk === TileKind.WallBedrock ||
        tk === TileKind.CrackedSecretWall
      );
    };

    // Subtle sub-biome tint nudge when multiple sub-biomes share an art family
    let subFloorTint: readonly [number, number, number] = [1.0, 1.0, 1.0];
    if (biomeId === 'desert') subFloorTint = [1.14, 1.06, 0.90];
    else if (biomeId === 'saltpan') subFloorTint = [1.24, 1.20, 1.18];
    else if (biomeId === 'mushroom') subFloorTint = [1.18, 0.82, 1.22];
    else if (biomeId === 'shrine') subFloorTint = [1.15, 0.86, 1.06];
    else if (biomeId === 'ashwastes' || biomeId === 'ash_wastes') subFloorTint = [1.12, 1.12, 1.16];
    else if (biomeId === 'lab') subFloorTint = [0.92, 1.06, 1.18];

    batch.begin(shaders.sprite, this.worldProj, timeSec, 'normal');

    // 1A. Organic Low-Contrast Biome Floors, Rubble, Churning Lava & Acid/Water
    for (let ty = minTy; ty <= maxTy; ty++) {
      const rowOffset = ty * map.width;
      const wy = ty * ts;
      for (let tx = minTx; tx <= maxTx; tx++) {
        const kind = map.tiles[rowOffset + tx] as TileKind;
        const wx = tx * ts;
        const tileHash = ((tx * 73856093) ^ (ty * 19349663)) >>> 0;
        const hash4 = tileHash & 3;
        const hash8 = tileHash & 7;

        if (kind === TileKind.Lava) {
          const sp = this.packManager.resolveSprite('tile_lava', (animFrame4 + hash4) % 4);
          let u0 = sp.u0;
          let u1 = sp.u1;
          if (sp.width >= 32 && sp.height <= 24) {
            const count = Math.max(1, Math.floor(sp.width / 16));
            const idx = tileHash % count;
            const du = sp.u1 - sp.u0;
            u0 = sp.u0 + du * (idx / count);
            u1 = sp.u0 + du * ((idx + 1) / count);
          }
          batch.drawQuad(
            sp.pageTexture, wx, wy, ts, ts,
            u0, sp.v0, u1, sp.v1,
            1, 1, 1, 1, 0, FX_MODE_LAVA,
          );
          continue;
        }
        if (kind === TileKind.PitOrWater) {
          const isAcidBiome = artFamily === 'sewer' || artFamily === 'forest' || artFamily === 'darkcity';
          const sp = this.packManager.resolveBuiltinSprite(
            isAcidBiome ? 'tile_acid' : 'tile_water',
            (animFrame4 + hash4) % 4,
          );
          batch.drawQuad(
            sp.pageTexture, wx, wy, ts, ts,
            sp.u0, sp.v0, sp.u1, sp.v1,
            1, 1, 1, 1, 0, FX_MODE_WATER,
          );
          continue;
        }

        // Draw seamless biome floor underneath walkable / rubble / crate / hazard tiles
        if (
          kind !== TileKind.WallDestructible &&
          kind !== TileKind.WallBedrock &&
          kind !== TileKind.CrackedSecretWall
        ) {
          const sp = this.packManager.resolveSpriteWithFallback(floorBiomeKey, 'tile_floor', hash8);
          let u0 = sp.u0;
          let u1 = sp.u1;
          if (sp.width >= 32 && sp.height <= 24) {
            const count = Math.max(1, Math.floor(sp.width / 16));
            const idx = count > 1 ? 1 + (tileHash % (count - 1)) : 0;
            const du = sp.u1 - sp.u0;
            u0 = sp.u0 + du * (idx / count);
            u1 = sp.u0 + du * ((idx + 1) / count);
          }
          if (sp.sourcePack === 'custom') {
            const lift = biomeId === 'darkcity' ? 1.55 : 1.05;
            batch.drawQuad(
              sp.pageTexture, wx, wy, ts, ts,
              u0, sp.v0, u1, sp.v1,
              lift, lift, biomeId === 'darkcity' ? 1.65 : 1.05, 1,
            );
          } else {
            // Built-in biome-authored art: pure hue-shifted biome palette (NO muddy grid tinting!)
            batch.drawQuad(
              sp.pageTexture, wx, wy, ts, ts,
              u0, sp.v0, u1, sp.v1,
              subFloorTint[0], subFloorTint[1], subFloorTint[2], 1,
            );
          }
          if (kind === TileKind.Rubble) {
            const rub = this.packManager.resolveSpriteWithFallback(rubbleBiomeKey, 'tile_rubble', hash4 & 1);
            let ru0 = rub.u0;
            let ru1 = rub.u1;
            if (rub.width >= 32 && rub.height <= 24) {
              const sliceW = rub.height >= 16 && rub.width % rub.height === 0 ? rub.height : 16;
              const count = Math.max(1, Math.floor(rub.width / sliceW));
              const idx = count > 1 ? 1 + (tileHash % (count - 1)) : 0;
              const du = rub.u1 - rub.u0;
              ru0 = rub.u0 + du * (idx / count);
              ru1 = rub.u0 + du * ((idx + 1) / count);
            }
            batch.drawQuad(
              rub.pageTexture, wx, wy, ts, ts,
              ru0, rub.v0, ru1, rub.v1,
              1, 1, 1, 1,
            );
          } else if (kind === TileKind.IceSlick) {
            // Crystalline low-friction ice sheen + specular diagonal facet lines
            const glint = 0.56 + 0.14 * Math.sin(timeSec * 3.4 + tx * 0.7 + ty * 0.9);
            batch.drawQuad(white.pageTexture, wx + 1, wy + 1, ts - 2, ts - 2, white.u0, white.v0, white.u1, white.v1, 0.56, 0.90, 1.0, glint);
            batch.drawQuad(white.pageTexture, wx + 2, wy + 2, ts - 4, 2, white.u0, white.v0, white.u1, white.v1, 0.92, 0.98, 1.0, 0.65);
            batch.drawQuad(white.pageTexture, wx + 3, wy + 7, 6, 1, white.u0, white.v0, white.u1, white.v1, 0.95, 1.0, 1.0, 0.58);
            batch.drawQuad(white.pageTexture, wx + 8, wy + 11, 5, 1, white.u0, white.v0, white.u1, white.v1, 0.85, 0.98, 1.0, 0.45);
          } else if (kind === TileKind.AcidFloor) {
            // Bubbling corrosive acid floor patch
            const bubble = 0.74 + 0.16 * Math.sin(timeSec * 6.0 + tileHash);
            batch.drawQuad(white.pageTexture, wx + 1, wy + 1, ts - 2, ts - 2, white.u0, white.v0, white.u1, white.v1, 0.14, 0.42, 0.12, 0.85);
            batch.drawQuad(white.pageTexture, wx + 2, wy + 2, ts - 4, ts - 4, white.u0, white.v0, white.u1, white.v1, 0.46, 0.96, 0.22, bubble * 0.68);
            const bx = wx + 3 + ((tileHash + animFrame4 * 3) % 9);
            const by = wy + 3 + (((tileHash >>> 4) + animFrame4 * 2) % 9);
            batch.drawQuad(white.pageTexture, bx, by, 2, 2, white.u0, white.v0, white.u1, white.v1, 0.86, 1.0, 0.52, 0.9);
          } else if (kind === TileKind.SporeVent) {
            // Rhythmic telegraphed toxic spore vent grate + erupting spore plume
            const phase = getSporeVentPhase(state.tick, tx, ty);
            batch.drawQuad(white.pageTexture, wx + 2, wy + 2, ts - 4, ts - 4, white.u0, white.v0, white.u1, white.v1, 0.16, 0.22, 0.18, 0.94);
            batch.drawQuad(white.pageTexture, wx + 4, wy + 4, ts - 8, ts - 8, white.u0, white.v0, white.u1, white.v1, 0.06, 0.10, 0.08, 0.96);
            if (phase === 'warmup') {
              const pGlow = 0.5 + 0.4 * Math.sin(timeSec * 18);
              batch.drawQuad(white.pageTexture, wx + 4, wy + 4, ts - 8, ts - 8, white.u0, white.v0, white.u1, white.v1, 0.78, 0.98, 0.26, pGlow);
            } else if (phase === 'active') {
              const wu = (white.u0 + white.u1) * 0.5;
              const wv = (white.v0 + white.v1) * 0.5;
              batch.drawArcRibbon(white.pageTexture, wu, wv, wx + ts * 0.5, wy + ts * 0.5, 0, 20, 0, Math.PI * 2, 18, 0.56, 0.98, 0.24, 0.34);
              batch.drawArcRibbon(white.pageTexture, wu, wv, wx + ts * 0.5, wy + ts * 0.5, 16, 21, 0, Math.PI * 2, 18, 0.84, 1.0, 0.38, 0.72);
            } else {
              batch.drawQuad(white.pageTexture, wx + 6, wy + 6, 4, 4, white.u0, white.v0, white.u1, white.v1, 0.32, 0.62, 0.22, 0.7);
            }
          } else if (kind === TileKind.ShockGrid) {
            // Rhythmic industrial electric floor strip (dormant -> dimmed amber/cyan warmup -> bright zap)
            const phase = getShockGridPhase(state.tick, tx, ty);
            batch.drawQuad(white.pageTexture, wx + 1, wy + 1, ts - 2, ts - 2, white.u0, white.v0, white.u1, white.v1, 0.14, 0.18, 0.24, 0.92);
            const railR = phase === 'active' ? 0.32 : phase === 'warmup' ? 0.96 : 0.24;
            const railG = phase === 'active' ? 0.94 : phase === 'warmup' ? 0.76 : 0.42;
            const railB = phase === 'active' ? 1.0 : phase === 'warmup' ? 0.22 : 0.56;
            const railA = phase === 'active' ? 0.96 : phase === 'warmup' ? 0.65 + 0.28 * Math.sin(timeSec * 22) : 0.55;
            batch.drawQuad(white.pageTexture, wx + 2, wy + 3, ts - 4, 2, white.u0, white.v0, white.u1, white.v1, railR, railG, railB, railA);
            batch.drawQuad(white.pageTexture, wx + 2, wy + 7, ts - 4, 2, white.u0, white.v0, white.u1, white.v1, railR, railG, railB, railA);
            batch.drawQuad(white.pageTexture, wx + 2, wy + 11, ts - 4, 2, white.u0, white.v0, white.u1, white.v1, railR, railG, railB, railA);
            if (phase === 'active') {
              batch.drawQuad(white.pageTexture, wx + 1, wy + 1, ts - 2, ts - 2, white.u0, white.v0, white.u1, white.v1, 0.52, 0.96, 1.0, 0.34);
            }
          } else if (kind === TileKind.SpikePlate) {
            // Recessed metallic Norse rune spike pressure plate
            const plate = map.spikePlates?.find((pl) => pl.tx === tx && pl.ty === ty);
            const armed = (plate?.armTicks ?? 0) > 0;
            const active = (plate?.activeTicks ?? 0) > 0;
            batch.drawQuad(white.pageTexture, wx + 1, wy + 1, ts - 2, ts - 2, white.u0, white.v0, white.u1, white.v1, 0.22, 0.24, 0.30, 0.92);
            batch.drawQuad(white.pageTexture, wx + 2, wy + 2, ts - 4, ts - 4, white.u0, white.v0, white.u1, white.v1, 0.12, 0.14, 0.18, 0.94);
            if (active) {
              // Extended razor spikes flashing crimson-silver
              for (const [sx, sy] of [[3, 3], [10, 3], [3, 10], [10, 10], [6, 6]] as const) {
                batch.drawQuad(white.pageTexture, wx + sx, wy + sy, 3, 3, white.u0, white.v0, white.u1, white.v1, 0.98, 0.94, 0.96, 0.98);
                batch.drawQuad(white.pageTexture, wx + sx + 1, wy + sy - 2, 1, 2, white.u0, white.v0, white.u1, white.v1, 1.0, 0.32, 0.38, 0.98);
              }
            } else if (armed) {
              const warn = 0.6 + 0.38 * Math.sin(timeSec * 28);
              batch.drawQuad(white.pageTexture, wx + 2, wy + 2, ts - 4, ts - 4, white.u0, white.v0, white.u1, white.v1, 1.0, 0.42, 0.18, warn);
            } else {
              // Subtle dark spike holes
              for (const [sx, sy] of [[4, 4], [10, 4], [4, 10], [10, 10]] as const) {
                batch.drawQuad(white.pageTexture, wx + sx, wy + sy, 2, 2, white.u0, white.v0, white.u1, white.v1, 0.42, 0.46, 0.56, 0.8);
              }
            }
          }
        }
      }
    }

    // 1A-bis. Cached Deterministic Flat Biome Storytelling Props (tall cars/cacti Y-sort in Pass 4)
    const propsRoomKey = `${this.lastRoomKey}|${state.seed}|${state.currentNodeId}|${state.screenMode}|${artFamily}|${map.width}x${map.height}`;
    if (this.cachedPropsRoomKey !== propsRoomKey) {
      this.cachedPropsRoomKey = propsRoomKey;
      this.cachedFloorProps = collectBiomeFloorProps(
        map,
        artFamily,
        state.screenMode === 'hub',
        state.pickups,
      );
    }
    for (let i = 0; i < this.cachedFloorProps.length; i++) {
      const prop = this.cachedFloorProps[i];
      if (prop.tall) continue;
      if (prop.tx < minTx - 1 || prop.tx > maxTx + 1 || prop.ty < minTy - 1 || prop.ty > maxTy + 1) continue;
      const psp = this.packManager.resolveBuiltinSprite(prop.key, 0);
      batch.drawSprite(
        psp.pageTexture,
        prop.x,
        prop.y,
        psp.width,
        psp.height,
        psp.originX,
        psp.originY,
        1,
        1,
        0,
        psp.u0,
        psp.v0,
        psp.u1,
        psp.v1,
        1,
        1,
        1,
        prop.alpha,
      );
    }

    // 1B. Composite premultiplied Persistent Floor Decals (Blood, Acid, Scorch Craters, Shell Casings) OVER floors!
    const decalFbo = this.decalActiveIndex === 0 ? this.decalFboA! : this.decalFboB!;
    batch.setBlend('premultiplied');
    batch.drawQuad(
      decalFbo.tex,
      0,
      0,
      this.decalWorldW,
      this.decalWorldH,
      0,
      1,
      1,
      0,
      1,
      1,
      1,
      1,
    );
    batch.setBlend('normal');

    // 1C. 3D-Extruded Exposed South Wall Cliff Faces (12px tall).
    // Raised 12px wall-cap roofs, crack overlays & 2.5D CoverCrates Y-sort cleanly in Pass 4
    // so chests, pickups, turrets & enemies behind a south wall NEVER float on top of its roof!
    const wallDepth = 12;
    for (let ty = minTy; ty <= maxTy; ty++) {
      const rowOffset = ty * map.width;
      const wy = ty * ts;
      for (let tx = minTx; tx <= maxTx; tx++) {
        const idx = rowOffset + tx;
        const kind = map.tiles[idx] as TileKind;
        if (
          kind !== TileKind.WallDestructible &&
          kind !== TileKind.WallBedrock &&
          kind !== TileKind.CrackedSecretWall
        ) {
          continue;
        }
        if (isSolidWall(tx, ty + 1)) continue;
        const wx = tx * ts;
        const tileHash = ((tx * 73856093) ^ (ty * 19349663)) >>> 0;
        const faceProbe = this.packManager.resolveSpriteWithFallback(wallFaceBiomeKey, 'tile_wall_face', 0);
        const faceIdx = faceProbe.frameCount > 1 ? tileHash % faceProbe.frameCount : 0;
        const face = this.packManager.resolveSpriteWithFallback(wallFaceBiomeKey, 'tile_wall_face', faceIdx);
        if (face.sourcePack === 'custom') {
          const fScale = kind === TileKind.WallBedrock ? 0.84 : 1.0;
          batch.drawQuad(
            face.pageTexture,
            wx,
            wy + ts - wallDepth,
            ts,
            wallDepth,
            face.u0,
            face.v0,
            face.u1,
            face.v1,
            0.92 * fScale,
            0.92 * fScale,
            0.96 * fScale,
            1,
          );
        } else {
          const bScale = kind === TileKind.WallBedrock ? 0.86 : 1.0;
          batch.drawQuad(
            face.pageTexture,
            wx,
            wy + ts - wallDepth,
            ts,
            wallDepth,
            face.u0,
            face.v0,
            face.u1,
            face.v1,
            subFloorTint[0] * bScale,
            subFloorTint[1] * bScale,
            subFloorTint[2] * bScale,
            1,
          );
        }
      }
    }

    // 1C-bis. Hand-Crafted Animated Iron Fire Braziers in Boss Arenas & Hub Outpost (placed strictly on open floor!)
    const hasBossActive = state.enemies.some((e) => e.isBoss) || state.activeBossId !== null;
    if ((hasBossActive && state.screenMode === 'combat') || state.screenMode === 'hub') {
      const brazierList: readonly (readonly [number, number])[] =
        state.screenMode === 'hub'
          ? HUB_BRAZIER_TILES.map(([tx, ty]) => [tx * ts, ty * ts] as const)
          : getBossArenaBrazierCoords(map.width, map.height, ts);
      for (let b = 0; b < brazierList.length; b++) {
        const [bx, by] = brazierList[b];
        const bsp = this.packManager.resolveBuiltinSprite('prop_brazier', (animFrame4 + b) % 4);
        batch.drawSprite(
          bsp.pageTexture,
          bx,
          by,
          bsp.width,
          bsp.height,
          bsp.originX,
          bsp.originY,
          1,
          1,
          0,
          bsp.u0,
          bsp.v0,
          bsp.u1,
          bsp.v1,
          1,
          1,
          1,
          1,
        );
      }
    }

    // 1C-bis. Krunked's Gilded Norse Monolith & Gauntlet Runner Floor (Balder's Shrine)
    if (state.screenMode === 'combat' && map.biomeId === 'shrine') {
      const wp = this.packManager.getWhitePixel();
      const wpu = (wp.u0 + wp.u1) * 0.5;
      const wpv = (wp.v0 + wp.v1) * 0.5;
      const activeKrunked = state.enemies.find((e) => e.bossId === 'krunked' && e.hp > 0);
      const isP2 = activeKrunked?.bossPhase === 2;
      const midX = Math.round(map.width * map.tileSize * 0.5);
      const topY = map.tileSize * 3;
      const botY = (map.height - 3) * map.tileSize;
      const daisY = Math.round(map.height * map.tileSize * 0.34);
      const trimR = isP2 ? 1.0 : 0.98;
      const trimG = isP2 ? 0.24 : 0.80;
      const trimB = isP2 ? 0.46 : 0.24;
      const carpetR = isP2 ? 0.24 : 0.20;
      const carpetG = isP2 ? 0.08 : 0.11;
      const carpetB = isP2 ? 0.16 : 0.24;
      const pulse = 0.72 + 0.28 * Math.sin(timeSec * (isP2 ? 6.5 : 3.2));

      // Obsidian stone slab border + royal velvet gauntlet carpet runner
      batch.drawQuad(wp.pageTexture, midX - 42, topY, 84, botY - topY, wp.u0, wp.v0, wp.u1, wp.v1, 0.09, 0.07, 0.12, 0.88);
      batch.drawQuad(wp.pageTexture, midX - 34, topY + 4, 68, botY - topY - 8, wp.u0, wp.v0, wp.u1, wp.v1, carpetR, carpetG, carpetB, 0.9);
      batch.drawQuad(wp.pageTexture, midX - 36, topY + 2, 3, botY - topY - 4, wp.u0, wp.v0, wp.u1, wp.v1, trimR, trimG, trimB, 0.85 * pulse);
      batch.drawQuad(wp.pageTexture, midX + 33, topY + 2, 3, botY - topY - 4, wp.u0, wp.v0, wp.u1, wp.v1, trimR, trimG, trimB, 0.85 * pulse);
      // Horizontal gilded gauntlet rung bars & chevron markers
      for (let ry = topY + 36; ry < botY - 24; ry += 36) {
        batch.drawQuad(wp.pageTexture, midX - 28, ry, 56, 2, wp.u0, wp.v0, wp.u1, wp.v1, trimR, trimG, trimB, 0.42);
        batch.drawLine(wp.pageTexture, wpu, wpv, midX - 12, ry + 14, midX, ry + 6, 1.6, trimR, trimG, trimB, 0.55 * pulse);
        batch.drawLine(wp.pageTexture, wpu, wpv, midX + 12, ry + 14, midX, ry + 6, 1.6, trimR, trimG, trimB, 0.55 * pulse);
      }
      // Concentric gilded throne awakening seal dais
      batch.drawArcRibbon(wp.pageTexture, wpu, wpv, midX, daisY, 0, 58, 0, Math.PI * 2, 32, 0.12, 0.08, 0.16, 0.86);
      batch.drawArcRibbon(wp.pageTexture, wpu, wpv, midX, daisY, 54, 58, 0, Math.PI * 2, 32, trimR, trimG, trimB, 0.92 * pulse);
      batch.drawArcRibbon(wp.pageTexture, wpu, wpv, midX, daisY, 36, 39, 0, Math.PI * 2, 24, trimR, trimG, trimB, 0.72 * pulse);
      // Engraved octagonal Nordic star conduits radiating from the dais
      for (let k = 0; k < 8; k++) {
        const a = (k / 8) * Math.PI * 2 + (isP2 ? timeSec * 0.25 : 0);
        batch.drawLine(
          wp.pageTexture, wpu, wpv,
          midX + Math.cos(a) * 14, daisY + Math.sin(a) * 14,
          midX + Math.cos(a) * 54, daisY + Math.sin(a) * 54,
          1.6, trimR, trimG, trimB, 0.62 * pulse,
        );
      }
      // Transverse energy inlay ducts linking flanking monolith pillars to the runner
      const ductYs = [11 * map.tileSize, 17 * map.tileSize, 22 * map.tileSize];
      for (const dy of ductYs) {
        batch.drawQuad(wp.pageTexture, map.tileSize * 5, dy - 1, (map.width - 10) * map.tileSize, 3, wp.u0, wp.v0, wp.u1, wp.v1, 0.08, 0.06, 0.1, 0.75);
        batch.drawQuad(wp.pageTexture, map.tileSize * 5, dy, (map.width - 10) * map.tileSize, 1, wp.u0, wp.v0, wp.u1, wp.v1, trimR, trimG, trimB, 0.45 * pulse);
      }
      // Towering gilded Norse Awakening Monolith altar flanking the north crown
      const monY = map.tileSize * 2 + 8;
      batch.drawQuad(wp.pageTexture, midX - 28, monY - 12, 56, 22, wp.u0, wp.v0, wp.u1, wp.v1, 0.05, 0.04, 0.08, 0.96);
      batch.drawQuad(wp.pageTexture, midX - 25, monY - 10, 50, 18, wp.u0, wp.v0, wp.u1, wp.v1, 0.22, 0.17, 0.25, 1.0);
      batch.drawQuad(wp.pageTexture, midX - 26, monY - 11, 52, 3, wp.u0, wp.v0, wp.u1, wp.v1, 0.98, 0.80, 0.26, 0.95);
      // Horned twin gold flank spires
      batch.drawQuad(wp.pageTexture, midX - 38, monY - 18, 10, 26, wp.u0, wp.v0, wp.u1, wp.v1, 0.05, 0.04, 0.08, 1.0);
      batch.drawQuad(wp.pageTexture, midX - 36, monY - 16, 6, 22, wp.u0, wp.v0, wp.u1, wp.v1, 0.86, 0.66, 0.22, 1.0);
      batch.drawQuad(wp.pageTexture, midX + 28, monY - 18, 10, 26, wp.u0, wp.v0, wp.u1, wp.v1, 0.05, 0.04, 0.08, 1.0);
      batch.drawQuad(wp.pageTexture, midX + 30, monY - 16, 6, 22, wp.u0, wp.v0, wp.u1, wp.v1, 0.86, 0.66, 0.22, 1.0);
      // Blazing awakening rune eye slit
      batch.drawQuad(wp.pageTexture, midX - 10, monY - 5, 20, 8, wp.u0, wp.v0, wp.u1, wp.v1, 0.06, 0.03, 0.08, 1.0);
      batch.drawQuad(wp.pageTexture, midX - 8, monY - 3, 16, 4, wp.u0, wp.v0, wp.u1, wp.v1, trimR, trimG, trimB, 0.98 * pulse);
      batch.drawQuad(wp.pageTexture, midX - 4, monY - 2, 8, 2, wp.u0, wp.v0, wp.u1, wp.v1, 1.0, 0.97, 0.88, 0.95);
    }

    // 1D. Glowing Emerald Exit / END RUN & Always-Active Training Return-to-Hub Floor Hatches
    if (state.screenMode === 'combat') {
      const hatches: Array<{
        x: number;
        y: number;
        isEndRun: boolean;
        dwellTicks: number;
        label: string;
      }> = [];
      if (map.hubReturnX !== undefined && map.hubReturnY !== undefined) {
        hatches.push({
          x: map.hubReturnX,
          y: map.hubReturnY,
          isEndRun: false,
          dwellTicks: state.hubReturnDwellTicks ?? 0,
          label: getHubReturnHatchPromptText(state, this.hubInteractGlyph) ?? 'RETURN TO HUB',
        });
      }
      if (map.exitUnlocked) {
        const isEndRun = map.exitKind === 'end_run';
        hatches.push({
          x: map.exitX,
          y: map.exitY,
          isEndRun,
          dwellTicks: state.exitDwellTicks ?? 0,
          label: getExitHatchPromptText(state, this.hubInteractGlyph) ?? (isEndRun ? 'END RUN' : 'EXIT'),
        });
      }
      // Infinite Survival Next-Wave Altar & Norse Shrine Altar floor markers
      if (state.waveState?.mode === 'infinite' && state.waveState.awaitingNextWave) {
        const wp = this.packManager.getWhitePixel();
        const wpu = (wp.u0 + wp.u1) * 0.5;
        const wpv = (wp.v0 + wp.v1) * 0.5;
        const nx = Math.round(state.waveState.nextWaveX);
        const ny = Math.round(state.waveState.nextWaveY);
        const pulse = 0.78 + 0.22 * Math.sin(timeSec * 6.2);
        batch.drawArcRibbon(wp.pageTexture, wpu, wpv, nx, ny, 0, 15, 0, Math.PI * 2, 24, 0.10, 0.04, 0.20, 0.85);
        batch.drawArcRibbon(wp.pageTexture, wpu, wpv, nx, ny, 10, 16, 0, Math.PI * 2, 26, 0.76, 0.44, 1.0, 0.88 * pulse);
        const lbl = isNextWaveInteractPreferred(state)
          ? `${this.hubInteractGlyph} WAVE ${state.waveState.wave + 1}`
          : `WAVE ${state.waveState.wave + 1}`;
        this.drawPixelText(batch, lbl, nx, ny - 26, 1, 0.94, 0.80, 1.0, 1, true, 1);
      }
      if (state.shrineState) {
        const wp = this.packManager.getWhitePixel();
        const wpu = (wp.u0 + wp.u1) * 0.5;
        const wpv = (wp.v0 + wp.v1) * 0.5;
        const ax = Math.round(state.shrineState.altarX);
        const ay = Math.round(state.shrineState.altarY);
        const resolved = state.shrineState.resolved;
        const pulse = 0.75 + 0.25 * Math.sin(timeSec * 4.5);
        batch.drawArcRibbon(wp.pageTexture, wpu, wpv, ax, ay, 0, 22, 0, Math.PI * 2, 28, 0.08, 0.06, 0.14, 0.84);
        batch.drawArcRibbon(
          wp.pageTexture,
          wpu,
          wpv,
          ax,
          ay,
          14,
          21,
          0,
          Math.PI * 2,
          28,
          resolved ? 0.35 : 1.0,
          resolved ? 0.55 : 0.72,
          resolved ? 0.50 : 0.26,
          resolved ? 0.45 : 0.9 * pulse,
        );
        batch.drawQuad(wp.pageTexture, ax - 7, ay - 10, 14, 14, wp.u0, wp.v0, wp.u1, wp.v1, 0.28, 0.26, 0.36, 1.0);
        batch.drawQuad(wp.pageTexture, ax - 5, ay - 8, 10, 4, wp.u0, wp.v0, wp.u1, wp.v1, resolved ? 0.35 : 1.0, resolved ? 0.7 : 0.82, resolved ? 0.6 : 0.35, 0.95);
        this.drawPixelText(
          batch,
          resolved ? 'SHRINE CLAIMED' : '[E] NORSE ALTAR',
          ax,
          ay - 26,
          1,
          resolved ? 0.65 : 1.0,
          resolved ? 0.85 : 0.88,
          resolved ? 0.75 : 0.46,
          1,
          true,
          1,
        );
      }
      for (const hatch of hatches) {
        const wp = this.packManager.getWhitePixel();
        const wpu = (wp.u0 + wp.u1) * 0.5;
        const wpv = (wp.v0 + wp.v1) * 0.5;
        const hx = Math.round(hatch.x);
        const hy = Math.round(hatch.y);
        const isEndRun = hatch.isEndRun;
        const distToPlayer = Math.hypot(state.player.x - hatch.x, state.player.y - hatch.y);
        const hatchFrame = Math.floor(timeSec * 6.0) % 4;
        const hatchPulse = 0.8 + 0.2 * Math.sin(timeSec * 5.8);

        // Soft recessed dark ground socket & vivid glowing emerald under-halo
        const clearBoost = (state.areaClearBeatTicks ?? 0) > 0 ? 1 + (state.areaClearBeatTicks ?? 0) / 33 * 0.55 : 1;
        const bR = isEndRun ? 1.0 : 0.18;
        const bG = isEndRun ? 0.86 : 1.0;
        const bB = isEndRun ? 0.34 : 0.62;
        batch.drawArcRibbon(wp.pageTexture, wpu, wpv, hx, hy + 1, 0, 17.5, 0, Math.PI * 2, 24, 0.01, 0.06, 0.04, 0.78);
        batch.drawArcRibbon(
          wp.pageTexture,
          wpu,
          wpv,
          hx,
          hy + 1,
          11.0,
          16.8,
          0,
          Math.PI * 2,
          28,
          bR,
          bG,
          bB,
          Math.min(1, 0.72 * hatchPulse * clearBoost),
        );

        // Triple staggered expanding concentric emerald beacon rings visible across dark floors
        for (let ringIdx = 0; ringIdx < 3; ringIdx++) {
          const phase = (timeSec * 0.82 + ringIdx / 3) % 1;
          const rippleR = 13 + phase * 36;
          const rippleA = (1 - phase) * (1 - phase * 0.35) * 0.84;
          const ringWidth = 2.2 - phase * 1.0;
          batch.drawArcRibbon(
            wp.pageTexture,
            wpu,
            wpv,
            hx,
            hy + 1,
            Math.max(10, rippleR - ringWidth),
            rippleR,
            0,
            Math.PI * 2,
            32,
            isEndRun ? 1.0 : 0.24 + (1 - phase) * 0.35,
            1.0,
            isEndRun ? 0.4 + (1 - phase) * 0.3 : 0.64 + (1 - phase) * 0.28,
            rippleA,
          );
        }

        if (this.packManager.isBuiltinRasterLoaded() || this.packManager.getMode() === 'custom') {
          const hatchSp = this.packManager.resolveSpriteWithFallback('prop_exit_hatch', 'fx_bifrost', hatchFrame);
          const hTintR = isEndRun ? 1.08 : 1.0;
          const hTintG = isEndRun ? 1.02 : 1.0;
          const hTintB = isEndRun ? 0.76 : 1.0;
          batch.drawSprite(
            hatchSp.pageTexture,
            hx,
            hy,
            hatchSp.width,
            hatchSp.height,
            hatchSp.originX,
            hatchSp.originY,
            1,
            1,
            0,
            hatchSp.u0,
            hatchSp.v0,
            hatchSp.u1,
            hatchSp.v1,
            hTintR,
            hTintG,
            hTintB,
            1.0,
            distToPlayer <= 34 ? 0.08 * hatchPulse : 0,
            FX_MODE_NORMAL,
          );
        } else {
          // Sleek circular fallback prior to async raster sheet hydration
          batch.drawArcRibbon(wp.pageTexture, wpu, wpv, hx, hy, 10, 14, 0, Math.PI * 2, 20, 0.24, 0.28, 0.27, 1.0);
          batch.drawArcRibbon(wp.pageTexture, wpu, wpv, hx, hy, 0, 10, 0, Math.PI * 2, 20, 0.14, 0.92, 0.56, 0.96 * hatchPulse);
          batch.drawArcRibbon(wp.pageTexture, wpu, wpv, hx, hy, 0, 5, 0, Math.PI * 2, 16, 0.76, 1.0, 0.9, 0.94);
        }

        // Deliberate 0.55s (33-tick) radial dwell charge ring around the open hatch rim
        if (hatch.dwellTicks > 0) {
          const dwellRatio = Math.max(0, Math.min(1, hatch.dwellTicks / 33));
          const startA = -Math.PI * 0.5;
          const endA = startA + Math.PI * 2 * dwellRatio;
          batch.drawArcRibbon(wp.pageTexture, wpu, wpv, hx, hy, 15.5, 19.5, 0, Math.PI * 2, 28, 0.03, 0.06, 0.06, 0.84);
          batch.drawArcRibbon(
            wp.pageTexture,
            wpu,
            wpv,
            hx,
            hy,
            16.2,
            18.8,
            startA,
            endA,
            Math.max(4, Math.ceil(28 * dwellRatio)),
            isEndRun ? 1.0 : 0.36 + dwellRatio * 0.64,
            1.0,
            isEndRun ? 0.42 : 0.72 - dwellRatio * 0.3,
            0.98,
          );
          const tipX = hx + Math.cos(endA) * 17.5;
          const tipY = hy + Math.sin(endA) * 17.5;
          batch.drawQuad(wp.pageTexture, tipX - 1.5, tipY - 1.5, 3, 3, wp.u0, wp.v0, wp.u1, wp.v1, 1, 1, 0.92, 1);
        }

        // Note: pill-backed hatch callout + bouncing emerald chevron render in Pass 4I
        // cleanly ABOVE the additive vertical beacon pillar so outlines stay razor-crisp.
      }
    }

    // 1E. Monumental Hub Outpost Landmarks (Carved Stone Bifrost Amphitheater + Shrines!)
    if (state.screenMode === 'hub' && state.hubInteractables.length > 0) {
      const wu = (white.u0 + white.u1) * 0.5;
      const wv = (white.v0 + white.v1) * 0.5;

      // Ground Norse tech-rune sanctuary pad under spawn point (crisp integer 1.0 scale)
      const spawnPad = this.packManager.resolveBuiltinSprite('prop_tech_pad', 0);
      batch.drawSprite(
        spawnPad.pageTexture,
        map.spawnX,
        map.spawnY + 2,
        spawnPad.width,
        spawnPad.height,
        spawnPad.originX,
        spawnPad.originY,
        1,
        1,
        0,
        spawnPad.u0,
        spawnPad.v0,
        spawnPad.u1,
        spawnPad.v1,
        0.92,
        0.98,
        1.0,
        0.92,
      );

      for (let i = 0; i < state.hubInteractables.length; i++) {
        const item = state.hubInteractables[i];
        const dist = Math.hypot(state.player.x - item.x, state.player.y - item.y);
        const near = dist <= item.radius + 20;

        // Subtle glowing interact highlight ONLY when player approaches a station (zero wireframe clutter!)
        if (near) {
          const pulse = 0.72 + 0.28 * Math.sin(timeSec * 6.5);
          batch.drawArcRibbon(
            white.pageTexture,
            wu,
            wv,
            item.x,
            item.y + 4,
            item.radius * 0.72,
            item.radius * 0.86,
            0,
            Math.PI * 2,
            24,
            0.35,
            0.96,
            1.0,
            0.82 * pulse,
          );
        }

        // Crisp integer 1.0 Runic stone cyan-teal Bifrost portal ring with gentle 4-frame pulse
        if (item.id === 'bifrost' && !isCustomMode) {
          const ringFrame = Math.floor(timeSec * 3.2) % 4;
          const ringSp = this.packManager.resolveBuiltinSprite('hub_bifrost_ring', ringFrame);
          batch.drawSprite(
            ringSp.pageTexture,
            item.x,
            item.y + 10,
            ringSp.width,
            ringSp.height,
            ringSp.originX,
            ringSp.originY,
            1,
            1,
            0,
            ringSp.u0,
            ringSp.v0,
            ringSp.u1,
            ringSp.v1,
            1,
            1,
            1,
            1,
            near ? 0.14 : 0,
            FX_MODE_NORMAL,
          );
          continue;
        }

        // Avoid double-drawing the static dummy underneath the live shootable `training_dummy` actor
        if (item.id === 'training_dummy' && state.enemies.some((e) => e.defId === 'training_dummy' && e.hp > 0)) {
          continue;
        }

        let key = 'hub_jotunn';
        let fxMode = FX_MODE_NORMAL;
        if (item.id === 'loki') key = 'hub_loki';
        else if (item.id === 'jotunn_matic') key = 'hub_jotunn';
        else if (item.id === 'skill_tree') key = 'hub_yggdrasil';
        else if (item.id === 'modifiers') key = 'hub_modifiers';
        else if (item.id === 'weapondex') key = 'hub_weapondex';
        else if (item.id === 'enemydex') key = 'hub_enemydex';
        else if (item.id === 'training_dummy') key = 'hub_dummy';
        else if (item.id === 'bifrost') {
          key = 'fx_bifrost';
          fxMode = FX_MODE_BIFROST;
        }

        const frameIdx = this.packManager.getMode() === 'custom' && item.id !== 'bifrost'
          ? 0
          : Math.floor(timeSec * 3) % 4;
        const sp = this.packManager.resolveSprite(key, frameIdx);
        const maxDim = Math.max(sp.width, sp.height);
        const fitScale = sp.sourcePack === 'custom' && maxDim > 48 ? 46 / maxDim : 1.0;
        const isWideCustomArch =
          item.id === 'bifrost' && sp.sourcePack === 'custom' && sp.width > sp.height * 1.35;
        const drawScale = isWideCustomArch
          ? fitScale * (1.0 + Math.sin(timeSec * 3.2) * 0.045)
          : fitScale;
        const drawRot = item.id === 'bifrost' && !isWideCustomArch ? timeSec * 0.9 : 0;

        if (isWideCustomArch) {
          const halfYOffset = sp.height * drawScale * 0.44;
          batch.drawSprite(
            sp.pageTexture,
            item.x,
            item.y - halfYOffset,
            sp.width,
            sp.height,
            sp.width * 0.5,
            sp.height * 0.5,
            drawScale,
            -drawScale,
            0,
            sp.u0, sp.v0, sp.u1, sp.v1,
            1, 1, 1, 0.94, near ? 0.14 : 0, fxMode,
          );
          batch.drawSprite(
            sp.pageTexture,
            item.x,
            item.y + halfYOffset - 1,
            sp.width,
            sp.height,
            sp.width * 0.5,
            sp.height * 0.5,
            drawScale,
            drawScale,
            0,
            sp.u0, sp.v0, sp.u1, sp.v1,
            1, 1, 1, 1, near ? 0.14 : 0, fxMode,
          );
        } else {
          batch.drawSprite(
            sp.pageTexture,
            item.x,
            item.y + 4,
            sp.width,
            sp.height,
            sp.originX,
            sp.originY,
            drawScale,
            drawScale,
            drawRot,
            sp.u0,
            sp.v0,
            sp.u1,
            sp.v1,
            1, 1, 1, 1, near ? 0.14 : 0, fxMode,
          );
        }
      }
    }

    batch.flush();
  }

  // --------------------------------------------------------------------------
  // PASS 3 IMPLEMENTATION (Unified Grounded Shadow Surface FBO)
  // --------------------------------------------------------------------------

  private renderPass3Shadows(
    state: SimState,
    alpha: number,
    pixelSnap: boolean,
    viewLeft: number,
    viewTop: number,
    viewW: number,
    viewH: number,
    timeSec: number
  ): void {
    const gl = this.gl!;
    const shaders = this.shaders!;
    const batch = this.batch!;

    gl.bindFramebuffer(gl.FRAMEBUFFER, this.shadowFbo!.fbo);
    gl.viewport(0, 0, LOGICAL_WIDTH, LOGICAL_HEIGHT);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    const shadowSp = this.packManager.resolveSprite('fx_shadow', 0);
    const white = this.packManager.getWhitePixel();
    const map = state.map;
    const ts = map.tileSize || TILE_SIZE;

    batch.begin(shaders.sprite, this.worldProj, timeSec, 'normal');

    // Crisp grounded wall drop shadows hugging the floor (5px South + 4px East band)
    const minTx = Math.max(0, Math.floor(viewLeft / ts) - 1);
    const maxTx = Math.min(map.width - 1, Math.ceil((viewLeft + viewW) / ts) + 1);
    const minTy = Math.max(0, Math.floor(viewTop / ts) - 1);
    const maxTy = Math.min(map.height - 1, Math.ceil((viewTop + viewH) / ts) + 1);
    const isWallAt = (tx: number, ty: number): boolean => {
      if (tx < 0 || ty < 0 || tx >= map.width || ty >= map.height) return false;
      const k = map.tiles[ty * map.width + tx] as TileKind;
      return (
        k === TileKind.WallDestructible ||
        k === TileKind.WallBedrock ||
        k === TileKind.CrackedSecretWall
      );
    };
    const drawOvalShadow = (x: number, y: number, scaleX: number, scaleY: number) => {
      batch.drawSprite(
        shadowSp.pageTexture,
        x + 1,
        y + 2,
        shadowSp.width,
        shadowSp.height,
        shadowSp.originX,
        shadowSp.originY,
        scaleX,
        scaleY,
        0,
        shadowSp.u0,
        shadowSp.v0,
        shadowSp.u1,
        shadowSp.v1,
        0.02, 0.01, 0.05, 1.0, 0, FX_MODE_SHADOW,
      );
    };
    const drawCenteredOvalShadow = (x: number, y: number, scaleX: number, scaleY: number) => {
      batch.drawSprite(
        shadowSp.pageTexture,
        Math.round(x),
        Math.round(y),
        shadowSp.width,
        shadowSp.height,
        shadowSp.originX,
        shadowSp.originY,
        scaleX,
        scaleY,
        0,
        shadowSp.u0,
        shadowSp.v0,
        shadowSp.u1,
        shadowSp.v1,
        0.02, 0.01, 0.05, 1.0, 0, FX_MODE_SHADOW,
      );
    };

    for (let ty = minTy; ty <= maxTy; ty++) {
      for (let tx = minTx; tx <= maxTx; tx++) {
        const k = map.tiles[ty * map.width + tx] as TileKind;
        if (
          k === TileKind.WallDestructible ||
          k === TileKind.WallBedrock ||
          k === TileKind.CrackedSecretWall
        ) {
          const openS = ty + 1 < map.height && !isWallAt(tx, ty + 1);
          const openE = tx + 1 < map.width && !isWallAt(tx + 1, ty);
          if (openS) {
            batch.drawQuad(
              white.pageTexture,
              tx * ts,
              (ty + 1) * ts,
              ts,
              5,
              white.u0,
              white.v0,
              white.u1,
              white.v1,
              0.01, 0.01, 0.04, 1.0, 0, FX_MODE_SHADOW,
            );
          }
          if (openE) {
            batch.drawQuad(
              white.pageTexture,
              (tx + 1) * ts,
              ty * ts,
              4,
              ts,
              white.u0,
              white.v0,
              white.u1,
              white.v1,
              0.01, 0.01, 0.04, 1.0, 0, FX_MODE_SHADOW,
            );
          }
          if (openS && openE && !isWallAt(tx + 1, ty + 1)) {
            batch.drawQuad(
              white.pageTexture,
              (tx + 1) * ts,
              (ty + 1) * ts,
              4,
              5,
              white.u0,
              white.v0,
              white.u1,
              white.v1,
              0.01, 0.01, 0.04, 1.0, 0, FX_MODE_SHADOW,
            );
          }
        } else if (k === TileKind.CoverCrate || k === TileKind.EmpBarrel) {
          drawCenteredOvalShadow(tx * ts + ts * 0.5, (ty + 1) * ts - 1, 0.86, 0.44);
        }
      }
    }

    // Grounded elliptical contact shadows for tall scenic wasteland props (rusted cars & saguaro cacti)
    for (let i = 0; i < this.cachedFloorProps.length; i++) {
      const prop = this.cachedFloorProps[i];
      if (!prop.tall) continue;
      if (prop.tx < minTx - 2 || prop.tx > maxTx + 2 || prop.ty < minTy - 2 || prop.ty > maxTy + 2) continue;
      if (prop.key === 'prop_rusted_car') {
        drawCenteredOvalShadow(prop.x, prop.y, 1.85, 0.62);
      } else {
        drawCenteredOvalShadow(prop.x, prop.y, 0.64, 0.36);
      }
    }

    // True angled cast silhouette shadow (heavy-metal arcade directional sun shadow!)
    const drawSkewedShadow = (sp: ResolvedSprite, x: number, y: number, facing: number, scale = 1.0) => {
      const sx = facing < 0 ? -scale : scale;
      const footX0 = x - sp.originX * sx;
      const footX1 = x + (sp.width - sp.originX) * sx;
      const footY = y + 2;
      const topHeight = sp.originY * scale;
      const skewX = topHeight * 0.38;
      const squashY = topHeight * 0.42;
      // Top of sprite projects southeast across the floor!
      batch.drawArbitraryQuad(
        sp.pageTexture,
        footX0 + skewX, footY + squashY,
        footX1 + skewX, footY + squashY,
        footX1, footY,
        footX0, footY,
        sp.u0, sp.v0,
        sp.u1, sp.v1,
        0.02, 0.01, 0.05, 1.0, 0, FX_MODE_SHADOW,
      );
    };

    // Player skewed silhouette shadow + grounding contact oval
    const px = this.interpCoord(state.player.prevX, state.player.x, alpha, pixelSnap);
    const py = this.interpCoord(state.player.prevY, state.player.y, alpha, pixelSnap);
    const pSp = this.packManager.resolveSprite(`outcast_${state.player.outcastId}`, state.player.animFrame);
    drawSkewedShadow(pSp, px, py, state.player.facing, 1.0);
    drawOvalShadow(px, py + 1, 0.95, 0.72);

    // Enemies cast compact shadows; Bosses use a clean centered elliptical contact shadow anchored under their paws
    for (let i = 0; i < state.enemies.length; i++) {
      const e = state.enemies[i];
      if (e.aiState === 'burrowed') continue;
      const ex = this.interpCoord(e.prevX, e.x, alpha, pixelSnap);
      const ey = this.interpCoord(e.prevY, e.y, alpha, pixelSnap);
      const eDef = this.resolvers.getEnemyDef?.(e.defId);
      const bDef = e.isBoss && e.bossId ? this.resolvers.getBossDef?.(e.bossId) : undefined;
      const sKey = e.isBoss && bDef
        ? (e.bossPhase === 2 ? bDef.spritePhase2Key : bDef.spritePhase1Key)
        : inferEnemySpriteKey(e, eDef);
      const eSp = this.packManager.resolveSprite(sKey, e.animFrame);
      if (e.isBoss) {
        const sx = Math.max(2.1, (eSp.width * 0.72) / Math.max(8, shadowSp.width));
        const sy = Math.max(0.95, Math.min(1.25, (e.radius * 0.62) / Math.max(6, shadowSp.height)));
        drawCenteredOvalShadow(ex, ey - 1, sx, sy);
      } else if (sKey === 'hub_dummy' || sKey === 'enemy_cactus') {
        drawCenteredOvalShadow(ex, ey, 0.72, 0.42);
      } else {
        drawSkewedShadow(eSp, ex, ey, e.facing, 1.0);
        const sc = Math.max(0.75, e.radius / 10);
        drawOvalShadow(ex, ey + 1, sc, sc * 0.64);
      }
    }

    // Hub Landmarks cast shadows
    if (state.screenMode === 'hub') {
      for (let i = 0; i < state.hubInteractables.length; i++) {
        const it = state.hubInteractables[i];
        if (it.id === 'bifrost') continue;
        drawOvalShadow(it.x + 2, it.y + 4, 1.55, 0.95);
      }
    }

    // Pickups, Companions, Frost Crystals, Projectiles (fully sub-tick interpolated)
    for (let i = 0; i < state.pickups.length; i++) {
      const p = state.pickups[i];
      const pkx = this.interpCoord(p.prevX ?? p.x, p.x, alpha, pixelSnap);
      const pky = this.interpCoord(p.prevY ?? p.y, p.y, alpha, pixelSnap);
      drawOvalShadow(pkx, pky + 3, 0.62, 0.52);
    }
    for (let i = 0; i < state.companions.length; i++) {
      const c = state.companions[i];
      const cx = this.interpCoord(c.prevX, c.x, alpha, pixelSnap);
      const cy = this.interpCoord(c.prevY, c.y, alpha, pixelSnap);
      drawOvalShadow(cx, cy + 3, 0.75, 0.6);
    }
    for (let i = 0; i < state.freezeStorm.crystals.length; i++) {
      const cr = state.freezeStorm.crystals[i];
      drawOvalShadow(cr.x, cr.y + 5, 0.95, 0.72);
    }
    for (let i = 0; i < state.projectiles.length; i++) {
      const pr = state.projectiles[i];
      if (!pr.isMelee && pr.projKind !== 'beam_marker') {
        const prx = this.interpCoord(pr.prevX, pr.x, alpha, pixelSnap);
        const pry = this.interpCoord(pr.prevY, pr.y, alpha, pixelSnap);
        if (pr.projKind === 'lobbed') {
          const zScale = Math.max(0.28, 1 - (pr.z ?? 0) * 0.022);
          drawOvalShadow(prx, pry + 4, 0.56 * pr.scale * zScale, 0.42 * pr.scale * zScale);
        } else if (pr.projKind === 'mine') {
          drawOvalShadow(prx, pry + 3, 0.65, 0.48);
        } else {
          drawOvalShadow(prx, pry + 6, 0.42 * pr.scale, 0.32 * pr.scale);
        }
      }
    }

    batch.flush();

    // Composite unified Shadow Surface cleanly onto Scene FBO (crisp deep 0.54 shadow contrast!)
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.sceneFbo!.fbo);
    gl.viewport(0, 0, LOGICAL_WIDTH, LOGICAL_HEIGHT);
    batch.begin(shaders.sprite, this.worldProj, timeSec, 'normal');
    batch.drawQuad(
      this.shadowFbo!.tex,
      viewLeft,
      viewTop,
      viewW,
      viewH,
      0,
      1,
      1,
      0,
      1,
      1,
      1,
      0.46,
    );
    batch.flush();
  }

  // --------------------------------------------------------------------------
  // PASS 4 IMPLEMENTATION (Telegraphs, Y-Sorted Actors, Weapons, Gore & Text)
  // --------------------------------------------------------------------------

  private renderPass4Entities(
    state: SimState,
    biome: BiomePalette,
    alpha: number,
    pixelSnap: boolean,
    viewLeft: number,
    viewTop: number,
    viewW: number,
    viewH: number,
    timeSec: number
  ): void {
    const gl = this.gl!;
    const shaders = this.shaders!;
    const batch = this.batch!;
    const white = this.packManager.getWhitePixel();
    const wu = (white.u0 + white.u1) * 0.5;
    const wv = (white.v0 + white.v1) * 0.5;

    gl.bindFramebuffer(gl.FRAMEBUFFER, this.sceneFbo!.fbo);
    gl.viewport(0, 0, LOGICAL_WIDTH, LOGICAL_HEIGHT);
    batch.begin(shaders.sprite, this.worldProj, timeSec, 'normal');

    // 4A. Boss Ground Telegraphs, Persistent Boss Hazards, Hostile Enemy Hazards & Player Elemental Ground Puddles
    if (state.weaponHazards && state.weaponHazards.length > 0) {
      this.drawWeaponGroundHazards(batch, white.pageTexture, wu, wv, state, timeSec);
    }
    if (state.enemyHazards && state.enemyHazards.length > 0) {
      this.drawEnemyGroundHazards(batch, white.pageTexture, wu, wv, state, timeSec);
    }
    if (state.bossHazards) {
      this.drawBossGroundHazards(batch, white.pageTexture, wu, wv, state, timeSec);
    }
    for (let i = 0; i < state.enemies.length; i++) {
      const e = state.enemies[i];
      if (e.bossTelegraph) {
        this.drawBossTelegraph(batch, white.pageTexture, wu, wv, e.bossTelegraph, timeSec);
      }
    }
    // Healer/Buffer/Totem glowing ally tether beams (drawn below actors for clean ground readability)
    this.drawEnemyHealerTethers(batch, white.pageTexture, wu, wv, state, alpha, pixelSnap, timeSec);

    // 4A-bis. Dash / Ability / Overdrive Ghost Afterimages (crisp translucent silhouette trail!)
    batch.setBlend('additive');
    for (let i = 0; i < this.afterimages.length; i++) {
      const af = this.afterimages[i];
      if (!af.active) continue;
      const t = Math.max(0, af.life / af.maxLife);
      const sp = this.packManager.resolveSprite(af.spriteKey, af.frame);
      batch.drawSprite(
        sp.pageTexture,
        af.x,
        af.y,
        sp.width,
        sp.height,
        sp.originX,
        sp.originY,
        af.facing < 0 ? -1 : 1,
        1,
        0,
        sp.u0,
        sp.v0,
        sp.u1,
        sp.v1,
        af.r,
        af.g,
        af.b,
        t * 0.58,
        0.25,
      );
    }
    // White-hot ballistic muzzle tracer streaks!
    for (let i = 0; i < this.tracers.length; i++) {
      const tr = this.tracers[i];
      if (!tr.active) continue;
      const t = Math.max(0, tr.life / tr.maxLife);
      batch.drawLine(
        white.pageTexture,
        wu,
        wv,
        tr.x0,
        tr.y0,
        tr.x1,
        tr.y1,
        tr.width * (0.45 + 0.55 * t),
        tr.r,
        tr.g,
        tr.b,
        t * 0.72,
      );
    }
    batch.setBlend('normal');

    // 4B. Build Y-Sorted Entity Draw Queue (zero allocations via reused buffer)
    let count = 0;
    const pushSort = (sortY: number, kind: YSortItem['kind'], index: number) => {
      if (count < this.ySortBuffer.length) {
        const slot = this.ySortBuffer[count];
        slot.sortY = sortY;
        slot.kind = kind;
        slot.index = index;
      } else {
        this.ySortBuffer.push({ sortY, kind, index });
      }
      count++;
    };

    const map = state.map;
    const ts = map.tileSize || TILE_SIZE;
    const minTx = Math.max(0, Math.floor(viewLeft / ts) - 1);
    const maxTx = Math.min(map.width - 1, Math.ceil((viewLeft + viewW) / ts) + 1);
    const minTy = Math.max(0, Math.floor(viewTop / ts) - 2);
    const maxTy = Math.min(map.height - 1, Math.ceil((viewTop + viewH) / ts) + 2);
    for (let ty = minTy; ty <= maxTy; ty++) {
      const rowOffset = ty * map.width;
      let hasWall = false;
      let hasCrate = false;
      for (let tx = minTx; tx <= maxTx; tx++) {
        const k = map.tiles[rowOffset + tx] as TileKind;
        if (
          k === TileKind.WallDestructible ||
          k === TileKind.WallBedrock ||
          k === TileKind.CrackedSecretWall
        ) {
          hasWall = true;
        } else if (k === TileKind.CoverCrate || k === TileKind.EmpBarrel) {
          hasCrate = true;
        }
        if (hasWall && hasCrate) break;
      }
      if (hasWall) {
        // Raised 12px wall roofs overhang tile row `ty - 1`, so sorting at `ty * ts + 0.5`
        // occludes chests, pickups, turrets & enemies standing behind them cleanly.
        pushSort(ty * ts + 0.5, 'wall_row', ty);
      }
      if (hasCrate) {
        pushSort((ty + 1) * ts - 1, 'crate_row', ty);
      }
    }
    for (let i = 0; i < this.cachedFloorProps.length; i++) {
      const prop = this.cachedFloorProps[i];
      if (!prop.tall) continue;
      if (prop.tx < minTx - 2 || prop.tx > maxTx + 2 || prop.ty < minTy - 2 || prop.ty > maxTy + 2) continue;
      pushSort(prop.y, 'tall_prop', i);
    }

    const playerY = this.interpCoord(state.player.prevY, state.player.y, alpha, pixelSnap);
    pushSort(playerY, 'player', 0);

    for (let i = 0; i < state.enemies.length; i++) {
      const e = state.enemies[i];
      if (e.hp <= 0) continue;
      pushSort(this.interpCoord(e.prevY, e.y, alpha, pixelSnap), 'enemy', i);
    }
    for (let i = 0; i < state.pickups.length; i++) {
      const pk = state.pickups[i];
      pushSort(this.interpCoord(pk.prevY ?? pk.y, pk.y, alpha, pixelSnap), 'pickup', i);
    }
    for (let i = 0; i < state.companions.length; i++) {
      const c = state.companions[i];
      pushSort(this.interpCoord(c.prevY, c.y, alpha, pixelSnap), 'companion', i);
    }
    for (let i = 0; i < state.freezeStorm.crystals.length; i++) {
      pushSort(state.freezeStorm.crystals[i].y, 'crystal', i);
    }

    // Insertion sort on active slice (near-sorted every frame -> O(N), zero allocations!)
    for (let i = 1; i < count; i++) {
      const curSortY = this.ySortBuffer[i].sortY;
      const curKind = this.ySortBuffer[i].kind;
      const curIdx = this.ySortBuffer[i].index;
      let j = i - 1;
      while (j >= 0 && this.ySortBuffer[j].sortY > curSortY) {
        this.ySortBuffer[j + 1].sortY = this.ySortBuffer[j].sortY;
        this.ySortBuffer[j + 1].kind = this.ySortBuffer[j].kind;
        this.ySortBuffer[j + 1].index = this.ySortBuffer[j].index;
        j--;
      }
      this.ySortBuffer[j + 1].sortY = curSortY;
      this.ySortBuffer[j + 1].kind = curKind;
      this.ySortBuffer[j + 1].index = curIdx;
    }

    // 4C. Render Y-Sorted Entities, 2.5D Wall-Cap Roofs, Cover Crates & Tall Wasteland Props
    const biomeId = (map.biomeId || 'canyon').toLowerCase();
    const artFamily: BiomeArtFamily = resolveBiomeArtFamily(biomeId);
    const isCustomMode = this.packManager.getMode() === 'custom';
    let subWallTint: readonly [number, number, number] = [1.0, 1.0, 1.0];
    if (biomeId === 'desert') subWallTint = [1.14, 1.06, 0.90];
    else if (biomeId === 'saltpan') subWallTint = [1.24, 1.20, 1.18];
    else if (biomeId === 'mushroom') subWallTint = [1.18, 0.82, 1.22];
    else if (biomeId === 'shrine') subWallTint = [1.15, 0.86, 1.06];
    else if (biomeId === 'ashwastes' || biomeId === 'ash_wastes') subWallTint = [1.12, 1.12, 1.16];
    else if (biomeId === 'lab') subWallTint = [0.92, 1.06, 1.18];

    for (let i = 0; i < count; i++) {
      const item = this.ySortBuffer[i];
      if (item.kind === 'wall_row') {
        this.drawWallCapRow(batch, map, item.index, minTx, maxTx, biomeId, artFamily, isCustomMode, subWallTint);
      } else if (item.kind === 'crate_row') {
        this.drawCrateRow(batch, map, item.index, minTx, maxTx, artFamily, isCustomMode, state.screenMode === 'hub');
      } else if (item.kind === 'tall_prop') {
        const prop = this.cachedFloorProps[item.index];
        const psp = this.packManager.resolveBuiltinSprite(prop.key, 0);
        batch.drawSprite(
          psp.pageTexture,
          Math.round(prop.x),
          Math.round(prop.y),
          psp.width,
          psp.height,
          psp.originX,
          psp.originY,
          1,
          1,
          0,
          psp.u0,
          psp.v0,
          psp.u1,
          psp.v1,
          1,
          1,
          1,
          prop.alpha,
        );
      } else if (item.kind === 'pickup') {
        this.drawPickup(batch, state.pickups[item.index], alpha, pixelSnap, timeSec);
      } else if (item.kind === 'companion') {
        this.drawCompanion(batch, state.companions[item.index], state, alpha, pixelSnap, timeSec);
      } else if (item.kind === 'crystal') {
        const cr = state.freezeStorm.crystals[item.index];
        const sp = this.packManager.resolveSprite('fx_frost_crystal', Math.floor(timeSec * 6) % 4);
        const bob = Math.sin(timeSec * 4 + cr.pulsePhase) * 2.5;
        batch.drawSprite(
          sp.pageTexture, cr.x, cr.y + bob, sp.width, sp.height,
          sp.originX, sp.originY, 1, 1, 0,
          sp.u0, sp.v0, sp.u1, sp.v1, 1, 1, 1, 1
        );
      } else if (item.kind === 'enemy') {
        this.drawEnemy(batch, state, state.enemies[item.index], alpha, pixelSnap, timeSec);
      } else {
        this.drawPlayerAndWeapons(batch, state, alpha, pixelSnap, timeSec);
      }
    }

    // 4C-bis. Bifrost Vertical Pixel Energy Column (port-in beam-down & emerald port-out beam-up)
    if (state.screenMode === 'combat' && state.roomTransition) {
      const rt = state.roomTransition;
      const t = Math.max(0, Math.min(1, rt.ticksElapsed / Math.max(1, rt.durationTicks)));
      const portOutX =
        rt.destination === 'hub' ? (state.map.hubReturnX ?? state.map.exitX) : state.map.exitX;
      const portOutY =
        rt.destination === 'hub' ? (state.map.hubReturnY ?? state.map.exitY) : state.map.exitY;
      const bx = Math.round(
        rt.phase === 'port_out'
          ? portOutX
          : this.interpCoord(state.player.prevX, state.player.x, alpha, pixelSnap),
      );
      const by = Math.round(
        rt.phase === 'port_out'
          ? portOutY + 2
          : this.interpCoord(state.player.prevY, state.player.y, alpha, pixelSnap) + 2,
      );
      const beamTop = Math.round(viewTop - 24);
      const beamH = Math.max(24, by - beamTop);
      const isIn = rt.phase === 'port_in';
      const env = isIn
        ? t < 0.16
          ? 0.6 + (t / 0.16) * 0.4
          : Math.max(0, 1 - (t - 0.16) / 0.82)
        : Math.sin(t * Math.PI);
      const flicker = 0.88 + 0.12 * Math.sin(timeSec * 42);
      const baseHalfW = isIn ? Math.max(2, Math.round(20 * env + 4)) : Math.max(3, Math.round(16 * env + 3));
      const cR = isIn ? 0.24 : 0.18;
      const cG = isIn ? 0.92 : 1.0;
      const cB = isIn ? 1.0 : 0.64;
      const gR = 1.0;
      const gG = isIn ? 0.84 : 0.9;
      const gB = isIn ? 0.34 : 0.42;

      batch.setBlend('additive');
      // Outer cyan/emerald vertical energy column
      batch.drawQuad(white.pageTexture, bx - baseHalfW, beamTop, baseHalfW * 2, beamH, white.u0, white.v0, white.u1, white.v1, cR, cG, cB, 0.32 * env * flicker);
      // Warm twin gold Norse border rails hugging the column edge
      const railW = Math.max(2, Math.round(baseHalfW * 0.22));
      batch.drawQuad(white.pageTexture, bx - baseHalfW + 1, beamTop, railW, beamH, white.u0, white.v0, white.u1, white.v1, gR, gG, gB, 0.56 * env);
      batch.drawQuad(white.pageTexture, bx + baseHalfW - railW - 1, beamTop, railW, beamH, white.u0, white.v0, white.u1, white.v1, gR, gG, gB, 0.56 * env);
      // Inner luminous aqua/emerald shaft
      const innerHalfW = Math.max(2, Math.round(baseHalfW * 0.56));
      batch.drawQuad(white.pageTexture, bx - innerHalfW, beamTop, innerHalfW * 2, beamH, white.u0, white.v0, white.u1, white.v1, cR * 0.55 + 0.45, cG * 0.55 + 0.45, cB * 0.55 + 0.45, 0.52 * env * flicker);
      // White-gold blazing central needle
      const coreHalfW = Math.max(1, Math.round(baseHalfW * 0.22));
      batch.drawQuad(white.pageTexture, bx - coreHalfW, beamTop, coreHalfW * 2, beamH, white.u0, white.v0, white.u1, white.v1, 1.0, 0.98, 0.88, 0.85 * env);
      // Stepped vertical pixel streak chevrons sliding through the shaft
      const dirSign = isIn ? 1 : -1;
      for (let s = 0; s < 7; s++) {
        const laneFrac = ((s * 0.37) % 1) * 2 - 1;
        const sx = Math.round(bx + laneFrac * (baseHalfW - 2));
        const streakLen = 14 + (s % 3) * 10;
        const syOff = (((timeSec * 320 * dirSign) + s * 53) % beamH + beamH) % beamH;
        const isGoldStreak = s % 2 === 0;
        batch.drawQuad(
          white.pageTexture,
          sx,
          beamTop + Math.round(syOff),
          2,
          Math.min(streakLen, beamH - syOff),
          white.u0,
          white.v0,
          white.u1,
          white.v1,
          isGoldStreak ? gR : 0.84,
          isGoldStreak ? gG : 1.0,
          isGoldStreak ? gB : 1.0,
          0.78 * env,
        );
      }
      // Warm ground radial shock ring & impact halo disc under boots
      const ringR = isIn ? 8 + t * 38 : 34 * (1 - t) + 5;
      batch.drawArcRibbon(white.pageTexture, wu, wv, bx, by, 0, baseHalfW * 1.15, 0, Math.PI * 2, 24, gR, gG, gB, 0.44 * env);
      batch.drawArcRibbon(white.pageTexture, wu, wv, bx, by, Math.max(1, ringR - 2.6), ringR, 0, Math.PI * 2, 28, cR, cG, cB, 0.82 * env);
      batch.drawArcRibbon(white.pageTexture, wu, wv, bx, by, Math.max(1, ringR * 0.68 - 1.6), ringR * 0.68, 0, Math.PI * 2, 24, gR, gG, gB, 0.72 * env);
      batch.setBlend('normal');
    }

    // 4C-ter. Unmissable Shimmering Vertical Emerald Exit Hatch Beacon Pillar(s)
    if (state.screenMode === 'combat') {
      const beaconHatches: Array<{ x: number; y: number; isEndRun: boolean; primary: boolean }> = [];
      if (state.map.hubReturnX !== undefined && state.map.hubReturnY !== undefined) {
        beaconHatches.push({
          x: state.map.hubReturnX,
          y: state.map.hubReturnY,
          isEndRun: false,
          primary: false,
        });
      }
      if (state.map.exitUnlocked) {
        beaconHatches.push({
          x: state.map.exitX,
          y: state.map.exitY,
          isEndRun: state.map.exitKind === 'end_run',
          primary: true,
        });
      }
      if (beaconHatches.length > 0) {
        const clearRatio = Math.max(0, Math.min(1, (state.areaClearBeatTicks ?? 0) / 33));
        batch.setBlend('additive');
        for (let b = 0; b < beaconHatches.length; b++) {
          const bh = beaconHatches[b];
          const hx = Math.round(bh.x);
          const hy = Math.round(bh.y + 1);
          const pulse = 0.84 + 0.16 * Math.sin(timeSec * 4.8 + b * 1.7);
          const strength = (bh.primary ? 0.92 : 0.48) * pulse * (1 + clearRatio * 0.28);
          const pillarH = Math.max(150, hy - Math.round(viewTop - 16));
          const baseHalfW = Math.round((bh.primary ? 13 : 9) + clearRatio * 4 + Math.sin(timeSec * 3.4) * 1.0);
          const cR = bh.isEndRun ? 1.0 : 0.12;
          const cG = bh.isEndRun ? 0.86 : 0.98;
          const cB = bh.isEndRun ? 0.3 : 0.56;

          // Vertically stepped additive taper bands so the light column fades gracefully skyward
          const bands = 6;
          const segH = Math.ceil(pillarH / bands);
          for (let seg = 0; seg < bands; seg++) {
            const frac = seg / bands; // 0 = base at hatch rim, 1 = top of screen
            const fade = Math.max(0.14, 1 - frac * 0.72);
            const segBottom = hy - seg * segH;
            const segTop = Math.max(hy - pillarH, segBottom - segH);
            const h = segBottom - segTop;
            if (h <= 0) continue;
            const outerHW = Math.max(4, Math.round(baseHalfW * (1 - frac * 0.24)));
            const midHW = Math.max(2, Math.round(outerHW * 0.56));
            const coreHW = Math.max(1, Math.round(outerHW * 0.22));
            batch.drawQuad(
              white.pageTexture, hx - outerHW, segTop, outerHW * 2, h,
              white.u0, white.v0, white.u1, white.v1,
              cR, cG, cB, 0.2 * fade * strength,
            );
            batch.drawQuad(
              white.pageTexture, hx - midHW, segTop, midHW * 2, h,
              white.u0, white.v0, white.u1, white.v1,
              cR * 0.55 + 0.45, 1.0, cB * 0.55 + 0.45, 0.32 * fade * strength,
            );
            batch.drawQuad(
              white.pageTexture, hx - coreHW, segTop, coreHW * 2, h,
              white.u0, white.v0, white.u1, white.v1,
              bh.isEndRun ? 1.0 : 0.72, 1.0, bh.isEndRun ? 0.82 : 0.88, 0.42 * fade * strength,
            );
          }

          // Twin thin shimmering vertical rail hairlines framing the column edges
          const railHW = Math.max(5, baseHalfW - 2);
          const railFlicker = 0.72 + 0.28 * Math.sin(timeSec * 11 + b);
          batch.drawQuad(
            white.pageTexture, hx - railHW, hy - pillarH, 1, pillarH,
            white.u0, white.v0, white.u1, white.v1,
            cR * 0.4 + 0.6, 1.0, cB * 0.4 + 0.6, 0.34 * railFlicker * strength,
          );
          batch.drawQuad(
            white.pageTexture, hx + railHW - 1, hy - pillarH, 1, pillarH,
            white.u0, white.v0, white.u1, white.v1,
            cR * 0.4 + 0.6, 1.0, cB * 0.4 + 0.6, 0.34 * railFlicker * strength,
          );

          // 5 ascending pixel light motes drifting cleanly inside the emerald beacon shaft
          for (let m = 0; m < 5; m++) {
            const prog = (timeSec * (0.48 + (m % 3) * 0.14) + m * 0.21 + b * 0.33) % 1;
            const lane = Math.sin(m * 2.3 + timeSec * 1.8) * (railHW - 3);
            const mx = Math.round(hx + lane);
            const my = Math.round(hy - 8 - prog * Math.min(220, pillarH - 12));
            const moteH = m % 2 === 0 ? 7 : 4;
            const moteA = Math.sin(prog * Math.PI) * 0.86 * strength;
            batch.drawQuad(
              white.pageTexture, mx, my - moteH, 2, moteH,
              white.u0, white.v0, white.u1, white.v1,
              bh.isEndRun ? 1.0 : 0.78, 1.0, bh.isEndRun ? 0.78 : 0.92, moteA,
            );
          }

          // Bright hot-mint socket bloom right where the pillar erupts from the open hatch
          batch.drawArcRibbon(
            white.pageTexture, wu, wv, hx, hy, 0, baseHalfW * 1.12, 0, Math.PI * 2, 24,
            cR, cG, cB, Math.min(0.9, 0.46 * strength),
          );
        }
        batch.setBlend('normal');
      }
    }

    // 4D. Projectiles + Archetype-Specific Signifier VFX
    for (let i = 0; i < state.projectiles.length; i++) {
      const pr = state.projectiles[i];
      if (pr.isMelee || pr.projKind === 'beam_marker') continue;
      const px = this.interpCoord(pr.prevX, pr.x, alpha, pixelSnap);
      const py = this.interpCoord(pr.prevY, pr.y, alpha, pixelSnap);
      const drawY = pr.projKind === 'lobbed' ? py - (pr.z ?? 0) : py;
      const ang = Math.atan2(pr.vy, pr.vx);
      const col = parseHexRgb(pr.color, [1, 0.9, 0.4]);

      if (pr.projKind === 'flame_plume') {
        // Expanding glowing flame / acid / cryo / microwave billow
        const t = Math.max(0.15, pr.lifeTicks / Math.max(1, pr.maxLifeTicks));
        const rOuter = Math.max(4, pr.radius);
        batch.setBlend('additive');
        batch.drawArcRibbon(white.pageTexture, wu, wv, px, drawY, 0, rOuter, 0, Math.PI * 2, 12, col[0], col[1], col[2], 0.36 * t);
        batch.drawArcRibbon(white.pageTexture, wu, wv, px, drawY, 0, rOuter * 0.58, 0, Math.PI * 2, 10, Math.min(1, col[0] + 0.3), Math.min(1, col[1] + 0.35), Math.min(1, col[2] + 0.2), 0.62 * t);
        batch.setBlend('normal');
        continue;
      }

      if (pr.projKind === 'mine') {
        // Armed deployable floor trap (blinking indicator, spider legs, laser tripwire!)
        const armed = (pr.mineArmTicks ?? 0) <= 0;
        const blink = armed ? 0.45 + 0.55 * Math.sin(timeSec * 18 + pr.id) : 0.35;
        // Dark metallic chassis rim & body
        batch.drawArcRibbon(white.pageTexture, wu, wv, px, py, 0, 6.2, 0, Math.PI * 2, 12, 0.1, 0.12, 0.16, 0.95);
        batch.drawArcRibbon(white.pageTexture, wu, wv, px, py, 3.6, 5.4, 0, Math.PI * 2, 12, 0.46, 0.5, 0.56, 0.95);
        if (pr.mineSubKind === 'spider') {
          // 4 animated skittering mechanical legs
          for (let leg = 0; leg < 4; leg++) {
            const la = (pr.spinAngle ?? 0) + leg * (Math.PI * 0.5) + Math.sin(timeSec * 24 + leg * 1.5) * 0.24;
            batch.drawLine(white.pageTexture, wu, wv, px, py, px + Math.cos(la) * 8.5, py + Math.sin(la) * 8.5, 1.4, 0.72, 0.76, 0.82, 0.95);
          }
        }
        if (armed && pr.mineSubKind === 'laser') {
          // Lethal rotating laser tripwire beam
          const tripEnd = this.raycastLaser(state, px, py, pr.spinAngle ?? 0, 74);
          batch.setBlend('additive');
          batch.drawLine(white.pageTexture, wu, wv, px, py, tripEnd.x, tripEnd.y, 3.2, 1.0, 0.14, 0.28, 0.38);
          batch.drawLine(white.pageTexture, wu, wv, px, py, tripEnd.x, tripEnd.y, 1.2, 1.0, 0.85, 0.88, 0.94);
          batch.setBlend('normal');
        }
        if (!armed) {
          const armProg = 1 - (pr.mineArmTicks ?? 0) / 22;
          batch.drawArcRibbon(white.pageTexture, wu, wv, px, py, 6.5, 8.0, 0, Math.PI * 2 * Math.max(0.08, armProg), 14, 1.0, 0.82, 0.22, 0.85);
        } else {
          // Subtle proximity sensor ring + blinking bright armed core LED
          batch.setBlend('additive');
          batch.drawArcRibbon(white.pageTexture, wu, wv, px, py, 14, 15.2, 0, Math.PI * 2, 16, col[0], col[1], col[2], 0.24 * blink);
          batch.drawQuad(white.pageTexture, Math.round(px) - 2, Math.round(py) - 2, 4, 4, white.u0, white.v0, white.u1, white.v1, col[0], col[1], col[2], blink);
          batch.drawQuad(white.pageTexture, Math.round(px) - 1, Math.round(py) - 1, 2, 2, white.u0, white.v0, white.u1, white.v1, 1, 1, 1, blink);
          batch.setBlend('normal');
        }
        continue;
      }

      if (pr.projKind === 'sawblade') {
        // Spinning serrated steel sawblade disc with glints
        const spin = pr.spinAngle ?? timeSec * 16;
        const rDisc = Math.max(5.5, pr.radius * 0.95);
        batch.drawArcRibbon(white.pageTexture, wu, wv, px, py, 0, rDisc + 1.2, 0, Math.PI * 2, 12, 0.08, 0.1, 0.14, 0.9);
        batch.drawArcRibbon(white.pageTexture, wu, wv, px, py, 1.8, rDisc, 0, Math.PI * 2, 12, 0.82, 0.88, 0.94, 0.98);
        for (let tIdx = 0; tIdx < 8; tIdx++) {
          const ta = spin + (Math.PI * 2 * tIdx) / 8;
          batch.drawLine(
            white.pageTexture, wu, wv,
            px + Math.cos(ta) * (rDisc - 1), py + Math.sin(ta) * (rDisc - 1),
            px + Math.cos(ta + 0.22) * (rDisc + 3.2), py + Math.sin(ta + 0.22) * (rDisc + 3.2),
            1.6, 0.98, 0.98, 1.0, 0.95,
          );
        }
        batch.drawQuad(white.pageTexture, Math.round(px) - 1, Math.round(py) - 1, 2, 2, white.u0, white.v0, white.u1, white.v1, 1.0, 0.35, 0.22, 1.0);
        continue;
      }

      if (pr.projKind === 'pulverizer') {
        // Wide expanding concussive shockwave crescent
        const t = Math.max(0.15, pr.lifeTicks / Math.max(1, pr.maxLifeTicks));
        batch.setBlend('additive');
        batch.drawArcRibbon(white.pageTexture, wu, wv, px, py, Math.max(2, pr.radius - 5.5), pr.radius, ang - 0.95, ang + 0.95, 14, col[0], col[1], col[2], 0.72 * t, true);
        batch.drawArcRibbon(white.pageTexture, wu, wv, px, py, Math.max(1, pr.radius - 2.2), pr.radius + 0.8, ang - 0.85, ang + 0.85, 12, 1, 1, 1, 0.85 * t, true);
        batch.setBlend('normal');
        continue;
      }

      if (pr.projKind === 'orbit') {
        // Orbiting shot satellite with swirling luminous halo
        batch.setBlend('additive');
        batch.drawArcRibbon(white.pageTexture, wu, wv, px, py, 0, pr.radius + 1.5, 0, Math.PI * 2, 10, col[0], col[1], col[2], 0.55);
        batch.drawQuad(white.pageTexture, Math.round(px) - 2, Math.round(py) - 2, 4, 4, white.u0, white.v0, white.u1, white.v1, 1, 1, 1, 0.96);
        batch.setBlend('normal');
        continue;
      }

      if (pr.projKind === 'rat') {
        // Seeking mechanical/wasteland rat critter silhouette + glowing eyes
        const fx = Math.cos(ang);
        const fy = Math.sin(ang);
        batch.drawLine(white.pageTexture, wu, wv, px - fx * 7, py - fy * 7, px - fx * 2, py - fy * 2, 1.2, 0.82, 0.48, 0.56, 0.92);
        batch.drawArcRibbon(white.pageTexture, wu, wv, px, py, 0, 4.5, 0, Math.PI * 2, 10, 0.54, 0.44, 0.36, 0.98);
        batch.drawQuad(white.pageTexture, Math.round(px + fx * 3) - 1, Math.round(py + fy * 3) - 1, 2, 2, white.u0, white.v0, white.u1, white.v1, 1.0, 0.88, 0.22, 1.0);
        continue;
      }

      // Velocity streak trail behind fast projectiles (extra long bright rail streak for rail/sniper/charged bow)
      const isRail = pr.projKind === 'rail';
      const trailLen = isRail ? Math.min(48, Math.max(24, pr.speed * 1.9)) : Math.min(18, pr.speed * 1.4);
      const trailX = px - Math.cos(ang) * trailLen;
      const trailY = drawY - Math.sin(ang) * trailLen;
      if (isRail) {
        batch.setBlend('additive');
        batch.drawLine(white.pageTexture, wu, wv, trailX, trailY, px, drawY, Math.max(3.0, pr.radius * 1.15), col[0], col[1], col[2], 0.62);
        batch.drawLine(white.pageTexture, wu, wv, trailX, trailY, px, drawY, 1.4, 1, 1, 1, 0.92);
        batch.setBlend('normal');
      } else {
        batch.drawLine(
          white.pageTexture, wu, wv,
          trailX, trailY, px, drawY,
          Math.max(1.5, pr.radius * 0.65),
          pr.goldDropBonus ? 1.0 : col[0],
          pr.goldDropBonus ? 0.84 : col[1],
          pr.goldDropBonus ? 0.16 : col[2],
          pr.goldDropBonus ? 0.82 : 0.55
        );
      }

      if (pr.projKind === 'rocket') {
        // Accelerating rocket exhaust flame flare
        batch.setBlend('additive');
        batch.drawLine(white.pageTexture, wu, wv, px - Math.cos(ang) * 11, drawY - Math.sin(ang) * 11, px, drawY, 3.2, 1.0, 0.58, 0.14, 0.82);
        batch.setBlend('normal');
      } else if (pr.projKind === 'plasma_bfg') {
        batch.setBlend('additive');
        batch.drawArcRibbon(white.pageTexture, wu, wv, px, drawY, 0, pr.radius + 3, 0, Math.PI * 2, 16, 0.12, 0.96, 0.86, 0.52);
        batch.drawArcRibbon(white.pageTexture, wu, wv, px, drawY, 0, pr.radius * 0.6, 0, Math.PI * 2, 12, 0.92, 1.0, 1.0, 0.92);
        batch.setBlend('normal');
      } else if (pr.projKind === 'entangler') {
        batch.setBlend('additive');
        batch.drawArcRibbon(white.pageTexture, wu, wv, px, drawY, pr.radius - 1.5, pr.radius + 1.5, 0, Math.PI * 2, 12, 0.88, 0.66, 1.0, 0.88);
        batch.setBlend('normal');
      }

      const spKey = pr.spriteKey || (pr.owner === 'enemy' ? 'proj_enemy' : pr.owner === 'frost' ? 'proj_frost' : 'proj_bullet');
      const sp = this.packManager.resolveSprite(spKey, 0);
      if (pr.owner === 'enemy' || pr.owner === 'frost') {
        // High-contrast 1px dark rim backing behind hostile projectiles so bullet-hell waves snap at 90/120 FPS
        const rimR = Math.max(4, Math.round(pr.radius * pr.scale + 1.5));
        const rCol = pr.owner === 'frost' ? ([0.02, 0.06, 0.16] as const) : ([0.08, 0.01, 0.04] as const);
        batch.drawArcRibbon(
          white.pageTexture, wu, wv,
          px, drawY,
          Math.max(1.5, rimR - 1.8),
          rimR + 0.8,
          0, Math.PI * 2, 12,
          rCol[0], rCol[1], rCol[2], 0.90,
        );
      }
      const drawRot =
        pr.projKind === 'boomerang' || pr.projKind === 'lobbed'
          ? (pr.spinAngle ?? ang)
          : ang;
      batch.drawSprite(
        sp.pageTexture,
        px, drawY, sp.width, sp.height,
        sp.originX, sp.originY,
        pr.scale, pr.scale,
        drawRot,
        sp.u0, sp.v0, sp.u1, sp.v1,
        col[0] * 0.4 + 0.6, col[1] * 0.4 + 0.6, col[2] * 0.4 + 0.6,
        pr.ethereal ? 0.68 : 1.0,
        0,
        pr.goldDropBonus ? FX_MODE_GOLDEN : FX_MODE_NORMAL
      );
      if (pr.goldDropBonus && pr.owner === 'player') {
        batch.drawQuad(white.pageTexture, Math.round(px) - 1, Math.round(drawY) - 2, 2, 2, white.u0, white.v0, white.u1, white.v1, 1.0, 0.98, 0.64, 0.95);
      }
      if (pr.owner === 'enemy' || pr.owner === 'frost') {
        const coreSize = pr.radius * pr.scale >= 5.2 ? 3 : 2;
        const halfCore = coreSize >> 1;
        batch.drawQuad(
          white.pageTexture,
          Math.round(px) - halfCore,
          Math.round(drawY) - halfCore,
          coreSize,
          coreSize,
          white.u0,
          white.v0,
          white.u1,
          white.v1,
          1,
          0.99,
          0.97,
          0.98,
        );
      }
    }

    // 4D-bis. Player Hitscan / Reflecting Beams, Chain-Lightning Arcs & Teleporter Warp Flashes
    if (state.weaponBeams && state.weaponBeams.length > 0) {
      this.drawWeaponBeams(batch, white.pageTexture, wu, wv, state, timeSec);
    }
    if (state.weaponLightningArcs && state.weaponLightningArcs.length > 0) {
      this.drawWeaponLightningArcs(batch, white.pageTexture, wu, wv, state, timeSec);
    }
    if (state.weaponWarpFlashes && state.weaponWarpFlashes.length > 0) {
      this.drawWeaponWarpFlashes(batch, white.pageTexture, wu, wv, state);
    }

    // 4D-ter. Boss Crystalline Ice Pillars, Sweeping Energy/Frost/Volcanic Beams & Hel Boomerang Scythes
    if (state.bossHazards?.pillars && state.bossHazards.pillars.length > 0) {
      this.drawBossIcePillars(batch, white.pageTexture, wu, wv, state, timeSec);
    }
    if (state.bossHazards && state.bossHazards.beams.length > 0) {
      this.drawBossSweepingBeams(batch, white.pageTexture, wu, wv, state, timeSec);
    }
    if (state.bossHazards?.scythes && state.bossHazards.scythes.length > 0) {
      this.drawBossScythes(batch, white.pageTexture, wu, wv, state, alpha, pixelSnap, timeSec);
    }

    // 4E. Directional Melee Slash Arc Ribbons (Cleave crescents, Narrow Thrust streaks, Grind sparks)
    for (let i = 0; i < this.slashArcs.length; i++) {
      const sl = this.slashArcs[i];
      if (!sl.active) continue;
      const t = sl.life / sl.maxLife;
      if (sl.style === 'thrust') {
        // Piercing spear / dagger / lance narrow thrust streak!
        const ex = sl.x + Math.cos(sl.angle) * sl.radius;
        const ey = sl.y + Math.sin(sl.angle) * sl.radius;
        const sx = sl.x - Math.cos(sl.angle) * 6;
        const sy = sl.y - Math.sin(sl.angle) * 6;
        batch.setBlend('normal');
        batch.drawLine(white.pageTexture, wu, wv, sx, sy, ex, ey, 7.2 * t + 2.4, 0.03, 0.05, 0.1, Math.min(0.88, t * 1.1));
        batch.setBlend('additive');
        batch.drawLine(white.pageTexture, wu, wv, sx, sy, ex, ey, 5.2 * t + 1.5, sl.r, sl.g, sl.b, 0.9 * t);
        batch.drawLine(white.pageTexture, wu, wv, sx, sy, ex, ey, 2.0 * t + 0.8, 1, 1, 1, Math.min(1, t * 1.2));
        batch.setBlend('normal');
        continue;
      }
      const half = sl.arc * 0.5;
      const innerR = sl.radius * (0.28 + (1 - t) * 0.34);
      // Dark crisp ink backing sheath so melee arcs cut sharply over bright snow & ochre sand
      batch.setBlend('normal');
      batch.drawArcRibbon(
        white.pageTexture, wu, wv,
        sl.x, sl.y,
        Math.max(4, innerR - 2.2),
        sl.radius + 2.4,
        sl.angle - half * 1.04,
        sl.angle + half * 1.04,
        14,
        0.02, 0.04, 0.09, Math.min(0.86, t * 1.05),
        true
      );
      // Bold opaque saturated sweep body
      batch.drawArcRibbon(
        white.pageTexture, wu, wv,
        sl.x, sl.y,
        innerR,
        sl.radius,
        sl.angle - half,
        sl.angle + half,
        14,
        Math.min(1, sl.r * 0.72 + 0.12),
        Math.min(1, sl.g * 0.88 + 0.12),
        1.0,
        Math.min(0.95, t * 1.1),
        true
      );
      // Additive outer steel-cyan flash bloom + razor blazing pure-white blade crest
      batch.setBlend('additive');
      batch.drawArcRibbon(
        white.pageTexture, wu, wv,
        sl.x, sl.y,
        sl.radius * (0.52 + (1 - t) * 0.24),
        sl.radius + 1.5,
        sl.angle - half * 0.94,
        sl.angle + half * 0.94,
        12,
        sl.r, sl.g, sl.b, t * 0.88,
        true
      );
      batch.drawArcRibbon(
        white.pageTexture, wu, wv,
        sl.x, sl.y,
        sl.radius * 0.78,
        sl.radius + 0.8,
        sl.angle - half * 0.9,
        sl.angle + half * 0.9,
        12,
        1, 1, 1, Math.min(1, t * 1.18),
        true
      );
    }
    batch.setBlend('additive');
    for (let i = 0; i < this.pulseRings.length; i++) {
      const pr = this.pulseRings[i];
      if (!pr.active) continue;
      const t = Math.max(0, pr.life / pr.maxLife);
      const prog = 1 - t;
      const radius = pr.startRadius + (pr.endRadius - pr.startRadius) * (1 - (1 - prog) * (1 - prog));
      const inner = Math.max(0.5, radius - pr.thickness * (0.45 + 0.55 * t));
      batch.drawArcRibbon(
        white.pageTexture, wu, wv,
        pr.x, pr.y,
        inner, radius,
        0, Math.PI * 2, 20,
        pr.r, pr.g, pr.b, t * 0.92,
      );
    }
    batch.setBlend('normal');

    // 4F. Particles & Sprite-Split Overkill Gibs & Animated Explosions
    for (let i = 0; i < this.particles.length; i++) {
      const p = this.particles[i];
      if (!p.active) continue;
      if (!this.bloodEnabled && (p.kind === 'blood' || p.kind === 'gib')) continue;
      const t = Math.max(0, p.life / p.maxLife);
      const drawY = p.y - p.z;
      if (p.kind === 'gib') {
        const gib = this.packManager.resolveSprite('fx_gib_chunk', p.variant);
        batch.drawSprite(
          gib.pageTexture, p.x, drawY, gib.width, gib.height,
          gib.originX, gib.originY, p.size, p.size, p.rotation,
          gib.u0, gib.v0, gib.u1, gib.v1,
          p.r, p.g, p.b, Math.min(1, t * 2), 0, FX_MODE_GIB_GLOW
        );
      } else if (p.kind === 'casing') {
        const cas = this.packManager.resolveSprite('fx_casing', 0);
        const glint = Math.abs(Math.sin(p.rotation * 2.2)) > 0.72;
        batch.drawSprite(
          cas.pageTexture, p.x, drawY, cas.width, cas.height,
          cas.originX, cas.originY, 1, 1, p.rotation,
          cas.u0, cas.v0, cas.u1, cas.v1, 1, 1, 1, 1, glint ? 0.48 : 0
        );
        if (glint) {
          batch.drawQuad(
            white.pageTexture, Math.round(p.x), Math.round(drawY) - 1, 1, 1,
            white.u0, white.v0, white.u1, white.v1,
            1.0, 0.99, 0.82, 0.95
          );
        }
      } else if (p.kind === 'spark') {
        const spd = Math.hypot(p.vx, p.vy);
        const sparkAlpha = p.a * Math.min(1, t * 1.8);
        if (spd > 32) {
          const streakLen = Math.min(7.5, Math.max(2.5, spd * 0.044 * (0.45 + 0.55 * t)));
          const invSpd = 1 / spd;
          const tailX = p.x - p.vx * invSpd * streakLen;
          const tailY = drawY - p.vy * invSpd * streakLen;
          batch.drawLine(
            white.pageTexture, wu, wv,
            tailX, tailY, p.x, drawY,
            Math.max(1.0, p.size * 0.62),
            p.r, p.g, p.b, sparkAlpha
          );
          batch.drawQuad(
            white.pageTexture, Math.round(p.x), Math.round(drawY), 1, 1,
            white.u0, white.v0, white.u1, white.v1,
            1.0, 0.99, 0.92, sparkAlpha
          );
        } else {
          const s = Math.max(1, p.size * Math.min(1, t * 1.6));
          batch.drawQuad(
            white.pageTexture, p.x - s * 0.5, drawY - s * 0.5, s, s,
            white.u0, white.v0, white.u1, white.v1,
            p.r, p.g, p.b, sparkAlpha
          );
        }
      } else {
        const s = p.size * (p.kind === 'smoke' ? 1.8 - t : Math.min(1, t * 1.6));
        batch.drawQuad(
          white.pageTexture, p.x - s * 0.5, drawY - s * 0.5, s, s,
          white.u0, white.v0, white.u1, white.v1,
          p.r, p.g, p.b, p.a * Math.min(1, t * 1.5)
        );
      }
    }

    for (let i = 0; i < this.explosions.length; i++) {
      const ex = this.explosions[i];
      if (!ex.active) continue;
      const progress = 1 - ex.life / ex.maxLife;
      const frame = Math.min(5, Math.floor(progress * 6));
      const sp = this.packManager.resolveSprite('fx_explosion', frame);
      // Clamp scale tightly around 0.85..1.35 so our 72x72 comic blast stays 100% pixel-crisp (ZERO mixels!)
      const scale = Math.max(0.85, Math.min(1.35, (ex.radius * 1.95) / Math.max(32, sp.width)));
      batch.drawSprite(
        sp.pageTexture, ex.x, ex.y, sp.width, sp.height,
        sp.originX, sp.originY, scale, scale, 0,
        sp.u0, sp.v0, sp.u1, sp.v1,
        ex.r * 0.35 + 0.65, ex.g * 0.35 + 0.65, ex.b * 0.35 + 0.65, 1,
      );
    }

    // 4G. Biome Weather Motes (screen-space anchored to current camera view)
    if (biome.weather !== 'none') {
      const wCol =
        biome.weather === 'snow'
          ? ([0.9, 0.96, 1.0, 0.72] as const)
          : biome.weather === 'lava'
            ? ([1.0, 0.55, 0.16, 0.85] as const)
            : biome.weather === 'spores'
              ? ([0.5, 1.0, 0.45, 0.62] as const)
              : biome.weather === 'sand'
                ? ([0.92, 0.78, 0.52, 0.48] as const)
                : biome.weather === 'rain'
                  ? ([0.55, 0.85, 1.0, 0.58] as const)
                  : ([0.72, 0.68, 0.74, 0.5] as const);

      for (let i = 0; i < this.weather.length; i++) {
        const m = this.weather[i];
        const wx = viewLeft + (m.x / LOGICAL_WIDTH) * viewW;
        const wy = viewTop + (m.y / LOGICAL_HEIGHT) * viewH;
        const mw = biome.weather === 'rain' ? 1 : m.size;
        const mh = biome.weather === 'rain' ? 5 : m.size;
        batch.drawQuad(
          white.pageTexture, wx, wy, mw, mh,
          white.u0, white.v0, white.u1, white.v1,
          wCol[0], wCol[1], wCol[2], wCol[3]
        );
      }
    }

    // 4H. Always-Visible Crisp Pixel-Font Hub Station Labels + Proximity Prompts + Floating Damage
    if (state.screenMode === 'hub') {
      const shortHubLabel = (id: string, fallback: string): string => {
        switch (id) {
          case 'loki':
            return 'LOKI';
          case 'jotunn_matic':
            return 'CLONES';
          case 'skill_tree':
            return 'YGGDRASIL';
          case 'bifrost':
            return 'BIFROST';
          case 'modifiers':
            return 'MODIFIERS';
          case 'weapondex':
            return 'ARSENAL';
          case 'enemydex':
            return 'BESTIARY';
          case 'training_dummy':
            return 'DUMMY';
          default:
            return fallback;
        }
      };
      let nearestId: string | null = null;
      let nearestDist = Infinity;
      for (let i = 0; i < state.hubInteractables.length; i++) {
        const item = state.hubInteractables[i];
        const dist = Math.hypot(state.player.x - item.x, state.player.y - item.y);
        if (dist <= item.radius + state.player.radius + 18 && dist < nearestDist) {
          nearestDist = dist;
          nearestId = item.id;
        }
      }
      for (let i = 0; i < state.hubInteractables.length; i++) {
        const item = state.hubInteractables[i];
        const near = item.id === nearestId;
        const baseName = shortHubLabel(item.id, item.label);
        const text = near ? `${this.hubInteractGlyph} ${baseName}` : baseName;
        // Strict integer scale = 1 so every 5x7 bitmap pixel column renders 100% crisp with zero dropped strokes!
        const scale = 1;
        let heightOffset =
          item.id === 'skill_tree'
            ? 74
            : item.id === 'jotunn_matic'
              ? 58
              : item.id === 'bifrost'
                ? 36
                : item.id === 'training_dummy'
                  ? 44
                  : 50;
        if (
          this.packManager.getMode() !== 'custom' &&
          this.packManager.isBuiltinRasterLoaded()
        ) {
          if (item.id === 'bifrost') {
            heightOffset = 30;
          } else {
            const spKey =
              item.id === 'loki'
                ? 'hub_loki'
                : item.id === 'jotunn_matic'
                  ? 'hub_jotunn'
                  : item.id === 'skill_tree'
                    ? 'hub_yggdrasil'
                    : item.id === 'modifiers'
                      ? 'hub_modifiers'
                      : item.id === 'weapondex'
                        ? 'hub_weapondex'
                        : item.id === 'enemydex'
                          ? 'hub_enemydex'
                          : 'hub_dummy';
            const sp = this.packManager.resolveBuiltinSprite(spKey, 0);
            heightOffset = Math.max(38, Math.round(sp.originY + 9));
          }
        }
        const labelY = Math.round(item.y - heightOffset);
        const measured = measurePixelText(text, scale);
        if (near) {
          const pillW = Math.round(measured.width + 8);
          const pillH = Math.round(measured.height + 4);
          const pillX = Math.round(item.x - pillW * 0.5);
          const pillY = labelY - 2;
          // Crisp forged-iron frame around active [E] prompt
          batch.drawQuad(
            white.pageTexture,
            pillX - 1,
            pillY - 1,
            pillW + 2,
            pillH + 2,
            white.u0,
            white.v0,
            white.u1,
            white.v1,
            0.22,
            0.84,
            0.96,
            0.9,
          );
          batch.drawQuad(
            white.pageTexture,
            pillX,
            pillY,
            pillW,
            pillH,
            white.u0,
            white.v0,
            white.u1,
            white.v1,
            0.04,
            0.06,
            0.12,
            0.94,
          );
          this.drawPixelText(batch, text, item.x, labelY, scale, 0.48, 0.99, 1.0, 1.0, true);
        } else {
          // High-contrast etched label with subtle translucent charcoal backing pill & 1px dark contour
          this.drawPixelText(batch, text, item.x, labelY, scale, 0.97, 0.93, 0.80, 0.98, true, 1, true);
        }
      }
    }

    for (let i = 0; i < this.floatingTexts.length; i++) {
      const ft = this.floatingTexts[i];
      if (!ft.active) continue;
      const a = Math.min(1, (ft.life / ft.maxLife) * 2.4);
      const outline = Math.max(1, ft.outlinePx ?? 1);
      const isShortNumber = /^[+-]?\d+!?$/.test(ft.text.trim());
      if (outline >= 2 && ft.text === 'DEFLECT!') {
        // Subtle crisp dark backing badge + electric cyan under-rim keeping DEFLECT! piercing clear of glow core
        const measured = measurePixelText(ft.text, Math.max(1, Math.round(ft.scale)));
        const bx = Math.round(ft.x - measured.width * 0.5) - 3;
        const by = Math.round(ft.y) - 2;
        batch.drawQuad(
          white.pageTexture,
          bx,
          by,
          measured.width + 6,
          measured.height + 4,
          white.u0,
          white.v0,
          white.u1,
          white.v1,
          0.01,
          0.04,
          0.09,
          a * 0.86,
        );
        batch.drawQuad(
          white.pageTexture,
          bx,
          by + measured.height + 3,
          measured.width + 6,
          1,
          white.u0,
          white.v0,
          white.u1,
          white.v1,
          0.32,
          0.98,
          1.0,
          a * 0.95,
        );
      }
      let drawY = ft.y;
      if (state.screenMode === 'combat' && state.activeBossId !== null) {
        if (ft.text === 'ARMOR SHATTERED!') {
          // Keep boss phase-change shatter callout cleanly below the top Boss HP bar
          drawY = Math.max(drawY, viewTop + 56);
        } else if (outline >= 2 && ft.text !== 'DEFLECT!' && ft.scale >= 1.35) {
          drawY = Math.max(drawY, viewTop + 70);
        }
      }
      const usePill = !isShortNumber && ft.text !== 'DEFLECT!';
      this.drawPixelText(batch, ft.text, ft.x, drawY, ft.scale, ft.r, ft.g, ft.b, a, true, outline, usePill);
    }

    // 4I. Crisp Hatch Callout Pills, Bouncing Overhead Target/Exit Chevrons & Off-Screen Edge Radar
    if (state.screenMode === 'combat') {
      // Draw crisp stepped-pixel downward chevron (▼) with hard 1px #000 outline + top specular edge
      const drawDownChevron = (
        cx: number,
        tipY: number,
        rows: number,
        r: number,
        g: number,
        b: number,
        pulse: number,
      ) => {
        const ix = Math.round(cx);
        const iy = Math.round(tipY);
        // Subtle glow halo behind marker
        batch.drawArcRibbon(
          white.pageTexture,
          wu,
          wv,
          ix,
          iy - rows * 0.6,
          0,
          rows + 3.2 + pulse * 1.8,
          0,
          Math.PI * 2,
          16,
          r,
          g,
          b,
          0.26 * (0.65 + 0.35 * pulse),
        );
        // Solid 1px black pixel outer border
        for (let row = 0; row < rows; row++) {
          const half = row;
          const y = iy - row;
          batch.drawQuad(
            white.pageTexture,
            ix - half - 1,
            y - 1,
            half * 2 + 3,
            3,
            white.u0,
            white.v0,
            white.u1,
            white.v1,
            0,
            0,
            0,
            0.96,
          );
        }
        // Vivid inner pixel fill (1, 3, 5, 7, 9... px wide tapering down to sharp tip)
        for (let row = 0; row < rows; row++) {
          const half = row;
          const y = iy - row;
          const isTop = row === rows - 1;
          batch.drawQuad(
            white.pageTexture,
            ix - half,
            y,
            half * 2 + 1,
            1,
            white.u0,
            white.v0,
            white.u1,
            white.v1,
            isTop ? r * 0.3 + 0.7 : r,
            isTop ? g * 0.3 + 0.7 : g,
            isTop ? b * 0.3 + 0.7 : b,
            1.0,
          );
        }
      };

      // Draw bold outlined viewport-edge directional chevron pointing toward off-screen objective
      const drawEdgePointer = (
        ex: number,
        ey: number,
        ang: number,
        r: number,
        g: number,
        b: number,
        size: number,
        phaseSeed: number,
        label: string | null,
      ) => {
        const pulse = 0.5 + 0.5 * Math.sin(timeSec * 7.8 + phaseSeed);
        const nudge = pulse * 2.4;
        const px = ex + Math.cos(ang) * nudge;
        const py = ey + Math.sin(ang) * nudge;
        const haloR = size + 3.5 + ((timeSec * 14 + phaseSeed * 3) % 7);
        const haloA = Math.max(0, 1 - (haloR - (size + 3.5)) / 7) * 0.74;

        // Expanding pulse halo ring + soft backing disc
        batch.drawArcRibbon(white.pageTexture, wu, wv, px, py, haloR - 1.6, haloR, 0, Math.PI * 2, 20, r, g, b, haloA);
        batch.drawArcRibbon(white.pageTexture, wu, wv, px, py, 0, size + 2.2, 0, Math.PI * 2, 16, 0, 0, 0, 0.52);

        const tipX = px + Math.cos(ang) * (size + 1.5);
        const tipY = py + Math.sin(ang) * (size + 1.5);
        const wing1X = px + Math.cos(ang + 2.38) * size;
        const wing1Y = py + Math.sin(ang + 2.38) * size;
        const wing2X = px + Math.cos(ang - 2.38) * size;
        const wing2Y = py + Math.sin(ang - 2.38) * size;
        const tailX = px - Math.cos(ang) * (size * 0.62);
        const tailY = py - Math.sin(ang) * (size * 0.62);

        // Hard #000 outline pass underneath shaft + twin chevron wings
        batch.drawLine(white.pageTexture, wu, wv, tailX, tailY, tipX, tipY, 4.6, 0, 0, 0, 0.98);
        batch.drawLine(white.pageTexture, wu, wv, wing1X, wing1Y, tipX, tipY, 5.2, 0, 0, 0, 0.98);
        batch.drawLine(white.pageTexture, wu, wv, wing2X, wing2Y, tipX, tipY, 5.2, 0, 0, 0, 0.98);

        // Vivid colored chevron body
        const bright = 0.85 + 0.15 * pulse;
        batch.drawLine(white.pageTexture, wu, wv, tailX, tailY, tipX, tipY, 2.2, r * bright, g * bright, b * bright, 1.0);
        batch.drawLine(white.pageTexture, wu, wv, wing1X, wing1Y, tipX, tipY, 3.0, r, g, b, 1.0);
        batch.drawLine(white.pageTexture, wu, wv, wing2X, wing2Y, tipX, tipY, 3.0, r, g, b, 1.0);

        // Crisp hot bright core dot at tip pivot for instant scan contrast
        batch.drawQuad(
          white.pageTexture, px - 1.5, py - 1.5, 3, 3,
          white.u0, white.v0, white.u1, white.v1,
          r * 0.25 + 0.75, g * 0.25 + 0.75, b * 0.25 + 0.75, 0.96,
        );

        if (label) {
          const textW = measurePixelText(label, 1).width;
          const rawLx = px - Math.cos(ang) * (size + textW * 0.5 + 10);
          const rawLy = py - Math.sin(ang) * (size + 13) - 3;
          const lx = Math.max(viewLeft + textW * 0.5 + 10, Math.min(viewLeft + viewW - textW * 0.5 - 10, rawLx));
          const ly = Math.max(viewTop + 14, Math.min(viewTop + viewH - 16, rawLy));
          this.drawPixelText(batch, label, lx, ly, 1, r * 0.35 + 0.65, g, b * 0.45 + 0.55, 1.0, true, 1, true);
        }
      };

      // Pill-backed callout badges for open hatches drawn crisp over the additive vertical beacon pillar
      const pillHatches: Array<{ x: number; y: number; isEndRun: boolean; label: string }> = [];
      if (state.map.hubReturnX !== undefined && state.map.hubReturnY !== undefined) {
        pillHatches.push({
          x: state.map.hubReturnX,
          y: state.map.hubReturnY,
          isEndRun: false,
          label: getHubReturnHatchPromptText(state, this.hubInteractGlyph) ?? 'RETURN TO HUB',
        });
      }
      if (state.map.exitUnlocked) {
        const isEndRun = state.map.exitKind === 'end_run';
        pillHatches.push({
          x: state.map.exitX,
          y: state.map.exitY,
          isEndRun,
          label: getExitHatchPromptText(state, this.hubInteractGlyph) ?? (isEndRun ? 'END RUN' : 'EXIT'),
        });
      }
      const tagBob = Math.round(Math.sin(timeSec * 4.2) * 1.4);
      for (const ph of pillHatches) {
        const nearHatch = Math.hypot(state.player.x - ph.x, state.player.y - ph.y) <= EXIT_PROMPT_RADIUS;
        const hatchOnScreen =
          ph.x >= viewLeft - 8 &&
          ph.x <= viewLeft + viewW + 8 &&
          ph.y >= viewTop - 8 &&
          ph.y <= viewTop + viewH + 8;
        const textW = measurePixelText(ph.label, 1).width;
        const labelX = hatchOnScreen
          ? Math.round(
              Math.max(
                viewLeft + textW * 0.5 + 8,
                Math.min(viewLeft + viewW - textW * 0.5 - 8, ph.x),
              ),
            )
          : Math.round(ph.x);
        this.drawPixelText(
          batch,
          ph.label,
          labelX,
          Math.round(ph.y) - 30 + tagBob,
          1,
          ph.isEndRun || nearHatch ? 1.0 : 0.48,
          ph.isEndRun ? 0.94 : nearHatch ? 0.98 : 1.0,
          ph.isEndRun ? 0.44 : nearHatch ? 0.68 : 0.78,
          1.0,
          true,
          1,
          true,
        );
      }

      // Render unified tactical radar pings (unlocked exit + final <=4 foes / training targets / quiet stragglers)
      const pings = computeTacticalTargetPings(state, viewLeft, viewTop, viewW, viewH, 20);
      for (let i = 0; i < pings.length; i++) {
        const ping = pings[i];
        const phase = ping.id * 1.15;
        const pulse = 0.5 + 0.5 * Math.sin(timeSec * 8.2 + phase);
        const bob = Math.round(Math.sin(timeSec * 8.2 + phase) * 2.4);
        if (ping.kind === 'exit' || ping.kind === 'hub_return') {
          const er = ping.isEndRun ? 1.0 : 0.14;
          const eg = ping.isEndRun ? 0.88 : 0.96;
          const eb = ping.isEndRun ? 0.36 : 0.54;
          if (ping.onScreen) {
            drawDownChevron(ping.screenX, ping.screenY + tagBob + bob, 6, er, eg, eb, pulse);
          } else {
            drawEdgePointer(ping.screenX, ping.screenY, ping.angle, er, eg, eb, 7.2, 0, ping.label);
          }
        } else {
          // Unmistakable crimson target ping (overhead bouncing ▼ on-screen, outlined halo chevron off-screen)
          if (ping.onScreen) {
            drawDownChevron(ping.screenX, ping.screenY + bob, 5, 1.0, 0.16, 0.26, pulse);
          } else {
            drawEdgePointer(ping.screenX, ping.screenY, ping.angle, 1.0, 0.16, 0.28, 6.4, phase, null);
          }
        }
      }
    }

    batch.flush();
  }

  private drawWallCapRow(
    batch: SpriteBatch,
    map: TileMapState,
    ty: number,
    minTx: number,
    maxTx: number,
    biomeId: string,
    artFamily: BiomeArtFamily,
    isCustomMode: boolean,
    subFloorTint: readonly [number, number, number],
  ): void {
    const ts = map.tileSize || TILE_SIZE;
    const wallDepth = 12;
    const wy = ty * ts;
    const rowOffset = ty * map.width;
    const wallBiomeKey = isCustomMode ? `tile_wall_${biomeId}` : `tile_wall_auto_${artFamily}`;
    const wallBrokenBiomeKey = `tile_wall_broken_${biomeId}`;
    const bedrockBiomeKey = `tile_bedrock_${artFamily}`;
    const white = this.packManager.getWhitePixel();
    const isSolidWall = (tx: number, y: number): boolean => {
      if (tx < 0 || y < 0 || tx >= map.width || y >= map.height) return true;
      const tk = map.tiles[y * map.width + tx] as TileKind;
      return (
        tk === TileKind.WallDestructible ||
        tk === TileKind.WallBedrock ||
        tk === TileKind.CrackedSecretWall
      );
    };

    for (let tx = minTx; tx <= maxTx; tx++) {
      const idx = rowOffset + tx;
      const kind = map.tiles[idx] as TileKind;
      if (
        kind !== TileKind.WallDestructible &&
        kind !== TileKind.WallBedrock &&
        kind !== TileKind.CrackedSecretWall
      ) {
        continue;
      }
      const wx = tx * ts;
      const tileHash = ((tx * 73856093) ^ (ty * 19349663)) >>> 0;
      const nWall = isSolidWall(tx, ty - 1);
      const eWall = isSolidWall(tx + 1, ty);
      const sWall = isSolidWall(tx, ty + 1);
      const wWall = isSolidWall(tx - 1, ty);
      const autoMask = (nWall ? 1 : 0) | (eWall ? 2 : 0) | (sWall ? 4 : 0) | (wWall ? 8 : 0);

      if (!isCustomMode) {
        const useBedrockFill = kind === TileKind.WallBedrock && autoMask === 15;
        const topSp = useBedrockFill
          ? this.packManager.resolveBuiltinSprite(bedrockBiomeKey, 0)
          : this.packManager.resolveBuiltinSprite(wallBiomeKey, autoMask);
        const bScale = kind === TileKind.WallBedrock && !useBedrockFill ? 0.88 : 1.0;
        batch.drawQuad(
          topSp.pageTexture,
          wx,
          wy - wallDepth,
          ts,
          ts,
          topSp.u0,
          topSp.v0,
          topSp.u1,
          topSp.v1,
          subFloorTint[0] * bScale,
          subFloorTint[1] * bScale,
          subFloorTint[2] * bScale,
          1,
        );
        if (!sWall) {
          // Crisp 1px top-edge rim lip separating roof overhang from darker south cliff face
          batch.drawQuad(
            white.pageTexture,
            wx,
            wy - wallDepth + ts - 2,
            ts,
            1,
            white.u0,
            white.v0,
            white.u1,
            white.v1,
            1.0,
            0.94,
            0.86,
            0.22,
          );
        }
      } else {
        const topProbe = this.packManager.resolveSpriteWithFallback(wallBiomeKey, 'tile_wall', 0);
        let wallFrameIdx = 0;
        if (topProbe.sourcePack === 'custom' && topProbe.frameCount > 1) {
          if (biomeId === 'darkcity') {
            const texturedDarkcity = [0, 2, 6, 7];
            wallFrameIdx = texturedDarkcity[tileHash % texturedDarkcity.length] % topProbe.frameCount;
          } else {
            wallFrameIdx = 1 + (tileHash % Math.min(6, topProbe.frameCount - 1));
          }
        }
        const topSp =
          topProbe.sourcePack === 'custom' && topProbe.frameCount > 1
            ? this.packManager.resolveSpriteWithFallback(wallBiomeKey, 'tile_wall', wallFrameIdx)
            : topProbe;
        const topR = kind === TileKind.WallBedrock ? 0.92 : 1.08;
        const topG = kind === TileKind.WallBedrock ? 0.95 : 1.08;
        const topB = kind === TileKind.WallBedrock ? 1.02 : 1.12;
        batch.drawQuad(
          topSp.pageTexture,
          wx,
          wy - wallDepth,
          ts,
          ts,
          topSp.u0,
          topSp.v0,
          topSp.u1,
          topSp.v1,
          topR,
          topG,
          topB,
          1,
        );
        if (!sWall) {
          batch.drawQuad(
            white.pageTexture,
            wx,
            wy - wallDepth + ts - 1,
            ts,
            1,
            white.u0,
            white.v0,
            white.u1,
            white.v1,
            0.72,
            0.78,
            0.90,
            0.28,
          );
        }
      }

      // Progressive crack overlays at <66% and <33% HP + subtle glowing golden fissure seam on CrackedSecretWall
      if (kind === TileKind.CrackedSecretWall) {
        const crackSp = this.packManager.resolveSpriteWithFallback(
          wallBrokenBiomeKey,
          'tile_wall_broken',
          0,
        );
        batch.drawQuad(
          crackSp.pageTexture,
          wx,
          wy - wallDepth,
          ts,
          ts,
          crackSp.u0,
          crackSp.v0,
          crackSp.u1,
          crackSp.v1,
          1.25,
          1.05,
          0.55,
          0.95,
        );
        // Subtle pulsing golden fissure seam signaling destructible secret alcove
        batch.drawQuad(
          white.pageTexture,
          wx + 5,
          wy - wallDepth + 4,
          6,
          2,
          white.u0,
          white.v0,
          white.u1,
          white.v1,
          1.0,
          0.84,
          0.32,
          0.62,
        );
        batch.drawQuad(
          white.pageTexture,
          wx + 7,
          wy - wallDepth + 6,
          2,
          7,
          white.u0,
          white.v0,
          white.u1,
          white.v1,
          1.0,
          0.84,
          0.32,
          0.55,
        );
      } else if (kind === TileKind.WallDestructible) {
        const maxHp = map.tileMaxHp[idx];
        const hp = map.tileHp[idx];
        if (maxHp > 0 && hp < maxHp) {
          const ratio = hp / maxHp;
          if (ratio < 0.66) {
            const crackProbe = this.packManager.resolveSpriteWithFallback(
              wallBrokenBiomeKey,
              'tile_wall_broken',
              0,
            );
            const crackFrame =
              crackProbe.sourcePack === 'custom'
                ? ratio < 0.33
                  ? Math.min(3, Math.max(0, crackProbe.frameCount - 1))
                  : Math.min(1, Math.max(0, crackProbe.frameCount - 1))
                : ratio < 0.33
                  ? 1
                  : 0;
            const crackSp = this.packManager.resolveSpriteWithFallback(
              wallBrokenBiomeKey,
              'tile_wall_broken',
              crackFrame,
            );
            batch.drawQuad(
              crackSp.pageTexture,
              wx,
              wy - wallDepth,
              ts,
              ts,
              crackSp.u0,
              crackSp.v0,
              crackSp.u1,
              crackSp.v1,
              1.02,
              1.02,
              1.02,
              1,
            );
          }
        }
      }
    }
  }

  private drawCrateRow(
    batch: SpriteBatch,
    map: TileMapState,
    ty: number,
    minTx: number,
    maxTx: number,
    artFamily: BiomeArtFamily,
    isCustomMode: boolean,
    isHub: boolean,
  ): void {
    const ts = map.tileSize || TILE_SIZE;
    const wy = ty * ts;
    const rowOffset = ty * map.width;
    for (let tx = minTx; tx <= maxTx; tx++) {
      const tk = map.tiles[rowOffset + tx] as TileKind;
      if (tk !== TileKind.CoverCrate && tk !== TileKind.EmpBarrel) continue;
      const wx = tx * ts;
      const tileHash = ((tx * 73856093) ^ (ty * 19349663)) >>> 0;
      const mod = tileHash % 5;
      const isEmp = tk === TileKind.EmpBarrel;
      const isBarrel = !isEmp && isExplosiveBarrelCoord(tx, ty);
      let crate: ResolvedSprite;
      if (isCustomMode) {
        crate = this.packManager.resolveSprite('tile_crate', isBarrel || isEmp ? 1 : 0);
      } else if (isHub) {
        crate = this.packManager.resolveSpriteWithFallback('tile_crate_metal', 'tile_crate', 0);
      } else if (isBarrel || isEmp) {
        crate = this.packManager.resolveSpriteWithFallback('prop_barrel', 'tile_crate', 1);
      } else if (artFamily === 'darkcity' ? mod !== 1 : mod === 2) {
        crate = this.packManager.resolveSpriteWithFallback('tile_crate_metal', 'tile_crate', 0);
      } else {
        crate = this.packManager.resolveSprite('tile_crate', 0);
      }
      batch.drawSprite(
        crate.pageTexture,
        wx + ts * 0.5,
        wy + ts - 1,
        crate.width,
        crate.height,
        crate.originX,
        crate.originY,
        1,
        1,
        0,
        crate.u0,
        crate.v0,
        crate.u1,
        crate.v1,
        isEmp ? 0.36 : 1,
        isEmp ? 0.94 : 1,
        isEmp ? 1.35 : 1,
        1,
      );
    }
  }

  private drawWeaponGroundHazards(
    batch: SpriteBatch,
    whiteTex: WebGLTexture,
    wu: number,
    wv: number,
    state: SimState,
    timeSec: number,
  ): void {
    const hazards = state.weaponHazards;
    if (!hazards || hazards.length === 0) return;

    for (let i = 0; i < hazards.length; i++) {
      const hz = hazards[i];
      if (hz.roomNodeId !== state.currentNodeId || hz.lifeTicks <= 0) continue;
      const fade = Math.min(1, hz.lifeTicks / 24);
      const col = parseHexRgb(hz.color, [1.0, 0.45, 0.12]);
      const pulse = 0.9 + 0.1 * Math.sin(timeSec * 12 + hz.id * 1.7);
      const r = hz.radius * pulse;

      // Dark charred / caustic rim + saturated floor puddle fill
      batch.setBlend('normal');
      batch.drawArcRibbon(whiteTex, wu, wv, hz.x, hz.y, Math.max(2, r - 1.5), r + 1.5, 0, Math.PI * 2, 18, 0.08, 0.04, 0.04, 0.65 * fade);
      batch.drawArcRibbon(whiteTex, wu, wv, hz.x, hz.y, 0, r, 0, Math.PI * 2, 16, col[0] * 0.72, col[1] * 0.52, col[2] * 0.45, 0.56 * fade);

      // Additive glowing core & animated elemental pixel tongues / bubbles
      batch.setBlend('additive');
      batch.drawArcRibbon(whiteTex, wu, wv, hz.x, hz.y, 0, r * 0.65, 0, Math.PI * 2, 14, col[0], col[1], col[2], 0.52 * fade);
      const tongues = 4;
      for (let t = 0; t < tongues; t++) {
        const ang = (Math.PI * 2 * t) / tongues + timeSec * (hz.kind === 'fire' ? 2.4 : 1.3) + hz.id;
        const dist = r * (0.28 + ((t * 37 + hz.id) % 5) * 0.1);
        const fx = Math.round(hz.x + Math.cos(ang) * dist);
        const fy = Math.round(hz.y + Math.sin(ang) * dist * 0.78);
        if (hz.kind === 'fire') {
          const h = 4 + ((Math.floor(timeSec * 14) + t + hz.id) % 4);
          batch.drawQuad(whiteTex, fx - 1, fy - h, 3, h, wu, wv, wu, wv, 1.0, 0.48, 0.12, 0.85 * fade);
          batch.drawQuad(whiteTex, fx, fy - h + 1, 1, Math.max(2, h - 2), wu, wv, wu, wv, 1.0, 0.94, 0.48, 0.92 * fade);
        } else {
          const bSize = 2 + ((Math.floor(timeSec * 8) + t) % 2);
          batch.drawQuad(whiteTex, fx - 1, fy - 1, bSize, bSize, wu, wv, wu, wv, Math.min(1, col[0] + 0.3), Math.min(1, col[1] + 0.3), Math.min(1, col[2] + 0.3), 0.88 * fade);
        }
      }
    }
    batch.setBlend('normal');
  }

  private drawWeaponBeams(
    batch: SpriteBatch,
    whiteTex: WebGLTexture,
    wu: number,
    wv: number,
    state: SimState,
    timeSec: number,
  ): void {
    const beams = state.weaponBeams;
    if (!beams || beams.length === 0) return;

    for (let i = 0; i < beams.length; i++) {
      const bm = beams[i];
      if (bm.roomNodeId !== state.currentNodeId || bm.lifeTicks <= 0) continue;
      const t = Math.max(0.12, bm.lifeTicks / Math.max(1, bm.maxLifeTicks));
      let col = parseHexRgb(bm.color, [0.16, 0.96, 1.0]);
      if (bm.prismatic) {
        // Shimmering aurora prismatic beam for NORTHERN LIGHTS
        const phase = timeSec * 12 + bm.id * 0.9;
        col = [
          0.45 + 0.45 * Math.sin(phase),
          0.65 + 0.35 * Math.sin(phase + 2.1),
          0.7 + 0.3 * Math.sin(phase + 4.2),
        ];
      }
      const outerW = Math.max(4, bm.width * 2.4 * (0.55 + 0.45 * t));
      const midW = Math.max(2.2, bm.width * 1.25 * (0.55 + 0.45 * t));
      const coreW = Math.max(1.2, bm.width * 0.55);

      for (let s = 0; s < bm.segments.length; s++) {
        const seg = bm.segments[s];
        batch.setBlend('normal');
        batch.drawLine(whiteTex, wu, wv, seg.x0, seg.y0, seg.x1, seg.y1, outerW + 2, 0.02, 0.04, 0.08, 0.58 * t);
        batch.setBlend('additive');
        batch.drawLine(whiteTex, wu, wv, seg.x0, seg.y0, seg.x1, seg.y1, outerW, col[0], col[1], col[2], 0.55 * t);
        batch.drawLine(whiteTex, wu, wv, seg.x0, seg.y0, seg.x1, seg.y1, midW, Math.min(1, col[0] + 0.2), Math.min(1, col[1] + 0.25), Math.min(1, col[2] + 0.25), 0.92 * t);
        batch.drawLine(whiteTex, wu, wv, seg.x0, seg.y0, seg.x1, seg.y1, coreW, 1.0, 0.99, 0.96, 0.98 * t);
        // Terminal / wall-reflection flare disc
        batch.drawArcRibbon(whiteTex, wu, wv, seg.x1, seg.y1, 0, outerW * 0.9, 0, Math.PI * 2, 10, col[0], col[1], col[2], 0.72 * t);
        batch.drawQuad(whiteTex, Math.round(seg.x1) - 1, Math.round(seg.y1) - 1, 3, 3, wu, wv, wu, wv, 1, 1, 1, 0.95 * t);
      }
    }
    batch.setBlend('normal');
  }

  private drawEnemyGroundHazards(
    batch: SpriteBatch,
    whiteTex: WebGLTexture,
    wu: number,
    wv: number,
    state: SimState,
    timeSec: number,
  ): void {
    const hazards = state.enemyHazards;
    if (!hazards || hazards.length === 0) return;

    for (let i = 0; i < hazards.length; i++) {
      const hz = hazards[i];
      if (hz.roomNodeId !== state.currentNodeId || hz.lifeTicks <= 0) continue;
      const col = parseHexRgb(hz.color, [0.55, 0.95, 0.2]);
      const cx = Math.round(hz.x);
      const cy = Math.round(hz.y);

      if (hz.kind === 'mortar' || hz.kind === 'volatile_nova') {
        const prog = Math.max(0, Math.min(1, 1 - hz.lifeTicks / Math.max(1, hz.maxLifeTicks)));
        const r = Math.max(12, Math.round(hz.radius));
        const urgent = hz.lifeTicks <= 10;
        const flash = urgent ? 0.55 + 0.45 * Math.sin(timeSec * 52) : 0.78 + 0.22 * Math.sin(timeSec * 22 + hz.id);

        batch.setBlend('normal');
        batch.drawArcRibbon(whiteTex, wu, wv, cx, cy, r - 0.5, r + 2.0, 0, Math.PI * 2, 24, 0.08, 0.01, 0.03, 0.85);
        batch.drawArcRibbon(whiteTex, wu, wv, cx, cy, 0, r, 0, Math.PI * 2, 22, col[0], col[1], col[2], (0.14 + prog * 0.24) * flash);
        batch.drawArcRibbon(whiteTex, wu, wv, cx, cy, r - 1.8, r, 0, Math.PI * 2, 24, 1.0, Math.min(1, col[1] + 0.25), Math.min(1, col[2] + 0.25), 0.96 * flash);

        // Expanding core wave for volatile_nova, shrinking target lock ring for mortar
        batch.setBlend('additive');
        const innerR = hz.kind === 'volatile_nova' ? Math.max(3, r * prog) : Math.max(3, r * (1 - prog * 0.88));
        batch.drawArcRibbon(whiteTex, wu, wv, cx, cy, Math.max(1, innerR - 2.2), innerR, 0, Math.PI * 2, 22, 1.0, 0.94, 0.82, 0.95);
        if (hz.kind === 'volatile_nova') {
          for (let k = 0; k < 6; k++) {
            const a = (Math.PI * 2 * k) / 6 + timeSec * 3.2;
            batch.drawLine(
              whiteTex, wu, wv,
              cx + Math.cos(a) * Math.max(2, innerR * 0.45),
              cy + Math.sin(a) * Math.max(2, innerR * 0.45),
              cx + Math.cos(a) * innerR,
              cy + Math.sin(a) * innerR,
              1.6, 1.0, 0.76, 0.65, 0.85,
            );
          }
        } else {
          batch.drawLine(whiteTex, wu, wv, cx - 5, cy, cx + 5, cy, 1.4, 1.0, 0.95, 0.88, 0.92);
          batch.drawLine(whiteTex, wu, wv, cx, cy - 5, cx, cy + 5, 1.4, 1.0, 0.95, 0.88, 0.92);
        }
        batch.setBlend('normal');
        continue;
      }

      const elapsed = Math.max(0, hz.maxLifeTicks - hz.lifeTicks);
      const isWarmup = elapsed <= hz.warmupTicks;
      const fade = Math.min(1, hz.lifeTicks / 24);
      const pulse = 0.92 + 0.08 * Math.sin(timeSec * 12 + hz.id * 1.5);
      const r = hz.radius * pulse;

      if (isWarmup) {
        const wProg = Math.min(1, elapsed / Math.max(1, hz.warmupTicks));
        const warnPulse = 0.45 + 0.55 * Math.abs(Math.sin(timeSec * 24 + hz.id));
        batch.setBlend('normal');
        batch.drawArcRibbon(whiteTex, wu, wv, cx, cy, 0, r, 0, Math.PI * 2, 16, col[0] * 0.6, col[1] * 0.5, col[2] * 0.45, (0.12 + wProg * 0.16) * warnPulse);
        batch.drawArcRibbon(whiteTex, wu, wv, cx, cy, Math.max(1, r - 1.5), r, 0, Math.PI * 2, 18, col[0], col[1], col[2], (0.42 + wProg * 0.36) * warnPulse);
        continue;
      }

      batch.setBlend('normal');
      batch.drawArcRibbon(whiteTex, wu, wv, cx, cy, Math.max(2, r - 1.5), r + 1.5, 0, Math.PI * 2, 18, 0.08, 0.03, 0.05, 0.72 * fade);
      batch.drawArcRibbon(whiteTex, wu, wv, cx, cy, 0, r, 0, Math.PI * 2, 16, col[0] * 0.68, col[1] * 0.55, col[2] * 0.45, 0.62 * fade);
      batch.setBlend('additive');
      batch.drawArcRibbon(whiteTex, wu, wv, cx, cy, 0, r * 0.64, 0, Math.PI * 2, 14, col[0], col[1], col[2], 0.48 * fade);
      for (let t = 0; t < 4; t++) {
        const ang = (Math.PI * 2 * t) / 4 + timeSec * (hz.kind === 'fire' ? 2.5 : 1.4) + hz.id;
        const dist = r * (0.28 + ((t * 29 + hz.id) % 4) * 0.12);
        const fx = Math.round(cx + Math.cos(ang) * dist);
        const fy = Math.round(cy + Math.sin(ang) * dist * 0.78);
        const sz = hz.kind === 'fire' ? 3 : 2;
        batch.drawQuad(whiteTex, fx - 1, fy - sz, sz, sz + (hz.kind === 'fire' ? 2 : 0), wu, wv, wu, wv, Math.min(1, col[0] + 0.3), Math.min(1, col[1] + 0.35), Math.min(1, col[2] + 0.25), 0.88 * fade);
      }
    }
    batch.setBlend('normal');
  }

  private drawEnemyHealerTethers(
    batch: SpriteBatch,
    whiteTex: WebGLTexture,
    wu: number,
    wv: number,
    state: SimState,
    alpha: number,
    pixelSnap: boolean,
    timeSec: number,
  ): void {
    batch.setBlend('additive');
    for (let i = 0; i < state.enemies.length; i++) {
      const e = state.enemies[i];
      if (e.hp <= 0 || !e.tetherTargetId || (e.tetherTicks ?? 0) <= 0) continue;
      let target: EnemyState | undefined;
      for (let j = 0; j < state.enemies.length; j++) {
        if (state.enemies[j].id === e.tetherTargetId && state.enemies[j].hp > 0) {
          target = state.enemies[j];
          break;
        }
      }
      if (!target) continue;
      const x0 = this.interpCoord(e.prevX, e.x, alpha, pixelSnap);
      const y0 = this.interpCoord(e.prevY, e.y, alpha, pixelSnap) - 6;
      const x1 = this.interpCoord(target.prevX, target.x, alpha, pixelSnap);
      const y1 = this.interpCoord(target.prevY, target.y, alpha, pixelSnap) - 6;
      const pulse = 0.72 + 0.28 * Math.sin(timeSec * 14 + e.id);
      batch.drawLine(whiteTex, wu, wv, x0, y0, x1, y1, 4.2, 0.08, 0.96, 0.82, 0.36 * pulse);
      batch.drawLine(whiteTex, wu, wv, x0, y0, x1, y1, 1.8, 0.65, 1.0, 0.92, 0.88 * pulse);
      // Animated healing pulse beads traveling along tether toward ally
      for (let b = 0; b < 3; b++) {
        const frac = ((timeSec * 1.45 + b * 0.33 + e.id * 0.1) % 1);
        const bx = Math.round(x0 + (x1 - x0) * frac);
        const by = Math.round(y0 + (y1 - y0) * frac);
        batch.drawQuad(whiteTex, bx - 2, by - 2, 4, 4, wu, wv, wu, wv, 0.45, 1.0, 0.88, 0.92);
        batch.drawQuad(whiteTex, bx - 1, by - 1, 2, 2, wu, wv, wu, wv, 1.0, 1.0, 1.0, 1.0);
      }
    }
    batch.setBlend('normal');
  }

  private drawBossIcePillars(
    batch: SpriteBatch,
    whiteTex: WebGLTexture,
    wu: number,
    wv: number,
    state: SimState,
    timeSec: number,
  ): void {
    const pillars = state.bossHazards?.pillars;
    if (!pillars || pillars.length === 0) return;

    for (let i = 0; i < pillars.length; i++) {
      const pl = pillars[i];
      if (pl.hp <= 0) continue;
      const cx = Math.round(pl.x);
      const cy = Math.round(pl.y);
      const col = parseHexRgb(pl.color, [0.28, 0.84, 0.96]);

      if (pl.warmupTicks > 0) {
        const prog = 1 - pl.warmupTicks / Math.max(1, PILLAR_WARMUP_TICKS);
        const warnPulse = 0.45 + 0.55 * Math.abs(Math.sin(timeSec * 28 + pl.id));
        batch.setBlend('normal');
        batch.drawArcRibbon(whiteTex, wu, wv, cx, cy, 0, pl.radius + 2, 0, Math.PI * 2, 16, col[0] * 0.5, col[1] * 0.6, col[2] * 0.8, 0.18 * warnPulse);
        batch.drawArcRibbon(whiteTex, wu, wv, cx, cy, pl.radius - 1.5, pl.radius + 1.5, 0, Math.PI * 2, 16, col[0], col[1], col[2], (0.45 + prog * 0.45) * warnPulse);
        // Rising crystalline spire preview
        const riseH = Math.max(4, Math.round(24 * prog));
        batch.setBlend('additive');
        batch.drawQuad(whiteTex, cx - 5, cy - riseH, 10, riseH, wu, wv, wu, wv, col[0], col[1], col[2], 0.35 + prog * 0.3);
        batch.setBlend('normal');
        continue;
      }

      const flash = pl.hitFlashTicks > 0;
      const shimmer = 0.88 + 0.12 * Math.sin(timeSec * 10 + pl.id * 1.7);
      // Ground frost base ring
      batch.setBlend('normal');
      batch.drawArcRibbon(whiteTex, wu, wv, cx, cy + 2, 0, pl.radius + 1, 0, Math.PI * 2, 14, 0.04, 0.14, 0.24, 0.78);
      batch.drawArcRibbon(whiteTex, wu, wv, cx, cy + 2, pl.radius - 2, pl.radius + 1, 0, Math.PI * 2, 14, col[0], col[1], col[2], 0.82);

      // Tall jagged 1x pixel crystalline ice obelisk with dark outline & bright specular bevels
      const bw = 18;
      const bh = 26;
      batch.drawQuad(whiteTex, cx - (bw >> 1) - 1, cy - bh - 1, bw + 2, bh + 3, wu, wv, wu, wv, 0.03, 0.08, 0.16, 0.96);
      batch.drawQuad(whiteTex, cx - (bw >> 1), cy - bh + 4, bw, bh - 2, wu, wv, wu, wv, flash ? 1.0 : col[0] * 0.75, flash ? 1.0 : col[1] * 0.88, flash ? 1.0 : 0.98, 0.96);
      // Tapered crystalline crown peak
      batch.drawQuad(whiteTex, cx - 6, cy - bh + 1, 12, 4, wu, wv, wu, wv, flash ? 1.0 : col[0] * 0.85, flash ? 1.0 : 0.95, 1.0, 0.98);
      batch.drawQuad(whiteTex, cx - 3, cy - bh - 3, 6, 4, wu, wv, wu, wv, 0.82, 0.98, 1.0, 0.98);
      // Faceted specular highlight strip & icy inner frost core
      batch.setBlend('additive');
      batch.drawQuad(whiteTex, cx - 5, cy - bh + 3, 3, bh - 6, wu, wv, wu, wv, 0.82, 0.98, 1.0, 0.72 * shimmer);
      batch.drawQuad(whiteTex, cx + 2, cy - bh + 7, 2, bh - 11, wu, wv, wu, wv, col[0], col[1], 1.0, 0.48 * shimmer);
      batch.setBlend('normal');

      // Mini cyan HP bar if pillar has taken player damage
      if (pl.hp < pl.maxHp && pl.maxHp > 0) {
        const barW = 18;
        const fillW = Math.max(1, Math.round((pl.hp / pl.maxHp) * barW));
        batch.drawQuad(whiteTex, cx - 10, cy - bh - 8, barW + 2, 4, wu, wv, wu, wv, 0.02, 0.04, 0.08, 0.95);
        batch.drawQuad(whiteTex, cx - 9, cy - bh - 7, fillW, 2, wu, wv, wu, wv, 0.45, 0.96, 1.0, 1.0);
      }
    }
    batch.setBlend('normal');
  }

  private drawBossScythes(
    batch: SpriteBatch,
    whiteTex: WebGLTexture,
    wu: number,
    wv: number,
    state: SimState,
    alpha: number,
    pixelSnap: boolean,
    timeSec: number,
  ): void {
    const scythes = state.bossHazards?.scythes;
    if (!scythes || scythes.length === 0) return;

    for (let i = 0; i < scythes.length; i++) {
      const sc = scythes[i];
      const col = parseHexRgb(sc.color, [1.0, 0.08, 0.45]);
      const isWarmup = sc.elapsedTicks <= sc.warmupTicks;

      if (isWarmup) {
        // Dimmed curved boomerang arc telegraph showing outbound trajectory clearly!
        const wProg = Math.min(1, sc.elapsedTicks / Math.max(1, SCYTHE_WARMUP_TICKS));
        const warnPulse = 0.42 + 0.58 * Math.abs(Math.sin(timeSec * 30 + sc.id));
        const dx = sc.targetX - sc.originX;
        const dy = sc.targetY - sc.originY;
        const len = Math.hypot(dx, dy) || 1;
        const perpX = (-dy / len) * sc.curveSide;
        const perpY = (dx / len) * sc.curveSide;
        const curveAmp = Math.min(82, Math.max(46, len * 0.44));
        const ctrlX = (sc.originX + sc.targetX) * 0.5 + perpX * curveAmp;
        const ctrlY = (sc.originY + sc.targetY) * 0.5 + perpY * curveAmp;

        batch.setBlend('additive');
        const segs = 12;
        for (let s = 0; s < segs; s++) {
          if (s % 2 === 1) continue;
          const u0 = s / segs;
          const u1 = Math.min(1, (s + 0.72) / segs);
          const p0x = (1 - u0) * (1 - u0) * sc.originX + 2 * (1 - u0) * u0 * ctrlX + u0 * u0 * sc.targetX;
          const p0y = (1 - u0) * (1 - u0) * sc.originY + 2 * (1 - u0) * u0 * ctrlY + u0 * u0 * sc.targetY;
          const p1x = (1 - u1) * (1 - u1) * sc.originX + 2 * (1 - u1) * u1 * ctrlX + u1 * u1 * sc.targetX;
          const p1y = (1 - u1) * (1 - u1) * sc.originY + 2 * (1 - u1) * u1 * ctrlY + u1 * u1 * sc.targetY;
          batch.drawLine(whiteTex, wu, wv, p0x, p0y, p1x, p1y, 2.2, col[0], col[1], col[2], (0.32 + wProg * 0.36) * warnPulse);
        }
        batch.drawArcRibbon(whiteTex, wu, wv, sc.originX, sc.originY, sc.radius * 0.4, sc.radius * 0.9, sc.spinAngle, sc.spinAngle + 2.4, 10, col[0], col[1], col[2], (0.38 + wProg * 0.35) * warnPulse, true);
        batch.setBlend('normal');
        continue;
      }

      const sx = this.interpCoord(sc.prevX, sc.x, alpha, pixelSnap);
      const sy = this.interpCoord(sc.prevY, sc.y, alpha, pixelSnap);
      const r = sc.radius;
      const a0 = sc.spinAngle;
      // Dark obsidian ink backing behind giant spinning boomerang blade
      batch.setBlend('normal');
      batch.drawArcRibbon(whiteTex, wu, wv, sx, sy, r * 0.48, r + 3.2, a0, a0 + 2.75, 16, 0.06, 0.01, 0.08, 0.9);
      batch.drawLine(
        whiteTex, wu, wv,
        sx - Math.cos(a0) * (r * 0.9), sy - Math.sin(a0) * (r * 0.9),
        sx + Math.cos(a0) * (r * 0.9), sy + Math.sin(a0) * (r * 0.9),
        3.4, 0.22, 0.14, 0.3, 0.95,
      );
      // Blazing necrotic crescent scythe edge + spinning trail arc
      batch.setBlend('additive');
      batch.drawArcRibbon(whiteTex, wu, wv, sx, sy, r * 0.3, r + 4.0, a0 - 1.4, a0 + 2.7, 18, col[0], col[1], col[2], 0.46, true);
      batch.drawArcRibbon(whiteTex, wu, wv, sx, sy, r * 0.58, r + 1.8, a0, a0 + 2.65, 16, col[0], Math.min(1, col[1] + 0.35), Math.min(1, col[2] + 0.35), 0.94, true);
      batch.drawArcRibbon(whiteTex, wu, wv, sx, sy, r * 0.82, r + 0.6, a0 + 0.15, a0 + 2.45, 14, 1.0, 0.94, 0.98, 0.98, true);
      batch.drawQuad(whiteTex, Math.round(sx) - 2, Math.round(sy) - 2, 4, 4, wu, wv, wu, wv, 1.0, 0.96, 1.0, 0.96);
      batch.setBlend('normal');
    }
    batch.setBlend('normal');
  }

  private drawWeaponLightningArcs(
    batch: SpriteBatch,
    whiteTex: WebGLTexture,
    wu: number,
    wv: number,
    state: SimState,
    timeSec: number,
  ): void {
    const arcs = state.weaponLightningArcs;
    if (!arcs || arcs.length === 0) return;

    batch.setBlend('additive');
    for (let i = 0; i < arcs.length; i++) {
      const ar = arcs[i];
      if (ar.roomNodeId !== state.currentNodeId || ar.lifeTicks <= 0) continue;
      const t = Math.max(0.15, ar.lifeTicks / Math.max(1, ar.maxLifeTicks));
      const col = parseHexRgb(ar.color, [0.36, 0.9, 1.0]);
      const dx = ar.x1 - ar.x0;
      const dy = ar.y1 - ar.y0;
      const len = Math.max(6, Math.hypot(dx, dy));
      const nx = -dy / len;
      const ny = dx / len;
      const segs = Math.max(4, Math.min(9, Math.round(len / 18)));
      const jitterSeed = ar.id * 31 + Math.floor(timeSec * 36) * 17;

      let prevX = ar.x0;
      let prevY = ar.y0;
      for (let s = 1; s <= segs; s++) {
        const frac = s / segs;
        let px = ar.x0 + dx * frac;
        let py = ar.y0 + dy * frac;
        if (s < segs) {
          const h = (((jitterSeed + s * 1103515245) ^ (s * 73856093)) >>> 0) % 1000;
          const jitter = ((h / 500) - 1) * Math.min(11, 4.5 + len * 0.05);
          px += nx * jitter;
          py += ny * jitter;
        }
        batch.drawLine(whiteTex, wu, wv, prevX, prevY, px, py, ar.width * 2.2, col[0], col[1], col[2], 0.48 * t);
        batch.drawLine(whiteTex, wu, wv, prevX, prevY, px, py, Math.max(1.0, ar.width * 0.65), 0.94, 0.99, 1.0, 0.96 * t);
        prevX = px;
        prevY = py;
      }
      batch.drawArcRibbon(whiteTex, wu, wv, ar.x1, ar.y1, 0, 5.5 * t, 0, Math.PI * 2, 10, col[0], col[1], col[2], 0.85 * t);
    }
    batch.setBlend('normal');
  }

  private drawWeaponWarpFlashes(
    batch: SpriteBatch,
    whiteTex: WebGLTexture,
    wu: number,
    wv: number,
    state: SimState,
  ): void {
    const warps = state.weaponWarpFlashes;
    if (!warps || warps.length === 0) return;

    batch.setBlend('additive');
    for (let i = 0; i < warps.length; i++) {
      const wf = warps[i];
      if (wf.roomNodeId !== state.currentNodeId || wf.lifeTicks <= 0) continue;
      const t = Math.max(0.1, wf.lifeTicks / Math.max(1, wf.maxLifeTicks));
      const prog = 1 - t;
      const col = parseHexRgb(wf.color, [0.78, 0.49, 1.0]);
      // Faint shimmer tether linking muzzle departure to arrival portal
      batch.drawLine(whiteTex, wu, wv, wf.fromX, wf.fromY, wf.toX, wf.toY, 1.2, col[0], col[1], col[2], 0.35 * t);
      // Contracting origin ring + expanding arrival Bifrost warp ring
      const fromR = Math.max(2, 11 * t);
      const toR = 4 + prog * 16;
      batch.drawArcRibbon(whiteTex, wu, wv, wf.fromX, wf.fromY, Math.max(1, fromR - 1.8), fromR, 0, Math.PI * 2, 14, 0.36, 0.94, 1.0, 0.8 * t);
      batch.drawArcRibbon(whiteTex, wu, wv, wf.toX, wf.toY, Math.max(1, toR - 2.4), toR, 0, Math.PI * 2, 16, col[0], col[1], col[2], 0.92 * t);
      batch.drawArcRibbon(whiteTex, wu, wv, wf.toX, wf.toY, Math.max(1, toR * 0.6 - 1.2), toR * 0.6, 0, Math.PI * 2, 14, 0.95, 0.96, 1.0, 0.88 * t);
    }
    batch.setBlend('normal');
  }

  private drawBossGroundHazards(
    batch: SpriteBatch,
    whiteTex: WebGLTexture,
    wu: number,
    wv: number,
    state: SimState,
    timeSec: number,
  ): void {
    const bh = state.bossHazards;
    if (!bh) return;

    // 1. Crisscrossing lingering molten flame hazard lanes
    for (let i = 0; i < bh.flameLanes.length; i++) {
      const fl = bh.flameLanes[i];
      const elapsed = Math.max(0, fl.maxLifeTicks - fl.lifeTicks);
      const isWarmup = elapsed <= FLAME_LANE_WARMUP_TICKS;
      const fade = Math.min(1, fl.lifeTicks / 24);
      const col = parseHexRgb(fl.color, [1.0, 0.42, 0.14]);
      const dx = fl.x1 - fl.x0;
      const dy = fl.y1 - fl.y0;
      const len = Math.max(8, Math.hypot(dx, dy));
      const ux = dx / len;
      const uy = dy / len;
      const nx = -uy;
      const ny = ux;
      const w = fl.halfWidth * 2;

      if (isWarmup) {
        // Non-lethal warmup telegraph preview: translucent pulsing trench outline + marching center dashes
        const warmupProg = Math.min(1, elapsed / Math.max(1, FLAME_LANE_WARMUP_TICKS));
        const warnPulse = 0.42 + 0.58 * Math.abs(Math.sin(timeSec * 28 + fl.id * 1.1));
        const rx = nx * fl.halfWidth;
        const ry = ny * fl.halfWidth;

        batch.setBlend('normal');
        batch.drawLine(
          whiteTex, wu, wv,
          fl.x0, fl.y0, fl.x1, fl.y1,
          w * 0.96,
          col[0] * 0.75, col[1] * 0.28, col[2] * 0.22,
          (0.12 + warmupProg * 0.14) * warnPulse,
        );
        // Crisp translucent outer boundary rails
        const railAlpha = (0.42 + warmupProg * 0.34) * warnPulse;
        const railR = Math.min(1, col[0] * 0.7 + 0.3);
        const railG = Math.min(1, col[1] * 0.7 + 0.28);
        const railB = Math.min(1, col[2] * 0.6 + 0.18);
        batch.drawLine(whiteTex, wu, wv, fl.x0 + rx, fl.y0 + ry, fl.x1 + rx, fl.y1 + ry, 1.5, railR, railG, railB, railAlpha);
        batch.drawLine(whiteTex, wu, wv, fl.x0 - rx, fl.y0 - ry, fl.x1 - rx, fl.y1 - ry, 1.5, railR, railG, railB, railAlpha);
        batch.drawLine(whiteTex, wu, wv, fl.x0 + rx, fl.y0 + ry, fl.x0 - rx, fl.y0 - ry, 1.5, railR, railG, railB, railAlpha);
        batch.drawLine(whiteTex, wu, wv, fl.x1 + rx, fl.y1 + ry, fl.x1 - rx, fl.y1 - ry, 1.5, railR, railG, railB, railAlpha);

        // Soft pulsing telegraph core & marching dashes showing imminent ignition
        batch.setBlend('additive');
        batch.drawLine(
          whiteTex, wu, wv,
          fl.x0, fl.y0, fl.x1, fl.y1,
          1.2 + warmupProg * (w * 0.24),
          col[0], Math.min(1, col[1] * 0.72 + 0.14), col[2] * 0.32,
          (0.16 + warmupProg * 0.22) * warnPulse,
        );
        const dashStride = 12;
        const dashOff = (timeSec * 56 + fl.id * 4) % dashStride;
        for (let d = dashOff; d < len - 3; d += dashStride) {
          const dEnd = Math.min(len - 1, d + 6);
          batch.drawLine(
            whiteTex, wu, wv,
            fl.x0 + ux * d, fl.y0 + uy * d,
            fl.x0 + ux * dEnd, fl.y0 + uy * dEnd,
            1.6, 1.0, 0.82, 0.42, (0.34 + warmupProg * 0.3) * warnPulse,
          );
        }
        continue;
      }

      // Active lethal molten lane: snap to full HDR glow & dancing flames
      const flicker = 0.84 + 0.16 * Math.sin(timeSec * 22 + fl.id * 1.7);
      const igniteBoost = elapsed <= FLAME_LANE_WARMUP_TICKS + 5 ? 1.15 : 1.0;

      // Dark charred obsidian crust border
      batch.setBlend('normal');
      batch.drawLine(whiteTex, wu, wv, fl.x0, fl.y0, fl.x1, fl.y1, w + 3, 0.08, 0.02, 0.03, 0.72 * fade);
      // Translucent deep magma trench bed
      batch.drawLine(whiteTex, wu, wv, fl.x0, fl.y0, fl.x1, fl.y1, w * 0.92, col[0] * 0.72, col[1] * 0.24, col[2] * 0.22, 0.74 * fade);
      // Vivid additive molten fissures & animated broken glowing ember core
      batch.setBlend('additive');
      batch.drawLine(whiteTex, wu, wv, fl.x0, fl.y0, fl.x1, fl.y1, w * 0.56 * flicker * igniteBoost, col[0], Math.min(1, col[1] * 0.78 + 0.14), col[2] * 0.36, Math.min(1, 0.58 * igniteBoost) * fade);
      const veinStep = 16;
      const veinOff = (timeSec * 32 + fl.id * 5) % veinStep;
      for (let d = veinOff; d < len - 6; d += veinStep) {
        const dEnd = Math.min(len - 2, d + 9);
        const sway = Math.sin(timeSec * 14 + d * 0.2 + fl.id) * 2.2;
        batch.drawLine(
          whiteTex, wu, wv,
          fl.x0 + ux * d + nx * sway, fl.y0 + uy * d + ny * sway,
          fl.x0 + ux * dEnd - nx * sway, fl.y0 + uy * dEnd - ny * sway,
          2.2, 1.0, 0.78, 0.30, 0.82 * fade,
        );
      }

      // Serrated dancing pixel flame tongues marching along both rims of the lane
      const step = 11;
      for (let d = 5; d < len - 4; d += step) {
        const wave = Math.sin(timeSec * 19 + d * 0.27 + fl.id * 1.3);
        const side = wave * (fl.halfWidth * 0.64);
        const fx = Math.round(fl.x0 + ux * d + nx * side);
        const fy = Math.round(fl.y0 + uy * d + ny * side);
        const h = wave > 0.2 ? 6 : 4;
        batch.drawQuad(whiteTex, fx - 2, fy - h, 4, h, wu, wv, wu, wv, 1.0, 0.44, 0.12, 0.85 * fade);
        batch.drawQuad(whiteTex, fx - 1, fy - h + 1, 2, Math.max(2, h - 2), wu, wv, wu, wv, 1.0, 0.88, 0.42, 0.9 * fade);
      }
    }
    batch.setBlend('normal');

    // 2. Color-coded ground-reticle strikes (Krunked artillery, Surtur falling meteors, Hel hand-slams, Skadi blizzards)
    for (let i = 0; i < bh.strikes.length; i++) {
      const st = bh.strikes[i];
      const prog = Math.max(0, Math.min(1, 1 - st.ticksLeft / Math.max(1, st.maxTicks)));
      const cx = Math.round(st.x);
      const cy = Math.round(st.y);
      const r = Math.max(12, Math.round(st.radius));
      const lockR = Math.max(3, r * (1 - prog * 0.88));
      const urgent = st.ticksLeft <= 12;
      const flash = urgent ? 0.55 + 0.45 * Math.sin(timeSec * 48) : 0.78 + 0.22 * Math.sin(timeSec * 18 + st.id);
      const sc = parseHexRgb(st.color, [1.0, 0.16, 0.28]);

      // Dark drop contour + ominous colored hazard fill bed
      batch.drawArcRibbon(whiteTex, wu, wv, cx, cy, r - 0.5, r + 2.2, 0, Math.PI * 2, 28, 0.08, 0.01, 0.03, 0.86);
      batch.drawArcRibbon(whiteTex, wu, wv, cx, cy, 0, r, 0, Math.PI * 2, 24, sc[0], urgent ? Math.min(1, sc[1] + 0.15) : sc[1] * 0.7, sc[2], (0.16 + prog * 0.24) * flash);
      // Outer bright lock circle
      batch.drawArcRibbon(whiteTex, wu, wv, cx, cy, r - 2.0, r, 0, Math.PI * 2, 28, sc[0], Math.min(1, sc[1] + 0.12), Math.min(1, sc[2] + 0.12), 0.98 * flash);
      // Unmistakable shrinking inner lock-on ring racing to bullseye
      batch.drawArcRibbon(whiteTex, wu, wv, cx, cy, Math.max(1, lockR - 2.0), lockR, 0, Math.PI * 2, 24, 1.0, 0.94, 0.9, 0.96);
      // 4 crisp diagonal targeting bracket ticks + cardinal crosshair spokes
      for (let k = 0; k < 4; k++) {
        const a = (k / 4) * Math.PI * 2 + Math.PI * 0.25;
        batch.drawLine(
          whiteTex, wu, wv,
          cx + Math.cos(a) * (r + 4), cy + Math.sin(a) * (r + 4),
          cx + Math.cos(a) * Math.max(6, r - 7), cy + Math.sin(a) * Math.max(6, r - 7),
          1.8, sc[0], Math.min(1, sc[1] + 0.24), Math.min(1, sc[2] + 0.24), 0.96,
        );
      }
      batch.drawLine(whiteTex, wu, wv, cx - 7, cy, cx + 7, cy, 1.5, 1.0, 0.95, 0.92, 0.95);
      batch.drawLine(whiteTex, wu, wv, cx, cy - 7, cx, cy + 7, 1.5, 1.0, 0.95, 0.92, 0.95);
      batch.drawQuad(whiteTex, cx - 2, cy - 2, 4, 4, wu, wv, wu, wv, sc[0], sc[1], sc[2], 1.0);

      // Descending meteor fireball streak for Surtur's staggered meteor rain
      if (st.impactKind === 'meteor' && prog > 0.25) {
        const fallFrac = Math.max(0, Math.min(1, (prog - 0.25) / 0.75));
        const dropH = (1 - fallFrac) * 140;
        const mx = Math.round(cx + dropH * 0.28);
        const my = Math.round(cy - dropH);
        batch.setBlend('additive');
        batch.drawLine(whiteTex, wu, wv, mx + 12, my - 34, mx, my, 5.0, 1.0, 0.36, 0.1, 0.72);
        batch.drawArcRibbon(whiteTex, wu, wv, mx, my, 0, 7.5, 0, Math.PI * 2, 12, 1.0, 0.54, 0.12, 0.95);
        batch.drawArcRibbon(whiteTex, wu, wv, mx, my, 0, 3.8, 0, Math.PI * 2, 10, 1.0, 0.96, 0.78, 1.0);
        batch.setBlend('normal');
      } else if (st.impactKind === 'hand_slam' && prog > 0.2) {
        // Descending spectral skeletal hand silhouette for Hel's hand-slam shockwaves
        const dropFrac = Math.max(0, Math.min(1, (prog - 0.2) / 0.8));
        const hy = Math.round(cy - (1 - dropFrac) * 68);
        batch.setBlend('additive');
        batch.drawQuad(whiteTex, cx - 9, hy - 7, 18, 10, wu, wv, wu, wv, sc[0], sc[1], sc[2], 0.45 + dropFrac * 0.45);
        for (let f = -2; f <= 2; f++) {
          batch.drawQuad(whiteTex, cx + f * 4 - 1, hy + 2, 2, 7, wu, wv, wu, wv, 0.94, 0.88, 1.0, 0.55 + dropFrac * 0.4);
        }
        batch.setBlend('normal');
      }
    }

    // 3. Expanding boss shockwave rings (Fenrir P2 howl shockwave & Hel skeletal hand-slam shockwaves)
    const shockwaves = bh.shockwaves;
    if (shockwaves && shockwaves.length > 0) {
      for (let i = 0; i < shockwaves.length; i++) {
        const sw = shockwaves[i];
        const col = parseHexRgb(sw.color, [1.0, 0.32, 0.18]);
        const cx = Math.round(sw.x);
        const cy = Math.round(sw.y);
        const isWarmup = sw.elapsedTicks <= sw.warmupTicks;
        if (isWarmup) {
          const wProg = Math.min(1, sw.elapsedTicks / Math.max(1, sw.warmupTicks || SHOCKWAVE_WARMUP_TICKS));
          const warnPulse = 0.42 + 0.58 * Math.abs(Math.sin(timeSec * 30 + sw.id));
          batch.setBlend('normal');
          batch.drawArcRibbon(whiteTex, wu, wv, cx, cy, Math.max(4, sw.maxRadius - 2), sw.maxRadius, 0, Math.PI * 2, 32, col[0], col[1], col[2], (0.28 + wProg * 0.32) * warnPulse);
          batch.setBlend('additive');
          batch.drawArcRibbon(whiteTex, wu, wv, cx, cy, 8, 18 + wProg * 16, 0, Math.PI * 2, 24, col[0], col[1], col[2], (0.25 + wProg * 0.32) * warnPulse);
          batch.setBlend('normal');
        } else {
          const fade = Math.max(0.18, 1 - (sw.elapsedTicks - sw.warmupTicks) / Math.max(1, sw.activeTicks));
          const outerR = Math.max(8, sw.radius + sw.thickness * 0.5);
          const innerR = Math.max(2, sw.radius - sw.thickness * 0.5);
          batch.setBlend('normal');
          batch.drawArcRibbon(whiteTex, wu, wv, cx, cy, Math.max(1, innerR - 1.5), outerR + 1.5, 0, Math.PI * 2, 36, 0.06, 0.01, 0.04, 0.72 * fade);
          batch.setBlend('additive');
          batch.drawArcRibbon(whiteTex, wu, wv, cx, cy, innerR, outerR, 0, Math.PI * 2, 36, col[0], col[1], col[2], 0.78 * fade);
          batch.drawArcRibbon(whiteTex, wu, wv, cx, cy, Math.max(2, sw.radius - 2.2), sw.radius + 2.2, 0, Math.PI * 2, 36, 1.0, 0.96, 0.92, 0.94 * fade);
          batch.setBlend('normal');
        }
      }
    }
  }

  private drawBossSweepingBeams(
    batch: SpriteBatch,
    whiteTex: WebGLTexture,
    wu: number,
    wv: number,
    state: SimState,
    timeSec: number,
  ): void {
    const beams = state.bossHazards?.beams;
    if (!beams || beams.length === 0) return;

    for (let i = 0; i < beams.length; i++) {
      const bm = beams[i];
      const elapsed = Math.max(0, bm.maxLifeTicks - bm.lifeTicks);
      const isWarmup = elapsed <= BEAM_WARMUP_TICKS;
      const fade = Math.min(1, bm.lifeTicks / 10);
      const end = computeBossBeamEndpoint(state.map, bm.originX, bm.originY, bm.angle, bm.length);
      const col = parseHexRgb(bm.color, bm.phase2 ? [1.0, 0.14, 0.38] : [1.0, 0.84, 0.16]);
      const dx = end.x - bm.originX;
      const dy = end.y - bm.originY;
      const len = Math.max(12, Math.hypot(dx, dy));
      const ux = dx / len;
      const uy = dy / len;
      const nx = -uy;
      const ny = ux;

      if (isWarmup) {
        // Distinct translucent pulsing sightline preview while beam charges up before turning lethal
        const warmupProg = Math.min(1, elapsed / Math.max(1, BEAM_WARMUP_TICKS));
        const warnPulse = 0.42 + 0.58 * Math.abs(Math.sin(timeSec * 34 + bm.id * 1.3));
        const rx = nx * (bm.halfWidth * 0.85);
        const ry = ny * (bm.halfWidth * 0.85);

        batch.setBlend('normal');
        batch.drawLine(
          whiteTex, wu, wv,
          bm.originX, bm.originY, end.x, end.y,
          bm.halfWidth * 1.65,
          col[0], col[1], col[2],
          (0.10 + warmupProg * 0.14) * warnPulse,
        );
        // Subtle pulsing corridor rails
        const railAlpha = (0.34 + warmupProg * 0.28) * warnPulse;
        batch.drawLine(whiteTex, wu, wv, bm.originX + rx, bm.originY + ry, end.x + rx, end.y + ry, 1.2, col[0], Math.min(1, col[1] + 0.25), Math.min(1, col[2] + 0.2), railAlpha);
        batch.drawLine(whiteTex, wu, wv, bm.originX - rx, bm.originY - ry, end.x - rx, end.y - ry, 1.2, col[0], Math.min(1, col[1] + 0.25), Math.min(1, col[2] + 0.2), railAlpha);

        // Thin pulsing telegraph sightline & charging origin core
        batch.setBlend('additive');
        batch.drawLine(
          whiteTex, wu, wv,
          bm.originX, bm.originY, end.x, end.y,
          1.4 + warmupProg * 1.8,
          1.0, Math.min(1, col[1] + 0.35), Math.min(1, col[2] + 0.28),
          (0.32 + warmupProg * 0.34) * warnPulse,
        );
        const dashStride = 16;
        const dashOff = (timeSec * 90 + bm.id * 5) % dashStride;
        for (let d = dashOff; d < len - 6; d += dashStride) {
          const dEnd = Math.min(len - 2, d + 8);
          batch.drawLine(
            whiteTex, wu, wv,
            bm.originX + ux * d, bm.originY + uy * d,
            bm.originX + ux * dEnd, bm.originY + uy * dEnd,
            1.6, 1.0, 0.96, 0.84, (0.38 + warmupProg * 0.32) * warnPulse,
          );
        }
        batch.drawArcRibbon(
          whiteTex, wu, wv,
          bm.originX, bm.originY,
          0, bm.halfWidth * (0.65 + warmupProg * 0.65),
          0, Math.PI * 2, 14,
          col[0], col[1], col[2], (0.36 + warmupProg * 0.34) * warnPulse,
        );
        continue;
      }

      // Active lethal sweeping beam: snap to full HDR multi-layer glow
      const pulse = 0.88 + 0.12 * Math.sin(timeSec * 36 + bm.id);
      const outerW = bm.halfWidth * 2.5 * pulse;
      const midW = bm.halfWidth * 1.65 * pulse;
      const coreW = Math.max(4, bm.halfWidth * 0.72);

      // Crisp dark ink edge contrast lining behind beam shaft
      batch.setBlend('normal');
      batch.drawLine(whiteTex, wu, wv, bm.originX, bm.originY, end.x, end.y, outerW + 4, 0.08, 0.01, 0.05, 0.72 * fade);
      // Glowing outer beam halo + blazing saturated energy body + incandescent white core
      batch.setBlend('additive');
      batch.drawLine(whiteTex, wu, wv, bm.originX, bm.originY, end.x, end.y, outerW, col[0], col[1], col[2], 0.56 * fade);
      batch.drawLine(whiteTex, wu, wv, bm.originX, bm.originY, end.x, end.y, midW, Math.min(1, col[0] + 0.12), Math.min(1, col[1] + 0.25), Math.min(1, col[2] + 0.18), 0.92 * fade);
      batch.drawLine(whiteTex, wu, wv, bm.originX, bm.originY, end.x, end.y, coreW, 1.0, 0.98, 0.92, 0.98 * fade);

      // Crackling speed chevrons firing outward along sweeping beam
      const offset = (timeSec * 240) % 26;
      for (let d = offset; d < len - 10; d += 26) {
        const px = bm.originX + ux * d;
        const py = bm.originY + uy * d;
        const spread = bm.halfWidth * 1.15;
        batch.drawLine(whiteTex, wu, wv, px - ux * 6 + nx * spread, py - uy * 6 + ny * spread, px + ux * 4, py + uy * 4, 1.8, 1.0, 0.94, 0.78, 0.85 * fade);
        batch.drawLine(whiteTex, wu, wv, px - ux * 6 - nx * spread, py - uy * 6 - ny * spread, px + ux * 4, py + uy * 4, 1.8, 1.0, 0.94, 0.78, 0.85 * fade);
      }

      // Origin emission core flare & wall terminal detonation bloom
      batch.drawArcRibbon(whiteTex, wu, wv, bm.originX, bm.originY, 0, bm.halfWidth * 1.9 * pulse, 0, Math.PI * 2, 18, col[0], col[1], col[2], 0.85 * fade);
      batch.drawArcRibbon(whiteTex, wu, wv, bm.originX, bm.originY, 0, bm.halfWidth * 0.95, 0, Math.PI * 2, 14, 1.0, 0.98, 0.92, 0.98 * fade);
      batch.drawArcRibbon(whiteTex, wu, wv, end.x, end.y, 0, bm.halfWidth * 1.65 * pulse, 0, Math.PI * 2, 16, col[0], col[1], col[2], 0.82 * fade);
      batch.drawArcRibbon(whiteTex, wu, wv, end.x, end.y, 0, bm.halfWidth * 0.75, 0, Math.PI * 2, 12, 1.0, 0.96, 0.84, 0.95 * fade);
    }
    batch.setBlend('normal');
  }

  private drawBossTelegraph(
    batch: SpriteBatch,
    whiteTex: WebGLTexture,
    wu: number,
    wv: number,
    tg: BossTelegraph,
    timeSec: number
  ): void {
    const col = parseHexRgb(tg.color, [1.0, 0.22, 0.28]);
    const pulse = 0.68 + 0.32 * Math.sin(timeSec * 20);
    const prog = Math.max(0, Math.min(1, tg.progress));
    const hotR = Math.min(1, col[0] * 0.55 + 0.45);
    const hotG = Math.min(1, col[1] * 0.55 + 0.45);
    const hotB = Math.min(1, col[2] * 0.55 + 0.45);

    if (tg.kind === 'line') {
      // Pixel-crisp hazard corridor with pulsing side rails, marching dashed centerline & charge sweep
      const x0 = Math.round(tg.x);
      const y0 = Math.round(tg.y);
      const x1 = Math.round(tg.targetX);
      const y1 = Math.round(tg.targetY);
      const dx = x1 - x0;
      const dy = y1 - y0;
      const len = Math.max(16, Math.hypot(dx, dy));
      const ux = dx / len;
      const uy = dy / len;
      const halfW = Math.max(8, Math.min(20, tg.radius * 0.16));
      const nx = -uy * halfW;
      const ny = ux * halfW;

      // Subtle translucent warning bed + progressive charge fill advancing along corridor
      batch.drawLine(whiteTex, wu, wv, x0, y0, x1, y1, halfW * 2, col[0], col[1], col[2], 0.14 * pulse);
      const sweepLen = len * prog;
      if (sweepLen > 2) {
        batch.drawLine(
          whiteTex, wu, wv,
          x0, y0, x0 + ux * sweepLen, y0 + uy * sweepLen,
          Math.max(2, halfW * 1.65),
          col[0], col[1], col[2], 0.32 + prog * 0.22
        );
      }

      // Crisp pulsing outer hazard border rails (left & right flanks + end caps)
      batch.drawLine(whiteTex, wu, wv, x0 + nx, y0 + ny, x1 + nx, y1 + ny, 1.5, hotR, hotG, hotB, 0.92 * pulse);
      batch.drawLine(whiteTex, wu, wv, x0 - nx, y0 - ny, x1 - nx, y1 - ny, 1.5, hotR, hotG, hotB, 0.92 * pulse);
      batch.drawLine(whiteTex, wu, wv, x1 + nx, y1 + ny, x1 - nx, y1 - ny, 1.5, hotR, hotG, hotB, 0.95);

      // Marching crisp dashed centerline (6px dash / 5px gap)
      const stride = 11;
      const offset = (timeSec * 72) % stride;
      for (let d = offset; d < len - 3; d += stride) {
        const dEnd = Math.min(len - 1, d + 6);
        batch.drawLine(
          whiteTex, wu, wv,
          x0 + ux * d, y0 + uy * d,
          x0 + ux * dEnd, y0 + uy * dEnd,
          1.5, 1.0, 0.96, 0.90, 0.88 * pulse
        );
      }
      // Bright white-red lock glint spike at the origin during the closing 30% aim-lock phase
      if (prog >= 0.7) {
        const gPulse = 0.55 + 0.45 * Math.sin(timeSec * 46);
        const arm = Math.round(5 + gPulse * 4);
        batch.drawLine(whiteTex, wu, wv, x0 - arm, y0, x0 + arm, y0, 2.0, 1.0, 0.96, 0.9, 0.96);
        batch.drawLine(whiteTex, wu, wv, x0, y0 - arm, x0, y0 + arm, 2.0, 1.0, 0.96, 0.9, 0.96);
      }
    } else if (tg.kind === 'circle') {
      // Pixel-crisp impact zone: pulsing hazard perimeter, dashed inner warning ring, expanding fill & crosshair
      const cx = Math.round(tg.targetX);
      const cy = Math.round(tg.targetY);
      const r = Math.max(12, Math.round(tg.radius));

      // Subtle bed + expanding charge fill disc
      batch.drawArcRibbon(whiteTex, wu, wv, cx, cy, 0, r, 0, Math.PI * 2, 24, col[0], col[1], col[2], 0.12 * pulse);
      if (prog > 0.02) {
        batch.drawArcRibbon(whiteTex, wu, wv, cx, cy, 0, r * prog, 0, Math.PI * 2, 24, col[0], col[1], col[2], 0.24 + prog * 0.26);
        batch.drawArcRibbon(whiteTex, wu, wv, cx, cy, Math.max(1, r * prog - 1.5), r * prog, 0, Math.PI * 2, 24, hotR, hotG, hotB, 0.88);
      }

      // Crisp outer hazard border outline
      batch.drawArcRibbon(whiteTex, wu, wv, cx, cy, r - 1.5, r, 0, Math.PI * 2, 28, hotR, hotG, hotB, 0.94 * pulse);

      // Rotating dashed inner hazard ring (12 crisp arc ticks)
      const dashCount = 12;
      const rot = timeSec * 1.6;
      const innerR = Math.max(4, r - 5);
      for (let k = 0; k < dashCount; k++) {
        const a0 = rot + (k / dashCount) * Math.PI * 2;
        const a1 = a0 + (Math.PI * 2) / (dashCount * 2.1);
        batch.drawArcRibbon(whiteTex, wu, wv, cx, cy, innerR - 1, innerR, a0, a1, 3, col[0], col[1], col[2], 0.82 * pulse);
      }

      // Crisp pixel impact center crosshair
      batch.drawLine(whiteTex, wu, wv, cx - 5, cy, cx + 5, cy, 1.2, 1, 0.95, 0.9, 0.9);
      batch.drawLine(whiteTex, wu, wv, cx, cy - 5, cx, cy + 5, 1.2, 1, 0.95, 0.9, 0.9);
    } else if (tg.kind === 'ring') {
      // Pixel-crisp nova ring with double pulsing hazard borders & rotating dashed warning band
      const cx = Math.round(tg.x);
      const cy = Math.round(tg.y);
      const outer = Math.max(20, Math.round(tg.radius));
      const inner = Math.max(8, Math.round(outer * 0.62));
      const chargeR = inner + (outer - inner) * prog;

      batch.drawArcRibbon(whiteTex, wu, wv, cx, cy, inner, outer, 0, Math.PI * 2, 32, col[0], col[1], col[2], 0.14 * pulse);
      batch.drawArcRibbon(whiteTex, wu, wv, cx, cy, inner, chargeR, 0, Math.PI * 2, 32, col[0], col[1], col[2], 0.28 + prog * 0.25);
      batch.drawArcRibbon(whiteTex, wu, wv, cx, cy, inner, inner + 1.5, 0, Math.PI * 2, 32, hotR, hotG, hotB, 0.9 * pulse);
      batch.drawArcRibbon(whiteTex, wu, wv, cx, cy, outer - 1.5, outer, 0, Math.PI * 2, 32, 1.0, 0.92, 0.92, 0.94 * pulse);

      const midR = (inner + outer) * 0.5;
      const ticks = 16;
      const rot = -timeSec * 1.8;
      for (let k = 0; k < ticks; k++) {
        const a0 = rot + (k / ticks) * Math.PI * 2;
        const a1 = a0 + (Math.PI * 2) / (ticks * 2.2);
        batch.drawArcRibbon(whiteTex, wu, wv, cx, cy, midR - 1, midR + 0.5, a0, a1, 2, 1, 0.95, 0.9, 0.8 * pulse);
      }
    } else {
      // Pixel-crisp cone volley / cleave: sharp boundary rays, pulsing arc rim & dashed bisector
      const ox = Math.round(tg.x);
      const oy = Math.round(tg.y);
      const r = Math.max(24, Math.round(tg.radius));
      const baseAng = Math.atan2(tg.targetY - oy, tg.targetX - ox);
      const halfCone = 0.45;
      const aMin = baseAng - halfCone;
      const aMax = baseAng + halfCone;

      batch.drawArcRibbon(whiteTex, wu, wv, ox, oy, 6, r, aMin, aMax, 16, col[0], col[1], col[2], 0.14 * pulse);
      batch.drawArcRibbon(whiteTex, wu, wv, ox, oy, 6, Math.max(8, r * prog), aMin, aMax, 16, col[0], col[1], col[2], 0.30 + prog * 0.24);
      // Crisp outer arc border + flanking edge rays
      batch.drawArcRibbon(whiteTex, wu, wv, ox, oy, r - 1.5, r, aMin, aMax, 16, hotR, hotG, hotB, 0.94 * pulse);
      batch.drawLine(whiteTex, wu, wv, ox, oy, ox + Math.cos(aMin) * r, oy + Math.sin(aMin) * r, 1.5, hotR, hotG, hotB, 0.92 * pulse);
      batch.drawLine(whiteTex, wu, wv, ox, oy, ox + Math.cos(aMax) * r, oy + Math.sin(aMax) * r, 1.5, hotR, hotG, hotB, 0.92 * pulse);

      // Dashed bisector centerline
      const ux = Math.cos(baseAng);
      const uy = Math.sin(baseAng);
      const stride = 11;
      const offset = (timeSec * 64) % stride;
      for (let d = 8 + offset; d < r - 4; d += stride) {
        const dEnd = Math.min(r - 2, d + 5);
        batch.drawLine(whiteTex, wu, wv, ox + ux * d, oy + uy * d, ox + ux * dEnd, oy + uy * dEnd, 1.3, 1, 0.95, 0.9, 0.85 * pulse);
      }
    }
  }

  private drawPickup(
    batch: SpriteBatch,
    p: PickupState,
    alpha: number,
    pixelSnap: boolean,
    timeSec: number,
  ): void {
    const px = this.interpCoord(p.prevX ?? p.x, p.x, alpha, pixelSnap);
    const py = this.interpCoord(p.prevY ?? p.y, p.y, alpha, pixelSnap);
    const isChest =
      p.kind === 'chest_weapon' || p.kind === 'chest_mod' || p.kind === 'chest_gold';
    const bob = isChest ? 0 : Math.sin(timeSec * 4.8 + p.id * 1.7) * 1.8;
    const isSatchel = p.kind === 'gold' && p.value >= 25;
    const isEnergyAmmo = p.kind === 'ammo' && p.ammoType === 5;
    const wDef =
      p.kind === 'weapon' && p.weaponUniqueId !== undefined
        ? this.resolvers.getWeaponDef?.(p.weaponUniqueId)
        : undefined;

    // Color-coded ground glow pulses beneath every loose pickup (plus upward rarity beam on guns)
    if (!isChest || !p.opened) {
      const white = this.packManager.getWhitePixel();
      const wu = (white.u0 + white.u1) * 0.5;
      const wv = (white.v0 + white.v1) * 0.5;
      const pulse = 0.58 + 0.42 * Math.sin(timeSec * 5.0 + p.id * 1.3);
      let rCol: readonly [number, number, number] = [1.0, 0.84, 0.24];
      let rad = 9.5;
      let fillAlpha = 0.22;
      let ringAlpha = 0.54;

      if (p.kind === 'hp') {
        rCol = [1.0, 0.24, 0.36];
        rad = 10.5;
        fillAlpha = 0.26;
        ringAlpha = 0.62;
      } else if (p.kind === 'gold') {
        rCol = [1.0, 0.84, 0.24];
        rad = isSatchel ? 11.5 : 9.0;
        fillAlpha = isSatchel ? 0.28 : 0.2;
        ringAlpha = isSatchel ? 0.66 : 0.5;
      } else if (p.kind === 'xp') {
        rCol = [0.24, 0.94, 1.0];
        rad = 9.0;
        fillAlpha = 0.24;
        ringAlpha = 0.58;
      } else if (p.kind === 'ammo') {
        rCol = isEnergyAmmo ? [1.0, 0.56, 0.14] : [1.0, 0.72, 0.22];
        rad = 10.5;
        fillAlpha = 0.22;
        ringAlpha = 0.56;
      } else if (p.kind === 'mod') {
        rCol = [0.92, 0.32, 1.0];
        rad = 12.0;
        fillAlpha = 0.28;
        ringAlpha = 0.76;
      } else if (p.kind === 'weapon') {
        const tier = wDef?.weaponTier ?? 1;
        rCol = p.golden
          ? [1.0, 0.84, 0.26]
          : tier >= 5
            ? [1.0, 0.58, 0.2]
            : tier === 4
              ? [0.84, 0.44, 1.0]
              : tier === 3
                ? [0.24, 0.9, 1.0]
                : [0.34, 0.96, 0.64];
        rad = 12.5;
        fillAlpha = 0.26;
        ringAlpha = 0.74;
      } else if (p.kind === 'chest_mod') {
        rCol = [0.86, 0.44, 1.0];
        rad = 14.5;
        fillAlpha = 0.22;
        ringAlpha = 0.64;
      } else {
        rCol = [1.0, 0.82, 0.26];
        rad = 14.5;
        fillAlpha = 0.22;
        ringAlpha = 0.64;
      }

      batch.setBlend('additive');
      batch.drawArcRibbon(
        white.pageTexture,
        wu,
        wv,
        px,
        py + 1,
        0,
        rad * (0.86 + 0.14 * pulse),
        0,
        Math.PI * 2,
        16,
        rCol[0],
        rCol[1],
        rCol[2],
        fillAlpha * pulse,
      );
      batch.drawArcRibbon(
        white.pageTexture,
        wu,
        wv,
        px,
        py + 1,
        Math.max(1, rad - 1.4),
        rad,
        0,
        Math.PI * 2,
        18,
        rCol[0],
        rCol[1],
        rCol[2],
        ringAlpha * pulse,
      );
      // Dual cyan inner counter-shimmer ring for octagonal neon-magenta/cyan rune medallions
      if (p.kind === 'mod') {
        batch.drawArcRibbon(
          white.pageTexture,
          wu,
          wv,
          px,
          py + 1,
          6.8,
          8.0,
          0,
          Math.PI * 2,
          16,
          0.26,
          0.96,
          1.0,
          0.62 * (1.2 - pulse * 0.4),
        );
      }
      // Subtle vertical rarity beacon beam ascending from dropped floor weapons
      if (p.kind === 'weapon') {
        const beamH = p.golden ? 38 : 28;
        const bx = Math.round(px);
        const by = Math.round(py + 1);
        batch.drawQuad(
          white.pageTexture,
          bx - 5,
          by - beamH,
          10,
          beamH,
          white.u0,
          white.v0,
          white.u1,
          white.v1,
          rCol[0],
          rCol[1],
          rCol[2],
          (p.golden ? 0.22 : 0.14) * pulse,
        );
        batch.drawQuad(
          white.pageTexture,
          bx - 1,
          by - beamH - 6,
          2,
          beamH + 6,
          white.u0,
          white.v0,
          white.u1,
          white.v1,
          1.0,
          Math.min(1, rCol[1] + 0.35),
          Math.min(1, rCol[2] + 0.35),
          (p.golden ? 0.56 : 0.38) * pulse,
        );
      }
      batch.setBlend('normal');
    }

    const pulseFrame = Math.floor(timeSec * 3.2 + p.id) % 2;
    let key = 'pickup_gold';
    let fallbackKey: string | null = null;
    let frame = pulseFrame;
    let customSpriteId: number | undefined;
    if (p.kind === 'hp') key = 'pickup_hp';
    else if (p.kind === 'ammo') {
      key = isEnergyAmmo ? 'pickup_power' : 'pickup_ammo';
      if (isEnergyAmmo) fallbackKey = 'pickup_ammo';
    } else if (p.kind === 'gold') {
      key = isSatchel ? 'pickup_satchel' : 'pickup_gold';
      if (isSatchel) {
        fallbackKey = 'pickup_gold';
        frame = 0;
      }
    } else if (p.kind === 'xp') key = 'pickup_xp';
    else if (p.kind === 'weapon') {
      frame = 0;
      if (this.packManager.getMode() === 'custom' && wDef) {
        key = wDef.spriteKey;
        customSpriteId = wDef.spriteId;
      } else if (wDef) {
        key = selectWeaponArchetypeKey(wDef.ammoType, wDef.class, wDef.uniqueId, Boolean(p.golden), wDef.name);
      } else {
        key = p.weaponUniqueId ? `wep_${p.weaponUniqueId}` : 'pickup_weapon';
      }
    } else if (p.kind === 'mod') key = 'pickup_mod';
    else {
      key = 'pickup_chest';
      frame = p.opened ? 1 : 0;
    }
    const sp = fallbackKey
      ? this.packManager.resolveSpriteWithFallback(key, fallbackKey, frame)
      : this.packManager.resolveSprite(key, frame, customSpriteId);
    // Strict integer 1.0 scale for all floor pickups including weapons (zero mixels)
    const drawX = pixelSnap ? Math.round(px) : px;
    const drawY = pixelSnap ? Math.round(py + bob) : py + bob;
    batch.drawSprite(
      sp.pageTexture,
      drawX,
      drawY,
      sp.width,
      sp.height,
      sp.originX,
      sp.originY,
      1.0,
      1.0,
      0,
      sp.u0,
      sp.v0,
      sp.u1,
      sp.v1,
      1, 1, 1, 1,
      0,
      p.golden ? FX_MODE_GOLDEN : FX_MODE_NORMAL
    );
  }

  private drawCompanion(
    batch: SpriteBatch,
    c: CompanionState,
    state: SimState,
    alpha: number,
    pixelSnap: boolean,
    timeSec: number
  ): void {
    const cx = this.interpCoord(c.prevX, c.x, alpha, pixelSnap);
    const cy = this.interpCoord(c.prevY, c.y, alpha, pixelSnap);
    const key = `fx_${c.kind}`;
    const sp = this.packManager.resolveSprite(key, Math.floor(timeSec * 8) % 4);

    // Draw iron chain linking Stellan's Ball of Doom to player
    if (c.kind === 'doom_ball') {
      const white = this.packManager.getWhitePixel();
      const px = this.interpCoord(state.player.prevX, state.player.x, alpha, pixelSnap);
      const py = this.interpCoord(state.player.prevY, state.player.y, alpha, pixelSnap) - 6;
      batch.drawLine(
        white.pageTexture,
        (white.u0 + white.u1) * 0.5,
        (white.v0 + white.v1) * 0.5,
        px, py, cx, cy, 1.5, 0.65, 0.7, 0.78, 0.85
      );
    }

    const rot = c.kind === 'drill' ? c.angle : c.kind === 'whirlpool' || c.kind === 'doom_ball' ? timeSec * 7 : 0;
    batch.drawSprite(
      sp.pageTexture, cx, cy, sp.width, sp.height,
      sp.originX, sp.originY, 1, 1, rot,
      sp.u0, sp.v0, sp.u1, sp.v1, 1, 1, 1, c.kind === 'whirlpool' ? 0.82 : 1
    );
  }

  private drawEnemy(
    batch: SpriteBatch,
    state: SimState,
    e: EnemyState,
    alpha: number,
    pixelSnap: boolean,
    timeSec: number
  ): void {
    const ex = this.interpCoord(e.prevX, e.x, alpha, pixelSnap);
    const ey = this.interpCoord(e.prevY, e.y, alpha, pixelSnap);
    const enemyDef = this.resolvers.getEnemyDef?.(e.defId);
    const bossDef = e.isBoss && e.bossId ? this.resolvers.getBossDef?.(e.bossId) : undefined;

    // Submerged Burrower (`maggotman`, `megamaggot`, `boatcrab`, `ashcrab`, `temple_serpent`):
    // Draw animated moving dirt-trail mound while underground instead of full above-ground sprite.
    if (e.aiState === 'burrowed') {
      const white = this.packManager.getWhitePixel();
      const wu = (white.u0 + white.u1) * 0.5;
      const wv = (white.v0 + white.v1) * 0.5;
      const cx = Math.round(ex);
      const cy = Math.round(ey);
      const jitter = Math.round(Math.sin(timeSec * 30 + e.id) * 1.5);
      batch.drawArcRibbon(white.pageTexture, wu, wv, cx, cy + 2, 0, e.radius + 2, 0, Math.PI * 2, 14, 0.24, 0.16, 0.09, 0.88);
      batch.drawArcRibbon(white.pageTexture, wu, wv, cx, cy + 1, 0, Math.max(4, e.radius - 1), 0, Math.PI * 2, 12, 0.44, 0.31, 0.18, 0.92);
      for (let d = 0; d < 5; d++) {
        const a = (Math.PI * 2 * d) / 5 + timeSec * 5.2 + e.id;
        const r = e.radius * 0.72 + ((d + Math.floor(timeSec * 12)) % 3);
        const dx = Math.round(cx + Math.cos(a) * r);
        const dy = Math.round(cy + Math.sin(a) * r * 0.65 + jitter);
        batch.drawQuad(white.pageTexture, dx - 1, dy - 1, 3, 2, white.u0, white.v0, white.u1, white.v1, 0.66, 0.5, 0.3, 0.94);
      }
      return;
    }

    const whitePx = this.packManager.getWhitePixel();
    const wuPx = (whitePx.u0 + whitePx.u1) * 0.5;
    const wvPx = (whitePx.v0 + whitePx.v1) * 0.5;

    // Loop 1–3 Elite Affix ground halo ring + Healer Buff aura + Loot Goblin golden trail ring (drawn beneath sprite)
    if (!e.isBoss && e.affixes && e.affixes.length > 0) {
      const primaryAffix = e.affixes[0];
      const affixCol =
        primaryAffix === 'shielded'
          ? ([0.0, 0.96, 0.84] as const)
          : primaryAffix === 'vampiric'
            ? ([1.0, 0.16, 0.43] as const)
            : primaryAffix === 'hasted'
              ? ([1.0, 0.9, 0.25] as const)
              : primaryAffix === 'splitter'
                ? ([0.5, 0.93, 0.6] as const)
                : ([1.0, 0.35, 0.37] as const);
      const pulse = 0.72 + 0.28 * Math.sin(timeSec * 10 + e.id * 1.4);
      const ringR = e.radius + 4.5;
      batch.drawArcRibbon(whitePx.pageTexture, wuPx, wvPx, ex, ey + 1, ringR - 2.0, ringR + 1.2, 0, Math.PI * 2, 18, 0.04, 0.02, 0.06, 0.82);
      batch.setBlend('additive');
      batch.drawArcRibbon(whitePx.pageTexture, wuPx, wvPx, ex, ey + 1, ringR - 1.6, ringR + 0.6, 0, Math.PI * 2, 18, affixCol[0], affixCol[1], affixCol[2], 0.88 * pulse);
      if (e.affixes.includes('splitter')) {
        batch.drawArcRibbon(whitePx.pageTexture, wuPx, wvPx, ex, ey + 1, ringR + 1.8, ringR + 3.0, 0, Math.PI * 2, 18, 0.5, 0.95, 0.62, 0.52 * pulse);
      }
      if (e.affixes.includes('hasted')) {
        const backAng = Math.atan2(-e.vy, -e.vx);
        if (Math.hypot(e.vx, e.vy) > 0.2) {
          for (let t = 0; t < 3; t++) {
            const tx = Math.round(ex + Math.cos(backAng) * (5 + t * 4));
            const ty = Math.round(ey - 4 + Math.sin(backAng) * (5 + t * 4));
            batch.drawQuad(whitePx.pageTexture, tx - 1, ty - 1, 2, 2, whitePx.u0, whitePx.v0, whitePx.u1, whitePx.v1, 1.0, 0.94, 0.38, 0.75 - t * 0.2);
          }
        }
      }
      batch.setBlend('normal');
    } else if (!e.isBoss && (e.buffedTicks ?? 0) > 0) {
      batch.setBlend('additive');
      batch.drawArcRibbon(whitePx.pageTexture, wuPx, wvPx, ex, ey + 1, e.radius + 2.0, e.radius + 3.8, 0, Math.PI * 2, 16, 0.14, 0.96, 0.82, 0.65);
      batch.setBlend('normal');
    } else if (!e.isBoss && e.aiState === 'flee') {
      // Shimmering gold loot-goblin sparkle ring & coin dust trail!
      const goldPulse = 0.68 + 0.32 * Math.sin(timeSec * 16 + e.id);
      batch.setBlend('additive');
      batch.drawArcRibbon(whitePx.pageTexture, wuPx, wvPx, ex, ey + 1, e.radius + 2.0, e.radius + 4.2, 0, Math.PI * 2, 16, 1.0, 0.85, 0.16, 0.78 * goldPulse);
      for (let g = 0; g < 3; g++) {
        const a = timeSec * 4.5 + g * 2.1 + e.id;
        const gx = Math.round(ex + Math.cos(a) * (e.radius + 3));
        const gy = Math.round(ey - 5 + Math.sin(a) * (e.radius * 0.6));
        batch.drawQuad(whitePx.pageTexture, gx, gy, 2, 2, whitePx.u0, whitePx.v0, whitePx.u1, whitePx.v1, 1.0, 0.96, 0.56, 0.92);
      }
      batch.setBlend('normal');
    }
    const spriteKey =
      e.isBoss && bossDef
        ? e.bossPhase === 2
          ? bossDef.spritePhase2Key
          : bossDef.spritePhase1Key
        : inferEnemySpriteKey(e, enemyDef);

    const sp = this.packManager.resolveSprite(spriteKey, e.animFrame);

    // Base tint + elemental status tinting (preserve pure raster colors on cactus & training dummy)
    let r = 1.0;
    let g = 1.0;
    let b = 1.0;
    const preservePureRaster =
      this.packManager.getMode() !== 'custom' &&
      this.packManager.isBuiltinRasterLoaded() &&
      (spriteKey === 'enemy_cactus' || spriteKey === 'hub_dummy');
    if (!preservePureRaster && e.tintColor && e.tintColor !== '#ffffff' && !e.isBoss) {
      const tint = parseHexRgb(e.tintColor, [1, 1, 1]);
      r = 0.62 + tint[0] * 0.38;
      g = 0.62 + tint[1] * 0.38;
      b = 0.62 + tint[2] * 0.38;
    }

    if (e.status.freezeTicks > 0) {
      r *= 0.62; g *= 0.94; b = Math.min(1.25, b * 1.25);
    } else if (e.status.burnTicks > 0) {
      const fl = 0.85 + 0.15 * Math.sin(timeSec * 24);
      r = Math.min(1.3, r * 1.25 * fl); g *= 0.68; b *= 0.48;
    } else if (e.status.acidTicks > 0) {
      r *= 0.72; g = Math.min(1.3, g * 1.22); b *= 0.55;
    } else if (e.status.radTicks > 0) {
      r = Math.min(1.25, r * 1.15); g = Math.min(1.28, g * 1.22); b *= 0.45;
    }

    const isWindup = !e.isBoss && e.aiState === 'telegraph' && e.hp > 0;
    let windupProg = 0;
    if (isWindup) {
      const total = Math.max(1, e.telegraphTotal ?? 22);
      windupProg = Math.max(0, Math.min(1, 1 - e.stateTimer / total));
      const pulse = 0.5 + 0.5 * Math.sin(timeSec * 36);
      r = Math.min(1.4, r + 0.25 + windupProg * 0.25);
      g = Math.min(1.3, g + 0.14 + pulse * 0.18);
      b *= 0.65;
    }

    const windupLockFlash = isWindup && windupProg >= 0.7 && Math.floor(e.stateTimer / 2) % 2 === 0;
    const flash = e.hitFlashTicks > 0 ? 1.0 : windupLockFlash ? 0.62 : 0.0;
    const fxMode = e.isBoss && e.bossPhase === 2 ? FX_MODE_OVERDRIVE : FX_MODE_NORMAL;
    const scaleX = e.facing < 0 ? -1 : 1;
    const drawAlpha = e.isBossDecoy ? 0.62 + 0.16 * Math.sin(timeSec * 28 + e.id) : 1.0;

    batch.drawSprite(
      sp.pageTexture,
      ex,
      ey,
      sp.width,
      sp.height,
      sp.originX,
      sp.originY,
      scaleX,
      1,
      0,
      sp.u0,
      sp.v0,
      sp.u1,
      sp.v1,
      e.isBossDecoy ? Math.min(1.25, r * 0.85 + 0.25) : r,
      e.isBossDecoy ? Math.min(1.25, g * 0.9 + 0.2) : g,
      e.isBossDecoy ? Math.min(1.35, b * 1.15 + 0.35) : b,
      drawAlpha,
      flash,
      fxMode
    );

    // Loki holographic decoy horizontal scanline shimmer bars
    if (e.isBossDecoy) {
      batch.setBlend('additive');
      const scanY = Math.round(ey - sp.height + (((timeSec * 42 + e.id * 7) % Math.max(8, sp.height))));
      batch.drawQuad(whitePx.pageTexture, Math.round(ex - e.radius), scanY, Math.round(e.radius * 2), 2, whitePx.u0, whitePx.v0, whitePx.u1, whitePx.v1, 0.78, 0.56, 1.0, 0.76);
      batch.drawArcRibbon(whitePx.pageTexture, wuPx, wvPx, ex, ey - sp.height * 0.45, e.radius + 1, e.radius + 2.8, 0, Math.PI * 2, 16, 0.65, 0.95, 1.0, 0.42);
      batch.setBlend('normal');
    }

    // Directional Frontal Shield Arc (`viking_shieldbearer` / Shieldmaiden):
    // Unmistakable gleaming iron/cyan curved shield facing aimAngle ± frontalShieldArc
    if (!e.isBoss && (e.frontalShieldArc ?? 0) > 0) {
      const broken = (e.frontalShieldBrokenTicks ?? 0) > 0;
      const shR = e.radius + 5.5;
      const shY = ey - sp.height * 0.36;
      const halfArc = e.frontalShieldArc ?? 1.05;
      if (!broken) {
        const a0 = e.aimAngle - halfArc;
        const a1 = e.aimAngle + halfArc;
        batch.drawArcRibbon(whitePx.pageTexture, wuPx, wvPx, ex, shY, shR - 2.4, shR + 2.0, a0, a1, 14, 0.04, 0.08, 0.16, 0.92);
        batch.setBlend('additive');
        batch.drawArcRibbon(whitePx.pageTexture, wuPx, wvPx, ex, shY, shR - 1.5, shR + 1.2, a0, a1, 14, 0.28, 0.74, 1.0, 0.88);
        batch.drawArcRibbon(whitePx.pageTexture, wuPx, wvPx, ex, shY, shR - 0.5, shR + 0.7, a0 + 0.1, a1 - 0.1, 12, 0.88, 0.98, 1.0, 0.96);
        batch.setBlend('normal');
      } else {
        // Broken guard spark flicker showing open punish window
        const flick = 0.4 + 0.6 * Math.abs(Math.sin(timeSec * 24 + e.id));
        batch.setBlend('additive');
        batch.drawArcRibbon(whitePx.pageTexture, wuPx, wvPx, ex, shY, shR - 1.0, shR + 0.5, e.aimAngle - 0.45, e.aimAngle - 0.15, 4, 0.6, 0.9, 1.0, 0.35 * flick);
        batch.drawArcRibbon(whitePx.pageTexture, wuPx, wvPx, ex, shY, shR - 1.0, shR + 0.5, e.aimAngle + 0.15, e.aimAngle + 0.45, 4, 0.6, 0.9, 1.0, 0.35 * flick);
        batch.setBlend('normal');
      }
    }

    // Rechargeable `shielded` Loop 1–3 Elite energy bubble shell
    if (!e.isBoss && (e.shieldHp ?? 0) > 0 && (e.maxShieldHp ?? 0) > 0) {
      const shRatio = Math.max(0.25, e.shieldHp! / e.maxShieldHp!);
      const shY = ey - sp.height * 0.42;
      const shR = e.radius + 5.2;
      batch.setBlend('additive');
      batch.drawArcRibbon(whitePx.pageTexture, wuPx, wvPx, ex, shY, 0, shR, 0, Math.PI * 2, 16, 0.0, 0.92, 0.88, 0.14 * shRatio);
      batch.drawArcRibbon(whitePx.pageTexture, wuPx, wvPx, ex, shY, shR - 1.5, shR + 0.5, 0, Math.PI * 2, 18, 0.28, 0.98, 0.94, 0.82 * shRatio);
      batch.setBlend('normal');
    }

    // Crisp overhead HP bar for living damaged combat enemies (never draw empty 0 px bars on dead/decorative entities)
    const isCombatTarget =
      e.defId === 'training_dummy' ||
      (enemyDef
        ? enemyDef.contactDamage > 0 ||
          enemyDef.projectileDamage > 0 ||
          Boolean(enemyDef.splitsOnDeath)
        : true);
    let hasHpBar = false;
    if (!e.isBoss && isCombatTarget && e.hp > 0 && e.hp < e.maxHp && e.maxHp > 0) {
      const white = this.packManager.getWhitePixel();
      const bw = Math.max(14, Math.min(26, Math.round(e.radius * 2)));
      const fillW = computeEnemyHpFillWidth(e.hp, e.maxHp, bw);
      if (fillW > 0) {
        hasHpBar = true;
        const bx = Math.round(ex - bw * 0.5);
        const by = Math.round(ey - sp.height - 2);
        batch.drawQuad(white.pageTexture, bx - 1, by - 1, bw + 2, 4, white.u0, white.v0, white.u1, white.v1, 0.03, 0.02, 0.06, 0.96);
        batch.drawQuad(white.pageTexture, bx, by, bw, 2, white.u0, white.v0, white.u1, white.v1, 0.16, 0.07, 0.11, 0.92);
        batch.drawQuad(white.pageTexture, bx, by, fillW, 2, white.u0, white.v0, white.u1, white.v1, 1.0, 0.18, 0.28, 1.0);
      }
    }

    // Crisp 1x pixel-art Elite Affix pips above head / HP bar (and thin cyan shield bar if `shielded`)
    if (!e.isBoss && e.affixes && e.affixes.length > 0) {
      const pipSize = 4;
      const gap = 2;
      const totalW = e.affixes.length * pipSize + (e.affixes.length - 1) * gap;
      const startX = Math.round(ex - totalW * 0.5);
      const pipY = Math.round(ey - sp.height - (hasHpBar ? 9 : 6));
      for (let aIdx = 0; aIdx < e.affixes.length; aIdx++) {
        const af = e.affixes[aIdx];
        const px = startX + aIdx * (pipSize + gap);
        const c =
          af === 'shielded'
            ? ([0.0, 0.96, 0.84] as const)
            : af === 'vampiric'
              ? ([1.0, 0.16, 0.43] as const)
              : af === 'hasted'
                ? ([1.0, 0.9, 0.25] as const)
                : af === 'splitter'
                  ? ([0.5, 0.93, 0.6] as const)
                  : ([1.0, 0.35, 0.37] as const);
        batch.drawQuad(whitePx.pageTexture, px - 1, pipY - 1, pipSize + 2, pipSize + 2, whitePx.u0, whitePx.v0, whitePx.u1, whitePx.v1, 0.03, 0.02, 0.06, 0.96);
        batch.drawQuad(whitePx.pageTexture, px, pipY, pipSize, pipSize, whitePx.u0, whitePx.v0, whitePx.u1, whitePx.v1, c[0], c[1], c[2], 1.0);
        batch.drawQuad(whitePx.pageTexture, px + 1, pipY + 1, 2, 1, whitePx.u0, whitePx.v0, whitePx.u1, whitePx.v1, 1.0, 1.0, 1.0, 0.82);
      }
    }

    // Entangler web snare rings binding snared enemies
    if ((e.status.snareTicks ?? 0) > 0) {
      const white = this.packManager.getWhitePixel();
      const wu = (white.u0 + white.u1) * 0.5;
      const wv = (white.v0 + white.v1) * 0.5;
      const wr = e.radius + 4;
      batch.setBlend('additive');
      batch.drawArcRibbon(white.pageTexture, wu, wv, ex, ey - 3, wr - 1.4, wr, 0, Math.PI * 2, 16, 0.86, 0.66, 1.0, 0.82);
      batch.drawArcRibbon(white.pageTexture, wu, wv, ex, ey - 3, Math.max(2, wr * 0.55 - 1), wr * 0.55, 0, Math.PI * 2, 12, 0.96, 0.92, 1.0, 0.65);
      for (let s = 0; s < 4; s++) {
        const a = (Math.PI * 0.25) * s + timeSec * 0.6;
        batch.drawLine(
          white.pageTexture, wu, wv,
          ex - Math.cos(a) * wr, ey - 3 - Math.sin(a) * wr,
          ex + Math.cos(a) * wr, ey - 3 + Math.sin(a) * wr,
          1.0, 0.92, 0.82, 1.0, 0.58,
        );
      }
      batch.setBlend('normal');
    }

    // Crisp 1x-pixel pre-fire windup '!' glyph, dashed pixel aim-line & white-red glint flash star
    if (isWindup) {
      const white = this.packManager.getWhitePixel();
      const wu = (white.u0 + white.u1) * 0.5;
      const wv = (white.v0 + white.v1) * 0.5;
      const locked = windupProg >= 0.7;
      const glintPulse = 0.55 + 0.45 * Math.sin(timeSec * 42 + e.id);
      const tr = 1.0;
      const tg = locked ? 0.96 : 0.36;
      const tb = locked ? 0.88 : 0.24;
      const ix = Math.round(ex) - 1;
      const iy = Math.round(ey - sp.height - (hasHpBar ? 14 : 11));
      batch.drawQuad(white.pageTexture, ix - 1, iy - 1, 4, 6, white.u0, white.v0, white.u1, white.v1, 0.04, 0.02, 0.05, 0.96);
      batch.drawQuad(white.pageTexture, ix, iy, 2, 4, white.u0, white.v0, white.u1, white.v1, 1.0, locked ? 0.96 : 0.32, locked ? 0.72 : 0.22, 1.0);
      batch.drawQuad(white.pageTexture, ix - 1, iy + 5, 4, 4, white.u0, white.v0, white.u1, white.v1, 0.04, 0.02, 0.05, 0.96);
      batch.drawQuad(white.pageTexture, ix, iy + 6, 2, 2, white.u0, white.v0, white.u1, white.v1, 1.0, locked ? 0.96 : 0.32, locked ? 0.72 : 0.22, 1.0);
      if (!e.bossTelegraph) {
        const mx = Math.round(ex + Math.cos(e.aimAngle) * (e.radius + 3));
        const my = Math.round(ey - sp.height * 0.42 + Math.sin(e.aimAngle) * (e.radius + 3));
        const isSpread =
          e.defId === 'bandit_shotgunner' ||
          enemyDef?.archetype === 'mimic' ||
          e.defId === 'mil_artillery' ||
          e.defId === 'supertorch' ||
          e.defId === 'shrine_sentinel';
        const maxRay = enemyDef?.archetype === 'giant' ? 175 : isSpread ? 145 : 195;
        const drawAimRay = (ang: number, alphaScale: number, solidCore: boolean) => {
          const hit = this.raycastLaser(state, mx, my, ang, maxRay, true);
          const rdx = hit.x - mx;
          const rdy = hit.y - my;
          const len = Math.hypot(rdx, rdy);
          if (len < 6) return;
          const ux = rdx / len;
          const uy = rdy / len;
          const baseA = (locked ? 0.88 : 0.48 + windupProg * 0.32) * alphaScale;
          // Crisp dark hairline shadow underneath dashed sightline so it reads over bright canyon sand
          batch.drawLine(white.pageTexture, wu, wv, mx, my + 1, hit.x, hit.y + 1, locked && solidCore ? 2.4 : 1.6, 0.08, 0.01, 0.03, baseA * 0.52);
          if (locked && solidCore) {
            batch.drawLine(white.pageTexture, wu, wv, mx, my, hit.x, hit.y, 2.0, 1.0, 0.2, 0.26, 0.86 * glintPulse);
            batch.drawLine(white.pageTexture, wu, wv, mx, my, hit.x, hit.y, 1.0, 1.0, 0.96, 0.92, 0.92 * glintPulse);
          } else {
            const stride = 9;
            const offset = (timeSec * 52) % stride;
            for (let d = offset; d < len - 2; d += stride) {
              const dEnd = Math.min(len, d + 5);
              batch.drawLine(
                white.pageTexture,
                wu,
                wv,
                mx + ux * d,
                my + uy * d,
                mx + ux * dEnd,
                my + uy * dEnd,
                1.3,
                1.0,
                locked ? 0.86 : 0.28,
                locked ? 0.72 : 0.22,
                baseA,
              );
            }
          }
        };
        drawAimRay(e.aimAngle, 1.0, true);
        if (isSpread) {
          drawAimRay(e.aimAngle - 0.21, 0.56, false);
          drawAimRay(e.aimAngle + 0.21, 0.56, false);
        }
        // Bright 4-point white-red pixel muzzle glint flash expanding toward discharge
        const arm = locked ? Math.round(5 + glintPulse * 3) : Math.round(3 + windupProg * 2);
        batch.drawLine(white.pageTexture, wu, wv, mx - arm, my, mx + arm, my, locked ? 2.0 : 1.4, 1.0, 0.22, 0.28, 0.94);
        batch.drawLine(white.pageTexture, wu, wv, mx, my - arm, mx, my + arm, locked ? 2.0 : 1.4, 1.0, 0.22, 0.28, 0.94);
        const innerArm = Math.max(2, Math.round(arm * 0.6));
        batch.drawLine(white.pageTexture, wu, wv, mx - innerArm, my, mx + innerArm, my, 1.0, tr, tg, tb, 1.0);
        batch.drawLine(white.pageTexture, wu, wv, mx, my - innerArm, mx, my + innerArm, 1.0, tr, tg, tb, 1.0);
        batch.drawQuad(white.pageTexture, mx - 1, my - 1, 2, 2, white.u0, white.v0, white.u1, white.v1, 1.0, 1.0, 1.0, 1.0);
      }
    }
  }

  private drawPlayerAndWeapons(
    batch: SpriteBatch,
    state: SimState,
    alpha: number,
    pixelSnap: boolean,
    timeSec: number
  ): void {
    const p = state.player;
    const px = this.interpCoord(p.prevX, p.x, alpha, pixelSnap);
    const py = this.interpCoord(p.prevY, p.y, alpha, pixelSnap);
    const white = this.packManager.getWhitePixel();
    const wu = (white.u0 + white.u1) * 0.5;
    const wv = (white.v0 + white.v1) * 0.5;

    const activeWeapon = p.weapons[p.activeSlot] ?? p.weapons[0];
    const secondaryWeapon = p.weapons[p.activeSlot === 0 ? 1 : 0];
    const activeDef = this.resolvers.getWeaponDef?.(activeWeapon.uniqueId);
    const secondaryDef = secondaryWeapon ? this.resolvers.getWeaponDef?.(secondaryWeapon.uniqueId) : undefined;

    // Smooth Bifrost materialization during port-in (~0.65s) and hatch dive-in shrink during port-out
    const rt = state.screenMode === 'combat' ? state.roomTransition : null;
    let transAlpha = 1.0;
    let transScaleX = 1.0;
    let transScaleY = 1.0;
    let transFlash = 0.0;
    if (rt?.phase === 'port_in') {
      const t = Math.max(0, Math.min(1, rt.ticksElapsed / Math.max(1, rt.durationTicks)));
      const matT = Math.max(0, Math.min(1, (t - 0.1) / 0.68));
      transAlpha = matT;
      transScaleX = 0.72 + 0.28 * matT;
      transScaleY = 1.32 - 0.32 * matT;
      transFlash = Math.pow(1 - matT, 1.4) * 0.92;
    } else if (rt?.phase === 'port_out') {
      const t = Math.max(0, Math.min(1, rt.ticksElapsed / Math.max(1, rt.durationTicks)));
      const diveT = Math.max(0, Math.min(1, (t - 0.08) / 0.68));
      transAlpha = 1 - diveT;
      transScaleX = 1 - 0.55 * diveT;
      transScaleY = 1 + 0.35 * diveT;
      transFlash = diveT * 0.85;
    }

    // 1. Stashed Secondary Weapon on Outcast's Back (cleanly proportioned for 34x34 heroes!)
    if (secondaryWeapon && transAlpha > 0.04) {
      const offX = (secondaryDef?.stashedOffset?.x ?? -6) * p.facing;
      const offY = (secondaryDef?.stashedOffset?.y ?? -13);
      const stashSp = this.resolveWeaponSprite(secondaryWeapon, secondaryDef);
      batch.drawSprite(
        stashSp.pageTexture,
        px + offX,
        py + offY,
        stashSp.width,
        stashSp.height,
        stashSp.originX,
        stashSp.originY,
        p.facing * transScaleX,
        transScaleY,
        p.facing > 0 ? -2.25 : 2.25,
        stashSp.u0,
        stashSp.v0,
        stashSp.u1,
        stashSp.v1,
        0.82,
        0.82,
        0.88,
        (p.isInvisible ? 0.35 : 0.95) * transAlpha,
        transFlash,
        secondaryWeapon.golden ? FX_MODE_GOLDEN : FX_MODE_NORMAL,
      );
    }

    // 2. Outcast Sprite with Skin Tint, Ghost Walk Stealth Alpha, Hit Flash & I-Frame Blink
    const outcastKey = `outcast_${p.outcastId}`;
    const sp = this.packManager.resolveSprite(outcastKey, p.animFrame);
    const skinDef = this.resolvers.getSkinDef?.(p.skinId);
    const skinTint = skinDef?.paletteSwap?.[0]
      ? parseHexRgb(skinDef.paletteSwap[0], SKIN_TINTS[p.skinId] ?? [1, 1, 1])
      : (SKIN_TINTS[p.skinId] ?? [1, 1, 1]);

    const blinkAlpha = !rt && p.iframes > 0 && Math.floor(p.iframes / 3) % 2 === 0 ? 0.55 : 1.0;
    const alphaOut = (p.isInvisible ? 0.38 : blinkAlpha) * transAlpha;
    const flash = p.hitFlashTicks > 0 ? 1.0 : transFlash;
    const fxMode = p.powerActiveTicks > 0 ? FX_MODE_OVERDRIVE : FX_MODE_NORMAL;

    // Power overdrive ground aura ring
    if (p.powerActiveTicks > 0) {
      batch.drawArcRibbon(
        white.pageTexture, wu, wv,
        px, py - 4, 12, 14.5, 0, Math.PI * 2, 20,
        1.0, 0.85, 0.28, 0.65 + 0.25 * Math.sin(timeSec * 16)
      );
    }

    if (alphaOut > 0.03) {
      batch.drawSprite(
        sp.pageTexture,
        px,
        py,
        sp.width,
        sp.height,
        sp.originX,
        sp.originY,
        (p.facing < 0 ? -1 : 1) * transScaleX,
        transScaleY,
        0,
        sp.u0,
        sp.v0,
        sp.u1,
        sp.v1,
        0.5 + skinTint[0] * 0.5,
        0.5 + skinTint[1] * 0.5,
        0.5 + skinTint[2] * 0.5,
        alphaOut,
        flash,
        fxMode
      );
    }

    // Leifi Horn Shield / Invulnerability energy bubble
    if (p.isInvulnerable || p.shield > 0) {
      const col = p.isInvulnerable ? ([0.35, 0.95, 1.0] as const) : ([0.45, 0.75, 1.0] as const);
      batch.drawArcRibbon(
        white.pageTexture, wu, wv,
        px, py - 8, 12.5, 14.2, 0, Math.PI * 2, 22,
        col[0], col[1], col[2], p.isInvulnerable ? 0.82 : 0.38
      );
    }

    // 3. Active Held Weapon (chunky hand mount at py - 11, sub-tick interpolated aim & recoil kick)
    const drawAim = pixelSnap
      ? p.aimAngle
      : lerpAngleShortest(p.prevAimAngle ?? p.aimAngle, p.aimAngle, alpha);
    const handX = px + Math.cos(drawAim) * 5;
    const handY = py - 11 + Math.sin(drawAim) * 3;
    const aimLeft = Math.cos(drawAim) < 0;
    const kick = this.interpCoord(
      activeWeapon.prevRecoilOffset ?? activeWeapon.recoilOffset ?? 0,
      activeWeapon.recoilOffset || 0,
      alpha,
      pixelSnap,
    );
    const interpRecAngDeg = this.interpCoord(
      activeWeapon.prevRecoilAngle ?? activeWeapon.recoilAngle ?? 0,
      activeWeapon.recoilAngle || 0,
      alpha,
      pixelSnap,
    );
    const recAng = interpRecAngDeg * (aimLeft ? 1 : -1) * (Math.PI / 180);
    const drawAngle = drawAim + recAng;
    const wx = handX - Math.cos(drawAim) * kick;
    const wy = handY - Math.sin(drawAim) * kick;

    // Laser Sight beam (reads computed effectiveStats.laserSight so mod_scope works!) + active mod signifiers
    const effectiveStats = activeDef
      ? computeEffectiveWeaponStats(
          activeDef,
          activeWeapon.mods,
          activeWeapon.golden,
          state.skillRanks,
          state.player.outcastId,
          activeWeapon.overclockLevel ?? 0,
          state.player.weaponTemperBonus ?? 0,
        )
      : null;
    const activeArch = activeDef ? resolveWeaponArchetype(activeDef) : 'standard';

    // Magnet Pull subtle swirling indigo-cyan vortex ring around hero
    if ((effectiveStats?.magnetPullCount ?? 0) > 0) {
      const stacks = effectiveStats!.magnetPullCount;
      batch.setBlend('additive');
      for (let ring = 0; ring < Math.min(3, stacks); ring++) {
        const rr = 16 + ring * 7 + Math.sin(timeSec * 6 + ring) * 1.8;
        const rot = timeSec * (2.6 + ring * 0.9);
        batch.drawArcRibbon(white.pageTexture, wu, wv, px, py - 5, rr - 1.2, rr, rot, rot + Math.PI * 1.15, 14, 0.34, 0.58, 1.0, 0.34);
        batch.drawArcRibbon(white.pageTexture, wu, wv, px, py - 5, rr - 1.2, rr, rot + Math.PI, rot + Math.PI * 2.15, 14, 0.52, 0.34, 1.0, 0.34);
      }
      batch.setBlend('normal');
    }

    // Diegetic Charge-Release Ring (PROTON BOW & Charge-Slam Hammers/Meteor), Spin-Up RPM Ring, & Overheat Ring
    if (isChargeReleaseArchetype(activeArch) && (activeWeapon.chargeRatio ?? 0) > 0.04) {
      const ch = Math.max(0, Math.min(1, activeWeapon.chargeRatio ?? 0));
      const isBow = activeArch === 'charge_bow';
      const fullPulse = ch >= 0.98 ? 0.78 + 0.22 * Math.sin(timeSec * 36) : 0.85;
      batch.setBlend('additive');
      batch.drawArcRibbon(
        white.pageTexture, wu, wv,
        px, py - 6, 13.5, 16.0, -Math.PI * 0.5, -Math.PI * 0.5 + Math.PI * 2 * ch, 20,
        isBow ? 0.24 : 1.0,
        isBow ? 0.96 : 0.68,
        isBow ? 1.0 : 0.22,
        fullPulse,
      );
      if (ch >= 0.98) {
        batch.drawArcRibbon(white.pageTexture, wu, wv, px, py - 6, 15.5, 17.2, 0, Math.PI * 2, 20, 1.0, 0.98, 0.86, 0.72 * fullPulse);
      }
      batch.setBlend('normal');
    } else if (activeDef && activeDef.windupMax > 0 && !isChargeReleaseArchetype(activeArch) && activeWeapon.windup > 0.08) {
      const wuFrac = Math.max(0, Math.min(1, activeWeapon.windup));
      batch.setBlend('additive');
      batch.drawArcRibbon(white.pageTexture, wu, wv, px, py - 6, 12.5, 14.2, -Math.PI * 0.5, -Math.PI * 0.5 + Math.PI * 2 * wuFrac, 16, 1.0, 0.78, 0.2, 0.62);
      batch.setBlend('normal');
    }
    if (activeWeapon.overheat > 0.22) {
      const heat = Math.max(0, Math.min(1, activeWeapon.overheat));
      const pulse = heat > 0.75 ? 0.62 + 0.38 * Math.sin(timeSec * 28) : 0.72;
      batch.setBlend('additive');
      batch.drawArcRibbon(white.pageTexture, wu, wv, wx, wy, 5.5, 7.2, -Math.PI * 0.5, -Math.PI * 0.5 + Math.PI * 2 * heat, 14, 1.0, 0.24 * (1 - heat * 0.6), 0.14, pulse);
      batch.setBlend('normal');
    }
    if ((effectiveStats?.cursedGlassMult ?? 1) > 1) {
      batch.setBlend('additive');
      batch.drawArcRibbon(white.pageTexture, wu, wv, wx, wy, 6.2, 7.6, timeSec * 4, timeSec * 4 + Math.PI * 1.4, 12, 1.0, 0.16, 0.44, 0.52);
      batch.setBlend('normal');
    }

    if (effectiveStats?.laserSight || activeDef?.laserSight) {
      const hit = this.raycastLaser(state, wx, wy, drawAim, 300);
      batch.setBlend('additive');
      batch.drawLine(white.pageTexture, wu, wv, wx, wy, hit.x, hit.y, 2.4, 1.0, 0.12, 0.22, 0.28);
      batch.drawLine(white.pageTexture, wu, wv, wx, wy, hit.x, hit.y, 1.0, 1.0, 0.24, 0.34, 0.85);
      batch.drawQuad(white.pageTexture, hit.x - 2, hit.y - 2, 4, 4, white.u0, white.v0, white.u1, white.v1, 1.0, 0.38, 0.46, 0.96);
      batch.drawQuad(white.pageTexture, hit.x - 1, hit.y - 1, 2, 2, white.u0, white.v0, white.u1, white.v1, 1.0, 0.95, 0.96, 1.0);
      batch.setBlend('normal');
    }

    const wepSp = this.resolveWeaponSprite(activeWeapon, activeDef);
    if (alphaOut > 0.03) {
      batch.drawSprite(
        wepSp.pageTexture,
        wx,
        wy,
        wepSp.width,
        wepSp.height,
        wepSp.originX,
        wepSp.originY,
        transScaleX,
        (aimLeft ? -1 : 1) * transScaleY,
        drawAngle,
        wepSp.u0,
        wepSp.v0,
        wepSp.u1,
        wepSp.v1,
        1,
        1,
        1,
        alphaOut,
        transFlash,
        activeWeapon.golden ? FX_MODE_GOLDEN : FX_MODE_NORMAL
      );
    }

    // Muzzle Flash sprite when flashTicks > 0 (cleanly scaled & barrel-offset for Custom Pack!)
    if (activeWeapon.flashTicks > 0) {
      const mf = this.packManager.resolveSprite('fx_muzzle_flash', activeWeapon.flashTicks % 3);
      const isCustomFlash = mf.sourcePack === 'custom';
      const flashScale = isCustomFlash ? 0.50 : 0.95;
      const barrelTip = Math.max(10, wepSp.width - wepSp.originX + 2);
      const forwardOffset = isCustomFlash ? mf.width * flashScale * 0.45 + 3 : 1;
      const mx = wx + Math.cos(drawAngle) * (barrelTip + forwardOffset);
      const my = wy + Math.sin(drawAngle) * (barrelTip + forwardOffset);
      batch.setBlend('additive');
      batch.drawSprite(
        mf.pageTexture,
        mx, my, mf.width, mf.height,
        mf.originX, mf.originY,
        flashScale, flashScale, drawAngle,
        mf.u0, mf.v0, mf.u1, mf.v1,
        1, 0.94, 0.76, 1
      );
      batch.setBlend('normal');
    }
  }

  private resolveWeaponSprite(wep: WeaponInstance, def?: WeaponDef): ResolvedSprite {
    // In Custom Pack mode, resolve exact weapon uniqueId / spriteId directly first
    if (this.packManager.getMode() === 'custom') {
      return this.packManager.resolveSprite(
        def?.spriteKey ?? `wep_${wep.uniqueId}`,
        0,
        def?.spriteId
      );
    }
    // In Built-In mode, match exact class/ammo archetype + golden tint variant
    if (def) {
      const archKey = selectWeaponArchetypeKey(def.ammoType, def.class, def.uniqueId, wep.golden, def.name);
      return this.packManager.resolveSprite(archKey, 0);
    }
    return this.packManager.resolveSprite(`wep_${wep.uniqueId}`, 0);
  }

  private raycastLaser(
    state: SimState,
    ox: number,
    oy: number,
    angle: number,
    maxDist: number,
    blockCrates = false
  ): { x: number; y: number } {
    const dx = Math.cos(angle);
    const dy = Math.sin(angle);
    const map = state.map;
    const ts = map.tileSize || TILE_SIZE;
    const step = 4;
    for (let d = 8; d <= maxDist; d += step) {
      const x = ox + dx * d;
      const y = oy + dy * d;
      const tx = Math.floor(x / ts);
      const ty = Math.floor(y / ts);
      if (tx < 0 || ty < 0 || tx >= map.width || ty >= map.height) {
        return { x, y };
      }
      const k = map.tiles[ty * map.width + tx] as TileKind;
      if (k === TileKind.WallDestructible || k === TileKind.WallBedrock || (blockCrates && k === TileKind.CoverCrate)) {
        return { x, y };
      }
    }
    return { x: ox + dx * maxDist, y: oy + dy * maxDist };
  }

  private drawPixelText(
    batch: SpriteBatch,
    text: string,
    cx: number,
    y: number,
    scale: number,
    r: number,
    g: number,
    b: number,
    a: number,
    centered = true,
    outlinePx = 1,
    pillBg = false
  ): void {
    const fontTex = this.packManager.getFontTexture();
    if (!fontTex) return;
    // Enforce crisp integer scale >= 1 on NEAREST bitmap text so pixel columns never drop
    const intScale = Math.max(1, Math.round(scale));
    const atlas = getBuiltinFontAtlas();
    const upper = text.toUpperCase();
    const measured = centered || pillBg ? measurePixelText(upper, intScale) : { width: 0, height: 0 };
    const startX = Math.round(centered ? cx - measured.width * 0.5 : cx);
    const drawY = Math.round(y);

    if (pillBg && measured.width > 0) {
      const white = this.packManager.getWhitePixel();
      const padX = 3;
      const padY = 2;
      const bx = startX - padX;
      const by = drawY - padY;
      const bw = Math.round(measured.width) + padX * 2;
      const bh = Math.round(measured.height) + padY * 2;
      batch.drawQuad(white.pageTexture, bx - 1, by - 1, bw + 2, bh + 2, white.u0, white.v0, white.u1, white.v1, 0.0, 0.0, 0.02, a * 0.86);
      batch.drawQuad(white.pageTexture, bx, by, bw, bh, white.u0, white.v0, white.u1, white.v1, 0.04, 0.05, 0.08, a * 0.78);
    }

    const drawPass = (ox: number, oy: number, pr: number, pg: number, pb: number, pa: number) => {
      let cursorX = startX + ox;
      for (let i = 0; i < upper.length; i++) {
        const ch = upper[i];
        const glp = atlas.glyphs[ch] ?? atlas.glyphs[' '];
        if (ch !== ' ') {
          batch.drawQuad(
            fontTex,
            cursorX,
            drawY + oy,
            glp.w * intScale,
            glp.h * intScale,
            glp.u0,
            glp.v0,
            glp.u1,
            glp.v1,
            pr,
            pg,
            pb,
            pa
          );
        }
        cursorX += glp.advance * intScale;
      }
    };

    if (outlinePx > 0) {
      const rad = Math.min(2, Math.round(outlinePx));
      for (let dy = -rad; dy <= rad; dy++) {
        for (let dx = -rad; dx <= rad; dx++) {
          if (dx === 0 && dy === 0) continue;
          if (rad === 2 && Math.abs(dx) === 2 && Math.abs(dy) === 2) continue;
          drawPass(dx, dy, 0.01, 0.02, 0.05, a);
        }
      }
    }
    drawPass(0, 0, r, g, b, a);
  }

  // --------------------------------------------------------------------------
  // PASS 5 IMPLEMENTATION (Dynamic 2D Additive Lighting & Emissives FBO)
  // --------------------------------------------------------------------------

  private renderPass5Lighting(
    state: SimState,
    biome: BiomePalette,
    settings: RenderSettings,
    alpha: number,
    viewLeft: number,
    viewTop: number,
    viewW: number,
    viewH: number,
    timeSec: number
  ): void {
    const gl = this.gl!;
    const shaders = this.shaders!;
    const batch = this.batch!;

    if (!settings.lightingEnabled) {
      // Exact 1:1 unlit pass-through blit sceneFbo -> litFbo
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.sceneFbo!.fbo);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.litFbo!.fbo);
      gl.blitFramebuffer(
        0,
        0,
        LOGICAL_WIDTH,
        LOGICAL_HEIGHT,
        0,
        0,
        LOGICAL_WIDTH,
        LOGICAL_HEIGHT,
        gl.COLOR_BUFFER_BIT,
        gl.NEAREST,
      );
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
      return;
    }

    // 5A. Render linear premultiplied additive point lights (`gl.blendFunc(ONE, ONE)`)
    // encoded at `1 / LIGHTMAP_RANGE` (0.5x) so RGBA8 preserves `[0.0, 2.0]` glow headroom.
    const invRange = 1 / LIGHTMAP_RANGE;
    let hasBoss = state.activeBossId !== null || state.enemies.some((e) => e.isBoss && e.hp > 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.lightFbo!.fbo);
    gl.viewport(0, 0, LOGICAL_WIDTH, LOGICAL_HEIGHT);
    const amb = biome.ambientColor;
    let ambR: number;
    let ambG: number;
    let ambB: number;
    if (state.screenMode === 'hub') {
      // Cool twilight Nordic slate so warm amber braziers, cyan Bifrost & emerald shrines pop richly
      ambR = 0.62;
      ambG = 0.67;
      ambB = 0.76;
    } else if (hasBoss && state.screenMode === 'combat') {
      ambR = Math.min(0.68, Math.max(0.54, amb[0] * 0.94));
      ambG = Math.min(0.70, Math.max(0.56, amb[1] * 0.96));
      ambB = Math.min(0.74, Math.max(0.58, amb[2] * 1.0));
    } else {
      // Sunlit/readable combat floor so lighting ON enriches & lifts focal zones above OFF (never muddies Act 1)
      ambR = Math.min(0.84, Math.max(0.66, amb[0] * 1.06));
      ambG = Math.min(0.82, Math.max(0.66, amb[1] * 1.06));
      ambB = Math.min(0.84, Math.max(0.68, amb[2] * 1.08));
    }
    gl.clearColor(ambR * invRange, ambG * invRange, ambB * invRange, 1.0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    batch.begin(shaders.light, this.worldProj, timeSec, 'additive_one');

    // Player warm focal key light + Outcast Power overdrive aura
    const px = this.interpCoord(state.player.prevX, state.player.x, alpha, settings.pixelSnap60);
    const py = this.interpCoord(state.player.prevY, state.player.y, alpha, settings.pixelSnap60);
    if (state.screenMode === 'hub') {
      batch.drawLight(px, py - 10, 128, 0.96, 0.96, 1.0, 0.42, 1.75, 0);
    } else {
      batch.drawLight(px, py - 10, 172, 1.0, 0.94, 0.84, 0.48, 1.65, 0);
    }
    if (state.player.powerActiveTicks > 0) {
      batch.drawLight(px, py - 10, 132, 1.0, 0.82, 0.28, 0.82, 1.55, 2.2);
    }
    if (state.screenMode === 'combat' && state.roomTransition) {
      const rt = state.roomTransition;
      const t = Math.max(0, Math.min(1, rt.ticksElapsed / Math.max(1, rt.durationTicks)));
      const env = rt.phase === 'port_in' ? Math.max(0, 1 - t * 0.9) : Math.sin(t * Math.PI);
      const portOutLx =
        rt.destination === 'hub' ? (state.map.hubReturnX ?? state.map.exitX) : state.map.exitX;
      const portOutLy =
        rt.destination === 'hub' ? (state.map.hubReturnY ?? state.map.exitY) : state.map.exitY;
      const lx = rt.phase === 'port_out' ? portOutLx : px;
      const ly = rt.phase === 'port_out' ? portOutLy : py - 10;
      if (rt.phase === 'port_in') {
        batch.drawLight(lx, ly, 196, 0.26, 0.94, 1.0, 1.25 * env, 1.45, 0.5);
        batch.drawLight(lx, ly - 52, 148, 0.34, 0.92, 1.0, 0.92 * env, 1.6, 1.1);
        batch.drawLight(lx, ly + 2, 92, 1.0, 0.86, 0.36, 1.05 * env, 2.0, 1.9);
      } else {
        batch.drawLight(lx, ly, 184, 0.22, 1.0, 0.64, 1.25 * env, 1.45, 0.7);
        batch.drawLight(lx, ly - 44, 132, 0.85, 1.0, 0.54, 0.85 * env, 1.7, 1.4);
      }
    }

    // Active projectiles vivid multi-radius colored glow pools on floors & nearby walls (sub-tick interpolated)
    for (let i = 0; i < state.projectiles.length; i++) {
      const pr = state.projectiles[i];
      if (pr.projKind === 'beam_marker') continue;
      const prx = this.interpCoord(pr.prevX, pr.x, alpha, settings.pixelSnap60);
      const pry = this.interpCoord(pr.prevY, pr.y, alpha, settings.pixelSnap60);
      const col = parseHexRgb(pr.color, pr.owner === 'enemy' ? [1.0, 0.24, 0.30] : [1.0, 0.84, 0.36]);
      const isHotPlayer =
        pr.explosiveTier > 0 ||
        pr.burnTier > 0 ||
        pr.acidTier > 0 ||
        pr.freezeTier > 0 ||
        pr.radioactiveTier > 0 ||
        pr.lightningTier > 0 ||
        pr.damageType === 2;
      const rad = pr.owner === 'enemy' ? 50 : pr.explosiveTier > 0 ? 78 : isHotPlayer ? 58 : 48;
      const intensity = pr.owner === 'enemy' ? 0.82 : isHotPlayer ? 0.88 : 0.72;
      batch.drawLight(prx, pry, rad, col[0], col[1], col[2], intensity, 1.65, pr.id * 0.37);
      if (pr.owner === 'enemy' || pr.owner === 'frost' || isHotPlayer) {
        batch.drawLight(
          prx,
          pry,
          rad * 0.36,
          col[0] * 0.55 + 0.45,
          col[1] * 0.55 + 0.45,
          col[2] * 0.55 + 0.45,
          0.62,
          2.25,
          0,
        );
      }
    }

    // Glowing Enemy accents & multi-radius Boss core reactors (sub-tick interpolated)
    let fenrirP2Active = false;
    for (let i = 0; i < state.enemies.length; i++) {
      const e = state.enemies[i];
      const ex = this.interpCoord(e.prevX, e.x, alpha, settings.pixelSnap60);
      const ey = this.interpCoord(e.prevY, e.y, alpha, settings.pixelSnap60);
      if (e.isBoss) {
        hasBoss = true;
        const isP2 = e.bossPhase === 2;
        if (e.bossId === 'fenrir' && isP2) {
          fenrirP2Active = true;
          batch.drawLight(ex, ey - 10, 242, 1.0, 0.36, 0.06, 1.12, 1.35, e.id + 0.3);
          batch.drawLight(ex, ey - 14, 132, 1.0, 0.58, 0.12, 0.96, 1.65, e.id + 0.7);
          batch.drawLight(ex, ey - 20, 64, 1.0, 0.90, 0.40, 1.08, 2.2, e.id + 1.1);
        } else if (e.bossId === 'krunked' && isP2) {
          batch.drawLight(ex, ey - 12, 218, 1.0, 0.16, 0.38, 0.96, 1.4, e.id + 0.2);
          batch.drawLight(ex, ey - 20, 78, 1.0, 0.58, 0.26, 0.92, 2.1, e.id + 0.9);
        } else {
          const bDef = e.bossId ? this.resolvers.getBossDef?.(e.bossId) : undefined;
          const bc = parseHexRgb(
            isP2 ? bDef?.phase2Color : bDef?.accentColor,
            isP2 ? [1.0, 0.40, 0.18] : [0.36, 0.94, 0.82],
          );
          batch.drawLight(ex, ey - 14, isP2 ? 176 : 138, bc[0], bc[1], bc[2], isP2 ? 0.92 : 0.68, 1.52, e.id);
          batch.drawLight(ex, ey - 22, isP2 ? 62 : 48, 1.0, Math.min(1, bc[1] + 0.38), Math.min(1, bc[2] + 0.32), isP2 ? 0.76 : 0.54, 2.05, e.id + 1);
        }
      } else {
        if (e.aiState === 'burrowed') continue;
        if (e.defId !== 'training_dummy') {
          batch.drawLight(ex, ey - 10, 26, 1.0, 0.42, 0.28, 0.28, 2.2, e.id * 0.5);
        }
        if (e.affixes && e.affixes.length > 0) {
          const af = e.affixes[0];
          const ac =
            af === 'shielded'
              ? ([0.0, 0.96, 0.84] as const)
              : af === 'vampiric'
                ? ([1.0, 0.16, 0.43] as const)
                : af === 'hasted'
                  ? ([1.0, 0.9, 0.25] as const)
                  : af === 'splitter'
                    ? ([0.5, 0.93, 0.6] as const)
                    : ([1.0, 0.35, 0.37] as const);
          batch.drawLight(ex, ey - 6, 52, ac[0], ac[1], ac[2], 0.58, 1.7, e.id * 0.6);
        }
        if ((e.frontalShieldArc ?? 0) > 0 && (e.frontalShieldBrokenTicks ?? 0) <= 0) {
          const sx = ex + Math.cos(e.aimAngle) * (e.radius + 5);
          const sy = ey - 6 + Math.sin(e.aimAngle) * (e.radius + 5);
          batch.drawLight(sx, sy, 38, 0.28, 0.78, 1.0, 0.54, 1.8, e.id);
        }
        if (e.tetherTargetId && (e.tetherTicks ?? 0) > 0) {
          batch.drawLight(ex, ey - 8, 56, 0.12, 0.96, 0.82, 0.64, 1.65, e.id);
        }
        if (e.aiState === 'flee') {
          batch.drawLight(ex, ey - 6, 54, 1.0, 0.86, 0.22, 0.68, 1.75, e.id);
        }
        if (e.isBossDecoy) {
          batch.drawLight(ex, ey - 8, 46, 0.74, 0.46, 1.0, 0.55, 1.75, e.id);
        }
        if (e.aiState === 'telegraph') {
          const mx = ex + Math.cos(e.aimAngle) * (e.radius + 4);
          const my = ey - 10 + Math.sin(e.aimAngle) * (e.radius + 4);
          batch.drawLight(mx, my, 46, 1.0, 0.28, 0.24, 0.82, 1.85, e.id * 0.9);
        }
        if (e.status.burnTicks > 0) batch.drawLight(ex, ey - 6, 48, 1.0, 0.48, 0.14, 0.74, 1.75, e.id);
        if (e.status.freezeTicks > 0) batch.drawLight(ex, ey - 6, 44, 0.36, 0.92, 1.0, 0.68, 1.75, 0);
        if (e.status.acidTicks > 0 || e.status.radTicks > 0) {
          batch.drawLight(ex, ey - 6, 44, 0.56, 1.0, 0.24, 0.66, 1.75, 0);
        }
      }
    }

    // Warm dual-radius flame-lit Boss Arena corner braziers (matches animated fire bowls!)
    if (hasBoss && state.screenMode === 'combat') {
      const ts = state.map.tileSize || TILE_SIZE;
      const acc = biome.accentGlow;
      const warmMix = fenrirP2Active ? 0.92 : 0.84;
      const brR = 1.0 * warmMix + acc[0] * (1 - warmMix);
      const brG = 0.50 * warmMix + acc[1] * (1 - warmMix);
      const brB = 0.12 * warmMix + acc[2] * (1 - warmMix);
      const braziers = getBossArenaBrazierCoords(state.map.width, state.map.height, ts);
      for (let b = 0; b < braziers.length; b++) {
        const [bx, by] = braziers[b];
        batch.drawLight(bx, by - 8, 178, brR, brG, brB, fenrirP2Active ? 1.08 : 0.92, 1.42, b * 1.3 + 0.7);
        batch.drawLight(bx, by - 14, 52, 1.0, 0.72, 0.22, 0.68, 2.2, b * 1.9 + 0.4);
      }
    }

    // Pickups & Chests color-coded glint pools (sub-tick interpolated)
    for (let i = 0; i < state.pickups.length; i++) {
      const pk = state.pickups[i];
      const pkx = this.interpCoord(pk.prevX ?? pk.x, pk.x, alpha, settings.pixelSnap60);
      const pky = this.interpCoord(pk.prevY ?? pk.y, pk.y, alpha, settings.pixelSnap60);
      const isChest = pk.kind === 'chest_weapon' || pk.kind === 'chest_mod' || pk.kind === 'chest_gold';
      const c =
        pk.kind === 'hp'
          ? ([1.0, 0.24, 0.36] as const)
          : pk.kind === 'gold' || pk.kind === 'chest_gold' || pk.kind === 'chest_weapon' || pk.golden
            ? ([1.0, 0.84, 0.24] as const)
            : pk.kind === 'xp'
              ? ([0.24, 0.94, 1.0] as const)
              : pk.kind === 'ammo'
                ? pk.ammoType === 5
                  ? ([0.28, 0.94, 1.0] as const)
                  : pk.ammoType === 4
                    ? ([1.0, 0.56, 0.14] as const)
                    : ([1.0, 0.72, 0.22] as const)
                : pk.kind === 'weapon'
                  ? ([0.34, 0.94, 0.88] as const)
                  : ([0.92, 0.34, 1.0] as const);
      const lightR = isChest ? 48 : pk.kind === 'weapon' || pk.kind === 'mod' ? 40 : pk.kind === 'gold' && pk.value >= 25 ? 36 : 30;
      const intensity = isChest || pk.kind === 'weapon' || pk.kind === 'mod' ? 0.52 : 0.42;
      batch.drawLight(pkx, pky, lightR, c[0], c[1], c[2], intensity, 1.9, pk.id * 0.4);
    }

    // Frost Crystals icy glare
    for (let i = 0; i < state.freezeStorm.crystals.length; i++) {
      const cr = state.freezeStorm.crystals[i];
      batch.drawLight(cr.x, cr.y - 8, 70, 0.36, 0.94, 1.0, 0.78, 1.7, cr.id);
    }

    // Dynamic HDR lights for active player elemental floor puddles, beams, lightning arcs & warp flashes
    if (state.weaponHazards && state.weaponHazards.length > 0) {
      for (let i = 0; i < state.weaponHazards.length; i++) {
        const hz = state.weaponHazards[i];
        if (hz.roomNodeId !== state.currentNodeId) continue;
        const fade = Math.min(1, hz.lifeTicks / 25);
        const c = parseHexRgb(hz.color, [1.0, 0.48, 0.12]);
        batch.drawLight(hz.x, hz.y, hz.radius * 2.5, c[0], c[1], c[2], 0.68 * fade, 1.65, hz.id * 0.7);
      }
    }
    if (state.weaponBeams && state.weaponBeams.length > 0) {
      for (let i = 0; i < state.weaponBeams.length; i++) {
        const bm = state.weaponBeams[i];
        if (bm.roomNodeId !== state.currentNodeId) continue;
        const fade = Math.max(0.2, bm.lifeTicks / Math.max(1, bm.maxLifeTicks));
        const c = parseHexRgb(bm.color, [0.22, 0.96, 1.0]);
        for (let s = 0; s < bm.segments.length; s++) {
          const seg = bm.segments[s];
          const mx = (seg.x0 + seg.x1) * 0.5;
          const my = (seg.y0 + seg.y1) * 0.5;
          batch.drawLight(mx, my, 82, c[0], c[1], c[2], 0.75 * fade, 1.6, bm.id + s);
          batch.drawLight(seg.x1, seg.y1, 56, c[0], c[1], c[2], 0.92 * fade, 1.9, bm.id + s + 5);
        }
      }
    }
    if (state.weaponLightningArcs && state.weaponLightningArcs.length > 0) {
      for (let i = 0; i < state.weaponLightningArcs.length; i++) {
        const ar = state.weaponLightningArcs[i];
        if (ar.roomNodeId !== state.currentNodeId) continue;
        const fade = Math.max(0.2, ar.lifeTicks / Math.max(1, ar.maxLifeTicks));
        const c = parseHexRgb(ar.color, [0.36, 0.9, 1.0]);
        batch.drawLight((ar.x0 + ar.x1) * 0.5, (ar.y0 + ar.y1) * 0.5, 74, c[0], c[1], c[2], 0.82 * fade, 1.7, ar.id);
      }
    }

    // Dynamic HDR lights for active hostile enemy hazards (dimmed during warmup before full lethal glow)
    if (state.enemyHazards && state.enemyHazards.length > 0) {
      for (let i = 0; i < state.enemyHazards.length; i++) {
        const hz = state.enemyHazards[i];
        if (hz.roomNodeId !== state.currentNodeId || hz.lifeTicks <= 0) continue;
        const c = parseHexRgb(hz.color, [0.55, 0.95, 0.2]);
        if (hz.kind === 'mortar' || hz.kind === 'volatile_nova') {
          const prog = Math.max(0, Math.min(1, 1 - hz.lifeTicks / Math.max(1, hz.maxLifeTicks)));
          batch.drawLight(hz.x, hz.y, hz.radius * 1.5, c[0], c[1], c[2], 0.22 + prog * 0.45, 1.7, hz.id);
        } else {
          const elapsed = Math.max(0, hz.maxLifeTicks - hz.lifeTicks);
          const isWarmup = elapsed <= hz.warmupTicks;
          const fade = Math.min(1, hz.lifeTicks / 24);
          batch.drawLight(hz.x, hz.y, hz.radius * (isWarmup ? 1.4 : 2.3), c[0], c[1], c[2], isWarmup ? 0.2 : 0.62 * fade, 1.65, hz.id * 0.7);
        }
      }
    }

    // Multi-radius HDR dynamic lights along Boss active flame/frost lanes, strikes, beams, ice pillars, scythes & shockwaves
    if (state.bossHazards) {
      const { flameLanes, strikes, beams, pillars, scythes, shockwaves } = state.bossHazards;
      for (let i = 0; i < flameLanes.length; i++) {
        const fl = flameLanes[i];
        const elapsed = Math.max(0, fl.maxLifeTicks - fl.lifeTicks);
        const isWarmup = elapsed <= FLAME_LANE_WARMUP_TICKS;
        const fade = Math.min(1, fl.lifeTicks / 24);
        const c = parseHexRgb(fl.color, [1.0, 0.42, 0.12]);
        for (let s = 0; s <= 3; s++) {
          const frac = s / 3;
          const lx = fl.x0 + (fl.x1 - fl.x0) * frac;
          const ly = fl.y0 + (fl.y1 - fl.y0) * frac;
          if (isWarmup) {
            batch.drawLight(lx, ly, 46, c[0], c[1] * 0.85, c[2] * 0.65, 0.18, 1.45, fl.id + s);
          } else {
            batch.drawLight(lx, ly, 84, c[0], c[1] * 0.92, c[2] * 0.75, 0.66 * fade, 1.62, fl.id + s);
            batch.drawLight(lx, ly, 30, 1.0, Math.min(1, c[1] + 0.35), Math.min(1, c[2] + 0.24), 0.54 * fade, 2.2, fl.id + s + 3);
          }
        }
      }
      for (let i = 0; i < strikes.length; i++) {
        const st = strikes[i];
        const sc = parseHexRgb(st.color, [1.0, 0.14, 0.24]);
        const prog = Math.max(0, Math.min(1, 1 - st.ticksLeft / Math.max(1, st.maxTicks)));
        batch.drawLight(st.x, st.y, st.radius * 1.65, sc[0], sc[1], sc[2], 0.24 + prog * 0.42, 1.85, st.id);
      }
      for (let i = 0; i < beams.length; i++) {
        const bm = beams[i];
        const elapsed = Math.max(0, bm.maxLifeTicks - bm.lifeTicks);
        const isWarmup = elapsed <= BEAM_WARMUP_TICKS;
        const c = parseHexRgb(bm.color, bm.phase2 ? [1.0, 0.14, 0.38] : [1.0, 0.86, 0.22]);
        const end = computeBossBeamEndpoint(state.map, bm.originX, bm.originY, bm.angle, bm.length);
        const beamLen = Math.max(16, Math.hypot(end.x - bm.originX, end.y - bm.originY));
        const ux = (end.x - bm.originX) / beamLen;
        const uy = (end.y - bm.originY) / beamLen;
        if (isWarmup) {
          batch.drawLight(bm.originX, bm.originY, 56, c[0], c[1], c[2], 0.24, 1.5, bm.id);
          for (let d = 68; d <= beamLen; d += 96) {
            const bx = bm.originX + ux * d;
            const by = bm.originY + uy * d;
            batch.drawLight(bx, by, 44, c[0], c[1], c[2], 0.15, 1.4, bm.id + d * 0.01);
          }
          continue;
        }
        for (let d = 0; d <= beamLen; d += 68) {
          const bx = bm.originX + ux * d;
          const by = bm.originY + uy * d;
          batch.drawLight(bx, by, 108, c[0], c[1], c[2], 0.88, 1.55, bm.id + d * 0.01);
          batch.drawLight(bx, by, 34, 1.0, Math.min(1, c[1] + 0.42), Math.min(1, c[2] + 0.36), 0.72, 2.25, 0);
        }
        batch.drawLight(end.x, end.y, 76, c[0], c[1], c[2], 0.96, 1.7, bm.id + 9);
      }
      if (pillars) {
        for (let i = 0; i < pillars.length; i++) {
          const pl = pillars[i];
          if (pl.hp <= 0) continue;
          const pc = parseHexRgb(pl.color, [0.28, 0.86, 0.98]);
          const isWarmup = pl.warmupTicks > 0;
          batch.drawLight(pl.x, pl.y - 10, isWarmup ? 42 : 76, pc[0], pc[1], pc[2], isWarmup ? 0.2 : 0.68, 1.7, pl.id);
        }
      }
      if (scythes) {
        for (let i = 0; i < scythes.length; i++) {
          const sc = scythes[i];
          const c = parseHexRgb(sc.color, [1.0, 0.08, 0.45]);
          const isWarmup = sc.elapsedTicks <= sc.warmupTicks;
          batch.drawLight(sc.x, sc.y, isWarmup ? 48 : 96, c[0], c[1], c[2], isWarmup ? 0.22 : 0.9, 1.65, sc.id);
        }
      }
      if (shockwaves) {
        for (let i = 0; i < shockwaves.length; i++) {
          const sw = shockwaves[i];
          const c = parseHexRgb(sw.color, [1.0, 0.3, 0.2]);
          const isWarmup = sw.elapsedTicks <= sw.warmupTicks;
          if (isWarmup) {
            batch.drawLight(sw.x, sw.y, 58, c[0], c[1], c[2], 0.22, 1.5, sw.id);
          } else {
            const fade = Math.max(0.2, 1 - (sw.elapsedTicks - sw.warmupTicks) / Math.max(1, sw.activeTicks));
            for (let k = 0; k < 4; k++) {
              const a = (Math.PI * 0.5) * k;
              batch.drawLight(sw.x + Math.cos(a) * sw.radius, sw.y + Math.sin(a) * sw.radius, 64, c[0], c[1], c[2], 0.64 * fade, 1.65, sw.id + k);
            }
          }
        }
      }
    }

    // Lighthouse-bright Emerald Exit / END RUN & Always-Active Training Return-to-Hub Floor Hatch beacon lights
    if (state.screenMode === 'combat' && state.map.hubReturnX !== undefined && state.map.hubReturnY !== undefined) {
      batch.drawLight(state.map.hubReturnX, state.map.hubReturnY, 178, 0.14, 0.98, 0.58, 0.96, 1.5, 0.7);
      batch.drawLight(state.map.hubReturnX, state.map.hubReturnY, 72, 0.42, 1.0, 0.76, 0.88, 1.92, 0.35);
      batch.drawLight(state.map.hubReturnX, state.map.hubReturnY - 46, 108, 0.18, 0.98, 0.62, 0.5, 1.4, 1.1);
    }
    if (state.map.exitUnlocked && state.screenMode === 'combat') {
      const isEndRun = state.map.exitKind === 'end_run';
      const lR = isEndRun ? 1.0 : 0.14;
      const lG = isEndRun ? 0.86 : 1.0;
      const lB = isEndRun ? 0.3 : 0.6;
      const clearFlare = 1 + Math.min(1, (state.areaClearBeatTicks ?? 0) / 33) * 0.45;
      batch.drawLight(state.map.exitX, state.map.exitY, 224 * clearFlare, lR, lG, lB, 1.15, 1.48, 1.0);
      batch.drawLight(state.map.exitX, state.map.exitY, 96, lR * 0.5 + 0.5, 1.0, lB * 0.5 + 0.5, 1.02, 1.98, 0.4);
      batch.drawLight(state.map.exitX, state.map.exitY, 44, 0.82, 1.0, 0.9, 0.92, 2.35, 0.2);
      batch.drawLight(state.map.exitX, state.map.exitY - 56, 134, lR, lG, lB, 0.64, 1.42, 1.5);
    }

    // Hub Landmarks cohesive dual-radius pools + 4 warm amber-orange courtyard fire braziers
    if (state.screenMode === 'hub') {
      const ts = state.map.tileSize || TILE_SIZE;
      for (let b = 0; b < HUB_BRAZIER_TILES.length; b++) {
        const [bx, by] = HUB_BRAZIER_TILES[b];
        batch.drawLight(bx * ts, by * ts - 6, 162, 1.0, 0.48, 0.12, 0.84, 1.42, b + 0.5);
        batch.drawLight(bx * ts, by * ts - 12, 48, 1.0, 0.72, 0.22, 0.62, 2.2, b + 1.7);
      }

      for (let i = 0; i < state.hubInteractables.length; i++) {
        const it = state.hubInteractables[i];
        const ly = it.id === 'bifrost' ? it.y + 10 : it.y - 12;
        if (it.id === 'bifrost') {
          batch.drawLight(it.x, ly, 166, 0.12, 0.84, 1.0, 0.78, 1.48, i + 1);
          batch.drawLight(it.x, ly, 66, 0.36, 0.94, 1.0, 0.46, 2.1, i + 4);
        } else if (it.id === 'loki') {
          batch.drawLight(it.x, ly, 114, 0.14, 0.94, 0.46, 0.62, 1.54, i + 1);
          batch.drawLight(it.x, ly - 4, 40, 0.34, 1.0, 0.62, 0.42, 2.25, i + 5);
        } else if (it.id === 'skill_tree') {
          batch.drawLight(it.x, ly - 8, 140, 0.22, 0.94, 0.44, 0.64, 1.46, i + 1);
          batch.drawLight(it.x, ly - 16, 50, 0.38, 1.0, 0.54, 0.36, 2.15, i + 6);
        } else if (it.id === 'training_dummy') {
          // Warm ambient torch/lantern bounce balancing the dim bottom-right Training Dummy corner
          batch.drawLight(it.x + 18, it.y + 18, 174, 1.0, 0.62, 0.24, 0.58, 1.38, 3.2);
          batch.drawLight(it.x, ly + 2, 82, 1.0, 0.74, 0.36, 0.36, 1.75, 4.1);
        } else {
          const hc =
            it.id === 'jotunn_matic'
              ? ([0.22, 0.88, 1.0] as const)
              : it.id === 'modifiers'
                ? ([0.78, 0.34, 1.0] as const)
                : it.id === 'weapondex'
                  ? ([1.0, 0.74, 0.30] as const)
                  : ([1.0, 0.24, 0.34] as const);
          const intensity = it.id === 'weapondex' ? 0.48 : 0.58;
          batch.drawLight(it.x, ly, 100, hc[0], hc[1], hc[2], intensity, 1.58, i + 1);
          batch.drawLight(it.x, ly - 4, 36, hc[0] * 0.75 + 0.25, hc[1] * 0.75 + 0.25, hc[2] * 0.75 + 0.25, intensity * 0.46, 2.25, i + 7);
        }
      }
    }

    // Sampled glowing Lava, Acid, Spore Vents, Shock Grids, EMP Barrels & Cracked Secret Walls within viewport
    const artFam = resolveBiomeArtFamily(state.screenMode === 'hub' ? 'hub' : state.map.biomeId);
    {
      const map = state.map;
      const ts = map.tileSize || TILE_SIZE;
      const minTx = Math.max(0, Math.floor(viewLeft / ts));
      const maxTx = Math.min(map.width - 1, Math.ceil((viewLeft + viewW) / ts));
      const minTy = Math.max(0, Math.floor(viewTop / ts));
      const maxTy = Math.min(map.height - 1, Math.ceil((viewTop + viewH) / ts));
      for (let ty = minTy; ty <= maxTy; ty++) {
        for (let tx = minTx; tx <= maxTx; tx++) {
          const tk = map.tiles[ty * map.width + tx] as TileKind;
          if (tk === TileKind.Lava && ((tx + ty) & 1) === 0) {
            batch.drawLight(tx * ts + 8, ty * ts + 8, 66, 1.0, 0.40, 0.10, 0.72, 1.8, tx + ty);
            batch.drawLight(tx * ts + 8, ty * ts + 8, 24, 1.0, 0.78, 0.26, 0.52, 2.25, tx - ty);
          } else if (
            tk === TileKind.PitOrWater &&
            ((tx + ty) & 1) === 0 &&
            (artFam === 'sewer' || artFam === 'forest' || artFam === 'darkcity')
          ) {
            batch.drawLight(tx * ts + 8, ty * ts + 8, 52, 0.38, 0.98, 0.26, 0.58, 1.9, tx + ty);
          } else if (tk === TileKind.SporeVent) {
            const sp = getSporeVentPhase(state.tick, tx, ty);
            if (sp !== 'dormant') {
              batch.drawLight(tx * ts + 8, ty * ts + 8, sp === 'active' ? 68 : 42, 0.52, 1.0, 0.24, sp === 'active' ? 0.78 : 0.42, 1.7, tx + ty);
            }
          } else if (tk === TileKind.ShockGrid) {
            const gp = getShockGridPhase(state.tick, tx, ty);
            if (gp !== 'dormant') {
              batch.drawLight(
                tx * ts + 8,
                ty * ts + 8,
                gp === 'active' ? 64 : 38,
                gp === 'active' ? 0.24 : 1.0,
                gp === 'active' ? 0.92 : 0.76,
                gp === 'active' ? 1.0 : 0.24,
                gp === 'active' ? 0.82 : 0.36,
                1.7,
                tx - ty,
              );
            }
          } else if (tk === TileKind.EmpBarrel) {
            batch.drawLight(tx * ts + 8, ty * ts + 8, 58, 0.22, 0.88, 1.0, 0.68, 1.7, tx + ty);
          } else if (tk === TileKind.CrackedSecretWall) {
            batch.drawLight(tx * ts + 8, ty * ts + 4, 48, 1.0, 0.82, 0.28, 0.52, 1.6, tx + ty);
          }
        }
      }
      if (state.waveState?.mode === 'infinite' && state.waveState.awaitingNextWave) {
        batch.drawLight(state.waveState.nextWaveX, state.waveState.nextWaveY, 132, 0.76, 0.38, 1.0, 0.86, 1.5, 1.2);
      }
      if (state.shrineState && !state.shrineState.resolved) {
        batch.drawLight(state.shrineState.altarX, state.shrineState.altarY, 165, 1.0, 0.74, 0.28, 0.92, 1.45, 0.8);
      }
    }

    // Transient Muzzle Flashes, Explosions, Level-Ups, Boss Phase Shifts (wide bounce + hot HDR bloom core)
    for (let i = 0; i < this.flashLights.length; i++) {
      const fl = this.flashLights[i];
      if (!fl.active) continue;
      const t = fl.life / fl.maxLife;
      const rad = fl.radius * (0.7 + 0.3 * t);
      batch.drawLight(fl.x, fl.y, rad, fl.r, fl.g, fl.b, fl.intensity * t, 1.55, 0);
      batch.drawLight(
        fl.x,
        fl.y,
        rad * 0.40,
        fl.r * 0.72 + 0.28,
        fl.g * 0.72 + 0.28,
        fl.b * 0.72 + 0.28,
        fl.intensity * t * 0.50,
        2.25,
        0,
      );
    }

    batch.flush();

    // Signature biome atmospheric grading & subtle world-space canyon floor tonal cohesion
    let gradeR = 1.0;
    let gradeG = 1.0;
    let gradeB = 1.0;
    let rimR = 0.0;
    let rimG = 0.0;
    let rimB = 0.0;
    let rimA = 0.0;
    let floorBreakup = 0.022;
    if (state.screenMode === 'hub') {
      gradeR = 0.99; gradeG = 1.00; gradeB = 1.03;
      rimR = 0.09; rimG = 0.21; rimB = 0.35; rimA = 0.13;
      floorBreakup = 0.018;
    } else if (fenrirP2Active) {
      gradeR = 1.03; gradeG = 0.99; gradeB = 0.94;
      rimR = 0.52; rimG = 0.19; rimB = 0.07; rimA = 0.15;
      floorBreakup = 0.024;
    } else if (artFam === 'jotunheim') {
      gradeR = 0.97; gradeG = 1.01; gradeB = 1.05;
      rimR = 0.14; rimG = 0.36; rimB = 0.60; rimA = 0.13;
      floorBreakup = 0.024;
    } else if (artFam === 'helheim') {
      gradeR = 1.00; gradeG = 0.97; gradeB = 1.04;
      rimR = 0.28; rimG = 0.11; rimB = 0.44; rimA = 0.15;
      floorBreakup = 0.024;
    } else if (state.act === 3 || artFam === 'muspelheim') {
      gradeR = 1.04; gradeG = 0.97; gradeB = 0.95;
      rimR = 0.52; rimG = 0.13; rimB = 0.11; rimA = 0.16;
      floorBreakup = 0.024;
    } else if (state.act === 2 || artFam === 'sewer' || artFam === 'forest' || artFam === 'darkcity') {
      gradeR = 0.96; gradeG = 1.03; gradeB = 0.97;
      rimR = 0.10; rimG = 0.42; rimB = 0.22; rimA = 0.14;
      floorBreakup = 0.028;
    } else {
      // Act 1 Canyon / Desert / Dunes: warm dusty amber-dusk rim & gentle macro tonal breakup
      gradeR = 1.04; gradeG = 1.00; gradeB = 0.94;
      rimR = 0.58; rimG = 0.29; rimB = 0.11; rimA = 0.14;
      floorBreakup = 0.056;
    }

    // 5B. Composite sceneFbo * lightFbo + pixel-stepped HDR bloom + biome mood grade -> litFbo
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.litFbo!.fbo);
    gl.viewport(0, 0, LOGICAL_WIDTH, LOGICAL_HEIGHT);
    gl.disable(gl.BLEND);
    gl.useProgram(shaders.lightingComposite.program);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.sceneFbo!.tex);
    gl.uniform1i(shaders.lightingComposite.uniforms.uSceneTex, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.lightFbo!.tex);
    gl.uniform1i(shaders.lightingComposite.uniforms.uLightTex, 1);
    gl.uniform2f(shaders.lightingComposite.uniforms.uWorldOrigin, viewLeft, viewTop);
    gl.uniform2f(shaders.lightingComposite.uniforms.uWorldSize, viewW, viewH);
    gl.uniform3f(shaders.lightingComposite.uniforms.uGradeTint, gradeR, gradeG, gradeB);
    gl.uniform4f(shaders.lightingComposite.uniforms.uRimGrade, rimR, rimG, rimB, rimA);
    gl.uniform1f(shaders.lightingComposite.uniforms.uFloorBreakup, floorBreakup);
    gl.bindVertexArray(this.emptyVao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  // --------------------------------------------------------------------------
  // PASS 6 IMPLEMENTATION (Post FX + Crisp Nearest-Neighbor Aspect Upscaler)
  // --------------------------------------------------------------------------

  private renderPass6PostFx(
    _state: SimState,
    settings: RenderSettings,
    timeSec: number,
    viewLeft: number,
    viewTop: number,
    viewW: number,
    viewH: number,
    shakeX: number,
    shakeY: number,
    frostIntensity: number,
    snowIntensity: number,
    lowHpPulse = 0,
    powerGlow = 0,
    subpixelOffsetX = 0,
    subpixelOffsetY = 0
  ): void {
    const gl = this.gl!;
    const shaders = this.shaders!;

    // Clear full backing canvas to dark letterbox bars
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(0.02, 0.02, 0.035, 1.0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    // Draw crisp 16:9 aspect-preserving upscaled viewport
    const vp = this.glViewport;
    gl.viewport(vp.x, vp.y, vp.width, vp.height);
    gl.disable(gl.BLEND);
    gl.useProgram(shaders.postFx.program);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.litFbo!.tex);
    gl.uniform1i(shaders.postFx.uniforms.uTex, 0);
    gl.uniform2f(shaders.postFx.uniforms.uResolution, LOGICAL_WIDTH, LOGICAL_HEIGHT);
    gl.uniform1f(shaders.postFx.uniforms.uTime, timeSec);
    gl.uniform2f(shaders.postFx.uniforms.uShakeOffset, shakeX, shakeY);
    gl.uniform1f(shaders.postFx.uniforms.uPixelSnap, settings.pixelSnap60 ? 1.0 : 0.0);
    gl.uniform2f(shaders.postFx.uniforms.uSubpixelOffset, subpixelOffsetX, subpixelOffsetY);
    const isTitle = _state.screenMode === 'title';
    gl.uniform1f(shaders.postFx.uniforms.uFrostIntensity, isTitle ? 0 : frostIntensity);
    gl.uniform1f(shaders.postFx.uniforms.uSnowIntensity, isTitle ? 0 : snowIntensity);
    gl.uniform1f(shaders.postFx.uniforms.uDamageFlash, isTitle ? 0 : this.damageFlash);
    gl.uniform1f(shaders.postFx.uniforms.uHealFlash, isTitle ? 0 : this.healFlash);
    gl.uniform1f(shaders.postFx.uniforms.uLowHpPulse, isTitle ? 0 : lowHpPulse);
    gl.uniform1f(shaders.postFx.uniforms.uPowerGlow, isTitle ? 0 : powerGlow);

    // Pack active radial shockwaves converted to FBO UV space (Y inverted for GL UV)
    let swCount = 0;
    for (let i = 0; i < this.shockwaves.length; i++) {
      const sw = this.shockwaves[i];
      if (!sw.active) continue;
      const uvX = (sw.worldX - viewLeft) / viewW;
      const uvY = 1.0 - (sw.worldY - viewTop) / viewH;
      const fade = sw.life / sw.maxLife;
      const base = swCount * 4;
      this.shockwaveUniformData[base] = uvX;
      this.shockwaveUniformData[base + 1] = uvY;
      this.shockwaveUniformData[base + 2] = sw.radius;
      this.shockwaveUniformData[base + 3] = sw.strength * fade;
      swCount++;
    }
    gl.uniform1i(shaders.postFx.uniforms.uShockwaveCount, swCount);
    gl.uniform4fv(shaders.postFx.uniforms.uShockwaves, this.shockwaveUniformData);

    gl.bindVertexArray(this.emptyVao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindVertexArray(null);
  }

  private spawnPulseRing(
    x: number,
    y: number,
    startRadius: number,
    endRadius: number,
    thickness: number,
    r: number,
    g: number,
    b: number,
    maxLife: number,
  ): void {
    for (let i = 0; i < this.pulseRings.length; i++) {
      const pr = this.pulseRings[i];
      if (!pr.active) {
        pr.active = true;
        pr.x = x;
        pr.y = y;
        pr.startRadius = startRadius;
        pr.endRadius = endRadius;
        pr.thickness = thickness;
        pr.r = r;
        pr.g = g;
        pr.b = b;
        pr.life = maxLife;
        pr.maxLife = maxLife;
        return;
      }
    }
  }

  private interpCoord(prev: number, curr: number, alpha: number, pixelSnap: boolean): number {
    const val = prev + (curr - prev) * alpha;
    return pixelSnap ? Math.round(val) : val;
  }

  dispose(): void {
    const gl = this.gl;
    if (!gl) return;
    const freeFbo = (t: FboTarget | null) => {
      if (!t) return;
      gl.deleteFramebuffer(t.fbo);
      gl.deleteTexture(t.tex);
    };
    freeFbo(this.sceneFbo);
    freeFbo(this.decalFboA);
    freeFbo(this.decalFboB);
    freeFbo(this.shadowFbo);
    freeFbo(this.lightFbo);
    freeFbo(this.litFbo);
    this.sceneFbo = null;
    this.decalFboA = null;
    this.decalFboB = null;
    this.shadowFbo = null;
    this.lightFbo = null;
    this.litFbo = null;

    if (this.emptyVao) gl.deleteVertexArray(this.emptyVao);
    this.emptyVao = null;
    this.batch?.dispose();
    this.batch = null;
    this.shaders?.dispose(gl);
    this.shaders = null;
    this.gl = null;
  }
}
