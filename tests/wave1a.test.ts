// ============================================================================
// KRUNKEDFALL — Wave 1A Regression Tests
// ============================================================================
// Covers:
//   1. TargetFps (30|60|90|120) round-trip, slider signature refresh, cold-boot
//      hasExistingSave() hygiene (settings-only save stays false).
//   2. Peripheral denylist (ROG CHAKRAM X), zero phantom fallback, resting axis
//      baseline calibration, no idle connect hijack, keyboard clears gamepad aim,
//      desktop KBM clears sticky touch badge, desktop Options hides touch sliders,
//      no dual FPS highlight when activeDevice !== 'gamepad'.
//   3. F9 PlaytestDrawer full DOM unmount (0 nodes when closed + blur active child),
//      Esc closes drawer without pausing, isBlockingGameplay() returns true while
//      open, and resetForGameplayResume() keeps mouse aim unlocked with zero stray
//      shots even while a drifting real gamepad axis rests above deadzone.
//   4. Kinetic enemy_hit crimson bloodColor, Hub Arsenal/Bestiary spacing & unified
//      station names, and Loki toast cleared across node/boss warps.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ControllerStatus,
  DebugBridge,
  RuntimeMetrics,
  SimState,
  TargetFps,
} from '../src/contracts/index.js';
import {
  SaveManager,
  createDefaultSaveData,
  sanitizeSaveData,
} from '../src/app/saveManager.js';
import {
  InputManager,
  TouchDetector,
  captureGamepadAxisBaseline,
  countConnectedGamepads,
  isRealGamepad,
  readNormalizedGamepad,
  selectActiveGamepad,
} from '../src/input/index.js';
import {
  createInitialSimState,
  createNeutralInput,
  drainSimEvents,
  enterHub,
  enterNode,
  spawnBossById,
  stepSim,
} from '../src/sim/index.js';
import { Overlays } from '../src/ui/overlays.js';
import { TitleScreen } from '../src/ui/titleScreen.js';
import { PlaytestDrawer } from '../src/ui/playtestDrawer.js';
import { UiManager } from '../src/ui/uiManager.js';

// ============================================================================
// LIGHTWEIGHT HEADLESS DOM STUB
// ============================================================================

class ClassListStub {
  private readonly owner: ElStub;
  constructor(owner: ElStub) {
    this.owner = owner;
  }
  private tokens(): string[] {
    return this.owner.className.split(/\s+/).filter(Boolean);
  }
  add(...names: string[]): void {
    const set = new Set(this.tokens());
    for (const n of names) if (n) set.add(n);
    this.owner.className = [...set].join(' ');
  }
  remove(...names: string[]): void {
    const drop = new Set(names);
    this.owner.className = this.tokens()
      .filter((t) => !drop.has(t))
      .join(' ');
  }
  toggle(name: string, force?: boolean): boolean {
    const has = this.contains(name);
    const next = force === undefined ? !has : force;
    if (next) this.add(name);
    else this.remove(name);
    return next;
  }
  contains(name: string): boolean {
    return this.tokens().includes(name);
  }
}

class StyleStub {
  private props = new Map<string, string>();
  display = '';
  [key: string]: unknown;
  setProperty(k: string, v: string): void {
    this.props.set(k, v);
  }
  getPropertyValue(k: string): string {
    return this.props.get(k) ?? '';
  }
}

