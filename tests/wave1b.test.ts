import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  LOGICAL_HEIGHT,
  LOGICAL_WIDTH,
  type PackManifest,
} from '../src/contracts/index.js';
import {
  WEAPON_ARCHETYPE_KEYS,
  getBuiltinPackManifest,
} from '../src/assets/index.js';
import {
  PackManager,
  WebGL2Renderer,
  computeEnemyHpFillWidth,
  computeRenderCamera,
} from '../src/render/index.js';
import { createInitialSimState, spawnBossById } from '../src/sim/index.js';
import {
  bindSpritePreviewPackManager,
  getSpritePreviewVersion,
} from '../src/ui/spritePreview.js';

const ROOT = process.cwd();
const ART_DIR = path.join(ROOT, 'public', 'art');
const MANIFEST_PATH = path.join(ART_DIR, 'builtin-raster-manifest.json');
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const BANNED_BRAND_RE = new RegExp(['o', 'd', 'i', 'n'].join(''), 'i');

function readManifest(): { raw: string; manifest: PackManifest & { padding?: number } } {
  const raw = fs.readFileSync(MANIFEST_PATH, 'utf8');
  return { raw, manifest: JSON.parse(raw) as PackManifest & { padding?: number } };
}

describe('Wave 1B — Built-In 1x Raster PNG Art Pack Manifest', () => {
  it('loads cleanly, passes brand firewall, and backs every page with valid PNG dimensions', () => {
    expect(fs.existsSync(MANIFEST_PATH)).toBe(true);
    const { raw, manifest } = readManifest();
    expect(BANNED_BRAND_RE.test(raw)).toBe(false);
    expect(manifest.packType).toBe('builtin');
    expect(manifest.logicalWidth).toBe(LOGICAL_WIDTH);
    expect(manifest.logicalHeight).toBe(LOGICAL_HEIGHT);
    expect(manifest.padding).toBeGreaterThanOrEqual(2);
    expect(manifest.pages.length).toBe(manifest.pageCount);
    expect(manifest.pages.length).toBeGreaterThanOrEqual(2);

    for (const page of manifest.pages) {
      const fullPath = path.join(ART_DIR, page.file);
      expect(fs.existsSync(fullPath), `missing ${page.file}`).toBe(true);
      const buf = fs.readFileSync(fullPath);
      expect(buf.subarray(0, 8).equals(PNG_SIG), `invalid PNG sig for ${page.file}`).toBe(true);
      expect(buf.readUInt32BE(16)).toBe(page.width);
      expect(buf.readUInt32BE(20)).toBe(page.height);
    }
  });

  it('contains exact 640x360 title_vista_px, all 8 Outcasts, and all 12 Boss forms', () => {
    const { manifest } = readManifest();
    const vista = manifest.sprites.title_vista_px;
    expect(vista).toBeDefined();
    expect(vista.width).toBe(640);
    expect(vista.height).toBe(360);
    expect(vista.frames).toHaveLength(1);

    const outcasts = [
      'outcast_britta',
      'outcast_leifi',
      'outcast_gustaf',
      'outcast_einar',
      'outcast_gunilla',
      'outcast_trulls',
      'outcast_stellan',
      'outcast_hilda',
    ];
    for (const key of outcasts) {
      const sp = manifest.sprites[key];
      expect(sp, `missing ${key}`).toBeDefined();
      expect(sp.width).toBe(36);
      expect(sp.height).toBe(36);
      expect(sp.originX).toBe(18);
      expect(sp.originY).toBe(34);
      expect(sp.frames).toHaveLength(4);
    }

    const bosses = ['fenrir', 'skadi', 'loki_body', 'hel', 'surtur', 'krunked'];
    for (const boss of bosses) {
      for (const phase of ['p1', 'p2'] as const) {
        const key = `boss_${boss}_${phase}`;
        const sp = manifest.sprites[key];
        expect(sp, `missing ${key}`).toBeDefined();
        expect(sp.width).toBeGreaterThan(0);
        expect(sp.height).toBeGreaterThanOrEqual(56);
        expect(sp.frames).toHaveLength(4);
      }
    }
    expect(manifest.logicalAliases.boss_loki_p1).toBe('boss_loki_body_p1');
    expect(manifest.logicalAliases.boss_loki_p2).toBe('boss_loki_body_p2');
  });

  it('maps core enemies, all weapon archetypes + gold, calibrated props, and Hub shrines', () => {
    const { manifest } = readManifest();
    const coreEnemies = [
      'enemy_bandit',
      'enemy_turret',
      'enemy_viking',
      'enemy_roach',
      'enemy_robot',
      'enemy_skeleton',
      'enemy_snowman',
      'enemy_flier',
      'enemy_default',
      'enemy_trooper',
      'enemy_giant',
      'enemy_bomber',
    ];
    for (const key of coreEnemies) {
      const sp = manifest.sprites[key];
      expect(sp, `missing ${key}`).toBeDefined();
      expect(sp.width).toBeGreaterThan(0);
      expect(sp.height).toBeGreaterThan(0);
      expect(sp.frames).toHaveLength(4);
    }

    for (const key of WEAPON_ARCHETYPE_KEYS) {
      for (const variant of [key, `${key}_gold`]) {
        const sp = manifest.sprites[variant];
        expect(sp, `missing ${variant}`).toBeDefined();
        expect(sp.width).toBeGreaterThan(0);
        expect(sp.height).toBeGreaterThan(0);
        expect(sp.originX).toBeGreaterThan(0);
        expect(sp.originX).toBeLessThan(sp.width);
        expect(sp.originY).toBeGreaterThan(0);
        expect(sp.originY).toBeLessThan(sp.height);
      }
    }

    const car = manifest.sprites.prop_rusted_car;
    const chest = manifest.sprites.pickup_chest;
    const barrel = manifest.sprites.prop_barrel;
    expect(car).toBeDefined();
    expect(chest).toBeDefined();
    expect(barrel).toBeDefined();
    expect(car.width).toBeGreaterThanOrEqual(48);
    expect(car.height).toBeGreaterThanOrEqual(24);
    expect(car.width).toBeGreaterThan(chest.width);
    expect(car.width).toBeGreaterThan(barrel.width);
    expect(chest.frames).toHaveLength(2);

    for (const hubKey of ['hub_loki', 'hub_yggdrasil', 'hub_jotunn']) {
      const sp = manifest.sprites[hubKey];
      expect(sp, `missing ${hubKey}`).toBeDefined();
      expect(sp.height).toBeGreaterThanOrEqual(38);
      expect(sp.frames.length).toBeGreaterThanOrEqual(2);
    }
    expect(manifest.logicalAliases.hub_jotunn_matic).toBe('hub_jotunn');
  });

  it('packs atlas page 0 rects within page bounds with at least 2 px padding between rects', () => {
    const { manifest } = readManifest();
    const page0 = manifest.pages[0];
    const rects: Array<{ name: string; x: number; y: number; w: number; h: number }> = [];
    for (const [name, sp] of Object.entries(manifest.sprites)) {
      sp.frames.forEach((f, idx) => {
        if (f.page !== 0) return;
        expect(f.srcX).toBeGreaterThanOrEqual(2);
        expect(f.srcY).toBeGreaterThanOrEqual(2);
        expect(f.srcX + f.srcW + 2).toBeLessThanOrEqual(page0.width);
        expect(f.srcY + f.srcH + 2).toBeLessThanOrEqual(page0.height);
        rects.push({ name: `${name}#${idx}`, x: f.srcX, y: f.srcY, w: f.srcW, h: f.srcH });
      });
    }
    for (let i = 0; i < rects.length; i++) {
      const a = rects[i];
      for (let j = i + 1; j < rects.length; j++) {
        const b = rects[j];
        const separated =
          a.x + a.w + 2 <= b.x ||
          b.x + b.w + 2 <= a.x ||
          a.y + a.h + 2 <= b.y ||
          b.y + b.h + 2 <= a.y;
        expect(separated, `rects too close: ${a.name} vs ${b.name}`).toBe(true);
      }
    }
  });

  it('keeps getBuiltinPackManifest synchronous and preloadBuiltinRasterPack safe in Node', async () => {
    const manifest = getBuiltinPackManifest();
    expect(manifest.sprites.outcast_britta).toBeDefined();
    expect(manifest.sprites.title_vista_px).toBeDefined();
    const pm = new PackManager();
    expect(await pm.preloadBuiltinRasterPack()).toBe(false);
    const v0 = getSpritePreviewVersion();
    bindSpritePreviewPackManager(pm);
    expect(getSpritePreviewVersion()).toBeGreaterThan(v0);
    await pm.setMode('builtin');
    expect(getSpritePreviewVersion()).toBeGreaterThan(v0 + 1);
    bindSpritePreviewPackManager(null);
    pm.dispose();
  });
});

