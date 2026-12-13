// ============================================================================
// KRUNKEDFALL — 3-Act Panoramic 16:9 Pixel-Art Overworld Map
// ============================================================================
// Renders three zero-scroll full-bleed 640x360 nearest-neighbor Act islands
// (exact 2x integer snap of native 320x180 pixel art, matching the combat FBO):
//   - Act I  (`builtin-overworld-act1.png`): Outpost Hub (Act 0) + Land of the Wolf
//   - Act II (`builtin-overworld-act2.png`): Coils of the Serpent (Toxic Marsh)
//   - Act III (`builtin-overworld-act3.png`): Shadow of Krunked (Obsidian Plains)
// Features:
//   - 100% edge-to-edge 16:9 letterbox-safe stage over #121b2b pixel ocean
//   - Thin 3px single-file pixel-stepped dashed trails with crisp 1px #000 outline
//   - Circular Super Mario World-style flat ground pads with hard 2px #000 borders
//   - Strict pulse hierarchy (ONLY the currently selected reachable node pulses)
//   - Edge-docked cross-Act sea-route directional pills + automatic Act switching
//   - Active Outcast sprite standing cleanly atop the player's current node
//   - Minimal floating charcoal-iron chrome: top-left status + I/II/III tabs,
//     top-right [TAB] BENCH & [ESC] HUB, bottom-center single-line banner.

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

export type OverworldMapAct = 1 | 2 | 3;

export const OVERWORLD_MAP_WIDTH = 640;
export const OVERWORLD_MAP_HEIGHT = 360;

// Route overlay SVG runs at 1280x720 so 3px dashed paths + 1px dark drop outlines
// align cleanly 1:1 with circular ground pads at native 720p viewport framing.
const ROUTE_VIEW_W = 1280;
const ROUTE_VIEW_H = 720;

export const OVERWORLD_ACT_MAP_SRCS: Readonly<Record<OverworldMapAct, string>> = {
  1: './art/builtin-overworld-act1.png',
  2: './art/builtin-overworld-act2.png',
  3: './art/builtin-overworld-act3.png',
};

const ACT_MAP_ALT: Readonly<Record<OverworldMapAct, string>> = {
  1: 'Act I Overworld — Outpost Hub and Land of the Wolf',
  2: 'Act II Overworld — Coils of the Serpent Toxic Marsh',
  3: 'Act III Overworld — Shadow of Krunked Obsidian Plains',
};

const ACT_DEFAULT_ENTRY_NODE: Readonly<Record<OverworldMapAct, string>> = {
  1: 'act1_canyon',
  2: 'act2_forest',
  3: 'act3_ashwastes',
};

const ACT_DEFAULT_EXIT_NODE: Readonly<Record<OverworldMapAct, string>> = {
  1: 'act1_darkcity',
  2: 'act2_helheim',
  3: 'act3_shrine',
};

