// ============================================================================
// KRUNKEDFALL — Master 60 Hz Deterministic Simulation Step & State Transitions
// ============================================================================
// Pure, DOM-free 60 Hz fixed-timestep loop, smooth look-ahead camera, Hub &
// Overworld transitions, Workbench modding, Shop, Campfire, Skill Tree, and
// infinite Loop Mode scaling.

import {
  LOGICAL_HEIGHT,
  LOGICAL_WIDTH,
  type ActId,
  type AmmoType,
  type BiomeNodeDef,
  type EnemyAffix,
  type HubPanel,
  type InputFrame,
  type OutcastId,
  type PlayerState,
  type ShopUpgradeCounts,
  type SimEvent,
  type SimState,
  type SkinId,
  type WeaponInstance,
} from '../contracts/index.js';
import {
  MOD_BY_ID,
  SKILL_NODE_BY_ID,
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
  applyEnemyAffixes,
  checkPlayerLavaHazard,
  createEnemyState,
  emitLokiComment,
  findNearestFloorInteractable,
  markNodeCleared,
  pickRandomModForNode,
  pickRandomWeaponForNode,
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
  getSkillEffectValue,
  getWeaponModLimit,
  recordShieldRegen,
  resetShieldDamageDebt,
  syncPlayerDerivedStats,
} from './modGraph.js';
import { chance, nextInt, normalizeSeed, pick } from './rng.js';
import { computeReachableMask, findNearestWalkablePos, worldToTile } from './tilemap.js';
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
 * Returns the pill-backed world label rendered above an unlocked combat exit
 * hatch: switches from `EXIT` to `[E] DESCEND` (or `[E] END RUN`) within 64px.
 */
