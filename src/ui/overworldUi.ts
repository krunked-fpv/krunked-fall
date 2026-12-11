// ============================================================================
// KRUNKEDFALL — Illustrated Norse Wasteland Overworld Map (Act 0 -> Act 3)
// ============================================================================
// Super Mario World-style branching post-apocalyptic Norse continent map with:
//   - Stylized illustrated biome continents & landmarks for Acts 0–III
//   - Dedicated left Act Rail + floating right Act Mini-Scroll progress rail
//   - Deterministic relaxation layout solver (zero overlap across all 45 nodes)
//   - High-contrast ground-cased stepping-stone roads (locked/unlocked/cleared)
//   - Strict focus hierarchy (ONLY selected reachable destination pulses)
//   - Crisp active-pack Outcast avatar marker pinned directly on current node
//   - Tactical inspector sidebar with high-contrast Threat Tier skulls (1/6..6/6)

import type {
  ActId,
  BiomeNodeDef,
  ControllerStatus,
  NodeType,
  SimState,
} from '../contracts/index.js';
import type { GamepadGlyphSet } from '../input/index.js';
import {
  ACT_TITLES,
  OVERWORLD_NODES,
  OVERWORLD_NODE_BY_ID,
  getBossDef,
  getEnemyDef,
  getOutcastDef,
} from '../data/index.js';
import { svgIcon, type IconName } from './icons.js';
import {
  getBossPortraitUrl,
  getOutcastPortraitUrl,
  getSpritePreviewVersion,
} from './spritePreview.js';

export interface OverworldUiCallbacks {
  onDeployNode(nodeId: string): void;
  onReturnToHub(): void;
  onOpenWorkbench(): void;
  onPlayUiClick(): void;
  onPlayUiConfirm?(): void;
}

export type OverworldNodeVisualState = 'completed' | 'reachable' | 'locked';
export type OverworldEdgeVisualState = 'completed' | 'unlocked' | 'locked';

export interface OverworldEdgeStyle {
  state: OverworldEdgeVisualState;
  stroke: string;
  innerStroke: string | null;
  width: number;
  dashArray: string | null;
  opacity: number;
  visible: boolean;
}

/**
 * Classifies an Overworld node strictly into completed, reachable (unlocked
 * frontier), or locked (fog-of-war / sealed).
 */
export function classifyOverworldNodeState(
  nodeId: string,
  clearedIds: ReadonlySet<string> | readonly string[],
  unlockedIds: ReadonlySet<string> | readonly string[],
): OverworldNodeVisualState {
  const cleared = clearedIds instanceof Set ? clearedIds : new Set(clearedIds);
  if (cleared.has(nodeId)) return 'completed';
  const unlocked = unlockedIds instanceof Set ? unlockedIds : new Set(unlockedIds);
  if (unlocked.has(nodeId)) return 'reachable';
  return 'locked';
}

/**
 * Classifies a connecting Overworld trail based on endpoint progression states.
 */
export function classifyOverworldEdgeState(
  fromId: string,
  toId: string,
  clearedIds: ReadonlySet<string> | readonly string[],
  unlockedIds: ReadonlySet<string> | readonly string[],
): OverworldEdgeVisualState {
  const fromState = classifyOverworldNodeState(fromId, clearedIds, unlockedIds);
  const toState = classifyOverworldNodeState(toId, clearedIds, unlockedIds);
  if (fromState === 'completed' && toState === 'completed') return 'completed';
  if (fromState !== 'locked' && toState !== 'locked') return 'unlocked';
  return 'locked';
}

/**
 * Returns crisp, high-contrast trail tokens for every Overworld edge state.
 * Locked routes remain clearly readable dashed slate trails (never near-invisible).
 */
export function getOverworldEdgeStyle(state: OverworldEdgeVisualState): OverworldEdgeStyle {
  switch (state) {
    case 'completed':
      return {
        state,
        stroke: '#3df299',
        innerStroke: '#ffd966',
        width: 4.4,
        dashArray: null,
        opacity: 0.96,
        visible: true,
      };
    case 'unlocked':
      return {
        state,
        stroke: '#ffbe3d',
        innerStroke: '#6ef2ff',
        width: 4.2,
        dashArray: '1 10',
        opacity: 0.98,
        visible: true,
      };
    case 'locked':
      return {
        state,
        stroke: '#94acc7',
        innerStroke: null,
        width: 2.4,
        dashArray: '7 6',
        opacity: 0.8,
        visible: true,
      };
  }
}

/**
 * Visual hierarchy invariant: ONLY the currently selected, reachable node
 * receives the bright pulsing destination ring. Locked nodes never outshine
 * unlocked destinations even when clicked for sidebar inspection.
 */
export function shouldPulseOverworldNode(
  nodeId: string,
  nodeState: OverworldNodeVisualState,
  selectedNodeId: string,
): boolean {
  return nodeState === 'reachable' && nodeId === selectedNodeId;
}

const NODE_TYPE_META: Record<NodeType, { label: string; icon: IconName }> = {
  hub: { label: 'HUB', icon: 'hub' },
  training: { label: 'TRAIN', icon: 'target' },
  combat: { label: 'ZONE', icon: 'sword' },
  arena: { label: 'ARENA', icon: 'arena' },
  boss: { label: 'BOSS', icon: 'skull' },
  shop: { label: 'SHOP', icon: 'shop' },
  campfire: { label: 'CAMP', icon: 'flame' },
  stash: { label: 'STASH', icon: 'stash' },
  infinite: { label: 'ENDLESS', icon: 'loop' },
  shrine: { label: 'SHRINE', icon: 'rune' },
};

const ACT_META: ReadonlyArray<{
  act: ActId;
  short: string;
  tag: string;
  subtitle: string;
  color: string;
  landFill: string;
}> = [
  { act: 3, short: 'III', tag: 'ACT III', subtitle: 'Volcanic Citadel', color: '#ff526b', landFill: '#4a3142' },
  { act: 2, short: 'II', tag: 'ACT II', subtitle: 'Toxic Marshlands', color: '#45f59c', landFill: '#3b644a' },
  { act: 1, short: 'I', tag: 'ACT I', subtitle: 'Bandit Canyon', color: '#ffad3b', landFill: '#b56e35' },
  { act: 0, short: '0', tag: 'OUTPOST', subtitle: 'Snowy Plateau', color: '#58e3ff', landFill: '#b9d8ec' },
];

const CANVAS_W = 948;
const CANVAS_H = 2160;
const ACT_RAIL_RIGHT = 178;
const PLAYFIELD_LEFT = 204;
const PLAYFIELD_RIGHT = CANVAS_W - 62; // keep clear lane for right floating Act Mini-Scroll
const PLAYFIELD_TOP = 126;
const PLAYFIELD_BOTTOM = CANVAS_H - 64;

const MIN_MAP_X = 352;
const MAX_MAP_X = 1184;
const MIN_MAP_Y = 560;
const MAX_MAP_Y = 2416;

interface LayoutNode {
  node: BiomeNodeDef;
  x: number;
  y: number;
  originX: number;
  originY: number;
  halfW: number;
  halfH: number;
}

interface OverworldLayout {
  positions: Map<string, { x: number; y: number }>;
  actBands: Record<ActId, { minY: number; maxY: number; bannerY: number }>;
}

const MIN_PAIR_DX = 92;
const MIN_PAIR_DY = 38;
const GAP_X = 14;
const GAP_Y = 14;

function estimateNodeHalfExtents(node: BiomeNodeDef): { halfW: number; halfH: number } {
  const charCount = Math.max(node.displayName.length, 9);
  const estWidth = Math.max(node.nodeType === 'boss' ? 104 : 88, Math.ceil(charCount * 6.0 + 22));
  return {
    halfW: Math.ceil(estWidth * 0.5),
    halfH: 21,
  };
}

let cachedOverworldLayout: OverworldLayout | null = null;

function computeOverworldLayout(): OverworldLayout {
  if (cachedOverworldLayout) return cachedOverworldLayout;

  const items: LayoutNode[] = OVERWORLD_NODES.map((node) => {
    const { halfW, halfH } = estimateNodeHalfExtents(node);
    const nx = (node.mapX - MIN_MAP_X) / (MAX_MAP_X - MIN_MAP_X);
    const ny = (node.mapY - MIN_MAP_Y) / (MAX_MAP_Y - MIN_MAP_Y);
    const usableLeft = PLAYFIELD_LEFT + halfW;
    const usableRight = PLAYFIELD_RIGHT - halfW;
    const ox = usableLeft + nx * (usableRight - usableLeft);
    const oy = PLAYFIELD_TOP + ny * (PLAYFIELD_BOTTOM - PLAYFIELD_TOP);
    return {
      node,
      x: ox,
      y: oy,
      originX: ox,
      originY: oy,
      halfW,
      halfH,
    };
  });

  const ITERATIONS = 220;
  for (let iter = 0; iter < ITERATIONS; iter++) {
    let anyOverlap = false;

    for (let i = 0; i < items.length; i++) {
      const a = items[i];
      for (let j = i + 1; j < items.length; j++) {
        const b = items[j];
        const reqDx = Math.max(MIN_PAIR_DX, a.halfW + b.halfW + GAP_X);
        const reqDy = Math.max(MIN_PAIR_DY, a.halfH + b.halfH + GAP_Y);

        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const absDx = Math.abs(dx);
        const absDy = Math.abs(dy);

        if (absDx < reqDx && absDy < reqDy) {
          anyOverlap = true;
          const penX = reqDx - absDx;
          const penY = reqDy - absDy;

          const normPenX = penX / reqDx;
          const normPenY = penY / reqDy;

          if (normPenY <= normPenX * 1.15) {
            const signY = dy !== 0 ? Math.sign(dy) : a.originY <= b.originY ? 1 : -1;
            const shift = penY * 0.52 + 0.5;
            a.y -= signY * shift;
            b.y += signY * shift;
          } else {
            const signX = dx !== 0 ? Math.sign(dx) : a.originX <= b.originX ? 1 : -1;
            const shift = penX * 0.52 + 0.5;
            a.x -= signX * shift;
            b.x += signX * shift;
          }
        }
      }
    }

    const pull = iter < 80 ? 0.018 : 0;
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (pull > 0) {
        it.x += (it.originX - it.x) * pull;
        it.y += (it.originY - it.y) * pull;
      }
      const minX = PLAYFIELD_LEFT + it.halfW;
      const maxX = PLAYFIELD_RIGHT - it.halfW;
      if (it.x < minX) it.x = minX;
      if (it.x > maxX) it.x = maxX;
      if (it.y < PLAYFIELD_TOP) it.y = PLAYFIELD_TOP;
      if (it.y > PLAYFIELD_BOTTOM) it.y = PLAYFIELD_BOTTOM;
    }

    if (!anyOverlap && iter > 20) break;
  }

  const positions = new Map<string, { x: number; y: number }>();
  const actMinMax: Record<ActId, { minY: number; maxY: number }> = {
    0: { minY: Infinity, maxY: -Infinity },
    1: { minY: Infinity, maxY: -Infinity },
    2: { minY: Infinity, maxY: -Infinity },
    3: { minY: Infinity, maxY: -Infinity },
  };

  for (const it of items) {
    const rx = Math.round(it.x);
    const ry = Math.round(it.y);
    positions.set(it.node.id, { x: rx, y: ry });
    const band = actMinMax[it.node.act];
    if (ry < band.minY) band.minY = ry;
    if (ry > band.maxY) band.maxY = ry;
  }

  const actBands: Record<ActId, { minY: number; maxY: number; bannerY: number }> = {
    3: {
      minY: actMinMax[3].minY,
      maxY: actMinMax[3].maxY,
      bannerY: Math.max(36, Math.round((actMinMax[3].minY + actMinMax[3].maxY) * 0.45)),
    },
    2: {
      minY: actMinMax[2].minY,
      maxY: actMinMax[2].maxY,
      bannerY: Math.round((actMinMax[2].minY + actMinMax[2].maxY) * 0.5 - 22),
    },
    1: {
      minY: actMinMax[1].minY,
      maxY: actMinMax[1].maxY,
      bannerY: Math.round((actMinMax[1].minY + actMinMax[1].maxY) * 0.5 - 12),
    },
    0: {
      minY: actMinMax[0].minY,
      maxY: actMinMax[0].maxY,
      bannerY: Math.min(CANVAS_H - 110, Math.round((actMinMax[0].minY + actMinMax[0].maxY) * 0.5 - 24)),
    },
  };

  const orderedActs: ActId[] = [3, 2, 1, 0];
  for (let i = 1; i < orderedActs.length; i++) {
    const prev = actBands[orderedActs[i - 1]];
    const curr = actBands[orderedActs[i]];
    if (curr.bannerY < prev.bannerY + 96) {
      curr.bannerY = prev.bannerY + 96;
    }
  }

  cachedOverworldLayout = { positions, actBands };
  return cachedOverworldLayout;
}

