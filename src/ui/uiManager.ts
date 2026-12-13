// ============================================================================
// KRUNKEDFALL — Master UI Manager (Coordinates All Screens, HUD & Overlays)
// ============================================================================

import type {
  AssetPackMode,
  AudioSettings,
  ControllerSettings,
  ControllerStatus,
  DebugBridge,
  HubPanel,
  OutcastId,
  RenderSettings,
  RuntimeMetrics,
  SaveData,
  ScreenMode,
  ShrineChoiceId,
  SimState,
  SkinId,
  UiNavActions,
} from '../contracts/index.js';
import { getOverworldNode } from '../data/index.js';
import { formatActRoman } from '../sim/step.js';
import {
  DEFAULT_CONTROLLER_SETTINGS,
  type GamepadGlyphSet,
  type KeybindAction,
  type WorldToScreenFn,
} from '../input/index.js';
import type { CustomPackImportResult } from '../render/index.js';
import { CombatHud } from './combatHud.js';
import { GamepadNavigator } from './gamepadNav.js';
import { HubUi } from './hubUi.js';
import { Overlays, type ModalOverlayKind } from './overlays.js';
import { OverworldUi } from './overworldUi.js';
import { PlaytestDrawer, type PlaytestAssistFlags } from './playtestDrawer.js';
import { TitleScreen } from './titleScreen.js';
import {
  TouchControls,
  type TouchActionKind,
  type TouchControlsInputState,
} from './touchControls.js';

export interface UiManagerCallbacks {
  onNewRun(): void;
  onContinue(): void;
  onOpenHubPanel(panel: HubPanel): void;
  onLaunchOverworld(): void;
  onDeployNode(nodeId: string): void;
  onReturnToHub(): void;
  onReturnToTitle(): void;
  onLeaveToOverworld(): void;
  onRetryRun(): void;
  onStartNextLoop(): void;
  onToggleWorkbench(): void;
  onCloseWorkbench(): void;
  onResumeGame(): void;
  onResumeGameplayInput?(): void;
  onSwapWeapon(): void;
  onSelectOutcast(outcastId: OutcastId): void;
  onSelectSkin(skinId: SkinId): void;
  onAllocateSkill(nodeId: string): boolean;
  onToggleModifier(modifierId: string): void;
  onAttachMod(modId: string, slot: 0 | 1): boolean;
  onDetachMod(modSlotIdx: number, slot: 0 | 1): boolean;
  onGoldenUpgrade(slot: 0 | 1): boolean;
  onBuyShopOffer(offerId: string): boolean;
  onUseCampfire(action: 'heal' | 'ammo' | 'upgrade' | 'skill' | 'dismantle' | 'temper'): boolean;
  onOpenBazaarFromCampfire?(): boolean;
  onUseShrineChoice?(choice: ShrineChoiceId): boolean;
  onCloseShrineModal?(): void;
  onTriggerNextInfiniteWave?(): boolean;
  onUpdateRenderSettings(partial: Partial<RenderSettings>): void;
  onUpdateAudioSettings(partial: Partial<AudioSettings>): void;
  onUpdateControllerSettings(partial: Partial<ControllerSettings>): void;
  onSetPackMode(mode: AssetPackMode): Promise<boolean>;
  onLoadCustomPack(files: FileList): Promise<CustomPackImportResult>;
  onClearCustomPack?(): Promise<void>;
  onPlaytestDrawerClosed?(): void;
  getPlaytestAssistFlags?(): PlaytestAssistFlags;
  onToggleInfiniteAmmo?(): boolean;
  onToggleZeroCooldowns?(): boolean;
  onStartRebind(action: KeybindAction): void;
  onCancelRebind(): void;
  onResetKeybinds(): void;
  onTouchInput(input: TouchControlsInputState): void;
  onTouchAction(action: TouchActionKind): void;
  onTouchDetected(): void;
  onPlayUiClick(): void;
  onPlayUiHover?(): void;
  onPlayUiConfirm?(): void;
  onPlayUiError?(): void;
  getBridge(): DebugBridge;
}

const TOAST_DURATION_MS = 3000;
const TOAST_FADE_MS = 220;

export const SCREEN_TRANSITION_CLOSE_MS = 380;
export const SCREEN_TRANSITION_HOLD_MS = 260;
export const SCREEN_TRANSITION_OPEN_MS = 400;
export const SCREEN_TRANSITION_TOTAL_MS =
  SCREEN_TRANSITION_CLOSE_MS + SCREEN_TRANSITION_HOLD_MS + SCREEN_TRANSITION_OPEN_MS;

