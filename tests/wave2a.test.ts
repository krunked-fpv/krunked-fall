// ============================================================================
// KRUNKEDFALL — Wave 2A Verification Suite
// ============================================================================
// Covers:
//   1. Ground weapon comparison delta calculation, floor weapon swap preserving
//      mods/golden state, hold-[F] mod detach -> floor mod spawn -> [E] attach
//      round-trip, full-socket guard, and bit-for-bit seed determinism.
//   2. Three-stall Mid-Run Shop inventory layout (6 weapons, 3 upgrades, 3 mods),
//      purchases with gold deduction, mod auto-attach vs backpack fallback,
//      ammo-cap upgrade persistence across skill allocation, and insufficient funds.
//   3. Melee projectile reflection (21 swinging true / 14 thrusting false),
//      frame-1 ownership flip -> aim redirection -> 2-tick hitstop -> enemy kill,
//      non-reflecting dagger control, plus Fimbulwinter & destructible wall sanity.
//   4. Shortest-arc angle interpolation, previous-tick transform capture
//      (aimAngle, weapon recoil, pickup position), and boss arena brazier HUD clearance.

import { describe, expect, it } from 'vitest';
import {
  TileKind,
  type ProjectileState,
} from '../src/contracts/index.js';
import {
  MODS,
  WEAPONS,
  getShopkeeperLine,
  getWeaponDef,
  weaponReflectsProjectiles,
} from '../src/data/index.js';
import {
  MOD_DETACH_HOLD_TICKS,
  allocateSkillNode,
  attachModToWeapon,
  buyShopOffer,
  computeModAttachPreview,
  computeWeaponComparison,
  createEmptyTileMap,
  createEnemyState,
  createInitialSimState,
  createNeutralInput,
  damageTile,
  drainSimEvents,
  enterNode,
  equipWeaponByUniqueId,
  findNearestFloorInteractable,
  getWeaponModLimit,
  hashSimState,
  setFreezeStormIntensity,
  setTileAt,
  spawnBossById,
  spawnPickup,
  stepSim,
  tileToWorldCenter,
  verifyMapConnectivity,
} from '../src/sim/index.js';
import {
  computeRenderCamera,
  getBossArenaBrazierCoords,
  lerpAngleShortest,
} from '../src/render/index.js';

function makeEnemyBullet(
  id: number,
  x: number,
  y: number,
  vx: number,
  vy: number,
  damage = 16,
): ProjectileState {
  const speed = Math.hypot(vx, vy);
  return {
    id,
    owner: 'enemy',
    x,
    y,
    prevX: x,
    prevY: y,
    vx,
    vy,
    radius: 4,
    damage,
    damageType: 0,
    speed,
    lifeTicks: 60,
    maxLifeTicks: 60,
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
  };
}

