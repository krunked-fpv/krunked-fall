// ============================================================================
// KRUNKEDFALL — Zero-Churn Retail-Slim Combat HUD & Dynamic Crosshair
// ============================================================================
// Mutates cached DOM element refs directly (zero innerHTML churn at 120 FPS).
// Slim borderless arcade HUD over gameplay:
//   - Top-Left: Outcast icon + white-bordered segmented HP pill (+ hairline XP
//     & conditional Shield), active ammo bar + bold numeral + tiny reserve pips,
//     and compact stacked Active (bright) / Secondary (dimmed) weapon thumbnails
//     with tiny mod-socket pips & heat hairline.
//   - Bottom-Left: Minimal floating diagonal cyan/emerald dash chevrons above a
//     slim glowing orange Power charge bar (zero boxed card backdrop).
//   - Top-Center: High-contrast Norse iron-framed Boss HP bar + Freeze Storm.
//   - Top-Right: Compact Gold counter + stage/foe tag; touch-only BENCH/PAUSE
//     pills shown strictly when touch controls are active.
//   - Bottom-Center: Sleek auto-fading translucent Loki dialogue strip + [E] prompt.
//   - Dynamic Crosshair with hitmarker pulse tracking cursor / twin-stick aim.

import {
  AMMO_NAMES,
  type ControllerStatus,
  type SimState,
  type WeaponInstance,
} from '../contracts/index.js';
import {
  getBossDef,
  getModDef,
  getOutcastDef,
  getOverworldNode,
  getWeaponDef,
} from '../data/index.js';
import type { GamepadGlyphSet } from '../input/index.js';
import {
  getLokiPortraitUrl,
  getOutcastPortraitUrl,
  getSpritePreviewVersion,
  getWeaponThumbUrl,
} from './spritePreview.js';

function formatPromptTag(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) return trimmed;
  return `[${trimmed}]`;
}

function compactAbilityTag(raw: string): string {
  const upper = raw.trim().toUpperCase();
  if (upper === 'SPACE' || upper === '[SPACE]') return '[SPACE]';
  return formatPromptTag(raw);
}

export interface CombatHudCallbacks {
  onOpenWorkbench(): void;
  onOpenPause(): void;
  onSwapWeapon(): void;
  onPlayUiClick(): void;
}

const AMMO_SHORT: readonly string[] = ['MEL', 'BUL', 'SHL', 'BLT', 'NRG', 'EXP'];
const TIER_COLORS: readonly string[] = [
  '#92a6bf',
  '#c4d2e0',
  '#3df299',
  '#38e0ff',
  '#c278ff',
  '#ff9c2a',
  '#ff3d5e',
];
const LOKI_FADE_TICKS = 48;

export class CombatHud {
  private readonly root: HTMLElement;
  private readonly crosshairEl: HTMLElement;
  private readonly cb: CombatHudCallbacks;
  private visible = false;

  // Top-Left compact combat stack
  private readonly tlStack: HTMLElement;
  private readonly portraitBox: HTMLElement;
  private readonly portraitImg: HTMLImageElement;
  private readonly levelTag: HTMLElement;
  private readonly hpTrail: HTMLElement;
  private readonly hpFill: HTMLElement;
  private readonly hpText: HTMLElement;
  private readonly shieldWrap: HTMLElement;
  private readonly shieldFill: HTMLElement;
  private readonly shieldText: HTMLElement;
  private readonly xpFill: HTMLElement;

  // Active ammo bar + large bold counter + subtle hairline reserve pips
  private readonly ammoRow: HTMLElement;
  private readonly ammoFill: HTMLElement;
  private readonly ammoCountEl: HTMLElement;
  private readonly ammoTypeEl: HTMLElement;
  private readonly reservePips: HTMLElement[];

  // Stacked compact weapon icons (Active bright, Secondary dimmed)
  private readonly slotRows: [HTMLElement, HTMLElement];
  private readonly slotThumbs: [HTMLImageElement, HTMLImageElement];
  private readonly slotModPips: [HTMLElement, HTMLElement];
  private readonly slotHeatTracks: [HTMLElement, HTMLElement];
  private readonly slotHeatFills: [HTMLElement, HTMLElement];
  private readonly slotEmptyLabels: [HTMLElement, HTMLElement];

  // Bottom-Left minimal floating dash chevrons & power charge bar
  private readonly abilityPips: HTMLElement;
  private readonly abilityText: HTMLElement;
  private readonly powerWrap: HTMLElement;
  private readonly powerFill: HTMLElement;
  private readonly powerText: HTMLElement;

  // Top-Right sleek gold + stage/foe tag (+ touch-only quick actions)
  private readonly goldValEl: HTMLElement;
  private readonly stageTextEl: HTMLElement;
  private readonly foesTextEl: HTMLElement;
  private readonly touchActionsRow: HTMLElement;
  private readonly benchQuickBtn: HTMLButtonElement;
  private readonly pauseQuickBtn: HTMLButtonElement;