export interface ScreenTransitionDescriptor {
  title: string;
  subtitle: string;
  accent: 'bifrost' | 'emerald' | 'boss' | 'gold';
}

export interface LetterboxWipeOptions {
  nowMs?: number;
  startAt?: 'close' | 'hold';
  onMidpointSwap?: () => void;
}

/**
 * Formats the destination emblem title card shown during the centered dark beat
 * of the 1.04s horizontal iris wipe transition (pure presentation helper).
 */
export function formatTransitionDescriptor(
  targetMode: ScreenMode,
  nodeId: string,
  loopCount = 0,
): ScreenTransitionDescriptor {
  if (targetMode === 'hub') {
    return {
      title: 'THREE-ROCK OUTPOST',
      subtitle: 'SAFE HAVEN · OUTPOST',
      accent: 'gold',
    };
  }
  if (targetMode === 'overworld') {
    return {
      title: 'BIFROST OVERWORLD',
      subtitle: loopCount > 0 ? `THE NINE REALMS · LOOP ${loopCount}` : 'THE NINE REALMS',
      accent: 'emerald',
    };
  }
  const node = getOverworldNode(nodeId);
  const actLabel = formatActRoman(node.act);
  const loopSuffix = loopCount > 0 ? ` · LOOP ${loopCount}` : '';
  if (node.nodeType === 'boss') {
    return {
      title: `${node.displayName} · ${actLabel}${loopSuffix}`,
      subtitle: 'BOSS ARENA · ENGAGE',
      accent: 'boss',
    };
  }
  if (node.nodeType === 'training') {
    return {
      title: node.displayName,
      subtitle: 'OUTPOST FIRING RANGE',
      accent: 'emerald',
    };
  }
  if (node.nodeType === 'shop') {
    return {
      title: node.displayName,
      subtitle: `${actLabel} · SUPPLY OUTPOST`,
      accent: 'gold',
    };
  }
  if (node.nodeType === 'campfire') {
    return {
      title: node.displayName,
      subtitle: `${actLabel} · HEARTHFIRE`,
      accent: 'gold',
    };
  }
  if (node.nodeType === 'shrine') {
    return {
      title: node.displayName,
      subtitle: `${actLabel} · NORSE SHRINE ALTAR`,
      accent: 'gold',
    };
  }
  return {
    title: `${node.displayName} · ${actLabel}${loopSuffix}`,
    subtitle:
      node.nodeType === 'arena'
        ? '3-WAVE COMBAT ARENA'
        : node.nodeType === 'infinite'
          ? 'ENDLESS SURVIVAL'
          : 'BIFROST DROP',
    accent: 'bifrost',
  };
}

function easeInOutCubic(t: number): number {
  const c = Math.max(0, Math.min(1, t));
  return c < 0.5 ? 4 * c * c * c : 1 - Math.pow(-2 * c + 2, 3) / 2;
}
const NEUTRAL_UI_NAV: Readonly<UiNavActions> = {
  moveX: 0,
  moveY: 0,
  confirm: false,
  cancel: false,
  tabPrev: false,
  tabNext: false,
  pageUp: false,
  pageDown: false,
};

export class UiManager {
  private readonly appRoot: HTMLElement;
  private readonly cb: UiManagerCallbacks;

  private readonly titleScreen: TitleScreen;
  private readonly hubUi: HubUi;
  private readonly overworldUi: OverworldUi;
  private readonly combatHud: CombatHud;
  private readonly overlays: Overlays;
  private readonly playtestDrawer: PlaytestDrawer;
  private readonly touchControls: TouchControls;
  private readonly gamepadNav: GamepadNavigator;

  private readonly toastEl: HTMLElement;
  private readonly toastTextEl: HTMLElement;
  private readonly letterboxEl: HTMLElement;
  private readonly letterboxTop: HTMLElement;
  private readonly letterboxBottom: HTMLElement;
  private readonly letterboxSeam: HTMLElement;
  private readonly letterboxCard: HTMLElement;
  private readonly letterboxTitle: HTMLElement;
  private readonly letterboxSub: HTMLElement;
  private transitionActive = false;
  private transitionStartMs = 0;
  private transitionStartAt: 'close' | 'hold' = 'close';
  private transitionSwapped = true;
  private transitionOnSwap: (() => void) | null = null;
  private toastVisible = false;
  private toastFadeStartMs = 0;
  private toastHideAtMs = 0;
  private lastUiClickMs = 0;