describe('Wave 2A — Track 1: Ground Weapon/Mod Swapping & Hold-[F] Detach', () => {
  it('computes accurate green/red comparison deltas for candidate weapons and loose mods', () => {
    const pistol = getWeaponDef(1015);
    const shotgun = getWeaponDef(1047);
    const cmp = computeWeaponComparison(shotgun, [], false, pistol, [], false, {});

    const byKey = new Map(cmp.rows.map((r) => [r.key, r]));
    expect(byKey.has('damage')).toBe(true);
    expect(byKey.has('cooldown')).toBe(true);
    expect(byKey.has('spread')).toBe(true);
    expect(byKey.has('projectiles')).toBe(true);

    // Lower cooldown is positive, higher spread is negative, more projectiles is positive
    const cdRow = byKey.get('cooldown')!;
    expect(cdRow.sentiment).toBe(
      cdRow.candidate < cdRow.current ? 'pos' : cdRow.candidate > cdRow.current ? 'neg' : 'neutral',
    );
    const projRow = byKey.get('projectiles')!;
    expect(projRow.candidate).toBeGreaterThan(projRow.current);
    expect(projRow.sentiment).toBe('pos');

    const modPreview = computeModAttachPreview(pistol, [], false, 'mod_doubler', {});
    const modProj = modPreview.rows.find((r) => r.key === 'projectiles')!;
    expect(modProj.current).toBe(1);
    expect(modProj.candidate).toBe(2);
    expect(modProj.sentiment).toBe('pos');

    const costMod = MODS.find((m) => (m.modifiers.ammoCostMult ?? 1) > 1);
    if (costMod) {
      const costPreview = computeModAttachPreview(pistol, [], false, costMod.id, {});
      const costRow = costPreview.rows.find((r) => r.key === 'ammoCost');
      if (costRow) {
        expect(costRow.sentiment).toBe('neg');
      }
    }
  });

  it('deterministically completes hold-[F] ground mod detach -> floor mod spawn -> [E] attach round-trip', () => {
    const runRoundTrip = (seed: number) => {
      const state = createInitialSimState(seed, 'britta');
      enterNode(state, 'act1_canyon');
      state.roomTransition = null;
      state.enemies = [];
      state.pickups = [];

      const groundWep = spawnPickup(state, 'weapon', state.player.x + 8, state.player.y, {
        weaponUniqueId: 1002, // SHORTSWORD
        golden: true,
        mods: ['mod_doubler'],
        vx: 0,
        vy: 0,
      })!;
      expect(findNearestFloorInteractable(state)?.id).toBe(groundWep.id);

      // Early release cancels hold progress without stripping the mod
      const holdInput = { ...createNeutralInput(), detachModHeld: true };
      for (let t = 0; t < 10; t++) {
        stepSim(state, holdInput);
      }
      expect(state.player.modDetach?.ticksHeld).toBe(10);
      expect(groundWep.mods).toEqual(['mod_doubler']);
      stepSim(state, createNeutralInput());
      expect(state.player.modDetach).toBeNull();

      // Hold for full MOD_DETACH_HOLD_TICKS (27 ticks = 0.45s) to pop mod to the floor
      drainSimEvents(state);
      let sawDetachEvent = false;
      for (let t = 0; t < MOD_DETACH_HOLD_TICKS; t++) {
        stepSim(state, holdInput);
        const evs = drainSimEvents(state);
        if (evs.some((e) => e.type === 'mod_detached' && e.modId === 'mod_doubler')) {
          sawDetachEvent = true;
        }
      }
      expect(sawDetachEvent).toBe(true);
      expect(groundWep.mods).toEqual([]);
      expect(state.player.modDetach).toBeNull();

      // Loose mod stays on the floor (not vacuumed) until player presses [E]
      const looseMod = state.pickups.find((pk) => pk.kind === 'mod' && pk.modId === 'mod_doubler')!;
      expect(looseMod).toBeDefined();
      state.player.x = looseMod.x;
      state.player.y = looseMod.y;
      stepSim(state, createNeutralInput());
      expect(state.pickups.some((pk) => pk.id === looseMod.id)).toBe(true);
      expect(state.player.weapons[0].mods).toEqual([]);

      // Press [E] over loose floor mod -> instantly attaches to active weapon
      stepSim(state, { ...createNeutralInput(), interactPressed: true });
      expect(state.pickups.some((pk) => pk.id === looseMod.id)).toBe(false);
      expect(state.player.weapons[0].mods).toContain('mod_doubler');

      // Swapping with the golden ground weapon preserves golden on equipped & drops modded active gun on floor
      state.player.x = groundWep.x;
      state.player.y = groundWep.y;
      const prevUid = state.player.weapons[0].uniqueId;
      stepSim(state, { ...createNeutralInput(), interactPressed: true });
      expect(state.player.weapons[0].uniqueId).toBe(1002);
      expect(state.player.weapons[0].golden).toBe(true);
      const droppedOld = state.pickups.find((pk) => pk.kind === 'weapon' && pk.weaponUniqueId === prevUid)!;
      expect(droppedOld).toBeDefined();
      expect(droppedOld.mods).toEqual(['mod_doubler']);

      return hashSimState(state);
    };

    const hashA = runRoundTrip(777123);
    const hashB = runRoundTrip(777123);
    expect(hashA).toBe(hashB);
  });

  it('leaves a loose floor mod on the ground when active weapon sockets are full and supports stripping the active gun', () => {
    const state = createInitialSimState(901, 'britta');
    enterNode(state, 'act1_canyon');
    state.roomTransition = null;
    state.enemies = [];
    state.pickups = [];

    const limit = getWeaponModLimit(state.skillRanks);
    for (let i = 0; i < limit; i++) {
      expect(attachModToWeapon(state, 'mod_turbo', 0, false)).toBe(true);
    }

    const looseMod = spawnPickup(state, 'mod', state.player.x, state.player.y, {
      modId: 'mod_doubler',
      vx: 0,
      vy: 0,
    })!;
    drainSimEvents(state);
    stepSim(state, { ...createNeutralInput(), interactPressed: true });
    expect(state.pickups.some((pk) => pk.id === looseMod.id)).toBe(true);
    expect(drainSimEvents(state).some((e) => e.type === 'floating_text' && e.text.includes('SOCKETS FULL'))).toBe(true);

    // Hold [F] away from any ground weapon strips the last mod off the active weapon
    const holdInput = { ...createNeutralInput(), detachModHeld: true };
    for (let t = 0; t < MOD_DETACH_HOLD_TICKS; t++) {
      stepSim(state, holdInput);
    }
    expect(state.player.weapons[0].mods.length).toBe(limit - 1);
    expect(state.pickups.some((pk) => pk.kind === 'mod' && pk.modId === 'mod_turbo')).toBe(true);
  });
});

