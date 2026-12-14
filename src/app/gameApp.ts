// ============================================================================
// KRUNKEDFALL — Master GameApp Runtime Shell & window.__KRUNKED_DEBUG__
// ============================================================================
// Connects:
//   - SaveManager (krunked_krunkedfall_save_v1)
//   - PackManager (Built-In Krunked Art + auto-detected/Folder-Picker Custom Pack)
//   - WebGL2Renderer (6-pass 640x360 pixel-art pipeline + data resolvers)
//   - AudioEngine (Dual-Pack Web Audio synth + Custom Pack .ogg/.wav bridge)
//   - InputManager (KB + Mouse screenToWorld + Gamepad + live Keybinds)
//   - UiManager (Title, Hub, Overworld, Combat HUD, Overlays, F9 Playtest Drawer)
//   - Decoupled Fixed 60 Hz Sim Accumulator + 30/60/120 FPS Render Pacing

import {
  SIM_DT,
  SIM_HZ,
  type AmmoType,
  type AssetPackMode,
  type AudioSettings,
  type BossId,
  type ControllerSettings,
  type ControllerStatus,
  type DebugBridge,
  type HubPanel,
  type InputFrame,
  type OutcastId,
  type QaTelemetryMirror,
  type RenderSettings,
  type RuntimeMetrics,
  type ScreenMode,
  type SimEvent,
  type SimState,
  type SkinId,
} from '../contracts/index.js';
import {
  BOSSES,
  BOSS_BY_ID,
  ENEMY_BY_ID,
  OVERWORLD_NODES,
  WEAPON_BY_UNIQUE_ID,
  getBiomePalette,
  MOD_BY_ID,
  getBossDef,
  getOutcastDef,
  getSkinDef,
  getWeaponDef,
} from '../data/index.js';

export function grantValidatedMod(
  state: SimState,
  modId: string,
  attachToActive = true,
): boolean {
  if (!MOD_BY_ID.has(modId)) return false;
  state.player.backpackMods.push(modId);
  if (attachToActive) {
    attachModToWeapon(state, modId, state.player.activeSlot);
  }
  return true;
}
import {
  BASE_MAX_AMMO,
  allocateSkillNode,
  attachModToWeapon,
  buyShopOffer,
  computeEffectiveWeaponStats,
  createInitialSimState,
  createNeutralInput,
  detachModFromWeapon,
  drainSimEvents,
  enterHub,
  enterNode,
  enterOverworld,
  equipWeaponByUniqueId,
  getSkillEffectValue,
  hashSimState,
  openBazaarFromCampfire,
  setFreezeStormIntensity,
  setPlayerOutcast,
  spawnBossById,
  startNextLoop,
  stepSim,
  syncPlayerDerivedStats,
  triggerActiveBossPhase2,
  triggerNextInfiniteWave,
  upgradeWeaponGolden,
  useCampfireAction,
  useShrineChoice,
} from '../sim/index.js';
import {
  PackManager,
  WebGL2Renderer,
  type CustomPackImportResult,
} from '../render/index.js';
import { AudioEngine, type AudioUrlResolver } from '../audio/index.js';
import { InputManager, type KeybindAction } from '../input/index.js';
import {
  UiManager,
  buildRunUnlockReveals,
  buildSampleRunUnlockReveals,
  formatTransitionDescriptor,
  type ScreenTransitionDescriptor,
} from '../ui/index.js';
import { bindSpritePreviewPackManager } from '../ui/spritePreview.js';
import { SaveManager } from './saveManager.js';
import { createQaTelemetryMirror } from './qaTelemetry.js';

const MAX_FRAME_DELTA_SEC = 0.1;
const MAX_SUBSTEPS_PER_FRAME = 6;

export class GameApp {
  private readonly appRoot: HTMLElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly uiRoot: HTMLElement;

  private readonly saveManager: SaveManager;
  private readonly packManager: PackManager;
  private readonly renderer: WebGL2Renderer;
  private readonly audio: AudioEngine;
  private readonly input: InputManager;
  private readonly ui: UiManager;
  private readonly debugBridge: DebugBridge;
  private readonly qaMirror: QaTelemetryMirror;

  private state: SimState;
  private rafId = 0;
  private disposed = false;
  private lastRafMs = 0;
  private lastRenderMs = 0;
  private accumulatorSec = 0;
  private interpAlpha = 0;
  private smoothedFps = 60;
  private lastRoomSignature = '';
  private workbenchReturnMode: 'hub' | 'overworld' | 'combat' = 'combat';
  private runCountedCurrentSession = false;
  private unsubscribePack: (() => void) | null = null;
  private unsubscribeController: (() => void) | null = null;
  private prevGamepadConnected = false;
  private prevGamepadCount = 0;
  private prevGamepadToastLabel = '';
  private cheatInfiniteAmmo = false;
  private cheatZeroCooldowns = false;
  private wasBlockingGameplay = true;
  private readonly customAudioUrlResolver: AudioUrlResolver = (key, kind) =>
    this.packManager.resolveAudioUrl(key, kind);

