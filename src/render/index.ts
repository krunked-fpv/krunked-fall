// ============================================================================
// KRUNKEDFALL — Render Module Barrel
// ============================================================================

export {
  FX_MODE_NORMAL,
  FX_MODE_GOLDEN,
  FX_MODE_BIFROST,
  FX_MODE_LAVA,
  FX_MODE_WATER,
  FX_MODE_OVERDRIVE,
  FX_MODE_SHADOW,
  FX_MODE_GIB_GLOW,
  LIGHTMAP_RANGE,
  createShaderSuite,
  evaluateDynamicLightComposite,
  type CompiledProgram,
  type PointLightSample,
  type ShaderSuite,
} from './shaders';

export { SpriteBatch, makeOrthoMatrix, type BlendMode } from './spriteBatch';

export {
  PackManager,
  getBuiltinPackManifest,
  type PreviewFrameSource,
  type ResolvedSprite,
  type CustomPackImportResult,
} from './packManager';

export {
  MIN_RUSTED_CAR_MANHATTAN_TILES,
  TARGET_PING_ENEMY_THRESHOLD,
  TARGET_PING_QUIET_TICKS,
  WebGL2Renderer,
  collectBiomeFloorProps,
  computeEnemyHpFillWidth,
  computeRenderCamera,
  computeTacticalTargetPings,
  getBossArenaBrazierCoords,
  lerpAngleShortest,
  type BiomeFloorProp,
  type TacticalRadarPing,
  type ViewportRect,
  type RendererDataResolvers,
} from './webglRenderer';
