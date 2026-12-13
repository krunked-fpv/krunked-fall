// ============================================================================
// KRUNKEDFALL — Canonical Shared Contracts (Single Source of Truth)
// ============================================================================
// Imported by src/data, src/sim, src/render, src/assets, src/audio, src/input,
// src/ui, src/app, tools/, scripts/, and tests/.
// ZERO DOM / browser globals allowed here so src/sim stays 100% pure & headless.

export const LOGICAL_WIDTH = 640;
export const LOGICAL_HEIGHT = 360;
export const SIM_HZ = 60;
export const SIM_DT = 1 / SIM_HZ;
export const TILE_SIZE = 16;
export const SAVE_STORAGE_KEY = 'krunked_krunkedfall_save_v1';
export const SAVE_SCHEMA_VERSION = 1;

export type AmmoType = 0 | 1 | 2 | 3 | 4 | 5;
export const AMMO_NAMES: readonly [string, string, string, string, string, string] = [
  'MELEE',
  'BULLETS',
  'SHELLS',
  'BOLTS',
  'EXPLOSIVES',
  'ENERGY',
];

export type WeaponClass = 0 | 1; // 0 = Ranged/Heavy, 1 = Melee
export type WeaponTier = 1 | 2 | 3 | 4 | 5 | 6;
export type FiringMode = 0 | 1; // 0 = Standard/Auto, 1 = Burst/Spin-up/Charge
export type SpreadType = 0 | 1; // 0 = Random Cone, 1 = Even Fan
export type DamageType = 0 | 1 | 2 | 3; // 0 = Kinetic, 1 = Explosive, 2 = Energy, 3 = Melee Cleave

export type RangedWeaponArchetype =
  | 'standard'
  | 'pierce_rail'
  | 'beam'
  | 'charge_bow'
  | 'chain_lightning'
  | 'flame_spray'
  | 'lobbed_grenade'
  | 'cluster_flak'
  | 'rocket_accel'
  | 'floor_mine'
  | 'bouncer'
  | 'sawblade'
  | 'boomerang'
  | 'shatter'
  | 'exotic_rat'
  | 'exotic_entangler'
  | 'exotic_pulverizer'
  | 'plasma_heavy';

export type MeleeWeaponArchetype = 'cleave' | 'thrust' | 'grind' | 'slam';

export type WeaponArchetype = RangedWeaponArchetype | MeleeWeaponArchetype;

export type ProjectileBehaviorKind =
  | 'bullet'
  | 'rail'
  | 'flame_plume'
  | 'lobbed'
  | 'cluster'
  | 'flak'
  | 'rocket'
  | 'mine'
  | 'sawblade'
  | 'boomerang'
  | 'shatter'
  | 'rat'
  | 'entangler'
  | 'pulverizer'
  | 'orbit'
  | 'plasma_bfg'
  | 'beam_marker';

export type MineSubKind = 'frag' | 'flak' | 'spider' | 'slugger' | 'laser';

export type ElementType =
  | 'none'
  | 'burn'
  | 'freeze'
  | 'acid'
  | 'explosive'
  | 'radioactive'
  | 'lightning';

export type OutcastId =
  | 'britta'
  | 'leifi'
  | 'gustaf'
  | 'einar'
  | 'gunilla'
  | 'trulls'
  | 'stellan'
  | 'hilda';

export type SkinId =
  | 'original'
  | 'wastelander'
  | 'frost_walker'
  | 'warlord'
  | 'fire_walker'
  | 'snakecharmer'
  | 'ascended'
  | 'champion'
  | 'overlord'
  | 'krunkedslayer';

export type BossId = 'fenrir' | 'skadi' | 'loki_body' | 'hel' | 'surtur' | 'krunked';
export type ActId = 0 | 1 | 2 | 3;

export type NodeType =
  | 'hub'
  | 'training'
  | 'combat'
  | 'arena'
  | 'boss'
  | 'shop'
  | 'campfire'
  | 'stash'
  | 'infinite'
  | 'shrine';

export type ScreenMode =
  | 'title'
  | 'hub'
  | 'overworld'
  | 'combat'
  | 'workbench'
  | 'shop'
  | 'campfire'
  | 'victory'
  | 'gameover';

export type HubPanel =
  | 'none'
  | 'loki'
  | 'jotunn_matic'
  | 'skill_tree'
  | 'modifiers'
  | 'weapondex'
  | 'enemydex'
  | 'challenges';

export type TargetFps = 30 | 60 | 90 | 120;
export type AssetPackMode = 'builtin' | 'custom';

export const enum TileKind {
  Floor = 0,
  WallDestructible = 1,
  WallBedrock = 2,
  PitOrWater = 3,
  Lava = 4,
  Rubble = 5,
  CoverCrate = 6,
  IceSlick = 7,
  AcidFloor = 8,
  SporeVent = 9,
  ShockGrid = 10,
  SpikePlate = 11,
  CrackedSecretWall = 12,
  EmpBarrel = 13,
}

// ============================================================================
// DECLARATIVE DATA CONTRACTS (src/data/*)
// ============================================================================

export interface WeaponSoundRef {
  soundId: number | null;
  soundKey: string | null;
  volume: number;
  pitch: number;
}

export interface WeaponDef {
  id: number;
  uniqueId: number;
  name: string; // Krunked-sanitized display name
  spriteId: number;
  spriteKey: string;
  flashSpriteKey: string;
  crosshairSpriteKey: string;
  crosshairColor: string;
  weaponTier: WeaponTier;
  weaponPool: number;
  class: WeaponClass;
  price: number;
  firingMode: FiringMode;
  ammoType: AmmoType;
  ammoCost: number;
  cooldown: number; // ticks at 60 Hz
  burstCooldown: number;
  burstCount: number;
  projectileObject: number;
  projectileAmount: number;
  projectileSpeed: number; // px/tick at 60 Hz
  projectileSpread: number; // degrees
  spreadType: SpreadType;
  projectileOffset: number;
  projectileOffsetIgnoreWall: boolean;
  damageType: DamageType;
  baseDamage: number;
  damageFactor: number;
  projectileScale: number;
  heatseekingRate: number;
  animationStyle: number;
  firingAnimationStyle: number;
  animationSpeed: number;
  spriteRecoil: number;
  spriteRecoilAngle: number;
  userKnockback: number;
  knockbackOnlyWhenStill: boolean;
  screenshakeAmount: number;
  spriteFlashFrames: number;
  overheat: number;
  overheatFactor: number;
  ejectionType: number;
  ejectionAmount: number;
  ejectionTiming: number;
  windupMax: number;
  extraProjectileBounces: number;
  zoomFactor: number;
  laserSight: boolean;
  refundChance: number;
  lifestealChance: number;
  burnTier: number;
  freezeTier: number;
  explosiveTier: number;
  acidTier: number;
  radioactiveTier: number;
  golden: number;
  goldenCost: number;
  stashedOffset: { x: number; y: number };
  isLocked: boolean;
  killsUnlock: number;
  reflectsProjectiles?: boolean;
  soundFire: WeaponSoundRef;
  soundEquip: WeaponSoundRef;
  soundReload: WeaponSoundRef;
}

