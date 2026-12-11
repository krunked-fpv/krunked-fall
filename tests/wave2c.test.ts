// ============================================================================
// KRUNKEDFALL — Wave 2C Verification & Regression Suite
// ============================================================================
// Covers:
//   1. Packed standalone `public/art/builtin-overworld-map.png` existence,
//      PNG header validity, and exact 540x960 retro pixel dimensions.
//   2. Dedicated `wep_hammer` and `wep_hammer_gold` silhouettes inside
//      `public/art/builtin-raster-manifest.json` (distinct from `wep_axe`).
//   3. Weapon archetype routing: `AIR PISTOL` -> `wep_pistol` (not `wep_axe`),
//      sibling zero-ammo air firearms -> ranged silhouettes, and warhammers ->
//      `wep_hammer` / `wep_hammer_gold`.
//   4. Overworld map anchors, state/edge classification & strict pulse rules
//      across all 45 nodes (Acts 0–III) with zero legacy SVG continent clipart
//      or right-hand SaaS sidebar/mini-scroll regressions.

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { selectWeaponArchetypeKey } from '../src/assets/index.js';
import { OVERWORLD_NODES, WEAPONS } from '../src/data/index.js';
import {
  OVERWORLD_ACT_MAP_SRCS,
  OVERWORLD_MAP_ANCHORS,
  classifyOverworldEdgeState,
  classifyOverworldNodeState,
  getOverworldEdgeStyle,
  getOverworldMapAct,
  shouldPulseOverworldNode,
  type OverworldMapAct,
} from '../src/ui/overworldUi.js';

const ROOT = process.cwd();
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

