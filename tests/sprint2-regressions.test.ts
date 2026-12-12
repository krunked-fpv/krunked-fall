// ============================================================================
// KRUNKEDFALL — Playtest Swarm Sprint 2 Seed-Locked Regression Suite
// ============================================================================
// Locks every Sprint 2 deep-roguelite fix (76-Mod stacking, Yggdrasil 42-node
// skill tree & Run Modifiers, Midgard Bazaar economy, and Loop 0->1->2->5
// progression) to deterministic seeds and exact behavioral assertions.

import { describe, expect, it } from 'vitest';
import type { ElementType, SimState } from '../src/contracts/index.js';
import { WEAPONS, getOutcastDef, getWeaponDef } from '../src/data/index.js';
import {
  SHOP_MAX_AMMO_CAP_BONUS,
  SHOP_MAX_CRIT_BONUS,
  SHOP_MAX_DASH_CHARGES,
  SHOP_MAX_HP_BUY_CAP,
} from '../src/sim/worldgen.js';
import {
  BOSS_FREEZE_THRESHOLD_TICKS,
  DEFAULT_FREEZE_THRESHOLD_TICKS,
  MAX_ENEMIES,
  MAX_PLAYER_RANGED_PROJECTILES,
  MAX_PROJECTILES,
  applyDamageToEnemy,
  applyDamageToPlayer,
  attachModToWeapon,
  buyShopOffer,
  computeEffectiveWeaponStats,
  computeRunModifiers,
  createEnemyState,
  createInitialSimState,
  createNeutralInput,
  enterNode,
  equipWeaponByUniqueId,
  generateShopOffers,
  hashSimState,
  setPlayerOutcast,
  startNextLoop,
  stepSim,
  triggerExplosion,
} from '../src/sim/index.js';

function skipPortIn(state: SimState): void {
  for (let i = 0; i < 90 && state.roomTransition; i++) {
    stepSim(state, createNeutralInput());
  }
}