export interface ModStatDelta {
  cooldownMult?: number;
  burstCountAdd?: number;
  projectileAmountAdd?: number;
  projectileAmountMult?: number;
  projectileSpeedMult?: number;
  projectileSpreadAdd?: number;
  projectileSpreadMult?: number;
  damageMult?: number;
  projectileScaleMult?: number;
  extraBouncesAdd?: number;
  heatseekingAdd?: number;
  overheatMult?: number;
  lifestealAdd?: number;
  refundChanceAdd?: number;
  burnTierAdd?: number;
  freezeTierAdd?: number;
  acidTierAdd?: number;
  explosiveTierAdd?: number;
  radioactiveTierAdd?: number;
  lightningTierAdd?: number;
  laserSight?: boolean;
  pierceAdd?: number;
  chainJump?: boolean;
  magnetPull?: boolean;
  sentientTurret?: boolean;
  armorAdd?: number;
  shieldAdd?: number;
  speedMult?: number;
  pickupRangeMult?: number;
  passiveAmmoRegen?: number;
  meleeExtraAttack?: boolean;
  meleeAutoAttack?: boolean;
  selfDamageImmune?: boolean;
  elementImmune?: ElementType;
  elementImmunes?: ElementType[];
  knockbackMult?: number;
  goldBullet?: boolean;
  teleportShot?: boolean;
  etherealShot?: boolean;
  ragnarokNova?: boolean;
  ammoCostMult?: number;
  lifeTicksMult?: number;
  critChanceAdd?: number;
  splitOnHitCount?: number;
  onKillNovaElement?: ElementType;
  critChainCount?: number;
  orbitSatellites?: number;
  boomerangReturn?: boolean;
  cursedGlassMult?: number;
  frostPuddleTrail?: boolean;
}

export interface ModDef {
  id: string;
  sourceKey: string;
  name: string;
  description: string;
  tier: 1 | 2 | 3;
  category: 'barrel' | 'trigger' | 'mag' | 'rune' | 'utility' | 'defense';
  price: number;
  iconKey: string;
  accentColor: string;
  modifiers: ModStatDelta;
}

export interface SkillNodeDef {
  id: string;
  outcastId: OutcastId | 'shared';
  name: string;
  description: string;
  branch: 'left' | 'center' | 'right';
  tier: 1 | 2 | 3 | 4;
  maxRank: number;
  costPerRank: number;
  requires: string[];
  x: number; // normalized 0..1 tree coordinate
  y: number;
  effectKey: string;
  valuesPerRank: number[];
}

export interface OutcastDef {
  id: OutcastId;
  sourceKey: string;
  name: string;
  title: string;
  spriteKey: string;
  maxHp: number;
  moveSpeed: number; // px/tick at 60 Hz
  startingWeaponUniqueId: number;
  secondaryWeaponUniqueId?: number;
  abilityName: string;
  abilityDesc: string;
  abilityCooldownTicks: number;
  abilityMaxCharges: number;
  powerName: string;
  powerDesc: string;
  powerChargeRequired: number;
  powerDurationTicks: number;
  passiveName: string;
  passiveDesc: string;
  accentColor: string;
  skillNodeIds: string[];
}

export interface SkinDef {
  id: SkinId;
  sourceKey: string;
  name: string;
  unlockCondition: string;
  paletteSwap: [string, string, string];
}

export type EnemyArchetype =
  | 'rusher'
  | 'shooter'
  | 'sniper'
  | 'bomber'
  | 'charger'
  | 'turret'
  | 'spawner'
  | 'summoner'
  | 'mimic'
  | 'giant'
  | 'flier'
  | 'boss';

export type EnemyTacticalRole =
  | 'standard'
  | 'shield_bearer'
  | 'healer_totem'
  | 'burrower'
  | 'hazard_layer'
  | 'loot_goblin'
  | 'multi_shot';

export type EnemyAffix =
  | 'shielded'
  | 'vampiric'
  | 'hasted'
  | 'splitter'
  | 'volatile';

export interface EnemyDef {
  id: string;
  sourceKey: string;
  name: string;
  spriteKey: string;
  archetype: EnemyArchetype;
  tacticalRole?: EnemyTacticalRole;
  actMin: ActId;
  actMax: ActId;
  maxHp: number;
  speed: number;
  radius: number;
  contactDamage: number;
  projectileDamage: number;
  projectileSpeed: number;
  fireCooldownTicks: number;
  xpValue: number;
  goldValue: number;
  scoreValue: number;
  elementResist?: ElementType;
  isBoss?: boolean;
  bossId?: BossId;
  bossPhase?: 1 | 2;
  splitsOnDeath?: string;
  splitCount?: number;
  tintColor: string;
}

export interface BossDef {
  id: BossId;
  act: ActId;
  nodeId: string;
  phase1Name: string;
  phase2Name: string;
  phase1SourceKey: string;
  phase2SourceKey: string;
  phase1Hp: number;
  phase2Hp: number;
  radius: number;
  musicKeyIntro: string;
  musicKeyA: string;
  musicKeyB: string;
  musicKeyOutro: string;
  spritePhase1Key: string;
  spritePhase2Key: string;
  accentColor: string;
  phase2Color: string;
  arenaBiomeId: string;
  phase1Patterns: string[];
  phase2Patterns: string[];
}