function renderPineTree(x: number, y: number, s: number, fill: string, cap: string): string {
  return `<g transform="translate(${x},${y}) scale(${s})">
    <ellipse cx="0" cy="4" rx="8" ry="2.6" fill="rgba(5,9,14,0.42)"/>
    <rect x="-1.8" y="-2" width="3.6" height="6" fill="#3a281d"/>
    <polygon points="0,-20 -9,-6 9,-6" fill="${fill}" stroke="#0d151d" stroke-width="1.3" stroke-linejoin="round"/>
    <polygon points="0,-14 -10,0 10,0" fill="${fill}" stroke="#0d151d" stroke-width="1.3" stroke-linejoin="round"/>
    <polygon points="0,-20 -5,-12 5,-12" fill="${cap}" opacity="0.9"/>
  </g>`;
}

function renderMesa(x: number, y: number, w: number, h: number): string {
  const hw = w * 0.5;
  const tw = w * 0.34;
  return `<g transform="translate(${x},${y})">
    <ellipse cx="4" cy="${h * 0.44}" rx="${hw + 11}" ry="${Math.max(9, h * 0.3)}" fill="rgba(26,12,6,0.38)"/>
    <!-- Secondary rocky shoulder buttress -->
    <polygon points="${-hw - 10},${h * 0.38} ${-hw * 0.58},${-h * 0.14} ${-hw * 0.22},${-h * 0.14} ${-hw * 0.08},${h * 0.38}" fill="#6e3216" stroke="#221007" stroke-width="1.6" stroke-linejoin="round"/>
    <polygon points="${hw * 0.16},${h * 0.38} ${hw * 0.38},${-h * 0.08} ${hw * 0.72},${-h * 0.06} ${hw + 11},${h * 0.38}" fill="#53240f" stroke="#221007" stroke-width="1.6" stroke-linejoin="round"/>
    <!-- Stepped flat-top sandstone bluff -->
    <polygon points="${-hw},${h * 0.36} ${-hw * 0.74},${-h * 0.04} ${-tw},${-h * 0.46} ${tw},${-h * 0.46} ${hw * 0.78},${-h * 0.08} ${hw},${h * 0.36}" fill="#87411f" stroke="#221007" stroke-width="2" stroke-linejoin="round"/>
    <polygon points="${-hw * 0.15},${h * 0.36} ${-tw * 0.12},${-h * 0.46} ${tw},${-h * 0.46} ${hw * 0.78},${-h * 0.08} ${hw},${h * 0.36}" fill="#592711" opacity="0.58"/>
    <path d="M${-hw * 0.8},${h * 0.08} L${-hw * 0.2},${h * 0.02} L${hw * 0.3},${h * 0.1} L${hw * 0.84},${h * 0.04}" fill="none" stroke="#421b0a" stroke-width="1.6" opacity="0.72"/>
    <polygon points="${-tw - 3},${-h * 0.44} ${-tw * 0.35},${-h * 0.56} ${tw * 0.4},${-h * 0.53} ${tw + 3},${-h * 0.43} ${tw * 0.68},${-h * 0.29} ${-tw * 0.72},${-h * 0.31}" fill="#d88e47" stroke="#221007" stroke-width="1.7" stroke-linejoin="round"/>
    <polygon points="${-tw * 0.68},${-h * 0.44} ${-tw * 0.24},${-h * 0.52} ${tw * 0.36},${-h * 0.48} ${tw * 0.18},${-h * 0.38} ${-tw * 0.5},${-h * 0.39}" fill="#f1c482" opacity="0.72"/>
  </g>`;
}

function renderScrubTuft(x: number, y: number): string {
  return `<g transform="translate(${x},${y})" opacity="0.75">
    <path d="M0,2 V-9 M-4,-3 V-7 M-4,-3 H0 M4,-4 V-8 M4,-4 H0" fill="none" stroke="#3c6632" stroke-width="2.2" stroke-linecap="round"/>
  </g>`;
}

function renderVolcanicPeak(x: number, y: number, w: number, h: number, glowing = true): string {
  const hw = w * 0.5;
  return `<g transform="translate(${x},${y})">
    <ellipse cx="4" cy="3" rx="${hw + 8}" ry="9" fill="rgba(7,3,9,0.45)"/>
    <polygon points="${-hw},0 ${-hw * 0.52},${-h * 0.46} ${-hw * 0.32},${-h * 0.58} -9,${-h} 9,${-h} ${hw * 0.36},${-h * 0.52} ${hw * 0.62},${-h * 0.36} ${hw},0" fill="#2c1e30" stroke="#0b070d" stroke-width="2.2" stroke-linejoin="round"/>
    <polygon points="0,${-h} 9,${-h} ${hw * 0.36},${-h * 0.52} ${hw * 0.62},${-h * 0.36} ${hw},0 4,0" fill="#170f1b" opacity="0.82"/>
    <polygon points="${-hw * 0.62},${-h * 0.28} -9,${-h} 0,${-h} ${-hw * 0.12},${-h * 0.24}" fill="#543854" opacity="0.72"/>
    ${
      glowing
        ? `<ellipse cx="0" cy="${-h}" rx="10" ry="3.6" fill="#ff5a26" stroke="#ffd166" stroke-width="1.3"/>
           <circle cx="-4" cy="${-h - 11}" r="6" fill="rgba(255,98,58,0.16)"/>
           <circle cx="5" cy="${-h - 19}" r="8" fill="rgba(190,90,98,0.13)"/>
           <path d="M-3,${-h + 2} Q-11,${-h * 0.58} -5,${-h * 0.14} M3,${-h + 2} Q12,${-h * 0.48} 8,${-h * 0.08}" fill="none" stroke="#ff5624" stroke-width="2.6" stroke-linecap="round"/>
           <path d="M-3,${-h + 2} Q-11,${-h * 0.58} -5,${-h * 0.14}" fill="none" stroke="#ffd966" stroke-width="1.1" stroke-linecap="round"/>`
        : ''
    }
  </g>`;
}

function renderBioSpire(x: number, y: number, s: number): string {
  return `<g transform="translate(${x},${y}) scale(${s})">
    <ellipse cx="0" cy="4" rx="18" ry="6" fill="rgba(85,245,98,0.22)"/>
    <ellipse cx="0" cy="4" rx="11" ry="4" fill="#193322" stroke="#0a160e" stroke-width="1.5"/>
    <path d="M-9,3 L-5,-26 L0,-34 L5,-26 L9,3 Z" fill="#274c35" stroke="#09140d" stroke-width="1.8" stroke-linejoin="round"/>
    <path d="M-4,-6 L4,-6 M-5,-14 L5,-14 M-3,-22 L3,-22" stroke="#74f760" stroke-width="1.8" stroke-linecap="round"/>
    <circle cx="0" cy="-34" r="3.6" fill="#9bff6e" opacity="0.9"/>
    <circle cx="-6" cy="-42" r="5" fill="#59f28d" opacity="0.18"/>
    <circle cx="4" cy="-47" r="7" fill="#74f760" opacity="0.14"/>
  </g>`;
}

