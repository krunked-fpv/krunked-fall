// ============================================================================
// KRUNKEDFALL — Master 60 Hz Deterministic Simulation Step & State Transitions
// ============================================================================
// Pure, DOM-free 60 Hz fixed-timestep loop, smooth look-ahead camera, Hub &
// Overworld transitions, Workbench modding, Shop, Campfire, Skill Tree, and
// infinite Loop Mode scaling.

import {
  LOGICAL_HEIGHT,
  LOGICAL_WIDTH,
  TileKind,
  type ActId,
  type AmmoType,
  type BiomeNodeDef,
  type EnemyAffix,
  type HubPanel,
  type InputFrame,
  type OutcastId,
  type PlayerState,
  type ShopUpgradeCounts,
  type ShrineChoiceId,
  type SimEvent,
  type SimState,
  type SkinId,
  type TileMapState,
  type WeaponInstance,
} from '../contracts/index.js';
import {
  MOD_BY_ID,
  MODS,
  SKILL_NODE_BY_ID,
  WEAPONS,
  getEnemyDef,
  getModDef,
  getOutcastDef,
  getOverworldNode,
  getWeaponDef,
} from '../data/index.js';
import {
  INPUT_BUFFER_TICKS,
  resetContactCooldowns,
  stepOutcastAbilities,
  updateCompanions,
  updateInputBuffers,
} from './abilities.js';
import { stepEnemies, stepEnemiesCalmIdle } from './ai.js';
import {
  clearBossHazards,
  createEmptyBossHazards,
  spawnBossById,
  stepBossHazards,
} from './bosses.js';
import { resolveCircleVsTilemap } from './collision.js';
import {
  MAX_ENEMIES,
  applyDamageToEnemy,
  applyDamageToPlayer,
  applyEnemyAffixes,
  checkPlayerLavaHazard,
  createEnemyState,
  emitLokiComment,
  findNearestFloorInteractable,
  markNodeCleared,
  pickRandomModForNode,
  pickRandomWeaponForNode,
  pruneDeadEnemies,
  spawnPickup,
  stepPickups,
  stepProjectiles,
  stepStatusEffects,
} from './combat.js';
import {
  DEFAULT_FREEZE_THRESHOLD_TICKS,
  createInitialFreezeStormState,
  resetFreezeStorm,
  stepFreezeStorm,
} from './freezeStorm.js';
import {
  computeEffectiveWeaponStats,
  computeRunModifiers,
  getSkillEffectValue,
  getWeaponModLimit,
  recordShieldRegen,
  resetShieldDamageDebt,
  syncPlayerDerivedStats,
} from './modGraph.js';
import { chance, nextInt, normalizeSeed, pick } from './rng.js';
import {
  computeReachableMask,
  findNearestWalkablePos,
  getTileAt,
  tileToWorldCenter,
  worldToTile,
} from './tilemap.js';
import { createWeaponInstance, stepWeapons } from './weaponExec.js';
import {
  SHOP_MAX_AMMO_CAP_BONUS,
  SHOP_MAX_CRIT_BONUS,
  SHOP_MAX_DASH_CHARGES,
  SHOP_MAX_HP_BUY_CAP,
  generateHubLayout,
  generateNodeMap,
  generateShopOffers,
} from './worldgen.js';

export const BASE_MAX_AMMO: readonly [number, number, number, number, number, number] = [
  0, // 0: Melee (infinite)
  240, // 1: Bullets
  84, // 2: Shells
  112, // 3: Bolts
  64, // 4: Explosives / Launchers
  180, // 5: Energy / Plasma Cells
];

export const ALL_ELITE_AFFIXES: readonly EnemyAffix[] = [
  'shielded',
  'vampiric',
  'hasted',
  'splitter',
  'volatile',
];

export const LOOP_INVASION_POOL_ACT1: readonly string[] = [
  'viking_shieldbearer',
  'rune',
  'laserdrone',
  'mil_artillery',
  'lab_cyborg',
  'temple_serpent',
  'shrine_valkyrie',
  'sulfur_spitter',
];

export const LOOP_INVASION_POOL_ACT2: readonly string[] = [
  'shrine_valkyrie',
  'shrine_sentinel',
  'sulfur_spitter',
  'ashcrab',
  'cinder_bomber',
  'stormganger',
  'whiteraven',
];

/**
 * Explicitly clears all room-scoped weapon, enemy, and boss ground hazards and
 * beam/arc/warp FX across room transitions (`enterNode`, `enterHub`, `enterOverworld`, `startNextLoop`).
 */
export function clearRoomHazardsAndFx(state: SimState): void {
  clearBossHazards(state);
  if (state.weaponHazards) state.weaponHazards.length = 0;
  else state.weaponHazards = [];
  if (state.weaponBeams) state.weaponBeams.length = 0;
  else state.weaponBeams = [];
  if (state.weaponLightningArcs) state.weaponLightningArcs.length = 0;
  else state.weaponLightningArcs = [];
  if (state.weaponWarpFlashes) state.weaponWarpFlashes.length = 0;
  else state.weaponWarpFlashes = [];
  if (state.enemyHazards) state.enemyHazards.length = 0;
  else state.enemyHazards = [];
  state.waveState = null;
  state.shrineState = null;
}

export const TRAINING_DUMMY_COMBAT_HP = 40;

export const PORT_IN_DURATION_TICKS = 80; // ~1.33s Bifrost beam-down arrival beat at 60 Hz
export const PORT_IN_EARLY_RELEASE_TICK = 50; // ~0.83s minimum settle breath before early move/fire release
export const PORT_OUT_DURATION_TICKS = 27; // 0.45s hatch dive-in / Bifrost beam-out wipe
export const EXIT_DWELL_REQUIRED_TICKS = 33; // 0.55s deliberate charge dwell on open floor hatch
export const EXIT_DWELL_RADIUS = 16;
export const EXIT_INTERACT_RADIUS = 64;
export const EXIT_PROMPT_RADIUS = 64;
export const STAGE_BANNER_DURATION_TICKS = 156; // ~2.6s slide-in/hold/fade stage intro banner
export const AREA_CLEAR_HITSTOP_TICKS = 6; // Brief celebratory freeze-frame when final foe drops
export const AREA_CLEAR_BEAT_TICKS = 33; // ~0.55s celebratory room-clear wave beat at 60 Hz

/**
 * Returns true when an Infinite Survival room's Next-Wave Altar is the closer
 * `[E]` target than the unlocked Extract Hatch. Extract Hatch always wins ties
 * and center-hatch presses so standing on the hatch never accidentally starts
 * the next wave.
 */
export function isNextWaveInteractPreferred(
  state: Pick<SimState, 'map' | 'player' | 'waveState'>,
): boolean {
  const ws = state.waveState;
  if (!ws || ws.mode !== 'infinite' || !ws.awaitingNextWave) return false;
  const distNext = Math.hypot(state.player.x - ws.nextWaveX, state.player.y - ws.nextWaveY);
  if (distNext > EXIT_INTERACT_RADIUS) return false;
  if (!state.map.exitUnlocked) return true;
  const distExit = Math.hypot(state.player.x - state.map.exitX, state.player.y - state.map.exitY);
  return distNext < distExit;
}

/**
 * Finds a reachable floor tile cleanly separated (>= 92px preferred, >= 80px
 * fallback) from the Infinite Extract Hatch so the Next-Wave Altar and Extract
 * Hatch never overlap their 64px `[E]` interaction radii.
 */
function findInfiniteNextWaveSpot(map: TileMapState): { x: number; y: number } {
  const reachable = computeReachableMask(map);
  const ts = map.tileSize;
  let bestStrict: { x: number; y: number; score: number } | null = null;
  let bestWide: { x: number; y: number; score: number } | null = null;

  for (let ty = 2; ty < map.height - 2; ty++) {
    for (let tx = 2; tx < map.width - 2; tx++) {
      const idx = ty * map.width + tx;
      if (!reachable[idx]) continue;
      const tk = map.tiles[idx] as TileKind;
      const isCleanFloor = tk === TileKind.Floor || tk === TileKind.Rubble || tk === TileKind.IceSlick;
      const wx = tileToWorldCenter(tx, ts);
      const wy = tileToWorldCenter(ty, ts);
      const distExit = Math.hypot(wx - map.exitX, wy - map.exitY);
      if (distExit < 80) continue;
      // Prefer ~112px away (7 tiles) slightly west/inward from exit on clean floor
      const score =
        Math.abs(distExit - 112) +
        (wx > map.exitX ? 18 : 0) +
        (isCleanFloor ? 0 : 40);
      if (distExit >= 92 && distExit <= 168 && isCleanFloor) {
        if (!bestStrict || score < bestStrict.score) {
          bestStrict = { x: wx, y: wy, score };
        }
      }
      if (!bestWide || score < bestWide.score) {
        bestWide = { x: wx, y: wy, score };
      }
    }
  }

  if (bestStrict) return { x: bestStrict.x, y: bestStrict.y };
  if (bestWide) return { x: bestWide.x, y: bestWide.y };
  return findNearestWalkablePos(map, map.exitX - 112, map.exitY);
}

/**
 * Returns the pill-backed world label rendered above an unlocked combat exit
 * hatch: switches from `EXIT` to `[E] DESCEND` (or `[E] END RUN`) within 64px.
 */
export function getExitHatchPromptText(
  state: Pick<SimState, 'screenMode' | 'map' | 'player' | 'waveState'>,
  interactGlyph = '[E]',
): string | null {
  if (state.screenMode !== 'combat' || !state.map.exitUnlocked) return null;
  const dist = Math.hypot(state.player.x - state.map.exitX, state.player.y - state.map.exitY);
  const isEndRun = state.map.exitKind === 'end_run';
  const isInfiniteExtract = state.waveState?.mode === 'infinite';
  const verb = isEndRun ? 'END RUN' : isInfiniteExtract ? 'EXTRACT' : 'DESCEND';
  const idle = isEndRun ? 'END RUN' : isInfiniteExtract ? 'EXTRACT' : 'EXIT';
  if (dist <= EXIT_PROMPT_RADIUS && !isNextWaveInteractPreferred(state)) {
    return `${interactGlyph} ${verb}`;
  }
  return idle;
}

/**
 * Returns the pill-backed world label rendered above an always-active training
 * room Return-to-Hub floor hatch (matches the 64px `[E]` interact threshold).
 */
export function getHubReturnHatchPromptText(
  state: Pick<SimState, 'screenMode' | 'map' | 'player'>,
  interactGlyph = '[E]',
): string | null {
  if (
    state.screenMode !== 'combat' ||
    state.map.hubReturnX === undefined ||
    state.map.hubReturnY === undefined
  ) {
    return null;
  }
  const dist = Math.hypot(
    state.player.x - state.map.hubReturnX,
    state.player.y - state.map.hubReturnY,
  );
  return dist <= EXIT_PROMPT_RADIUS ? `${interactGlyph} RETURN TO HUB` : 'RETURN TO HUB';
}

function beginHatchPortOut(
  state: SimState,
  destination: 'overworld' | 'victory' | 'hub',
  hatchX: number,
  hatchY: number,
): void {
  state.player.modDetach = null;
  state.roomTransition = {
    phase: 'port_out',
    ticksElapsed: 0,
    durationTicks: PORT_OUT_DURATION_TICKS,
    earlyReleaseTick: PORT_OUT_DURATION_TICKS,
    destination,
  };
  state.player.iframes = Math.max(state.player.iframes, PORT_OUT_DURATION_TICKS);
  state.events.push({
    type: 'bifrost_port_out',
    x: hatchX,
    y: hatchY,
    destination,
  });
}

export function formatActRoman(act: ActId): string {
  if (act === 1) return 'ACT I';
  if (act === 2) return 'ACT II';
  if (act === 3) return 'ACT III';
  return 'OUTPOST';
}

function startRoomPortIn(state: SimState, node: BiomeNodeDef): void {
  const actLabel = formatActRoman(node.act);
  const loopSuffix = state.loopCount > 0 ? ` · LOOP ${state.loopCount}` : '';
  const bannerTitle = `${node.displayName}${loopSuffix}`;
  state.roomTransition = {
    phase: 'port_in',
    ticksElapsed: 0,
    durationTicks: PORT_IN_DURATION_TICKS,
    earlyReleaseTick: PORT_IN_EARLY_RELEASE_TICK,
    bannerActLabel: actLabel,
    bannerTitle,
  };
  state.exitDwellTicks = 0;
  state.hubReturnDwellTicks = 0;
  state.stageBannerTicks = STAGE_BANNER_DURATION_TICKS;
  state.stageBannerActLabel = actLabel;
  state.stageBannerTitle = bannerTitle;
  state.player.iframes = Math.max(state.player.iframes, PORT_IN_DURATION_TICKS);
  state.events.push({
    type: 'bifrost_port_in',
    x: state.player.x,
    y: state.player.y,
    actLabel,
    title: bannerTitle,
  });
}

const EMERGENCY_RESUPPLY_DRY_TICKS = 360;

function getShopUpgradeBuys(state: SimState): ShopUpgradeCounts {
  if (!state.shopUpgradeBuys) {
    state.shopUpgradeBuys = { maxHp: 0, dash: 0, ammoCap: 0, power: 0 };
  }
  return state.shopUpgradeBuys;
}

function getCampfireClaimedList(state: SimState): string[] {
  if (!state.claimedCampfireRewards) {
    state.claimedCampfireRewards = [];
  }
  return state.claimedCampfireRewards;
}

function getClaimedShrines(state: SimState): Record<string, ShrineChoiceId> {
  if (!state.claimedShrines) {
    state.claimedShrines = {};
  }
  return state.claimedShrines;
}

function spawnArenaAmmoSupplies(
  state: SimState,
  points: ReadonlyArray<{ x: number; y: number }>,
): void {
  if (points.length === 0) return;
  const p = state.player;
  const ammoTypes: AmmoType[] = [];
  const order: Array<0 | 1> = p.activeSlot === 0 ? [0, 1] : [1, 0];
  for (let i = 0; i < order.length; i++) {
    const wep = p.weapons[order[i]];
    if (!wep) continue;
    const def = getWeaponDef(wep.uniqueId);
    if (def.ammoType !== 0 && !ammoTypes.includes(def.ammoType)) {
      ammoTypes.push(def.ammoType);
    }
  }
  const pool: AmmoType[] = ammoTypes.length > 0 ? ammoTypes : [1, 2, 3];

  for (let i = 0; i < points.length; i++) {
    const pt = points[i];
    const ammoType = pool[i % pool.length];
    const value = Math.max(24, Math.round(p.maxAmmo[ammoType] * 0.35));
    spawnPickup(state, 'ammo', pt.x, pt.y, {
      value,
      ammoType,
      vx: 0,
      vy: 0,
      lifeTicks: 36000,
    });
  }
}

export function createNeutralInput(): InputFrame {
  return {
    moveX: 0,
    moveY: 0,
    aimWorldX: 0,
    aimWorldY: 0,
    firePrimary: false,
    firePrimaryPressed: false,
    abilityPressed: false,
    powerPressed: false,
    swapWeaponPressed: false,
    interactPressed: false,
    detachModHeld: false,
    reloadOrVentPressed: false,
    pausePressed: false,
  };
}

