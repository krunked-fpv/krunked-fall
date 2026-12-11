// ============================================================================
// KRUNKEDFALL — Wave 4C Menu Ergonomics, Balance Round 3 & Micro-Polish Suite
// ============================================================================

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  TileKind,
  type DebugBridge,
  type HubPanel,
  type SimState,
} from '../src/contracts/index.js';
import { createDefaultSaveData } from '../src/app/saveManager.js';
import {
  ENEMIES,
  OVERWORLD_NODE_BY_ID,
  WEAPONS,
  getWeaponDef,
} from '../src/data/index.js';
import { InputManager } from '../src/input/index.js';
import {
  BASE_MAX_AMMO,
  EXIT_DWELL_REQUIRED_TICKS,
  EXIT_INTERACT_RADIUS,
  EXIT_PROMPT_RADIUS,
  EXPLOSIVE_BARREL_MAX_SELF_DAMAGE,
  MAX_WAKE_STAGGER_TICKS,
  applyDamageToEnemy,
  attachModToWeapon,
  buyShopOffer,
  computeEffectiveWeaponStats,
  computePocketWakeStagger,
  createEmptyTileMap,
  createEnemyState,
  createInitialSimState,
  createNeutralInput,
  damageTile,
  detachModFromWeapon,
  drainSimEvents,
  enterHub,
  enterNode,
  enterOverworld,
  equipWeaponByUniqueId,
  generateShopOffers,
  getExitHatchPromptText,
  grantPlayerXp,
  isExplosiveBarrelCoord,
  setTileAt,
  stepSim,
  tileToWorldCenter,
} from '../src/sim/index.js';
import { HUB_STATION_TABS, HubUi } from '../src/ui/hubUi.js';
import { Overlays } from '../src/ui/overlays.js';
import { OverworldUi } from '../src/ui/overworldUi.js';
import { UiManager } from '../src/ui/uiManager.js';

class MiniClassList {
  private readonly set = new Set<string>();
  add(...tokens: string[]): void {
    for (const t of tokens) if (t) this.set.add(t);
  }
  remove(...tokens: string[]): void {
    for (const t of tokens) this.set.delete(t);
  }
  toggle(token: string, force?: boolean): boolean {
    if (force === undefined) {
      if (this.set.has(token)) {
        this.set.delete(token);
        return false;
      }
      this.set.add(token);
      return true;
    }
    if (force) this.set.add(token);
    else this.set.delete(token);
    return force;
  }
  contains(token: string): boolean {
    return this.set.has(token);
  }
  setFromString(raw: string): void {
    this.set.clear();
    for (const part of raw.split(/\s+/)) {
      if (part) this.set.add(part);
    }
  }
  toString(): string {
    return Array.from(this.set).join(' ');
  }
}

