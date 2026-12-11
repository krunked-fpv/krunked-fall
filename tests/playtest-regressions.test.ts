// ============================================================================
// KRUNKEDFALL — Playtest Swarm Sprint 1 Seed-Locked Regression Suite
// ============================================================================
// Locks every P0/P1 fix from swarm-probe directly to its repro seed & sequence.

import { describe, expect, it } from 'vitest';
import {
  MODS,
  WEAPONS,
  getModDef,
  getWeaponDef,
} from '../src/data/index.js';
import {
  BASE_MAX_AMMO,
  BOSS_FREEZE_THRESHOLD_TICKS,
  DEFAULT_FREEZE_THRESHOLD_TICKS,
  MAX_PICKUPS,
  MOD_DETACH_HOLD_TICKS,
  applyDamageToEnemy,
  applyDamageToPlayer,
  attachModToWeapon,
  buyShopOffer,
  computeEffectiveWeaponStats,
  createEnemyState,
  createInitialSimState,
  createNeutralInput,
  drainSimEvents,
  enterNode,
  equipWeaponByUniqueId,
  getSkillEffectValue,
  hashSimState,
  setFreezeStormIntensity,
  spawnPickup,
  stepSim,
  useCampfireAction,
} from '../src/sim/index.js';

function skipPortIn(state: ReturnType<typeof createInitialSimState>): void {
  for (let i = 0; i < 90; i++) {
    stepSim(state, createNeutralInput());
  }
}

