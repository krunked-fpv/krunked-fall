// ============================================================================
// KRUNKEDFALL — Always-On Zero-Clutter F9 Playtest Console (NT-Hardened)
// ============================================================================
// Fully unmounts its DOM subtree from #ui-root when closed (0 residual nodes),
// blurs any active descendant before detaching, and notifies the host so held
// latches, KBM aim coordinates, gamepad axis baselines, and canvas focus are
// restored synchronously on close. Reuses window.__KRUNKED_DEBUG__.

import type {
  BossId,
  DebugBridge,
  OutcastId,
  RuntimeMetrics,
  SkinId,
} from '../contracts/index.js';
import {
  BOSSES,
  MODS,
  OUTCASTS,
  OVERWORLD_NODES,
  SKINS,
  WEAPONS,
} from '../data/index.js';
import { svgIcon } from './icons.js';

export interface PlaytestAssistFlags {
  infiniteAmmo: boolean;
  zeroCooldowns: boolean;
}

export interface PlaytestDrawerCallbacks {
  getBridge(): DebugBridge;
  onClose(): void;
  onClosed?(): void;
  onPlayUiClick(): void;
  getAssistFlags?(): PlaytestAssistFlags;
  onToggleInfiniteAmmo?(): boolean;
  onToggleZeroCooldowns?(): boolean;
}

export class PlaytestDrawer {
  private readonly parent: HTMLElement;
  private readonly cb: PlaytestDrawerCallbacks;
  private root: HTMLElement | null = null;
  private open = false;

  private summaryLine: HTMLElement | null = null;
  private metricFps: HTMLElement | null = null;
  private metricPack: HTMLElement | null = null;
  private metricZone: HTMLElement | null = null;
  private metricHp: HTMLElement | null = null;
  private metricGold: HTMLElement | null = null;
  private metricSeed: HTMLElement | null = null;
  private metricHash: HTMLElement | null = null;
  private godBtn: HTMLButtonElement | null = null;
  private infAmmoBtn: HTMLButtonElement | null = null;
  private zeroCdBtn: HTMLButtonElement | null = null;
  private packToggleBtn: HTMLButtonElement | null = null;
  private lastMetricsUpdateMs = 0;

  constructor(parent: HTMLElement, callbacks: PlaytestDrawerCallbacks) {
    this.parent = parent;
    this.cb = callbacks;
  }

  public isOpen(): boolean {
    return this.open;
  }

  public setOpen(nextOpen: boolean): void {
    if (nextOpen === this.open && (nextOpen ? this.root !== null : this.root === null)) {
      return;
    }

    if (nextOpen) {
      this.open = true;
      this.mount();
      this.lastMetricsUpdateMs = 0;
      const bridge = this.cb.getBridge();
      this.updateMetrics(bridge.getMetrics(), bridge.getState().godMode, Infinity);
      return;
    }

    const wasOpen = this.open;
    this.open = false;
    this.unmount();
    if (wasOpen) {
      this.cb.onClosed?.();
    }
  }

  public toggle(): void {
    this.setOpen(!this.open);
  }

  private mount(): void {
    if (this.root) return;
    const root = document.createElement('aside');
    root.className = 'kf-playtest-drawer kf-interactive';
    root.style.display = 'flex';
    root.dataset.uiInteractive = 'true';
    root.dataset.testid = 'playtest-drawer';
    this.root = root;
    this.buildControls(root);
    this.parent.appendChild(root);
  }

  private blurFocusedDescendant(root: HTMLElement): void {
    if (typeof document === 'undefined') return;
    const active = document.activeElement as HTMLElement | null;
    if (
      active &&
      typeof root.contains === 'function' &&
      root.contains(active) &&
      typeof active.blur === 'function'
    ) {
      active.blur();
    }
  }

