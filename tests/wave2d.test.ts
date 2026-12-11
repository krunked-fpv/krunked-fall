// ============================================================================
// KRUNKEDFALL — Wave 2D Verification & Regression Suite
// ============================================================================
// Covers:
//   1. All three panoramic 16:9 Act map PNGs (`builtin-overworld-act{1,2,3}.png`)
//      exist with valid PNG headers and exact 640x360 pixel dimensions.
//   2. All 45 Overworld nodes are mapped across Acts I-III inside safe UI-clear
//      vertical bounds (y in [14%, 84%]) with >= 7.5% pairwise Euclidean spacing,
//      West -> East landmark progression, and cross-Act directional traversal.
//   3. Zero-ammo air firearms display `AIR` via `getWeaponAmmoLabel()` while
//      true melee weapons retain `MELEE` (and compact `MEL`).
//   4. `grantValidatedMod()` (backing `DebugBridge.grantMod()`) rejects unknown
//      mod IDs without polluting `player.backpackMods` and accepts valid IDs.

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { grantValidatedMod } from '../src/app/gameApp.js';
import { MODS, OVERWORLD_NODES, WEAPONS, getWeaponAmmoLabel } from '../src/data/index.js';
import { createInitialSimState } from '../src/sim/index.js';
import {
  OVERWORLD_ACT_MAP_SRCS,
  OVERWORLD_MAP_ANCHORS,
  OVERWORLD_MAP_HEIGHT,
  OVERWORLD_MAP_WIDTH,
  findDirectionalOverworldNeighbor,
  getOverworldMapAct,
  type OverworldMapAct,
} from '../src/ui/overworldUi.js';

const ROOT = process.cwd();
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