function buildMaxAmmoTuple(
  skillRanks: Record<string, number>,
  shopAmmoCapBonus = 0,
): [number, number, number, number, number, number] {
  const mult = getSkillEffectValue(skillRanks, 'max_ammo_mult', 1) * (1 + Math.max(0, shopAmmoCapBonus));
  return [
    0,
    Math.round(BASE_MAX_AMMO[1] * mult),
    Math.round(BASE_MAX_AMMO[2] * mult),
    Math.round(BASE_MAX_AMMO[3] * mult),
    Math.round(BASE_MAX_AMMO[4] * mult),
    Math.round(BASE_MAX_AMMO[5] * mult),
  ];
}

function snapCameraToPlayer(state: SimState): void {
  const mapW = state.map.width * state.map.tileSize;
  const mapH = state.map.height * state.map.tileSize;
  const halfW = LOGICAL_WIDTH * 0.5;
  const halfH = LOGICAL_HEIGHT * 0.5;

  const cx =
    mapW <= LOGICAL_WIDTH
      ? mapW * 0.5
      : Math.max(halfW, Math.min(mapW - halfW, state.player.x));
  const cy =
    mapH <= LOGICAL_HEIGHT
      ? mapH * 0.5
      : Math.max(halfH, Math.min(mapH - halfH, state.player.y));

  state.camera.x = cx;
  state.camera.y = cy;
  state.camera.prevX = cx;
  state.camera.prevY = cy;
  state.camera.shakeTrauma = 0;
}

function updateCamera(state: SimState, input: InputFrame): void {
  const cam = state.camera;
  const p = state.player;
  cam.prevX = cam.x;
  cam.prevY = cam.y;

  // 20% weighted look-ahead toward aimed world cursor (clamped to keep player framed)
  const rawDx = input.aimWorldX - p.x;
  const rawDy = input.aimWorldY - p.y;
  const lookAheadX = Math.max(-88, Math.min(88, rawDx * 0.2));
  const lookAheadY = Math.max(-56, Math.min(56, rawDy * 0.2));

  const mapW = state.map.width * state.map.tileSize;
  const mapH = state.map.height * state.map.tileSize;
  const halfW = LOGICAL_WIDTH * 0.5;
  const halfH = LOGICAL_HEIGHT * 0.5;

  let targetX = p.x + lookAheadX;
  let targetY = p.y + lookAheadY;

  if (mapW <= LOGICAL_WIDTH) {
    targetX = mapW * 0.5;
  } else {
    targetX = Math.max(halfW, Math.min(mapW - halfW, targetX));
  }

  if (mapH <= LOGICAL_HEIGHT) {
    targetY = mapH * 0.5;
  } else {
    targetY = Math.max(halfH, Math.min(mapH - halfH, targetY));
  }

  cam.x += (targetX - cam.x) * 0.16;
  cam.y += (targetY - cam.y) * 0.16;

  // Smooth exponential trauma decay
  if (cam.shakeTrauma > 0) {
    cam.shakeTrauma = Math.max(0, cam.shakeTrauma - 0.045);
  }

  // Smooth weapon zoomFactor blending
  const activeWep = p.weapons[p.activeSlot];
  const targetZoom = activeWep ? Math.max(0.85, Math.min(1.25, getWeaponDef(activeWep.uniqueId).zoomFactor || 1)) : 1;
  cam.zoom += (targetZoom - cam.zoom) * 0.12;
}

/**
 * Creates a fresh deterministic `SimState` positioned in the Outpost Hub
 * ready for Title screen -> Play -> Hub/Combat flow.
 */
export function createInitialSimState(
  seed = 1337,
  outcastId: OutcastId = 'britta',
  skinId: SkinId = 'original',
): SimState {
  const normSeed = normalizeSeed(seed);
  const outcast = getOutcastDef(outcastId);
  const hubWorld = generateHubLayout();
  const maxAmmo = buildMaxAmmoTuple({});

  const primaryWep: WeaponInstance = {
    instanceId: 1,
    uniqueId: outcast.startingWeaponUniqueId,
    golden: false,
    mods: [],
    overheat: 0,
    overheatedLockTicks: 0,
    windup: 0,
    cooldownTicks: 0,
    burstRemaining: 0,
    burstTicks: 0,
    recoilOffset: 0,
    recoilAngle: 0,
    prevRecoilOffset: 0,
    prevRecoilAngle: 0,
    flashTicks: 0,
    kills: 0,
  };

  const secondaryWep: WeaponInstance | null =
    outcast.secondaryWeaponUniqueId !== undefined
      ? {
          instanceId: 2,
          uniqueId: outcast.secondaryWeaponUniqueId,
          golden: false,
          mods: [],
          overheat: 0,
          overheatedLockTicks: 0,
          windup: 0,
          cooldownTicks: 0,
          burstRemaining: 0,
          burstTicks: 0,
          recoilOffset: 0,
          recoilAngle: 0,
          prevRecoilOffset: 0,
          prevRecoilAngle: 0,
          flashTicks: 0,
          kills: 0,
        }
      : null;

  const player: PlayerState = {
    x: hubWorld.map.spawnX,
    y: hubWorld.map.spawnY,
    prevX: hubWorld.map.spawnX,
    prevY: hubWorld.map.spawnY,
    vx: 0,
    vy: 0,
    aimAngle: 0,
    prevAimAngle: 0,
    facing: 1,
    radius: 6.5,
    hp: outcast.maxHp,
    maxHp: outcast.maxHp,
    shield: 0,
    maxShield: 0,
    armor: 0,
    outcastId: outcast.id,
    skinId,
    xp: 0,
    xpToNext: 100,
    level: 1,
    gold: 150,
    skillPoints: 2,
    ammo: [...maxAmmo] as [number, number, number, number, number, number],
    maxAmmo,
    weapons: [primaryWep, secondaryWep],
    activeSlot: 0,
    backpackMods: ['mod_turbo', 'mod_firerune'],
    abilityCooldown: 0,
    abilityCharges: outcast.abilityMaxCharges,
    abilityMaxCharges: outcast.abilityMaxCharges,
    abilityActiveTicks: 0,
    powerCharge: 0,
    powerChargeRequired: outcast.powerChargeRequired,
    powerActiveTicks: 0,
    iframes: 0,
    hitFlashTicks: 0,
    dashVx: 0,
    dashVy: 0,
    dashTicks: 0,
    isInvisible: false,
    isInvulnerable: false,
    speedBonusTicks: 0,
    bufferedInput: {
      fire: 0,
      ability: 0,
      power: 0,
      swap: 0,
    },
    kills: 0,
    shotsFired: 0,
    shotsHit: 0,
    damageDealt: 0,
    animFrame: 0,
    animTimer: 0,
    stepTimer: 0,
    modDetach: null,
    postDashBonusTicks: 0,
    shopCritBonus: 0,
    shopAmmoCapBonus: 0,
    shieldDamageDebt: 0,
    secondChanceUsed: false,
    counterattackTicks: 0,
    mooseMuscleClears: 0,
  };

  const state: SimState = {
    seed: normSeed,
    rngState: normSeed,
    tick: 0,
    hitstopTicks: 0,
    screenMode: 'title',
    hubPanel: 'none',
    paused: false,
    act: 0,
    loopCount: 0,
    currentNodeId: 'act0_hub',
    clearedNodeIds: ['act0_hub'],
    unlockedNodeIds: ['act0_hub', 'act0_weaponshop', 'act0_easytraining', 'act1_canyon'],
    activeModifiers: [],
    skillRanks: {},
    player,
    map: hubWorld.map,
    enemies: [],
    projectiles: [],
    pickups: [],
    companions: [],
    freezeStorm: createInitialFreezeStormState(),
    hubInteractables: hubWorld.hubInteractables,
    activeBossId: null,
    bossHazards: createEmptyBossHazards(),
    enemyHazards: [],
    weaponHazards: [],
    weaponBeams: [],
    weaponLightningArcs: [],
    weaponWarpFlashes: [],
    shopOffers: [],
    shopStockCache: null,
    shopUpgradeBuys: { maxHp: 0, dash: 0, ammoCap: 0, power: 0 },
    claimedCampfireRewards: [],
    claimedShrines: {},
    contactHitLastTicks: {},
    combatDryTicks: 0,
    lastKillHitstopTick: -999,
    camera: {
      x: hubWorld.map.spawnX,
      y: hubWorld.map.spawnY,
      prevX: hubWorld.map.spawnX,
      prevY: hubWorld.map.spawnY,
      shakeTrauma: 0,
      shakeDirX: 0,
      shakeDirY: 0,
      zoom: 1,
    },
    events: [],
    runStats: {
      elapsedTicks: 0,
      roomsCleared: 0,
      bossesDefeated: [],
      wallsDestroyed: 0,
      modsAttached: 0,
      score: 0,
      goldCollected: 0,
      killsByTier: { normal: 0, elite: 0, legendary: 0, boss: 0 },
      killerDefId: null,
      killerName: null,
      killerBossId: null,
      runUnlocks: [],
    },
    lokiToast: null,
    roomTransition: null,
    exitDwellTicks: 0,
    hubReturnDwellTicks: 0,
    trainingTargetTotal: 0,
    stageBannerTicks: 0,
    stageBannerActLabel: '',
    stageBannerTitle: '',
    combatQuietTicks: 0,
    areaClearBeatTicks: 0,
    godMode: false,
    nextEntityId: 10,
  };

  // Spawn hub shooting-range training dummy
  if (hubWorld.spawnPoints.length > 0) {
    const pt = hubWorld.spawnPoints[0];
    state.enemies.push(createEnemyState(state, 'training_dummy', pt.x, pt.y));
  }

  snapCameraToPlayer(state);
  return state;
}

/**
 * Drains and returns all queued `SimEvent`s since the previous drain.
 */
export function drainSimEvents(state: SimState): SimEvent[] {
  if (state.events.length === 0) return [];
  const drained = state.events.slice();
  state.events.length = 0;
  return drained;
}

/**
 * Enters the Three-Rock Outpost Hub, restoring HP & ammo and resetting room entities.
 */
export function enterHub(state: SimState): SimState {
  const hubWorld = generateHubLayout();
  state.hitstopTicks = 0;
  state.lastKillHitstopTick = -999;
  state.combatDryTicks = 0;
  resetShieldDamageDebt(state);
  resetContactCooldowns(state);
  state.screenMode = 'hub';
  state.hubPanel = 'none';
  state.paused = false;
  state.act = 0;
  state.currentNodeId = 'act0_hub';
  state.activeBossId = null;
  clearRoomHazardsAndFx(state);
  state.map = hubWorld.map;
  state.hubInteractables = hubWorld.hubInteractables;
  state.enemies = [];
  state.projectiles = [];
  state.pickups = [];
  state.companions = [];
  state.shopOffers = [];
  const loopFreezeThreshold = Math.round(
    DEFAULT_FREEZE_THRESHOLD_TICKS * (1 + Math.min(3, Math.max(0, state.loopCount)) * 0.15),
  );
  resetFreezeStorm(state, loopFreezeThreshold);

  const p = state.player;
  p.x = hubWorld.map.spawnX;
  p.y = hubWorld.map.spawnY;
  p.prevX = p.x;
  p.prevY = p.y;
  p.vx = 0;
  p.vy = 0;
  p.prevAimAngle = p.aimAngle;
  p.modDetach = null;
  p.hp = p.maxHp;
  p.shield = p.maxShield;
  state.lokiToast = null;
  state.roomTransition = null;
  state.exitDwellTicks = 0;
  state.hubReturnDwellTicks = 0;
  state.trainingTargetTotal = 0;
  state.stageBannerTicks = 0;
  state.stageBannerActLabel = '';
  state.stageBannerTitle = '';
  state.combatQuietTicks = 0;
  state.areaClearBeatTicks = 0;
  p.postDashBonusTicks = 0;
  p.counterattackTicks = 0;
  p.iframes = 0;
  p.hitFlashTicks = 0;
  p.dashVx = 0;
  p.dashVy = 0;
  p.dashTicks = 0;
  p.bufferedInput.fire = 0;
  p.bufferedInput.ability = 0;
  p.bufferedInput.power = 0;
  p.bufferedInput.swap = 0;
  p.isInvisible = false;
  p.isInvulnerable = false;
  p.abilityCharges = p.abilityMaxCharges;
  p.abilityCooldown = 0;
  p.abilityActiveTicks = 0;
  p.powerActiveTicks = 0;
  for (let a = 1; a <= 5; a++) {
    const idx = a as AmmoType;
    p.ammo[idx] = p.maxAmmo[idx];
  }

  if (hubWorld.spawnPoints.length > 0) {
    const pt = hubWorld.spawnPoints[0];
    state.enemies.push(createEnemyState(state, 'training_dummy', pt.x, pt.y));
  }

  snapCameraToPlayer(state);
  state.events.push({
    type: 'music_change',
    trackKey: 'music_hub',
    stem: 'a',
    ambienceKey: 'ambience_hub',
  });
  return state;
}

/**
 * Transitions cleanly to the Bifrost Overworld Map screen.
 */
export function enterOverworld(state: SimState): SimState {
  state.hitstopTicks = 0;
  state.lastKillHitstopTick = -999;
  state.combatDryTicks = 0;
  resetContactCooldowns(state);
  state.player.bufferedInput.fire = 0;
  state.player.bufferedInput.ability = 0;
  state.player.bufferedInput.power = 0;
  state.player.bufferedInput.swap = 0;
  state.screenMode = 'overworld';
  state.hubPanel = 'none';
  state.paused = false;
  state.activeBossId = null;
  clearRoomHazardsAndFx(state);
  state.lokiToast = null;
  state.roomTransition = null;
  state.exitDwellTicks = 0;
  state.hubReturnDwellTicks = 0;
  state.trainingTargetTotal = 0;
  state.stageBannerTicks = 0;
  state.combatQuietTicks = 0;
  state.areaClearBeatTicks = 0;
  state.player.postDashBonusTicks = 0;
  state.player.counterattackTicks = 0;
  state.player.modDetach = null;
  state.projectiles.length = 0;
  state.companions.length = 0;
  resetFreezeStorm(state);

  state.events.push({
    type: 'music_change',
    trackKey: 'music_worldmap',
    stem: 'a',
  });
  return state;
}

/**
 * Enters any named Overworld node (`act0_hub`, `act1_canyon`, `act1_darkcity`,
 * `act3_shrine`, shops, campfires, arenas, training grounds, etc.).
 */