  constructor(
    appRoot: HTMLElement,
    canvas: HTMLCanvasElement,
    uiRoot: HTMLElement,
  ) {
    this.appRoot = appRoot;
    this.canvas = canvas;
    this.uiRoot = uiRoot;

    this.saveManager = new SaveManager();
    const save = this.saveManager.getData();

    // Initialize simulation state hydrated with saved Outcast, Skin, Skills & Modifiers
    const initSkin = save.selectedSkins[save.selectedOutcast] ?? 'original';
    this.state = createInitialSimState(
      (Date.now() & 0x7fffffff) || 1337,
      save.selectedOutcast,
      initSkin,
    );
    this.hydrateStateFromSave();

    // Initialize Dual-Mode Asset Pack Manager & WebGL2 6-Pass Renderer
    this.packManager = new PackManager();
    bindSpritePreviewPackManager(this.packManager);
    this.renderer = new WebGL2Renderer(this.canvas, this.packManager);
    this.renderer.setBloodEnabled(save.renderSettings.bloodEnabled);
    this.renderer.setDataResolvers({
      getWeaponDef: (uid) => WEAPON_BY_UNIQUE_ID.get(uid),
      getEnemyDef: (defId) => ENEMY_BY_ID.get(defId),
      getBossDef: (bossId) => BOSS_BY_ID.get(bossId as BossId),
      getBiomePalette: (biomeId) => getBiomePalette(biomeId),
      getSkinDef: (skinId) => getSkinDef(skinId),
    });

    // Initialize Web Audio Engine (bridged dynamically to PackManager)
    this.audio = new AudioEngine(save.audioSettings);
    this.syncAudioPackSource();

    // Initialize Unified Input Manager (KB + Mouse + Multi-Platform Gamepad + Touch)
    this.input = new InputManager(
      this.canvas,
      (clientX, clientY, simState) =>
        this.renderer.screenToWorld(clientX, clientY, simState),
      save.keybinds,
      () => this.audio.unlock(),
      save.controllerSettings,
    );

    // Build complete DebugBridge & read-only QA telemetry mirror conforming strictly to contracts
    this.debugBridge = this.createDebugBridge();
    this.qaMirror = this.createQaTelemetryMirror();

    // Initialize Master UI Manager
    this.ui = new UiManager(this.appRoot, this.uiRoot, {
      onNewRun: () =>
        this.runScreenTransition(
          formatTransitionDescriptor('hub', 'act0_hub', 0),
          () => this.startNewRun(),
        ),
      onContinue: () =>
        this.runScreenTransition(
          formatTransitionDescriptor('hub', 'act0_hub', this.state.loopCount),
          () => this.continueSavedRun(),
        ),
      onOpenHubPanel: (panel) => {
        this.state.hubPanel = panel;
        if (panel === 'none') {
          this.flushInputOnGameplayResume();
        }
      },
      onLaunchOverworld: () =>
        this.runScreenTransition(
          formatTransitionDescriptor('overworld', this.state.currentNodeId, this.state.loopCount),
          () => {
            enterOverworld(this.state);
            this.syncRoomSignature();
            this.flushSimEvents();
          },
        ),
      onDeployNode: (nodeId) =>
        this.runScreenTransition(
          formatTransitionDescriptor('combat', nodeId, this.state.loopCount),
          () => this.warpToNodeInternal(nodeId, false),
        ),
      onReturnToHub: () =>
        this.runScreenTransition(
          formatTransitionDescriptor('hub', 'act0_hub', this.state.loopCount),
          () => this.returnToHubInternal(),
        ),
      onReturnToTitle: () => {
        this.ui.cancelPendingTransitionSwap();
        this.returnToTitleInternal();
      },
      onLeaveToOverworld: () =>
        this.runScreenTransition(
          formatTransitionDescriptor('overworld', this.state.currentNodeId, this.state.loopCount),
          () => {
            enterOverworld(this.state);
            this.syncRoomSignature();
            this.flushSimEvents();
          },
        ),
      onRetryRun: () =>
        this.runScreenTransition(
          formatTransitionDescriptor('combat', 'act1_canyon', 0),
          () => this.retryRunInternal(false),
        ),
      onStartNextLoop: () =>
        this.runScreenTransition(
          formatTransitionDescriptor('combat', 'act1_canyon', this.state.loopCount + 1),
          () => this.startNextLoopInternal(false),
        ),
      onToggleWorkbench: () => this.toggleWorkbench(),
      onCloseWorkbench: () => this.closeWorkbench(),
      onResumeGame: () => {
        this.state.paused = false;
        this.flushInputOnGameplayResume();
      },
      onResumeGameplayInput: () => this.flushInputOnGameplayResume(),
      onSwapWeapon: () => {
        const p = this.state.player;
        if (p.weapons[1] !== null) {
          p.activeSlot = p.activeSlot === 0 ? 1 : 0;
        }
      },
      onSelectOutcast: (outcastId) => this.selectOutcastInternal(outcastId),
      onSelectSkin: (skinId) => this.selectSkinInternal(skinId),
      onAllocateSkill: (nodeId) => this.allocateSkillInternal(nodeId),
      onToggleModifier: (modifierId) => this.toggleModifierInternal(modifierId),
      onAttachMod: (modId, slot) => {
        const ok = attachModToWeapon(this.state, modId, slot);
        if (ok) {
          this.flushSimEvents();
          this.saveManager.evaluateChallenges(this.state);
        }
        return ok;
      },
      onDetachMod: (modSlotIdx, slot) => {
        const ok = detachModFromWeapon(this.state, modSlotIdx, slot);
        if (ok) this.flushSimEvents();
        return ok;
      },
      onGoldenUpgrade: (slot) => {
        const ok = upgradeWeaponGolden(this.state, slot, false);
        if (ok) this.flushSimEvents();
        return ok;
      },
      onBuyShopOffer: (offerId) => {
        const ok = buyShopOffer(this.state, offerId);
        if (ok) {
          this.recordEquippedWeapons();
          this.flushSimEvents();
        }
        return ok;
      },
      onUseCampfire: (action) => {
        const ok = useCampfireAction(this.state, action);
        if (ok) {
          this.saveManager.getData().unspentSkillPoints = this.state.player.skillPoints;
          this.saveManager.save();
          this.flushSimEvents();
        }
        return ok;
      },
      onOpenBazaarFromCampfire: () => {
        const ok = openBazaarFromCampfire(this.state);
        if (ok) this.flushSimEvents();
        return ok;
      },
      onUseShrineChoice: (choice) => {
        const ok = useShrineChoice(this.state, choice);
        if (ok) {
          this.recordEquippedWeapons();
          this.flushSimEvents();
        }
        return ok;
      },
      onCloseShrineModal: () => {
        if (this.state.shrineState) {
          this.state.shrineState.modalOpen = false;
          this.flushInputOnGameplayResume();
        }
      },
      onTriggerNextInfiniteWave: () => {
        const ok = triggerNextInfiniteWave(this.state);
        if (ok) this.flushSimEvents();
        return ok;
      },
      onUpdateRenderSettings: (partial) => this.updateRenderSettingsInternal(partial),
      onUpdateAudioSettings: (partial) => this.updateAudioSettingsInternal(partial),
      onUpdateControllerSettings: (partial) =>
        this.updateControllerSettingsInternal(partial),
      onSetPackMode: (mode) => this.setPackModeInternal(mode),
      onLoadCustomPack: (files) => this.loadCustomPackFromFilesInternal(files),
      onClearCustomPack: () => this.clearCustomPackCacheInternal(),
      onPlaytestDrawerClosed: () => this.input.resetForGameplayResume(true),
      getPlaytestAssistFlags: () => ({
        infiniteAmmo: this.cheatInfiniteAmmo,
        zeroCooldowns: this.cheatZeroCooldowns,
      }),
      onToggleInfiniteAmmo: () => {
        this.cheatInfiniteAmmo = !this.cheatInfiniteAmmo;
        if (this.cheatInfiniteAmmo) this.applyPlaytestAssists();
        return this.cheatInfiniteAmmo;
      },
      onToggleZeroCooldowns: () => {
        this.cheatZeroCooldowns = !this.cheatZeroCooldowns;
        if (this.cheatZeroCooldowns) this.applyPlaytestAssists();
        return this.cheatZeroCooldowns;
      },
      onStartRebind: (action) => this.startKeybindCapture(action),
      onCancelRebind: () => this.input.cancelRebind(),
      onResetKeybinds: () => {
        const defaults = this.input.resetKeybinds();
        this.saveManager.getData().keybinds = { ...defaults };
        this.saveManager.save();
      },
      onTouchInput: (touchInput) => this.input.setTouchInput(touchInput),
      onTouchAction: (action) => this.input.triggerTouchAction(action),
      onTouchDetected: () => {
        this.audio.unlock();
        this.input.getTouchDetector().notifyTouch();
      },
      onPlayUiClick: () => {
        this.audio.unlock();
        this.audio.playUi('click');
      },
      onPlayUiHover: () => {
        this.audio.playUi('hover');
      },
      onPlayUiConfirm: () => {
        this.audio.unlock();
        this.audio.playUi('confirm');
      },
      onPlayUiError: () => {
        this.audio.unlock();
        this.audio.playUi('error');
      },
      getBridge: () => this.debugBridge,
    });
  }