class MiniEl {
  public readonly tagName: string;
  public parentNode: MiniEl | null = null;
  public readonly children: MiniEl[] = [];
  public readonly dataset: Record<string, string> = {};
  public readonly attributes = new Map<string, string>();
  public readonly classList = new MiniClassList();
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
  public draggable = false;
  public focused = false;
  public blurred = false;
  public isContentEditable = false;
  private readonly listeners = new Map<string, Array<(ev: Record<string, unknown>) => void>>();

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
    const styleObj: Record<string, unknown> = {
      setProperty(k: string, v: string) {
        styleObj[k] = v;
      },
    };
    this.style = styleObj as MiniEl['style'];
  }

  get className(): string {
    return this.classList.toString();
  }
  set className(val: string) {
    this.classList.setFromString(val);
  }
  get innerHTML(): string {
    return this._innerHTML;
  }
  set innerHTML(val: string) {
    this._innerHTML = val;
    this.children.length = 0;
  }
  setAttribute(name: string, val: string): void {
    this.attributes.set(name, val);
    if (name === 'class') this.className = val;
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }
  insertAdjacentHTML(_pos: string, html: string): void {
    this._innerHTML += html;
  }
  appendChild<T extends MiniEl>(child: T): T {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  append(...nodes: MiniEl[]): void {
    for (const n of nodes) this.appendChild(n);
  }
  remove(): void {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx >= 0) this.parentNode.children.splice(idx, 1);
    this.parentNode = null;
  }
  addEventListener(type: string, fn: (ev: Record<string, unknown>) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(fn);
    this.listeners.set(type, arr);
  }
  removeEventListener(type: string, fn: (ev: Record<string, unknown>) => void): void {
    const arr = this.listeners.get(type);
    if (!arr) return;
    const idx = arr.indexOf(fn);
    if (idx >= 0) arr.splice(idx, 1);
  }
  dispatchEvent(ev: { type: string; [k: string]: unknown }): void {
    const event: { type: string; [k: string]: unknown } = {
      target: this,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
      ...ev,
    };
    const arr = this.listeners.get(String(event.type)) ?? [];
    for (const fn of [...arr]) fn(event);
  }
  click(): void {
    if (this.disabled) return;
    this.dispatchEvent({ type: 'click', target: this });
  }
  focus(): void {
    this.focused = true;
    this.dispatchEvent({ type: 'focus', target: this });
  }
  blur(): void {
    this.blurred = true;
    this.focused = false;
  }
  matches(selector: string): boolean {
    return selector.split(',').some((raw) => {
      const sel = raw.trim();
      if (sel.startsWith('[data-testid="') && sel.endsWith('"]')) {
        return this.dataset.testid === sel.slice('[data-testid="'.length, -2);
      }
      if (sel.startsWith('.')) {
        return sel
          .slice(1)
          .split('.')
          .every((c) => this.classList.contains(c));
      }
      return this.tagName === sel.toUpperCase();
    });
  }
  closest(selector: string): MiniEl | null {
    let cur: MiniEl | null = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  querySelectorAll(selector: string): MiniEl[] {
    const out: MiniEl[] = [];
    const visit = (node: MiniEl): void => {
      for (const child of node.children) {
        if (child.matches(selector)) out.push(child);
        visit(child);
      }
    };
    visit(this);
    return out;
  }
  querySelector(selector: string): MiniEl | null {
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

function installDomEnv(): {
  root: MiniEl;
  dispatchWindowKey: (code: string, key: string, target?: MiniEl | null) => void;
  dispatchWindowMouse: (type: string, button: number, target: MiniEl) => void;
} {
  const root = new MiniEl('div');
  const winListeners = new Map<string, Array<(ev: Record<string, unknown>) => void>>();
  const doc = {
    createElement: (tag: string) => new MiniEl(tag),
    createElementNS: (_ns: string, tag: string) => new MiniEl(tag),
    activeElement: null as MiniEl | null,
    hidden: false,
    body: root,
    querySelector: (sel: string) => root.querySelector(sel),
    querySelectorAll: (sel: string) => root.querySelectorAll(sel),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
  const win = {
    innerWidth: 1280,
    innerHeight: 720,
    devicePixelRatio: 1,
    addEventListener: (type: string, fn: (ev: Record<string, unknown>) => void) => {
      const list = winListeners.get(type) ?? [];
      list.push(fn);
      winListeners.set(type, list);
    },
    removeEventListener: (type: string, fn: (ev: Record<string, unknown>) => void) => {
      const list = winListeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    matchMedia: () => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }),
  };

  vi.stubGlobal('document', doc);
  vi.stubGlobal('window', win);
  vi.stubGlobal('Element', MiniEl);
  vi.stubGlobal('HTMLElement', MiniEl);

  return {
    root,
    dispatchWindowKey: (code: string, key: string, target: MiniEl | null = null) => {
      const ev = {
        type: 'keydown',
        code,
        key,
        repeat: false,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        target,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      };
      for (const fn of [...(winListeners.get('keydown') ?? [])]) fn(ev);
      for (const fn of [...(winListeners.get('keyup') ?? [])]) fn({ ...ev, type: 'keyup' });
    },
    dispatchWindowMouse: (type: string, button: number, target: MiniEl) => {
      const ev = {
        type,
        button,
        clientX: 40,
        clientY: 40,
        target,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      };
      for (const fn of [...(winListeners.get(type) ?? [])]) fn(ev);
    },
  };
}

function makeStubBridge(state: SimState): DebugBridge {
  return {
    getState: () => state,
    getHash: () => '00000000',
    getMetrics: () => ({
      fps: 60,
      targetFps: 60,
      simHz: 60,
      tick: state.tick,
      interpAlpha: 0,
      entityCount: 1,
      projectileCount: 0,
      pickupCount: 0,
      packMode: 'builtin',
      customPackAvailable: false,
      stateHash: '00000000',
    }),
    stepTicks: () => '00000000',
    warpToNode: () => {},
    spawnBoss: () => {},
    triggerBossPhase2: () => {},
    setOutcast: () => {},
    setSkin: () => {},
    grantWeapon: () => {},
    grantMod: () => false,
    grantResources: () => {},
    triggerFreezeStorm: () => {},
    setGodMode: () => {},
    setPackMode: async () => false,
    setRenderSettings: () => {},
    setScreenMode: () => {},
    resetSave: () => {},
    listBosses: () => [],
    listNodes: () => [],
  };
}

function makeOverlayCallbacks(overrides: Partial<ConstructorParameters<typeof Overlays>[1]> = {}) {
  return {
    onCloseOverlay: vi.fn(),
    onResumeGame: vi.fn(),
    onOpenOptions: vi.fn(),
    onOpenKeybinds: vi.fn(),
    onReturnToHub: vi.fn(),
    onReturnToTitle: vi.fn(),
    onLeaveToOverworld: vi.fn(),
    onRetryRun: vi.fn(),
    onStartNextLoop: vi.fn(),
    onAttachMod: vi.fn(() => true),
    onDetachMod: vi.fn(() => true),
    onGoldenUpgrade: vi.fn(() => true),
    onBuyShopOffer: vi.fn(() => true),
    onSwapWeapon: vi.fn(),
    onUseCampfire: vi.fn(() => true),
    onUpdateRenderSettings: vi.fn(),
    onUpdateAudioSettings: vi.fn(),
    onUpdateControllerSettings: vi.fn(),
    onSetPackMode: vi.fn(async () => true),
    onLoadCustomPack: vi.fn(async () => ({ ok: false, spriteCount: 0, pageCount: 0 })),
    onStartRebind: vi.fn(),
    onResetKeybinds: vi.fn(),
    onPlayUiClick: vi.fn(),
    onPlayUiConfirm: vi.fn(),
    onPlayUiError: vi.fn(),
    ...overrides,
  };
}

describe('Wave 4C — Track 1 Menu Ergonomics & Zero-Stray-Click Dismissal', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('closes overlays (including Shop, Workbench, Pause, Options) via direct backdrop click, ignores inside-drag release, and flushes primary fire latches', () => {
    const { root, dispatchWindowMouse } = installDomEnv();
    const canvas = new MiniEl('canvas');
    const input = new InputManager(
      canvas as unknown as HTMLCanvasElement,
      (x, y) => ({ x, y }),
    );
    input.attach();

    const state = createInitialSimState(4301, 'britta');
    enterNode(state, 'act1_canyon');
    state.roomTransition = null;
    state.screenMode = 'workbench';
    const save = createDefaultSaveData();

    const onCloseOverlay = vi.fn(() => {
      state.screenMode = 'combat';
      input.setUiBlockingGameplay(false);
      input.resetForGameplayResume(false);
    });
    const overlays = new Overlays(root as unknown as HTMLElement, makeOverlayCallbacks({ onCloseOverlay }));
    const backdrop = root.querySelector('[data-testid="overlay-modal-backdrop"]')!;

    for (const kind of ['workbench', 'shop', 'campfire', 'pause', 'options', 'keybinds'] as const) {
      onCloseOverlay.mockClear();
      input.setUiBlockingGameplay(true);
      if (kind === 'shop') state.shopOffers = generateShopOffers(state);
      overlays.render(kind, state, save, 'builtin', false, null);

      // Dragging starting inside the modal and releasing on the backdrop must NOT dismiss
      const innerModal = backdrop.children[0];
      backdrop.dispatchEvent({ type: 'mousedown', target: innerModal });
      backdrop.dispatchEvent({ type: 'click', target: backdrop });
      expect(onCloseOverlay, `${kind} should not dismiss on inside-out drag`).not.toHaveBeenCalled();

      // Clicking directly on the dark backdrop dismisses cleanly with zero stray primary fire
      backdrop.dispatchEvent({ type: 'mousedown', target: backdrop });
      dispatchWindowMouse('mousedown', 0, backdrop);
      backdrop.dispatchEvent({ type: 'click', target: backdrop });
      expect(onCloseOverlay, `${kind} should dismiss on direct backdrop click`).toHaveBeenCalledTimes(1);

      const frame = input.sampleInputFrame(state);
      expect(frame.firePrimary).toBe(false);
      expect(frame.firePrimaryPressed).toBe(false);
      expect(frame.interactPressed).toBe(false);
    }

    overlays.dispose();
    input.detach();
  });

  it('routes universal Esc dismissal top-down and Tab Workbench toggle cleanly without leaking fire latches', () => {
    const { root, dispatchWindowKey } = installDomEnv();
    const appRoot = new MiniEl('div');
    const canvas = new MiniEl('canvas');
    const input = new InputManager(
      canvas as unknown as HTMLCanvasElement,
      (x, y) => ({ x, y }),
    );
    input.attach();

    const state = createInitialSimState(4302, 'britta');
    enterHub(state);
    let returnMode: 'hub' | 'overworld' | 'combat' = 'hub';
    const resumeSpy = vi.fn(() => {
      input.resetForGameplayResume(false);
    });

    const toggleWorkbench = (): void => {
      if (state.screenMode === 'workbench') {
        state.screenMode = returnMode;
        resumeSpy();
      } else if (state.screenMode === 'hub' || state.screenMode === 'overworld' || state.screenMode === 'combat') {
        returnMode = state.screenMode;
        state.hubPanel = 'none';
        state.screenMode = 'workbench';
      }
    };

    const ui = new UiManager(
      appRoot as unknown as HTMLElement,
      root as unknown as HTMLElement,
      {
        ...makeOverlayCallbacks(),
        onNewRun: vi.fn(),
        onContinue: vi.fn(),
        onOpenHubPanel: (p) => {
          state.hubPanel = p;
          if (p === 'none') resumeSpy();
        },
        onLaunchOverworld: () => enterOverworld(state),
        onDeployNode: vi.fn(),
        onReturnToHub: () => {
          enterHub(state);
          resumeSpy();
        },
        onLeaveToOverworld: () => enterOverworld(state),
        onToggleWorkbench: toggleWorkbench,
        onCloseWorkbench: () => {
          state.screenMode = returnMode;
          resumeSpy();
        },
        onResumeGame: () => {
          state.paused = false;
          resumeSpy();
        },
        onResumeGameplayInput: resumeSpy,
        onSelectOutcast: vi.fn(),
        onSelectSkin: vi.fn(),
        onAllocateSkill: vi.fn(() => true),
        onToggleModifier: vi.fn(),
        onTouchInput: vi.fn(),
        onTouchAction: vi.fn(),
        onTouchDetected: vi.fn(),
        onCancelRebind: vi.fn(),
        getBridge: () => makeStubBridge(state),
      },
    );

    // Tab toggles Workbench open and closed across Hub, Overworld, and Combat
    for (const mode of ['hub', 'overworld', 'combat'] as const) {
      state.screenMode = mode;
      dispatchWindowKey('Tab', 'Tab');
      expect(input.consumeUiActions().toggleWorkbench).toBe(true);
      toggleWorkbench();
      expect(state.screenMode).toBe('workbench');

      dispatchWindowKey('Tab', 'Tab');
      expect(input.consumeUiActions().toggleWorkbench).toBe(true);
      toggleWorkbench();
      expect(state.screenMode).toBe(mode);
    }

    // Esc closes top-most layer: Options -> Workbench -> Shop -> Campfire -> Overworld -> Hub panel -> Pause
    state.screenMode = 'workbench';
    returnMode = 'hub';
    ui.openSystemOverlay('options');
    ui.handleEscapeKey(state);
    expect(ui.getSystemOverlay()).toBe('none');
    expect(state.screenMode).toBe('workbench');

    ui.handleEscapeKey(state);
    expect(state.screenMode).toBe('hub');

    state.screenMode = 'shop';
    ui.handleEscapeKey(state);
    expect(state.screenMode).toBe('overworld');

    state.screenMode = 'campfire';
    ui.handleEscapeKey(state);
    expect(state.screenMode).toBe('overworld');

    ui.handleEscapeKey(state);
    expect(state.screenMode).toBe('hub');

    state.hubPanel = 'weapondex';
    ui.handleEscapeKey(state);
    expect(state.hubPanel).toBe('none');

    ui.handleEscapeKey(state);
    expect(state.paused).toBe(true);
    ui.handleEscapeKey(state);
    expect(state.paused).toBe(false);
    expect(resumeSpy).toHaveBeenCalled();

    ui.dispose();
    input.detach();
  });

  it('switches Hub station modals in 1 click via top switcher bar and via [1..7] hotkeys', () => {
    const { root, dispatchWindowKey } = installDomEnv();
    const state = createInitialSimState(4303, 'britta');
    enterHub(state);
    state.hubPanel = 'jotunn_matic';
    const save = createDefaultSaveData();

    const opened: HubPanel[] = [];
    const onOpenWorkbench = vi.fn();
    const hub = new HubUi(root as unknown as HTMLElement, {
      onOpenPanel: (panel) => {
        opened.push(panel);
        state.hubPanel = panel;
      },
      onLaunchOverworld: vi.fn(),
      onOpenWorkbench,
      onOpenPause: vi.fn(),
      onSelectOutcast: vi.fn(),
      onSelectSkin: vi.fn(),
      onAllocateSkill: vi.fn(() => true),
      onToggleModifier: vi.fn(),
      onPlayUiClick: vi.fn(),
    });
    hub.setVisible(true);
    hub.render(state, save);

    const switcher = root.querySelector('[data-testid="hub-modal-switcher"]');
    expect(switcher).not.toBeNull();
    for (const tab of HUB_STATION_TABS) {
      expect(switcher!.querySelector(`[data-testid="hub-switch-${tab.panel}"]`)).not.toBeNull();
    }

    // 1-click flip directly from Clones -> Yggdrasil Skills -> Arsenal -> Bench
    switcher!.querySelector('[data-testid="hub-switch-skill_tree"]')!.click();
    expect(state.hubPanel).toBe('skill_tree');
    hub.render(state, save);

    root.querySelector('[data-testid="hub-switch-weapondex"]')!.click();
    expect(state.hubPanel).toBe('weapondex');
    hub.render(state, save);

    root.querySelector('[data-testid="hub-switch-workbench"]')!.click();
    expect(onOpenWorkbench).toHaveBeenCalledTimes(1);

    // Direct backdrop dismiss returns hubPanel to 'none'
    const backdrop = root.querySelector('[data-testid="hub-modal-backdrop"]')!;
    backdrop.dispatchEvent({ type: 'mousedown', target: backdrop });
    backdrop.dispatchEvent({ type: 'click', target: backdrop });
    expect(state.hubPanel).toBe('none');
    hub.render(state, save);

    // Hotkeys [1..7] jump directly into corresponding Hub stations
    dispatchWindowKey('Digit4', '4');
    expect(state.hubPanel).toBe('modifiers');
    dispatchWindowKey('Digit6', '6');
    expect(state.hubPanel).toBe('enemydex');
    expect(opened).toEqual(['skill_tree', 'weapondex', 'none', 'modifiers', 'enemydex']);

    hub.dispose();
  });

  it('supports Workbench 1-click attach/detach, in-place focus delta preview, and 1/2 slot hotkeys + Bazaar 1-click stamp', () => {
    const { root, dispatchWindowKey } = installDomEnv();
    const state = createInitialSimState(4304, 'britta');
    enterHub(state);
    state.screenMode = 'workbench';
    state.player.backpackMods = ['mod_turbo', 'mod_firerune'];
    const save = createDefaultSaveData();

    const overlays = new Overlays(
      root as unknown as HTMLElement,
      makeOverlayCallbacks({
        onAttachMod: (modId, slot) => attachModToWeapon(state, modId, slot),
        onDetachMod: (idx, slot) => detachModFromWeapon(state, idx, slot),
        onBuyShopOffer: (id) => buyShopOffer(state, id),
      }),
    );

    overlays.render('workbench', state, save, 'builtin', false, null);
    const turboBtn = root.querySelector('[data-testid="workbench-attach-mod_turbo"]')!;
    expect(turboBtn.tagName).toBe('BUTTON');

    // Keyboard focus updates live delta preview in place without tearing down the button
    turboBtn.focus();
    expect(root.querySelector('[data-testid="workbench-preview-label"]')!.textContent).toContain('PREVIEWING +');
    expect(root.querySelector('[data-testid="workbench-attach-mod_turbo"]')).toBe(turboBtn);

    // 1-click directly on the backpack mod card attaches immediately
    turboBtn.click();
    expect(state.player.weapons[0].mods).toEqual(['mod_turbo']);

    // Re-render and 1-click directly on the attached socket detaches immediately
    overlays.render('workbench', state, save, 'builtin', false, null);
    const socketBtn = root.querySelector('[data-testid="workbench-socket-0"]')!;
    expect(socketBtn.tagName).toBe('BUTTON');
    socketBtn.focus();
    expect(root.querySelector('[data-testid="workbench-preview-label"]')!.textContent).toContain('PREVIEWING −');
    socketBtn.click();
    expect(state.player.weapons[0].mods).toEqual([]);

    // Pressing '2' switches directly to secondary weapon slot
    dispatchWindowKey('Digit2', '2');
    expect(root.querySelector('[data-testid="workbench-slot-1"]')!.dataset.gpTabActive).toBe('true');

    // Midgard Bazaar 1-click purchase stamps EQUIPPED on acquired weapon & OWNED on upgrade
    enterNode(state, 'act0_weaponshop');
    state.player.gold = 999;
    overlays.render('shop', state, save, 'builtin', false, null);
    const wepOffer = state.shopOffers.find((o) => o.kind === 'weapon')!;
    const upgOffer = state.shopOffers.find((o) => o.kind === 'upgrade_max_hp')!;
    root.querySelector(`[data-testid="shop-offer-${wepOffer.id}"]`)!.click();
    expect(wepOffer.purchased).toBe(true);
    root.querySelector(`[data-testid="shop-offer-${upgOffer.id}"]`)!.click();
    expect(upgOffer.purchased).toBe(true);
    overlays.render('shop', state, save, 'builtin', false, null);
    expect(root.querySelector(`[data-testid="shop-offer-${wepOffer.id}"]`)!.innerHTML).toContain('EQUIPPED');
    expect(root.querySelector(`[data-testid="shop-offer-${upgOffer.id}"]`)!.innerHTML).toContain('OWNED');

    overlays.dispose();
  });

  it('deploys reachable Overworld nodes via double-click, Enter, or Space and switches Acts with Q/E', () => {
    const { root, dispatchWindowKey } = installDomEnv();
    const state = createInitialSimState(4305, 'britta');
    enterOverworld(state);
    const deployed: string[] = [];

    const ow = new OverworldUi(root as unknown as HTMLElement, {
      onDeployNode: (id) => deployed.push(id),
      onReturnToHub: vi.fn(),
      onOpenWorkbench: vi.fn(),
      onPlayUiClick: vi.fn(),
    });
    ow.setVisible(true, state);
    ow.render(state);

    // Q / E switches Acts I -> II -> III -> II -> I in one tap
    expect(root.querySelector('[data-testid="overworld-map-canvas"]')!.dataset.mapAct).toBe('1');
    dispatchWindowKey('KeyE', 'e');
    expect(root.querySelector('[data-testid="overworld-map-canvas"]')!.dataset.mapAct).toBe('2');
    dispatchWindowKey('KeyE', 'e');
    expect(root.querySelector('[data-testid="overworld-map-canvas"]')!.dataset.mapAct).toBe('3');
    dispatchWindowKey('KeyQ', 'q');
    dispatchWindowKey('KeyQ', 'q');
    expect(root.querySelector('[data-testid="overworld-map-canvas"]')!.dataset.mapAct).toBe('1');

    // Double-click unselected reachable pad deploys immediately
    const trainingPad = root.querySelector('[data-testid="map-node-act0_easytraining"]')!;
    trainingPad.dispatchEvent({ type: 'dblclick', target: trainingPad });
    expect(deployed).toEqual(['act0_easytraining']);

    // Reset visibility guard and verify Space / Enter deploys selected reachable node immediately
    ow.setVisible(false);
    ow.setVisible(true, state);
    ow.render(state);
    dispatchWindowKey('Enter', 'Enter');
    expect(deployed).toEqual(['act0_easytraining', 'act1_canyon']);

    ow.setVisible(false);
    ow.setVisible(true, state);
    ow.render(state);
    dispatchWindowKey('Space', ' ');
    expect(deployed).toEqual(['act0_easytraining', 'act1_canyon', 'act1_canyon']);

    ow.dispose();
  });
});

describe('Wave 4C — Track 2 Tactical Balance Pass Round 3', () => {
  it('staggers enemy pocket wake-up cooldowns deterministically (0..18 ticks) to prevent synchronized multi-shooter walls', () => {
    const state = createInitialSimState(4306, 'britta');
    enterNode(state, 'act1_canyon');
    state.roomTransition = null;
    state.godMode = true;
    state.map = createEmptyTileMap(36, 20, 'canyon', TileKind.Floor);
    state.player.x = 120;
    state.player.y = 160;

    // 4 identical idle shooters grouped inside one tactical pocket with identical 0 attackCooldown
    const shooters = [0, 1, 2, 3].map((idx) => {
      const e = createEnemyState(state, 'bandit', 235 + idx * 10, 145 + (idx % 2) * 20);
      e.x = 235 + idx * 10;
      e.y = 145 + (idx % 2) * 20;
      e.aiState = 'idle';
      e.attackCooldown = 0;
      return e;
    });
    state.enemies = shooters;

    // Confirm raw helper range stays strictly within 0..18 ticks
    const neutral = { ...createNeutralInput(), aimWorldX: 250, aimWorldY: 160 };
    stepSim(state, neutral);

    const wakeCooldowns = shooters.map((s) => s.attackCooldown);
    expect(new Set(wakeCooldowns).size).toBe(4);
    const minCd = Math.min(...wakeCooldowns);
    const maxCd = Math.max(...wakeCooldowns);
    expect(maxCd - minCd).toBeGreaterThanOrEqual(12);
    expect(maxCd - minCd).toBeLessThanOrEqual(MAX_WAKE_STAGGER_TICKS);
    expect(computePocketWakeStagger(shooters, { id: 999, x: 245, y: 155 })).toBeLessThanOrEqual(
      MAX_WAKE_STAGGER_TICKS,
    );

    // Step forward and record the exact tick each shooter fires its first shot — zero simultaneous pair
    const fireTickById = new Map<number, number>();
    let prevProjCount = 0;
    for (let t = 0; t < 90 && fireTickById.size < 4; t++) {
      stepSim(state, neutral);
      if (state.projectiles.length > prevProjCount) {
        const added = state.projectiles.slice(prevProjCount).filter((pr) => pr.owner === 'enemy');
        for (const pr of added) {
          let owner = shooters[0];
          let bestD = Infinity;
          for (const s of shooters) {
            if (fireTickById.has(s.id)) continue;
            const d = Math.hypot(pr.x - s.x, pr.y - s.y);
            if (d < bestD) {
              bestD = d;
              owner = s;
            }
          }
          fireTickById.set(owner.id, state.tick);
        }
      }
      prevProjCount = state.projectiles.length;
    }
    expect(fireTickById.size).toBe(4);
    expect(new Set(fireTickById.values()).size).toBe(4);

    // Chain-aggro wake-up when one squadmate is shot also applies staggered cooldowns
    const chainState = createInitialSimState(4307, 'britta');
    enterNode(chainState, 'act1_canyon');
    chainState.roomTransition = null;
    chainState.map = createEmptyTileMap(30, 18, 'canyon', TileKind.Floor);
    const pack = [0, 1, 2, 3].map((idx) => {
      const e = createEnemyState(chainState, 'bluebandit', 260 + idx * 10, 140);
      e.x = 260 + idx * 10;
      e.y = 140;
      e.aiState = 'idle';
      e.attackCooldown = 0;
      return e;
    });
    chainState.enemies = pack;
    applyDamageToEnemy(chainState, pack[0], 4, { fromProjectile: true, critChanceBonus: -1 });
    expect(new Set(pack.slice(1).map((e) => e.attackCooldown)).size).toBe(3);
  });

  it('keeps non-starter Tier 1-2 weapons competitive above starter Pistol across all 6 ammo types and gives generous plasma reserve', () => {
    const pistol = computeEffectiveWeaponStats(getWeaponDef(1015), [], false, {});
    const pistolDps = (pistol.damage * pistol.projectileAmount * pistol.burstCount * 60) / pistol.cooldown;
    expect(pistolDps).toBe(40);
    expect(BASE_MAX_AMMO[5]).toBeGreaterThanOrEqual(60);

    for (const ammoType of [0, 1, 2, 3, 4, 5] as const) {
      const tier12 = WEAPONS.filter(
        (w) => w.ammoType === ammoType && w.weaponTier <= 2 && w.uniqueId !== 1015 && w.uniqueId !== 1206,
      );
      expect(tier12.length).toBeGreaterThan(0);
      for (const w of tier12) {
        const s = computeEffectiveWeaponStats(w, [], false, {});
        const dps = (s.damage * s.projectileAmount * s.burstCount * 60) / s.cooldown;
        expect(dps, `${w.name} (ammo ${ammoType}, T${w.weaponTier}) DPS=${dps.toFixed(1)}`).toBeGreaterThanOrEqual(
          pistolDps + 7.9,
        );
      }
    }

    // Golden upgrade still applies full +35% damage multiplier cleanly on top of early-tier tuning
    const smg = getWeaponDef(1028);
    const baseSmg = computeEffectiveWeaponStats(smg, [], false, {});
    const goldSmg = computeEffectiveWeaponStats(smg, [], true, {});
    expect(goldSmg.damage / baseSmg.damage).toBeCloseTo(1.35, 3);
  });

  it('detonates explosive red barrel cover tiles with chain blast, enemy damage/knockback, and fair capped self-damage', () => {
    const state = createInitialSimState(4308, 'britta');
    enterNode(state, 'act1_canyon');
    state.roomTransition = null;
    state.map = createEmptyTileMap(26, 18, 'canyon', TileKind.Floor);

    // Find two nearby interior coordinates matching the deterministic barrel hash
    let bx = 6;
    let by = 6;
    outer: for (let y = 4; y < 14; y++) {
      for (let x = 4; x < 20; x++) {
        if (isExplosiveBarrelCoord(x, y)) {
          bx = x;
          by = y;
          break outer;
        }
      }
    }
    setTileAt(state.map, bx, by, TileKind.CoverCrate, 40);
    const wx = tileToWorldCenter(bx, state.map.tileSize);
    const wy = tileToWorldCenter(by, state.map.tileSize);

    const foe = createEnemyState(state, 'forestgiant', wx + 28, wy);
    foe.x = wx + 28;
    foe.y = wy;
    const foeHpBefore = foe.hp;
    const lightFoe = createEnemyState(state, 'deserttrooper', wx + 36, wy);
    lightFoe.x = wx + 36;
    lightFoe.y = wy;
    lightFoe.hp = 120;
    lightFoe.maxHp = 120;
    state.enemies = [foe, lightFoe];

    // Place player within blast edge (no godMode) to confirm fair self-damage warning & cap
    state.player.x = wx - 42;
    state.player.y = wy;
    state.player.iframes = 0;
    const playerHpBefore = state.player.hp;
    drainSimEvents(state);

    // Partial hit crossing 66% threshold emits DANGER! warning while player stands nearby
    damageTile(state, bx, by, 18);
    const warnEvents = drainSimEvents(state);
    expect(warnEvents.some((e) => e.type === 'floating_text' && e.text === 'DANGER!')).toBe(true);

    // Destroying barrel detonates, shatters to rubble, blasts/knocks back nearby enemy, caps self-damage
    expect(damageTile(state, bx, by, 40)).toBe(true);
    const blastEvents = drainSimEvents(state);
    expect(blastEvents.some((e) => e.type === 'explosion' && e.radius >= 60)).toBe(true);
    expect(foe.hp).toBeLessThan(foeHpBefore - 25);
    expect(foe.vx).toBeGreaterThan(0.5);
    expect(lightFoe.vx).toBeGreaterThan(2.0);
    expect(playerHpBefore - state.player.hp).toBeLessThanOrEqual(EXPLOSIVE_BARREL_MAX_SELF_DAMAGE);
  });

  it('paces Act 1 Gold and XP smoothly so 2-3 rooms fund a Bazaar weapon + boon/mod and hit Level 2-3', () => {
    const rooms = ['act1_canyon', 'act1_sandcave', 'act1_desert'];
    let earnedGold = 0;
    let earnedXp = 0;
    for (const id of rooms) {
      const node = OVERWORLD_NODE_BY_ID.get(id)!;
      const rawBase = 5 + node.roomCount * 2 + Math.floor(node.difficultyTier * 0.75);
      const count = Math.max(5, Math.round(rawBase * 0.82));
      const pool = node.enemyPool.map((eid) => ENEMIES.find((e) => e.id === eid)!);
      const avgGold = pool.reduce((sum, e) => sum + Math.round(e.goldValue * 1.28), 0) / pool.length;
      const avgXp = pool.reduce((sum, e) => sum + Math.round(e.xpValue * 1.12), 0) / pool.length;
      earnedGold += Math.round(count * avgGold);
      earnedXp += Math.round(count * avgXp);
    }

    const state = createInitialSimState(4309, 'britta');
    grantPlayerXp(state, earnedXp);
    expect(state.player.level).toBeGreaterThanOrEqual(3);

    enterNode(state, 'act0_weaponshop');
    const cheapestWep = Math.min(...state.shopOffers.filter((o) => o.kind === 'weapon').map((o) => o.price));
    const cheapestBoonOrMod = Math.min(...state.shopOffers.filter((o) => o.kind !== 'weapon').map((o) => o.price));
    expect(earnedGold).toBeGreaterThanOrEqual(cheapestWep + cheapestBoonOrMod);
  });
});

describe('Wave 4C — Track 3 Cleared Exit Hatch Prompt & Deliberate Descent', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows [E] DESCEND at 60px (<= 64px) and EXIT at 72px while still requiring deliberate [E] or 0.55s dwell', () => {
    expect(EXIT_PROMPT_RADIUS).toBe(64);
    expect(EXIT_INTERACT_RADIUS).toBe(64);

    const state = createInitialSimState(4310, 'britta');
    enterNode(state, 'act1_canyon');
    state.roomTransition = null;
    state.map = createEmptyTileMap(28, 18, 'canyon', TileKind.Floor);
    state.enemies = [];
    state.map.exitUnlocked = true;
    equipWeaponByUniqueId(state, 1001, 1);

    // At 72px away: plain EXIT label
    state.player.x = state.map.exitX - 72;
    state.player.y = state.map.exitY;
    expect(getExitHatchPromptText(state, '[E]')).toBe('EXIT');

    // At 60px away: generous [E] DESCEND prompt, no passive descent without [E]
    state.player.x = state.map.exitX - 60;
    state.player.y = state.map.exitY;
    expect(getExitHatchPromptText(state, '[E]')).toBe('[E] DESCEND');

    // At 48px away: also inside prompt radius
    state.player.x = state.map.exitX - 48;
    state.player.y = state.map.exitY;
    expect(getExitHatchPromptText(state, '[E]')).toBe('[E] DESCEND');

    const neutral = { ...createNeutralInput(), aimWorldX: state.map.exitX, aimWorldY: state.map.exitY };
    for (let t = 0; t < EXIT_DWELL_REQUIRED_TICKS + 10; t++) {
      stepSim(state, neutral);
    }
    expect(state.roomTransition).toBeNull();
    expect(state.exitDwellTicks).toBe(0);

    // Confirm InputManager routes dual-bound KeyE to interact (not swap) at 48px away
    const { dispatchWindowKey } = installDomEnv();
    const canvas = new MiniEl('canvas');
    const input = new InputManager(
      canvas as unknown as HTMLCanvasElement,
      (x, y) => ({ x, y }),
    );
    input.attach();
    dispatchWindowKey('KeyE', 'e');
    const frame = input.sampleInputFrame(state);
    expect(frame.interactPressed).toBe(true);
    expect(frame.swapWeaponPressed).toBe(false);
    input.detach();

    // Pressing [E] at 48px triggers port_out descent cleanly
    stepSim(state, { ...neutral, interactPressed: true });
    const afterInteract = state.roomTransition as { phase: string } | null | undefined;
    expect(afterInteract?.phase).toBe('port_out');

    // Standing centered still requires full 33-tick (0.55s) dwell when not pressing [E]
    state.roomTransition = null;
    state.exitDwellTicks = 0;
    state.player.x = state.map.exitX;
    state.player.y = state.map.exitY;
    for (let t = 0; t < EXIT_DWELL_REQUIRED_TICKS - 1; t++) {
      stepSim(state, neutral);
      expect(state.roomTransition).toBeNull();
    }
    stepSim(state, neutral);
    const afterDwell = state.roomTransition as { phase: string } | null | undefined;
    expect(afterDwell?.phase).toBe('port_out');
  });
});