describe('Playtest Swarm Sprint 2 — 76-Mod × 221-Weapon Stacking Regressions', () => {
  it('[Seed 91005] prevents player projectile cap starvation so enemy/boss shots and melee slashes always spawn', () => {
    const s = createInitialSimState(91005, 'britta');
    enterNode(s, 'act1_canyon');
    skipPortIn(s);
    equipWeaponByUniqueId(s, 1001, 0); // AXE (melee)

    // Saturate projectile array to MAX_PROJECTILES with non-melee player bullets
    for (let i = 0; i < MAX_PROJECTILES; i++) {
      s.projectiles.push({
        id: s.nextEntityId++,
        owner: 'player',
        x: s.player.x + 140,
        y: s.player.y,
        prevX: s.player.x + 140,
        prevY: s.player.y,
        vx: 0,
        vy: 0,
        radius: 3,
        damage: 5,
        damageType: 0,
        speed: 0,
        lifeTicks: 120,
        maxLifeTicks: 120,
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
        color: '#fff',
        spriteKey: 'proj_bullet',
      });
    }

    const e = s.enemies[0]!;
    e.x = s.player.x + 16;
    e.y = s.player.y;
    e.hp = 120;
    e.maxHp = 120;
    const hpBefore = e.hp;

    stepSim(s, {
      ...createNeutralInput(),
      aimWorldX: e.x,
      aimWorldY: e.y,
      firePrimary: true,
      firePrimaryPressed: true,
    });
    stepSim(s, createNeutralInput());

    expect(e.hp).toBeLessThan(hpBefore);
    expect(s.projectiles.length).toBeLessThanOrEqual(MAX_PROJECTILES);

    // High-volume ranged spam stays bounded at MAX_PLAYER_RANGED_PROJECTILES
    s.projectiles.length = 0;
    equipWeaponByUniqueId(s, 1074, 0); // FLAK CANNON
    attachModToWeapon(s, 'rune_octuple', 0, false);
    attachModToWeapon(s, 'rune_barrage', 0, false);
    attachModToWeapon(s, 'rune_reloader', 0, false);
    s.player.ammo[2] = 999;
    s.player.maxAmmo[2] = 999;

    for (let t = 0; t < 180; t++) {
      stepSim(s, {
        ...createNeutralInput(),
        aimWorldX: s.player.x + 120,
        aimWorldY: s.player.y,
        firePrimary: true,
        firePrimaryPressed: t % 2 === 0,
      });
      const playerRanged = s.projectiles.filter((pr) => pr.owner === 'player' && !pr.isMelee).length;
      expect(playerRanged).toBeLessThanOrEqual(MAX_PLAYER_RANGED_PROJECTILES);
      expect(s.projectiles.length).toBeLessThanOrEqual(MAX_PROJECTILES);
    }
  });

  it('[Seed 200101] mod_auto_melee on ranged weapons cleaves nearby foes at zero ammo cost without uncommanded gunfire', () => {
    const s = createInitialSimState(200101, 'britta');
    enterNode(s, 'act1_canyon');
    skipPortIn(s);
    equipWeaponByUniqueId(s, 1015, 0); // PISTOL (ranged)
    attachModToWeapon(s, 'mod_auto_melee', 0, false);
    const e = s.enemies[0]!;
    e.x = s.player.x + 22;
    e.y = s.player.y;
    e.hp = 200;
    e.maxHp = 200;

    const ammoBefore = s.player.ammo[1];
    const shotsBefore = s.player.shotsFired;
    for (let t = 0; t < 20; t++) {
      stepSim(s, createNeutralInput());
    }

    expect(s.player.ammo[1]).toBe(ammoBefore);
    expect(s.player.shotsFired).toBe(shotsBefore);
    expect(e.hp).toBeLessThan(200);
  });

  it('[Seed 200102] mod_immunity_elemental blocks all 5 elemental damage types (burn, freeze, acid, radioactive, lightning)', () => {
    const elements: ElementType[] = ['burn', 'freeze', 'acid', 'radioactive', 'lightning'];
    for (const el of elements) {
      const s = createInitialSimState(200102, 'britta');
      enterNode(s, 'act1_canyon');
      skipPortIn(s);
      attachModToWeapon(s, 'mod_immunity_elemental', 0, false);
      s.player.iframes = 0;
      const hpBefore = s.player.hp;
      const shieldBefore = s.player.shield;
      const hit = applyDamageToPlayer(s, 20, s.player.x + 12, s.player.y, el);
      expect(hit).toBe(false);
      expect(s.player.hp).toBe(hpBefore);
      expect(s.player.shield).toBe(shieldBefore);
    }
  });

  it('[Seed 200103] mod_teleporter warps melee slash origin toward aimed cursor within 220px', () => {
    const s = createInitialSimState(200103, 'britta');
    enterNode(s, 'act1_canyon');
    skipPortIn(s);
    equipWeaponByUniqueId(s, 1001, 0); // AXE (melee)
    attachModToWeapon(s, 'mod_teleporter', 0, false);
    const aimX = s.player.x + 150;
    const aimY = s.player.y;

    stepSim(s, {
      ...createNeutralInput(),
      aimWorldX: aimX,
      aimWorldY: aimY,
      firePrimary: true,
      firePrimaryPressed: true,
    });
    const slash = s.projectiles.find((pr) => pr.owner === 'player' && pr.isMelee);
    expect(slash).toBeDefined();
    expect(Math.hypot(slash!.x - s.player.x, slash!.y - s.player.y)).toBeGreaterThan(40);
  });

  it('[Seed 200104] charges fair ammo on mod-added burst follow-up shots and never double-fires on the final burst tick', () => {
    // 1. Mod-added burst volleys consume ammo and halt cleanly when dry
    const s = createInitialSimState(200104, 'britta');
    enterNode(s, 'act1_canyon');
    skipPortIn(s);
    equipWeaponByUniqueId(s, 1077, 0); // ROCKET HYPERCANNON (ammoType=4)
    attachModToWeapon(s, 'rune_burst', 0, false);
    attachModToWeapon(s, 'mod_burst', 0, false);
    s.player.ammo[4] = 64;

    const stats = computeEffectiveWeaponStats(getWeaponDef(1077), s.player.weapons[0]!.mods, false, {});
    const ammoBefore = s.player.ammo[4];
    stepSim(s, {
      ...createNeutralInput(),
      aimWorldX: s.player.x + 120,
      aimWorldY: s.player.y,
      firePrimary: true,
      firePrimaryPressed: true,
    });
    for (let t = 0; t < 80; t++) stepSim(s, createNeutralInput());
    const ammoPaid = ammoBefore - s.player.ammo[4];
    expect(stats.burstCount).toBeGreaterThan(2);
    expect(ammoPaid).toBeGreaterThan(stats.ammoCost);

    // 2. LASER MINIGUN (#1102) never double-fires on the same tick as its last burst shot
    const s2 = createInitialSimState(200105, 'britta');
    enterNode(s2, 'act1_canyon');
    skipPortIn(s2);
    equipWeaponByUniqueId(s2, 1102, 0); // LASER MINIGUN (cooldown=3, burstCooldown=3, burstCount=3)
    s2.player.ammo[5] = 999;
    s2.player.maxAmmo[5] = 999;

    for (let t = 0; t < 40; t++) {
      const beforeShots = s2.player.shotsFired;
      stepSim(s2, {
        ...createNeutralInput(),
        aimWorldX: s2.player.x + 120,
        aimWorldY: s2.player.y,
        firePrimary: true,
        firePrimaryPressed: t === 0,
      });
      // Max 1 volley per tick (never 2 volleys in a single tick)
      expect(s2.player.shotsFired - beforeShots).toBeLessThanOrEqual(1);
    }
  });

  it('[Seeds 200014, 200035] keeps un-Overloaded rapid/burst weapons below 45% overheat lock ratio', () => {
    const cases: Array<{ seed: number; uid: number; mods: string[] }> = [
      { seed: 200014, uid: 1159, mods: ['mod_immunity_acid', 'mod_burst'] },
      { seed: 200035, uid: 1102, mods: ['mod_juicer', 'mod_scope', 'mod_slowhoming', 'mod_firerune'] },
      { seed: 200005, uid: 1089, mods: ['rune_wind', 'rune_range'] },
    ];

    for (const c of cases) {
      const s = createInitialSimState(c.seed, 'britta');
      enterNode(s, 'act1_canyon');
      skipPortIn(s);
      s.godMode = true;
      equipWeaponByUniqueId(s, c.uid, 0);
      for (const m of c.mods) attachModToWeapon(s, m, 0, false);
      s.player.ammo = [0, 9999, 9999, 9999, 9999, 9999];
      s.player.maxAmmo = [0, 9999, 9999, 9999, 9999, 9999];

      let lockedTicks = 0;
      const totalTicks = 900;
      for (let t = 0; t < totalTicks; t++) {
        stepSim(s, {
          ...createNeutralInput(),
          aimWorldX: s.player.x + 120,
          aimWorldY: s.player.y,
          firePrimary: true,
          firePrimaryPressed: t % 6 === 0,
        });
        if (s.player.weapons[0]!.overheatedLockTicks > 0) lockedTicks++;
      }
      expect(lockedTicks / totalTicks).toBeLessThan(0.45);
    }
  });

  it('[Seed 94001] point-blank barrel sweep eliminates close-range whiffs across all 186 ranged weapons', () => {
    const rangedWeapons = WEAPONS.filter(
      (w) => !(w.class === 1 || (w.ammoType === 0 && w.projectileSpeed <= 3)),
    );
    expect(rangedWeapons.length).toBe(186);

    const whiffed: number[] = [];
    for (const w of rangedWeapons) {
      const s = createInitialSimState(94001, 'britta');
      enterNode(s, 'act1_canyon');
      skipPortIn(s);
      s.godMode = true;
      equipWeaponByUniqueId(s, w.uniqueId, 0);
      s.enemies.splice(1);
      const e = s.enemies[0]!;
      e.defId = 'bandit';
      e.radius = 6;
      e.hp = 500;
      e.maxHp = 500;
      e.x = s.player.x + 10;
      e.y = s.player.y;

      stepSim(s, {
        ...createNeutralInput(),
        aimWorldX: e.x,
        aimWorldY: e.y,
        firePrimary: true,
        firePrimaryPressed: true,
      });
      for (let t = 0; t < 4; t++) {
        e.x = s.player.x + 10;
        e.y = s.player.y;
        stepSim(s, createNeutralInput());
      }
      if (e.hp === 500) whiffed.push(w.uniqueId);
    }
    expect(whiffed).toEqual([]);
  });

  it('[Seed 230023] ranged damageType=3 firearms (Anti-Tank Rifle #1023 & Unmaker #1046) fire long-range projectiles, not melee slashes', () => {
    for (const uid of [1023, 1046]) {
      const def = getWeaponDef(uid);
      const stats = computeEffectiveWeaponStats(def, [], false, {});
      expect(stats.lifeTicks).toBeGreaterThanOrEqual(30);

      const s = createInitialSimState(230023, 'britta');
      enterNode(s, 'act3_shrine');
      skipPortIn(s);
      s.godMode = true;
      equipWeaponByUniqueId(s, uid, 0);
      const boss = s.enemies[0]!;
      boss.x = s.player.x + 160;
      boss.y = s.player.y;
      const hp0 = boss.hp;

      for (let t = 0; t < 24; t++) {
        stepSim(s, {
          ...createNeutralInput(),
          aimWorldX: boss.x,
          aimWorldY: boss.y,
          firePrimary: true,
          firePrimaryPressed: t === 0,
        });
        const firedRanged = s.projectiles.some((pr) => pr.owner === 'player' && !pr.isMelee);
        if (t === 0) expect(firedRanged).toBe(true);
      }
      expect(boss.hp).toBeLessThan(hp0);
    }
  });
});