  // Top-Center Norse iron-framed Boss HP bar & Freeze Storm
  private readonly bossBox: HTMLElement;
  private readonly bossNameEl: HTMLElement;
  private readonly bossPhasePill: HTMLElement;
  private readonly bossHpTrail: HTMLElement;
  private readonly bossHpFill: HTMLElement;
  private readonly bossHpText: HTMLElement;

  private readonly freezeBox: HTMLElement;
  private readonly freezeText: HTMLElement;
  private readonly freezeFill: HTMLElement;

  // Bottom-Center translucent auto-fading Loki strip & interact prompt
  private readonly lokiToastEl: HTMLElement;
  private readonly lokiToastImg: HTMLImageElement | null;
  private readonly lokiToastText: HTMLElement;
  private readonly promptEl: HTMLElement;
  private lastLokiPreviewVersion = -1;

  // Change-detection caches
  private lastPortraitSig = '';
  private lastAbilitySig = '';
  private lastModSigs: [string, string] = ['', ''];
  private lastWeaponThumbSigs: [string, string] = ['', ''];
  private lastTouchVisible = false;
  private lastPlayerHpPct = 100;
  private lastBossId = -1;
  private lastBossHpPct = 100;
  private lastShotsHit = 0;
  private hitMarkerUntilMs = 0;