describe('Wave 2D — 3-Act Panoramic Overworld Maps & Wave 2C Hygiene', () => {
  it('ships builtin-overworld-act1/2/3.png with exact 640x360 PNG headers', () => {
    expect(OVERWORLD_MAP_WIDTH).toBe(640);
    expect(OVERWORLD_MAP_HEIGHT).toBe(360);

    for (const act of [1, 2, 3] as const satisfies readonly OverworldMapAct[]) {
      const fileName = `builtin-overworld-act${act}.png`;
      const fullPath = path.resolve(ROOT, 'public/art', fileName);
      expect(fs.existsSync(fullPath), `Missing ${fileName}`).toBe(true);
      const buf = fs.readFileSync(fullPath);
      expect(buf.length).toBeGreaterThan(4096);
      expect(buf.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
      expect(buf.toString('ascii', 12, 16)).toBe('IHDR');
      expect(buf.readUInt32BE(16)).toBe(640);
      expect(buf.readUInt32BE(20)).toBe(360);
      expect(OVERWORLD_ACT_MAP_SRCS[act]).toBe(`./art/${fileName}`);
    }

    // Legacy vertical 9:16 map should be removed
    expect(fs.existsSync(path.resolve(ROOT, 'public/art/builtin-overworld-map.png'))).toBe(false);
  });

  it('maps all 45 nodes cleanly across Acts I-III inside safe UI bounds with >= 7.5% separation', () => {
    expect(OVERWORLD_NODES).toHaveLength(45);
    expect(Object.keys(OVERWORLD_MAP_ANCHORS)).toHaveLength(45);

    const groups: Record<OverworldMapAct, Array<{ id: string; nx: number; ny: number }>> = {
      1: [],
      2: [],
      3: [],
    };

    for (const node of OVERWORLD_NODES) {
      const anchor = OVERWORLD_MAP_ANCHORS[node.id];
      expect(anchor, `Missing anchor for ${node.id}`).toBeDefined();
      const [nx, ny] = anchor;
      expect(nx, `${node.id} x out of bounds`).toBeGreaterThanOrEqual(0.1);
      expect(nx, `${node.id} x out of bounds`).toBeLessThanOrEqual(0.9);
      expect(ny, `${node.id} y overlaps HUD/banner`).toBeGreaterThanOrEqual(0.14);
      expect(ny, `${node.id} y overlaps HUD/banner`).toBeLessThanOrEqual(0.84);
      groups[getOverworldMapAct(node.act)].push({ id: node.id, nx, ny });
    }

    expect(groups[1]).toHaveLength(20); // Act 0 (5) + Act I (15)
    expect(groups[2]).toHaveLength(13); // Act II (13)
    expect(groups[3]).toHaveLength(12); // Act III (12)

    for (const act of [1, 2, 3] as const satisfies readonly OverworldMapAct[]) {
      const nodes = groups[act];
      for (let i = 0; i < nodes.length; i++) {
        for (let j = i + 1; j < nodes.length; j++) {
          const dist = Math.hypot(nodes[i].nx - nodes[j].nx, nodes[i].ny - nodes[j].ny);
          expect(
            dist,
            `Act ${act} overlap risk: ${nodes[i].id} <-> ${nodes[j].id} (${(dist * 100).toFixed(2)}%)`,
          ).toBeGreaterThanOrEqual(0.075);
        }
      }
    }

    // Cross-Act directional traversal crosses cleanly West <-> East between islands
    const eastFromAct1 = findDirectionalOverworldNeighbor('act1_darkcity', 1, 0);
    expect(eastFromAct1).toBeTruthy();
    expect(getOverworldMapAct(OVERWORLD_NODES.find((n) => n.id === eastFromAct1)!.act)).toBe(2);

    const westFromAct2 = findDirectionalOverworldNeighbor('act2_forest', -1, 0);
    expect(westFromAct2).toBeTruthy();
    expect(getOverworldMapAct(OVERWORLD_NODES.find((n) => n.id === westFromAct2)!.act)).toBe(1);

    const eastFromAct2 = findDirectionalOverworldNeighbor('act2_helheim', 1, 0);
    expect(eastFromAct2).toBeTruthy();
    expect(getOverworldMapAct(OVERWORLD_NODES.find((n) => n.id === eastFromAct2)!.act)).toBe(3);

    const westFromAct3 = findDirectionalOverworldNeighbor('act3_ashwastes', -1, 0);
    expect(westFromAct3).toBeTruthy();
    expect(getOverworldMapAct(OVERWORLD_NODES.find((n) => n.id === westFromAct3)!.act)).toBe(2);
  });

  it('labels zero-ammo air firearms as AIR while keeping melee weapons as MELEE / MEL', () => {
    for (const name of ['AIR PISTOL', 'AIR RIFLE', 'AIR CANNON', 'AIR MINIGUN']) {
      const weapon = WEAPONS.find((w) => w.name === name);
      expect(weapon, `Missing ${name}`).toBeDefined();
      expect(weapon!.class).toBe(0);
      expect(weapon!.ammoType).toBe(0);
      expect(getWeaponAmmoLabel(weapon!)).toBe('AIR');
      expect(getWeaponAmmoLabel(weapon!, true)).toBe('AIR');
    }

    const meleeWeapons = WEAPONS.filter((w) => w.class === 1 && w.ammoType === 0);
    expect(meleeWeapons.length).toBeGreaterThan(5);
    for (const melee of meleeWeapons) {
      expect(getWeaponAmmoLabel(melee)).toBe('MELEE');
      expect(getWeaponAmmoLabel(melee, true)).toBe('MEL');
    }

    const bulletWeapon = WEAPONS.find((w) => w.ammoType === 1);
    expect(bulletWeapon).toBeDefined();
    expect(getWeaponAmmoLabel(bulletWeapon!)).toBe('BULLETS');
    expect(getWeaponAmmoLabel(bulletWeapon!, true)).toBe('BUL');
  });

  it('rejects unknown mod IDs in grantValidatedMod without polluting backpackMods', () => {
    const state = createInitialSimState(4242, 'britta');
    const before = [...state.player.backpackMods];
    expect(grantValidatedMod(state, 'not_a_real_mod', false)).toBe(false);
    expect(grantValidatedMod(state, 'not_a_real_mod', true)).toBe(false);
    expect(grantValidatedMod(state, '', false)).toBe(false);
    expect(state.player.backpackMods).toEqual(before);

    const validModId = MODS[0].id;
    expect(grantValidatedMod(state, validModId, false)).toBe(true);
    expect(state.player.backpackMods).toContain(validModId);
  });
});
