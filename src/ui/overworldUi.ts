// ============================================================================
// KRUNKEDFALL — Full-Bleed Pixel-Art Overworld Map (Act 0 -> Act 3)
// ============================================================================
// Renders the packed nearest-neighbor pixel-art continent (`builtin-overworld-map.png`,
// 540x960 exact 3x integer snap of the native 180x320 map) full-bleed across the
// scrollable stage with zero hand-coded SVG terrain clipart:
//   - Stepped grid-snapped pixel stepping-stone dot trails (cleared/open/locked)
//   - Compact Super Mario World-style pixel node medallions with hard #000 borders
//   - Strict pulse hierarchy (ONLY the currently selected reachable node pulses)
//   - Selective pixel name tags (selected, hovered, bosses, hub, open frontier)
//   - Active Outcast 1x sprite standing directly on the current node with shadow
//   - Minimal floating Norse-iron chrome: top-left tag + HUB/I/II/III tabs,
//     top-right [TAB] BENCH & [ESC] HUB buttons, bottom-center compact banner.

import type {
  ActId,
  BiomeNodeDef,
  ControllerStatus,
  NodeType,
  SimState,
} from '../contracts/index.js';
import type { GamepadGlyphSet } from '../input/index.js';
import {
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

export const OVERWORLD_MAP_SRC = './art/builtin-overworld-map.png';
const MAP_GRID_W = 540;
const MAP_GRID_H = 960;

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
 * frontier), or locked (sealed).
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
 */
export function getOverworldEdgeStyle(state: OverworldEdgeVisualState): OverworldEdgeStyle {
  switch (state) {
    case 'completed':
      return {
        state,
        stroke: '#3df299',
        innerStroke: '#f0ad2e',
        width: 4,
        dashArray: null,
        opacity: 0.96,
        visible: true,
      };
    case 'unlocked':
      return {
        state,
        stroke: '#f4efe6',
        innerStroke: '#f0ad2e',
        width: 4,
        dashArray: '4 6',
        opacity: 0.98,
        visible: true,
      };
    case 'locked':
      return {
        state,
        stroke: '#8a94a6',
        innerStroke: null,
        width: 3,
        dashArray: '3 8',
        opacity: 0.72,
        visible: true,
      };
  }
}

/**
 * Visual hierarchy invariant: ONLY the currently selected, reachable node
 * receives the pulsing destination focus indicator.
 */
export function shouldPulseOverworldNode(
  nodeId: string,
  nodeState: OverworldNodeVisualState,
  selectedNodeId: string,
): boolean {
  return nodeState === 'reachable' && nodeId === selectedNodeId;
}

/**
 * Calibrated normalized (0..1) node anchors aligned directly to the four
 * pixel-art terrain bands & major landmarks inside `builtin-overworld-map.png`:
 *   - Act 0 (0.77..0.90): Snowy Plateau & stone Outpost fortress
 *   - Act I (0.54..0.74): Ochre Canyon, broken overpass, NW snow peaks (Skadi), NE bunker (Fenrir)
 *   - Act II (0.34..0.50): Toxic Marshland, acid river, shipwreck, eastern ruins (Loki's Body)
 *   - Act III (0.14..0.32): Obsidian lava peaks, NW volcanoes (Surtur), NE horned Citadel (Krunked)
 */