export interface BiomePalette {
  floorColorA: string;
  floorColorB: string;
  wallTopColor: string;
  wallFaceColor: string;
  ambientColor: [number, number, number, number];
  accentGlow: [number, number, number];
  weather: 'none' | 'snow' | 'ash' | 'sand' | 'spores' | 'lava' | 'rain';
  hasWaterDistort?: boolean;
  hasLavaLake?: boolean;
}

export interface BiomeNodeDef {
  id: string;
  act: ActId;
  sourceName: string;
  displayName: string;
  nodeType: NodeType;
  mapX: number; // world overworld coordinate
  mapY: number;
  tileX: number;
  tileY: number;
  connections: string[];
  biomeId: string;
  musicKey: string;
  ambienceKey?: string;
  palette: BiomePalette;
  enemyPool: string[];
  bossId?: BossId;
  difficultyTier: number;
  roomCount: number;
  destructibleRatio: number;
}

export interface RunModifierDef {
  id: string;
  name: string;
  description: string;
  ruleTwistLabel: string;
  ruleTwistDesc: string;
  enemyHpMult: number;
  enemySpeedMult: number;
  dropQualityBonus: number;
  freezeRateMult: number;
  scoreMult: number;
}

export interface ChallengeDef {
  id: string;
  description: string;
  targetType:
    | 'kills'
    | 'mod'
    | 'node'
    | 'boss'
    | 'loop'
    | 'outcast_kills'
    | 'weapon_class_kills'
    | 'secret_walls'
    | 'infinite_waves';
  targetValue: number | string;
  outcastId?: OutcastId;
  ammoType?: AmmoType;
  rewardGold: number;
  rewardSkillPoints: number;
}

// ============================================================================
// SIMULATION STATE CONTRACTS (src/sim/*)
// ============================================================================

export interface InputFrame {
  moveX: number; // -1..1
  moveY: number; // -1..1
  aimWorldX: number;
  aimWorldY: number;
  firePrimary: boolean;
  firePrimaryPressed: boolean;
  abilityPressed: boolean;
  powerPressed: boolean;
  swapWeaponPressed: boolean;
  interactPressed: boolean;
  detachModHeld?: boolean;
  reloadOrVentPressed: boolean;
  pausePressed: boolean;
}

export interface ModDetachProgress {
  targetKind: 'ground_weapon' | 'active_weapon';
  pickupId?: number;
  modId: string;
  ticksHeld: number;
  requiredTicks: number;
  x: number;
  y: number;
}

export interface WeaponInstance {
  instanceId: number;
  uniqueId: number;
  golden: boolean;
  mods: string[]; // ModDef.id[]
  overheat: number; // 0..1
  overheatedLockTicks: number;
  windup: number; // 0..1
  cooldownTicks: number;
  burstRemaining: number;
  burstTicks: number;
  recoilOffset: number;
  recoilAngle: number;
  prevRecoilOffset?: number;
  prevRecoilAngle?: number;
  flashTicks: number;
  kills: number;
  chargeRatio?: number;
  wasFireHeld?: boolean;
  chargeAimAngle?: number;
  chargeAimWorldX?: number;
  chargeAimWorldY?: number;
  meleeEchoRemaining?: number;
  meleeEchoTicks?: number;
  meleeEchoStep?: number;
  grindFuelTick?: number;
  overclockLevel?: number;
  bonusSockets?: number;
}

export interface StatusEffects {
  burnTicks: number;
  burnTier: number;
  freezeTicks: number;
  freezeTier: number;
  acidTicks: number;
  acidTier: number;
  radTicks: number;
  radTier: number;
  shockTicks: number;
  snareTicks?: number;
}

export interface WeaponGroundHazard {
  id: number;
  kind: 'fire' | 'acid' | 'cryo' | 'rad';
  x: number;
  y: number;
  radius: number;
  damage: number;
  lifeTicks: number;
  maxLifeTicks: number;
  tickInterval: number;
  color: string;
  roomNodeId: string;
}

export interface ActiveWeaponBeam {
  id: number;
  segments: Array<{ x0: number; y0: number; x1: number; y1: number }>;
  width: number;
  color: string;
  lifeTicks: number;
  maxLifeTicks: number;
  prismatic?: boolean;
  roomNodeId: string;
}

export interface WeaponLightningArc {
  id: number;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  width: number;
  color: string;
  lifeTicks: number;
  maxLifeTicks: number;
  roomNodeId: string;
}

export interface WeaponWarpFlash {
  id: number;
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  color: string;
  lifeTicks: number;
  maxLifeTicks: number;
  roomNodeId: string;
}

export interface BossTelegraph {
  kind: 'line' | 'circle' | 'cone' | 'ring';
  x: number;
  y: number;
  targetX: number;
  targetY: number;
  radius: number;
  progress: number; // 0..1
  color: string;
}

export interface EnemyGroundHazard {
  id: number;
  kind: 'acid' | 'fire' | 'spore' | 'rad' | 'mortar' | 'volatile_nova';
  x: number;
  y: number;
  radius: number;
  damage: number;
  lifeTicks: number;
  maxLifeTicks: number;
  tickInterval: number;
  warmupTicks: number;
  color: string;
  roomNodeId: string;
  sourceDefId?: string;
  sourceBossId?: BossId;
  sourceEnemyId?: number;
  leavesPoolKind?: 'acid' | 'fire' | 'spore' | 'rad';
}

export interface BossFlameLane {
  id: number;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  halfWidth: number;
  lifeTicks: number;
  maxLifeTicks: number;
  damage: number;
  color: string;
  element?: ElementType;
  bossId?: BossId;
}

export interface BossArtilleryStrike {
  id: number;
  x: number;
  y: number;
  radius: number;
  ticksLeft: number;
  maxTicks: number;
  damage: number;
  color: string;
  element?: ElementType;
  bossId?: BossId;
  leavesPoolKind?: 'fire' | 'rad' | 'acid' | 'spore';
  impactShockwave?: boolean;
  impactKind?: 'artillery' | 'meteor' | 'hand_slam' | 'blizzard';
}

export interface BossSweepingBeam {
  id: number;
  originX: number;
  originY: number;
  angle: number;
  angularVel: number;
  length: number;
  halfWidth: number;
  lifeTicks: number;
  maxLifeTicks: number;
  damage: number;
  color: string;
  phase2: boolean;
  element?: ElementType;
  bossId?: BossId;
  anchorToBoss?: boolean;
}