export function enterNode(state: SimState, nodeId: string): SimState {
  const node = getOverworldNode(nodeId);
  if (node.nodeType === 'hub') {
    return enterHub(state);
  }

  const prevAct = state.act;
  state.hitstopTicks = 0;
  state.lastKillHitstopTick = -999;
  state.combatDryTicks = 0;
  resetShieldDamageDebt(state);
  resetContactCooldowns(state);
  state.currentNodeId = node.id;
  // Preserve campaign Act progress when visiting the Midgard Bazaar (act0_weaponshop)
  state.act = node.nodeType === 'shop' ? (Math.max(prevAct, node.act) as ActId) : node.act;
  state.hubPanel = 'none';
  state.paused = false;
  state.activeBossId = null;
  clearRoomHazardsAndFx(state);
  state.lokiToast = null;
  state.roomTransition = null;
  state.exitDwellTicks = 0;
  state.hubReturnDwellTicks = 0;
  state.trainingTargetTotal = 0;
  state.stageBannerTicks = 0;
  state.stageBannerActLabel = '';
  state.stageBannerTitle = '';
  state.combatQuietTicks = 0;
  state.areaClearBeatTicks = 0;
  state.enemies = [];
  state.projectiles = [];
  state.pickups = [];
  state.companions = [];
  state.hubInteractables = [];
  state.shopOffers = [];
  const loopFreezeThreshold = Math.round(
    DEFAULT_FREEZE_THRESHOLD_TICKS * (1 + Math.min(3, Math.max(0, state.loopCount)) * 0.15),
  );
  resetFreezeStorm(state, loopFreezeThreshold);

  if (!state.unlockedNodeIds.includes(node.id)) {
    state.unlockedNodeIds.push(node.id);
  }

  const world = generateNodeMap(state, node);
  state.map = world.map;

  const p = state.player;
  p.x = world.map.spawnX;
  p.y = world.map.spawnY;
  p.prevX = p.x;
  p.prevY = p.y;
  p.vx = 0;
  p.vy = 0;
  p.prevAimAngle = p.aimAngle;
  p.modDetach = null;
  p.postDashBonusTicks = 0;
  p.counterattackTicks = 0;
  p.hitFlashTicks = 0;
  p.dashVx = 0;
  p.dashVy = 0;
  p.dashTicks = 0;
  p.bufferedInput.fire = 0;
  p.bufferedInput.ability = 0;
  p.bufferedInput.power = 0;
  p.bufferedInput.swap = 0;
  p.iframes = 30;
  p.isInvisible = false;
  p.isInvulnerable = false;
  p.shield = p.maxShield;

  snapCameraToPlayer(state);

  if (node.nodeType === 'shop') {
    state.screenMode = 'shop';
    state.map.exitUnlocked = true;
    const stockKey = `${state.act}:${state.loopCount}:${state.runStats.roomsCleared}`;
    const cached = state.shopStockCache;
    if (cached && cached.key === stockKey) {
      state.shopOffers = cached.offers;
    } else {
      const freshOffers = generateShopOffers(state, getShopUpgradeBuys(state));
      state.shopStockCache = { key: stockKey, offers: freshOffers };
      state.shopOffers = freshOffers;
    }
    markNodeCleared(state, node.id);
    state.events.push({ type: 'music_change', trackKey: node.musicKey, stem: 'a' });
    return state;
  }

  if (node.nodeType === 'campfire') {
    state.screenMode = 'campfire';
    state.map.exitUnlocked = true;
    state.events.push({ type: 'music_change', trackKey: node.musicKey, stem: 'a' });
    return state;
  }

  if (node.nodeType === 'shrine') {
    state.screenMode = 'combat';
    state.map.exitUnlocked = true;
    const altarX = tileToWorldCenter(Math.floor(state.map.width * 0.5), state.map.tileSize);
    const altarY = tileToWorldCenter(Math.floor(state.map.height * 0.5), state.map.tileSize);
    const claimedShrines = getClaimedShrines(state);
    const shrineKey = `${state.loopCount}:${node.id}`;
    const priorChoice = claimedShrines[shrineKey];
    const alreadyCleared = priorChoice !== undefined || state.clearedNodeIds.includes(node.id);
    state.shrineState = {
      altarX,
      altarY,
      resolved: alreadyCleared,
      modalOpen: !alreadyCleared,
      choiceTaken: priorChoice,
      resultText: alreadyCleared ? 'THIS NORSE SHRINE HAS ALREADY BESTOWED ITS BOON.' : undefined,
      gambleCost: 110 + node.act * 45,
      bloodCostHp: Math.max(15, Math.round(p.maxHp * 0.2)),
    };
    state.stageBannerActLabel = formatActRoman(node.act);
    state.stageBannerTitle = node.displayName;
    state.stageBannerTicks = STAGE_BANNER_DURATION_TICKS;
    state.events.push({ type: 'music_change', trackKey: node.musicKey, stem: 'a' });
    return state;
  }

  state.screenMode = 'combat';
  startRoomPortIn(state, node);

  // Spawn guaranteed perimeter/arena ammo supply pickups for Boss Arenas and Combat rooms
  spawnArenaAmmoSupplies(state, world.ammoPoints);

  if (node.nodeType === 'boss' && node.bossId) {
    spawnBossById(state, node.bossId);
    return state;
  }

  // Spawn chests
  for (let i = 0; i < world.chestPoints.length; i++) {
    const pt = world.chestPoints[i];
    const kind =
      i % 3 === 0 ? 'chest_weapon' : i % 3 === 1 ? 'chest_mod' : 'chest_gold';
    spawnPickup(state, kind, pt.x, pt.y);
  }

  // Initialize Wave State for 3-Wave Arena Gauntlet & Multi-Wave Infinite Survival
  if (node.nodeType === 'arena') {
    state.waveState = {
      mode: 'arena',
      wave: 1,
      maxWaves: 3,
      wavesCleared: 0,
      awaitingNextWave: false,
      intermissionTicks: 0,
      nextWaveX: 0,
      nextWaveY: 0,
      nextWaveDwellTicks: 0,
      bannerTicks: 150,
      bannerText: 'WAVE 1 / 3',
      goldMult: 1.0,
    };
  } else if (node.nodeType === 'infinite') {
    const nextSpot = findInfiniteNextWaveSpot(state.map);
    state.waveState = {
      mode: 'infinite',
      wave: 1,
      maxWaves: null,
      wavesCleared: 0,
      awaitingNextWave: false,
      intermissionTicks: 0,
      nextWaveX: nextSpot.x,
      nextWaveY: nextSpot.y,
      nextWaveDwellTicks: 0,
      bannerTicks: 150,
      bannerText: 'WAVE 1 — SURVIVAL',
      goldMult: 1.0,
    };
  }

  spawnRoomOrWaveEnemies(state, node, world.spawnPoints, 1);

  state.events.push({
    type: 'music_change',
    trackKey: node.musicKey,
    stem: 'a',
    ambienceKey: node.ambienceKey,
  });

  if (node.act !== prevAct && (node.act === 1 || node.act === 2 || node.act === 3)) {
    emitLokiComment(state, `act${node.act}` as 'act1' | 'act2' | 'act3');
  }

  return state;
}

/**
 * Spawns deterministic combat enemies for standard combat rooms, 3-wave Arena
 * gauntlets, and escalating Infinite survival waves — honoring Loop 1–3 affixes
 * and all 10 rule-twisting Run Modifiers.
 */
function spawnRoomOrWaveEnemies(
  state: SimState,
  node: BiomeNodeDef,
  spawnPoints: Array<{ x: number; y: number }>,
  waveNum: number,
): void {
  const runMods = computeRunModifiers(state.activeModifiers);
  const pool = node.enemyPool.length > 0 ? node.enemyPool : ['bandit'];
  const nonDummyPool = pool.filter((id) => id !== 'training_dummy');
  const activePool = nonDummyPool.length > 0 ? nonDummyPool : pool;

  let rawBaseCount: number;
  if (node.nodeType === 'stash') {
    rawBaseCount = 2;
  } else if (node.nodeType === 'training') {
    rawBaseCount =
      node.id === 'act0_easytraining' ? 3 : node.id === 'act0_mediumtraining' ? 4 : 5;
  } else if (node.nodeType === 'arena') {
    // True 3-wave escalating Arena: Wave 1 (~6), Wave 2 (~9), Wave 3 (~12)
    rawBaseCount = 3 + waveNum * 3;
  } else if (node.nodeType === 'infinite') {
    // True escalating Infinite survival waves: Wave 1 (7) -> Wave 2 (10) -> Wave 3 (13)...
    rawBaseCount = Math.min(28, 4 + waveNum * 3);
  } else {
    rawBaseCount = 5 + node.roomCount * 2 + Math.floor(node.difficultyTier * 0.75);
  }

  const baseCount =
    node.nodeType === 'combat' && node.act <= 2
      ? Math.max(5, Math.round(rawBaseCount * 0.82))
      : rawBaseCount;
  const totalEnemies =
    node.nodeType === 'training'
      ? baseCount
      : Math.min(
          MAX_ENEMIES - 12,
          Math.round(baseCount * (1 + state.loopCount * 0.25)),
        );

  if (node.nodeType === 'training') {
    state.trainingTargetTotal = totalEnemies;
  }

  const reachable = computeReachableMask(state.map);
  const isCombatWave =
    node.nodeType === 'combat' || node.nodeType === 'arena' || node.nodeType === 'infinite';
  const isLoopCombatRoom = state.loopCount >= 1 && isCombatWave;
  const invasionPool =
    isLoopCombatRoom && node.act === 1
      ? LOOP_INVASION_POOL_ACT1
      : isLoopCombatRoom && node.act === 2
        ? LOOP_INVASION_POOL_ACT2
        : null;
  const invasionRate = Math.min(0.35, 0.25 + Math.max(0, state.loopCount - 1) * 0.05);
  const minInvaders = invasionPool ? Math.max(1, Math.floor(totalEnemies * 0.22)) : 0;
  let invaderCount = 0;

  let eliteRate = state.loopCount >= 2 ? 0.42 : state.loopCount >= 1 ? 0.3 : 0;
  if (isCombatWave) {
    if (runMods.ragnarokEliteBonus) eliteRate += 0.2;
    if (runMods.ironLegionShields) eliteRate = Math.max(eliteRate, 0.28);
    if (runMods.mythicJuggernauts) eliteRate = Math.max(eliteRate, 0.25);
    if (runMods.shadowDualAffix) eliteRate = Math.max(eliteRate, 0.32);
    if (runMods.valhallaHalvedHealing) eliteRate = Math.min(0.85, Math.max(0.24, eliteRate * 2));
    if (waveNum >= 2) eliteRate = Math.min(0.8, eliteRate + (waveNum - 1) * 0.14);
  }
  const forceElites =
    isLoopCombatRoom ||
    (isCombatWave &&
      (runMods.ironLegionShields ||
        runMods.ragnarokEliteBonus ||
        runMods.valhallaHalvedHealing ||
        runMods.mythicJuggernauts ||
        runMods.shadowDualAffix ||
        waveNum >= 2));
  const minElites =
    forceElites && totalEnemies >= 3
      ? state.loopCount >= 2 || runMods.shadowDualAffix
        ? 3
        : Math.max(2, waveNum >= 3 ? 3 : 2)
      : 0;
  let eliteCount = 0;

  const fallbackSpawns =
    spawnPoints.length > 0
      ? spawnPoints
      : collectWaveSpawnPoints(state);

  for (let i = 0; i < totalEnemies; i++) {
    const pt = fallbackSpawns[i % fallbackSpawns.length];
    const jitterX = node.nodeType === 'training' ? 0 : nextInt(state, -4, 4);
    const jitterY = node.nodeType === 'training' ? 0 : nextInt(state, -4, 4);
    let defId: string;
    if (node.nodeType === 'training') {
      defId =
        i === 0 || (node.id === 'act0_easytraining' && i === 1)
          ? 'training_dummy'
          : activePool[i % activePool.length];
    } else if (
      invasionPool &&
      (chance(state, invasionRate) ||
        (totalEnemies - i <= minInvaders - invaderCount && invaderCount < minInvaders))
    ) {
      defId = pick(state, invasionPool);
      invaderCount += 1;
    } else {
      defId = pick(state, pool);
    }
    const enemy = createEnemyState(state, defId, pt.x + jitterX, pt.y + jitterY);
    // Escalate HP slightly on Arena Wave 2-3 & Infinite Wave 2+
    if (waveNum >= 2 && !enemy.isBoss) {
      const waveHpScale = 1 + (waveNum - 1) * 0.16;
      enemy.maxHp = Math.round(enemy.maxHp * waveHpScale);
      enemy.hp = enemy.maxHp;
    }
    if (node.nodeType === 'training' && defId === 'training_dummy') {
      enemy.maxHp = TRAINING_DUMMY_COMBAT_HP;
      enemy.hp = TRAINING_DUMMY_COMBAT_HP;
    }
    if (
      forceElites &&
      defId !== 'training_dummy' &&
      !enemy.isBoss &&
      (chance(state, eliteRate) ||
        (totalEnemies - i <= minElites - eliteCount && eliteCount < minElites))
    ) {
      const firstAffix: EnemyAffix =
        runMods.ironLegionShields && eliteCount < 2
          ? 'shielded'
          : pick(state, ALL_ELITE_AFFIXES);
      const rolled: EnemyAffix[] = [firstAffix];
      const allowDual = state.loopCount >= 2 || runMods.shadowDualAffix || waveNum >= 4;
      if (allowDual && (eliteCount % 2 === 0 || chance(state, 0.6))) {
        const remaining = ALL_ELITE_AFFIXES.filter((a) => a !== firstAffix);
        rolled.push(pick(state, remaining));
      }
      applyEnemyAffixes(state, enemy, rolled);
      if (runMods.mythicJuggernauts) {
        enemy.armor += 2;
      }
      eliteCount += 1;
    }
    const etx = worldToTile(enemy.x, state.map.tileSize);
    const ety = worldToTile(enemy.y, state.map.tileSize);
    if (reachable[ety * state.map.width + etx] !== 1) {
      enemy.x = pt.x;
      enemy.y = pt.y;
      enemy.prevX = pt.x;
      enemy.prevY = pt.y;
    }
    state.enemies.push(enemy);
  }
}

function collectWaveSpawnPoints(state: SimState): Array<{ x: number; y: number }> {
  const map = state.map;
  const p = state.player;
  const reachable = computeReachableMask(map);
  const candidates: Array<{ x: number; y: number }> = [];
  for (let ty = 2; ty < map.height - 2; ty += 2) {
    for (let tx = 2; tx < map.width - 2; tx += 2) {
      const idx = ty * map.width + tx;
      if (!reachable[idx] || (map.tiles[idx] as TileKind) !== TileKind.Floor) continue;
      const wx = tileToWorldCenter(tx, map.tileSize);
      const wy = tileToWorldCenter(ty, map.tileSize);
      if (Math.hypot(wx - p.x, wy - p.y) >= 104) {
        candidates.push({ x: wx, y: wy });
      }
    }
  }
  if (candidates.length === 0) {
    const safe = findNearestWalkablePos(map, map.exitX, map.exitY);
    candidates.push(safe);
  }
  return candidates;
}

/**
 * Triggers the next escalating wave inside an `infinite` survival node once
 * the previous wave is cleared and the Extract / Next-Wave choice is active.
 */
export function triggerNextInfiniteWave(state: SimState): boolean {
  const ws = state.waveState;
  if (!ws || ws.mode !== 'infinite' || !ws.awaitingNextWave) return false;

  const node = getOverworldNode(state.currentNodeId);
  ws.wave += 1;
  ws.awaitingNextWave = false;
  ws.nextWaveDwellTicks = 0;
  ws.intermissionTicks = 0;
  ws.goldMult = Number((1 + (ws.wave - 1) * 0.25).toFixed(2));
  ws.bannerText = `WAVE ${ws.wave} — ${Math.round(ws.goldMult * 100)}% GOLD`;
  ws.bannerTicks = 150;
  state.map.exitUnlocked = false;
  state.exitDwellTicks = 0;

  // Drop inter-wave supply pack near the Next Wave altar before foes surge in
  const supplySpot = findNearestWalkablePos(state.map, state.player.x + 22, state.player.y);
  const activeWep = state.player.weapons[state.player.activeSlot];
  const activeDef = activeWep ? getWeaponDef(activeWep.uniqueId) : null;
  const ammoType: AmmoType = activeDef && activeDef.ammoType !== 0 ? activeDef.ammoType : 1;
  spawnPickup(state, 'ammo', supplySpot.x, supplySpot.y, {
    value: Math.max(24, Math.round(state.player.maxAmmo[ammoType] * 0.3)),
    ammoType,
  });
  spawnPickup(state, 'hp', supplySpot.x - 16, supplySpot.y, { value: 25 });

  spawnRoomOrWaveEnemies(state, node, collectWaveSpawnPoints(state), ws.wave);
  state.events.push({
    type: 'floating_text',
    x: state.player.x,
    y: state.player.y - 26,
    text: `WAVE ${ws.wave} INCOMING!`,
    color: '#c278ff',
    scale: 1.3,
  });
  return true;
}