  public async init(): Promise<void> {
    await this.renderer.init();

    // Preload static 1x Built-In raster PNG pack and auto-detect local/IndexedDB Custom Pack
    const [, detected] = await Promise.all([
      this.packManager.preloadBuiltinRasterPack(),
      this.packManager.detectCustomPack(),
    ]);
    const savedPackMode = this.saveManager.getData().renderSettings.packMode;
    if (savedPackMode === 'custom' && detected) {
      await this.packManager.setMode('custom');
    } else {
      await this.packManager.setMode('builtin');
    }
    this.syncAudioPackSource();

    this.unsubscribePack = this.packManager.onChange(() => {
      this.syncAudioPackSource();
    });

    this.input.attach();
    this.input.pollGamepad(performance.now());
    const initCtrl = this.input.getControllerStatus();
    this.prevGamepadConnected = initCtrl.gamepadConnected;
    this.prevGamepadCount = initCtrl.gamepadCount;
    this.prevGamepadToastLabel = this.formatGamepadToastTitle(initCtrl);
    this.unsubscribeController = this.input.onControllerChange((status) => {
      this.handleControllerStatusChange(status);
    });
    window.addEventListener('resize', this.handleResize);
    this.handleResize();

    // Expose strict DebugBridge and read-only QA telemetry mirror on window
    window.__KRUNKED_DEBUG__ = this.debugBridge;
    window.__KRUNKED_QA__ = this.qaMirror;

    // Queue title music (activates immediately on first user gesture)
    this.syncMusic();

    this.lastRafMs = performance.now();
    this.lastRenderMs = this.lastRafMs;
    this.rafId = requestAnimationFrame(this.loop);
  }

  public dispose(): void {
    this.disposed = true;
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
    window.removeEventListener('resize', this.handleResize);
    this.unsubscribePack?.();
    this.unsubscribePack = null;
    this.unsubscribeController?.();
    this.unsubscribeController = null;
    this.input.detach();
    this.ui.dispose();
    bindSpritePreviewPackManager(null);
    this.audio.dispose();
    this.renderer.dispose();
    this.packManager.dispose();
    if (window.__KRUNKED_DEBUG__ === this.debugBridge) {
      delete window.__KRUNKED_DEBUG__;
    }
    if (window.__KRUNKED_QA__ === this.qaMirror) {
      delete window.__KRUNKED_QA__;
    }
  }

  // ==========================================================================
  // FIXED 60 HZ SIM ACCUMULATOR + 30/60/120 FPS FRAME-PACED RENDER LOOP
  // ==========================================================================

  private readonly loop = (nowMs: number): void => {
    if (this.disposed) return;
    this.rafId = requestAnimationFrame(this.loop);

    const rawDtSec = Math.max(0, (nowMs - this.lastRafMs) / 1000);
    this.lastRafMs = nowMs;
    const clampedDtSec = Math.min(MAX_FRAME_DELTA_SEC, rawDtSec);

    // Sync blocking state before polling so gamepad face buttons route cleanly
    this.input.setUiBlockingGameplay(this.ui.isBlockingGameplay(this.state));
    this.input.pollGamepad(nowMs);

    // Handle global UI hotkeys (F9 Drawer, TAB/View Workbench, ESC/Menu Pause)
    this.processUiInputActions();
    this.input.setUiBlockingGameplay(this.ui.isBlockingGameplay(this.state));

    // Drive responsive 60/120 FPS gamepad menu navigation across all screens/modals
    const navActions = this.input.consumeUiNavActions(nowMs);
    this.ui.processGamepadNav(
      navActions,
      this.state,
      this.input.getControllerStatus(),
    );
    this.input.setUiBlockingGameplay(this.ui.isBlockingGameplay(this.state));

    // Fire queued presentation iris midpoint swaps smoothly on the exact frame the blades close
    this.ui.tickTransition(nowMs);

    // Fixed 60 Hz deterministic simulation accumulator (cleanly frozen while UI/F9 drawer or dark iris hold blocks gameplay)
    const prevScreenMode = this.state.screenMode;
    const prevWasHatchPortOut =
      prevScreenMode === 'combat' && this.state.roomTransition?.phase === 'port_out';
    const blockingGameplay =
      this.ui.isBlockingGameplay(this.state) || this.ui.isTransitionClosingOrHolding(nowMs);
    if (this.wasBlockingGameplay && !blockingGameplay) {
      this.input.resetForGameplayResume(false);
    }
    this.wasBlockingGameplay = blockingGameplay;
    if (blockingGameplay) {
      this.accumulatorSec = 0;
      this.input.clearLatches();
    } else {
      this.accumulatorSec += clampedDtSec;
      let steps = 0;
      while (this.accumulatorSec >= SIM_DT && steps < MAX_SUBSTEPS_PER_FRAME) {
        const inputFrame = this.input.sampleInputFrame(this.state);
        this.applyPlaytestAssists();
        stepSim(this.state, inputFrame);
        this.applyPlaytestAssists();
        this.accumulatorSec -= SIM_DT;
        steps++;
      }
      if (steps === MAX_SUBSTEPS_PER_FRAME && this.accumulatorSec > SIM_DT) {
        this.accumulatorSec = 0;
      }
    }

    // Drain simulation events into WebGL2Renderer, AudioEngine, Haptics & Save progression
    this.flushSimEvents();
    this.checkRoomTransitionAndRunEnd(prevScreenMode, prevWasHatchPortOut);
    this.syncMusic();

    // Frame-paced rendering supporting 30 | 60 | 90 | 120 FPS (real cap at 90 and 120 FPS)
    const renderSettings = this.saveManager.getData().renderSettings;
    const frameBudgetMs = 1000 / renderSettings.targetFps;
    const pacingToleranceMs = Math.min(1.25, frameBudgetMs * 0.08);
    const minIntervalMs = frameBudgetMs - pacingToleranceMs;

    const elapsedRenderMs = nowMs - this.lastRenderMs;
    if (elapsedRenderMs >= minIntervalMs) {
      if (elapsedRenderMs > 0 && elapsedRenderMs < 1000) {
        const instantFps = 1000 / elapsedRenderMs;
        this.smoothedFps = this.smoothedFps * 0.85 + instantFps * 0.15;
      }
      this.lastRenderMs = nowMs;

      this.interpAlpha = renderSettings.pixelSnap60
        ? 1
        : Math.max(0, Math.min(1, this.accumulatorSec / SIM_DT));

      const controllerStatus = this.input.getControllerStatus();
      const promptGlyphs = this.input.getPromptGlyphs();
      const interactGlyph =
        controllerStatus.activeDevice === 'touch' ? 'USE' : promptGlyphs.interact;

      this.renderer.render(
        this.state,
        this.interpAlpha,
        renderSettings,
        nowMs * 0.001,
        interactGlyph,
      );

      const aimPos = this.input.getAimScreenPos(
        this.state,
        (wx, wy, simState) => this.renderer.worldToScreen(wx, wy, simState),
      );

      this.ui.render(
        this.state,
        this.saveManager.getData(),
        this.saveManager.hasExistingSave(),
        this.buildMetrics(),
        aimPos,
        this.input.isRebinding(),
        nowMs,
        controllerStatus,
        promptGlyphs,
        (wx, wy, simState) => this.renderer.worldToScreen(wx, wy, simState),
      );
    }
  };