  constructor(parent: HTMLElement, callbacks: CombatHudCallbacks) {
    this.cb = callbacks;

    this.root = document.createElement('div');
    this.root.className = 'kf-combat-hud';
    this.root.style.display = 'none';

    // ---- TOP-LEFT: Outcast Icon + Segmented White-Bordered HP Pill + Ammo + Stacked Weapons ----
    const tl = document.createElement('div');
    tl.className = 'kf-hud-tl';
    this.tlStack = tl;

    const vitalsHead = document.createElement('div');
    vitalsHead.className = 'kf-hud-vitals-head';

    this.portraitBox = document.createElement('div');
    this.portraitBox.className = 'kf-hud-portrait';
    this.portraitImg = document.createElement('img');
    this.portraitImg.width = 28;
    this.portraitImg.height = 28;
    this.portraitImg.className = 'kf-pixel-img';
    this.portraitImg.alt = '';
    this.levelTag = document.createElement('span');
    this.levelTag.className = 'kf-hud-lvl-badge';
    this.portraitBox.append(this.portraitImg, this.levelTag);

    const barsCol = document.createElement('div');
    barsCol.className = 'kf-hud-vitals-id';

    const hpTrack = document.createElement('div');
    hpTrack.className = 'kf-hp-pill';
    this.hpTrail = document.createElement('div');
    this.hpTrail.className = 'kf-bar-trail';
    this.hpTrail.style.width = '100%';
    this.hpFill = document.createElement('div');
    this.hpFill.className = 'kf-bar-fill kf-hp-fill';
    const hpSeg = document.createElement('div');
    hpSeg.className = 'kf-bar-segments kf-hp-segments';
    this.hpText = document.createElement('div');
    this.hpText.className = 'kf-hp-label';
    hpTrack.append(this.hpTrail, this.hpFill, hpSeg, this.hpText);

    this.shieldWrap = document.createElement('div');
    this.shieldWrap.className = 'kf-shield-pill';
    this.shieldWrap.style.display = 'none';
    this.shieldFill = document.createElement('div');
    this.shieldFill.className = 'kf-bar-fill';
    this.shieldFill.style.background = '#38e0ff';
    this.shieldText = document.createElement('div');
    this.shieldText.className = 'kf-shield-label';
    this.shieldWrap.append(this.shieldFill, this.shieldText);

    const xpTrack = document.createElement('div');
    xpTrack.className = 'kf-xp-hairline';
    this.xpFill = document.createElement('div');
    this.xpFill.className = 'kf-xp-hairline-fill';
    xpTrack.appendChild(this.xpFill);

    barsCol.append(hpTrack, this.shieldWrap, xpTrack);
    vitalsHead.append(this.portraitBox, barsCol);

    // Active ammo bar + large crisp active counter directly under HP pill
    this.ammoRow = document.createElement('div');
    this.ammoRow.className = 'kf-hud-ammo-row';

    const ammoBarCol = document.createElement('div');
    ammoBarCol.className = 'kf-hud-ammo-bar-col';

    const ammoTrack = document.createElement('div');
    ammoTrack.className = 'kf-ammo-track';
    this.ammoFill = document.createElement('div');
    this.ammoFill.className = 'kf-ammo-fill';
    ammoTrack.appendChild(this.ammoFill);

    const reserveRow = document.createElement('div');
    reserveRow.className = 'kf-ammo-reserve-pips';
    this.reservePips = [];
    for (let a = 1; a < 6; a++) {
      const pip = document.createElement('span');
      pip.className = 'kf-ammo-reserve-pip';
      pip.title = AMMO_NAMES[a];
      reserveRow.appendChild(pip);
      this.reservePips.push(pip);
    }
    ammoBarCol.append(ammoTrack, reserveRow);

    const ammoReadout = document.createElement('div');
    ammoReadout.className = 'kf-ammo-readout';
    this.ammoCountEl = document.createElement('strong');
    this.ammoCountEl.className = 'kf-ammo-count';
    this.ammoTypeEl = document.createElement('span');
    this.ammoTypeEl.className = 'kf-ammo-type';
    ammoReadout.append(this.ammoCountEl, this.ammoTypeEl);

    this.ammoRow.append(ammoBarCol, ammoReadout);

    // Stacked Active (bright) + Secondary (dimmed) compact weapon icons with tiny mod-socket pips
    const weaponsStack = document.createElement('div');
    weaponsStack.className = 'kf-weapon-slots kf-interactive';
    weaponsStack.dataset.uiInteractive = 'true';

    const rows: HTMLElement[] = [];
    const thumbs: HTMLImageElement[] = [];
    const mods: HTMLElement[] = [];
    const heatTracks: HTMLElement[] = [];
    const heatFills: HTMLElement[] = [];
    const emptyLabels: HTMLElement[] = [];

    for (let s = 0; s < 2; s++) {
      const row = document.createElement('div');
      row.className = 'kf-weapon-chip';
      row.title = 'Click or press Q / 1 / 2 to swap weapon';
      row.addEventListener('click', () => {
        this.cb.onPlayUiClick();
        this.cb.onSwapWeapon();
      });

      const thumbWrap = document.createElement('div');
      thumbWrap.className = 'kf-weapon-chip-thumb';
      const thumbImg = document.createElement('img');
      thumbImg.width = 48;
      thumbImg.height = 24;
      thumbImg.className = 'kf-pixel-img';
      thumbImg.alt = '';
      const emptyLbl = document.createElement('span');
      emptyLbl.className = 'kf-weapon-chip-empty';
      emptyLbl.textContent = `[${s + 1}] —`;
      thumbWrap.append(thumbImg, emptyLbl);

      const metaCol = document.createElement('div');
      metaCol.className = 'kf-weapon-chip-meta';
      const modRow = document.createElement('div');
      modRow.className = 'kf-mod-pips';
      const heatTrack = document.createElement('div');
      heatTrack.className = 'kf-weapon-heat';
      heatTrack.style.display = 'none';
      const heatFill = document.createElement('div');
      heatFill.className = 'kf-weapon-heat-fill';
      heatTrack.appendChild(heatFill);
      metaCol.append(modRow, heatTrack);

      row.append(thumbWrap, metaCol);
      weaponsStack.appendChild(row);

      rows.push(row);
      thumbs.push(thumbImg);
      mods.push(modRow);
      heatTracks.push(heatTrack);
      heatFills.push(heatFill);
      emptyLabels.push(emptyLbl);
    }

    this.slotRows = [rows[0], rows[1]];
    this.slotThumbs = [thumbs[0], thumbs[1]];
    this.slotModPips = [mods[0], mods[1]];
    this.slotHeatTracks = [heatTracks[0], heatTracks[1]];
    this.slotHeatFills = [heatFills[0], heatFills[1]];
    this.slotEmptyLabels = [emptyLabels[0], emptyLabels[1]];

    tl.append(vitalsHead, this.ammoRow, weaponsStack);

    // ---- BOTTOM-LEFT: Minimal Diagonal Dash Chevrons + Slim Glowing Orange Power Bar ----
    const bl = document.createElement('div');
    bl.className = 'kf-hud-bl';

    const abilRow = document.createElement('div');
    abilRow.className = 'kf-ability-row';
    this.abilityPips = document.createElement('div');
    this.abilityPips.className = 'kf-dash-chevrons';
    this.abilityText = document.createElement('span');
    this.abilityText.className = 'kf-dash-hint';
    abilRow.append(this.abilityPips, this.abilityText);

    const powerRow = document.createElement('div');
    powerRow.className = 'kf-power-row';
    this.powerWrap = document.createElement('div');
    this.powerWrap.className = 'kf-power-track';
    this.powerFill = document.createElement('div');
    this.powerFill.className = 'kf-power-fill';
    this.powerWrap.appendChild(this.powerFill);
    this.powerText = document.createElement('span');
    this.powerText.className = 'kf-power-hint';
    powerRow.append(this.powerWrap, this.powerText);

    bl.append(abilRow, powerRow);

    // ---- TOP-RIGHT: Compact Gold Coin Counter + Stage/Foe Tag (Touch-Only Bench/Pause) ----
    const tr = document.createElement('div');
    tr.className = 'kf-hud-tr';

    const statusStrip = document.createElement('div');
    statusStrip.className = 'kf-hud-status-strip';

    const goldWrap = document.createElement('span');
    goldWrap.className = 'kf-hud-gold';
    const coinDot = document.createElement('span');
    coinDot.className = 'kf-coin-pip';
    this.goldValEl = document.createElement('strong');
    goldWrap.append(coinDot, this.goldValEl);

    const sep = document.createElement('span');
    sep.className = 'kf-hud-sep';
    sep.textContent = '·';

    this.stageTextEl = document.createElement('span');
    this.stageTextEl.className = 'kf-hud-stage';

    const sep2 = document.createElement('span');
    sep2.className = 'kf-hud-sep';
    sep2.textContent = '·';

    this.foesTextEl = document.createElement('span');
    this.foesTextEl.className = 'kf-hud-foes';

    statusStrip.append(goldWrap, sep, this.stageTextEl, sep2, this.foesTextEl);

    const trBtns = document.createElement('div');
    trBtns.className = 'kf-hud-touch-actions kf-interactive';
    trBtns.dataset.uiInteractive = 'true';
    trBtns.style.display = 'none';
    this.touchActionsRow = trBtns;

    const benchQuick = document.createElement('button');
    benchQuick.type = 'button';
    benchQuick.className = 'kf-btn kf-btn-sm';
    benchQuick.textContent = 'BENCH';
    benchQuick.dataset.testid = 'hud-workbench-btn';
    benchQuick.addEventListener('click', () => {
      this.cb.onPlayUiClick();
      this.cb.onOpenWorkbench();
    });
    this.benchQuickBtn = benchQuick;

    const pauseQuick = document.createElement('button');
    pauseQuick.type = 'button';
    pauseQuick.className = 'kf-btn kf-btn-sm';
    pauseQuick.textContent = 'PAUSE';
    pauseQuick.dataset.testid = 'hud-pause-btn';
    pauseQuick.addEventListener('click', () => {
      this.cb.onPlayUiClick();
      this.cb.onOpenPause();
    });
    this.pauseQuickBtn = pauseQuick;

    trBtns.append(benchQuick, pauseQuick);
    tr.append(statusStrip, trBtns);

    // ---- TOP-CENTER: High-Contrast Norse Iron-Framed Boss HP Bar & Freeze Storm ----
    const tc = document.createElement('div');
    tc.className = 'kf-hud-tc';

    this.bossBox = document.createElement('div');
    this.bossBox.className = 'kf-boss-bar-box';
    this.bossBox.style.display = 'none';
    this.bossBox.dataset.testid = 'boss-hp-bar';

    const bossHeader = document.createElement('div');
    bossHeader.className = 'kf-boss-title-row';
    this.bossNameEl = document.createElement('span');
    this.bossNameEl.className = 'kf-boss-name';
    this.bossPhasePill = document.createElement('span');
    this.bossPhasePill.className = 'kf-boss-phase-tag';
    bossHeader.append(this.bossNameEl, this.bossPhasePill);

    const bossTrack = document.createElement('div');
    bossTrack.className = 'kf-boss-track';
    this.bossHpTrail = document.createElement('div');
    this.bossHpTrail.className = 'kf-bar-trail';
    this.bossHpTrail.style.width = '100%';
    this.bossHpFill = document.createElement('div');
    this.bossHpFill.className = 'kf-bar-fill kf-boss-fill';
    const bossSeg = document.createElement('div');
    bossSeg.className = 'kf-bar-segments';
    this.bossHpText = document.createElement('div');
    this.bossHpText.className = 'kf-boss-hp-label';
    bossTrack.append(this.bossHpTrail, this.bossHpFill, bossSeg, this.bossHpText);
    this.bossBox.append(bossHeader, bossTrack);

    this.freezeBox = document.createElement('div');
    this.freezeBox.className = 'kf-freeze-bar-box';
    this.freezeBox.style.display = 'none';
    this.freezeBox.dataset.testid = 'freeze-storm-bar';
    this.freezeText = document.createElement('div');
    this.freezeText.className = 'kf-freeze-label';
    const freezeTrack = document.createElement('div');
    freezeTrack.className = 'kf-bar-track kf-bar-track-sm';
    this.freezeFill = document.createElement('div');
    this.freezeFill.className = 'kf-bar-fill';
    this.freezeFill.style.background = '#38e0ff';
    freezeTrack.appendChild(this.freezeFill);
    this.freezeBox.append(this.freezeText, freezeTrack);

    tc.append(this.bossBox, this.freezeBox);

    // ---- BOTTOM-CENTER: Sleek Auto-Fading Translucent Loki Strip & [E] Prompt ----
    const bc = document.createElement('div');
    bc.className = 'kf-hud-bc';

    this.lokiToastEl = document.createElement('div');
    this.lokiToastEl.className = 'kf-loki-toast';
    this.lokiToastEl.style.display = 'none';

    const lokiAvatar = document.createElement('div');
    lokiAvatar.className = 'kf-loki-toast-avatar';
    const lokiUrl = getLokiPortraitUrl(20);
    if (lokiUrl) {
      const lImg = document.createElement('img');
      lImg.src = lokiUrl;
      lImg.width = 20;
      lImg.height = 20;
      lImg.className = 'kf-pixel-img';
      lImg.alt = 'Loki';
      lokiAvatar.appendChild(lImg);
      this.lokiToastImg = lImg;
      this.lastLokiPreviewVersion = getSpritePreviewVersion();
    } else {
      lokiAvatar.textContent = 'L';
      this.lokiToastImg = null;
    }

    this.lokiToastText = document.createElement('span');
    this.lokiToastText.className = 'kf-loki-toast-text';
    this.lokiToastEl.append(lokiAvatar, this.lokiToastText);

    this.promptEl = document.createElement('div');
    this.promptEl.className = 'kf-interact-prompt';
    this.promptEl.style.display = 'none';

    bc.append(this.lokiToastEl, this.promptEl);

    // Dynamic Crosshair
    this.crosshairEl = document.createElement('div');
    this.crosshairEl.className = 'kf-crosshair';
    const core = document.createElement('div');
    core.className = 'kf-crosshair-core';
    this.crosshairEl.appendChild(core);

    this.root.append(tl, tr, tc, bl, bc);
    parent.append(this.root, this.crosshairEl);
  }

