import './test-env.ts';
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { db } from '../src/db/store.ts';
import { createApiServer } from '../src/server.ts';

describe('Dark & Orange Mode + Simplified UI & Vault Overhaul', () => {
  let server: Server;
  let baseUrl: string;

  beforeEach(async () => {
    await db.clear();
    server = createApiServer();
    await new Promise<void>((resolve) => {
      server.listen(0, () => {
        const addr = server.address();
        if (typeof addr === 'object' && addr !== null) {
          baseUrl = `http://localhost:${addr.port}`;
        }
        resolve();
      });
    });
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  test('serves simplified UI with Paper & Dark-Orange switchable theme, Vault tab, Invest Portfolio/Contract Risk tabs, and Gate 0 banners', async () => {
    const res = await fetch(`${baseUrl}/`);
    assert.equal(res.status, 200);
    const html = await res.text();

    // Switchable Paper <-> Dark Obsidian & Ember Orange theme
    assert.ok(html.includes('data-theme="paper"'));
    assert.ok(html.includes('html[data-theme="obsidian"]'));
    assert.ok(html.includes('#FF6B00'));
    assert.ok(html.includes('id="btn-toggle-theme"'));

    // Hidden override prevents flex/hidden collision
    assert.match(html, /\.hidden\s*\{\s*display:\s*none\s*!important;/);

    // 5 streamlined human-readable navigation tabs
    assert.ok(html.includes('id="nav-tab-home"'));
    assert.ok(html.includes('id="nav-tab-transfer"'));
    assert.ok(html.includes('id="nav-tab-markets"'));
    assert.ok(html.includes('id="nav-tab-vault"'));
    assert.ok(html.includes('id="nav-tab-ledger"'));
    assert.ok(html.includes('class="nav-icon-wrap"'));
    assert.ok(html.includes('class="nav-icon-svg"'));
    assert.ok(!html.includes('<span class="text-base leading-none">🏠</span>'));
    assert.ok(!html.includes('<span class="text-base leading-none">🔒</span>'));

    // Confusing legacy jargon & dead hardware SIM tab removed from primary nav
    assert.ok(!html.includes('SIGHT SAGA V2.0'));
    assert.ok(!html.includes('CENTRAL SPECIE NOTE'));
    assert.ok(!html.includes('Federal Reserve'));
    assert.ok(!html.includes('id="nav-tab-cards"'));
    assert.ok(!html.includes('id="tab-card-sim"'));

    // Invest page switchers & Contract Risk Scanner
    assert.ok(html.includes('id="btn-invest-tab-explore"'));
    assert.ok(html.includes('id="btn-invest-tab-portfolio"'));
    assert.ok(html.includes('id="btn-invest-tab-defi"'));
    assert.ok(html.includes('id="btn-run-contract-scan"'));

    // Vault ATM card: 3D click-to-flip, real ID-1 aspect ratio (1.586:1), golden glow + periodic sweep, banknote light mode + dark-orange obsidian mode
    assert.ok(html.includes('id="vault-atm-card"'));
    assert.ok(html.includes('vault-card-scene'));
    assert.ok(html.includes('vault-card-flipper'));
    assert.ok(html.includes('vault-atm-card-front'));
    assert.ok(html.includes('vault-atm-card-back'));
    assert.ok(html.includes('vault-magstripe'));
    assert.ok(html.includes('toggleVaultCardFlip'));
    assert.ok(html.includes('aspect-ratio: 1.586 / 1;'));
    assert.ok(html.includes('vaultPeriodicGlassSweep'));
    assert.ok(html.includes('vaultGoldenGlow'));
    assert.ok(html.includes('html[data-theme="paper"] .vault-atm-card'));
    assert.ok(html.includes('html[data-theme="obsidian"] .vault-atm-card'));
    assert.ok(html.includes('html[data-theme="obsidian"] .vault-card-title { color: #FF7A1A; }'));
    assert.ok(html.includes('html[data-theme="obsidian"] .vault-card-accent { color: #FB923C; }'));
    assert.ok(html.includes('html[data-theme="obsidian"] .vault-dot-bumps'));
    assert.ok(html.includes('vault-vip-tier'));
    assert.ok(html.includes('repeating-linear-gradient(90deg, rgba(255, 255, 255, 0.022)'));
    assert.ok(html.includes('repeating-linear-gradient(30deg, rgba(255, 122, 26, 0.055)'));
    assert.ok(html.includes('class="vault-portrait-watermark'));
    assert.ok(html.includes('class="vault-dot-bumps'));
    assert.ok(html.includes('vault-money-thread'));
    assert.ok(html.includes('vault-treasury-seal'));
    assert.ok(html.includes('vault-letterpress-serial'));
    assert.ok(html.includes('banknote-inner-plate'));
    assert.ok(html.includes('banknote-corner-medallion'));
    assert.ok(html.includes('banknote-rosette'));
    assert.ok(html.includes('banknote-serial'));
    assert.ok(html.includes('TREASURY AUDITED'));
    assert.ok(html.includes('id="home-balance-card"'));
    assert.ok(html.includes('id="modal-assets"'));
    assert.ok(html.includes('id="modal-new-account"'));
    assert.ok(html.includes('id="btn-submit-p2p"'));
    assert.ok(html.includes('id="vault-security-panel" class="theme-card'));
    assert.ok(html.includes('id="vault-burner-atm-card"'));
    assert.ok(html.includes('burner-mini-card'));
    assert.ok(html.includes('DISPOSABLE BURNER'));
    assert.ok(html.includes('z-index: 15;'));

    // Mandatory Gate 0 safety & risk copy preserved
    assert.ok(html.includes('Test mode: no real money'));
    assert.ok(html.includes('Indicative rates (simulated)'));
    assert.match(html, /Illustrative \(simulated\)/i);
    assert.match(html, /counterparty/i);
    assert.match(html, /de-peg/i);
    assert.match(html, /liquidity/i);
  });
});
