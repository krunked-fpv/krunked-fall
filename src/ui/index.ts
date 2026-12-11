// ============================================================================
// KRUNKEDFALL — UI Subsystem Public Barrel
// ============================================================================

export { TitleScreen, type TitleScreenCallbacks } from './titleScreen.js';
export { HubUi, type HubUiCallbacks } from './hubUi.js';
export {
  OverworldUi,
  classifyOverworldNodeState,
  classifyOverworldEdgeState,
  getOverworldEdgeStyle,
  shouldPulseOverworldNode,
  type OverworldEdgeStyle,
  type OverworldEdgeVisualState,
  type OverworldNodeVisualState,
  type OverworldUiCallbacks,
} from './overworldUi.js';
export { CombatHud, type CombatHudCallbacks } from './combatHud.js';
export {
  Overlays,
  buildRunUnlockReveals,
  buildSampleRunUnlockReveals,
  computeRunSummaryTally,
  type ModalOverlayKind,
  type OverlaysCallbacks,
  type RunSummaryTally,
} from './overlays.js';
export { PlaytestDrawer, type PlaytestDrawerCallbacks } from './playtestDrawer.js';
export { GamepadNavigator, type GamepadNavCallbacks } from './gamepadNav.js';
export {
  TouchControls,
  type TouchActionKind,
  type TouchControlsCallbacks,
  type TouchControlsInputState,
} from './touchControls.js';
export { UiManager, type UiManagerCallbacks } from './uiManager.js';
