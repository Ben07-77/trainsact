import './test-env.ts';
import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../src/db/store.ts';
import { mcpServer } from '../src/mcp/server.ts';
import { authService } from '../src/modules/auth/auth.service.ts';
import { ledgerService } from '../src/modules/ledger/ledger.service.ts';

describe('Model Context Protocol (MCP) Server & Scoped Tool Execution (PostgreSQL)', () => {
  let userId: string;

  beforeEach(async () => {
    await db.clear();
    const user = await authService.createUser({
      email: 'mcp.user@example.com',
      phone: '+2348055556666',
      fullName: 'MCP Protocol Tester',
      pin: '1234'
    });
    userId = user.id;

    const userNgn = await ledgerService.getUserAccount(userId, 'NGN');
    const settlementNgn = await ledgerService.getSystemAccount('SETTLEMENT', 'NGN');
    await ledgerService.postTransaction({
      idempotencyKey: 'mcp_fund_ngn',
      reference: 'INIT-MCP',
      description: 'Funding',
      entries: [
        { accountId: userNgn.id, entryType: 'DEBIT', amountMinor: 500_000_00n, currency: 'NGN', description: 'Credit' },
        { accountId: settlementNgn.id, entryType: 'CREDIT', amountMinor: 500_000_00n, currency: 'NGN', description: 'Settlement' }
      ]
    });
  });

  test('MCP initialize returns compliant protocol metadata and capabilities', async () => {
    const res = await mcpServer.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize'
    });

    assert.equal(res.id, 1);
    assert.equal(res.result.serverInfo.name, 'trainsact-mcp-server');
    assert.equal(res.result.protocolVersion, '2024-11-05');
    assert.ok(res.result.capabilities.tools);
  });

  test('MCP tools/list returns all 17 financial tools with JSON schemas', async () => {
    const res = await mcpServer.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list'
    });

    assert.equal(res.id, 2);
    const tools = res.result.tools;
    assert.equal(tools.length, 17);
    const toolNames = tools.map((t: any) => t.name);
    assert.ok(toolNames.includes('get_balances'));
    assert.ok(toolNames.includes('get_quote'));
    assert.ok(toolNames.includes('create_action_plan'));
    assert.ok(toolNames.includes('draft_ticket_plan'));
    assert.ok(toolNames.includes('draft_mandate_plan'));
    assert.ok(toolNames.includes('draft_payroll_plan'));
    assert.ok(toolNames.includes('lookup_recipient'));
    assert.ok(toolNames.includes('draft_transfer_plan'));
    assert.ok(toolNames.includes('draft_card_plan'));
    assert.ok(toolNames.includes('draft_market_order_plan'));
    assert.ok(toolNames.includes('get_user_cards'));
    assert.ok(toolNames.includes('get_market_quote'));
    assert.ok(toolNames.includes('get_user_wallets'));
  });

  test('MCP tools/call rejects unauthenticated requests', async () => {
    const res = await mcpServer.handleRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'get_balances',
        arguments: {}
      }
    });

    assert.ok(res.error);
    assert.equal(res.error?.code, -32001);
    assert.ok(res.error?.message.includes('Unauthorized'));
  });

  test('MCP tools/call enforces fine-grained OAuth token scopes', async () => {
    // Token with only balances:read scope
    const readOnlyToken = mcpServer.issueToken(userId, 'claude_desktop_app', ['balances:read']);

    // 1. Reading balances succeeds
    const balRes = await mcpServer.handleRequest(
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'get_balances',
          arguments: {}
        }
      },
      `Bearer ${readOnlyToken.token}`
    );

    assert.ok(balRes.result);
    assert.ok(balRes.result.data.balances.length > 0);

    // 2. Attempting to create an action plan without plans:create is forbidden
    const planRes = await mcpServer.handleRequest(
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'create_action_plan',
          arguments: {
            intent: 'DOLLAR_SAVINGS',
            title: 'Convert NGN to USDC',
            summary: 'Hold USDC',
            fromCurrency: 'NGN',
            fromAmountMinor: '10000000',
            toCurrency: 'USDC'
          }
        }
      },
      `Bearer ${readOnlyToken.token}`
    );

    assert.ok(planRes.error);
    assert.equal(planRes.error?.code, -32003);
    assert.ok(planRes.error?.message.includes('plans:create'));
  });

  test('MCP create_action_plan produces signed plan with deep link and instructs that confirmation happens ONLY in app', async () => {
    const fullToken = mcpServer.issueToken(userId, 'authorized_agent', ['balances:read', 'plans:create', 'quotes:read']);

    const res = await mcpServer.handleRequest(
      {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'create_action_plan',
          arguments: {
            intent: 'DOLLAR_SAVINGS',
            title: 'Hedge inflation with USDC',
            summary: 'USDC 1:1 backed savings',
            fromCurrency: 'NGN',
            fromAmountMinor: '5000000', // ₦50,000
            toCurrency: 'USDC'
          }
        }
      },
      `Bearer ${fullToken.token}`
    );

    if (res.error) {
      console.error('MCP create_action_plan error:', res.error);
    }
    assert.ok(res.result);
    assert.ok(res.result.planId);
    assert.ok(res.result.planHash);
    assert.equal(res.result.deepLink, `trainsact://action-plans/${res.result.planId}`);
    assert.ok(res.result.instructions.includes('Confirmation must happen inside the trAInsact mobile app'));

    // Check that MCP clients are strictly forbidden from confirming plans
    const execRes = await mcpServer.handleRequest(
      {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: {
          name: 'confirm_plan',
          arguments: { planId: res.result.planId }
        }
      },
      `Bearer ${fullToken.token}`
    );

    assert.ok(execRes.error);
    assert.equal(execRes.error?.code, -32005);
    assert.ok(execRes.error?.message.includes('strictly prohibited over MCP'));
  });
});
