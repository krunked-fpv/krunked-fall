# KRUNKEDFALL

A crisp, neon-lit `640×360` post-apocalyptic Norse twin-stick pixel-art action roguelite (v2.0) built with TypeScript, a unified `1×` chunky WebGL2 HDR pixel-art pipeline, deterministic `60 Hz` simulation, and a danger-driven procedural Web Audio soundtrack — featuring dual-mode **Built-In Original Krunked Raster/Pixel Art** and live hot-swappable **Owned Custom Pack** mounting via IndexedDB.

## Features
- **Native `640×360` Unified `1×` WebGL2 HDR Pixel-Art Pipeline**: Strict `GL_NEAREST` scaling, `RGBA16F` half-float additive 2D lighting (with `RGBA8` fallback) and pixel-coherent dual-ring HDR emissive bloom, grounded soft contact shadows, `1024×1024` ping-pong permanent floor decal FBO (blood, oil, acid, scorch marks, brass casings, shattered rubble with proportional premultiplied decay), radial explosion shockwave distortion, destructible wall cracking & overkill sprite-split gore, Fimbulwinter frost & snowstorm gusts, shimmering Bifrost portals, and flowing Title Aurora.
- **Unified `public/art/` Built-In Raster Pack & Panoramic Overworld**: Pre-packed `1×` chunky raster atlas (`109` sprites / `119` logical aliases across `builtin-raster-0.png`, `builtin-raster-vista.png`, and `builtin-raster-manifest.json`), `8` crisp non-box pickups and emerald exit floor hatch (`pickup_hp`, `pickup_gold`, `pickup_xp`, `pickup_ammo`, `pickup_mod`, `prop_exit_hatch`, `pickup_power`, `pickup_satchel`), and `3` panoramic `16:9` Act Overworld islands (`builtin-overworld-act1.png`–`act3.png`).
- **Frame-Paced Sub-Tick Interpolation, Input Hardening & Locked Iron Menu Shell**:
  - `30 / 60 / 90 / 120 FPS` interpolated rendering (default `120 FPS` + `Classic 60 FPS Native Pixel-Snap` toggle) decoupled from the pure `60 Hz` deterministic simulation.
  - ROG Chakram X / peripheral mouse-keyboard HID filtering and gamepad axis-baseline arbitration (`GAMEPAD_BASELINE_DELTA_THRESHOLD = 0.14`, scaled radial deadzone `0.16`) alongside responsive keyboard/mouse and touch input.
  - Unmounting `F9` Playtest Console (`0` residual DOM nodes when closed).
  - Sharp charcoal-iron Norse 1-click / backdrop-dismiss menu shell with `0.00 px` zero-layout-shift locked modal geometry (all 7 Hub station modals, Weapon Workbench, and Midgard Bazaar unified on `min(1140px, 94vw) × min(640px, 88vh)`; Options and Keybinds sharing `min(980px, 92vw) × min(580px, 86vh)`; fixed Pause, Campfire, and CRT Run Summary frames) and `>= 13–14px` high-contrast legibility.
- **Complete Twin-Stick Roguelite Combat & Pacing Loop**:
  - Hub Outpost (`Loki's Head`, `Jötunn-Matic 3000` Outcast & 10-skin selector, 42-node branching `Yggdrasil` Skill Tree, 10 Run Modifiers, Weapondex, Enemydex, Trials) and `45` named nodes across `3` Acts (**Land of the Wolf**, **Coils of the Serpent**, **Shadow of Krunked**).
  - `221`-weapon arsenal across `6` tiers and `6` ammo classes (`MELEE`, `BULLETS`, `SHELLS`, `BOLTS`, `EXPLOSIVES`, `ENERGY`), `76` composable weapon mods & runes, inline ground weapon swapping (`[E]`) and hold-to-detach mod extraction (`[F]`, `0.45 s`), melee bullet reflection (`21` reflecting / `14` non-reflecting across 35 melee weapons), and the **3-stall Midgard Bazaar** (`weapons`: 6 unique guns incl. at least 1 reflecting melee, `upgrades`: 3 run cards, `mods`: 3 loose weapon mods).
  - Tight carved *Nuclear Throne*-style destructible caverns with BFS-verified connectivity, straggler hunt wake-up & red-ping tactical radar (`<= 4` living non-boss enemies or `5.0 s` quiet window), unmissable emerald Exit Hatch beacon, breathable horizontal iris title cards (`1.04 s`: `380 ms` close → `260 ms` title card → `400 ms` open), Bifrost port-in arrival (`~1.33 s`, early release at `~0.83 s`) and hatch port-out descent (`0.45 s`).
  - `8` playable Outcasts with active Abilities & Powers, `129` enemy definitions, anti-camping Fimbulwinter Freeze Storm, `6` two-phase mechanical Norse bosses culminating in the **Krunked → Corrupted Krunked** Phase 1/2 throne gauntlet, CRT Run Summary, and infinite post-clear Loop Mode.
- **Danger-Driven Procedural Web Audio Soundtrack & Custom Pack `.ogg` Parity**: State-derived `MusicDirector` plays battle music only while living threats remain, performing original 8–16 bar tracker scores across 8 drum & 14 tonal synthesized instruments with reverb, echo, glue compression, and soft clipping for `title`, `hub`, calm `overworld`, `training`, `act1`–`act3`, per-boss `intro` / Phase 1 (`a`) / Phase 2 (`b`) / `outro`, F-major (`76 BPM`) `cleared` loot state, `victory`, and `gameover` — preserving distinct 6-ammo-class SFX (24-voice polyphony cap) and immediate outgoing `.ogg` fade-out parity in Custom Pack mode.

## Commands
```bash
npm install
npm run play           # Start dev server on http://127.0.0.1:4173
npm run extract        # Optional: extract locally owned retail pack into .krunkedfall-assets/
npm run oracle         # Optional: emit local verification oracle
npm run typecheck      # TypeScript strict check
npm run test           # Vitest unit & integration suites
npm run verify:assets  # Gate A: Asset resolution, oracle parity, IP & Brand firewall
npm run verify:sim     # Gate B: Headless deterministic campaign soak
npm run build          # Production build to dist/
npm run export:dna     # Sync Game DNA to C:\KrunkedVault
```