class ElStub {
  public readonly tagName: string;
  public className = '';
  public readonly classList: ClassListStub;
  public readonly style = new StyleStub();
  public readonly dataset: Record<string, string> = {};
  public readonly attributes = new Map<string, string>();
  public readonly children: ElStub[] = [];
  public parentNode: ElStub | null = null;
  public value = '';
  public min = '';
  public max = '';
  public step = '';
  public type = '';
  public title = '';
  public placeholder = '';
  public multiple = false;
  public disabled = false;
  public textContent = '';
  private _innerHTML = '';
  public listeners = new Map<string, Array<(e: unknown) => void>>();
  public blurred = false;
  public focused = false;

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
    this.classList = new ClassListStub(this);
  }

  get innerHTML(): string {
    return this._innerHTML;
  }

  set innerHTML(val: string) {
    this._innerHTML = val;
    this.children.length = 0;
  }

  appendChild(child: ElStub): ElStub {
    if (child.parentNode) child.remove();
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  append(...nodes: Array<ElStub | string>): void {
    for (const n of nodes) {
      if (typeof n !== 'string') this.appendChild(n);
    }
  }

  removeChild(child: ElStub): ElStub {
    const idx = this.children.indexOf(child);
    if (idx >= 0) {
      this.children.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  remove(): void {
    if (this.parentNode) {
      this.parentNode.removeChild(this);
    }
  }

  contains(target: unknown): boolean {
    if (target === this) return true;
    for (const c of this.children) {
      if (c.contains(target)) return true;
    }
    return false;
  }

  setAttribute(k: string, v: string): void {
    this.attributes.set(k, v);
  }

  getAttribute(k: string): string | null {
    return this.attributes.get(k) ?? null;
  }

  addEventListener(type: string, fn: (e: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, fn: (e: unknown) => void): void {
    const list = this.listeners.get(type);
    if (!list) return;
    const idx = list.indexOf(fn);
    if (idx >= 0) list.splice(idx, 1);
  }

  dispatchEvent(ev: { type: string; [k: string]: unknown }): void {
    const list = this.listeners.get(ev.type) ?? [];
    for (const fn of list) fn(ev);
  }

  blur(): void {
    this.blurred = true;
    this.focused = false;
  }

  focus(): void {
    this.focused = true;
  }

  closest(selector: string): ElStub | null {
    let cur: ElStub | null = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }

  matches(selector: string): boolean {
    const parts = selector.split(',').map((s) => s.trim());
    return parts.some((sel) => {
      if (sel.startsWith('[data-testid="') && sel.endsWith('"]')) {
        const want = sel.slice('[data-testid="'.length, -2);
        return this.dataset.testid === want;
      }
      if (sel.startsWith('.')) {
        const cls = sel.slice(1).split('.');
        return cls.every((c) => this.classList.contains(c));
      }
      return this.tagName === sel.toUpperCase();
    });
  }

  querySelectorAll(selector: string): ElStub[] {
    const out: ElStub[] = [];
    const visit = (node: ElStub) => {
      for (const c of node.children) {
        if (c.matches(selector)) out.push(c);
        visit(c);
      }
    };
    visit(this);
    return out;
  }

  querySelector(selector: string): ElStub | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  getBoundingClientRect(): DOMRect {
    return {
      left: 0,
      top: 0,
      right: 1280,
      bottom: 720,
      width: 1280,
      height: 720,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    };
  }

  getContext(): null {
    return null;
  }
}

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(k: string) {
      return store.has(k) ? store.get(k)! : null;
    },
    key(i: number) {
      return [...store.keys()][i] ?? null;
    },
    removeItem(k: string) {
      store.delete(k);
    },
    setItem(k: string, v: string) {
      store.set(k, String(v));
    },
  };
}

function installMockDocument(): { doc: { createElement: (t: string) => ElStub; activeElement: ElStub | null; hidden: boolean; addEventListener: () => void; removeEventListener: () => void } } {
  const doc = {
    createElement: (tag: string) => new ElStub(tag),
    activeElement: null as ElStub | null,
    hidden: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
  vi.stubGlobal('document', doc);
  vi.stubGlobal('HTMLElement', ElStub);
  return { doc };
}

function createMockWindow() {
  const listeners = new Map<string, Array<(e: unknown) => void>>();
  const win = {
    addEventListener: (type: string, fn: (e: unknown) => void) => {
      const arr = listeners.get(type) ?? [];
      arr.push(fn);
      listeners.set(type, arr);
    },
    removeEventListener: (type: string, fn: (e: unknown) => void) => {
      const arr = listeners.get(type);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    },
    matchMedia: () => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }),
  };
  const dispatch = (type: string, event: unknown) => {
    for (const fn of listeners.get(type) ?? []) fn(event);
  };
  vi.stubGlobal('window', win);
  return { win, dispatch };
}

