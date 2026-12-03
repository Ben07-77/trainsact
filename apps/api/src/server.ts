import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { authService } from './modules/auth/auth.service.ts';
import { kycService } from './modules/kyc/kyc.service.ts';
import { ledgerService } from './modules/ledger/ledger.service.ts';
import { actionPlanService } from './modules/action-plan/action-plan.service.ts';
import { sagaEngine } from './modules/execution/saga.engine.ts';
import { agentService } from './modules/agent/agent.service.ts';
import { complianceService } from './modules/compliance/compliance.service.ts';
import { payeesService } from './modules/compliance/payees.service.ts';
import { reconciliationService } from './modules/ledger/reconciliation.service.ts';
import { unifiedBalanceService } from './modules/ledger/unified-balance.service.ts';
import { webhookInboxService } from './modules/providers/webhook-inbox.service.ts';
import { cardService } from './modules/cards/card.service.ts';
import { marketService } from './modules/markets/market.service.ts';
import { taxService } from './modules/tax/tax.service.ts';
import { ticketsService } from './modules/tickets/tickets.service.ts';
import { mandatesService } from './modules/mandates/mandates.service.ts';
import { walletService } from './modules/wallets/wallet.service.ts';
import { aiGatewayService } from './modules/agent/ai-gateway.service.ts';
import { mcpServer } from './mcp/server.ts';
import {
  loadLocalEnv,
  getFeatureFlagsSummary,
  isLabsEnabled,
  isByokAiEnabled
} from './config/features.ts';
import {
  isProduction,
  isAuthEnforced,
  getCorsAllowedOrigins,
  areMockDepositsEnabled,
  shouldSeedDemoData,
  shouldTrustProxy,
  getAdminApiKey,
  assertProductionReadiness
} from './config/runtime.ts';
import { issueSessionToken, verifySessionToken, revokeSessionToken, extractBearerToken } from './security/session.ts';
import { RateLimiter } from './security/rate-limit.ts';
import { getDatabaseEngineInfo, initDatabase } from './db/kysely.ts';
import { formatCurrency } from '../../../packages/shared/src/currency.ts';
import { safeJsonStringify } from '../../../packages/shared/src/crypto.ts';
import type { CurrencyCode } from '../../packages/shared/src/types/index.ts';

loadLocalEnv();

const MAX_BODY_BYTES = 1_000_000; // 1 MB

class HttpError extends Error {
  statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

/** Authenticated user id bound to each in-flight request (set by the auth gate). */
const requestAuth = new WeakMap<IncomingMessage, { userId: string }>();

const USER_BOUND_BODY_FIELDS = ['userId', 'senderUserId', 'employerUserId', 'grantorUserId', 'payerUserId'];

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    let size = 0;
    let settled = false;
    req.on('data', chunk => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        settled = true;
        reject(new HttpError(413, 'Payload too large'));
        return;
      }
      data += chunk;
    });
    req.on('end', () => {
      if (!settled) resolve(data);
    });
    req.on('error', (err) => {
      if (!settled) reject(err);
    });
  });
}

// Helper to parse JSON body. When the request is authenticated, any user id in the body
// must match the session user (otherwise 403) and is force-bound to the session user.
async function parseJsonBody<T>(req: IncomingMessage): Promise<T> {
  const raw = await readBody(req);
  let parsed: any;
  try {
    parsed = raw ? JSON.parse(raw) : {};
  } catch {
    throw new Error('Invalid JSON payload');
  }

  const auth = requestAuth.get(req);
  if (auth && parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    for (const field of USER_BOUND_BODY_FIELDS) {
      if (parsed[field] !== undefined && parsed[field] !== auth.userId) {
        throw new HttpError(403, 'Forbidden: you may only act on your own account');
      }
    }
    parsed.userId = auth.userId;
  }
  return parsed as T;
}

function parseRawBody(req: IncomingMessage): Promise<string> {
  return readBody(req);
}

// Helper to send JSON response (CORS + security headers are applied once per request)
function sendJson(res: ServerResponse, statusCode: number, data: unknown): void {
  const json = JSON.stringify(data, (key, value) => {
    return typeof value === 'bigint' ? value.toString() : value;
  });

  res.writeHead(statusCode, { 'Content-Type': 'application/json' });
  res.end(json);
}

const PUBLIC_API_ROUTES = new Set<string>([
  'GET /api/health',
  'GET /api/config/features',
  'POST /api/auth/register',
  'POST /api/auth/login'
]);

// Operational endpoints: require the x-admin-key header (never a normal user session)
const ADMIN_API_ROUTES = new Set<string>([
  'GET /api/audit-logs',
  'GET /api/dead-letters',
  'POST /api/reconciliation/run',
  'POST /api/webhooks/retries/run',
  'POST /api/sagas/timeouts/sweep',
  'POST /api/mandates/execute-due',
  'POST /api/cards/authorize'
]);

function clientIp(req: IncomingMessage): string {
  if (shouldTrustProxy()) {
    const xff = req.headers['x-forwarded-for'];
    const first = (Array.isArray(xff) ? xff[0] : xff)?.split(',')[0]?.trim();
    if (first) return first;
  }
  return req.socket.remoteAddress || 'unknown';
}

function applyCorsAndSecurityHeaders(req: IncomingMessage, res: ServerResponse): boolean {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (isProduction()) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  if ((req.url || '').startsWith('/api')) {
    res.setHeader('Cache-Control', 'no-store');
  }

  const origin = req.headers.origin;
  if (origin) {
    const allowExtensionDev = !isProduction() && (origin.startsWith('chrome-extension://') || origin.startsWith('moz-extension://'));
    if (getCorsAllowedOrigins().includes(origin) || allowExtensionDev) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Idempotency-Key, X-Admin-Key');
    } else if (req.method === 'OPTIONS') {
      return false; // preflight from a disallowed origin
    }
  }
  return true;
}

export interface ApiServerOptions {
  /** Override REQUIRE_AUTH resolution (tests). */
  enforceAuth?: boolean;
  /** Enable rate limiting (default: on unless NODE_ENV=test). */
  rateLimit?: { perMinute: number; authPerMinute: number };
}