describe('Wave 1B — Track 3 Boss-Framing Projection Sync & Sliver Enemy HP Bar', () => {
  it('keeps screenToWorld and worldToScreen inverse-consistent under active boss framing offset', () => {
    const state = createInitialSimState(42, 'britta', 'original');
    spawnBossById(state, 'fenrir');
    const boss = state.enemies.find((e) => e.isBoss && e.hp > 0);
    expect(boss).toBeDefined();

    // Position boss far above/right of player so boss framing offsets both axes meaningfully
    state.player.x = 320;
    state.player.y = 260;
    state.player.prevX = 320;
    state.player.prevY = 260;
    state.camera.x = 320;
    state.camera.y = 260;
    state.camera.prevX = 320;
    state.camera.prevY = 260;
    state.camera.zoom = 1;
    boss!.x = 480;
    boss!.y = 140;
    boss!.prevX = 480;
    boss!.prevY = 140;

    const cam = computeRenderCamera(state, 1, false);
    expect(cam.x).toBeGreaterThan(state.camera.x);
    expect(cam.y).toBeLessThan(state.camera.y);

    const mockCanvas = {
      getBoundingClientRect: () => ({ left: 40, top: 20, width: 1280, height: 720 }),
    } as unknown as HTMLCanvasElement;
    const pm = new PackManager();
    const renderer = new WebGL2Renderer(mockCanvas, pm);
    renderer.resize(1280, 720, 1);

    // Viewport center must unproject to the boss-framed camera center, not raw state.camera
    const centerWorld = renderer.screenToWorld(40 + 640, 20 + 360, state);
    expect(centerWorld.x).toBeCloseTo(cam.x, 5);
    expect(centerWorld.y).toBeCloseTo(cam.y, 5);

    // Round-trip inverse consistency on boss sprite location and arbitrary screen coordinates
    const bossScreen = renderer.worldToScreen(boss!.x, boss!.y, state);
    const bossRoundTrip = renderer.screenToWorld(bossScreen.x, bossScreen.y, state);
    expect(bossRoundTrip.x).toBeCloseTo(boss!.x, 5);
    expect(bossRoundTrip.y).toBeCloseTo(boss!.y, 5);

    const sampleScreen = { x: 40 + 912.5, y: 20 + 187.25 };
    const sampleWorld = renderer.screenToWorld(sampleScreen.x, sampleScreen.y, state);
    const sampleBack = renderer.worldToScreen(sampleWorld.x, sampleWorld.y, state);
    expect(sampleBack.x).toBeCloseTo(sampleScreen.x, 5);
    expect(sampleBack.y).toBeCloseTo(sampleScreen.y, 5);
    pm.dispose();
  });

  it('guarantees at least 3 px crimson fill for any living enemy with hp > 0', () => {
    expect(computeEnemyHpFillWidth(0, 90, 20)).toBe(0);
    expect(computeEnemyHpFillWidth(-5, 90, 20)).toBe(0);
    expect(computeEnemyHpFillWidth(10, 0, 20)).toBe(0);
    expect(computeEnemyHpFillWidth(10, 90, 0)).toBe(0);

    // Sliver HP examples
    expect(computeEnemyHpFillWidth(2, 90, 20)).toBe(3);
    expect(computeEnemyHpFillWidth(1, 1000, 14)).toBe(3);
    expect(computeEnemyHpFillWidth(0.01, 90, 26)).toBe(3);

    // Normal and full bars scale proportionally within [3, barWidth]
    expect(computeEnemyHpFillWidth(45, 90, 20)).toBe(10);
    expect(computeEnemyHpFillWidth(90, 90, 20)).toBe(20);
    expect(computeEnemyHpFillWidth(120, 90, 20)).toBe(20);
  });
});