function makePad(opts: {
  id: string;
  index?: number;
  mapping?: GamepadMappingType;
  axes?: number[];
  buttonCount?: number;
  pressed?: number[];
  connected?: boolean;
}): Gamepad {
  const pressedSet = new Set(opts.pressed ?? []);
  const btnCount = opts.buttonCount ?? 16;
  const buttons: GamepadButton[] = Array.from({ length: btnCount }, (_, i) => ({
    pressed: pressedSet.has(i),
    touched: pressedSet.has(i),
    value: pressedSet.has(i) ? 1 : 0,
  }));
  return {
    id: opts.id,
    index: opts.index ?? 0,
    connected: opts.connected ?? true,
    mapping: opts.mapping ?? 'standard',
    axes: opts.axes ?? [0, 0, 0, 0],
    buttons,
    timestamp: 0,
    hapticActuators: [],
    vibrationActuator: undefined as unknown as GamepadHapticActuator,
  } as Gamepad;
}

function makeMetrics(state: SimState): RuntimeMetrics {
  return {
    fps: 90,
    targetFps: 90,
    simHz: 60,
    tick: state.tick,
    interpAlpha: 0,
    entityCount: state.enemies.length + 1,
    projectileCount: state.projectiles.length,
    pickupCount: state.pickups.length,
    packMode: 'builtin',
    customPackAvailable: false,
    stateHash: '0xdeadbeef',
  };
}

function makeBridge(state: SimState): DebugBridge {
  return {
    getState: () => state,
    getHash: () => '0xdeadbeef',
    getMetrics: () => makeMetrics(state),
    stepTicks: (n: number) => {
      for (let i = 0; i < n; i++) stepSim(state, createNeutralInput());
      return '0xdeadbeef';
    },
    warpToNode: (id: string) => {
      enterNode(state, id);
    },
    spawnBoss: (id) => {
      spawnBossById(state, id);
    },
    triggerBossPhase2: () => {},
    setOutcast: () => {},
    setSkin: () => {},
    grantWeapon: () => {},
    grantMod: () => false,
    grantResources: () => {},
    triggerFreezeStorm: () => {},
    setGodMode: (en: boolean) => {
      state.godMode = en;
    },
    setPackMode: async () => false,
    setRenderSettings: () => {},
    setScreenMode: (mode) => {
      state.screenMode = mode;
    },
    resetSave: () => {},
    listBosses: () => ['fenrir', 'skadi', 'loki_body', 'hel', 'surtur', 'krunked'],
    listNodes: () => ['act0_hub', 'act1_canyon'],
  };
}

// ============================================================================
// TRACK 1 & 2: SAVE HYGIENE, 90 FPS ROUND-TRIP & OPTIONS SLIDER REACTIVITY
// ============================================================================

