// ============================================================================
// KRUNKEDFALL — Headless Audio Engine & Built-In Asset Pack Verification
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LOGICAL_HEIGHT, LOGICAL_WIDTH, type PackManifest, type SimEvent } from '../src/contracts/index.js';
import {
  buildBuiltinPackPages,
  getBuiltinFontAtlas,
  getBuiltinPackManifest,
  measurePixelText,
} from '../src/assets/index.js';
import {
  AudioEngine,
  DEFAULT_AUDIO_SETTINGS,
  MUSIC_CROSSFADE_SEC,
  resolveSynthTheme,
  type UiSoundKind,
} from '../src/audio/index.js';
import { PackManager } from '../src/render/packManager.js';
import { BOSSES, OVERWORLD_NODES, collectAllLogicalAssetKeys } from '../src/data/index.js';
import { FakeAudioContext } from './fakeAudioContext.js';

describe('KRUNKEDFALL Headless Audio Engine & Built-In Pack', () => {
  it('manages headless AudioEngine lifecycle, volume clamping, and Intro -> A -> B -> Outro music state machine', () => {
    const engine = new AudioEngine({
      masterVolume: 1.75,
      musicVolume: -0.5,
      sfxVolume: 0.42,
      muted: false,
    });

    // Constructor clamps volumes into [0, 1]
    expect(engine.getSettings()).toEqual({
      masterVolume: 1,
      musicVolume: 0,
      sfxVolume: 0.42,
      muted: false,
    });

    // applySettings clamps cleanly
    engine.applySettings({
      masterVolume: -2,
      musicVolume: 5,
      sfxVolume: 0.85,
      muted: true,
    });
    expect(engine.getSettings()).toEqual({
      masterVolume: 0,
      musicVolume: 1,
      sfxVolume: 0.85,
      muted: true,
    });

    engine.applySettings({ ...DEFAULT_AUDIO_SETTINGS });
    expect(engine.getSettings()).toEqual(DEFAULT_AUDIO_SETTINGS);
    expect(MUSIC_CROSSFADE_SEC).toBeGreaterThanOrEqual(0.45);
    expect(MUSIC_CROSSFADE_SEC).toBeLessThanOrEqual(0.85);

    // Safe unlock & pack switching in headless Node (no AudioContext)
    expect(() => engine.unlock()).not.toThrow();
    expect(() =>
      engine.setPackSource('custom', (key, kind) => `/mock/${kind}/${key}.ogg`),
    ).not.toThrow();
    expect(() => engine.setPackSource('builtin')).not.toThrow();

    // Music state machine: Intro -> A -> B -> Outro -> Stop
    engine.setMusic('music_fenrir_intro');
    expect(engine.getActiveTrack()).toEqual({ trackKey: 'music_fenrir_intro', stem: 'intro' });

    engine.setMusic('music_fenrir_a');
    expect(engine.getActiveTrack()).toEqual({ trackKey: 'music_fenrir_a', stem: 'a' });

    // boss_phase2 without explicit music_change transitions stem to 'b'
    engine.handleEvents(
      [{ type: 'boss_phase2', bossId: 'fenrir', name: 'MELTDOWN FENRIR', x: 200, y: 150 }],
      180,
    );
    expect(engine.getActiveTrack()).toEqual({ trackKey: 'music_fenrir', stem: 'b' });

    // boss_defeated without explicit music_change transitions stem to 'outro'
    engine.handleEvents(
      [{ type: 'boss_defeated', bossId: 'fenrir', name: 'MELTDOWN FENRIR', x: 200, y: 150 }],
      180,
    );
    expect(engine.getActiveTrack()).toEqual({ trackKey: 'music_fenrir', stem: 'outro' });

    // Explicit music_change overrides cleanly
    engine.handleEvents(
      [{ type: 'music_change', trackKey: 'music_krunked_b', stem: 'b', ambienceKey: 'ambience_city' }],
      180,
    );
    expect(engine.getActiveTrack()).toEqual({ trackKey: 'music_krunked_b', stem: 'b' });

    // Empty track stops cleanly
    engine.setMusic('');
    expect(engine.getActiveTrack()).toEqual({ trackKey: '', stem: 'a' });

    // Every UI sound kind executes cleanly without throwing
    const uiKinds: UiSoundKind[] = ['hover', 'click', 'confirm', 'error', 'levelup'];
    for (const kind of uiKinds) {
      expect(() => engine.playUi(kind)).not.toThrow();
    }

    // Verify synth theme resolution for every boss and overworld biome track
    for (const b of BOSSES) {
      expect(resolveSynthTheme(b.musicKeyA)).toBeDefined();
      expect(resolveSynthTheme(b.musicKeyB)).toBeDefined();
    }
    for (const n of OVERWORLD_NODES) {
      expect(resolveSynthTheme(n.musicKey)).toBeDefined();
    }

    // Dispose and verify post-dispose calls remain safe no-ops
    expect(() => engine.dispose()).not.toThrow();
    expect(() => engine.unlock()).not.toThrow();
    expect(() => engine.setMusic('music_hub')).not.toThrow();
    expect(() => engine.playUi('click')).not.toThrow();
  });

  it('handles every single SimEvent union variant cleanly in headless Node', () => {
    const engine = new AudioEngine();
    engine.unlock();

    const allEvents: SimEvent[] = [
      {
        type: 'weapon_fire',
        x: 100,
        y: 100,
        angle: 0,
        weaponUniqueId: 1015,
        ammoType: 1,
        soundKey: 'sfx_wep_1015_fire',
        soundId: 10,
        volume: 1,
        pitch: 1,
        flashFrames: 2,
      },
      { type: 'melee_slash', x: 100, y: 100, angle: 0.4, radius: 28, arc: 1.4, color: '#ffffff' },
      { type: 'projectile_hit', x: 140, y: 100, normalX: -1, normalY: 0, color: '#ffbe0b', isWall: true },
      { type: 'projectile_hit', x: 140, y: 100, normalX: -1, normalY: 0, color: '#ffbe0b', isWall: false },
      {
        type: 'enemy_hit',
        enemyId: 1,
        x: 150,
        y: 100,
        damage: 25,
        isCrit: true,
        element: 'burn',
        dirX: 1,
        dirY: 0,
      },
      {
        type: 'enemy_death',
        enemyId: 1,
        defId: 'bandit',
        x: 150,
        y: 100,
        overkill: true,
        dirX: 1,
        dirY: 0,
        bloodColor: '#d90429',
        isBoss: false,
      },
      { type: 'wall_crack', tileX: 8, tileY: 8, x: 136, y: 136, ratio: 0.5 },
      { type: 'wall_shatter', tileX: 8, tileY: 8, x: 136, y: 136, color: '#7a4b2a' },
      { type: 'explosion', x: 160, y: 110, radius: 56, element: 'explosive', intensity: 1.1 },
      { type: 'player_hit', x: 100, y: 100, damage: 15 },
      { type: 'player_death', x: 100, y: 100 },
      { type: 'ability_trigger', outcastId: 'britta', x: 100, y: 100, angle: 0 },
      { type: 'power_trigger', outcastId: 'stellan', x: 100, y: 100 },
      { type: 'pickup_collect', kind: 'gold', x: 110, y: 100, label: '+20G' },
      { type: 'level_up', level: 2, x: 100, y: 100 },
      { type: 'boss_spawn', bossId: 'krunked', name: 'KRUNKED', x: 200, y: 120 },
      { type: 'boss_phase2', bossId: 'krunked', name: 'CORRUPTED KRUNKED', x: 200, y: 120 },
      { type: 'boss_defeated', bossId: 'krunked', name: 'CORRUPTED KRUNKED', x: 200, y: 120 },
      { type: 'portal_open', x: 300, y: 120 },
      { type: 'freeze_warning', intensity: 0.4 },
      { type: 'freeze_crystal_spawn', x: 240, y: 180 },
      { type: 'floating_text', x: 100, y: 90, text: 'CRIT!', color: '#ffd700', scale: 1.2 },
      { type: 'shell_eject', x: 100, y: 100, vx: -1, vy: -2, kind: 1 },
      { type: 'footstep', x: 100, y: 100, biomeId: 'canyon' },
      { type: 'loki_comment', text: 'KEEP MOVING, MORTAL!' },
      { type: 'music_change', trackKey: 'music_canyon', stem: 'a', ambienceKey: 'ambience_desert' },
      { type: 'screen_shake', trauma: 0.4, dirX: 1, dirY: 0 },
      { type: 'hitstop', ticks: 3 },
    ];

    expect(() => engine.handleEvents(allEvents, 100)).not.toThrow();
    engine.dispose();
  });

  it('validates Built-In Pack manifest completeness across all 293+ logical sprite keys, sounds, music, and bitmap font', () => {
    const pack = buildBuiltinPackPages();
    const manifest = getBuiltinPackManifest();

    expect(manifest).toBe(pack.manifest);
    expect(manifest.packType).toBe('builtin');
    expect(manifest.logicalWidth).toBe(LOGICAL_WIDTH);
    expect(manifest.logicalHeight).toBe(LOGICAL_HEIGHT);
    expect(manifest.pageCount).toBe(pack.pages.length);
    expect(pack.pages.length).toBeGreaterThan(0);

    // Every packed RGBA page has exact width*height*4 bytes and non-transparent art
    for (const page of pack.pages) {
      expect(page.width).toBeGreaterThan(0);
      expect(page.height).toBeGreaterThan(0);
      expect(page.rgba.byteLength).toBe(page.width * page.height * 4);
      let nonZeroAlpha = 0;
      for (let i = 3; i < page.rgba.length; i += 4) {
        if (page.rgba[i] > 0) {
          nonZeroAlpha++;
          if (nonZeroAlpha > 64) break;
        }
      }
      expect(nonZeroAlpha).toBeGreaterThan(64);
    }

    const keys = collectAllLogicalAssetKeys();
    expect(keys.sprites.length).toBeGreaterThanOrEqual(293);

    // Every single logical sprite key resolves cleanly with valid positive dimensions & in-bounds frames
    for (const key of keys.sprites) {
      const resolved = manifest.logicalAliases[key] ?? key;
      const meta = manifest.sprites[resolved] ?? manifest.sprites[key];
      expect(meta, `Built-In Pack missing sprite for logical key: ${key}`).toBeDefined();
      expect(meta.width).toBeGreaterThan(0);
      expect(meta.height).toBeGreaterThan(0);
      expect(meta.frames.length).toBeGreaterThan(0);

      for (const frame of meta.frames) {
        const page = pack.pages[frame.page];
        expect(page, `Sprite ${key} references out-of-range page ${frame.page}`).toBeDefined();
        expect(frame.srcW).toBeGreaterThan(0);
        expect(frame.srcH).toBeGreaterThan(0);
        expect(frame.srcX).toBeGreaterThanOrEqual(0);
        expect(frame.srcY).toBeGreaterThanOrEqual(0);
        expect(frame.srcX + frame.srcW).toBeLessThanOrEqual(page.width);
        expect(frame.srcY + frame.srcH).toBeLessThanOrEqual(page.height);
      }
    }

    // Every logical music & sound key resolves cleanly in Built-In manifest
    for (const mk of keys.music) {
      const resolved = manifest.logicalAliases[mk] ?? mk;
      expect(manifest.music[resolved] ?? manifest.music[mk], `Missing music key: ${mk}`).toBeDefined();
    }
    for (const sk of keys.sounds) {
      const resolved = manifest.logicalAliases[sk] ?? sk;
      expect(manifest.sounds[resolved] ?? manifest.sounds[sk], `Missing sound key: ${sk}`).toBeDefined();
    }

    // Built-In bitmap font atlas
    const font = getBuiltinFontAtlas();
    expect(font.width).toBeGreaterThan(0);
    expect(font.height).toBeGreaterThan(0);
    expect(font.rgba.byteLength).toBe(font.width * font.height * 4);
    expect(measurePixelText('KRUNKEDFALL', 1).width).toBeGreaterThan(40);
    expect(measurePixelText('KRUNKEDFALL', 2).height).toBeGreaterThan(10);
  });
});