/**
 * Resolves one of the 3 Norse Risk-Reward Shrine Altar choices (`blood_altar`,
 * `loki_gamble`, `forge_blessing`) inside an active Act 1–3 Shrine node.
 */
export function useShrineChoice(state: SimState, choice: ShrineChoiceId): boolean {
  const ss = state.shrineState;
  const claimedShrines = getClaimedShrines(state);
  const shrineKey = `${state.loopCount}:${state.currentNodeId}`;
  if (!ss || ss.resolved || claimedShrines[shrineKey] !== undefined) return false;
  const p = state.player;
  const node = getOverworldNode(state.currentNodeId);

  switch (choice) {
    case 'blood_altar': {
      // Sacrifice 20% Max HP (min floor 45; requires actual blood sacrifice > 0!)
      if (p.maxHp <= 45) return false;
      const newMax = Math.max(45, p.maxHp - ss.bloodCostHp);
      const actualSacrifice = Math.max(0, p.maxHp - newMax);
      if (actualSacrifice <= 0) return false;
      p.maxHp = newMax;
      p.hp = Math.min(p.maxHp, Math.max(1, p.hp - Math.round(actualSacrifice * 0.5)));

      const minTier = Math.min(6, Math.max(2, node.act + 1 + state.loopCount));
      const pool = WEAPONS.filter((w) => w.weaponTier >= minTier);
      const chosenWep = pool.length > 0 ? pick(state, pool) : pick(state, WEAPONS);
      const m1 = pickRandomModForNode(state);
      let m2 = pickRandomModForNode(state);
      if (m2 === m1) {
        const alt = MODS.find((m) => m.id !== m1 && m.tier >= 2);
        if (alt) m2 = alt.id;
      }
      const dropSpot = findNearestWalkablePos(state.map, ss.altarX, ss.altarY + 26);
      spawnPickup(state, 'weapon', dropSpot.x, dropSpot.y, {
        weaponUniqueId: chosenWep.uniqueId,
        mods: [m1, m2],
        golden: node.act >= 3 || state.loopCount >= 1,
        lifeTicks: 36000,
      });
      ss.resultText = `BLOOD ALTAR: -${actualSacrifice} MAX HP · FORGED ${chosenWep.name} (2 MODS)!`;
      state.events.push({
        type: 'floating_text',
        x: p.x,
        y: p.y - 20,
        text: `BLOOD FORGED: ${chosenWep.name}!`,
        color: '#ff4d6d',
        scale: 1.2,
      });
      break;
    }
    case 'loki_gamble': {
      if (p.gold < ss.gambleCost) return false;
      p.gold -= ss.gambleCost;
      const tier3Mods = MODS.filter((m) => m.tier >= 3);
      const lucky = chance(state, 0.65);
      if (lucky && tier3Mods.length > 0) {
        const rune = pick(state, tier3Mods);
        p.backpackMods.push(rune.id);
        ss.resultText = `LOKI'S GAMBLE WON: +${rune.name} (TIER 3 RUNE) ADDED TO BACKPACK!`;
        state.events.push({
          type: 'floating_text',
          x: p.x,
          y: p.y - 20,
          text: `JACKPOT: ${rune.name}!`,
          color: '#c278ff',
          scale: 1.25,
        });
      } else {
        // Volatile curse outcome: HP sting + Tier 2 mod + partial gold refund
        const mod = pickRandomModForNode(state);
        const refund = Math.round(ss.gambleCost * 0.5);
        p.gold += refund;
        p.hp = Math.max(1, p.hp - 15);
        p.backpackMods.push(mod);
        ss.resultText = `LOKI'S TRICKSTER CURSE: -15 HP · RECOVERED ${refund}G & ${getModDef(mod).name}!`;
        state.events.push({
          type: 'floating_text',
          x: p.x,
          y: p.y - 20,
          text: `CURSED BOON: ${getModDef(mod).name}`,
          color: '#ff9c2a',
          scale: 1.15,
        });
      }
      break;
    }
    case 'forge_blessing': {
      const heal = Math.round(p.maxHp * 0.5);
      p.hp = Math.min(p.maxHp, p.hp + heal);
      p.shield = p.maxShield;
      for (let a = 1; a <= 5; a++) {
        const idx = a as AmmoType;
        p.ammo[idx] = Math.min(p.maxAmmo[idx], p.ammo[idx] + Math.round(p.maxAmmo[idx] * 0.5));
      }
      ss.resultText = `FORGE BLESSING: +${heal} HP & +50% AMMO RESTORED!`;
      state.events.push({
        type: 'floating_text',
        x: p.x,
        y: p.y - 20,
        text: 'FORGE BLESSING!',
        color: '#3df299',
        scale: 1.2,
      });
      break;
    }
  }

  ss.resolved = true;
  ss.choiceTaken = choice;
  ss.modalOpen = false;
  claimedShrines[shrineKey] = choice;
  markNodeCleared(state, state.currentNodeId);
  state.map.exitUnlocked = true;
  state.events.push({ type: 'portal_open', x: state.map.exitX, y: state.map.exitY });
  return true;
}

/**
 * Opens Midgard Bazaar directly from any mid-run Campfire (giving Act 1, Act 2,
 * and Act 3 runs reliable mid-run shop access).
 */
export function openBazaarFromCampfire(state: SimState): boolean {
  if (state.screenMode !== 'campfire') return false;
  state.screenMode = 'shop';
  state.map.exitUnlocked = true;
  const stockKey = `${state.act}:${state.loopCount}:${state.runStats.roomsCleared}:r${state.shopRerollCount ?? 0}`;
  const cached = state.shopStockCache;
  if (cached && cached.key === stockKey) {
    state.shopOffers = cached.offers;
  } else {
    const freshOffers = generateShopOffers(state, getShopUpgradeBuys(state));
    state.shopStockCache = { key: stockKey, offers: freshOffers };
    state.shopOffers = freshOffers;
  }
  state.events.push({ type: 'music_change', trackKey: 'music_secretshop', stem: 'a' });
  return true;
}

/**
 * Switches the active Playable Outcast (at Jotunn-Matic 3000 or via DebugBridge),
 * updating stats, starting loadout, ability charges, and power requirements.
 */
export function setPlayerOutcast(
  state: SimState,
  outcastId: OutcastId,
  skinId?: SkinId,
): SimState {
  const outcast = getOutcastDef(outcastId);
  const p = state.player;
  const hpBonus = getSkillEffectValue(state.skillRanks, 'max_hp_add', 0, outcast.id);
  const powerCostMult = getSkillEffectValue(state.skillRanks, 'power_cost_mult', 1, outcast.id);
  const upgradeBuys = getShopUpgradeBuys(state);

  p.outcastId = outcast.id;
  if (skinId) p.skinId = skinId;

  p.maxHp = outcast.maxHp + hpBonus + (p.level - 1) * 5 + upgradeBuys.maxHp * 25;
  p.hp = p.maxHp;
  p.abilityMaxCharges = Math.min(
    SHOP_MAX_DASH_CHARGES,
    outcast.abilityMaxCharges + upgradeBuys.dash,
  );
  p.abilityCharges = p.abilityMaxCharges;
  p.abilityCooldown = 0;
  p.abilityActiveTicks = 0;
  p.powerChargeRequired = Math.max(30, Math.round(outcast.powerChargeRequired * powerCostMult));
  p.powerActiveTicks = 0;
  p.dashTicks = 0;
  p.counterattackTicks = 0;
  p.mooseMuscleClears = 0;
  p.killStreakStacks = 0;
  p.killStreakTicks = 0;
  p.tempArmor = 0;
  p.tempArmorTicks = 0;
  p.isInvisible = false;
  p.isInvulnerable = false;

  p.weapons[0] = createWeaponInstance(state, outcast.startingWeaponUniqueId, false);
  p.weapons[1] =
    outcast.secondaryWeaponUniqueId !== undefined
      ? createWeaponInstance(state, outcast.secondaryWeaponUniqueId, false)
      : null;
  p.activeSlot = 0;

  state.companions.length = 0;
  resetShieldDamageDebt(state);
  const activeStats = computeEffectiveWeaponStats(
    getWeaponDef(p.weapons[0].uniqueId),
    p.weapons[0].mods,
    p.weapons[0].golden,
    state.skillRanks,
    p.outcastId,
    p.weapons[0].overclockLevel ?? 0,
    p.weaponTemperBonus ?? 0,
  );
  syncPlayerDerivedStats(state, activeStats);

  state.events.push({
    type: 'floating_text',
    x: p.x,
    y: p.y - 18,
    text: `${outcast.name} READY`,
    color: outcast.accentColor,
    scale: 1.15,
  });

  return state;
}

/**
 * Equips any of the 221 weapons by `uniqueId` into slot 0 or slot 1.
 */
export function equipWeaponByUniqueId(
  state: SimState,
  uniqueId: number,
  slot?: 0 | 1,
): WeaponInstance {
  const targetSlot: 0 | 1 = slot ?? state.player.activeSlot;
  const inst = createWeaponInstance(state, uniqueId, false);
  const def = getWeaponDef(inst.uniqueId);

  state.player.weapons[targetSlot] = inst;
  if (def.ammoType !== 0) {
    const idx = def.ammoType;
    state.player.ammo[idx] = Math.min(
      state.player.maxAmmo[idx],
      Math.max(state.player.ammo[idx], Math.round(state.player.maxAmmo[idx] * 0.5)),
    );
  }

  const active = state.player.weapons[state.player.activeSlot];
  if (active) {
    const stats = computeEffectiveWeaponStats(
      getWeaponDef(active.uniqueId),
      active.mods,
      active.golden,
      state.skillRanks,
      state.player.outcastId,
      active.overclockLevel ?? 0,
      state.player.weaponTemperBonus ?? 0,
    );
    syncPlayerDerivedStats(state, stats);
  }

  return inst;
}

/**
 * Attaches a weapon mod / Norse rune to the chosen weapon slot.
 * Consumes one copy from `player.backpackMods` if present.
 */
export function attachModToWeapon(
  state: SimState,
  modId: string,
  slot: 0 | 1 = state.player.activeSlot,
  consumeBackpack = true,
): boolean {
  if (!MOD_BY_ID.has(modId)) return false;
  const weapon = state.player.weapons[slot];
  if (!weapon) return false;

  const limit = getWeaponModLimit(state.skillRanks, weapon.bonusSockets ?? 0);
  if (weapon.mods.length >= limit) return false;

  if (consumeBackpack) {
    const bpIdx = state.player.backpackMods.indexOf(modId);
    if (bpIdx >= 0) {
      state.player.backpackMods.splice(bpIdx, 1);
    }
  }

  weapon.mods.push(modId);
  state.runStats.modsAttached += 1;

  const active = state.player.weapons[state.player.activeSlot];
  if (active) {
    const stats = computeEffectiveWeaponStats(
      getWeaponDef(active.uniqueId),
      active.mods,
      active.golden,
      state.skillRanks,
      state.player.outcastId,
      active.overclockLevel ?? 0,
      state.player.weaponTemperBonus ?? 0,
    );
    syncPlayerDerivedStats(state, stats);
  }

  const modDef = getModDef(modId);
  state.events.push({
    type: 'floating_text',
    x: state.player.x,
    y: state.player.y - 16,
    text: `+${modDef.name}`,
    color: modDef.accentColor,
  });
  emitLokiComment(state, 'mod_attach');
  return true;
}

/**
 * Detaches a weapon mod by slot array index OR by modId, returning it to
 * `player.backpackMods`.
 */
export function detachModFromWeapon(
  state: SimState,
  modSlotOrId: number | string,
  slot: 0 | 1 = state.player.activeSlot,
): boolean {
  const weapon = state.player.weapons[slot];
  if (!weapon) return false;

  const idx =
    typeof modSlotOrId === 'number'
      ? modSlotOrId
      : weapon.mods.indexOf(modSlotOrId);
  if (idx < 0 || idx >= weapon.mods.length) return false;

  const [removed] = weapon.mods.splice(idx, 1);
  state.player.backpackMods.push(removed);

  const active = state.player.weapons[state.player.activeSlot];
  if (active) {
    const stats = computeEffectiveWeaponStats(
      getWeaponDef(active.uniqueId),
      active.mods,
      active.golden,
      state.skillRanks,
      state.player.outcastId,
      active.overclockLevel ?? 0,
      state.player.weaponTemperBonus ?? 0,
    );
    syncPlayerDerivedStats(state, stats);
  }
  return true;
}

/**
 * Upgrades a weapon to its Golden variant (+35% damage, +15% fire rate, -20% overheat).
 */
export function upgradeWeaponGolden(
  state: SimState,
  slot: 0 | 1 = state.player.activeSlot,
  free = false,
): boolean {
  const weapon = state.player.weapons[slot];
  if (!weapon || weapon.golden) return false;

  const def = getWeaponDef(weapon.uniqueId);
  const goldCost = Math.max(150, (def.goldenCost || 4) * 50);

  if (!free) {
    if (state.player.gold < goldCost) return false;
    state.player.gold -= goldCost;
  }

  weapon.golden = true;
  state.events.push({
    type: 'floating_text',
    x: state.player.x,
    y: state.player.y - 18,
    text: `GOLDEN ${def.name}!`,
    color: '#ffd700',
    scale: 1.25,
  });
  return true;
}

/**
 * Purchases a Weapon Shop offer using `player.gold`.
 */