describe('Wave 1A Track 1 & 2 — Save Hygiene, TargetFps 90 & Options Reactivity', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', createMemoryStorage());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('round-trips TargetFps 30 | 60 | 90 | 120 and keeps hasExistingSave() false for settings-only writes', () => {
    const mgr = new SaveManager();
    expect(mgr.hasExistingSave()).toBe(false);
    expect(mgr.getData().discoveredEnemies).toEqual([]);

    for (const fps of [30, 60, 90, 120] as TargetFps[]) {
      mgr.getData().renderSettings.targetFps = fps;
      mgr.save();
      const reloaded = new SaveManager();
      expect(reloaded.getData().renderSettings.targetFps).toBe(fps);
      // Writing settings on Title must NEVER manufacture a bogus CONTINUE save
      expect(reloaded.hasExistingSave()).toBe(false);
    }

    // Invalid value falls back to default (120)
    expect(sanitizeSaveData({ renderSettings: { targetFps: 144 } }).renderSettings.targetFps).toBe(120);

    // Genuine progression unlocks hasExistingSave()
    mgr.getData().totalRuns = 1;
    mgr.save();
    expect(new SaveManager().hasExistingSave()).toBe(true);
  });

  it('refreshes all 7 numeric sliders in Options when save resets or mutates externally and exposes toggle testids', () => {
    installMockDocument();
    const parent = new ElStub('div');
    const overlays = new Overlays(parent as unknown as HTMLElement, {
      onCloseOverlay: vi.fn(),
      onResumeGame: vi.fn(),
      onOpenOptions: vi.fn(),
      onOpenKeybinds: vi.fn(),
      onReturnToHub: vi.fn(),
      onReturnToTitle: vi.fn(),
      onLeaveToOverworld: vi.fn(),
      onRetryRun: vi.fn(),
      onStartNextLoop: vi.fn(),
      onAttachMod: () => false,
      onDetachMod: () => false,
      onGoldenUpgrade: () => false,
      onBuyShopOffer: () => false,
      onUseCampfire: () => false,
      onUpdateRenderSettings: vi.fn(),
      onUpdateAudioSettings: vi.fn(),
      onUpdateControllerSettings: vi.fn(),
      onSetPackMode: async () => false,
      onLoadCustomPack: async () => ({ ok: true, spriteCount: 10, pageCount: 1 }),
      onClearCustomPack: async () => {},
      onStartRebind: vi.fn(),
      onResetKeybinds: vi.fn(),
      onPlayUiClick: vi.fn(),
    });

    const state = createInitialSimState(42, 'britta');
    const save = createDefaultSaveData();
    const touchStatus: ControllerStatus = {
      activeDevice: 'touch',
      touchSensed: true,
      touchControlsVisible: true,
      gamepadConnected: false,
      gamepadProfile: 'generic',
      gamepadName: '',
      gamepadCount: 0,
      isTeslaBrowser: false,
    };

    overlays.render('options', state, save, 'builtin', false, null, touchStatus);
    expect(parent.querySelector('[data-testid="opt-fps-90"]')).not.toBeNull();
    expect(parent.querySelector('[data-testid="opt-lighting-toggle"]')).not.toBeNull();
    expect(parent.querySelector('[data-testid="opt-blood-toggle"]')).not.toBeNull();
    expect(parent.querySelector('[data-testid="opt-audio-mute-toggle"]')).not.toBeNull();
    expect(parent.querySelector('[data-testid="opt-load-custom-pack-btn"]')).not.toBeNull();
    expect(parent.querySelector('[data-testid="opt-clear-custom-pack-btn"]')).not.toBeNull();

    // Mutate all 7 numeric sliders externally (simulating debug bridge or resetSave)
    save.renderSettings.screenshakeScale = 0.3;
    save.audioSettings.masterVolume = 0.25;
    save.audioSettings.musicVolume = 0.15;
    save.audioSettings.sfxVolume = 0.45;
    save.controllerSettings.deadzone = 0.3;
    save.controllerSettings.touchOpacity = 0.5;
    save.controllerSettings.touchScale = 1.25;

    overlays.render('options', state, save, 'builtin', false, null, touchStatus);

    expect(parent.querySelector('[data-testid="opt-screenshake"]')?.value).toBe('0.3');
    expect(parent.querySelector('[data-testid="opt-master-volume"]')?.value).toBe('0.25');
    expect(parent.querySelector('[data-testid="opt-music-volume"]')?.value).toBe('0.15');
    expect(parent.querySelector('[data-testid="opt-sfx-volume"]')?.value).toBe('0.45');
    expect(parent.querySelector('[data-testid="opt-controller-deadzone"]')?.value).toBe('0.3');
    expect(parent.querySelector('[data-testid="opt-touch-opacity"]')?.value).toBe('0.5');
    expect(parent.querySelector('[data-testid="opt-touch-scale"]')?.value).toBe('1.25');

    // Desktop KBM status hides touch opacity/size sliders and clears sticky touch banner
    const desktopAfterTouch: ControllerStatus = {
      ...touchStatus,
      activeDevice: 'keyboard',
      touchControlsVisible: false,
      touchSensed: true,
    };
    overlays.render('options', state, save, 'builtin', false, null, desktopAfterTouch);
    expect(parent.querySelector('[data-testid="opt-touch-opacity"]')).toBeNull();
    expect(parent.querySelector('[data-testid="opt-touch-scale"]')).toBeNull();
    const badge = parent.querySelector('[data-testid="options-controller-badge"]');
    expect(badge?.children[1]?.textContent).toBe('KEYBOARD & MOUSE');
  });

  it('hides sticky touch badge on Title Screen once keyboard/mouse input is active and renders LOAD PACK', () => {
    installMockDocument();
    const parent = new ElStub('div');
    const title = new TitleScreen(parent as unknown as HTMLElement, {
      onNewRun: vi.fn(),
      onContinue: vi.fn(),
      onOpenOptions: vi.fn(),
      onOpenKeybinds: vi.fn(),
      onSetPackMode: async () => false,
      onLoadCustomPack: async () => ({ ok: false, spriteCount: 0, pageCount: 0 }),
      onPlayUiClick: vi.fn(),
    });
    title.setVisible(true);
    const save = createDefaultSaveData();

    title.render(save, false, 'builtin', false, {
      activeDevice: 'keyboard',
      touchSensed: true,
      touchControlsVisible: false,
      gamepadConnected: false,
      gamepadProfile: 'generic',
      gamepadName: '',
      gamepadCount: 0,
      isTeslaBrowser: false,
    });
    expect(parent.querySelector('[data-testid="title-controller-badge"]')).toBeNull();
    expect(parent.querySelector('[data-testid="title-continue-btn"]')).toBeNull();
    expect(parent.querySelector('[data-testid="load-custom-pack-btn"]')?.innerHTML).toContain('LOAD PACK');
  });
});

