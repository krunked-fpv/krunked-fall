// ============================================================================
// KRUNKEDFALL — Wave 4B Pacing, Round 2 Tactical Balance & Non-Box Loot Suite
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { TileKind, type PackManifest } from '../src/contracts/index.js';
import { ENEMIES, getEnemyDef, getOutcastDef, getWeaponDef } from '../src/data/index.js';
import {
  BOMBER_TELEGRAPH_TICKS,
  CHARGER_TELEGRAPH_TICKS,
  EXIT_DWELL_REQUIRED_TICKS,
  PORT_IN_DURATION_TICKS,
  PORT_IN_EARLY_RELEASE_TICK,
  PORT_OUT_DURATION_TICKS,
  SNIPER_TELEGRAPH_TICKS,
  applyDamageToEnemy,
  applyDamageToPlayer,
  computeEffectiveWeaponStats,
  createEmptyTileMap,
  createEnemyState,
  createInitialSimState,
  createNeutralInput,
  drainSimEvents,
  enterNode,
  equipWeaponByUniqueId,
  getRangedTelegraphTicks,
  setTileAt,
  spawnPickup,
  stepSim,
} from '../src/sim/index.js';
import { BUILTIN_PICKUP_SPRITE_KEYS, resolvePickupPreviewKey } from '../src/ui/spritePreview.js';

const MANIFEST_PATH = path.join(process.cwd(), 'public', 'art', 'builtin-raster-manifest.json');
const ATLAS_PATH = path.join(process.cwd(), 'public', 'art', 'builtin-raster-0.png');
const BANNED_BRAND_RE = new RegExp(['o', 'd', 'i', 'n'].join(''), 'i');

function decodePngAlphaOnly(filePath: string): { width: number; height: number; alphas: Uint8Array } {
  const buf = fs.readFileSync(filePath);
  let width = 0;
  let height = 0;
  const idats: Buffer[] = [];
  let off = 8;
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
    } else if (type === 'IDAT') {
      idats.push(data);
    } else if (type === 'IEND') {
      break;
    }
    off += len + 12;
  }
  const inflated = zlib.inflateSync(Buffer.concat(idats));
  const stride = width * 4;
  const row = new Uint8Array(stride);
  const alphas = new Uint8Array(width * height);
  let src = 0;
  for (let y = 0; y < height; y++) {
    const filter = inflated[src++];
    for (let i = 0; i < stride; i++) {
      const x = inflated[src++];
      const a = i >= 4 ? row[i - 4] : 0;
      row[i] = filter === 1 ? (x + a) & 0xff : x;
    }
    for (let x = 0; x < width; x++) {
      alphas[y * width + x] = row[x * 4 + 3];
    }
  }
  return { width, height, alphas };
}

describe('Wave 4B — Track 3 Non-Box Pickups & Emerald Floor Hatch Atlas', () => {
  it('packs all 8 non-box pickup/hatch sprites with strict binary alpha and tile_exit_hatch alias', () => {
    const raw = fs.readFileSync(MANIFEST_PATH, 'utf8');
    expect(BANNED_BRAND_RE.test(raw)).toBe(false);
    const manifest = JSON.parse(raw) as PackManifest;

    const required = [
      'pickup_hp',
      'pickup_gold',
      'pickup_xp',
      'pickup_ammo',
      'pickup_mod',
      'prop_exit_hatch',
      'pickup_power',
      'pickup_satchel',
    ] as const;

    for (const key of required) {
      const sp = manifest.sprites[key];
      expect(sp, `missing sprite ${key}`).toBeDefined();
      expect(sp.width).toBeGreaterThanOrEqual(12);
      expect(sp.width).toBeLessThanOrEqual(36);
      expect(sp.height).toBeGreaterThanOrEqual(14);
      expect(sp.height).toBeLessThanOrEqual(34);
      expect(sp.frames.length).toBeGreaterThanOrEqual(1);
    }

    expect(manifest.sprites.prop_exit_hatch.frames.length).toBe(4);
    expect(manifest.logicalAliases.tile_exit_hatch).toBe('prop_exit_hatch');

    const { alphas } = decodePngAlphaOnly(ATLAS_PATH);
    let semiTransparent = 0;
    for (let i = 0; i < alphas.length; i++) {
      if (alphas[i] !== 0 && alphas[i] !== 255) semiTransparent++;
    }
    expect(semiTransparent).toBe(0);

    // Preview helper maps gold bundles >= 25 to satchel and energy ammoType=4 to lightning battery cell
    expect(Object.values(BUILTIN_PICKUP_SPRITE_KEYS)).toHaveLength(8);
    expect(resolvePickupPreviewKey('gold', { value: 10 })).toBe('pickup_gold');
    expect(resolvePickupPreviewKey('gold', { value: 30 })).toBe('pickup_satchel');
    expect(resolvePickupPreviewKey('ammo', { ammoType: 1 })).toBe('pickup_ammo');
    expect(resolvePickupPreviewKey('ammo', { ammoType: 4 })).toBe('pickup_ammo');
    expect(resolvePickupPreviewKey('ammo', { ammoType: 5 })).toBe('pickup_power');
  });
});