export function getOverworldMapAct(act: ActId): OverworldMapAct {
  return act === 0 || act === 1 ? 1 : act;
}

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
        innerStroke: '#9affca',
        width: 3,
        dashArray: null,
        opacity: 0.96,
        visible: true,
      };
    case 'unlocked':
      return {
        state,
        stroke: '#f6b83b',
        innerStroke: '#fff4d2',
        width: 3,
        dashArray: '7 7',
        opacity: 0.96,
        visible: true,
      };
    case 'locked':
      return {
        state,
        stroke: '#94a3bc',
        innerStroke: null,
        width: 3,
        dashArray: '4 8',
        opacity: 0.55,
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
 * Normalized (0..1, 0..1) West -> East node anchors calibrated to each Act's
 * panoramic 16:9 pixel-art island (640x360), keeping every node strictly inside
 * safe UI-clear vertical bounds (y in [0.188, 0.772]) with >= 8.9% pairwise
 * Euclidean separation on every Act map:
 *   - Act I  (20 nodes): Act 0 snowy fort courtyard -> ochre plains & bridges -> Skadi ridge & Fenrir's bunker
 *   - Act II (13 nodes): West mossy coast -> SW shipwreck & south tunnel -> acid river bridges -> Lost Temple & Helheim
 *   - Act III (12 nodes): West basalt coast -> Muspelheim volcano & lava bridges -> golden arch -> Krunked's citadel
 */
export const OVERWORLD_MAP_ANCHORS: Readonly<Record<string, readonly [number, number]>> = {
  // Act I Map — Outpost Hub (Act 0, 5 nodes) + Land of the Wolf (Act 1, 15 nodes)
  act0_hub: [0.217, 0.304], // West snowy Bifrost courtyard ring
  act0_weaponshop: [0.184, 0.450], // SW snowy fort yard
  act0_easytraining: [0.285, 0.438], // Just outside the snowy fort stairs
  act0_mediumtraining: [0.256, 0.562], // Upper ochre slope east of the west mesa
  act0_hardtraining: [0.342, 0.625], // Open SW ochre canyon flat
  act1_canyon: [0.386, 0.474], // North wooden canyon bridge
  act1_campfire: [0.342, 0.342], // Snow-pine trailhead campfire ledge
  act1_supplystash: [0.436, 0.386], // North-central ochre supply clearing
  act1_sandcave: [0.392, 0.252], // Western snowy pine ridge cave
  act1_desert: [0.492, 0.304], // Sunlit dune foothill south of peaks
  act1_jotunheim: [0.468, 0.190], // North snowy mountain ridge (Skadi)
  act1_battlefield: [0.578, 0.278], // Eastern snowy pine pass
  act1_sewer: [0.438, 0.662], // South-central open ochre plain
  act1_subway: [0.578, 0.772], // South broken concrete highway overpass
  act1_sandcity: [0.525, 0.502], // Central ochre canyon plateau
  act1_saltpan: [0.628, 0.668], // South wooden canyon bridge
  act1_keep: [0.652, 0.448], // East mesa terrace approach
  act1_arena: [0.736, 0.734], // SE broken overpass clearing
  act1_infinite: [0.842, 0.648], // Far east desert overlook
  act1_darkcity: [0.812, 0.342], // Fenrir's east green-vented reactor bunker

  // Act II Map — Coils of the Serpent / Toxic Marshland (13 nodes)
  act2_mushroomcave: [0.175, 0.305], // NW mossy coast by mist pool
  act2_forest: [0.215, 0.545], // West mossy coastal clearing
  act2_stonyfield: [0.218, 0.728], // SW rusted freighter shipwreck
  act2_mosslab: [0.422, 0.698], // South concrete tunnel portal
  act2_deadlands: [0.418, 0.352], // North-west marsh bend east of acid river
  act2_keep: [0.380, 0.472], // Upper wooden acid-river bridge
  act2_wildcity: [0.555, 0.562], // Central marsh plain beside pool
  act2_grasslands: [0.578, 0.415], // Open mossy terrace south of temple
  act2_losttemple: [0.538, 0.252], // North mossy Lost Temple ruins (Loki's Body)
  act2_milbase: [0.625, 0.692], // Lower wooden acid-river bridge
  act2_garage: [0.735, 0.585], // East marsh clearing below citadel cliffs
  act2_infinite: [0.848, 0.690], // SE deadwood bluff
  act2_helheim: [0.808, 0.338], // East emerald citadel gate (Hel)

  // Act III Map — Shadow of Krunked / Obsidian Lava Plains (12 nodes)
  act3_ashwastes: [0.155, 0.640], // West charred basalt coast
  act3_trenches: [0.265, 0.735], // SW obsidian flat among dead trees
  act3_cindercity: [0.278, 0.545], // West-central open basalt plain
  act3_sulfurlake: [0.405, 0.720], // South magma-river bank
  act3_lavaland: [0.398, 0.456], // Upper iron lava bridge
  act3_infinite: [0.405, 0.240], // North basalt fissure plateau
  act3_muspelheim: [0.245, 0.275], // NW smoking volcano slope (Surtur)
  act3_guts: [0.478, 0.592], // Lower iron lava bridge
  act3_redhall: [0.548, 0.412], // Open central basalt plateau crossroads
  act3_keep: [0.598, 0.722], // Lower-center golden stone shrine arch
  act3_campfire: [0.715, 0.502], // Base of the citadel's obsidian staircase
  act3_shrine: [0.808, 0.340], // East horned iron-and-gold citadel (Krunked finale)
};

// Keep labels positioned clear of southern coastal chrome & landmarks
const LABEL_ABOVE_IDS = new Set<string>([
  'act1_subway',
  'act1_arena',
  'act2_stonyfield',
  'act2_mosslab',
  'act2_milbase',
  'act3_trenches',
  'act3_sulfurlake',
  'act3_keep',
]);

const ACT_SHORT_LABEL: Readonly<Record<ActId, string>> = {
  0: 'OUTPOST',
  1: 'ACT I',
  2: 'ACT II',
  3: 'ACT III',
};

const ACT_TABS: ReadonlyArray<{ act: OverworldMapAct; label: string }> = [
  { act: 1, label: 'I: WOLF' },
  { act: 2, label: 'II: SERPENT' },
  { act: 3, label: 'III: KRUNKED' },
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
  return OVERWORLD_MAP_ANCHORS[node.id] ?? [0.5, 0.5];
}

function getNodesForMapAct(mapAct: OverworldMapAct): BiomeNodeDef[] {
  return OVERWORLD_NODES.filter((n) => getOverworldMapAct(n.act) === mapAct);
}

function getPadInsetPx(nodeType: NodeType): number {
  if (nodeType === 'boss' || nodeType === 'hub') return 18;
  if (
    nodeType === 'shop' ||
    nodeType === 'campfire' ||
    nodeType === 'stash' ||
    nodeType === 'shrine'
  ) {
    return 15;
  }
  return 13;
}

function hasAnyUnlockedInAct(mapAct: OverworldMapAct, unlockedSet: ReadonlySet<string>): boolean {
  for (const node of OVERWORLD_NODES) {
    if (getOverworldMapAct(node.act) === mapAct && unlockedSet.has(node.id)) {
      return true;
    }
  }
  return false;
}

function pickPreferredNodeForAct(
  mapAct: OverworldMapAct,
  state: SimState,
  preferSide: 'entry' | 'exit' = 'entry',
): string {
  const curNode = OVERWORLD_NODE_BY_ID.get(state.currentNodeId);
  if (curNode && getOverworldMapAct(curNode.act) === mapAct && preferSide === 'entry') {
    const frontier = state.unlockedNodeIds.find((id) => {
      if (state.clearedNodeIds.includes(id)) return false;
      const n = OVERWORLD_NODE_BY_ID.get(id);
      return Boolean(
        n &&
          getOverworldMapAct(n.act) === mapAct &&
          (n.nodeType === 'combat' || n.nodeType === 'boss' || n.nodeType === 'arena'),
      );
    });
    if (frontier) return frontier;
    return curNode.id;
  }

  const cleared = new Set(state.clearedNodeIds);
  const actNodes = getNodesForMapAct(mapAct);
  const ordered =
    preferSide === 'exit'
      ? [...actNodes].sort((a, b) => getNodeAnchor(b)[0] - getNodeAnchor(a)[0])
      : [...actNodes].sort((a, b) => getNodeAnchor(a)[0] - getNodeAnchor(b)[0]);

  const unlockedFrontier = ordered.find(
    (n) => state.unlockedNodeIds.includes(n.id) && !cleared.has(n.id) && n.id !== 'act0_hub',
  );
  if (unlockedFrontier) return unlockedFrontier.id;

  const anyUnlocked = ordered.find((n) => state.unlockedNodeIds.includes(n.id));
  if (anyUnlocked) return anyUnlocked.id;

  return preferSide === 'exit' ? ACT_DEFAULT_EXIT_NODE[mapAct] : ACT_DEFAULT_ENTRY_NODE[mapAct];
}

/**
 * Selects the strongest directional neighbor for keyboard / gamepad travel across
 * the Overworld graph, seamlessly traversing cross-Act sea connections so the UI
 * can auto-switch between Acts I, II, and III.
 */
export function findDirectionalOverworldNeighbor(
  currentId: string,
  dirX: -1 | 0 | 1,
  dirY: -1 | 0 | 1,
): string | null {
  const current = OVERWORLD_NODE_BY_ID.get(currentId);
  if (!current || (dirX === 0 && dirY === 0)) return null;

  const curMapAct = getOverworldMapAct(current.act);
  const [cx, cy] = getNodeAnchor(current);

  const pickBest = (
    candidates: readonly BiomeNodeDef[],
    minDot: number,
    allowCrossAct: boolean,
  ): string | null => {
    let bestId: string | null = null;
    let bestScore = Infinity;

    for (const cand of candidates) {
      if (cand.id === current.id) continue;
      const candAct = getOverworldMapAct(cand.act);
      if (!allowCrossAct && candAct !== curMapAct) continue;
      let [tx, ty] = getNodeAnchor(cand);
      if (candAct > curMapAct) tx = 1.12;
      else if (candAct < curMapAct) tx = -0.12;

      const dx = tx - cx;
      const dy = ty - cy;
      const dist = Math.hypot(dx, dy);
      if (dist < 0.001) continue;
      const dot = (dx * dirX + dy * dirY) / dist;
      if (dot < minDot) continue;

      const score = dist * (1.85 - dot);
      if (score < bestScore) {
        bestScore = score;
        bestId = cand.id;
      }
    }
    return bestId;
  };

  // Prefer explicit bidirectional graph edges (including cross-Act sea lanes)
  const linked = OVERWORLD_NODES.filter(
    (n) => current.connections.includes(n.id) || n.connections.includes(current.id),
  );
  const viaEdge = pickBest(linked, 0.36, true);
  if (viaEdge) return viaEdge;

  // Otherwise step to the nearest spatial node on the active Act map
  const sameAct = getNodesForMapAct(curMapAct);
  const viaSpatial = pickBest(sameAct, 0.5, false);
  if (viaSpatial) return viaSpatial;

  // At the East / West ocean margin, hop smoothly to the neighboring Act map
  if (dirX > 0 && curMapAct < 3) {
    return ACT_DEFAULT_ENTRY_NODE[(curMapAct + 1) as OverworldMapAct];
  }
  if (dirX < 0 && curMapAct > 1) {
    return ACT_DEFAULT_EXIT_NODE[(curMapAct - 1) as OverworldMapAct];
  }
  return null;
}

/**
 * Generates crisp, single-file 3px pixel-stepped dashed trails with a fused 1px
 * black drop outline for every intra-Act connection on the active Act island.
 */
export function buildSteppedPixelRoutesMarkup(
  mapAct: OverworldMapAct,
  clearedSet: ReadonlySet<string>,
  unlockedSet: ReadonlySet<string>,
): string {
  const buckets: Record<OverworldEdgeVisualState, string[]> = {
    locked: [],
    completed: [],
    unlocked: [],
  };
  const drawn = new Set<string>();
  const actNodes = getNodesForMapAct(mapAct);

  for (const node of actNodes) {
    const [fxN, fyN] = getNodeAnchor(node);
    const x0 = fxN * ROUTE_VIEW_W;
    const y0 = fyN * ROUTE_VIEW_H;
    const insetStart = getPadInsetPx(node.nodeType);

    for (const targetId of node.connections) {
      const target = OVERWORLD_NODE_BY_ID.get(targetId);
      if (!target || getOverworldMapAct(target.act) !== mapAct) continue;

      const key = node.id < targetId ? `${node.id}::${targetId}` : `${targetId}::${node.id}`;
      if (drawn.has(key)) continue;
      drawn.add(key);

      const [txN, tyN] = getNodeAnchor(target);
      const x1 = txN * ROUTE_VIEW_W;
      const y1 = tyN * ROUTE_VIEW_H;
      const insetEnd = getPadInsetPx(target.nodeType);

      const dx = x1 - x0;
      const dy = y1 - y0;
      const dist = Math.hypot(dx, dy);
      if (dist <= insetStart + insetEnd + 6) continue;

      // Gentle deterministic arch keeps adjacent routes tidy without spaghetti bows
      const dir = key.charCodeAt(key.length - 1) % 2 === 0 ? 1 : -1;
      const bend = Math.min(9, dist * 0.035) * dir;
      const mx = (x0 + x1) * 0.5 - (dy / dist) * bend;
      const my = (y0 + y1) * 0.5 + (dx / dist) * bend;

      const edgeState = classifyOverworldEdgeState(node.id, targetId, clearedSet, unlockedSet);
      const tStart = insetStart / dist;
      const tEnd = 1 - insetEnd / dist;
      const spanPx = (tEnd - tStart) * dist;
      const sampleCount = Math.max(4, Math.ceil(spanPx / 1.5));

      const dashOn = edgeState === 'completed' ? 9999 : edgeState === 'unlocked' ? 7 : 4;
      const dashCycle = edgeState === 'completed' ? 9999 : edgeState === 'unlocked' ? 14 : 12;
      const fillColor =
        edgeState === 'completed'
          ? '#38d984'
          : edgeState === 'unlocked'
            ? '#f8d878'
            : '#94a3bc';
      const groupOpacity =
        edgeState === 'locked' ? ' opacity="0.55"' : edgeState === 'completed' ? ' opacity="0.96"' : '';

      const casings: string[] = [];
      const fills: string[] = [];
      const visited = new Set<number>();

      for (let i = 0; i <= sampleCount; i++) {
        const arc = (spanPx * i) / sampleCount;
        if (edgeState !== 'completed' && arc % dashCycle > dashOn) continue;

        const t = tStart + ((tEnd - tStart) * i) / sampleCount;
        const omt = 1 - t;
        const px = omt * omt * x0 + 2 * omt * t * mx + t * t * x1;
        const py = omt * omt * y0 + 2 * omt * t * my + t * t * y1;
        // Snap onto a crisp 2px pixel lattice matching the 640x360 -> 1280x720 art grid
        const gx = Math.round(px / 2) * 2;
        const gy = Math.round(py / 2) * 2;
        const cellKey = gy * 2048 + gx;
        if (visited.has(cellKey)) continue;
        visited.add(cellKey);

        casings.push(`<rect x="${gx - 2}" y="${gy - 2}" width="5" height="5" fill="#000000"/>`);
        fills.push(`<rect x="${gx - 1}" y="${gy - 1}" width="3" height="3" fill="${fillColor}"/>`);
      }

      if (fills.length > 0) {
        buckets[edgeState].push(
          `<g data-edge-state="${edgeState}"${groupOpacity}>${casings.join('')}${fills.join('')}</g>`,
        );
      }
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
  private activeMapAct: OverworldMapAct = 1;
  private lastCurrentNodeId = '';
  private lastSig = '';
  private lastDeployable = false;
  private pendingFocusNodeId: string | null = null;
  private pendingFocusActTab: OverworldMapAct | null = null;
  private deployedNodeGuard: string | null = null;
  private lastState: SimState | null = null;
  private lastControllerStatus?: ControllerStatus;
  private lastPrompts?: GamepadGlyphSet;

  private deployNodeOnce(nodeId: string): void {
    if (!this.visible || this.deployedNodeGuard === nodeId) return;
    this.deployedNodeGuard = nodeId;
    this.playConfirm();
    this.cb.onDeployNode(nodeId);
  }

  private readonly handleKeyDown = (e: KeyboardEvent): void => {
    if (!this.visible) return;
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
    const openBackdrop =
      typeof document !== 'undefined'
        ? Array.from(document.querySelectorAll<HTMLElement>('.kf-modal-backdrop')).find(
            (el) => el.style.display !== 'none',
          )
        : null;
    if (openBackdrop) return;

    if (e.key === 'Enter' || e.key === ' ' || e.code === 'Space') {
      if (e.repeat || !this.lastDeployable) return;
      const isNonPinButton =
        target &&
        target.tagName === 'BUTTON' &&
        !target.classList.contains('kf-ow-pin');
      if (isNonPinButton) {
        if (e.key === ' ' || e.code === 'Space') {
          // InputManager prevents default Space scrolling, so explicitly trigger focused button
          e.preventDefault();
          target.click();
        }
        return;
      }
      e.preventDefault();
      this.deployNodeOnce(this.selectedNodeId);
      return;
    }

    if (e.key === '1' || e.key === '2' || e.key === '3') {
      const nextAct = Number(e.key) as OverworldMapAct;
      if (nextAct !== this.activeMapAct) {
        e.preventDefault();
        this.switchMapAct(nextAct, 'entry');
      }
      return;
    }

    if (
      e.key === '[' ||
      e.key === ']' ||
      e.key === 'q' ||
      e.key === 'Q' ||
      e.key === 'e' ||
      e.key === 'E'
    ) {
      const delta = e.key === ']' || e.key === 'e' || e.key === 'E' ? 1 : -1;
      const nextAct = Math.max(1, Math.min(3, this.activeMapAct + delta)) as OverworldMapAct;
      if (nextAct !== this.activeMapAct) {
        e.preventDefault();
        this.switchMapAct(nextAct, delta > 0 ? 'entry' : 'exit');
      }
      return;
    }

    if (
      target?.classList.contains('kf-ow-act-tab') &&
      (e.key === 'ArrowLeft' || e.key === 'ArrowRight')
    ) {
      const delta = e.key === 'ArrowRight' ? 1 : -1;
      const nextAct = Math.max(1, Math.min(3, this.activeMapAct + delta)) as OverworldMapAct;
      if (nextAct !== this.activeMapAct) {
        e.preventDefault();
        this.pendingFocusActTab = nextAct;
        this.switchMapAct(nextAct, delta > 0 ? 'entry' : 'exit');
      }
      return;
    }

    let dirX: -1 | 0 | 1 = 0;
    let dirY: -1 | 0 | 1 = 0;
    switch (e.key) {
      case 'ArrowLeft':
      case 'a':
      case 'A':
        dirX = -1;
        break;
      case 'ArrowRight':
      case 'd':
      case 'D':
        dirX = 1;
        break;
      case 'ArrowUp':
      case 'w':
      case 'W':
        dirY = -1;
        break;
      case 'ArrowDown':
      case 's':
      case 'S':
        dirY = 1;
        break;
      default:
        return;
    }

    const nextId = findDirectionalOverworldNeighbor(this.selectedNodeId, dirX, dirY);
    if (!nextId) return;
    const nextNode = OVERWORLD_NODE_BY_ID.get(nextId);
    if (!nextNode) return;

    e.preventDefault();
    this.cb.onPlayUiClick();
    this.selectedNodeId = nextNode.id;
    this.activeMapAct = getOverworldMapAct(nextNode.act);
    this.pendingFocusNodeId = target?.classList.contains('kf-ow-pin') ? nextNode.id : null;
    this.lastSig = '';
    this.renderNow();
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

  private renderNow(): void {
    if (this.visible && this.lastState) {
      this.render(this.lastState, this.lastControllerStatus, this.lastPrompts);
    }
  }

  private switchMapAct(nextAct: OverworldMapAct, preferSide: 'entry' | 'exit'): void {
    this.cb.onPlayUiClick();
    this.activeMapAct = nextAct;
    if (this.lastState) {
      this.selectedNodeId = pickPreferredNodeForAct(nextAct, this.lastState, preferSide);
    } else {
      this.selectedNodeId =
        preferSide === 'exit' ? ACT_DEFAULT_EXIT_NODE[nextAct] : ACT_DEFAULT_ENTRY_NODE[nextAct];
    }
    this.pendingFocusNodeId = null;
    this.lastSig = '';
    this.renderNow();
  }

  public setVisible(visible: boolean, state?: SimState): void {
    if (this.visible === visible) return;
    this.visible = visible;
    this.deployedNodeGuard = null;
    this.root.style.display = visible ? 'block' : 'none';
    if (visible) {
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('keydown', this.handleKeyDown);
      }
      if (state) {
        this.lastState = state;
        const curNode = OVERWORLD_NODE_BY_ID.get(state.currentNodeId);
        const curMapAct = getOverworldMapAct(curNode?.act ?? 0);
        this.activeMapAct = curMapAct;
        this.lastCurrentNodeId = state.currentNodeId;
        this.selectedNodeId = pickPreferredNodeForAct(curMapAct, state, 'entry');
        this.pendingFocusNodeId = null;
        this.pendingFocusActTab = null;
        this.lastSig = '';
      }
    } else if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('keydown', this.handleKeyDown);
    }
  }

  public render(
    state: SimState,
    controllerStatus?: ControllerStatus,
    prompts?: GamepadGlyphSet,
  ): void {
    if (!this.visible) return;
    this.lastState = state;
    this.lastControllerStatus = controllerStatus;
    this.lastPrompts = prompts;

    // Auto-switch map view whenever the player's current node changes externally
    if (state.currentNodeId !== this.lastCurrentNodeId) {
      this.lastCurrentNodeId = state.currentNodeId;
      const curAct = OVERWORLD_NODE_BY_ID.get(state.currentNodeId)?.act ?? 0;
      const targetMapAct = getOverworldMapAct(curAct);
      if (targetMapAct !== this.activeMapAct) {
        this.activeMapAct = targetMapAct;
        this.selectedNodeId = pickPreferredNodeForAct(targetMapAct, state, 'entry');
      }
    }

    const activeDevice = controllerStatus?.activeDevice ?? 'keyboard';
    const sig = [
      this.activeMapAct,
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
    this.root.dataset.activeAct = String(this.activeMapAct);

    // 1. Zero-Scroll Full-Bleed 16:9 Panoramic Act Island Stage
    const mapWrap = document.createElement('div');
    mapWrap.className = 'kf-ow-map-wrap';
    mapWrap.dataset.testid = 'overworld-map-viewport';

    const stage = document.createElement('div');
    stage.className = 'kf-ow-canvas';
    stage.dataset.testid = 'overworld-map-canvas';
    stage.dataset.mapAct = String(this.activeMapAct);
    stage.addEventListener('dblclick', (ev) => {
      const el = ev.target as Element | null;
      const pin = el?.closest?.<HTMLButtonElement>('.kf-ow-pin');
      const nodeId = pin?.dataset.nodeId;
      if (pin && nodeId && pin.dataset.nodeState !== 'locked') {
        this.deployNodeOnce(nodeId);
      }
    });

    const mapImg = document.createElement('img');
    mapImg.className = 'kf-ow-map-img kf-pixel-img';
    mapImg.src = OVERWORLD_ACT_MAP_SRCS[this.activeMapAct];
    mapImg.width = OVERWORLD_MAP_WIDTH;
    mapImg.height = OVERWORLD_MAP_HEIGHT;
    mapImg.alt = ACT_MAP_ALT[this.activeMapAct];
    mapImg.draggable = false;
    mapImg.dataset.testid = 'overworld-map-image';
    stage.appendChild(mapImg);

    // Thin 3px single-file pixel-stepped trails with 1px dark drop outline
    const svgNS = 'http://www.w3.org/2000/svg';
    const routesSvg = document.createElementNS(svgNS, 'svg');
    routesSvg.setAttribute('class', 'kf-ow-routes-svg');
    routesSvg.setAttribute('viewBox', `0 0 ${ROUTE_VIEW_W} ${ROUTE_VIEW_H}`);
    routesSvg.setAttribute('shape-rendering', 'crispEdges');
    routesSvg.setAttribute('aria-hidden', 'true');
    routesSvg.innerHTML = buildSteppedPixelRoutesMarkup(this.activeMapAct, clearedSet, unlockedSet);
    stage.appendChild(routesSvg);

    // Super Mario World-style circular ground pads for the active Act
    const actNodes = getNodesForMapAct(this.activeMapAct);
    for (const node of actNodes) {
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
        node.nodeType === 'shrine' ||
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
      btn.dataset.nodeId = node.id;
      btn.dataset.nodeState = visualState;
      btn.dataset.nodeAct = String(node.act);
      btn.setAttribute('aria-label', `${node.displayName} (${visualState})`);

      let glyphHtml = '';
      if (isBoss) {
        glyphHtml = svgIcon('skull', isLocked ? 14 : 15);
      } else if (isHub) {
        glyphHtml = svgIcon('bifrost', 14);
      } else if (isSpecial) {
        glyphHtml = svgIcon(NODE_TYPE_ICON[node.nodeType], 11);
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
          this.deployNodeOnce(node.id);
        } else {
          this.cb.onPlayUiClick();
          this.selectedNodeId = node.id;
          this.pendingFocusNodeId = null;
          this.lastSig = '';
          this.renderNow();
        }
      });

      btn.addEventListener('focus', () => {
        if (this.selectedNodeId !== node.id) {
          this.selectedNodeId = node.id;
          this.pendingFocusNodeId = node.id;
          this.lastSig = '';
          this.renderNow();
        }
      });

      btn.addEventListener('dblclick', (ev) => {
        if (isDeployable) {
          ev.stopPropagation();
          this.deployNodeOnce(node.id);
        }
      });

      stage.appendChild(btn);
    }

    // Active Outcast sprite standing cleanly atop the player's current node
    const curNode =
      OVERWORLD_NODE_BY_ID.get(state.currentNodeId) ?? OVERWORLD_NODE_BY_ID.get('act0_hub');
    if (curNode && getOverworldMapAct(curNode.act) === this.activeMapAct) {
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
      stage.appendChild(hero);
    }

    // Edge-docked cross-Act sea-route directional pills
    if (this.activeMapAct > 1) {
      const prevAct = (this.activeMapAct - 1) as OverworldMapAct;
      const westPill = document.createElement('button');
      westPill.type = 'button';
      westPill.className = `kf-ow-sea-pill west${hasAnyUnlockedInAct(prevAct, unlockedSet) ? ' unlocked' : ''}`;
      westPill.dataset.testid = `overworld-sea-to-act-${prevAct}`;
      westPill.textContent = `← ${ACT_SHORT_LABEL[prevAct]}`;
      westPill.setAttribute('aria-label', `Travel west to ${ACT_SHORT_LABEL[prevAct]} map`);
      westPill.addEventListener('click', () => this.switchMapAct(prevAct, 'exit'));
      stage.appendChild(westPill);
    }

    if (this.activeMapAct < 3) {
      const nextAct = (this.activeMapAct + 1) as OverworldMapAct;
      const eastPill = document.createElement('button');
      eastPill.type = 'button';
      eastPill.className = `kf-ow-sea-pill east${hasAnyUnlockedInAct(nextAct, unlockedSet) ? ' unlocked' : ''}`;
      eastPill.dataset.testid = `overworld-sea-to-act-${nextAct}`;
      eastPill.textContent = `${ACT_SHORT_LABEL[nextAct]} →`;
      eastPill.setAttribute('aria-label', `Travel east to ${ACT_SHORT_LABEL[nextAct]} map`);
      eastPill.addEventListener('click', () => this.switchMapAct(nextAct, 'entry'));
      stage.appendChild(eastPill);
    }

    mapWrap.appendChild(stage);

    // 2. Top-Left Minimal Floating Chrome: LOOP · X/45 · GOLD + I: WOLF · II: SERPENT · III: KRUNKED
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

    const tabStrip = document.createElement('div');
    tabStrip.className = 'kf-ow-act-tabs';
    if (activeDevice === 'keyboard') {
      const qHint = document.createElement('span');
      qHint.className = 'kf-kbd kf-ow-tab-hint';
      qHint.textContent = 'Q';
      qHint.setAttribute('aria-hidden', 'true');
      tabStrip.appendChild(qHint);
    }
    for (const tab of ACT_TABS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      const isActive = this.activeMapAct === tab.act;
      btn.className = `kf-ow-act-tab${isActive ? ' active' : ''}`;
      btn.textContent = tab.label;
      btn.dataset.testid = `overworld-act-${tab.act}`;
      btn.dataset.gpTabGroup = 'overworld-acts';
      if (isActive) btn.dataset.gpTabActive = 'true';
      btn.addEventListener('click', () => {
        if (this.activeMapAct !== tab.act) {
          this.switchMapAct(tab.act, 'entry');
        }
      });
      tabStrip.appendChild(btn);
    }
    if (activeDevice === 'keyboard') {
      const eHint = document.createElement('span');
      eHint.className = 'kf-kbd kf-ow-tab-hint';
      eHint.textContent = 'E';
      eHint.setAttribute('aria-hidden', 'true');
      tabStrip.appendChild(eHint);
    }
    topLeft.appendChild(tabStrip);

    // 3. Top-Right Minimal Floating Chrome: [TAB] BENCH & [ESC] HUB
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

    // 4. Bottom-Center Single-Line Destination Banner
    const banner = document.createElement('div');
    banner.className = `kf-ow-banner state-${selVisual}${selNode.nodeType === 'boss' ? ' is-boss' : ''}`;
    banner.dataset.testid = 'overworld-destination-banner';

    const bossDef = selNode.bossId ? getBossDef(selNode.bossId) : null;
    const bossPortrait = bossDef ? getBossPortraitUrl(bossDef.spritePhase1Key, 32) : null;
    const emblemHtml = bossDef
      ? `<div class="kf-ow-banner-emblem boss" style="border-color:${bossDef.phase2Color};">
           ${bossPortrait ? `<img class="kf-pixel-img" src="${bossPortrait}" width="26" height="26" alt="${bossDef.phase1Name}">` : svgIcon('skull', 16)}
         </div>`
      : `<div class="kf-ow-banner-emblem ${selVisual}">
           ${svgIcon(NODE_TYPE_ICON[selNode.nodeType], 14)}
         </div>`;

    const rawTier = Math.max(0, Math.min(6, Math.round(selNode.difficultyTier)));
    const skullColor =
      rawTier >= 5 ? '#d93b47' : rawTier >= 3 ? '#f0862e' : rawTier >= 1 ? '#f0ad2e' : '#44e0ff';
    const filledSkulls =
      rawTier > 0
        ? Array.from(
            { length: rawTier },
            () => `<span class="kf-ow-skull" style="color:${skullColor};">${svgIcon('skull', 10)}</span>`,
          ).join('')
        : '';
    const threatHtml =
      selNode.nodeType === 'shrine'
        ? `<span class="kf-ow-threat" style="color:#ffd257;">NORSE ALTAR</span>`
        : selNode.nodeType === 'infinite'
          ? `<span class="kf-ow-threat" style="color:#c278ff;" data-testid="overworld-threat-skulls">ENDLESS ${filledSkulls} <strong>${rawTier}/6</strong></span>`
          : selNode.nodeType === 'arena'
            ? `<span class="kf-ow-threat" style="color:${skullColor};" data-testid="overworld-threat-skulls">3-WAVE ${filledSkulls} <strong>${rawTier}/6</strong></span>`
            : rawTier === 0
              ? `<span class="kf-ow-threat" style="color:#44e0ff;">SAFE</span>`
              : `<span class="kf-ow-threat" style="color:${skullColor};" data-testid="overworld-threat-skulls">THREAT ${filledSkulls} <strong>${rawTier}/6</strong></span>`;

    const maxChips = bossDef ? 2 : 3;
    const filteredEnemies =
      selNode.nodeType === 'hub' ||
      selNode.nodeType === 'shop' ||
      selNode.nodeType === 'shrine' ||
      selNode.nodeType === 'campfire'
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
        : selNode.nodeType === 'shrine'
          ? `<span class="kf-ow-hostile-chip shrine" style="border-left-color:#ffd257;">RISK-REWARD ALTAR</span>`
          : selNode.nodeType === 'campfire'
            ? `<span class="kf-ow-hostile-chip safe" style="border-left-color:#ff9c2a;">HEARTH &amp; BAZAAR</span>`
            : `<span class="kf-ow-hostile-chip safe">SAFE ZONE</span>`;

    const line = document.createElement('div');
    line.className = 'kf-ow-banner-line';
    line.innerHTML = `
      <strong class="kf-ow-banner-name">${selNode.displayName}</strong>
      ${bossDef ? `<span class="kf-ow-banner-boss-tag">${bossDef.phase1Name}</span>` : ''}
      <span class="kf-ow-dot" aria-hidden="true">·</span>
      ${threatHtml}
      <span class="kf-ow-dot" aria-hidden="true">·</span>
      <span class="kf-ow-banner-hostiles">
        <span class="kf-ow-hostiles-lbl">HOSTILES</span>
        ${hostileChipsHtml}
      </span>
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
      : 'SEALED';
    deployBtn.addEventListener('click', () => {
      if (!selUnlocked) return;
      this.deployNodeOnce(selNode.id);
    });

    banner.insertAdjacentHTML('afterbegin', emblemHtml);
    banner.append(line, deployBtn);

    this.root.append(mapWrap, topLeft, topRight, banner);

    if (this.pendingFocusActTab) {
      const actBtn = tabStrip.querySelector<HTMLButtonElement>(
        `[data-testid="overworld-act-${this.pendingFocusActTab}"]`,
      );
      this.pendingFocusActTab = null;
      if (actBtn) actBtn.focus({ preventScroll: true });
    } else if (this.pendingFocusNodeId) {
      const toFocus = stage.querySelector<HTMLButtonElement>(
        `[data-testid="map-node-${this.pendingFocusNodeId}"]`,
      );
      this.pendingFocusNodeId = null;
      if (toFocus) toFocus.focus({ preventScroll: true });
    }
  }

  public dispose(): void {
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('keydown', this.handleKeyDown);
    }
    this.root.remove();
  }
}
