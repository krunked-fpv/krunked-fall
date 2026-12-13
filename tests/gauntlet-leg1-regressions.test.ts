// ============================================================================
// KRUNKEDFALL — Gauntlet Leg 1 Fix-Wave Regression Suite
// ============================================================================
// Locked directly to the P1 gameplay and Layer 3 Vision-in-the-Loop findings:
//   1. Act III extreme boss-melt outlier (Seed 777001: Golden Smartstorm #1032,
//      Magma Cannon #1091, Unmaker #1046 + mod_heavy/mod_turbo/mod_doubler;
//      normal-build and regular-mob parity; Phase 2 reset; determinism).
//   2. Easy/Medium/Hard Training south-west Return-to-Hub hatch separation so
//      the vertical emerald lighthouse beacon never bisects Britta at tick 0
//      while keeping immediate tick-0 [E] return intact.
//   3. Hub <-> Workbench 180ms cross-shell enter-pop suppression & global
//      forged-iron crimson `.kf-pill-danger` / cyan `.kf-pill-reflect` styling.
//   4. Combat Ground Loot Comparison Card HUD-safe placement (`before-bot4-explorer`)
//      preventing overlap with Top-Right gold/stage/foes, Top-Left vitals/weapons,
//      and Top-Center Boss HP HUD bars.

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { BossId, InputFrame, RuntimeMetrics, SaveData } from '../src/contracts/index.js';
import { getBossDef } from '../src/data/index.js';
import {
  BOSS_BURST_HARD_RATIO,
  BOSS_BURST_SOFT_RATIO,
  BOSS_BURST_WINDOW_TICKS,
  EXIT_DWELL_RADIUS,
  EXIT_INTERACT_RADIUS,
  applyDamageToEnemy,
  attachModToWeapon,
  createEnemyState,
  createInitialSimState,
  createNeutralInput,
  drainSimEvents,
  enterHub,
  enterNode,
  equipWeaponByUniqueId,
  getHubReturnHatchPromptText,
  hashSimState,
  stepSim,
  upgradeWeaponGolden,
  verifyMapConnectivity,
} from '../src/sim/index.js';
import { DEFAULT_CONTROLLER_SETTINGS } from '../src/input/index.js';
import { computeHudSafeCardPosition, type HudObstacleRect } from '../src/ui/combatHud.js';
import { UiManager, type UiManagerCallbacks } from '../src/ui/uiManager.js';

const ROOT = path.resolve(__dirname, '..');

function makeInput(overrides: Partial<InputFrame> = {}): InputFrame {
  return {
    ...createNeutralInput(),
    ...overrides,
  };
}

function skipPortIn(state: ReturnType<typeof createInitialSimState>): void {
  state.roomTransition = null;
}