  private systemOverlay: 'none' | 'options' | 'keybinds' = 'none';
  private lastHubModalOpen = false;
  private lastOverlayKind: ModalOverlayKind = 'none';
  private hidingCursor = false;
  private touchActiveClass = false;
  private readonly uiRootRef: HTMLElement;
  private lastHoverEl: Element | null = null;
  private lastHoverMs = 0;
  private readonly onPointerOverBound: (e: Event) => void;

  constructor(
    appRoot: HTMLElement,
    uiRoot: HTMLElement,
    callbacks: UiManagerCallbacks,
  ) {
    this.appRoot = appRoot;
    this.uiRootRef = uiRoot;
    this.cb = callbacks;

    this.onPointerOverBound = (e: Event) => {
      const target = e.target as Element | null;
      if (!target || typeof target.closest !== 'function') return;
      const interactive = target.closest(
        '.kf-btn:not(:disabled), .kf-dock-btn, .kf-hub-switch-btn, .kf-mod-socket-btn:not(:disabled), .kf-seg-btn:not(:disabled), .kf-toggle, .kf-outcast-card, .kf-skin-card, .kf-skill-node, .kf-map-node, .kf-title-continue-card, .kf-dex-card.clickable, .kf-kbd-lg, .kf-shop-item:not(:disabled)',
      );
      if (!interactive) {
        this.lastHoverEl = null;
        return;
      }
      if (interactive === this.lastHoverEl) return;
      this.lastHoverEl = interactive;
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      if (now - this.lastHoverMs >= 60) {
        this.lastHoverMs = now;
        this.cb.onPlayUiHover?.();
      }
    };
    if (typeof uiRoot.addEventListener === 'function') {
      uiRoot.addEventListener('pointerover', this.onPointerOverBound, { passive: true });
    }

    this.titleScreen = new TitleScreen(uiRoot, {
      onNewRun: callbacks.onNewRun,
      onContinue: callbacks.onContinue,
      onOpenOptions: () => {
        this.systemOverlay = 'options';
      },
      onOpenKeybinds: () => {
        this.systemOverlay = 'keybinds';
      },
      onSetPackMode: callbacks.onSetPackMode,
      onLoadCustomPack: callbacks.onLoadCustomPack,
      onPlayUiClick: callbacks.onPlayUiClick,
      onPlayUiConfirm: callbacks.onPlayUiConfirm,
    });

    this.hubUi = new HubUi(uiRoot, {
      onOpenPanel: callbacks.onOpenHubPanel,
      onLaunchOverworld: callbacks.onLaunchOverworld,
      onOpenWorkbench: callbacks.onToggleWorkbench,
      onOpenPause: () => {
        callbacks.getBridge().getState().paused = true;
      },
      onSelectOutcast: callbacks.onSelectOutcast,
      onSelectSkin: callbacks.onSelectSkin,
      onAllocateSkill: callbacks.onAllocateSkill,
      onToggleModifier: callbacks.onToggleModifier,
      onPlayUiClick: callbacks.onPlayUiClick,
      onPlayUiConfirm: callbacks.onPlayUiConfirm,
      onPlayUiError: callbacks.onPlayUiError,
    });

    this.overworldUi = new OverworldUi(uiRoot, {
      onDeployNode: callbacks.onDeployNode,
      onReturnToHub: callbacks.onReturnToHub,
      onOpenWorkbench: callbacks.onToggleWorkbench,
      onPlayUiClick: callbacks.onPlayUiClick,
      onPlayUiConfirm: callbacks.onPlayUiConfirm,
    });

    this.combatHud = new CombatHud(uiRoot, {
      onOpenWorkbench: callbacks.onToggleWorkbench,
      onOpenPause: () => {
        callbacks.getBridge().getState().paused = true;
      },
      onSwapWeapon: callbacks.onSwapWeapon,
      onPlayUiClick: callbacks.onPlayUiClick,
    });

    this.touchControls = new TouchControls(uiRoot, {
      onTouchInput: callbacks.onTouchInput,
      onTouchAction: callbacks.onTouchAction,
      onTouchDetected: callbacks.onTouchDetected,
      onPlayUiClick: callbacks.onPlayUiClick,
    });

    this.overlays = new Overlays(uiRoot, {
      onCloseOverlay: () => this.handleCloseOverlay(),
      onResumeGame: () => {
        this.systemOverlay = 'none';
        callbacks.onResumeGame();
      },
      onOpenOptions: () => {
        this.systemOverlay = 'options';
      },
      onOpenKeybinds: () => {
        this.systemOverlay = 'keybinds';
      },
      onReturnToHub: () => {
        this.systemOverlay = 'none';
        callbacks.onReturnToHub();
      },
      onReturnToTitle: () => {
        this.systemOverlay = 'none';
        callbacks.onReturnToTitle();
      },
      onLeaveToOverworld: () => {
        this.systemOverlay = 'none';
        callbacks.onLeaveToOverworld();
      },
      onRetryRun: () => {
        this.systemOverlay = 'none';
        callbacks.onRetryRun();
      },
      onStartNextLoop: () => {
        this.systemOverlay = 'none';
        callbacks.onStartNextLoop();
      },
      onAttachMod: callbacks.onAttachMod,
      onDetachMod: callbacks.onDetachMod,
      onGoldenUpgrade: callbacks.onGoldenUpgrade,
      onBuyShopOffer: callbacks.onBuyShopOffer,
      onSwapWeapon: callbacks.onSwapWeapon,
      onUseCampfire: callbacks.onUseCampfire,
      onOpenBazaarFromCampfire: callbacks.onOpenBazaarFromCampfire,
      onUseShrineChoice: callbacks.onUseShrineChoice,
      onCloseShrineModal: callbacks.onCloseShrineModal,
      onUpdateRenderSettings: callbacks.onUpdateRenderSettings,
      onUpdateAudioSettings: callbacks.onUpdateAudioSettings,
      onUpdateControllerSettings: callbacks.onUpdateControllerSettings,
      onSetPackMode: callbacks.onSetPackMode,
      onLoadCustomPack: callbacks.onLoadCustomPack,
      onClearCustomPack: callbacks.onClearCustomPack,
      onStartRebind: callbacks.onStartRebind,
      onResetKeybinds: callbacks.onResetKeybinds,
      onPlayUiClick: callbacks.onPlayUiClick,
      onPlayUiConfirm: callbacks.onPlayUiConfirm,
      onPlayUiError: callbacks.onPlayUiError,
    });

    this.playtestDrawer = new PlaytestDrawer(uiRoot, {
      getBridge: callbacks.getBridge,
      onClose: () => this.playtestDrawer.setOpen(false),
      onClosed: callbacks.onPlaytestDrawerClosed,
      onPlayUiClick: callbacks.onPlayUiClick,
      getAssistFlags: callbacks.getPlaytestAssistFlags,
      onToggleInfiniteAmmo: callbacks.onToggleInfiniteAmmo,
      onToggleZeroCooldowns: callbacks.onToggleZeroCooldowns,
    });

    this.gamepadNav = new GamepadNavigator(uiRoot, {
      onCancel: () => this.handleGamepadCancel(callbacks.getBridge().getState()),
      onPlayUiClick: () => {
        const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
        if (now - this.lastUiClickMs >= 45) {
          this.lastUiClickMs = now;
          callbacks.onPlayUiClick();
        }
      },
    });

    // Non-intrusive Controller Connect / Disconnect Toast
    this.toastEl = document.createElement('div');
    this.toastEl.className = 'kf-controller-toast hidden';
    this.toastEl.dataset.testid = 'controller-toast';
    this.toastEl.style.display = 'none';
    const dot = document.createElement('span');
    dot.className = 'kf-controller-toast-dot';
    this.toastTextEl = document.createElement('span');
    this.toastEl.append(dot, this.toastTextEl);
    uiRoot.appendChild(this.toastEl);

    // Pure presentation weighty iris wipe (380ms close -> 260ms destination title card -> 400ms open)
    this.letterboxEl = document.createElement('div');
    this.letterboxEl.className = 'kf-letterbox-wipe';
    this.letterboxEl.dataset.testid = 'letterbox-wipe';
    this.letterboxEl.style.display = 'none';

    this.letterboxTop = document.createElement('div');
    this.letterboxTop.className = 'kf-lb-blade top';
    this.letterboxBottom = document.createElement('div');
    this.letterboxBottom.className = 'kf-lb-blade bottom';
    this.letterboxSeam = document.createElement('div');
    this.letterboxSeam.className = 'kf-lb-seam';

    this.letterboxCard = document.createElement('div');
    this.letterboxCard.className = 'kf-lb-title-card';
    this.letterboxCard.dataset.testid = 'transition-title-card';
    const emblem = document.createElement('div');
    emblem.className = 'kf-lb-emblem';
    emblem.innerHTML = '<span class="kf-lb-emblem-diamond"></span>';
    const ruleRow = document.createElement('div');
    ruleRow.className = 'kf-lb-rule-row';
    const ruleL = document.createElement('span');
    ruleL.className = 'kf-lb-rule';
    const ruleR = document.createElement('span');
    ruleR.className = 'kf-lb-rule';
    this.letterboxTitle = document.createElement('div');
    this.letterboxTitle.className = 'kf-lb-title';
    ruleRow.append(ruleL, this.letterboxTitle, ruleR);
    this.letterboxSub = document.createElement('div');
    this.letterboxSub.className = 'kf-lb-subtitle';
    this.letterboxCard.append(emblem, ruleRow, this.letterboxSub);

    this.letterboxEl.append(this.letterboxTop, this.letterboxBottom, this.letterboxSeam, this.letterboxCard);
    uiRoot.appendChild(this.letterboxEl);
  }

