import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { authService } from './modules/auth/auth.service.ts';
import { kycService } from './modules/kyc/kyc.service.ts';
import { ledgerService } from './modules/ledger/ledger.service.ts';
import { actionPlanService } from './modules/action-plan/action-plan.service.ts';
import { sagaEngine } from './modules/execution/saga.engine.ts';
import { agentService } from './modules/agent/agent.service.ts';
import { complianceService } from './modules/compliance/compliance.service.ts';
import { providerRegistry } from './modules/providers/registry.ts';
import { db } from './db/store.ts';
import type { CurrencyCode } from '../../packages/shared/src/types/index.ts';

// Helper to parse JSON body
function parseJsonBody<T>(req: IncomingMessage): Promise<T> {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => {
      data += chunk;
    });
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : ({} as T));
      } catch (err) {
        reject(new Error('Invalid JSON payload'));
      }
    });
    req.on('error', reject);
  });
}

// Helper to send JSON response with CORS headers
function sendJson(res: ServerResponse, statusCode: number, data: unknown): void {
  const json = JSON.stringify(data, (key, value) => {
    return typeof value === 'bigint' ? value.toString() : value;
  });

  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, Idempotency-Key'
  });
  res.end(json);
}

export function createApiServer() {
  return createServer(async (req, res) => {
    // Handle CORS preflight
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, Idempotency-Key'
      });
      res.end();
      return;
    }

    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const path = url.pathname;
    const method = req.method;

    try {
      // 1. Health check
      if (path === '/api/health' && method === 'GET') {
        sendJson(res, 200, { status: 'healthy', app: 'trAInsact API', time: new Date().toISOString() });
        return;
      }

      // Root & App Static Route: Serve Mobile Web UI
      if ((path === '/' || path === '/app' || path === '/index.html') && method === 'GET') {
        const potentialPaths = [
          join(process.cwd(), 'apps', 'mobile', 'public', 'index.html'),
          join(process.cwd(), '..', 'mobile', 'public', 'index.html'),
          join(process.cwd(), 'public', 'index.html')
        ];
        const htmlPath = potentialPaths.find(p => existsSync(p));
        if (htmlPath) {
          const content = readFileSync(htmlPath, 'utf8');
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(content);
          return;
        }
      }

      // 2. Auth: Register
      if (path === '/api/auth/register' && method === 'POST') {
        const body = await parseJsonBody<any>(req);
        const user = authService.createUser({
          email: body.email,
          phone: body.phone,
          fullName: body.fullName,
          country: body.country || 'NG',
          pin: body.pin,
          riskProfile: body.riskProfile
        });

        // Seed initial accounts in ledger
        ledgerService.getUserAccount(user.id, 'NGN');
        ledgerService.getUserAccount(user.id, 'USDC');
        ledgerService.getUserAccount(user.id, 'USD');

        complianceService.recordAudit('USER', user.id, 'USER_REGISTERED', 'USER', user.id, { email: user.email });
        sendJson(res, 201, { success: true, user });
        return;
      }

      // 3. Auth: Login
      if (path === '/api/auth/login' && method === 'POST') {
        const body = await parseJsonBody<any>(req);
        const user = authService.getUserByEmail(body.email);
        if (!user || !authService.verifyUserPin(user.id, body.pin)) {
          sendJson(res, 401, { success: false, error: 'Invalid email or PIN' });
          return;
        }

        complianceService.recordAudit('USER', user.id, 'USER_LOGGED_IN', 'USER', user.id, {});
        sendJson(res, 200, { success: true, user });
        return;
      }

      // 4. User: Profile
      if (path === '/api/user/profile' && method === 'GET') {
        const userId = url.searchParams.get('userId');
        if (!userId) {
          sendJson(res, 400, { error: 'userId query parameter required' });
          return;
        }
        const user = authService.getUserById(userId);
        if (!user) {
          sendJson(res, 404, { error: 'User not found' });
          return;
        }
        sendJson(res, 200, { user });
        return;
      }

      // 5. KYC: Submit verification
      if (path === '/api/user/kyc/verify' && method === 'POST') {
        const body = await parseJsonBody<any>(req);
        const result = await kycService.submitVerification(body.userId, {
          country: body.country || 'NG',
          documentType: body.documentType,
          documentNumber: body.documentNumber
        });

        complianceService.recordAudit('USER', body.userId, 'KYC_VERIFICATION_SUBMITTED', 'KYC', result.record.id, {
          targetTier: result.record.targetTier,
          status: result.record.status
        });

        sendJson(res, 200, { success: true, ...result });
        return;
      }

      // 6. Balances
      if (path === '/api/balances' && method === 'GET') {
        const userId = url.searchParams.get('userId');
        if (!userId) {
          sendJson(res, 400, { error: 'userId query parameter required' });
          return;
        }

        const currencies: CurrencyCode[] = ['NGN', 'USDC', 'USD', 'BTC', 'ETH'];
        const balances = currencies.map(cur => {
          const acc = ledgerService.getUserAccount(userId, cur);
          const bal = ledgerService.getAccountBalance(acc.id);
          return {
            currency: cur,
            balanceMinor: bal.balanceMinor.toString(),
            formatted: bal.formatted
          };
        });

        sendJson(res, 200, { balances });
        return;
      }

      // 7. Mock Deposit (to fund user balance for testing)
      if (path === '/api/deposit/mock' && method === 'POST') {
        const body = await parseJsonBody<any>(req);
        const currency: CurrencyCode = body.currency || 'NGN';
        const amountMinor = BigInt(body.amountMinor);

        const userAccount = ledgerService.getUserAccount(body.userId, currency);
        const sysSettlement = ledgerService.getSystemAccount('SETTLEMENT', currency);

        const tx = ledgerService.postTransaction({
          idempotencyKey: body.idempotencyKey || `mock_dep_${Date.now()}_${Math.random()}`,
          reference: `DEP-MOCK-${Date.now().toString().slice(-6)}`,
          description: `Simulated Bank Deposit of ${amountMinor} ${currency}`,
          entries: [
            {
              accountId: userAccount.id,
              entryType: 'DEBIT',
              amountMinor,
              currency,
              description: 'Deposit credit to wallet'
            },
            {
              accountId: sysSettlement.id,
              entryType: 'CREDIT',
              amountMinor,
              currency,
              description: 'Bank clearing settlement'
            }
          ]
        });

        // Also ensure system treasury has USDC/BTC reserves for swaps
        const treasuryUsdc = ledgerService.getSystemAccount('TREASURY', 'USDC');
        const sysUsdcSettlement = ledgerService.getSystemAccount('SETTLEMENT', 'USDC');
        ledgerService.postTransaction({
          idempotencyKey: `init_treasury_usdc_${body.userId}`,
          reference: 'INIT-TREASURY',
          description: 'Reserve funding',
          entries: [
            { accountId: treasuryUsdc.id, entryType: 'DEBIT', amountMinor: 5_000_000n, currency: 'USDC', description: 'Reserve' },
            { accountId: sysUsdcSettlement.id, entryType: 'CREDIT', amountMinor: 5_000_000n, currency: 'USDC', description: 'Settlement' }
          ]
        });

        complianceService.recordAudit('USER', body.userId, 'FUNDS_DEPOSITED', 'LEDGER_TX', tx.id, {
          amountMinor: amountMinor.toString(),
          currency
        });

        const bal = ledgerService.getAccountBalance(userAccount.id);
        sendJson(res, 200, { success: true, transaction: tx, balance: bal });
        return;
      }

      // 8. AI Agent Chat
      if (path === '/api/agent/chat' && method === 'POST') {
        const body = await parseJsonBody<any>(req);
        const response = await agentService.processUserMessage(body.userId, body.message, body.history || []);
        
        complianceService.recordAudit('AI_AGENT', 'agent_guide', 'AGENT_CHAT_INTERACTION', 'AGENT', body.userId, {
          userMessage: body.message,
          toolCalls: response.toolCallsExecuted
        });

        sendJson(res, 200, response);
        return;
      }

      // 9. Action Plan: Confirm and Execute (gated by PIN)
      if (path === '/api/action-plans/confirm' && method === 'POST') {
        const body = await parseJsonBody<any>(req);
        const { userId, planId, pin, idempotencyKey } = body;

        // Verify User & PIN
        const user = authService.getUserById(userId);
        if (!user) {
          sendJson(res, 404, { error: 'User not found' });
          return;
        }

        const isPinValid = authService.verifyUserPin(userId, pin);
        if (!isPinValid) {
          sendJson(res, 401, { error: 'Invalid PIN. Transfer authorization failed.' });
          return;
        }

        // Fetch Plan & Validate HMAC & Expiry
        const plan = actionPlanService.getPlan(planId);
        if (!plan) {
          sendJson(res, 404, { error: 'Action Plan not found' });
          return;
        }

        const validation = actionPlanService.validatePlanForExecution(plan);
        if (!validation.valid) {
          sendJson(res, 400, { error: validation.reason });
          return;
        }

        // Compliance: Tier Limits Check
        const limitCheck = complianceService.checkLimits(user, plan.fromAmountMinor, plan.fromCurrency);
        if (!limitCheck.allowed) {
          sendJson(res, 403, { error: limitCheck.reason });
          return;
        }

        // Compliance: Sanctions Check
        const sanctions = complianceService.screenSanctions(plan.title);
        if (!sanctions.passed) {
          sendJson(res, 403, { error: `Sanctions compliance block: ${sanctions.reason}` });
          return;
        }

        // Execute via Saga Engine
        const sagaRecord = await sagaEngine.executePlan(plan, idempotencyKey || `exec_${Date.now()}`);

        complianceService.recordAudit('USER', userId, 'ACTION_PLAN_CONFIRMED_AND_EXECUTED', 'SAGA', sagaRecord.id, {
          planId: plan.id,
          status: sagaRecord.status,
          intent: plan.intent
        });

        // Get fresh balances
        const sourceAcc = ledgerService.getUserAccount(userId, plan.fromCurrency);
        const targetAcc = ledgerService.getUserAccount(userId, plan.toCurrency);

        sendJson(res, 200, {
          success: sagaRecord.status === 'COMPLETED',
          saga: sagaRecord,
          plan: actionPlanService.getPlan(plan.id),
          updatedBalances: {
            [plan.fromCurrency]: ledgerService.getAccountBalance(sourceAcc.id).formatted,
            [plan.toCurrency]: ledgerService.getAccountBalance(targetAcc.id).formatted
          }
        });
        return;
      }

      // 10. Ledger Transactions
      if (path === '/api/transactions' && method === 'GET') {
        const userId = url.searchParams.get('userId');
        const txList = Array.from(db.transactions.values()).filter(tx => {
          if (!userId) return true;
          return tx.entries.some(e => {
            const acc = db.accounts.get(e.accountId);
            return acc?.userId === userId;
          });
        });

        sendJson(res, 200, { transactions: txList.reverse() });
        return;
      }

      // 11. Audit Logs
      if (path === '/api/audit-logs' && method === 'GET') {
        sendJson(res, 200, { logs: complianceService.getAuditLogs().reverse() });
        return;
      }

      // Not found
      sendJson(res, 404, { error: `Endpoint ${method} ${path} not found` });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error: msg });
    }
  });
}

// Start standalone server when executed directly
if (process.argv[1]?.endsWith('server.ts')) {
  const PORT = Number(process.env.PORT) || 3001;
  const server = createApiServer();
  server.listen(PORT, () => {
    console.log(`🚀 trAInsact API Server running on http://localhost:${PORT}`);
  });
}