export function buyShopOffer(state: SimState, offerId: string): boolean {
  const offer = state.shopOffers.find((o) => o.id === offerId && !o.purchased);
  if (!offer) return false;
  const p = state.player;
  if (p.gold < offer.price) return false;

  const upgradeBuys = getShopUpgradeBuys(state);
  if (offer.kind === 'golden_upgrade') {
    const activeWeapon = p.weapons[p.activeSlot];
    if (!activeWeapon || activeWeapon.golden) {
      return false;
    }
  } else if (offer.kind === 'upgrade_max_hp' && upgradeBuys.maxHp >= SHOP_MAX_HP_BUY_CAP) {
    return false;
  } else if (offer.kind === 'upgrade_dash' && p.abilityMaxCharges >= SHOP_MAX_DASH_CHARGES) {
    return false;
  } else if (
    offer.kind === 'upgrade_ammo_cap' &&
    (p.shopAmmoCapBonus ?? 0) >= SHOP_MAX_AMMO_CAP_BONUS - 1e-6
  ) {
    return false;
  } else if (
    offer.kind === 'upgrade_power' &&
    (p.shopCritBonus ?? 0) >= SHOP_MAX_CRIT_BONUS - 1e-6
  ) {
    return false;
  }

  p.gold -= offer.price;
  offer.purchased = true;
  if (state.shopStockCache && state.shopStockCache.offers !== state.shopOffers) {
    const cachedOffer = state.shopStockCache.offers.find((o) => o.id === offer.id);
    if (cachedOffer) cachedOffer.purchased = true;
  }

  switch (offer.kind) {
    case 'weapon': {
      const targetSlot: 0 | 1 = p.weapons[1] === null ? 1 : p.activeSlot;
      const replaced = p.weapons[targetSlot];
      if (replaced && replaced.mods.length > 0) {
        // Salvage attached mods from the replaced weapon safely into the backpack
        for (let i = 0; i < replaced.mods.length; i++) {
          p.backpackMods.push(replaced.mods[i]);
        }
      }
      if (offer.weaponUniqueId !== undefined) {
        equipWeaponByUniqueId(state, offer.weaponUniqueId, targetSlot);
      }
      state.events.push({ type: 'pickup_collect', kind: 'weapon', x: p.x, y: p.y, label: offer.name });
      break;
    }
    case 'mod': {
      if (offer.modId) {
        const attached = attachModToWeapon(state, offer.modId, p.activeSlot, false);
        if (!attached) {
          p.backpackMods.push(offer.modId);
        }
      }
      state.events.push({ type: 'pickup_collect', kind: 'mod', x: p.x, y: p.y, label: offer.name });
      break;
    }
    case 'upgrade_max_hp': {
      upgradeBuys.maxHp += 1;
      p.maxHp += 25;
      p.hp = Math.min(p.maxHp, p.hp + 25);
      state.events.push({ type: 'pickup_collect', kind: 'hp', x: p.x, y: p.y, label: '+25 MAX HP' });
      break;
    }
    case 'upgrade_dash': {
      upgradeBuys.dash += 1;
      p.abilityMaxCharges = Math.min(SHOP_MAX_DASH_CHARGES, p.abilityMaxCharges + 1);
      p.abilityCharges = p.abilityMaxCharges;
      p.abilityCooldown = 0;
      state.events.push({ type: 'pickup_collect', kind: 'xp', x: p.x, y: p.y, label: '+1 DASH CHARGE' });
      break;
    }
    case 'upgrade_ammo_cap': {
      upgradeBuys.ammoCap += 1;
      p.shopAmmoCapBonus = Math.min(SHOP_MAX_AMMO_CAP_BONUS, (p.shopAmmoCapBonus ?? 0) + 0.3);
      const upgradedCaps = buildMaxAmmoTuple(state.skillRanks, p.shopAmmoCapBonus);
      for (let a = 1; a <= 5; a++) {
        const idx = a as AmmoType;
        p.maxAmmo[idx] = upgradedCaps[idx];
        p.ammo[idx] = upgradedCaps[idx];
      }
      state.events.push({ type: 'pickup_collect', kind: 'ammo', x: p.x, y: p.y, label: '+30% AMMO CAP' });
      break;
    }
    case 'upgrade_power': {
      upgradeBuys.power += 1;
      p.shopCritBonus = Math.min(SHOP_MAX_CRIT_BONUS, (p.shopCritBonus ?? 0) + 0.1);
      p.powerCharge = p.powerChargeRequired;
      state.events.push({ type: 'pickup_collect', kind: 'gold', x: p.x, y: p.y, label: '+10% CRIT · FULL PWR' });
      break;
    }
    case 'heal': {
      p.hp = p.maxHp;
      state.events.push({ type: 'pickup_collect', kind: 'hp', x: p.x, y: p.y, label: 'FULL HP' });
      break;
    }
    case 'ammo': {
      for (let a = 1; a <= 5; a++) {
        const idx = a as AmmoType;
        p.ammo[idx] = p.maxAmmo[idx];
      }
      state.events.push({ type: 'pickup_collect', kind: 'ammo', x: p.x, y: p.y, label: 'FULL AMMO' });
      break;
    }
    case 'golden_upgrade': {
      upgradeWeaponGolden(state, p.activeSlot, true);
      break;
    }
    case 'reroll_stalls': {
      state.shopRerollCount = (state.shopRerollCount ?? 0) + 1;
      const stockKey = `${state.act}:${state.loopCount}:${state.runStats.roomsCleared}:r${state.shopRerollCount}`;
      const freshOffers = generateShopOffers(state, upgradeBuys);
      state.shopStockCache = { key: stockKey, offers: freshOffers };
      state.shopOffers = freshOffers;
      state.events.push({
        type: 'floating_text',
        x: p.x,
        y: p.y - 16,
        text: 'STALLS RESTOCKED!',
        color: '#38e0ff',
      });
      return true;
    }
    case 'overclock_forge': {
      const wep = p.weapons[p.activeSlot];
      if (wep) {
        const nextLvl = (wep.overclockLevel ?? 0) + 1;
        wep.overclockLevel = nextLvl;
        if (nextLvl === 1 || nextLvl === 3) {
          wep.bonusSockets = Math.min(2, (wep.bonusSockets ?? 0) + 1);
        }
        const stats = computeEffectiveWeaponStats(
          getWeaponDef(wep.uniqueId),
          wep.mods,
          wep.golden,
          state.skillRanks,
          p.outcastId,
          wep.overclockLevel,
          p.weaponTemperBonus ?? 0,
        );
        syncPlayerDerivedStats(state, stats);
        // Keep Overclock Forge repeatable with escalating price!
        offer.purchased = false;
        offer.price = 210 + nextLvl * 110 + state.loopCount * 40;
        offer.name = `OVERCLOCK FORGE +${nextLvl}`;
        state.events.push({
          type: 'floating_text',
          x: p.x,
          y: p.y - 18,
          text: `OVERCLOCK LV.${nextLvl}!`,
          color: '#ffd257',
          scale: 1.2,
        });
      }
      break;
    }
    case 'cursed_rune_gamble': {
      const tier3 = MODS.filter((m) => m.tier >= 3);
      const rolled = tier3.length > 0 ? pick(state, tier3) : pick(state, MODS);
      const attached = attachModToWeapon(state, rolled.id, p.activeSlot, false);
      if (!attached) {
        p.backpackMods.push(rolled.id);
      }
      // Keep Cursed Rune Gamble repeatable with escalating wager!
      offer.purchased = false;
      offer.price = Math.round(offer.price + 65);
      state.events.push({
        type: 'pickup_collect',
        kind: 'mod',
        x: p.x,
        y: p.y,
        label: `CURSED: ${rolled.name}`,
      });
      break;
    }
  }

  state.events.push({
    type: 'floating_text',
    x: p.x,
    y: p.y - 16,
    text: `BOUGHT ${offer.name}`,
    color: '#ffd700',
  });
  return true;
}

/**
 * Executes a Campfire rest or risk-reward sacrifice action
 * (`heal`, `ammo`, `upgrade`, `skill`, `dismantle`, `temper`).
 */
export function useCampfireAction(
  state: SimState,
  action: 'heal' | 'ammo' | 'upgrade' | 'skill' | 'dismantle' | 'temper',
): boolean {
  const p = state.player;
  const claimed = getCampfireClaimedList(state);
  const rewardKey = `${state.loopCount}:${state.currentNodeId}:${action}`;

  if (
    (action === 'skill' || action === 'upgrade' || action === 'dismantle' || action === 'temper') &&
    claimed.includes(rewardKey)
  ) {
    state.events.push({
      type: 'floating_text',
      x: p.x,
      y: p.y - 16,
      text: 'ALREADY CLAIMED',
      color: '#ff9f1c',
    });
    return false;
  }

  switch (action) {
    case 'heal': {
      resetShieldDamageDebt(state);
      p.hp = p.maxHp;
      p.shield = p.maxShield;
      state.events.push({ type: 'floating_text', x: p.x, y: p.y - 16, text: 'RESTED: FULL HP!', color: '#52b788' });
      break;
    }
    case 'ammo': {
      for (let a = 1; a <= 5; a++) {
        const idx = a as AmmoType;
        p.ammo[idx] = p.maxAmmo[idx];
      }
      state.events.push({ type: 'floating_text', x: p.x, y: p.y - 16, text: 'AMMO RESUPPLIED!', color: '#ffbe0b' });
      break;
    }
    case 'upgrade': {
      if (!claimed.includes(rewardKey)) claimed.push(rewardKey);
      const upgraded = upgradeWeaponGolden(state, p.activeSlot, true);
      if (!upgraded) {
        const bonusMod = pickRandomModForNode(state);
        p.backpackMods.push(bonusMod);
        state.events.push({
          type: 'floating_text',
          x: p.x,
          y: p.y - 16,
          text: `FORGED ${getModDef(bonusMod).name}`,
          color: '#c77dff',
        });
      }
      break;
    }
    case 'skill': {
      if (!claimed.includes(rewardKey)) claimed.push(rewardKey);
      p.skillPoints += 1;
      state.events.push({ type: 'floating_text', x: p.x, y: p.y - 16, text: '+1 SKILL POINT!', color: '#ffd700' });
      break;
    }
    case 'dismantle': {
      if (!claimed.includes(rewardKey)) claimed.push(rewardKey);
      const salvageSlot: 0 | 1 = p.weapons[1] !== null ? 1 : 0;
      const salvaged = p.weapons[salvageSlot];
      if (salvaged) {
        for (const m of salvaged.mods) p.backpackMods.push(m);
        if (salvageSlot === 1) {
          p.weapons[1] = null;
          p.activeSlot = 0;
        } else {
          p.weapons[0] = createWeaponInstance(state, getOutcastDef(p.outcastId).startingWeaponUniqueId, false);
        }
      }
      const goldGain = 140 + state.act * 45;
      const modId = pickRandomModForNode(state);
      p.gold += goldGain;
      state.runStats.goldCollected = (state.runStats.goldCollected ?? 0) + goldGain;
      p.backpackMods.push(modId);
      state.events.push({
        type: 'floating_text',
        x: p.x,
        y: p.y - 16,
        text: `SALVAGED: +${goldGain}G + ${getModDef(modId).name}`,
        color: '#ff9c2a',
      });
      break;
    }
    case 'temper': {
      if (!claimed.includes(rewardKey)) claimed.push(rewardKey);
      const hpCost = Math.max(12, Math.round(p.maxHp * 0.15));
      p.maxHp = Math.max(45, p.maxHp - hpCost);
      p.hp = Math.min(p.maxHp, p.hp);
      p.weaponTemperBonus = Number(((p.weaponTemperBonus ?? 0) + 0.18).toFixed(2));
      state.events.push({
        type: 'floating_text',
        x: p.x,
        y: p.y - 16,
        text: `BLOOD TEMPER: +18% DMG (-${hpCost} MAX HP)`,
        color: '#ff4d6d',
      });
      break;
    }
  }

  markNodeCleared(state, state.currentNodeId);
  state.map.exitUnlocked = true;
  if (state.screenMode === 'campfire') {
    enterOverworld(state);
  }
  return true;
}

/**
 * Launches infinite Loop Mode (`loopCount += 1`) after defeating Corrupted
 * Krunked, keeping weapons, mods, skills, and scaling enemy HP/density/loot.
 */
export function startNextLoop(state: SimState): SimState {
  state.loopCount += 1;
  state.hitstopTicks = 0;
  state.lastKillHitstopTick = -999;
  state.paused = false;
  state.hubPanel = 'none';
  state.activeBossId = null;
  clearRoomHazardsAndFx(state);
  state.lokiToast = null;
  state.roomTransition = null;
  state.exitDwellTicks = 0;
  state.hubReturnDwellTicks = 0;
  state.areaClearBeatTicks = 0;
  state.combatQuietTicks = 0;
  state.stageBannerTicks = 0;
  state.shopStockCache = null;
  state.runStats.killerDefId = null;
  state.runStats.killerName = null;
  state.runStats.killerBossId = null;
  resetShieldDamageDebt(state);
  resetContactCooldowns(state);
  state.clearedNodeIds = ['act0_hub'];
  state.unlockedNodeIds = ['act0_hub', 'act0_weaponshop', 'act0_easytraining', 'act1_canyon'];

  const p = state.player;
  p.secondChanceUsed = false;
  p.postDashBonusTicks = 0;
  p.counterattackTicks = 0;
  p.hitFlashTicks = 0;
  p.speedBonusTicks = 0;
  p.abilityActiveTicks = 0;
  p.powerActiveTicks = 0;
  p.abilityCooldown = 0;
  p.abilityCharges = p.abilityMaxCharges;
  p.dashVx = 0;
  p.dashVy = 0;
  p.dashTicks = 0;
  p.bufferedInput.fire = 0;
  p.bufferedInput.ability = 0;
  p.bufferedInput.power = 0;
  p.bufferedInput.swap = 0;
  p.hp = p.maxHp;
  p.shield = p.maxShield;
  for (let a = 1; a <= 5; a++) {
    const idx = a as AmmoType;
    p.ammo[idx] = p.maxAmmo[idx];
  }

  enterNode(state, 'act1_canyon');
  state.hitstopTicks = 0;
  state.events.push({
    type: 'floating_text',
    x: p.x,
    y: p.y - 26,
    text: `LOOP ${state.loopCount} — RAGNAROK CONTINUES!`,
    color: '#ff2a85',
    scale: 1.4,
  });
  return state;
}

/**
 * Allocates one rank in a Yggdrasil Skill Tree node, verifying prerequisites,
 * Outcast eligibility, maxRank, and available `player.skillPoints`.
 */
export function allocateSkillNode(state: SimState, nodeId: string): boolean {
  const node = SKILL_NODE_BY_ID.get(nodeId);
  if (!node) return false;

  const p = state.player;
  if (node.outcastId !== 'shared' && node.outcastId !== p.outcastId) {
    return false;
  }

  const currentRank = state.skillRanks[node.id] ?? 0;
  if (currentRank >= node.maxRank) return false;
  if (p.skillPoints < node.costPerRank) return false;

  for (let i = 0; i < node.requires.length; i++) {
    if ((state.skillRanks[node.requires[i]] ?? 0) <= 0) {
      return false;
    }
  }

  const prevHpBonus = getSkillEffectValue(state.skillRanks, 'max_hp_add', 0, p.outcastId);
  const prevMaxAmmo = [...p.maxAmmo];

  p.skillPoints -= node.costPerRank;
  state.skillRanks[node.id] = currentRank + 1;

  // Apply immediate stat recalculations
  const nextHpBonus = getSkillEffectValue(state.skillRanks, 'max_hp_add', 0, p.outcastId);
  if (nextHpBonus > prevHpBonus) {
    const diff = nextHpBonus - prevHpBonus;
    p.maxHp += diff;
    p.hp = Math.min(p.maxHp, p.hp + diff);
  }

  const nextMaxAmmo = buildMaxAmmoTuple(state.skillRanks, p.shopAmmoCapBonus ?? 0);
  for (let a = 1; a <= 5; a++) {
    const idx = a as AmmoType;
    const diff = nextMaxAmmo[idx] - prevMaxAmmo[idx];
    p.maxAmmo[idx] = nextMaxAmmo[idx];
    if (diff > 0) {
      p.ammo[idx] = Math.min(p.maxAmmo[idx], p.ammo[idx] + diff);
    }
  }

  const outcast = getOutcastDef(p.outcastId);
  const costMult = getSkillEffectValue(state.skillRanks, 'power_cost_mult', 1, p.outcastId);
  p.powerChargeRequired = Math.max(30, Math.round(outcast.powerChargeRequired * costMult));

  state.events.push({
    type: 'floating_text',
    x: p.x,
    y: p.y - 16,
    text: `${node.name} RANK ${currentRank + 1}`,
    color: '#00f5d4',
  });
  return true;
}