  private unmount(): void {
    const root = this.root;
    if (root) {
      this.blurFocusedDescendant(root);
      root.innerHTML = '';
      if (typeof root.remove === 'function') {
        root.remove();
      } else if (root.parentNode && typeof root.parentNode.removeChild === 'function') {
        root.parentNode.removeChild(root);
      }
      this.root = null;
    }
    this.summaryLine = null;
    this.metricFps = null;
    this.metricPack = null;
    this.metricZone = null;
    this.metricHp = null;
    this.metricGold = null;
    this.metricSeed = null;
    this.metricHash = null;
    this.godBtn = null;
    this.infAmmoBtn = null;
    this.zeroCdBtn = null;
    this.packToggleBtn = null;
  }

  public updateMetrics(metrics: RuntimeMetrics, godMode: boolean, nowMs: number): void {
    if (!this.open || !this.root) return;
    if (Number.isFinite(nowMs) && nowMs - this.lastMetricsUpdateMs < 80) return;
    this.lastMetricsUpdateMs = Number.isFinite(nowMs) ? nowMs : 0;

    const state = this.cb.getBridge().getState();
    const p = state.player;
    const flags = this.cb.getAssistFlags?.() ?? {
      infiniteAmmo: false,
      zeroCooldowns: false,
    };

    const fpsText = `${metrics.fps.toFixed(0)}/${metrics.targetFps} · ${metrics.simHz}Hz`;
    const packText = `${metrics.packMode.toUpperCase()}${metrics.customPackAvailable ? ' ✓' : ''}`;
    const zoneText = `A${state.act} · ${state.currentNodeId} · ${state.map.biomeId}`;
    const vitalsText = `HP ${Math.ceil(p.hp)}/${p.maxHp} · ${p.gold}G`;
    const seedText = `${state.seed}`;

    if (this.summaryLine) {
      this.summaryLine.textContent = `${fpsText} | ${packText} | ${zoneText} | ${vitalsText} | S:${seedText} | ${metrics.stateHash}`;
    }
    if (this.metricFps) this.metricFps.textContent = fpsText;
    if (this.metricPack) this.metricPack.textContent = packText;
    if (this.metricZone) {
      this.metricZone.textContent = `A${state.act} · ${state.map.biomeId}`;
      this.metricZone.title = zoneText;
    }
    if (this.metricHp) {
      this.metricHp.textContent = `${Math.ceil(p.hp)}/${p.maxHp}`;
      this.metricHp.title = `HP ${Math.ceil(p.hp)}/${p.maxHp} · t${metrics.tick}`;
    }
    if (this.metricGold) {
      this.metricGold.textContent = `${p.gold}G`;
      this.metricGold.title = `GOLD ${p.gold}G`;
    }
    if (this.metricSeed) this.metricSeed.textContent = seedText;
    if (this.metricHash) this.metricHash.textContent = metrics.stateHash;

    if (this.godBtn) {
      this.godBtn.textContent = godMode ? 'GOD: ON' : 'GOD: OFF';
      this.godBtn.className = godMode
        ? 'kf-btn kf-btn-sm kf-btn-emerald'
        : 'kf-btn kf-btn-sm';
    }
    if (this.infAmmoBtn) {
      this.infAmmoBtn.textContent = flags.infiniteAmmo ? 'INF AMMO: ON' : 'INF AMMO: OFF';
      this.infAmmoBtn.className = flags.infiniteAmmo
        ? 'kf-btn kf-btn-sm kf-btn-emerald'
        : 'kf-btn kf-btn-sm';
    }
    if (this.zeroCdBtn) {
      this.zeroCdBtn.textContent = flags.zeroCooldowns ? 'ZERO CD: ON' : 'ZERO CD: OFF';
      this.zeroCdBtn.className = flags.zeroCooldowns
        ? 'kf-btn kf-btn-sm kf-btn-emerald'
        : 'kf-btn kf-btn-sm';
    }
    if (this.packToggleBtn) {
      this.packToggleBtn.textContent =
        metrics.packMode === 'custom' ? 'PACK: CUSTOM → BUILT-IN' : 'PACK: BUILT-IN → CUSTOM';
      this.packToggleBtn.disabled =
        metrics.packMode === 'builtin' && !metrics.customPackAvailable;
    }
  }