  public triggerLetterboxWipe(
    descriptor?: ScreenTransitionDescriptor,
    options: LetterboxWipeOptions = {},
  ): void {
    const now = options.nowMs ?? (typeof performance !== 'undefined' ? performance.now() : Date.now());
    const startAt = options.startAt ?? 'close';
    const accent = descriptor?.accent ?? 'bifrost';
    this.letterboxEl.dataset.accent = accent;
    this.letterboxTitle.textContent = descriptor?.title ?? '';
    this.letterboxSub.textContent = descriptor?.subtitle ?? '';
    this.letterboxEl.style.display = 'block';
    this.transitionActive = true;
    this.transitionStartMs = now;
    this.transitionStartAt = startAt;
    this.transitionOnSwap = options.onMidpointSwap ?? null;
    this.transitionSwapped = !this.transitionOnSwap;
    this.updateLetterboxWipe(now);
  }

  public isTransitionClosingOrHolding(nowMs?: number): boolean {
    if (!this.transitionActive) return false;
    const now = nowMs ?? (typeof performance !== 'undefined' ? performance.now() : Date.now());
    const elapsed = Math.max(0, now - this.transitionStartMs);
    const openStart =
      this.transitionStartAt === 'hold'
        ? SCREEN_TRANSITION_HOLD_MS
        : SCREEN_TRANSITION_CLOSE_MS + SCREEN_TRANSITION_HOLD_MS;
    return elapsed < openStart;
  }

