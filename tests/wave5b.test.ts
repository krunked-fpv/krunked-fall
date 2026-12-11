// ============================================================================
// KRUNKEDFALL — Wave 5B Zero-Layout-Shift Locked Menu Geometry Regression Suite
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(__dirname, '..');
const mainCss = fs.readFileSync(path.join(ROOT, 'src/styles/main.css'), 'utf8');
const overlaysTs = fs.readFileSync(path.join(ROOT, 'src/ui/overlays.ts'), 'utf8');
const hubUiTs = fs.readFileSync(path.join(ROOT, 'src/ui/hubUi.ts'), 'utf8');
const combatHudTs = fs.readFileSync(path.join(ROOT, 'src/ui/combatHud.ts'), 'utf8');

const WAVE5B_MARKER = 'WAVE 5B — ZERO-LAYOUT-SHIFT LOCKED MENU GEOMETRY';
const wave5bIdx = mainCss.indexOf(WAVE5B_MARKER);
const wave5bCss = wave5bIdx >= 0 ? mainCss.slice(wave5bIdx) : '';

function extractRuleBody(css: string, exactOrPartialSelector: string): string {
  const target = exactOrPartialSelector.replace(/\{$/, '').trim().replace(/\s+/g, ' ');
  const exactOnly = exactOrPartialSelector.trim().endsWith('{');
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '').replace(/@media[^{]*\{([\s\S]*?\}\s*)\}/g, '');
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let matched = '';
  let m: RegExpExecArray | null;
  while ((m = re.exec(stripped)) !== null) {
    const selectors = m[1]
      .split(',')
      .map((s) => s.trim().replace(/\s+/g, ' '))
      .filter(Boolean);
    const hit = exactOnly
      ? selectors.some((s) => s === target)
      : selectors.some((s) => s.includes(target));
    if (hit) {
      matched += `\n${m[2]}`;
    }
  }
  return matched;
}

describe('Wave 5B — Locked Outer Frame CSS Architecture', () => {
  it('defines a dedicated Wave 5B section with zero height: auto overrides', () => {
    expect(wave5bIdx).toBeGreaterThan(0);
    expect(wave5bCss).not.toMatch(/height\s*:\s*auto\b/);
  });

  it('locks all 9 primary modal shells (7 Hub stations, Workbench, Bazaar) to one exact frame', () => {
    const rule = extractRuleBody(wave5bCss, '.kf-modal.kf-modal-workbench');
    expect(rule).toContain('box-sizing: border-box');
    expect(rule).toContain('width: min(1140px, 94vw)');
    expect(rule).toContain('height: min(640px, 88vh)');
    expect(rule).toContain('max-width: min(1140px, 94vw)');
    expect(rule).toContain('max-height: min(640px, 88vh)');
    expect(rule).toContain('overflow: hidden');
    expect(rule).toContain('flex-direction: column');
    expect(wave5bCss).toContain('.kf-modal.kf-modal-skill');
    expect(wave5bCss).toContain('.kf-modal.kf-modal-shop');
    expect(wave5bCss).toContain('.kf-modal[data-testid="workbench-modal"]');
  });

  it('locks vertical flex header, hub switcher, and stable-gutter scrollable body', () => {
    const header = extractRuleBody(wave5bCss, '.kf-modal > .kf-modal-header');
    expect(header).toContain('height: 54px');
    expect(header).toContain('flex: 0 0 54px');

    const switcher = extractRuleBody(wave5bCss, '.kf-hub-switcher {');
    expect(switcher).toContain('height: 40px');
    expect(switcher).toContain('flex: 0 0 40px');

    const body = extractRuleBody(wave5bCss, '.kf-modal > .kf-modal-body');
    expect(body).toContain('flex: 1 1 auto');
    expect(body).toContain('min-height: 0');
    expect(body).toContain('overflow-y: auto');
    expect(body).toContain('scrollbar-gutter: stable');
  });

  it('locks secondary modals (Options/Keybinds shared frame, Pause, Campfire, CRT Run Summary)', () => {
    const optKb = extractRuleBody(wave5bCss, '.kf-modal.kf-modal-keybinds');
    expect(optKb).toContain('width: min(980px, 92vw)');
    expect(optKb).toContain('height: min(580px, 86vh)');

    const pause = extractRuleBody(wave5bCss, '.kf-modal.kf-modal-sm');
    expect(pause).toContain('width: min(460px, 92vw)');
    expect(pause).toContain('height: min(430px, 84vh)');

    const campfire = extractRuleBody(wave5bCss, '.kf-modal.kf-modal-md');
    expect(campfire).toContain('width: min(820px, 92vw)');
    expect(campfire).toContain('height: min(430px, 84vh)');

    const crt = extractRuleBody(wave5bCss, '.kf-crt-summary-shell {');
    expect(crt).toContain('width: min(980px, 92vw)');
    expect(crt).toContain('height: min(560px, 84vh)');
    expect(crt).toContain('overflow: hidden');

    const tally = extractRuleBody(wave5bCss, '.kf-crt-summary-shell .kf-crt-tally-box');
    expect(tally).toContain('height: 140px');
  });

  it('removes mismatched inline modal widths on Options and Keybinds overlays', () => {
    expect(overlaysTs).not.toContain("modal.style.width = 'min(980px, 95vw)'");
    expect(overlaysTs).not.toContain("modal.style.width = 'min(940px, 95vw)'");
  });
});