export interface BossIcePillar {
  id: number;
  x: number;
  y: number;
  radius: number;
  hp: number;
  maxHp: number;
  lifeTicks: number;
  maxLifeTicks: number;
  warmupTicks: number;
  hitFlashTicks: number;
  color: string;
}

export interface BossScythe {
  id: number;
  ownerId: number;
  originX: number;
  originY: number;
  x: number;
  y: number;
  prevX: number;
  prevY: number;
  targetX: number;
  targetY: number;
  curveSide: -1 | 1;
  radius: number;
  spinAngle: number;
  elapsedTicks: number;
  warmupTicks: number;
  outboundTicks: number;
  returnTicks: number;
  damage: number;
  color: string;
}

export interface BossShockwaveRing {
  id: number;
  x: number;
  y: number;
  radius: number;
  maxRadius: number;
  thickness: number;
  elapsedTicks: number;
  warmupTicks: number;
  activeTicks: number;
  damage: number;
  element: ElementType;
  color: string;
  hitPlayer: boolean;
}

export interface BossHazardState {
  flameLanes: BossFlameLane[];
  strikes: BossArtilleryStrike[];
  beams: BossSweepingBeam[];
  pillars?: BossIcePillar[];
  scythes?: BossScythe[];
  shockwaves?: BossShockwaveRing[];
}

export interface SpikePlateState {
  tx: number;
  ty: number;
  armTicks: number;
  activeTicks: number;
  cooldownTicks: number;
}

export interface SecretWallState {
  tx: number;
  ty: number;
  alcoveTiles: Array<{ tx: number; ty: number }>;
  revealed: boolean;
}

export interface WaveEncounterState {
  mode: 'arena' | 'infinite';
  wave: number;
  maxWaves: number | null;
  wavesCleared: number;
  awaitingNextWave: boolean;
  intermissionTicks: number;
  nextWaveX: number;
  nextWaveY: number;
  nextWaveDwellTicks: number;
  bannerTicks: number;
  bannerText: string;
  goldMult: number;
}

export type ShrineChoiceId = 'blood_altar' | 'loki_gamble' | 'forge_blessing';

export interface ShrineEncounterState {
  altarX: number;
  altarY: number;
  resolved: boolean;
  modalOpen: boolean;
  choiceTaken?: ShrineChoiceId;
  resultText?: string;
  gambleCost: number;
  bloodCostHp: number;
}

export interface TileMapState {
  width: number;
  height: number;
  tileSize: number;
  tiles: Uint8Array;
  tileHp: Uint16Array;
  tileMaxHp: Uint16Array;
  biomeId: string;
  spawnX: number;
  spawnY: number;
  exitX: number;
  exitY: number;
  exitUnlocked: boolean;
  exitKind?: 'exit' | 'end_run';
  hubReturnX?: number;
  hubReturnY?: number;
  spikePlates?: SpikePlateState[];
  secretWall?: SecretWallState | null;
}

export interface PlayerState {
  x: number;
  y: number;
  prevX: number;
  prevY: number;
  vx: number;
  vy: number;
  aimAngle: number;
  prevAimAngle?: number;
  facing: -1 | 1;
  radius: number;
  hp: number;
  maxHp: number;
  shield: number;
  maxShield: number;
  armor: number;
  outcastId: OutcastId;
  skinId: SkinId;
  xp: number;
  xpToNext: number;
  level: number;
  gold: number;
  skillPoints: number;
  ammo: [number, number, number, number, number, number];
  maxAmmo: [number, number, number, number, number, number];
  weapons: [WeaponInstance, WeaponInstance | null];
  activeSlot: 0 | 1;
  backpackMods: string[];
  abilityCooldown: number;
  abilityCharges: number;
  abilityMaxCharges: number;
  abilityActiveTicks: number;
  powerCharge: number;
  powerChargeRequired: number;
  powerActiveTicks: number;
  iframes: number;
  hitFlashTicks: number;
  dashVx: number;
  dashVy: number;
  dashTicks: number;
  isInvisible: boolean;
  isInvulnerable: boolean;
  speedBonusTicks: number;
  bufferedInput: {
    fire: number;
    ability: number;
    power: number;
    swap: number;
  };
  kills: number;
  shotsFired: number;
  shotsHit: number;
  damageDealt: number;
  animFrame: number;
  animTimer: number;
  stepTimer: number;
  modDetach?: ModDetachProgress | null;
  postDashBonusTicks?: number;
  shopCritBonus?: number;
  shopAmmoCapBonus?: number;
  shieldDamageDebt?: number;
  secondChanceUsed?: boolean;
  counterattackTicks?: number;
  mooseMuscleClears?: number;
  killStreakStacks?: number;
  killStreakTicks?: number;
  tempArmor?: number;
  tempArmorTicks?: number;
  weaponTemperBonus?: number;
  acidShredTicks?: number;
  shockSlowTicks?: number;
}

export interface EnemyState {
  id: number;
  defId: string;
  x: number;
  y: number;
  prevX: number;
  prevY: number;
  vx: number;
  vy: number;
  radius: number;
  hp: number;
  maxHp: number;
  armor: number;
  aimAngle: number;
  facing: -1 | 1;
  aiState: 'idle' | 'chase' | 'attack' | 'charge' | 'telegraph' | 'phase_shift' | 'burrowed' | 'flee';
  stateTimer: number;
  attackCooldown: number;
  hitFlashTicks: number;
  staggerTicks?: number;
  recoveryTicks?: number;
  telegraphTotal?: number;
  wanderAngle?: number;
  status: StatusEffects;
  isBoss: boolean;
  bossId?: BossId;
  bossPhase: 1 | 2;
  bossPatternIndex: number;
  bossTelegraph: BossTelegraph | null;
  bossReflectWindowTick?: number;
  bossReflectDamageInWindow?: number;
  bossBurstWindowTick?: number;
  bossBurstDamageInWindow?: number;
  bossBurstChipTick?: number;
  affixes?: EnemyAffix[];
  isElite?: boolean;
  isMiniSplit?: boolean;
  shieldHp?: number;
  maxShieldHp?: number;
  shieldRegenDelayTicks?: number;
  frontalShieldArc?: number;
  frontalShieldBrokenTicks?: number;
  tetherTargetId?: number;
  tetherTicks?: number;
  buffedTicks?: number;
  burrowCooldown?: number;
  burrowEruptX?: number;
  burrowEruptY?: number;
  burrowSubmergeTicks?: number;
  dashChainRemaining?: number;
  rangedAttackNext?: boolean;
  isBossDecoy?: boolean;
  decoyOwnerId?: number;
  animFrame: number;
  animTimer: number;
  tintColor: string;
}

