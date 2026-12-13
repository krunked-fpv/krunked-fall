// ============================================================================
// KRUNKEDFALL — Gameplay & System Overlays (Forged Ragnarok Polish)
// ============================================================================
// Workbench (TAB), Weapon Shop, Campfire, Pause (ESC), Options, Keybinds,
// Victory / Loop Mode Prompt, and Game Over Run Summary.

import {
  type AssetPackMode,
  type AudioSettings,
  type BossId,
  type ControllerSettings,
  type ControllerStatus,
  type OutcastId,
  type RenderSettings,
  type RunUnlockEntry,
  type SaveData,
  type ShopOffer,
  type ShrineChoiceId,
  type SimState,
  type SkinId,
  type TargetFps,
} from '../contracts/index.js';
import {
  UI_LABELS,
  getBossDef,
  getEnemyDef,
  getModDef,
  getOutcastDef,
  getOverworldNode,
  getShopkeeperLine,
  getSkinDef,
  getWeaponAmmoLabel,
  getWeaponDef,
  weaponReflectsProjectiles,
  type ShopDialogueMood,
} from '../data/index.js';
import {
  DEFAULT_CONTROLLER_SETTINGS,
  KEYBIND_ACTIONS,
  formatKeyCode,
  getGamepadGlyphs,
  type GamepadGlyphSet,
  type KeybindAction,
} from '../input/index.js';
import {
  computeEffectiveWeaponStats,
  computeModAttachPreview,
  computeWeaponComparison,
  getWeaponModLimit,
  type EffectiveWeaponStats,
} from '../sim/index.js';
import {
  getModCategoryVisual,
  renderModCategoryBadge,
  renderModCategoryEmblem,
  svgIcon,
  type IconName,
} from './icons.js';
import type { CustomPackImportResult } from '../render/index.js';
import {
  getBossPortraitUrl,
  getEnemyPortraitUrl,
  getLokiPortraitUrl,
  getOutcastPortraitUrl,
  getSpritePreviewVersion,
  getWeaponThumbUrl,
} from './spritePreview.js';

function stripBrackets(raw: string): string {
  const t = raw.trim();
  if (t.startsWith('[') && t.endsWith(']')) return t.slice(1, -1);
  return t;
}

function formatControllerStatusLabel(status?: ControllerStatus): {
  text: string;
  badgeClass: string;
} {
  if (!status) {
    return {
      text: 'KEYBOARD & MOUSE',
      badgeClass: 'kf-controller-badge',
    };
  }
  if (status.gamepadConnected) {
    const profileTitle =
      status.gamepadProfile === 'xbox'
        ? 'XBOX'
        : status.gamepadProfile === 'playstation'
          ? 'PLAYSTATION'
          : status.gamepadProfile === 'nintendo'
            ? 'NINTENDO'
            : status.gamepadProfile === 'steamdeck'
              ? 'STEAM DECK'
              : status.gamepadProfile === 'tesla'
                ? 'TESLA'
                : 'GENERIC';
    const rawName = status.gamepadName.trim();
    const shortName =
      rawName.length > 28 ? `${rawName.slice(0, 25)}...` : rawName;
    const mod = status.gamepadProfile === 'tesla' ? 'tesla' : 'gamepad';
    return {
      text: shortName
        ? `${profileTitle} · ${shortName}`
        : `${profileTitle} CONNECTED`,
      badgeClass: `kf-controller-badge connected ${mod}`,
    };
  }
  if (status.touchSensed && (status.activeDevice === 'touch' || status.touchControlsVisible)) {
    return {
      text: status.isTeslaBrowser
        ? 'TESLA TOUCH ACTIVE'
        : 'TOUCH CONTROLS ACTIVE',
      badgeClass: status.isTeslaBrowser
        ? 'kf-controller-badge tesla'
        : 'kf-controller-badge touch',
    };
  }
  return {
    text: status.isTeslaBrowser
      ? 'TESLA BROWSER · READY'
      : 'KEYBOARD & MOUSE',
    badgeClass: status.isTeslaBrowser
      ? 'kf-controller-badge tesla'
      : 'kf-controller-badge',
  };
}

function makeControllerBadgeEl(
  meta: { text: string; badgeClass: string },
  testId?: string,
): HTMLElement {
  const el = document.createElement('span');
  el.className = meta.badgeClass;
  if (testId) el.dataset.testid = testId;
  const dot = document.createElement('span');
  dot.className = 'kf-controller-dot';
  const lbl = document.createElement('span');
  lbl.textContent = meta.text;
  el.append(dot, lbl);
  return el;
}

export type ModalOverlayKind =
  | 'none'
  | 'workbench'
  | 'shop'
  | 'campfire'
  | 'shrine'
  | 'pause'
  | 'options'
  | 'keybinds'
  | 'victory'
  | 'gameover';

export interface OverlaysCallbacks {
  onCloseOverlay(): void;
  onResumeGame(): void;
  onOpenOptions(): void;
  onOpenKeybinds(): void;
  onReturnToHub(): void;
  onReturnToTitle(): void;
  onLeaveToOverworld(): void;
  onRetryRun(): void;
  onStartNextLoop(): void;
  onAttachMod(modId: string, slot: 0 | 1): boolean;
  onDetachMod(modSlotIdx: number, slot: 0 | 1): boolean;
  onGoldenUpgrade(slot: 0 | 1): boolean;
  onBuyShopOffer(offerId: string): boolean;
  onSwapWeapon?(): void;
  onUseCampfire(action: 'heal' | 'ammo' | 'upgrade' | 'skill' | 'dismantle' | 'temper'): boolean;
  onOpenBazaarFromCampfire?(): boolean;
  onUseShrineChoice?(choice: ShrineChoiceId): boolean;
  onCloseShrineModal?(): void;
  onUpdateRenderSettings(partial: Partial<RenderSettings>): void;
  onUpdateAudioSettings(partial: Partial<AudioSettings>): void;
  onUpdateControllerSettings(partial: Partial<ControllerSettings>): void;
  onSetPackMode(mode: AssetPackMode): Promise<boolean>;
  onLoadCustomPack?(files: FileList): Promise<CustomPackImportResult>;
  onClearCustomPack?(): Promise<void>;
  onStartRebind(action: KeybindAction): void;
  onResetKeybinds(): void;
  onPlayUiClick(): void;
  onPlayUiConfirm?(): void;
  onPlayUiError?(): void;
}

function formatRunTime(ticks: number): string {
  const totalSec = Math.max(0, Math.floor(ticks / 60));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
}

export interface RunSummaryTally {
  normal: number;
  elite: number;
  legendary: number;
  boss: number;
  totalKills: number;
  goldLooted: number;
  elapsedTicks: number;
  timeFormatted: string;
  loopCount: number;
  score: number;
  roomsCleared: number;
  level: number;
  xp: number;
  xpToNext: number;
  xpPct: number;
}

const BOSS_MEMORY_TITLES: Readonly<Record<BossId, { title: string; subtitle: string; color: string }>> = {
  fenrir: { title: 'FENRIR REACTOR SHARD', subtitle: 'Act I · Memory Fragment', color: '#9ef01a' },
  skadi: { title: 'FROST CROWN ECHO', subtitle: 'Act I · Memory Fragment', color: '#48cae4' },
  loki_body: { title: 'CHASSIS CORE LOG', subtitle: 'Act II · Memory Fragment', color: '#c77dff' },
  hel: { title: 'HELHEIM GATE SIGIL', subtitle: 'Act II · Memory Fragment', color: '#ff4d8d' },
  surtur: { title: 'MUSPEL EMBER CODEX', subtitle: 'Act III · Memory Fragment', color: '#ff7b24' },
  krunked: { title: 'MONOLITH SHARD', subtitle: 'Act III · Memory Fragment', color: '#ffd257' },
};

/**
 * Summarizes end-of-run combat breakdown across normal, elite, legendary,
 * and boss kill tiers plus XP bar completion percentage.
 */
export function computeRunSummaryTally(state: SimState): RunSummaryTally {
  const rs = state.runStats;
  const raw = rs.killsByTier ?? { normal: 0, elite: 0, legendary: 0, boss: rs.bossesDefeated.length };
  const boss = raw.boss;
  const legendary = raw.legendary;
  const elite = raw.elite;
  const tieredSum = raw.normal + elite + legendary + boss;
  // Preserve accuracy if legacy callers bumped player.kills directly without killsByTier
  const normal = state.player.kills > tieredSum ? raw.normal + (state.player.kills - tieredSum) : raw.normal;
  const totalKills = normal + elite + legendary + boss;
  const xpToNext = Math.max(1, state.player.xpToNext);
  const xpPct = Math.max(0, Math.min(100, Math.round((state.player.xp / xpToNext) * 100)));
  return {
    normal,
    elite,
    legendary,
    boss,
    totalKills,
    goldLooted: rs.goldCollected ?? state.player.gold,
    elapsedTicks: rs.elapsedTicks,
    timeFormatted: formatRunTime(rs.elapsedTicks),
    loopCount: state.loopCount,
    score: rs.score,
    roomsCleared: rs.roomsCleared,
    level: state.player.level,
    xp: state.player.xp,
    xpToNext,
    xpPct,
  };
}

/**
 * Generates deduplicated individual unlock reveal cards for newly unlocked
 * weapons, outcasts, skins, and boss memory fragments earned in a run.
 */
export function buildRunUnlockReveals(opts: {
  weaponIds?: readonly number[];
  outcastIds?: readonly OutcastId[];
  skinIds?: readonly SkinId[];
  memoryBossIds?: readonly BossId[];
}): RunUnlockEntry[] {
  const out: RunUnlockEntry[] = [];
  const seen = new Set<string>();
  const push = (entry: RunUnlockEntry): void => {
    const k = `${entry.kind}:${entry.id}`;
    if (seen.has(k)) return;
    seen.add(k);
    out.push(entry);
  };

  for (const uid of opts.weaponIds ?? []) {
    const w = getWeaponDef(uid);
    push({
      kind: 'weapon',
      id: String(w.uniqueId),
      banner: 'NEW WEAPON UNLOCKED!',
      title: w.name,
      subtitle: `TIER ${w.weaponTier} · ${getWeaponAmmoLabel(w)}`,
      weaponUniqueId: w.uniqueId,
      accentColor: w.weaponTier >= 5 ? '#ff9c2a' : w.weaponTier >= 4 ? '#c77dff' : '#38e0ff',
    });
  }
  for (const bid of opts.memoryBossIds ?? []) {
    const mem = BOSS_MEMORY_TITLES[bid] ?? BOSS_MEMORY_TITLES.krunked;
    push({
      kind: 'memory',
      id: bid,
      banner: 'NEW MEMORY FRAGMENT UNLOCKED!',
      title: mem.title,
      subtitle: mem.subtitle,
      bossId: bid,
      accentColor: mem.color,
    });
  }
  for (const oid of opts.outcastIds ?? []) {
    const oc = getOutcastDef(oid);
    push({
      kind: 'outcast',
      id: oc.id,
      banner: 'NEW OUTCAST UNLOCKED!',
      title: oc.name,
      subtitle: oc.title,
      outcastId: oc.id,
      accentColor: oc.accentColor,
    });
  }
  for (const sid of opts.skinIds ?? []) {
    const sk = getSkinDef(sid);
    push({
      kind: 'skin',
      id: sk.id,
      banner: 'NEW SKIN UNLOCKED!',
      title: sk.name,
      subtitle: 'Jotunn-Matic Wardrobe',
      skinId: sk.id,
      accentColor: sk.paletteSwap[0] || '#ffd257',
    });
  }
  return out;
}

/**
 * Sample unlock reveal payload used solely by the F9 Playtest Drawer helper
 * to inspect unlock card styling & portraits on demand.
 */
export function buildSampleRunUnlockReveals(outcastId: OutcastId = 'britta'): RunUnlockEntry[] {
  const entries = buildRunUnlockReveals({
    weaponIds: [1193], // FROST SWORD (showcases crisp Built-In sword blade art)
    memoryBossIds: ['krunked'],
    skinIds: ['krunkedslayer'],
  });
  return entries.map((e) => (e.kind === 'skin' ? { ...e, outcastId } : e));
}

export class Overlays {
  private readonly backdrop: HTMLElement;
  private readonly cb: OverlaysCallbacks;
  private lastKind: ModalOverlayKind = 'none';
  private lastSig = '';
  private lastOptionsStructSig = '';
  private workbenchSlot: 0 | 1 = 0;
  private previewModId: string | null = null;
  private previewDetachIdx: number | null = null;
  private lastWorkbenchState: SimState | null = null;
  private lastWorkbenchController?: ControllerStatus;
  private lastWorkbenchPrompts?: GamepadGlyphSet;
  private shopSelectedOfferId: string | null = null;
  private shopDialogueMood: ShopDialogueMood = 'enter';
  private shopDialogueSeed = 0;
  private shopDialogueOverride: string | null = null;
  private lastBoughtOfferId: string | null = null;
  private lastBoughtAtMs = 0;
  private insideBackdropDown = false;
  private packMessage = '';
  private packMessageIsError = false;
  private packBusy = false;
  private draggingSlider = false;
  private readonly sliderBindings = new Map<
    string,
    {
      slider: HTMLInputElement;
      label: HTMLElement;
      format: (v: number) => string;
      updatePct: (v: number) => void;
    }
  >();

  private readonly handleKeyDown = (e: KeyboardEvent): void => {
    if (this.lastKind !== 'workbench' || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
    const target = e.target as HTMLElement | null;
    if (
      target &&
      (target.tagName === 'INPUT' ||
        target.tagName === 'SELECT' ||
        target.tagName === 'TEXTAREA' ||
        target.isContentEditable ||
        target.closest?.('[data-testid="playtest-drawer"]'))
    ) {
      return;
    }
    const state = this.lastWorkbenchState;
    if (!state) return;
    let nextSlot: 0 | 1 | null = null;
    if (e.key === '1' || e.code === 'Digit1') {
      nextSlot = 0;
    } else if ((e.key === '2' || e.code === 'Digit2') && state.player.weapons[1] !== null) {
      nextSlot = 1;
    }
    if (nextSlot !== null && nextSlot !== this.workbenchSlot) {
      e.preventDefault();
      this.cb.onPlayUiClick();
      this.workbenchSlot = nextSlot;
      this.previewModId = null;
      this.previewDetachIdx = null;
      this.lastSig = '';
      this.backdrop.innerHTML = '';
      this.buildWorkbench(state, false, this.lastWorkbenchController, this.lastWorkbenchPrompts);
    }
  };

  constructor(parent: HTMLElement, callbacks: OverlaysCallbacks) {
    this.cb = callbacks;
    this.backdrop = document.createElement('div');
    this.backdrop.className = 'kf-modal-backdrop kf-interactive';
    this.backdrop.style.display = 'none';
    this.backdrop.dataset.uiInteractive = 'true';
    this.backdrop.dataset.testid = 'overlay-modal-backdrop';
    this.backdrop.addEventListener('mousedown', (e) => {
      this.insideBackdropDown = e.target !== this.backdrop;
      if (!this.insideBackdropDown) {
        e.stopPropagation();
      }
    });
    this.backdrop.addEventListener('click', (e) => {
      const shouldDismiss = e.target === this.backdrop && !this.insideBackdropDown;
      this.insideBackdropDown = false;
      if (shouldDismiss) {
        if (
          this.lastKind === 'workbench' ||
          this.lastKind === 'shop' ||
          this.lastKind === 'campfire' ||
          this.lastKind === 'shrine' ||
          this.lastKind === 'pause' ||
          this.lastKind === 'options' ||
          this.lastKind === 'keybinds'
        ) {
          e.stopPropagation();
          this.cb.onPlayUiClick();
          this.cb.onCloseOverlay();
        }
      }
    });
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('keydown', this.handleKeyDown);
    }
    parent.appendChild(this.backdrop);
  }

  private playConfirm(): void {
    if (this.cb.onPlayUiConfirm) this.cb.onPlayUiConfirm();
    else this.cb.onPlayUiClick();
  }

  private playError(): void {
    if (this.cb.onPlayUiError) this.cb.onPlayUiError();
    else this.cb.onPlayUiClick();
  }