  private processUiInputActions(): void {
    const uiActs = this.input.consumeUiActions();
    if (uiActs.togglePlaytestDrawer) {
      this.audio.playUi('click');
      this.ui.togglePlaytestDrawer();
    }
    if (uiActs.toggleWorkbench && !this.ui.isPlaytestDrawerOpen()) {
      this.audio.playUi('click');
      this.toggleWorkbench();
    }
    if (uiActs.togglePause) {
      this.audio.playUi('click');
      this.ui.handleEscapeKey(this.state);
    }
  }

  private applyPlaytestAssists(): void {
    const p = this.state.player;
    if (this.cheatInfiniteAmmo) {
      for (let a = 1; a <= 5; a++) {
        const idx = a as AmmoType;
        p.ammo[idx] = p.maxAmmo[idx];
      }
    }
    if (this.cheatZeroCooldowns) {
      p.abilityCooldown = 0;
      p.abilityCharges = p.abilityMaxCharges;
      for (const w of p.weapons) {
        if (!w) continue;
        w.cooldownTicks = 0;
        w.overheat = 0;
        w.overheatedLockTicks = 0;
      }
    }
  }

  private flushSimEvents(): void {
    const events = drainSimEvents(this.state);
    if (events.length === 0) return;

    this.renderer.ingestEvents(events, this.state);
    this.audio.handleEvents(events, this.state.player.x);
    this.triggerHapticsForEvents(events);
    this.processProgressionEvents(events);
  }

  /** Music follows danger: battle only while threats live, calm everywhere else. */
  private syncMusic(): void {
    this.audio.syncMusic(this.state, this.workbenchReturnMode);
  }

  private triggerHapticsForEvents(events: readonly SimEvent[]): void {
    let bestIntensity = 0;
    let bestDurationMs = 0;
    let bestWeakScale = 0.65;

    for (let i = 0; i < events.length; i++) {
      const ev = events[i];
      let intensity = 0;
      let durationMs = 0;
      let weakScale = 0.65;

      switch (ev.type) {
        case 'weapon_fire':
          intensity = 0.18;
          durationMs = 42;
          weakScale = 0.9;
          break;
        case 'ability_trigger':
          intensity = 0.34;
          durationMs = 68;
          weakScale = 0.85;
          break;
        case 'player_hit':
          intensity = 0.68;
          durationMs = 155;
          weakScale = 0.72;
          break;
        case 'explosion': {
          const scale = Math.max(0.6, Math.min(1.15, ev.intensity || 1));
          intensity = Math.min(0.92, 0.78 * scale);
          durationMs = 185;
          weakScale = 0.62;
          break;
        }
        case 'boss_phase2':
          intensity = 1.0;
          durationMs = 320;
          weakScale = 0.88;
          break;
        default:
          break;
      }

      if (intensity > bestIntensity) {
        bestIntensity = intensity;
        bestDurationMs = durationMs;
        bestWeakScale = weakScale;
      }
    }

    if (bestIntensity > 0) {
      this.input.rumble(bestIntensity, bestDurationMs, bestWeakScale);
    }
  }

  private formatGamepadToastTitle(status: ControllerStatus): string {
    const low = status.gamepadName.toLowerCase();
    switch (status.gamepadProfile) {
      case 'xbox':
        return 'XBOX CONTROLLER';
      case 'playstation':
        return low.includes('dualsense')
          ? 'DUALSENSE CONTROLLER'
          : low.includes('dualshock')
            ? 'DUALSHOCK CONTROLLER'
            : 'PLAYSTATION CONTROLLER';
      case 'nintendo':
        return 'NINTENDO CONTROLLER';
      case 'steamdeck':
        return 'STEAM DECK CONTROLLER';
      case 'tesla':
        return 'TESLA CONTROLLER';
      default:
        return 'GAMEPAD CONTROLLER';
    }
  }

  private handleControllerStatusChange(status: ControllerStatus): void {
    const wasConnected = this.prevGamepadConnected;
    const prevCount = this.prevGamepadCount;
    const prevLabel = this.prevGamepadToastLabel;

    this.prevGamepadConnected = status.gamepadConnected;
    this.prevGamepadCount = status.gamepadCount;
    const curLabel = this.formatGamepadToastTitle(status);
    if (status.gamepadConnected) {
      this.prevGamepadToastLabel = curLabel;
    }

    if (
      status.gamepadConnected &&
      (!wasConnected || status.gamepadCount > prevCount)
    ) {
      this.audio.unlock();
      this.audio.playUi('confirm');
      this.ui.showControllerToast(`${curLabel} CONNECTED`, 'connected');
    } else if (wasConnected && !status.gamepadConnected) {
      this.audio.playUi('click');
      const label = prevLabel || 'CONTROLLER';
      this.ui.showControllerToast(`${label} DISCONNECTED`, 'disconnected');
    }
  }