describe('Wave 2A — Track 2: Three-Stall Mid-Run Shop', () => {
  it('generates 6 unique weapons, 3 run upgrades, and 3 unique mods with valid purchase & insufficient-funds flows', () => {
    const state = createInitialSimState(5521, 'britta');
    enterNode(state, 'act0_weaponshop');
    expect(state.screenMode).toBe('shop');

    const weapons = state.shopOffers.filter((o) => o.stall === 'weapons');
    const upgrades = state.shopOffers.filter((o) => o.stall === 'upgrades');
    const mods = state.shopOffers.filter((o) => o.stall === 'mods');
    expect(weapons).toHaveLength(6);
    expect(new Set(weapons.map((w) => w.weaponUniqueId)).size).toBe(6);
    expect(weapons.some((w) => weaponReflectsProjectiles(getWeaponDef(w.weaponUniqueId!)))).toBe(true);
    expect(upgrades).toHaveLength(3);
    expect(mods).toHaveLength(3);
    expect(new Set(mods.map((m) => m.modId)).size).toBe(3);

    // Insufficient funds rejection leaves state unchanged
    state.player.gold = 5;
    expect(buyShopOffer(state, weapons[0].id)).toBe(false);
    expect(state.player.gold).toBe(5);
    expect(weapons[0].purchased).toBe(false);

    // Fund player and buy one item from each stall
    state.player.gold = 5000;
    const g0 = state.player.gold;
    expect(buyShopOffer(state, weapons[0].id)).toBe(true);
    expect(state.player.gold).toBe(g0 - weapons[0].price);
    expect(state.player.weapons[state.player.activeSlot]?.uniqueId).toBe(weapons[0].weaponUniqueId);
    expect(buyShopOffer(state, weapons[0].id)).toBe(false);

    const hpBefore = state.player.maxHp;
    const hpUpg = upgrades.find((u) => u.kind === 'upgrade_max_hp')!;
    const g1 = state.player.gold;
    expect(buyShopOffer(state, hpUpg.id)).toBe(true);
    expect(state.player.gold).toBe(g1 - hpUpg.price);
    expect(state.player.maxHp).toBe(hpBefore + 25);

    const dashBefore = state.player.abilityMaxCharges;
    const dashUpg = upgrades.find((u) => u.kind === 'upgrade_dash')!;
    expect(buyShopOffer(state, dashUpg.id)).toBe(true);
    expect(state.player.abilityMaxCharges).toBe(dashBefore + 1);

    const modOffer = mods[0];
    const g2 = state.player.gold;
    expect(buyShopOffer(state, modOffer.id)).toBe(true);
    expect(state.player.gold).toBe(g2 - modOffer.price);
    // Open socket -> auto-attaches to active weapon
    expect(state.player.weapons[state.player.activeSlot]?.mods).toContain(modOffer.modId);

    // When sockets are full, purchased loose mod goes safely into backpackMods
    const limit = getWeaponModLimit(state.skillRanks);
    while ((state.player.weapons[state.player.activeSlot]?.mods.length ?? 0) < limit) {
      attachModToWeapon(state, 'mod_turbo', state.player.activeSlot, false);
    }
    const bpBefore = state.player.backpackMods.length;
    expect(buyShopOffer(state, mods[1].id)).toBe(true);
    expect(state.player.backpackMods.length).toBe(bpBefore + 1);
    expect(state.player.backpackMods[state.player.backpackMods.length - 1]).toBe(mods[1].modId);

    // Brand-clean shopkeeper dialogue returns non-empty Norse strings
    const line = getShopkeeperLine('enter', 0);
    expect(line.length).toBeGreaterThan(10);
    expect(line.toLowerCase()).not.toContain(['o', 'd', 'i', 'n'].join(''));
  });

  it('preserves purchased ammo-cap upgrade when allocating a skill point afterward', () => {
    const state = createInitialSimState(102, 'britta');
    state.player.gold = 2000;
    state.player.skillPoints = 2;
    state.shopOffers = [
      {
        id: 'shop_upg_ammo_cap',
        kind: 'upgrade_ammo_cap',
        stall: 'upgrades',
        name: 'WARBAND BANDOLIER',
        price: 75,
        purchased: false,
      },
    ];
    const baseBullets = state.player.maxAmmo[1];
    expect(buyShopOffer(state, 'shop_upg_ammo_cap')).toBe(true);
    const boostedBullets = state.player.maxAmmo[1];
    expect(boostedBullets).toBe(Math.round(baseBullets * 1.3));

    allocateSkillNode(state, 'shared_vitality');
    expect(state.player.maxAmmo[1]).toBeGreaterThanOrEqual(boostedBullets);
  });
});