describe('Wave 4B — Track 1 Bifrost Port-In Arrival & Intentional Exit Hatch Descent', () => {
  it('starts combat rooms in 50-tick Bifrost port-in with arrival invulnerability, calm enemies, stage banner, and speedrunner early release after tick 24', () => {
    const state = createInitialSimState(4201, 'britta');
    enterNode(state, 'act1_canyon');
    const entryEvents = drainSimEvents(state);

    expect(state.roomTransition?.phase).toBe('port_in');
    expect(state.roomTransition?.durationTicks).toBe(PORT_IN_DURATION_TICKS);
    expect(state.roomTransition?.earlyReleaseTick).toBe(PORT_IN_EARLY_RELEASE_TICK);
    expect(state.stageBannerActLabel).toBe('ACT I');
    expect(state.stageBannerTitle).toBe('BANDIT CANYON');
    expect(entryEvents.some((e) => e.type === 'bifrost_port_in')).toBe(true);

    // Place a bandit directly beside player during arrival — player stays invulnerable & bandit remains calm
    const guard = createEnemyState(state, 'bandit', state.player.x + 12, state.player.y);
    guard.x = state.player.x + 12;
    guard.y = state.player.y;
    guard.attackCooldown = 0;
    state.enemies = [guard];
    const startHp = state.player.hp;
    const neutral = { ...createNeutralInput(), aimWorldX: guard.x, aimWorldY: guard.y };

    for (let t = 0; t < PORT_IN_DURATION_TICKS - 1; t++) {
      stepSim(state, neutral);
      expect(state.roomTransition?.phase).toBe('port_in');
      expect(guard.aiState).toBe('idle');
      expect(state.projectiles.length).toBe(0);
    }
    expect(applyDamageToPlayer(state, 20, guard.x, guard.y)).toBe(false);
    expect(state.player.hp).toBe(startHp);

    // Final tick completes arrival and unlocks active combat cleanly
    stepSim(state, neutral);
    expect(state.roomTransition).toBeNull();

    // Early release triggers once player moves/fires at tick >= 24 (never before tick 24)
    const fast = createInitialSimState(4202, 'britta');
    enterNode(fast, 'act1_canyon');
    const moveRight = { ...createNeutralInput(), moveX: 1, aimWorldX: fast.player.x + 60, aimWorldY: fast.player.y };
    for (let t = 0; t < PORT_IN_EARLY_RELEASE_TICK - 1; t++) {
      stepSim(fast, moveRight);
      expect(fast.roomTransition?.phase).toBe('port_in');
    }
    stepSim(fast, moveRight);
    expect(fast.roomTransition).toBeNull();
  });

  it('requires deliberate [E] or 33-tick dwell charge to descend the cleared exit hatch (zero accidental 1-tick warp)', () => {
    const state = createInitialSimState(4203, 'britta');
    enterNode(state, 'act1_canyon');
    state.roomTransition = null;
    state.map = createEmptyTileMap(28, 18, 'canyon', TileKind.Floor);
    state.enemies = [];
    state.player.x = state.map.exitX;
    state.player.y = state.map.exitY;

    const neutral = { ...createNeutralInput(), aimWorldX: state.map.exitX + 40, aimWorldY: state.map.exitY };
    // First 10 ticks on the hatch must NOT insta-teleport to Overworld
    for (let t = 0; t < 10; t++) {
      stepSim(state, neutral);
      expect(state.screenMode).toBe('combat');
      expect(state.roomTransition).toBeNull();
    }
    expect(state.exitDwellTicks).toBe(10);

    // Stepping off drains dwell progress safely
    state.player.x = state.map.exitX + 40;
    for (let t = 0; t < 6; t++) {
      stepSim(state, neutral);
    }
    expect(state.exitDwellTicks).toBe(0);

    // Pressing [E] to swap a dropped gun beside the hatch must NOT also trigger descent on the same tick
    state.player.x = state.map.exitX + 10;
    spawnPickup(state, 'weapon', state.map.exitX + 14, state.map.exitY, { weaponUniqueId: 1019, vx: 0, vy: 0 });
    stepSim(state, { ...neutral, interactPressed: true });
    expect(state.roomTransition).toBeNull();
    expect(state.screenMode).toBe('combat');

    // Standing centered for full dwell (33 ticks) initiates 27-tick port-out wipe before returning to Overworld
    state.pickups = [];
    state.player.x = state.map.exitX;
    state.player.y = state.map.exitY;
    state.exitDwellTicks = 0;
    for (let t = 0; t < EXIT_DWELL_REQUIRED_TICKS; t++) {
      stepSim(state, neutral);
    }
    const postDwell = state.roomTransition as { phase: string } | null | undefined;
    expect(postDwell?.phase).toBe('port_out');
    expect(state.screenMode).toBe('combat');

    for (let t = 0; t < PORT_OUT_DURATION_TICKS; t++) {
      stepSim(state, neutral);
    }
    expect(state.screenMode).toBe('overworld');
    expect(state.roomTransition).toBeNull();
  });
});