  private refreshNow(): void {
    this.lastMetricsUpdateMs = 0;
    const bridge = this.cb.getBridge();
    this.updateMetrics(bridge.getMetrics(), bridge.getState().godMode, Infinity);
  }

  private buildControls(root: HTMLElement): void {
    root.innerHTML = '';

    // Header
    const header = document.createElement('div');
    header.className = 'kf-drawer-header';
    header.innerHTML = `
      <div style="display:flex;align-items:center;gap:8px;">
        <span class="kf-kbd kf-kbd-gold">F9</span>
        <strong style="font-family:var(--kf-font-display);font-size:13.5px;color:var(--kf-amber);letter-spacing:0.12em;">PLAYTEST CONSOLE</strong>
      </div>
    `;
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'kf-btn kf-btn-sm kf-btn-danger';
    closeBtn.style.padding = '4px 8px';
    closeBtn.dataset.testid = 'drawer-close-btn';
    closeBtn.title = 'Close Playtest Console (F9 / Esc)';
    closeBtn.innerHTML = svgIcon('close', 13);
    closeBtn.addEventListener('click', () => {
      this.cb.onPlayUiClick();
      this.cb.onClose();
    });
    header.appendChild(closeBtn);

    const body = document.createElement('div');
    body.className = 'kf-drawer-body kf-scroll';

    // 1. Compact Single-Line Telemetry Strip + Key Readouts
    const secMetrics = this.makeSection('TELEMETRY (SIM PAUSED)');
    const summary = document.createElement('div');
    summary.dataset.testid = 'drawer-telemetry-line';
    summary.style.fontFamily = 'var(--kf-font)';
    summary.style.fontSize = '10px';
    summary.style.color = 'var(--kf-cyan)';
    summary.style.whiteSpace = 'nowrap';
    summary.style.overflow = 'hidden';
    summary.style.textOverflow = 'ellipsis';
    summary.style.padding = '3px 6px';
    summary.style.background = 'rgba(5, 10, 18, 0.72)';
    summary.style.border = '1px solid rgba(56, 224, 255, 0.22)';
    summary.style.borderRadius = '2px';
    this.summaryLine = summary;

    const grid = document.createElement('div');
    grid.className = 'kf-metrics-grid';
    this.metricFps = this.addMetricKv(grid, 'FPS/SIM');
    this.metricPack = this.addMetricKv(grid, 'PACK');
    this.metricZone = this.addMetricKv(grid, 'ZONE', true);
    this.metricHp = this.addMetricKv(grid, 'HP');
    this.metricHp.dataset.testid = 'drawer-metric-hp';
    this.metricGold = this.addMetricKv(grid, 'GOLD');
    this.metricGold.dataset.testid = 'drawer-metric-gold';
    this.metricSeed = this.addMetricKv(grid, 'SEED');
    this.metricHash = this.addMetricKv(grid, 'FNV-1A');
    this.metricHash.style.color = 'var(--kf-cyan)';

    secMetrics.append(summary, grid);

    // 2. Combat Assists & Room Control
    const secAssists = this.makeSection('ASSISTS, ROOM & FREEZE STORM');
    const cheatRow = document.createElement('div');
    cheatRow.className = 'kf-drawer-row';
    this.godBtn = this.makeBtn('GOD: OFF', 'kf-btn kf-btn-sm', () => {
      this.cb.onPlayUiClick();
      const b = this.cb.getBridge();
      b.setGodMode(!b.getState().godMode);
      this.refreshNow();
    });
    this.godBtn.dataset.testid = 'drawer-god-mode';

    this.infAmmoBtn = this.makeBtn('INF AMMO: OFF', 'kf-btn kf-btn-sm', () => {
      this.cb.onPlayUiClick();
      this.cb.onToggleInfiniteAmmo?.();
      this.refreshNow();
    });
    this.infAmmoBtn.dataset.testid = 'drawer-inf-ammo';

    this.zeroCdBtn = this.makeBtn('ZERO CD: OFF', 'kf-btn kf-btn-sm', () => {
      this.cb.onPlayUiClick();
      this.cb.onToggleZeroCooldowns?.();
      this.refreshNow();
    });
    this.zeroCdBtn.dataset.testid = 'drawer-zero-cd';

    const powerBtn = this.makeBtn('INSTANT POWER', 'kf-btn kf-btn-sm kf-btn-gold', () => {
      this.cb.onPlayUiClick();
      const s = this.cb.getBridge().getState();
      s.player.powerCharge = s.player.powerChargeRequired;
      this.refreshNow();
    });
    powerBtn.dataset.testid = 'drawer-instant-power';
    cheatRow.append(this.godBtn, this.infAmmoBtn, this.zeroCdBtn, powerBtn);

    const roomRow = document.createElement('div');
    roomRow.className = 'kf-drawer-row';
    const clearRoomBtn = this.makeBtn('CLEAR ROOM / EXIT', 'kf-btn kf-btn-sm kf-btn-emerald', () => {
      this.cb.onPlayUiClick();
      const s = this.cb.getBridge().getState();
      s.enemies.length = 0;
      s.projectiles = s.projectiles.filter((pr) => pr.owner === 'player');
      s.activeBossId = null;
      s.map.exitUnlocked = true;
      if (!s.clearedNodeIds.includes(s.currentNodeId)) {
        s.clearedNodeIds.push(s.currentNodeId);
      }
      this.refreshNow();
    });
    clearRoomBtn.dataset.testid = 'drawer-clear-room';

    const stormBtn = this.makeBtn('FREEZE STORM', 'kf-btn kf-btn-sm kf-btn-primary', () => {
      this.cb.onPlayUiClick();
      this.cb.getBridge().triggerFreezeStorm(0.85);
      this.refreshNow();
    });
    stormBtn.dataset.testid = 'drawer-storm-trigger';

    const clearStormBtn = this.makeBtn('CLEAR STORM', 'kf-btn kf-btn-sm', () => {
      this.cb.onPlayUiClick();
      this.cb.getBridge().triggerFreezeStorm(0);
      this.refreshNow();
    });
    clearStormBtn.dataset.testid = 'drawer-storm-clear';
    roomRow.append(clearRoomBtn, stormBtn, clearStormBtn);
    secAssists.append(cheatRow, roomRow);

    // 3. Warps (Hub, Overworld, Act 1-3 Nodes)
    const secWarp = this.makeSection('WARPS (HUB / OVERWORLD / ACT 1–3)');
    const quickWarpRow = document.createElement('div');
    quickWarpRow.className = 'kf-drawer-row';
    const hubBtn = this.makeBtn('HUB', 'kf-btn kf-btn-sm kf-btn-emerald', () => {
      this.cb.onPlayUiClick();
      this.cb.getBridge().setScreenMode('hub');
      this.refreshNow();
    });
    hubBtn.dataset.testid = 'drawer-warp-hub';
    const owBtn = this.makeBtn('OVERWORLD', 'kf-btn kf-btn-sm kf-btn-primary', () => {
      this.cb.onPlayUiClick();
      this.cb.getBridge().setScreenMode('overworld');
      this.refreshNow();
    });
    owBtn.dataset.testid = 'drawer-warp-overworld';
    quickWarpRow.append(hubBtn, owBtn);

    const warpRow = document.createElement('div');
    warpRow.className = 'kf-drawer-row';
    const nodeSel = document.createElement('select');
    nodeSel.className = 'kf-select';
    nodeSel.dataset.testid = 'drawer-node-select';
    for (const n of OVERWORLD_NODES) {
      const opt = document.createElement('option');
      opt.value = n.id;
      opt.textContent = `A${n.act} · ${n.displayName} (${n.nodeType})`;
      nodeSel.appendChild(opt);
    }
    nodeSel.value = 'act1_canyon';
    const warpBtn = this.makeBtn('WARP', 'kf-btn kf-btn-sm kf-btn-primary', () => {
      this.cb.onPlayUiClick();
      this.cb.getBridge().warpToNode(nodeSel.value);
      this.refreshNow();
    });
    warpBtn.dataset.testid = 'drawer-warp-btn';
    warpRow.append(nodeSel, warpBtn);
    secWarp.append(quickWarpRow, warpRow);

    // 4. Direct Boss Spawner + Force Phase 2
    const secBoss = this.makeSection('BOSSES (ALL 6) + FORCE PHASE 2');
    const bossRow = document.createElement('div');
    bossRow.className = 'kf-drawer-row';
    for (const b of BOSSES) {
      const btn = this.makeBtn(b.id.replace('_', ' ').toUpperCase(), 'kf-btn kf-btn-sm kf-btn-danger', () => {
        this.cb.onPlayUiClick();
        this.cb.getBridge().spawnBoss(b.id as BossId);
        this.refreshNow();
      });
      btn.dataset.testid = `drawer-boss-${b.id}`;
      bossRow.appendChild(btn);
    }
    const p2Btn = this.makeBtn('⚡ FORCE PHASE 2', 'kf-btn kf-btn-sm kf-btn-gold', () => {
      this.cb.onPlayUiClick();
      this.cb.getBridge().triggerBossPhase2();
      this.refreshNow();
    });
    p2Btn.dataset.testid = 'drawer-boss-phase2';
    secBoss.append(bossRow, p2Btn);

    // 5. Outcast (8) & Skin (10) Switcher
    const secOutcast = this.makeSection(`OUTCAST (${OUTCASTS.length}) & SKIN (${SKINS.length})`);
    const curPlayer = this.cb.getBridge().getState().player;
    const ocRow = document.createElement('div');
    ocRow.className = 'kf-drawer-row';
    const ocSel = document.createElement('select');
    ocSel.className = 'kf-select';
    ocSel.dataset.testid = 'drawer-outcast-select';
    for (const o of OUTCASTS) {
      const opt = document.createElement('option');
      opt.value = o.id;
      opt.textContent = `${o.name} (${o.title})`;
      ocSel.appendChild(opt);
    }
    ocSel.value = curPlayer.outcastId;
    const ocBtn = this.makeBtn('SET', 'kf-btn kf-btn-sm kf-btn-primary', () => {
      this.cb.onPlayUiClick();
      this.cb.getBridge().setOutcast(ocSel.value as OutcastId);
      this.refreshNow();
    });
    ocRow.append(ocSel, ocBtn);

    const skRow = document.createElement('div');
    skRow.className = 'kf-drawer-row';
    const skSel = document.createElement('select');
    skSel.className = 'kf-select';
    skSel.dataset.testid = 'drawer-skin-select';
    for (const s of SKINS) {
      const opt = document.createElement('option');
      opt.value = s.id;
      opt.textContent = s.name;
      skSel.appendChild(opt);
    }
    skSel.value = curPlayer.skinId;
    const skBtn = this.makeBtn('SKIN', 'kf-btn kf-btn-sm kf-btn-gold', () => {
      this.cb.onPlayUiClick();
      this.cb.getBridge().setSkin(skSel.value as SkinId);
      this.refreshNow();
    });
    skRow.append(skSel, skBtn);
    secOutcast.append(ocRow, skRow);

    // 6. Searchable Weapon (221) & Mod (76) Granters
    const secGear = this.makeSection(`GRANT WEAPON (${WEAPONS.length}) & MOD (${MODS.length})`);
    const wepSearch = document.createElement('input');
    wepSearch.type = 'text';
    wepSearch.className = 'kf-input';
    wepSearch.dataset.testid = 'drawer-weapon-search';
    wepSearch.placeholder = 'Filter weapon by name or uniqueId...';

    const wepRow = document.createElement('div');
    wepRow.className = 'kf-drawer-row';
    const wepSel = document.createElement('select');
    wepSel.className = 'kf-select';
    wepSel.dataset.testid = 'drawer-weapon-select';
    const populateWeapons = (q: string): void => {
      const low = q.trim().toLowerCase();
      wepSel.innerHTML = '';
      for (const w of WEAPONS) {
        if (low && !w.name.toLowerCase().includes(low) && !String(w.uniqueId).includes(low)) {
          continue;
        }
        const opt = document.createElement('option');
        opt.value = String(w.uniqueId);
        opt.textContent = `#${w.uniqueId} T${w.weaponTier} ${w.name}`;
        wepSel.appendChild(opt);
      }
    };
    populateWeapons('');
    wepSearch.addEventListener('input', () => populateWeapons(wepSearch.value));

    const giveWep0 = this.makeBtn('SLOT 1', 'kf-btn kf-btn-sm kf-btn-emerald', () => {
      this.cb.onPlayUiClick();
      const uid = Number(wepSel.value);
      if (Number.isFinite(uid)) {
        this.cb.getBridge().grantWeapon(uid, 0);
        this.refreshNow();
      }
    });
    const giveWep1 = this.makeBtn('SLOT 2', 'kf-btn kf-btn-sm', () => {
      this.cb.onPlayUiClick();
      const uid = Number(wepSel.value);
      if (Number.isFinite(uid)) {
        this.cb.getBridge().grantWeapon(uid, 1);
        this.refreshNow();
      }
    });
    wepRow.append(wepSel, giveWep0, giveWep1);

    const modSearch = document.createElement('input');
    modSearch.type = 'text';
    modSearch.className = 'kf-input';
    modSearch.dataset.testid = 'drawer-mod-search';
    modSearch.placeholder = 'Filter mod by name, id, or category...';

    const modRow = document.createElement('div');
    modRow.className = 'kf-drawer-row';
    const modSel = document.createElement('select');
    modSel.className = 'kf-select';
    modSel.dataset.testid = 'drawer-mod-select';
    const populateMods = (q: string): void => {
      const low = q.trim().toLowerCase();
      modSel.innerHTML = '';
      for (const m of MODS) {
        if (
          low &&
          !m.name.toLowerCase().includes(low) &&
          !m.id.toLowerCase().includes(low) &&
          !m.category.toLowerCase().includes(low)
        ) {
          continue;
        }
        const opt = document.createElement('option');
        opt.value = m.id;
        opt.textContent = `T${m.tier} ${m.name}`;
        modSel.appendChild(opt);
      }
    };
    populateMods('');
    modSearch.addEventListener('input', () => populateMods(modSearch.value));

    const attachModBtn = this.makeBtn('ATTACH', 'kf-btn kf-btn-sm kf-btn-emerald', () => {
      this.cb.onPlayUiClick();
      if (modSel.value) {
        this.cb.getBridge().grantMod(modSel.value, true);
        this.refreshNow();
      }
    });
    const bagModBtn = this.makeBtn('+BAG', 'kf-btn kf-btn-sm', () => {
      this.cb.onPlayUiClick();
      if (modSel.value) {
        this.cb.getBridge().grantMod(modSel.value, false);
        this.refreshNow();
      }
    });
    modRow.append(modSel, attachModBtn, bagModBtn);
    secGear.append(wepSearch, wepRow, modSearch, modRow);

    // 7. Resources, Tick Stepping (+1 / +10 / +60) & System
    const secSim = this.makeSection('RESOURCES, STEP & SYSTEM');
    const resRow = document.createElement('div');
    resRow.className = 'kf-drawer-row';
    resRow.append(
      this.makeBtn('+500G', 'kf-btn kf-btn-sm kf-btn-gold', () => {
        this.cb.onPlayUiClick();
        this.cb.getBridge().grantResources({ gold: 500 });
        this.refreshNow();
      }),
      this.makeBtn('+AMMO', 'kf-btn kf-btn-sm', () => {
        this.cb.onPlayUiClick();
        this.cb.getBridge().grantResources({ ammo: 200 });
        this.refreshNow();
      }),
      this.makeBtn('+3 SP', 'kf-btn kf-btn-sm kf-btn-emerald', () => {
        this.cb.onPlayUiClick();
        this.cb.getBridge().grantResources({ skillPoints: 3 });
        this.refreshNow();
      }),
      this.makeBtn('FULL HP', 'kf-btn kf-btn-sm kf-btn-emerald', () => {
        this.cb.onPlayUiClick();
        this.cb.getBridge().grantResources({ hp: 9999 });
        this.refreshNow();
      }),
    );

    const stepRow = document.createElement('div');
    stepRow.className = 'kf-drawer-row';
    for (const count of [1, 10, 60] as const) {
      const btn = this.makeBtn(`STEP +${count}`, 'kf-btn kf-btn-sm kf-btn-gold', () => {
        this.cb.onPlayUiClick();
        this.cb.getBridge().stepTicks(count);
        this.refreshNow();
      });
      btn.dataset.testid = `drawer-step-${count}`;
      stepRow.appendChild(btn);
    }

    const sysRow = document.createElement('div');
    sysRow.className = 'kf-drawer-row';
    this.packToggleBtn = this.makeBtn('TOGGLE PACK', 'kf-btn kf-btn-sm kf-btn-gold', () => {
      this.cb.onPlayUiClick();
      const b = this.cb.getBridge();
      const cur = b.getMetrics().packMode;
      void b.setPackMode(cur === 'custom' ? 'builtin' : 'custom').then(() => {
        this.refreshNow();
      });
    });
    const resetSaveBtn = this.makeBtn('RESET SAVE', 'kf-btn kf-btn-sm kf-btn-danger', () => {
      this.cb.onPlayUiClick();
      this.cb.getBridge().resetSave();
      this.refreshNow();
    });
    sysRow.append(this.packToggleBtn, resetSaveBtn);

    const summaryRow = document.createElement('div');
    summaryRow.className = 'kf-drawer-row';
    const victoryPreviewBtn = this.makeBtn('VICTORY CRT', 'kf-btn kf-btn-sm kf-btn-emerald', () => {
      this.cb.onPlayUiClick();
      this.cb.getBridge().previewRunSummary?.('victory', true);
      this.setOpen(false);
    });
    victoryPreviewBtn.dataset.testid = 'drawer-preview-victory';
    const defeatPreviewBtn = this.makeBtn('DEFEAT CRT', 'kf-btn kf-btn-sm kf-btn-danger', () => {
      this.cb.onPlayUiClick();
      this.cb.getBridge().previewRunSummary?.('gameover', true);
      this.setOpen(false);
    });
    defeatPreviewBtn.dataset.testid = 'drawer-preview-defeat';
    summaryRow.append(victoryPreviewBtn, defeatPreviewBtn);

    secSim.append(resRow, stepRow, summaryRow, sysRow);

    body.append(secMetrics, secAssists, secWarp, secBoss, secOutcast, secGear, secSim);
    root.append(header, body);
  }

