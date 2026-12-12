// ============================================================================
// KRUNKEDFALL — Playtest Swarm Sprint 3A Seed-Locked Regression Suite
// ============================================================================
// Locks every Sprint 3A Outcast ability/power, companion AI, explosive barrel
// spacing, melee wall-occlusion, and straggler hunt pathfinding fix to exact
// deterministic seeds and behavioral invariants.

import { describe, expect, it } from 'vitest';
import { TILE_SIZE, TileKind, type SimState } from '../src/contracts/index.js';
import {
  OVERWORLD_NODES,
  WEAPONS,
  getEnemyDef,
  getWeaponDef,
  weaponReflectsProjectiles,
} from '../src/data/index.js';
import {
  EXPLOSIVE_BARREL_RADIUS,
  allocateSkillNode,
  attachModToWeapon,
  computeEffectiveWeaponStats,
  createEnemyState,
  createInitialSimState,
  createNeutralInput,
  drainSimEvents,
  enterNode,
  equipWeaponByUniqueId,
  generateNodeMap,
  hasLineOfSight,
  hashSimState,
  isExplosiveBarrelTile,
  isMeleeWeaponDef,
  isStragglerHuntActive,
  setTileAt,
  stepSim,
  tileToWorldCenter,
  triggerExplosion,
  worldToTile,
} from '../src/sim/index.js';

function skipPortIn(state: SimState): void {
  for (let i = 0; i < 90 && state.roomTransition; i++) {
    stepSim(state, createNeutralInput());
  }
  drainSimEvents(state);
}

