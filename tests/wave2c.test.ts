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
  OVERWORLD_MAP_ANCHORS,
  OVERWORLD_MAP_SRC,
  classifyOverworldEdgeState,
  classifyOverworldNodeState,
  getOverworldEdgeStyle,
  shouldPulseOverworldNode,
} from '../src/ui/overworldUi.js';

const ROOT = process.cwd();
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

describe('Wave 2C — Full-Bleed Pixel-Art Overworld, Norse UI Shell & Micro-Nits', () => {
  it('ships a non-empty valid 540x960 builtin-overworld-map.png asset', () => {
    const mapPath = path.resolve(ROOT, 'public/art/builtin-overworld-map.png');
    expect(fs.existsSync(mapPath)).toBe(true);
    const buf = fs.readFileSync(mapPath);
    expect(buf.length).toBeGreaterThan(1024);
    expect(buf.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
    expect(buf.toString('ascii', 12, 16)).toBe('IHDR');
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    expect(width).toBe(540);
    expect(height).toBe(960);
    expect(OVERWORLD_MAP_SRC).toContain('builtin-overworld-map.png');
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

    const coords: Array<{ id: string; px: number; py: number; act: number }> = [];
    for (const node of OVERWORLD_NODES) {
      const anchor = OVERWORLD_MAP_ANCHORS[node.id];
      expect(anchor, `Missing map anchor for ${node.id}`).toBeDefined();
      const [nx, ny] = anchor;
      expect(nx).toBeGreaterThanOrEqual(0.12);
      expect(nx).toBeLessThanOrEqual(0.90);
      expect(ny).toBeGreaterThanOrEqual(0.12);
      expect(ny).toBeLessThanOrEqual(0.92);
      coords.push({ id: node.id, px: nx * 540, py: ny * 960, act: node.act });

      const st = classifyOverworldNodeState(node.id, cleared, unlocked);
      expect(['completed', 'reachable', 'locked']).toContain(st);
      expect(shouldPulseOverworldNode(node.id, st, 'act1_canyon')).toBe(node.id === 'act1_canyon');
    }

    // Verify vertical terrain band progression (Act III north -> Act 0 south)
    expect(OVERWORLD_MAP_ANCHORS.act3_shrine[1]).toBeLessThan(OVERWORLD_MAP_ANCHORS.act2_losttemple[1]);
    expect(OVERWORLD_MAP_ANCHORS.act2_helheim[1]).toBeLessThan(OVERWORLD_MAP_ANCHORS.act1_jotunheim[1]);
    expect(OVERWORLD_MAP_ANCHORS.act1_canyon[1]).toBeLessThan(OVERWORLD_MAP_ANCHORS.act0_hub[1]);

    // Verify generous spacing across all node pairs on 540x960 grid (no overlapping pins)
    for (let i = 0; i < coords.length; i++) {
      for (let j = i + 1; j < coords.length; j++) {
        const d = Math.hypot(coords[i].px - coords[j].px, coords[i].py - coords[j].py);
        expect(d, `Pins too close: ${coords[i].id} and ${coords[j].id} (${d.toFixed(1)}px)`).toBeGreaterThanOrEqual(36);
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