describe('Wave 5B — Locked Internal Slots & Anti-Jitter Invariants', () => {
  it('locks Midgard Bazaar 86px 3-column inspector, single-row metadata, 210px CTA, 66px dialogue, and 3-row stalls', () => {
    const insp = extractRuleBody(wave5bCss, '.kf-shop-inspector {');
    expect(insp).toContain('height: 86px');
    expect(insp).toContain('min-height: 86px');
    expect(insp).toContain('max-height: 86px');
    expect(insp).toContain('overflow: hidden');
    expect(insp).toContain('display: grid');
    expect(insp).toContain('210px');

    const metaRow = extractRuleBody(wave5bCss, '.kf-shop-insp-meta-row {');
    expect(metaRow).toContain('flex-wrap: nowrap');
    expect(metaRow).toContain('white-space: nowrap');
    expect(metaRow).toContain('overflow: hidden');

    const cta = extractRuleBody(wave5bCss, '.kf-shop-insp-cta');
    expect(cta).toContain('width: 210px');
    expect(cta).toContain('text-align: center');
    expect(cta).toContain('font-variant-numeric: tabular-nums');

    const dialogue = extractRuleBody(wave5bCss, '.kf-shop-dialogue {');
    expect(dialogue).toContain('height: 66px');
    expect(dialogue).toContain('min-height: 66px');
    expect(dialogue).toContain('max-height: 66px');
    expect(dialogue).toContain('overflow: hidden');

    const wepGrid = extractRuleBody(wave5bCss, '.kf-shop-weapons-grid {');
    expect(wepGrid).toContain('grid-template-rows: repeat(3, 1fr)');

    const stack = extractRuleBody(wave5bCss, '.kf-shop-stack {');
    expect(stack).toContain('grid-template-rows: repeat(3, 1fr)');

    // Markup keeps REFLECTS SHOTS inline inside the dedicated single metadata row
    expect(overlaysTs).toMatch(
      /class="kf-shop-insp-meta-row"[^>]*>[\s\S]*?getWeaponAmmoLabel\(wDef\)[\s\S]*?REFLECTS SHOTS[\s\S]*?<\/div>/,
    );
    expect(overlaysTs).toContain('data-testid="shop-inspector-cta"');
    expect(overlaysTs).toContain('>EQUIPPED<');
    expect(overlaysTs).toContain("offer.kind === 'weapon' ? 'SOLD' : 'OWNED'");
  });

  it('locks Weapon Workbench 92px showcase, uniform 2x2 92px mod sockets, fixed tabular telemetry, and stable backpack gutter', () => {
    const showcase = extractRuleBody(wave5bCss, '.kf-modal[data-testid="workbench-modal"] .kf-wb-showcase');
    expect(showcase).toContain('height: 92px');
    expect(showcase).toContain('min-height: 92px');
    expect(showcase).toContain('max-height: 92px');

    const sockets = extractRuleBody(wave5bCss, '.kf-mod-sockets {');
    expect(sockets).toContain('grid-template-columns: repeat(2, minmax(0, 1fr))');
    expect(sockets).toContain('grid-template-rows: repeat(2, 92px)');

    const socketCell = extractRuleBody(wave5bCss, '.kf-mod-sockets > .kf-mod-socket-btn.attached');
    expect(socketCell).toContain('height: 92px');
    expect(socketCell).toContain('min-height: 92px');
    expect(socketCell).toContain('max-height: 92px');

    const statTable = extractRuleBody(wave5bCss, '.kf-wb-telemetry-card .kf-stat-table {');
    expect(statTable).toContain('table-layout: fixed');
    expect(statTable).toContain('font-variant-numeric: tabular-nums');

    const bpList = extractRuleBody(wave5bCss, '.kf-wb-backpack-list {');
    expect(bpList).toContain('overflow-y: auto');
    expect(bpList).toContain('scrollbar-gutter: stable');

    expect(overlaysTs).toContain('kf-modal-workbench');
    expect(overlaysTs).toContain("socketsGrid.dataset.testid = 'workbench-sockets-grid'");
    expect(overlaysTs).toContain('dataset.socketIndex = String(i)');
  });

  it('locks Hub station internals (Jotunn-Matic, Yggdrasil, Arsenal, Bestiary, Modifiers, Trials)', () => {
    const detail = extractRuleBody(wave5bCss, '.kf-outcast-detail {');
    expect(detail).toContain('height: 204px');
    expect(detail).toContain('overflow: hidden');

    const outcastGrid = extractRuleBody(wave5bCss, '.kf-outcast-grid {');
    expect(outcastGrid).toContain('grid-template-rows: repeat(2, 56px)');

    const skinGrid = extractRuleBody(wave5bCss, '.kf-skin-grid {');
    expect(skinGrid).toContain('grid-template-rows: repeat(2, 64px)');

    const skillInspector = extractRuleBody(wave5bCss, '.kf-skill-inspector {');
    expect(skillInspector).toContain('height: 100%');
    expect(skillInspector).toContain('scrollbar-gutter: stable');
    expect(skillInspector).toContain('font-variant-numeric: tabular-nums');

    const spotlight = extractRuleBody(wave5bCss, '.kf-dex-spotlight {');
    expect(spotlight).toContain('height: 92px');
    expect(spotlight).toContain('overflow: hidden');

    const dexCard = extractRuleBody(wave5bCss, '.kf-dex-card {');
    expect(dexCard).toContain('height: 66px');
    expect(dexCard).toContain('font-variant-numeric: tabular-nums');

    const bossCard = extractRuleBody(wave5bCss, '.kf-boss-trophy-card {');
    expect(bossCard).toContain('height: 74px');
    expect(bossCard).toContain('font-variant-numeric: tabular-nums');

    const threatBar = extractRuleBody(wave5bCss, '.kf-threat-bar {');
    expect(threatBar).toContain('height: 60px');
    expect(threatBar).toContain('grid-template-columns: repeat(5, minmax(0, 1fr))');

    expect(hubUiTs).toContain('kf-outcast-title-row');
    expect(hubUiTs).toContain('kf-skin-header');
    expect(hubUiTs).toContain("spotlightEl.dataset.testid = 'weapondex-spotlight'");
    expect(hubUiTs).toContain('kf-dex-spotlight-title-row');
  });

  it('locks Overworld destination banner to 860x54px with a 220px CTA button and single-line hostiles', () => {
    const banner = extractRuleBody(wave5bCss, '.kf-ow-banner {');
    expect(banner).toContain('width: min(860px, 92vw)');
    expect(banner).toContain('height: 54px');
    expect(banner).toContain('overflow: hidden');

    const deployBtn = extractRuleBody(wave5bCss, '.kf-ow-deploy-btn {');
    expect(deployBtn).toContain('width: 220px');

    const hostiles = extractRuleBody(wave5bCss, '.kf-ow-banner-hostiles {');
    expect(hostiles).toContain('flex-wrap: nowrap');
    expect(hostiles).toContain('white-space: nowrap');
    expect(hostiles).toContain('overflow: hidden');
  });

  it('keeps Combat ground comparison card locked to 416px width with tabular-nums deltas', () => {
    const card = extractRuleBody(wave5bCss, '.kf-ground-card {');
    expect(card).toContain('width: 416px');
    expect(card).toContain('font-variant-numeric: tabular-nums');

    const deltas = extractRuleBody(wave5bCss, '.kf-delta-flat');
    expect(deltas).toContain('font-variant-numeric: tabular-nums');

    expect(combatHudTs).not.toContain('this.groundCardEl.offsetWidth || 296');
    expect(combatHudTs).toContain('this.groundCardEl.offsetWidth || 416');
  });
});