function runBossDuel(opts: {
  seed: number;
  weaponId: number;
  golden: boolean;
  mods: string[];
  bossId: BossId;
}): {
  p1Ticks: number;
  p2Ticks: number;
  bossDefeated: boolean;
  peak1sDmg: number;
  finalHash: string;
} {
  const state = createInitialSimState(opts.seed, 'britta');
  state.godMode = false;
  equipWeaponByUniqueId(state, opts.weaponId, 0);
  for (const modId of opts.mods) {
    attachModToWeapon(state, modId, 0, false);
  }
  if (opts.golden) {
    upgradeWeaponGolden(state, 0, true);
  }
  for (let a = 1; a <= 5; a++) {
    state.player.ammo[a] = state.player.maxAmmo[a];
  }
  enterNode(state, getBossDef(opts.bossId).nodeId);
  skipPortIn(state);
  drainSimEvents(state);

  let p1Start = -1;
  let p2Start = -1;
  let endTick = -1;
  let bossDefeated = false;
  const rolling1s: number[] = [];
  let peak1sDmg = 0;

  for (let t = 0; t < 1800; t++) {
    const boss = state.enemies.find((e) => e.isBoss && e.hp > 0);
    if (!boss) break;

    const dx = boss.x - state.player.x;
    const dy = boss.y - state.player.y;
    const dist = Math.hypot(dx, dy) || 1;
    const orbitSign = Math.floor(t / 70) % 2 === 0 ? 1 : -1;
    const radial = dist > 110 ? 0.8 : dist < 72 ? -0.75 : 0;
    const mx = (dx / dist) * radial + (-dy / dist) * 0.78 * orbitSign;
    const my = (dy / dist) * radial + (dx / dist) * 0.78 * orbitSign;
    const mag = Math.hypot(mx, my) || 1;

    // Keep test focused on sustained offensive output (godMode remains false)
    if (state.player.hp < state.player.maxHp * 0.45) {
      state.player.hp = state.player.maxHp;
    }

    stepSim(
      state,
      makeInput({
        moveX: mx / mag,
        moveY: my / mag,
        aimWorldX: boss.x,
        aimWorldY: boss.y,
        firePrimary: true,
        firePrimaryPressed: t % 3 === 0,
        powerPressed: state.player.powerCharge >= state.player.powerChargeRequired,
        abilityPressed: t % 90 === 0,
      }),
    );

    let tickDmg = 0;
    const evs = drainSimEvents(state);
    for (const ev of evs) {
      if (ev.type === 'enemy_hit' && ev.enemyId === boss.id) {
        if (p1Start < 0) p1Start = state.tick;
        tickDmg += ev.damage;
      }
      if (ev.type === 'boss_phase2') {
        p2Start = state.tick;
      }
      if (ev.type === 'boss_defeated') {
        bossDefeated = true;
        endTick = state.tick;
      }
    }
    rolling1s.push(tickDmg);
    if (rolling1s.length > 60) rolling1s.shift();
    const sum1s = rolling1s.reduce((acc, v) => acc + v, 0);
    if (sum1s > peak1sDmg) peak1sDmg = sum1s;

    if (bossDefeated || state.screenMode === 'victory' || state.screenMode === 'gameover') {
      break;
    }
  }

  return {
    p1Ticks: p1Start >= 0 && p2Start >= 0 ? p2Start - p1Start : -1,
    p2Ticks: p2Start >= 0 && endTick >= 0 ? endTick - p2Start : -1,
    bossDefeated,
    peak1sDmg,
    finalHash: hashSimState(state),
  };
}