  public hasPendingTransitionSwap(): boolean {
    return this.transitionActive && !this.transitionSwapped;
  }

  public cancelPendingTransitionSwap(): void {
    this.transitionOnSwap = null;
    this.transitionSwapped = true;
  }

  public tickTransition(nowMs: number): void {
    if (!this.transitionActive) return;
    this.updateLetterboxWipe(nowMs);
  }

  private updateLetterboxWipe(nowMs: number): void {
    const rawElapsed = Math.max(0, nowMs - this.transitionStartMs);
    const effectiveElapsed =
      this.transitionStartAt === 'hold' ? SCREEN_TRANSITION_CLOSE_MS + rawElapsed : rawElapsed;
    const holdEnd = SCREEN_TRANSITION_CLOSE_MS + SCREEN_TRANSITION_HOLD_MS;

    if (effectiveElapsed >= SCREEN_TRANSITION_TOTAL_MS) {
      if (!this.transitionSwapped && this.transitionOnSwap) {
        const swap = this.transitionOnSwap;
        this.transitionOnSwap = null;
        this.transitionSwapped = true;
        swap();
      }
      this.transitionActive = false;
      this.letterboxEl.style.display = 'none';
      this.letterboxEl.dataset.phase = 'idle';
      this.letterboxCard.style.opacity = '0';
      return;
    }

    let closedFrac = 0;
    let cardAlpha = 0;
    let cardScale = 1;
    let seamAlpha = 0;
    let seamScaleX = 0.25;
    let phase: 'close' | 'hold' | 'open' = 'close';

    if (effectiveElapsed < SCREEN_TRANSITION_CLOSE_MS) {
      phase = 'close';
      const t = effectiveElapsed / SCREEN_TRANSITION_CLOSE_MS;
      closedFrac = easeInOutCubic(t);
      if (t > 0.62) {
        const st = (t - 0.62) / 0.38;
        seamAlpha = st * 0.92;
        seamScaleX = 0.3 + st * 0.7;
      }
      if (t > 0.72) {
        const ct = (t - 0.72) / 0.28;
        cardAlpha = easeInOutCubic(ct);
        cardScale = 0.96 + 0.04 * cardAlpha;
      }
    } else if (effectiveElapsed < holdEnd) {
      phase = 'hold';
      if (!this.transitionSwapped && this.transitionOnSwap) {
        const swap = this.transitionOnSwap;
        this.transitionOnSwap = null;
        this.transitionSwapped = true;
        swap();
      }
      closedFrac = 1;
      cardAlpha = 1;
      cardScale = 1;
      seamAlpha = 0.52;
      seamScaleX = 1;
    } else {
      phase = 'open';
      if (!this.transitionSwapped && this.transitionOnSwap) {
        const swap = this.transitionOnSwap;
        this.transitionOnSwap = null;
        this.transitionSwapped = true;
        swap();
      }
      const t = (effectiveElapsed - holdEnd) / SCREEN_TRANSITION_OPEN_MS;
      closedFrac = 1 - easeInOutCubic(t);
      const cardOut = Math.max(0, 1 - t / 0.38);
      cardAlpha = easeInOutCubic(cardOut);
      cardScale = 1 + (1 - cardAlpha) * 0.03;
      seamAlpha = Math.max(0, (1 - t / 0.34) * 0.82);
      seamScaleX = 1 - t * 0.45;
    }

    const offsetPct = ((1 - closedFrac) * 102).toFixed(2);
    this.letterboxEl.dataset.phase = phase;
    this.letterboxTop.style.transform = `translate3d(0, -${offsetPct}%, 0)`;
    this.letterboxBottom.style.transform = `translate3d(0, ${offsetPct}%, 0)`;
    this.letterboxSeam.style.opacity = seamAlpha.toFixed(3);
    this.letterboxSeam.style.transform = `translateY(-50%) scaleX(${Math.max(0.1, seamScaleX).toFixed(3)})`;
    const hasTitle = (this.letterboxTitle.textContent ?? '').length > 0;
    this.letterboxCard.style.display = hasTitle && cardAlpha > 0.01 ? 'flex' : 'none';
    this.letterboxCard.style.opacity = cardAlpha.toFixed(3);
    this.letterboxCard.style.transform = `translate3d(-50%, -50%, 0) scale(${cardScale.toFixed(3)})`;
  }