export interface ProjectileState {
  id: number;
  owner: 'player' | 'enemy' | 'frost';
  weaponUniqueId?: number;
  x: number;
  y: number;
  prevX: number;
  prevY: number;
  vx: number;
  vy: number;
  radius: number;
  damage: number;
  damageType: DamageType;
  speed: number;
  lifeTicks: number;
  maxLifeTicks: number;
  scale: number;
  bouncesLeft: number;
  pierceLeft: number;
  heatseekingRate: number;
  isMelee: boolean;
  meleeArc?: number;
  meleeAngle?: number;
  canReflect?: boolean;
  isDeflected?: boolean;
  burnTier: number;
  freezeTier: number;
  acidTier: number;
  explosiveTier: number;
  radioactiveTier: number;
  lightningTier: number;
  lifestealChance: number;
  knockbackMult?: number;
  chainJump: boolean;
  ethereal: boolean;
  teleportOwner: boolean;
  goldDropBonus: boolean;
  ragnarokNova: boolean;
  selfDamageImmune?: boolean;
  sourceDefId?: string;
  sourceBossId?: BossId;
  sourceEnemyId?: number;
  hitEnemyIds?: number[];
  color: string;
  spriteKey: string;
  projKind?: ProjectileBehaviorKind;
  mineSubKind?: MineSubKind;
  mineArmTicks?: number;
  mineTriggered?: boolean;
  z?: number;
  vz?: number;
  drag?: number;
  accelRate?: number;
  maxSpeed?: number;
  radiusGrowPerTick?: number;
  maxRadius?: number;
  boomerangReturning?: boolean;
  boomerangFlipped?: boolean;
  hitResetTicks?: number;
  isSubmunition?: boolean;
  splitOnHitCount?: number;
  critChainCount?: number;
  critChanceBonus?: number;
  onKillNovaElement?: ElementType;
  frostPuddleTrail?: boolean;
  spawnHazardKind?: 'fire' | 'acid' | 'cryo' | 'rad';
  snareTicksOnHit?: number;
  chainJumpCount?: number;
  orbitAngle?: number;
  orbitRadius?: number;
  spinAngle?: number;
  meleeStyle?: MeleeWeaponArchetype;
  meleeArmorPierce?: number;
  meleePowerChargeBonus?: number;
  meleeReflectBounceAdd?: number;
  meleeReflectSpeedMult?: number;
  meleeSlamRadius?: number;
  cursedGlass?: boolean;
  hasBounced?: boolean;
}

export interface PickupState {
  id: number;
  kind:
    | 'hp'
    | 'ammo'
    | 'gold'
    | 'xp'
    | 'weapon'
    | 'mod'
    | 'chest_weapon'
    | 'chest_mod'
    | 'chest_gold';
  x: number;
  y: number;
  prevX?: number;
  prevY?: number;
  vx: number;
  vy: number;
  value: number;
  ammoType?: AmmoType;
  weaponUniqueId?: number;
  golden?: boolean;
  mods?: string[];
  modId?: string;
  minWeaponTier?: number;
  opened?: boolean;
  lifeTicks: number;
}

export interface CompanionState {
  id: number;
  kind: 'turret' | 'drill' | 'seedling' | 'whirlpool' | 'doom_ball' | 'gun_drone';
  x: number;
  y: number;
  prevX: number;
  prevY: number;
  vx: number;
  vy: number;
  angle: number;
  radius: number;
  lifeTicks: number;
  fireCooldown: number;
  damage: number;
}

export interface FrostCrystalState {
  id: number;
  x: number;
  y: number;
  fireCooldown: number;
  pulsePhase: number;
}

export interface FreezeStormState {
  timerTicks: number;
  thresholdTicks: number;
  intensity: number; // 0..1
  active: boolean;
  crystals: FrostCrystalState[];
  warningShown: boolean;
}

export interface HubInteractable {
  id:
    | 'loki'
    | 'jotunn_matic'
    | 'skill_tree'
    | 'bifrost'
    | 'modifiers'
    | 'weapondex'
    | 'enemydex'
    | 'training_dummy';
  label: string;
  x: number;
  y: number;
  radius: number;
}

export type ShopStallKind = 'weapons' | 'upgrades' | 'mods';

export interface ShopOffer {
  id: string;
  kind:
    | 'weapon'
    | 'mod'
    | 'heal'
    | 'ammo'
    | 'golden_upgrade'
    | 'upgrade_max_hp'
    | 'upgrade_dash'
    | 'upgrade_ammo_cap'
    | 'upgrade_power'
    | 'reroll_stalls'
    | 'overclock_forge'
    | 'cursed_rune_gamble';
  stall?: ShopStallKind;
  name: string;
  description?: string;
  price: number;
  weaponUniqueId?: number;
  modId?: string;
  purchased: boolean;
}

export interface ShopUpgradeCounts {
  maxHp: number;
  dash: number;
  ammoCap: number;
  power: number;
}

export interface ShopStockCache {
  key: string;
  offers: ShopOffer[];
}

export interface CameraState {
  x: number;
  y: number;
  prevX: number;
  prevY: number;
  shakeTrauma: number;
  shakeDirX: number;
  shakeDirY: number;
  zoom: number;
}