// ============================================================================
// TRACK 3: PERIPHERAL DENYLIST, BASELINE CALIBRATION & NO IDLE HIJACK
// ============================================================================

describe('Wave 1A Track 3 — Input Arbitration, Denylist & Resting Baseline Calibration', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('filters out ROG CHAKRAM X / mice / keyboards / non-standard dongles and never falls back to allCandidates', () => {
    const chakram = makePad({
      id: 'ROG CHAKRAM X (Vendor: 0b05 Product: 1a1a)',
      axes: [0.25, 0, 0, 0],
    });
    const mouse = makePad({ id: 'Logitech Gaming Mouse G502', axes: [0.4, 0] });
    const keyboard = makePad({ id: 'Wooting 60HE Keyboard', axes: [0, 0, 0, 0] });
    const tartarus = makePad({ id: 'Razer Tartarus Pro', axes: [0.3, 0] });
    const corsairDongle = makePad({
      id: 'Corsair Slipstream Wireless Dongle',
      mapping: '',
      axes: [0.2, 0],
      buttonCount: 4,
    });
    const phantom = makePad({ id: 'Empty HID', axes: [], buttonCount: 0 });

    for (const p of [chakram, mouse, keyboard, tartarus, corsairDongle, phantom]) {
      expect(isRealGamepad(p)).toBe(false);
    }
    const onlyJunk = [chakram, mouse, keyboard, tartarus, corsairDongle, phantom];
    expect(countConnectedGamepads(onlyJunk)).toBe(0);
    expect(selectActiveGamepad(onlyJunk, -1, 0.16)).toBeNull();

    // Real Xbox Wireless Receiver remains accepted
    const xbox = makePad({ id: 'Xbox 360 Wireless Receiver (045e)', index: 2 });
    expect(isRealGamepad(xbox)).toBe(true);
    expect(countConnectedGamepads([...onlyJunk, xbox])).toBe(1);
    expect(selectActiveGamepad([...onlyJunk, xbox], -1, 0.16)).toBe(xbox);
  });

  it('suppresses unchanging resting axis drift until a delta > 0.14 or button press occurs', () => {
    const driftingPad = makePad({
      id: 'Xbox Wireless Controller (045e)',
      axes: [0.25, 0, 0.3, 0],
    });
    const baseline = captureGamepadAxisBaseline(driftingPad);

    // Unchanging resting offset above 0.16 deadzone stays completely silent
    const idleNorm = readNormalizedGamepad(driftingPad, 0.16, false, baseline, true);
    expect(idleNorm.hasActivity).toBe(false);
    expect(idleNorm.moveX).toBe(0);
    expect(idleNorm.aimMagnitude).toBe(0);

    // Small jitter within 0.14 tolerance remains suppressed
    const jitterPad = makePad({
      id: 'Xbox Wireless Controller (045e)',
      axes: [0.35, 0.05, 0.25, 0],
    });
    expect(readNormalizedGamepad(jitterPad, 0.16, false, baseline, true).hasActivity).toBe(false);

    // Deliberate stick delta > 0.14 releases baseline suppression immediately
    const pushedPad = makePad({
      id: 'Xbox Wireless Controller (045e)',
      axes: [0.65, 0, 0.3, 0],
    });
    const activeNorm = readNormalizedGamepad(pushedPad, 0.16, false, baseline, true);
    expect(activeNorm.hasActivity).toBe(true);
    expect(activeNorm.moveX).toBeGreaterThan(0.4);
  });

  it('does not switch activeDevice to gamepad on idle connect and clears usingGamepadAim on keydown', () => {
    const { dispatch } = createMockWindow();
    const chakram = makePad({
      id: 'ROG CHAKRAM X',
      index: 0,
      axes: [0.25, 0, 0, 0],
    });
    const xbox = makePad({
      id: 'Xbox Wireless Controller (045e)',
      index: 1,
      axes: [0.25, 0, 0, 0],
    });
    let pads: Gamepad[] = [chakram];
    vi.stubGlobal('navigator', {
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
      maxTouchPoints: 0,
      getGamepads: () => pads,
    });

    const canvas = new ElStub('canvas') as unknown as HTMLCanvasElement;
    const input = new InputManager(canvas, (x, y) => ({ x, y }));
    input.attach();

    // Denied peripheral connect event is ignored completely
    dispatch('gamepadconnected', { gamepad: chakram });
    input.pollGamepad(100);
    expect(input.getControllerStatus().gamepadConnected).toBe(false);
    expect(input.getControllerStatus().activeDevice).toBe('keyboard');

    // Idle real controller connect with resting drift records connected but does NOT hijack activeDevice
    pads = [chakram, xbox];
    dispatch('gamepadconnected', { gamepad: xbox });
    input.pollGamepad(120);
    expect(input.getControllerStatus().gamepadConnected).toBe(true);
    expect(input.getControllerStatus().activeDevice).toBe('keyboard');

    // Deliberate right-stick movement enables gamepad aim
    pads = [
      makePad({
        id: 'Xbox Wireless Controller (045e)',
        index: 1,
        axes: [0, 0, 0.95, 0],
      }),
    ];
    input.pollGamepad(140);
    expect(input.getControllerStatus().activeDevice).toBe('gamepad');
    expect(input.isUsingGamepad()).toBe(true);

    // Keyboard keydown clears usingGamepadAim just like usingTouchAim
    dispatch('keydown', {
      code: 'KeyD',
      repeat: false,
      target: null,
      preventDefault: vi.fn(),
    });
    expect(input.getControllerStatus().activeDevice).toBe('keyboard');
    expect(input.isUsingGamepad()).toBe(false);

    input.detach();
  });

  it('keeps touchControlsVisible false on desktop KBM boot and toggles cleanly on touch -> KBM', () => {
    createMockWindow();
    vi.stubGlobal('navigator', {
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
      maxTouchPoints: 10,
    });
    const det = new TouchDetector();
    expect(det.shouldShowTouchControls()).toBe(false);
    expect(det.getActiveDevice()).toBe('keyboard');

    det.notifyTouch(1000);
    expect(det.shouldShowTouchControls()).toBe(true);
    det.notifyKeyboardOrMouse(false, 1050);
    expect(det.shouldShowTouchControls()).toBe(false);
    expect(det.getActiveDevice()).toBe('keyboard');
  });
});

