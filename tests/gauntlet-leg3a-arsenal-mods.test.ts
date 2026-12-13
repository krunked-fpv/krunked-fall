import { describe, expect, it } from 'vitest';
import { TileKind, type InputFrame, type SimState } from '../src/contracts/index.js';
import { MODS, WEAPONS, getWeaponDef, weaponReflectsProjectiles } from '../src/data/index.js';
import {
  MAX_PROJECTILES,
  applyDamageToEnemy,
  applyDamageToPlayer,
  attachModToWeapon,
  computeEffectiveWeaponStats,
  createEnemyState,
  createEmptyTileMap,
  createInitialSimState,
  createNeutralInput,
  drainSimEvents,
  enterNode,
  equipWeaponByUniqueId,
  hashSimState,
  isMeleeWeaponDef,
  pickRandomModForNode,
  setTileAt,
  stepProjectiles,
  stepSim,
  tileToWorldCenter,
} from '../src/sim/index.js';
import { MAX_WEAPON_HAZARDS } from '../src/sim/combat.js';
import { resolveWeaponArchetype } from '../src/sim/weaponExec.js';

function makeArena(seed: number, nodeId = 'act1_canyon'): SimState {
  const state = createInitialSimState(seed, 'britta');
  enterNode(state, nodeId);
  state.roomTransition = null;
  state.godMode = true;
  state.map = createEmptyTileMap(32, 20, 'canyon', TileKind.Floor);
  state.enemies = [];
  state.projectiles = [];
  state.pickups = [];
  state.companions = [];
  state.weaponHazards = [];
  state.weaponBeams = [];
  state.weaponLightningArcs = [];
  state.weaponWarpFlashes = [];
  state.player.x = tileToWorldCenter(8, state.map.tileSize);
  state.player.y = tileToWorldCenter(10, state.map.tileSize);
  state.player.prevX = state.player.x;
  state.player.prevY = state.player.y;
  state.player.ammo = [0, 999, 999, 999, 999, 999];
  state.player.maxAmmo = [0, 999, 999, 999, 999, 999];
  drainSimEvents(state);
  return state;
}

function makeEnemyAt(state: SimState, x: number, y: number, hp = 500, defId = 'bandit') {
  const e = createEnemyState(state, defId, x, y);
  e.x = x;
  e.y = y;
  e.prevX = x;
  e.prevY = y;
  e.hp = hp;
  e.maxHp = hp;
  e.aiState = 'idle';
  e.attackCooldown = 999;
  return e;
}

function fireInput(aimX: number, aimY: number, held = true, pressed = false): InputFrame {
  return {
    ...createNeutralInput(),
    aimWorldX: aimX,
    aimWorldY: aimY,
    firePrimary: held,
    firePrimaryPressed: pressed,
  };
}