  public isPlaytestDrawerOpen(): boolean {
    return this.playtestDrawer.isOpen();
  }

  public togglePlaytestDrawer(): void {
    this.playtestDrawer.toggle();
  }

  public openSystemOverlay(kind: 'none' | 'options' | 'keybinds'): void {
    this.systemOverlay = kind;
  }

  public getSystemOverlay(): 'none' | 'options' | 'keybinds' {
    return this.systemOverlay;
  }

  public showControllerToast(
    message: string,
    kind: 'connected' | 'disconnected' | 'info' = 'info',
    nowMs?: number,
  ): void {
    const now =
      nowMs ?? (typeof performance !== 'undefined' ? performance.now() : Date.now());
    this.toastTextEl.textContent = message;
    this.toastEl.style.display = 'inline-flex';
    const variant =
      kind === 'connected'
        ? ' connected'
        : kind === 'disconnected'
          ? ' disconnected'
          : '';
    this.toastEl.className = `kf-controller-toast visible${variant}`;
    this.toastVisible = true;
    this.toastFadeStartMs = now + TOAST_DURATION_MS;
    this.toastHideAtMs = this.toastFadeStartMs + TOAST_FADE_MS;
  }

  public processGamepadNav(
    actions: UiNavActions,
    state: SimState,
    controllerStatus: ControllerStatus,
  ): void {
    const active =
      controllerStatus.activeDevice === 'gamepad' &&
      this.isBlockingGameplay(state) &&
      !this.playtestDrawer.isOpen();
    this.gamepadNav.update(actions, active);
  }

  public handleEscapeKey(state: SimState): void {
    if (this.playtestDrawer.isOpen()) {
      this.playtestDrawer.setOpen(false);
      this.cb.onResumeGameplayInput?.();
      return;
    }
    if (this.systemOverlay !== 'none') {
      this.cb.onCancelRebind();
      this.systemOverlay = 'none';
      this.cb.onResumeGameplayInput?.();
      return;
    }
    if (state.screenMode === 'workbench') {
      this.cb.onCloseWorkbench();
      return;
    }
    if (state.screenMode === 'shop' || state.screenMode === 'campfire') {
      this.cb.onLeaveToOverworld();
      return;
    }
    if (state.screenMode === 'combat' && state.shrineState?.modalOpen) {
      this.cb.onCloseShrineModal?.();
      this.cb.onResumeGameplayInput?.();
      return;
    }
    if (state.screenMode === 'overworld') {
      this.cb.onReturnToHub();
      return;
    }
    if (state.screenMode === 'hub' && state.hubPanel !== 'none') {
      this.cb.onOpenHubPanel('none');
      return;
    }
    if (state.screenMode === 'combat' || state.screenMode === 'hub') {
      if (state.paused) {
        this.cb.onResumeGame();
      } else {
        state.paused = true;
      }
    }
  }