// ============================================================================
// TRACK 4: F9 PLAYTEST DRAWER ZERO-CLUTTER UNMOUNT & CLOSE-FRAME RESUME
// ============================================================================

describe('Wave 1A Track 4 — F9 Drawer Unmount, Esc Priority & Drifting-Pad Resume', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('mounts 0 DOM nodes when closed, blurs active child before unmount, blocks gameplay, and closes on Esc without pausing', () => {
    const { doc } = installMockDocument();
    createMockWindow();
    const appRoot = new ElStub('div');
    const uiRoot = new ElStub('div');
    const state = createInitialSimState(77, 'britta');
    enterNode(state, 'act1_canyon');
    const onClosed = vi.fn();

    const ui = new UiManager(
      appRoot as unknown as HTMLElement,
      uiRoot as unknown as HTMLElement,
      {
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
        onSetPackMode: async () => false,
        onLoadCustomPack: async () => ({ ok: false, spriteCount: 0, pageCount: 0 }),
        onClearCustomPack: async () => {},
        onPlaytestDrawerClosed: onClosed,
        onStartRebind: vi.fn(),
        onCancelRebind: vi.fn(),
        onResetKeybinds: vi.fn(),
        onTouchInput: vi.fn(),
        onTouchAction: vi.fn(),
        onTouchDetected: vi.fn(),
        onPlayUiClick: vi.fn(),
        getBridge: () => makeBridge(state),
      },
    );

    // Closed at cold boot: 0 drawer nodes in #ui-root
    expect(ui.isPlaytestDrawerOpen()).toBe(false);
    expect(ui.isBlockingGameplay(state)).toBe(false);
    expect(uiRoot.querySelectorAll('[data-testid="playtest-drawer"]')).toHaveLength(0);

    // Open drawer: mounted & blocks gameplay (freezes sim stepping)
    ui.togglePlaytestDrawer();
    expect(ui.isPlaytestDrawerOpen()).toBe(true);
    expect(ui.isBlockingGameplay(state)).toBe(true);
    const searchInput = uiRoot.querySelector('[data-testid="drawer-weapon-search"]')!;
    expect(searchInput).not.toBeNull();
    expect(uiRoot.querySelector('[data-testid="drawer-mod-search"]')).not.toBeNull();
    expect(uiRoot.querySelector('[data-testid="drawer-step-1"]')).not.toBeNull();
    expect(uiRoot.querySelector('[data-testid="drawer-step-10"]')).not.toBeNull();
    expect(uiRoot.querySelector('[data-testid="drawer-step-60"]')).not.toBeNull();
    doc.activeElement = searchInput;

    // Escape closes drawer FIRST without pausing gameplay, blurs focused input, and removes all drawer nodes
    ui.handleEscapeKey(state);
    expect(ui.isPlaytestDrawerOpen()).toBe(false);
    expect(state.paused).toBe(false);
    expect(searchInput.blurred).toBe(true);
    expect(uiRoot.querySelectorAll('[data-testid="playtest-drawer"]')).toHaveLength(0);
    expect(onClosed).toHaveBeenCalledTimes(1);

    // Direct PlaytestDrawer also reports 0 child nodes when closed
    const standaloneParent = new ElStub('div');
    const drawer = new PlaytestDrawer(standaloneParent as unknown as HTMLElement, {
      getBridge: () => makeBridge(state),
      onClose: () => drawer.setOpen(false),
      onPlayUiClick: vi.fn(),
    });
    expect(standaloneParent.children).toHaveLength(0);
    drawer.setOpen(true);
    expect(standaloneParent.children).toHaveLength(1);
    drawer.setOpen(false);
    expect(standaloneParent.children).toHaveLength(0);
  });

  it('keeps close-frame mouse aim unlocked with zero stray shots even with a drifting resting gamepad axis', () => {
    const { dispatch } = createMockWindow();
    const driftingXbox = makePad({
      id: 'Xbox Wireless Controller (045e)',
      index: 0,
      axes: [0.28, 0, 0.34, 0],
    });
    vi.stubGlobal('navigator', {
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
      maxTouchPoints: 0,
      getGamepads: () => [driftingXbox],
    });

    const canvasEl = new ElStub('canvas');
    const input = new InputManager(
      canvasEl as unknown as HTMLCanvasElement,
      (x, y) => ({ x, y }),
      undefined,
      undefined,
      { twinStickAutoFire: true },
    );
    input.attach();
    const state = createInitialSimState(99, 'britta');
    enterNode(state, 'act1_canyon');

    // Hold primary mouse down before closing drawer
    dispatch('mousedown', { button: 0, clientX: 400, clientY: 300, target: null });
    input.resetForGameplayResume(true);
    expect(canvasEl.focused).toBe(true);

    // Move across 3 coordinates while resting gamepad axis drifts continuously at [0.28, 0, 0.34, 0]
    for (const [cx, cy] of [
      [320, 200],
      [640, 360],
      [980, 480],
    ]) {
      dispatch('mousemove', { clientX: cx, clientY: cy });
      input.pollGamepad(cx);
      const frame = input.sampleInputFrame(state);
      expect(frame.firePrimary).toBe(false);
      expect(frame.firePrimaryPressed).toBe(false);
      expect(frame.aimWorldX).toBe(cx);
      expect(frame.aimWorldY).toBe(cy);
      expect(input.getControllerStatus().activeDevice).toBe('keyboard');
    }

    input.detach();
  });
});