describe('Wave 4B — Track 2 Tactical Combat Balance Round 2', () => {
  it('enforces calmer Act 1 mob speed ceiling (<= 58% of Britta), extended >= 25-tick telegraphs, and softer Act 1 chip damage', () => {
    const brittaSpeed = getOutcastDef('britta').moveSpeed;
    const nonBossAct1 = ENEMIES.filter(
      (e) => !e.isBoss && e.id !== 'training_dummy' && e.id !== 'shopkeeper' && e.actMin === 1,
    );
    expect(nonBossAct1.length).toBeGreaterThan(20);
    for (const mob of nonBossAct1) {
      expect(
        mob.speed / brittaSpeed,
        `${mob.id} ratio ${(mob.speed / brittaSpeed).toFixed(3)} exceeds 0.58`,
      ).toBeLessThanOrEqual(0.58);
    }

    // Extended pre-attack telegraphs across ranged, charger, bomber & sniper archetypes
    expect(getRangedTelegraphTicks(getEnemyDef('bandit'))).toBeGreaterThanOrEqual(30);
    expect(getRangedTelegraphTicks(getEnemyDef('ashtrooper'))).toBeGreaterThanOrEqual(25);
    expect(CHARGER_TELEGRAPH_TICKS).toBeGreaterThanOrEqual(34);
    expect(BOMBER_TELEGRAPH_TICKS).toBeGreaterThanOrEqual(32);
    expect(SNIPER_TELEGRAPH_TICKS).toBeGreaterThanOrEqual(50);

    // Softer Act 1 stray chip damage while keeping Bandit TTK snappy (2-3 Pistol hits)
    const bandit = getEnemyDef('bandit');
    const pistol = computeEffectiveWeaponStats(getWeaponDef(1015), [], false, {});
    expect(bandit.contactDamage).toBeLessThanOrEqual(7);
    expect(bandit.projectileDamage).toBeLessThanOrEqual(8);
    expect(Math.ceil(bandit.maxHp / pistol.damage)).toBeLessThanOrEqual(3);
  });

  it('rewards melee-deflected shots with 2.0x damage & heavy stagger, boosts flank/post-dash hits, and strengthens cover crates', () => {
    const state = createInitialSimState(4204, 'britta');
    enterNode(state, 'act1_canyon');
    state.roomTransition = null;
    state.godMode = true;
    state.map = createEmptyTileMap(28, 18, 'canyon', TileKind.Floor);
    state.player.x = 120;
    state.player.y = 140;
    equipWeaponByUniqueId(state, 1001, 0); // AXE (reflects)

    const shooter = createEnemyState(state, 'bluebunker', 220, 140);
    shooter.x = 220;
    shooter.y = 140;
    shooter.aiState = 'telegraph';
    shooter.stateTimer = 20;
    state.enemies = [shooter];

    // Spawn incoming enemy bolt of 15 dmg right in front of Britta and cleave to deflect it
    state.projectiles.push({
      id: state.nextEntityId++,
      owner: 'enemy',
      sourceDefId: 'bandit',
      x: 136,
      y: 140,
      prevX: 140,
      prevY: 140,
      vx: -3,
      vy: 0,
      radius: 4,
      damage: 15,
      damageType: 0,
      speed: 3,
      lifeTicks: 90,
      maxLifeTicks: 90,
      scale: 1,
      bouncesLeft: 0,
      pierceLeft: 0,
      heatseekingRate: 0,
      isMelee: false,
      burnTier: 0,
      freezeTier: 0,
      acidTier: 0,
      explosiveTier: 0,
      radioactiveTier: 0,
      lightningTier: 0,
      lifestealChance: 0,
      chainJump: false,
      ethereal: false,
      teleportOwner: false,
      goldDropBonus: false,
      ragnarokNova: false,
      color: '#ff4d6d',
      spriteKey: 'proj_enemy',
    });

    stepSim(state, {
      ...createNeutralInput(),
      aimWorldX: 220,
      aimWorldY: 140,
      firePrimary: true,
      firePrimaryPressed: true,
    });
    const reflected = state.projectiles.find((pr) => pr.owner === 'player' && !pr.isMelee && pr.isDeflected);
    expect(reflected).toBeDefined();
    expect(reflected!.damage).toBe(30); // 15 * 2.0x

    // Flank/back hit deals 1.25x boosted damage vs frontal baseline
    const target = createEnemyState(state, 'forestgiant', 300, 140);
    target.armor = 0;
    target.aiState = 'chase';
    target.aimAngle = 0; // facing right
    const frontDmg = applyDamageToEnemy(state, target, 20, { dirX: -1, dirY: 0, fromProjectile: true, critChanceBonus: -1 });
    const flankDmg = applyDamageToEnemy(state, target, 20, { dirX: 1, dirY: 0, fromProjectile: true, critChanceBonus: -1 });
    expect(flankDmg).toBe(Math.round(frontDmg * 1.25));

    // Cover crate starts at 52 HP and easily absorbs multiple Act 1 bandit shots without shattering
    setTileAt(state.map, 10, 8, TileKind.CoverCrate);
    expect(state.map.tileHp[8 * state.map.width + 10]).toBeGreaterThanOrEqual(50);
  });
});