describe('Custom Pack Audio-Reload Cache Preservation', () => {
  const realAudioContext = (globalThis as any).AudioContext;

  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
    });
    (globalThis as any).AudioContext = FakeAudioContext;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    (globalThis as any).AudioContext = realAudioContext;
    FakeAudioContext.last = null;
  });

  function makeCustomPackFiles(versionTag: string): File[] {
    const manifest: PackManifest = {
      packType: 'custom',
      version: 1,
      logicalWidth: LOGICAL_WIDTH,
      logicalHeight: LOGICAL_HEIGHT,
      pageCount: 1,
      pages: [{ index: 0, file: 'pages/page0.png', width: 16, height: 16 }],
      sprites: {
        spr_test: {
          id: 1,
          name: 'spr_test',
          width: 16,
          height: 16,
          originX: 8,
          originY: 8,
          bbox: [0, 0, 16, 16],
          frames: [
            {
              page: 0,
              srcX: 0,
              srcY: 0,
              srcW: 16,
              srcH: 16,
              tgtX: 0,
              tgtY: 0,
              tgtW: 16,
              tgtH: 16,
              boundW: 16,
              boundH: 16,
            },
          ],
        },
      },
      sounds: {
        sfx_ui_click: { file: `sounds/click_${versionTag}.wav`, volume: 1, pitch: 1 },
      },
      spriteIdToName: { '1': 'spr_test' },
      soundIdToName: {},
      music: {
        music_hub_a: `music/hub_${versionTag}.ogg`,
      },
      fonts: {},
      logicalAliases: {},
    };
    const makeFile = (rel: string, body: string, type: string): File => {
      const f = new File([body], path.basename(rel), { type });
      Object.defineProperty(f, 'webkitRelativePath', { value: `pack/${rel}` });
      return f;
    };
    return [
      makeFile('manifest.json', JSON.stringify(manifest), 'application/json'),
      makeFile('pages/page0.png', 'PNG', 'image/png'),
      makeFile(`sounds/click_${versionTag}.wav`, `WAV-${versionTag}`, 'audio/wav'),
      makeFile(`music/hub_${versionTag}.ogg`, `OGG-${versionTag}`, 'audio/ogg'),
    ];
  }

  it('preserves decoded SFX and music buffers across same-pack refreshes and clears cleanly on real pack switches', async () => {
    let fetchCount = 0;
    const fetchedUrls: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      fetchCount++;
      fetchedUrls.push(url);
      return { ok: true, arrayBuffer: async () => new ArrayBuffer(16) };
    });

    const engine = new AudioEngine({ ...DEFAULT_AUDIO_SETTINGS });
    engine.unlock();
    const ctx = FakeAudioContext.last!;
    const decodeSpy = vi.spyOn(ctx, 'decodeAudioData');

    const packManager = new PackManager();
    const stableResolver = (key: string, kind: 'sfx' | 'music') =>
      packManager.resolveAudioUrl(key, kind);

    // Mount Custom Pack v1 and sync audio engine
    const importedV1 = await packManager.loadCustomPackFromFiles(makeCustomPackFiles('v1'));
    expect(importedV1.ok).toBe(true);
    const v1PackId = packManager.getAudioPackIdentity();
    expect(v1PackId).toMatch(/^custom:blob:\d+$/);

    engine.setPackSource(packManager.getMode(), stableResolver, v1PackId);

    // Warm both music and SFX caches for pack v1
    engine.setMusic('music_hub', 'a');
    await vi.advanceTimersByTimeAsync(10);
    engine.playUi('click'); // triggers background SFX fetch+decode
    await vi.advanceTimersByTimeAsync(10);

    const liveMusicBefore = [...ctx.live].find((n) => n.buffer?.duration === 30);
    expect(liveMusicBefore).toBeDefined();
    expect(fetchCount).toBe(2);
    expect(decodeSpy).toHaveBeenCalledTimes(2);

    // Second click after warm-cache must play the decoded Custom Pack buffer directly (0 new fetches)
    const bufferSourcesBeforeHit1 = ctx.nodes('buffer').length;
    vi.advanceTimersByTime(60);
    engine.playUi('click');
    await vi.advanceTimersByTimeAsync(10);
    expect(ctx.nodes('buffer').length).toBeGreaterThan(bufferSourcesBeforeHit1);
    expect(fetchCount).toBe(2);
    expect(decodeSpy).toHaveBeenCalledTimes(2);

    // Simulate same-pack refreshes: re-selecting 'custom' mode, texture-page onChange refresh,
    // and passing the same pack identity repeatedly
    await packManager.setMode('custom');
    expect(packManager.getAudioPackIdentity()).toBe(v1PackId);
    engine.setPackSource('custom', stableResolver, v1PackId);
    engine.setPackSource('custom', (k, kind) => packManager.resolveAudioUrl(k, kind), v1PackId);
    await vi.advanceTimersByTimeAsync(10);

    // Active custom music deck must remain uninterrupted and caches intact
    expect(ctx.live.has(liveMusicBefore!)).toBe(true);
    expect(liveMusicBefore!.stopAt).toBe(Infinity);
    expect(fetchCount).toBe(2);
    expect(decodeSpy).toHaveBeenCalledTimes(2);

    // Another UI click still hits the preserved decoded SFX cache (plays custom buffer, 0 new fetches)
    const bufferSourcesBeforeHit2 = ctx.nodes('buffer').length;
    vi.advanceTimersByTime(60);
    engine.playUi('click');
    await vi.advanceTimersByTimeAsync(10);
    expect(ctx.nodes('buffer').length).toBeGreaterThan(bufferSourcesBeforeHit2);
    expect(fetchCount).toBe(2);
    expect(decodeSpy).toHaveBeenCalledTimes(2);

    // Real pack switch #1: mounting a brand-new Custom Pack v2 bumps identity and clears caches
    const importedV2 = await packManager.loadCustomPackFromFiles(makeCustomPackFiles('v2'));
    expect(importedV2.ok).toBe(true);
    const v2PackId = packManager.getAudioPackIdentity();
    expect(v2PackId).not.toBe(v1PackId);

    engine.setPackSource('custom', stableResolver, v2PackId);
    await vi.advanceTimersByTimeAsync(10);
    expect(fetchCount).toBe(3); // music_hub re-fetched for v2
    expect(decodeSpy).toHaveBeenCalledTimes(3);

    vi.advanceTimersByTime(60);
    engine.playUi('click');
    await vi.advanceTimersByTimeAsync(10);
    expect(fetchCount).toBe(4); // click SFX re-fetched for v2
    expect(decodeSpy).toHaveBeenCalledTimes(4);

    // Real pack switch #2: switching to Built-In and back to Custom v2 invalidates & re-fetches
    await packManager.setMode('builtin');
    expect(packManager.getAudioPackIdentity()).toBe('builtin');
    engine.setPackSource('builtin', undefined, 'builtin');
    await vi.advanceTimersByTimeAsync(10);

    await packManager.setMode('custom');
    engine.setPackSource('custom', stableResolver, packManager.getAudioPackIdentity());
    await vi.advanceTimersByTimeAsync(10);
    expect(fetchCount).toBe(5);
    expect(decodeSpy).toHaveBeenCalledTimes(5);

    engine.dispose();
    packManager.dispose();
  });

  it('ignores stale in-flight decodes that resolve after switching packs', async () => {
    let resolveSlowFetch: ((v: { ok: boolean; arrayBuffer: () => Promise<ArrayBuffer> }) => void) | null = null;
    let callNum = 0;
    vi.stubGlobal('fetch', (_url: string) => {
      callNum++;
      if (callNum === 1) {
        return new Promise((resolve) => {
          resolveSlowFetch = resolve;
        });
      }
      return Promise.resolve({ ok: true, arrayBuffer: async () => new ArrayBuffer(16) });
    });

    const engine = new AudioEngine({ ...DEFAULT_AUDIO_SETTINGS });
    engine.unlock();
    const ctx = FakeAudioContext.last!;
    const decodeSpy = vi.spyOn(ctx, 'decodeAudioData');

    const sharedUrlResolver = (key: string, kind: 'sfx' | 'music') =>
      kind === 'music' && key === 'music_hub_a' ? '/.krunkedfall-assets/music/hub.ogg' : null;

    engine.setPackSource('custom', sharedUrlResolver, 'custom:dev:1');
    engine.setMusic('music_hub', 'a');
    expect(callNum).toBe(1);

    // Switch to builtin while pack 1's fetch is still pending
    engine.setPackSource('builtin', undefined, 'builtin');

    // Now the stale pack 1 fetch finishes — it must NOT decode or populate the cache
    resolveSlowFetch!({ ok: true, arrayBuffer: async () => new ArrayBuffer(16) });
    await vi.advanceTimersByTimeAsync(10);
    expect(decodeSpy).toHaveBeenCalledTimes(0);

    // Switching to pack 2 using the same dev URL must fetch & decode fresh (not hit stale cache)
    engine.setPackSource('custom', sharedUrlResolver, 'custom:dev:2');
    await vi.advanceTimersByTimeAsync(10);
    expect(callNum).toBe(2);
    expect(decodeSpy).toHaveBeenCalledTimes(1);

    engine.dispose();
  });

  it('keeps GameApp.syncAudioPackSource bound to a stable resolver and pack identity', () => {
    const gameAppSrc = fs.readFileSync(path.resolve(__dirname, '../src/app/gameApp.ts'), 'utf8');
    expect(gameAppSrc).toContain('private readonly customAudioUrlResolver: AudioUrlResolver');
    expect(gameAppSrc).toContain('this.packManager.getAudioPackIdentity()');
    const syncBody = gameAppSrc.slice(
      gameAppSrc.indexOf('private syncAudioPackSource()'),
      gameAppSrc.indexOf('private startKeybindCapture('),
    );
    expect(syncBody).toContain('this.customAudioUrlResolver');
    expect(syncBody).not.toContain('=> this.packManager.resolveAudioUrl');
  });
});