  private processProgressionEvents(events: readonly SimEvent[]): void {
    const save = this.saveManager.getData();
    let dirty = false;
    let shouldCheckChallenges = false;

    for (let i = 0; i < events.length; i++) {
      const ev = events[i];
      switch (ev.type) {
        case 'enemy_hit':
          if (this.state.screenMode === 'hub' || this.state.screenMode === 'combat') {
            const hitEnemy = this.state.enemies.find((e) => e.id === ev.enemyId);
            if (hitEnemy && hitEnemy.defId === 'training_dummy') {
              this.saveManager.recordDiscoveredEnemy('training_dummy');
            }
          }
          break;
        case 'enemy_death':
          if (ev.defId !== 'training_dummy') {
            save.totalKills += 1;
            if (!save.killsByOutcast) save.killsByOutcast = {};
            const oid = this.state.player.outcastId;
            save.killsByOutcast[oid] = (save.killsByOutcast[oid] ?? 0) + 1;
            const activeWep = this.state.player.weapons[this.state.player.activeSlot];
            if (activeWep) {
              const aType = getWeaponDef(activeWep.uniqueId).ammoType;
              if (!save.killsByAmmoType) save.killsByAmmoType = {};
              save.killsByAmmoType[aType] = (save.killsByAmmoType[aType] ?? 0) + 1;
            }
            dirty = true;
            shouldCheckChallenges = true;
          }
          if (this.saveManager.recordDiscoveredEnemy(ev.defId)) {
            dirty = false; // already saved inside recordDiscoveredEnemy
          }
          break;
        case 'wall_shatter':
          if ((this.state.runStats.secretWallsOpened ?? 0) > (save.secretWallsOpened ?? 0)) {
            save.secretWallsOpened = this.state.runStats.secretWallsOpened ?? 0;
            dirty = true;
            shouldCheckChallenges = true;
          }
          break;
        case 'boss_spawn':
          this.saveManager.recordDiscoveredEnemy(`boss_${ev.bossId}_p1`);
          break;
        case 'boss_phase2':
          this.saveManager.recordDiscoveredEnemy(`boss_${ev.bossId}_p2`);
          break;
        case 'boss_defeated': {
          const prevSkins = new Set(save.unlockedSkins);
          const isNewBoss = !save.defeatedBosses.includes(ev.bossId);
          this.saveManager.recordDefeatedBoss(ev.bossId);
          this.state.unlockedMemoryFragments = [
            ...(save.unlockedMemoryFragments ?? save.defeatedBosses),
          ];
          const newSkins = save.unlockedSkins.filter((sid) => !prevSkins.has(sid));
          this.appendRunUnlocks(
            buildRunUnlockReveals({
              memoryBossIds: isNewBoss ? [ev.bossId] : [],
              skinIds: newSkins,
            }),
          );
          shouldCheckChallenges = true;
          break;
        }
        case 'pickup_collect':
          if (ev.kind === 'weapon') {
            this.recordEquippedWeapons();
          }
          break;
        case 'level_up':
          save.unspentSkillPoints = this.state.player.skillPoints;
          dirty = true;
          break;
        default:
          break;
      }
    }

    if (shouldCheckChallenges) {
      const newlyDone = this.saveManager.evaluateChallenges(this.state);
      if (newlyDone.length > 0) {
        this.audio.playUi('levelup');
        dirty = false;
      }
    }

    if (dirty) {
      this.saveManager.save();
    }
  }

  private computeRoomSignature(): string {
    return `${this.state.screenMode}:${this.state.currentNodeId}:${this.state.map.width}x${this.state.map.height}`;
  }

  private syncRoomSignature(): void {
    this.lastRoomSignature = this.computeRoomSignature();
  }

  private runScreenTransition(
    descriptor: ScreenTransitionDescriptor,
    applySwap: () => void,
  ): void {
    if (this.ui.hasPendingTransitionSwap()) return;
    this.ui.triggerLetterboxWipe(descriptor, {
      startAt: 'close',
      onMidpointSwap: () => {
        applySwap();
        this.syncRoomSignature();
      },
    });
  }

  private checkRoomTransitionAndRunEnd(
    prevScreenMode: ScreenMode,
    fromHatchPortOut = false,
  ): void {
    const roomSig = this.computeRoomSignature();
    if (roomSig !== this.lastRoomSignature) {
      const hadPrev = this.lastRoomSignature !== '';
      this.lastRoomSignature = roomSig;
      this.renderer.clearRoomDecals();
      const shouldWipe =
        hadPrev &&
        !this.ui.isTransitionClosingOrHolding() &&
        ((prevScreenMode === 'title' && this.state.screenMode === 'hub') ||
          (prevScreenMode === 'hub' && this.state.screenMode === 'overworld') ||
          this.state.screenMode === 'combat' ||
          (prevScreenMode === 'combat' &&
            (this.state.screenMode === 'overworld' || this.state.screenMode === 'hub')));
      if (shouldWipe) {
        this.ui.triggerLetterboxWipe(
          formatTransitionDescriptor(this.state.screenMode, this.state.currentNodeId, this.state.loopCount),
          { startAt: fromHatchPortOut ? 'hold' : 'close' },
        );
      }
      if (this.state.screenMode === 'combat') {
        this.recordVisibleEnemiesAndWeapons();
      }
    }

    // Track run completion / loop record / gameover saves
    if (
      prevScreenMode !== this.state.screenMode &&
      (this.state.screenMode === 'victory' || this.state.screenMode === 'gameover')
    ) {
      const save = this.saveManager.getData();
      save.unspentSkillPoints = this.state.player.skillPoints;
      if (this.state.loopCount > save.bestLoop) {
        save.bestLoop = this.state.loopCount;
      }
      this.saveManager.evaluateChallenges(this.state);
      this.saveManager.save();
    }
  }

  // ==========================================================================
  // FLOW & STATE TRANSITIONS
  // ==========================================================================

  private hydrateStateFromSave(): void {
    const save = this.saveManager.getData();
    this.state.skillRanks = { ...save.skillRanks };
    this.state.activeModifiers = [...save.activeModifiers];
    this.state.unlockedMemoryFragments = [
      ...(save.unlockedMemoryFragments ?? save.defeatedBosses),
    ];
    this.state.player.skillPoints = save.unspentSkillPoints;

    // Recompute player maxHp & derived stats from loaded skill ranks
    const outcast = getOutcastDef(save.selectedOutcast);
    const hpBonus = getSkillEffectValue(this.state.skillRanks, 'max_hp_add', 0, outcast.id);
    this.state.player.maxHp = outcast.maxHp + hpBonus;
    this.state.player.hp = this.state.player.maxHp;

    const ammoMult = getSkillEffectValue(this.state.skillRanks, 'max_ammo_mult', 1, outcast.id);
    for (let a = 1; a <= 5; a++) {
      const idx = a as AmmoType;
      const cap = Math.round(BASE_MAX_AMMO[idx] * ammoMult);
      this.state.player.maxAmmo[idx] = cap;
      this.state.player.ammo[idx] = cap;
    }

    const active = this.state.player.weapons[0];
    if (active) {
      const stats = computeEffectiveWeaponStats(
        getWeaponDef(active.uniqueId),
        active.mods,
        active.golden,
        this.state.skillRanks,
        outcast.id,
        active.overclockLevel ?? 0,
        this.state.player.weaponTemperBonus ?? 0,
      );
      syncPlayerDerivedStats(this.state, stats);
    }
    if (this.state.screenMode !== 'title') {
      this.recordEquippedWeapons();
    }
  }

  private resolveUnlockedSkin(outcastId: OutcastId): SkinId {
    const save = this.saveManager.getData();
    const raw = save.selectedSkins[outcastId] ?? 'original';
    return save.unlockedSkins.includes(raw) ? raw : 'original';
  }