export const OVERWORLD_MAP_ANCHORS: Readonly<Record<string, readonly [number, number]>> = {
  // Act 0 — Snowy Outpost Plateau (5 nodes)
  act0_hub: [0.32, 0.875],
  act0_weaponshop: [0.53, 0.892],
  act0_easytraining: [0.41, 0.812],
  act0_mediumtraining: [0.66, 0.838],
  act0_hardtraining: [0.62, 0.784],

  // Act I — Land of the Wolf / Ochre Bandit Canyon (15 nodes)
  act1_canyon: [0.46, 0.734],
  act1_supplystash: [0.30, 0.722],
  act1_campfire: [0.17, 0.678],
  act1_sandcave: [0.32, 0.662],
  act1_desert: [0.17, 0.614],
  act1_battlefield: [0.36, 0.612],
  act1_jotunheim: [0.24, 0.548],
  act1_sewer: [0.59, 0.738],
  act1_subway: [0.76, 0.728],
  act1_sandcity: [0.55, 0.672],
  act1_saltpan: [0.69, 0.662],
  act1_arena: [0.84, 0.680],
  act1_infinite: [0.84, 0.618],
  act1_keep: [0.56, 0.598],
  act1_darkcity: [0.73, 0.576],

  // Act II — Coils of the Serpent / Toxic Marshland (13 nodes)
  act2_mushroomcave: [0.17, 0.478],
  act2_forest: [0.39, 0.488],
  act2_stonyfield: [0.62, 0.492],
  act2_mosslab: [0.79, 0.478],
  act2_deadlands: [0.26, 0.428],
  act2_keep: [0.47, 0.440],
  act2_wildcity: [0.65, 0.436],
  act2_milbase: [0.85, 0.432],
  act2_grasslands: [0.39, 0.382],
  act2_garage: [0.74, 0.388],
  act2_infinite: [0.87, 0.372],
  act2_helheim: [0.24, 0.350],
  act2_losttemple: [0.60, 0.354],

  // Act III — Shadow of Krunked / Obsidian Lava Peaks (12 nodes)
  act3_ashwastes: [0.46, 0.312],
  act3_trenches: [0.63, 0.310],
  act3_sulfurlake: [0.80, 0.304],
  act3_cindercity: [0.52, 0.264],
  act3_lavaland: [0.38, 0.242],
  act3_guts: [0.87, 0.258],
  act3_keep: [0.86, 0.208],
  act3_redhall: [0.67, 0.236],
  act3_infinite: [0.17, 0.242],
  act3_muspelheim: [0.30, 0.178],
  act3_campfire: [0.55, 0.208],
  act3_shrine: [0.65, 0.168],
};

const LABEL_ABOVE_IDS = new Set<string>([
  'act0_easytraining',
  'act0_hardtraining',
  'act1_battlefield',
  'act1_keep',
  'act2_grasslands',
  'act3_campfire',
]);

const ACT_SHORT_LABEL: Readonly<Record<ActId, string>> = {
  0: 'OUTPOST',
  1: 'ACT I',
  2: 'ACT II',
  3: 'ACT III',
};

const ACT_JUMP_TABS: ReadonlyArray<{ act: ActId; label: string; centerY: number }> = [
  { act: 0, label: 'HUB', centerY: 0.87 },
  { act: 1, label: 'I', centerY: 0.64 },
  { act: 2, label: 'II', centerY: 0.42 },
  { act: 3, label: 'III', centerY: 0.20 },
];

const NODE_TYPE_ICON: Readonly<Record<NodeType, IconName>> = {
  hub: 'bifrost',
  training: 'target',
  combat: 'sword',
  arena: 'arena',
  boss: 'skull',
  shop: 'shop',
  campfire: 'flame',
  stash: 'stash',
  infinite: 'loop',
  shrine: 'rune',
};

function getNodeAnchor(node: BiomeNodeDef): readonly [number, number] {
  const direct = OVERWORLD_MAP_ANCHORS[node.id];
  if (direct) return direct;
  const nx = Math.max(0.12, Math.min(0.88, (node.mapX - 352) / (1184 - 352)));
  const ny = Math.max(0.14, Math.min(0.90, (node.mapY - 560) / (2416 - 560)));
  return [nx, ny];
}

function snapGrid(v: number): number {
  return Math.round(v / 3) * 3;
}