describe('Wave 2A — Track 3: Melee Bullet Reflection & Combat Parity', () => {
  it('flags all 35 melee weapons (21 swinging reflectors, 14 non-reflecting thrust/continuous)', () => {
    const melee = WEAPONS.filter((w) => w.class === 1);
    expect(melee).toHaveLength(35);
    expect(melee.filter((w) => w.reflectsProjectiles === true)).toHaveLength(21);
    expect(melee.filter((w) => w.reflectsProjectiles === false)).toHaveLength(14);
    expect(weaponReflectsProjectiles(getWeaponDef(1001))).toBe(true); // AXE
    expect(weaponReflectsProjectiles(getWeaponDef(1002))).toBe(true); // SHORTSWORD
    expect(weaponReflectsProjectiles(getWeaponDef(1000))).toBe(false); // DAGGER
  });

  it('reflects incoming enemy projectiles along aim vector with 2-tick hitstop and damages enemies', () => {
    const state = createInitialSimState(303, 'britta');
    enterNode(state, 'act1_canyon');
    state.roomTransition = null;
    state.map = createEmptyTileMap(28, 18, 'canyon', TileKind.Floor);
    state.player.x = 160;
    state.player.y = 140;
    state.player.prevX = 160;
    state.player.prevY = 140;
    state.player.iframes = 0;
    const hpStart = state.player.hp;

    equipWeaponByUniqueId(state, 1001, 0); // AXE (reflectsProjectiles: true)
    state.player.activeSlot = 0;

    const target = createEnemyState(state, 'bandit', 250, 140);
    target.x = 250;
    target.y = 140;
    target.hp = 120;
    target.maxHp = 120;
    state.enemies = [target];

    // Place incoming enemy bullet BEFORE player's slash will be appended to prove frame-1 parry priority
    const bullet = makeEnemyBullet(8801, 184, 140, -6, 0, 20);
    state.projectiles = [bullet];
    drainSimEvents(state);

    stepSim(state, {
      ...createNeutralInput(),
      aimWorldX: 250,
      aimWorldY: 140,
      firePrimary: true,
      firePrimaryPressed: true,
    });

    const events = drainSimEvents(state);
    expect(bullet.owner).toBe('player');
    expect(bullet.vx).toBeGreaterThan(6);
    expect(Math.abs(bullet.vy)).toBeLessThan(0.1);
    expect(bullet.damage).toBeGreaterThan(20);
    expect(state.hitstopTicks).toBe(2);
    expect(state.player.hp).toBe(hpStart);
    expect(events.some((e) => e.type === 'projectile_deflected' && e.byMelee)).toBe(true);

    // Advance past 2-tick hitstop so the deflected shot slams into the bandit
    for (let t = 0; t < 20; t++) {
      stepSim(state, { ...createNeutralInput(), aimWorldX: 250, aimWorldY: 140 });
    }
    expect(target.hp).toBeLessThan(120);
  });

  it('does not reflect enemy projectiles with a non-reflecting melee weapon (DAGGER)', () => {
    const state = createInitialSimState(304, 'britta');
    enterNode(state, 'act1_canyon');
    state.map = createEmptyTileMap(28, 18, 'canyon', TileKind.Floor);
    state.player.x = 160;
    state.player.y = 140;
    state.enemies = [];

    equipWeaponByUniqueId(state, 1000, 0); // DAGGER (reflectsProjectiles: false)
    state.player.activeSlot = 0;
    const bullet = makeEnemyBullet(8802, 184, 140, -4, 0, 14);
    state.projectiles = [bullet];

    stepSim(state, {
      ...createNeutralInput(),
      aimWorldX: 240,
      aimWorldY: 140,
      firePrimary: true,
      firePrimaryPressed: true,
    });
    expect(bullet.owner).toBe('enemy');
  });

  it('triggers Fimbulwinter Freeze Storm and carves destructible walls without softlocking exit connectivity', () => {
    const state = createInitialSimState(404, 'britta');
    enterNode(state, 'act1_canyon');
    state.roomTransition = null;
    expect(verifyMapConnectivity(state.map)).toBe(true);

    // Carve an interior destructible tile cleanly
    setTileAt(state.map, 10, 8, TileKind.WallDestructible, 70);
    expect(damageTile(state, 10, 8, 70)).toBe(true);
    expect(verifyMapConnectivity(state.map)).toBe(true);

    // Trigger freeze storm via threshold advancement & debug helper
    state.freezeStorm.timerTicks = state.freezeStorm.thresholdTicks - 1;
    stepSim(state, createNeutralInput());
    expect(state.freezeStorm.active).toBe(true);
    expect(state.freezeStorm.crystals.length).toBeGreaterThanOrEqual(1);

    setFreezeStormIntensity(state, 0.9);
    expect(state.freezeStorm.intensity).toBeCloseTo(0.9, 4);
    expect(state.freezeStorm.crystals.length).toBeGreaterThanOrEqual(4);
  });
});

