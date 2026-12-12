// ============================================================================
// KRUNKEDFALL — Deterministic Simulation Public Barrel (src/sim/index.ts)
// ============================================================================
// 100% pure, DOM-free, deterministic 60 Hz simulation engine.

export {
  createRngState,
  normalizeSeed,
  nextUint32,
  nextFloat,
  nextInt,
  nextRange,
  pick,
  chance,
  type RngCarrier,
} from './rng.js';

export { hashSimState } from './hash.js';

export {
  DEFAULT_DESTRUCTIBLE_WALL_HP,
  DEFAULT_COVER_CRATE_HP,
  EXPLOSIVE_BARREL_RADIUS,
  EXPLOSIVE_BARREL_DAMAGE,
  EXPLOSIVE_BARREL_MAX_SELF_DAMAGE,
  setBarrelDetonationHandler,
  isExplosiveBarrelCoord,
  isExplosiveBarrelTile,
  createEmptyTileMap,
  enforceOuterBedrock,
  isOuterPerimeter,
  isSolidTile,
  isBlockingForMover,
  isWalkableTile,
  isDestructibleTile,
  worldToTile,
  tileToWorldCenter,
  getTileAt,
  setTileAt,
  damageTile,
  damageTilesInRadius,
  verifyMapConnectivity,
  computeReachableMask,
  ensureMapConnectivity,
  ensureSingleWalkableComponent,
  thickenAndCleanWallSlivers,
  countInteriorWallIslands,
  findNearestWalkablePos,
} from './tilemap.js';

export {
  sweepProjectileVsTilemap,
  sweepSegmentVsCircle,
  hasLineOfSight,
  resolveCircleVsTilemap,
  type TileRayHit,
  type CircleSweepHit,
  type SlideResolution,
} from './collision.js';

export {
  BASE_WEAPON_MOD_LIMIT,
  isMeleeWeaponDef,
  getSkillEffectValue,
  getWeaponModLimit,
  computeRunModifiers,
  computeEffectiveWeaponStats,
  computeWeaponComparison,
  computeModAttachPreview,
  syncPlayerDerivedStats,
  type EffectiveWeaponStats,
  type ModAttachPreview,
  type RunModifierSummary,
  type StatComparisonRow,
} from './modGraph.js';

export {
  hasInnateExplosivePayload,
  createWeaponInstance,
  updateWeaponTimers,
  tryFireWeapon,
  stepWeapons,
} from './weaponExec.js';

export {
  INPUT_BUFFER_TICKS,
  MAX_COMPANIONS,
  updateInputBuffers,
  triggerOutcastAbility,
  triggerOutcastPower,
  stepOutcastAbilities,
  updateCompanions,
} from './abilities.js';

export {
  MAX_PROJECTILES,
  MAX_PLAYER_RANGED_PROJECTILES,
  MAX_ENEMIES,
  MAX_PICKUPS,
  FLOOR_INTERACT_RADIUS,
  MOD_DETACH_HOLD_TICKS,
  reserveProjectileSlot,
  createEmptyStatus,
  addCameraTrauma,
  triggerHitstop,
  emitLokiComment,
  markNodeCleared,
  createEnemyState,
  spawnPickup,
  pickRandomWeaponForNode,
  pickRandomModForNode,
  findNearestFloorInteractable,
  findModDetachTarget,
  grantPlayerXp,
  classifyEnemyKillTier,
  applyDamageToEnemy,
  pruneDeadEnemies,
  applyDamageToPlayer,
  triggerExplosion,
  stepProjectiles,
  stepStatusEffects,
  collectPickupNow,
  stepPickups,
  checkPlayerLavaHazard,
  type DamageKillerInfo,
  type EnemyDamageOpts,
  type EnemyKillTier,
  type ModDetachTarget,
} from './combat.js';

export {
  ENEMY_ALERT_LOS_RANGE,
  ENEMY_SNIPER_ALERT_LOS_RANGE,
  ENEMY_ALERT_PROXIMITY_RANGE,
  ENEMY_CHAIN_AGGRO_RANGE,
  ENEMY_DEAGGRO_RANGE,
  STRAGGLER_HUNT_THRESHOLD,
  STRAGGLER_QUIET_TICKS,
  isStragglerHuntActive,
  ENEMY_AIM_LOCK_PROGRESS,
  POCKET_STAGGER_RADIUS,
  MAX_WAKE_STAGGER_TICKS,
  computePocketWakeStagger,
  CHARGER_TELEGRAPH_TICKS,
  SNIPER_TELEGRAPH_TICKS,
  BOMBER_TELEGRAPH_TICKS,
  getRangedTelegraphTicks,
  stepEnemies,
  stepEnemiesCalmIdle,
} from './ai.js';

export {
  createEmptyBossHazards,
  clearBossHazards,
  stepBossHazards,
  spawnBossById,
  transitionBossToPhase2,
  triggerActiveBossPhase2,
  onBossDefeated,
  stepBossAI,
} from './bosses.js';

export {
  DEFAULT_FREEZE_THRESHOLD_TICKS,
  BOSS_FREEZE_THRESHOLD_TICKS,
  FREEZE_RAMP_TICKS,
  MAX_FROST_CRYSTALS,
  isTrainingNodeId,
  createInitialFreezeStormState,
  resetFreezeStorm,
  setFreezeStormIntensity,
  stepFreezeStorm,
} from './freezeStorm.js';

export {
  generateHubLayout,
  generateNodeMap,
  generateShopOffers,
  type GeneratedWorld,
} from './worldgen.js';

export {
  BASE_MAX_AMMO,
  TRAINING_DUMMY_COMBAT_HP,
  PORT_IN_DURATION_TICKS,
  PORT_IN_EARLY_RELEASE_TICK,
  PORT_OUT_DURATION_TICKS,
  EXIT_DWELL_REQUIRED_TICKS,
  EXIT_DWELL_RADIUS,
  EXIT_INTERACT_RADIUS,
  EXIT_PROMPT_RADIUS,
  STAGE_BANNER_DURATION_TICKS,
  AREA_CLEAR_HITSTOP_TICKS,
  AREA_CLEAR_BEAT_TICKS,
  formatActRoman,
  getExitHatchPromptText,
  getHubReturnHatchPromptText,
  createNeutralInput,
  createInitialSimState,
  drainSimEvents,
  enterHub,
  enterOverworld,
  enterNode,
  setPlayerOutcast,
  equipWeaponByUniqueId,
  attachModToWeapon,
  detachModFromWeapon,
  upgradeWeaponGolden,
  buyShopOffer,
  useCampfireAction,
  startNextLoop,
  allocateSkillNode,
  stepSim,
} from './step.js';