  public setVisible(visible: boolean): void {
    if (this.visible === visible) return;
    this.visible = visible;
    this.root.style.display = visible ? 'block' : 'none';
    if (!visible) {
      this.crosshairEl.classList.remove('visible');
      this.crosshairEl.classList.remove('hit');
    }
  }

  public update(
    state: SimState,
    cursor: { x: number; y: number; visible: boolean; isStickAim?: boolean; isStick?: boolean },
    showCrosshair: boolean,
    prompts?: GamepadGlyphSet,
    controllerStatus?: ControllerStatus,
  ): void {
    if (!this.visible) return;

    const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const activeDevice = controllerStatus?.activeDevice ?? 'keyboard';
    const showTouchButtons = Boolean(
      controllerStatus?.touchControlsVisible || activeDevice === 'touch',
    );
    if (showTouchButtons !== this.lastTouchVisible) {
      this.lastTouchVisible = showTouchButtons;
      this.touchActionsRow.style.display = showTouchButtons ? 'flex' : 'none';
      this.benchQuickBtn.textContent = 'BENCH';
      this.pauseQuickBtn.textContent = 'PAUSE';
    }

    const abilityTag =
      activeDevice === 'touch'
        ? ''
        : prompts
          ? compactAbilityTag(prompts.ability)
          : '[SPACE]';
    const powerKeyTag =
      activeDevice === 'touch'
        ? 'PWR'
        : prompts
          ? formatPromptTag(prompts.power)
          : '[Q]';
    const interactTag =
      activeDevice === 'touch'
        ? '[USE]'
        : prompts
          ? formatPromptTag(prompts.interact)
          : '[E]';

    const p = state.player;
    const outcast = getOutcastDef(p.outcastId);
    const node = getOverworldNode(state.currentNodeId);

    // Top-Left Portrait (memoized + active-pack version aware)
    const previewVer = getSpritePreviewVersion();
    if (this.lokiToastImg && previewVer !== this.lastLokiPreviewVersion) {
      this.lastLokiPreviewVersion = previewVer;
      const freshLoki = getLokiPortraitUrl(20);
      if (freshLoki) this.lokiToastImg.src = freshLoki;
    }
    const pSig = `${previewVer}|${p.outcastId}|${p.skinId}`;
    if (pSig !== this.lastPortraitSig) {
      this.lastPortraitSig = pSig;
      this.portraitBox.style.borderColor = outcast.accentColor;
      const url = getOutcastPortraitUrl(p.outcastId, p.skinId, 28);
      if (url) {
        this.portraitImg.src = url;
        this.portraitImg.style.display = 'block';
      } else {
        this.portraitImg.style.display = 'none';
      }
    }
    this.levelTag.textContent = `${p.level}`;

    // White-bordered segmented HP pill + delayed drain trail
    const hpPct = Math.max(0, Math.min(100, (p.hp / Math.max(1, p.maxHp)) * 100));
    this.hpFill.style.width = `${hpPct.toFixed(1)}%`;
    this.hpTrail.style.width = `${hpPct.toFixed(1)}%`;
    this.hpFill.style.background =
      hpPct <= 25
        ? 'linear-gradient(180deg, #ff4d6a 0%, #c81937 100%)'
        : hpPct <= 55
          ? 'linear-gradient(180deg, #ffb347 0%, #d96b14 100%)'
          : 'linear-gradient(180deg, #f24b59 0%, #bd1e31 100%)';
    this.hpText.textContent = `${Math.ceil(p.hp)}/${p.maxHp}${state.godMode ? ' GOD' : ''}`;
    this.tlStack.classList.toggle('kf-hud-damaged', p.hitFlashTicks > 0 || hpPct < this.lastPlayerHpPct - 0.5);
    this.lastPlayerHpPct = hpPct;

    if (p.maxShield > 0) {
      this.shieldWrap.style.display = 'block';
      const shPct = Math.max(0, Math.min(100, (p.shield / p.maxShield) * 100));
      this.shieldFill.style.width = `${shPct.toFixed(1)}%`;
      this.shieldText.textContent = `${Math.ceil(p.shield)}`;
    } else {
      this.shieldWrap.style.display = 'none';
    }

    const xpPct = Math.max(0, Math.min(100, (p.xp / Math.max(1, p.xpToNext)) * 100));
    this.xpFill.style.width = `${xpPct.toFixed(1)}%`;

    // Active ammo bar + large counter + 5 hairline reserve pips
    const activeWep = p.weapons[p.activeSlot];
    const activeAmmoType = activeWep ? getWeaponDef(activeWep.uniqueId).ammoType : 0;
    const isMelee = activeAmmoType === 0;
    const activeCount = p.ammo[activeAmmoType];
    const activeMax = Math.max(1, p.maxAmmo[activeAmmoType] || 1);
    const ammoPct = isMelee ? 100 : Math.max(0, Math.min(100, (activeCount / activeMax) * 100));
    const isLow = !isMelee && activeCount <= 10;
    this.ammoFill.style.width = `${ammoPct.toFixed(1)}%`;
    this.ammoRow.classList.toggle('melee', isMelee);
    this.ammoRow.classList.toggle('low', isLow);
    this.ammoCountEl.textContent = isMelee ? '∞' : String(activeCount);
    this.ammoTypeEl.textContent = AMMO_SHORT[activeAmmoType];
    for (let a = 1; a < 6; a++) {
      const pip = this.reservePips[a - 1];
      const cnt = p.ammo[a];
      pip.classList.toggle('active', a === activeAmmoType);
      pip.classList.toggle('empty', cnt <= 0);
      pip.title = `${AMMO_NAMES[a]}: ${cnt}`;
    }

    // Compact stacked weapon chips (active on top via CSS order)
    this.updateWeaponChip(0, p.weapons[0], p.activeSlot === 0);
    this.updateWeaponChip(1, p.weapons[1], p.activeSlot === 1);

    // Bottom-Left diagonal dash/ability chevrons + slim glowing orange Power charge bar
    const abilSig = `${p.abilityCharges}/${p.abilityMaxCharges}`;
    if (abilSig !== this.lastAbilitySig) {
      this.lastAbilitySig = abilSig;
      this.abilityPips.innerHTML = '';
      for (let i = 0; i < p.abilityMaxCharges; i++) {
        const chev = document.createElement('span');
        chev.className = i < p.abilityCharges ? 'kf-dash-chevron ready' : 'kf-dash-chevron';
        this.abilityPips.appendChild(chev);
      }
    }
    this.abilityText.textContent =
      p.abilityCharges > 0
        ? abilityTag
        : `${(p.abilityCooldown / 60).toFixed(1)}s`;

    const pwrRatio = Math.max(
      0,
      Math.min(1, p.powerCharge / Math.max(1, p.powerChargeRequired)),
    );
    this.powerFill.style.width = `${(pwrRatio * 100).toFixed(1)}%`;
    const pwrReady = pwrRatio >= 1;
    const pwrActive = p.powerActiveTicks > 0;
    this.powerWrap.classList.toggle('ready', pwrReady);
    this.powerWrap.classList.toggle('active', pwrActive);
    this.powerText.textContent = pwrActive
      ? `${(p.powerActiveTicks / 60).toFixed(1)}s`
      : pwrReady
        ? `${powerKeyTag} READY`
        : `${powerKeyTag} ${Math.floor(pwrRatio * 100)}%`;

    // Top-Right sleek gold + stage/foe tag
    this.goldValEl.textContent = `${p.gold}`;
    const loopTag = state.loopCount > 0 ? ` · L${state.loopCount}` : '';
    this.stageTextEl.textContent = `ACT ${state.act} · ${node.displayName}${loopTag}`;
    if (state.map.exitUnlocked) {
      this.foesTextEl.className = 'kf-hud-foes clear';
      this.foesTextEl.textContent = 'EXIT OPEN';
    } else {
      this.foesTextEl.className = 'kf-hud-foes';
      this.foesTextEl.textContent = `${state.enemies.length} FOES`;
    }

    // Top-Center Boss Phase 1 / Phase 2 Bar with high-contrast numerals
    const activeBoss = state.enemies.find((e) => e.isBoss && e.hp > 0);
    if (activeBoss && activeBoss.bossId) {
      const bDef = getBossDef(activeBoss.bossId);
      const isP2 = activeBoss.bossPhase === 2;
      this.bossBox.style.display = 'block';
      this.bossBox.classList.toggle('phase2', isP2);
      this.bossNameEl.textContent = isP2 ? bDef.phase2Name : bDef.phase1Name;
      this.bossPhasePill.textContent = isP2 ? 'II' : 'I';
      const bPct = Math.max(0, Math.min(100, (activeBoss.hp / Math.max(1, activeBoss.maxHp)) * 100));
      if (this.lastBossId !== activeBoss.id || bPct > this.lastBossHpPct + 10) {
        this.bossHpTrail.style.transition = 'none';
        this.bossHpTrail.style.width = `${bPct.toFixed(1)}%`;
        void this.bossHpTrail.offsetWidth;
        this.bossHpTrail.style.transition = '';
      } else {
        this.bossHpTrail.style.width = `${bPct.toFixed(1)}%`;
      }
      this.lastBossId = activeBoss.id;
      this.lastBossHpPct = bPct;
      this.bossHpFill.style.width = `${bPct.toFixed(1)}%`;
      this.bossHpFill.style.background = isP2
        ? `linear-gradient(180deg, ${bDef.phase2Color} 0%, #8f141e 100%)`
        : `linear-gradient(180deg, ${bDef.accentColor} 0%, #3a5c14 100%)`;
      this.bossHpText.textContent = `${Math.ceil(activeBoss.hp)} / ${activeBoss.maxHp}`;
    } else {
      this.bossBox.style.display = 'none';
      this.lastBossId = -1;
    }

    // Freeze Storm Warning Meter
    const fs = state.freezeStorm;
    const warnRatio = fs.timerTicks / Math.max(1, fs.thresholdTicks);
    if (fs.active || fs.intensity > 0 || fs.warningShown || warnRatio >= 0.65) {
      this.freezeBox.style.display = 'flex';
      const pct = fs.active ? Math.max(10, fs.intensity * 100) : Math.min(100, warnRatio * 100);
      this.freezeFill.style.width = `${pct.toFixed(1)}%`;
      this.freezeText.textContent = fs.active
        ? `FIMBULWINTER · ${fs.crystals.length} CRYSTAL(S) · ${Math.round(fs.intensity * 100)}%`
        : 'FIMBULWINTER APPROACHING';
    } else {
      this.freezeBox.style.display = 'none';
    }

    // Sleek auto-fading Loki dialogue strip
    if (state.lokiToast && state.lokiToast.ticksLeft > 0) {
      const fade = Math.min(1, state.lokiToast.ticksLeft / LOKI_FADE_TICKS);
      this.lokiToastEl.style.display = 'flex';
      this.lokiToastEl.style.opacity = fade.toFixed(2);
      if (this.lokiToastText.textContent !== state.lokiToast.text) {
        this.lokiToastText.textContent = state.lokiToast.text;
      }
    } else {
      this.lokiToastEl.style.display = 'none';
      if (this.lokiToastText.textContent) {
        this.lokiToastText.textContent = '';
      }
    }

    // Contextual Interact Pickup / Exit Prompt
    let promptText = '';
    if (state.map.exitUnlocked && Math.hypot(p.x - state.map.exitX, p.y - state.map.exitY) <= 44) {
      promptText = `${interactTag} ENTER BIFROST → OVERWORLD`;
    } else {
      for (let i = 0; i < state.pickups.length; i++) {
        const pk = state.pickups[i];
        if (pk.kind === 'weapon' && pk.weaponUniqueId !== undefined) {
          if (Math.hypot(pk.x - p.x, pk.y - p.y) <= p.radius + 24) {
            const wDef = getWeaponDef(pk.weaponUniqueId);
            promptText = `${interactTag} EQUIP ${wDef.name} (T${wDef.weaponTier})`;
            break;
          }
        }
      }
    }

    if (promptText) {
      this.promptEl.style.display = 'block';
      this.promptEl.textContent = promptText;
    } else {
      this.promptEl.style.display = 'none';
    }

    // Hitmarker flash on shotsHit increment
    if (p.shotsHit > this.lastShotsHit) {
      this.hitMarkerUntilMs = nowMs + 95;
    }
    this.lastShotsHit = p.shotsHit;

    // Dynamic Crosshair / Twin-Stick Projected Aim Reticle
    const isStickAim = Boolean(
      cursor.isStickAim ||
        cursor.isStick ||
        activeDevice === 'gamepad' ||
        activeDevice === 'touch',
    );
    if (showCrosshair && cursor.visible) {
      const wepDef = activeWep ? getWeaponDef(activeWep.uniqueId) : null;
      this.crosshairEl.classList.add('visible');
      this.crosshairEl.classList.toggle('kf-crosshair-stick', isStickAim);
      this.crosshairEl.classList.toggle('hit', nowMs < this.hitMarkerUntilMs);
      this.crosshairEl.style.left = `${cursor.x}px`;
      this.crosshairEl.style.top = `${cursor.y}px`;
      this.crosshairEl.style.color = wepDef?.crosshairColor || '#38e0ff';
      const recoilScale = activeWep ? 1 + Math.min(0.4, Math.abs(activeWep.recoilOffset) * 0.04) : 1;
      this.crosshairEl.style.transform = `scale(${recoilScale.toFixed(2)})`;
    } else {
      this.crosshairEl.classList.remove('visible');
      this.crosshairEl.classList.remove('kf-crosshair-stick');
      this.crosshairEl.classList.remove('hit');
    }
  }