describe('Playtest Swarm Sprint 2 — Yggdrasil Skill Tree & Run Modifier Regressions', () => {
  it('[Seed 93001] skill_love_yourself reduces self-blast damage by 50% at Rank 1 and 100% at Rank 2 even on high-damage explosions', () => {
    const measureSelfBlast = (rank: number, blastDamage: number): number => {
      const s = createInitialSimState(93001, 'britta');
      enterNode(s, 'act1_canyon');
      skipPortIn(s);
      if (rank > 0) s.skillRanks['skill_love_yourself'] = rank;
      s.player.iframes = 0;
      const hp0 = s.player.hp;
      triggerExplosion(s, s.player.x + 8, s.player.y, 48, blastDamage, 'explosive', 'player', false);
      return hp0 - s.player.hp;
    };

    // Moderate blast (60 dmg -> 18 base)
    expect(measureSelfBlast(0, 60)).toBe(18);
    expect(measureSelfBlast(1, 60)).toBe(9);
    expect(measureSelfBlast(2, 60)).toBe(0);

    // High-damage Tier 6 rocket blast (180 dmg -> capped at 22 base, Rank 1 MUST still halve to 11!)
    expect(measureSelfBlast(0, 180)).toBe(22);
    expect(measureSelfBlast(1, 180)).toBe(11);
    expect(measureSelfBlast(2, 180)).toBe(0);
  });

  it('[Seed 210101] fixes all previously partial/dead Yggdrasil skill nodes (Connoisseur, Britta, Leifi, Gustaf, Einar, Gunilla, Stellan)', () => {
    // 1. skill_connoisseur Rank 1 elevates weapon tier distribution measurably
    const avgShopTier = (rank: number) => {
      let sum = 0;
      let count = 0;
      for (let i = 0; i < 30; i++) {
        const s = createInitialSimState(210200 + i, 'britta');
        if (rank > 0) s.skillRanks['skill_connoisseur'] = rank;
        enterNode(s, 'act1_canyon');
        const offers = generateShopOffers(s);
        for (const o of offers) {
          if (o.kind === 'weapon' && o.weaponUniqueId !== undefined) {
            sum += getWeaponDef(o.weaponUniqueId).weaponTier;
            count++;
          }
        }
      }
      return sum / count;
    };
    expect(avgShopTier(1)).toBeGreaterThan(avgShopTier(0));

    // 2. britta_invigorating_berserk heals 0 at Rank 0 and >0 at Rank 1/2
    const testBrittaHeal = (rank: number) => {
      const s = createInitialSimState(210101, 'britta');
      enterNode(s, 'act1_canyon');
      skipPortIn(s);
      if (rank > 0) s.skillRanks['britta_invigorating_berserk'] = rank;
      s.player.powerCharge = s.player.powerChargeRequired;
      stepSim(s, { ...createNeutralInput(), powerPressed: true });
      s.player.hp = 20;
      const e = createEnemyState(s, 'frostgiant', s.player.x + 120, s.player.y);
      e.hp = 5000;
      e.maxHp = 5000;
      s.enemies.push(e);
      for (let k = 0; k < 20; k++) applyDamageToEnemy(s, e, 10);
      return s.player.hp - 20;
    };
    expect(testBrittaHeal(0)).toBe(0);
    expect(testBrittaHeal(1)).toBeGreaterThan(0);
    expect(testBrittaHeal(2)).toBeGreaterThan(testBrittaHeal(1));

    // 3. leifi_moose_muscle grants +10 Max HP AND +5% speed per clear
    const testLeifiMoose = (rank: number) => {
      const s = createInitialSimState(210102, 'leifi');
      enterNode(s, 'act1_canyon');
      skipPortIn(s);
      if (rank > 0) s.skillRanks['leifi_moose_muscle'] = rank;
      const hp0 = s.player.maxHp;
      s.enemies.length = 0;
      stepSim(s, createNeutralInput());
      const x0 = s.player.x;
      for (let t = 0; t < 20; t++) stepSim(s, { ...createNeutralInput(), moveX: 1 });
      return { hpGain: s.player.maxHp - hp0, moveDist: s.player.x - x0, clears: s.player.mooseMuscleClears ?? 0 };
    };
    const m0 = testLeifiMoose(0);
    const m1 = testLeifiMoose(1);
    expect(m1.hpGain).toBeGreaterThan(m0.hpGain);
    expect(m1.moveDist).toBeGreaterThan(m0.moveDist);
    expect(m1.clears).toBe(1);

    // 4. gustaf_quick_shadow boosts both stealth duration AND movement speed
    const testGustafShadow = (rank: number) => {
      const s = createInitialSimState(210103, 'gustaf');
      enterNode(s, 'act3_shrine'); // Open boss arena so 20-tick movement never clips a spawn wall
      skipPortIn(s);
      s.enemies.length = 0;
      if (rank > 0) s.skillRanks['gustaf_quick_shadow'] = rank;
      stepSim(s, { ...createNeutralInput(), abilityPressed: true });
      const dur = s.player.abilityActiveTicks;
      const x0 = s.player.x;
      for (let t = 0; t < 15; t++) stepSim(s, { ...createNeutralInput(), moveX: 1 });
      return { dur, moveDist: s.player.x - x0 };
    };
    const g0 = testGustafShadow(0);
    const g1 = testGustafShadow(1);
    expect(g1.dur).toBeGreaterThan(g0.dur);
    expect(g1.moveDist).toBeGreaterThan(g0.moveDist);

    // 5. einar_turret_endurance adds +4s (+240 ticks) duration per rank
    const testEinarTurret = (rank: number) => {
      const s = createInitialSimState(210104, 'einar');
      enterNode(s, 'act1_canyon');
      skipPortIn(s);
      if (rank > 0) s.skillRanks['einar_turret_endurance'] = rank;
      stepSim(s, { ...createNeutralInput(), abilityPressed: true });
      return s.companions.find((c) => c.kind === 'turret')!.lifeTicks;
    };
    expect(testEinarTurret(1) - testEinarTurret(0)).toBe(240);
    expect(testEinarTurret(3) - testEinarTurret(0)).toBe(720);

    // 6. gunilla_gun_nut lowers weapon cooldown (boosts reload speed)
    const def = getWeaponDef(1015);
    const cd0 = computeEffectiveWeaponStats(def, [], false, {}).cooldown;
    const cd1 = computeEffectiveWeaponStats(def, [], false, { gunilla_gun_nut: 1 }).cooldown;
    const cd3 = computeEffectiveWeaponStats(def, [], false, { gunilla_gun_nut: 3 }).cooldown;
    expect(cd1).toBeLessThan(cd0);
    expect(cd3).toBeLessThan(cd1);

    // 7. stellan_counterattack applies 4s (240-tick) cooldown reduction buff to subsequent shots
    const testStellanCounter = (rank: number) => {
      const s = createInitialSimState(93002, 'stellan');
      enterNode(s, 'act1_canyon');
      skipPortIn(s);
      if (rank > 0) s.skillRanks['stellan_counterattack'] = rank;
      s.player.weapons[0]!.cooldownTicks = 0;
      s.player.iframes = 0;
      applyDamageToPlayer(s, 5, s.player.x + 10, s.player.y);
      const buffTicks = s.player.counterattackTicks ?? 0;
      for (let t = 0; t < 20; t++) stepSim(s, createNeutralInput());
      stepSim(s, {
        ...createNeutralInput(),
        aimWorldX: s.player.x + 60,
        aimWorldY: s.player.y,
        firePrimary: true,
        firePrimaryPressed: true,
      });
      return { buffTicks, nextShotCd: s.player.weapons[0]!.cooldownTicks };
    };
    const sc0 = testStellanCounter(0);
    const sc1 = testStellanCounter(1);
    const sc2 = testStellanCounter(2);
    expect(sc0.buffTicks).toBe(0);
    expect(sc1.buffTicks).toBe(240);
    expect(sc1.nextShotCd).toBeLessThan(sc0.nextShotCd);
    expect(sc2.nextShotCd).toBeLessThan(sc1.nextShotCd);
  });

  it('caps stacked Run Modifiers additively so all-10 modifiers never cause 2s Fimbulwinter instant-freeze or 25x HP softlock', () => {
    const solo = computeRunModifiers(['mod_blizzard_rush']);
    expect(solo.freezeRateMult).toBe(2.5);
    expect(solo.enemyHpMult).toBe(1.2);

    const all10 = computeRunModifiers([
      'mod_ragnarok_tide',
      'mod_berserker_frenzy',
      'mod_fimbulwinter_surge',
      'mod_mythic_hunt',
      'mod_valhalla_gauntlet',
      'mod_blizzard_rush',
      'mod_iron_legion',
      'mod_hyper_tempo',
      'mod_greed_of_midgard',
      'mod_shadow_of_krunked',
    ]);
    expect(all10.enemyHpMult).toBeLessThanOrEqual(5.5);
    expect(all10.enemySpeedMult).toBeLessThanOrEqual(1.85);
    expect(all10.freezeRateMult).toBeLessThanOrEqual(3.0);
    expect(DEFAULT_FREEZE_THRESHOLD_TICKS / all10.freezeRateMult / 60).toBeGreaterThanOrEqual(15);
    expect(BOSS_FREEZE_THRESHOLD_TICKS / all10.freezeRateMult / 60).toBeGreaterThanOrEqual(20);
  });

  it('stacks ordinary Run Modifier pairs multiplicatively and never lets an added modifier lower difficulty', () => {
    // Audit blocker: additive stacking gave Ragnarok Tide + Mythic Hunt 1.95x HP instead of 2.16x.
    const pair = computeRunModifiers(['mod_ragnarok_tide', 'mod_mythic_hunt']);
    expect(pair.enemyHpMult).toBeCloseTo(1.35 * 1.6, 10);
    expect(pair.enemySpeedMult).toBeCloseTo(1.0 * 1.1, 10);
    expect(pair.freezeRateMult).toBeCloseTo(1.0 * 1.15, 10);
    expect(pair.scoreMult).toBeCloseTo(1.25 * 1.5, 10);
    expect(pair.dropQualityBonus).toBeCloseTo(0.25 + 0.55, 10);

    const brutal = computeRunModifiers(['mod_valhalla_gauntlet', 'mod_shadow_of_krunked']);
    expect(brutal.enemyHpMult).toBeCloseTo(1.85 * 2.0, 10);
    expect(brutal.scoreMult).toBeCloseTo(2.0 * 2.5, 10);

    const ids = [
      'mod_ragnarok_tide',
      'mod_berserker_frenzy',
      'mod_fimbulwinter_surge',
      'mod_mythic_hunt',
      'mod_valhalla_gauntlet',
      'mod_blizzard_rush',
      'mod_iron_legion',
      'mod_hyper_tempo',
      'mod_greed_of_midgard',
      'mod_shadow_of_krunked',
    ];
    for (const a of ids) {
      const solo = computeRunModifiers([a]);
      for (const b of ids) {
        if (a === b) continue;
        const stacked = computeRunModifiers([a, b]);
        expect(stacked.enemyHpMult).toBeGreaterThanOrEqual(solo.enemyHpMult);
        expect(stacked.enemySpeedMult).toBeGreaterThanOrEqual(solo.enemySpeedMult);
        expect(stacked.freezeRateMult).toBeGreaterThanOrEqual(solo.freezeRateMult);
        expect(stacked.scoreMult).toBeGreaterThanOrEqual(solo.scoreMult);
      }
    }
  });

  it('preserves purchased Bazaar Valkyrie Heart and Sleipnir Charge upgrades across setPlayerOutcast', () => {
    const s = createInitialSimState(94002, 'britta');
    s.player.gold = 2000;
    enterNode(s, 'act0_weaponshop');
    expect(buyShopOffer(s, 'shop_upg_max_hp')).toBe(true);
    expect(buyShopOffer(s, 'shop_upg_dash')).toBe(true);

    setPlayerOutcast(s, 'leifi');
    const leifiDef = getOutcastDef('leifi');
    expect(s.player.maxHp).toBe(leifiDef.maxHp + 25);
    expect(s.player.abilityMaxCharges).toBe(leifiDef.abilityMaxCharges + 1);
  });
});

