// ============================================================================
// KRUNKEDFALL — Enemy AI Engine (All 12 Archetypes)
// ============================================================================
// rusher, shooter, sniper (aim telegraph), bomber (self-detonate), charger,
// turret, spawner, summoner, mimic, giant, flier, and boss delegation.
// Features idle patrol/alert sightlines, planted-foot pre-fire windup tells,
// aim lock on the closing 30% of telegraphs, post-attack recovery pauses,
// light-enemy hit-stagger, and crisp pack separation.

import type {
  EnemyDef,
  EnemyState,
  PlayerState,
  ProjectileState,
  SimState,
} from '../contracts/index.js';
import { getEnemyDef, getOverworldNode } from '../data/index.js';
import { hasLineOfSight, resolveCircleVsTilemap } from './collision.js';
import {
  MAX_ENEMIES,
  applyDamageToPlayer,
  createEnemyState,
  pruneDeadEnemies,
  reserveProjectileSlot,
  triggerExplosion,
} from './combat.js';
import { stepBossAI } from './bosses.js';
import { computeRunModifiers } from './modGraph.js';
import { nextInt, nextRange, pick } from './rng.js';
import {
  computeBfsDistanceField,
  damageTile,
  damageTilesInRadius,
  getTileAt,
  isBlockingForMover,
  sampleBfsDirection,
  worldToTile,
} from './tilemap.js';

export const ENEMY_ALERT_LOS_RANGE = 192;
export const ENEMY_SNIPER_ALERT_LOS_RANGE = 240;
export const ENEMY_ALERT_PROXIMITY_RANGE = 104;
export const ENEMY_CHAIN_AGGRO_RANGE = 58;
export const ENEMY_DEAGGRO_RANGE = 310;
export const STRAGGLER_HUNT_THRESHOLD = 4;
export const STRAGGLER_QUIET_TICKS = 300; // 5.0s without combat damage or LOS wakes stragglers
export const ENEMY_AIM_LOCK_PROGRESS = 0.7;

/**
 * Returns true when remaining non-boss foes must stay awake and hunt the player
 * without dropping aggro (`<= 4` living non-boss mobs in combat/arena rooms, or
 * `>= 300` consecutive quiet ticks with no combat damage or LOS engagement).
 */
export function isStragglerHuntActive(state: SimState): boolean {
  if (state.screenMode !== 'combat') return false;
  let livingNonBoss = 0;
  for (let i = 0; i < state.enemies.length; i++) {
    const e = state.enemies[i];
    if (e.hp > 0 && !e.isBoss && e.defId !== 'training_dummy') {
      livingNonBoss += 1;
    }
  }
  if (livingNonBoss === 0) return false;
  if ((state.combatQuietTicks ?? 0) >= STRAGGLER_QUIET_TICKS) {
    return true;
  }
  const node = getOverworldNode(state.currentNodeId);
  const isHuntRoom =
    node.nodeType === 'combat' ||
    node.nodeType === 'arena' ||
    node.nodeType === 'infinite' ||
    node.nodeType === 'shrine';
  return isHuntRoom && livingNonBoss <= STRAGGLER_HUNT_THRESHOLD;
}
export const POCKET_STAGGER_RADIUS = 112;
export const MAX_WAKE_STAGGER_TICKS = 18;

const WAKE_STAGGER_SLOTS: readonly number[] = [0, 6, 12, 18, 3, 9, 15];

/**
 * Computes a deterministic wake-up stagger offset (`0..18` ticks) based on how
 * many non-boss squadmates within the same tactical pocket are already awake,
 * preventing simultaneous frame-exact ranged walls from pocket encounters.
 */
export function computePocketWakeStagger(
  enemies: readonly EnemyState[],
  waking: Pick<EnemyState, 'id' | 'x' | 'y'>,
  pocketRadius = POCKET_STAGGER_RADIUS,
): number {
  let awakeNeighbors = 0;
  const rSq = pocketRadius * pocketRadius;
  for (let i = 0; i < enemies.length; i++) {
    const other = enemies[i];
    if (other.id === waking.id || other.hp <= 0 || other.isBoss) continue;
    if (other.defId === 'training_dummy' || other.aiState === 'idle') continue;
    const dx = other.x - waking.x;
    const dy = other.y - waking.y;
    if (dx * dx + dy * dy <= rSq) {
      awakeNeighbors += 1;
    }
  }
  return WAKE_STAGGER_SLOTS[awakeNeighbors % WAKE_STAGGER_SLOTS.length];
}

const ENEMY_PROJECTILE_LIFE_TICKS = 145;
export const SNIPER_TELEGRAPH_TICKS = 52;
export const BOMBER_TELEGRAPH_TICKS = 34;
export const CHARGER_TELEGRAPH_TICKS = 36;

export function getRangedTelegraphTicks(def: Pick<EnemyDef, 'archetype' | 'actMin'>): number {
  switch (def.archetype) {
    case 'giant':
      return 36;
    case 'summoner':
      return 34;
    case 'rusher':
    case 'flier':
      return 28;
    default:
      return def.actMin <= 1 ? 32 : def.actMin === 2 ? 29 : 26;
  }
}

/**
 * Advances gentle idle animation while holding all enemies and bosses calm,
 * un-aggroed, and unable to attack during Bifrost port-in / port-out beats.
 */