describe('Gauntlet Leg 1 — Track 1: Boss Adaptive Burst-Damage Armor (Act III Melt Outliers)', () => {
  it('[Seed 777001] stops Golden Smartstorm #1032, Magma Cannon #1091, and Unmaker #1046 from melting Surtur/Krunked in <= 2.5s while remaining cleanly killable and bit-for-bit deterministic', () => {
    const mods = ['mod_heavy', 'mod_turbo', 'mod_doubler'];

    const smartstormSurturA = runBossDuel({
      seed: 777001,
      weaponId: 1032,
      golden: true,
      mods,
      bossId: 'surtur',
    });
    const smartstormSurturB = runBossDuel({
      seed: 777001,
      weaponId: 1032,
      golden: true,
      mods,
      bossId: 'surtur',
    });

    expect(smartstormSurturA.finalHash).toBe(smartstormSurturB.finalHash);
    expect(smartstormSurturA.bossDefeated).toBe(true);
    expect(smartstormSurturA.p1Ticks).toBeGreaterThanOrEqual(240); // >= 4.0s
    expect(smartstormSurturA.p2Ticks).toBeGreaterThanOrEqual(240); // >= 4.0s

    const smartstormKrunked = runBossDuel({
      seed: 777001,
      weaponId: 1032,
      golden: true,
      mods,
      bossId: 'krunked',
    });
    expect(smartstormKrunked.bossDefeated).toBe(true);
    expect(smartstormKrunked.p1Ticks).toBeGreaterThanOrEqual(240);
    expect(smartstormKrunked.p2Ticks).toBeGreaterThanOrEqual(240);

    for (const outlierId of [1091, 1046]) {
      const res = runBossDuel({
        seed: 777001,
        weaponId: outlierId,
        golden: true,
        mods,
        bossId: 'surtur',
      });
      expect(res.bossDefeated, `weapon #${outlierId} must still defeat Surtur cleanly`).toBe(true);
      expect(res.p1Ticks, `weapon #${outlierId} P1 ticks`).toBeGreaterThanOrEqual(240);
      expect(res.p2Ticks, `weapon #${outlierId} P2 ticks`).toBeGreaterThanOrEqual(240);
    }
  });

  it('preserves 100% full damage for regular mobs and normal-build boss hits below the 0.5s soft threshold, and resets cleanly on Phase 2', () => {
    // 1. Regular non-boss mobs are never damped by boss burst armor
    const mobState = createInitialSimState(777002, 'britta');
    enterNode(mobState, 'act1_canyon');
    skipPortIn(mobState);
    const mob = createEnemyState(mobState, 'bandit', mobState.player.x + 60, mobState.player.y);
    mob.armor = 0;
    mob.hp = 600;
    mob.maxHp = 600;
    mobState.enemies = [mob];
    let mobTotal = 0;
    for (let i = 0; i < 10; i++) {
      mobTotal += applyDamageToEnemy(mobState, mob, 40, {
        fromProjectile: true,
        weaponUniqueId: 1032,
        critChanceBonus: -1,
      });
    }
    expect(mobTotal).toBe(400);

    // 2. Normal single hits on Surtur below BOSS_BURST_SOFT_RATIO stay 100% unreduced
    const bossState = createInitialSimState(777003, 'britta');
    enterNode(bossState, 'act3_muspelheim');
    skipPortIn(bossState);
    const surtur = bossState.enemies.find((e) => e.isBoss)!;
    surtur.armor = 0;
    const softBudget = Math.round(surtur.maxHp * BOSS_BURST_SOFT_RATIO);
    const normalHit = Math.floor(softBudget * 0.45);
    const dealt1 = applyDamageToEnemy(bossState, surtur, normalHit, {
      fromProjectile: true,
      weaponUniqueId: 1015,
      critChanceBonus: -1,
    });
    expect(dealt1).toBe(normalHit);

    // 3. Extreme same-window salvo cannot exceed hardCap + tiny chip budget
    let burstTotal = dealt1;
    for (let i = 0; i < 60; i++) {
      burstTotal += applyDamageToEnemy(bossState, surtur, 50, {
        fromProjectile: true,
        weaponUniqueId: 1091,
        critChanceBonus: -1,
      });
    }
    const hardCap = Math.round(surtur.maxHp * BOSS_BURST_HARD_RATIO);
    expect(burstTotal).toBeLessThanOrEqual(hardCap + 4);
    expect(surtur.bossBurstDamageInWindow).toBeGreaterThanOrEqual(softBudget);

    // 4. Rolling window refreshes after BOSS_BURST_WINDOW_TICKS
    bossState.tick += BOSS_BURST_WINDOW_TICKS;
    const dealtAfterWindow = applyDamageToEnemy(bossState, surtur, normalHit, {
      fromProjectile: true,
      weaponUniqueId: 1015,
      critChanceBonus: -1,
    });
    expect(dealtAfterWindow).toBe(normalHit);

    // 5. Phase 1 -> Phase 2 clears the burst window tracking cleanly
    applyDamageToEnemy(bossState, surtur, surtur.hp + 500, { forceCrit: true });
    expect(surtur.bossPhase).toBe(2);
    expect(surtur.bossBurstWindowTick).toBeUndefined();
    expect(surtur.bossBurstDamageInWindow).toBe(0);
    expect(surtur.bossBurstChipTick).toBeUndefined();
  });
});