export type SimEvent =
  | {
      type: 'weapon_fire';
      x: number;
      y: number;
      angle: number;
      weaponUniqueId: number;
      ammoType: AmmoType;
      soundKey: string | null;
      soundId: number | null;
      volume: number;
      pitch: number;
      flashFrames: number;
    }
  | {
      type: 'melee_slash';
      x: number;
      y: number;
      angle: number;
      radius: number;
      arc: number;
      color: string;
      style?: MeleeWeaponArchetype;
      chargeRatio?: number;
    }
  | {
      type: 'projectile_hit';
      x: number;
      y: number;
      normalX: number;
      normalY: number;
      color: string;
      isWall: boolean;
    }
  | {
      type: 'enemy_hit';
      enemyId: number;
      x: number;
      y: number;
      damage: number;
      isCrit: boolean;
      element: ElementType;
      dirX: number;
      dirY: number;
      bloodColor?: string;
    }
  | {
      type: 'enemy_death';
      enemyId: number;
      defId: string;
      x: number;
      y: number;
      overkill: boolean;
      dirX: number;
      dirY: number;
      bloodColor: string;
      isBoss: boolean;
    }
  | {
      type: 'wall_crack';
      tileX: number;
      tileY: number;
      x: number;
      y: number;
      ratio: number;
    }
  | {
      type: 'wall_shatter';
      tileX: number;
      tileY: number;
      x: number;
      y: number;
      color: string;
    }
  | {
      type: 'explosion';
      x: number;
      y: number;
      radius: number;
      element: ElementType;
      intensity: number;
    }
  | { type: 'player_hit'; x: number; y: number; damage: number }
  | { type: 'player_death'; x: number; y: number }
  | { type: 'ability_trigger'; outcastId: OutcastId; x: number; y: number; angle: number }
  | { type: 'power_trigger'; outcastId: OutcastId; x: number; y: number }
  | { type: 'pickup_collect'; kind: PickupState['kind']; x: number; y: number; label: string }
  | { type: 'level_up'; level: number; x: number; y: number }
  | { type: 'boss_spawn'; bossId: BossId; name: string; x: number; y: number }
  | { type: 'boss_phase2'; bossId: BossId; name: string; x: number; y: number }
  | { type: 'boss_defeated'; bossId: BossId; name: string; x: number; y: number }
  | {
      type: 'boss_flame_lane';
      bossId: BossId;
      x0: number;
      y0: number;
      x1: number;
      y1: number;
      color: string;
      phase: 1 | 2;
    }
  | {
      type: 'boss_artillery_mark';
      bossId: BossId;
      x: number;
      y: number;
      radius: number;
      delayTicks: number;
      color: string;
      phase: 1 | 2;
    }
  | {
      type: 'boss_beam_sweep';
      bossId: BossId;
      x: number;
      y: number;
      startAngle: number;
      sweepRad: number;
      length: number;
      color: string;
      phase: 1 | 2;
    }
  | { type: 'portal_open'; x: number; y: number }
  | { type: 'bifrost_port_in'; x: number; y: number; actLabel: string; title: string }
  | { type: 'bifrost_port_out'; x: number; y: number; destination: 'overworld' | 'victory' | 'hub' }
  | { type: 'freeze_warning'; intensity: number }
  | { type: 'freeze_crystal_spawn'; x: number; y: number }
  | { type: 'floating_text'; x: number; y: number; text: string; color: string; scale?: number }
  | { type: 'shell_eject'; x: number; y: number; vx: number; vy: number; kind: number }
  | { type: 'footstep'; x: number; y: number; biomeId: string }
  | { type: 'loki_comment'; text: string }
  | {
      type: 'music_change';
      trackKey: string;
      stem?: 'intro' | 'a' | 'b' | 'outro';
      ambienceKey?: string;
    }
  | { type: 'mod_detached'; x: number; y: number; modId: string; color: string }
  | { type: 'projectile_deflected'; x: number; y: number; angle: number; byMelee: boolean; color: string }
  | { type: 'screen_shake'; trauma: number; dirX: number; dirY: number }
  | { type: 'hitstop'; ticks: number };

export interface KillTierBreakdown {
  normal: number;
  elite: number;
  legendary: number;
  boss: number;
}

export interface RunUnlockEntry {
  kind: 'weapon' | 'outcast' | 'skin' | 'memory';
  id: string;
  banner: string;
  title: string;
  subtitle: string;
  weaponUniqueId?: number;
  outcastId?: OutcastId;
  skinId?: SkinId;
  bossId?: BossId;
  accentColor: string;
}

export interface RunStats {
  elapsedTicks: number;
  roomsCleared: number;
  bossesDefeated: BossId[];
  wallsDestroyed: number;
  modsAttached: number;
  score: number;
  goldCollected?: number;
  killsByTier?: KillTierBreakdown;
  killerDefId?: string | null;
  killerName?: string | null;
  killerBossId?: BossId | null;
  runUnlocks?: RunUnlockEntry[];
  secretWallsOpened?: number;
  infiniteWavesCleared?: number;
  killsByOutcast?: Partial<Record<OutcastId, number>>;
  killsByAmmoType?: Partial<Record<AmmoType, number>>;
}

export interface RoomTransitionState {
  phase: 'port_in' | 'port_out';
  ticksElapsed: number;
  durationTicks: number;
  earlyReleaseTick: number;
  destination?: 'overworld' | 'victory' | 'hub';
  bannerActLabel?: string;
  bannerTitle?: string;
}

export interface SimState {
  seed: number;
  rngState: number;
  tick: number;
  hitstopTicks: number;
  screenMode: ScreenMode;
  hubPanel: HubPanel;
  paused: boolean;
  act: ActId;
  loopCount: number;
  currentNodeId: string;
  clearedNodeIds: string[];
  unlockedNodeIds: string[];
  activeModifiers: string[];
  skillRanks: Record<string, number>;
  player: PlayerState;
  map: TileMapState;
  enemies: EnemyState[];
  projectiles: ProjectileState[];
  pickups: PickupState[];
  companions: CompanionState[];
  freezeStorm: FreezeStormState;
  hubInteractables: HubInteractable[];
  activeBossId: BossId | null;
  bossHazards?: BossHazardState;
  enemyHazards?: EnemyGroundHazard[];
  weaponHazards?: WeaponGroundHazard[];
  weaponBeams?: ActiveWeaponBeam[];
  weaponLightningArcs?: WeaponLightningArc[];
  weaponWarpFlashes?: WeaponWarpFlash[];
  shopOffers: ShopOffer[];
  shopStockCache?: ShopStockCache | null;
  shopUpgradeBuys?: ShopUpgradeCounts;
  shopRerollCount?: number;
  claimedCampfireRewards?: string[];
  claimedShrines?: Record<string, ShrineChoiceId>;
  waveState?: WaveEncounterState | null;
  shrineState?: ShrineEncounterState | null;
  unlockedMemoryFragments?: BossId[];
  contactHitLastTicks?: Record<string, number>;
  combatDryTicks?: number;
  lastKillHitstopTick?: number;
  camera: CameraState;
  events: SimEvent[];
  runStats: RunStats;
  lokiToast: { text: string; ticksLeft: number } | null;
  roomTransition?: RoomTransitionState | null;
  exitDwellTicks?: number;
  hubReturnDwellTicks?: number;
  trainingTargetTotal?: number;
  stageBannerTicks?: number;
  stageBannerActLabel?: string;
  stageBannerTitle?: string;
  combatQuietTicks?: number;
  areaClearBeatTicks?: number;
  godMode: boolean;
  nextEntityId: number;
}