  private startNewRun(): void {
    const save = this.saveManager.getData();
    save.totalRuns += 1;
    this.runCountedCurrentSession = true;
    this.saveManager.save();

    const skin = this.resolveUnlockedSkin(save.selectedOutcast);
    this.state = createInitialSimState(
      (Date.now() & 0x7fffffff) || 1337,
      save.selectedOutcast,
      skin,
    );
    this.hydrateStateFromSave();
    enterHub(this.state);
    this.renderer.clearRoomDecals();
    this.flushSimEvents();
  }

  private continueSavedRun(): void {
    const save = this.saveManager.getData();
    if (!this.runCountedCurrentSession) {
      save.totalRuns += 1;
      this.runCountedCurrentSession = true;
      this.saveManager.save();
    }
    this.hydrateStateFromSave();
    enterHub(this.state);
    this.renderer.clearRoomDecals();
    this.flushSimEvents();
  }

  private retryRunInternal(triggerWipe = true): void {
    const save = this.saveManager.getData();
    save.totalRuns += 1;
    this.saveManager.save();

    const skin = this.resolveUnlockedSkin(save.selectedOutcast);
    this.state = createInitialSimState(
      (Date.now() & 0x7fffffff) || 1337,
      save.selectedOutcast,
      skin,
    );
    this.hydrateStateFromSave();
    enterNode(this.state, 'act1_canyon');
    this.syncRoomSignature();
    this.renderer.clearRoomDecals();
    if (triggerWipe) {
      this.ui.triggerLetterboxWipe(
        formatTransitionDescriptor('combat', 'act1_canyon', this.state.loopCount),
      );
    }
    this.flushSimEvents();
  }

  private startNextLoopInternal(triggerWipe = true): void {
    startNextLoop(this.state);
    const save = this.saveManager.getData();
    if (this.state.loopCount > save.bestLoop) {
      save.bestLoop = this.state.loopCount;
    }
    this.saveManager.evaluateChallenges(this.state);
    this.saveManager.save();
    this.syncRoomSignature();
    this.renderer.clearRoomDecals();
    if (triggerWipe) {
      this.ui.triggerLetterboxWipe(
        formatTransitionDescriptor('combat', this.state.currentNodeId, this.state.loopCount),
      );
    }
    this.flushSimEvents();
  }

  private returnToHubInternal(): void {
    this.ui.openSystemOverlay('none');
    enterHub(this.state);
    this.syncRoomSignature();
    this.flushInputOnGameplayResume();
    this.renderer.clearRoomDecals();
    this.flushSimEvents();
  }

  private returnToTitleInternal(): void {
    this.ui.openSystemOverlay('none');
    this.state.paused = false;
    this.state.hubPanel = 'none';
    this.state.screenMode = 'title';
    this.syncRoomSignature();
    this.syncMusic();
  }

  private warpToNodeInternal(nodeId: string, triggerWipe = true): void {
    this.ui.openSystemOverlay('none');
    enterNode(this.state, nodeId);
    this.syncRoomSignature();
    if (this.state.screenMode === 'combat' || this.state.screenMode === 'hub') {
      this.flushInputOnGameplayResume();
    }
    this.renderer.clearRoomDecals();
    if (triggerWipe && this.state.screenMode === 'combat') {
      this.ui.triggerLetterboxWipe(
        formatTransitionDescriptor(this.state.screenMode, this.state.currentNodeId, this.state.loopCount),
      );
    }
    this.recordVisibleEnemiesAndWeapons();
    this.flushSimEvents();
  }

  private toggleWorkbench(): void {
    if (this.ui.getSystemOverlay() !== 'none') return;
    const mode = this.state.screenMode;
    if (mode === 'workbench') {
      this.closeWorkbench();
    } else if (mode === 'combat' || mode === 'hub' || mode === 'overworld') {
      this.workbenchReturnMode = mode;
      this.state.hubPanel = 'none';
      this.state.paused = false;
      this.state.screenMode = 'workbench';
    }
  }

  private closeWorkbench(): void {
    if (this.state.screenMode === 'workbench') {
      this.state.screenMode = this.workbenchReturnMode;
      this.flushInputOnGameplayResume();
    }
  }

  private flushInputOnGameplayResume(): void {
    const stillBlocking = this.ui.isBlockingGameplay(this.state);
    this.input.setUiBlockingGameplay(stillBlocking);
    if (!stillBlocking) {
      this.input.resetForGameplayResume(false);
    }
  }

  private selectOutcastInternal(outcastId: OutcastId): void {
    const save = this.saveManager.getData();
    save.selectedOutcast = outcastId;
    const skin = this.resolveUnlockedSkin(outcastId);
    setPlayerOutcast(this.state, outcastId, skin);
    this.recordEquippedWeapons();
    this.saveManager.save();
    this.flushSimEvents();
  }

  private selectSkinInternal(skinId: SkinId): boolean {
    const save = this.saveManager.getData();
    if (!save.unlockedSkins.includes(skinId)) {
      this.audio.playUi('error');
      return false;
    }
    this.state.player.skinId = skinId;
    save.selectedSkins[this.state.player.outcastId] = skinId;
    this.saveManager.save();
    return true;
  }

  private allocateSkillInternal(nodeId: string): boolean {
    const ok = allocateSkillNode(this.state, nodeId);
    if (ok) {
      const save = this.saveManager.getData();
      save.skillRanks = { ...this.state.skillRanks };
      save.unspentSkillPoints = this.state.player.skillPoints;
      this.saveManager.save();
      this.audio.playUi('levelup');
      this.flushSimEvents();
    } else {
      this.audio.playUi('error');
    }
    return ok;
  }

  private toggleModifierInternal(modifierId: string): void {
    const idx = this.state.activeModifiers.indexOf(modifierId);
    if (idx >= 0) {
      this.state.activeModifiers.splice(idx, 1);
    } else {
      this.state.activeModifiers.push(modifierId);
    }
    this.saveManager.getData().activeModifiers = [...this.state.activeModifiers];
    this.saveManager.save();
  }

  private updateRenderSettingsInternal(partial: Partial<RenderSettings>): void {
    const rs = this.saveManager.getData().renderSettings;
    if (
      partial.targetFps === 30 ||
      partial.targetFps === 60 ||
      partial.targetFps === 90 ||
      partial.targetFps === 120
    ) {
      rs.targetFps = partial.targetFps;
    }
    if (typeof partial.pixelSnap60 === 'boolean') {
      rs.pixelSnap60 = partial.pixelSnap60;
    }
    if (typeof partial.screenshakeScale === 'number' && Number.isFinite(partial.screenshakeScale)) {
      rs.screenshakeScale = Math.max(0, Math.min(2, partial.screenshakeScale));
    }
    if (typeof partial.lightingEnabled === 'boolean') {
      rs.lightingEnabled = partial.lightingEnabled;
    }
    if (typeof partial.bloodEnabled === 'boolean') {
      rs.bloodEnabled = partial.bloodEnabled;
      this.renderer.setBloodEnabled(partial.bloodEnabled);
    }
    if (partial.packMode === 'builtin' || partial.packMode === 'custom') {
      void this.setPackModeInternal(partial.packMode);
    }
    this.saveManager.save();
  }