export function getExitHatchPromptText(
  state: Pick<SimState, 'screenMode' | 'map' | 'player'>,
  interactGlyph = '[E]',
): string | null {
  if (state.screenMode !== 'combat' || !state.map.exitUnlocked) return null;
  const dist = Math.hypot(state.player.x - state.map.exitX, state.player.y - state.map.exitY);
  const isEndRun = state.map.exitKind === 'end_run';
  if (dist <= EXIT_PROMPT_RADIUS) {
    return `${interactGlyph} ${isEndRun ? 'END RUN' : 'DESCEND'}`;
  }
  return isEndRun ? 'END RUN' : 'EXIT';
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

  // Spawn enemies scaled cleanly by node difficulty, room count, and loop count
  // Round 2 pacing trims Act 1-2 density (~18%) so fights flow pocket-by-pocket
  const pool = node.enemyPool.length > 0 ? node.enemyPool : ['bandit'];
  const nonDummyPool = pool.filter((id) => id !== 'training_dummy');
  const activePool = nonDummyPool.length > 0 ? nonDummyPool : pool;
  const rawBaseCount =
    node.nodeType === 'stash'
      ? 2
      : node.nodeType === 'training'
        ? node.id === 'act0_easytraining'
          ? 3
          : node.id === 'act0_mediumtraining'
            ? 4
            : 5
        : node.nodeType === 'arena'
          ? Math.round((12 + node.difficultyTier) * (node.act <= 2 ? 0.82 : 1.0))
          : 5 + node.roomCount * 2 + Math.floor(node.difficultyTier * 0.75);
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
  const isLoopCombatRoom =
    state.loopCount >= 1 &&
    (node.nodeType === 'combat' || node.nodeType === 'arena' || node.nodeType === 'infinite');
  const invasionPool =
    isLoopCombatRoom && node.act === 1
      ? LOOP_INVASION_POOL_ACT1
      : isLoopCombatRoom && node.act === 2
        ? LOOP_INVASION_POOL_ACT2
        : null;
  const invasionRate = Math.min(0.35, 0.25 + Math.max(0, state.loopCount - 1) * 0.05);
  const minInvaders = invasionPool ? Math.max(1, Math.floor(totalEnemies * 0.22)) : 0;
  let invaderCount = 0;

  const eliteRate = state.loopCount >= 2 ? 0.42 : 0.3;
  const minElites = isLoopCombatRoom && totalEnemies >= 3 ? (state.loopCount >= 2 ? 3 : 2) : 0;
  let eliteCount = 0;

  for (let i = 0; i < totalEnemies; i++) {
    const pt = world.spawnPoints[i % world.spawnPoints.length];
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
    if (node.nodeType === 'training' && defId === 'training_dummy') {
      // Keep Hub shooting-range dummy at 500 HP for DPS checks, while making training
      // ground target dummies crisp and destroyable so practice rooms never bog down.
      enemy.maxHp = TRAINING_DUMMY_COMBAT_HP;
      enemy.hp = TRAINING_DUMMY_COMBAT_HP;
    }
    if (
      isLoopCombatRoom &&
      defId !== 'training_dummy' &&
      !enemy.isBoss &&
      (chance(state, eliteRate) || (totalEnemies - i <= minElites - eliteCount && eliteCount < minElites))
    ) {
      const firstAffix = pick(state, ALL_ELITE_AFFIXES);
      const rolled: EnemyAffix[] = [firstAffix];
      if (state.loopCount >= 2 && (eliteCount % 2 === 0 || chance(state, 0.6))) {
        const remaining = ALL_ELITE_AFFIXES.filter((a) => a !== firstAffix);
        rolled.push(pick(state, remaining));
      }
      applyEnemyAffixes(state, enemy, rolled);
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
  const hpBonus = getSkillEffectValue(state.skillRanks, 'max_hp_add', 0);
  const powerCostMult = getSkillEffectValue(state.skillRanks, 'power_cost_mult', 1);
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

  const limit = getWeaponModLimit(state.skillRanks);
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
 * Executes a Campfire rest action (`heal`, `ammo`, `upgrade`, `skill`).
 */
export function useCampfireAction(
  state: SimState,
  action: 'heal' | 'ammo' | 'upgrade' | 'skill',
): boolean {
  const p = state.player;
  const claimed = getCampfireClaimedList(state);
  const rewardKey = `${state.loopCount}:${state.currentNodeId}:${action}`;

  if ((action === 'skill' || action === 'upgrade') && claimed.includes(rewardKey)) {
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

  const prevHpBonus = getSkillEffectValue(state.skillRanks, 'max_hp_add', 0);
  const prevMaxAmmo = [...p.maxAmmo];

  p.skillPoints -= node.costPerRank;
  state.skillRanks[node.id] = currentRank + 1;

  // Apply immediate stat recalculations
  const nextHpBonus = getSkillEffectValue(state.skillRanks, 'max_hp_add', 0);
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
  const costMult = getSkillEffectValue(state.skillRanks, 'power_cost_mult', 1);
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
    ? computeEffectiveWeaponStats(activeDef, activeWeapon.mods, activeWeapon.golden, state.skillRanks)
    : computeEffectiveWeaponStats(activeDef, [], false, state.skillRanks);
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

  // 6. Player Movement + Sliding Tilemap Collision
  const outcast = getOutcastDef(p.outcastId);
  const skillSpeedMult = getSkillEffectValue(state.skillRanks, 'move_speed_mult', 1);
  const mooseSpeedMult =
    p.outcastId === 'leifi' ? 1 + (p.mooseMuscleClears ?? 0) * 0.05 : 1;
  let moveSpeed = outcast.moveSpeed * skillSpeedMult * mooseSpeedMult * activeStats.speedMult;

  if (p.outcastId === 'leifi' && p.abilityActiveTicks > 0 && p.powerActiveTicks <= 0) {
    moveSpeed *= 0.78; // Horn Shield moves steadier while invulnerable
  } else if (p.outcastId === 'leifi' && p.powerActiveTicks > 0) {
    moveSpeed *= 1.65; // Trample Charge high-speed stampede
  } else if (p.speedBonusTicks > 0) {
    const speedSurge =
      p.outcastId === 'stellan'
        ? getSkillEffectValue(state.skillRanks, 'overdrive_speed_mult', 1.15)
        : p.outcastId === 'gustaf' && p.isInvisible
          ? Math.min(
              1.95,
              1.28 * (1 + (getSkillEffectValue(state.skillRanks, 'ghost_walk_bonus', 1) - 1) * 0.65),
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
    if (mLen > 0.05) {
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

  // 11. Pickups, Chests & Lava Hazards (track whether [E] interacted with a floor gun/mod beside exit hatch)
  const consumedFloorInteract = input.interactPressed && findNearestFloorInteractable(state) !== null;
  stepPickups(state, input);
  checkPlayerLavaHazard(state);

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
        computeEffectiveWeaponStats(d, w.mods, w.golden, state.skillRanks).ammoCost,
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

  // 13. Hub Landmarks vs Combat Room Clear & Bifrost Exit Portal
  if (state.screenMode === 'hub') {
    handleHubInteractions(state, input);
  } else if (state.screenMode === 'combat') {
    if (!state.map.exitUnlocked && state.enemies.length === 0) {
      state.map.exitUnlocked = true;
      state.combatQuietTicks = 0;
      state.areaClearBeatTicks = AREA_CLEAR_BEAT_TICKS;
      if (prevEnemyCount > 0) {
        state.hitstopTicks = Math.max(state.hitstopTicks, AREA_CLEAR_HITSTOP_TICKS);
      }
      state.runStats.roomsCleared += 1;
      markNodeCleared(state, state.currentNodeId);

      // Leifi Moose Muscle skill permanently rewards room clears (+10 Max HP & +5% speed per clear)
      if (p.outcastId === 'leifi') {
        const stacks = getSkillEffectValue(state.skillRanks, 'moose_muscle_stacks', 0);
        if (stacks > 0) {
          const hpGain = Math.round(10 * stacks);
          p.maxHp += hpGain;
          p.hp = Math.min(p.maxHp, p.hp + hpGain);
          p.mooseMuscleClears = Math.min(10, (p.mooseMuscleClears ?? 0) + stacks);
        }
      }

      // Guarantee every cleared combat/arena node offers at least 1 loose weapon/mod for swapping,
      // awards a modest clear bounty so fast builds never starve at Midgard Bazaar,
      // and celebrate cleared training grounds with a bonus reward weapon chest beside the exit.
      const clearedNode = getOverworldNode(state.currentNodeId);
      const isTrainingClear = clearedNode.nodeType === 'training';
      if (!isTrainingClear && clearedNode.act >= 1) {
        const goldMult = getSkillEffectValue(state.skillRanks, 'gold_gain_mult', 1);
        const clearBounty = Math.round((45 + clearedNode.act * 20) * goldMult);
        p.gold += clearBounty;
        state.runStats.goldCollected = (state.runStats.goldCollected ?? 0) + clearBounty;
        state.runStats.score += clearBounty * 2;
      }
      if (isTrainingClear) {
        const rewardSpot = findNearestWalkablePos(state.map, state.map.exitX - 36, state.map.exitY);
        spawnPickup(state, 'chest_weapon', rewardSpot.x, rewardSpot.y);
      } else if (
        (clearedNode.nodeType === 'combat' || clearedNode.nodeType === 'arena') &&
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
        text: isTrainingClear ? 'TRAINING COMPLETE!' : 'AREA CLEAR!',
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
        !consumedFloorInteract && distToExit <= EXIT_INTERACT_RADIUS && input.interactPressed;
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
