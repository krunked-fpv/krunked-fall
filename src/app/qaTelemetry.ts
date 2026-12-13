// ============================================================================
// KRUNKEDFALL — Strictly Read-Only QA Telemetry Mirror (window.__KRUNKED_QA__)
// ============================================================================
// Exposes zero-mutation live gameplay state for external 60fps state-aware
// playtest bots and automated telemetry verification. ZERO cheat, warp, heal,
// or state-mutating methods are permitted here.

import {
  TileKind,
  type QaLiveEnemy,
  type QaLiveHazard,
  type QaLiveHubInteractable,
  type QaLiveInteractiveButton,
  type QaLiveObjective,
  type QaLivePickup,
  type QaLiveProjectile,
  type QaLiveState,
  type QaLiveWeaponInfo,
  type QaTelemetryMirror,
  type QaTelemetrySnapshot,
  type SimState,
} from '../contracts/index.js';
import { getWeaponDef } from '../data/index.js';
import {
  BEAM_WARMUP_TICKS,
  FLAME_LANE_WARMUP_TICKS,
  hashSimState,
  isExplosiveBarrelTile,
  isMeleeWeaponDef,
  tileToWorldCenter,
} from '../sim/index.js';

export interface QaTelemetryRuntimeContext {
  getState(): SimState;
  getRenderFps(): number;
  getSystemOverlay(): 'none' | 'options' | 'keybinds';
  isPlaytestDrawerOpen(): boolean;
  isTransitionActive(): boolean;
  isBlockingGameplay(state: SimState): boolean;
  worldToScreen(wx: number, wy: number, state: SimState): { x: number; y: number };
  getUiRoot(): HTMLElement | null;
}

const BUTTON_SELECTOR = 'button, [role="button"], .kf-ow-node';
const LAVA_SCAN_RADIUS_PX = 200;

export function collectInteractiveButtons(uiRoot: HTMLElement | null): QaLiveInteractiveButton[] {
  if (!uiRoot || typeof uiRoot.querySelectorAll !== 'function') return [];
  const nodes = uiRoot.querySelectorAll<HTMLElement>(BUTTON_SELECTOR);
  const out: QaLiveInteractiveButton[] = [];
  const getComputed = typeof window !== 'undefined' ? window.getComputedStyle : null;

  for (let i = 0; i < nodes.length; i++) {
    const el = nodes[i];
    if (typeof el.getBoundingClientRect !== 'function') continue;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 1 || rect.height <= 1) continue;
    if (getComputed) {
      const style = getComputed(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.pointerEvents === 'none') {
        continue;
      }
      if (Number.parseFloat(style.opacity || '1') <= 0.02) {
        continue;
      }
    }
    const label = (el.getAttribute('aria-label') || el.textContent || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 96);
    const disabled =
      (el as HTMLButtonElement).disabled === true ||
      el.getAttribute('aria-disabled') === 'true' ||
      el.classList.contains('is-disabled') ||
      el.classList.contains('disabled');
    const action =
      el.dataset?.action ||
      el.dataset?.panel ||
      el.dataset?.nodeId ||
      el.dataset?.offerId ||
      el.dataset?.outcast ||
      el.dataset?.tab ||
      el.dataset?.fps ||
      null;
    out.push({
      label,
      tag: el.tagName.toLowerCase(),
      id: el.id || null,
      className: typeof el.className === 'string' ? el.className.trim() : '',
      action,
      x: Math.round(rect.left + rect.width * 0.5),
      y: Math.round(rect.top + rect.height * 0.5),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
      disabled,
    });
  }
  return out;
}

export function buildQaTelemetrySnapshot(
  s: SimState,
  renderFps: number,
): QaTelemetrySnapshot {
  const p = s.player;
  const activeBoss = s.enemies.find((e) => e.isBoss && e.hp > 0);
  return {
    screenMode: s.screenMode,
    currentNodeId: s.currentNodeId,
    act: s.act,
    loopCount: s.loopCount,
    tick: s.tick,
    paused: s.paused,
    outcastId: p.outcastId,
    hp: p.hp,
    maxHp: p.maxHp,
    shield: p.shield,
    maxShield: p.maxShield,
    gold: p.gold,
    activeSlot: p.activeSlot,
    weapons: p.weapons.map((w) =>
      w ? { uniqueId: w.uniqueId, golden: w.golden, mods: [...w.mods] } : null,
    ),
    ammo: [...p.ammo] as [number, number, number, number, number, number],
    maxAmmo: [...p.maxAmmo] as [number, number, number, number, number, number],
    enemiesAlive: s.enemies.filter((e) => e.hp > 0).length,
    activeBossId: s.activeBossId,
    bossPhase: activeBoss ? activeBoss.bossPhase : null,
    freezeActive: s.freezeStorm.active,
    freezeIntensity: s.freezeStorm.intensity,
    exitUnlocked: s.map.exitUnlocked,
    fps: Number(renderFps.toFixed(1)),
    stateHash: hashSimState(s),
  };
}