  private updateAudioSettingsInternal(partial: Partial<AudioSettings>): void {
    const as = this.saveManager.getData().audioSettings;
    if (typeof partial.masterVolume === 'number' && Number.isFinite(partial.masterVolume)) {
      as.masterVolume = Math.max(0, Math.min(1, partial.masterVolume));
    }
    if (typeof partial.musicVolume === 'number' && Number.isFinite(partial.musicVolume)) {
      as.musicVolume = Math.max(0, Math.min(1, partial.musicVolume));
    }
    if (typeof partial.sfxVolume === 'number' && Number.isFinite(partial.sfxVolume)) {
      as.sfxVolume = Math.max(0, Math.min(1, partial.sfxVolume));
    }
    if (typeof partial.muted === 'boolean') {
      as.muted = partial.muted;
    }
    this.audio.applySettings(as);
    this.saveManager.save();
  }

  private updateControllerSettingsInternal(
    partial: Partial<ControllerSettings>,
  ): void {
    this.input.setControllerSettings(partial);
    this.saveManager.getData().controllerSettings = {
      ...this.input.getControllerSettings(),
    };
    this.saveManager.save();
  }

  private async setPackModeInternal(mode: AssetPackMode): Promise<boolean> {
    const ok = await this.packManager.setMode(mode);
    this.syncAudioPackSource();
    this.saveManager.getData().renderSettings.packMode = this.packManager.getMode();
    this.saveManager.save();
    return ok;
  }

  private async loadCustomPackFromFilesInternal(
    files: FileList,
  ): Promise<CustomPackImportResult> {
    const result = await this.packManager.loadCustomPackFromFiles(files);
    if (result.ok) {
      this.syncAudioPackSource();
      this.saveManager.getData().renderSettings.packMode = this.packManager.getMode();
      this.saveManager.save();
    }
    return result;
  }

  private async clearCustomPackCacheInternal(): Promise<void> {
    await this.packManager.clearCustomPackCache();
    this.syncAudioPackSource();
    this.saveManager.getData().renderSettings.packMode = this.packManager.getMode();
    this.saveManager.save();
  }

  private syncAudioPackSource(): void {
    const mode = this.packManager.getMode();
    this.audio.setPackSource(
      mode,
      mode === 'custom' ? this.customAudioUrlResolver : undefined,
      this.packManager.getAudioPackIdentity(),
    );
  }

  private startKeybindCapture(action: KeybindAction): void {
    this.input.startRebind(action, (_act, code) => {
      if (code) {
        this.saveManager.getData().keybinds = { ...this.input.getKeybinds() };
        this.saveManager.save();
        this.audio.playUi('confirm');
      } else {
        this.audio.playUi('click');
      }
    });
  }

  private appendRunUnlocks(entries: ReturnType<typeof buildRunUnlockReveals>): void {
    if (entries.length === 0) return;
    if (!this.state.runStats.runUnlocks) {
      this.state.runStats.runUnlocks = [];
    }
    const existing = new Set(this.state.runStats.runUnlocks.map((u) => `${u.kind}:${u.id}`));
    for (const entry of entries) {
      const key = `${entry.kind}:${entry.id}`;
      if (!existing.has(key)) {
        existing.add(key);
        this.state.runStats.runUnlocks.push(entry);
      }
    }
  }

  private recordEquippedWeapons(): void {
    const [w0, w1] = this.state.player.weapons;
    const newlyDiscovered: number[] = [];
    if (w0 && this.saveManager.recordDiscoveredWeapon(w0.uniqueId)) {
      newlyDiscovered.push(w0.uniqueId);
    }
    if (w1 && this.saveManager.recordDiscoveredWeapon(w1.uniqueId)) {
      newlyDiscovered.push(w1.uniqueId);
    }
    if (newlyDiscovered.length > 0 && this.state.screenMode === 'combat') {
      this.appendRunUnlocks(buildRunUnlockReveals({ weaponIds: newlyDiscovered }));
    }
  }

  private recordVisibleEnemiesAndWeapons(): void {
    if (this.state.screenMode === 'title') return;
    this.recordEquippedWeapons();
    for (let i = 0; i < this.state.enemies.length; i++) {
      const defId = this.state.enemies[i].defId;
      if (defId === 'training_dummy') continue;
      this.saveManager.recordDiscoveredEnemy(defId);
    }
  }

  private buildMetrics(): RuntimeMetrics {
    const rs = this.saveManager.getData().renderSettings;
    return {
      fps: this.smoothedFps,
      targetFps: rs.targetFps,
      simHz: SIM_HZ,
      tick: this.state.tick,
      interpAlpha: this.interpAlpha,
      entityCount: this.state.enemies.length + this.state.companions.length + 1,
      projectileCount: this.state.projectiles.length,
      pickupCount: this.state.pickups.length,
      packMode: this.packManager.getMode(),
      customPackAvailable: this.packManager.isCustomPackAvailable(),
      stateHash: hashSimState(this.state),
    };
  }

  // ==========================================================================
  // WINDOW.__KRUNKED_DEBUG__ CONTRACT BRIDGE
  // ==========================================================================

