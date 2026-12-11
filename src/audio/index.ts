// ============================================================================
// KRUNKEDFALL — Audio Subsystem Public Exports
// ============================================================================

export {
  AudioEngine,
  DEFAULT_AUDIO_SETTINGS,
  type AudioUrlResolver,
} from './audioEngine.js';

export { SynthMusicEngine, MUSIC_CROSSFADE_SEC } from './synthMusic.js';

export {
  MUSIC_THEMES,
  compileSection,
  resolveSynthTheme,
  type MusicStem,
  type MusicThemeDef,
} from './musicScore.js';

export {
  SynthSfxEngine,
  type SfxPlayOptions,
  type UiSoundKind,
} from './synthSfx.js';

export {
  MusicDirector,
  resolveMusicCue,
  type MusicCue,
  type MusicSnapshot,
  type MusicState,
} from './musicDirector.js';