describe('Gauntlet Leg 1 — Track 2: Easy/Medium/Hard Training Return-to-Hub Hatch Separation', () => {
  it('[Seed 1001] offsets the Return-to-Hub hatch clear of Britta torso/beacon at tick 0 while keeping tick-0 [E] exit active', () => {
    for (const nodeId of ['act0_easytraining', 'act0_mediumtraining', 'act0_hardtraining'] as const) {
      const state = createInitialSimState(1001, 'britta');
      enterNode(state, nodeId);

      const { spawnX, spawnY, hubReturnX, hubReturnY } = state.map;
      expect(hubReturnX).toBeDefined();
      expect(hubReturnY).toBeDefined();

      // Horizontal separation >= 32px (2 tiles) keeps the vertical emerald beacon pillar off Britta's torso
      expect(Math.abs(spawnX - hubReturnX!), `${nodeId} horizontal beacon clearance`).toBeGreaterThanOrEqual(32);
      // Hatch sits south of spawn so the floating [E] RETURN TO HUB pill sits cleanly below Britta's feet
      expect(hubReturnY! - spawnY, `${nodeId} vertical south offset`).toBeGreaterThanOrEqual(32);

      const dist = Math.hypot(spawnX - hubReturnX!, spawnY - hubReturnY!);
      expect(dist, `${nodeId} within immediate [E] interact radius`).toBeLessThanOrEqual(EXIT_INTERACT_RADIUS);
      expect(dist, `${nodeId} outside accidental dwell radius`).toBeGreaterThan(EXIT_DWELL_RADIUS);
      expect(getHubReturnHatchPromptText(state, '[E]')).toBe('[E] RETURN TO HUB');
      expect(verifyMapConnectivity(state.map)).toBe(true);
    }
  });
});