describe('Wave 2C — Full-Bleed Pixel-Art Overworld, Norse UI Shell & Micro-Nits', () => {
  it('ships valid 640x360 panoramic Act I-III overworld PNG assets (retiring legacy 9:16 map)', () => {
    for (const act of [1, 2, 3] as const satisfies readonly OverworldMapAct[]) {
      const fileName = `builtin-overworld-act${act}.png`;
      const mapPath = path.resolve(ROOT, 'public/art', fileName);
      expect(fs.existsSync(mapPath), `Missing ${fileName}`).toBe(true);
      const buf = fs.readFileSync(mapPath);
      expect(buf.length).toBeGreaterThan(1024);
      expect(buf.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
      expect(buf.toString('ascii', 12, 16)).toBe('IHDR');
      expect(buf.readUInt32BE(16)).toBe(640);
      expect(buf.readUInt32BE(20)).toBe(360);
      expect(OVERWORLD_ACT_MAP_SRCS[act]).toContain(fileName);
    }
    expect(fs.existsSync(path.resolve(ROOT, 'public/art/builtin-overworld-map.png'))).toBe(false);
  });

  it('packs dedicated wep_hammer and wep_hammer_gold silhouettes distinct from wep_axe', () => {
    const manifestPath = path.resolve(ROOT, 'public/art/builtin-raster-manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
      sprites: Record<string, { width: number; height: number; frames: Array<{ srcW: number; srcH: number }> }>;
    };
    const hammer = manifest.sprites.wep_hammer;
    const hammerGold = manifest.sprites.wep_hammer_gold;
    const axe = manifest.sprites.wep_axe;

    expect(hammer).toBeDefined();
    expect(hammerGold).toBeDefined();
    expect(hammer.frames.length).toBeGreaterThanOrEqual(1);
    expect(hammerGold.frames.length).toBeGreaterThanOrEqual(1);
    expect(hammer.width).toBe(hammerGold.width);
    expect(hammer.height).toBe(hammerGold.height);
    expect(hammer.width !== axe.width || hammer.height !== axe.height).toBe(true);
  });

  it('routes AIR PISTOL to wep_pistol and warhammers to wep_hammer', () => {
    const airPistol = WEAPONS.find((w) => w.name === 'AIR PISTOL');
    expect(airPistol).toBeDefined();
    expect(
      selectWeaponArchetypeKey(airPistol!.ammoType, airPistol!.class, airPistol!.uniqueId, false, airPistol!.name),
    ).toBe('wep_pistol');
    expect(
      selectWeaponArchetypeKey(airPistol!.ammoType, airPistol!.class, airPistol!.uniqueId, false),
    ).toBe('wep_pistol');
    expect(
      selectWeaponArchetypeKey(airPistol!.ammoType, airPistol!.class, airPistol!.uniqueId, true),
    ).toBe('wep_pistol_gold');

    const airRifle = WEAPONS.find((w) => w.name === 'AIR RIFLE');
    const airMinigun = WEAPONS.find((w) => w.name === 'AIR MINIGUN');
    const airCannon = WEAPONS.find((w) => w.name === 'AIR CANNON');
    if (airRifle) {
      expect(selectWeaponArchetypeKey(airRifle.ammoType, airRifle.class, airRifle.uniqueId, false)).toBe('wep_rifle');
    }
    if (airMinigun) {
      expect(selectWeaponArchetypeKey(airMinigun.ammoType, airMinigun.class, airMinigun.uniqueId, false)).toBe('wep_minigun');
    }
    if (airCannon) {
      expect(selectWeaponArchetypeKey(airCannon.ammoType, airCannon.class, airCannon.uniqueId, false)).toBe('wep_rocket');
    }

    const warhammers = WEAPONS.filter(
      (w) => w.class === 1 && /HAMMER/i.test(w.name),
    );
    expect(warhammers.length).toBeGreaterThanOrEqual(2);
    for (const wh of warhammers) {
      expect(selectWeaponArchetypeKey(wh.ammoType, wh.class, wh.uniqueId, false, wh.name)).toBe('wep_hammer');
      expect(selectWeaponArchetypeKey(wh.ammoType, wh.class, wh.uniqueId, false)).toBe('wep_hammer');
      expect(selectWeaponArchetypeKey(wh.ammoType, wh.class, wh.uniqueId, true)).toBe('wep_hammer_gold');
    }
  });

  it('anchors and classifies all 45 Overworld nodes across the 4 pixel-art terrain bands with zero SVG terrain clipart', () => {
    expect(OVERWORLD_NODES).toHaveLength(45);
    const cleared = new Set(['act0_hub']);
    const unlocked = new Set(['act0_hub', 'act0_weaponshop', 'act0_easytraining', 'act1_canyon']);

    const byMapAct = new Map<OverworldMapAct, Array<{ id: string; nx: number; ny: number }>>();
    for (const node of OVERWORLD_NODES) {
      const anchor = OVERWORLD_MAP_ANCHORS[node.id];
      expect(anchor, `Missing map anchor for ${node.id}`).toBeDefined();
      const [nx, ny] = anchor;
      expect(nx).toBeGreaterThanOrEqual(0.12);
      expect(nx).toBeLessThanOrEqual(0.90);
      expect(ny).toBeGreaterThanOrEqual(0.14);
      expect(ny).toBeLessThanOrEqual(0.84);
      const mapAct = getOverworldMapAct(node.act);
      const list = byMapAct.get(mapAct) ?? [];
      list.push({ id: node.id, nx, ny });
      byMapAct.set(mapAct, list);

      const st = classifyOverworldNodeState(node.id, cleared, unlocked);
      expect(['completed', 'reachable', 'locked']).toContain(st);
      expect(shouldPulseOverworldNode(node.id, st, 'act1_canyon')).toBe(node.id === 'act1_canyon');
    }

    // Verify West -> East progression within each panoramic Act island
    expect(OVERWORLD_MAP_ANCHORS.act0_hub[0]).toBeLessThan(OVERWORLD_MAP_ANCHORS.act1_canyon[0]);
    expect(OVERWORLD_MAP_ANCHORS.act1_canyon[0]).toBeLessThan(OVERWORLD_MAP_ANCHORS.act1_darkcity[0]);
    expect(OVERWORLD_MAP_ANCHORS.act2_forest[0]).toBeLessThan(OVERWORLD_MAP_ANCHORS.act2_helheim[0]);
    expect(OVERWORLD_MAP_ANCHORS.act3_ashwastes[0]).toBeLessThan(OVERWORLD_MAP_ANCHORS.act3_shrine[0]);

    // Verify generous spacing across every pair of nodes on the same Act map
    for (const [mapAct, coords] of byMapAct.entries()) {
      for (let i = 0; i < coords.length; i++) {
        for (let j = i + 1; j < coords.length; j++) {
          const d = Math.hypot(coords[i].nx - coords[j].nx, coords[i].ny - coords[j].ny);
          expect(
            d,
            `Act ${mapAct} pins too close: ${coords[i].id} and ${coords[j].id} (${(d * 100).toFixed(2)}%)`,
          ).toBeGreaterThanOrEqual(0.075);
        }
      }
    }

    // Edge classification & trail tokens stay valid
    expect(classifyOverworldEdgeState('act0_hub', 'act1_canyon', cleared, unlocked)).toBe('unlocked');
    expect(classifyOverworldEdgeState('act1_canyon', 'act1_sewer', cleared, unlocked)).toBe('locked');
    expect(getOverworldEdgeStyle('completed').stroke).toBe('#3df299');
    expect(getOverworldEdgeStyle('unlocked').visible).toBe(true);
    expect(getOverworldEdgeStyle('locked').visible).toBe(true);

    // Ensure legacy SVG continent clipart & bloated sidebar/mini-scroll stay removed
    const src = fs.readFileSync(path.resolve(ROOT, 'src/ui/overworldUi.ts'), 'utf8');
    expect(src).not.toContain('kf-biome-continent');
    expect(src).not.toContain('renderMesa');
    expect(src).not.toContain('renderVolcanicPeak');
    expect(src).not.toContain('kf-overworld-sidebar');
    expect(src).not.toContain('kf-overworld-mini-scroll');
  });
});