function handleHubInteractions(state: SimState, input: InputFrame): void {
  if (!input.interactPressed) return;
  const p = state.player;

  let nearest = null;
  let bestDist = Infinity;
  for (let i = 0; i < state.hubInteractables.length; i++) {
    const item = state.hubInteractables[i];
    const d = Math.hypot(item.x - p.x, item.y - p.y);
    if (d <= item.radius + p.radius + 14 && d < bestDist) {
      bestDist = d;
      nearest = item;
    }
  }
  if (!nearest) return;

  if (nearest.id === 'bifrost') {
    enterOverworld(state);
    return;
  }

  if (nearest.id === 'training_dummy') {
    state.events.push({
      type: 'floating_text',
      x: nearest.x,
      y: nearest.y - 16,
      text: 'SHOOT ME TO TEST DPS!',
      color: '#fee440',
    });
    return;
  }

  const panelMap: Record<string, HubPanel> = {
    loki: 'loki',
    jotunn_matic: 'jotunn_matic',
    skill_tree: 'skill_tree',
    modifiers: 'modifiers',
    weapondex: 'weapondex',
    enemydex: 'enemydex',
  };
  const nextPanel = panelMap[nearest.id];
  if (nextPanel) {
    state.hubPanel = nextPanel;
  }
}

/**
 * Applies deterministic, RNG-free soft circle-circle separation pushout between
 * the player and living enemies/bosses so the player never stands buried inside
 * a boss hull and never tunnels into walls.
 */
function applyPlayerEnemySeparation(state: SimState): void {
  if (state.screenMode !== 'combat') return;
  const p = state.player;
  if (p.isInvisible || p.dashTicks > 0 || state.enemies.length === 0) return;

  // Pass 1: Soft separation from non-boss enemies so packs never swallow the player
  let mobPushX = 0;
  let mobPushY = 0;
  for (let i = 0; i < state.enemies.length; i++) {
    const e = state.enemies[i];
    if (e.hp <= 0 || e.isBoss || e.aiState === 'burrowed') continue;

    const minDist = p.radius + e.radius * 0.65;
    const dx = p.x - e.x;
    const dy = p.y - e.y;
    const distSq = dx * dx + dy * dy;
    if (distSq >= minDist * minDist) continue;

    let nx: number;
    let ny: number;
    let dist: number;
    if (distSq > 1e-8) {
      dist = Math.sqrt(distSq);
      nx = dx / dist;
      ny = dy / dist;
    } else {
      // Deterministic zero-NaN fallback when centers coincide exactly
      dist = 0;
      nx = 1;
      ny = 0;
    }

    const push = (minDist - dist) * 0.65;
    mobPushX += nx * push;
    mobPushY += ny * push;
  }

  if (mobPushX !== 0 || mobPushY !== 0) {
    const mobMag = Math.hypot(mobPushX, mobPushY);
    const maxMobPush = 9;
    if (mobMag > maxMobPush) {
      const scale = maxMobPush / mobMag;
      mobPushX *= scale;
      mobPushY *= scale;
    }
    const mobRes = resolveCircleVsTilemap(
      state.map,
      p.x,
      p.y,
      mobPushX,
      mobPushY,
      p.radius,
      false,
    );
    p.x = mobRes.x;
    p.y = mobRes.y;
  }

  // Pass 2: Authoritative boss-hull separation (runs after minions so packs can never
  // shove the player inside a boss body)
  let bossPushX = 0;
  let bossPushY = 0;
  let bossOverlapped = false;
  for (let i = 0; i < state.enemies.length; i++) {
    const e = state.enemies[i];
    if (e.hp <= 0 || !e.isBoss) continue;

    const minDist = p.radius + e.radius * 0.72;
    const dx = p.x - e.x;
    const dy = p.y - e.y;
    const distSq = dx * dx + dy * dy;
    if (distSq >= minDist * minDist) continue;

    let nx: number;
    let ny: number;
    let dist: number;
    if (distSq > 1e-8) {
      dist = Math.sqrt(distSq);
      nx = dx / dist;
      ny = dy / dist;
    } else {
      // Deterministic zero-NaN fallback when centers coincide exactly
      dist = 0;
      nx = 1;
      ny = 0;
    }

    const push = (minDist - dist) * 0.85;
    bossPushX += nx * push;
    bossPushY += ny * push;
    bossOverlapped = true;
  }

  if (!bossOverlapped || (bossPushX === 0 && bossPushY === 0)) return;

  const bossMag = Math.hypot(bossPushX, bossPushY);
  const maxBossPush = 14;
  if (bossMag > maxBossPush) {
    const scale = maxBossPush / bossMag;
    bossPushX *= scale;
    bossPushY *= scale;
  }

  const bossRes = resolveCircleVsTilemap(
    state.map,
    p.x,
    p.y,
    bossPushX,
    bossPushY,
    p.radius,
    false,
  );
  p.x = bossRes.x;
  p.y = bossRes.y;

  // If a wall blocked radial pushout away from a boss, apply a deterministic
  // tangential slip so the player rolls cleanly around the boss hull instead of
  // getting pinned inside the boss against a wall.
  if (bossRes.hitX || bossRes.hitY) {
    const mapCenterX = state.map.width * state.map.tileSize * 0.5;
    const mapCenterY = state.map.height * state.map.tileSize * 0.5;
    for (let i = 0; i < state.enemies.length; i++) {
      const e = state.enemies[i];
      if (!e.isBoss || e.hp <= 0) continue;
      const minDist = p.radius + e.radius * 0.72;
      const dx = p.x - e.x;
      const dy = p.y - e.y;
      const dist = Math.hypot(dx, dy);
      if (dist < minDist * 0.92) {
        const slip = Math.min(6, minDist - dist);
        let slipX = 0;
        let slipY = 0;
        if (bossRes.hitX && !bossRes.hitY) {
          const dirY = Math.abs(dy) > 1e-3 ? Math.sign(dy) : mapCenterY >= p.y ? 1 : -1;
          slipY = dirY * slip;
        } else if (bossRes.hitY && !bossRes.hitX) {
          const dirX = Math.abs(dx) > 1e-3 ? Math.sign(dx) : mapCenterX >= p.x ? 1 : -1;
          slipX = dirX * slip;
        } else {
          slipX = (mapCenterX >= p.x ? 1 : -1) * slip * 0.7;
          slipY = (mapCenterY >= p.y ? 1 : -1) * slip * 0.7;
        }
        const slipRes = resolveCircleVsTilemap(
          state.map,
          p.x,
          p.y,
          slipX,
          slipY,
          p.radius,
          false,
        );
        p.x = slipRes.x;
        p.y = slipRes.y;
      }
    }
  }
}

export function getSporeVentPhase(tick: number, tx: number, ty: number): 'dormant' | 'warmup' | 'active' {
  const phase = (tick + tx * 17 + ty * 31) % 180;
  if (phase >= 145) return 'active';
  if (phase >= 115) return 'warmup';
  return 'dormant';
}

export function getShockGridPhase(tick: number, tx: number, ty: number): 'dormant' | 'warmup' | 'active' {
  const phase = (tick + (tx + ty) * 6) % 180;
  if (phase >= 150) return 'active';
  if (phase >= 110) return 'warmup';
  return 'dormant';
}

/**
 * Advances deterministic biome-signature interactive floor hazards (Acid Pools,
 * rhythmic Spore Vents, rhythmic Shock Grids, and telegraphed Spike / Rune Plates)
 * affecting BOTH the player and ground enemies symmetrically.
 */
function stepBiomeTileHazards(state: SimState): void {
  if (state.screenMode !== 'combat') return;
  const map = state.map;
  const ts = map.tileSize;
  const p = state.player;
  const pTx = worldToTile(p.x, ts);
  const pTy = worldToTile(p.y, ts);
  const pTile = getTileAt(map, pTx, pTy);

  // 1. Player standing on AcidFloor, SporeVent, or ShockGrid
  if (!p.isInvisible && p.dashTicks <= 0) {
    if (pTile === TileKind.AcidFloor) {
      p.acidShredTicks = Math.max(p.acidShredTicks ?? 0, 90);
      if (state.tick % 32 === 0) {
        applyDamageToPlayer(state, 6, p.x, p.y, 'acid', { name: 'CORROSIVE ACID' });
      }
    } else if (pTile === TileKind.ShockGrid && getShockGridPhase(state.tick, pTx, pTy) === 'active') {
      p.shockSlowTicks = Math.max(p.shockSlowTicks ?? 0, 45);
      if (state.tick % 18 === 0) {
        applyDamageToPlayer(state, 8, p.x, p.y, 'lightning', { name: 'SHOCK GRID' });
      }
    }
    // Check 3x3 neighborhood around player for erupting Spore Vents (22px cloud radius)
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const vx = pTx + dx;
        const vy = pTy + dy;
        if (getTileAt(map, vx, vy) !== TileKind.SporeVent) continue;
        if (getSporeVentPhase(state.tick, vx, vy) !== 'active') continue;
        const vcx = tileToWorldCenter(vx, ts);
        const vcy = tileToWorldCenter(vy, ts);
        if (Math.hypot(p.x - vcx, p.y - vcy) <= 22 + p.radius) {
          p.acidShredTicks = Math.max(p.acidShredTicks ?? 0, 90);
          if (state.tick % 16 === 0) {
            applyDamageToPlayer(state, 7, vcx, vcy, 'acid', { name: 'TOXIC SPORE VENT' });
          }
        }
      }
    }
  }

  // 2. Ground enemies stepping on AcidFloor, SporeVent, or ShockGrid (friendly-fire environmental tactics!)
  let enemyHitAny = false;
  for (let i = 0; i < state.enemies.length; i++) {
    const e = state.enemies[i];
    if (e.hp <= 0 || e.aiState === 'burrowed' || e.defId === 'training_dummy') continue;
    const def = getEnemyDef(e.defId);
    const isFlier = def.archetype === 'flier';
    const etx = worldToTile(e.x, ts);
    const ety = worldToTile(e.y, ts);
    const eTile = getTileAt(map, etx, ety);

    if (!isFlier && eTile === TileKind.AcidFloor) {
      e.status.acidTicks = Math.max(e.status.acidTicks, 60);
      e.status.acidTier = Math.max(e.status.acidTier, 1);
    } else if (!isFlier && eTile === TileKind.ShockGrid && getShockGridPhase(state.tick, etx, ety) === 'active') {
      e.status.shockTicks = Math.max(e.status.shockTicks, 45);
      if ((state.tick + e.id * 3) % 28 === 0) {
        applyDamageToEnemy(state, e, 8, { element: 'lightning', lightningTier: 2, fromEnvironment: true });
        enemyHitAny = true;
      }
    }

    if (eTile === TileKind.SporeVent && getSporeVentPhase(state.tick, etx, ety) === 'active') {
      e.status.acidTicks = Math.max(e.status.acidTicks, 60);
      e.status.acidTier = Math.max(e.status.acidTier, 1);
      if ((state.tick + e.id * 7) % 30 === 0) {
        applyDamageToEnemy(state, e, 4, { element: 'acid', acidTier: 1, fromEnvironment: true });
        enemyHitAny = true;
      }
    }
  }

  // 3. Telegraphed Spike / Rune Pressure Plates (arm -> windup -> erupt -> cooldown)
  const plates = map.spikePlates;
  if (plates && plates.length > 0) {
    for (let i = 0; i < plates.length; i++) {
      const pl = plates[i];
      if (getTileAt(map, pl.tx, pl.ty) !== TileKind.SpikePlate) continue;
      const pcx = tileToWorldCenter(pl.tx, ts);
      const pcy = tileToWorldCenter(pl.ty, ts);

      if (pl.cooldownTicks > 0) {
        pl.cooldownTicks -= 1;
        if (pl.activeTicks > 0) pl.activeTicks -= 1;
        continue;
      }
      if (pl.activeTicks > 0) {
        pl.activeTicks -= 1;
        continue;
      }
      if (pl.armTicks > 0) {
        pl.armTicks -= 1;
        if (pl.armTicks === 0) {
          pl.activeTicks = 24;
          pl.cooldownTicks = 75;
          state.events.push({
            type: 'wall_crack',
            tileX: pl.tx,
            tileY: pl.ty,
            x: pcx,
            y: pcy,
            ratio: 0.3,
          });
          if (!p.isInvisible && p.dashTicks <= 0 && Math.hypot(p.x - pcx, p.y - pcy) <= 14 + p.radius) {
            applyDamageToPlayer(state, 14, pcx, pcy, 'none', { name: 'RUNE SPIKE PLATE' });
          }
          for (let ei = 0; ei < state.enemies.length; ei++) {
            const e = state.enemies[ei];
            if (e.hp <= 0 || e.aiState === 'burrowed') continue;
            if (Math.hypot(e.x - pcx, e.y - pcy) <= 15 + e.radius) {
              applyDamageToEnemy(state, e, 28, { fromEnvironment: true, piercesShield: true });
              enemyHitAny = true;
            }
          }
        }
        continue;
      }

      // Idle plate: arm when player or any ground enemy steps on it
      let stepped = !p.isInvisible && pTx === pl.tx && pTy === pl.ty;
      if (!stepped) {
        for (let ei = 0; ei < state.enemies.length; ei++) {
          const e = state.enemies[ei];
          if (e.hp <= 0 || e.aiState === 'burrowed') continue;
          if (getEnemyDef(e.defId).archetype === 'flier') continue;
          if (worldToTile(e.x, ts) === pl.tx && worldToTile(e.y, ts) === pl.ty) {
            stepped = true;
            break;
          }
        }
      }
      if (stepped) {
        pl.armTicks = 28; // Clear ~0.47s windup click before spikes erupt
      }
    }
  }

  if (enemyHitAny) {
    pruneDeadEnemies(state);
  }
}

/**
 * Advances the entire simulation by exactly one deterministic 60 Hz tick.
 */