function buildIllustratedTerrainSvg(layout: OverworldLayout): string {
  const b3 = layout.actBands[3];
  const b2 = layout.actBands[2];
  const b1 = layout.actBands[1];
  const b0 = layout.actBands[0];
  const div32 = Math.round((b3.maxY + b2.minY) * 0.5);
  const div21 = Math.round((b2.maxY + b1.minY) * 0.5);
  const div10 = Math.round((b1.maxY + b0.minY) * 0.5);

  const hubPos = layout.positions.get('act0_hub') ?? { x: 265, y: 2040 };
  const fenrirPos = layout.positions.get('act1_darkcity') ?? { x: 400, y: 1210 };
  const jotunPos = layout.positions.get('act1_jotunheim') ?? { x: 760, y: 1200 };
  const shrinePos = layout.positions.get('act3_shrine') ?? { x: 560, y: 130 };

  // Subtle fjord wave dashes scattered over surrounding sea margin
  const waves: Array<[number, number, number]> = [
    [224, 108, 30], [826, 165, 34], [218, 390, 26], [835, 515, 28],
    [220, 742, 32], [832, 930, 30], [216, 1185, 34], [834, 1445, 28],
    [214, 1650, 30], [824, 1795, 36], [712, 1985, 44], [790, 2060, 38],
    [605, 2092, 34], [238, 1892, 24],
  ];
  const waveSvg = waves
    .map(
      ([wx, wy, wl]) =>
        `<path d="M${wx},${wy} q${wl * 0.25},-3 ${wl * 0.5},0 t${wl * 0.5},0" fill="none" stroke="rgba(126,184,218,0.22)" stroke-width="1.8" stroke-linecap="round"/>`,
    )
    .join('');

  return `
    <defs>
      <linearGradient id="kf-sea-grad" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="#170b14"/>
        <stop offset="28%" stop-color="#111d24"/>
        <stop offset="62%" stop-color="#12212d"/>
        <stop offset="100%" stop-color="#0d1d2e"/>
      </linearGradient>
      <linearGradient id="kf-act3-land" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="#452739"/>
        <stop offset="55%" stop-color="#352232"/>
        <stop offset="100%" stop-color="#2a1d28"/>
      </linearGradient>
      <linearGradient id="kf-act2-land" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="#2f523e"/>
        <stop offset="50%" stop-color="#3b6649"/>
        <stop offset="100%" stop-color="#2e4e3a"/>
      </linearGradient>
      <linearGradient id="kf-act1-land" x1="0" y1="0" x2="1" y2="0.85">
        <stop offset="0%" stop-color="#9e5427"/>
        <stop offset="48%" stop-color="#bd7237"/>
        <stop offset="82%" stop-color="#a86431"/>
        <stop offset="100%" stop-color="#8b4d26"/>
      </linearGradient>
      <linearGradient id="kf-act1-snow" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="#a8c9de" stop-opacity="0.95"/>
        <stop offset="100%" stop-color="#d5eaf7" stop-opacity="0.98"/>
      </linearGradient>
      <linearGradient id="kf-act0-snow" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="#d6ebf8"/>
        <stop offset="65%" stop-color="#b5d4e8"/>
        <stop offset="100%" stop-color="#8eb5cf"/>
      </linearGradient>
      <radialGradient id="kf-citadel-aura" cx="50%" cy="50%" r="50%">
        <stop offset="0%" stop-color="#ff3d5e" stop-opacity="0.52"/>
        <stop offset="55%" stop-color="#ffaa2b" stop-opacity="0.18"/>
        <stop offset="100%" stop-color="#ff3d5e" stop-opacity="0"/>
      </radialGradient>
      <radialGradient id="kf-bifrost-aura" cx="50%" cy="50%" r="50%">
        <stop offset="0%" stop-color="#5cf2ff" stop-opacity="0.58"/>
        <stop offset="55%" stop-color="#ffd966" stop-opacity="0.22"/>
        <stop offset="100%" stop-color="#38e0ff" stop-opacity="0"/>
      </radialGradient>
      <radialGradient id="kf-fenrir-rad" cx="50%" cy="50%" r="50%">
        <stop offset="0%" stop-color="#8cf73e" stop-opacity="0.45"/>
        <stop offset="100%" stop-color="#8cf73e" stop-opacity="0"/>
      </radialGradient>
      <pattern id="kf-map-grain" width="8" height="8" patternUnits="userSpaceOnUse">
        <rect width="2" height="2" x="0" y="0" fill="rgba(255,255,255,0.035)"/>
        <rect width="2" height="2" x="4" y="4" fill="rgba(0,0,0,0.055)"/>
      </pattern>
      <filter id="kf-route-glow" x="-15%" y="-15%" width="130%" height="130%">
        <feGaussianBlur stdDeviation="2.6" result="blur"/>
        <feMerge>
          <feMergeNode in="blur"/>
          <feMergeNode in="SourceGraphic"/>
        </feMerge>
      </filter>
    </defs>

    <!-- Nordic Wasteland Fjord Ocean Base -->
    <rect x="0" y="0" width="${CANVAS_W}" height="${CANVAS_H}" fill="url(#kf-sea-grad)"/>
    ${waveSvg}

    <!-- ================================================================ -->
    <!-- ACT III CONTINENT — SHADOW OF KRUNKED (Obsidian Volcanic Massif) -->
    <!-- ================================================================ -->
    <g class="kf-biome-continent kf-biome-act3" data-biome-region="act3">
      <!-- Bathymetry ember glow rim -->
      <path d="M236,${div32 - 6} L218,380 L236,195 L322,66 L548,30 L772,62 L858,190 L868,385 L846,${div32 + 4} L725,${div32 + 28} L530,${div32 + 12} L350,${div32 + 30} Z"
        fill="rgba(255,64,74,0.12)" stroke="rgba(255,108,82,0.28)" stroke-width="3" stroke-dasharray="10 8"/>
      <!-- 2.5D volcanic cliff skirt -->
      <path d="M248,${div32 - 12} L232,374 L250,200 L334,76 L548,42 L762,74 L844,196 L854,378 L832,${div32 - 4} L718,${div32 + 20} L530,${div32 + 4} L356,${div32 + 22} Z"
        transform="translate(0, 18)" fill="#130b14" stroke="#080409" stroke-width="3"/>
      <!-- Main basalt massif -->
      <path d="M248,${div32 - 12} L232,374 L250,200 L334,76 L548,42 L762,74 L844,196 L854,378 L832,${div32 - 4} L718,${div32 + 20} L530,${div32 + 4} L356,${div32 + 22} Z"
        fill="url(#kf-act3-land)" stroke="#0d0710" stroke-width="3.2" stroke-linejoin="round"/>
      <!-- Raised obsidian shelf -->
      <path d="M294,435 L286,232 L386,112 L552,82 L722,112 L808,236 L792,438 L660,468 L430,455 Z"
        fill="#4f3348" opacity="0.45"/>
      <!-- Branching glowing molten lava fissures & western obsidian caldera lake -->
      <ellipse cx="366" cy="304" rx="68" ry="34" fill="#3a1112" stroke="#ff5126" stroke-width="2.6" opacity="0.86"/>
      <ellipse cx="364" cy="304" rx="46" ry="19" fill="#ff5e24" opacity="0.62"/>
      <ellipse cx="358" cy="301" rx="22" ry="8" fill="#ffd15c" opacity="0.72"/>
      <path d="M262,360 L348,318 L428,348 L516,282 L614,316 L710,264 L828,310 M428,348 L468,448 M614,316 L662,438 M516,282 L548,186"
        fill="none" stroke="#ff3b24" stroke-width="7" stroke-linecap="round" stroke-linejoin="round" opacity="0.54"/>
      <path d="M262,360 L348,318 L428,348 L516,282 L614,316 L710,264 L828,310 M428,348 L468,448 M614,316 L662,438 M516,282 L548,186"
        fill="none" stroke="#ffcb47" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" opacity="0.9"/>
      <!-- Obsidian volcanic mountain peaks -->
      ${renderVolcanicPeak(298, 224, 98, 92, true)}
      ${renderVolcanicPeak(422, 232, 74, 62, true)}
      ${renderVolcanicPeak(782, 232, 96, 90, true)}
      ${renderVolcanicPeak(292, 438, 86, 74, true)}
      ${renderVolcanicPeak(392, 468, 72, 56, false)}
      ${renderVolcanicPeak(796, 452, 82, 68, true)}
      ${renderVolcanicPeak(506, 156, 68, 56, false)}
      ${renderVolcanicPeak(752, 152, 70, 58, false)}
      <!-- Krunked's Gilded Iron Citadel Landmark -->
      <circle cx="${shrinePos.x}" cy="${Math.max(88, shrinePos.y - 26)}" r="96" fill="url(#kf-citadel-aura)"/>
      <g transform="translate(${shrinePos.x}, ${Math.max(114, shrinePos.y - 10)})">
        <polygon points="-58,12 -46,-28 -30,-28 -24,-52 0,-66 24,-52 30,-28 46,-28 58,12" fill="#211622" stroke="#09050b" stroke-width="2.4" stroke-linejoin="round"/>
        <polygon points="-48,-24 -64,-58 -36,-34" fill="#d9a13b" stroke="#09050b" stroke-width="1.8"/>
        <polygon points="48,-24 64,-58 36,-34" fill="#d9a13b" stroke="#09050b" stroke-width="1.8"/>
        <polygon points="-14,-56 0,-78 14,-56" fill="#ffd257" stroke="#09050b" stroke-width="1.8"/>
        <rect x="-12" y="-28" width="24" height="38" rx="10" fill="#ff2a6d" stroke="#ffd257" stroke-width="2.2"/>
        <line x1="0" y1="-24" x2="0" y2="8" stroke="#fff2b2" stroke-width="2.2"/>
        <line x1="-26" y1="-12" x2="-26" y2="6" stroke="#ff9c2a" stroke-width="2.2"/>
        <line x1="26" y1="-12" x2="26" y2="6" stroke="#ff9c2a" stroke-width="2.2"/>
      </g>
    </g>

    <!-- Forged iron volcanic bridge tying Act II -> Act III -->
    <g opacity="0.9">
      <rect x="492" y="${div32 - 22}" width="64" height="58" rx="3" fill="#3a2f3a" stroke="#0c080d" stroke-width="2.4"/>
      <path d="M498,${div32 - 12} h52 M498,${div32 + 2} h52 M498,${div32 + 16} h52 M498,${div32 + 28} h52" stroke="#6f5a69" stroke-width="2"/>
    </g>

    <!-- ================================================================ -->
    <!-- ACT II CONTINENT — COILS OF THE SERPENT (Toxic Marshlands)       -->
    <!-- ================================================================ -->
    <g class="kf-biome-continent kf-biome-act2" data-biome-region="act2">
      <!-- Marsh shallows ring -->
      <path d="M220,${div32 + 48} L348,${div32 + 24} L542,${div32 + 34} L746,${div32 + 22} L864,${div32 + 58} L874,${Math.round((div32 + div21) * 0.5)} L852,${div21 - 24} L724,${div21 + 6} L518,${div21 - 12} L316,${div21 + 8} L218,${div21 - 36} L206,${Math.round((div32 + div21) * 0.52)} Z"
        fill="rgba(78,242,130,0.10)" stroke="rgba(102,232,126,0.26)" stroke-width="3" stroke-dasharray="9 7"/>
      <!-- Peat cliff drop skirt -->
      <path d="M234,${div32 + 54} L356,${div32 + 32} L542,${div32 + 42} L740,${div32 + 30} L850,${div32 + 64} L860,${Math.round((div32 + div21) * 0.5)} L838,${div21 - 32} L716,${div21 - 4} L518,${div21 - 20} L322,${div21 - 2} L232,${div21 - 42} L222,${Math.round((div32 + div21) * 0.52)} Z"
        transform="translate(0, 18)" fill="#152b20" stroke="#08120d" stroke-width="3"/>
      <!-- Main swamp continent -->
      <path d="M234,${div32 + 54} L356,${div32 + 32} L542,${div32 + 42} L740,${div32 + 30} L850,${div32 + 64} L860,${Math.round((div32 + div21) * 0.5)} L838,${div21 - 32} L716,${div21 - 4} L518,${div21 - 20} L322,${div21 - 2} L232,${div21 - 42} L222,${Math.round((div32 + div21) * 0.52)} Z"
        fill="url(#kf-act2-land)" stroke="#0b1710" stroke-width="3.2" stroke-linejoin="round"/>
      <!-- Winding toxic sludge channel & lagoon pools -->
      <path d="M248,${div32 + 185} C360,${div32 + 135} 455,${div32 + 275} 562,${div32 + 235} C665,${div32 + 195} 740,${div32 + 320} 838,${div32 + 275}"
        fill="none" stroke="#183823" stroke-width="46" stroke-linecap="round"/>
      <path d="M248,${div32 + 185} C360,${div32 + 135} 455,${div32 + 275} 562,${div32 + 235} C665,${div32 + 195} 740,${div32 + 320} 838,${div32 + 275}"
        fill="none" stroke="#5ae052" stroke-width="26" stroke-linecap="round" opacity="0.46"/>
      <path d="M254,${div32 + 185} C360,${div32 + 135} 455,${div32 + 275} 562,${div32 + 235} C665,${div32 + 195} 740,${div32 + 320} 832,${div32 + 275}"
        fill="none" stroke="#b6ff6e" stroke-width="5" stroke-dasharray="18 14" stroke-linecap="round" opacity="0.55"/>
      <ellipse cx="352" cy="${div21 - 150}" rx="74" ry="28" fill="#214d2f" stroke="#6af05b" stroke-width="2" opacity="0.72"/>
      <ellipse cx="722" cy="${div32 + 128}" rx="68" ry="26" fill="#214d2f" stroke="#6af05b" stroke-width="2" opacity="0.68"/>
      <!-- Rusted Shipyard Freighter Hull & Crane -->
      <g transform="translate(298, ${div32 + 184}) rotate(-11)">
        <polygon points="-46,6 -36,-10 38,-10 50,4 36,16 -38,16" fill="#6b3b28" stroke="#180d09" stroke-width="2"/>
        <rect x="-24" y="-18" width="22" height="10" fill="#4f2d21" stroke="#180d09" stroke-width="1.6"/>
        <rect x="6" y="-14" width="16" height="6" fill="#8b4d32"/>
        <line x1="28" y1="-10" x2="40" y2="-32" stroke="#8d624a" stroke-width="2.4"/>
        <line x1="40" y1="-32" x2="18" y2="-26" stroke="#8d624a" stroke-width="1.6"/>
      </g>
      <g transform="translate(758, ${div21 - 158}) rotate(8)">
        <polygon points="-38,4 -28,-9 32,-9 42,6 28,14 -30,14" fill="#5e3627" stroke="#170c08" stroke-width="2"/>
        <line x1="-10" y1="-9" x2="16" y2="-28" stroke="#7d5945" stroke-width="2.2"/>
      </g>
      <!-- Arched Subway Tunnel Mouth & Rusted Rail Spurs -->
      <g transform="translate(466, ${div21 - 76})">
        <path d="M-30,12 L-30,-8 C-30,-24 30,-24 30,-8 L30,12 Z" fill="#525d66" stroke="#11161a" stroke-width="2.2"/>
        <path d="M-20,12 L-20,-5 C-20,-16 20,-16 20,-5 L20,12 Z" fill="#0d1317"/>
        <path d="M-11,12 L-20,44 M11,12 L20,44" stroke="#8594a1" stroke-width="2.2"/>
        <path d="M-13,18 h26 M-15,27 h30 M-18,36 h36" stroke="#4f3d32" stroke-width="2"/>
      </g>
      <!-- Bio-Spires & Marsh Pines -->
      ${renderBioSpire(268, div32 + 116, 0.95)}
      ${renderBioSpire(804, div32 + 162, 1.05)}
      ${renderBioSpire(788, div21 - 245, 0.9)}
      ${renderBioSpire(278, div21 - 110, 0.85)}
      ${renderPineTree(618, div32 + 104, 0.9, '#234734', '#4f8c66')}
      ${renderPineTree(642, div32 + 118, 0.78, '#1e3d2d', '#4f8c66')}
      ${renderPineTree(386, div21 - 248, 0.88, '#234734', '#58a86e')}
      ${renderPineTree(410, div21 - 236, 0.75, '#1e3d2d', '#58a86e')}
    </g>

    <!-- Cracked highway causeway joining Act I -> Act II -->
    <g opacity="0.92">
      <polygon points="528,${div21 - 24} 588,${div21 - 24} 598,${div21 + 42} 518,${div21 + 42}" fill="#4c4a49" stroke="#131110" stroke-width="2.4"/>
      <line x1="558" y1="${div21 - 16}" x2="558" y2="${div21 + 34}" stroke="#e3b84f" stroke-width="2.2" stroke-dasharray="7 6"/>
    </g>

    <!-- ================================================================ -->
    <!-- ACT I CONTINENT — LAND OF THE WOLF (Ochre Bandit Canyon Mesas)   -->
    <!-- ================================================================ -->
    <g class="kf-biome-continent kf-biome-act1" data-biome-region="act1">
      <!-- Coastal sandbar glow -->
      <path d="M214,${div21 + 34} L362,${div21 + 12} L574,${div21 + 26} L768,${div21 + 8} L866,${div21 + 48} L878,${Math.round((div21 + div10) * 0.52)} L848,${div10 + 18} L698,${div10 + 48} L518,${div10 + 26} L302,${div10 + 36} L212,${div10 - 16} L204,${Math.round((div21 + div10) * 0.48)} Z"
        fill="rgba(255,176,78,0.11)" stroke="rgba(240,176,96,0.28)" stroke-width="3" stroke-dasharray="10 7"/>
      <!-- Ochre cliff wall skirt -->
      <path d="M228,${div21 + 42} L368,${div21 + 20} L574,${div21 + 34} L760,${div21 + 16} L852,${div21 + 54} L864,${Math.round((div21 + div10) * 0.52)} L834,${div10 + 10} L692,${div10 + 38} L518,${div10 + 16} L310,${div10 + 26} L226,${div10 - 24} L218,${Math.round((div21 + div10) * 0.48)} Z"
        transform="translate(0, 20)" fill="#4f2612" stroke="#180a04" stroke-width="3.2"/>
      <!-- Main ochre wasteland canyon landmass -->
      <path d="M228,${div21 + 42} L368,${div21 + 20} L574,${div21 + 34} L760,${div21 + 16} L852,${div21 + 54} L864,${Math.round((div21 + div10) * 0.52)} L834,${div10 + 10} L692,${div10 + 38} L518,${div10 + 16} L310,${div10 + 26} L226,${div10 - 24} L218,${Math.round((div21 + div10) * 0.48)} Z"
        fill="url(#kf-act1-land)" stroke="#210e05" stroke-width="3.2" stroke-linejoin="round"/>
      <!-- Pale cracked saltpan basin highlight -->
      <ellipse cx="642" cy="${div10 - 230}" rx="126" ry="74" fill="#e0b97e" opacity="0.34"/>
      <ellipse cx="442" cy="${div10 - 110}" rx="132" ry="62" fill="#d89652" opacity="0.32"/>
      <!-- Winding dry canyon ravine crack -->
      <path d="M242,${div10 - 280} Q390,${div10 - 320} 492,${div10 - 220} T798,${div10 - 140}"
        fill="none" stroke="#642d14" stroke-width="18" stroke-linecap="round" opacity="0.46"/>
      <path d="M248,${div10 - 280} Q390,${div10 - 320} 492,${div10 - 220} T794,${div10 - 140}"
        fill="none" stroke="#3c190a" stroke-width="5" stroke-linecap="round" opacity="0.52"/>
      <!-- Pine-Ridge Snowline anchored cleanly beneath Jotunheim / Skadi -->
      <path d="M${Math.max(226, jotunPos.x - 155)},${Math.max(div21 + 26, jotunPos.y - 84)} L${jotunPos.x + 76},${Math.max(div21 + 22, jotunPos.y - 96)} L${jotunPos.x + 112},${jotunPos.y + 18} L${jotunPos.x + 28},${jotunPos.y + 72} L${Math.max(222, jotunPos.x - 148)},${jotunPos.y + 52} Z"
        fill="url(#kf-act1-snow)" stroke="#4c708a" stroke-width="2" stroke-linejoin="round" opacity="0.9"/>
      ${renderPineTree(Math.max(256, jotunPos.x - 92), Math.max(div21 + 76, jotunPos.y - 24), 0.96, '#274d59', '#eaf6ff')}
      ${renderPineTree(Math.max(282, jotunPos.x - 66), Math.max(div21 + 104, jotunPos.y + 22), 0.82, '#1f424f', '#eaf6ff')}
      ${renderPineTree(jotunPos.x + 68, Math.max(div21 + 82, jotunPos.y - 18), 0.88, '#2d5866', '#eaf6ff')}
      ${renderPineTree(jotunPos.x + 48, jotunPos.y + 42, 0.78, '#274d59', '#eaf6ff')}
      ${renderPineTree(jotunPos.x - 28, Math.max(div21 + 66, jotunPos.y - 52), 0.82, '#2d5866', '#eaf6ff')}
      <!-- Fenrir's Irradiated Industrial Den anchored cleanly behind Fenrir's node -->
      <circle cx="${fenrirPos.x + 18}" cy="${fenrirPos.y - 24}" r="94" fill="url(#kf-fenrir-rad)"/>
      <g transform="translate(${fenrirPos.x + 36}, ${fenrirPos.y - 44})">
        <polygon points="-44,18 -38,-18 -14,-30 14,-30 38,-18 44,18" fill="#2c2d30" stroke="#0d0e10" stroke-width="2.2" stroke-linejoin="round"/>
        <rect x="-32" y="-44" width="9" height="22" fill="#4f3e34" stroke="#0d0e10" stroke-width="1.6"/>
        <rect x="23" y="-44" width="9" height="22" fill="#4f3e34" stroke="#0d0e10" stroke-width="1.6"/>
        <!-- Wolf-fang reactor maw -->
        <polygon points="-18,18 -14,-6 0,-12 14,-6 18,18" fill="#10180e" stroke="#9ef01a" stroke-width="2"/>
        <polygon points="-11,-5 -7,4 -3,-8 0,3 4,-8 8,4 12,-5" fill="#d9f99d"/>
        <circle cx="-18" cy="-16" r="2.6" fill="#ff9c2a"/>
        <circle cx="18" cy="-16" r="2.6" fill="#ff9c2a"/>
      </g>
      <!-- Collapsed Rusted Highway Overpass Ruins -->
      <g opacity="0.82">
        <path d="M238,${div10 - 152} L426,${div10 - 196} M486,${div10 - 210} L774,${div10 - 278}"
          fill="none" stroke="#1f1612" stroke-width="24" stroke-linecap="butt"/>
        <path d="M238,${div10 - 152} L426,${div10 - 196} M486,${div10 - 210} L774,${div10 - 278}"
          fill="none" stroke="#4d4845" stroke-width="18" stroke-linecap="butt"/>
        <path d="M248,${div10 - 154} L418,${div10 - 194} M496,${div10 - 212} L764,${div10 - 276}"
          fill="none" stroke="#f0c14b" stroke-width="2" stroke-dasharray="10 9" opacity="0.86"/>
        <!-- Concrete piers under broken gap -->
        <rect x="330" y="${div10 - 164}" width="8" height="16" fill="#3b3532"/>
        <rect x="414" y="${div10 - 184}" width="8" height="18" fill="#3b3532"/>
        <rect x="488" y="${div10 - 201}" width="8" height="18" fill="#3b3532"/>
        <rect x="652" y="${div10 - 239}" width="8" height="16" fill="#3b3532"/>
        <!-- Tiny wrecked highway chassis -->
        <rect x="552" y="${div10 - 234}" width="18" height="8" rx="2" transform="rotate(-18 561 ${div10 - 230})" fill="#8f3c26" stroke="#180b07" stroke-width="1.4"/>
      </g>
      <!-- Stepped Flat-Top Canyon Mesas & Desert Scrub -->
      ${renderMesa(286, div10 - 72, 86, 44)}
      ${renderMesa(782, div10 - 52, 92, 48)}
      ${renderMesa(790, div10 - 224, 82, 44)}
      ${renderMesa(776, div10 - 414, 88, 46)}
      ${renderMesa(278, div10 - 332, 80, 44)}
      ${renderMesa(548, div10 - 66, 72, 36)}
      ${renderScrubTuft(648, div10 - 68)}
      ${renderScrubTuft(682, div10 - 152)}
      ${renderScrubTuft(716, div10 - 294)}
      ${renderScrubTuft(338, div10 - 118)}
      ${renderScrubTuft(252, div10 - 236)}
      ${renderScrubTuft(728, div10 - 368)}
      <!-- Arched stone subway hint sitting in lower canyon canyon-wall -->
      <g transform="translate(762, ${div10 - 134})">
        <rect x="-18" y="-12" width="36" height="22" rx="8" fill="#4f545c" stroke="#18120e" stroke-width="1.8"/>
        <rect x="-10" y="-4" width="20" height="14" rx="5" fill="#121417"/>
      </g>
    </g>

    <!-- Timber & frost footbridge linking Act 0 snow plateau -> Act I Bandit Canyon -->
    <g>
      <polygon points="354,${div10 - 6} 418,${div10 - 6} 410,${div10 + 62} 346,${div10 + 62}" fill="#6e4b30" stroke="#170e07" stroke-width="2.4"/>
      <path d="M356,${div10 + 6} h58 M354,${div10 + 18} h58 M352,${div10 + 30} h58 M350,${div10 + 42} h58 M348,${div10 + 54} h58" stroke="#9c724d" stroke-width="2.1"/>
    </g>

    <!-- ================================================================ -->
    <!-- ACT 0 CONTINENT — OUTPOST / TRAINING (Snowy Runic Plateau)       -->
    <!-- ================================================================ -->
    <g class="kf-biome-continent kf-biome-act0" data-biome-region="act0">
      <!-- Arctic ice-floe ring -->
      <path d="M204,${div10 + 82} L336,${div10 + 34} L524,${div10 + 54} L658,${div10 + 118} L678,${CANVAS_H - 64} L542,${CANVAS_H - 18} L286,${CANVAS_H - 14} L198,${CANVAS_H - 82} Z"
        fill="rgba(96,222,255,0.14)" stroke="rgba(146,232,255,0.34)" stroke-width="2.8" stroke-dasharray="9 6"/>
      <!-- Glacial ice cliff drop wall -->
      <path d="M214,${div10 + 86} L338,${div10 + 44} L516,${div10 + 62} L642,${div10 + 124} L660,${CANVAS_H - 72} L534,${CANVAS_H - 30} L292,${CANVAS_H - 26} L208,${CANVAS_H - 88} Z"
        transform="translate(0, 18)" fill="#3b617e" stroke="#0b1724" stroke-width="3.2"/>
      <!-- Sunlit snow plateau -->
      <path d="M214,${div10 + 86} L338,${div10 + 44} L516,${div10 + 62} L642,${div10 + 124} L660,${CANVAS_H - 72} L534,${CANVAS_H - 30} L292,${CANVAS_H - 26} L208,${CANVAS_H - 88} Z"
        fill="url(#kf-act0-snow)" stroke="#122638" stroke-width="3.2" stroke-linejoin="round"/>
      <!-- Ice terrace bevels -->
      <ellipse cx="428" cy="${CANVAS_H - 150}" rx="176" ry="92" fill="#e9f6ff" opacity="0.58"/>
      <!-- Engraved Nordic stone circle & glowing Bifrost Spire landmark -->
      <circle cx="${hubPos.x + 28}" cy="${hubPos.y - 8}" r="74" fill="url(#kf-bifrost-aura)"/>
      <ellipse cx="${hubPos.x}" cy="${hubPos.y + 8}" rx="56" ry="26" fill="none" stroke="#38b6d9" stroke-width="2.6" stroke-dasharray="6 4" opacity="0.72"/>
      <g transform="translate(${hubPos.x + 76}, ${hubPos.y - 54})">
        <polygon points="-14,22 -7,-28 0,-46 7,-28 14,22" fill="#3a5268" stroke="#0d1824" stroke-width="2"/>
        <polygon points="-4,16 0,-38 4,16" fill="#7ff7ff"/>
        <ellipse cx="0" cy="-16" rx="16" ry="5" fill="none" stroke="#ffd257" stroke-width="2.2"/>
        <circle cx="0" cy="-46" r="5.5" fill="#c9fcff" stroke="#38e0ff" stroke-width="2"/>
      </g>
      <!-- Standing runestones -->
      <g transform="translate(556, ${CANVAS_H - 170})">
        <polygon points="-8,14 -6,-14 0,-20 6,-14 8,14" fill="#5b7285" stroke="#13202b" stroke-width="1.8"/>
        <path d="M0,-12 v18 M0,-6 l4,4 M0,0 l-4,4" stroke="#66eeff" stroke-width="1.5" fill="none"/>
      </g>
      <g transform="translate(588, ${CANVAS_H - 122}) scale(0.84)">
        <polygon points="-8,14 -6,-14 0,-20 6,-14 8,14" fill="#5b7285" stroke="#13202b" stroke-width="1.8"/>
        <path d="M0,-10 v16" stroke="#66eeff" stroke-width="1.5"/>
      </g>
      <!-- Frosted pine clusters -->
      ${renderPineTree(238, div10 + 132, 0.92, '#285261', '#f0f9ff')}
      ${renderPineTree(262, div10 + 148, 0.78, '#1f424f', '#f0f9ff')}
      ${renderPineTree(586, div10 + 158, 0.95, '#285261', '#f0f9ff')}
      ${renderPineTree(614, div10 + 178, 0.82, '#1f424f', '#f0f9ff')}
      ${renderPineTree(618, CANVAS_H - 96, 0.9, '#285261', '#f0f9ff')}
      ${renderPineTree(232, CANVAS_H - 118, 0.82, '#1f424f', '#f0f9ff')}
    </g>

    <!-- Drifting arctic compass rose in open southeast fjord -->
    <g transform="translate(772, ${CANVAS_H - 154})" opacity="0.58">
      <circle cx="0" cy="0" r="46" fill="rgba(8,18,29,0.52)" stroke="#d9b25f" stroke-width="1.8"/>
      <circle cx="0" cy="0" r="36" fill="none" stroke="rgba(126,204,238,0.45)" stroke-width="1" stroke-dasharray="4 4"/>
      <polygon points="0,-42 7,-7 0,0 -7,-7" fill="#ffd257"/>
      <polygon points="0,42 7,7 0,0 -7,7" fill="#6888a6"/>
      <polygon points="42,0 7,7 0,0 7,-7" fill="#c9a556"/>
      <polygon points="-42,0 -7,7 0,0 -7,-7" fill="#6888a6"/>
      <circle cx="0" cy="0" r="4" fill="#eef8ff" stroke="#101a26" stroke-width="1.4"/>
      <text x="0" y="-49" text-anchor="middle" fill="#ffd257" font-size="11" font-weight="800" letter-spacing="1.5">N</text>
    </g>

    <!-- Crisp subtle tactile pixel dither grain across landmasses -->
    <rect x="${ACT_RAIL_RIGHT}" y="0" width="${CANVAS_W - ACT_RAIL_RIGHT}" height="${CANVAS_H}" fill="url(#kf-map-grain)" pointer-events="none"/>

    <!-- Subtle gilded realm horizon boundary lines -->
    <line x1="${ACT_RAIL_RIGHT}" y1="${div32}" x2="${CANVAS_W}" y2="${div32}" stroke="rgba(255, 118, 128, 0.25)" stroke-width="1.2" stroke-dasharray="5 8"/>
    <line x1="${ACT_RAIL_RIGHT}" y1="${div21}" x2="${CANVAS_W}" y2="${div21}" stroke="rgba(102, 240, 152, 0.24)" stroke-width="1.2" stroke-dasharray="5 8"/>
    <line x1="${ACT_RAIL_RIGHT}" y1="${div10}" x2="${CANVAS_W}" y2="${div10}" stroke="rgba(255, 198, 108, 0.28)" stroke-width="1.2" stroke-dasharray="5 8"/>
  `;
}