export function stepEnemiesCalmIdle(state: SimState): void {
  for (let i = 0; i < state.enemies.length; i++) {
    const e = state.enemies[i];
    if (e.hp <= 0) continue;
    e.prevX = e.x;
    e.prevY = e.y;
    e.vx *= 0.6;
    e.vy *= 0.6;
    if (Math.abs(e.vx) < 0.04) e.vx = 0;
    if (Math.abs(e.vy) < 0.04) e.vy = 0;
    if (e.hitFlashTicks > 0) e.hitFlashTicks -= 1;
    e.animTimer += 1;
    if (e.animTimer >= 12) {
      e.animTimer = 0;
      e.animFrame = (e.animFrame + 1) % 4;
    }
  }
}

export function computeChargerBurstSpeed(baseMoveSpeed: number, actMin: number): number {
  const mult = actMin <= 1 ? 2.48 : actMin === 2 ? 2.58 : 2.68;
  return Math.max(3.4, Math.min(4.65, baseMoveSpeed * mult));
}

function enterRangedTelegraph(e: EnemyState, angleToPlayer: number, windupTicks: number): void {
  e.aiState = 'telegraph';
  e.stateTimer = windupTicks;
  e.telegraphTotal = windupTicks;
  e.aimAngle = angleToPlayer;
}

function stepRangedTelegraph(
  e: EnemyState,
  p: PlayerState,
  angleToPlayer: number,
  postCooldownTicks: number,
  postRecoveryTicks: number,
  onFire: (aimAngle: number) => void,
): void {
  const total = Math.max(1, e.telegraphTotal ?? 22);
  e.stateTimer -= 1;
  const progress = Math.max(0, Math.min(1, 1 - e.stateTimer / total));
  if (progress < ENEMY_AIM_LOCK_PROGRESS && !p.isInvisible) {
    e.aimAngle = angleToPlayer;
    e.facing = p.x >= e.x ? 1 : -1;
  }
  if (e.stateTimer <= 0) {
    onFire(e.aimAngle);
    e.aiState = 'chase';
    e.telegraphTotal = 0;
    e.recoveryTicks = postRecoveryTicks;
    e.attackCooldown = postCooldownTicks;
  }
}

function scaledPostFireCooldown(baseTicks: number, speedMult: number, minTicks = 35): number {
  return Math.max(minTicks, Math.round(baseTicks / Math.max(0.5, speedMult)));
}

function fireEnemyShot(
  state: SimState,
  enemy: EnemyState,
  angle: number,
  speed: number,
  damage: number,
  color: string,
  opts: {
    radius?: number;
    burnTier?: number;
    freezeTier?: number;
    acidTier?: number;
    radioactiveTier?: number;
  } = {},
): void {
  if (!reserveProjectileSlot(state, 'enemy')) return;
  const proj: ProjectileState = {
    id: state.nextEntityId++,
    owner: 'enemy',
    sourceDefId: enemy.defId,
    x: enemy.x + Math.cos(angle) * (enemy.radius + 3),
    y: enemy.y + Math.sin(angle) * (enemy.radius + 3),
    prevX: enemy.x,
    prevY: enemy.y,
    vx: Math.cos(angle) * speed,
    vy: Math.sin(angle) * speed,
    radius: opts.radius ?? 3.8,
    damage,
    damageType: 0,
    speed,
    lifeTicks: ENEMY_PROJECTILE_LIFE_TICKS,
    maxLifeTicks: ENEMY_PROJECTILE_LIFE_TICKS,
    scale: 1,
    bouncesLeft: 0,
    pierceLeft: 0,
    heatseekingRate: 0,
    isMelee: false,
    burnTier: opts.burnTier ?? 0,
    freezeTier: opts.freezeTier ?? 0,
    acidTier: opts.acidTier ?? 0,
    explosiveTier: 0,
    radioactiveTier: opts.radioactiveTier ?? 0,
    lightningTier: 0,
    lifestealChance: 0,
    chainJump: false,
    ethereal: false,
    teleportOwner: false,
    goldDropBonus: false,
    ragnarokNova: false,
    color,
    spriteKey: 'proj_enemy',
  };
  state.projectiles.push(proj);
}

/**
 * Steps all active enemies and bosses in the current room for one 60 Hz tick.
 */