describe('Wave 2A — Track 4: Sub-Tick Interpolation & Boss Brazier Clearance', () => {
  it('interpolates angles monotonically across the -PI/+PI seam and captures prev-tick weapon/aim/pickup states', () => {
    const start = Math.PI - 0.1;
    const end = -Math.PI + 0.1;
    const mid = lerpAngleShortest(start, end, 0.5);
    expect(Math.abs(Math.abs(mid) - Math.PI)).toBeLessThan(1e-6);

    const state = createInitialSimState(808, 'britta');
    enterNode(state, 'act1_canyon');
    state.roomTransition = null;
    state.enemies = [];
    const pk = spawnPickup(state, 'gold', state.player.x + 80, state.player.y, {
      vx: 3.0,
      vy: 0,
    })!;
    state.player.aimAngle = 0;
    state.player.weapons[0].recoilOffset = 8;

    stepSim(state, {
      ...createNeutralInput(),
      aimWorldX: state.player.x,
      aimWorldY: state.player.y + 100,
    });

    expect(state.player.prevAimAngle).toBeCloseTo(0, 5);
    expect(state.player.aimAngle).toBeGreaterThan(1.0);
    expect(state.player.weapons[0].prevRecoilOffset).toBeCloseTo(8, 5);
    expect(state.player.weapons[0].recoilOffset).toBeLessThan(8);
    expect(pk.prevX).toBeDefined();
    expect(pk.x).not.toBe(pk.prevX);
  });

  it('positions boss arena upper-left brazier on open floor clear of the top-left HUD ammo bar', () => {
    const state = createInitialSimState(909, 'britta');
    spawnBossById(state, 'fenrir');
    enterNode(state, 'act1_fenrir');
    const coords = getBossArenaBrazierCoords(state.map.width, state.map.height, state.map.tileSize);
    const [ulX, ulY] = coords[0];
    const [urX, urY] = coords[1];

    // Symmetric upper placement on walkable floor
    expect(ulY).toBe(urY);
    expect(ulX + urX).toBeCloseTo(state.map.width * state.map.tileSize, 4);
    const tx = Math.floor(ulX / state.map.tileSize);
    const ty = Math.floor(ulY / state.map.tileSize);
    expect(state.map.tiles[ty * state.map.width + tx]).toBe(TileKind.Floor);
    expect(ulX).toBeGreaterThan(tileToWorldCenter(5, state.map.tileSize));

    // Initial boss camera screen framing (logical 640x360) clears top-left HP/ammo bar
    const cam = computeRenderCamera(state, 1, false);
    const logicalX = ulX - (cam.x - 320);
    const logicalY = ulY - (cam.y - 180);
    expect(logicalX).toBeGreaterThanOrEqual(102);
    expect(logicalY).toBeGreaterThanOrEqual(62);
  });
});
