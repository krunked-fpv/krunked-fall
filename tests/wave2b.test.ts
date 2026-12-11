// ============================================================================
// KRUNKEDFALL — Wave 2B Verification & Regression Suite
// ============================================================================
// Covers:
//   1. Overworld node state classification (completed vs. reachable vs. locked),
//      path visibility rules across Acts 0–III, and strict pulse hierarchy.
//   2. Krunked Throne Arena monolith layout, Phase 1 -> Phase 2 transition
//      (`Corrupted Krunked`), flame lane / reticle artillery / sweeping beam
//      event emission, radial loot fountain + `END RUN` hatch unlock on defeat,
//      and bit-identical determinism across twin seeds.
//   3. Run Summary kill-tier tally (`normal / elite / legendary / boss`) and
//      deduplicated individual unlock reveal card generation.
//   4. Sword weapon archetype mapping (`FROST SWORD`, `GREATSWORD`, and blade
//      weapons resolve to sword/greatsword sprite keys — never `wep_axe`),
//      distinct 1x raster atlas geometry vs. `wep_axe`, and distinct mod
//      category emblem icons & colors across all 6 mod categories.

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ModDef, SimEvent } from '../src/contracts/index.js';
import {
  selectWeaponArchetypeKey,
  buildBuiltinPackPages,
  getBuiltinPackManifest,
} from '../src/assets/index.js';
import {
  ENEMIES,
  OVERWORLD_NODES,
  WEAPONS,
  getBossDef,
  getEnemyDef,
} from '../src/data/index.js';
import {
  applyDamageToEnemy,
  classifyEnemyKillTier,
  createEnemyState,
  createInitialSimState,
  createNeutralInput,
  drainSimEvents,
  enterNode,
  hashSimState,
  spawnBossById,
  stepSim,
  transitionBossToPhase2,
  verifyMapConnectivity,
} from '../src/sim/index.js';
import {
  MOD_CATEGORY_VISUALS,
  getModCategoryVisual,
  renderModCategoryEmblem,
} from '../src/ui/icons.js';
import {
  classifyOverworldEdgeState,
  classifyOverworldNodeState,
  getOverworldEdgeStyle,
  shouldPulseOverworldNode,
} from '../src/ui/overworldUi.js';
import {
  buildRunUnlockReveals,
  buildSampleRunUnlockReveals,
  computeRunSummaryTally,
} from '../src/ui/overlays.js';