  private makeSection(title: string): HTMLElement {
    const sec = document.createElement('div');
    sec.className = 'kf-drawer-section';
    const hdr = document.createElement('div');
    hdr.className = 'kf-drawer-section-title';
    hdr.textContent = title;
    sec.appendChild(hdr);
    return sec;
  }

  private addMetricKv(parent: HTMLElement, label: string, fullWidth = false): HTMLElement {
    const kv = document.createElement('div');
    kv.className = fullWidth ? 'kf-metric-kv kf-metric-kv-wide' : 'kf-metric-kv';
    kv.style.gap = '6px';
    kv.style.minWidth = '0';
    const keySpan = document.createElement('span');
    keySpan.style.color = 'var(--kf-text-dim)';
    keySpan.style.flex = '0 0 auto';
    keySpan.textContent = label;
    const val = document.createElement('strong');
    val.style.minWidth = '0';
    val.style.overflow = 'hidden';
    val.style.textOverflow = 'ellipsis';
    val.style.whiteSpace = 'nowrap';
    val.style.textAlign = 'right';
    val.textContent = '-';
    kv.append(keySpan, val);
    parent.appendChild(kv);
    return val;
  }

  private makeBtn(text: string, className: string, onClick: () => void): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = className;
    btn.textContent = text;
    btn.addEventListener('click', onClick);
    return btn;
  }

  public dispose(): void {
    this.open = false;
    this.unmount();
  }
}