  private createDebugBridge(): DebugBridge {
    return {
      getState: () => this.state,
      getHash: () => hashSimState(this.state),
      getMetrics: () => this.buildMetrics(),
      getRenderTelemetry: () => this.renderer.getLastRenderTelemetry(),
      stepTicks: (count: number, input?: Partial<InputFrame>): string => {
        const safeCount = Math.max(0, Math.min(36000, Math.floor(count)));
        const base = createNeutralInput();
        const merged: InputFrame = input ? { ...base, ...input } : base;
        const holdOnly: InputFrame = {
          ...merged,
          firePrimaryPressed: false,
          abilityPressed: false,
          powerPressed: false,
          swapWeaponPressed: false,
          interactPressed: false,
          reloadOrVentPressed: false,
          pausePressed: false,
        };
        for (let i = 0; i < safeCount; i++) {
          this.applyPlaytestAssists();
          stepSim(this.state, i === 0 ? merged : holdOnly);
          this.applyPlaytestAssists();
        }
        this.flushSimEvents();
        return hashSimState(this.state);
      },
      warpToNode: (nodeId: string) => {
        this.ui.cancelPendingTransitionSwap();
        this.warpToNodeInternal(nodeId, true);
      },
      spawnBoss: (bossId: BossId) => {
        this.ui.cancelPendingTransitionSwap();
        this.ui.openSystemOverlay('none');
        const bossDef = getBossDef(bossId);
        // Enter the authentic boss arena node (which spawns Phase 1 cleanly),
        // or force-spawn if already inside that arena
        if (this.state.currentNodeId !== bossDef.nodeId || this.state.screenMode !== 'combat') {
          enterNode(this.state, bossDef.nodeId);
          this.syncRoomSignature();
          this.renderer.clearRoomDecals();
          this.ui.triggerLetterboxWipe(
            formatTransitionDescriptor('combat', bossDef.nodeId, this.state.loopCount),
          );
        } else {
          spawnBossById(this.state, bossId);
        }
        this.recordVisibleEnemiesAndWeapons();
        this.flushSimEvents();
      },
      triggerBossPhase2: () => {
        triggerActiveBossPhase2(this.state);
        this.recordVisibleEnemiesAndWeapons();
        this.flushSimEvents();
      },
      setOutcast: (outcastId: OutcastId) => {
        this.selectOutcastInternal(outcastId);
      },
      setSkin: (skinId: SkinId) => {
        this.selectSkinInternal(skinId);
      },
      grantWeapon: (uniqueId: number, slot?: 0 | 1) => {
        equipWeaponByUniqueId(this.state, uniqueId, slot);
        this.saveManager.recordDiscoveredWeapon(uniqueId);
        this.flushSimEvents();
      },
      grantMod: (modId: string, attachToActive = true): boolean => {
        if (!grantValidatedMod(this.state, modId, attachToActive)) {
          return false;
        }
        if (attachToActive) {
          this.saveManager.evaluateChallenges(this.state);
        }
        this.flushSimEvents();
        return true;
      },
      grantResources: (opts) => {
        const p = this.state.player;
        if (typeof opts.gold === 'number' && Number.isFinite(opts.gold)) {
          p.gold = Math.max(0, p.gold + Math.floor(opts.gold));
        }
        if (typeof opts.skillPoints === 'number' && Number.isFinite(opts.skillPoints)) {
          p.skillPoints = Math.max(0, p.skillPoints + Math.floor(opts.skillPoints));
          this.saveManager.getData().unspentSkillPoints = p.skillPoints;
          this.saveManager.save();
        }
        if (typeof opts.ammo === 'number' && Number.isFinite(opts.ammo)) {
          const add = Math.floor(opts.ammo);
          for (let a = 1; a <= 5; a++) {
            const idx = a as AmmoType;
            p.ammo[idx] = Math.min(p.maxAmmo[idx], Math.max(0, p.ammo[idx] + add));
          }
        }
        if (typeof opts.hp === 'number' && Number.isFinite(opts.hp)) {
          p.hp = Math.min(p.maxHp, Math.max(1, p.hp + opts.hp));
          p.shield = p.maxShield;
        }
      },
      triggerFreezeStorm: (intensity = 0.85) => {
        setFreezeStormIntensity(this.state, intensity);
        this.flushSimEvents();
      },
      setGodMode: (enabled: boolean) => {
        this.state.godMode = Boolean(enabled);
      },
      setPackMode: (mode: AssetPackMode) => this.setPackModeInternal(mode),
      setRenderSettings: (partial: Partial<RenderSettings>) => {
        this.updateRenderSettingsInternal(partial);
      },
      setScreenMode: (mode: ScreenMode, hubPanel?: HubPanel) => {
        this.ui.cancelPendingTransitionSwap();
        this.ui.openSystemOverlay('none');
        this.state.paused = false;
        if (mode === 'hub') {
          enterHub(this.state);
          if (hubPanel) this.state.hubPanel = hubPanel;
          this.syncRoomSignature();
          this.renderer.clearRoomDecals();
          this.flushSimEvents();
          return;
        }
        if (mode === 'overworld') {
          enterOverworld(this.state);
          this.syncRoomSignature();
          this.flushSimEvents();
          return;
        }
        if (mode === 'title') {
          this.returnToTitleInternal();
          return;
        }
        this.state.screenMode = mode;
        if (hubPanel !== undefined) {
          this.state.hubPanel = hubPanel;
        }
      },
      previewRunSummary: (mode: 'victory' | 'gameover' = 'victory', withSampleUnlocks = true) => {
        this.ui.openSystemOverlay('none');
        this.state.paused = false;
        this.state.hubPanel = 'none';
        if (withSampleUnlocks) {
          this.appendRunUnlocks(buildSampleRunUnlockReveals(this.state.player.outcastId));
          const kt = this.state.runStats.killsByTier;
          if (!kt || kt.normal + kt.elite + kt.legendary + kt.boss === 0) {
            this.state.runStats.killsByTier = {
              normal: 48,
              elite: 14,
              legendary: 4,
              boss: mode === 'victory' ? 3 : 1,
            };
            this.state.player.kills = 48 + 14 + 4 + (mode === 'victory' ? 3 : 1);
          }
          if (!this.state.runStats.goldCollected) {
            this.state.runStats.goldCollected = Math.max(840, this.state.player.gold);
          }
          if (this.state.runStats.elapsedTicks < 60 * 60) {
            this.state.runStats.elapsedTicks = 60 * (11 * 60 + 42);
          }
          if (this.state.runStats.roomsCleared === 0) {
            this.state.runStats.roomsCleared = mode === 'victory' ? 9 : 4;
          }
          if (this.state.runStats.score === 0) {
            this.state.runStats.score = mode === 'victory' ? 18450 : 6920;
          }
          if (this.state.player.xp === 0) {
            this.state.player.level = Math.max(4, this.state.player.level);
            this.state.player.xp = Math.round(this.state.player.xpToNext * 0.72);
          }
        }
        this.state.screenMode = mode;
      },
      resetSave: () => {
        this.ui.cancelPendingTransitionSwap();
        const clean = this.saveManager.reset();
        this.input.setKeybinds(clean.keybinds);
        this.input.setControllerSettings(clean.controllerSettings);
        this.audio.applySettings(clean.audioSettings);
        this.renderer.setBloodEnabled(clean.renderSettings.bloodEnabled);
        void this.packManager.setMode('builtin');
        this.syncAudioPackSource();
        this.state = createInitialSimState(1337, clean.selectedOutcast, 'original');
        this.hydrateStateFromSave();
        this.renderer.clearRoomDecals();
      },
      listBosses: () => BOSSES.map((b) => b.id),
      listNodes: () => OVERWORLD_NODES.map((n) => n.id),
    };
  }

  private createQaTelemetryMirror(): QaTelemetryMirror {
    return createQaTelemetryMirror({
      getState: () => this.state,
      getRenderFps: () => this.smoothedFps,
      getSystemOverlay: () => this.ui.getSystemOverlay(),
      isPlaytestDrawerOpen: () => this.ui.isPlaytestDrawerOpen(),
      isTransitionActive: () => this.ui.isTransitionClosingOrHolding(),
      isBlockingGameplay: (state) => this.ui.isBlockingGameplay(state),
      worldToScreen: (wx, wy, state) => this.renderer.worldToScreen(wx, wy, state),
      getUiRoot: () => this.uiRoot,
    });
  }

  private readonly handleResize = (): void => {
    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
    const width = this.appRoot.clientWidth || window.innerWidth || 640;
    const height = this.appRoot.clientHeight || window.innerHeight || 360;
    this.renderer.resize(width, height, dpr);
  };
}