function stripBrackets(raw: string): string {
  const t = raw.trim();
  if (t.startsWith('[') && t.endsWith(']')) return t.slice(1, -1);
  return t;
}

export class OverworldUi {
  private readonly root: HTMLElement;
  private readonly cb: OverworldUiCallbacks;
  private visible = false;
  private selectedNodeId = 'act1_canyon';
  private actFilter: ActId | 'all' = 'all';
  private lastSig = '';
  private mapWrapRef: HTMLElement | null = null;
  private miniThumbRef: HTMLElement | null = null;
  private pendingScrollNodeId: string | null = null;
  private pendingScrollAct: ActId | 'all' | null = null;

  constructor(parent: HTMLElement, callbacks: OverworldUiCallbacks) {
    this.cb = callbacks;
    this.root = document.createElement('div');
    this.root.className = 'kf-overworld-screen kf-interactive';
    this.root.style.display = 'none';
    this.root.dataset.uiInteractive = 'true';
    parent.appendChild(this.root);
  }

  private playConfirm(): void {
    if (this.cb.onPlayUiConfirm) this.cb.onPlayUiConfirm();
    else this.cb.onPlayUiClick();
  }

  public setVisible(visible: boolean, state?: SimState): void {
    if (this.visible === visible) return;
    this.visible = visible;
    this.root.style.display = visible ? 'flex' : 'none';
    if (visible && state) {
      const combatFrontier = state.unlockedNodeIds.find((id) => {
        if (state.clearedNodeIds.includes(id)) return false;
        const n = OVERWORLD_NODE_BY_ID.get(id);
        return Boolean(
          n && (n.nodeType === 'combat' || n.nodeType === 'boss' || n.nodeType === 'arena'),
        );
      });
      const anyFrontier = state.unlockedNodeIds.find(
        (id) => !state.clearedNodeIds.includes(id) && id !== 'act0_hub',
      );
      const candidate =
        combatFrontier ??
        anyFrontier ??
        state.currentNodeId ??
        'act1_canyon';
      this.selectedNodeId = OVERWORLD_NODE_BY_ID.has(candidate)
        ? candidate
        : 'act1_canyon';
      this.mapWrapRef = null;
      this.miniThumbRef = null;
      this.pendingScrollNodeId = state.currentNodeId || this.selectedNodeId;
      this.pendingScrollAct = null;
      this.lastSig = '';
    }
  }