// ============================================================================
// TRACK 5 & BLOOD: HUB SPACING/NAMING, TOAST CLEAR & CRIMSON KINETIC HIT
// ============================================================================

describe('Wave 1A Track 5 & Blood — Hub Layout, Stale Toast Clearing & Crimson Hit Blood', () => {
  it('separates Hub ARSENAL and BESTIARY cleanly with unified labels', () => {
    const state = createInitialSimState(123, 'britta');
    enterHub(state);
    const byId = new Map(state.hubInteractables.map((h) => [h.id, h]));
    expect(byId.get('weapondex')?.label).toBe('ARSENAL');
    expect(byId.get('enemydex')?.label).toBe('BESTIARY');
    expect(byId.get('jotunn_matic')?.label).toBe('CLONES');
    expect(byId.get('modifiers')?.label).toBe('MODIFIERS');
    const gap = Math.abs((byId.get('enemydex')?.x ?? 0) - (byId.get('weapondex')?.x ?? 0));
    expect(gap).toBeGreaterThanOrEqual(96);
  });

  it('clears stale lokiToast when warping to a boss arena and populates crimson bloodColor on kinetic hits', () => {
    const state = createInitialSimState(55, 'britta');
    enterNode(state, 'act1_canyon');
    state.lokiToast = { text: 'STALE ACT 1 TOAST', ticksLeft: 180 };

    enterNode(state, 'act1_fenrir');
    expect(state.lokiToast).toBeNull();

    state.lokiToast = { text: 'ANOTHER STALE TOAST', ticksLeft: 120 };
    spawnBossById(state, 'fenrir');
    expect(state.lokiToast).toBeNull();

    // Place enemy directly in front of player and fire kinetic starting weapon
    enterNode(state, 'act1_canyon');
    state.roomTransition = null;
    const target = state.enemies.find((e) => e.defId === 'bandit' || e.defId === 'wolf') ?? state.enemies[0];
    target.defId = 'bandit';
    target.x = state.player.x + 28;
    target.y = state.player.y;
    target.prevX = target.x;
    target.prevY = target.y;
    drainSimEvents(state);

    let sawHitBlood: string | undefined;
    for (let t = 0; t < 15 && !sawHitBlood; t++) {
      stepSim(state, {
        ...createNeutralInput(),
        aimWorldX: target.x,
        aimWorldY: target.y,
        firePrimary: true,
        firePrimaryPressed: t === 0,
      });
      for (const ev of drainSimEvents(state)) {
        if (ev.type === 'enemy_hit') {
          sawHitBlood = ev.bloodColor;
        }
      }
    }
    expect(sawHitBlood).toBe('#d90429');
  });
});