describe('Gauntlet Leg 1 — Track 3: Hub <-> Workbench Zero-Pop Handoff & Global .kf-pill-danger Theme', () => {
  it('styles .kf-pill-danger (forged-iron crimson) and .kf-pill-reflect (cyan) globally after Wave 5A .kf-pill override', () => {
    const mainCss = fs.readFileSync(path.join(ROOT, 'src/styles/main.css'), 'utf8');
    const ironPillIdx = mainCss.indexOf('/* Sharp stamped tags instead of glossy pills */');
    expect(ironPillIdx).toBeGreaterThan(0);
    const postIronCss = mainCss.slice(ironPillIdx);

    expect(postIronCss).toMatch(/\.kf-pill-danger\s*\{[^}]*background:\s*#3d1118[^}]*color:\s*#ff9ca6[^}]*box-shadow:\s*inset 2px 0 0 #d93b47/s);
    expect(postIronCss).toMatch(/\.kf-pill-reflect\s*\{[^}]*background:\s*#10323d[^}]*color:\s*#8af2ff[^}]*box-shadow:\s*inset 2px 0 0 #44e0ff/s);
  });

  it('suppresses kf-entering cross-shell pop when switching directly between a Hub station modal and Workbench', () => {
    class FakeClassList {
      private readonly tokens = new Set<string>();
      add(...items: string[]): void {
        for (const t of items) if (t) this.tokens.add(t);
      }
      remove(...items: string[]): void {
        for (const t of items) this.tokens.delete(t);
      }
      toggle(token: string, force?: boolean): boolean {
        if (force === undefined) {
          if (this.tokens.has(token)) {
            this.tokens.delete(token);
            return false;
          }
          this.tokens.add(token);
          return true;
        }
        if (force) this.tokens.add(token);
        else this.tokens.delete(token);
        return force;
      }
      contains(token: string): boolean {
        return this.tokens.has(token);
      }
      setFromString(raw: string): void {
        this.tokens.clear();
        for (const p of raw.split(/\s+/)) if (p) this.tokens.add(p);
      }
      toString(): string {
        return Array.from(this.tokens).join(' ');
      }
    }

    class FakeEl {
      public readonly tagName: string;
      public parentNode: FakeEl | null = null;
      public readonly children: FakeEl[] = [];
      public readonly dataset: Record<string, string> = {};
      public readonly attributes = new Map<string, string>();
      public readonly classList = new FakeClassList();
      public readonly style: Record<string, string> & { setProperty: (k: string, v: string) => void };
      public textContent = '';
      public _innerHTML = '';
      public type = '';
      public disabled = false;
      public value = '';
      public title = '';
      public alt = '';
      public src = '';
      public width = 0;
      public height = 0;
      public clientWidth = 1280;
      public clientHeight = 720;
      public offsetWidth = 416;
      public offsetHeight = 128;
      constructor(tag: string) {
        this.tagName = tag.toUpperCase();
        const s: Record<string, unknown> = {
          setProperty(k: string, v: string) {
            s[k] = v;
          },
        };
        this.style = s as FakeEl['style'];
      }
      get className(): string {
        return this.classList.toString();
      }
      set className(v: string) {
        this.classList.setFromString(v);
      }
      get innerHTML(): string {
        return this._innerHTML;
      }
      set innerHTML(v: string) {
        this._innerHTML = v;
        this.children.length = 0;
      }
      setAttribute(k: string, v: string): void {
        this.attributes.set(k, v);
        if (k === 'class') this.className = v;
      }
      getAttribute(k: string): string | null {
        return this.attributes.get(k) ?? null;
      }
      appendChild<T extends FakeEl>(child: T): T {
        child.parentNode = this;
        this.children.push(child);
        return child;
      }
      append(...nodes: FakeEl[]): void {
        for (const n of nodes) this.appendChild(n);
      }
      remove(): void {
        if (!this.parentNode) return;
        const i = this.parentNode.children.indexOf(this);
        if (i >= 0) this.parentNode.children.splice(i, 1);
        this.parentNode = null;
      }
      addEventListener(): void {}
      removeEventListener(): void {}
      getContext(): null {
        return null;
      }
      getBoundingClientRect(): { left: number; top: number; right: number; bottom: number; width: number; height: number } {
        return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
      }
      querySelector(sel: string): FakeEl | null {
        const mTest = sel.match(/^\[data-testid="([^"]+)"\]$/);
        const match = (el: FakeEl): boolean => {
          if (mTest) return el.dataset.testid === mTest[1];
          if (sel.startsWith('.')) return el.classList.contains(sel.slice(1));
          return false;
        };
        const walk = (node: FakeEl): FakeEl | null => {
          for (const ch of node.children) {
            if (match(ch)) return ch;
            const found = walk(ch);
            if (found) return found;
          }
          return null;
        };
        return walk(this);
      }
    }

    const origDocument = (globalThis as Record<string, unknown>).document;
    const origWindow = (globalThis as Record<string, unknown>).window;
    const appRoot = new FakeEl('div');
    const uiRoot = new FakeEl('div');
    appRoot.appendChild(uiRoot);

    (globalThis as Record<string, unknown>).document = {
      createElement: (tag: string) => new FakeEl(tag),
      activeElement: null,
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    (globalThis as Record<string, unknown>).window = {
      innerWidth: 1280,
      innerHeight: 720,
      addEventListener: () => {},
      removeEventListener: () => {},
    };

    try {
      const state = createInitialSimState(4499, 'britta');
      enterHub(state);
      const save: SaveData = {
        schemaVersion: 1,
        selectedOutcast: 'britta',
        selectedSkins: {
          britta: 'original',
          leifi: 'original',
          gustaf: 'original',
          einar: 'original',
          gunilla: 'original',
          trulls: 'original',
          stellan: 'original',
          hilda: 'original',
        },
        unlockedOutcasts: ['britta'],
        unlockedSkins: ['original'],
        skillRanks: {},
        unspentSkillPoints: 2,
        discoveredWeapons: [1015, 1206],
        discoveredEnemies: [],
        defeatedBosses: [],
        completedChallenges: [],
        activeModifiers: [],
        bestLoop: 0,
        totalRuns: 0,
        totalKills: 0,
        renderSettings: {
          targetFps: 120,
          pixelSnap60: false,
          screenshakeScale: 1,
          lightingEnabled: true,
          bloodEnabled: true,
          packMode: 'builtin',
        },
        audioSettings: {
          muted: false,
          masterVolume: 0.85,
          musicVolume: 0.7,
          sfxVolume: 0.85,
        },
        controllerSettings: { ...DEFAULT_CONTROLLER_SETTINGS },
        keybinds: {},
      };
      const metrics: RuntimeMetrics = {
        fps: 60,
        targetFps: 120,
        simHz: 60,
        tick: 0,
        interpAlpha: 0,
        entityCount: 1,
        projectileCount: 0,
        pickupCount: 0,
        packMode: 'builtin',
        customPackAvailable: false,
        stateHash: '00000000',
      };
      const cb: UiManagerCallbacks = {
        onNewRun: vi.fn(),
        onContinue: vi.fn(),
        onOpenHubPanel: vi.fn(),
        onLaunchOverworld: vi.fn(),
        onDeployNode: vi.fn(),
        onReturnToHub: vi.fn(),
        onReturnToTitle: vi.fn(),
        onLeaveToOverworld: vi.fn(),
        onRetryRun: vi.fn(),
        onStartNextLoop: vi.fn(),
        onToggleWorkbench: vi.fn(),
        onCloseWorkbench: vi.fn(),
        onResumeGame: vi.fn(),
        onSwapWeapon: vi.fn(),
        onSelectOutcast: vi.fn(),
        onSelectSkin: vi.fn(),
        onAllocateSkill: () => false,
        onToggleModifier: vi.fn(),
        onAttachMod: () => false,
        onDetachMod: () => false,
        onGoldenUpgrade: () => false,
        onBuyShopOffer: () => false,
        onUseCampfire: () => false,
        onUpdateRenderSettings: vi.fn(),
        onUpdateAudioSettings: vi.fn(),
        onUpdateControllerSettings: vi.fn(),
        onSetPackMode: async () => true,
        onLoadCustomPack: async () => ({ ok: false, spriteCount: 0, pageCount: 0 }),
        onStartRebind: vi.fn(),
        onCancelRebind: vi.fn(),
        onResetKeybinds: vi.fn(),
        onTouchInput: vi.fn(),
        onTouchAction: vi.fn(),
        onTouchDetected: vi.fn(),
        onPlayUiClick: vi.fn(),
        getBridge: () => ({ getState: () => state }) as ReturnType<UiManagerCallbacks['getBridge']>,
      };

      const ui = new UiManager(
        appRoot as unknown as HTMLElement,
        uiRoot as unknown as HTMLElement,
        cb,
      );
      const cursor = { x: 640, y: 360, visible: true };

      // 1. Open Hub station modal from Hub courtyard -> fresh open animates once
      state.hubPanel = 'challenges';
      ui.render(state, save, false, metrics, cursor, null, 100);
      const hubModal = uiRoot.querySelector('[data-testid="hub-modal-challenges"]');
      expect(hubModal).not.toBeNull();
      expect(hubModal!.classList.contains('kf-entering')).toBe(true);

      // 2. Switch directly from Hub station -> Workbench -> ZERO cross-shell pop!
      state.hubPanel = 'none';
      state.screenMode = 'workbench';
      ui.render(state, save, false, metrics, cursor, null, 116);
      const wbModal = uiRoot.querySelector('[data-testid="workbench-modal"]');
      expect(wbModal).not.toBeNull();
      expect(wbModal!.classList.contains('kf-entering')).toBe(false);
      expect(wbModal!.parentNode!.classList.contains('kf-entering')).toBe(false);

      // 3. Switch directly from Workbench -> Hub station -> ZERO cross-shell pop!
      state.screenMode = 'hub';
      state.hubPanel = 'loki';
      ui.render(state, save, false, metrics, cursor, null, 132);
      const lokiModal = uiRoot.querySelector('[data-testid="hub-modal-loki"]');
      expect(lokiModal).not.toBeNull();
      expect(lokiModal!.classList.contains('kf-entering')).toBe(false);

      // 4. Close to Hub courtyard then open Workbench fresh -> normal enter animation still works
      state.hubPanel = 'none';
      ui.render(state, save, false, metrics, cursor, null, 148);
      state.screenMode = 'workbench';
      ui.render(state, save, false, metrics, cursor, null, 164);
      const freshWb = uiRoot.querySelector('[data-testid="workbench-modal"]');
      expect(freshWb).not.toBeNull();
      expect(freshWb!.classList.contains('kf-entering')).toBe(true);

      ui.dispose();
    } finally {
      (globalThis as Record<string, unknown>).document = origDocument;
      (globalThis as Record<string, unknown>).window = origWindow;
    }
  });
});

describe('Gauntlet Leg 1 — Track 4: Ground Loot Comparison Card HUD-Safe Placement', () => {
  const hudObstacles: HudObstacleRect[] = [
    { left: 12, top: 12, right: 320, bottom: 184 }, // Top-Left vitals/weapons
    { left: 820, top: 12, right: 1268, bottom: 58 }, // Top-Right gold/stage/foes
    { left: 420, top: 12, right: 860, bottom: 72 }, // Top-Center Boss HP bar
    { left: 12, top: 644, right: 330, bottom: 708 }, // Bottom-Left ability/power
  ];

  const overlapsAny = (left: number, top: number, w: number, h: number, obs: HudObstacleRect[]): boolean =>
    obs.some((o) => left < o.right && left + w > o.left && top < o.bottom && top + h > o.top);

  it('[Repro: before-bot4-explorer] flips Ground Loot Card cleanly below Top-Right HUD instead of clamping to top: 12px', () => {
    const pos = computeHudSafeCardPosition(960, 48, 126, 416, 152, 1280, 720, hudObstacles);
    expect(pos.top).toBeGreaterThanOrEqual(66); // cleanly below Top-Right HUD (bottom=58 + 8px gap)
    expect(overlapsAny(pos.left, pos.top, 416, 152, hudObstacles)).toBe(false);
  });

  it('keeps Ground Loot Card clear of Top-Left vitals/weapons, Top-Center Boss HP bar, and Bottom-Left gauges', () => {
    // Near Top-Left HUD
    const tlPos = computeHudSafeCardPosition(160, 56, 132, 416, 152, 1280, 720, hudObstacles);
    expect(overlapsAny(tlPos.left, tlPos.top, 416, 152, hudObstacles)).toBe(false);

    // Near Top-Center Boss HP Bar
    const tcPos = computeHudSafeCardPosition(640, 48, 124, 416, 152, 1280, 720, hudObstacles);
    expect(tcPos.top).toBeGreaterThanOrEqual(80);
    expect(overlapsAny(tcPos.left, tcPos.top, 416, 152, hudObstacles)).toBe(false);

    // Near Bottom-Left ability/power HUD
    const blPos = computeHudSafeCardPosition(180, 620, 690, 416, 152, 1280, 720, hudObstacles);
    expect(overlapsAny(blPos.left, blPos.top, 416, 152, hudObstacles)).toBe(false);

    // Mid-arena pickup still anchors cleanly above the pickup
    const midPos = computeHudSafeCardPosition(640, 520, 600, 416, 152, 1280, 720, hudObstacles);
    expect(midPos.top).toBe(520 - 152);
    expect(midPos.left).toBe(640 - 208);
  });
});