// ============================================================================
// RENDER, PACK, AUDIO, CONTROLLER, SAVE & DEBUG CONTRACTS
// ============================================================================

export type InputDeviceKind = 'keyboard' | 'gamepad' | 'touch';
export type GamepadProfileKind =
  | 'xbox'
  | 'playstation'
  | 'nintendo'
  | 'steamdeck'
  | 'tesla'
  | 'generic';

export interface ControllerSettings {
  deadzone: number;
  vibrationEnabled: boolean;
  twinStickAutoFire: boolean;
  touchOpacity: number;
  touchScale: number;
}

export interface ControllerStatus {
  activeDevice: InputDeviceKind;
  touchSensed: boolean;
  touchControlsVisible: boolean;
  gamepadConnected: boolean;
  gamepadProfile: GamepadProfileKind;
  gamepadName: string;
  gamepadCount: number;
  isTeslaBrowser: boolean;
}

export interface UiNavActions {
  moveX: -1 | 0 | 1;
  moveY: -1 | 0 | 1;
  confirm: boolean;
  cancel: boolean;
  tabPrev: boolean;
  tabNext: boolean;
  pageUp: boolean;
  pageDown: boolean;
}

export interface RenderSettings {
  targetFps: TargetFps;
  pixelSnap60: boolean;
  screenshakeScale: number;
  lightingEnabled: boolean;
  bloodEnabled: boolean;
  packMode: AssetPackMode;
}

export interface AudioSettings {
  masterVolume: number;
  musicVolume: number;
  sfxVolume: number;
  muted: boolean;
}

export interface SpriteFrameMeta {
  page: number;
  srcX: number;
  srcY: number;
  srcW: number;
  srcH: number;
  tgtX: number;
  tgtY: number;
  tgtW: number;
  tgtH: number;
  boundW: number;
  boundH: number;
}

export interface SpriteMeta {
  id: number;
  name: string;
  width: number;
  height: number;
  originX: number;
  originY: number;
  bbox: [number, number, number, number];
  frames: SpriteFrameMeta[];
}

export interface PackManifest {
  version: number;
  packType: AssetPackMode;
  logicalWidth: number;
  logicalHeight: number;
  pageCount: number;
  pages: Array<{ index: number; file: string; width: number; height: number }>;
  sprites: Record<string, SpriteMeta>;
  spriteIdToName: Record<string, string>;
  sounds: Record<string, { file: string; volume: number; pitch: number }>;
  soundIdToName: Record<string, string>;
  music: Record<string, string>;
  fonts: Record<string, string>;
  logicalAliases: Record<string, string>;
}

export interface SaveData {
  schemaVersion: number;
  selectedOutcast: OutcastId;
  selectedSkins: Record<OutcastId, SkinId>;
  unlockedOutcasts: OutcastId[];
  unlockedSkins: SkinId[];
  skillRanks: Record<string, number>;
  unspentSkillPoints: number;
  totalKills: number;
  totalRuns: number;
  bestLoop: number;
  discoveredWeapons: number[];
  discoveredEnemies: string[];
  defeatedBosses: BossId[];
  unlockedMemoryFragments?: BossId[];
  completedChallenges: string[];
  killsByOutcast?: Partial<Record<OutcastId, number>>;
  killsByAmmoType?: Partial<Record<AmmoType, number>>;
  secretWallsOpened?: number;
  bestInfiniteWave?: number;
  activeModifiers: string[];
  renderSettings: RenderSettings;
  audioSettings: AudioSettings;
  controllerSettings: ControllerSettings;
  keybinds: Record<string, string>;
}

export interface RuntimeMetrics {
  fps: number;
  targetFps: TargetFps;
  simHz: number;
  tick: number;
  interpAlpha: number;
  entityCount: number;
  projectileCount: number;
  pickupCount: number;
  packMode: AssetPackMode;
  customPackAvailable: boolean;
  stateHash: string;
}

export interface RenderTelemetry {
  tick: number;
  interpAlpha: number;
  pixelSnap60: boolean;
  sceneFboWidth: number;
  sceneFboHeight: number;
  cameraX: number;
  cameraY: number;
  subpixelOffsetX: number;
  subpixelOffsetY: number;
  playerX: number;
  playerY: number;
  aimAngle: number;
  recoilOffset: number;
  recoilAngle: number;
  projectile: {
    id: number;
    x: number;
    y: number;
    shadowX: number;
    shadowY: number;
    lightX: number;
    lightY: number;
  } | null;
  enemyLight: {
    id: number;
    x: number;
    y: number;
  } | null;
  pickup: {
    id: number;
    x: number;
    y: number;
    shadowX: number;
    shadowY: number;
  } | null;
}

export interface DebugBridge {
  getState(): SimState;
  getHash(): string;
  getMetrics(): RuntimeMetrics;
  getRenderTelemetry?(): RenderTelemetry;
  stepTicks(count: number, input?: Partial<InputFrame>): string;
  warpToNode(nodeId: string): void;
  spawnBoss(bossId: BossId): void;
  triggerBossPhase2(): void;
  setOutcast(outcastId: OutcastId): void;
  setSkin(skinId: SkinId): void;
  grantWeapon(uniqueId: number, slot?: 0 | 1): void;
  grantMod(modId: string, attachToActive?: boolean): boolean;
  grantResources(opts: { gold?: number; skillPoints?: number; ammo?: number; hp?: number }): void;
  triggerFreezeStorm(intensity?: number): void;
  setGodMode(enabled: boolean): void;
  setPackMode(mode: AssetPackMode): Promise<boolean>;
  setRenderSettings(partial: Partial<RenderSettings>): void;
  setScreenMode(mode: ScreenMode, hubPanel?: HubPanel): void;
  previewRunSummary?(mode?: 'victory' | 'gameover', withSampleUnlocks?: boolean): void;
  resetSave(): void;
  listBosses(): BossId[];
  listNodes(): string[];
}