  private handleGamepadCancel(state: SimState): void {
    if (this.systemOverlay !== 'none') {
      this.cb.onCancelRebind();
      this.systemOverlay = 'none';
      this.cb.onResumeGameplayInput?.();
      return;
    }
    if (state.screenMode === 'workbench') {
      this.cb.onCloseWorkbench();
      return;
    }
    if (state.screenMode === 'shop') {
      this.cb.onLeaveToOverworld();
      return;
    }
    if (state.screenMode === 'hub' && state.hubPanel !== 'none') {
      this.cb.onOpenHubPanel('none');
      return;
    }
    if (state.screenMode === 'overworld') {
      this.cb.onReturnToHub();
      return;
    }
    if (state.screenMode === 'campfire') {
      this.cb.onLeaveToOverworld();
      return;
    }
    if (state.screenMode === 'combat' && state.shrineState?.modalOpen) {
      this.cb.onCloseShrineModal?.();
      this.cb.onResumeGameplayInput?.();
      return;
    }
    if (state.paused && (state.screenMode === 'combat' || state.screenMode === 'hub')) {
      this.cb.onResumeGame();
    }
  }

  private handleCloseOverlay(): void {
    const state = this.cb.getBridge().getState();
    if (this.systemOverlay !== 'none') {
      this.cb.onCancelRebind();
      this.systemOverlay = 'none';
      this.cb.onResumeGameplayInput?.();
      return;
    }
    if (state.screenMode === 'workbench') {
      this.cb.onCloseWorkbench();
      return;
    }
    if (state.screenMode === 'shop' || state.screenMode === 'campfire') {
      this.cb.onLeaveToOverworld();
      return;
    }
    if (state.screenMode === 'combat' && state.shrineState?.modalOpen) {
      this.cb.onCloseShrineModal?.();
      this.cb.onResumeGameplayInput?.();
      return;
    }
    if (state.paused) {
      this.cb.onResumeGame();
    }
  }

  public isBlockingGameplay(state: SimState): boolean {
    if (this.playtestDrawer.isOpen()) return true;
    if (this.systemOverlay !== 'none') return true;
    if (state.paused) return true;
    if (state.screenMode === 'combat' && state.shrineState?.modalOpen) return true;
    if (state.screenMode === 'hub' && state.hubPanel !== 'none') return true;
    if (state.screenMode !== 'combat' && state.screenMode !== 'hub') return true;
    return false;
  }