export function stepSim(state: SimState, input: InputFrame): SimState {
  // Handle pause toggle
  if (input.pausePressed && (state.screenMode === 'combat' || state.screenMode === 'hub')) {
    state.paused = !state.paused;
    if (state.paused) {
      state.player.modDetach = null;
    }
  }

  // Tick Loki commentary toast countdown
  if (state.lokiToast) {
    state.lokiToast.ticksLeft -= 1;
    if (state.lokiToast.ticksLeft <= 0) {
      state.lokiToast = null;
    }
  }

  // Pause & non-action screens hold gameplay physics cleanly
  if (
    state.paused ||
    (state.screenMode !== 'combat' && state.screenMode !== 'hub') ||
    (state.screenMode === 'hub' && state.hubPanel !== 'none')
  ) {
    if (state.paused || state.screenMode !== 'combat' || !input.detachModHeld) {
      state.player.modDetach = null;
    }
    return state;
  }

  // Micro-hitstop freeze frames for heavy crits, explosive kills, & boss phase shifts
  // Buffer any edge-triggered inputs pressed during hitstop so actions are never dropped.
  if (state.hitstopTicks > 0) {
    if (!input.detachModHeld) {
      state.player.modDetach = null;
    }
    const buf = state.player.bufferedInput;
    if (input.firePrimaryPressed) buf.fire = INPUT_BUFFER_TICKS;
    if (input.abilityPressed) buf.ability = INPUT_BUFFER_TICKS;
    if (input.powerPressed) buf.power = INPUT_BUFFER_TICKS;
    if (input.swapWeaponPressed) buf.swap = INPUT_BUFFER_TICKS;
    state.hitstopTicks -= 1;
    state.camera.shakeTrauma = Math.max(0, state.camera.shakeTrauma - 0.02);
    return state;
  }

  state.tick += 1;
  if (state.screenMode === 'combat') {
    state.runStats.elapsedTicks += 1;
  }

  const p = state.player;
  p.prevX = p.x;
  p.prevY = p.y;
  p.prevAimAngle = p.aimAngle;

  if (state.screenMode === 'combat' && (state.stageBannerTicks ?? 0) > 0) {
    state.stageBannerTicks = (state.stageBannerTicks ?? 1) - 1;
  }
  if (state.screenMode === 'combat' && (state.areaClearBeatTicks ?? 0) > 0) {
    state.areaClearBeatTicks = (state.areaClearBeatTicks ?? 1) - 1;
  }

  // 0. Deliberate Bifrost Port-In arrival beat & Exit Hatch dive-out wipe
  if (state.screenMode === 'combat' && state.roomTransition) {
    p.modDetach = null;
    const rt = state.roomTransition;
    rt.ticksElapsed += 1;
    const aimDxT = input.aimWorldX - p.x;
    const aimDyT = input.aimWorldY - p.y;
    if (aimDxT * aimDxT + aimDyT * aimDyT > 1e-4) {
      p.aimAngle = Math.atan2(aimDyT, aimDxT);
      p.facing = aimDxT >= 0 ? 1 : -1;
    }
    p.vx = 0;
    p.vy = 0;
    p.animFrame = 0;
    p.animTimer = 0;
    stepEnemiesCalmIdle(state);

    if (rt.phase === 'port_in') {
      // Allow pressing [E] at the always-active training Return-to-Hub hatch immediately at tick 0
      if (
        input.interactPressed &&
        state.map.hubReturnX !== undefined &&
        state.map.hubReturnY !== undefined &&
        Math.hypot(p.x - state.map.hubReturnX, p.y - state.map.hubReturnY) <= EXIT_INTERACT_RADIUS
      ) {
        state.hubReturnDwellTicks = EXIT_DWELL_REQUIRED_TICKS;
        beginHatchPortOut(state, 'hub', state.map.hubReturnX, state.map.hubReturnY);
        updateCamera(state, input);
        return state;
      }
      const remaining = Math.max(0, rt.durationTicks - rt.ticksElapsed);
      p.iframes = Math.max(p.iframes, remaining + 1);
      const engaged =
        Math.hypot(input.moveX, input.moveY) > 0.15 ||
        input.firePrimary ||
        input.firePrimaryPressed ||
        input.abilityPressed;
      if (
        rt.ticksElapsed >= rt.durationTicks ||
        (rt.ticksElapsed >= rt.earlyReleaseTick && engaged)
      ) {
        state.roomTransition = null;
        p.iframes = 6;
      }
      updateCamera(state, input);
      return state;
    }

    // phase === 'port_out': draw hero smoothly into glowing emerald floor hatch before room handoff
    const dest = rt.destination ?? 'overworld';
    const hatchTargetX =
      dest === 'hub' ? (state.map.hubReturnX ?? state.map.exitX) : state.map.exitX;
    const hatchTargetY =
      dest === 'hub' ? (state.map.hubReturnY ?? state.map.exitY) : state.map.exitY;
    p.iframes = Math.max(p.iframes, Math.max(1, rt.durationTicks - rt.ticksElapsed));
    p.x += (hatchTargetX - p.x) * 0.28;
    p.y += (hatchTargetY - p.y) * 0.28;
    if (rt.ticksElapsed >= rt.durationTicks) {
      state.roomTransition = null;
      state.exitDwellTicks = 0;
      state.hubReturnDwellTicks = 0;
      if (dest === 'victory') {
        state.hitstopTicks = 0;
        state.screenMode = 'victory';
      } else if (dest === 'hub') {
        enterHub(state);
      } else {
        enterOverworld(state);
      }
      return state;
    }
    updateCamera(state, input);
    return state;
  }

  // 1. Update 6-tick input buffers and status timers
  updateInputBuffers(state, input);
  if (p.iframes > 0) p.iframes -= 1;
  if (p.hitFlashTicks > 0) p.hitFlashTicks -= 1;
  if (p.speedBonusTicks > 0) p.speedBonusTicks -= 1;
  if ((p.counterattackTicks ?? 0) > 0) {
    p.counterattackTicks = (p.counterattackTicks ?? 1) - 1;
  }
  if ((p.postDashBonusTicks ?? 0) > 0 && p.dashTicks === 0) {
    p.postDashBonusTicks = (p.postDashBonusTicks ?? 1) - 1;
  }
  if ((p.killStreakTicks ?? 0) > 0) {
    p.killStreakTicks = (p.killStreakTicks ?? 1) - 1;
    if (p.killStreakTicks <= 0) p.killStreakStacks = 0;
  }
  if ((p.tempArmorTicks ?? 0) > 0) {
    p.tempArmorTicks = (p.tempArmorTicks ?? 1) - 1;
    if (p.tempArmorTicks <= 0) p.tempArmor = 0;
  }
  if ((p.acidShredTicks ?? 0) > 0) {
    p.acidShredTicks = (p.acidShredTicks ?? 1) - 1;
  }
  if ((p.shockSlowTicks ?? 0) > 0) {
    p.shockSlowTicks = (p.shockSlowTicks ?? 1) - 1;
  }
  if (state.waveState && state.waveState.bannerTicks > 0) {
    state.waveState.bannerTicks -= 1;
  }

  // 2. Buffered weapon swap
  if (p.bufferedInput.swap > 0) {
    if (p.weapons[1] !== null) {
      p.activeSlot = p.activeSlot === 0 ? 1 : 0;
    }
    p.bufferedInput.swap = 0;
  }

  // 3. Compute effective stats for active weapon & sync passive player bonuses
  const activeWeapon = p.weapons[p.activeSlot];
  const activeDef = activeWeapon ? getWeaponDef(activeWeapon.uniqueId) : getWeaponDef(1015);
  const activeStats = activeWeapon
    ? computeEffectiveWeaponStats(
        activeDef,
        activeWeapon.mods,
        activeWeapon.golden,
        state.skillRanks,
        p.outcastId,
        activeWeapon.overclockLevel ?? 0,
        p.weaponTemperBonus ?? 0,
      )
    : computeEffectiveWeaponStats(activeDef, [], false, state.skillRanks, p.outcastId);
  syncPlayerDerivedStats(state, activeStats);

  // Passive shield regeneration & Endless/Recycler ammo regeneration
  if (p.maxShield > 0 && p.shield < p.maxShield && state.tick % 90 === 0 && p.iframes === 0) {
    const prevShield = p.shield;
    p.shield = Math.min(p.maxShield, p.shield + 2);
    recordShieldRegen(state, p.shield - prevShield);
  }
  if (activeStats.passiveAmmoRegen > 0 && activeDef.ammoType !== 0) {
    const interval = Math.max(10, Math.round(60 / activeStats.passiveAmmoRegen));
    if (state.tick % interval === 0) {
      const aType = activeDef.ammoType;
      p.ammo[aType] = Math.min(p.maxAmmo[aType], p.ammo[aType] + 1);
    }
  }

  // 4. Aim direction
  const aimDx = input.aimWorldX - p.x;
  const aimDy = input.aimWorldY - p.y;
  if (aimDx * aimDx + aimDy * aimDy > 1e-4) {
    p.aimAngle = Math.atan2(aimDy, aimDx);
    p.facing = aimDx >= 0 ? 1 : -1;
  }

  // 5. Outcast Abilities & Powers
  stepOutcastAbilities(state, input);

  // 6. Player Movement + Sliding Tilemap Collision + Ice Slick Friction + Passives
  const outcast = getOutcastDef(p.outcastId);
  const runMods = computeRunModifiers(state.activeModifiers);
  const skillSpeedMult = getSkillEffectValue(state.skillRanks, 'move_speed_mult', 1, p.outcastId);
  const mooseSpeedMult =
    p.outcastId === 'leifi' ? 1 + (p.mooseMuscleClears ?? 0) * 0.05 : 1;
  const brittaMomentumMult =
    p.outcastId === 'britta' && (p.killStreakStacks ?? 0) > 0
      ? 1 + (p.killStreakStacks ?? 0) * 0.08
      : 1;
  const hyperTempoMult = runMods.hyperTempoAdrenaline ? 1.15 : 1;
  const shockSlowMult = (p.shockSlowTicks ?? 0) > 0 ? 0.72 : 1;
  let moveSpeed =
    outcast.moveSpeed *
    skillSpeedMult *
    mooseSpeedMult *
    brittaMomentumMult *
    hyperTempoMult *
    shockSlowMult *
    activeStats.speedMult;

  if (p.outcastId === 'leifi' && p.abilityActiveTicks > 0 && p.powerActiveTicks <= 0) {
    moveSpeed *= 0.78; // Horn Shield moves steadier while invulnerable
  } else if (p.outcastId === 'leifi' && p.powerActiveTicks > 0) {
    moveSpeed *= 1.65; // Trample Charge high-speed stampede
  } else if (p.speedBonusTicks > 0) {
    const speedSurge =
      p.outcastId === 'stellan'
        ? getSkillEffectValue(state.skillRanks, 'overdrive_speed_mult', 1.15, p.outcastId)
        : p.outcastId === 'gustaf' && p.isInvisible
          ? Math.min(
              1.95,
              1.28 *
                (1 +
                  (getSkillEffectValue(state.skillRanks, 'ghost_walk_bonus', 1, p.outcastId) - 1) *
                    0.65),
            )
          : 1.28;
    moveSpeed *= speedSurge;
  }

  if (p.dashTicks > 0) {
    p.dashTicks -= 1;
    const res = resolveCircleVsTilemap(state.map, p.x, p.y, p.dashVx, p.dashVy, p.radius, false);
    p.x = res.x;
    p.y = res.y;
    const exitScale = p.dashTicks === 0 ? 0.35 : 1;
    p.vx = res.vx * exitScale;
    p.vy = res.vy * exitScale;
  } else {
    let mx = input.moveX;
    let my = input.moveY;
    const mLen = Math.hypot(mx, my);
    if (mLen > 1) {
      mx /= mLen;
      my /= mLen;
    }

    const desiredVx = mx * moveSpeed;
    const desiredVy = my * moveSpeed;
    const playerTile = getTileAt(
      state.map,
      worldToTile(p.x, state.map.tileSize),
      worldToTile(p.y, state.map.tileSize),
    );
    const onIceSlick = playerTile === TileKind.IceSlick;

    if (onIceSlick) {
      // Crisp low-friction crystalline ice slick slide momentum (controllable, never traps)
      if (mLen > 0.05) {
        p.vx = p.vx * 0.91 + desiredVx * 0.14;
        p.vy = p.vy * 0.91 + desiredVy * 0.14;
      } else {
        p.vx *= 0.94;
        p.vy *= 0.94;
        if (Math.abs(p.vx) < 0.05) p.vx = 0;
        if (Math.abs(p.vy) < 0.05) p.vy = 0;
      }
      const iceCap = moveSpeed * 1.38;
      const curIceSpd = Math.hypot(p.vx, p.vy);
      if (curIceSpd > iceCap) {
        p.vx = (p.vx / curIceSpd) * iceCap;
        p.vy = (p.vy / curIceSpd) * iceCap;
      }
    } else if (mLen > 0.05) {
      // Razor-crisp twin-stick acceleration while letting brief knockback decay smoothly
      const curSpd = Math.hypot(p.vx, p.vy);
      const accel = curSpd > moveSpeed * 1.12 && p.hitFlashTicks >= 5 ? 0.45 : 0.72;
      p.vx = p.vx * (1 - accel) + desiredVx * accel;
      p.vy = p.vy * (1 - accel) + desiredVy * accel;
    } else {
      // Planted 2-3 tick stop halt on key release (zero ice-skating); preserve brief damage kick
      const stopDrag = p.hitFlashTicks >= 5 ? 0.62 : 0.22;
      p.vx *= stopDrag;
      p.vy *= stopDrag;
      if (Math.abs(p.vx) < 0.06) p.vx = 0;
      if (Math.abs(p.vy) < 0.06) p.vy = 0;
    }

    const res = resolveCircleVsTilemap(state.map, p.x, p.y, p.vx, p.vy, p.radius, false);
    p.x = res.x;
    p.y = res.y;
    p.vx = res.vx;
    p.vy = res.vy;
  }

  // Player walk animation & footstep events
  const movedDist = Math.hypot(p.x - p.prevX, p.y - p.prevY);
  if (movedDist > 0.25) {
    p.animTimer += 1;
    if (p.animTimer >= 7) {
      p.animTimer = 0;
      p.animFrame = (p.animFrame + 1) % 4;
    }
    p.stepTimer += 1;
    if (p.stepTimer >= 16) {
      p.stepTimer = 0;
      state.events.push({ type: 'footstep', x: p.x, y: p.y, biomeId: state.map.biomeId });
    }
  } else {
    p.animFrame = 0;
    p.animTimer = 0;
  }

  const prevEnemyCount = state.enemies.length;
  const prevDamageDealt = p.damageDealt;
  const prevPlayerHp = p.hp;

  // 7. Weapon execution, dual-wield, burst continuation, drones
  stepWeapons(state, input, activeStats);

  // 8. Companions (Turretmouth, Drillnose, Seedling, Whirlpool, Ball of Doom, Gun Drone)
  updateCompanions(state);

  // 9. Swept Projectile Physics & Collisions
  stepProjectiles(state);

  if (state.screenMode !== 'combat' && state.screenMode !== 'hub') {
    updateCamera(state, input);
    return state;
  }

  if (p.damageDealt > prevDamageDealt || p.hp < prevPlayerHp || state.enemies.length < prevEnemyCount) {
    state.combatQuietTicks = 0;
  }

  // 10. Enemy & Two-Phase Boss AI + Boss Hazards + Elemental Status Effects
  stepEnemies(state);
  stepBossHazards(state);
  stepStatusEffects(state);

  if (state.screenMode !== 'combat' && state.screenMode !== 'hub') {
    updateCamera(state, input);
    return state;
  }

  if (p.damageDealt > prevDamageDealt || p.hp < prevPlayerHp || state.enemies.length < prevEnemyCount) {
    state.combatQuietTicks = 0;
  }

  // 10b. Soft player-vs-enemy/boss separation pushout (tilemap-safe, deterministic)
  applyPlayerEnemySeparation(state);

  // 11. Pickups, Chests, Lava & Biome-Signature Tile Hazards (Acid, Spore Vents, Shock Grids, Spike Plates)
  const consumedFloorInteract = input.interactPressed && findNearestFloorInteractable(state) !== null;
  stepPickups(state, input);
  checkPlayerLavaHazard(state);
  stepBiomeTileHazards(state);

  // Prolonged-combat dry-lock safeguard: if ALL equipped weapon slots stay dry for 6s in combat,
  // drop a tactical Outpost Emergency Ammo Supply pack nearby so ammo softlocks are impossible.
  if (state.screenMode === 'combat' && state.enemies.length > 0) {
    const getSlotEffectiveAmmoCost = (slot: 0 | 1): number => {
      const w = p.weapons[slot];
      if (!w) return 0;
      const d = getWeaponDef(w.uniqueId);
      if (d.ammoType === 0) return 0;
      if (slot === p.activeSlot) return Math.max(1, activeStats.ammoCost);
      return Math.max(
        1,
        computeEffectiveWeaponStats(
          d,
          w.mods,
          w.golden,
          state.skillRanks,
          p.outcastId,
          w.overclockLevel ?? 0,
          p.weaponTemperBonus ?? 0,
        ).ammoCost,
      );
    };
    const canFireSlot = (slot: 0 | 1): boolean => {
      const w = p.weapons[slot];
      if (!w) return false;
      const d = getWeaponDef(w.uniqueId);
      return d.ammoType === 0 || p.ammo[d.ammoType] >= getSlotEffectiveAmmoCost(slot);
    };
    if (!canFireSlot(0) && !canFireSlot(1)) {
      const nextDry = (state.combatDryTicks ?? 0) + 1;
      if (nextDry >= EMERGENCY_RESUPPLY_DRY_TICKS) {
        state.combatDryTicks = 0;
        const targetSlot: 0 | 1 | null =
          activeDef.ammoType !== 0
            ? p.activeSlot
            : p.weapons[1] && getWeaponDef(p.weapons[1].uniqueId).ammoType !== 0
              ? 1
              : p.weapons[0] && getWeaponDef(p.weapons[0].uniqueId).ammoType !== 0
                ? 0
                : null;
        const targetDef =
          targetSlot !== null && p.weapons[targetSlot]
            ? getWeaponDef(p.weapons[targetSlot]!.uniqueId)
            : null;
        if (targetSlot !== null && targetDef && targetDef.ammoType !== 0) {
          const aType = targetDef.ammoType;
          const effCost = getSlotEffectiveAmmoCost(targetSlot);
          const value = Math.max(
            24,
            effCost * 2,
            Math.round(p.maxAmmo[aType] * 0.3),
          );
          const dropX = p.x + Math.cos(p.aimAngle + Math.PI * 0.5) * 26;
          const dropY = p.y + Math.sin(p.aimAngle + Math.PI * 0.5) * 26;
          spawnPickup(state, 'ammo', dropX, dropY, { value, ammoType: aType, lifeTicks: 36000 });
          state.events.push({
            type: 'floating_text',
            x: dropX,
            y: dropY - 12,
            text: 'EMERGENCY AMMO!',
            color: '#ffbe0b',
            scale: 0.9,
          });
        }
      } else {
        state.combatDryTicks = nextDry;
      }
    } else {
      state.combatDryTicks = 0;
    }
  } else {
    state.combatDryTicks = 0;
  }

  // 12. Anti-Camping Fimbulwinter Freeze Storm (combat only)
  stepFreezeStorm(state);

  // 13. Hub Landmarks vs Combat Room Clear, Arena/Infinite Waves, Shrine Altar & Bifrost Exit Portal
  if (state.screenMode === 'hub') {
    handleHubInteractions(state, input);
  } else if (state.screenMode === 'combat') {
    // Shrine Altar re-interaction when player approaches altar and presses [E]
    if (state.shrineState && !state.shrineState.resolved && !state.shrineState.modalOpen && !consumedFloorInteract) {
      const distAltar = Math.hypot(p.x - state.shrineState.altarX, p.y - state.shrineState.altarY);
      if (distAltar <= EXIT_INTERACT_RADIUS && input.interactPressed) {
        state.shrineState.modalOpen = true;
      }
    }

    // 3-Wave Arena Gauntlet intermission & next-wave spawning
    const ws = state.waveState;
    if (ws && ws.mode === 'arena' && ws.intermissionTicks > 0) {
      ws.intermissionTicks -= 1;
      if (ws.intermissionTicks === 0) {
        const arenaNode = getOverworldNode(state.currentNodeId);
        ws.wave += 1;
        ws.bannerText =
          ws.wave === ws.maxWaves ? `WAVE ${ws.wave} / ${ws.maxWaves} — FINAL!` : `WAVE ${ws.wave} / ${ws.maxWaves}`;
        ws.bannerTicks = 150;
        spawnRoomOrWaveEnemies(state, arenaNode, collectWaveSpawnPoints(state), ws.wave);
        state.events.push({
          type: 'floating_text',
          x: p.x,
          y: p.y - 28,
          text: ws.bannerText,
          color: '#ff9c2a',
          scale: 1.25,
        });
      }
    }

    // Infinite Survival Next-Wave Altar dwell / [E] push-your-luck trigger
    // Strictly arbitrates against the unlocked Extract Hatch so standing on or
    // closer to the Extract Hatch NEVER hijacks [E] into starting the next wave.
    let consumedNextWaveInteract = false;
    if (ws && ws.mode === 'infinite' && ws.awaitingNextWave && !state.roomTransition) {
      const distNext = Math.hypot(p.x - ws.nextWaveX, p.y - ws.nextWaveY);
      const distExit = Math.hypot(p.x - state.map.exitX, p.y - state.map.exitY);
      const closerToNext = !state.map.exitUnlocked || distNext < distExit;
      const interactNext =
        !consumedFloorInteract && input.interactPressed && isNextWaveInteractPreferred(state);
      if (distNext <= EXIT_DWELL_RADIUS && closerToNext) {
        ws.nextWaveDwellTicks = Math.min(EXIT_DWELL_REQUIRED_TICKS, ws.nextWaveDwellTicks + 1);
      } else if (ws.nextWaveDwellTicks > 0) {
        ws.nextWaveDwellTicks = Math.max(0, ws.nextWaveDwellTicks - 2);
      }
      if (interactNext || ws.nextWaveDwellTicks >= EXIT_DWELL_REQUIRED_TICKS) {
        consumedNextWaveInteract = interactNext;
        triggerNextInfiniteWave(state);
      }
    }

    const arenaStillEscalating = Boolean(
      ws && ws.mode === 'arena' && (ws.intermissionTicks > 0 || (ws.maxWaves !== null && ws.wave < ws.maxWaves)),
    );
    if (ws && ws.mode === 'arena' && ws.intermissionTicks === 0 && ws.maxWaves !== null && ws.wave < ws.maxWaves && state.enemies.length === 0) {
      ws.wavesCleared += 1;
      ws.intermissionTicks = 90;
      ws.bannerText = `WAVE ${ws.wave} CLEAR · SUPPLY DROP!`;
      ws.bannerTicks = 90;
      // Inter-wave ammo + health supply drops!
      const dropSpot = findNearestWalkablePos(state.map, p.x + 28, p.y);
      const ammoType: AmmoType = activeDef.ammoType !== 0 ? activeDef.ammoType : 1;
      spawnPickup(state, 'ammo', dropSpot.x, dropSpot.y, {
        value: Math.max(24, Math.round(p.maxAmmo[ammoType] * 0.3)),
        ammoType,
      });
      spawnPickup(state, 'hp', dropSpot.x - 18, dropSpot.y, { value: 25 });
      state.events.push({
        type: 'floating_text',
        x: p.x,
        y: p.y - 30,
        text: `WAVE ${ws.wave}/${ws.maxWaves} CLEAR!`,
        color: '#ffd257',
        scale: 1.2,
      });
    } else if (!arenaStillEscalating && !state.map.exitUnlocked && state.enemies.length === 0) {
      state.map.exitUnlocked = true;
      state.combatQuietTicks = 0;
      state.areaClearBeatTicks = AREA_CLEAR_BEAT_TICKS;
      if (prevEnemyCount > 0) {
        state.hitstopTicks = Math.max(state.hitstopTicks, AREA_CLEAR_HITSTOP_TICKS);
      }
      if (ws && ws.mode === 'infinite') {
        ws.wavesCleared += 1;
        ws.awaitingNextWave = true;
        ws.nextWaveDwellTicks = 0;
        ws.bannerText = `WAVE ${ws.wave} CLEAR!`;
        ws.bannerTicks = 150;
        state.runStats.infiniteWavesCleared = Math.max(
          state.runStats.infiniteWavesCleared ?? 0,
          ws.wavesCleared,
        );
      } else if (ws && ws.mode === 'arena') {
        ws.wavesCleared = ws.maxWaves ?? 3;
        ws.bannerText = 'ARENA CHAMPION! CLAIM SPOILS';
        ws.bannerTicks = 180;
      }
      state.runStats.roomsCleared += 1;
      markNodeCleared(state, state.currentNodeId);

      // Leifi Moose Muscle skill permanently rewards room clears (+10 Max HP & +5% speed per clear)
      if (p.outcastId === 'leifi') {
        const stacks = getSkillEffectValue(
          state.skillRanks,
          'moose_muscle_stacks',
          0,
          p.outcastId,
        );
        if (stacks > 0) {
          const hpGain = Math.round(10 * stacks);
          p.maxHp += hpGain;
          p.hp = Math.min(p.maxHp, p.hp + hpGain);
          p.mooseMuscleClears = Math.min(10, (p.mooseMuscleClears ?? 0) + stacks);
        }
      }

      // Guarantee every cleared combat/arena node offers at least 1 loose weapon/mod for swapping,
      // awards a modest clear bounty so fast builds never starve at Midgard Bazaar,
      // and celebrate cleared training grounds & Wave 3 Arena clears with bonus reward chests.
      const clearedNode = getOverworldNode(state.currentNodeId);
      const isTrainingClear = clearedNode.nodeType === 'training';
      if (!isTrainingClear && clearedNode.act >= 1) {
        const goldMult =
          getSkillEffectValue(state.skillRanks, 'gold_gain_mult', 1, p.outcastId) *
          (ws?.goldMult ?? 1);
        const clearBounty = Math.round((45 + clearedNode.act * 20) * goldMult);
        p.gold += clearBounty;
        state.runStats.goldCollected = (state.runStats.goldCollected ?? 0) + clearBounty;
        state.runStats.score += clearBounty * 2;
      }
      if (isTrainingClear) {
        const rewardSpot = findNearestWalkablePos(state.map, state.map.exitX - 36, state.map.exitY);
        spawnPickup(state, 'chest_weapon', rewardSpot.x, rewardSpot.y);
      } else if (clearedNode.nodeType === 'arena') {
        // Guaranteed high-tier (Tier 4+ in Act 1, Tier 5+ in Loop 1+) Weapon Chest + Tier 2+ Loose Mod payout on Wave 3 Arena clear!
        const arenaMinTier = Math.min(6, Math.max(4, clearedNode.act + 3 + state.loopCount));
        const chestSpot = findNearestWalkablePos(state.map, state.map.exitX - 28, state.map.exitY);
        const chestMod = pickRandomModForNode(state);
        spawnPickup(state, 'chest_weapon', chestSpot.x, chestSpot.y, {
          golden: true,
          minWeaponTier: arenaMinTier,
          mods: [chestMod],
        });
        let arenaLooseMod = pickRandomModForNode(state);
        if (getModDef(arenaLooseMod).tier < 2) {
          const highMods = MODS.filter((m) => m.tier >= 2);
          if (highMods.length > 0) arenaLooseMod = pick(state, highMods).id;
        }
        spawnPickup(state, 'mod', chestSpot.x + 18, chestSpot.y + 8, {
          modId: arenaLooseMod,
        });
      } else if (
        clearedNode.nodeType === 'combat' &&
        !state.pickups.some((pk) => pk.kind === 'weapon' || pk.kind === 'mod')
      ) {
        const dropSpot = findNearestWalkablePos(state.map, state.map.exitX - 18, state.map.exitY);
        spawnPickup(state, 'weapon', dropSpot.x, dropSpot.y, {
          weaponUniqueId: pickRandomWeaponForNode(state),
          mods: [pickRandomModForNode(state)],
        });
      }

      state.events.push({ type: 'portal_open', x: state.map.exitX, y: state.map.exitY });
      state.events.push({
        type: 'floating_text',
        x: p.x,
        y: p.y - 36,
        text: isTrainingClear
          ? 'TRAINING COMPLETE!'
          : ws?.mode === 'infinite'
            ? `WAVE ${ws.wave} CLEAR!`
            : ws?.mode === 'arena'
              ? 'ARENA CONQUERED!'
              : 'AREA CLEAR!',
        color: '#3df299',
        scale: isTrainingClear ? 1.2 : 1.1,
      });
    }

    // Always-active training ground Return-to-Hub escape hatch (active from tick 0)
    if (
      state.map.hubReturnX !== undefined &&
      state.map.hubReturnY !== undefined &&
      !state.roomTransition
    ) {
      const distToHub = Math.hypot(p.x - state.map.hubReturnX, p.y - state.map.hubReturnY);
      const interactHub =
        !consumedFloorInteract && distToHub <= EXIT_INTERACT_RADIUS && input.interactPressed;
      if (distToHub <= EXIT_DWELL_RADIUS) {
        state.hubReturnDwellTicks = Math.min(
          EXIT_DWELL_REQUIRED_TICKS,
          (state.hubReturnDwellTicks ?? 0) + 1,
        );
      } else if ((state.hubReturnDwellTicks ?? 0) > 0) {
        state.hubReturnDwellTicks = Math.max(0, (state.hubReturnDwellTicks ?? 0) - 2);
      }
      if (interactHub || (state.hubReturnDwellTicks ?? 0) >= EXIT_DWELL_REQUIRED_TICKS) {
        state.hubReturnDwellTicks = EXIT_DWELL_REQUIRED_TICKS;
        beginHatchPortOut(state, 'hub', state.map.hubReturnX, state.map.hubReturnY);
      }
    }

    // Intentional floor exit hatch descent: require pressing [E] (when not looting nearby)
    // or standing centered on the open hatch for a deliberate 0.55s (33-tick) charge ring.
    if (state.map.exitUnlocked && !state.roomTransition) {
      const distToExit = Math.hypot(p.x - state.map.exitX, p.y - state.map.exitY);
      const dest: 'overworld' | 'victory' =
        state.map.exitKind === 'end_run' ? 'victory' : 'overworld';
      const interactTrigger =
        !consumedFloorInteract &&
        !consumedNextWaveInteract &&
        distToExit <= EXIT_INTERACT_RADIUS &&
        input.interactPressed &&
        !isNextWaveInteractPreferred(state);
      if (distToExit <= EXIT_DWELL_RADIUS) {
        state.exitDwellTicks = Math.min(
          EXIT_DWELL_REQUIRED_TICKS,
          (state.exitDwellTicks ?? 0) + 1,
        );
      } else if ((state.exitDwellTicks ?? 0) > 0) {
        state.exitDwellTicks = Math.max(0, (state.exitDwellTicks ?? 0) - 2);
      }
      if (interactTrigger || (state.exitDwellTicks ?? 0) >= EXIT_DWELL_REQUIRED_TICKS) {
        state.exitDwellTicks = EXIT_DWELL_REQUIRED_TICKS;
        beginHatchPortOut(state, dest, state.map.exitX, state.map.exitY);
      }
    }
  }

  // 14. Smooth 20% Look-Ahead Clamped Camera
  updateCamera(state, input);

  return state;
}