export interface QaTelemetrySnapshot {
  screenMode: ScreenMode;
  currentNodeId: string;
  act: ActId;
  loopCount: number;
  tick: number;
  paused: boolean;
  outcastId: OutcastId;
  hp: number;
  maxHp: number;
  shield: number;
  maxShield: number;
  gold: number;
  activeSlot: 0 | 1;
  weapons: Array<{ uniqueId: number; golden: boolean; mods: string[] } | null>;
  ammo: [number, number, number, number, number, number];
  maxAmmo: [number, number, number, number, number, number];
  enemiesAlive: number;
  activeBossId: BossId | null;
  bossPhase: 1 | 2 | null;
  freezeActive: boolean;
  freezeIntensity: number;
  exitUnlocked: boolean;
  fps: number;
  stateHash: string;
}

export interface QaLiveWeaponInfo {
  uniqueId: number;
  name: string;
  golden: boolean;
  mods: string[];
  ammoType: AmmoType;
  isMelee: boolean;
  cooldownTicks: number;
}

export interface QaLivePlayer {
  x: number;
  y: number;
  screenX: number;
  screenY: number;
  vx: number;
  vy: number;
  radius: number;
  hp: number;
  maxHp: number;
  shield: number;
  maxShield: number;
  aimAngle: number;
  aim: number;
  gold: number;
  xp: number;
  xpToNext: number;
  level: number;
  skillPoints: number;
  ammo: [number, number, number, number, number, number];
  maxAmmo: [number, number, number, number, number, number];
  activeSlot: 0 | 1;
  activeWeaponId: number;
  activeWeaponAmmoType: AmmoType;
  activeWeaponIsMelee: boolean;
  weapons: Array<QaLiveWeaponInfo | null>;
  backpackMods: string[];
  abilityCooldown: number;
  abilityCharges: number;
  powerCharge: number;
  powerChargeRequired: number;
  invulnTicks: number;
  kills: number;
  damageDealt: number;
  shotsFired: number;
  shotsHit: number;
  outcastId: OutcastId;
}

export interface QaLiveEnemy {
  id: number;
  kind: string;
  x: number;
  y: number;
  screenX: number;
  screenY: number;
  vx: number;
  vy: number;
  radius: number;
  hp: number;
  maxHp: number;
  aiState: EnemyState['aiState'];
  telegraphing: boolean;
  boss: boolean;
  bossId: BossId | null;
  phase: 1 | 2 | null;
}

export interface QaLiveProjectile {
  id: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
  hostile: boolean;
  radius: number;
  damage: number;
}

export interface QaLiveHazard {
  kind: 'flame_lane' | 'artillery' | 'beam' | 'frost_crystal' | 'explosive_barrel' | 'lava';
  x: number;
  y: number;
  x1?: number;
  y1?: number;
  radius: number;
  halfWidth?: number;
  angle?: number;
  length?: number;
  active: boolean;
  ticksLeft?: number;
}

export interface QaLivePickup {
  id: number;
  kind: PickupState['kind'];
  x: number;
  y: number;
  screenX: number;
  screenY: number;
  weaponId: number | null;
  modId: string | null;
  opened: boolean;
  value: number;
}

export interface QaLiveExitHatch {
  active: boolean;
  x: number;
  y: number;
  screenX: number;
  screenY: number;
  kind: 'exit' | 'end_run';
  hubReturnX: number | null;
  hubReturnY: number | null;
}

export interface QaLiveObjective {
  kind: string;
  label: string;
  x: number;
  y: number;
  screenX: number;
  screenY: number;
  active: boolean;
}

export interface QaLiveHubInteractable {
  id: HubInteractable['id'];
  label: string;
  x: number;
  y: number;
  screenX: number;
  screenY: number;
  radius: number;
}

export interface QaLiveInteractiveButton {
  label: string;
  tag: string;
  id: string | null;
  className: string;
  action: string | null;
  x: number;
  y: number;
  width: number;
  height: number;
  disabled: boolean;
}

export interface QaLiveShopOffer {
  id: string;
  kind: ShopOffer['kind'];
  stall: ShopStallKind | null;
  name: string;
  price: number;
  purchased: boolean;
}

export interface QaLiveState {
  mode: ScreenMode;
  screen: ScreenMode;
  hubPanel: HubPanel;
  paused: boolean;
  systemOverlay: 'none' | 'options' | 'keybinds';
  playtestDrawerOpen: boolean;
  transitionActive: boolean;
  blockingGameplay: boolean;
  godMode: boolean;
  act: ActId;
  loopCount: number;
  nodeId: string;
  biome: string;
  tick: number;
  renderFps: number;
  stateHash: string;
  camera: { x: number; y: number; zoom: number };
  player: QaLivePlayer;
  enemies: QaLiveEnemy[];
  projectiles: QaLiveProjectile[];
  hazards: QaLiveHazard[];
  pickups: QaLivePickup[];
  exitHatch: QaLiveExitHatch;
  objectives: QaLiveObjective[];
  hubInteractables: QaLiveHubInteractable[];
  map: {
    width: number;
    height: number;
    tileSize: number;
    spawnX: number;
    spawnY: number;
    exitX: number;
    exitY: number;
    tiles: number[];
  };
  unlockedNodes: string[];
  clearedNodes: string[];
  shopOffers: QaLiveShopOffer[];
  interactiveButtons: QaLiveInteractiveButton[];
}

export interface QaTelemetryMirror {
  getSnapshot(): QaTelemetrySnapshot;
  getState(): QaLiveState;
}

declare global {
  interface Window {
    __KRUNKED_DEBUG__?: DebugBridge;
    __KRUNKED_QA__?: QaTelemetryMirror;
  }
}
