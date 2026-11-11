import './test-env.ts';
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { db } from '../src/db/store.ts';
import { createApiServer } from '../src/server.ts';

describe('UI Overhaul: Theme Switcher, Simplified Structure, Dark Vault & Invest/Contract Views', () => {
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

  test('serves valid HTML + syntactically valid client JS, switchable Light/Dark-Orange themes, and 5 clean tabs', async () => {
    const res = await fetch(`${baseUrl}/`);
    assert.equal(res.status, 200);
    const html = await res.text();

    // Parse client <script> block cleanly to guarantee zero JS syntax errors
    const scriptMatches = Array.from(html.matchAll(/<script>([\s\S]*?)<\/script>/g));
    const appScript = scriptMatches[scriptMatches.length - 1]?.[1] || '';
    assert.ok(appScript.length > 500, 'Expected main client script block');
    new Function(appScript);

    // Switchable Dark & Ember Orange theme + Light Classic mode
    assert.match(html, /data-theme="dark"/);
    assert.match(html, /#FF6B00/);
    assert.match(html, /id="btn-theme-toggle"/);
    assert.match(html, /applyTheme/);

    // Clutter & confusing accounting jargon removed; no leaked Cards (Sim) / SIM eSE UI
    assert.ok(!html.includes('Cards (Sim)'));
    assert.ok(!html.includes('SAGA WORKFLOW'));
    assert.ok(!html.includes('UNIVERSAL SPECIE NOTE'));
    assert.ok(!html.includes('GSMA SGP.32'));

    // 5 streamlined dock tabs
    assert.match(html, /id="nav-tab-home"/);
    assert.match(html, /id="nav-tab-transfer"/);
    assert.match(html, /id="nav-tab-markets"/);
    assert.match(html, /id="nav-tab-vault"/);
    assert.match(html, /id="nav-tab-ledger"/);

    // Permanent dark armored Vault section, Active Investments, @username toggle & Contract Risk Scanner
    assert.match(html, /class="vault-surface/);
    assert.match(html, /id="tab-invest-portfolio"/);
    assert.match(html, /id="btn-scan-contract"/);
    assert.match(html, /id="btn-send-mode-username"/);

    // Gate 0 required notices preserved verbatim
    assert.match(html, /Test mode: no real money/i);
    assert.match(html, /Indicative rates \(simulated\):/i);
    assert.match(html, /Illustrative \(simulated\)/i);
    assert.match(html, /counterparty/i);
    assert.match(html, /de-peg/i);
    assert.match(html, /liquidity/i);
    assert.ok(!/\d+(?:\.\d+)?%\s*APY/i.test(html));
  });
});