describe('Gauntlet Leg 3A — 221-Weapon Archetypes, 4 Melee Subclasses & Composable Mod Graph', () => {
  it('classifies all 221 weapons (91 projectileObjects) deterministically and preserves exact 21/14 melee reflection split', () => {
    expect(WEAPONS).toHaveLength(221);
    expect(MODS).toHaveLength(76);

    const meleeWeapons = WEAPONS.filter((w) => isMeleeWeaponDef(w));
    expect(meleeWeapons).toHaveLength(35);
    const reflecting = meleeWeapons.filter((w) => weaponReflectsProjectiles(w));
    const nonReflecting = meleeWeapons.filter((w) => !weaponReflectsProjectiles(w));
    expect(reflecting).toHaveLength(21);
    expect(nonReflecting).toHaveLength(14);

    const meleeCounts = new Map<string, number>();
    const rangedCounts = new Map<string, number>();
    for (const w of WEAPONS) {
      const arch = resolveWeaponArchetype(w);
      if (isMeleeWeaponDef(w)) {
        meleeCounts.set(arch, (meleeCounts.get(arch) ?? 0) + 1);
      } else {
        rangedCounts.set(arch, (rangedCounts.get(arch) ?? 0) + 1);
      }
    }

    // All 4 melee subclasses populated
    expect(meleeCounts.get('cleave')).toBeGreaterThanOrEqual(10);
    expect(meleeCounts.get('thrust')).toBeGreaterThanOrEqual(8);
    expect(meleeCounts.get('grind')).toBe(5);
    expect(meleeCounts.get('slam')).toBe(6);

    // Every new ranged archetype populated
    for (const arch of [
      'pierce_rail',
      'beam',
      'charge_bow',
      'chain_lightning',
      'flame_spray',
      'lobbed_grenade',
      'cluster_flak',
      'rocket_accel',
      'floor_mine',
      'bouncer',
      'sawblade',
      'boomerang',
      'shatter',
      'exotic_rat',
      'exotic_entangler',
      'exotic_pulverizer',
    ]) {
      expect(rangedCounts.get(arch) ?? 0, `Archetype ${arch} missing weapons`).toBeGreaterThan(0);
    }
  });

  it('Track 1: Piercing Rails punch through lines of foes & Beams reflect off walls when bounces > 0', () => {
    // 1. RAILGUN (#1182) punches straight through 3 aligned enemies in 1 shot
    const sRail = makeArena(3001);
    equipWeaponByUniqueId(sRail, 1182, 0);
    const r1 = makeEnemyAt(sRail, sRail.player.x + 60, sRail.player.y, 400);
    const r2 = makeEnemyAt(sRail, sRail.player.x + 110, sRail.player.y, 400);
    const r3 = makeEnemyAt(sRail, sRail.player.x + 160, sRail.player.y, 400);
    sRail.enemies = [r1, r2, r3];

    stepSim(sRail, fireInput(r3.x, r3.y, true, true));
    for (let t = 0; t < 12; t++) stepProjectiles(sRail);
    expect(r1.hp).toBeLessThan(400);
    expect(r2.hp).toBeLessThan(400);
    expect(r3.hp).toBeLessThan(400);

    // 2. BEAM RIFLE (#1104) with mod_bounce reflects off a wall to produce >=2 segments & hit targets
    const sBeam = makeArena(3002);
    equipWeaponByUniqueId(sBeam, 1104, 0);
    attachModToWeapon(sBeam, 'mod_bounce', 0, false);
    const wallX = 14;
    for (let ty = 4; ty <= 16; ty++) {
      setTileAt(sBeam.map, wallX, ty, TileKind.WallBedrock, 9999);
    }
    const target = makeEnemyAt(sBeam, sBeam.player.x + 48, sBeam.player.y, 400);
    sBeam.enemies = [target];
    stepSim(sBeam, fireInput(tileToWorldCenter(wallX, 16), sBeam.player.y + 40, true, true));
    expect((sBeam.weaponBeams ?? []).length).toBeGreaterThanOrEqual(1);
    expect(sBeam.weaponBeams![0].segments.length).toBeGreaterThanOrEqual(2);

    // 3. NORTHERN LIGHTS (#1103) emits prismatic beam
    const sAurora = makeArena(3003);
    equipWeaponByUniqueId(sAurora, 1103, 0);
    stepSim(sAurora, fireInput(sAurora.player.x + 120, sAurora.player.y, true, true));
    expect(sAurora.weaponBeams?.some((b) => b.prismatic)).toBe(true);
  });

  it('Track 1: PROTON BOW uses true hold-to-charge & release scaling, distinct from minigun spin-up', () => {
    const sQuick = makeArena(3010);
    equipWeaponByUniqueId(sQuick, 1235, 0); // PROTON BOW
    const qEnemy = makeEnemyAt(sQuick, sQuick.player.x + 90, sQuick.player.y, 1000);
    sQuick.enemies = [qEnemy];

    // Hold for 3 ticks (should NOT fire prematurely while holding!)
    for (let t = 0; t < 3; t++) {
      stepSim(sQuick, fireInput(qEnemy.x, qEnemy.y, true, t === 0));
    }
    expect(sQuick.player.shotsFired).toBe(0);
    expect(sQuick.player.weapons[0].chargeRatio ?? 0).toBeGreaterThan(0);

    // Release -> fires quick shot
    stepSim(sQuick, fireInput(qEnemy.x, qEnemy.y, false, false));
    expect(sQuick.player.shotsFired).toBe(1);
    const quickProj = sQuick.projectiles[0]!;
    const quickDamage = quickProj.damage;
    const quickSpeed = quickProj.speed;
    const quickPierce = quickProj.pierceLeft;

    // Full charge (60 ticks hold, then release)
    const sFull = makeArena(3010);
    equipWeaponByUniqueId(sFull, 1235, 0);
    const fEnemy = makeEnemyAt(sFull, sFull.player.x + 90, sFull.player.y, 1000);
    sFull.enemies = [fEnemy];
    for (let t = 0; t < 62; t++) {
      stepSim(sFull, fireInput(fEnemy.x, fEnemy.y, true, t === 0));
    }
    expect(sFull.player.shotsFired).toBe(0);
    expect(sFull.player.weapons[0].chargeRatio).toBeCloseTo(1, 2);
    stepSim(sFull, fireInput(fEnemy.x, fEnemy.y, false, false));
    expect(sFull.player.shotsFired).toBe(1);
    const fullProj = sFull.projectiles[0]!;
    expect(fullProj.damage).toBeGreaterThan(quickDamage * 2.5);
    expect(fullProj.speed).toBeGreaterThan(quickSpeed * 1.8);
    expect(fullProj.pierceLeft).toBeGreaterThanOrEqual(quickPierce + 3);

    // Minigun (#1042) still fires continuously while trigger is held (distinct from charge-release)
    const sMini = makeArena(3011);
    equipWeaponByUniqueId(sMini, 1042, 0);
    for (let t = 0; t < 30; t++) {
      stepSim(sMini, fireInput(sMini.player.x + 120, sMini.player.y, true, t === 0));
    }
    expect(sMini.player.shotsFired).toBeGreaterThan(4);
    expect(sMini.player.weapons[0].windup).toBeGreaterThan(0.8);
  });

  it('Track 1: Galvanizer/Storm Hammer/Tesla chain-lightning arcs & Flamethrower/Acid Blaster cones + puddles', () => {
    // 1. GALVANIZER (#1218, retail projectileSpeed=0) zaps & chains across 3 foes
    const sGalv = makeArena(3020);
    equipWeaponByUniqueId(sGalv, 1218, 0);
    const g1 = makeEnemyAt(sGalv, sGalv.player.x + 75, sGalv.player.y, 300);
    const g2 = makeEnemyAt(sGalv, g1.x + 42, g1.y + 38, 300);
    const g3 = makeEnemyAt(sGalv, g2.x + 36, g2.y - 30, 300);
    sGalv.enemies = [g1, g2, g3];

    stepSim(sGalv, fireInput(g1.x, g1.y, true, true));
    expect(g1.hp).toBeLessThan(300);
    expect(g2.hp).toBeLessThan(300);
    expect(g3.hp).toBeLessThan(300);
    expect((sGalv.weaponLightningArcs ?? []).length).toBeGreaterThanOrEqual(3);

    // 2. FLAMETHROWER (#1090) & ACID BLASTER (#1135) grow plume cones & leave bounded puddles
    const sFlame = makeArena(3021);
    equipWeaponByUniqueId(sFlame, 1090, 0);
    const fTarget = makeEnemyAt(sFlame, sFlame.player.x + 65, sFlame.player.y, 600);
    sFlame.enemies = [fTarget];
    stepSim(sFlame, fireInput(fTarget.x, fTarget.y, true, true));
    const initPlume = sFlame.projectiles.find((p) => p.projKind === 'flame_plume')!;
    expect(initPlume).toBeDefined();
    expect(initPlume.explosiveTier).toBe(0);
    const r0 = initPlume.radius;
    for (let t = 0; t < 26; t++) {
      stepSim(sFlame, fireInput(fTarget.x, fTarget.y, true, false));
    }
    expect(sFlame.projectiles.some((p) => p.projKind === 'flame_plume' && p.radius > r0 + 1)).toBe(true);
    expect((sFlame.weaponHazards ?? []).some((h) => h.kind === 'fire')).toBe(true);
    expect((sFlame.weaponHazards ?? []).length).toBeLessThanOrEqual(MAX_WEAPON_HAZARDS);
    expect(sFlame.projectiles.length).toBeLessThanOrEqual(MAX_PROJECTILES);

    const sAcid = makeArena(3022);
    equipWeaponByUniqueId(sAcid, 1135, 0);
    const aTarget = makeEnemyAt(sAcid, sAcid.player.x + 65, sAcid.player.y, 600);
    sAcid.enemies = [aTarget];
    stepSim(sAcid, fireInput(aTarget.x, aTarget.y, true, true));
    for (let t = 0; t < 24; t++) stepProjectiles(sAcid);
    expect((sAcid.weaponHazards ?? []).some((h) => h.kind === 'acid')).toBe(true);
  });

  it('Track 1: Lobbed Grenades arc over CoverCrates, Cluster/Flak split, Rockets accelerate & Mines deploy/skitter/tripwire', () => {
    // 1. GRENADE LAUNCHER (#1086) arcs over a CoverCrate barrier
    const sLob = makeArena(3030);
    equipWeaponByUniqueId(sLob, 1086, 0);
    const crateTx = 11;
    setTileAt(sLob.map, crateTx, 10, TileKind.CoverCrate, 500);
    const behindCrateX = tileToWorldCenter(14, 16);
    stepSim(sLob, fireInput(behindCrateX, sLob.player.y, true, true));
    const lob = sLob.projectiles.find((p) => p.projKind === 'lobbed')!;
    expect(lob).toBeDefined();
    expect(lob.z ?? 0).toBeGreaterThan(5);
    let clearedCrate = false;
    for (let t = 0; t < 25; t++) {
      stepProjectiles(sLob);
      if (sLob.projectiles.some((p) => p.x > tileToWorldCenter(crateTx + 1, 16))) {
        clearedCrate = true;
        break;
      }
    }
    expect(clearedCrate).toBe(true);

    // 2. CLUSTER LAUNCHER (#1079) & FLAK CANNON (#1074) spawn submunitions on hit
    for (const uid of [1079, 1074]) {
      const sSplit = makeArena(3031 + uid);
      equipWeaponByUniqueId(sSplit, uid, 0);
      const foe = makeEnemyAt(sSplit, sSplit.player.x + 64, sSplit.player.y, 800);
      sSplit.enemies = [foe];
      stepSim(sSplit, fireInput(foe.x, foe.y, true, true));
      let sawSub = false;
      for (let t = 0; t < 20; t++) {
        stepProjectiles(sSplit);
        if (sSplit.projectiles.some((p) => p.isSubmunition)) {
          sawSub = true;
          break;
        }
      }
      expect(sawSub, `Weapon #${uid} failed to spawn split submunitions`).toBe(true);
    }

    // 3. ROCKET LAUNCHER (#1075) accelerates during flight
    const sRkt = makeArena(3035);
    equipWeaponByUniqueId(sRkt, 1075, 0);
    stepSim(sRkt, fireInput(sRkt.player.x + 200, sRkt.player.y, true, true));
    const rkt = sRkt.projectiles.find((p) => p.projKind === 'rocket')!;
    const spd0 = rkt.speed;
    for (let t = 0; t < 10; t++) stepProjectiles(sRkt);
    expect(rkt.speed).toBeGreaterThan(spd0 * 1.3);

    // 4. SPIDER MINE (#1162) arms, skitters toward distant foe, and detonates
    const sSpider = makeArena(3036);
    equipWeaponByUniqueId(sSpider, 1162, 0);
    const sFoe = makeEnemyAt(sSpider, sSpider.player.x + 115, sSpider.player.y, 400);
    sSpider.enemies = [sFoe];
    stepSim(sSpider, fireInput(sFoe.x, sFoe.y, true, true));
    const mine = sSpider.projectiles.find((p) => p.projKind === 'mine' && p.mineSubKind === 'spider')!;
    expect(mine).toBeDefined();
    expect(mine.mineArmTicks).toBeGreaterThan(0);
    for (let t = 0; t < 90; t++) stepProjectiles(sSpider);
    expect(sFoe.hp).toBeLessThan(400);

    // 5. LASER MINE (#1248) arms and projects tripwire that detonates into 4 laser beams
    const sLaserMine = makeArena(3037);
    equipWeaponByUniqueId(sLaserMine, 1248, 0);
    const lFoe = makeEnemyAt(sLaserMine, sLaserMine.player.x + 58, sLaserMine.player.y, 400);
    sLaserMine.enemies = [lFoe];
    stepSim(sLaserMine, fireInput(lFoe.x, lFoe.y, true, true));
    for (let t = 0; t < 110; t++) stepProjectiles(sLaserMine);
    expect(lFoe.hp).toBeLessThan(400);
  });

  it('Track 1: Bouncers, Spinning Saws, Returning Boomerangs, Shatterers & Rat/Entangler/Pulverizer exotics', () => {
    // 1. All 4 BOUNCER guns (obj 638) have >= 3 innate bounces
    for (const uid of [1039, 1040, 1041, 1241]) {
      const st = computeEffectiveWeaponStats(getWeaponDef(uid), [], false, {});
      expect(st.extraBounces, `Bouncer #${uid} missing innate bounces`).toBeGreaterThanOrEqual(3);
    }

    // 2. BUZZER (#1124) sawblade multi-hits same high-HP target
    const sSaw = makeArena(3040);
    equipWeaponByUniqueId(sSaw, 1124, 0);
    setTileAt(sSaw.map, 12, 10, TileKind.WallBedrock, 9999);
    const sawFoe = makeEnemyAt(sSaw, tileToWorldCenter(10, 16), sSaw.player.y, 800);
    sSaw.enemies = [sawFoe];
    stepSim(sSaw, fireInput(sawFoe.x, sawFoe.y, true, true));
    let sawHits = 0;
    for (let t = 0; t < 45; t++) {
      stepProjectiles(sSaw);
      sawHits += drainSimEvents(sSaw).filter((e) => e.type === 'enemy_hit').length;
    }
    expect(sawHits).toBeGreaterThanOrEqual(2);

    // 3. THROWING AXE (#1239) flies out, flips into return, pierces enemy on BOTH outbound & return
    const sBoom = makeArena(3041);
    equipWeaponByUniqueId(sBoom, 1239, 0);
    const bFoe = makeEnemyAt(sBoom, sBoom.player.x + 85, sBoom.player.y, 800);
    sBoom.enemies = [bFoe];
    stepSim(sBoom, fireInput(bFoe.x, bFoe.y, true, true));
    let sawReturn = false;
    let boomHits = 0;
    for (let t = 0; t < 75; t++) {
      stepProjectiles(sBoom);
      if (sBoom.projectiles.some((p) => p.boomerangReturning)) sawReturn = true;
      boomHits += drainSimEvents(sBoom).filter((e) => e.type === 'enemy_hit').length;
    }
    expect(sawReturn).toBe(true);
    expect(boomHits).toBeGreaterThanOrEqual(2);

    // 4. SPLINTER GUN (#1156) shatters into needle shards on impact
    const sSplint = makeArena(3042);
    equipWeaponByUniqueId(sSplint, 1156, 0);
    const spFoe = makeEnemyAt(sSplint, sSplint.player.x + 60, sSplint.player.y, 500);
    sSplint.enemies = [spFoe];
    stepSim(sSplint, fireInput(spFoe.x, spFoe.y, true, true));
    let sawNeedles = false;
    for (let t = 0; t < 15; t++) {
      stepProjectiles(sSplint);
      if (sSplint.projectiles.filter((p) => p.isSubmunition).length >= 4) {
        sawNeedles = true;
        break;
      }
    }
    expect(sawNeedles).toBe(true);

    // 5. RAT (#1136) seeks off-axis target & bites
    const sRat = makeArena(3043);
    equipWeaponByUniqueId(sRat, 1136, 0);
    const ratTarget = makeEnemyAt(sRat, sRat.player.x + 75, sRat.player.y + 48, 400);
    sRat.enemies = [ratTarget];
    stepSim(sRat, fireInput(sRat.player.x + 120, sRat.player.y, true, true));
    for (let t = 0; t < 45; t++) stepProjectiles(sRat);
    expect(ratTarget.hp).toBeLessThan(400);

    // 6. ENTANGLER (#1227) snares enemy with snareTicks & slows movement
    const sEnt = makeArena(3044);
    equipWeaponByUniqueId(sEnt, 1227, 0);
    const eFoe = makeEnemyAt(sEnt, sEnt.player.x + 56, sEnt.player.y, 500);
    sEnt.enemies = [eFoe];
    stepSim(sEnt, fireInput(eFoe.x, eFoe.y, true, true));
    for (let t = 0; t < 15; t++) stepProjectiles(sEnt);
    expect(eFoe.status.snareTicks ?? 0).toBeGreaterThan(60);

    // 7. PULVERIZER (#1085) blasts expanding shockwave cone with heavy knockback
    const sPulv = makeArena(3045);
    equipWeaponByUniqueId(sPulv, 1085, 0);
    const pFoe = makeEnemyAt(sPulv, sPulv.player.x + 48, sPulv.player.y, 500);
    sPulv.enemies = [pFoe];
    stepSim(sPulv, fireInput(pFoe.x, pFoe.y, true, true));
    const shock = sPulv.projectiles.find((p) => p.projKind === 'pulverizer')!;
    expect(shock).toBeDefined();
    const initR = shock.radius;
    for (let t = 0; t < 8; t++) stepProjectiles(sPulv);
    expect(shock.radius).toBeGreaterThan(initR + 8);
    expect(pFoe.hp).toBeLessThan(500);
    expect(pFoe.vx).toBeGreaterThan(2.5);
  });

  it('Track 2: Executes all 4 distinct Melee Subclasses (Multi-Hit Scythe, Thrust Spear, Grind Chainsaw, Slam Warhammer)', () => {
    // 1. Multi-Hit Cleave: SCYTHE (#1205, projectileAmount=4) lands 4 distinct staggered hits per swing!
    const sScythe = makeArena(3050);
    equipWeaponByUniqueId(sScythe, 1205, 0);
    const scFoe = makeEnemyAt(sScythe, sScythe.player.x + 28, sScythe.player.y, 2000);
    sScythe.enemies = [scFoe];
    stepSim(sScythe, fireInput(scFoe.x, scFoe.y, true, true));
    let scytheHits = drainSimEvents(sScythe).filter((e) => e.type === 'enemy_hit').length;
    for (let t = 0; t < 20; t++) {
      stepSim(sScythe, fireInput(scFoe.x, scFoe.y, false, false));
      scytheHits += drainSimEvents(sScythe).filter((e) => e.type === 'enemy_hit').length;
    }
    expect(scytheHits).toBe(4);

    // 2. Narrow Thrust / Lunge: SPEAR (#1165) thrusts forward with player lunge & narrow arc
    const sSpear = makeArena(3051);
    equipWeaponByUniqueId(sSpear, 1165, 0);
    const startX = sSpear.player.x;
    stepSim(sSpear, fireInput(sSpear.player.x + 120, sSpear.player.y, true, true));
    const thrustProj = sSpear.projectiles.find((p) => p.isMelee && p.meleeStyle === 'thrust')!;
    expect(thrustProj).toBeDefined();
    expect(thrustProj.meleeArc).toBeLessThan(0.9);
    expect(sSpear.player.vx).toBeGreaterThan(1.0);
    stepSim(sSpear, fireInput(sSpear.player.x + 120, sSpear.player.y, false, false));
    expect(sSpear.player.x).toBeGreaterThan(startX);

    // 3. Continuous Hold-to-Grind: CHAINSAW (#1010) & CHAIN AXE (#1243) deliver rapid continuous grind ticks
    for (const uid of [1010, 1243]) {
      const sGrind = makeArena(3052 + uid);
      equipWeaponByUniqueId(sGrind, uid, 0);
      const grFoe = makeEnemyAt(sGrind, sGrind.player.x + 24, sGrind.player.y, 3000);
      sGrind.enemies = [grFoe];
      let grindHits = 0;
      for (let t = 0; t < 40; t++) {
        stepSim(sGrind, fireInput(grFoe.x, grFoe.y, true, t === 0));
        grindHits += drainSimEvents(sGrind).filter((e) => e.type === 'enemy_hit').length;
      }
      expect(grindHits, `Grind weapon #${uid} failed rapid continuous grind`).toBeGreaterThanOrEqual(5);
    }

    // 4. Charge-Slam Shockwave: WARHAMMER (#1229) & METEOR (#1252) charge on hold and slam on release
    const sSlam = makeArena(3055);
    equipWeaponByUniqueId(sSlam, 1252, 0); // METEOR
    const slamFoe = makeEnemyAt(sSlam, sSlam.player.x + 42, sSlam.player.y, 1000);
    sSlam.enemies = [slamFoe];
    for (let t = 0; t < 38; t++) {
      stepSim(sSlam, fireInput(slamFoe.x, slamFoe.y, true, t === 0));
    }
    expect(sSlam.player.weapons[0].chargeRatio).toBeGreaterThan(0.9);
    stepSim(sSlam, fireInput(slamFoe.x, slamFoe.y, false, false));
    const slamEvs = drainSimEvents(sSlam);
    expect(slamEvs.some((e) => e.type === 'melee_slash' && e.style === 'slam')).toBe(true);
    expect((sSlam.weaponHazards ?? []).some((h) => h.kind === 'fire')).toBe(true);
    expect(slamFoe.hp).toBeLessThan(1000);
  });

  it('Track 3: Fixes all 4 mod bugs (mod_scope laser, melee chainJump cleave, mod_bigmag on ammoCost=1, mod_teleporter target hit)', () => {
    // Bug 1: mod_scope sets computed effectiveStats.laserSight === true even when base weapon has laserSight === false
    const pistolDef = getWeaponDef(1015);
    expect(pistolDef.laserSight).toBe(false);
    expect(computeEffectiveWeaponStats(pistolDef, ['mod_scope'], false, {}).laserSight).toBe(true);

    // Bug 2: chainJump NEVER aborts multi-enemy melee cleaves AND still arcs to nearby foes!
    const sChain = makeArena(3060);
    equipWeaponByUniqueId(sChain, 1002, 0); // SHORTSWORD
    attachModToWeapon(sChain, 'rune_lightning', 0, false);
    const m1 = makeEnemyAt(sChain, sChain.player.x + 24, sChain.player.y - 8, 500);
    const m2 = makeEnemyAt(sChain, sChain.player.x + 24, sChain.player.y + 8, 500);
    const m3 = makeEnemyAt(sChain, sChain.player.x + 30, sChain.player.y, 500);
    const mFar = makeEnemyAt(sChain, sChain.player.x + 95, sChain.player.y, 500); // outside melee arc, inside chain range!
    sChain.enemies = [m1, m2, m3, mFar];
    stepSim(sChain, fireInput(sChain.player.x + 40, sChain.player.y, true, true));
    let sawLightningArc = (sChain.weaponLightningArcs ?? []).length > 0;
    for (let t = 0; t < 8; t++) {
      stepProjectiles(sChain);
      if ((sChain.weaponLightningArcs ?? []).length > 0) sawLightningArc = true;
    }
    expect(m1.hp).toBeLessThan(500);
    expect(m2.hp).toBeLessThan(500);
    expect(m3.hp).toBeLessThan(500);
    expect(mFar.hp).toBeLessThan(500);
    expect(sawLightningArc).toBe(true);

    // Bug 3: mod_bigmag benefits all ammoCost === 1 guns via deterministic fractional ammoSaveChance
    const bigMagStats = computeEffectiveWeaponStats(pistolDef, ['mod_bigmag'], false, {});
    expect(bigMagStats.ammoCost).toBe(1);
    expect(bigMagStats.ammoSaveChance).toBeGreaterThan(0.35); // 1 - (1-0.18)*0.75 = 0.385
    const sMag = makeArena(3061);
    equipWeaponByUniqueId(sMag, 1015, 0);
    attachModToWeapon(sMag, 'mod_bigmag', 0, false);
    sMag.player.ammo[1] = 300;
    for (let t = 0; t < 1600; t++) {
      stepSim(sMag, fireInput(sMag.player.x + 100, sMag.player.y, true, false));
    }
    const spent = 300 - sMag.player.ammo[1];
    expect(sMag.player.shotsFired).toBeGreaterThan(80);
    expect(spent).toBeLessThan(sMag.player.shotsFired * 0.72);

    // Bug 4: mod_teleporter converges on & hits an enemy standing at the crosshair (zero overshoot!)
    const sTele = makeArena(3062);
    equipWeaponByUniqueId(sTele, 1015, 0);
    attachModToWeapon(sTele, 'mod_teleporter', 0, false);
    const teleTarget = makeEnemyAt(sTele, sTele.player.x + 150, sTele.player.y, 400);
    sTele.enemies = [teleTarget];
    stepSim(sTele, fireInput(teleTarget.x, teleTarget.y, true, true));
    for (let t = 0; t < 8; t++) stepProjectiles(sTele);
    expect(teleTarget.hp).toBeLessThan(400);
    expect((sTele.weaponWarpFlashes ?? []).length).toBeGreaterThanOrEqual(1);
  });

  it('Track 3: Zero melee no-ops, zero melee net-negative traps, additive multi-socket stacking & signature transformers', () => {
    // 1. Every single one of the 76 mods produces a measurable stat delta on a melee weapon (1002 SHORTSWORD)
    const swordDef = getWeaponDef(1002);
    const baseSword = computeEffectiveWeaponStats(swordDef, [], false, {});
    for (const mod of MODS) {
      const modded = computeEffectiveWeaponStats(swordDef, [mod.id], false, {});
      expect(
        JSON.stringify(modded),
        `Mod ${mod.id} (${mod.name}) is a no-op on melee`,
      ).not.toBe(JSON.stringify(baseSword));
    }

    // 2. Zero melee net-negative traps on all 6 multishot/barrage mods!
    const measureMeleeDamage = (mods: string[]): number => {
      const st = makeArena(3070);
      equipWeaponByUniqueId(st, 1002, 0);
      for (const m of mods) attachModToWeapon(st, m, 0, false);
      const dummy = makeEnemyAt(st, st.player.x + 26, st.player.y, 10000, 'training_dummy');
      st.enemies = [dummy];
      for (let t = 0; t < 240; t++) {
        // Keep dummy stationed in melee test pocket to measure pure sustained melee DPS cleanly
        dummy.x = st.player.x + 26;
        dummy.y = st.player.y;
        dummy.vx = 0;
        dummy.vy = 0;
        stepSim(st, fireInput(dummy.x, dummy.y, true, false));
      }
      return 10000 - dummy.hp;
    };
    const baseDmg = measureMeleeDamage([]);
    for (const modId of ['mod_doubler', 'mod_tripler', 'mod_barrage', 'rune_quad', 'rune_octuple', 'rune_barrage', 'rune_flak']) {
      const modDmg = measureMeleeDamage([modId]);
      expect(modDmg, `Melee mod ${modId} was net-negative (${modDmg} vs base ${baseDmg})`).toBeGreaterThan(baseDmg * 1.1);
    }

    // 3. Additive multi-socket stacking: 3 gun drones, stacked chain jumps, stacked magnet pull
    const sStack = makeArena(3071);
    equipWeaponByUniqueId(sStack, 1015, 0);
    attachModToWeapon(sStack, 'mod_gun_drone', 0, false);
    attachModToWeapon(sStack, 'rune_soul', 0, false);
    attachModToWeapon(sStack, 'mod_sentient_ai', 0, false);
    stepSim(sStack, createNeutralInput());
    expect(sStack.companions.filter((c) => c.kind === 'gun_drone')).toHaveLength(3);

    const chainStacked = computeEffectiveWeaponStats(getWeaponDef(1015), ['rune_lightning', 'rune_hunter', 'mod_hunter_chip'], false, {});
    expect(chainStacked.chainJumpCount).toBe(3);

    const magnetStacked = computeEffectiveWeaponStats(getWeaponDef(1015), ['rune_magnet', 'mod_magnet_core'], false, {});
    expect(magnetStacked.magnetPullCount).toBe(2);

    // 4. Signature transformers: on-kill elemental nova, orbiting satellites, split-on-hit, crit-arc, boomerang, cursed glass
    // On-kill fire nova damages adjacent foe + spawns fire puddle
    const sNova = makeArena(3072);
    equipWeaponByUniqueId(sNova, 1015, 0);
    attachModToWeapon(sNova, 'mod_firerune', 0, false);
    const victim = makeEnemyAt(sNova, sNova.player.x + 50, sNova.player.y, 10);
    const neighbor = makeEnemyAt(sNova, victim.x + 28, victim.y, 400);
    sNova.enemies = [victim, neighbor];
    stepSim(sNova, fireInput(victim.x, victim.y, true, true));
    for (let t = 0; t < 12; t++) stepProjectiles(sNova);
    expect(neighbor.hp).toBeLessThan(400);
    expect((sNova.weaponHazards ?? []).some((h) => h.kind === 'fire')).toBe(true);

    // Orbiting shot satellites (rune_wind spawns 2 orbiters)
    const sOrbit = makeArena(3073);
    equipWeaponByUniqueId(sOrbit, 1015, 0);
    attachModToWeapon(sOrbit, 'rune_wind', 0, false);
    stepSim(sOrbit, fireInput(sOrbit.player.x + 100, sOrbit.player.y, true, true));
    expect(sOrbit.projectiles.filter((p) => p.projKind === 'orbit')).toHaveLength(2);

    // Boomerang return curve mod (mod_bounce_accel turns pistol shot into boomerang)
    const sCurve = makeArena(3074);
    equipWeaponByUniqueId(sCurve, 1015, 0);
    attachModToWeapon(sCurve, 'mod_bounce_accel', 0, false);
    stepSim(sCurve, fireInput(sCurve.player.x + 100, sCurve.player.y, true, true));
    expect(sCurve.projectiles.some((p) => p.projKind === 'boomerang')).toBe(true);

    // Crit-lightning arc (mod_hyperfunnel chains on crit)
    const sCrit = makeArena(3075);
    const c1 = makeEnemyAt(sCrit, sCrit.player.x + 60, sCrit.player.y, 500);
    const c2 = makeEnemyAt(sCrit, c1.x + 48, c1.y, 500);
    sCrit.enemies = [c1, c2];
    applyDamageToEnemy(sCrit, c1, 40, { forceCrit: true, critChainCount: 2, fromProjectile: true });
    expect(c2.hp).toBeLessThan(500);
    expect((sCrit.weaponLightningArcs ?? []).length).toBeGreaterThanOrEqual(1);

    // Cursed glass-cannon mod (mod_overloader) amplifies incoming player damage taken!
    const sClean = makeArena(3076);
    sClean.godMode = false;
    sClean.player.iframes = 0;
    equipWeaponByUniqueId(sClean, 1015, 0);
    const hp0 = sClean.player.hp;
    applyDamageToPlayer(sClean, 20, sClean.player.x + 10, sClean.player.y);
    const normalTaken = hp0 - sClean.player.hp;

    const sCursed = makeArena(3076);
    sCursed.godMode = false;
    sCursed.player.iframes = 0;
    equipWeaponByUniqueId(sCursed, 1015, 0);
    attachModToWeapon(sCursed, 'mod_overloader', 0, false);
    const hpC0 = sCursed.player.hp;
    applyDamageToPlayer(sCursed, 20, sCursed.player.x + 10, sCursed.player.y);
    const cursedTaken = hpC0 - sCursed.player.hp;
    expect(cursedTaken).toBeGreaterThan(normalTaken);
  });

  it('Track 3: Weights loose mod tier drops strictly upward across Act 1 -> Act 2 -> Act 3 -> Loop 1 and maintains twin-replay determinism', () => {
    const sampleTier3Rate = (nodeId: string, loopCount: number): number => {
      const s = makeArena(3080, nodeId);
      s.loopCount = loopCount;
      let t3 = 0;
      const samples = 500;
      for (let i = 0; i < samples; i++) {
        const id = pickRandomModForNode(s);
        const mod = MODS.find((m) => m.id === id)!;
        if (mod.tier === 3) t3 += 1;
      }
      return t3 / samples;
    };

    const rAct1 = sampleTier3Rate('act1_canyon', 0);
    const rAct2 = sampleTier3Rate('act2_forest', 0);
    const rAct3 = sampleTier3Rate('act3_ashwastes', 0);
    const rLoop1 = sampleTier3Rate('act1_canyon', 1);
    expect(rAct2).toBeGreaterThan(rAct1 + 0.08);
    expect(rAct3).toBeGreaterThan(rAct2 + 0.12);
    expect(rLoop1).toBeGreaterThan(rAct3 + 0.08);

    // Twin-replay determinism across new archetypes, hazards, beams, lightning arcs & mods
    const runReplay = (seed: number): string => {
      const s = makeArena(seed);
      equipWeaponByUniqueId(s, 1090, 0); // FLAMETHROWER
      attachModToWeapon(s, 'mod_firerune', 0, false);
      attachModToWeapon(s, 'rune_wind', 0, false);
      s.enemies = [
        makeEnemyAt(s, s.player.x + 55, s.player.y, 400),
        makeEnemyAt(s, s.player.x + 85, s.player.y + 14, 400),
      ];
      for (let t = 0; t < 40; t++) {
        stepSim(s, fireInput(s.player.x + 80, s.player.y, true, t === 0));
      }
      equipWeaponByUniqueId(s, 1218, 0); // GALVANIZER
      for (let t = 0; t < 20; t++) {
        stepSim(s, fireInput(s.player.x + 80, s.player.y, true, t === 0));
      }
      equipWeaponByUniqueId(s, 1104, 0); // BEAM RIFLE
      attachModToWeapon(s, 'mod_bounce', 0, false);
      for (let t = 0; t < 20; t++) {
        stepSim(s, fireInput(s.player.x + 80, s.player.y, true, t === 0));
      }
      return hashSimState(s);
    };

    expect(runReplay(991234)).toBe(runReplay(991234));
  });

  it('Audit regressions: hashes hazard damage/interval/room, never skips projectiles at 210 cap, gates Gunilla & stowed charge bows, halts grind on release, and prevents melee Flak self-damage', () => {
    // 1. Replay hash differentiates hazard damage, tickInterval, and roomNodeId
    const makeHazardState = (damage: number, tickInterval: number, roomNodeId: string): SimState => {
      const s = makeArena(3090);
      s.weaponHazards = [
        {
          id: 9001,
          kind: 'fire',
          x: s.player.x + 40,
          y: s.player.y,
          radius: 22,
          damage,
          lifeTicks: 60,
          maxLifeTicks: 120,
          tickInterval,
          color: '#ff6d00',
          roomNodeId,
        },
      ];
      return s;
    };
    const hBase = hashSimState(makeHazardState(10, 14, 'act1_canyon'));
    expect(hashSimState(makeHazardState(26, 14, 'act1_canyon'))).not.toBe(hBase);
    expect(hashSimState(makeHazardState(10, 7, 'act1_canyon'))).not.toBe(hBase);
    expect(hashSimState(makeHazardState(10, 14, 'act2_forest'))).not.toBe(hBase);

    // 2. Cluster split at the 210-player-projectile cap never skips surviving projectiles
    const sCap = makeArena(3091);
    const capTarget = makeEnemyAt(sCap, sCap.player.x + 80, sCap.player.y, 1000);
    sCap.enemies = [capTarget];
    const makePlayerBullet = (id: number, x: number, y: number, vx: number, projKind: 'bullet' | 'cluster' = 'bullet') => ({
      id,
      owner: 'player' as const,
      weaponUniqueId: projKind === 'cluster' ? 1079 : 1015,
      x,
      y,
      prevX: x,
      prevY: y,
      vx,
      vy: 0,
      radius: 4,
      damage: 14,
      damageType: (projKind === 'cluster' ? 1 : 0) as 0 | 1,
      speed: Math.abs(vx),
      lifeTicks: 40,
      maxLifeTicks: 40,
      scale: 1,
      bouncesLeft: 0,
      pierceLeft: 0,
      heatseekingRate: 0,
      isMelee: false,
      projKind,
      burnTier: 0,
      freezeTier: 0,
      acidTier: 0,
      explosiveTier: projKind === 'cluster' ? 1 : 0,
      radioactiveTier: 0,
      lightningTier: 0,
      lifestealChance: 0,
      chainJump: false,
      chainJumpCount: 0,
      ethereal: false,
      teleportOwner: false,
      goldDropBonus: false,
      ragnarokNova: false,
      selfDamageImmune: true,
      color: '#ffbe0b',
      spriteKey: 'proj_bullet',
    });
    // Populate 210 live player projectiles with a cluster rocket at index 10 and probe bullet at index 11
    for (let i = 0; i < 210; i++) {
      if (i === 10) {
        sCap.projectiles.push(makePlayerBullet(5000 + i, capTarget.x - 6, capTarget.y, 10, 'cluster'));
      } else {
        sCap.projectiles.push(makePlayerBullet(5000 + i, sCap.player.x - 40, sCap.player.y - 40, 5, 'bullet'));
      }
    }
    const probe = sCap.projectiles[11]!;
    const probeX0 = probe.x;
    const probeLife0 = probe.lifeTicks;
    stepProjectiles(sCap);
    expect(sCap.projectiles.some((pr) => pr.isSubmunition)).toBe(true);
    expect(probe.x).toBeGreaterThan(probeX0);
    expect(probe.lifeTicks).toBe(probeLife0 - 1);
    expect(sCap.projectiles.length).toBeLessThanOrEqual(MAX_PROJECTILES);

    // 3a. Gunilla offhand respects charge-release gate (secondary Proton Bow does NOT fire on press)
    const sGunOff = createInitialSimState(3092, 'gunilla');
    enterNode(sGunOff, 'act1_canyon');
    sGunOff.roomTransition = null;
    sGunOff.godMode = true;
    sGunOff.map = createEmptyTileMap(32, 20, 'canyon', TileKind.Floor);
    sGunOff.enemies = [];
    sGunOff.projectiles = [];
    sGunOff.player.x = tileToWorldCenter(8, sGunOff.map.tileSize);
    sGunOff.player.y = tileToWorldCenter(10, sGunOff.map.tileSize);
    sGunOff.player.ammo = [0, 999, 999, 999, 999, 999];
    sGunOff.player.maxAmmo = [0, 999, 999, 999, 999, 999];
    equipWeaponByUniqueId(sGunOff, 1015, 0); // Primary: PISTOL
    equipWeaponByUniqueId(sGunOff, 1235, 1); // Offhand: PROTON BOW
    sGunOff.player.abilityActiveTicks = 180; // Dual Wield active
    const aimX = sGunOff.player.x + 140;
    const aimY = sGunOff.player.y;
    for (let t = 0; t < 20; t++) {
      stepSim(sGunOff, fireInput(aimX, aimY, true, t === 0));
    }
    expect(sGunOff.projectiles.some((pr) => pr.weaponUniqueId === 1235)).toBe(false);
    expect(sGunOff.player.weapons[1]!.chargeRatio ?? 0).toBeGreaterThan(0.25);
    stepSim(sGunOff, fireInput(aimX, aimY, false, false));
    expect(sGunOff.projectiles.some((pr) => pr.weaponUniqueId === 1235)).toBe(true);

    // 3b. Gunilla empty-offhand mirrors active charge-release shot cleanly on release
    const sGunSolo = createInitialSimState(3093, 'gunilla');
    enterNode(sGunSolo, 'act1_canyon');
    sGunSolo.roomTransition = null;
    sGunSolo.godMode = true;
    sGunSolo.map = createEmptyTileMap(32, 20, 'canyon', TileKind.Floor);
    sGunSolo.enemies = [];
    sGunSolo.projectiles = [];
    sGunSolo.player.x = tileToWorldCenter(8, sGunSolo.map.tileSize);
    sGunSolo.player.y = tileToWorldCenter(10, sGunSolo.map.tileSize);
    sGunSolo.player.ammo = [0, 999, 999, 999, 999, 999];
    sGunSolo.player.maxAmmo = [0, 999, 999, 999, 999, 999];
    equipWeaponByUniqueId(sGunSolo, 1235, 0); // Primary: PROTON BOW
    sGunSolo.player.weapons[1] = null;
    sGunSolo.player.abilityActiveTicks = 180;
    for (let t = 0; t < 30; t++) {
      stepSim(sGunSolo, fireInput(sGunSolo.player.x + 140, sGunSolo.player.y, true, t === 0));
    }
    expect(sGunSolo.player.shotsFired).toBe(0);
    stepSim(sGunSolo, fireInput(sGunSolo.player.x + 140, sGunSolo.player.y, false, false));
    expect(sGunSolo.projectiles.filter((pr) => pr.weaponUniqueId === 1235)).toHaveLength(2);

    // 4. Stowing a charged Proton Bow clears held-trigger latch (no ghost shot upon swapping back)
    const sStow = makeArena(3094);
    equipWeaponByUniqueId(sStow, 1235, 0); // PROTON BOW
    equipWeaponByUniqueId(sStow, 1015, 1); // PISTOL
    for (let t = 0; t < 20; t++) {
      stepSim(sStow, fireInput(sStow.player.x + 120, sStow.player.y, true, t === 0));
    }
    expect(sStow.player.shotsFired).toBe(0);
    // Swap away on release
    stepSim(sStow, {
      ...createNeutralInput(),
      aimWorldX: sStow.player.x + 120,
      aimWorldY: sStow.player.y,
      swapWeaponPressed: true,
    });
    expect(sStow.player.activeSlot).toBe(1);
    expect(sStow.player.weapons[0].wasFireHeld).toBe(false);
    expect(sStow.player.weapons[0].chargeRatio).toBe(0);
    for (let t = 0; t < 12; t++) {
      stepSim(sStow, createNeutralInput());
    }
    // Swap back without pressing fire -> must NOT fire stored shot!
    stepSim(sStow, { ...createNeutralInput(), swapWeaponPressed: true });
    for (let t = 0; t < 6; t++) {
      stepSim(sStow, createNeutralInput());
    }
    expect(sStow.player.activeSlot).toBe(0);
    expect(sStow.player.shotsFired).toBe(0);

    // 5. All 5 grind weapons stop immediately upon trigger release (1-tick tap emits exactly 1 volley)
    for (const uid of [1010, 1011, 1012, 1243, 1244]) {
      const sGrindTap = makeArena(3100 + uid);
      equipWeaponByUniqueId(sGrindTap, uid, 0);
      stepSim(sGrindTap, fireInput(sGrindTap.player.x + 40, sGrindTap.player.y, true, true));
      for (let t = 0; t < 25; t++) {
        stepSim(sGrindTap, fireInput(sGrindTap.player.x + 40, sGrindTap.player.y, false, false));
      }
      expect(sGrindTap.player.shotsFired, `Grind weapon #${uid} emitted trailing bursts after release`).toBe(1);
    }

    // 6. Flak Rune / Frag Rune on melee Warhammer never self-damages the wielder in real combat
    for (const modId of ['rune_flak', 'mod_fragrune', 'rune_ragnarok']) {
      const sMeleeBlast = makeArena(3110 + modId.length);
      sMeleeBlast.godMode = false;
      sMeleeBlast.player.iframes = 0;
      equipWeaponByUniqueId(sMeleeBlast, 1229, 0); // WARHAMMER
      attachModToWeapon(sMeleeBlast, modId, 0, false);
      const dummy = makeEnemyAt(sMeleeBlast, sMeleeBlast.player.x + 26, sMeleeBlast.player.y, 10000, 'training_dummy');
      sMeleeBlast.enemies = [dummy];
      const hpStart = sMeleeBlast.player.hp;
      for (let cycle = 0; cycle < 18; cycle++) {
        for (let hold = 0; hold < 12; hold++) {
          dummy.x = sMeleeBlast.player.x + 26;
          dummy.y = sMeleeBlast.player.y;
          dummy.vx = 0;
          dummy.vy = 0;
          stepSim(sMeleeBlast, fireInput(dummy.x, dummy.y, true, hold === 0));
        }
        for (let rest = 0; rest < 8; rest++) {
          dummy.x = sMeleeBlast.player.x + 26;
          dummy.y = sMeleeBlast.player.y;
          dummy.vx = 0;
          dummy.vy = 0;
          stepSim(sMeleeBlast, fireInput(dummy.x, dummy.y, false, false));
        }
      }
      expect(dummy.hp, `Warhammer + ${modId} should damage dummy`).toBeLessThan(9500);
      expect(sMeleeBlast.player.hp, `Warhammer + ${modId} dealt melee self-damage`).toBe(hpStart);
    }
  });
});