  public render(
    kind: ModalOverlayKind,
    state: SimState,
    save: SaveData,
    packMode: AssetPackMode,
    customPackAvailable: boolean,
    rebindingAction: KeybindAction | null,
    controllerStatus?: ControllerStatus,
    prompts?: GamepadGlyphSet,
    suppressEnterAnim = false,
  ): void {
    if (kind === 'none') {
      if (this.lastKind !== 'none') {
        this.lastKind = 'none';
        this.lastSig = '';
        this.lastOptionsStructSig = '';
        this.previewModId = null;
        this.previewDetachIdx = null;
        this.lastWorkbenchState = null;
        this.insideBackdropDown = false;
        this.draggingSlider = false;
        this.sliderBindings.clear();
        this.backdrop.style.display = 'none';
        this.backdrop.classList.remove('kf-entering');
        this.backdrop.innerHTML = '';
      }
      return;
    }

    this.backdrop.style.display = 'flex';

    const sig = `${this.computeSignature(
      kind,
      state,
      save,
      packMode,
      customPackAvailable,
      rebindingAction,
      controllerStatus,
      prompts,
    )}|pv:${getSpritePreviewVersion()}`;
    if (kind === this.lastKind && sig === this.lastSig) {
      return;
    }

    if (kind === 'options' && this.lastKind === 'options') {
      const structSig = this.computeOptionsStructSignature(
        save,
        packMode,
        customPackAvailable,
        controllerStatus,
        prompts,
      );
      if (this.draggingSlider && structSig === this.lastOptionsStructSig) {
        this.lastSig = sig;
        this.syncOptionSliders(save);
        return;
      }
      this.lastOptionsStructSig = structSig;
    } else if (kind === 'options') {
      this.lastOptionsStructSig = this.computeOptionsStructSignature(
        save,
        packMode,
        customPackAvailable,
        controllerStatus,
        prompts,
      );
    } else {
      this.lastOptionsStructSig = '';
      this.draggingSlider = false;
      this.sliderBindings.clear();
    }

    const isFreshOpen = kind !== this.lastKind && !suppressEnterAnim;
    this.lastKind = kind;
    this.lastSig = sig;
    this.backdrop.classList.toggle('kf-entering', isFreshOpen);

    this.backdrop.innerHTML = '';
    this.sliderBindings.clear();
    switch (kind) {
      case 'workbench':
        this.buildWorkbench(state, isFreshOpen, controllerStatus, prompts);
        break;
      case 'shop':
        this.buildShop(state, isFreshOpen, controllerStatus, prompts);
        break;
      case 'campfire':
        this.buildCampfire(state, isFreshOpen);
        break;
      case 'shrine':
        this.buildShrine(state, isFreshOpen);
        break;
      case 'pause':
        this.buildPause(state, isFreshOpen, controllerStatus, prompts);
        break;
      case 'options':
        this.buildOptions(save, packMode, customPackAvailable, isFreshOpen, controllerStatus, prompts);
        break;
      case 'keybinds':
        this.buildKeybinds(save, rebindingAction, isFreshOpen, controllerStatus, prompts);
        break;
      case 'victory':
        this.buildVictory(state, isFreshOpen);
        break;
      case 'gameover':
        this.buildGameOver(state, isFreshOpen);
        break;
    }
  }