export function createApiServer(options: ApiServerOptions = {}) {
  const enforceAuth = options.enforceAuth ?? isAuthEnforced();
  const rateLimitCfg =
    options.rateLimit ??
    (process.env.NODE_ENV === 'test'
      ? undefined
      : {
          perMinute: Number(process.env.RATE_LIMIT_PER_MINUTE) || 300,
          authPerMinute: Number(process.env.RATE_LIMIT_AUTH_PER_MINUTE) || 10
        });
  const generalLimiter = rateLimitCfg ? new RateLimiter(rateLimitCfg.perMinute, 60_000) : null;
  const authLimiter = rateLimitCfg ? new RateLimiter(rateLimitCfg.authPerMinute, 60_000) : null;

  return createServer(async (req, res) => {
    const requestId = randomUUID();
    res.setHeader('X-Request-Id', requestId);

    if (!applyCorsAndSecurityHeaders(req, res)) {
      res.writeHead(403);
      res.end();
      return;
    }

    // Handle CORS preflight
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const path = url.pathname;
    const method = req.method;
    const routeKey = `${method} ${path}`;

    try {
      if (path.startsWith('/api')) {
        // Rate limiting (per client IP)
        if (generalLimiter && authLimiter) {
          const ip = clientIp(req);
          const isAuthRoute = path === '/api/auth/login' || path === '/api/auth/register';
          const verdict = isAuthRoute ? authLimiter.check(`auth:${ip}`) : generalLimiter.check(`gen:${ip}`);
          if (!verdict.allowed) {
            res.setHeader('Retry-After', String(verdict.retryAfterSeconds));
            sendJson(res, 429, { error: 'Too many requests. Please slow down.', retryAfterSeconds: verdict.retryAfterSeconds });
            return;
          }
        }

        // Webhooks are authenticated by provider signature; MCP has its own OAuth bearer token.
        const selfAuthenticated = path.startsWith('/api/webhooks/') && !ADMIN_API_ROUTES.has(routeKey) || path === '/api/mcp';

        if (enforceAuth && !selfAuthenticated) {
          if (ADMIN_API_ROUTES.has(routeKey)) {
            const adminKey = getAdminApiKey();
            const provided = req.headers['x-admin-key'];
            const providedStr = Array.isArray(provided) ? provided[0] : provided;
            const ok =
              adminKey !== undefined &&
              providedStr !== undefined &&
              providedStr.length === adminKey.length &&
              timingSafeEqual(Buffer.from(providedStr), Buffer.from(adminKey));
            if (!ok) {
              sendJson(res, 401, { error: 'Admin credentials required' });
              return;
            }
          } else if (!PUBLIC_API_ROUTES.has(routeKey)) {
            const claims = verifySessionToken(extractBearerToken(req.headers['authorization']));
            if (!claims) {
              sendJson(res, 401, { error: 'Authentication required' });
              return;
            }
            requestAuth.set(req, { userId: claims.sub });

            // Bind query-string user ids to the session user
            for (const field of ['userId', 'employerUserId']) {
              const claimed = url.searchParams.get(field);
              if (claimed !== null && claimed !== claims.sub) {
                sendJson(res, 403, { error: 'Forbidden: you may only access your own account' });
                return;
              }
            }
            url.searchParams.set('userId', claims.sub);
            if (path.startsWith('/api/payroll')) url.searchParams.set('employerUserId', claims.sub);
          }
        }
      }

      // 1. Health & Feature Flags
      if (path === '/api/health' && method === 'GET') {
        sendJson(res, 200, {
          status: 'healthy',
          app: 'trAInsact API',
          db: getDatabaseEngineInfo(),
          time: new Date().toISOString()
        });
        return;
      }

      if (path === '/api/config/features' && method === 'GET') {
        sendJson(res, 200, getFeatureFlagsSummary());
        return;
      }

      // Store Simulation Static Route (/store)
      if ((path === '/store' || path === '/store.html') && method === 'GET') {
        const storePaths = [
          join(process.cwd(), 'apps', 'mobile', 'public', 'store.html'),
          join(process.cwd(), '..', 'mobile', 'public', 'store.html'),
          join(process.cwd(), 'public', 'store.html')
        ];
        const storeHtmlPath = storePaths.find(p => existsSync(p));
        if (storeHtmlPath) {
          const content = readFileSync(storeHtmlPath, 'utf8');
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(content);
          return;
        }
      }

      // Root & App Static Route: Serve Mobile Web UI
      if (!path.startsWith('/api') && method === 'GET') {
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
        try {
          const user = await authService.createUser({
            email: body.email,
            phone: body.phone,
            fullName: body.fullName,
            username: body.username,
            accountNumber: body.accountNumber,
            country: body.country || 'NG',
            pin: body.pin,
            riskProfile: body.riskProfile,
            initialDevicePublicKey: body.initialDevicePublicKey,
            deviceAlgorithm: body.deviceAlgorithm,
            deviceName: body.deviceName
          });

          await ledgerService.getUserAccount(user.id, 'NGN');
          await ledgerService.getUserAccount(user.id, 'USDC');
          await ledgerService.getUserAccount(user.id, 'USD');

          await complianceService.recordAudit('USER', user.id, 'USER_REGISTERED', 'USER', user.id, {
            email: user.email,
            username: user.username,
            accountNumber: user.accountNumber
          });
          const session = issueSessionToken(user.id);
          sendJson(res, 201, { success: true, user, token: session.token, expiresAt: session.expiresAt });
        } catch (err: any) {
          const code = err instanceof HttpError ? err.statusCode : (/already (exists|taken|in use)/i.test(err.message) ? 409 : 400);
          sendJson(res, code, { error: err.message });
        }
        return;
      }

      // 3. Auth: Login
      if (path === '/api/auth/login' && method === 'POST') {
        const body = await parseJsonBody<any>(req);
        const user = await authService.getUserByEmail(body.email);
        if (!user) {
          sendJson(res, 401, { success: false, error: 'Invalid email or PIN' });
          return;
        }
        const pinResult = await authService.verifyUserPinResult(user.id, body.pin);
        if (!pinResult.verified) {
          sendJson(res, 401, { success: false, error: pinResult.error || 'Invalid email or PIN' });
          return;
        }

        const freshUser = await authService.ensureUserHandleAndAccount(
          user.id,
          body.preferredUsername,
          body.preferredAccountNumber
        );
        await complianceService.recordAudit('USER', user.id, 'USER_LOGGED_IN', 'USER', user.id, {});
        const session = issueSessionToken(user.id);
        sendJson(res, 200, { success: true, user: freshUser, token: session.token, expiresAt: session.expiresAt });
        return;
      }

      // 3a. Auth: Logout (revokes current bearer token)
      if (path === '/api/auth/logout' && method === 'POST') {
        const token = extractBearerToken(req.headers['authorization']);
        revokeSessionToken(token);
        sendJson(res, 200, { success: true });
        return;
      }

      // 3c. Users: Resolve recipient by @username or 10-digit accountNumber (Public Directory Safe Fields Only)
      if (path === '/api/users/resolve' && method === 'GET') {
        const query = url.searchParams.get('query') || '';
        if (!query.trim()) {
          sendJson(res, 400, { error: 'query parameter required' });
          return;
        }
        const match = await authService.findByHandleOrAccount(query);
        if (!match) {
          sendJson(res, 404, { error: `No account found matching "${query.trim()}"` });
          return;
        }
        sendJson(res, 200, { user: match });
        return;
      }

      // 3d. Users: Directory of active accounts (@username + 10-digit account numbers)
      if (path === '/api/users/directory' && method === 'GET') {
        const users = await authService.listPublicDirectory();
        sendJson(res, 200, { users });
        return;
      }

      // 3b. Auth: Register Device Key (WebCrypto P-256 / Ed25519 Secure Enclave)
      if (path === '/api/auth/device-keys' && method === 'POST') {
        const body = await parseJsonBody<any>(req);
        const deviceKey = await authService.registerDeviceKey(
          body.userId,
          body.publicKey,
          body.deviceName || 'Browser WebCrypto Key',
          body.algorithm || 'ED25519'
        );
        await complianceService.recordAudit('USER', body.userId, 'DEVICE_KEY_REGISTERED', 'DEVICE_KEY', deviceKey.id, {
          algorithm: deviceKey.algorithm,
          deviceName: deviceKey.deviceName
        });
        sendJson(res, 201, { success: true, deviceKey });
        return;
      }

      // 4. User: Profile
      if (path === '/api/user/profile' && method === 'GET') {
        const userId = url.searchParams.get('userId');
        if (!userId) {
          sendJson(res, 400, { error: 'userId query parameter required' });
          return;
        }
        const user = await authService.getUserById(userId);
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

        await complianceService.recordAudit('USER', body.userId, 'KYC_VERIFICATION_SUBMITTED', 'KYC', result.record.id, {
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

        const currencies: CurrencyCode[] = ['NGN', 'USDC', 'USD', 'GHS', 'EUR', 'GBP', 'KES', 'ZAR', 'BTC', 'ETH'];
        const balances = [];
        for (const cur of currencies) {
          const acc = await ledgerService.getUserAccount(userId, cur);
          const bal = await ledgerService.getAccountBalance(acc.id);
          balances.push({
            currency: cur,
            balanceMinor: bal.balanceMinor.toString(),
            formatted: bal.formatted
          });
        }

        sendJson(res, 200, { balances });
        return;
      }

      // 7. Mock Deposit (to fund user balance for testing — disabled in production)
      if (path === '/api/deposit/mock' && method === 'POST') {
        if (!areMockDepositsEnabled()) {
          sendJson(res, 403, { error: 'Mock deposits are disabled in production.' });
          return;
        }
        const body = await parseJsonBody<any>(req);
        const currency: CurrencyCode = body.currency || 'NGN';
        const amountMinor = BigInt(body.amountMinor);

        const userAccount = await ledgerService.getUserAccount(body.userId, currency);
        const sysSettlement = await ledgerService.getSystemAccount('SETTLEMENT', currency);

        const tx = await ledgerService.postTransaction({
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

        const treasuryUsdc = await ledgerService.getSystemAccount('TREASURY', 'USDC');
        const sysUsdcSettlement = await ledgerService.getSystemAccount('SETTLEMENT', 'USDC');
        await ledgerService.postTransaction({
          idempotencyKey: `init_treasury_usdc_${body.userId}`,
          reference: 'INIT-TREASURY',
          description: 'Reserve funding',
          entries: [
            { accountId: treasuryUsdc.id, entryType: 'DEBIT', amountMinor: 5_000_000n, currency: 'USDC', description: 'Reserve' },
            { accountId: sysUsdcSettlement.id, entryType: 'CREDIT', amountMinor: 5_000_000n, currency: 'USDC', description: 'Settlement' }
          ]
        });

        await complianceService.recordAudit('USER', body.userId, 'FUNDS_DEPOSITED', 'LEDGER_TX', tx.id, {
          amountMinor: amountMinor.toString(),
          currency
        });

        const bal = await ledgerService.getAccountBalance(userAccount.id);
        sendJson(res, 200, { success: true, transaction: tx, balance: bal });
        return;
      }

      // 8b. P2P Transfer Plan Creation (by @username or 10-digit account number)
      if (path === '/api/transfers/p2p/plan' && method === 'POST') {
        const body = await parseJsonBody<any>(req);
        try {
          const senderId = String(body.senderUserId || '').trim();
          const recipientQuery = String(body.recipientQuery || '').trim();
          const currency: CurrencyCode = body.currency || 'NGN';
          const amountMinor = BigInt(body.amountMinor || '0');

          if (!senderId || !recipientQuery) {
            sendJson(res, 400, { error: 'senderUserId and recipientQuery are required' });
            return;
          }
          if (amountMinor <= 0n) {
            sendJson(res, 400, { error: 'Transfer amount must be positive' });
            return;
          }

          const sender = await authService.getUserById(senderId);
          if (!sender) {
            sendJson(res, 404, { error: 'Sender account not found' });
            return;
          }

          const recipient = await authService.findByHandleOrAccount(recipientQuery);
          if (!recipient) {
            sendJson(res, 404, { error: `No recipient found for "${recipientQuery}"` });
            return;
          }
          if (recipient.id === sender.id) {
            sendJson(res, 400, { error: 'Cannot send funds to your own account' });
            return;
          }

          const explicitConsent = Array.isArray(body.allowedAutoConvertCurrencies)
            ? (body.allowedAutoConvertCurrencies as CurrencyCode[])
            : undefined;

          const funding = await unifiedBalanceService.planFunding(sender.id, currency, amountMinor, explicitConsent);
          if (!funding.sufficient) {
            sendJson(res, 400, {
              error: `Insufficient unified balance across all assets (${funding.totalUnifiedFormatted} available, needed ${formatCurrency(amountMinor, currency)})`
            });
            return;
          }

          const limitCheck = await complianceService.checkLimits(sender, amountMinor, currency);
          if (!limitCheck.allowed) {
            sendJson(res, 403, { error: limitCheck.reason });
            return;
          }

          const sanctions = complianceService.screenSanctions(recipient.fullName);
          if (!sanctions.passed) {
            sendJson(res, 403, { error: `Sanctions block: ${sanctions.reason}` });
            return;
          }

          const formattedAmt = formatCurrency(amountMinor, currency);
          const fundingSummary = funding.legs
            .map((leg) =>
              leg.isConversion
                ? `${leg.sourceFormatted} -> ${leg.targetCoveredFormatted}`
                : `${leg.sourceFormatted} direct`
            )
            .join(' + ');

          const plan = await actionPlanService.createPlan({
            userId: sender.id,
            intent: 'P2P_TRANSFER',
            title: `Send ${formattedAmt} to @${recipient.username} (${recipient.accountNumber})`,
            summary: `Unified instant transfer of ${formattedAmt} to ${recipient.fullName} (@${recipient.username}, Acct ${recipient.accountNumber}). Funded via: ${fundingSummary}`,
            fromCurrency: currency,
            fromAmountMinor: amountMinor,
            toCurrency: currency,
            toAmountEstimatedMinor: amountMinor,
            totalFeeMinor: 0n,
            feeCurrency: currency,
            effectiveRateDisplay: `Unified Auto-FX (${fundingSummary})`,
            estimatedSettlementSeconds: 1,
            steps: funding.legs.map((leg, idx) => ({
              stepNumber: idx + 1,
              title: leg.isConversion
                ? `Auto-convert ${leg.sourceFormatted} to ${leg.targetCoveredFormatted}`
                : `Internal Ledger Settlement (${leg.sourceFormatted})`,
              description: leg.isConversion
                ? `Draw ${leg.sourceFormatted} from unified balance -> ${leg.targetCoveredFormatted} for @${recipient.username}`
                : `Transfer ${leg.sourceFormatted} directly to @${recipient.username} (Acct ${recipient.accountNumber})`,
              type: leg.isConversion ? 'CONVERT' : 'TRANSFER_SETTLE',
              fromCurrency: leg.sourceCurrency,
              fromAmountMinor: leg.sourceAmountMinor,
              toCurrency: currency,
              toAmountMinor: leg.targetCoveredMinor,
              providerId: leg.isConversion ? 'internal-treasury-sim' : 'internal-ledger',
              estimatedDurationSeconds: 1,
              recipientUserId: recipient.id,
              recipientUsername: recipient.username,
              recipientAccountNumber: recipient.accountNumber,
              recipientName: recipient.fullName,
              rateDisplay: leg.rateDisplay,
              spreadBasisPoints: leg.spreadBasisPoints,
              feeMinor: leg.feeMinor,
              rateExpiresAt: leg.rateExpiresAt
            })),
            risks: [
              {
                category: 'PLATFORM',
                severity: 'LOW',
                headline: 'Irreversible Instant Settlement',
                description: 'Verify the recipient @username, 10-digit account number, and auto-conversion breakdown before confirming with your PIN & passkey.'
              }
            ]
          });

          sendJson(res, 200, {
            success: true,
            recipient,
            fundingSources: funding.legs.map((l) => ({
              sourceCurrency: l.sourceCurrency,
              sourceFormatted: l.sourceFormatted,
              targetCoveredFormatted: l.targetCoveredFormatted,
              isConversion: l.isConversion
            })),
            actionPlan: {
              planId: plan.id,
              title: plan.title,
              summary: plan.summary,
              fromCurrency: plan.fromCurrency,
              fromAmountFormatted: formatCurrency(plan.fromAmountMinor, plan.fromCurrency),
              toCurrency: plan.toCurrency,
              toAmountEstimatedFormatted: formatCurrency(plan.toAmountEstimatedMinor, plan.toCurrency),
              feeFormatted: formatCurrency(plan.totalFeeMinor, plan.feeCurrency),
              effectiveRate: plan.effectiveRateDisplay,
              fundingSummary,
              planHash: plan.planHash,
              expiresAt: plan.expiresAt,
              risks: plan.risks,
              disclaimers: plan.disclaimers
            }
          });
        } catch (err: any) {
          sendJson(res, 400, { error: err.message });
        }
        return;
      }

      // 8c. User Auto-Convert Currency Consent Settings
      if (path === '/api/user/auto-convert-settings' && method === 'GET') {
        const userId = url.searchParams.get('userId');
        if (!userId) {
          sendJson(res, 400, { error: 'userId query parameter required' });
          return;
        }
        const allowedCurrencies = unifiedBalanceService.getUserAutoConvertConsent(userId);
        sendJson(res, 200, { userId, allowedCurrencies });
        return;
      }

      if (path === '/api/user/auto-convert-settings' && method === 'POST') {
        const body = await parseJsonBody<any>(req);
        if (!body.userId || !Array.isArray(body.allowedCurrencies)) {
          sendJson(res, 400, { error: 'userId and allowedCurrencies array required' });
          return;
        }
        unifiedBalanceService.setUserAutoConvertConsent(body.userId, body.allowedCurrencies);
        sendJson(res, 200, { success: true, userId: body.userId, allowedCurrencies: body.allowedCurrencies });
        return;
      }

      // 8. AI Agent Chat (Standard JSON)
      if (path === '/api/agent/chat' && method === 'POST') {
        const body = await parseJsonBody<any>(req);
        const response = await agentService.processUserMessage(body.userId, body.message, body.history || []);
        
        await complianceService.recordAudit('AI_AGENT', 'agent_guide', 'AGENT_CHAT_INTERACTION', 'AGENT', body.userId, {
          userMessage: body.message,
          toolCalls: response.toolCallsExecuted
        });

        sendJson(res, 200, response);
        return;
      }

      // 8b. AI Agent Chat: Typed SSE Streaming (Stage 3B)
      if (path === '/api/agent/chat/stream' && method === 'POST') {
        const body = await parseJsonBody<any>(req);
        const { userId, message, history } = body || {};

        if (!userId || !message) {
          sendJson(res, 400, { error: 'userId and message are required' });
          return;
        }

        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache, no-transform',
          'Connection': 'keep-alive'
        });

        const sendSseEvent = (event: string, data: any) => {
          res.write(`event: ${event}\ndata: ${safeJsonStringify(data)}\n\n`);
        };

        try {
          await agentService.streamUserMessage(
            userId,
            message,
            history || [],
            (event, data) => sendSseEvent(event, data)
          );
        } catch (err: any) {
          sendSseEvent('error', { error: err.message || 'Streaming failed' });
        } finally {
          res.end();
        }
        return;
      }

      // 9. Action Plan: Confirm and Execute (strictly gated by PIN + registered Device Enclave Key signature)
      if (path === '/api/action-plans/confirm' && method === 'POST') {
        const body = await parseJsonBody<any>(req);
        const { userId, planId, pin, idempotencyKey, clientAuth } = body;

        const user = await authService.getUserById(userId);
        if (!user) {
          sendJson(res, 404, { error: 'User not found' });
          return;
        }

        const pinResult = await authService.verifyUserPinResult(userId, pin);
        if (!pinResult.verified) {
          sendJson(res, 401, { error: pinResult.error || 'Invalid PIN. Transfer authorization failed.' });
          return;
        }

        const plan = await actionPlanService.getPlan(planId);
        if (!plan) {
          sendJson(res, 404, { error: 'Action Plan not found' });
          return;
        }

        // Strict Device-Bound Signature Verification (No PIN-only bypass!)
        const enclaveCheck = await authService.verifyDeviceKeyAuthorization(userId, plan.planHash, clientAuth);
        if (!enclaveCheck.authorized) {
          sendJson(res, 401, { error: enclaveCheck.reason || 'Device-bound key authorization failed' });
          return;
        }

        const stepUp = authService.checkStepUpRequirement(plan.fromAmountMinor, plan.fromCurrency);
        if (stepUp.required && !body.stepUpApproved && !clientAuth?.stepUpApproved) {
          sendJson(res, 403, {
            error: stepUp.reason || 'Step-up authentication required for high-value transaction',
            stepUpRequired: true,
            thresholdMinor: stepUp.thresholdMinor.toString()
          });
          return;
        }

        const validation = await actionPlanService.validatePlanForExecution(plan);
        if (!validation.valid) {
          sendJson(res, 400, { error: validation.reason });
          return;
        }

        const limitCheck = await complianceService.checkLimits(user, plan.fromAmountMinor, plan.fromCurrency);
        if (!limitCheck.allowed) {
          sendJson(res, 403, { error: limitCheck.reason });
          return;
        }

        const sanctions = complianceService.screenSanctions(plan.title);
        if (!sanctions.passed) {
          sendJson(res, 403, { error: `Sanctions compliance block: ${sanctions.reason}` });
          return;
        }

        const sagaRecord = await sagaEngine.executePlan(plan, idempotencyKey || `exec_${Date.now()}`);

        await complianceService.recordAudit('USER', userId, 'ACTION_PLAN_CONFIRMED_AND_EXECUTED', 'SAGA', sagaRecord.id, {
          planId: plan.id,
          status: sagaRecord.status,
          intent: plan.intent
        });

        const sourceAcc = await ledgerService.getUserAccount(userId, plan.fromCurrency);
        const targetAcc = await ledgerService.getUserAccount(userId, plan.toCurrency);
        const sourceBal = await ledgerService.getAccountBalance(sourceAcc.id);
        const targetBal = await ledgerService.getAccountBalance(targetAcc.id);

        sendJson(res, 200, {
          success: sagaRecord.status === 'COMPLETED',
          saga: sagaRecord,
          plan: await actionPlanService.getPlan(plan.id),
          updatedBalances: {
            [plan.fromCurrency]: sourceBal.formatted,
            [plan.toCurrency]: targetBal.formatted
          }
        });
        return;
      }

      // 10. Ledger Transactions
      if (path === '/api/transactions' && method === 'GET') {
        const userId = url.searchParams.get('userId') || undefined;
        const txList = await ledgerService.getUserTransactions(userId);
        sendJson(res, 200, { transactions: txList });
        return;
      }

      // 11. Audit Logs
      if (path === '/api/audit-logs' && method === 'GET') {
        const logs = await complianceService.getAuditLogs();
        sendJson(res, 200, { logs });
        return;
      }

      // 12. Model Context Protocol (MCP) JSON-RPC Gateway
      if (path === '/api/mcp' && method === 'POST') {
        const body = await parseJsonBody<any>(req);
        const authHeader = req.headers['authorization'];
        const response = await mcpServer.handleRequest(body, authHeader);
        sendJson(res, 200, response);
        return;
      }

      // 13. Webhook Ingestion (Yellow Card & Mock Async Rail) + Retry / Timeout Maintenance
      if ((path === '/api/webhooks/yellow-card' || path === '/api/webhooks/mock-async-rail') && method === 'POST') {
        const providerId = path.replace('/api/webhooks/', '');
        const rawBody = await parseRawBody(req);
        const signature = (
          req.headers['x-yellow-card-signature'] ||
          req.headers['x-mock-async-signature'] ||
          req.headers['x-signature'] ||
          ''
        ) as string;
        let payload: any = {};
        try {
          payload = JSON.parse(rawBody);
        } catch {
          sendJson(res, 400, { error: 'Invalid JSON payload' });
          return;
        }

        const providerEventId = (req.headers['x-event-id'] || payload.id || `evt_${Date.now()}`) as string;
        const eventType = payload.event || 'payment.completed';

        const result = await webhookInboxService.ingestWebhook(
          providerId,
          rawBody,
          signature,
          providerEventId,
          eventType,
          payload,
          {
            dispatchHandler: async (providerRef, status, evPayload) => {
              await sagaEngine.resumeSagaByProviderRef(providerRef, status, evPayload);
            }
          }
        );

        if (!result.accepted) {
          sendJson(res, 400, { error: result.error || 'Webhook rejected' });
          return;
        }

        sendJson(res, 200, { success: true, ...result });
        return;
      }

      if (path === '/api/webhooks/retries/run' && method === 'POST') {
        const body = await parseJsonBody<any>(req).catch(() => ({}));
        const summary = await webhookInboxService.processRetriesWithBackoff(body?.nowIso, {
          dispatchHandler: async (providerRef, status, evPayload) => {
            await sagaEngine.resumeSagaByProviderRef(providerRef, status, evPayload);
          }
        });
        sendJson(res, 200, { success: true, summary });
        return;
      }

      if (path === '/api/sagas/timeouts/sweep' && method === 'POST') {
        const body = await parseJsonBody<any>(req).catch(() => ({}));
        const result = await sagaEngine.expireTimedOutSagas(body?.nowIso);
        sendJson(res, 200, { success: true, ...result });
        return;
      }

      if (path === '/api/dead-letters' && method === 'GET') {
        const status = url.searchParams.get('status') as 'OPEN' | 'RESOLVED_COMPLETED' | 'RESOLVED_REFUNDED' | null;
        const records = await webhookInboxService.getDeadLetters(status || undefined);
        sendJson(res, 200, { records });
        return;
      }

      // 14. Payees: List & Create with Cooling-off
      if (path === '/api/payees' && method === 'GET') {
        const userId = url.searchParams.get('userId');
        if (!userId) {
          sendJson(res, 400, { error: 'userId query parameter required' });
          return;
        }
        const payees = await payeesService.getPayeesForUser(userId);
        sendJson(res, 200, { payees });
        return;
      }

      if (path === '/api/payees' && method === 'POST') {
        const body = await parseJsonBody<any>(req);
        try {
          const result = await payeesService.createPayee({
            userId: body.userId,
            recipientName: body.recipientName,
            accountOrAddress: body.accountOrAddress,
            bankOrVaspName: body.bankOrVaspName || 'Commercial Bank',
            rail: body.rail || 'NIP',
            currency: body.currency || 'NGN'
          });
          sendJson(res, 201, { success: true, ...result });
        } catch (err: any) {
          sendJson(res, 403, { error: err.message });
        }
        return;
      }

      // 15. Daily Reconciliation Run
      if (path === '/api/reconciliation/run' && method === 'POST') {
        const body = await parseJsonBody<any>(req);
        const providerId = body.providerId || 'yellow-card';
        const statements = body.statements || [];
        const report = await reconciliationService.runDailyReconciliation(providerId, statements, body.date);
        sendJson(res, 200, { success: true, report });
        return;
      }

      // 15b. Spending Tickets (Delegated Allowance Vouchers)
      if (path === '/api/tickets' && method === 'GET') {
        const userId = url.searchParams.get('userId');
        if (!userId) {
          sendJson(res, 400, { error: 'userId query parameter required' });
          return;
        }
        const tickets = await ticketsService.listTicketsForUser(userId);
        sendJson(res, 200, tickets);
        return;
      }

      if (path === '/api/tickets/detail' && method === 'GET') {
        const ticketId = url.searchParams.get('ticketId');
        if (!ticketId) {
          sendJson(res, 400, { error: 'ticketId query parameter required' });
          return;
        }
        const ticket = await ticketsService.getTicketById(ticketId);
        if (!ticket) {
          sendJson(res, 404, { error: 'Ticket not found' });
          return;
        }
        sendJson(res, 200, { ticket });
        return;
      }

      if (path === '/api/tickets/escrow-check' && method === 'GET') {
        const currency = (url.searchParams.get('currency') || 'NGN') as CurrencyCode;
        const invariant = await ticketsService.verifyTicketEscrowInvariant(currency);
        sendJson(res, 200, invariant);
        return;
      }

      if (path === '/api/tickets/create' && method === 'POST') {
        const body = await parseJsonBody<any>(req);
        const {
          grantorUserId,
          granteeIdentifier,
          currency,
          amountMinor,
          purpose,
          expiresInDays,
          antiScamWarningAcknowledged,
          coolingOffMinutes,
          idempotencyKey,
          pin
        } = body || {};

        if (!grantorUserId || !granteeIdentifier || !currency || !amountMinor || !purpose) {
          sendJson(res, 400, {
            error: 'grantorUserId, granteeIdentifier, currency, amountMinor, and purpose are required'
          });
          return;
        }

        if (pin) {
          const pinRes = await authService.verifyUserPinResult(grantorUserId, pin);
          if (!pinRes.verified) {
            sendJson(res, 401, { error: pinRes.error || 'Invalid PIN' });
            return;
          }
        }

        try {
          const ticket = await ticketsService.createTicket({
            grantorUserId,
            granteeIdentifier,
            currency: currency as CurrencyCode,
            amountMinor: BigInt(amountMinor),
            purpose,
            expiresInDays: expiresInDays ? Number(expiresInDays) : 7,
            antiScamWarningAcknowledged: Boolean(antiScamWarningAcknowledged),
            coolingOffMinutes: coolingOffMinutes ? Number(coolingOffMinutes) : undefined,
            idempotencyKey: idempotencyKey || `tkt_api_create_${Date.now()}`
          });
          sendJson(res, 201, { success: true, ticket });
        } catch (err: any) {
          sendJson(res, 400, { error: err.message });
        }
        return;
      }

      if (path === '/api/tickets/redeem' && method === 'POST') {
        const body = await parseJsonBody<any>(req);
        const { ticketId, granteeUserId, amountMinor, payoutMethod, destinationAccount, idempotencyKey } = body || {};
        if (!ticketId || !granteeUserId || !amountMinor) {
          sendJson(res, 400, { error: 'ticketId, granteeUserId, and amountMinor are required' });
          return;
        }
        try {
          const result = await ticketsService.redeemTicket({
            ticketId,
            granteeUserId,
            amountMinor: BigInt(amountMinor),
            payoutMethod: payoutMethod || 'INTERNAL_LEDGER',
            destinationAccount,
            idempotencyKey: idempotencyKey || `tkt_api_redeem_${Date.now()}`
          });
          sendJson(res, 200, { success: true, ...result });
        } catch (err: any) {
          sendJson(res, 400, { error: err.message });
        }
        return;
      }

      if (path === '/api/tickets/revoke' && method === 'POST') {
        const body = await parseJsonBody<any>(req);
        const { ticketId, grantorUserId, reason } = body || {};
        if (!ticketId || !grantorUserId) {
          sendJson(res, 400, { error: 'ticketId and grantorUserId are required' });
          return;
        }
        try {
          const ticket = await ticketsService.revokeTicket({
            ticketId,
            grantorUserId,
            reason
          });
          sendJson(res, 200, { success: true, ticket });
        } catch (err: any) {
          sendJson(res, 400, { error: err.message });
        }
        return;
      }

      // 15c. Recurring Mandates & Business Payroll
      if (path === '/api/mandates' && method === 'GET') {
        const userId = url.searchParams.get('userId');
        if (!userId) {
          sendJson(res, 400, { error: 'userId query parameter required' });
          return;
        }
        const mandates = await mandatesService.getUserMandates(userId);
        sendJson(res, 200, { success: true, ...mandates });
        return;
      }

      if (path === '/api/mandates/create' && method === 'POST') {
        const body = await parseJsonBody<any>(req);
        const {
          userId,
          beneficiaryIdentifier,
          currency,
          amountMinor,
          purpose,
          frequency,
          maxExecutions,
          startDate,
          pin
        } = body || {};

        if (!userId || !beneficiaryIdentifier || !currency || !amountMinor || !purpose || !frequency) {
          sendJson(res, 400, {
            error: 'userId, beneficiaryIdentifier, currency, amountMinor, purpose, and frequency are required'
          });
          return;
        }

        if (pin) {
          const pinRes = await authService.verifyUserPinResult(userId, pin);
          if (!pinRes.verified) {
            sendJson(res, 401, { error: pinRes.error || 'Invalid PIN' });
            return;
          }
        }

        try {
          const mandate = await mandatesService.createMandate({
            userId,
            beneficiaryIdentifier,
            currency: currency as CurrencyCode,
            amountMinor: BigInt(amountMinor),
            purpose,
            frequency,
            maxExecutions: maxExecutions ? Number(maxExecutions) : undefined,
            startDate
          });
          sendJson(res, 201, { success: true, mandate });
        } catch (err: any) {
          sendJson(res, 400, { error: err.message });
        }
        return;
      }

      if (path === '/api/mandates/cancel' && method === 'POST') {
        const body = await parseJsonBody<any>(req);
        const { mandateId, userId, reason } = body || {};
        if (!mandateId || !userId) {
          sendJson(res, 400, { error: 'mandateId and userId are required' });
          return;
        }
        try {
          const mandate = await mandatesService.cancelMandate(mandateId, userId, reason);
          sendJson(res, 200, { success: true, mandate });
        } catch (err: any) {
          sendJson(res, 400, { error: err.message });
        }
        return;
      }

      if (path === '/api/mandates/execute-due' && method === 'POST') {
        try {
          const result = await mandatesService.executeDueMandates();
          sendJson(res, 200, { success: true, ...result });
        } catch (err: any) {
          sendJson(res, 400, { error: err.message });
        }
        return;
      }

      if (path === '/api/payroll/batches' && method === 'GET') {
        const employerUserId = url.searchParams.get('employerUserId');
        if (!employerUserId) {
          sendJson(res, 400, { error: 'employerUserId query parameter required' });
          return;
        }
        const batches = await mandatesService.getEmployerBatches(employerUserId);
        sendJson(res, 200, { success: true, batches });
        return;
      }

      if (path === '/api/payroll/batches/detail' && method === 'GET') {
        const batchId = url.searchParams.get('batchId');
        if (!batchId) {
          sendJson(res, 400, { error: 'batchId query parameter required' });
          return;
        }
        const batch = await mandatesService.getPayrollBatchById(batchId);
        if (!batch) {
          sendJson(res, 404, { error: 'Payroll batch not found' });
          return;
        }
        sendJson(res, 200, { success: true, batch });
        return;
      }

      if (path === '/api/payroll/create' && method === 'POST') {
        const body = await parseJsonBody<any>(req);
        const { employerUserId, title, currency, items, pin } = body || {};
        if (!employerUserId || !title || !currency || !items || !Array.isArray(items)) {
          sendJson(res, 400, {
            error: 'employerUserId, title, currency, and items array are required'
          });
          return;
        }

        if (pin) {
          const pinRes = await authService.verifyUserPinResult(employerUserId, pin);
          if (!pinRes.verified) {
            sendJson(res, 401, { error: pinRes.error || 'Invalid PIN' });
            return;
          }
        }

        try {
          const batch = await mandatesService.createPayrollBatch({
            employerUserId,
            title,
            currency: currency as CurrencyCode,
            items: items.map((it: any) => ({
              employeeIdentifier: it.employeeIdentifier,
              amountMinor: BigInt(it.amountMinor),
              currency: (it.currency || currency) as CurrencyCode,
              designation: it.designation
            }))
          });
          sendJson(res, 201, { success: true, batch });
        } catch (err: any) {
          sendJson(res, 400, { error: err.message });
        }
        return;
      }

      if (path === '/api/payroll/execute' && method === 'POST') {
        const body = await parseJsonBody<any>(req);
        const { batchId, employerUserId, pin, idempotencyKey } = body || {};
        if (!batchId) {
          sendJson(res, 400, { error: 'batchId is required' });
          return;
        }

        if (employerUserId && pin) {
          const pinRes = await authService.verifyUserPinResult(employerUserId, pin);
          if (!pinRes.verified) {
            sendJson(res, 401, { error: pinRes.error || 'Invalid PIN' });
            return;
          }
        }

        try {
          const result = await mandatesService.executePayrollBatch(batchId, idempotencyKey);
          sendJson(res, 200, { success: true, ...result });
        } catch (err: any) {
          sendJson(res, 400, { error: err.message });
        }
        return;
      }

      // 16. Cards (LABS Feature Flag — OFF by default)
      if (path.startsWith('/api/cards')) {
        if (!isLabsEnabled()) {
          sendJson(res, 403, { error: 'LABS_DISABLED: Simulated cards (burner / SIM eSE) are behind ENABLE_LABS=false by default.' });
          return;
        }

        if (path === '/api/cards' && method === 'GET') {
          const userId = url.searchParams.get('userId');
          if (!userId) {
            sendJson(res, 400, { error: 'userId query parameter required' });
            return;
          }
          const cards = cardService.getCardsForUser(userId);
          sendJson(res, 200, { cards });
          return;
        }

        if (path === '/api/cards/create' && method === 'POST') {
          const body = await parseJsonBody<any>(req);
          try {
            const card = await cardService.createCard({
              userId: body.userId,
              cardType: body.cardType || 'ONE_TIME_BURNER',
              cardholderName: body.cardholderName,
              linkedCurrency: body.linkedCurrency || 'NGN',
              spendLimitMinor: body.spendLimitMinor ? BigInt(body.spendLimitMinor) : undefined
            });
            sendJson(res, 201, { success: true, card });
          } catch (err: any) {
            sendJson(res, 400, { error: err.message });
          }
          return;
        }

        if (path === '/api/cards/authorize' && method === 'POST') {
          const body = await parseJsonBody<any>(req);
          const result = await cardService.processAuthorization(
            body.cardId,
            BigInt(body.amountMinor),
            body.merchantName || 'Merchant Payment',
            body.idempotencyKey
          );
          sendJson(res, result.approved ? 200 : 402, result);
          return;
        }

        if (path === '/api/cards/freeze' && method === 'POST') {
          const body = await parseJsonBody<any>(req);
          const card = cardService.freezeCard(body.cardId);
          sendJson(res, 200, { success: true, card });
          return;
        }

        if (path === '/api/cards/unfreeze' && method === 'POST') {
          const body = await parseJsonBody<any>(req);
          const card = cardService.unfreezeCard(body.cardId);
          sendJson(res, 200, { success: true, card });
          return;
        }
      }

      // 17. Markets (Baskets illustrative; Options & Trading behind LABS Feature Flag)
      if (path === '/api/markets/quotes' && method === 'GET') {
        const quotes = marketService.getAllQuotes();
        sendJson(res, 200, { quotes, simulated: true });
        return;
      }

      if (path === '/api/markets/options' && method === 'GET') {
        if (!isLabsEnabled()) {
          sendJson(res, 403, { error: 'LABS_DISABLED: Options chain & Greeks are disabled by default behind ENABLE_LABS=false.' });
          return;
        }
        const underlying = url.searchParams.get('underlying') || 'AAPL';
        const chain = marketService.getOptionChain(underlying);
        sendJson(res, 200, { underlying, chain, simulated: true });
        return;
      }

      if (path === '/api/markets/baskets' && method === 'GET') {
        const baskets = marketService.getSimpleBaskets();
        sendJson(res, 200, { baskets, simulated: true });
        return;
      }

      if (path === '/api/markets/order' && method === 'POST') {
        if (!isLabsEnabled()) {
          sendJson(res, 403, { error: 'LABS_DISABLED: Simulated trading execution is disabled by default behind ENABLE_LABS=false.' });
          return;
        }
        const body = await parseJsonBody<any>(req);
        try {
          const order = await marketService.placeOrder({
            userId: body.userId,
            symbol: body.symbol,
            assetType: body.assetType || 'US_STOCK',
            side: body.side || 'BUY',
            orderType: body.orderType || 'MARKET',
            quantity: Number(body.quantity) || 1,
            currency: body.currency || 'USD'
          });
          sendJson(res, 201, { success: true, order });
        } catch (err: any) {
          sendJson(res, 400, { error: err.message });
        }
        return;
      }

      // 18. Tax Engine & W-8BEN Reports (LABS Feature Flag — OFF by default)
      if (path.startsWith('/api/tax')) {
        if (!isLabsEnabled()) {
          sendJson(res, 403, { error: 'LABS_DISABLED: Simulated W-8BEN tax withholding & FIFO folio are disabled by default behind ENABLE_LABS=false.' });
          return;
        }

        if (path === '/api/tax/report' && method === 'GET') {
          const userId = url.searchParams.get('userId');
          const year = Number(url.searchParams.get('year')) || new Date().getFullYear();
          if (!userId) {
            sendJson(res, 400, { error: 'userId query parameter required' });
            return;
          }
          const report = taxService.getAnnualTaxReport(userId, year);
          sendJson(res, 200, { report });
          return;
        }

        if (path === '/api/tax/disposals' && method === 'GET') {
          const userId = url.searchParams.get('userId');
          if (!userId) {
            sendJson(res, 400, { error: 'userId query parameter required' });
            return;
          }
          const disposals = taxService.getDisposalsForUser(userId);
          sendJson(res, 200, { disposals });
          return;
        }
      }

      // 19. AI Gateway (BYOK disabled by default per Gate 0 privacy audit)
      if (path === '/api/ai/config' && method === 'GET') {
        const userId = url.searchParams.get('userId');
        if (!userId) {
          sendJson(res, 400, { error: 'userId query parameter required' });
          return;
        }
        const config = aiGatewayService.getUserConfig(userId);
        sendJson(res, 200, { config });
        return;
      }

      if (path === '/api/ai/config' && method === 'POST') {
        if (!isByokAiEnabled()) {
          sendJson(res, 403, {
            error: 'BYOK_DISABLED: External user-supplied AI keys are disabled by default for privacy (set ENABLE_BYOK_AI=true to enable).'
          });
          return;
        }
        const body = await parseJsonBody<any>(req);
        try {
          const config = await aiGatewayService.setUserConfig(body.userId, {
            provider: body.provider,
            apiKey: body.apiKey,
            preferredModel: body.preferredModel,
            temperature: body.temperature
          });
          sendJson(res, 200, { success: true, config });
        } catch (err: any) {
          sendJson(res, 400, { error: err.message });
        }
        return;
      }

      // 19. Multi-Chain & Embedded Crypto Wallets
      if (path === '/api/wallets' && method === 'GET') {
        const userId = url.searchParams.get('userId');
        if (!userId) {
          sendJson(res, 400, { error: 'userId query parameter required' });
          return;
        }
        try {
          const wallets = await walletService.getWalletsForUser(userId);
          const summary = await walletService.getWalletBalancesSummary(userId);
          sendJson(res, 200, { success: true, wallets, summary });
        } catch (err: any) {
          sendJson(res, 400, { error: err.message });
        }
        return;
      }

      if (path === '/api/wallets/create' && method === 'POST') {
        const body = await parseJsonBody<any>(req);
        const { userId, label } = body || {};
        if (!userId) {
          sendJson(res, 400, { error: 'userId is required' });
          return;
        }
        try {
          const wallet = await walletService.createEmbeddedSubWallet(userId, label);
          sendJson(res, 201, { success: true, wallet });
        } catch (err: any) {
          sendJson(res, 400, { error: err.message });
        }
        return;
      }

      if (path === '/api/wallets/import' && method === 'POST') {
        const body = await parseJsonBody<any>(req);
        const { userId, privateKeyOrSeed, label, chainType } = body || {};
        if (!userId || !privateKeyOrSeed) {
          sendJson(res, 400, { error: 'userId and privateKeyOrSeed are required' });
          return;
        }
        try {
          const wallet = await walletService.importWalletKey(userId, {
            privateKeyOrSeed,
            label,
            chainType
          });
          sendJson(res, 201, { success: true, wallet });
        } catch (err: any) {
          sendJson(res, 400, { error: err.message });
        }
        return;
      }

      if (path === '/api/wallets/connect' && method === 'POST') {
        const body = await parseJsonBody<any>(req);
        const { userId, address, chainType, label } = body || {};
        if (!userId || !address) {
          sendJson(res, 400, { error: 'userId and address are required' });
          return;
        }
        try {
          const wallet = await walletService.connectExternalWallet(userId, {
            address,
            chainType,
            label
          });
          sendJson(res, 201, { success: true, wallet });
        } catch (err: any) {
          sendJson(res, 400, { error: err.message });
        }
        return;
      }

      if (path === '/api/wallets/resolve' && method === 'GET') {
        const identifier = url.searchParams.get('identifier') || url.searchParams.get('q');
        if (!identifier) {
          sendJson(res, 400, { error: 'identifier query parameter required' });
          return;
        }
        try {
          const resolved = await walletService.resolveRecipientWallet(identifier);
          if (!resolved) {
            sendJson(res, 404, { error: `Recipient "${identifier}" not found` });
            return;
          }
          sendJson(res, 200, { success: true, recipient: resolved });
        } catch (err: any) {
          sendJson(res, 400, { error: err.message });
        }
        return;
      }

      // Not found
      sendJson(res, 404, { error: `Endpoint ${method} ${path} not found` });
    } catch (err: unknown) {
      if (err instanceof HttpError) {
        sendJson(res, err.statusCode, { error: err.message });
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error: msg });
    }
  });
}

export async function seedDefaultDemoUsers(): Promise<void> {
  const demos: Array<{
    email: string;
    phone: string;
    fullName: string;
    username: string;
    accountNumber: string;
    pin: string;
    country: string;
    deposit?: { amountMinor: string; currency: CurrencyCode } | null;
  }> = [
    {
      email: 'folake@trainsact.com',
      phone: '+2348012345678',
      fullName: 'Folake Babatunde',
      username: 'folake',
      accountNumber: '3020001001',
      pin: '1234',
      country: 'NG',
      deposit: { amountMinor: '50000000', currency: 'NGN' }
    },
    {
      email: 'amaka@trainsact.com',
      phone: '+2348029876543',
      fullName: 'Amaka Okafor',
      username: 'amaka',
      accountNumber: '3020001002',
      pin: '1234',
      country: 'NG',
      deposit: { amountMinor: '25000', currency: 'USDC' }
    },
    {
      email: 'kwame@trainsact.com',
      phone: '+233241234567',
      fullName: 'Kwame Mensah',
      username: 'kwame',
      accountNumber: '3020001003',
      pin: '1234',
      country: 'GH',
      deposit: { amountMinor: '500000', currency: 'GHS' }
    },
    {
      email: 'tobi@trainsact.com',
      phone: '+2348011223344',
      fullName: 'Tobi Adewale',
      username: 'tobi',
      accountNumber: '3020001004',
      pin: '1234',
      country: 'NG',
      deposit: null
    },
    {
      email: 'ogumekpo@trainsact.com',
      phone: '+2348055667788',
      fullName: 'Odumodu Ogumekpo',
      username: 'ogumekpo',
      accountNumber: '3020001005',
      pin: '1234',
      country: 'NG',
      deposit: { amountMinor: '15000000', currency: 'NGN' }
    },
    {
      email: 'frank@trainsact.com',
      phone: '+2348077889900',
      fullName: 'Frank Okonjo',
      username: 'frank',
      accountNumber: '3020001006',
      pin: '1234',
      country: 'NG',
      deposit: { amountMinor: '5000', currency: 'USDC' }
    }
  ];

  for (const d of demos) {
    try {
      let existing = await authService.getUserByEmail(d.email);
      if (!existing) {
        existing = await authService.createUser({
          email: d.email,
          phone: d.phone,
          fullName: d.fullName,
          username: d.username,
          accountNumber: d.accountNumber,
          pin: d.pin,
          country: d.country
        });
        if (d.deposit) {
          const acc = await ledgerService.getUserAccount(existing.id, d.deposit.currency);
          const reserve = await ledgerService.getSystemAccount('SETTLEMENT', d.deposit.currency);
          await ledgerService.postTransaction({
            idempotencyKey: `seed_deposit_${existing.id}_${d.deposit.currency}`,
            reference: `SEED-${existing.username.toUpperCase()}`,
            description: `Initial Seed Balance for ${d.fullName}`,
            entries: [
              {
                accountId: acc.id,
                entryType: 'DEBIT',
                amountMinor: BigInt(d.deposit.amountMinor),
                currency: d.deposit.currency,
                description: 'Seed deposit'
              },
              {
                accountId: reserve.id,
                entryType: 'CREDIT',
                amountMinor: BigInt(d.deposit.amountMinor),
                currency: d.deposit.currency,
                description: 'Seed settlement'
              }
            ]
          });
        }
      }
    } catch {
      // Ignore if user already seeded or parallel run
    }
  }
}

// Start standalone server when executed directly
if (process.argv[1]?.endsWith('server.ts')) {
  assertProductionReadiness();
  const PORT = Number(process.env.PORT) || 3001;
  initDatabase()
    .then(async () => {
      if (shouldSeedDemoData()) {
        await seedDefaultDemoUsers();
      }
      const server = createApiServer();
      server.listen(PORT, () => {
        const info = getDatabaseEngineInfo();
        console.log(`🚀 trAInsact API Server running on http://localhost:${PORT} (DB: ${info.mode})`);
      });
    })
    .catch((err) => {
      console.error('Failed to boot trAInsact database:', err);
      process.exit(1);
    });
}