  public render(
    state: SimState,
    controllerStatus?: ControllerStatus,
    prompts?: GamepadGlyphSet,
  ): void {
    if (!this.visible) return;

    const activeDevice = controllerStatus?.activeDevice ?? 'keyboard';
    const sig = [
      state.currentNodeId,
      state.player.outcastId,
      state.player.skinId,
      state.clearedNodeIds.join(','),
      state.unlockedNodeIds.join(','),
      state.loopCount,
      state.player.gold,
      this.selectedNodeId,
      String(this.actFilter),
      activeDevice,
      controllerStatus?.gamepadProfile ?? 'generic',
      prompts?.workbench ?? '',
      prompts?.cancel ?? '',
      `pv:${getSpritePreviewVersion()}`,
    ].join('|');

    if (sig === this.lastSig) return;
    const prevScrollTop = this.mapWrapRef?.scrollTop ?? null;
    const prevScrollLeft = this.mapWrapRef?.scrollLeft ?? null;
    this.lastSig = sig;

    const clearedSet = new Set(state.clearedNodeIds);
    const unlockedSet = new Set(state.unlockedNodeIds);
    const layout = computeOverworldLayout();
    const posMap = layout.positions;
    const activeOutcast = getOutcastDef(state.player.outcastId);
    const outcastMarkerUrl = getOutcastPortraitUrl(state.player.outcastId, state.player.skinId, 34);

    this.root.innerHTML = '';

    // 1. Sleek Single-Line Header Bar
    const header = document.createElement('div');
    header.className = 'kf-overworld-header';

    const brand = document.createElement('div');
    brand.className = 'kf-overworld-brand';
    brand.innerHTML = `
      <div class="kf-modal-icon-badge" style="width:28px;height:28px;">${svgIcon('compass', 16)}</div>
      <div style="display:flex;align-items:center;gap:10px;white-space:nowrap;">
        <strong style="font-family:var(--kf-font-display);font-size:15px;color:#fff;letter-spacing:0.12em;">MIDGARD REALM MAP</strong>
        <span class="kf-pill kf-pill-cyan">LOOP ${state.loopCount}</span>
        <span class="kf-pill kf-pill-emerald">${state.clearedNodeIds.length}/${OVERWORLD_NODES.length}</span>
        <span class="kf-pill kf-pill-gold">${svgIcon('gold', 11)} ${state.player.gold}G</span>
      </div>
    `;

    const actsBar = document.createElement('div');
    actsBar.className = 'kf-seg-group kf-overworld-acts';
    const actTabs: Array<{ val: ActId | 'all'; label: string }> = [
      { val: 'all', label: 'ALL' },
      { val: 0, label: 'HUB' },
      { val: 1, label: 'ACT I' },
      { val: 2, label: 'ACT II' },
      { val: 3, label: 'ACT III' },
    ];
    for (const tab of actTabs) {
      const isSelected = this.actFilter === tab.val;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `kf-seg-btn${isSelected ? ' active' : ''}`;
      btn.textContent = tab.label;
      btn.dataset.testid = `overworld-act-${tab.val}`;
      btn.dataset.gpTabGroup = 'overworld-acts';
      if (isSelected) btn.dataset.gpTabActive = 'true';
      btn.addEventListener('click', () => {
        this.cb.onPlayUiClick();
        this.actFilter = tab.val;
        this.pendingScrollAct = tab.val;
        this.lastSig = '';
      });
      actsBar.appendChild(btn);
    }

    const actionsRight = document.createElement('div');
    actionsRight.className = 'kf-overworld-actions';

    const benchKey =
      activeDevice === 'touch'
        ? ''
        : stripBrackets(prompts?.workbench ?? 'TAB');
    const benchBtn = document.createElement('button');
    benchBtn.type = 'button';
    benchBtn.className = 'kf-btn kf-btn-sm';
    benchBtn.innerHTML = `${svgIcon('workbench', 13)}<span>BENCH</span>${benchKey ? `<span class="kf-kbd">${benchKey}</span>` : ''}`;
    benchBtn.dataset.testid = 'overworld-workbench-btn';
    benchBtn.addEventListener('click', () => {
      this.cb.onPlayUiClick();
      this.cb.onOpenWorkbench();
    });

    const hubKey =
      activeDevice === 'gamepad' && prompts ? stripBrackets(prompts.cancel) : '';
    const hubBtn = document.createElement('button');
    hubBtn.type = 'button';
    hubBtn.className = 'kf-btn kf-btn-sm kf-btn-gold';
    hubBtn.innerHTML = `${svgIcon('hub', 13)}<span>HUB</span>${hubKey ? `<span class="kf-kbd kf-kbd-gold">${hubKey}</span>` : ''}`;
    hubBtn.dataset.testid = 'overworld-return-hub';
    hubBtn.addEventListener('click', () => {
      this.cb.onPlayUiClick();
      this.cb.onReturnToHub();
    });

    actionsRight.append(benchBtn, hubBtn);
    header.append(brand, actsBar, actionsRight);

    // 2. Main Split (Illustrated Continent Map Stage + Floating Act Mini-Scroll + Sidebar)
    const main = document.createElement('div');
    main.className = 'kf-overworld-main';

    const mapStage = document.createElement('div');
    mapStage.className = 'kf-overworld-stage';

    const mapWrap = document.createElement('div');
    mapWrap.className = 'kf-overworld-map-wrap kf-scroll';
    this.mapWrapRef = mapWrap;

    const canvas = document.createElement('div');
    canvas.className = 'kf-overworld-canvas';
    canvas.style.width = `${CANVAS_W}px`;
    canvas.style.height = `${CANVAS_H}px`;

    // Illustrated Biome Terrain SVG Layer
    const svgNS = 'http://www.w3.org/2000/svg';
    const terrainSvg = document.createElementNS(svgNS, 'svg');
    terrainSvg.setAttribute('class', 'kf-overworld-terrain-svg');
    terrainSvg.setAttribute('viewBox', `0 0 ${CANVAS_W} ${CANVAS_H}`);
    terrainSvg.dataset.testid = 'overworld-terrain-backdrop';
    terrainSvg.innerHTML = buildIllustratedTerrainSvg(layout);
    canvas.appendChild(terrainSvg);

    // Dedicated Left Act Banner Rail (clean parchment/iron realm plaques)
    const actRail = document.createElement('div');
    actRail.className = 'kf-overworld-act-rail';
    actRail.style.width = `${ACT_RAIL_RIGHT}px`;
    canvas.appendChild(actRail);

    for (const meta of ACT_META) {
      const band = layout.actBands[meta.act];
      const actNodes = OVERWORLD_NODES.filter((n) => n.act === meta.act);
      const actCleared = actNodes.filter((n) => clearedSet.has(n.id)).length;
      const lbl = document.createElement('div');
      lbl.className = 'kf-overworld-act-banner';
      lbl.style.top = `${band.bannerY}px`;
      lbl.style.borderLeftColor = meta.color;
      lbl.style.color = meta.color;
      const fullTitle = ACT_TITLES[meta.act];
      const parts = fullTitle.split(' — ');
      lbl.innerHTML = `
        <div class="kf-act-banner-top">
          <span class="kf-act-banner-kicker">${parts.length === 2 ? parts[0] : meta.tag}</span>
          <span class="kf-act-banner-count">${actCleared}/${actNodes.length}</span>
        </div>
        <div class="kf-act-banner-name">${parts.length === 2 ? parts[1] : fullTitle}</div>
        <div class="kf-act-banner-sub">${meta.subtitle}</div>
      `;
      canvas.appendChild(lbl);
    }

    // SVG Ground-Cased Stepping-Stone Routes Layer
    const routesSvg = document.createElementNS(svgNS, 'svg');
    routesSvg.setAttribute('class', 'kf-overworld-svg');
    routesSvg.setAttribute('viewBox', `0 0 ${CANVAS_W} ${CANVAS_H}`);

    const drawnEdges = new Set<string>();
    for (const node of OVERWORLD_NODES) {
      const fromPos = posMap.get(node.id)!;
      for (const targetId of node.connections) {
        const edgeKey = node.id < targetId ? `${node.id}::${targetId}` : `${targetId}::${node.id}`;
        if (drawnEdges.has(edgeKey)) continue;
        drawnEdges.add(edgeKey);

        const targetPos = posMap.get(targetId);
        if (!targetPos) continue;

        const edgeState = classifyOverworldEdgeState(node.id, targetId, clearedSet, unlockedSet);
        const style = getOverworldEdgeStyle(edgeState);

        const dx = targetPos.x - fromPos.x;
        const dy = targetPos.y - fromPos.y;
        const len = Math.hypot(dx, dy) || 1;
        const bend = Math.min(20, len * 0.11) * (fromPos.x <= targetPos.x ? 1 : -1);
        const mx = (fromPos.x + targetPos.x) * 0.5 - (dy / len) * bend * 0.45;
        const my = (fromPos.y + targetPos.y) * 0.5 + (dx / len) * bend * 0.45;
        const d = `M ${fromPos.x} ${fromPos.y} Q ${mx.toFixed(1)} ${my.toFixed(1)} ${targetPos.x} ${targetPos.y}`;

        // Dark carved road bed casing guarantees pop over snow, sand, acid, and lava
        const casing = document.createElementNS(svgNS, 'path');
        casing.setAttribute('d', d);
        casing.setAttribute('fill', 'none');
        casing.setAttribute('stroke-linecap', 'round');
        casing.setAttribute('stroke', 'rgba(7, 10, 16, 0.88)');
        casing.setAttribute('stroke-width', edgeState === 'locked' ? '5.2' : '8.2');
        casing.setAttribute('opacity', edgeState === 'locked' ? '0.72' : '0.92');
        if (edgeState === 'locked') {
          casing.setAttribute('stroke-dasharray', '7 6');
        }
        routesSvg.appendChild(casing);

        // Primary trail stroke
        const path = document.createElementNS(svgNS, 'path');
        path.setAttribute('d', d);
        path.setAttribute('fill', 'none');
        path.setAttribute('stroke-linecap', 'round');
        path.setAttribute('stroke', style.stroke);
        path.setAttribute('stroke-width', String(style.width));
        path.setAttribute('opacity', String(style.opacity));
        path.dataset.edgeState = edgeState;
        if (style.dashArray) {
          path.setAttribute('stroke-dasharray', style.dashArray);
        }
        if (edgeState === 'unlocked') {
          path.setAttribute('class', 'kf-route-stepping-stones');
        }
        routesSvg.appendChild(path);

        // Inner radiant stepping-stone / royal-gold thread highlight
        if (style.innerStroke) {
          const inner = document.createElementNS(svgNS, 'path');
          inner.setAttribute('d', d);
          inner.setAttribute('fill', 'none');
          inner.setAttribute('stroke-linecap', 'round');
          inner.setAttribute('stroke', style.innerStroke);
          inner.setAttribute('stroke-width', edgeState === 'completed' ? '1.8' : '2.2');
          if (edgeState === 'unlocked') {
            inner.setAttribute('stroke-dasharray', '1 10');
            inner.setAttribute('stroke-dashoffset', '5');
            inner.setAttribute('class', 'kf-route-frontier');
          }
          routesSvg.appendChild(inner);
        }
      }
    }
    canvas.appendChild(routesSvg);

    // Interactive Overworld Nodes with Strict Visual Hierarchy
    for (const node of OVERWORLD_NODES) {
      const pos = posMap.get(node.id)!;
      const visualState = classifyOverworldNodeState(node.id, clearedSet, unlockedSet);
      const isCleared = visualState === 'completed';
      const isReachable = visualState === 'reachable';
      const isLocked = visualState === 'locked';
      const isDeployable = !isLocked;
      const isCurrent = state.currentNodeId === node.id;
      const isSelected = this.selectedNodeId === node.id;
      const shouldPulse = shouldPulseOverworldNode(node.id, visualState, this.selectedNodeId);
      const dimmed = this.actFilter !== 'all' && node.act !== this.actFilter;
      const typeMeta = NODE_TYPE_META[node.nodeType];

      const btn = document.createElement('button');
      btn.type = 'button';
      const classes = ['kf-map-node', node.nodeType, visualState];
      if (isCleared) classes.push('cleared');
      if (isReachable) classes.push('unlocked');
      if (isCurrent) classes.push('current');
      if (isSelected) classes.push(isLocked ? 'inspecting' : 'selected');
      if (shouldPulse) classes.push('pulsing');
      btn.className = classes.join(' ');
      btn.style.left = `${pos.x}px`;
      btn.style.top = `${pos.y}px`;
      if (dimmed) btn.style.opacity = '0.24';
      btn.dataset.testid = `map-node-${node.id}`;
      btn.dataset.nodeState = visualState;
      btn.dataset.nodeAct = String(node.act);

      const badgeIcon: IconName = isCleared ? 'check' : isLocked ? 'lock' : typeMeta.icon;
      const lockBadge = isLocked
        ? `<span class="kf-node-lock-badge" aria-hidden="true">${svgIcon('lock', 9)}</span>`
        : '';

      btn.innerHTML = `
        ${lockBadge}
        <span class="kf-map-node-type">${svgIcon(badgeIcon, 10)} ${typeMeta.label}</span>
        <span class="kf-map-node-label">${node.displayName}</span>
      `;

      btn.addEventListener('click', () => {
        if (this.selectedNodeId === node.id && isDeployable) {
          this.playConfirm();
          this.cb.onDeployNode(node.id);
        } else {
          this.cb.onPlayUiClick();
          this.selectedNodeId = node.id;
          this.lastSig = '';
        }
      });

      btn.addEventListener('dblclick', () => {
        if (isDeployable) {
          this.playConfirm();
          this.cb.onDeployNode(node.id);
        }
      });

      canvas.appendChild(btn);
    }

    // Active Outcast Pixel-Art Avatar Marker pinned cleanly to current node (side-dock if a node sits overhead)
    const curPos = posMap.get(state.currentNodeId) ?? posMap.get('act0_hub');
    if (curPos) {
      const hasOverheadNode = OVERWORLD_NODES.some((n) => {
        if (n.id === state.currentNodeId) return false;
        const np = posMap.get(n.id);
        return Boolean(np && np.y < curPos.y && curPos.y - np.y < 76 && Math.abs(np.x - curPos.x) < 92);
      });
      const marker = document.createElement('div');
      marker.className = `kf-overworld-avatar-marker${hasOverheadNode ? ' side-left' : ''}`;
      marker.dataset.testid = 'overworld-player-marker';
      marker.style.left = hasOverheadNode ? `${curPos.x - 56}px` : `${curPos.x}px`;
      marker.style.top = hasOverheadNode ? `${curPos.y - 2}px` : `${curPos.y - 34}px`;
      marker.style.setProperty('--outcast-accent', activeOutcast.accentColor);
      marker.title = `${activeOutcast.name} is here`;
      marker.innerHTML = hasOverheadNode
        ? `
          <div class="kf-avatar-marker-stack">
            <span class="kf-avatar-marker-tag">${activeOutcast.name}</span>
            <div class="kf-avatar-marker-disc">
              ${outcastMarkerUrl ? `<img class="kf-pixel-img" src="${outcastMarkerUrl}" width="26" height="26" alt="${activeOutcast.name}">` : svgIcon('clone', 15)}
            </div>
          </div>
          <span class="kf-avatar-marker-pin-right"></span>
        `
        : `
          <span class="kf-avatar-marker-tag">${activeOutcast.name}</span>
          <div class="kf-avatar-marker-disc">
            ${outcastMarkerUrl ? `<img class="kf-pixel-img" src="${outcastMarkerUrl}" width="26" height="26" alt="${activeOutcast.name}">` : svgIcon('clone', 15)}
          </div>
          <span class="kf-avatar-marker-pin"></span>
        `;
      canvas.appendChild(marker);
    }

    mapWrap.appendChild(canvas);

    // Floating Right Act Mini-Scroll / Realm Progress Navigator (keeps Acts II–III visible above the fold)
    const miniScroll = document.createElement('aside');
    miniScroll.className = 'kf-overworld-mini-scroll';
    miniScroll.dataset.testid = 'overworld-mini-scroll';
    miniScroll.setAttribute('aria-label', 'Realm progress scroll');

    const miniHeader = document.createElement('div');
    miniHeader.className = 'kf-mini-scroll-head';
    miniHeader.textContent = 'REALMS';

    const miniTrack = document.createElement('div');
    miniTrack.className = 'kf-mini-scroll-track';

    const miniThumb = document.createElement('div');
    miniThumb.className = 'kf-mini-scroll-thumb';
    this.miniThumbRef = miniThumb;
    miniTrack.appendChild(miniThumb);

    const curNodeDef = OVERWORLD_NODE_BY_ID.get(state.currentNodeId);
    for (const meta of ACT_META) {
      const actNodes = OVERWORLD_NODES.filter((n) => n.act === meta.act);
      const actCleared = actNodes.filter((n) => clearedSet.has(n.id)).length;
      const actReachable = actNodes.filter(
        (n) => !clearedSet.has(n.id) && unlockedSet.has(n.id),
      ).length;
      const isHere = curNodeDef?.act === meta.act;
      const isActiveFilter = this.actFilter === meta.act;
      const pct = actNodes.length > 0 ? Math.round((actCleared / actNodes.length) * 100) : 0;

      const seg = document.createElement('button');
      seg.type = 'button';
      seg.className = `kf-mini-act-seg${isHere ? ' here' : ''}${isActiveFilter ? ' active' : ''}${actReachable > 0 ? ' frontier' : ''}`;
      seg.dataset.testid = `mini-scroll-act-${meta.act}`;
      seg.style.setProperty('--act-color', meta.color);
      seg.style.setProperty('--act-land', meta.landFill);
      seg.title = `${ACT_TITLES[meta.act]} — ${actCleared}/${actNodes.length} cleared (click to jump)`;
      seg.innerHTML = `
        <span class="kf-mini-act-num">${meta.short}</span>
        <span class="kf-mini-act-bar"><span style="height:${pct}%;background:${meta.color};"></span></span>
        <span class="kf-mini-act-ratio">${actCleared}/${actNodes.length}</span>
        ${isHere ? '<span class="kf-mini-act-you" title="Current realm"></span>' : ''}
      `;
      seg.addEventListener('click', () => {
        this.cb.onPlayUiClick();
        this.scrollToAct(meta.act, true);
      });
      miniTrack.appendChild(seg);
    }

    const locateBtn = document.createElement('button');
    locateBtn.type = 'button';
    locateBtn.className = 'kf-mini-locate-btn';
    locateBtn.dataset.testid = 'mini-scroll-locate';
    locateBtn.title = 'Center on current Outcast location';
    locateBtn.innerHTML = svgIcon('target', 12);
    locateBtn.addEventListener('click', () => {
      this.cb.onPlayUiClick();
      this.scrollToNode(state.currentNodeId, true);
    });

    miniScroll.append(miniHeader, miniTrack, locateBtn);

    // Compact legend pinned bottom-left of map stage
    const legend = document.createElement('div');
    legend.className = 'kf-overworld-legend';
    legend.innerHTML = `
      <span class="kf-legend-item"><i class="dot cleared"></i>CLEARED</span>
      <span class="kf-legend-item"><i class="dot unlocked"></i>ROUTE OPEN</span>
      <span class="kf-legend-item"><i class="dot locked"></i>SEALED</span>
    `;

    mapWrap.addEventListener('scroll', () => this.syncMiniScrollThumb(), { passive: true });
    mapStage.append(mapWrap, miniScroll, legend);

    // 3. Tactical Node Preview Sidebar
    const sidebar = document.createElement('div');
    sidebar.className = 'kf-overworld-sidebar kf-scroll';
    const selNode = OVERWORLD_NODE_BY_ID.get(this.selectedNodeId) ?? OVERWORLD_NODES[0];
    const selVisual = classifyOverworldNodeState(selNode.id, clearedSet, unlockedSet);
    const selCleared = selVisual === 'completed';
    const selUnlocked = selVisual !== 'locked';
    const bossDef = selNode.bossId ? getBossDef(selNode.bossId) : null;
    const selTypeMeta = NODE_TYPE_META[selNode.nodeType];

    const statusPill = selCleared
      ? `<span class="kf-pill kf-pill-emerald">${svgIcon('check', 11)} CLEARED</span>`
      : selUnlocked
        ? `<span class="kf-pill kf-pill-gold">${svgIcon('bifrost', 11)} REACHABLE</span>`
        : `<span class="kf-pill kf-pill-sealed">${svgIcon('lock', 11)} SEALED</span>`;

    const rawTier = Math.max(0, Math.min(6, Math.round(selNode.difficultyTier)));
    const skullFillCount = rawTier;
    const skullColor =
      rawTier >= 5 ? '#ff3d5e' : rawTier >= 3 ? '#ff9c2a' : rawTier >= 1 ? '#ffd257' : '#58e3ff';
    const skullsHtml = Array.from({ length: 6 }, (_, i) =>
      `<span class="kf-skull-pip ${i < skullFillCount ? 'filled' : 'dim'}" style="${i < skullFillCount ? `color:${skullColor};` : ''}">${svgIcon('skull', 13)}</span>`,
    ).join('');
    const threatText = rawTier === 0 ? 'SAFE' : `${rawTier}/6`;

    const pal = selNode.palette;
    const swatchGrad = `linear-gradient(90deg, ${pal.floorColorA} 0%, ${pal.floorColorB} 45%, ${pal.wallTopColor} 78%, ${pal.wallFaceColor} 100%)`;

    const headerCard = document.createElement('div');
    headerCard.className = 'kf-biome-header-card';
    headerCard.innerHTML = `
      <div class="kf-biome-swatch-bar" style="background:${swatchGrad};"></div>
      <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;margin-bottom:7px;margin-top:2px;">
        <span class="kf-pill kf-pill-gold">${svgIcon(selTypeMeta.icon, 11)} ${selTypeMeta.label}</span>
        ${statusPill}
      </div>
      <div style="font-family:var(--kf-font-display);font-size:19px;font-weight:800;color:#fff;letter-spacing:0.08em;line-height:1.15;">${selNode.displayName}</div>
      <div style="font-size:11.5px;color:var(--kf-cyan);margin-top:3px;">${ACT_TITLES[selNode.act]}</div>
    `;

    const intelCard = document.createElement('div');
    intelCard.className = 'kf-card';
    intelCard.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;font-size:11.5px;gap:6px;">
        <span style="color:var(--kf-text-dim);">THREAT TIER</span>
        <span class="kf-skulls-tray" title="Threat Tier ${threatText}" data-testid="overworld-threat-skulls">
          <span class="kf-skulls">${skullsHtml}</span>
          <strong class="kf-skulls-num" style="color:${skullColor};">${threatText}</strong>
        </span>
      </div>
      <div style="display:flex;justify-content:space-between;align-items:center;font-size:11.5px;">
        <span style="color:var(--kf-text-dim);">WEATHER</span>
        <strong style="font-family:var(--kf-font);color:#eef6ff;">${pal.weather.toUpperCase()}</strong>
      </div>
      <div style="display:flex;flex-direction:column;gap:4px;font-size:11.5px;">
        <div style="display:flex;justify-content:space-between;">
          <span style="color:var(--kf-text-dim);">DESTRUCTIBLE COVER</span>
          <strong style="font-family:var(--kf-font);color:var(--kf-amber);">${Math.round(selNode.destructibleRatio * 100)}%</strong>
        </div>
        <div class="kf-progress-track">
          <div class="kf-progress-fill gold" style="width:${Math.round(selNode.destructibleRatio * 100)}%;"></div>
        </div>
      </div>
    `;

    sidebar.append(headerCard, intelCard);

    if (bossDef) {
      const bossPortrait = getBossPortraitUrl(bossDef.spritePhase1Key, 56);
      const bossCard = document.createElement('div');
      bossCard.className = 'kf-boss-trophy-card';
      bossCard.style.borderColor = bossDef.phase2Color;
      bossCard.innerHTML = `
        <div class="kf-boss-portrait">
          ${bossPortrait ? `<img class="kf-pixel-img" src="${bossPortrait}" width="48" height="48" alt="${bossDef.phase1Name}">` : svgIcon('skull', 24)}
        </div>
        <div style="flex:1;min-width:0;">
          <div style="font-family:var(--kf-font-display);font-size:10px;color:${bossDef.phase2Color};font-weight:800;letter-spacing:0.12em;">MAJOR TWO-PHASE BOSS</div>
          <div style="font-family:var(--kf-font-display);font-size:14px;font-weight:800;color:${bossDef.accentColor};">${bossDef.phase1Name}</div>
          <div style="font-size:11px;color:var(--kf-text-dim);">P2 → <strong style="color:${bossDef.phase2Color};">${bossDef.phase2Name}</strong></div>
        </div>
      `;
      sidebar.appendChild(bossCard);
    }

    // Hostiles Detected Chips
    const hostilesCard = document.createElement('div');
    hostilesCard.className = 'kf-card';
    const enemyChips = selNode.enemyPool
      .slice(0, 6)
      .map((eid) => {
        const ed = getEnemyDef(eid);
        return `<span class="kf-pill" style="border-color:${ed.tintColor}66;color:${ed.tintColor};background:rgba(8,12,20,0.66);">${ed.name}</span>`;
      })
      .join('');
    hostilesCard.innerHTML = `
      <div style="font-family:var(--kf-font-display);font-size:10.5px;color:var(--kf-text-dim);font-weight:800;letter-spacing:0.1em;">HOSTILES DETECTED</div>
      <div style="display:flex;flex-wrap:wrap;gap:5px;margin-top:2px;">
        ${enemyChips || '<span class="kf-pill kf-pill-emerald">SAFE ZONE</span>'}
      </div>
    `;
    sidebar.appendChild(hostilesCard);

    // Clickable Connected Route Chips (with state icons)
    const routesCard = document.createElement('div');
    routesCard.className = 'kf-card';
    const routesTitle = document.createElement('div');
    routesTitle.style.fontFamily = 'var(--kf-font-display)';
    routesTitle.style.fontSize = '10.5px';
    routesTitle.style.color = 'var(--kf-text-dim)';
    routesTitle.style.fontWeight = '800';
    routesTitle.style.letterSpacing = '0.1em';
    routesTitle.textContent = 'CONNECTED ROUTES';
    const routesRow = document.createElement('div');
    routesRow.style.display = 'flex';
    routesRow.style.flexWrap = 'wrap';
    routesRow.style.gap = '5px';
    routesRow.style.marginTop = '3px';
    for (const cid of selNode.connections) {
      const targetNode = OVERWORLD_NODE_BY_ID.get(cid);
      const cState = classifyOverworldNodeState(cid, clearedSet, unlockedSet);
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = `kf-btn kf-btn-sm kf-btn-ghost kf-route-chip ${cState}`;
      chip.style.padding = '3px 8px';
      chip.style.fontSize = '10px';
      chip.innerHTML = `${svgIcon(cState === 'completed' ? 'check' : cState === 'reachable' ? 'chevronRight' : 'lock', 9)}<span>${targetNode?.displayName ?? cid}</span>`;
      chip.addEventListener('click', () => {
        this.cb.onPlayUiClick();
        this.selectedNodeId = cid;
        this.pendingScrollNodeId = cid;
        this.lastSig = '';
      });
      routesRow.appendChild(chip);
    }
    routesCard.append(routesTitle, routesRow);
    sidebar.appendChild(routesCard);

    // Hero Deploy CTA
    const deployBtn = document.createElement('button');
    deployBtn.type = 'button';
    deployBtn.className = selUnlocked
      ? selNode.nodeType === 'boss'
        ? 'kf-btn kf-btn-danger kf-btn-lg'
        : 'kf-btn kf-btn-primary kf-btn-lg'
      : 'kf-btn';
    deployBtn.disabled = !selUnlocked;
    deployBtn.dataset.testid = 'overworld-deploy-btn';
    deployBtn.style.marginTop = 'auto';
    deployBtn.style.fontSize = '13px';
    deployBtn.style.padding = '11px 14px';
    deployBtn.innerHTML = selUnlocked
      ? selNode.nodeType === 'hub'
        ? `${svgIcon('hub', 15)}<span>RETURN TO OUTPOST HUB</span>`
        : `${svgIcon(selNode.nodeType === 'boss' ? 'skull' : 'bifrost', 15)}<span>DEPLOY · ${selNode.displayName}</span>`
      : `${svgIcon('lock', 14)}<span>CLEAR ADJACENT NODE</span>`;
    deployBtn.addEventListener('click', () => {
      if (!selUnlocked) return;
      this.playConfirm();
      this.cb.onDeployNode(selNode.id);
    });
    sidebar.appendChild(deployBtn);

    main.append(mapStage, sidebar);
    this.root.append(header, main);

    // Restore prior scroll position, then execute smooth/instant focus if queued
    if (prevScrollTop !== null && prevScrollLeft !== null) {
      mapWrap.scrollTop = prevScrollTop;
      mapWrap.scrollLeft = prevScrollLeft;
    }

    if (this.pendingScrollAct !== null) {
      const targetAct = this.pendingScrollAct;
      this.pendingScrollAct = null;
      this.scrollToAct(targetAct, prevScrollTop !== null);
    } else if (this.pendingScrollNodeId !== null) {
      const targetId = this.pendingScrollNodeId;
      this.pendingScrollNodeId = null;
      const anchorPos = posMap.get(targetId);
      const selPos = posMap.get(selNode.id);
      if (prevScrollTop === null && anchorPos && selPos) {
        // On first open, center gracefully between player's current node & frontier destination
        const midY = anchorPos.y * 0.45 + selPos.y * 0.55;
        const vh = mapWrap.clientHeight || 660;
        mapWrap.scrollTop = Math.max(0, Math.min(CANVAS_H - vh, Math.round(midY - vh * 0.58)));
      } else {
        this.scrollToNode(targetId, true);
      }
    } else if (prevScrollTop === null) {
      this.scrollToNode(selNode.id, false);
    }

    this.syncMiniScrollThumb();
  }

  private syncMiniScrollThumb(): void {
    const wrap = this.mapWrapRef;
    const thumb = this.miniThumbRef;
    if (!wrap || !thumb) return;
    const scrollH = Math.max(1, wrap.scrollHeight || CANVAS_H);
    const viewH = Math.max(120, Math.min(scrollH, wrap.clientHeight || 660));
    const topPct = Math.max(0, Math.min(100, (wrap.scrollTop / scrollH) * 100));
    const heightPct = Math.max(12, Math.min(100 - topPct, (viewH / scrollH) * 100));
    thumb.style.top = `${topPct.toFixed(1)}%`;
    thumb.style.height = `${heightPct.toFixed(1)}%`;
  }

  private scrollToNode(nodeId: string, smooth: boolean): void {
    const wrap = this.mapWrapRef;
    if (!wrap) return;
    const layout = computeOverworldLayout();
    const pos = layout.positions.get(nodeId);
    if (!pos) return;
    const vh = wrap.clientHeight || 660;
    const targetTop = Math.max(0, Math.min(CANVAS_H - vh, Math.round(pos.y - vh * 0.52)));
    if (smooth && typeof wrap.scrollTo === 'function') {
      wrap.scrollTo({ top: targetTop, behavior: 'smooth' });
    } else {
      wrap.scrollTop = targetTop;
    }
    this.syncMiniScrollThumb();
  }

  private scrollToAct(act: ActId | 'all', smooth = true): void {
    const wrap = this.mapWrapRef;
    if (!wrap || act === 'all') return;
    const layout = computeOverworldLayout();
    const band = layout.actBands[act];
    const targetTop = Math.max(0, band.minY - 84);
    if (smooth && typeof wrap.scrollTo === 'function') {
      wrap.scrollTo({ top: targetTop, behavior: 'smooth' });
    } else {
      wrap.scrollTop = targetTop;
    }
    this.syncMiniScrollThumb();
  }

  public dispose(): void {
    this.root.remove();
  }
}