describe('Wave 2B — Illustrated Norse Overworld, Krunked Finale, CRT Summary & Polish', () => {
  it('classifies Overworld nodes, edge trails & pulse hierarchy cleanly across all 45 nodes (Acts 0–III)', () => {
    expect(OVERWORLD_NODES).toHaveLength(45);
    const actsPresent = new Set(OVERWORLD_NODES.map((n) => n.act));
    expect([...actsPresent].sort()).toEqual([0, 1, 2, 3]);

    const cleared = new Set(['act0_hub', 'act1_canyon']);
    const unlocked = new Set(['act0_hub', 'act0_weaponshop', 'act0_easytraining', 'act1_canyon', 'act1_sewer']);

    expect(classifyOverworldNodeState('act0_hub', cleared, unlocked)).toBe('completed');
    expect(classifyOverworldNodeState('act1_canyon', cleared, unlocked)).toBe('completed');
    expect(classifyOverworldNodeState('act1_sewer', cleared, unlocked)).toBe('reachable');
    expect(classifyOverworldNodeState('act1_subway', cleared, unlocked)).toBe('locked');
    expect(classifyOverworldNodeState('act3_shrine', cleared, unlocked)).toBe('locked');

    // Edge classification & readable visibility across all 3 visual states
    expect(classifyOverworldEdgeState('act0_hub', 'act1_canyon', cleared, unlocked)).toBe('completed');
    expect(classifyOverworldEdgeState('act1_canyon', 'act1_sewer', cleared, unlocked)).toBe('unlocked');
    expect(classifyOverworldEdgeState('act1_sewer', 'act1_subway', cleared, unlocked)).toBe('locked');
    expect(classifyOverworldEdgeState('act2_helheim', 'act3_shrine', cleared, unlocked)).toBe('locked');

    const lockedStyle = getOverworldEdgeStyle('locked');
    const unlockedStyle = getOverworldEdgeStyle('unlocked');
    const completedStyle = getOverworldEdgeStyle('completed');

    expect(lockedStyle.visible).toBe(true);
    expect(lockedStyle.stroke.toLowerCase()).not.toBe('#26364c');
    expect(lockedStyle.dashArray).toBeTruthy();
    expect(lockedStyle.opacity).toBeGreaterThanOrEqual(0.5);
    expect(unlockedStyle.dashArray).toBeTruthy();
    expect(unlockedStyle.innerStroke).toBeTruthy();
    expect(completedStyle.dashArray).toBeNull();
    expect(completedStyle.innerStroke).toBeTruthy();

    // Strict pulse invariant: ONLY selected reachable destination pulses (never locked nodes like CANNIBAL SUBWAY)
    for (const node of OVERWORLD_NODES) {
      const st = classifyOverworldNodeState(node.id, cleared, unlocked);
      expect(shouldPulseOverworldNode(node.id, st, 'act1_sewer')).toBe(node.id === 'act1_sewer');
      expect(shouldPulseOverworldNode(node.id, st, 'act1_subway')).toBe(false);
    }
  });

  it('runs deterministic Krunked throne gauntlet, P1->P2 shift, flame lanes, artillery reticles, beams & radial END RUN defeat burst', () => {
    const runKrunkedSequence = (seed: number) => {
      const state = createInitialSimState(seed, 'britta');
      state.godMode = true;
      enterNode(state, 'act3_shrine');
      state.roomTransition = null;
      expect(verifyMapConnectivity(state.map)).toBe(true);
      expect(state.map.exitKind).toBe('end_run');
      expect(state.map.exitUnlocked).toBe(false);

      const boss = state.enemies.find((e) => e.bossId === 'krunked') ?? spawnBossById(state, 'krunked');
      const allEvents: SimEvent[] = [];
      const neutral = createNeutralInput();
      neutral.aimWorldX = boss.x;
      neutral.aimWorldY = boss.y;

      // Phase 1 choreography cycle (~220 ticks emits flame lanes, sweeping golden beam & artillery marks)
      for (let t = 0; t < 240; t++) {
        stepSim(state, neutral);
        allEvents.push(...drainSimEvents(state));
      }

      const p1Flame = allEvents.some((e) => e.type === 'boss_flame_lane' && e.bossId === 'krunked' && e.phase === 1);
      const p1Beam = allEvents.some((e) => e.type === 'boss_beam_sweep' && e.bossId === 'krunked' && e.phase === 1);
      const p1Artillery = allEvents.some((e) => e.type === 'boss_artillery_mark' && e.bossId === 'krunked' && e.phase === 1);

      // Phase 1 -> Phase 2 (Corrupted Krunked) transition
      transitionBossToPhase2(state, boss);
      const p2TransitionEvents = drainSimEvents(state);
      allEvents.push(...p2TransitionEvents);
      expect(boss.bossPhase).toBe(2);
      expect(boss.defId).toBe('boss_krunked_p2');
      expect(
        p2TransitionEvents.some(
          (e) => e.type === 'boss_phase2' && e.bossId === 'krunked' && e.name === getBossDef('krunked').phase2Name,
        ),
      ).toBe(true);

      // Exit phase_shift and execute Phase 2 patterns
      let sawP2DoubleBeam = false;
      for (let t = 0; t < 260; t++) {
        stepSim(state, neutral);
        const evs = drainSimEvents(state);
        allEvents.push(...evs);
        if ((state.bossHazards?.beams.filter((b) => b.phase2).length ?? 0) >= 2) {
          sawP2DoubleBeam = true;
        }
      }
      const p2Hash = hashSimState(state);

      const p2Flame = allEvents.some((e) => e.type === 'boss_flame_lane' && e.bossId === 'krunked' && e.phase === 2);
      const p2Beam = allEvents.some((e) => e.type === 'boss_beam_sweep' && e.bossId === 'krunked' && e.phase === 2);
      const p2Artillery = allEvents.some((e) => e.type === 'boss_artillery_mark' && e.bossId === 'krunked' && e.phase === 2);

      // Defeat Corrupted Krunked and inspect radial loot fountain + END RUN hatch unlock
      drainSimEvents(state);
      const pickupsBefore = state.pickups.length;
      applyDamageToEnemy(state, boss, boss.hp + 9999, { forceCrit: true });
      const defeatEvents = drainSimEvents(state);
      const spawnedPickups = state.pickups.slice(pickupsBefore);
      const defeatHash = hashSimState(state);

      return {
        p1Flame,
        p1Beam,
        p1Artillery,
        p2Flame,
        p2Beam,
        p2Artillery,
        sawP2DoubleBeam,
        p2Hash,
        defeatHash,
        exitUnlocked: state.map.exitUnlocked,
        exitKind: state.map.exitKind,
        screenMode: state.screenMode,
        hazardsCleared:
          (state.bossHazards?.flameLanes.length ?? 0) === 0 &&
          (state.bossHazards?.strikes.length ?? 0) === 0 &&
          (state.bossHazards?.beams.length ?? 0) === 0,
        goldCount: spawnedPickups.filter((pk) => pk.kind === 'gold').length,
        xpCount: spawnedPickups.filter((pk) => pk.kind === 'xp').length,
        weaponDrops: spawnedPickups.filter((pk) => pk.kind === 'weapon').length,
        modDrops: spawnedPickups.filter((pk) => pk.kind === 'mod').length,
        hasRadialVelocity: spawnedPickups.some((pk) => Math.hypot(pk.vx, pk.vy) >= 2.0),
        hasPortalOpen: defeatEvents.some((e) => e.type === 'portal_open'),
      };
    };

    const runA = runKrunkedSequence(424242);
    const runB = runKrunkedSequence(424242);

    expect(runA.p1Flame).toBe(true);
    expect(runA.p1Beam).toBe(true);
    expect(runA.p1Artillery).toBe(true);
    expect(runA.p2Flame).toBe(true);
    expect(runA.p2Beam).toBe(true);
    expect(runA.p2Artillery).toBe(true);
    expect(runA.sawP2DoubleBeam).toBe(true);
    expect(runA.exitUnlocked).toBe(true);
    expect(runA.exitKind).toBe('end_run');
    expect(runA.screenMode).toBe('victory');
    expect(runA.hazardsCleared).toBe(true);
    expect(runA.goldCount).toBeGreaterThanOrEqual(16);
    expect(runA.xpCount).toBeGreaterThanOrEqual(12);
    expect(runA.weaponDrops).toBeGreaterThanOrEqual(1);
    expect(runA.modDrops).toBeGreaterThanOrEqual(1);
    expect(runA.hasRadialVelocity).toBe(true);
    expect(runA.hasPortalOpen).toBe(true);

    // Identical twin-seed replay hashes
    expect(runA.p2Hash).toBe(runB.p2Hash);
    expect(runA.defeatHash).toBe(runB.defeatHash);
  });

  it('tracks Run Summary kill-tier breakdown (normal/elite/legendary/boss) & builds deduplicated unlock reveal cards', () => {
    const state = createInitialSimState(777, 'leifi');
    enterNode(state, 'act1_canyon');
    state.enemies = [];

    const normalDef = ENEMIES.find((e) => !e.isBoss && classifyEnemyKillTier(e) === 'normal')!;
    const eliteDef = ENEMIES.find((e) => !e.isBoss && classifyEnemyKillTier(e) === 'elite')!;
    const legendaryDef = ENEMIES.find((e) => !e.isBoss && classifyEnemyKillTier(e) === 'legendary')!;
    expect(normalDef).toBeDefined();
    expect(eliteDef).toBeDefined();
    expect(legendaryDef).toBeDefined();

    const spawnAndSlay = (defId: string) => {
      const e = createEnemyState(state, defId, state.player.x + 48, state.player.y);
      state.enemies.push(e);
      applyDamageToEnemy(state, e, e.hp + 9999, { forceCrit: true });
    };

    spawnAndSlay(normalDef.id);
    spawnAndSlay(normalDef.id);
    spawnAndSlay(eliteDef.id);
    spawnAndSlay(legendaryDef.id);

    const fenrir = spawnBossById(state, 'fenrir');
    transitionBossToPhase2(state, fenrir);
    fenrir.aiState = 'chase';
    applyDamageToEnemy(state, fenrir, fenrir.hp + 9999, { forceCrit: true });

    expect(classifyEnemyKillTier(getEnemyDef('boss_krunked_p2'))).toBe('boss');

    const tally = computeRunSummaryTally(state);
    expect(tally.normal).toBe(2);
    expect(tally.elite).toBe(1);
    expect(tally.legendary).toBe(1);
    expect(tally.boss).toBe(1);
    expect(tally.totalKills).toBe(5);

    const frostSword = WEAPONS.find((w) => w.name === 'FROST SWORD')!;
    const unlocks = buildRunUnlockReveals({
      weaponIds: [frostSword.uniqueId, frostSword.uniqueId],
      memoryBossIds: ['krunked'],
      outcastIds: ['hilda'],
      skinIds: ['krunkedslayer', 'krunkedslayer'],
    });
    expect(unlocks).toHaveLength(4);
    expect(unlocks[0].banner).toBe('NEW WEAPON UNLOCKED!');
    expect(unlocks[0].title).toBe('FROST SWORD');
    expect(unlocks[1].banner).toBe('NEW MEMORY FRAGMENT UNLOCKED!');
    expect(unlocks[2].banner).toBe('NEW OUTCAST UNLOCKED!');
    expect(unlocks[3].banner).toBe('NEW SKIN UNLOCKED!');

    const sample = buildSampleRunUnlockReveals('britta');
    expect(sample.some((u) => u.kind === 'weapon' && u.banner === 'NEW WEAPON UNLOCKED!')).toBe(true);
    expect(sample.some((u) => u.kind === 'memory' && u.banner === 'NEW MEMORY FRAGMENT UNLOCKED!')).toBe(true);
  });

  it('maps sword melee weapons to crisp sword silhouettes (not axe) and gives all 6 mod categories distinct icons & colors', () => {
    const frostSword = WEAPONS.find((w) => w.name === 'FROST SWORD')!;
    const greatsword = WEAPONS.find((w) => w.name === 'GREATSWORD')!;
    const shortsword = WEAPONS.find((w) => w.name === 'SHORTSWORD')!;
    const gasBlade = WEAPONS.find((w) => w.name === 'GASOLINE BLADE')!;
    expect(frostSword).toBeDefined();
    expect(greatsword).toBeDefined();

    // Works both with explicit name AND via uniqueId registry lookup
    expect(selectWeaponArchetypeKey(frostSword.ammoType, frostSword.class, frostSword.uniqueId, false, frostSword.name)).toBe('wep_sword');
    expect(selectWeaponArchetypeKey(frostSword.ammoType, frostSword.class, frostSword.uniqueId, false)).toBe('wep_sword');
    expect(selectWeaponArchetypeKey(frostSword.ammoType, frostSword.class, frostSword.uniqueId, true)).toBe('wep_sword_gold');
    expect(selectWeaponArchetypeKey(greatsword.ammoType, greatsword.class, greatsword.uniqueId, false, greatsword.name)).toBe('wep_greatsword');
    expect(selectWeaponArchetypeKey(greatsword.ammoType, greatsword.class, greatsword.uniqueId, false)).toBe('wep_greatsword');
    expect(selectWeaponArchetypeKey(shortsword.ammoType, shortsword.class, shortsword.uniqueId, false)).toBe('wep_sword');
    expect(selectWeaponArchetypeKey(gasBlade.ammoType, gasBlade.class, gasBlade.uniqueId, false)).toBe('wep_sword');

    // Procedural fallback sprite sheet registers both sword & greatsword
    const manifest = getBuiltinPackManifest();
    const { pages } = buildBuiltinPackPages();
    expect(manifest.sprites.wep_sword).toBeDefined();
    expect(manifest.sprites.wep_greatsword).toBeDefined();
    expect(pages.length).toBeGreaterThan(0);

    // Packed static 1x raster manifest gives sword & greatsword elongated blade proportions distinct from battle axe
    const rasterManifestPath = path.resolve(process.cwd(), 'public/art/builtin-raster-manifest.json');
    const raster = JSON.parse(fs.readFileSync(rasterManifestPath, 'utf8')) as {
      sprites: Record<string, { width: number; height: number }>;
    };
    const swordMeta = raster.sprites.wep_sword;
    const greatMeta = raster.sprites.wep_greatsword;
    const axeMeta = raster.sprites.wep_axe;
    expect(swordMeta.width / swordMeta.height).toBeGreaterThan(2.0);
    expect(greatMeta.width / greatMeta.height).toBeGreaterThan(2.0);
    expect(swordMeta.width !== axeMeta.width || swordMeta.height !== axeMeta.height).toBe(true);

    // Distinct icon & color for all 6 weapon mod categories
    const categories: ModDef['category'][] = ['trigger', 'barrel', 'mag', 'rune', 'defense', 'utility'];
    expect(Object.keys(MOD_CATEGORY_VISUALS).sort()).toEqual([...categories].sort());
    const icons = new Set(categories.map((c) => getModCategoryVisual(c).icon));
    const colors = new Set(categories.map((c) => getModCategoryVisual(c).color));
    expect(icons.size).toBe(6);
    expect(colors.size).toBe(6);
    for (const cat of categories) {
      const html = renderModCategoryEmblem(cat, 20, 2);
      expect(html).toContain(`data-mod-category="${cat}"`);
      expect(html).toContain('<svg');
    }
  });
});
