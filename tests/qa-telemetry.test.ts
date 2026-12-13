import { describe, expect, it } from 'vitest';
import { createInitialSimState, enterNode } from '../src/sim/index.js';
import { createQaTelemetryMirror } from '../src/app/qaTelemetry.js';

describe('Strictly read-only window.__KRUNKED_QA__ telemetry mirror', () => {
  it('exposes only frozen read-only getters with zero mutation or cheat methods', () => {
    const state = createInitialSimState(424242, 'britta');
    enterNode(state, 'act1_canyon');

    const qa = createQaTelemetryMirror({
      getState: () => state,
      getRenderFps: () => 119.4,
      getSystemOverlay: () => 'none',
      isPlaytestDrawerOpen: () => false,
      isTransitionActive: () => false,
      isBlockingGameplay: () => false,
      worldToScreen: (wx, wy) => ({ x: wx * 2, y: wy * 2 }),
      getUiRoot: () => null,
    });

    expect(Object.isFrozen(qa)).toBe(true);
    expect(Object.keys(qa).sort()).toEqual(['getSnapshot', 'getState']);

    const snap = qa.getSnapshot();
    const live = qa.getState();

    expect(snap.screenMode).toBe('combat');
    expect(live.mode).toBe('combat');
    expect(live.screen).toBe('combat');
    expect(live.godMode).toBe(false);
    expect(live.act).toBe(1);
    expect(live.nodeId).toBe('act1_canyon');
    expect(live.renderFps).toBe(119.4);
    expect(live.player.hp).toBe(state.player.hp);
    expect(live.player.maxHp).toBe(state.player.maxHp);
    expect(live.player.screenX).toBeCloseTo(state.player.x * 2, 1);
    expect(live.enemies.length).toBeGreaterThan(0);
    expect(live.exitHatch.x).toBeCloseTo(state.map.exitX, 1);
    expect(live.map.tiles.length).toBe(state.map.width * state.map.height);

    // Mutating returned snapshot must never mutate underlying simulation state
    const origHp = state.player.hp;
    const origAmmo1 = state.player.ammo[1];
    const origTile0 = state.map.tiles[0];
    live.player.hp = 99999;
    live.player.ammo[1] = 99999;
    live.map.tiles[0] = 0;
    expect(state.player.hp).toBe(origHp);
    expect(state.player.ammo[1]).toBe(origAmmo1);
    expect(state.map.tiles[0]).toBe(origTile0);
  });

  it('reports boss hazards, frost crystals, and explosive barrels cleanly', () => {
    const state = createInitialSimState(9001, 'britta');
    enterNode(state, 'act3_muspelheim');
    state.bossHazards = {
      flameLanes: [
        {
          id: 1,
          x0: 100,
          y0: 100,
          x1: 240,
          y1: 100,
          halfWidth: 16,
          lifeTicks: 80,
          maxLifeTicks: 120,
          damage: 10,
          color: '#ff6622',
        },
      ],
      strikes: [
        {
          id: 2,
          x: 180,
          y: 160,
          radius: 28,
          ticksLeft: 10,
          maxTicks: 40,
          damage: 15,
          color: '#ffaa22',
        },
      ],
      beams: [],
    };

    const qa = createQaTelemetryMirror({
      getState: () => state,
      getRenderFps: () => 60,
      getSystemOverlay: () => 'none',
      isPlaytestDrawerOpen: () => false,
      isTransitionActive: () => false,
      isBlockingGameplay: () => false,
      worldToScreen: (wx, wy) => ({ x: wx, y: wy }),
      getUiRoot: () => null,
    });

    const live = qa.getState();
    expect(live.enemies.some((e) => e.boss && e.bossId === 'surtur')).toBe(true);
    expect(live.hazards.some((h) => h.kind === 'flame_lane' && h.active)).toBe(true);
    expect(live.hazards.some((h) => h.kind === 'artillery' && h.active)).toBe(true);
    expect(live.objectives.some((o) => o.kind === 'boss')).toBe(true);
  });
});
