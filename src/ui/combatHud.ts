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
  getWeaponAmmoLabel,
  getWeaponDef,
  weaponReflectsProjectiles,
} from '../data/index.js';
import type { GamepadGlyphSet, WorldToScreenFn } from '../input/index.js';
import {
  EXIT_INTERACT_RADIUS,
  STAGE_BANNER_DURATION_TICKS,
  computeModAttachPreview,
  computeWeaponComparison,
  findNearestFloorInteractable,
  getWeaponModLimit,
  isNextWaveInteractPreferred,
} from '../sim/index.js';
import {
  getModCategoryVisual,
  renderModCategoryBadge,
  renderModCategoryEmblem,
} from './icons.js';
import {
  getLokiPortraitUrl,
  getOutcastPortraitUrl,
  getPickupSpriteUrl,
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
export const AREA_CLEAR_BANNER_HOLD_MS = 2200;
export const AREA_CLEAR_BANNER_FADE_MS = 450;

export interface HudObstacleRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/**
 * Places a world-anchored combat HUD card (Ground Loot Comparison Card or Detach Bar)
 * inside the viewport while staying cleanly clear of every visible HUD bar (Top-Left
 * vitals/weapons, Top-Right gold/stage/foes strip, Top-Center Boss HP bar, Freeze Storm,
 * and Bottom-Left ability/power gauges). Flips cleanly below the pickup when near the
 * top edge of the viewport instead of clamping over the top HUD.
 */
export function computeHudSafeCardPosition(
  anchorX: number,
  aboveBottomY: number,
  belowTopY: number,
  width: number,
  height: number,
  viewportW: number,
  viewportH: number,
  obstacles: readonly HudObstacleRect[],
  pad = 12,
  gap = 8,
): { left: number; top: number } {
  const maxLeft = Math.max(pad, viewportW - width - pad);
  const maxTop = Math.max(pad, viewportH - height - pad);
  const clampX = (x: number): number => Math.max(pad, Math.min(maxLeft, x));
  const clampY = (y: number): number => Math.max(pad, Math.min(maxTop, y));

  const overlapArea = (left: number, top: number): number => {
    const right = left + width;
    const bottom = top + height;
    let total = 0;
    for (let i = 0; i < obstacles.length; i++) {
      const o = obstacles[i];
      const ox = Math.max(0, Math.min(right, o.right + gap) - Math.max(left, o.left - gap));
      if (ox <= 0) continue;
      const oy = Math.max(0, Math.min(bottom, o.bottom + gap) - Math.max(top, o.top - gap));
      if (oy > 0) total += ox * oy;
    }
    return total;
  };

  const baseLeft = clampX(anchorX - width * 0.5);
  const rawAboveTop = aboveBottomY - height;
  const candidates: Array<{ left: number; top: number }> = [];

  // 1. Preferred: directly above the pickup when inside viewport
  if (rawAboveTop >= pad && rawAboveTop <= maxTop) {
    candidates.push({ left: baseLeft, top: rawAboveTop });
  }

  // 2. Flip cleanly below the pickup when near top HUD bars
  if (belowTopY >= pad && belowTopY <= maxTop) {
    candidates.push({ left: baseLeft, top: belowTopY });
  }

  // 3. Shift just below any overlapping top-half HUD obstacle
  let topClearY = pad;
  for (let i = 0; i < obstacles.length; i++) {
    const o = obstacles[i];
    if (o.top < viewportH * 0.5 && baseLeft + width > o.left - gap && baseLeft < o.right + gap) {
      topClearY = Math.max(topClearY, o.bottom + gap);
    }
  }
  candidates.push({ left: baseLeft, top: clampY(Math.max(topClearY, rawAboveTop)) });

  // 4. Side-step horizontally past corner HUD obstacles (e.g. top-left vitals or top-right status bar)
  const midY = clampY((aboveBottomY + belowTopY) * 0.5 - height * 0.5);
  for (let i = 0; i < obstacles.length; i++) {
    const o = obstacles[i];
    if (o.right + gap + width <= viewportW - pad) {
      candidates.push({ left: clampX(o.right + gap), top: clampY(Math.max(pad, rawAboveTop)) });
      candidates.push({ left: clampX(o.right + gap), top: midY });
    }
    if (o.left - gap - width >= pad) {
      candidates.push({ left: clampX(o.left - gap - width), top: clampY(Math.max(pad, rawAboveTop)) });
      candidates.push({ left: clampX(o.left - gap - width), top: midY });
    }
  }

  // 5. Fallback clamped positions
  candidates.push({ left: baseLeft, top: clampY(rawAboveTop) });
  candidates.push({ left: baseLeft, top: clampY(belowTopY) });

  let best = candidates[0] ?? { left: baseLeft, top: clampY(rawAboveTop) };
  let bestScore = Infinity;
  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    const area = overlapArea(c.left, c.top);
    if (area === 0) {
      return c;
    }
    const dist = Math.hypot(c.left - baseLeft, c.top - clampY(rawAboveTop));
    const score = area * 1000 + dist;
    if (score < bestScore) {
      bestScore = score;
      best = c;
    }
  }
  return best;
}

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
  private readonly goldIconImg: HTMLImageElement | null;
  private readonly goldValEl: HTMLElement;
  private readonly stageTextEl: HTMLElement;
  private readonly foesTextEl: HTMLElement;
  private readonly touchActionsRow: HTMLElement;
  private readonly benchQuickBtn: HTMLButtonElement;
  private readonly pauseQuickBtn: HTMLButtonElement;
  private readonly trStack: HTMLElement;
  private readonly blStack: HTMLElement;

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
  private readonly clearBannerEl: HTMLElement;
  private readonly clearBannerTitle: HTMLElement;
  private readonly clearBannerSub: HTMLElement;
  private readonly stageIntroEl: HTMLElement;
  private readonly stageIntroActEl: HTMLElement;
  private readonly stageIntroTitleEl: HTMLElement;
  private readonly exitIrisEl: HTMLElement;
  private readonly exitIrisTop: HTMLElement;
  private readonly exitIrisBottom: HTMLElement;
  private readonly exitIrisSeam: HTMLElement;
  private lastExitRoomKey = '';
  private lastExitUnlocked = false;
  private clearBannerUntilMs = 0;
  private lastBossPhase: 0 | 1 | 2 = 0;

  // Bottom-Center translucent auto-fading Loki strip & interact prompt
  private readonly lokiToastEl: HTMLElement;
  private readonly lokiToastImg: HTMLImageElement | null;
  private readonly lokiToastText: HTMLElement;
  private readonly promptEl: HTMLElement;
  private readonly groundCardEl: HTMLElement;
  private readonly detachBarEl: HTMLElement;
  private readonly detachLabelEl: HTMLElement;
  private readonly detachFillEl: HTMLElement;
  private lastGroundCardSig = '';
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
    this.blStack = bl;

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
    this.trStack = tr;

    const statusStrip = document.createElement('div');
    statusStrip.className = 'kf-hud-status-strip';

    const goldWrap = document.createElement('span');
    goldWrap.className = 'kf-hud-gold';
    const coinImg = document.createElement('img');
    coinImg.width = 16;
    coinImg.height = 16;
    coinImg.className = 'kf-pixel-img kf-hud-coin-img';
    coinImg.alt = '';
    const initCoinUrl = getPickupSpriteUrl('pickup_gold', 16);
    if (initCoinUrl) {
      coinImg.src = initCoinUrl;
      this.goldIconImg = coinImg;
      goldWrap.appendChild(coinImg);
    } else {
      const coinDot = document.createElement('span');
      coinDot.className = 'kf-coin-pip';
      this.goldIconImg = null;
      goldWrap.appendChild(coinDot);
    }
    this.goldValEl = document.createElement('strong');
    goldWrap.appendChild(this.goldValEl);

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

    this.clearBannerEl = document.createElement('div');
    this.clearBannerEl.className = 'kf-area-clear-banner';
    this.clearBannerEl.dataset.testid = 'area-clear-banner';
    this.clearBannerEl.style.display = 'none';
    this.clearBannerTitle = document.createElement('div');
    this.clearBannerTitle.className = 'kf-area-clear-title';
    this.clearBannerSub = document.createElement('div');
    this.clearBannerSub.className = 'kf-area-clear-sub';
    this.clearBannerEl.append(this.clearBannerTitle, this.clearBannerSub);

    tc.append(this.bossBox, this.freezeBox, this.clearBannerEl);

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

    // World-anchored inline ground weapon / loose mod comparison card
    this.groundCardEl = document.createElement('div');
    this.groundCardEl.className = 'kf-ground-card';
    this.groundCardEl.dataset.testid = 'ground-pickup-card';
    this.groundCardEl.style.display = 'none';

    // Overhead hold-to-detach ([F]) progress bar
    this.detachBarEl = document.createElement('div');
    this.detachBarEl.className = 'kf-detach-bar';
    this.detachBarEl.dataset.testid = 'mod-detach-bar';
    this.detachBarEl.style.display = 'none';
    this.detachLabelEl = document.createElement('div');
    this.detachLabelEl.className = 'kf-detach-label';
    const detachTrack = document.createElement('div');
    detachTrack.className = 'kf-detach-track';
    this.detachFillEl = document.createElement('div');
    this.detachFillEl.className = 'kf-detach-fill';
    detachTrack.appendChild(this.detachFillEl);
    this.detachBarEl.append(this.detachLabelEl, detachTrack);

    // Centered upper-third Bifrost Stage Intro Banner (ACT I · BANDIT CANYON)
    this.stageIntroEl = document.createElement('div');
    this.stageIntroEl.className = 'kf-stage-intro-banner';
    this.stageIntroEl.dataset.testid = 'stage-intro-banner';
    this.stageIntroEl.style.display = 'none';
    const introRuleL = document.createElement('span');
    introRuleL.className = 'kf-stage-intro-rule';
    const introRuleR = document.createElement('span');
    introRuleR.className = 'kf-stage-intro-rule';
    const introTextWrap = document.createElement('div');
    introTextWrap.className = 'kf-stage-intro-text';
    this.stageIntroActEl = document.createElement('span');
    this.stageIntroActEl.className = 'kf-stage-intro-act';
    const introDot = document.createElement('span');
    introDot.className = 'kf-stage-intro-dot';
    introDot.textContent = '·';
    this.stageIntroTitleEl = document.createElement('span');
    this.stageIntroTitleEl.className = 'kf-stage-intro-title';
    introTextWrap.append(this.stageIntroActEl, introDot, this.stageIntroTitleEl);
    this.stageIntroEl.append(introRuleL, introTextWrap, introRuleR);

    // Horizontal letterbox iris wipe during deliberate floor-hatch descent (`port_out`)
    this.exitIrisEl = document.createElement('div');
    this.exitIrisEl.className = 'kf-exit-iris';
    this.exitIrisEl.dataset.testid = 'exit-iris-wipe';
    this.exitIrisEl.style.display = 'none';
    this.exitIrisTop = document.createElement('div');
    this.exitIrisTop.className = 'kf-exit-iris-blade top';
    this.exitIrisBottom = document.createElement('div');
    this.exitIrisBottom.className = 'kf-exit-iris-blade bottom';
    this.exitIrisSeam = document.createElement('div');
    this.exitIrisSeam.className = 'kf-exit-iris-seam';
    this.exitIrisEl.append(this.exitIrisTop, this.exitIrisBottom, this.exitIrisSeam);

    // Dynamic Crosshair
    this.crosshairEl = document.createElement('div');
    this.crosshairEl.className = 'kf-crosshair';
    const core = document.createElement('div');
    core.className = 'kf-crosshair-core';
    this.crosshairEl.appendChild(core);

    this.root.append(tl, tr, tc, bl, bc, this.stageIntroEl, this.groundCardEl, this.detachBarEl, this.exitIrisEl);
    parent.append(this.root, this.crosshairEl);
  }

  public setVisible(visible: boolean): void {
    if (this.visible === visible) return;
    this.visible = visible;
    this.root.style.display = visible ? 'block' : 'none';
    if (!visible) {
      this.crosshairEl.classList.remove('visible');
      this.crosshairEl.classList.remove('hit');
      this.groundCardEl.style.display = 'none';
      this.detachBarEl.style.display = 'none';
      this.clearBannerEl.style.display = 'none';
      this.clearBannerUntilMs = 0;
      this.stageIntroEl.style.display = 'none';
      this.exitIrisEl.style.display = 'none';
      this.lastGroundCardSig = '';
    }
  }

  public update(
    state: SimState,
    cursor: { x: number; y: number; visible: boolean; isStickAim?: boolean; isStick?: boolean },
    showCrosshair: boolean,
    prompts?: GamepadGlyphSet,
    controllerStatus?: ControllerStatus,
    worldToScreen?: WorldToScreenFn,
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
    const detachTag =
      activeDevice === 'touch'
        ? '[DETACH]'
        : activeDevice === 'gamepad' && prompts
          ? formatPromptTag(prompts.detachMod)
          : `HOLD ${prompts ? formatPromptTag(prompts.detachMod) : '[F]'}`;
    const benchTag =
      activeDevice === 'touch'
        ? '[BENCH]'
        : prompts
          ? formatPromptTag(prompts.workbench)
          : '[TAB]';

    const p = state.player;
    const outcast = getOutcastDef(p.outcastId);
    const node = getOverworldNode(state.currentNodeId);

    // Top-Left Portrait (memoized + active-pack version aware)
    const previewVer = getSpritePreviewVersion();
    if (previewVer !== this.lastLokiPreviewVersion) {
      this.lastLokiPreviewVersion = previewVer;
      if (this.lokiToastImg) {
        const freshLoki = getLokiPortraitUrl(20);
        if (freshLoki) this.lokiToastImg.src = freshLoki;
      }
      if (this.goldIconImg) {
        const freshCoin = getPickupSpriteUrl('pickup_gold', 16);
        if (freshCoin) this.goldIconImg.src = freshCoin;
      }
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
    const activeDef = activeWep ? getWeaponDef(activeWep.uniqueId) : null;
    const activeAmmoType = activeDef ? activeDef.ammoType : 0;
    const isUnlimited = activeAmmoType === 0;
    const activeCount = p.ammo[activeAmmoType];
    const activeMax = Math.max(1, p.maxAmmo[activeAmmoType] || 1);
    const ammoPct = isUnlimited ? 100 : Math.max(0, Math.min(100, (activeCount / activeMax) * 100));
    const isLow = !isUnlimited && activeCount <= 10;
    this.ammoFill.style.width = `${ammoPct.toFixed(1)}%`;
    this.ammoRow.classList.toggle('melee', isUnlimited);
    this.ammoRow.classList.toggle('low', isLow);
    this.ammoCountEl.textContent = isUnlimited ? '∞' : String(activeCount);
    this.ammoTypeEl.textContent = activeDef ? getWeaponAmmoLabel(activeDef, true) : 'MEL';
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

    // Top-Right sleek gold + stage/foe tag (with Arena / Infinite wave telemetry)
    this.goldValEl.textContent = `${p.gold}`;
    const loopTag = state.loopCount > 0 ? ` · L${state.loopCount}` : '';
    const ws = state.waveState;
    const waveTag =
      ws?.mode === 'arena'
        ? ` · WAVE ${ws.wave}/${ws.maxWaves ?? 3}`
        : ws?.mode === 'infinite'
          ? ` · WAVE ${ws.wave} (${Math.round(ws.goldMult * 100)}%G)`
          : '';
    this.stageTextEl.textContent = `ACT ${state.act} · ${node.displayName}${waveTag}${loopTag}`;
    const isTrainingNode = node.nodeType === 'training';
    let livingFoes = 0;
    for (let i = 0; i < state.enemies.length; i++) {
      if (state.enemies[i].hp > 0) livingFoes += 1;
    }
    if (node.nodeType === 'shrine') {
      this.foesTextEl.className = 'kf-hud-foes clear';
      this.foesTextEl.textContent = state.shrineState?.resolved
        ? 'ALTAR CLAIMED · EXIT OPEN'
        : 'NORSE SHRINE · [E]';
    } else if (ws?.mode === 'infinite' && ws.awaitingNextWave && state.map.exitUnlocked) {
      this.foesTextEl.className = 'kf-hud-foes clear';
      this.foesTextEl.textContent = `WAVE ${ws.wave} CLEAR · EXTRACT OR STAY`;
    } else if (ws?.mode === 'arena' && ws.intermissionTicks > 0) {
      this.foesTextEl.className = 'kf-hud-foes clear';
      this.foesTextEl.textContent = `WAVE ${ws.wave + 1}/${ws.maxWaves ?? 3} INCOMING`;
    } else if (state.map.exitUnlocked) {
      this.foesTextEl.className = 'kf-hud-foes clear';
      this.foesTextEl.textContent =
        state.map.exitKind === 'end_run'
          ? 'END RUN OPEN'
          : isTrainingNode
            ? 'TRAINING CLEAR'
            : 'EXIT OPEN';
    } else if (isTrainingNode) {
      const totalTargets = Math.max(livingFoes, state.trainingTargetTotal ?? livingFoes);
      const clearedTargets = Math.max(0, totalTargets - livingFoes);
      this.foesTextEl.className = livingFoes > 0 && livingFoes <= 3 ? 'kf-hud-foes low-foes' : 'kf-hud-foes';
      this.foesTextEl.textContent = `TARGETS ${clearedTargets}/${totalTargets}`;
    } else {
      this.foesTextEl.className = livingFoes > 0 && livingFoes <= 3 ? 'kf-hud-foes low-foes' : 'kf-hud-foes';
      this.foesTextEl.textContent = livingFoes === 1 ? '1 FOE' : `${livingFoes} FOES`;
    }

    // Celebratory AREA CLEAR! / TRAINING COMPLETE! / LEVEL CLEAR! banner (2.2s full hold + 0.45s fade)
    const roomKey = `${state.currentNodeId}:${state.map.width}x${state.map.height}`;
    if (roomKey !== this.lastExitRoomKey) {
      this.lastExitRoomKey = roomKey;
      this.lastExitUnlocked = state.map.exitUnlocked;
      this.clearBannerUntilMs = 0;
    } else if (!this.lastExitUnlocked && state.map.exitUnlocked) {
      this.lastExitUnlocked = true;
      const isBossNode = node.nodeType === 'boss' || state.map.exitKind === 'end_run';
      const isInfiniteClear = ws?.mode === 'infinite';
      const isArenaClear = ws?.mode === 'arena';
      this.clearBannerTitle.textContent = isBossNode
        ? 'LEVEL CLEAR!'
        : isTrainingNode
          ? 'TRAINING COMPLETE!'
          : isInfiniteClear && ws
            ? `WAVE ${ws.wave} CLEAR!`
            : isArenaClear
              ? 'ARENA CHAMPION!'
              : 'AREA CLEAR!';
      this.clearBannerSub.textContent =
        state.map.exitKind === 'end_run'
          ? '· END RUN HATCH OPEN ·'
          : isTrainingNode
            ? '· EMERALD HATCH OPEN · RETURN TO HUB ·'
            : isInfiniteClear && ws
              ? `· EXTRACT HATCH OPEN · OR TRIGGER WAVE ${ws.wave + 1} ·`
              : isArenaClear
                ? '· HIGH-TIER SPOILS DROPPED · EXIT OPEN ·'
                : '· EMERALD HATCH OPEN ·';
      this.clearBannerEl.classList.remove('pop');
      void this.clearBannerEl.offsetWidth;
      this.clearBannerEl.classList.add('pop');
      this.clearBannerUntilMs = nowMs + AREA_CLEAR_BANNER_HOLD_MS + AREA_CLEAR_BANNER_FADE_MS;
    }
    if (nowMs < this.clearBannerUntilMs) {
      this.clearBannerEl.style.display = 'flex';
      const remainingMs = this.clearBannerUntilMs - nowMs;
      const opacity = remainingMs > AREA_CLEAR_BANNER_FADE_MS ? 1 : remainingMs / AREA_CLEAR_BANNER_FADE_MS;
      this.clearBannerEl.style.opacity = Math.min(1, Math.max(0, opacity)).toFixed(2);
    } else if (this.clearBannerEl.style.display !== 'none') {
      this.clearBannerEl.style.display = 'none';
      this.clearBannerEl.classList.remove('pop');
    }

    // Deterministic centered Stage / Wave Banner driven by sim `stageBannerTicks` or `waveState.bannerTicks`
    const bannerTicks = state.stageBannerTicks ?? 0;
    const bannerTitle = state.stageBannerTitle ?? '';
    const waveBannerTicks = ws?.bannerTicks ?? 0;
    const waveBannerText = ws?.bannerText ?? '';
    if (state.screenMode === 'combat' && bannerTicks > 0 && bannerTitle) {
      const totalBanner = STAGE_BANNER_DURATION_TICKS;
      const elapsed = totalBanner - bannerTicks;
      const inT = Math.max(0, Math.min(1, elapsed / 12));
      const outT = Math.max(0, Math.min(1, bannerTicks / 28));
      const opacity = Math.min(inT, outT);
      const slideY = Math.round((1 - inT) * -12 + (1 - outT) * -6);
      const actLabel = state.stageBannerActLabel || `ACT ${state.act}`;
      if (this.stageIntroActEl.textContent !== actLabel) {
        this.stageIntroActEl.textContent = actLabel;
      }
      if (this.stageIntroTitleEl.textContent !== bannerTitle) {
        this.stageIntroTitleEl.textContent = bannerTitle;
      }
      this.stageIntroEl.style.display = 'flex';
      this.stageIntroEl.style.opacity = opacity.toFixed(2);
      this.stageIntroEl.style.transform = `translate3d(-50%, ${slideY}px, 0)`;
    } else if (
      state.screenMode === 'combat' &&
      ws &&
      waveBannerTicks > 0 &&
      waveBannerText &&
      nowMs >= this.clearBannerUntilMs
    ) {
      const opacity = Math.max(0, Math.min(1, waveBannerTicks / 24));
      const subLabel =
        ws.mode === 'arena'
          ? `ARENA GAUNTLET · ACT ${state.act}`
          : `ENDLESS SURVIVAL · ${Math.round(ws.goldMult * 100)}% GOLD`;
      if (this.stageIntroActEl.textContent !== subLabel) {
        this.stageIntroActEl.textContent = subLabel;
      }
      if (this.stageIntroTitleEl.textContent !== waveBannerText) {
        this.stageIntroTitleEl.textContent = waveBannerText;
      }
      this.stageIntroEl.style.display = 'flex';
      this.stageIntroEl.style.opacity = opacity.toFixed(2);
      this.stageIntroEl.style.transform = 'translate3d(-50%, 0px, 0)';
    } else if (this.stageIntroEl.style.display !== 'none') {
      this.stageIntroEl.style.display = 'none';
    }

    // Horizontal letterbox iris wipe synced to `roomTransition.phase === 'port_out'`
    const rt = state.roomTransition;
    if (state.screenMode === 'combat' && rt?.phase === 'port_out') {
      const rawT = Math.max(0, Math.min(1, rt.ticksElapsed / Math.max(1, rt.durationTicks)));
      const eased = rawT < 0.2 ? (rawT / 0.2) * 0.14 : 0.14 + Math.pow((rawT - 0.2) / 0.8, 1.55) * 0.86;
      const bladePct = (eased * 50.5).toFixed(2);
      this.exitIrisEl.style.display = 'block';
      this.exitIrisTop.style.height = `${bladePct}%`;
      this.exitIrisBottom.style.height = `${bladePct}%`;
      this.exitIrisSeam.style.opacity = rawT > 0.55 ? Math.min(1, (rawT - 0.55) * 2.8).toFixed(2) : '0';
    } else if (this.exitIrisEl.style.display !== 'none') {
      this.exitIrisEl.style.display = 'none';
    }

    // Top-Center Boss Phase 1 / Phase 2 Bar with riveted iron frame & flip flare
    const activeBoss = state.enemies.find((e) => e.isBoss && e.hp > 0);
    if (activeBoss && activeBoss.bossId) {
      const bDef = getBossDef(activeBoss.bossId);
      const isP2 = activeBoss.bossPhase === 2;
      const isKrunked = activeBoss.bossId === 'krunked';
      this.bossBox.style.display = 'block';
      this.bossBox.classList.toggle('phase2', isP2);
      this.bossBox.classList.toggle('krunked', isKrunked);
      if (this.lastBossId === activeBoss.id && this.lastBossPhase === 1 && activeBoss.bossPhase === 2) {
        this.bossBox.classList.remove('phase-flip');
        void this.bossBox.offsetWidth;
        this.bossBox.classList.add('phase-flip');
      }
      this.lastBossPhase = activeBoss.bossPhase;
      this.bossNameEl.textContent = isP2 ? bDef.phase2Name : bDef.phase1Name;
      this.bossPhasePill.textContent = isP2 ? '[II]' : '[I]';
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
        ? isKrunked
          ? 'linear-gradient(180deg, #ff3b74 0%, #c90f3d 58%, #6d0622 100%)'
          : `linear-gradient(180deg, ${bDef.phase2Color} 0%, #8f141e 100%)`
        : isKrunked
          ? 'linear-gradient(180deg, #ffe26a 0%, #e09619 60%, #7d4a07 100%)'
          : `linear-gradient(180deg, ${bDef.accentColor} 0%, #3a5c14 100%)`;
      this.bossHpText.textContent = `${Math.ceil(activeBoss.hp)} / ${activeBoss.maxHp}`;
    } else {
      this.bossBox.style.display = 'none';
      this.bossBox.classList.remove('krunked', 'phase-flip');
      this.lastBossId = -1;
      this.lastBossPhase = 0;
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

    // Inline World-Anchored Ground Weapon / Loose Mod Comparison Card
    const nearestFloor = findNearestFloorInteractable(state);
    const showingGroundCard = this.updateGroundComparisonCard(
      state,
      nearestFloor,
      interactTag,
      detachTag,
      benchTag,
      previewVer,
      worldToScreen,
    );

    // Overhead Hold-to-Detach ([F]) Progress Bar
    this.updateDetachProgressBar(state, worldToScreen);

    // Contextual Exit / Infinite Next-Wave / Shrine Altar Prompt
    let promptText = '';
    const nearHubReturn =
      state.map.hubReturnX !== undefined &&
      state.map.hubReturnY !== undefined &&
      Math.hypot(p.x - state.map.hubReturnX, p.y - state.map.hubReturnY) <= EXIT_INTERACT_RADIUS;
    const nearShrineAltar =
      state.shrineState &&
      !state.shrineState.resolved &&
      !state.shrineState.modalOpen &&
      Math.hypot(p.x - state.shrineState.altarX, p.y - state.shrineState.altarY) <= 44;
    const nearNextWaveAltar = Boolean(ws && isNextWaveInteractPreferred(state));
    if (!showingGroundCard && nearShrineAltar) {
      promptText = `${interactTag} COMMUNE WITH NORSE SHRINE ALTAR`;
    } else if (!showingGroundCard && nearNextWaveAltar && ws) {
      const nextMult = Math.round((1 + ws.wave * 0.25) * 100);
      const dwell = ws.nextWaveDwellTicks ?? 0;
      const dwellHint = dwell > 0 ? ` · ${Math.round((dwell / 33) * 100)}%` : ' (OR STAND)';
      promptText = `${interactTag} START WAVE ${ws.wave + 1} (${nextMult}% GOLD)${dwellHint}`;
    } else if (!showingGroundCard && nearHubReturn) {
      const dwell = state.hubReturnDwellTicks ?? 0;
      const dwellHint = dwell > 0 ? ` · ${Math.round((dwell / 33) * 100)}%` : ' (OR STAND)';
      promptText = `${interactTag} RETURN TO HUB${dwellHint}`;
    } else if (!showingGroundCard && state.map.exitUnlocked && Math.hypot(p.x - state.map.exitX, p.y - state.map.exitY) <= EXIT_INTERACT_RADIUS) {
      const dwell = state.exitDwellTicks ?? 0;
      const dwellHint = dwell > 0 ? ` · ${Math.round((dwell / 33) * 100)}%` : ' (OR STAND)';
      promptText =
        state.map.exitKind === 'end_run'
          ? `${interactTag} DESCEND END RUN HATCH${dwellHint}`
          : ws?.mode === 'infinite'
            ? `${interactTag} EXTRACT & CASH OUT${dwellHint}`
            : `${interactTag} DESCEND EXIT HATCH${dwellHint}`;
    } else if (!showingGroundCard && nearestFloor) {
      if (nearestFloor.kind === 'weapon' && nearestFloor.weaponUniqueId !== undefined) {
        const wDef = getWeaponDef(nearestFloor.weaponUniqueId);
        promptText = `${interactTag} SWAP ${wDef.name} (T${wDef.weaponTier})`;
      } else if (nearestFloor.kind === 'mod' && nearestFloor.modId) {
        const mDef = getModDef(nearestFloor.modId);
        promptText = `${interactTag} ATTACH ${mDef.name}`;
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

  private collectHudObstacles(vw: number, vh: number): HudObstacleRect[] {
    const rects: HudObstacleRect[] = [];
    const rootRect =
      typeof this.root.getBoundingClientRect === 'function'
        ? this.root.getBoundingClientRect()
        : { left: 0, top: 0, width: 0, height: 0 };
    const offX = rootRect.width > 0 ? rootRect.left : 0;
    const offY = rootRect.height > 0 ? rootRect.top : 0;

    const addEl = (el: HTMLElement | null | undefined, fallback?: HudObstacleRect): void => {
      if (!el || el.style.display === 'none') return;
      if (typeof el.getBoundingClientRect === 'function') {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) {
          rects.push({
            left: r.left - offX,
            top: r.top - offY,
            right: r.right - offX,
            bottom: r.bottom - offY,
          });
          return;
        }
      }
      if (fallback) {
        rects.push(fallback);
      }
    };

    addEl(this.tlStack, { left: 12, top: 12, right: 320, bottom: 184 });
    addEl(this.trStack, { left: Math.max(12, vw - 460), top: 12, right: vw - 12, bottom: 58 });
    addEl(this.bossBox, { left: vw * 0.5 - 220, top: 12, right: vw * 0.5 + 220, bottom: 72 });
    addEl(this.freezeBox, { left: vw * 0.5 - 170, top: 76, right: vw * 0.5 + 170, bottom: 108 });
    addEl(this.blStack, { left: 12, top: Math.max(12, vh - 76), right: 330, bottom: vh - 12 });
    return rects;
  }

  private clampToViewport(
    anchorX: number,
    anchorY: number,
    width: number,
    height: number,
    belowTopY?: number,
  ): { left: number; top: number } {
    const vw =
      (this.root.clientWidth || (typeof window !== 'undefined' ? window.innerWidth : 1280)) || 1280;
    const vh =
      (this.root.clientHeight || (typeof window !== 'undefined' ? window.innerHeight : 720)) || 720;
    const obstacles = this.collectHudObstacles(vw, vh);
    return computeHudSafeCardPosition(
      anchorX,
      anchorY,
      belowTopY ?? anchorY + 46,
      width,
      height,
      vw,
      vh,
      obstacles,
    );
  }

  private updateGroundComparisonCard(
    state: SimState,
    pk: ReturnType<typeof findNearestFloorInteractable>,
    interactTag: string,
    detachTag: string,
    benchTag: string,
    previewVer: number,
    worldToScreen?: WorldToScreenFn,
  ): boolean {
    if (!pk || !worldToScreen) {
      if (this.lastGroundCardSig !== '') {
        this.lastGroundCardSig = '';
        this.groundCardEl.style.display = 'none';
      }
      return false;
    }

    const p = state.player;
    const activeWep = p.weapons[p.activeSlot] ?? p.weapons[0];
    const activeDef = activeWep ? getWeaponDef(activeWep.uniqueId) : null;
    const modLimit = getWeaponModLimit(state.skillRanks, activeWep?.bonusSockets ?? 0);

    if (pk.kind === 'weapon' && pk.weaponUniqueId !== undefined) {
      const wDef = getWeaponDef(pk.weaponUniqueId);
      const pkMods = pk.mods ?? [];
      const pkGolden = Boolean(pk.golden);
      const sig = [
        'w',
        previewVer,
        pk.id,
        pk.weaponUniqueId,
        pkGolden ? 1 : 0,
        pkMods.join(','),
        activeWep?.uniqueId ?? -1,
        activeWep?.golden ? 1 : 0,
        activeWep?.mods.join(',') ?? '',
        p.weapons[1] ? 1 : 0,
        modLimit,
        interactTag,
        detachTag,
      ].join('|');

      if (sig !== this.lastGroundCardSig) {
        this.lastGroundCardSig = sig;
        const tierCol = pkGolden ? '#ffd257' : (TIER_COLORS[wDef.weaponTier] ?? '#eef4fc');
        const stars = '★'.repeat(Math.max(1, Math.min(6, wDef.weaponTier)));
        const reflects = weaponReflectsProjectiles(wDef);
        const thumbUrl = getWeaponThumbUrl(
          wDef.ammoType,
          wDef.class,
          wDef.uniqueId,
          pkGolden,
          56,
          28,
          wDef.spriteKey,
          wDef.spriteId,
          wDef.name,
        );

        const cmpRows = activeDef && activeWep
          ? computeWeaponComparison(
              wDef,
              pkMods,
              pkGolden,
              activeDef,
              activeWep.mods,
              activeWep.golden,
              state.skillRanks,
              state.player.outcastId,
            ).rows
          : [];

        const statsHtml = cmpRows
          .map((row) => {
            const cls =
              row.sentiment === 'pos'
                ? 'kf-delta-pos'
                : row.sentiment === 'neg'
                  ? 'kf-delta-neg'
                  : 'kf-delta-flat';
            const arrow =
              row.sentiment === 'neutral'
                ? ''
                : row.delta > 0
                  ? ' ▲'
                  : ' ▼';
            const deltaSpan =
              row.sentiment === 'neutral'
                ? '<span class="kf-delta-flat">—</span>'
                : `<span class="${cls}">${row.deltaText}${arrow}</span>`;
            return `<div class="kf-gc-stat"><span class="kf-gc-stat-lbl">${row.label}</span><span class="kf-gc-stat-val">${row.candidateText} ${deltaSpan}</span></div>`;
          })
          .join('');

        let pipsHtml = '';
        for (let i = 0; i < modLimit; i++) {
          const mid = pkMods[i];
          if (mid) {
            const mCol = getModDef(mid).accentColor;
            pipsHtml += `<span class="kf-gc-pip filled" style="background:${mCol};box-shadow:0 0 5px ${mCol}88;"></span>`;
          } else {
            pipsHtml += '<span class="kf-gc-pip"></span>';
          }
        }
        const topModName = pkMods.length > 0 ? getModDef(pkMods[pkMods.length - 1]).name : '';
        const actionVerb = p.weapons[1] === null ? 'EQUIP' : 'SWAP';

        this.groundCardEl.dataset.cardKind = 'weapon';
        this.groundCardEl.style.borderColor = `${tierCol}aa`;
        this.groundCardEl.innerHTML = `
          <div class="kf-gc-head">
            ${thumbUrl ? `<div class="kf-gc-thumb"><img class="kf-pixel-img" src="${thumbUrl}" width="52" height="26" alt=""></div>` : ''}
            <div class="kf-gc-title-col">
              <div class="kf-gc-name" style="color:${tierCol};">${pkGolden ? '★ ' : ''}${wDef.name}</div>
              <div class="kf-gc-meta">
                <span class="kf-gc-stars" style="color:${tierCol};">${stars}</span>
                <span class="kf-gc-tag">T${wDef.weaponTier} · ${getWeaponAmmoLabel(wDef, true)}</span>
                ${reflects ? '<span class="kf-gc-tag reflect">REFLECTS SHOTS</span>' : ''}
              </div>
            </div>
          </div>
          <div class="kf-gc-sockets">
            <span class="kf-gc-sock-lbl">MODS ${pkMods.length}/${modLimit}</span>
            <div class="kf-gc-pips">${pipsHtml}</div>
            ${topModName ? `<span class="kf-gc-top-mod">${topModName}</span>` : ''}
          </div>
          <div class="kf-gc-stats">${statsHtml}</div>
          <div class="kf-gc-actions">
            <span class="kf-gc-prompt primary"><em>${interactTag}</em> ${actionVerb}</span>
            ${topModName ? `<span class="kf-gc-prompt detach"><em>${detachTag}</em> DETACH</span>` : ''}
          </div>
        `;
      }

      this.groundCardEl.style.display = 'block';
      const screen = worldToScreen(pk.x, pk.y - 28, state);
      const screenBelow = worldToScreen(pk.x, pk.y + 18, state);
      const cw = this.groundCardEl.offsetWidth || 416;
      const ch = this.groundCardEl.offsetHeight || 128;
      const pos = this.clampToViewport(screen.x, screen.y - 12, cw, ch, screenBelow.y + 10);
      this.groundCardEl.style.transform = `translate3d(${Math.round(pos.left)}px, ${Math.round(pos.top)}px, 0)`;
      return true;
    }

    if (pk.kind === 'mod' && pk.modId && activeDef && activeWep) {
      const mDef = getModDef(pk.modId);
      const hasOpenSocket = activeWep.mods.length < modLimit;
      const sig = [
        'm',
        previewVer,
        pk.id,
        pk.modId,
        activeWep.uniqueId,
        activeWep.golden ? 1 : 0,
        activeWep.mods.join(','),
        modLimit,
        interactTag,
        detachTag,
        benchTag,
      ].join('|');

      if (sig !== this.lastGroundCardSig) {
        this.lastGroundCardSig = sig;
        const preview = computeModAttachPreview(
          activeDef,
          activeWep.mods,
          activeWep.golden,
          pk.modId,
          state.skillRanks,
          state.player.outcastId,
        );
        const catVis = getModCategoryVisual(mDef.category);

        const rowsHtml = preview.rows
          .slice(0, 5)
          .map((row) => {
            const cls = row.sentiment === 'pos' ? 'kf-delta-pos' : 'kf-delta-neg';
            const arrow = row.delta > 0 ? '▲' : '▼';
            return `<div class="kf-gc-mod-row"><span>${row.label}</span><span class="${cls}">${row.currentText} → ${row.candidateText} ${arrow}</span></div>`;
          })
          .join('');
        const chipsHtml = preview.highlights
          .slice(0, 3)
          .map((h) => `<span class="kf-gc-tag rune">${h}</span>`)
          .join('');

        const footerHtml = hasOpenSocket
          ? `<span class="kf-gc-prompt attach"><em>${interactTag}</em> ATTACH TO ${activeDef.name} (${activeWep.mods.length}/${modLimit})</span>`
          : `<span class="kf-gc-prompt full">SOCKETS FULL · <em>${detachTag}</em> TO DETACH · <em>${benchTag}</em> BENCH</span>`;

        const modSpriteUrl = getPickupSpriteUrl('pickup_mod', 28);
        const modIconHtml = modSpriteUrl
          ? `<div class="kf-gc-thumb mod"><img class="kf-pixel-img" src="${modSpriteUrl}" width="26" height="26" alt=""></div>`
          : renderModCategoryEmblem(mDef.category, 22, mDef.tier);
        this.groundCardEl.dataset.cardKind = 'mod';
        this.groundCardEl.style.borderColor = catVis.borderTint;
        this.groundCardEl.innerHTML = `
          <div class="kf-gc-head">
            ${modIconHtml}
            <div class="kf-gc-title-col">
              <div class="kf-gc-name" style="color:${catVis.color};">ADD ${mDef.name}?</div>
              <div class="kf-gc-meta">
                ${renderModCategoryBadge(mDef.category, mDef.tier)}
                ${chipsHtml}
              </div>
            </div>
          </div>
          ${rowsHtml ? `<div class="kf-gc-mod-list">${rowsHtml}</div>` : `<div class="kf-gc-desc">${mDef.description}</div>`}
          <div class="kf-gc-actions">${footerHtml}</div>
        `;
      }

      this.groundCardEl.style.display = 'block';
      const screen = worldToScreen(pk.x, pk.y - 26, state);
      const screenBelow = worldToScreen(pk.x, pk.y + 18, state);
      const cw = this.groundCardEl.offsetWidth || 416;
      const ch = this.groundCardEl.offsetHeight || 106;
      const pos = this.clampToViewport(screen.x, screen.y - 12, cw, ch, screenBelow.y + 10);
      this.groundCardEl.style.transform = `translate3d(${Math.round(pos.left)}px, ${Math.round(pos.top)}px, 0)`;
      return true;
    }

    if (this.lastGroundCardSig !== '') {
      this.lastGroundCardSig = '';
      this.groundCardEl.style.display = 'none';
    }
    return false;
  }

  private updateDetachProgressBar(
    state: SimState,
    worldToScreen?: WorldToScreenFn,
  ): void {
    const md = state.player.modDetach;
    if (!md || md.ticksHeld <= 0 || !worldToScreen) {
      if (this.detachBarEl.style.display !== 'none') {
        this.detachBarEl.style.display = 'none';
      }
      return;
    }
    const mDef = getModDef(md.modId);
    const pct = Math.max(0, Math.min(100, (md.ticksHeld / Math.max(1, md.requiredTicks)) * 100));
    const label = `DETACHING ${mDef.name}`;
    if (this.detachLabelEl.textContent !== label) {
      this.detachLabelEl.textContent = label;
    }
    this.detachFillEl.style.width = `${pct.toFixed(1)}%`;
    this.detachFillEl.style.background = mDef.accentColor;
    this.detachBarEl.style.borderColor = `${mDef.accentColor}cc`;
    this.detachBarEl.style.display = 'flex';
    const screen = worldToScreen(md.x, md.y - 26, state);
    const bw = this.detachBarEl.offsetWidth || 168;
    const bh = this.detachBarEl.offsetHeight || 28;
    let anchorY = screen.y - 8;
    if (md.targetKind === 'ground_weapon' && this.groundCardEl.style.display !== 'none') {
      const cardRect = this.groundCardEl.getBoundingClientRect();
      if (cardRect.height > 0 && cardRect.top > bh + 18) {
        anchorY = cardRect.top - 6;
      }
    }
    const pos = this.clampToViewport(screen.x, anchorY, bw, bh);
    this.detachBarEl.style.transform = `translate3d(${Math.round(pos.left)}px, ${Math.round(pos.top)}px, 0)`;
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
        def.name,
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