  public render(
    state: SimState,
    save: SaveData,
    hasContinue: boolean,
    metrics: RuntimeMetrics,
    cursor: { x: number; y: number; visible: boolean; isStickAim?: boolean; isStick?: boolean },
    rebindingAction: KeybindAction | null,
    nowMs: number,
    controllerStatus?: ControllerStatus,
    prompts?: GamepadGlyphSet,
    worldToScreen?: WorldToScreenFn,
  ): void {
    const mode = state.screenMode;
    const activeDevice = controllerStatus?.activeDevice ?? 'keyboard';

    if (activeDevice !== 'gamepad' || !this.isBlockingGameplay(state)) {
      this.gamepadNav.clearFocus();
    }

    // 1. Primary screen layers
    this.titleScreen.setVisible(mode === 'title');
    if (mode === 'title') {
      this.titleScreen.render(
        save,
        hasContinue,
        metrics.packMode,
        metrics.customPackAvailable,
        controllerStatus,
        prompts,
      );
    }

    const activeOverlay = this.resolveOverlayKind(state);
    const hubModalOpenNow = mode === 'hub' && state.hubPanel !== 'none' && activeOverlay === 'none';
    const suppressHubEnter = hubModalOpenNow && this.lastOverlayKind === 'workbench';
    const suppressOverlayEnter = activeOverlay === 'workbench' && this.lastHubModalOpen;

    this.hubUi.setVisible(mode === 'hub');
    if (mode === 'hub') {
      this.hubUi.render(state, save, controllerStatus, prompts, suppressHubEnter);
    }

    this.overworldUi.setVisible(mode === 'overworld', state);
    if (mode === 'overworld') {
      this.overworldUi.render(state, controllerStatus, prompts);
    }

    const showCombatHud = mode === 'combat';
    this.combatHud.setVisible(showCombatHud);

    const activeCrosshair =
      mode === 'combat' &&
      activeOverlay === 'none' &&
      !state.paused &&
      !this.playtestDrawer.isOpen();

    if (showCombatHud) {
      this.combatHud.update(
        state,
        cursor,
        activeCrosshair,
        prompts,
        controllerStatus,
        worldToScreen,
      );
    }

    // Toggle custom combat cursor cleanly (never hide OS cursor inside menus/drawer)
    const shouldHideCursor =
      activeCrosshair && cursor.visible && activeDevice === 'keyboard';
    if (shouldHideCursor !== this.hidingCursor) {
      this.hidingCursor = shouldHideCursor;
      this.appRoot.classList.toggle('kf-hide-cursor', shouldHideCursor);
    }

    // 2. Virtual Touch Controls — STRICT visibility rule (never shown on desktop PCs or menus!)
    const showTouchControls =
      controllerStatus?.touchControlsVisible === true &&
      !this.isBlockingGameplay(state) &&
      (mode === 'combat' || mode === 'hub') &&
      !this.playtestDrawer.isOpen();

    this.touchControls.setVisible(showTouchControls);
    const ctrlSettings = save.controllerSettings ?? DEFAULT_CONTROLLER_SETTINGS;
    this.touchControls.update(state, {
      touchOpacity: ctrlSettings.touchOpacity,
      touchScale: ctrlSettings.touchScale,
    });

    if (showTouchControls !== this.touchActiveClass) {
      this.touchActiveClass = showTouchControls;
      this.appRoot.classList.toggle('kf-touch-active', showTouchControls);
    }

    // 3. Modal overlays
    this.overlays.render(
      activeOverlay,
      state,
      save,
      metrics.packMode,
      metrics.customPackAvailable,
      rebindingAction,
      controllerStatus,
      prompts,
      suppressOverlayEnter,
    );
    this.lastHubModalOpen = hubModalOpenNow;
    this.lastOverlayKind = activeOverlay;

    // Keep gamepad focus ring synced immediately after any DOM rebuild (zero flicker)
    if (
      activeDevice === 'gamepad' &&
      this.isBlockingGameplay(state) &&
      !this.playtestDrawer.isOpen()
    ) {
      this.gamepadNav.update(NEUTRAL_UI_NAV, true);
    }

    // 4. Controller connect/disconnect toast expiry
    if (this.toastVisible) {
      if (nowMs >= this.toastHideAtMs) {
        this.toastVisible = false;
        this.toastEl.style.display = 'none';
      } else if (nowMs >= this.toastFadeStartMs) {
        this.toastEl.classList.remove('visible');
        this.toastEl.classList.add('hidden');
      }
    }

    // 4b. Weighty iris transition wipe & centered destination title card progression
    if (this.transitionActive) {
      this.updateLetterboxWipe(nowMs);
    }

    // 5. Dev F9 Playtest Drawer telemetry
    this.playtestDrawer.updateMetrics(metrics, state.godMode, nowMs);
  }

  private resolveOverlayKind(state: SimState): ModalOverlayKind {
    if (this.systemOverlay === 'options') return 'options';
    if (this.systemOverlay === 'keybinds') return 'keybinds';
    if (state.screenMode === 'workbench') return 'workbench';
    if (state.screenMode === 'shop') return 'shop';
    if (state.screenMode === 'campfire') return 'campfire';
    if (state.screenMode === 'combat' && state.shrineState?.modalOpen) return 'shrine';
    if (state.screenMode === 'victory') return 'victory';
    if (state.screenMode === 'gameover') return 'gameover';
    if (state.paused && (state.screenMode === 'combat' || state.screenMode === 'hub')) {
      return 'pause';
    }
    return 'none';
  }

  public dispose(): void {
    if (typeof this.uiRootRef.removeEventListener === 'function') {
      this.uiRootRef.removeEventListener('pointerover', this.onPointerOverBound);
    }
    this.appRoot.classList.remove('kf-hide-cursor');
    this.appRoot.classList.remove('kf-touch-active');
    this.gamepadNav.clearFocus();
    this.touchControls.dispose();
    this.toastEl.remove();
    this.letterboxEl.remove();
    this.titleScreen.dispose();
    this.hubUi.dispose();
    this.overworldUi.dispose();
    this.combatHud.dispose();
    this.overlays.dispose();
    this.playtestDrawer.dispose();
  }
}
