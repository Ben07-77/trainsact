import { randomUUID } from 'node:crypto';
import type {
  User,
  KycTier,
  CurrencyCode,
  TierLimit,
  SanctionsCheckResult,
  AuditLogRecord
} from '../../../../../packages/shared/src/types/index.ts';
import { sha256Hash } from '../../../../../packages/shared/src/crypto.ts';
import { formatCurrency } from '../../../../../packages/shared/src/currency.ts';
import { db } from '../../db/store.ts';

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

export class ComplianceService {
  /**
   * Checks whether a transaction amount is within the user's KYC tier limits.
   */
  checkLimits(user: User, amountMinor: bigint, currency: CurrencyCode): { allowed: boolean; reason?: string } {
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

    // Daily volume calculation from journal entries for today
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);

    let todayDebitTotal = 0n;
    for (const entry of db.journalEntries) {
      if (entry.currency === currency && entry.entryType === 'CREDIT') {
        const entryTime = new Date(entry.createdAt).getTime();
        if (entryTime >= startOfDay.getTime()) {
          todayDebitTotal += entry.amountMinor;
        }
      }
    }

    if (todayDebitTotal + amountMinor > limits.dailyMax) {
      return {
        allowed: false,
        reason: `Transaction would exceed your Tier ${user.kycTier} daily limit of ${formatCurrency(limits.dailyMax, currency)}. Today's spent: ${formatCurrency(todayDebitTotal, currency)}. Please upgrade your KYC.`
      };
    }

    return { allowed: true };
  }

  /**
   * Screens counterparty details or addresses against sanctions and PEP blacklists.
   */
  screenSanctions(nameOrEntity: string): SanctionsCheckResult {
    const normalized = nameOrEntity.toUpperCase().trim();
    const isSanctioned = SANCTIONED_NAMES.some(s => normalized.includes(s));

    if (isSanctioned) {
      return {
        passed: false,
        score: 0.99,
        matchedName: normalized,
        reason: 'Potential match with OFAC / PEP Designated Sanctions list'
      };
    }

    return {
      passed: true,
      score: 0.01
    };
  }

  /**
   * Appends an immutable audit record with a cryptographic payload hash.
   */
  recordAudit(
    actorType: 'USER' | 'SYSTEM' | 'AI_AGENT',
    actorId: string,
    action: string,
    entityType: string,
    entityId: string,
    details: Record<string, unknown>,
    ipAddress?: string
  ): AuditLogRecord {
    const payloadHash = sha256Hash(details);
    const record: AuditLogRecord = {
      id: `aud_${randomUUID()}`,
      actorType,
      actorId,
      action,
      entityType,
      entityId,
      payloadHash,
      details,
      ipAddress: ipAddress || '127.0.0.1',
      timestamp: new Date().toISOString()
    };

    db.auditLogs.push(record);
    return record;
  }

  getAuditLogs(): AuditLogRecord[] {
    return [...db.auditLogs];
  }
}

export const complianceService = new ComplianceService();