describe('Playtest Swarm Sprint 2 — Midgard Bazaar Economy & Loop Mode Regressions', () => {
  it('[Seed 220101] sweeps loose gold/XP and awards clear bounty on combat clear, and never leaves Bazaar Center Stall dead when maxed', () => {
    const s = createInitialSimState(220101, 'britta');
    enterNode(s, 'act1_canyon');
    skipPortIn(s);
    const goldBeforeClear = s.player.gold;
    s.enemies.length = 0;
    stepSim(s, createNeutralInput());
    expect(s.map.exitUnlocked).toBe(true);
    expect(s.player.gold).toBeGreaterThan(goldBeforeClear);

    // Max all permanent Center Stall upgrades
    s.player.shopAmmoCapBonus = SHOP_MAX_AMMO_CAP_BONUS;
    s.player.shopCritBonus = SHOP_MAX_CRIT_BONUS;
    s.player.abilityMaxCharges = SHOP_MAX_DASH_CHARGES;
    const offers = generateShopOffers(s, {
      maxHp: SHOP_MAX_HP_BUY_CAP,
      dash: SHOP_MAX_DASH_CHARGES,
      ammoCap: 4,
      power: 4,
    });
    const centerAvailable = offers.filter((o) => o.stall === 'upgrades' && !o.purchased);
    expect(centerAvailable.length).toBeGreaterThanOrEqual(1);
    expect(['golden_upgrade', 'heal', 'ammo']).toContain(centerAvailable[0]!.kind);
  });

  it('[Seed 230000] credits Krunked finale gold/XP immediately, resets Second Chance on startNextLoop, and scales Loop 1-5 safely', () => {
    const s = createInitialSimState(230000, 'britta');
    s.skillRanks['skill_second_chance'] = 1;
    enterNode(s, 'act3_shrine');
    skipPortIn(s);

    // Expend Second Chance in Loop 0
    s.player.iframes = 0;
    applyDamageToPlayer(s, 9999, s.player.x + 10, s.player.y);
    expect(s.player.secondChanceUsed).toBe(true);

    // Beat Krunked Phase 1 & Phase 2
    const boss = s.enemies.find((e) => e.isBoss)!;
    const goldBeforeWin = s.player.gold;
    applyDamageToEnemy(s, boss, boss.hp + 100, { forceCrit: true });
    for (let t = 0; t < 60; t++) stepSim(s, createNeutralInput());
    applyDamageToEnemy(s, boss, boss.hp + 100, { forceCrit: true });

    expect(s.screenMode).toBe('victory');
    expect(s.player.gold).toBeGreaterThan(goldBeforeWin);

    // Enter Loop 1 -> Second Chance resets, Fimbulwinter threshold scales, loop tier floor rises
    startNextLoop(s);
    expect(s.loopCount).toBe(1);
    expect(s.player.secondChanceUsed).toBe(false);
    expect(s.freezeStorm.thresholdTicks).toBeGreaterThan(DEFAULT_FREEZE_THRESHOLD_TICKS);

    // Hash includes counterattackTicks & mooseMuscleClears deterministically
    const h0 = hashSimState(s);
    s.player.counterattackTicks = 120;
    const h1 = hashSimState(s);
    s.player.mooseMuscleClears = 2;
    const h2 = hashSimState(s);
    expect(h1).not.toBe(h0);
    expect(h2).not.toBe(h1);

    // High-loop Loop 5 stays finite and bounded (<= MAX_ENEMIES)
    for (let l = 1; l < 5; l++) startNextLoop(s);
    enterNode(s, 'act3_redhall');
    expect(s.loopCount).toBe(5);
    expect(s.enemies.length).toBeGreaterThan(0);
    expect(s.enemies.length).toBeLessThanOrEqual(MAX_ENEMIES);
    expect(Number.isFinite(s.enemies[0]!.maxHp)).toBe(true);
  });
});