export function buildQaLiveState(ctx: QaTelemetryRuntimeContext): QaLiveState {
  const s = ctx.getState();
  const p = s.player;
  const fps = Number(ctx.getRenderFps().toFixed(1));

  const project = (wx: number, wy: number): { x: number; y: number } => {
    const pt = ctx.worldToScreen(wx, wy, s);
    return {
      x: Number.isFinite(pt.x) ? Number(pt.x.toFixed(1)) : 0,
      y: Number.isFinite(pt.y) ? Number(pt.y.toFixed(1)) : 0,
    };
  };

  const playerScreen = project(p.x, p.y);
  const weapons: Array<QaLiveWeaponInfo | null> = p.weapons.map((w) => {
    if (!w) return null;
    const def = getWeaponDef(w.uniqueId);
    return {
      uniqueId: w.uniqueId,
      name: def.name,
      golden: w.golden,
      mods: [...w.mods],
      ammoType: def.ammoType,
      isMelee: isMeleeWeaponDef(def),
      cooldownTicks: w.cooldownTicks,
    };
  });
  const activeWeapon = weapons[p.activeSlot] ?? weapons[0];

  const enemies: QaLiveEnemy[] = [];
  for (let i = 0; i < s.enemies.length; i++) {
    const e = s.enemies[i];
    if (e.hp <= 0) continue;
    const es = project(e.x, e.y);
    enemies.push({
      id: e.id,
      kind: e.defId,
      x: Number(e.x.toFixed(2)),
      y: Number(e.y.toFixed(2)),
      screenX: es.x,
      screenY: es.y,
      vx: Number(e.vx.toFixed(2)),
      vy: Number(e.vy.toFixed(2)),
      radius: e.radius,
      hp: Number(e.hp.toFixed(2)),
      maxHp: e.maxHp,
      aiState: e.aiState,
      telegraphing: e.aiState === 'telegraph' || e.bossTelegraph !== null,
      boss: e.isBoss,
      bossId: e.bossId ?? null,
      phase: e.isBoss ? e.bossPhase : null,
    });
  }

  const projectiles: QaLiveProjectile[] = [];
  for (let i = 0; i < s.projectiles.length; i++) {
    const pr = s.projectiles[i];
    projectiles.push({
      id: pr.id,
      x: Number(pr.x.toFixed(2)),
      y: Number(pr.y.toFixed(2)),
      vx: Number(pr.vx.toFixed(2)),
      vy: Number(pr.vy.toFixed(2)),
      hostile: pr.owner !== 'player',
      radius: pr.radius,
      damage: pr.damage,
    });
  }

  const hazards: QaLiveHazard[] = [];
  if (s.bossHazards) {
    for (let i = 0; i < s.bossHazards.flameLanes.length; i++) {
      const fl = s.bossHazards.flameLanes[i];
      const elapsed = fl.maxLifeTicks - fl.lifeTicks;
      hazards.push({
        kind: 'flame_lane',
        x: Number(fl.x0.toFixed(1)),
        y: Number(fl.y0.toFixed(1)),
        x1: Number(fl.x1.toFixed(1)),
        y1: Number(fl.y1.toFixed(1)),
        radius: fl.halfWidth,
        halfWidth: fl.halfWidth,
        active: elapsed >= FLAME_LANE_WARMUP_TICKS,
        ticksLeft: fl.lifeTicks,
      });
    }
    for (let i = 0; i < s.bossHazards.strikes.length; i++) {
      const st = s.bossHazards.strikes[i];
      hazards.push({
        kind: 'artillery',
        x: Number(st.x.toFixed(1)),
        y: Number(st.y.toFixed(1)),
        radius: st.radius,
        active: st.ticksLeft <= 12,
        ticksLeft: st.ticksLeft,
      });
    }
    for (let i = 0; i < s.bossHazards.beams.length; i++) {
      const bm = s.bossHazards.beams[i];
      const elapsed = bm.maxLifeTicks - bm.lifeTicks;
      hazards.push({
        kind: 'beam',
        x: Number(bm.originX.toFixed(1)),
        y: Number(bm.originY.toFixed(1)),
        radius: bm.halfWidth,
        halfWidth: bm.halfWidth,
        angle: Number(bm.angle.toFixed(4)),
        length: bm.length,
        active: elapsed >= BEAM_WARMUP_TICKS,
        ticksLeft: bm.lifeTicks,
      });
    }
  }
  for (let i = 0; i < s.freezeStorm.crystals.length; i++) {
    const cr = s.freezeStorm.crystals[i];
    hazards.push({
      kind: 'frost_crystal',
      x: Number(cr.x.toFixed(1)),
      y: Number(cr.y.toFixed(1)),
      radius: 12,
      active: true,
    });
  }
  const map = s.map;
  const ts = map.tileSize;
  for (let ty = 1; ty < map.height - 1; ty++) {
    for (let tx = 1; tx < map.width - 1; tx++) {
      const tile = map.tiles[ty * map.width + tx] as TileKind;
      if (tile === TileKind.CoverCrate && isExplosiveBarrelTile(map, tx, ty)) {
        hazards.push({
          kind: 'explosive_barrel',
          x: tileToWorldCenter(tx, ts),
          y: tileToWorldCenter(ty, ts),
          radius: 10,
          active: true,
        });
      } else if (tile === TileKind.Lava) {
        const wx = tileToWorldCenter(tx, ts);
        const wy = tileToWorldCenter(ty, ts);
        if (Math.hypot(wx - p.x, wy - p.y) <= LAVA_SCAN_RADIUS_PX) {
          hazards.push({
            kind: 'lava',
            x: wx,
            y: wy,
            radius: ts * 0.5,
            active: true,
          });
        }
      }
    }
  }

  const pickups: QaLivePickup[] = [];
  for (let i = 0; i < s.pickups.length; i++) {
    const pk = s.pickups[i];
    const pks = project(pk.x, pk.y);
    pickups.push({
      id: pk.id,
      kind: pk.kind,
      x: Number(pk.x.toFixed(2)),
      y: Number(pk.y.toFixed(2)),
      screenX: pks.x,
      screenY: pks.y,
      weaponId: pk.weaponUniqueId ?? null,
      modId: pk.modId ?? null,
      opened: Boolean(pk.opened),
      value: pk.value,
    });
  }

  const exitScreen = project(map.exitX, map.exitY);
  const exitHatch = {
    active: map.exitUnlocked,
    x: Number(map.exitX.toFixed(2)),
    y: Number(map.exitY.toFixed(2)),
    screenX: exitScreen.x,
    screenY: exitScreen.y,
    kind: map.exitKind ?? ('exit' as const),
    hubReturnX: typeof map.hubReturnX === 'number' ? Number(map.hubReturnX.toFixed(2)) : null,
    hubReturnY: typeof map.hubReturnY === 'number' ? Number(map.hubReturnY.toFixed(2)) : null,
  };

  const hubInteractables: QaLiveHubInteractable[] = s.hubInteractables.map((hi) => {
    const hs = project(hi.x, hi.y);
    return {
      id: hi.id,
      label: hi.label,
      x: hi.x,
      y: hi.y,
      screenX: hs.x,
      screenY: hs.y,
      radius: hi.radius,
    };
  });

  const objectives: QaLiveObjective[] = [];
  if (s.screenMode === 'combat') {
    if (map.exitUnlocked) {
      objectives.push({
        kind: 'exit_hatch',
        label: map.exitKind === 'end_run' ? 'END RUN' : 'EXIT HATCH',
        x: exitHatch.x,
        y: exitHatch.y,
        screenX: exitHatch.screenX,
        screenY: exitHatch.screenY,
        active: true,
      });
    }
    const boss = enemies.find((e) => e.boss);
    if (boss) {
      objectives.push({
        kind: 'boss',
        label: boss.bossId ?? boss.kind,
        x: boss.x,
        y: boss.y,
        screenX: boss.screenX,
        screenY: boss.screenY,
        active: true,
      });
    }
    if (typeof map.hubReturnX === 'number' && typeof map.hubReturnY === 'number') {
      const rs = project(map.hubReturnX, map.hubReturnY);
      objectives.push({
        kind: 'hub_return',
        label: 'RETURN TO HUB',
        x: Number(map.hubReturnX.toFixed(2)),
        y: Number(map.hubReturnY.toFixed(2)),
        screenX: rs.x,
        screenY: rs.y,
        active: true,
      });
    }
  } else if (s.screenMode === 'hub') {
    const bifrost = hubInteractables.find((h) => h.id === 'bifrost');
    if (bifrost) {
      objectives.push({
        kind: 'bifrost',
        label: bifrost.label,
        x: bifrost.x,
        y: bifrost.y,
        screenX: bifrost.screenX,
        screenY: bifrost.screenY,
        active: true,
      });
    }
  }

  return {
    mode: s.screenMode,
    screen: s.screenMode,
    hubPanel: s.hubPanel,
    paused: s.paused,
    systemOverlay: ctx.getSystemOverlay(),
    playtestDrawerOpen: ctx.isPlaytestDrawerOpen(),
    transitionActive: ctx.isTransitionActive(),
    blockingGameplay: ctx.isBlockingGameplay(s),
    godMode: s.godMode,
    act: s.act,
    loopCount: s.loopCount,
    nodeId: s.currentNodeId,
    biome: map.biomeId,
    tick: s.tick,
    renderFps: fps,
    stateHash: hashSimState(s),
    camera: {
      x: Number(s.camera.x.toFixed(2)),
      y: Number(s.camera.y.toFixed(2)),
      zoom: Number(s.camera.zoom.toFixed(3)),
    },
    player: {
      x: Number(p.x.toFixed(2)),
      y: Number(p.y.toFixed(2)),
      screenX: playerScreen.x,
      screenY: playerScreen.y,
      vx: Number(p.vx.toFixed(3)),
      vy: Number(p.vy.toFixed(3)),
      radius: p.radius,
      hp: Number(p.hp.toFixed(2)),
      maxHp: p.maxHp,
      shield: Number(p.shield.toFixed(2)),
      maxShield: p.maxShield,
      aimAngle: Number(p.aimAngle.toFixed(4)),
      aim: Number(p.aimAngle.toFixed(4)),
      gold: p.gold,
      xp: p.xp,
      xpToNext: p.xpToNext,
      level: p.level,
      skillPoints: p.skillPoints,
      ammo: [...p.ammo] as [number, number, number, number, number, number],
      maxAmmo: [...p.maxAmmo] as [number, number, number, number, number, number],
      activeSlot: p.activeSlot,
      activeWeaponId: activeWeapon ? activeWeapon.uniqueId : 0,
      activeWeaponAmmoType: activeWeapon ? activeWeapon.ammoType : 0,
      activeWeaponIsMelee: activeWeapon ? activeWeapon.isMelee : false,
      weapons,
      backpackMods: [...p.backpackMods],
      abilityCooldown: p.abilityCooldown,
      abilityCharges: p.abilityCharges,
      powerCharge: p.powerCharge,
      powerChargeRequired: p.powerChargeRequired,
      invulnTicks: p.iframes,
      kills: p.kills,
      damageDealt: Number(p.damageDealt.toFixed(2)),
      shotsFired: p.shotsFired,
      shotsHit: p.shotsHit,
      outcastId: p.outcastId,
    },
    enemies,
    projectiles,
    hazards,
    pickups,
    exitHatch,
    objectives,
    hubInteractables,
    map: {
      width: map.width,
      height: map.height,
      tileSize: map.tileSize,
      spawnX: map.spawnX,
      spawnY: map.spawnY,
      exitX: map.exitX,
      exitY: map.exitY,
      tiles: Array.from(map.tiles),
    },
    unlockedNodes: [...s.unlockedNodeIds],
    clearedNodes: [...s.clearedNodeIds],
    shopOffers: s.shopOffers.map((o) => ({
      id: o.id,
      kind: o.kind,
      stall: o.stall ?? null,
      name: o.name,
      price: o.price,
      purchased: o.purchased,
    })),
    interactiveButtons: collectInteractiveButtons(ctx.getUiRoot()),
  };
}

export function createQaTelemetryMirror(ctx: QaTelemetryRuntimeContext): QaTelemetryMirror {
  return Object.freeze({
    getSnapshot: () => buildQaTelemetrySnapshot(ctx.getState(), ctx.getRenderFps()),
    getState: () => buildQaLiveState(ctx),
  });
}