export function stepEnemies(state: SimState): void {
  const p = state.player;
  const runMods = computeRunModifiers(state.activeModifiers);
  const loopDmgMult = 1 + state.loopCount * 0.25;

  // Track quiet combat ticks (zero damage dealt and zero enemies in active LOS engagement)
  if (state.screenMode === 'combat') {
    let livingCombatants = 0;
    let anyLosCombat = false;
    for (let i = 0; i < state.enemies.length; i++) {
      const e = state.enemies[i];
      if (e.hp <= 0) continue;
      if (e.defId === 'training_dummy') continue;
      livingCombatants += 1;
      if (e.isBoss) {
        anyLosCombat = true;
        break;
      }
      if (!p.isInvisible) {
        const def = getEnemyDef(e.defId);
        const combatLosRange =
          def.archetype === 'sniper' ? ENEMY_SNIPER_ALERT_LOS_RANGE : ENEMY_ALERT_LOS_RANGE;
        const d = Math.hypot(p.x - e.x, p.y - e.y);
        if (d <= combatLosRange && hasLineOfSight(state.map, e.x, e.y, p.x, p.y)) {
          anyLosCombat = true;
          break;
        }
      }
    }
    if (livingCombatants === 0 || anyLosCombat) {
      state.combatQuietTicks = 0;
    } else {
      state.combatQuietTicks = (state.combatQuietTicks ?? 0) + 1;
    }
  } else {
    state.combatQuietTicks = 0;
  }

  const stragglerHunt = isStragglerHuntActive(state);
  let stragglerDistField: Int16Array | null = null;

  for (let i = 0; i < state.enemies.length; i++) {
    const e = state.enemies[i];
    if (e.hp <= 0) continue;

    e.prevX = e.x;
    e.prevY = e.y;
    if (e.hitFlashTicks > 0) e.hitFlashTicks -= 1;

    e.animTimer += 1;
    if (e.animTimer >= 10) {
      e.animTimer = 0;
      e.animFrame = (e.animFrame + 1) % 4;
    }

    // Delegate boss enemies to dedicated two-phase boss AI
    if (e.isBoss && e.bossId) {
      stepBossAI(state, e);
      continue;
    }

    const def = getEnemyDef(e.defId);

    // Training dummy stays stationary and docile
    if (def.id === 'training_dummy') {
      e.vx *= 0.6;
      e.vy *= 0.6;
      continue;
    }

    const freezeMult = e.status.freezeTicks > 0 ? 0.55 : 1;
    const shockMult = e.status.shockTicks > 0 ? 0.3 : 1;
    const baseMoveSpeed = def.speed * runMods.enemySpeedMult * freezeMult * shockMult;
    const isFlier = def.archetype === 'flier';

    const dx = p.x - e.x;
    const dy = p.y - e.y;
    const dist = Math.hypot(dx, dy) || 1;
    const angleToPlayer = Math.atan2(dy, dx);

    const isStaggered = (e.staggerTicks ?? 0) > 0;
    if (isStaggered) {
      e.staggerTicks = (e.staggerTicks ?? 1) - 1;
    }
    const isRecovering = (e.recoveryTicks ?? 0) > 0;
    if (isRecovering && e.aiState !== 'idle') {
      e.recoveryTicks = (e.recoveryTicks ?? 1) - 1;
    }

    if (!p.isInvisible && e.aiState !== 'telegraph' && e.aiState !== 'charge' && e.aiState !== 'idle') {
      e.aimAngle = angleToPlayer;
      e.facing = dx >= 0 ? 1 : -1;
    }

    if (e.attackCooldown > 0 && e.aiState !== 'telegraph' && e.aiState !== 'charge') {
      e.attackCooldown -= 1;
    }

    const elemOpts = {
      burnTier: def.elementResist === 'burn' ? 1 : 0,
      freezeTier: def.elementResist === 'freeze' ? 1 : 0,
      acidTier: def.elementResist === 'acid' ? 1 : 0,
      radioactiveTier: def.elementResist === 'radioactive' ? 1 : 0,
    };
    const projDmg = Math.round(def.projectileDamage * loopDmgMult);
    const contactDmg = Math.round(def.contactDamage * loopDmgMult);

    const recoveryMoveMult = isRecovering ? (def.archetype === 'charger' ? 0.14 : 0.24) : 1;
    const moveSpeed = baseMoveSpeed * recoveryMoveMult;

    let desiredVx = 0;
    let desiredVy = 0;

    // Mimic waits disguised until approached, damaged, or swept into final straggler hunt
    if (def.archetype === 'mimic' && e.aiState === 'idle') {
      if (!p.isInvisible && (dist < 92 || stragglerHunt)) {
        e.aiState = 'chase';
        e.attackCooldown = Math.max(e.attackCooldown, 24);
        state.events.push({
          type: 'floating_text',
          x: e.x,
          y: e.y - 12,
          text: 'MIMIC!',
          color: '#ff595e',
        });
      } else {
        e.vx *= 0.8;
        e.vy *= 0.8;
        continue;
      }
    }

    // Idle patrol state: stroll casually with pauses until within fair alert range / LOS
    if (e.aiState === 'idle') {
      const losRange = def.archetype === 'sniper' ? ENEMY_SNIPER_ALERT_LOS_RANGE : ENEMY_ALERT_LOS_RANGE;
      const inProximity = dist <= ENEMY_ALERT_PROXIMITY_RANGE;
      const spotted =
        !p.isInvisible &&
        (stragglerHunt || inProximity || (dist <= losRange && hasLineOfSight(state.map, e.x, e.y, p.x, p.y)));
      if (spotted) {
        const wakeStagger = computePocketWakeStagger(state.enemies, e);
        const minWakeCooldown = 18 + wakeStagger;
        e.aiState = 'chase';
        e.recoveryTicks = 0;
        e.stateTimer = nextInt(state, 18, 40);
        e.attackCooldown =
          e.attackCooldown < minWakeCooldown
            ? minWakeCooldown
            : e.attackCooldown + wakeStagger;
        e.aimAngle = angleToPlayer;
        e.facing = dx >= 0 ? 1 : -1;
      } else {
        e.bossTelegraph = null;
        if ((e.recoveryTicks ?? 0) > 0) {
          e.recoveryTicks = (e.recoveryTicks ?? 1) - 1;
        } else if (e.stateTimer > 0) {
          e.stateTimer -= 1;
          if (baseMoveSpeed > 0.05) {
            const wa = e.wanderAngle ?? e.aimAngle;
            desiredVx = Math.cos(wa) * baseMoveSpeed * 0.34;
            desiredVy = Math.sin(wa) * baseMoveSpeed * 0.34;
            e.facing = desiredVx >= 0 ? 1 : -1;
          }
          if (e.stateTimer <= 0) {
            e.recoveryTicks = nextInt(state, 42, 84);
          }
        } else {
          e.wanderAngle = nextRange(state, 0, Math.PI * 2);
          e.stateTimer = nextInt(state, 28, 56);
        }
      }
    } else if (p.isInvisible) {
      // Stealth handling: Gustaf Ghost Walk cancels windups and makes foes wander aimlessly
      e.bossTelegraph = null;
      if (e.aiState === 'telegraph') {
        e.aiState = 'chase';
        e.telegraphTotal = 0;
      }
      if (e.stateTimer <= 0) {
        e.wanderAngle = nextRange(state, 0, Math.PI * 2);
        e.aimAngle = e.wanderAngle;
        e.stateTimer = 45;
      } else {
        e.stateTimer -= 1;
      }
      desiredVx = Math.cos(e.aimAngle) * baseMoveSpeed * 0.38;
      desiredVy = Math.sin(e.aimAngle) * baseMoveSpeed * 0.38;
    } else if (
      !stragglerHunt &&
      e.aiState === 'chase' &&
      dist > ENEMY_DEAGGRO_RANGE &&
      !hasLineOfSight(state.map, e.x, e.y, p.x, p.y)
    ) {
      // Drop aggro gracefully when far away behind walls instead of hugging distant corners
      e.aiState = 'idle';
      e.recoveryTicks = nextInt(state, 35, 70);
      e.stateTimer = 0;
    } else {
      switch (def.archetype) {
        case 'rusher': {
          if (e.aiState === 'telegraph') {
            stepRangedTelegraph(
              e,
              p,
              angleToPlayer,
              scaledPostFireCooldown(def.fireCooldownTicks, runMods.enemySpeedMult, 54),
              36,
              (aim) => {
                fireEnemyShot(state, e, aim, def.projectileSpeed || 3.0, projDmg, e.tintColor, elemOpts);
              },
            );
          } else {
            // Direct pursuit with readable flanking weave
            const weave = Math.sin((state.tick + e.id * 17) * 0.065) * 0.32;
            const a = angleToPlayer + weave;
            desiredVx = Math.cos(a) * moveSpeed;
            desiredVy = Math.sin(a) * moveSpeed;
            if (
              def.projectileDamage > 0 &&
              e.attackCooldown <= 0 &&
              !isRecovering &&
              dist < 155 &&
              hasLineOfSight(state.map, e.x, e.y, p.x, p.y)
            ) {
              enterRangedTelegraph(e, angleToPlayer, getRangedTelegraphTicks(def));
            }
          }
          break;
        }

        case 'shooter':
        case 'mimic': {
          if (e.aiState === 'telegraph') {
            stepRangedTelegraph(
              e,
              p,
              angleToPlayer,
              scaledPostFireCooldown(def.fireCooldownTicks, runMods.enemySpeedMult, 48),
              38,
              (aim) => {
                if (def.id === 'bandit_shotgunner' || def.archetype === 'mimic') {
                  for (let s = -1; s <= 1; s++) {
                    fireEnemyShot(state, e, aim + s * 0.21, def.projectileSpeed || 3.1, projDmg, e.tintColor, elemOpts);
                  }
                } else {
                  fireEnemyShot(state, e, aim, def.projectileSpeed || 3.0, projDmg, e.tintColor, elemOpts);
                }
              },
            );
          } else {
            const idealDist = def.archetype === 'mimic' ? 80 : 124;
            if (dist > idealDist + 24) {
              desiredVx = (dx / dist) * moveSpeed;
              desiredVy = (dy / dist) * moveSpeed;
            } else if (dist < idealDist - 26) {
              desiredVx = -(dx / dist) * moveSpeed * 0.68;
              desiredVy = -(dy / dist) * moveSpeed * 0.68;
            } else {
              const strafeSign = (e.id % 2 === 0 ? 1 : -1) * (Math.floor(state.tick / 96) % 2 === 0 ? 1 : -1);
              desiredVx = (-dy / dist) * moveSpeed * 0.72 * strafeSign;
              desiredVy = (dx / dist) * moveSpeed * 0.72 * strafeSign;
            }

            if (
              e.attackCooldown <= 0 &&
              !isRecovering &&
              dist < 235 &&
              hasLineOfSight(state.map, e.x, e.y, p.x, p.y)
            ) {
              enterRangedTelegraph(e, angleToPlayer, getRangedTelegraphTicks(def));
            }
          }
          break;
        }

        case 'sniper': {
          if (e.aiState === 'telegraph') {
            e.stateTimer -= 1;
            const total = Math.max(1, e.telegraphTotal ?? SNIPER_TELEGRAPH_TICKS);
            if (e.bossTelegraph) {
              e.bossTelegraph.x = e.x;
              e.bossTelegraph.y = e.y;
              e.bossTelegraph.progress = Math.min(1, 1 - e.stateTimer / total);
              if (e.bossTelegraph.progress < ENEMY_AIM_LOCK_PROGRESS) {
                e.bossTelegraph.targetX = p.x;
                e.bossTelegraph.targetY = p.y;
                e.aimAngle = angleToPlayer;
                e.facing = dx >= 0 ? 1 : -1;
              }
            }
            if (e.stateTimer <= 0) {
              const aim = e.bossTelegraph
                ? Math.atan2(e.bossTelegraph.targetY - e.y, e.bossTelegraph.targetX - e.x)
                : e.aimAngle;
              fireEnemyShot(state, e, aim, def.projectileSpeed || 4.8, projDmg, '#ff2a85', {
                ...elemOpts,
                radius: 4,
              });
              e.bossTelegraph = null;
              e.telegraphTotal = 0;
              e.aiState = 'chase';
              e.recoveryTicks = 44;
              e.attackCooldown = scaledPostFireCooldown(def.fireCooldownTicks, runMods.enemySpeedMult, 78);
            }
          } else {
            if (dist < 145) {
              desiredVx = -(dx / dist) * moveSpeed;
              desiredVy = -(dy / dist) * moveSpeed;
            } else if (dist > 250) {
              desiredVx = (dx / dist) * moveSpeed;
              desiredVy = (dy / dist) * moveSpeed;
            }
            if (e.attackCooldown <= 0 && !isRecovering && dist < 305 && hasLineOfSight(state.map, e.x, e.y, p.x, p.y)) {
              e.aiState = 'telegraph';
              e.stateTimer = SNIPER_TELEGRAPH_TICKS;
              e.telegraphTotal = SNIPER_TELEGRAPH_TICKS;
              e.aimAngle = angleToPlayer;
              e.bossTelegraph = {
                kind: 'line',
                x: e.x,
                y: e.y,
                targetX: p.x,
                targetY: p.y,
                radius: 260,
                progress: 0,
                color: '#ff2a85',
              };
            }
          }
          break;
        }

        case 'bomber': {
          if (e.aiState === 'telegraph') {
            e.stateTimer -= 1;
            const total = Math.max(1, e.telegraphTotal ?? BOMBER_TELEGRAPH_TICKS);
            if (e.bossTelegraph) {
              e.bossTelegraph.x = e.x;
              e.bossTelegraph.y = e.y;
              e.bossTelegraph.progress = Math.min(1, 1 - e.stateTimer / total);
            }
            if (e.stateTimer <= 0) {
              triggerExplosion(
                state,
                e.x,
                e.y,
                50,
                Math.max(16, contactDmg),
                def.elementResist === 'acid' ? 'acid' : 'explosive',
                'enemy',
                false,
              );
              e.bossTelegraph = null;
              e.telegraphTotal = 0;
              e.hp = 0;
              continue;
            }
          } else {
            desiredVx = (dx / dist) * moveSpeed;
            desiredVy = (dy / dist) * moveSpeed;
            if (dist <= 34 + p.radius + e.radius) {
              e.aiState = 'telegraph';
              e.stateTimer = BOMBER_TELEGRAPH_TICKS;
              e.telegraphTotal = BOMBER_TELEGRAPH_TICKS;
              e.bossTelegraph = {
                kind: 'circle',
                x: e.x,
                y: e.y,
                targetX: e.x,
                targetY: e.y,
                radius: 50,
                progress: 0,
                color: '#ff4d6d',
              };
            }
          }
          break;
        }

        case 'charger': {
          if (e.aiState === 'telegraph') {
            e.stateTimer -= 1;
            const total = Math.max(1, e.telegraphTotal ?? CHARGER_TELEGRAPH_TICKS);
            if (e.bossTelegraph) {
              e.bossTelegraph.x = e.x;
              e.bossTelegraph.y = e.y;
              e.bossTelegraph.progress = Math.min(1, 1 - e.stateTimer / total);
              if (e.bossTelegraph.progress < ENEMY_AIM_LOCK_PROGRESS) {
                e.bossTelegraph.targetX = p.x;
                e.bossTelegraph.targetY = p.y;
                e.aimAngle = angleToPlayer;
                e.facing = dx >= 0 ? 1 : -1;
              }
            }
            if (e.stateTimer <= 0) {
              const ang = e.bossTelegraph
                ? Math.atan2(e.bossTelegraph.targetY - e.y, e.bossTelegraph.targetX - e.x)
                : e.aimAngle;
              const burstSpeed = computeChargerBurstSpeed(baseMoveSpeed, def.actMin);
              e.vx = Math.cos(ang) * burstSpeed;
              e.vy = Math.sin(ang) * burstSpeed;
              e.aimAngle = ang;
              e.aiState = 'charge';
              e.stateTimer = def.actMin <= 1 ? 20 : 22;
              e.telegraphTotal = 0;
              e.bossTelegraph = null;
            }
          } else if (e.aiState === 'charge') {
            e.stateTimer -= 1;
            damageTilesInRadius(state, e.x + e.vx, e.y + e.vy, e.radius + 3, 25);
            desiredVx = e.vx;
            desiredVy = e.vy;
            if (e.stateTimer <= 0) {
              e.vx *= 0.2;
              e.vy *= 0.2;
              e.aiState = 'chase';
              e.recoveryTicks = 54;
              e.attackCooldown = scaledPostFireCooldown(def.fireCooldownTicks, runMods.enemySpeedMult, 74);
            }
          } else {
            desiredVx = (dx / dist) * moveSpeed;
            desiredVy = (dy / dist) * moveSpeed;
            if (e.attackCooldown <= 0 && !isRecovering && dist < 175 && hasLineOfSight(state.map, e.x, e.y, p.x, p.y)) {
              e.aiState = 'telegraph';
              e.stateTimer = CHARGER_TELEGRAPH_TICKS;
              e.telegraphTotal = CHARGER_TELEGRAPH_TICKS;
              e.aimAngle = angleToPlayer;
              e.bossTelegraph = {
                kind: 'line',
                x: e.x,
                y: e.y,
                targetX: p.x,
                targetY: p.y,
                radius: 132,
                progress: 0,
                color: '#ff9f1c',
              };
            }
          }
          break;
        }

        case 'turret': {
          if (e.aiState === 'telegraph') {
            stepRangedTelegraph(
              e,
              p,
              angleToPlayer,
              scaledPostFireCooldown(def.fireCooldownTicks, runMods.enemySpeedMult, 50),
              32,
              (aim) => {
                if (def.id === 'mil_artillery' || def.id === 'supertorch' || def.id === 'shrine_sentinel') {
                  for (let s = -1; s <= 1; s++) {
                    fireEnemyShot(state, e, aim + s * 0.23, def.projectileSpeed || 3.8, projDmg, e.tintColor, elemOpts);
                  }
                } else {
                  fireEnemyShot(state, e, aim, def.projectileSpeed || 3.2, projDmg, e.tintColor, elemOpts);
                }
              },
            );
          } else {
            if (moveSpeed > 0.05 && dist > 105) {
              desiredVx = (dx / dist) * moveSpeed;
              desiredVy = (dy / dist) * moveSpeed;
            }
            if (e.attackCooldown <= 0 && !isRecovering && dist < 245 && hasLineOfSight(state.map, e.x, e.y, p.x, p.y)) {
              enterRangedTelegraph(e, angleToPlayer, getRangedTelegraphTicks(def));
            }
          }
          break;
        }

        case 'spawner': {
          if (moveSpeed > 0.05 && dist > 115) {
            desiredVx = (dx / dist) * moveSpeed;
            desiredVy = (dy / dist) * moveSpeed;
          }
          if (e.attackCooldown <= 0 && state.enemies.length < Math.min(34, MAX_ENEMIES - 4) && dist < 260) {
            const childId = def.splitsOnDeath ?? 'roach';
            const a = nextRange(state, 0, Math.PI * 2);
            const spawned = createEnemyState(
              state,
              childId,
              e.x + Math.cos(a) * (e.radius + 12),
              e.y + Math.sin(a) * (e.radius + 12),
            );
            spawned.aiState = 'chase';
            state.enemies.push(spawned);
            e.attackCooldown = Math.max(105, def.fireCooldownTicks);
          }
          break;
        }

        case 'summoner': {
          if (e.aiState === 'telegraph') {
            stepRangedTelegraph(
              e,
              p,
              angleToPlayer,
              scaledPostFireCooldown(def.fireCooldownTicks, runMods.enemySpeedMult, 70),
              42,
              (aim) => {
                if (state.enemies.length < 26 && state.tick % 2 === 0) {
                  const node = getOverworldNode(state.currentNodeId);
                  const pool = node.enemyPool.filter((id) => id !== e.defId && id !== 'training_dummy');
                  const summonId = pool.length > 0 ? pick(state, pool) : 'draug';
                  const child = createEnemyState(
                    state,
                    summonId,
                    e.x + Math.cos(aim) * 18,
                    e.y + Math.sin(aim) * 18,
                  );
                  child.aiState = 'chase';
                  state.enemies.push(child);
                } else {
                  for (let s = -1; s <= 1; s++) {
                    fireEnemyShot(state, e, aim + s * 0.25, def.projectileSpeed || 3.6, projDmg, '#c77dff', elemOpts);
                  }
                }
              },
            );
          } else {
            if (dist < 135) {
              desiredVx = -(dx / dist) * moveSpeed * 0.8;
              desiredVy = -(dy / dist) * moveSpeed * 0.8;
            } else if (dist > 220) {
              desiredVx = (dx / dist) * moveSpeed * 0.8;
              desiredVy = (dy / dist) * moveSpeed * 0.8;
            }
            if (e.attackCooldown <= 0 && !isRecovering && dist < 265) {
              enterRangedTelegraph(e, angleToPlayer, getRangedTelegraphTicks(def));
            }
          }
          break;
        }

        case 'giant': {
          if (e.aiState === 'telegraph') {
            stepRangedTelegraph(
              e,
              p,
              angleToPlayer,
              scaledPostFireCooldown(def.fireCooldownTicks, runMods.enemySpeedMult, 68),
              44,
              (aim) => {
                for (let s = -2; s <= 2; s++) {
                  fireEnemyShot(state, e, aim + s * 0.19, def.projectileSpeed || 3.6, projDmg, e.tintColor, {
                    ...elemOpts,
                    radius: 5,
                  });
                }
              },
            );
          } else {
            desiredVx = (dx / dist) * moveSpeed;
            desiredVy = (dy / dist) * moveSpeed;
            damageTilesInRadius(state, e.x + desiredVx * 2, e.y + desiredVy * 2, e.radius + 3, 20);
            if (e.attackCooldown <= 0 && !isRecovering && dist < 225 && hasLineOfSight(state.map, e.x, e.y, p.x, p.y)) {
              enterRangedTelegraph(e, angleToPlayer, getRangedTelegraphTicks(def));
            }
          }
          break;
        }

        case 'flier': {
          if (e.aiState === 'telegraph') {
            stepRangedTelegraph(
              e,
              p,
              angleToPlayer,
              scaledPostFireCooldown(def.fireCooldownTicks, runMods.enemySpeedMult, 54),
              34,
              (aim) => {
                fireEnemyShot(state, e, aim, def.projectileSpeed || 3.6, projDmg, e.tintColor, elemOpts);
              },
            );
          } else {
            const perpX = -dy / dist;
            const perpY = dx / dist;
            const sway = Math.sin((state.tick + e.id * 23) * 0.075);
            desiredVx = (dx / dist) * moveSpeed * 0.7 + perpX * moveSpeed * 0.58 * sway;
            desiredVy = (dy / dist) * moveSpeed * 0.7 + perpY * moveSpeed * 0.58 * sway;

            if (def.projectileDamage > 0 && e.attackCooldown <= 0 && !isRecovering && dist < 225) {
              enterRangedTelegraph(e, angleToPlayer, getRangedTelegraphTicks(def));
            }
          }
          break;
        }
      }
    }

    // Straggler hunt BFS flow-field navigation: mobile stragglers (including fliers,
    // which still collide with rock walls) lacking LOS route cleanly around carved walls.
    const isBfsStraggler =
      stragglerHunt &&
      !p.isInvisible &&
      e.aiState === 'chase' &&
      moveSpeed > 0.05 &&
      !hasLineOfSight(state.map, e.x, e.y, p.x, p.y);
    if (isBfsStraggler) {
      if (!stragglerDistField) {
        const ts = state.map.tileSize;
        stragglerDistField = computeBfsDistanceField(
          state.map,
          worldToTile(p.x, ts),
          worldToTile(p.y, ts),
        );
      }
      const bfsDir = sampleBfsDirection(state.map, stragglerDistField, e.x, e.y, e.radius);
      if (bfsDir) {
        const huntSpeed = Math.max(moveSpeed * 1.25, Math.min(2.2, moveSpeed + 0.35));
        desiredVx = bfsDir.dx * huntSpeed;
        desiredVy = bfsDir.dy * huntSpeed;
        e.aimAngle = Math.atan2(desiredVy, desiredVx);
        e.facing = desiredVx >= 0 ? 1 : -1;
      }
    }

    // Brief hit-stagger halts self-propulsion so knockback punches light mobs cleanly back
    if (isStaggered && e.aiState !== 'charge') {
      desiredVx = 0;
      desiredVy = 0;
    }

    // Soft enemy-vs-enemy separation / flocking so packs fan out instead of stacking into a meatball
    let sepX = 0;
    let sepY = 0;
    for (let j = 0; j < state.enemies.length; j++) {
      if (i === j) continue;
      const other = state.enemies[j];
      if (other.hp <= 0) continue;
      const sdx = e.x - other.x;
      const sdy = e.y - other.y;
      const minDist = e.radius + other.radius + 5;
      const dSq = sdx * sdx + sdy * sdy;
      if (dSq > 0.01 && dSq < minDist * minDist) {
        const d = Math.sqrt(dSq);
        const push = ((minDist - d) / minDist) * 1.45;
        sepX += (sdx / d) * push;
        sepY += (sdy / d) * push;
      }
    }
    const sepMag = Math.hypot(sepX, sepY);
    if (sepMag > 1.65) {
      const s = 1.65 / sepMag;
      sepX *= s;
      sepY *= s;
    }
    if (def.speed <= 0.05) {
      sepX = 0;
      sepY = 0;
    } else if (isBfsStraggler) {
      // Soften flocking separation during BFS choke-point hunting so pairs file through 1-tile doorways cleanly
      sepX *= 0.2;
      sepY *= 0.2;
    }

    if (e.aiState === 'charge') {
      // Preserve explicit telegraphed lunge burst momentum
      const res = resolveCircleVsTilemap(state.map, e.x, e.y, e.vx, e.vy, e.radius, isFlier);
      e.x = res.x;
      e.y = res.y;
      if (res.hitX || res.hitY) {
        e.vx *= 0.15;
        e.vy *= 0.15;
        e.aiState = 'chase';
        e.recoveryTicks = 62; // Extra stun punish window when baited into a wall
        e.attackCooldown = scaledPostFireCooldown(def.fireCooldownTicks, runMods.enemySpeedMult, 78);
      }
    } else if (e.aiState === 'telegraph') {
      // Plant feet visibly during pre-fire windup while still resisting exact overlap
      const plantDrag = isFlier ? 0.78 : 0.62;
      e.vx = e.vx * plantDrag + sepX * 0.2;
      e.vy = e.vy * plantDrag + sepY * 0.2;
      const res = resolveCircleVsTilemap(state.map, e.x, e.y, e.vx, e.vy, e.radius, isFlier);
      e.x = res.x;
      e.y = res.y;
      e.vx = res.vx;
      e.vy = res.vy;
    } else if (isStaggered) {
      e.vx *= 0.78;
      e.vy *= 0.78;
      const res = resolveCircleVsTilemap(state.map, e.x, e.y, e.vx, e.vy, e.radius, isFlier);
      e.x = res.x;
      e.y = res.y;
      e.vx = res.vx;
      e.vy = res.vy;
    } else {
      e.vx = e.vx * 0.7 + (desiredVx + sepX) * 0.3;
      e.vy = e.vy * 0.7 + (desiredVy + sepY) * 0.3;
      const res = resolveCircleVsTilemap(state.map, e.x, e.y, e.vx, e.vy, e.radius, isFlier);
      e.x = res.x;
      e.y = res.y;
      e.vx = res.vx;
      e.vy = res.vy;
      if (e.aiState === 'idle' && (res.hitX || res.hitY)) {
        e.stateTimer = 0;
        e.recoveryTicks = nextInt(state, 28, 56);
      } else if (
        stragglerHunt &&
        e.aiState === 'chase' &&
        moveSpeed > 0.05 &&
        (res.hitX || res.hitY)
      ) {
        // Nudge hunting stragglers around protruding destructible rock walls instead of nose-pressing flat faces
        const ts = state.map.tileSize;
        const tx = worldToTile(e.x, ts);
        const ty = worldToTile(e.y, ts);
        let slideX = 0;
        let slideY = 0;
        if (res.hitX && Math.abs(e.vy) < moveSpeed * 0.45) {
          const prefY =
            Math.abs(desiredVy) > 0.12
              ? desiredVy >= 0
                ? 1
                : -1
              : res.hitTileY >= 0 && res.hitTileY !== ty
                ? ty > res.hitTileY
                  ? 1
                  : -1
                : dy >= 0
                  ? 1
                  : -1;
          const canPref = !isBlockingForMover(getTileAt(state.map, tx, ty + prefY), isFlier);
          const dirY = canPref ? prefY : -prefY;
          slideY = dirY * moveSpeed * 0.85;
        }
        if (res.hitY && Math.abs(e.vx) < moveSpeed * 0.45) {
          const prefX =
            Math.abs(desiredVx) > 0.12
              ? desiredVx >= 0
                ? 1
                : -1
              : res.hitTileX >= 0 && res.hitTileX !== tx
                ? tx > res.hitTileX
                  ? 1
                  : -1
                : dx >= 0
                  ? 1
                  : -1;
          const canPref = !isBlockingForMover(getTileAt(state.map, tx + prefX, ty), isFlier);
          const dirX = canPref ? prefX : -prefX;
          slideX = dirX * moveSpeed * 0.85;
        }
        let slipHitTileX = -1;
        let slipHitTileY = -1;
        if (slideX !== 0 || slideY !== 0) {
          const slip = resolveCircleVsTilemap(state.map, e.x, e.y, slideX, slideY, e.radius, isFlier);
          e.x = slip.x;
          e.y = slip.y;
          e.vx = slip.vx;
          e.vy = slip.vy;
          slipHitTileX = slip.hitTileX;
          slipHitTileY = slip.hitTileY;
        }
        // If an oversized straggler (e.g. r >= 8) makes negligible net forward progress along its
        // intended path due to a destructible crate or 1-tile bottleneck, breach the blocking tile.
        const desiredLen = Math.hypot(desiredVx, desiredVy);
        const netForwardProg =
          desiredLen > 1e-4
            ? ((e.x - e.prevX) * desiredVx + (e.y - e.prevY) * desiredVy) / desiredLen
            : Math.hypot(e.x - e.prevX, e.y - e.prevY);
        if (netForwardProg < Math.max(moveSpeed, desiredLen) * 0.45) {
          if (res.hitTileX >= 0 && res.hitTileY >= 0) {
            damageTile(state, res.hitTileX, res.hitTileY, 24);
          }
          if (
            slipHitTileX >= 0 &&
            slipHitTileY >= 0 &&
            (slipHitTileX !== res.hitTileX || slipHitTileY !== res.hitTileY)
          ) {
            damageTile(state, slipHitTileX, slipHitTileY, 24);
          }
        }
      }
    }

    // Contact damage against player with clean opposing separation pushback
    if (!p.isInvisible && contactDmg > 0 && Math.hypot(p.x - e.x, p.y - e.y) <= p.radius + e.radius) {
      const dealt = applyDamageToPlayer(state, contactDmg, e.x, e.y, 'none', {
        defId: e.defId,
        bossId: e.bossId,
        name: def.name,
      });
      if (dealt && def.speed > 0.05) {
        e.vx -= (dx / dist) * 3.2;
        e.vy -= (dy / dist) * 3.2;
        e.recoveryTicks = Math.max(e.recoveryTicks ?? 0, 22);
      }
    }
  }

  pruneDeadEnemies(state);
}