describe('Playtest Swarm Sprint 3A — All 8 Outcasts Ability, Physics & Barrel Regressions', () => {
  it('[Seed 5005] clamps Stellan Ball of Doom & Wrecking Frenzy strictly inside playable bounds', () => {
    const s = createInitialSimState(5005, 'stellan', 'original');
    enterNode(s, 'act1_canyon');
    skipPortIn(s);
    s.enemies = [];

    // Position Stellan directly against the west outer WallBedrock edge
    setTileAt(s.map, 1, 5, TileKind.Floor);
    setTileAt(s.map, 2, 5, TileKind.Floor);
    s.player.x = TILE_SIZE + s.player.radius + 1;
    s.player.y = tileToWorldCenter(5, TILE_SIZE);
    s.player.powerCharge = s.player.powerChargeRequired;

    stepSim(s, { ...createNeutralInput(), powerPressed: true, abilityPressed: true });

    const mapW = s.map.width * TILE_SIZE;
    const mapH = s.map.height * TILE_SIZE;
    expect(s.companions.filter((c) => c.kind === 'doom_ball').length).toBeGreaterThanOrEqual(3);

    for (let t = 0; t < 90; t++) {
      stepSim(s, createNeutralInput());
      for (const c of s.companions) {
        expect(c.x).toBeGreaterThanOrEqual(TILE_SIZE);
        expect(c.x).toBeLessThanOrEqual(mapW - TILE_SIZE);
        expect(c.y).toBeGreaterThanOrEqual(TILE_SIZE);
        expect(c.y).toBeLessThanOrEqual(mapH - TILE_SIZE);
      }
    }
  });

  it('[Seed 5010] applies Tier 1 DPS floor across full burst cycle so Stellan Pop Gun (#1060) hits 48 DPS', () => {
    const popGun = getWeaponDef(1060);
    const stats = computeEffectiveWeaponStats(popGun, [], false, {});
    const burstCycle = Math.max(stats.cooldown, stats.burstCount * stats.burstCooldown);
    const realDps = (stats.damage * stats.projectileAmount * stats.burstCount * 60) / burstCycle;
    expect(realDps).toBeGreaterThanOrEqual(47.5);
    expect(stats.damage).toBeGreaterThan(3.5);
  });

  it('[Seed 5001] preserves Gustaf Shadow Execution stealth on activation cleave & DoTs until direct attack', () => {
    const s = createInitialSimState(5001, 'gustaf', 'original');
    enterNode(s, 'act1_canyon');
    skipPortIn(s);

    const foe = createEnemyState(s, 'bandit', s.player.x + 36, s.player.y);
    foe.x = s.player.x + 36;
    foe.y = s.player.y;
    foe.hp = 500;
    foe.maxHp = 500;
    foe.status.burnTicks = 120;
    foe.status.burnTier = 2;
    s.enemies = [foe];

    s.player.powerCharge = s.player.powerChargeRequired;
    stepSim(s, {
      ...createNeutralInput(),
      aimWorldX: foe.x,
      aimWorldY: foe.y,
      powerPressed: true,
    });

    // Activation cleave deals 4x shadow crit AND preserves Gustaf's spectral cloak
    expect(foe.hp).toBeLessThan(400);
    expect(s.player.powerActiveTicks).toBeGreaterThan(250);
    expect(s.player.isInvisible).toBe(true);

    // Passive burn DoT ticks must NOT strip Gustaf's Shadow Execution stealth
    for (let t = 0; t < 25; t++) {
      stepSim(s, createNeutralInput());
    }
    expect(s.player.isInvisible).toBe(true);

    // Direct player weapon strike consumes stealth with empowered shadow crit
    const hpBeforeStrike = foe.hp;
    stepSim(s, {
      ...createNeutralInput(),
      aimWorldX: foe.x,
      aimWorldY: foe.y,
      firePrimary: true,
      firePrimaryPressed: true,
    });
    for (let t = 0; t < 6; t++) {
      stepSim(s, createNeutralInput());
    }
    expect(foe.hp).toBeLessThan(hpBeforeStrike - 100);
    expect(s.player.isInvisible).toBe(false);
  });

  it('[Seed 5002] phases Gustaf Ghost Walk safely across Lava tiles and explosive blast hazards', () => {
    const s = createInitialSimState(5002, 'gustaf', 'original');
    enterNode(s, 'act1_canyon');
    skipPortIn(s);
    s.enemies = [];

    const tx = worldToTile(s.player.x, TILE_SIZE);
    const ty = worldToTile(s.player.y, TILE_SIZE);
    setTileAt(s.map, tx, ty, TileKind.Lava);
    s.player.iframes = 0;
    const hp0 = s.player.hp;

    stepSim(s, { ...createNeutralInput(), abilityPressed: true });
    expect(s.player.isInvisible).toBe(true);

    // Trigger both lava ticks and a point-blank enemy blast while Ghost Walk is active
    triggerExplosion(s, s.player.x + 8, s.player.y, 48, 30, 'explosive', 'enemy', false);
    for (let t = 0; t < 60; t++) {
      stepSim(s, createNeutralInput());
    }
    expect(s.player.hp).toBe(hp0);
  });

  it('[Seed 5003] fixes Gunilla Dual Wield offhand Blast Shield, stale burst cleanup, dry-primary desync & solo-mirror ammo', () => {
    // 1. Offhand Blast Shield protects against offhand explosive self-damage
    const s1 = createInitialSimState(5003, 'gunilla', 'original');
    enterNode(s1, 'act1_canyon');
    skipPortIn(s1);
    const target = createEnemyState(s1, 'bandit', s1.player.x + 22, s1.player.y);
    target.x = s1.player.x + 22;
    target.y = s1.player.y;
    target.hp = 500;
    s1.enemies = [target];
    expect(attachModToWeapon(s1, 'mod_blast_shield', 1, false)).toBe(true);
    expect(attachModToWeapon(s1, 'mod_fragrune', 1, false)).toBe(true);
    s1.player.iframes = 0;
    const hp0 = s1.player.hp;

    stepSim(s1, { ...createNeutralInput(), abilityPressed: true });
    stepSim(s1, {
      ...createNeutralInput(),
      aimWorldX: target.x,
      aimWorldY: target.y,
      firePrimary: true,
      firePrimaryPressed: true,
    });
    for (let t = 0; t < 6; t++) stepSim(s1, createNeutralInput());
    expect(s1.player.hp).toBe(hp0);

    // 2. Stale offhand burstRemaining is cleared cleanly when Dual Wield ends
    const s2 = createInitialSimState(5015, 'gunilla', 'original');
    enterNode(s2, 'act1_canyon');
    skipPortIn(s2);
    s2.enemies = [];
    expect(attachModToWeapon(s2, 'mod_burst', 1, false)).toBe(true);
    stepSim(s2, { ...createNeutralInput(), abilityPressed: true });
    stepSim(s2, {
      ...createNeutralInput(),
      aimWorldX: s2.player.x + 80,
      aimWorldY: s2.player.y,
      firePrimary: true,
      firePrimaryPressed: true,
    });
    expect(s2.player.weapons[1]?.burstRemaining).toBeGreaterThan(0);

    s2.player.abilityActiveTicks = 1;
    stepSim(s2, createNeutralInput());
    expect(s2.player.abilityActiveTicks).toBe(0);
    expect(s2.player.weapons[1]?.burstRemaining).toBe(0);

    // 3. Dry primary (Gatling cost 2) does NOT emit DRY! BASH while offhand Pistol (cost 1) fires live
    const s3 = createInitialSimState(5016, 'gunilla', 'original');
    enterNode(s3, 'act1_canyon');
    skipPortIn(s3);
    s3.enemies = [];
    equipWeaponByUniqueId(s3, 1045, 0); // GATLING GUN (ammoType 1, cost 2)
    s3.player.ammo[1] = 1;
    stepSim(s3, { ...createNeutralInput(), abilityPressed: true });
    drainSimEvents(s3);
    stepSim(s3, {
      ...createNeutralInput(),
      aimWorldX: s3.player.x + 80,
      aimWorldY: s3.player.y,
      firePrimary: true,
      firePrimaryPressed: true,
    });
    const evs = drainSimEvents(s3);
    expect(evs.some((e) => e.type === 'floating_text' && e.text === 'DRY! BASH')).toBe(false);
    expect(evs.some((e) => e.type === 'weapon_fire' && e.weaponUniqueId === 1015)).toBe(true);

    // 4. Solo-weapon Dual Wield mirror shot pays fair ammo cost (no free duplicate shot exploit)
    const s4 = createInitialSimState(5004, 'gunilla', 'original');
    enterNode(s4, 'act1_canyon');
    skipPortIn(s4);
    s4.enemies = [];
    s4.player.weapons[1] = null;
    const ammoBefore = s4.player.ammo[1];
    stepSim(s4, { ...createNeutralInput(), abilityPressed: true });
    stepSim(s4, {
      ...createNeutralInput(),
      aimWorldX: s4.player.x + 80,
      aimWorldY: s4.player.y,
      firePrimary: true,
      firePrimaryPressed: true,
    });
    expect(s4.projectiles.length).toBe(2);
    expect(ammoBefore - s4.player.ammo[1]).toBe(2);
  });

  it('[Seed 5007] prevents Einar Drillnose from stalling on non-vacuumable chests and gates Turretmouth on LOS', () => {
    const s = createInitialSimState(5007, 'einar', 'original');
    enterNode(s, 'act1_canyon');
    skipPortIn(s);

    // Keep an enemy > 360px away so room-clear magnet sweep stays off AND Drillnose targets pickups
    const cx = Math.floor(s.map.width / 2);
    const cy = Math.floor(s.map.height / 2);
    for (let dy = -5; dy <= 5; dy++) {
      for (let dx = -5; dx <= 5; dx++) setTileAt(s.map, cx + dx, cy + dy, TileKind.Floor);
    }
    setTileAt(s.map, cx + 1, cy - 1, TileKind.WallBedrock);
    setTileAt(s.map, cx + 1, cy, TileKind.WallBedrock);
    setTileAt(s.map, cx + 1, cy + 1, TileKind.WallBedrock);

    s.player.x = tileToWorldCenter(cx - 1, TILE_SIZE);
    s.player.y = tileToWorldCenter(cy, TILE_SIZE);

    setTileAt(s.map, 2, 2, TileKind.Floor);
    const farEnemy = createEnemyState(s, 'bunker', tileToWorldCenter(2, TILE_SIZE), tileToWorldCenter(2, TILE_SIZE));
    farEnemy.x = tileToWorldCenter(2, TILE_SIZE);
    farEnemy.y = tileToWorldCenter(2, TILE_SIZE);
    farEnemy.hp = 500;
    s.enemies = [farEnemy];

    // Place an opened chest first in pickups[] and gold 76px away (outside 56px player magnet)
    s.pickups = [
      { id: 901, kind: 'chest_weapon', x: s.player.x + 24, y: s.player.y, vx: 0, vy: 0, value: 0, opened: true, lifeTicks: 9999 },
      { id: 902, kind: 'gold', x: s.player.x - 44, y: s.player.y + 62, vx: 0, vy: 0, value: 50, lifeTicks: 9999 },
    ];

    s.player.powerCharge = s.player.powerChargeRequired;
    const goldBefore = s.player.gold;
    stepSim(s, { ...createNeutralInput(), powerPressed: true });
    for (let t = 0; t < 90; t++) stepSim(s, createNeutralInput());
    expect(s.player.gold).toBe(goldBefore + 50);

    // Turretmouth does NOT waste shots into solid wall when enemy has no LOS
    const occluded = createEnemyState(s, 'bunker', tileToWorldCenter(cx + 2, TILE_SIZE), tileToWorldCenter(cy, TILE_SIZE));
    occluded.x = tileToWorldCenter(cx + 2, TILE_SIZE);
    occluded.y = tileToWorldCenter(cy, TILE_SIZE);
    occluded.hp = 500;
    s.enemies = [occluded];
    s.companions = [];
    s.projectiles = [];
    stepSim(s, { ...createNeutralInput(), abilityPressed: true });
    drainSimEvents(s);
    let wallShots = 0;
    for (let t = 0; t < 90; t++) {
      stepSim(s, createNeutralInput());
      wallShots += drainSimEvents(s).filter((e) => e.type === 'projectile_hit' && e.isWall).length;
    }
    expect(wallShots).toBe(0);
  });

  it('[Seeds 5008-5009] scales Hilda Overgrowth with Seedling Bark and routes Seedlings around walls via BFS with zero blind wall-shots', () => {
    // 1. Overgrowth lifeTicks scales with hilda_seedling_bark
    const s1 = createInitialSimState(5008, 'hilda', 'original');
    s1.player.skillPoints = 20;
    allocateSkillNode(s1, 'skill_fortitude');
    allocateSkillNode(s1, 'hilda_seedling_fervor');
    allocateSkillNode(s1, 'hilda_seedling_bark');
    allocateSkillNode(s1, 'hilda_seedling_bark');
    enterNode(s1, 'act1_canyon');
    skipPortIn(s1);
    s1.enemies = [];
    s1.player.powerCharge = s1.player.powerChargeRequired;

    stepSim(s1, { ...createNeutralInput(), powerPressed: true });
    const powerSeedling = s1.companions.find((c) => c.kind === 'seedling');
    expect(powerSeedling).toBeDefined();
    expect(powerSeedling!.lifeTicks).toBeGreaterThan(550);

    // 2. Seedling routes around a 3-tile cover pillar via BFS without firing into the wall
    const s2 = createInitialSimState(5009, 'hilda', 'original');
    enterNode(s2, 'act1_canyon');
    skipPortIn(s2);
    s2.enemies = [];
    s2.projectiles = [];

    const cx = Math.floor(s2.map.width / 2);
    const cy = Math.floor(s2.map.height / 2);
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) setTileAt(s2.map, cx + dx, cy + dy, TileKind.Floor);
    }
    setTileAt(s2.map, cx + 1, cy - 1, TileKind.WallDestructible, 500);
    setTileAt(s2.map, cx + 1, cy, TileKind.WallDestructible, 500);
    setTileAt(s2.map, cx + 1, cy + 1, TileKind.WallDestructible, 500);

    s2.player.x = tileToWorldCenter(cx - 1, TILE_SIZE);
    s2.player.y = tileToWorldCenter(cy, TILE_SIZE);
    const bunker = createEnemyState(s2, 'bunker', tileToWorldCenter(cx + 3, TILE_SIZE), tileToWorldCenter(cy, TILE_SIZE));
    bunker.x = tileToWorldCenter(cx + 3, TILE_SIZE);
    bunker.y = tileToWorldCenter(cy, TILE_SIZE);
    bunker.hp = 500;
    s2.enemies = [bunker];

    stepSim(s2, { ...createNeutralInput(), aimWorldX: bunker.x, aimWorldY: bunker.y, abilityPressed: true });
    drainSimEvents(s2);

    let wallHits = 0;
    for (let t = 0; t < 180; t++) {
      stepSim(s2, createNeutralInput());
      wallHits += drainSimEvents(s2).filter((e) => e.type === 'projectile_hit' && e.isWall).length;
    }
    expect(wallHits).toBe(0);
    expect(bunker.hp).toBeLessThan(460);
  });

  it('[Seeds 7000..10781] eliminates 3+ explosive barrel chain clusters and spawn-trap barrels across 120 generated caverns', () => {
    const combatNodes = OVERWORLD_NODES.filter((n) => n.nodeType === 'combat');
    const chainR = EXPLOSIVE_BARREL_RADIUS + TILE_SIZE * 0.5;

    for (let i = 0; i < 120; i++) {
      const node = combatNodes[i % combatNodes.length];
      const seed = 7000 + i * 19;
      const world = generateNodeMap({ rngState: seed }, node);
      const map = world.map;
      const barrels: Array<{ x: number; y: number }> = [];

      for (let ty = 1; ty < map.height - 1; ty++) {
        for (let tx = 1; tx < map.width - 1; tx++) {
          if (isExplosiveBarrelTile(map, tx, ty)) {
            barrels.push({
              x: tileToWorldCenter(tx, map.tileSize),
              y: tileToWorldCenter(ty, map.tileSize),
            });
          }
        }
      }

      // Every combat dungeon keeps at least 1 tactical barrel well outside spawn blast standoff
      expect(barrels.length, `${node.id}#${seed}`).toBeGreaterThanOrEqual(1);
      for (const b of barrels) {
        const spawnDist = Math.hypot(b.x - map.spawnX, b.y - map.spawnY);
        expect(spawnDist, `${node.id}#${seed} barrel too close to spawn`).toBeGreaterThanOrEqual(
          TILE_SIZE * 6.4,
        );
      }

      // Zero clusters of >= 3 barrels (in fact spacing keeps every pair outside chain-detonation reach)
      const visited = new Uint8Array(barrels.length);
      for (let a = 0; a < barrels.length; a++) {
        if (visited[a]) continue;
        let compSize = 0;
        const q = [a];
        visited[a] = 1;
        while (q.length > 0) {
          const cur = q.shift()!;
          compSize += 1;
          for (let b = 0; b < barrels.length; b++) {
            if (!visited[b] && Math.hypot(barrels[cur].x - barrels[b].x, barrels[cur].y - barrels[b].y) <= chainR) {
              visited[b] = 1;
              q.push(b);
            }
          }
        }
        expect(compSize, `${node.id}#${seed} barrel cluster size`).toBeLessThanOrEqual(2);
      }
    }
  });

  it('[Seeds 9001-9005] blocks all 35 melee weapons from cleaving through solid walls while preserving point-blank, corner-peek, and reflection hitboxes', () => {
    const meleeWeapons = WEAPONS.filter((w) => isMeleeWeaponDef(w));
    expect(meleeWeapons.length).toBe(35);

    for (const mw of meleeWeapons) {
      // 1. Solid WallBedrock blocks melee cleave completely
      {
        const s = createInitialSimState(9002, 'britta', 'original');
        enterNode(s, 'act1_canyon');
        skipPortIn(s);
        s.godMode = true;
        s.enemies = [];
        s.projectiles = [];
        const cx = Math.floor(s.map.width / 2);
        const cy = Math.floor(s.map.height / 2);
        for (let dy = -3; dy <= 3; dy++) {
          for (let dx = -3; dx <= 3; dx++) setTileAt(s.map, cx + dx, cy + dy, TileKind.Floor);
        }
        for (let dy = -2; dy <= 2; dy++) setTileAt(s.map, cx + 1, cy + dy, TileKind.WallBedrock);
        s.player.x = tileToWorldCenter(cx, TILE_SIZE);
        s.player.y = tileToWorldCenter(cy, TILE_SIZE);
        equipWeaponByUniqueId(s, mw.uniqueId, 0);
        s.player.activeSlot = 0;

        const enemy = createEnemyState(s, 'bandit', tileToWorldCenter(cx + 2, TILE_SIZE), s.player.y);
        enemy.x = tileToWorldCenter(cx + 2, TILE_SIZE);
        enemy.y = s.player.y;
        enemy.hp = 500;
        s.enemies = [enemy];

        stepSim(s, {
          ...createNeutralInput(),
          aimWorldX: enemy.x,
          aimWorldY: enemy.y,
          firePrimary: true,
          firePrimaryPressed: true,
        });
        for (let t = 0; t < 8; t++) stepSim(s, createNeutralInput());
        expect(enemy.hp, `${mw.name} hit through solid wall`).toBe(500);
      }

      // 2. Point-blank (0px & 12px) and wall-corner peek cleave hit cleanly
      for (const mode of ['point_blank', 'corner_peek'] as const) {
        const s = createInitialSimState(9003, 'britta', 'original');
        enterNode(s, 'act1_canyon');
        skipPortIn(s);
        s.godMode = true;
        s.enemies = [];
        s.projectiles = [];
        const cx = Math.floor(s.map.width / 2);
        const cy = Math.floor(s.map.height / 2);
        for (let dy = -3; dy <= 3; dy++) {
          for (let dx = -3; dx <= 3; dx++) setTileAt(s.map, cx + dx, cy + dy, TileKind.Floor);
        }
        equipWeaponByUniqueId(s, mw.uniqueId, 0);
        s.player.activeSlot = 0;

        let ex: number;
        let ey: number;
        if (mode === 'point_blank') {
          s.player.x = tileToWorldCenter(cx, TILE_SIZE);
          s.player.y = tileToWorldCenter(cy, TILE_SIZE);
          ex = s.player.x + 8;
          ey = s.player.y;
        } else {
          setTileAt(s.map, cx + 1, cy, TileKind.WallDestructible, 500);
          setTileAt(s.map, cx + 1, cy + 1, TileKind.WallDestructible, 500);
          s.player.x = tileToWorldCenter(cx, TILE_SIZE) + 1;
          s.player.y = tileToWorldCenter(cy, TILE_SIZE) - 5;
          ex = tileToWorldCenter(cx + 1, TILE_SIZE);
          ey = tileToWorldCenter(cy - 1, TILE_SIZE) + 4;
        }
        const enemy = createEnemyState(s, 'bandit', ex, ey);
        enemy.x = ex;
        enemy.y = ey;
        enemy.hp = 500;
        s.enemies = [enemy];

        stepSim(s, {
          ...createNeutralInput(),
          aimWorldX: ex,
          aimWorldY: ey,
          firePrimary: true,
          firePrimaryPressed: true,
        });
        for (let t = 0; t < 8; t++) stepSim(s, createNeutralInput());
        expect(enemy.hp, `${mw.name} missed ${mode}`).toBeLessThan(500);
      }

      // 3. Reflecting melee weapons deflect point-blank enemy shots cleanly
      if (weaponReflectsProjectiles(mw)) {
        const s = createInitialSimState(9004, 'britta', 'original');
        enterNode(s, 'act1_canyon');
        skipPortIn(s);
        s.enemies = [];
        s.projectiles = [];
        const cx = Math.floor(s.map.width / 2);
        const cy = Math.floor(s.map.height / 2);
        for (let dy = -3; dy <= 3; dy++) {
          for (let dx = -3; dx <= 3; dx++) setTileAt(s.map, cx + dx, cy + dy, TileKind.Floor);
        }
        const px = tileToWorldCenter(cx, TILE_SIZE);
        const py = tileToWorldCenter(cy, TILE_SIZE);
        s.player.x = px;
        s.player.y = py;
        s.player.iframes = 0;
        const hp0 = s.player.hp;
        equipWeaponByUniqueId(s, mw.uniqueId, 0);
        s.player.activeSlot = 0;
        s.projectiles.push({
          id: s.nextEntityId++,
          owner: 'enemy',
          x: px + 12,
          y: py,
          prevX: px + 12,
          prevY: py,
          vx: -4.5,
          vy: 0,
          radius: 4,
          damage: 12,
          damageType: 0,
          speed: 4.5,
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
          color: '#ff2a85',
          spriteKey: 'proj_enemy',
        });
        stepSim(s, {
          ...createNeutralInput(),
          aimWorldX: px + 60,
          aimWorldY: py,
          firePrimary: true,
          firePrimaryPressed: true,
        });
        const deflected = drainSimEvents(s).some((e) => e.type === 'projectile_deflected');
        expect(deflected, `${mw.name} failed point-blank reflection`).toBe(true);
        expect(s.player.hp).toBe(hp0);
      }
    }
  });

  it('[Seeds 4401, 4560, 4666] routes distant mobile stragglers around carved walls via BFS hunt and preserves deterministic replay hash', () => {
    const cases: Array<[string, number]> = [
      ['act1_canyon', 4401],
      ['act1_saltpan', 4560],
      ['act2_stonyfield', 4666],
    ];

    for (const [nodeId, seed] of cases) {
      const runOnce = () => {
        const s = createInitialSimState(seed, 'britta', 'original');
        s.godMode = true;
        enterNode(s, nodeId);
        s.roomTransition = null;
        s.enemies.sort(
          (a, b) =>
            Math.hypot(b.x - s.player.x, b.y - s.player.y) -
            Math.hypot(a.x - s.player.x, a.y - s.player.y),
        );
        s.enemies = s.enemies.slice(0, Math.min(3, s.enemies.length));
        const mobileIds = s.enemies
          .filter((e) => getEnemyDef(e.defId).speed > 0.05)
          .map((e) => e.id);
        const reached = new Set<number>();
        let huntActive = false;

        for (let t = 0; t < 720; t++) {
          stepSim(s, createNeutralInput());
          drainSimEvents(s);
          if (isStragglerHuntActive(s)) huntActive = true;
          for (const e of s.enemies) {
            if (Math.hypot(e.x - s.player.x, e.y - s.player.y) < 160) {
              reached.add(e.id);
            }
          }
        }
        return { huntActive, mobileIds, reached, hash: hashSimState(s) };
      };

      const a = runOnce();
      const b = runOnce();
      expect(a.huntActive, `${nodeId}#${seed}`).toBe(true);
      expect(a.hash, `${nodeId}#${seed} deterministic replay`).toBe(b.hash);
      for (const id of a.mobileIds) {
        expect(a.reached.has(id), `${nodeId}#${seed} mobile straggler ${id} stayed trapped`).toBe(true);
      }
    }
  });

  it('[Seeds 91293, 91512, 91804, 91877] prevents 1-tile doorway flocking deadlocks and wide r>=9 corner-pinch oscillations during straggler hunt', () => {
    const cases: Array<[string, number]> = [
      ['act2_wildcity', 91293],
      ['act3_lavaland', 91512],
      ['act1_keep', 91804],
      ['act2_mushroomcave', 91877],
    ];

    for (const [nodeId, seed] of cases) {
      const runOnce = () => {
        const s = createInitialSimState(seed, 'britta', 'original');
        s.godMode = true;
        enterNode(s, nodeId);
        s.roomTransition = null;
        s.enemies.sort(
          (a, b) =>
            Math.hypot(b.x - s.player.x, b.y - s.player.y) -
            Math.hypot(a.x - s.player.x, a.y - s.player.y),
        );
        s.enemies = s.enemies.slice(0, Math.min(3, s.enemies.length));
        const mobileIds = s.enemies
          .filter((e) => getEnemyDef(e.defId).speed > 0.05)
          .map((e) => e.id);
        const engaged = new Set<number>();

        for (let t = 0; t < 720; t++) {
          stepSim(s, createNeutralInput());
          drainSimEvents(s);
          for (const e of s.enemies) {
            const d = Math.hypot(e.x - s.player.x, e.y - s.player.y);
            if (d < 160 || (d < 260 && hasLineOfSight(s.map, e.x, e.y, s.player.x, s.player.y))) {
              engaged.add(e.id);
            }
          }
        }
        return { mobileIds, engaged, hash: hashSimState(s) };
      };

      const a = runOnce();
      const b = runOnce();
      expect(a.hash, `${nodeId}#${seed} deterministic replay`).toBe(b.hash);
      for (const id of a.mobileIds) {
        expect(a.engaged.has(id), `${nodeId}#${seed} mobile straggler ${id} deadlocked or snagged`).toBe(true);
      }
    }
  });
});