describe('Playtest Swarm Sprint 1 — P0/P1 Seed-Locked Regressions', () => {
  it('[Seed 4201] blocks shield-swap infinite refill while preserving remaining shield & passive regen', () => {
    const s = createInitialSimState(4201, 'britta');
    enterNode(s, 'act1_canyon');
    skipPortIn(s);
    attachModToWeapon(s, 'rune_shield', 0, false);
    s.player.iframes = 0;

    expect(s.player.shield).toBe(25);
    applyDamageToPlayer(s, 20, s.player.x + 10, s.player.y);
    const shieldAfterHit = s.player.shield;
    expect(shieldAfterHit).toBeLessThan(25);

    // Swap to slot 1 (no shield mod) then swap back to slot 0
    stepSim(s, { ...createNeutralInput(), swapWeaponPressed: true });
    expect(s.player.shield).toBe(0);
    stepSim(s, { ...createNeutralInput(), swapWeaponPressed: true });
    expect(s.player.shield).toBe(shieldAfterHit);

    // Passive shield regen restores cleanly over time when out of iframes
    s.enemies.length = 0;
    s.player.iframes = 0;
    for (let t = 0; t < 185; t++) {
      stepSim(s, createNeutralInput());
    }
    expect(s.player.shield).toBeGreaterThan(shieldAfterHit);
  });

  it('[Seed 4202] blocks infinite ammo farming via repeated ground [E] weapon swapping', () => {
    const s = createInitialSimState(4202, 'britta');
    enterNode(s, 'act1_canyon');
    skipPortIn(s);
    s.enemies.length = 0;
    s.player.ammo[1] = 0;
    spawnPickup(s, 'weapon', s.player.x, s.player.y, {
      weaponUniqueId: 1028,
      vx: 0,
      vy: 0,
    });

    for (let i = 0; i < 10; i++) {
      stepSim(s, { ...createNeutralInput(), interactPressed: true });
    }
    // Only the initial fresh drop grants +24 ammo; player-dropped swaps grant 0
    expect(s.player.ammo[1]).toBe(24);
  });

  it('[Seed 4203] never destroys detached mods when MAX_PICKUPS (96) is saturated', () => {
    const s = createInitialSimState(4203, 'britta');
    enterNode(s, 'act1_canyon');
    skipPortIn(s);
    s.enemies.length = 0;
    attachModToWeapon(s, 'rune_ragnarok', 0, false);

    s.pickups.length = 0;
    for (let i = 0; i < MAX_PICKUPS; i++) {
      spawnPickup(s, 'weapon', s.player.x + 120, s.player.y, {
        weaponUniqueId: 1015,
        vx: 0,
        vy: 0,
      });
    }
    expect(s.pickups).toHaveLength(MAX_PICKUPS);

    for (let t = 0; t < MOD_DETACH_HOLD_TICKS + 2; t++) {
      stepSim(s, { ...createNeutralInput(), detachModHeld: true });
    }

    expect(s.pickups.length).toBeLessThanOrEqual(MAX_PICKUPS);
    expect(s.player.weapons[0].mods).not.toContain('rune_ragnarok');
    const onFloor = s.pickups.some(
      (pk) => pk.kind === 'mod' && pk.modId === 'rune_ragnarok',
    );
    const inBackpack = s.player.backpackMods.includes('rune_ragnarok');
    expect(onFloor || inBackpack).toBe(true);
  });

  it('[Seed 300000] clears modDetach immediately when [F] is released during hitstop or pause', () => {
    const s = createInitialSimState(300000, 'gustaf');
    attachModToWeapon(s, 'mod_turbo', 0, true);
    enterNode(s, 'act1_canyon');
    skipPortIn(s);
    s.enemies.length = 0;

    for (let t = 0; t < 5; t++) {
      stepSim(s, { ...createNeutralInput(), detachModHeld: true });
    }
    expect(s.player.modDetach).not.toBeNull();

    // Release [F] on the final tick of hitstop -> must clear immediately
    s.hitstopTicks = 1;
    stepSim(s, { ...createNeutralInput(), detachModHeld: false });
    expect(s.hitstopTicks).toBe(0);
    expect(s.player.modDetach).toBeNull();

    // Pause while holding [F] -> must also clear stale modDetach progress
    for (let t = 0; t < 5; t++) {
      stepSim(s, { ...createNeutralInput(), detachModHeld: true });
    }
    expect(s.player.modDetach).not.toBeNull();
    stepSim(s, { ...createNeutralInput(), pausePressed: true, detachModHeld: true });
    expect(s.paused).toBe(true);
    expect(s.player.modDetach).toBeNull();

    // External UI pause (paused=true without pausePressed) & player death must also clear modDetach
    s.paused = false;
    for (let t = 0; t < 5; t++) {
      stepSim(s, { ...createNeutralInput(), detachModHeld: true });
    }
    expect(s.player.modDetach).not.toBeNull();
    s.paused = true;
    stepSim(s, { ...createNeutralInput(), detachModHeld: true });
    expect(s.player.modDetach).toBeNull();

    s.paused = false;
    for (let t = 0; t < 5; t++) {
      stepSim(s, { ...createNeutralInput(), detachModHeld: true });
    }
    expect(s.player.modDetach).not.toBeNull();
    s.player.iframes = 0;
    applyDamageToPlayer(s, s.player.maxHp + 500, s.player.x + 10, s.player.y);
    expect(s.screenMode).toBe('gameover');
    expect(s.player.modDetach).toBeNull();
  });

  it('[Seed 4204] salvages attached mods into backpack when buying a replacement weapon at Bazaar', () => {
    const s = createInitialSimState(4204, 'britta');
    attachModToWeapon(s, 'rune_ragnarok', 0, false);
    attachModToWeapon(s, 'rune_octuple', 0, false);
    s.player.gold = 3000;

    enterNode(s, 'act0_weaponshop');
    const wepOffer = s.shopOffers.find((o) => o.kind === 'weapon')!;
    expect(buyShopOffer(s, wepOffer.id)).toBe(true);
    expect(s.player.backpackMods).toContain('rune_ragnarok');
    expect(s.player.backpackMods).toContain('rune_octuple');
  });

  it('[Seed 4205] preserves Act 3 progress in Bazaar, scales tiers/prices, and blocks infinite re-entry stacking', () => {
    const s = createInitialSimState(4205, 'britta');
    enterNode(s, 'act3_ashwastes');
    expect(s.act).toBe(3);
    s.player.gold = 10000;

    enterNode(s, 'act0_weaponshop');
    expect(s.act).toBe(3);

    const weaponTiers = s.shopOffers
      .filter((o) => o.kind === 'weapon')
      .map((o) => getWeaponDef(o.weaponUniqueId!).weaponTier);
    const modTiers = s.shopOffers
      .filter((o) => o.kind === 'mod')
      .map((o) => getModDef(o.modId!).tier);

    // Act 3 Bazaar serves high-tier gear & T2-T3 mods
    expect(Math.max(...weaponTiers)).toBeGreaterThanOrEqual(4);
    expect(Math.min(...modTiers)).toBeGreaterThanOrEqual(2);

    // Re-entering Bazaar 12 times without clearing any room cannot reroll stock or stack infinite HP/crit
    let hpBuys = 0;
    let critBuys = 0;
    for (let i = 0; i < 12; i++) {
      enterNode(s, 'act0_weaponshop');
      if (buyShopOffer(s, 'shop_upg_max_hp')) hpBuys++;
      if (buyShopOffer(s, 'shop_upg_power')) critBuys++;
    }
    expect(hpBuys).toBe(1);
    expect(critBuys).toBeLessThanOrEqual(1);
    expect(s.player.maxHp).toBe(135);
    expect(s.player.shopCritBonus ?? 0).toBeLessThanOrEqual(0.3);

    // After 4 Max HP purchases across separate rooms, Bazaar marks VALKYRIE HEART as owned/purchased
    for (let capStep = 1; capStep <= 4; capStep++) {
      s.runStats.roomsCleared += 1;
      enterNode(s, 'act0_weaponshop');
      if (capStep < 4) {
        expect(buyShopOffer(s, 'shop_upg_max_hp')).toBe(true);
      } else {
        const hpCard = s.shopOffers.find((o) => o.id === 'shop_upg_max_hp')!;
        expect(hpCard.purchased).toBe(true);
        expect(buyShopOffer(s, 'shop_upg_max_hp')).toBe(false);
      }
    }
  });

  it('[Seed 4206] caps Campfire permanent rewards (skill & upgrade) to once per campfire per loop', () => {
    const s = createInitialSimState(4206, 'britta');
    const spBefore = s.player.skillPoints;
    const bpBefore = s.player.backpackMods.length;

    let skillGrants = 0;
    let upgradeGrants = 0;
    for (let i = 0; i < 10; i++) {
      enterNode(s, 'act1_campfire');
      if (i < 5) {
        if (useCampfireAction(s, 'skill')) skillGrants++;
      } else {
        if (useCampfireAction(s, 'upgrade')) upgradeGrants++;
      }
    }

    expect(skillGrants).toBe(1);
    expect(upgradeGrants).toBe(1);
    expect(s.player.skillPoints).toBe(spBefore + 1);
    expect(s.player.weapons[0].golden).toBe(true);
    expect(s.player.backpackMods.length).toBe(bpBefore);
  });

  it('[Seed 4207] keeps Fimbulwinter Frost Crystals lethal even when mod_immunity_ice is equipped', () => {
    const s = createInitialSimState(4207, 'britta');
    enterNode(s, 'act1_canyon');
    skipPortIn(s);
    s.enemies.splice(1);
    s.enemies[0].x = s.map.exitX;
    s.enemies[0].y = s.map.exitY;

    attachModToWeapon(s, 'mod_immunity_ice', 0, false);
    const hpBefore = s.player.hp;

    // Enemy ice attacks are still blocked by Ice Immunity
    s.player.iframes = 0;
    expect(applyDamageToPlayer(s, 20, s.player.x + 20, s.player.y, 'freeze')).toBe(false);
    expect(s.player.hp).toBe(hpBefore);

    // Anti-camping Fimbulwinter storm shards bypass mod_immunity_ice
    setFreezeStormIntensity(s, 1.0);
    for (let t = 0; t < 600; t++) {
      stepSim(s, createNeutralInput());
      if (s.screenMode === 'gameover') break;
    }
    expect(s.player.hp).toBeLessThan(hpBefore);
  });

  it('[Seeds 4208/4209/4210] decouples contact powers & dash impacts from enemy.hitFlashTicks', () => {
    // 4208: Leifi Trample Charge cannot solo-erase both Fenrir phases in < 5s
    const s1 = createInitialSimState(4208, 'leifi');
    enterNode(s1, 'act1_darkcity');
    skipPortIn(s1);
    const boss1 = s1.enemies.find((e) => e.isBoss)!;
    s1.player.powerCharge = s1.player.powerChargeRequired;
    s1.player.x = boss1.x;
    s1.player.y = boss1.y;
    let fenrirKilledByTrample = false;
    for (let t = 0; t < 300; t++) {
      const b = s1.enemies.find((e) => e.isBoss);
      if (!b) {
        fenrirKilledByTrample = true;
        break;
      }
      stepSim(s1, {
        ...createNeutralInput(),
        powerPressed: t === 0,
        moveX: Math.sign(b.x - s1.player.x),
        moveY: Math.sign(b.y - s1.player.y),
      });
    }
    expect(fenrirKilledByTrample).toBe(false);

    // 4209: Stellan Wrecking Frenzy cannot solo-erase both Fenrir phases in < 5.5s
    const s2 = createInitialSimState(4209, 'stellan');
    enterNode(s2, 'act1_darkcity');
    skipPortIn(s2);
    const boss2 = s2.enemies.find((e) => e.isBoss)!;
    s2.player.powerCharge = s2.player.powerChargeRequired;
    s2.godMode = true;
    let fenrirKilledByFrenzy = false;
    for (let t = 0; t < 330; t++) {
      const b = s2.enemies.find((e) => e.isBoss);
      if (!b) {
        fenrirKilledByFrenzy = true;
        break;
      }
      s2.player.x = b.x - 44;
      s2.player.y = b.y;
      stepSim(s2, { ...createNeutralInput(), powerPressed: t === 0 });
    }
    expect(fenrirKilledByFrenzy).toBe(false);

    // 4210: Britta Pneumatic Dash reliably lands exactly 1 hit even during rapid SMG fire
    const s3 = createInitialSimState(4210, 'britta');
    enterNode(s3, 'act1_darkcity');
    skipPortIn(s3);
    equipWeaponByUniqueId(s3, 1028, 0);
    attachModToWeapon(s3, 'rune_reloader', 0, false);
    const boss3 = s3.enemies.find((e) => e.isBoss)!;
    s3.player.x = boss3.x - 36;
    s3.player.y = boss3.y;
    let dashHits = 0;
    for (let t = 0; t < 30; t++) {
      stepSim(s3, {
        ...createNeutralInput(),
        aimWorldX: boss3.x,
        aimWorldY: boss3.y,
        firePrimary: true,
        abilityPressed: t === 6,
        moveX: 1,
      });
      for (const ev of drainSimEvents(s3)) {
        if (ev.type === 'enemy_hit' && ev.damage >= 35) dashHits++;
      }
    }
    expect(dashHits).toBe(1);
  });

  it('[Seed 4211] leaves full-HP and full-ammo pickups intact on the floor until needed', () => {
    const s = createInitialSimState(4211, 'britta');
    enterNode(s, 'act1_canyon');
    skipPortIn(s);
    s.enemies.length = 0;
    s.map.exitUnlocked = true;
    s.pickups.length = 0;

    spawnPickup(s, 'hp', s.player.x + 18, s.player.y, { value: 25, vx: 0, vy: 0 });
    spawnPickup(s, 'ammo', s.player.x - 18, s.player.y, { value: 60, ammoType: 1, vx: 0, vy: 0 });

    for (let t = 0; t < 30; t++) {
      stepSim(s, createNeutralInput());
    }
    expect(s.pickups).toHaveLength(2);

    // Once HP & ammo drop below max, both pickups are magnetized & collected cleanly
    s.player.hp = s.player.maxHp - 20;
    s.player.ammo[1] = s.player.maxAmmo[1] - 30;
    for (let t = 0; t < 30; t++) {
      stepSim(s, createNeutralInput());
    }
    expect(s.pickups).toHaveLength(0);
    expect(s.player.hp).toBe(s.player.maxHp);
    expect(s.player.ammo[1]).toBe(s.player.maxAmmo[1]);
  });

  it('[Seeds 100000/400011] clears all leftover boss summons on boss defeat & resets Fimbulwinter per phase', () => {
    const s = createInitialSimState(100000, 'britta');
    enterNode(s, 'act2_losttemple');
    skipPortIn(s);

    const boss = s.enemies.find((e) => e.isBoss)!;
    expect(s.freezeStorm.thresholdTicks).toBe(BOSS_FREEZE_THRESHOLD_TICKS);

    // Advance storm timer in Phase 1, then trigger Phase 2 -> timer resets cleanly
    s.freezeStorm.timerTicks = 2500;
    applyDamageToEnemy(s, boss, boss.hp + 500, { forceCrit: true });
    expect(boss.bossPhase).toBe(2);
    expect(boss.aiState).toBe('phase_shift');
    expect(s.freezeStorm.timerTicks).toBe(0);

    // Storm timer stays paused during invulnerable phase_shift
    stepSim(s, createNeutralInput());
    stepSim(s, createNeutralInput());
    expect(s.freezeStorm.timerTicks).toBe(0);

    // Finish phase_shift & inject active Loki clones before final kill
    for (let t = 0; t < 70; t++) {
      stepSim(s, createNeutralInput());
    }
    s.enemies.push(createEnemyState(s, 'bodyclone', boss.x + 24, boss.y));
    s.enemies.push(createEnemyState(s, 'bodyclone', boss.x - 24, boss.y));

    applyDamageToEnemy(s, boss, boss.hp + 500, { forceCrit: true });
    const livingSummons = s.enemies.filter((e) => !e.isBoss && e.hp > 0);
    expect(livingSummons).toHaveLength(0);

    // Combat rooms retain exact DEFAULT_FREEZE_THRESHOLD_TICKS (2700)
    enterNode(s, 'act1_canyon');
    expect(s.freezeStorm.thresholdTicks).toBe(DEFAULT_FREEZE_THRESHOLD_TICKS);
  });

  it('enforces weapon/mod outlier caps, non-noop Rank-1 skills, Outcast cooldown lock & twin-replay determinism', () => {
    // 1. Weapon runtime outliers fixed without modifying oracle src/data/weapons.ts
    const calcDps = (uid: number, mods: string[] = []) => {
      const w = getWeaponDef(uid);
      const st = computeEffectiveWeaponStats(w, mods, false, {});
      const cycle = st.cooldown + (st.burstCount - 1) * st.burstCooldown;
      return {
        st,
        dps: (st.damage * st.projectileAmount * st.burstCount * 60) / Math.max(1, cycle),
      };
    };
    expect(calcDps(1054).dps).toBeLessThanOrEqual(150); // ROAD PIG tamed from 320 DPS
    expect(calcDps(1095).dps).toBeGreaterThanOrEqual(180); // PLASMA CANNON lifted from 48 DPS
    for (const uid of [1032, 1045, 1192]) {
      const w = getWeaponDef(uid);
      const { st } = calcDps(uid);
      const cycle = st.cooldown + (st.burstCount - 1) * st.burstCooldown;
      const ammoPerSec = (st.ammoCost * 60) / Math.max(1, cycle);
      const drySec = BASE_MAX_AMMO[w.ammoType] / ammoPerSec;
      expect(drySec, `Weapon #${uid} ${w.name} dry time`).toBeGreaterThanOrEqual(6.0);
    }

    // 2. Cooldown stacking floor prevents 4x crazy reloader 13.7x exploit; 0 dead mods
    const pistol = getWeaponDef(1015);
    const quadCrazy = computeEffectiveWeaponStats(
      pistol,
      ['mod_crazyreloader', 'mod_crazyreloader', 'mod_crazyreloader', 'mod_crazyreloader'],
      false,
      {},
    );
    expect(quadCrazy.cooldown).toBeGreaterThanOrEqual(pistol.cooldown * 0.38 - 1e-6);
    expect(MODS).toHaveLength(76);
    expect(WEAPONS).toHaveLength(221);

    // 3. Skill Rank-1 monotonicity (zero Rank-1 no-ops)
    expect(getSkillEffectValue({ britta_powerful_berserk: 1 }, 'berserk_damage_mult', 1.25)).toBeGreaterThan(1.25);
    expect(getSkillEffectValue({ leifi_reflecting_shield: 1 }, 'horn_shield_reflect_mult', 1.75)).toBeGreaterThan(1.75);
    expect(getSkillEffectValue({ stellan_overdrive: 1 }, 'overdrive_speed_mult', 1.15)).toBeGreaterThan(1.15);

    // 4. Leifi Horn Shield pauses ability cooldown while invulnerable (no permanent uptime)
    const leifi = createInitialSimState(4220, 'leifi');
    enterNode(leifi, 'act1_canyon');
    skipPortIn(leifi);
    stepSim(leifi, { ...createNeutralInput(), abilityPressed: true });
    expect(leifi.player.isInvulnerable).toBe(true);
    const cdAtStart = leifi.player.abilityCooldown;
    for (let t = 0; t < 30; t++) stepSim(leifi, createNeutralInput());
    expect(leifi.player.abilityCooldown).toBe(cdAtStart);

    // 5. Effective ammoCost drives Emergency Ammo safeguard (raw vs tuned ammoCost sync)
    const sDry = createInitialSimState(4225, 'britta');
    enterNode(sDry, 'act1_canyon');
    skipPortIn(sDry);
    equipWeaponByUniqueId(sDry, 1192, 0); // FIRE DRAKE: raw ammoCost=15, tuned effective ammoCost=6
    sDry.player.weapons[1] = null;
    sDry.godMode = true;
    sDry.enemies.splice(1);
    sDry.enemies[0].x = sDry.map.exitX;
    sDry.enemies[0].y = sDry.map.exitY;
    // At ammo=8 (>= tuned 6, < raw 15), weapon is NOT dry -> zero emergency drops over 380 ticks
    sDry.player.ammo[4] = 8;
    let emergencyDropsAboveTuned = 0;
    for (let t = 0; t < 380; t++) {
      stepSim(sDry, createNeutralInput());
      for (const ev of drainSimEvents(sDry)) {
        if (ev.type === 'floating_text' && ev.text === 'EMERGENCY AMMO!') emergencyDropsAboveTuned++;
      }
    }
    expect(emergencyDropsAboveTuned).toBe(0);
    // At ammo=4 (< tuned 6), weapon IS dry -> emergency drop fires reliably within 365 ticks
    sDry.player.ammo[4] = 4;
    let emergencyDropsBelowTuned = 0;
    for (let t = 0; t < 365; t++) {
      stepSim(sDry, createNeutralInput());
      for (const ev of drainSimEvents(sDry)) {
        if (ev.type === 'floating_text' && ev.text === 'EMERGENCY AMMO!') emergencyDropsBelowTuned++;
      }
    }
    expect(emergencyDropsBelowTuned).toBeGreaterThanOrEqual(1);

    // 6. Twin-replay determinism across all newly patched systems
    const replay = () => {
      const st = createInitialSimState(4299, 'trulls');
      enterNode(st, 'act1_canyon');
      skipPortIn(st);
      attachModToWeapon(st, 'rune_shield', 0, false);
      st.player.iframes = 0;
      applyDamageToPlayer(st, 15, st.player.x + 12, st.player.y);
      stepSim(st, { ...createNeutralInput(), swapWeaponPressed: true, abilityPressed: true });
      stepSim(st, { ...createNeutralInput(), swapWeaponPressed: true, firePrimary: true });
      enterNode(st, 'act0_weaponshop');
      st.player.gold = 500;
      buyShopOffer(st, 'shop_upg_max_hp');
      return hashSimState(st);
    };
    expect(replay()).toBe(replay());
  });
});
