import { randomUUID } from 'node:crypto';
import type {
  User,
  KycTier,
  CurrencyCode,
  SanctionsCheckResult,
  AuditLogRecord
} from '../../../../../packages/shared/src/types/index.ts';
import { sha256Hash, safeJsonStringify } from '../../../../../packages/shared/src/crypto.ts';
import { formatCurrency } from '../../../../../packages/shared/src/currency.ts';
import { getDb, sql } from '../../db/kysely.ts';

export const TIER_LIMITS: Record<KycTier, { singleMax: bigint; dailyMax: bigint }> = {
  0: { singleMax: 0n, dailyMax: 0n },
  1: { singleMax: 5_000_000n, dailyMax: 10_000_000n }, // Tier 1: ₦50,000 single / ₦100,000 daily
  2: { singleMax: 100_000_000n, dailyMax: 500_000_000n }, // Tier 2: ₦1,000,000 single / ₦5,000,000 daily
  3: { singleMax: 2_000_000_000n, dailyMax: 10_000_000_000n } // Tier 3: ₦20,000,000 single / ₦100,000,000 daily
};

// Simulated Sanctioned or Prohibited Entities (OFAC/PEP mock)
const SANCTIONED_NAMES = [
  'VLADIMIR LAZAREV',
  'TORNADO CASH',
  'LAZARUS GROUP',
  'DARKNET ESCROW'
];

function computeLevenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      if (a[i - 1] === b[j - 1]) {
        dp[i][j] = dp[i - 1][j - 1];
      } else {
        dp[i][j] = 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
      }
    }
  }
  return dp[m][n];
}

export class ComplianceService {
  /**
   * Checks whether a transaction amount is within the user's KYC tier single and daily limits (SQL-backed).
   */
  async checkLimits(
    user: User,
    amountMinor: bigint,
    currency: CurrencyCode
  ): Promise<{ allowed: boolean; reason?: string }> {
    const limits = TIER_LIMITS[user.kycTier];
    if (!limits) {
      return { allowed: false, reason: 'Invalid KYC tier configuration' };
    }

    if (amountMinor > limits.singleMax) {
      return {
        allowed: false,
        reason: `Amount ${formatCurrency(amountMinor, currency)} exceeds your Tier ${user.kycTier} single-transaction limit of ${formatCurrency(limits.singleMax, currency)}. Please upgrade your KYC verification to increase your limit.`
      };
    }

    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);

    const db = await getDb();
    const row = await db
      .selectFrom('ledger_entries as le')
      .innerJoin('accounts as a', 'a.id', 'le.account_id')
      .select(sql<string>`COALESCE(SUM(le.amount_minor), 0)::text`.as('total'))
      .where('a.user_id', '=', user.id)
      .where('a.type', '=', 'ASSET')
      .where('le.currency', '=', currency)
      .where('le.entry_type', '=', 'CREDIT')
      .where('le.created_at', '>=', startOfDay.toISOString())
      .executeTakeFirst();

    const todayDebitTotal = BigInt(row?.total || '0');

    if (todayDebitTotal + amountMinor > limits.dailyMax) {
      return {
        allowed: false,
        reason: `Transaction would exceed your Tier ${user.kycTier} daily limit of ${formatCurrency(limits.dailyMax, currency)}. Today's spent: ${formatCurrency(todayDebitTotal, currency)}. Please upgrade your KYC.`
      };
    }

    return { allowed: true };
  }

  screenSanctions(nameOrEntity: string): SanctionsCheckResult {
    const normalized = nameOrEntity.toUpperCase().trim();

    for (const sanctioned of SANCTIONED_NAMES) {
      if (normalized.includes(sanctioned) || sanctioned.includes(normalized)) {
        return {
          passed: false,
          score: 0.99,
          matchedName: sanctioned,
          fuzzyDistance: 0,
          reason: `Exact or substring match with OFAC / PEP Designated Sanctions list: ${sanctioned}`
        };
      }

      const distance = computeLevenshtein(normalized, sanctioned);
      if (distance <= 2 && Math.abs(normalized.length - sanctioned.length) <= 2) {
        return {
          passed: false,
          score: 0.85,
          matchedName: sanctioned,
          fuzzyDistance: distance,
          reason: `Fuzzy phonetic / typographical match with OFAC Sanctions list: ${sanctioned} (edit distance: ${distance})`
        };
      }
    }

    return {
      passed: true,
      score: 0.01
    };
  }

  async recordAudit(
    actorType: 'USER' | 'SYSTEM' | 'AI_AGENT',
    actorId: string,
    action: string,
    entityType: string,
    entityId: string,
    details: Record<string, unknown>,
    ipAddress?: string
  ): Promise<AuditLogRecord> {
    const payloadHash = sha256Hash(details);
    const id = `aud_${randomUUID()}`;
    const timestamp = new Date().toISOString();
    const record: AuditLogRecord = {
      id,
      actorType,
      actorId,
      action,
      entityType,
      entityId,
      payloadHash,
      details,
      ipAddress: ipAddress || '127.0.0.1',
      timestamp
    };

    const db = await getDb();
    await db
      .insertInto('audit_logs')
      .values({
        id,
        actor_type: actorType,
        actor_id: actorId,
        action,
        entity_type: entityType,
        entity_id: entityId,
        payload_hash: payloadHash,
        details: safeJsonStringify(details),
        ip_address: record.ipAddress,
        timestamp
      })
      .execute();

    return record;
  }

  async getAuditLogs(): Promise<AuditLogRecord[]> {
    const db = await getDb();
    const rows = await db
      .selectFrom('audit_logs')
      .selectAll()
      .orderBy('timestamp', 'desc')
      .execute();

    return rows.map((r) => ({
      id: r.id,
      actorType: r.actor_type as 'USER' | 'SYSTEM' | 'AI_AGENT',
      actorId: r.actor_id,
      action: r.action,
      entityType: r.entity_type,
      entityId: r.entity_id,
      payloadHash: r.payload_hash,
      details: typeof r.details === 'string' ? JSON.parse(r.details) : ((r.details as Record<string, unknown>) || {}),
      ipAddress: r.ip_address || undefined,
      timestamp: new Date(r.timestamp).toISOString()
    }));
  }
}

export const complianceService = new ComplianceService();