function buildSteppedPixelRoutesMarkup(
  clearedSet: ReadonlySet<string>,
  unlockedSet: ReadonlySet<string>,
): string {
  const buckets: Record<OverworldEdgeVisualState, string[]> = {
    locked: [],
    completed: [],
    unlocked: [],
  };
  const drawn = new Set<string>();

  for (const node of OVERWORLD_NODES) {
    const [fxN, fyN] = getNodeAnchor(node);
    const x0 = fxN * MAP_GRID_W;
    const y0 = fyN * MAP_GRID_H;

    for (const targetId of node.connections) {
      const key = node.id < targetId ? `${node.id}::${targetId}` : `${targetId}::${node.id}`;
      if (drawn.has(key)) continue;
      drawn.add(key);

      const target = OVERWORLD_NODE_BY_ID.get(targetId);
      if (!target) continue;
      const [txN, tyN] = getNodeAnchor(target);
      const x1 = txN * MAP_GRID_W;
      const y1 = tyN * MAP_GRID_H;

      const edgeState = classifyOverworldEdgeState(node.id, targetId, clearedSet, unlockedSet);
      const dx = x1 - x0;
      const dy = y1 - y0;
      const dist = Math.hypot(dx, dy);
      if (dist < 10) continue;

      // Subtle deterministic arch so neighboring routes stay cleanly separated
      const dir = key.charCodeAt(key.length - 1) % 2 === 0 ? 1 : -1;
      const bend = Math.min(9, dist * 0.08) * dir;
      const mx = (x0 + x1) * 0.5 - (dy / dist) * bend;
      const my = (y0 + y1) * 0.5 + (dx / dist) * bend;

      const stepPx = edgeState === 'completed' ? 5 : edgeState === 'unlocked' ? 9.5 : 14.5;
      const steps = Math.max(2, Math.floor(dist / stepPx));
      const padStart = 0.11;
      const padEnd = 0.89;
      const casings: string[] = [];
      const fills: string[] = [];
      const visitedCells = new Set<number>();

      for (let i = 0; i <= steps; i++) {
        const t = padStart + ((padEnd - padStart) * i) / steps;
        const omt = 1 - t;
        const px = omt * omt * x0 + 2 * omt * t * mx + t * t * x1;
        const py = omt * omt * y0 + 2 * omt * t * my + t * t * y1;
        const gx = snapGrid(px);
        const gy = snapGrid(py);
        const cellKey = gy * 1000 + gx;
        if (visitedCells.has(cellKey)) continue;
        visitedCells.add(cellKey);

        if (edgeState === 'completed') {
          casings.push(`<rect x="${gx - 2}" y="${gy - 2}" width="6" height="6" fill="#000000"/>`);
          const core = i % 3 === 1 ? '#f0ad2e' : '#3df299';
          fills.push(`<rect x="${gx - 1}" y="${gy - 1}" width="4" height="4" fill="${core}"/>`);
        } else if (edgeState === 'unlocked') {
          casings.push(`<rect x="${gx - 2}" y="${gy - 2}" width="6" height="6" fill="#000000"/>`);
          const stone = i % 2 === 0 ? '#f4efe6' : '#f0ad2e';
          fills.push(`<rect x="${gx - 1}" y="${gy - 1}" width="4" height="4" fill="${stone}"/>`);
        } else {
          casings.push(`<rect x="${gx - 2}" y="${gy - 2}" width="5" height="5" fill="#000000" opacity="0.48"/>`);
          fills.push(`<rect x="${gx - 1}" y="${gy - 1}" width="3" height="3" fill="#9aa4b8" opacity="0.52"/>`);
        }
      }

      buckets[edgeState].push(
        `<g data-edge-state="${edgeState}">${casings.join('')}${fills.join('')}</g>`,
      );
    }
  }

  return `${buckets.locked.join('')}${buckets.completed.join('')}${buckets.unlocked.join('')}`;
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
  private activeActTab: ActId = 0;
  private lastSig = '';
  private lastDeployable = false;
  private mapWrapRef: HTMLElement | null = null;
  private canvasRef: HTMLElement | null = null;
  private tabButtons = new Map<ActId, HTMLButtonElement>();
  private pendingScrollNodeId: string | null = null;
  private pendingScrollAct: ActId | null = null;

  private readonly handleKeyDown = (e: KeyboardEvent): void => {
    if (!this.visible || e.key !== 'Enter' || e.repeat) return;
    if (!this.lastDeployable) return;
    // Ignore when typing, focusing a button (native click handles it), or another overlay/drawer is above
    const target = e.target as HTMLElement | null;
    if (
      target &&
      (target.tagName === 'BUTTON' ||
        target.tagName === 'INPUT' ||
        target.tagName === 'SELECT' ||
        target.tagName === 'TEXTAREA' ||
        target.closest('[data-testid="playtest-drawer"]'))
    ) {
      return;
    }
    const openBackdrop = document.querySelector<HTMLElement>('.kf-modal-backdrop');
    if (openBackdrop && openBackdrop.style.display !== 'none') return;

    e.preventDefault();
    this.playConfirm();
    this.cb.onDeployNode(this.selectedNodeId);
  };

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
    this.root.style.display = visible ? 'block' : 'none';
    if (visible) {
      window.addEventListener('keydown', this.handleKeyDown);
      if (state) {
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
        const candidate = combatFrontier ?? anyFrontier ?? state.currentNodeId ?? 'act1_canyon';
        this.selectedNodeId = OVERWORLD_NODE_BY_ID.has(candidate) ? candidate : 'act1_canyon';
        this.activeActTab = (OVERWORLD_NODE_BY_ID.get(state.currentNodeId)?.act ?? 0) as ActId;
        this.mapWrapRef = null;
        this.canvasRef = null;
        this.pendingScrollNodeId = state.currentNodeId || this.selectedNodeId;
        this.pendingScrollAct = null;
        this.lastSig = '';
      }
    } else {
      window.removeEventListener('keydown', this.handleKeyDown);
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
      activeDevice,
      controllerStatus?.gamepadProfile ?? 'generic',
      prompts?.workbench ?? '',
      prompts?.cancel ?? '',
      `pv:${getSpritePreviewVersion()}`,
    ].join('|');

    if (sig === this.lastSig) return;
    const prevScrollTop = this.mapWrapRef?.scrollTop ?? null;
    this.lastSig = sig;

    const clearedSet = new Set(state.clearedNodeIds);
    const unlockedSet = new Set(state.unlockedNodeIds);
    const activeOutcast = getOutcastDef(state.player.outcastId);
    const outcastSpriteUrl = getOutcastPortraitUrl(state.player.outcastId, state.player.skinId, 36);

    const selNode = OVERWORLD_NODE_BY_ID.get(this.selectedNodeId) ?? OVERWORLD_NODES[0];
    const selVisual = classifyOverworldNodeState(selNode.id, clearedSet, unlockedSet);
    const selUnlocked = selVisual !== 'locked';
    this.lastDeployable = selUnlocked;

    this.root.innerHTML = '';
    this.tabButtons.clear();

    // 1. Full-Bleed Scrollable Pixel-Art World Canvas (100% viewport!)
    const mapWrap = document.createElement('div');
    mapWrap.className = 'kf-ow-map-wrap kf-scroll';
    mapWrap.dataset.testid = 'overworld-map-viewport';
    this.mapWrapRef = mapWrap;

    const canvas = document.createElement('div');
    canvas.className = 'kf-ow-canvas';
    canvas.dataset.testid = 'overworld-map-canvas';
    this.canvasRef = canvas;

    // Nearest-neighbor packed pixel-art map image (zero SVG terrain clipart)
    const mapImg = document.createElement('img');
    mapImg.className = 'kf-ow-map-img kf-pixel-img';
    mapImg.src = OVERWORLD_MAP_SRC;
    mapImg.width = MAP_GRID_W;
    mapImg.height = MAP_GRID_H;
    mapImg.alt = 'Midgard Overworld Map';
    mapImg.draggable = false;
    mapImg.dataset.testid = 'overworld-map-image';
    canvas.appendChild(mapImg);

    // Crisp grid-snapped stepped pixel stepping-stone dot trails
    const svgNS = 'http://www.w3.org/2000/svg';
    const routesSvg = document.createElementNS(svgNS, 'svg');
    routesSvg.setAttribute('class', 'kf-ow-routes-svg');
    routesSvg.setAttribute('viewBox', `0 0 ${MAP_GRID_W} ${MAP_GRID_H}`);
    routesSvg.setAttribute('shape-rendering', 'crispEdges');
    routesSvg.setAttribute('aria-hidden', 'true');
    routesSvg.innerHTML = buildSteppedPixelRoutesMarkup(clearedSet, unlockedSet);
    canvas.appendChild(routesSvg);

    // Compact Super Mario World-style pixel node medallions
    for (const node of OVERWORLD_NODES) {
      const [nx, ny] = getNodeAnchor(node);
      const visualState = classifyOverworldNodeState(node.id, clearedSet, unlockedSet);
      const isCleared = visualState === 'completed';
      const isReachable = visualState === 'reachable';
      const isLocked = visualState === 'locked';
      const isDeployable = !isLocked;
      const isCurrent = state.currentNodeId === node.id;
      const isSelected = this.selectedNodeId === node.id;
      const isBoss = node.nodeType === 'boss';
      const isHub = node.nodeType === 'hub';
      const isSpecial =
        node.nodeType === 'shop' ||
        node.nodeType === 'campfire' ||
        node.nodeType === 'stash' ||
        node.nodeType === 'hub';
      const shouldPulse = shouldPulseOverworldNode(node.id, visualState, this.selectedNodeId);
      const alwaysShowLabel = isSelected || isBoss || isHub || isReachable;

      const btn = document.createElement('button');
      btn.type = 'button';
      const classes = ['kf-ow-pin', `type-${node.nodeType}`, visualState];
      if (isSpecial) classes.push('special');
      if (isCurrent) classes.push('current');
      if (isSelected) classes.push(isLocked ? 'inspecting' : 'selected');
      if (shouldPulse) classes.push('pulsing');
      if (alwaysShowLabel) classes.push('show-label');
      if (LABEL_ABOVE_IDS.has(node.id)) classes.push('label-above');
      btn.className = classes.join(' ');
      btn.style.left = `${(nx * 100).toFixed(3)}%`;
      btn.style.top = `${(ny * 100).toFixed(3)}%`;
      btn.dataset.testid = `map-node-${node.id}`;
      btn.dataset.nodeState = visualState;
      btn.dataset.nodeAct = String(node.act);
      btn.setAttribute('aria-label', `${node.displayName} (${visualState})`);

      let glyphHtml = '';
      if (isBoss) {
        glyphHtml = svgIcon('skull', isLocked ? 14 : 16);
      } else if (isHub) {
        glyphHtml = svgIcon('bifrost', 13);
      } else if (isSpecial) {
        glyphHtml = svgIcon(NODE_TYPE_ICON[node.nodeType], isLocked ? 10 : 12);
      } else if (isCleared) {
        glyphHtml = svgIcon('check', 11);
      } else if (isReachable) {
        glyphHtml = '<span class="kf-ow-pin-pip" aria-hidden="true"></span>';
      }

      btn.innerHTML = `
        <span class="kf-ow-pin-core">${glyphHtml}</span>
        <span class="kf-ow-pin-label">${node.displayName}</span>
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

    // Active Outcast chunky 1x pixel sprite standing directly ON the current node (no clipping circle!)
    const curNode = OVERWORLD_NODE_BY_ID.get(state.currentNodeId) ?? OVERWORLD_NODE_BY_ID.get('act0_hub');
    if (curNode) {
      const [cx, cy] = getNodeAnchor(curNode);
      const hero = document.createElement('div');
      hero.className = 'kf-ow-hero';
      hero.dataset.testid = 'overworld-player-marker';
      hero.style.left = `${(cx * 100).toFixed(3)}%`;
      hero.style.top = `${(cy * 100).toFixed(3)}%`;
      hero.title = activeOutcast.name;
      hero.innerHTML = `
        <span class="kf-ow-hero-shadow" aria-hidden="true"></span>
        ${
          outcastSpriteUrl
            ? `<img class="kf-ow-hero-sprite kf-pixel-img" src="${outcastSpriteUrl}" width="42" height="42" alt="${activeOutcast.name}">`
            : `<span class="kf-ow-hero-fallback">${svgIcon('clone', 20)}</span>`
        }
      `;
      canvas.appendChild(hero);
    }

    mapWrap.appendChild(canvas);
    mapWrap.addEventListener('scroll', () => this.syncActiveActTabFromScroll(), { passive: true });

    // 2. Top-Left Minimal Floating Retro Tag: LOOP · CLEARED · GOLD + HUB/I/II/III jump tabs
    const topLeft = document.createElement('div');
    topLeft.className = 'kf-ow-hud-tl';
    topLeft.innerHTML = `
      <div class="kf-ow-stat-tag" data-testid="overworld-status-tag">
        <span class="kf-ow-stat-loop">LOOP ${state.loopCount}</span>
        <span class="kf-ow-dot" aria-hidden="true">·</span>
        <span class="kf-ow-stat-clear">${state.clearedNodeIds.length}/${OVERWORLD_NODES.length}</span>
        <span class="kf-ow-dot" aria-hidden="true">·</span>
        <span class="kf-ow-stat-gold">${state.player.gold}G</span>
      </div>
    `;

    const jumpStrip = document.createElement('div');
    jumpStrip.className = 'kf-ow-act-tabs';
    for (const tab of ACT_JUMP_TABS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `kf-ow-act-tab${this.activeActTab === tab.act ? ' active' : ''}`;
      btn.textContent = tab.label;
      btn.dataset.testid = `overworld-act-${tab.act}`;
      btn.dataset.gpTabGroup = 'overworld-acts';
      if (this.activeActTab === tab.act) btn.dataset.gpTabActive = 'true';
      btn.addEventListener('click', () => {
        this.cb.onPlayUiClick();
        this.activeActTab = tab.act;
        this.updateTabClasses();
        this.scrollToAct(tab.act, true);
      });
      this.tabButtons.set(tab.act, btn);
      jumpStrip.appendChild(btn);
    }
    topLeft.appendChild(jumpStrip);

    // 3. Top-Right Minimal Floating Retro Tag: [TAB] BENCH & [ESC] HUB
    const topRight = document.createElement('div');
    topRight.className = 'kf-ow-hud-tr';

    const benchKey =
      activeDevice === 'touch' ? '' : stripBrackets(prompts?.workbench ?? 'TAB');
    const benchBtn = document.createElement('button');
    benchBtn.type = 'button';
    benchBtn.className = 'kf-btn kf-btn-sm kf-ow-action-btn';
    benchBtn.dataset.testid = 'overworld-workbench-btn';
    benchBtn.innerHTML = `${benchKey ? `<span class="kf-kbd">${benchKey}</span>` : ''}<span>BENCH</span>`;
    benchBtn.addEventListener('click', () => {
      this.cb.onPlayUiClick();
      this.cb.onOpenWorkbench();
    });

    const hubKey =
      activeDevice === 'touch'
        ? ''
        : activeDevice === 'gamepad' && prompts
          ? stripBrackets(prompts.cancel)
          : 'ESC';
    const hubBtn = document.createElement('button');
    hubBtn.type = 'button';
    hubBtn.className = 'kf-btn kf-btn-sm kf-btn-gold kf-ow-action-btn';
    hubBtn.dataset.testid = 'overworld-return-hub';
    hubBtn.innerHTML = `${hubKey ? `<span class="kf-kbd kf-kbd-gold">${hubKey}</span>` : ''}<span>HUB</span>`;
    hubBtn.addEventListener('click', () => {
      this.cb.onPlayUiClick();
      this.cb.onReturnToHub();
    });

    topRight.append(benchBtn, hubBtn);

    // 4. Bottom-Center Compact Destination Banner (replaces entire 35% sidebar)
    const banner = document.createElement('div');
    banner.className = `kf-ow-banner state-${selVisual}${selNode.nodeType === 'boss' ? ' is-boss' : ''}`;
    banner.dataset.testid = 'overworld-destination-banner';

    const bossDef = selNode.bossId ? getBossDef(selNode.bossId) : null;
    const bossPortrait = bossDef ? getBossPortraitUrl(bossDef.spritePhase1Key, 36) : null;
    const emblemHtml = bossDef
      ? `<div class="kf-ow-banner-emblem boss" style="border-color:${bossDef.phase2Color};">
           ${bossPortrait ? `<img class="kf-pixel-img" src="${bossPortrait}" width="32" height="32" alt="${bossDef.phase1Name}">` : svgIcon('skull', 18)}
         </div>`
      : `<div class="kf-ow-banner-emblem ${selVisual}">
           ${svgIcon(NODE_TYPE_ICON[selNode.nodeType], 16)}
         </div>`;

    const rawTier = Math.max(0, Math.min(6, Math.round(selNode.difficultyTier)));
    const skullColor =
      rawTier >= 5 ? '#d93b47' : rawTier >= 3 ? '#f0862e' : rawTier >= 1 ? '#f0ad2e' : '#44e0ff';
    const filledSkulls = rawTier > 0
      ? Array.from({ length: rawTier }, () => `<span class="kf-ow-skull" style="color:${skullColor};">${svgIcon('skull', 11)}</span>`).join('')
      : '';
    const threatHtml =
      rawTier === 0
        ? `<span class="kf-ow-threat" style="color:#44e0ff;">SAFE</span>`
        : `<span class="kf-ow-threat" style="color:${skullColor};" data-testid="overworld-threat-skulls">THREAT ${filledSkulls} <strong>(${rawTier}/6)</strong></span>`;

    const maxChips = bossDef ? 3 : 4;
    const filteredEnemies =
      selNode.nodeType === 'hub' || selNode.nodeType === 'shop'
        ? []
        : selNode.enemyPool;
    const shownEnemies = filteredEnemies.slice(0, maxChips);
    const extraCount = filteredEnemies.length - shownEnemies.length;
    const hostileChipsHtml =
      shownEnemies.length > 0
        ? shownEnemies
            .map((eid) => {
              const ed = getEnemyDef(eid);
              return `<span class="kf-ow-hostile-chip" style="border-left-color:${ed.tintColor};">${ed.name}</span>`;
            })
            .join('') +
          (extraCount > 0 ? `<span class="kf-ow-hostile-more">+${extraCount}</span>` : '')
        : `<span class="kf-ow-hostile-chip safe">SAFE ZONE</span>`;

    const info = document.createElement('div');
    info.className = 'kf-ow-banner-info';
    info.innerHTML = `
      <div class="kf-ow-banner-row-top">
        <strong class="kf-ow-banner-name">${selNode.displayName}</strong>
        <span class="kf-ow-dot" aria-hidden="true">·</span>
        <span class="kf-ow-banner-act">${ACT_SHORT_LABEL[selNode.act]}</span>
        <span class="kf-ow-dot" aria-hidden="true">·</span>
        ${threatHtml}
        ${bossDef ? `<span class="kf-ow-banner-boss-tag">${bossDef.phase1Name}</span>` : ''}
      </div>
      <div class="kf-ow-banner-hostiles">
        <span class="kf-ow-hostiles-lbl">HOSTILES</span>
        ${hostileChipsHtml}
      </div>
    `;

    const deployBtn = document.createElement('button');
    deployBtn.type = 'button';
    deployBtn.dataset.testid = 'overworld-deploy-btn';
    deployBtn.disabled = !selUnlocked;
    deployBtn.className = selUnlocked
      ? selNode.nodeType === 'boss'
        ? 'kf-btn kf-btn-sm kf-btn-danger kf-ow-deploy-btn'
        : 'kf-btn kf-btn-sm kf-btn-gold kf-ow-deploy-btn'
      : 'kf-btn kf-btn-sm kf-ow-deploy-btn sealed';

    const confirmSuffix = activeDevice === 'touch' ? '' : ' — ENTER';
    deployBtn.textContent = selUnlocked
      ? selNode.nodeType === 'hub'
        ? `ENTER HUB${confirmSuffix}`
        : `DEPLOY${confirmSuffix}`
      : 'SEALED · CLEAR ADJACENT NODE';
    deployBtn.addEventListener('click', () => {
      if (!selUnlocked) return;
      this.playConfirm();
      this.cb.onDeployNode(selNode.id);
    });

    banner.insertAdjacentHTML('afterbegin', emblemHtml);
    banner.append(info, deployBtn);

    this.root.append(mapWrap, topLeft, topRight, banner);

    // Restore prior scroll position or apply queued camera framing once layout resolves
    if (prevScrollTop !== null) {
      mapWrap.scrollTop = prevScrollTop;
    }

    const applyInitialScroll = (): void => {
      const wrap = this.mapWrapRef;
      if (!wrap) return;
      const mapH = this.getMapHeightPx();
      const vh = wrap.clientHeight || window.innerHeight || 720;
      if (this.pendingScrollAct !== null) {
        const targetAct = this.pendingScrollAct;
        this.pendingScrollAct = null;
        this.scrollToAct(targetAct, prevScrollTop !== null);
      } else if (this.pendingScrollNodeId !== null) {
        const targetId = this.pendingScrollNodeId;
        this.pendingScrollNodeId = null;
        const anchorNode = OVERWORLD_NODE_BY_ID.get(targetId);
        if (prevScrollTop === null && anchorNode) {
          const [, ny] = getNodeAnchor(anchorNode);
          // Place player node at lower third so both Act 0 snowy plateau & Act I canyon shine above banner
          const focusRatio = anchorNode.act === 0 ? 0.77 : 0.56;
          wrap.scrollTop = Math.max(0, Math.min(mapH - vh, Math.round(ny * mapH - vh * focusRatio)));
        } else {
          this.scrollToNode(targetId, true);
        }
      }
      this.syncActiveActTabFromScroll();
    };

    applyInitialScroll();
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        if (this.visible && prevScrollTop === null && this.mapWrapRef) {
          const mapH = this.getMapHeightPx();
          const vh = this.mapWrapRef.clientHeight || window.innerHeight || 720;
          const anchorNode = OVERWORLD_NODE_BY_ID.get(state.currentNodeId);
          if (anchorNode && mapH > vh) {
            const [, ny] = getNodeAnchor(anchorNode);
            const focusRatio = anchorNode.act === 0 ? 0.77 : 0.56;
            this.mapWrapRef.scrollTop = Math.max(
              0,
              Math.min(mapH - vh, Math.round(ny * mapH - vh * focusRatio)),
            );
            this.syncActiveActTabFromScroll();
          }
        }
      });
    }
  }

  private getMapHeightPx(): number {
    const measured = this.canvasRef?.offsetHeight ?? 0;
    if (measured > 200) return measured;
    const vw = this.mapWrapRef?.clientWidth || window.innerWidth || 1280;
    const canvasW = Math.min(vw, 1152);
    return Math.round((canvasW * MAP_GRID_H) / MAP_GRID_W);
  }

  private updateTabClasses(): void {
    for (const [act, btn] of this.tabButtons.entries()) {
      const isActive = act === this.activeActTab;
      btn.classList.toggle('active', isActive);
      if (isActive) btn.dataset.gpTabActive = 'true';
      else delete btn.dataset.gpTabActive;
    }
  }

  private syncActiveActTabFromScroll(): void {
    const wrap = this.mapWrapRef;
    if (!wrap) return;
    const mapH = this.getMapHeightPx();
    const vh = wrap.clientHeight || window.innerHeight || 720;
    const centerNorm = (wrap.scrollTop + vh * 0.5) / Math.max(1, mapH);
    const nextAct: ActId =
      centerNorm >= 0.74 ? 0 : centerNorm >= 0.52 ? 1 : centerNorm >= 0.31 ? 2 : 3;
    if (nextAct !== this.activeActTab) {
      this.activeActTab = nextAct;
      this.updateTabClasses();
    }
  }

  private scrollToNode(nodeId: string, smooth: boolean): void {
    const wrap = this.mapWrapRef;
    const node = OVERWORLD_NODE_BY_ID.get(nodeId);
    if (!wrap || !node) return;
    const [, ny] = getNodeAnchor(node);
    const mapH = this.getMapHeightPx();
    const vh = wrap.clientHeight || window.innerHeight || 720;
    const targetTop = Math.max(0, Math.min(mapH - vh, Math.round(ny * mapH - vh * 0.52)));
    if (smooth && typeof wrap.scrollTo === 'function') {
      wrap.scrollTo({ top: targetTop, behavior: 'smooth' });
    } else {
      wrap.scrollTop = targetTop;
    }
  }

  private scrollToAct(act: ActId, smooth = true): void {
    const wrap = this.mapWrapRef;
    if (!wrap) return;
    const mapH = this.getMapHeightPx();
    const vh = wrap.clientHeight || window.innerHeight || 720;
    const targetTop =
      act === 0
        ? Math.max(0, mapH - vh)
        : act === 3
          ? Math.max(0, Math.round(mapH * 0.015))
          : Math.max(
              0,
              Math.min(
                mapH - vh,
                Math.round(
                  (ACT_JUMP_TABS.find((t) => t.act === act)?.centerY ?? 0.5) * mapH - vh * 0.5,
                ),
              ),
            );
    if (smooth && typeof wrap.scrollTo === 'function') {
      wrap.scrollTo({ top: targetTop, behavior: 'smooth' });
    } else {
      wrap.scrollTop = targetTop;
    }
  }

  public dispose(): void {
    window.removeEventListener('keydown', this.handleKeyDown);
    this.root.remove();
  }
}