  private updateWeaponChip(
    slot: 0 | 1,
    inst: WeaponInstance | null,
    isActive: boolean,
  ): void {
    const row = this.slotRows[slot];
    row.classList.toggle('active', isActive);
    row.classList.toggle('secondary', !isActive);
    row.classList.toggle('golden', Boolean(inst?.golden));

    if (!inst) {
      row.style.borderLeftColor = 'rgba(180, 198, 220, 0.25)';
      row.title = `Slot ${slot + 1} empty`;
      this.slotEmptyLabels[slot].style.display = 'inline';
      this.slotHeatTracks[slot].style.display = 'none';
      if (this.lastWeaponThumbSigs[slot] !== 'empty') {
        this.lastWeaponThumbSigs[slot] = 'empty';
        this.slotThumbs[slot].style.display = 'none';
      }
      if (this.lastModSigs[slot] !== 'empty') {
        this.lastModSigs[slot] = 'empty';
        this.slotModPips[slot].innerHTML = '';
      }
      return;
    }

    const def = getWeaponDef(inst.uniqueId);
    const tierCol = inst.golden ? '#ffd257' : (TIER_COLORS[def.weaponTier] ?? '#eef4fc');
    row.style.borderLeftColor = isActive ? tierCol : 'rgba(180, 198, 220, 0.35)';
    row.title = `[${slot + 1}] ${def.name} (T${def.weaponTier}) — click to swap`;
    this.slotEmptyLabels[slot].style.display = 'none';

    const thumbSig = `${getSpritePreviewVersion()}|${inst.uniqueId}|${inst.golden ? 'g' : 'n'}`;
    if (thumbSig !== this.lastWeaponThumbSigs[slot]) {
      this.lastWeaponThumbSigs[slot] = thumbSig;
      const url = getWeaponThumbUrl(
        def.ammoType,
        def.class,
        def.uniqueId,
        inst.golden,
        48,
        24,
        def.spriteKey,
        def.spriteId,
      );
      if (url) {
        this.slotThumbs[slot].src = url;
        this.slotThumbs[slot].style.display = 'block';
      } else {
        this.slotThumbs[slot].style.display = 'none';
      }
    }

    const heatPct = Math.max(0, Math.min(100, inst.overheat * 100));
    if (heatPct > 1 || inst.overheatedLockTicks > 0) {
      this.slotHeatTracks[slot].style.display = 'block';
      this.slotHeatFills[slot].style.width = `${heatPct.toFixed(0)}%`;
      this.slotHeatFills[slot].style.background =
        inst.overheatedLockTicks > 0 ? '#ff3d5e' : heatPct > 70 ? '#ff6d00' : '#ffb347';
    } else {
      this.slotHeatTracks[slot].style.display = 'none';
    }

    const modSig = inst.mods.join(',');
    if (modSig !== this.lastModSigs[slot]) {
      this.lastModSigs[slot] = modSig;
      this.slotModPips[slot].innerHTML = '';
      for (const modId of inst.mods) {
        const mDef = getModDef(modId);
        const pip = document.createElement('span');
        pip.className = 'kf-mod-pip';
        pip.style.background = mDef.accentColor;
        pip.title = mDef.name;
        this.slotModPips[slot].appendChild(pip);
      }
    }
  }

  public dispose(): void {
    this.root.remove();
    this.crosshairEl.remove();
  }
}