  private computeSignature(
    kind: ModalOverlayKind,
    state: SimState,
    save: SaveData,
    packMode: AssetPackMode,
    customPackAvailable: boolean,
    rebindingAction: KeybindAction | null,
    controllerStatus?: ControllerStatus,
    prompts?: GamepadGlyphSet,
  ): string {
    const p = state.player;
    const devKey = [
      controllerStatus?.activeDevice ?? 'keyboard',
      controllerStatus?.gamepadConnected ? '1' : '0',
      controllerStatus?.gamepadProfile ?? 'generic',
      controllerStatus?.gamepadName ?? '',
      controllerStatus?.touchSensed ? '1' : '0',
      controllerStatus?.touchControlsVisible ? '1' : '0',
      controllerStatus?.isTeslaBrowser ? '1' : '0',
      prompts?.cancel ?? '',
      prompts?.pause ?? '',
    ].join(':');
    switch (kind) {
      case 'workbench':
        return [
          kind,
          this.workbenchSlot,
          p.outcastId,
          p.gold,
          p.weaponTemperBonus ?? 0,
          p.weapons[0]?.uniqueId,
          p.weapons[0]?.golden ? 'g' : 'n',
          p.weapons[0]?.overclockLevel ?? 0,
          p.weapons[0]?.bonusSockets ?? 0,
          p.weapons[0]?.mods.join(','),
          p.weapons[1]?.uniqueId ?? 'none',
          p.weapons[1]?.golden ? 'g' : 'n',
          p.weapons[1]?.overclockLevel ?? 0,
          p.weapons[1]?.bonusSockets ?? 0,
          p.weapons[1]?.mods.join(',') ?? '',
          p.backpackMods.join(','),
          devKey,
        ].join('|');
      case 'shop':
        return [
          kind,
          state.currentNodeId,
          p.outcastId,
          p.gold,
          p.activeSlot,
          state.shopRerollCount ?? 0,
          p.weapons[0]?.uniqueId ?? 'none',
          p.weapons[0]?.overclockLevel ?? 0,
          p.weapons[0]?.mods.join(',') ?? '',
          p.weapons[1]?.uniqueId ?? 'none',
          p.weapons[1]?.overclockLevel ?? 0,
          p.weapons[1]?.mods.join(',') ?? '',
          p.maxHp,
          p.abilityMaxCharges,
          p.shopCritBonus ?? 0,
          p.shopAmmoCapBonus ?? 0,
          state.shopOffers.map((o) => `${o.id}:${o.purchased ? 1 : 0}:${o.price}`).join(','),
          devKey,
        ].join('|');
      case 'campfire':
        return [
          kind,
          p.hp,
          p.maxHp,
          p.gold,
          p.skillPoints,
          p.weaponTemperBonus ?? 0,
          p.weapons[0]?.uniqueId ?? 'none',
          p.weapons[1]?.uniqueId ?? 'none',
          p.weapons[p.activeSlot]?.golden ? 'g' : 'n',
        ].join('|');
      case 'shrine':
        return [
          kind,
          state.currentNodeId,
          p.hp,
          p.maxHp,
          p.gold,
          state.shrineState?.resolved ? '1' : '0',
          state.shrineState?.choiceTaken ?? 'none',
          state.shrineState?.modalOpen ? '1' : '0',
        ].join('|');
      case 'pause':
        return [kind, state.screenMode, state.currentNodeId, p.outcastId, p.skinId, Math.ceil(p.hp), p.gold, p.kills, devKey].join('|');
      case 'options': {
        const cs = save.controllerSettings ?? DEFAULT_CONTROLLER_SETTINGS;
        return [
          kind,
          save.renderSettings.targetFps,
          save.renderSettings.pixelSnap60 ? '1' : '0',
          save.renderSettings.screenshakeScale.toFixed(2),
          save.renderSettings.lightingEnabled ? '1' : '0',
          save.renderSettings.bloodEnabled ? '1' : '0',
          save.audioSettings.muted ? '1' : '0',
          save.audioSettings.masterVolume.toFixed(2),
          save.audioSettings.musicVolume.toFixed(2),
          save.audioSettings.sfxVolume.toFixed(2),
          cs.deadzone.toFixed(2),
          cs.vibrationEnabled ? '1' : '0',
          cs.twinStickAutoFire ? '1' : '0',
          cs.touchOpacity.toFixed(2),
          cs.touchScale.toFixed(2),
          packMode,
          customPackAvailable ? '1' : '0',
          this.packMessage,
          this.packMessageIsError ? 'e' : 'o',
          this.packBusy ? 'b' : 'i',
          devKey,
        ].join('|');
      }
      case 'keybinds':
        return [
          kind,
          rebindingAction ?? '',
          Object.entries(save.keybinds)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([k, v]) => `${k}:${v}`)
            .join(','),
          devKey,
        ].join('|');
      case 'victory':
      case 'gameover': {
        const kt = state.runStats.killsByTier;
        const unlocksKey = (state.runStats.runUnlocks ?? []).map((u) => `${u.kind}:${u.id}`).join(',');
        return [
          kind,
          state.loopCount,
          state.player.outcastId,
          state.player.skinId,
          state.player.level,
          state.player.xp,
          state.player.gold,
          state.player.kills,
          kt ? `${kt.normal}/${kt.elite}/${kt.legendary}/${kt.boss}` : '',
          state.runStats.goldCollected ?? 0,
          state.runStats.killerDefId ?? '',
          state.runStats.killerBossId ?? '',
          state.runStats.score,
          state.runStats.roomsCleared,
          state.runStats.bossesDefeated.length,
          unlocksKey,
        ].join('|');
      }
      default:
        return kind;
    }
  }

  // ==========================================================================
  // 1. WEAPON WORKBENCH (TAB)
  // ==========================================================================

  private buildWorkbench(
    state: SimState,
    isFreshOpen: boolean,
    controllerStatus?: ControllerStatus,
    prompts?: GamepadGlyphSet,
  ): void {
    this.lastWorkbenchState = state;
    this.lastWorkbenchController = controllerStatus;
    this.lastWorkbenchPrompts = prompts;
    const p = state.player;
    if (isFreshOpen) {
      this.workbenchSlot = p.weapons[p.activeSlot] ? p.activeSlot : 0;
      this.previewModId = null;
      this.previewDetachIdx = null;
    }
    if (this.workbenchSlot === 1 && !p.weapons[1]) {
      this.workbenchSlot = 0;
    }
    const inst = p.weapons[this.workbenchSlot] ?? p.weapons[0];
    const def = getWeaponDef(inst.uniqueId);
    const modLimit = getWeaponModLimit(state.skillRanks, inst.bonusSockets ?? 0);
    const goldenCost = Math.max(150, (def.goldenCost || 4) * 50);

    const curStats = computeEffectiveWeaponStats(
      def,
      inst.mods,
      inst.golden,
      state.skillRanks,
      p.outcastId,
      inst.overclockLevel ?? 0,
      p.weaponTemperBonus ?? 0,
    );

    if (this.previewModId !== null && !p.backpackMods.includes(this.previewModId)) {
      this.previewModId = null;
    }
    if (this.previewDetachIdx !== null && !inst.mods[this.previewDetachIdx]) {
      this.previewDetachIdx = null;
    }

    const modal = document.createElement('div');
    modal.className = `kf-panel kf-panel-cyan kf-modal kf-modal-workbench${isFreshOpen ? ' kf-entering' : ''}`;
    modal.dataset.testid = 'workbench-modal';

    const activeDevice = controllerStatus?.activeDevice ?? 'keyboard';
    const closeKey =
      activeDevice === 'touch'
        ? ''
        : activeDevice === 'gamepad' && prompts
          ? stripBrackets(prompts.cancel)
          : 'TAB / ESC';

    const header = document.createElement('div');
    header.className = 'kf-modal-header';
    header.innerHTML = `
      <div class="kf-modal-title-group">
        <div class="kf-modal-icon-badge">${svgIcon('workbench', 18)}</div>
        <div>
          <div class="kf-modal-title">${UI_LABELS.workbenchTitle}</div>
          <span class="kf-modal-subtitle">GOLD: ${p.gold}G · MOD SOCKETS: ${inst.mods.length}/${modLimit} · 1-CLICK ATTACH &amp; DETACH</span>
        </div>
      </div>
    `;
    const closeBtn = this.makeHtmlBtn(
      `${svgIcon('close', 13)}<span>CLOSE</span>${closeKey ? `<span class="kf-kbd">${closeKey}</span>` : ''}`,
      'kf-btn kf-btn-sm kf-btn-danger',
      () => {
        this.cb.onPlayUiClick();
        this.cb.onCloseOverlay();
      },
    );
    closeBtn.dataset.testid = 'workbench-close-btn';
    header.appendChild(closeBtn);

    const body = document.createElement('div');
    body.className = 'kf-modal-body kf-scroll';

    // Top Slot Selector ([1] / [2] hotkeys) + Golden Forge CTA
    const tabsRow = document.createElement('div');
    tabsRow.className = 'kf-wb-tabs-row';

    for (let s = 0; s < 2; s++) {
      const slotIdx = s as 0 | 1;
      const w = p.weapons[slotIdx];
      const wDef = w ? getWeaponDef(w.uniqueId) : null;
      const isSelected = this.workbenchSlot === slotIdx;
      const keyChip = activeDevice === 'keyboard' ? `<span class="kf-kbd">${s + 1}</span>` : '';
      const tabBtn = this.makeHtmlBtn(
        wDef
          ? `${keyChip}<span>SLOT ${s + 1}: ${w!.golden ? '★ ' : ''}${wDef.name} (T${wDef.weaponTier})</span>`
          : `${keyChip}<span>SLOT ${s + 1}: EMPTY</span>`,
        isSelected
          ? 'kf-btn kf-btn-sm kf-btn-primary'
          : 'kf-btn kf-btn-sm',
        () => {
          if (!w || this.workbenchSlot === slotIdx) return;
          this.cb.onPlayUiClick();
          this.workbenchSlot = slotIdx;
          this.previewModId = null;
          this.previewDetachIdx = null;
          this.lastSig = '';
          this.backdrop.innerHTML = '';
          this.buildWorkbench(state, false, controllerStatus, prompts);
        },
      );
      tabBtn.disabled = !w;
      tabBtn.dataset.testid = `workbench-slot-${slotIdx}`;
      tabBtn.dataset.gpTabGroup = 'workbench-slots';
      if (isSelected) {
        tabBtn.dataset.gpTabActive = 'true';
      }
      tabsRow.appendChild(tabBtn);
    }

    const goldBtn = this.makeHtmlBtn(
      inst.golden
        ? `${svgIcon('star', 13)}<span>GOLDEN FORGED</span>`
        : `${svgIcon('spark', 13)}<span>GOLDEN UPGRADE (${goldenCost}G)</span>`,
      inst.golden
        ? 'kf-btn kf-btn-sm kf-btn-emerald'
        : 'kf-btn kf-btn-sm kf-btn-gold',
      () => {
        if (this.cb.onGoldenUpgrade(this.workbenchSlot)) {
          this.playConfirm();
        } else {
          this.playError();
        }
      },
    );
    goldBtn.disabled = inst.golden || p.gold < goldenCost;
    goldBtn.style.marginLeft = 'auto';
    goldBtn.dataset.testid = 'workbench-golden-btn';
    tabsRow.appendChild(goldBtn);

    // Split Grid
    const grid = document.createElement('div');
    grid.className = 'kf-workbench-grid';

    // Left column: Weapon Showcase + Mod Sockets + Live Telemetry
    const leftCol = document.createElement('div');
    leftCol.className = 'kf-wb-left-col';

    const wepThumb = getWeaponThumbUrl(
      def.ammoType,
      def.class,
      def.uniqueId,
      inst.golden,
      126,
      68,
      def.spriteKey,
      def.spriteId,
      def.name,
    );
    const showcase = document.createElement('div');
    showcase.className = `kf-wb-showcase${inst.golden ? ' golden' : ''}`;
    showcase.innerHTML = `
      <div class="kf-wb-weapon-stage">
        ${wepThumb ? `<img class="kf-pixel-img" src="${wepThumb}" width="126" height="68" alt="${def.name}">` : svgIcon('weapondex', 28)}
      </div>
      <div class="kf-wb-showcase-info">
        <div class="kf-wb-showcase-name-row">
          <strong class="kf-wb-showcase-name" style="color:${inst.golden ? 'var(--kf-amber)' : '#fff'};">
            ${inst.golden ? '★ ' : ''}${def.name}
          </strong>
        </div>
        <div class="kf-wb-showcase-pills">
          <span class="kf-pill kf-pill-cyan">TIER ${def.weaponTier}</span>
          <span class="kf-pill">${getWeaponAmmoLabel(def)}</span>
          ${weaponReflectsProjectiles(def) ? '<span class="kf-pill kf-pill-reflect">REFLECTS SHOTS</span>' : ''}
          <span class="kf-pill ${inst.golden ? 'kf-pill-gold' : ''}">${inst.golden ? 'GOLDEN +35% DMG' : 'STANDARD FRAME'}</span>
        </div>
      </div>
    `;

    // Live Stat Delta Comparison Table (mutated in place on hover/focus — zero DOM churn!)
    const statCard = document.createElement('div');
    statCard.className = 'kf-card kf-wb-telemetry-card';
    const statHeader = document.createElement('strong');
    statHeader.className = 'kf-wb-telemetry-head';
    statHeader.dataset.testid = 'workbench-preview-label';
    const table = document.createElement('table');
    table.className = 'kf-stat-table';
    table.dataset.testid = 'workbench-stat-table';
    statCard.append(statHeader, table);

    const attachedBtnByIdx = new Map<number, HTMLButtonElement>();
    const backpackBtnById = new Map<string, HTMLButtonElement>();

    const updateWorkbenchPreview = (): void => {
      let nextStats: EffectiveWeaponStats | null = null;
      let labelText = 'EFFECTIVE WEAPON TELEMETRY';
      let labelColor = 'var(--kf-cyan)';

      if (
        this.previewDetachIdx !== null &&
        this.previewDetachIdx >= 0 &&
        this.previewDetachIdx < inst.mods.length
      ) {
        const removingId = inst.mods[this.previewDetachIdx];
        const remaining = inst.mods.filter((_, idx) => idx !== this.previewDetachIdx);
        nextStats = computeEffectiveWeaponStats(
          def,
          remaining,
          inst.golden,
          state.skillRanks,
          p.outcastId,
          inst.overclockLevel ?? 0,
          p.weaponTemperBonus ?? 0,
        );
        labelText = `PREVIEWING − ${getModDef(removingId).name}`;
        labelColor = '#ff8599';
      } else if (
        this.previewModId !== null &&
        p.backpackMods.includes(this.previewModId) &&
        inst.mods.length < modLimit
      ) {
        nextStats = computeEffectiveWeaponStats(
          def,
          [...inst.mods, this.previewModId],
          inst.golden,
          state.skillRanks,
          p.outcastId,
          inst.overclockLevel ?? 0,
          p.weaponTemperBonus ?? 0,
        );
        labelText = `PREVIEWING + ${getModDef(this.previewModId).name}`;
        labelColor = 'var(--kf-amber)';
      }

      statHeader.textContent = labelText;
      statHeader.style.color = labelColor;
      table.innerHTML = this.renderStatDeltaRows(curStats, nextStats);

      for (const [idx, el] of attachedBtnByIdx.entries()) {
        el.classList.toggle('previewing', this.previewDetachIdx === idx);
      }
      for (const [id, el] of backpackBtnById.entries()) {
        el.classList.toggle('previewing', this.previewDetachIdx === null && this.previewModId === id);
      }
    };

    // Visual 1-Click Attached Mod Sockets Card (click anywhere on socket to detach)
    const socketsCard = document.createElement('div');
    socketsCard.className = 'kf-card kf-wb-sockets-card';
    socketsCard.innerHTML = `
      <div class="kf-wb-sockets-head">
        <strong style="font-family:var(--kf-font-display);font-size:12.5px;letter-spacing:0.1em;color:var(--kf-cyan);">ATTACHED MOD SOCKETS</strong>
        <span style="font-size:11px;color:var(--kf-text-dim);margin-left:auto;">Click socket to detach</span>
        <span class="kf-pill kf-wb-sockets-count">${inst.mods.length} / ${modLimit}</span>
      </div>
    `;

    const socketsGrid = document.createElement('div');
    socketsGrid.className = 'kf-mod-sockets';
    socketsGrid.dataset.testid = 'workbench-sockets-grid';

    for (let i = 0; i < modLimit; i++) {
      const modId = inst.mods[i];
      if (modId) {
        const mDef = getModDef(modId);
        const catVis = getModCategoryVisual(mDef.category);
        const sock = document.createElement('button');
        sock.type = 'button';
        sock.className = 'kf-mod-socket kf-mod-socket-btn attached';
        sock.style.borderLeft = `3px solid ${catVis.color}`;
        sock.style.setProperty('--mod-accent', catVis.color);
        sock.dataset.testid = `workbench-socket-${i}`;
        sock.dataset.socketIndex = String(i);
        sock.dataset.modId = modId;
        sock.setAttribute('aria-label', `Detach ${mDef.name}`);
        sock.innerHTML = `
          ${renderModCategoryEmblem(mDef.category, 17, mDef.tier)}
          <div style="min-width:0;flex:1;text-align:left;">
            <strong style="display:block;font-family:var(--kf-font-display);font-size:12.5px;color:${catVis.color};white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${mDef.name}</strong>
            <div style="font-size:11px;color:var(--kf-text-dim);line-height:1.25;">${mDef.description}</div>
          </div>
          <span class="kf-mod-action-tag detach">× DETACH</span>
        `;
        const showDetachPreview = () => {
          this.previewDetachIdx = i;
          this.previewModId = null;
          updateWorkbenchPreview();
        };
        sock.addEventListener('mouseenter', showDetachPreview);
        sock.addEventListener('focus', showDetachPreview);
        sock.addEventListener('kf-gp-focus', showDetachPreview);
        sock.addEventListener('click', () => {
          this.cb.onPlayUiClick();
          this.previewDetachIdx = null;
          this.previewModId = null;
          if (this.cb.onDetachMod(i, this.workbenchSlot)) {
            this.lastSig = '';
          }
        });
        attachedBtnByIdx.set(i, sock);
        socketsGrid.appendChild(sock);
      } else {
        const emptySock = document.createElement('div');
        emptySock.className = 'kf-mod-socket empty';
        emptySock.dataset.socketIndex = String(i);
        emptySock.textContent = `+ EMPTY SOCKET ${i + 1}`;
        socketsGrid.appendChild(emptySock);
      }
    }
    socketsGrid.addEventListener('mouseleave', () => {
      if (this.previewDetachIdx !== null) {
        this.previewDetachIdx = null;
        updateWorkbenchPreview();
      }
    });
    socketsCard.appendChild(socketsGrid);

    leftCol.append(showcase, socketsCard, statCard);

    // Right column: 1-Click Backpack Mods
    const rightCol = document.createElement('div');
    rightCol.className = 'kf-card kf-wb-backpack-card';
    rightCol.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:6px;">
        <strong style="font-family:var(--kf-font-display);font-size:13px;color:var(--kf-rune);letter-spacing:0.1em;display:inline-flex;align-items:center;gap:6px;">${svgIcon('rune', 14)} BACKPACK MODS (${p.backpackMods.length})</strong>
        <span style="font-size:11.5px;color:var(--kf-text-dim);">Click to attach · Hover to preview</span>
      </div>
    `;

    const bpList = document.createElement('div');
    bpList.className = 'kf-wb-backpack-list kf-scroll';

    if (p.backpackMods.length === 0) {
      const empty = document.createElement('div');
      empty.style.fontSize = '12.5px';
      empty.style.color = 'var(--kf-text-muted)';
      empty.style.padding = '20px 10px';
      empty.style.textAlign = 'center';
      empty.textContent = 'Backpack empty. Open Mod Chests, visit Shops, or slay Bosses to collect mods & runes.';
      bpList.appendChild(empty);
    } else {
      const seen = new Map<string, number>();
      for (const id of p.backpackMods) {
        seen.set(id, (seen.get(id) ?? 0) + 1);
      }
      const isFull = inst.mods.length >= modLimit;
      for (const [modId, count] of seen.entries()) {
        const mDef = getModDef(modId);
        const catVis = getModCategoryVisual(mDef.category);
        const item = document.createElement('button');
        item.type = 'button';
        item.className = `kf-mod-socket kf-mod-socket-btn backpack${isFull ? ' full' : ''}`;
        item.style.borderLeft = `3px solid ${catVis.color}`;
        item.style.setProperty('--mod-accent', catVis.color);
        item.disabled = isFull;
        item.dataset.testid = `workbench-attach-${modId}`;
        item.dataset.modId = modId;
        item.setAttribute('aria-label', isFull ? `${mDef.name} (sockets full)` : `Attach ${mDef.name}`);
        const showAttachPreview = () => {
          this.previewDetachIdx = null;
          this.previewModId = modId;
          updateWorkbenchPreview();
        };
        item.addEventListener('mouseenter', showAttachPreview);
        item.addEventListener('focus', showAttachPreview);
        item.addEventListener('kf-gp-focus', showAttachPreview);
        item.addEventListener('click', () => {
          if (this.cb.onAttachMod(modId, this.workbenchSlot)) {
            this.playConfirm();
            this.previewModId = null;
            this.lastSig = '';
          } else {
            this.playError();
          }
        });
        item.innerHTML = `
          ${renderModCategoryEmblem(mDef.category, 19, mDef.tier)}
          <div style="min-width:0;flex:1;text-align:left;">
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
              <strong style="font-family:var(--kf-font-display);font-size:13px;color:${catVis.color};">${mDef.name}</strong>
              ${renderModCategoryBadge(mDef.category, mDef.tier)}
              <span class="kf-pill" style="font-size:10px;padding:1px 6px;">×${count}</span>
            </div>
            <div style="font-size:11.5px;color:var(--kf-text-dim);margin-top:2px;line-height:1.3;">${mDef.description}</div>
          </div>
          <span class="kf-mod-action-tag ${isFull ? 'full' : 'attach'}">${isFull ? 'FULL' : '+ ATTACH'}</span>
        `;
        backpackBtnById.set(modId, item);
        bpList.appendChild(item);
      }
      bpList.addEventListener('mouseleave', () => {
        if (this.previewModId !== null) {
          this.previewModId = null;
          updateWorkbenchPreview();
        }
      });
    }

    updateWorkbenchPreview();
    rightCol.appendChild(bpList);
    grid.append(leftCol, rightCol);
    body.append(tabsRow, grid);
    modal.append(header, body);
    this.backdrop.appendChild(modal);
  }

  private renderStatDeltaRows(
    cur: EffectiveWeaponStats,
    next: EffectiveWeaponStats | null,
  ): string {
    const fmt = (
      label: string,
      a: number,
      b: number | null,
      decimals: number,
      higherIsBetter: boolean,
      suffix = '',
    ): string => {
      const aStr = `${a.toFixed(decimals)}${suffix}`;
      if (b === null || Math.abs(b - a) < 1e-4) {
        return `<tr><td>${label}</td><td>${aStr}</td></tr>`;
      }
      const better = higherIsBetter ? b > a : b < a;
      const cls = better ? 'kf-delta-pos' : 'kf-delta-neg';
      const arrow = b > a ? '▲' : '▼';
      return `<tr><td>${label}</td><td>${aStr} <span class="${cls}">→ ${b.toFixed(decimals)}${suffix} ${arrow}</span></td></tr>`;
    };

    const curRof = 60 / Math.max(1, cur.cooldown);
    const nextRof = next ? 60 / Math.max(1, next.cooldown) : null;

    const elems = (s: EffectiveWeaponStats): string => {
      const list: string[] = [];
      if (s.burnTier > 0) list.push(`BURN ${s.burnTier}`);
      if (s.freezeTier > 0) list.push(`CRYO ${s.freezeTier}`);
      if (s.acidTier > 0) list.push(`ACID ${s.acidTier}`);
      if (s.explosiveTier > 0) list.push(`BLAST ${s.explosiveTier}`);
      if (s.radioactiveTier > 0) list.push(`RAD ${s.radioactiveTier}`);
      if (s.lightningTier > 0) list.push(`SHOCK ${s.lightningTier}`);
      return list.length > 0 ? list.join(', ') : 'KINETIC';
    };

    return [
      fmt('DAMAGE / SHOT', cur.damage, next?.damage ?? null, 1, true),
      fmt('FIRE RATE', curRof, nextRof, 2, true, ' /s'),
      fmt('PROJECTILES', cur.projectileAmount, next?.projectileAmount ?? null, 0, true),
      fmt('BURST COUNT', cur.burstCount, next?.burstCount ?? null, 0, true),
      fmt('SPREAD', cur.projectileSpread, next?.projectileSpread ?? null, 1, false, '°'),
      fmt('PROJ SPEED', cur.projectileSpeed, next?.projectileSpeed ?? null, 1, true),
      fmt('OVERHEAT / SHOT', cur.overheatPerShot * 100, next ? next.overheatPerShot * 100 : null, 1, false, '%'),
      fmt('BOUNCES / PIERCE', cur.extraBounces + cur.pierce, next ? next.extraBounces + next.pierce : null, 0, true),
      `<tr><td>ELEMENTS</td><td style="color:var(--kf-amber);">${elems(next ?? cur)}</td></tr>`,
    ].join('');
  }

  // ==========================================================================
  // 2. THREE-STALL MID-RUN SHOP (Weapons | Run Upgrades | Loose Mods)
  // ==========================================================================

  private buildShop(
    state: SimState,
    isFreshOpen: boolean,
    controllerStatus?: ControllerStatus,
    prompts?: GamepadGlyphSet,
  ): void {
    const p = state.player;
    const activeWep = p.weapons[p.activeSlot] ?? p.weapons[0];
    const activeDef = activeWep ? getWeaponDef(activeWep.uniqueId) : null;
    const modLimit = getWeaponModLimit(state.skillRanks, activeWep?.bonusSockets ?? 0);
    const hasOpenSocket = Boolean(activeWep && activeWep.mods.length < modLimit);

    if (isFreshOpen) {
      this.shopDialogueMood = 'enter';
      this.shopDialogueSeed = state.seed + state.tick + state.act * 13;
      this.shopDialogueOverride = null;
      this.shopSelectedOfferId =
        state.shopOffers.find((o) => !o.purchased && o.kind === 'weapon')?.id ??
        state.shopOffers.find((o) => !o.purchased)?.id ??
        state.shopOffers[0]?.id ??
        null;
    } else if (
      !this.shopSelectedOfferId ||
      !state.shopOffers.some((o) => o.id === this.shopSelectedOfferId)
    ) {
      this.shopSelectedOfferId =
        state.shopOffers.find((o) => !o.purchased)?.id ?? state.shopOffers[0]?.id ?? null;
    }

    const resolveStall = (o: ShopOffer): 'weapons' | 'upgrades' | 'mods' | 'header' => {
      if (o.kind === 'reroll_stalls' && !o.stall) return 'header';
      if (o.stall) return o.stall;
      if (o.kind === 'weapon') return 'weapons';
      if (o.kind === 'mod') return 'mods';
      return 'upgrades';
    };

    const weaponOffers = state.shopOffers.filter((o) => resolveStall(o) === 'weapons');
    const upgradeOffers = state.shopOffers.filter((o) => resolveStall(o) === 'upgrades');
    const modOffers = state.shopOffers.filter((o) => resolveStall(o) === 'mods');
    const rerollOffer = state.shopOffers.find((o) => o.kind === 'reroll_stalls') ?? null;

    const TIER_COLS = ['#92a6bf', '#c4d2e0', '#3df299', '#38e0ff', '#c278ff', '#ff9c2a', '#ff3d5e'];
    const activeDevice = controllerStatus?.activeDevice ?? 'keyboard';
    const leaveKey =
      activeDevice === 'touch'
        ? ''
        : activeDevice === 'gamepad' && prompts
          ? stripBrackets(prompts.cancel)
          : 'ESC';
    const buyKey =
      activeDevice === 'touch'
        ? 'TAP'
        : activeDevice === 'gamepad' && prompts
          ? stripBrackets(prompts.confirm)
          : 'CLICK / ENTER';

    const modal = document.createElement('div');
    modal.className = `kf-panel kf-panel-gold kf-modal kf-modal-shop${isFreshOpen ? ' kf-entering' : ''}`;
    modal.dataset.testid = 'shop-modal';

    // Header bar
    const header = document.createElement('div');
    header.className = 'kf-modal-header kf-shop-header';
    header.innerHTML = `
      <div class="kf-modal-title-group">
        <div class="kf-modal-icon-badge gold">${svgIcon('shop', 18)}</div>
        <div>
          <div class="kf-modal-title" style="color:var(--kf-amber);">MIDGARD BAZAAR</div>
          <span class="kf-modal-subtitle">ACT ${state.act} OUTPOST · 3-STALL ARMS, BOONS &amp; RUNES</span>
        </div>
      </div>
    `;

    const headerRight = document.createElement('div');
    headerRight.className = 'kf-shop-header-right';

    if (activeWep && activeDef) {
      const equipChip = document.createElement('div');
      equipChip.className = 'kf-shop-equipped-chip';
      const eqThumb = getWeaponThumbUrl(
        activeDef.ammoType,
        activeDef.class,
        activeDef.uniqueId,
        activeWep.golden,
        42,
        22,
        activeDef.spriteKey,
        activeDef.spriteId,
        activeDef.name,
      );
      equipChip.innerHTML = `
        ${eqThumb ? `<img class="kf-pixel-img" src="${eqThumb}" width="38" height="20" alt="">` : ''}
        <div class="kf-shop-equipped-meta">
          <span>VS SLOT ${p.activeSlot + 1}</span>
          <strong>${activeDef.name} (${activeWep.mods.length}/${modLimit})</strong>
        </div>
      `;
      if (p.weapons[1] && this.cb.onSwapWeapon) {
        const swapBtn = this.makeBtn('SWAP', 'kf-btn kf-btn-sm', () => {
          this.cb.onPlayUiClick();
          this.cb.onSwapWeapon?.();
          this.lastSig = '';
        });
        swapBtn.dataset.testid = 'shop-swap-compare-btn';
        swapBtn.style.padding = '3px 7px';
        swapBtn.style.fontSize = '9.5px';
        equipChip.appendChild(swapBtn);
      }
      headerRight.appendChild(equipChip);
    }

    const goldBadge = document.createElement('div');
    goldBadge.className = 'kf-shop-gold-pill';
    goldBadge.dataset.testid = 'shop-gold-balance';
    goldBadge.innerHTML = `${svgIcon('gold', 15)}<span>${p.gold}G</span>`;
    headerRight.appendChild(goldBadge);

    if (rerollOffer) {
      const canReroll = p.gold >= rerollOffer.price;
      const rerollBtn = this.makeHtmlBtn(
        `${svgIcon('loop', 13)}<span>REROLL ${rerollOffer.price}G</span>`,
        canReroll ? 'kf-btn kf-btn-sm kf-btn-gold' : 'kf-btn kf-btn-sm',
        () => {
          if (this.cb.onBuyShopOffer(rerollOffer.id)) {
            this.playConfirm();
            this.shopDialogueMood = 'enter';
            this.shopDialogueSeed += 1;
            this.shopDialogueOverride = 'Fresh cargo off the Bifrost sled—pick your poison!';
            this.lastSig = '';
          } else {
            this.playError();
          }
        },
      );
      rerollBtn.disabled = !canReroll;
      rerollBtn.dataset.testid = 'shop-reroll-btn';
      rerollBtn.title = rerollOffer.description ?? 'Restock all weapons & mods';
      headerRight.appendChild(rerollBtn);
    }

    const leaveBtn = this.makeHtmlBtn(
      `${svgIcon('bifrost', 14)}<span>OVERWORLD</span>${leaveKey ? `<span class="kf-kbd">${leaveKey}</span>` : ''}`,
      'kf-btn kf-btn-sm kf-btn-primary',
      () => {
        this.cb.onPlayUiClick();
        this.cb.onLeaveToOverworld();
      },
    );
    leaveBtn.dataset.testid = 'shop-leave-btn';
    headerRight.appendChild(leaveBtn);
    header.appendChild(headerRight);

    // Body: 3 side-by-side stalls + live stat comparison strip
    const body = document.createElement('div');
    body.className = 'kf-modal-body kf-shop-body';

    const stallsGrid = document.createElement('div');
    stallsGrid.className = 'kf-shop-stalls';

    const inspector = document.createElement('div');
    inspector.className = 'kf-shop-inspector';
    inspector.dataset.testid = 'shop-inspector';

    const dialogueLineEl = document.createElement('div');
    dialogueLineEl.className = 'kf-shop-dialogue-text';
    dialogueLineEl.textContent =
      this.shopDialogueOverride ?? getShopkeeperLine(this.shopDialogueMood, this.shopDialogueSeed);

    const itemBtnById = new Map<string, HTMLButtonElement>();
    let assignedInitialFocus = false;

    const getUpgradeVisual = (
      kind: ShopOffer['kind'],
    ): { icon: IconName; color: string; badge: string; statLine: string } => {
      switch (kind) {
        case 'upgrade_max_hp':
          return {
            icon: 'heart',
            color: '#ff4d6d',
            badge: 'VITALITY',
            statLine: `MAX HP: ${p.maxHp} → ${p.maxHp + 25} ▲`,
          };
        case 'upgrade_dash':
          return {
            icon: 'bolt',
            color: '#38e0ff',
            badge: 'MOBILITY',
            statLine: `DASH CHARGES: ${p.abilityMaxCharges} → ${Math.min(6, p.abilityMaxCharges + 1)} ▲`,
          };
        case 'upgrade_ammo_cap': {
          const curPct = Math.round((1 + (p.shopAmmoCapBonus ?? 0)) * 100);
          const nextPct = curPct + 30;
          return {
            icon: 'ammo',
            color: '#ffd257',
            badge: 'LOGISTICS',
            statLine: `AMMO CAP: ${curPct}% → ${nextPct}% ▲ · FULL REFILL`,
          };
        }
        case 'upgrade_power': {
          const curCrit = Math.round((0.05 + (p.shopCritBonus ?? 0)) * 100);
          return {
            icon: 'spark',
            color: '#ff9c2a',
            badge: 'OVERDRIVE',
            statLine: `CRIT: ${curCrit}% → ${curCrit + 10}% ▲ · POWER 100%`,
          };
        }
        case 'heal':
          return {
            icon: 'heart',
            color: '#3df299',
            badge: 'REPAIR',
            statLine: `HP: ${Math.ceil(p.hp)} → ${p.maxHp} ▲`,
          };
        case 'ammo':
          return {
            icon: 'ammo',
            color: '#ffd257',
            badge: 'RESUPPLY',
            statLine: 'ALL RESERVES → 100% ▲',
          };
        case 'overclock_forge': {
          const curOc = activeWep?.overclockLevel ?? 0;
          const grantSock = curOc === 0 || curOc === 2;
          return {
            icon: 'spark',
            color: '#ffd257',
            badge: 'LOOP FORGE',
            statLine: `OC LV.${curOc} → ${curOc + 1} · +14% DMG${grantSock ? ' · +1 SOCKET' : ''} ▲`,
          };
        }
        case 'cursed_rune_gamble':
          return {
            icon: 'rune',
            color: '#c278ff',
            badge: 'CURSED RUNE',
            statLine: 'RANDOM TIER 3 RUNE · REPEATABLE ▲',
          };
        case 'reroll_stalls':
          return {
            icon: 'loop',
            color: '#38e0ff',
            badge: 'RESTOCK',
            statLine: `REFRESH ALL STALLS · ROLL #${(state.shopRerollCount ?? 0) + 1}`,
          };
        default:
          return {
            icon: 'star',
            color: '#ffd257',
            badge: 'FORGE',
            statLine: 'DAMAGE +35% ▲ · FIRE RATE +15% ▲',
          };
      }
    };

    const renderInspector = (offer: ShopOffer | null): void => {
      for (const [id, btn] of itemBtnById.entries()) {
        btn.classList.toggle('selected', offer !== null && id === offer.id);
      }
      if (!offer) {
        inspector.innerHTML = '<div class="kf-shop-insp-empty">Hover or focus any stall offer to inspect stats.</div>';
        return;
      }
      const canAfford = !offer.purchased && p.gold >= offer.price;
      const isEquippedOffer =
        offer.purchased &&
        ((offer.kind === 'weapon' &&
          offer.weaponUniqueId !== undefined &&
          (p.weapons[0]?.uniqueId === offer.weaponUniqueId ||
            p.weapons[1]?.uniqueId === offer.weaponUniqueId)) ||
          (offer.kind === 'mod' && Boolean(offer.modId && activeWep?.mods.includes(offer.modId))));
      const statusHtml = offer.purchased
        ? isEquippedOffer
          ? '<span class="kf-pill kf-pill-emerald kf-shop-insp-cta" data-testid="shop-inspector-cta">EQUIPPED</span>'
          : `<span class="kf-pill kf-shop-insp-cta" data-testid="shop-inspector-cta">${offer.kind === 'weapon' ? 'SOLD' : 'OWNED'}</span>`
        : canAfford
          ? `<span class="kf-pill kf-pill-gold kf-shop-insp-cta" data-testid="shop-inspector-cta">${buyKey} · ${offer.price}G</span>`
          : `<span class="kf-pill kf-pill-danger kf-shop-insp-cta" data-testid="shop-inspector-cta">NEED ${offer.price - p.gold}G MORE</span>`;

      if (offer.kind === 'weapon' && offer.weaponUniqueId !== undefined) {
        const wDef = getWeaponDef(offer.weaponUniqueId);
        const tierCol = TIER_COLS[wDef.weaponTier] ?? '#eef4fc';
        const reflects = weaponReflectsProjectiles(wDef);
        const thumb = getWeaponThumbUrl(
          wDef.ammoType,
          wDef.class,
          wDef.uniqueId,
          false,
          72,
          36,
          wDef.spriteKey,
          wDef.spriteId,
          wDef.name,
        );
        const rows =
          activeWep && activeDef
            ? computeWeaponComparison(
                wDef,
                [],
                false,
                activeDef,
                activeWep.mods,
                activeWep.golden,
                state.skillRanks,
                p.outcastId,
              ).rows
            : [];
        const pills = rows
          .map((row) => {
            const cls =
              row.sentiment === 'pos'
                ? 'kf-delta-pos'
                : row.sentiment === 'neg'
                  ? 'kf-delta-neg'
                  : 'kf-delta-flat';
            const arrow = row.sentiment === 'neutral' ? '' : row.delta > 0 ? '▲' : '▼';
            return `<div class="kf-shop-delta-chip"><span>${row.label}</span><strong>${row.candidateText}</strong>${row.sentiment !== 'neutral' ? `<em class="${cls}">${row.deltaText} ${arrow}</em>` : '<em class="kf-delta-flat">—</em>'}</div>`;
          })
          .join('');
        inspector.innerHTML = `
          <div class="kf-shop-insp-lead">
            <div class="kf-shop-insp-thumb">${thumb ? `<img class="kf-pixel-img" src="${thumb}" width="60" height="30" alt="">` : svgIcon('sword', 20)}</div>
            <div class="kf-shop-insp-title">
              <div class="kf-shop-insp-name-row">
                <strong style="color:${tierCol};">${wDef.name}</strong>
              </div>
              <div class="kf-shop-insp-meta-row" data-testid="shop-inspector-meta-row">
                <span class="kf-pill">T${wDef.weaponTier} · ${getWeaponAmmoLabel(wDef)}</span>
                ${reflects ? '<span class="kf-pill kf-pill-reflect">REFLECTS SHOTS</span>' : ''}
              </div>
              <div class="kf-shop-insp-sub">Compared live against ${activeDef ? activeDef.name : 'empty slot'}</div>
            </div>
          </div>
          <div class="kf-shop-insp-deltas">${pills}</div>
          <div class="kf-shop-insp-status">${statusHtml}</div>
        `;
        return;
      }

      if (offer.kind === 'mod' && offer.modId) {
        const mDef = getModDef(offer.modId);
        const catVis = getModCategoryVisual(mDef.category);
        const preview =
          activeWep && activeDef
            ? computeModAttachPreview(
                activeDef,
                activeWep.mods,
                activeWep.golden,
                offer.modId,
                state.skillRanks,
                p.outcastId,
              )
            : null;
        const pills = (preview?.rows ?? [])
          .slice(0, 4)
          .map((row) => {
            const cls = row.sentiment === 'pos' ? 'kf-delta-pos' : 'kf-delta-neg';
            const arrow = row.delta > 0 ? '▲' : '▼';
            return `<div class="kf-shop-delta-chip mod"><span>${row.label}</span><strong>${row.currentText} → ${row.candidateText}</strong><em class="${cls}">${arrow}</em></div>`;
          })
          .join('');
        const tags = (preview?.highlights ?? [])
          .slice(0, 2)
          .map((h) => `<span class="kf-gc-tag rune">${h}</span>`)
          .join('');
        const destHint = hasOpenSocket
          ? `Installs into ${activeDef?.name ?? 'weapon'} (${activeWep?.mods.length ?? 0}/${modLimit} sockets)`
          : 'Sockets full — stores cleanly in backpack';
        inspector.innerHTML = `
          <div class="kf-shop-insp-lead">
            <div class="kf-shop-insp-thumb mod">${renderModCategoryEmblem(mDef.category, 22, mDef.tier)}</div>
            <div class="kf-shop-insp-title">
              <div class="kf-shop-insp-name-row">
                <strong style="color:${catVis.color};">${mDef.name}</strong>
              </div>
              <div class="kf-shop-insp-meta-row" data-testid="shop-inspector-meta-row">
                ${renderModCategoryBadge(mDef.category, mDef.tier)}
                ${tags}
              </div>
              <div class="kf-shop-insp-sub">${mDef.description} · ${destHint}</div>
            </div>
          </div>
          <div class="kf-shop-insp-deltas">${pills || '<span class="kf-shop-insp-sub">Passive rune effect applied while equipped.</span>'}</div>
          <div class="kf-shop-insp-status">${statusHtml}</div>
        `;
        return;
      }

      const upg = getUpgradeVisual(offer.kind);
      inspector.innerHTML = `
        <div class="kf-shop-insp-lead">
          <div class="kf-shop-insp-thumb upg" style="color:${upg.color};border-color:${upg.color}88;">${svgIcon(upg.icon, 22)}</div>
          <div class="kf-shop-insp-title">
            <div class="kf-shop-insp-name-row">
              <strong style="color:${upg.color};">${offer.name}</strong>
            </div>
            <div class="kf-shop-insp-meta-row" data-testid="shop-inspector-meta-row">
              <span class="kf-pill">${upg.badge}</span>
            </div>
            <div class="kf-shop-insp-sub">${offer.description ?? 'Permanent reinforcement for the current run.'}</div>
          </div>
        </div>
        <div class="kf-shop-insp-deltas">
          <div class="kf-shop-delta-chip wide"><strong class="kf-delta-pos">${upg.statLine}</strong></div>
        </div>
        <div class="kf-shop-insp-status">${statusHtml}</div>
      `;
    };

    const selectOffer = (offer: ShopOffer, updateLine: boolean): void => {
      const changed = this.shopSelectedOfferId !== offer.id;
      this.shopSelectedOfferId = offer.id;
      renderInspector(offer);
      if (updateLine && changed) {
        const rawStall = resolveStall(offer);
        const mood: ShopDialogueMood = rawStall === 'header' ? 'upgrades' : rawStall;
        this.shopDialogueMood = mood;
        this.shopDialogueSeed += 1;
        this.shopDialogueOverride = null;
        dialogueLineEl.textContent = getShopkeeperLine(mood, this.shopDialogueSeed);
      }
    };

    const bindOfferCard = (btn: HTMLButtonElement, offer: ShopOffer): void => {
      btn.type = 'button';
      btn.dataset.testid = `shop-offer-${offer.id}`;
      if (offer.purchased) {
        btn.disabled = true;
      } else if (!assignedInitialFocus) {
        assignedInitialFocus = true;
        btn.dataset.gpInitial = 'true';
      }
      itemBtnById.set(offer.id, btn);
      btn.addEventListener('mouseenter', () => selectOffer(offer, true));
      btn.addEventListener('focus', () => selectOffer(offer, true));
      btn.addEventListener('kf-gp-focus', () => selectOffer(offer, true));
      btn.addEventListener('click', () => {
        if (offer.purchased) return;
        if (p.gold < offer.price) {
          this.playError();
          this.shopDialogueMood = 'broke';
          this.shopDialogueSeed += 1;
          this.shopDialogueOverride = getShopkeeperLine('broke', this.shopDialogueSeed);
          dialogueLineEl.textContent = this.shopDialogueOverride;
          renderInspector(offer);
          return;
        }
        if (this.cb.onBuyShopOffer(offer.id)) {
          this.playConfirm();
          this.lastBoughtOfferId = offer.id;
          this.lastBoughtAtMs = Date.now();
          this.shopDialogueMood = 'bought';
          this.shopDialogueSeed += 1;
          this.shopDialogueOverride = getShopkeeperLine('bought', this.shopDialogueSeed);
          this.lastSig = '';
        } else {
          this.playError();
        }
      });
    };

    // ---- LEFT STALL: WEAPONS (6 cards in 2x3 grid) ----
    const wepStall = document.createElement('section');
    wepStall.className = 'kf-shop-stall weapons';
    wepStall.dataset.testid = 'shop-stall-weapons';
    wepStall.innerHTML = `
      <div class="kf-shop-stall-head">
        <span>${svgIcon('sword', 13)} WEAPONS</span>
        <em>${weaponOffers.filter((o) => !o.purchased).length}/${weaponOffers.length}</em>
      </div>
    `;
    const wepGrid = document.createElement('div');
    wepGrid.className = 'kf-shop-weapons-grid';
    for (const offer of weaponOffers) {
      const wDef = getWeaponDef(offer.weaponUniqueId ?? 1015);
      const tierCol = TIER_COLS[wDef.weaponTier] ?? '#eef4fc';
      const stars = '★'.repeat(Math.max(1, Math.min(6, wDef.weaponTier)));
      const reflects = weaponReflectsProjectiles(wDef);
      const thumb = getWeaponThumbUrl(
        wDef.ammoType,
        wDef.class,
        wDef.uniqueId,
        false,
        64,
        32,
        wDef.spriteKey,
        wDef.spriteId,
        wDef.name,
      );
      const canAfford = !offer.purchased && p.gold >= offer.price;
      const isEquipped =
        offer.weaponUniqueId !== undefined &&
        (p.weapons[0]?.uniqueId === offer.weaponUniqueId || p.weapons[1]?.uniqueId === offer.weaponUniqueId);
      const justBought = this.lastBoughtOfferId === offer.id && Date.now() - this.lastBoughtAtMs < 950;
      const stampKind = offer.purchased ? (isEquipped ? 'equipped' : 'sold') : '';
      const stampLabel = offer.purchased ? (isEquipped ? 'EQUIPPED' : 'SOLD') : '';
      const btn = document.createElement('button');
      btn.className = `kf-shop-item kf-shop-wep-card${offer.purchased ? ` sold ${stampKind}` : !canAfford ? ' unaffordable' : ' affordable'}${justBought ? ' just-bought' : ''}`;
      btn.style.setProperty('--stall-accent', tierCol);
      btn.innerHTML = `
        <div class="kf-shop-wep-top">
          <span class="kf-shop-stars" style="color:${tierCol};">${stars}</span>
          <span class="kf-shop-ammo-tag">${getWeaponAmmoLabel(wDef, true)}</span>
        </div>
        <div class="kf-shop-wep-art">
          ${thumb ? `<img class="kf-pixel-img" src="${thumb}" width="60" height="30" alt="${wDef.name}">` : svgIcon('weapondex', 20)}
        </div>
        <div class="kf-shop-item-name" title="${wDef.name}">${wDef.name}</div>
        <div class="kf-shop-wep-foot">
          ${reflects ? '<span class="kf-shop-reflect-dot">REFLECTS</span>' : isEquipped && !offer.purchased ? '<span class="kf-shop-owned-dot">OWNED</span>' : `<span class="kf-shop-tier-lbl">T${wDef.weaponTier}</span>`}
          <span class="kf-shop-price${offer.purchased ? ` sold ${stampKind}` : canAfford ? '' : ' short'}">${offer.purchased ? stampLabel : `${offer.price}G`}</span>
        </div>
        ${stampLabel ? `<span class="kf-shop-stamp ${stampKind}" data-testid="shop-stamp-${offer.id}">${stampLabel}</span>` : ''}
      `;
      bindOfferCard(btn, offer);
      wepGrid.appendChild(btn);
    }
    wepStall.appendChild(wepGrid);

    // ---- CENTER STALL: RUN UPGRADES (3 illustrated cards) ----
    const upgStall = document.createElement('section');
    upgStall.className = 'kf-shop-stall upgrades';
    upgStall.dataset.testid = 'shop-stall-upgrades';
    upgStall.innerHTML = `
      <div class="kf-shop-stall-head">
        <span>${svgIcon('spark', 13)} RUN UPGRADES</span>
        <em>${upgradeOffers.filter((o) => !o.purchased).length}/${upgradeOffers.length}</em>
      </div>
    `;
    const upgStack = document.createElement('div');
    upgStack.className = 'kf-shop-stack';
    for (const offer of upgradeOffers) {
      const upg = getUpgradeVisual(offer.kind);
      const canAfford = !offer.purchased && p.gold >= offer.price;
      const justBought = this.lastBoughtOfferId === offer.id && Date.now() - this.lastBoughtAtMs < 950;
      const btn = document.createElement('button');
      btn.className = `kf-shop-item kf-shop-upg-card${offer.purchased ? ' sold owned' : !canAfford ? ' unaffordable' : ' affordable'}${justBought ? ' just-bought' : ''}`;
      btn.style.setProperty('--stall-accent', upg.color);
      btn.innerHTML = `
        <div class="kf-shop-upg-crest" style="color:${upg.color};border-color:${upg.color}66;">${svgIcon(upg.icon, 22)}</div>
        <div class="kf-shop-row-body">
          <div class="kf-shop-row-head">
            <span class="kf-shop-item-name">${offer.name}</span>
            <span class="kf-shop-price${offer.purchased ? ' sold owned' : canAfford ? '' : ' short'}">${offer.purchased ? 'OWNED' : `${offer.price}G`}</span>
          </div>
          <div class="kf-shop-row-desc">${offer.description ?? upg.statLine}</div>
          <div class="kf-shop-upg-stat" style="color:${upg.color};">${upg.statLine}</div>
        </div>
        ${offer.purchased ? `<span class="kf-shop-stamp owned" data-testid="shop-stamp-${offer.id}">OWNED</span>` : ''}
      `;
      bindOfferCard(btn, offer);
      upgStack.appendChild(btn);
    }
    upgStall.appendChild(upgStack);

    // ---- RIGHT STALL: LOOSE MODS (3 cards) ----
    const modStall = document.createElement('section');
    modStall.className = 'kf-shop-stall mods';
    modStall.dataset.testid = 'shop-stall-mods';
    modStall.innerHTML = `
      <div class="kf-shop-stall-head">
        <span>${svgIcon('rune', 13)} LOOSE MODS</span>
        <em>${modOffers.filter((o) => !o.purchased).length}/${modOffers.length}</em>
      </div>
    `;
    const modStack = document.createElement('div');
    modStack.className = 'kf-shop-stack';
    for (const offer of modOffers) {
      const mDef = getModDef(offer.modId ?? 'mod_turbo');
      const catVis = getModCategoryVisual(mDef.category);
      const canAfford = !offer.purchased && p.gold >= offer.price;
      const justBought = this.lastBoughtOfferId === offer.id && Date.now() - this.lastBoughtAtMs < 950;
      const modEquipped = Boolean(offer.purchased && offer.modId && activeWep?.mods.includes(offer.modId));
      const modStampKind = modEquipped ? 'equipped' : 'owned';
      const modStampLabel = modEquipped ? 'EQUIPPED' : 'OWNED';
      const btn = document.createElement('button');
      btn.className = `kf-shop-item kf-shop-mod-card cat-${catVis.category}${offer.purchased ? ` sold ${modStampKind}` : !canAfford ? ' unaffordable' : ' affordable'}${justBought ? ' just-bought' : ''}`;
      btn.style.setProperty('--stall-accent', catVis.color);
      btn.dataset.modCategory = catVis.category;
      btn.innerHTML = `
        ${renderModCategoryEmblem(mDef.category, 21, mDef.tier)}
        <div class="kf-shop-row-body">
          <div class="kf-shop-row-head">
            <span class="kf-shop-item-name" style="color:${catVis.color};">${mDef.name}</span>
            <span class="kf-shop-price${offer.purchased ? ` sold ${modStampKind}` : canAfford ? '' : ' short'}">${offer.purchased ? modStampLabel : `${offer.price}G`}</span>
          </div>
          <div class="kf-shop-row-desc">${mDef.description}</div>
          <div class="kf-shop-mod-meta-row">
            ${renderModCategoryBadge(mDef.category, mDef.tier)}
            <span class="kf-shop-mod-dest">${hasOpenSocket ? 'AUTO-ATTACH' : 'TO BACKPACK'}</span>
          </div>
        </div>
        ${offer.purchased ? `<span class="kf-shop-stamp ${modStampKind}" data-testid="shop-stamp-${offer.id}">${modStampLabel}</span>` : ''}
      `;
      bindOfferCard(btn, offer);
      modStack.appendChild(btn);
    }
    modStall.appendChild(modStack);

    stallsGrid.append(wepStall, upgStall, modStall);

    // Bottom Portrait Dialogue Banner (active-pack shopkeeper raster portrait)
    const dialogue = document.createElement('div');
    dialogue.className = 'kf-shop-dialogue';
    dialogue.dataset.testid = 'shop-dialogue';
    const portraitUrl = getLokiPortraitUrl(56);
    const portraitFrame = document.createElement('div');
    portraitFrame.className = 'kf-shop-portrait';
    portraitFrame.innerHTML = portraitUrl
      ? `<img class="kf-pixel-img" src="${portraitUrl}" width="54" height="54" alt="Loki Quartermaster">`
      : svgIcon('loki', 28);
    const dialogueBody = document.createElement('div');
    dialogueBody.className = 'kf-shop-dialogue-body';
    const speakerRow = document.createElement('div');
    speakerRow.className = 'kf-shop-speaker-row';
    speakerRow.innerHTML = `
      <span class="kf-shop-speaker">LOKI · BAZAAR QUARTERMASTER</span>
      <span class="kf-shop-controls-hint">${buyKey} BUY · ARROWS / TAB NAV · ${leaveKey || 'TAP'} LEAVE</span>
    `;
    dialogueBody.append(speakerRow, dialogueLineEl);
    dialogue.append(portraitFrame, dialogueBody);

    // Keyboard arrow cycling across active stall cards
    modal.addEventListener('keydown', (ev) => {
      if (
        ev.key !== 'ArrowRight' &&
        ev.key !== 'ArrowLeft' &&
        ev.key !== 'ArrowDown' &&
        ev.key !== 'ArrowUp'
      ) {
        return;
      }
      const focusables = Array.from(modal.querySelectorAll<HTMLButtonElement>('.kf-shop-item:not(:disabled)'));
      if (focusables.length === 0) return;
      ev.preventDefault();
      const curIdx = focusables.indexOf(document.activeElement as HTMLButtonElement);
      const step = ev.key === 'ArrowRight' || ev.key === 'ArrowDown' ? 1 : -1;
      const nextIdx = curIdx < 0 ? 0 : (curIdx + step + focusables.length) % focusables.length;
      focusables[nextIdx].focus();
    });

    const initialOffer =
      state.shopOffers.find((o) => o.id === this.shopSelectedOfferId) ?? state.shopOffers[0] ?? null;
    renderInspector(initialOffer);

    body.append(stallsGrid, inspector);
    modal.append(header, body, dialogue);
    this.backdrop.appendChild(modal);
  }

  // ==========================================================================
  // 3. CAMPFIRE HEARTH
  // ==========================================================================

  private buildCampfire(state: SimState, isFreshOpen: boolean): void {
    const p = state.player;
    const activeWep = p.weapons[p.activeSlot];
    const activeDef = activeWep ? getWeaponDef(activeWep.uniqueId) : null;
    const salvageSlot: 0 | 1 = p.weapons[1] !== null ? 1 : 0;
    const salvageWep = p.weapons[salvageSlot];
    const salvageDef = salvageWep ? getWeaponDef(salvageWep.uniqueId) : null;
    const salvageGold = 140 + state.act * 45;
    const temperHpCost = Math.max(12, Math.round(p.maxHp * 0.15));

    const modal = document.createElement('div');
    modal.className = `kf-panel kf-panel-gold kf-modal kf-modal-md${isFreshOpen ? ' kf-entering' : ''}`;
    modal.dataset.testid = 'campfire-modal';

    const header = document.createElement('div');
    header.className = 'kf-modal-header';
    header.innerHTML = `
      <div class="kf-modal-title-group">
        <div class="kf-modal-icon-badge gold">${svgIcon('flame', 18)}</div>
        <div>
          <div class="kf-modal-title" style="color:var(--kf-amber);">MIDGARD CAMPFIRE HEARTH</div>
          <span class="kf-modal-subtitle">CHOOSE A HEARTH BOON, BLOOD SACRIFICE, OR VISIT BAZAAR (${p.gold}G)</span>
        </div>
      </div>
    `;
    const headerActions = document.createElement('div');
    headerActions.style.display = 'flex';
    headerActions.style.alignItems = 'center';
    headerActions.style.gap = '8px';

    if (this.cb.onOpenBazaarFromCampfire) {
      const bazaarBtn = this.makeHtmlBtn(
        `${svgIcon('shop', 13)}<span>BAZAAR</span>`,
        'kf-btn kf-btn-sm kf-btn-gold',
        () => {
          this.playConfirm();
          this.cb.onOpenBazaarFromCampfire?.();
        },
      );
      bazaarBtn.dataset.testid = 'campfire-bazaar-btn';
      headerActions.appendChild(bazaarBtn);
    }

    const skipBtn = this.makeHtmlBtn(
      `<span>LEAVE</span>${svgIcon('chevronRight', 13)}`,
      'kf-btn kf-btn-sm',
      () => {
        this.cb.onPlayUiClick();
        this.cb.onLeaveToOverworld();
      },
    );
    skipBtn.dataset.testid = 'campfire-leave-btn';
    headerActions.appendChild(skipBtn);
    header.appendChild(headerActions);

    const body = document.createElement('div');
    body.className = 'kf-modal-body';

    const choices: Array<{
      action: 'heal' | 'ammo' | 'upgrade' | 'skill' | 'temper' | 'dismantle';
      icon: IconName;
      badgeCls: string;
      title: string;
      desc: string;
      cta: string;
      btnClass: string;
    }> = [
      {
        action: 'heal',
        icon: 'heart',
        badgeCls: 'emerald',
        title: 'REST & FULL HEAL',
        desc: `Restore full HP (${Math.ceil(p.hp)}/${p.maxHp}) and recharge energy shields.`,
        cta: 'REST',
        btnClass: 'kf-btn kf-btn-sm kf-btn-emerald',
      },
      {
        action: 'ammo',
        icon: 'ammo',
        badgeCls: 'gold',
        title: 'AMMO RESUPPLY',
        desc: 'Refill all 5 finite ammo reserves (Bullets, Shells, Bolts, Explosives, Energy) to 100%.',
        cta: 'REFILL',
        btnClass: 'kf-btn kf-btn-sm kf-btn-gold',
      },
      {
        action: 'upgrade',
        icon: 'star',
        badgeCls: '',
        title: activeWep?.golden ? 'FORGE MOD CRATE' : 'GOLDEN FORGE',
        desc: activeWep?.golden
          ? 'Forge a high-tier weapon mod or Norse rune straight into your backpack.'
          : `Upgrade ${activeDef?.name ?? 'weapon'} to GOLDEN (+35% DMG, +15% ROF).`,
        cta: 'FORGE',
        btnClass: 'kf-btn kf-btn-sm kf-btn-primary',
      },
      {
        action: 'skill',
        icon: 'tree',
        badgeCls: 'rune',
        title: 'MEDITATE (+1 SP)',
        desc: 'Gain +1 Yggdrasil Skill Point immediately for permanent Outcast branch power.',
        cta: 'MEDITATE',
        btnClass: 'kf-btn kf-btn-sm kf-btn-gold',
      },
      {
        action: 'temper',
        icon: 'flame',
        badgeCls: 'crimson',
        title: 'BLOOD TEMPER',
        desc: `Sacrifice ${temperHpCost} Max HP for permanent +18% weapon damage this run.`,
        cta: `-${temperHpCost} MAX HP`,
        btnClass: 'kf-btn kf-btn-sm kf-btn-danger',
      },
      {
        action: 'dismantle',
        icon: 'workbench',
        badgeCls: 'gold',
        title: 'DISMANTLE GEAR',
        desc: `Salvage ${salvageDef?.name ?? 'spare weapon'} for +${salvageGold}G and a bonus Mod (mods kept).`,
        cta: `+${salvageGold}G`,
        btnClass: 'kf-btn kf-btn-sm kf-btn-gold',
      },
    ];

    const grid = document.createElement('div');
    grid.className = 'kf-campfire-grid';

    for (const c of choices) {
      const card = document.createElement('div');
      card.className = 'kf-card kf-campfire-card';
      card.innerHTML = `
        <div style="display:flex;align-items:center;gap:8px;">
          <div class="kf-modal-icon-badge ${c.badgeCls}" style="width:28px;height:28px;">${svgIcon(c.icon, 15)}</div>
          <strong style="font-family:var(--kf-font-display);font-size:12px;letter-spacing:0.06em;color:#fff;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${c.title}</strong>
        </div>
        <div style="font-size:11px;color:var(--kf-text-dim);flex:1;line-height:1.32;">${c.desc}</div>
      `;
      const btn = this.makeBtn(c.cta, c.btnClass, () => {
        if (this.cb.onUseCampfire(c.action)) {
          this.playConfirm();
        } else {
          this.playError();
        }
      });
      btn.dataset.testid = `campfire-action-${c.action}`;
      card.appendChild(btn);
      grid.appendChild(card);
    }

    body.appendChild(grid);
    modal.append(header, body);
    this.backdrop.appendChild(modal);
  }

  // ==========================================================================
  // 3B. NORSE RISK-REWARD SHRINE ALTAR (ACTS 1–3)
  // ==========================================================================

  private buildShrine(state: SimState, isFreshOpen: boolean): void {
    const p = state.player;
    const ss = state.shrineState;
    if (!ss) return;
    const node = getOverworldNode(state.currentNodeId);

    const modal = document.createElement('div');
    modal.className = `kf-panel kf-panel-gold kf-modal kf-modal-md${isFreshOpen ? ' kf-entering' : ''}`;
    modal.dataset.testid = 'shrine-modal';

    const header = document.createElement('div');
    header.className = 'kf-modal-header';
    header.innerHTML = `
      <div class="kf-modal-title-group">
        <div class="kf-modal-icon-badge gold">${svgIcon('rune', 18)}</div>
        <div>
          <div class="kf-modal-title" style="color:var(--kf-amber);">${node.displayName} · NORSE ALTAR</div>
          <span class="kf-modal-subtitle">CHOOSE ONE OFFERING · HP ${Math.ceil(p.hp)}/${p.maxHp} · GOLD ${p.gold}G</span>
        </div>
      </div>
    `;
    const closeBtn = this.makeHtmlBtn(
      `${svgIcon('close', 13)}<span>STEP BACK</span><span class="kf-kbd">ESC</span>`,
      'kf-btn kf-btn-sm',
      () => {
        this.cb.onPlayUiClick();
        this.cb.onCloseShrineModal?.();
      },
    );
    closeBtn.dataset.testid = 'shrine-close-btn';
    header.appendChild(closeBtn);

    const body = document.createElement('div');
    body.className = 'kf-modal-body';

    const canAffordGamble = p.gold >= ss.gambleCost;
    const canAffordBlood = p.maxHp > 45;
    const bloodTier = Math.min(6, Math.max(2, node.act + 1 + state.loopCount));
    const choices: Array<{
      id: ShrineChoiceId;
      icon: IconName;
      badgeCls: string;
      tag: string;
      tagCls: string;
      title: string;
      costLine: string;
      desc: string;
      cta: string;
      btnClass: string;
      disabled?: boolean;
    }> = [
      {
        id: 'blood_altar',
        icon: 'skull',
        badgeCls: 'crimson',
        tag: 'HIGH RISK',
        tagCls: 'kf-pill-crimson',
        title: 'BLOOD ALTAR',
        costLine: canAffordBlood ? `COST: −${ss.bloodCostHp} MAX HP` : 'REQUIRES > 45 MAX HP',
        desc: `Offer 20% of your Max HP to forge a Tier ${bloodTier}+ weapon fitted with 2 attached Mods right at the altar.`,
        cta: canAffordBlood ? `SACRIFICE ${ss.bloodCostHp} MAX HP` : 'INSUFFICIENT VITALITY',
        btnClass: 'kf-btn kf-btn-sm kf-btn-danger',
        disabled: !canAffordBlood,
      },
      {
        id: 'loki_gamble',
        icon: 'rune',
        badgeCls: 'rune',
        tag: '65% / 35% WAGER',
        tagCls: 'kf-pill-gold',
        title: "LOKI'S GAMBLE",
        costLine: `WAGER: ${ss.gambleCost}G`,
        desc: '65% chance to win a rare Tier 3 Transformer Rune into your backpack. 35% chance to take a 15 HP curse + 50% gold refund & consolation mod.',
        cta: canAffordGamble ? `WAGER ${ss.gambleCost}G` : `NEED ${ss.gambleCost}G`,
        btnClass: 'kf-btn kf-btn-sm kf-btn-gold',
        disabled: !canAffordGamble,
      },
      {
        id: 'forge_blessing',
        icon: 'heart',
        badgeCls: 'emerald',
        title: 'FORGE BLESSING',
        tag: 'SAFE BOON',
        tagCls: 'kf-pill-emerald',
        costLine: 'COST: FREE',
        desc: 'Restore +50% HP, fully recharge energy shields, replenish 50% of all ammo reserves, and unlock the exit safely.',
        cta: 'ACCEPT BLESSING',
        btnClass: 'kf-btn kf-btn-sm kf-btn-emerald',
      },
    ];

    const grid = document.createElement('div');
    grid.className = 'kf-shrine-grid';

    for (const c of choices) {
      const card = document.createElement('div');
      card.className = 'kf-card kf-shrine-card';
      card.innerHTML = `
        <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
          <div style="display:flex;align-items:center;gap:8px;min-width:0;">
            <div class="kf-modal-icon-badge ${c.badgeCls}" style="width:30px;height:30px;">${svgIcon(c.icon, 16)}</div>
            <strong style="font-family:var(--kf-font-display);font-size:13px;letter-spacing:0.06em;color:#fff;">${c.title}</strong>
          </div>
          <span class="kf-pill ${c.tagCls}" style="font-size:9px;padding:1px 6px;">${c.tag}</span>
        </div>
        <div style="font-family:var(--kf-font);font-size:11px;font-weight:800;color:var(--kf-amber);letter-spacing:0.06em;">${c.costLine}</div>
        <div style="font-size:11.5px;color:var(--kf-text-dim);flex:1;line-height:1.42;">${c.desc}</div>
      `;
      const btn = this.makeBtn(c.cta, c.btnClass, () => {
        if (this.cb.onUseShrineChoice?.(c.id)) {
          this.playConfirm();
        } else {
          this.playError();
        }
      });
      btn.disabled = Boolean(c.disabled || ss.resolved);
      btn.dataset.testid = `shrine-choice-${c.id}`;
      card.appendChild(btn);
      grid.appendChild(card);
    }

    body.appendChild(grid);
    modal.append(header, body);
    this.backdrop.appendChild(modal);
  }

  // ==========================================================================
  // 4. PAUSE MENU (ESC) WITH LIVE RUN DOSSIER
  // ==========================================================================

  private buildPause(
    state: SimState,
    isFreshOpen: boolean,
    controllerStatus?: ControllerStatus,
    prompts?: GamepadGlyphSet,
  ): void {
    const p = state.player;
    const outcast = getOutcastDef(p.outcastId);
    const node = getOverworldNode(state.currentNodeId);
    const portraitUrl = getOutcastPortraitUrl(p.outcastId, p.skinId, 42);

    const modal = document.createElement('div');
    modal.className = `kf-panel kf-panel-cyan kf-modal kf-modal-sm${isFreshOpen ? ' kf-entering' : ''}`;
    modal.dataset.testid = 'pause-modal';

    const activeDevice = controllerStatus?.activeDevice ?? 'keyboard';
    const resumeKey =
      activeDevice === 'touch'
        ? ''
        : activeDevice === 'gamepad' && prompts
          ? stripBrackets(prompts.pause)
          : 'ESC';

    const header = document.createElement('div');
    header.className = 'kf-modal-header';
    header.innerHTML = `
      <div class="kf-modal-title-group">
        <div class="kf-modal-icon-badge">${svgIcon('pause', 17)}</div>
        <div>
          <div class="kf-modal-title">PAUSED</div>
          <span class="kf-modal-subtitle">ACT ${state.act} · ${node.displayName} · LOOP ${state.loopCount}</span>
        </div>
      </div>
    `;

    const body = document.createElement('div');
    body.className = 'kf-modal-body';
    body.style.display = 'flex';
    body.style.flexDirection = 'column';
    body.style.gap = '9px';

    // Run Dossier Strip
    const dossier = document.createElement('div');
    dossier.className = 'kf-pause-dossier';
    dossier.innerHTML = `
      <div class="kf-hub-portrait" style="border-color:${outcast.accentColor};">
        ${portraitUrl ? `<img class="kf-pixel-img" src="${portraitUrl}" width="36" height="36" alt="${outcast.name}">` : svgIcon('clone', 18)}
      </div>
      <div style="flex:1;min-width:0;">
        <div style="display:flex;justify-content:space-between;align-items:center;">
          <strong style="font-family:var(--kf-font-display);font-size:13.5px;letter-spacing:0.08em;color:#fff;">${outcast.name} · LVL ${p.level}</strong>
          <span style="font-family:var(--kf-font);font-size:11px;color:var(--kf-text-dim);">${formatRunTime(state.runStats.elapsedTicks)}</span>
        </div>
        <div style="display:flex;gap:10px;font-family:var(--kf-font);font-size:11px;margin-top:3px;">
          <span style="color:var(--kf-emerald);">HP ${Math.ceil(p.hp)}/${p.maxHp}</span>
          <span style="color:var(--kf-amber);">${p.gold}G</span>
          <span style="color:var(--kf-cyan);">${p.kills} KILLS</span>
        </div>
      </div>
    `;

    const resumeBtn = this.makeHtmlBtn(
      `${svgIcon('play', 14)}<span>RESUME</span>${resumeKey ? `<span class="kf-kbd kf-kbd-cyan">${resumeKey}</span>` : ''}`,
      'kf-btn kf-btn-primary',
      () => {
        this.playConfirm();
        this.cb.onResumeGame();
      },
    );
    resumeBtn.dataset.testid = 'pause-resume-btn';
    resumeBtn.dataset.gpInitial = 'true';

    const optBtn = this.makeHtmlBtn(
      `${svgIcon('options', 14)}<span>OPTIONS</span>`,
      'kf-btn',
      () => {
        this.cb.onPlayUiClick();
        this.cb.onOpenOptions();
      },
    );
    optBtn.dataset.testid = 'pause-options-btn';

    const kbBtn = this.makeHtmlBtn(
      `${svgIcon('keybinds', 14)}<span>KEYBINDS &amp; CONTROLS</span>`,
      'kf-btn',
      () => {
        this.cb.onPlayUiClick();
        this.cb.onOpenKeybinds();
      },
    );
    kbBtn.dataset.testid = 'pause-keybinds-btn';

    const hubLabel = node.nodeType === 'training' ? 'RETURN TO HUB' : 'RETURN TO OUTPOST HUB';
    const hubBtn = this.makeHtmlBtn(
      `${svgIcon('hub', 14)}<span>${hubLabel}</span>`,
      'kf-btn kf-btn-gold',
      () => {
        this.cb.onPlayUiClick();
        this.cb.onReturnToHub();
      },
    );
    hubBtn.dataset.testid = 'pause-hub-btn';

    const titleBtn = this.makeHtmlBtn(
      `${svgIcon('close', 14)}<span>TITLE SCREEN</span>`,
      'kf-btn kf-btn-danger',
      () => {
        this.cb.onPlayUiClick();
        this.cb.onReturnToTitle();
      },
    );
    titleBtn.dataset.testid = 'pause-title-btn';

    body.append(dossier, resumeBtn, optBtn, kbBtn, hubBtn, titleBtn);
    modal.append(header, body);
    this.backdrop.appendChild(modal);
  }

  // ==========================================================================
  // 5. OPTIONS MODAL (BALANCED 2-COLUMN CARDS · ZERO CLIPPING · CUSTOM CONTROLS)
  // ==========================================================================

  private buildOptions(
    save: SaveData,
    packMode: AssetPackMode,
    customPackAvailable: boolean,
    isFreshOpen: boolean,
    controllerStatus?: ControllerStatus,
    prompts?: GamepadGlyphSet,
  ): void {
    const rs = save.renderSettings;
    const as = save.audioSettings;
    const cs = save.controllerSettings ?? DEFAULT_CONTROLLER_SETTINGS;
    const activeDevice = controllerStatus?.activeDevice ?? 'keyboard';
    const doneKey =
      activeDevice === 'touch'
        ? ''
        : activeDevice === 'gamepad' && prompts
          ? stripBrackets(prompts.cancel)
          : 'ESC';

    const modal = document.createElement('div');
    modal.className = `kf-panel kf-panel-cyan kf-modal kf-modal-options${isFreshOpen ? ' kf-entering' : ''}`;
    modal.dataset.testid = 'options-modal';

    const header = document.createElement('div');
    header.className = 'kf-modal-header';
    header.innerHTML = `
      <div class="kf-modal-title-group">
        <div class="kf-modal-icon-badge">${svgIcon('options', 18)}</div>
        <div>
          <div class="kf-modal-title">${UI_LABELS.optionsTitle}</div>
          <span class="kf-modal-subtitle">CHANGES ARE SAVED AUTOMATICALLY</span>
        </div>
      </div>
    `;
    const closeBtn = this.makeHtmlBtn(
      `${svgIcon('check', 13)}<span>DONE</span>${doneKey ? `<span class="kf-kbd kf-kbd-cyan">${doneKey}</span>` : ''}`,
      'kf-btn kf-btn-sm kf-btn-primary',
      () => {
        this.cb.onPlayUiClick();
        this.cb.onCloseOverlay();
      },
    );
    closeBtn.dataset.testid = 'options-close-btn';
    header.appendChild(closeBtn);

    const body = document.createElement('div');
    body.className = 'kf-modal-body kf-scroll kf-options-body';

    const cols = document.createElement('div');
    cols.className = 'kf-grid-2 kf-options-cols';

    // ---- LEFT COLUMN: DISPLAY & VISUALS + ART PACK ----
    const leftCol = document.createElement('div');
    leftCol.className = 'kf-options-col';

    const displayCard = this.makeSectionCard('display', 'DISPLAY & VISUALS');

    // Target FPS Segmented Control
    const fpsRow = this.makeOptionRow('TARGET FPS', '60 Hz sim · high-FPS pacing');
    const fpsSeg = document.createElement('div');
    fpsSeg.className = 'kf-seg-group';
    for (const fps of [30, 60, 90, 120] as TargetFps[]) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `kf-seg-btn${rs.targetFps === fps ? ' active' : ''}`;
      b.textContent = `${fps}`;
      b.dataset.testid = `opt-fps-${fps}`;
      b.addEventListener('click', () => {
        this.cb.onPlayUiClick();
        this.cb.onUpdateRenderSettings({ targetFps: fps });
      });
      fpsSeg.appendChild(b);
    }
    fpsRow.appendChild(fpsSeg);

    // Classic 60 FPS Native Pixel-Snap
    const snapRow = this.makeOptionRow('PIXEL-SNAP 60', 'Exact integer 640×360 texel lock');
    snapRow.appendChild(
      this.makeToggleBtn(
        rs.pixelSnap60,
        rs.pixelSnap60 ? 'LOCKED' : 'SMOOTH',
        'gold',
        () => this.cb.onUpdateRenderSettings({ pixelSnap60: !rs.pixelSnap60 }),
        'opt-pixelsnap-toggle',
      ),
    );

    // Screenshake Slider
    const shakeRow = this.makeSliderRow(
      'SCREENSHAKE',
      rs.screenshakeScale,
      0,
      2,
      0.1,
      (v) => `${Math.round(v * 100)}%`,
      (v) => this.cb.onUpdateRenderSettings({ screenshakeScale: v }),
      'opt-screenshake',
      'screenshakeScale',
    );

    // Lighting Toggle
    const lightRow = this.makeOptionRow('2D DYNAMIC LIGHTING', 'Muzzle blooms & point lights');
    lightRow.appendChild(
      this.makeToggleBtn(
        rs.lightingEnabled,
        rs.lightingEnabled ? 'ON' : 'OFF',
        '',
        () => this.cb.onUpdateRenderSettings({ lightingEnabled: !rs.lightingEnabled }),
        'opt-lighting-toggle',
      ),
    );

    // Blood Toggle
    const bloodRow = this.makeOptionRow('BLOOD & GORE', 'Persistent decals & overkill gibs');
    bloodRow.appendChild(
      this.makeToggleBtn(
        rs.bloodEnabled,
        rs.bloodEnabled ? 'ON' : 'OFF',
        '',
        () => this.cb.onUpdateRenderSettings({ bloodEnabled: !rs.bloodEnabled }),
        'opt-blood-toggle',
      ),
    );

    displayCard.append(fpsRow, snapRow, shakeRow, lightRow, bloodRow);

    // Art Pack Card (full parity with Title Screen: switch, browse folder, clear cache, status)
    const packCard = this.makeSectionCard('pack', 'ART & AUDIO PACK');
    const packRow = this.makeOptionRow(
      'ACTIVE ASSET PACK',
      packMode === 'custom' && customPackAvailable
        ? 'Custom Pack active · live zero-restart switch'
        : customPackAvailable
          ? 'Custom Pack mounted · live switch ready'
          : 'Built-In art active · no Custom Pack loaded',
    );
    const packSeg = document.createElement('div');
    packSeg.className = 'kf-seg-group';
    const biBtn = document.createElement('button');
    biBtn.type = 'button';
    biBtn.className = `kf-seg-btn${packMode === 'builtin' ? ' active' : ''}`;
    biBtn.textContent = 'BUILT-IN';
    biBtn.disabled = this.packBusy;
    biBtn.dataset.testid = 'opt-pack-builtin-btn';
    biBtn.addEventListener('click', () => {
      this.cb.onPlayUiClick();
      void this.handleSwitchPack('builtin');
    });
    const cuBtn = document.createElement('button');
    cuBtn.type = 'button';
    cuBtn.className = `kf-seg-btn${packMode === 'custom' ? ' active gold' : ''}`;
    cuBtn.textContent = 'CUSTOM';
    cuBtn.disabled = !customPackAvailable || this.packBusy;
    cuBtn.title = customPackAvailable
      ? UI_LABELS.packCustomLabel
      : 'Load an extracted Custom Pack folder first';
    cuBtn.dataset.testid = 'opt-pack-custom-btn';
    cuBtn.addEventListener('click', () => {
      this.cb.onPlayUiClick();
      void this.handleSwitchPack('custom');
    });
    packSeg.append(biBtn, cuBtn);
    packRow.appendChild(packSeg);

    const packActionsRow = document.createElement('div');
    packActionsRow.className = 'kf-option-row';
    packActionsRow.style.padding = '7px 10px';
    packActionsRow.style.gap = '8px';

    const statusEl = document.createElement('div');
    statusEl.className = 'kf-option-desc';
    statusEl.style.fontSize = '10.5px';
    statusEl.style.minWidth = '0';
    statusEl.style.flex = '1';
    if (this.packMessageIsError) {
      statusEl.style.color = 'var(--kf-crimson, #ff5d7a)';
    }
    statusEl.dataset.testid = 'opt-pack-status';
    statusEl.textContent =
      this.packMessage ||
      (packMode === 'custom' && customPackAvailable
        ? 'Status: Custom Pack loaded & active'
        : customPackAvailable
          ? 'Status: Custom Pack mounted (Built-In active)'
          : 'Status: No Custom Pack loaded');

    const packBtnGroup = document.createElement('div');
    packBtnGroup.style.display = 'flex';
    packBtnGroup.style.alignItems = 'center';
    packBtnGroup.style.gap = '6px';
    packBtnGroup.style.flex = '0 0 auto';

    const fileInput = document.createElement('input');
    fileInput.type = 'file';
    fileInput.multiple = true;
    fileInput.style.display = 'none';
    fileInput.dataset.testid = 'opt-load-custom-pack-input';
    fileInput.setAttribute('webkitdirectory', '');
    fileInput.setAttribute('directory', '');
    fileInput.addEventListener('change', () => {
      if (fileInput.files && fileInput.files.length > 0) {
        void this.handleImportPackFiles(fileInput.files);
      }
      fileInput.value = '';
    });

    const loadPackBtn = document.createElement('button');
    loadPackBtn.type = 'button';
    loadPackBtn.className = 'kf-btn kf-btn-sm kf-btn-ghost';
    loadPackBtn.innerHTML = `${svgIcon('folder', 13)}<span>${this.packBusy ? 'MOUNTING...' : 'LOAD PACK'}</span>`;
    loadPackBtn.title = UI_LABELS.loadCustomPackLabel;
    loadPackBtn.disabled = this.packBusy || !this.cb.onLoadCustomPack;
    loadPackBtn.dataset.testid = 'opt-load-custom-pack-btn';
    loadPackBtn.addEventListener('click', () => {
      this.cb.onPlayUiClick();
      fileInput.click();
    });
    packBtnGroup.append(loadPackBtn, fileInput);

    if (this.cb.onClearCustomPack) {
      const clearPackBtn = document.createElement('button');
      clearPackBtn.type = 'button';
      clearPackBtn.className = 'kf-btn kf-btn-sm kf-btn-danger';
      clearPackBtn.textContent = 'CLEAR CACHE';
      clearPackBtn.disabled = this.packBusy || !customPackAvailable;
      clearPackBtn.dataset.testid = 'opt-clear-custom-pack-btn';
      clearPackBtn.addEventListener('click', () => {
        this.cb.onPlayUiClick();
        void this.handleClearCustomPack();
      });
      packBtnGroup.appendChild(clearPackBtn);
    }

    packActionsRow.append(statusEl, packBtnGroup);
    packCard.append(packRow, packActionsRow);

    leftCol.append(displayCard, packCard);

    // ---- RIGHT COLUMN: AUDIO MIXER + CONTROLLER & TOUCH ----
    const rightCol = document.createElement('div');
    rightCol.className = 'kf-options-col';

    const audioCard = this.makeSectionCard(as.muted ? 'mute' : 'volume', 'AUDIO MIXER');
    const muteRow = this.makeOptionRow('AUDIO OUTPUT', 'Master audio enable / mute');
    muteRow.appendChild(
      this.makeToggleBtn(
        !as.muted,
        as.muted ? 'MUTED' : 'ACTIVE',
        '',
        () => this.cb.onUpdateAudioSettings({ muted: !as.muted }),
        'opt-audio-mute-toggle',
      ),
    );
    const masterRow = this.makeSliderRow(
      'MASTER VOLUME',
      as.masterVolume,
      0,
      1,
      0.05,
      (v) => `${Math.round(v * 100)}%`,
      (v) => this.cb.onUpdateAudioSettings({ masterVolume: v }),
      'opt-master-volume',
      'masterVolume',
    );
    const musicRow = this.makeSliderRow(
      'MUSIC VOLUME',
      as.musicVolume,
      0,
      1,
      0.05,
      (v) => `${Math.round(v * 100)}%`,
      (v) => this.cb.onUpdateAudioSettings({ musicVolume: v }),
      'opt-music-volume',
      'musicVolume',
    );
    const sfxRow = this.makeSliderRow(
      'SFX VOLUME',
      as.sfxVolume,
      0,
      1,
      0.05,
      (v) => `${Math.round(v * 100)}%`,
      (v) => this.cb.onUpdateAudioSettings({ sfxVolume: v }),
      'opt-sfx-volume',
      'sfxVolume',
    );
    audioCard.append(muteRow, masterRow, musicRow, sfxRow);

    // Controller & Touch Card
    const ctrlSection = document.createElement('div');
    ctrlSection.className = 'kf-card kf-controller-section';
    ctrlSection.dataset.testid = 'options-controller-section';

    const ctrlSectionHeader = document.createElement('div');
    ctrlSectionHeader.className = 'kf-controller-section-title';
    const ctrlTitle = document.createElement('span');
    ctrlTitle.style.display = 'inline-flex';
    ctrlTitle.style.alignItems = 'center';
    ctrlTitle.style.gap = '6px';
    ctrlTitle.innerHTML = `${svgIcon('gamepad', 14)}<span>CONTROLLER &amp; TOUCH</span>`;

    const statusMeta = formatControllerStatusLabel(controllerStatus);
    const statusBadge = makeControllerBadgeEl(statusMeta, 'options-controller-badge');
    statusBadge.style.padding = '3px 8px';
    statusBadge.style.fontSize = '10px';
    ctrlSectionHeader.append(ctrlTitle, statusBadge);

    const deadzoneRow = this.makeSliderRow(
      'STICK DEADZONE',
      cs.deadzone,
      0.08,
      0.35,
      0.01,
      (v) => `${Math.round(v * 100)}%`,
      (v) => this.cb.onUpdateControllerSettings({ deadzone: v }),
      'opt-controller-deadzone',
      'deadzone',
    );

    const rumbleRow = this.makeOptionRow('HAPTIC RUMBLE', 'Vibration on fire, hits & bosses');
    rumbleRow.appendChild(
      this.makeToggleBtn(
        cs.vibrationEnabled,
        cs.vibrationEnabled ? 'ON' : 'OFF',
        '',
        () => this.cb.onUpdateControllerSettings({ vibrationEnabled: !cs.vibrationEnabled }),
        'opt-controller-rumble',
      ),
    );

    const autoFireRow = this.makeOptionRow('STICK AUTO-FIRE', 'Right-stick deflection fires');
    autoFireRow.appendChild(
      this.makeToggleBtn(
        cs.twinStickAutoFire,
        cs.twinStickAutoFire ? 'ON' : 'OFF',
        'gold',
        () => this.cb.onUpdateControllerSettings({ twinStickAutoFire: !cs.twinStickAutoFire }),
        'opt-controller-autofire',
      ),
    );

    const showTouchSliders = Boolean(
      controllerStatus?.activeDevice === 'touch' ||
        controllerStatus?.touchControlsVisible,
    );

    ctrlSection.append(
      ctrlSectionHeader,
      deadzoneRow,
      rumbleRow,
      autoFireRow,
    );

    if (showTouchSliders) {
      const touchOpacityRow = this.makeSliderRow(
        'TOUCH OPACITY',
        cs.touchOpacity,
        0.3,
        1.0,
        0.05,
        (v) => `${Math.round(v * 100)}%`,
        (v) => this.cb.onUpdateControllerSettings({ touchOpacity: v }),
        'opt-touch-opacity',
        'touchOpacity',
      );

      const touchScaleRow = this.makeSliderRow(
        'TOUCH SIZE',
        cs.touchScale,
        0.75,
        1.35,
        0.05,
        (v) => `${Math.round(v * 100)}%`,
        (v) => this.cb.onUpdateControllerSettings({ touchScale: v }),
        'opt-touch-scale',
        'touchScale',
      );

      ctrlSection.append(touchOpacityRow, touchScaleRow);
    }

    rightCol.append(audioCard, ctrlSection);
    cols.append(leftCol, rightCol);
    body.appendChild(cols);
    modal.append(header, body);
    this.backdrop.appendChild(modal);
  }

  private computeOptionsStructSignature(
    save: SaveData,
    packMode: AssetPackMode,
    customPackAvailable: boolean,
    controllerStatus?: ControllerStatus,
    prompts?: GamepadGlyphSet,
  ): string {
    const cs = save.controllerSettings ?? DEFAULT_CONTROLLER_SETTINGS;
    return [
      save.renderSettings.targetFps,
      save.renderSettings.pixelSnap60 ? '1' : '0',
      save.renderSettings.lightingEnabled ? '1' : '0',
      save.renderSettings.bloodEnabled ? '1' : '0',
      save.audioSettings.muted ? '1' : '0',
      cs.vibrationEnabled ? '1' : '0',
      cs.twinStickAutoFire ? '1' : '0',
      packMode,
      customPackAvailable ? '1' : '0',
      this.packMessage,
      this.packMessageIsError ? 'e' : 'o',
      this.packBusy ? 'b' : 'i',
      controllerStatus?.activeDevice ?? 'keyboard',
      controllerStatus?.gamepadConnected ? '1' : '0',
      controllerStatus?.gamepadProfile ?? 'generic',
      controllerStatus?.gamepadName ?? '',
      controllerStatus?.touchSensed ? '1' : '0',
      controllerStatus?.touchControlsVisible ? '1' : '0',
      controllerStatus?.isTeslaBrowser ? '1' : '0',
      prompts?.cancel ?? '',
      prompts?.pause ?? '',
    ].join('|');
  }

  private syncOptionSliders(save: SaveData): void {
    const cs = save.controllerSettings ?? DEFAULT_CONTROLLER_SETTINGS;
    const values: Record<string, number> = {
      screenshakeScale: save.renderSettings.screenshakeScale,
      masterVolume: save.audioSettings.masterVolume,
      musicVolume: save.audioSettings.musicVolume,
      sfxVolume: save.audioSettings.sfxVolume,
      deadzone: cs.deadzone,
      touchOpacity: cs.touchOpacity,
      touchScale: cs.touchScale,
    };
    for (const [key, binding] of this.sliderBindings.entries()) {
      const next = values[key];
      if (typeof next !== 'number') continue;
      if (Number(binding.slider.value) !== next) {
        binding.slider.value = String(next);
      }
      binding.label.textContent = binding.format(next);
      binding.updatePct(next);
    }
  }

  private async handleSwitchPack(mode: AssetPackMode): Promise<void> {
    this.packBusy = true;
    this.lastSig = '';
    const ok = await this.cb.onSetPackMode(mode);
    this.packBusy = false;
    if (ok) {
      this.packMessage =
        mode === 'custom'
          ? 'Switched live to Owned Custom Pack.'
          : 'Switched live to Built-In Krunked Art.';
      this.packMessageIsError = false;
    } else {
      this.packMessage = 'Custom Pack unavailable. Click LOAD PACK to mount your folder.';
      this.packMessageIsError = true;
    }
    this.lastSig = '';
  }

  private async handleImportPackFiles(files: FileList): Promise<void> {
    if (!this.cb.onLoadCustomPack) return;
    this.packBusy = true;
    this.packMessage = 'Indexing extracted manifest & texture pages...';
    this.packMessageIsError = false;
    this.lastSig = '';
    const result = await this.cb.onLoadCustomPack(files);
    this.packBusy = false;
    if (result.ok) {
      this.packMessage = `Custom Pack mounted (${result.spriteCount} sprites / ${result.pageCount} pages).`;
      this.packMessageIsError = false;
    } else {
      this.packMessage = result.error ?? 'Failed to load Custom Pack folder.';
      this.packMessageIsError = true;
    }
    this.lastSig = '';
  }

  private async handleClearCustomPack(): Promise<void> {
    if (!this.cb.onClearCustomPack) return;
    this.packBusy = true;
    this.packMessage = 'Clearing cached Custom Pack...';
    this.packMessageIsError = false;
    this.lastSig = '';
    await this.cb.onClearCustomPack();
    this.packBusy = false;
    this.packMessage = 'Cached Custom Pack cleared. Using Built-In art.';
    this.packMessageIsError = false;
    this.lastSig = '';
  }

  private makeSectionCard(icon: IconName, title: string): HTMLElement {
    const card = document.createElement('div');
    card.className = 'kf-card';
    card.style.gap = '7px';
    const hdr = document.createElement('div');
    hdr.className = 'kf-controller-section-title';
    hdr.innerHTML = `<span style="display:inline-flex;align-items:center;gap:6px;">${svgIcon(icon, 14)}<span>${title}</span></span>`;
    card.appendChild(hdr);
    return card;
  }

  private makeToggleBtn(
    isOn: boolean,
    label: string,
    variant: '' | 'gold' | 'danger',
    onClick: () => void,
    testId?: string,
  ): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `kf-toggle${variant ? ` ${variant}` : ''}${isOn ? ' on' : ''}`;
    if (testId) btn.dataset.testid = testId;
    btn.innerHTML = `
      <span class="kf-toggle-track"><span class="kf-toggle-thumb"></span></span>
      <span>${label}</span>
    `;
    btn.addEventListener('click', () => {
      this.cb.onPlayUiClick();
      onClick();
    });
    return btn;
  }

  private makeOptionRow(title: string, subtitle: string): HTMLElement {
    const row = document.createElement('div');
    row.className = 'kf-option-row';
    row.style.padding = '7px 10px';
    const left = document.createElement('div');
    left.style.minWidth = '0';
    left.innerHTML = `
      <div class="kf-option-title" style="font-size:12px;">${title}</div>
      <div class="kf-option-desc" style="font-size:10.5px;">${subtitle}</div>
    `;
    row.appendChild(left);
    return row;
  }

  private makeSliderRow(
    title: string,
    value: number,
    min: number,
    max: number,
    step: number,
    format: (v: number) => string,
    onChange: (v: number) => void,
    testId?: string,
    bindingKey?: string,
  ): HTMLElement {
    const row = document.createElement('div');
    row.className = 'kf-option-row';
    row.style.padding = '7px 10px';
    const left = document.createElement('div');
    left.innerHTML = `<div class="kf-option-title" style="font-size:12px;">${title}</div>`;

    const right = document.createElement('div');
    right.style.display = 'flex';
    right.style.alignItems = 'center';
    right.style.gap = '9px';

    const valLabel = document.createElement('span');
    valLabel.style.width = '40px';
    valLabel.style.textAlign = 'right';
    valLabel.style.fontFamily = 'var(--kf-font)';
    valLabel.style.fontSize = '11px';
    valLabel.style.fontWeight = '800';
    valLabel.style.fontVariantNumeric = 'tabular-nums';
    valLabel.style.color = 'var(--kf-cyan)';
    valLabel.textContent = format(value);

    const slider = document.createElement('input');
    slider.type = 'range';
    slider.className = 'kf-range';
    slider.style.width = '144px';
    slider.min = String(min);
    slider.max = String(max);
    slider.step = String(step);
    slider.value = String(value);
    const updatePct = (v: number) => {
      const pct = max > min ? ((v - min) / (max - min)) * 100 : 0;
      slider.style.setProperty('--val-pct', `${Math.max(0, Math.min(100, pct)).toFixed(1)}%`);
    };
    updatePct(value);

    if (testId) {
      slider.dataset.testid = testId;
    }
    const endDrag = () => {
      this.draggingSlider = false;
    };
    slider.addEventListener('pointerdown', () => {
      this.draggingSlider = true;
    });
    slider.addEventListener('pointerup', endDrag);
    slider.addEventListener('pointercancel', endDrag);
    slider.addEventListener('change', endDrag);
    slider.addEventListener('blur', endDrag);
    slider.addEventListener('input', () => {
      const v = Number(slider.value);
      valLabel.textContent = format(v);
      updatePct(v);
      onChange(v);
    });
    if (bindingKey) {
      this.sliderBindings.set(bindingKey, {
        slider,
        label: valLabel,
        format,
        updatePct,
      });
    }

    right.append(slider, valLabel);
    row.append(left, right);
    return row;
  }

  // ==========================================================================
  // 6. KEYBINDS & CONTROLLER / TOUCH LAYOUT (2-COLUMN KEYCAPS + COMPACT REF)
  // ==========================================================================

  private buildKeybinds(
    save: SaveData,
    rebindingAction: KeybindAction | null,
    isFreshOpen: boolean,
    controllerStatus?: ControllerStatus,
    prompts?: GamepadGlyphSet,
  ): void {
    const modal = document.createElement('div');
    modal.className = `kf-panel kf-panel-cyan kf-modal kf-modal-keybinds${isFreshOpen ? ' kf-entering' : ''}`;
    modal.dataset.testid = 'keybinds-modal';

    const activeDevice = controllerStatus?.activeDevice ?? 'keyboard';
    const doneKey =
      activeDevice === 'touch'
        ? ''
        : activeDevice === 'gamepad' && prompts
          ? stripBrackets(prompts.cancel)
          : 'ESC';

    const header = document.createElement('div');
    header.className = 'kf-modal-header';
    header.innerHTML = `
      <div class="kf-modal-title-group">
        <div class="kf-modal-icon-badge">${svgIcon('keybinds', 18)}</div>
        <div>
          <div class="kf-modal-title">KEYBINDS &amp; CONTROLS</div>
          <span class="kf-modal-subtitle">CLICK ANY KEYCAP TO REBIND · KEYBOARD · GAMEPAD · TOUCH</span>
        </div>
      </div>
    `;

    const rightHdr = document.createElement('div');
    rightHdr.style.display = 'flex';
    rightHdr.style.gap = '7px';
    const resetBtn = this.makeHtmlBtn(
      `${svgIcon('retry', 13)}<span>RESET</span>`,
      'kf-btn kf-btn-sm kf-btn-gold',
      () => {
        this.cb.onPlayUiClick();
        this.cb.onResetKeybinds();
      },
    );
    resetBtn.dataset.testid = 'keybinds-reset-btn';
    const closeBtn = this.makeHtmlBtn(
      `${svgIcon('check', 13)}<span>DONE</span>${doneKey ? `<span class="kf-kbd kf-kbd-cyan">${doneKey}</span>` : ''}`,
      'kf-btn kf-btn-sm kf-btn-primary',
      () => {
        this.cb.onPlayUiClick();
        this.cb.onCloseOverlay();
      },
    );
    closeBtn.dataset.testid = 'keybinds-close-btn';
    rightHdr.append(resetBtn, closeBtn);
    header.appendChild(rightHdr);

    const body = document.createElement('div');
    body.className = 'kf-modal-body kf-scroll';
    body.style.display = 'flex';
    body.style.flexDirection = 'column';
    body.style.gap = '9px';
    body.style.padding = '12px 16px';

    // 2-Column Keyboard Keycap Grid
    const kbGrid = document.createElement('div');
    kbGrid.className = 'kf-keybind-grid';

    for (const meta of KEYBIND_ACTIONS) {
      const boundCode = save.keybinds[meta.action] ?? '';
      const listening = rebindingAction === meta.action;
      const row = document.createElement('div');
      row.className = 'kf-keybind-row';

      const info = document.createElement('div');
      info.style.minWidth = '0';
      info.innerHTML = `
        <div style="font-family:var(--kf-font-display);font-size:12.5px;font-weight:700;letter-spacing:0.06em;color:#fff;">${meta.label}</div>
        <div style="font-size:10px;color:var(--kf-text-muted);">ALT: ${meta.secondaryHint}</div>
      `;

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = listening
        ? 'kf-btn kf-btn-sm kf-btn-gold'
        : 'kf-kbd kf-kbd-lg kf-kbd-cyan';
      btn.style.cursor = 'pointer';
      btn.textContent = listening ? 'PRESS KEY...' : formatKeyCode(boundCode);
      btn.dataset.testid = `keybind-btn-${meta.action}`;
      btn.addEventListener('click', () => {
        this.cb.onPlayUiClick();
        this.cb.onStartRebind(meta.action);
      });

      row.append(info, btn);
      kbGrid.appendChild(row);
    }

    // Controller & Touch Reference Card
    const profile = controllerStatus?.gamepadProfile ?? 'xbox';
    const glyphs = getGamepadGlyphs(profile);
    const statusMeta = formatControllerStatusLabel(controllerStatus);
    const familyLabel =
      profile === 'xbox'
        ? 'XBOX / XINPUT LAYOUT'
        : profile === 'playstation'
          ? 'PLAYSTATION (DUALSENSE / DUALSHOCK)'
          : profile === 'nintendo'
            ? 'NINTENDO SWITCH PRO / JOY-CON'
            : profile === 'steamdeck'
              ? 'STEAM DECK LAYOUT'
              : profile === 'tesla'
                ? 'TESLA CONTROLLER LAYOUT'
                : 'STANDARD GAMEPAD LAYOUT';

    const refCard = document.createElement('div');
    refCard.className = 'kf-card kf-controller-section';
    refCard.dataset.testid = 'keybinds-controller-layout';

    const refTop = document.createElement('div');
    refTop.className = 'kf-controller-section-title';
    refTop.innerHTML = `
      <div style="display:flex;align-items:center;gap:8px;">
        ${svgIcon('gamepad', 15)}
        <span>CONTROLLER &amp; TOUCH · <span style="color:var(--kf-text-dim);">${familyLabel}</span></span>
      </div>
    `;
    const refBadge = makeControllerBadgeEl(statusMeta);
    refBadge.style.padding = '3px 9px';
    refBadge.style.fontSize = '10px';
    refTop.appendChild(refBadge);

    const gpRows: Array<[string, string]> = [
      ['MOVE / NAV', `${glyphs.move} / D-PAD`],
      ['AIM / SCROLL', glyphs.aim],
      ['FIRE WEAPON', glyphs.fire],
      ['ABILITY', glyphs.ability],
      ['POWER', glyphs.power],
      ['SWAP WEAPON', glyphs.swap],
      ['USE / CONFIRM', `${glyphs.interact} (${glyphs.confirm})`],
      ['VENT / BACK', `${glyphs.vent} (${glyphs.cancel})`],
      ['WORKBENCH', glyphs.workbench],
      ['PAUSE MENU', glyphs.pause],
      ['SWITCH TABS', `${glyphs.tabPrev} / ${glyphs.tabNext}`],
    ];

    const gpGrid = document.createElement('div');
    gpGrid.className = 'kf-controller-grid';
    gpGrid.style.gridTemplateColumns = 'repeat(3, minmax(0, 1fr))';
    gpGrid.style.gap = '6px 8px';
    for (const [actionLabel, glyphLabel] of gpRows) {
      const cell = document.createElement('div');
      cell.className = 'kf-controller-map-row';
      cell.style.padding = '5px 8px';
      cell.style.fontSize = '11px';
      cell.innerHTML = `
        <span style="color:var(--kf-text-dim);font-family:var(--kf-font-display);font-weight:700;letter-spacing:0.05em;">${actionLabel}</span>
        <span class="kf-glyph-chip">${glyphLabel}</span>
      `;
      gpGrid.appendChild(cell);
    }

    const touchRef = document.createElement('div');
    touchRef.style.padding = '7px 10px';
    touchRef.style.borderRadius = '4px';
    touchRef.style.background = '#121318';
    touchRef.style.borderLeft = '3px solid var(--kf-gold)';
    touchRef.style.fontSize = '11px';
    touchRef.style.color = 'var(--kf-text-dim)';
    touchRef.innerHTML = `
      <strong style="color:var(--kf-amber);font-family:var(--kf-font-display);letter-spacing:0.08em;">TOUCH DUAL-STICK (MOBILE / TESLA):</strong>
      Left Stick moves · Right Stick aims &amp; auto-fires · Arc Buttons trigger Ability, Power, Swap &amp; Use/Vent. Auto-appears only on touch input.
    `;

    refCard.append(refTop, gpGrid, touchRef);
    body.append(kbGrid, refCard);
    modal.append(header, body);
    this.backdrop.appendChild(modal);
  }

  // ==========================================================================
  // 7 & 8. METALLIC CRT-FRAMED RUN SUMMARY + INDIVIDUAL UNLOCK REVEAL CARDS
  // ==========================================================================

  private buildVictory(state: SimState, isFreshOpen: boolean): void {
    this.buildCrtRunSummary(state, 'victory', isFreshOpen);
  }

  private buildGameOver(state: SimState, isFreshOpen: boolean): void {
    this.buildCrtRunSummary(state, 'gameover', isFreshOpen);
  }

  private renderUnlockCardThumb(entry: RunUnlockEntry, fallbackOutcast: OutcastId): string {
    if (entry.kind === 'weapon' && entry.weaponUniqueId !== undefined) {
      const w = getWeaponDef(entry.weaponUniqueId);
      const url = getWeaponThumbUrl(
        w.ammoType,
        w.class,
        w.uniqueId,
        false,
        74,
        40,
        w.spriteKey,
        w.spriteId,
        w.name,
      );
      if (url) return `<img class="kf-pixel-img" src="${url}" width="68" height="36" alt="${w.name}">`;
      return svgIcon('sword', 24);
    }
    if (entry.kind === 'memory') {
      const boss = getBossDef(entry.bossId ?? 'krunked');
      const url = getBossPortraitUrl(boss.spritePhase2Key, 48);
      if (url) return `<img class="kf-pixel-img" src="${url}" width="44" height="44" alt="${entry.title}">`;
      return svgIcon('rune', 24);
    }
    if (entry.kind === 'outcast' && entry.outcastId) {
      const url = getOutcastPortraitUrl(entry.outcastId, 'original', 48);
      if (url) return `<img class="kf-pixel-img" src="${url}" width="44" height="44" alt="${entry.title}">`;
      return svgIcon('clone', 24);
    }
    if (entry.kind === 'skin' && entry.skinId) {
      const url = getOutcastPortraitUrl(entry.outcastId ?? fallbackOutcast, entry.skinId, 48);
      if (url) return `<img class="kf-pixel-img" src="${url}" width="44" height="44" alt="${entry.title}">`;
      return svgIcon('star', 24);
    }
    return svgIcon('spark', 24);
  }

  private resolveOpponentPortrait(
    state: SimState,
    mode: 'victory' | 'gameover',
  ): { label: string; name: string; sub: string; url: string; accent: string } {
    if (mode === 'victory') {
      const krunked = getBossDef('krunked');
      return {
        label: 'VANQUISHED',
        name: krunked.phase2Name,
        sub: "BALDER'S SHRINE · II",
        url: getBossPortraitUrl(krunked.spritePhase2Key, 92),
        accent: '#ffd257',
      };
    }
    const rs = state.runStats;
    const bossId = rs.killerBossId ?? state.activeBossId;
    if (bossId) {
      const bDef = getBossDef(bossId);
      const isP2 = (rs.killerDefId ?? '').includes('_p2') || state.enemies.some((e) => e.bossId === bossId && e.bossPhase === 2);
      return {
        label: 'SLAIN BY',
        name: isP2 ? bDef.phase2Name : bDef.phase1Name,
        sub: `ACT ${bDef.act} MAJOR BOSS`,
        url: getBossPortraitUrl(isP2 ? bDef.spritePhase2Key : bDef.spritePhase1Key, 92),
        accent: '#ff3d5e',
      };
    }
    if (rs.killerDefId) {
      const eDef = getEnemyDef(rs.killerDefId);
      return {
        label: 'SLAIN BY',
        name: rs.killerName || eDef.name,
        sub: `ACT ${state.act} HOSTILE`,
        url: getEnemyPortraitUrl(eDef.spriteKey, eDef.tintColor, 84),
        accent: '#ff3d5e',
      };
    }
    const node = getOverworldNode(state.currentNodeId);
    const fallbackBoss = getBossDef('krunked');
    return {
      label: 'SIGNAL TERMINATED',
      name: rs.killerName || node.displayName,
      sub: `ACT ${state.act} HAZARD`,
      url: getBossPortraitUrl(fallbackBoss.spritePhase1Key, 88),
      accent: '#ff3d5e',
    };
  }

  private buildCrtRunSummary(
    state: SimState,
    mode: 'victory' | 'gameover',
    isFreshOpen: boolean,
  ): void {
    const isVictory = mode === 'victory';
    const outcast = getOutcastDef(state.player.outcastId);
    const skin = getSkinDef(state.player.skinId);
    const outcastUrl = getOutcastPortraitUrl(state.player.outcastId, state.player.skinId, 92);
    const opponent = this.resolveOpponentPortrait(state, mode);
    const tally = computeRunSummaryTally(state);
    const nextLoop = state.loopCount + 1;
    const unlocks = (state.runStats.runUnlocks ?? []).slice(0, 4);

    const w0 = state.player.weapons[0];
    const w0Def = w0 ? getWeaponDef(w0.uniqueId) : null;
    const w0Thumb = w0Def
      ? getWeaponThumbUrl(
          w0Def.ammoType,
          w0Def.class,
          w0Def.uniqueId,
          Boolean(w0?.golden),
          56,
          28,
          w0Def.spriteKey,
          w0Def.spriteId,
          w0Def.name,
        )
      : '';

    const shell = document.createElement('div');
    shell.className = `kf-crt-summary-shell ${mode}${unlocks.length > 0 ? ' has-unlocks' : ''}${isFreshOpen ? ' kf-entering' : ''}`;
    shell.dataset.testid = isVictory ? 'victory-modal' : 'gameover-modal';

    // 1. Individual Glowing Unlock Reveal Cards Strip (rendered above CRT chassis with clean clearance)
    if (unlocks.length > 0) {
      const strip = document.createElement('div');
      strip.className = 'kf-unlock-reveal-strip';
      strip.dataset.testid = 'run-unlock-strip';
      strip.dataset.unlockCount = String(unlocks.length);
      unlocks.forEach((entry, idx) => {
        const card = document.createElement('div');
        card.className = `kf-unlock-card kind-${entry.kind}`;
        card.dataset.testid = `unlock-card-${entry.kind}-${entry.id}`;
        card.style.setProperty('--unlock-accent', entry.accentColor);
        card.style.animationDelay = `${idx * 90}ms`;
        card.innerHTML = `
          <div class="kf-unlock-banner">${svgIcon('spark', 10)}<span>${entry.banner}</span></div>
          <div class="kf-unlock-card-body">
            <div class="kf-unlock-thumb">${this.renderUnlockCardThumb(entry, state.player.outcastId)}</div>
            <div class="kf-unlock-meta">
              <strong class="kf-unlock-title">${entry.title}</strong>
              <span class="kf-unlock-sub">${entry.subtitle}</span>
            </div>
          </div>
        `;
        strip.appendChild(card);
      });
      shell.appendChild(strip);
    }

    // 2. Riveted Gunmetal Norse-CRT Monitor Chassis
    const bezel = document.createElement('div');
    bezel.className = `kf-crt-bezel ${mode}`;
    bezel.innerHTML = `
      <span class="kf-crt-bolt tl"></span>
      <span class="kf-crt-bolt tr"></span>
      <span class="kf-crt-bolt bl"></span>
      <span class="kf-crt-bolt br"></span>
    `;

    const screen = document.createElement('div');
    screen.className = 'kf-crt-screen';

    // Phosphor Header Strip
    const topBar = document.createElement('div');
    topBar.className = 'kf-crt-header';
    topBar.innerHTML = `
      <div class="kf-crt-status-tag ${mode}">
        ${svgIcon(isVictory ? 'trophy' : 'skull', 15)}
        <span>${isVictory ? 'RAGNAROK BROKEN · VICTORY' : 'OUTCAST FALLEN · RUN ENDED'}</span>
      </div>
      <div class="kf-crt-title ${mode}">${isVictory ? UI_LABELS.victoryTitle : UI_LABELS.gameoverTitle}</div>
      <div class="kf-crt-pills">
        <span class="kf-pill kf-pill-cyan">LOOP ${tally.loopCount}</span>
        <span class="kf-pill kf-pill-gold">SCORE ${tally.score.toLocaleString()}</span>
      </div>
    `;

    // Main 3-Column Face-Off Grid: Active Outcast | Kill Breakdown + Stats + XP | Killer / Boss
    const stage = document.createElement('div');
    stage.className = 'kf-crt-stage';
    stage.innerHTML = `
      <div class="kf-crt-portrait-col left" style="--pedestal-accent:${outcast.accentColor};">
        <div class="kf-crt-pedestal-kicker">OUTCAST</div>
        <div class="kf-crt-portrait-frame">
          ${outcastUrl ? `<img class="kf-pixel-img" src="${outcastUrl}" width="84" height="84" alt="${outcast.name}">` : svgIcon('clone', 36)}
        </div>
        <div class="kf-crt-portrait-name">${outcast.name}</div>
        <div class="kf-crt-portrait-sub">${skin.name.toUpperCase()} · LVL ${tally.level}</div>
        ${
          w0Def
            ? `<div class="kf-crt-weapon-tag">
                ${w0Thumb ? `<img class="kf-pixel-img" src="${w0Thumb}" width="40" height="20" alt="">` : ''}
                <span>${w0Def.name}</span>
              </div>`
            : ''
        }
      </div>

      <div class="kf-crt-center-col">
        <div class="kf-crt-tally-box" data-testid="run-summary-kill-tally">
          <div class="kf-crt-section-label">COMBAT KILL BREAKDOWN · TOTAL ${tally.totalKills}</div>
          <div class="kf-crt-tier-row normal">
            <span class="kf-tier-name"><i></i>NORMAL</span>
            <span class="kf-tier-dots"></span>
            <strong class="kf-tier-val" data-testid="tally-normal">${tally.normal}</strong>
          </div>
          <div class="kf-crt-tier-row elite">
            <span class="kf-tier-name"><i></i>ELITE</span>
            <span class="kf-tier-dots"></span>
            <strong class="kf-tier-val" data-testid="tally-elite">${tally.elite}</strong>
          </div>
          <div class="kf-crt-tier-row legendary">
            <span class="kf-tier-name"><i></i>LEGENDARY</span>
            <span class="kf-tier-dots"></span>
            <strong class="kf-tier-val" data-testid="tally-legendary">${tally.legendary}</strong>
          </div>
          <div class="kf-crt-tier-row boss">
            <span class="kf-tier-name"><i></i>BOSS</span>
            <span class="kf-tier-dots"></span>
            <strong class="kf-tier-val" data-testid="tally-boss">${tally.boss}</strong>
          </div>
        </div>

        <div class="kf-crt-meta-grid">
          <div class="kf-crt-meta-cell">
            <span>GOLD LOOTED</span>
            <strong style="color:var(--kf-amber);">${tally.goldLooted}G</strong>
          </div>
          <div class="kf-crt-meta-cell">
            <span>RUN TIME</span>
            <strong style="color:#eef6ff;">${tally.timeFormatted}</strong>
          </div>
          <div class="kf-crt-meta-cell">
            <span>LOOP</span>
            <strong style="color:var(--kf-cyan);">L${tally.loopCount}</strong>
          </div>
          <div class="kf-crt-meta-cell">
            <span>SECTORS</span>
            <strong style="color:var(--kf-emerald);">${tally.roomsCleared}</strong>
          </div>
        </div>

        <div class="kf-crt-xp-block">
          <div class="kf-crt-xp-head">
            <span>LEVEL ${tally.level} PROGRESS</span>
            <strong>${tally.xp} / ${tally.xpToNext} XP (${tally.xpPct}%)</strong>
          </div>
          <div class="kf-crt-xp-track">
            <div class="kf-crt-xp-fill" style="--xp-target:${tally.xpPct}%;width:${tally.xpPct}%;"></div>
          </div>
        </div>
      </div>

      <div class="kf-crt-portrait-col right ${isVictory ? 'defeated' : 'killer'}" style="--pedestal-accent:${opponent.accent};">
        <div class="kf-crt-pedestal-kicker">${opponent.label}</div>
        <div class="kf-crt-portrait-frame">
          ${opponent.url ? `<img class="kf-pixel-img" src="${opponent.url}" width="84" height="84" alt="${opponent.name}">` : svgIcon('skull', 36)}
          ${isVictory ? '<span class="kf-crt-slain-stamp">SLAIN</span>' : ''}
        </div>
        <div class="kf-crt-portrait-name">${opponent.name}</div>
        <div class="kf-crt-portrait-sub">${opponent.sub}</div>
      </div>
    `;

    // Footer Actions inside CRT console
    const footer = document.createElement('div');
    footer.className = 'kf-crt-footer';

    const hubBtn = this.makeHtmlBtn(
      `${svgIcon('hub', 14)}<span>RETURN TO HUB</span>`,
      'kf-btn',
      () => {
        this.cb.onPlayUiClick();
        this.cb.onReturnToHub();
      },
    );
    hubBtn.dataset.testid = isVictory ? 'victory-hub-btn' : 'gameover-hub-btn';

    const playAgainBtn = this.makeHtmlBtn(
      `${svgIcon('retry', 14)}<span>PLAY AGAIN</span>`,
      isVictory ? 'kf-btn kf-btn-primary' : 'kf-btn kf-btn-primary',
      () => {
        this.playConfirm();
        this.cb.onRetryRun();
      },
    );
    playAgainBtn.dataset.testid = isVictory ? 'victory-replay-btn' : 'gameover-retry-btn';

    const loopBtn = this.makeHtmlBtn(
      `${svgIcon('loop', 15)}<span>START LOOP ${nextLoop}</span>${svgIcon('chevronRight', 13)}`,
      'kf-btn kf-btn-gold',
      () => {
        this.playConfirm();
        this.cb.onStartNextLoop();
      },
    );
    loopBtn.dataset.testid = 'victory-loop-btn';

    if (isVictory) {
      loopBtn.dataset.gpInitial = 'true';
      footer.append(hubBtn, playAgainBtn, loopBtn);
    } else {
      playAgainBtn.dataset.gpInitial = 'true';
      footer.append(hubBtn, playAgainBtn);
    }

    const scanlines = document.createElement('div');
    scanlines.className = 'kf-crt-scanlines';
    scanlines.setAttribute('aria-hidden', 'true');

    screen.append(topBar, stage, footer, scanlines);

    // Bottom machined metallic CRT monitor nameplate & LED bank
    const chin = document.createElement('div');
    chin.className = 'kf-crt-chin';
    chin.innerHTML = `
      <span class="kf-crt-vents"><i></i><i></i><i></i><i></i><i></i></span>
      <span class="kf-crt-brand">VALHALLA TELEMETRY · CRT-MK4</span>
      <span class="kf-crt-leds">
        <i class="led ${isVictory ? 'green' : 'red'}"></i>
        <i class="led amber"></i>
      </span>
    `;

    bezel.append(screen, chin);
    shell.appendChild(bezel);
    this.backdrop.appendChild(shell);
  }

  private makeBtn(text: string, className: string, onClick: () => void): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = className;
    btn.textContent = text;
    btn.addEventListener('click', onClick);
    return btn;
  }

  private makeHtmlBtn(html: string, className: string, onClick: () => void): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = className;
    btn.innerHTML = html;
    btn.addEventListener('click', onClick);
    return btn;
  }

  public dispose(): void {
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('keydown', this.handleKeyDown);
    }
    this.backdrop.remove();
  }
}
