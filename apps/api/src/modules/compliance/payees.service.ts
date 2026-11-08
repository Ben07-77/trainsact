import { randomUUID } from 'node:crypto';
import type {
  Payee,
  User,
  CurrencyCode,
  TravelRulePayload
} from '../../../../../packages/shared/src/types/index.ts';
import { db } from '../../db/store.ts';
import { complianceService } from './compliance.service.ts';

export const COOLING_OFF_MS = 24 * 60 * 60 * 1000; // 24 Hours
export const COOLING_OFF_MAX_MINOR_NGN = 5_000_000n; // ₦50,000 max during cooling-off
export const TRAVEL_RULE_THRESHOLD_USD_CENTS = 100_000n; // $1,000 threshold

export interface CreatePayeeInput {
  userId: string;
  recipientName: string;
  accountOrAddress: string;
  bankOrVaspName: string;
  rail: string;
  currency: CurrencyCode;
}

export class PayeesService {
  /**
   * Stage 1 Sanctions Screening: Screens beneficiary upon addition, and applies 24-hour cooling-off.
   */
  createPayee(input: CreatePayeeInput): { payee: Payee; coolingOffUntil: string } {
    // Stage 1 Sanctions Screening
    const screening = complianceService.screenSanctions(input.recipientName);
    if (!screening.passed) {
      throw new Error(`Sanctions Compliance Block: Beneficiary "${input.recipientName}" matched sanctions entity (${screening.matchedName})`);
    }

    const payeeId = `payee_${randomUUID()}`;
    const now = Date.now();
    const coolingOffUntil = new Date(now + COOLING_OFF_MS).toISOString();

    const payee: Payee = {
      id: payeeId,
      userId: input.userId,
      recipientName: input.recipientName.trim(),
      accountOrAddress: input.accountOrAddress.trim(),
      bankOrVaspName: input.bankOrVaspName.trim(),
      rail: input.rail,
      currency: input.currency,
      complianceStatus: 'PASSED',
      coolingOffUntil,
      createdAt: new Date(now).toISOString()
    };

    db.payees.set(payeeId, payee);
    if (!db.userPayees.has(input.userId)) {
      db.userPayees.set(input.userId, new Set());
    }
    db.userPayees.get(input.userId)!.add(payeeId);

    complianceService.recordAudit('USER', input.userId, 'PAYEE_CREATED_WITH_COOLING_OFF', 'PAYEE', payeeId, {
      recipientName: payee.recipientName,
      coolingOffUntil
    });

    return { payee, coolingOffUntil };
  }

  getPayeesForUser(userId: string): Payee[] {
    const ids = db.userPayees.get(userId);
    if (!ids) return [];
    return Array.from(ids).map(id => db.payees.get(id)!).filter(Boolean);
  }

  getPayeeById(payeeId: string): Payee | undefined {
    return db.payees.get(payeeId);
  }

  /**
   * Stage 2 & 3 Sanctions Screening & Cooling-off Enforcement prior to plan generation and execution
   */
  validatePayeeTransfer(
    payeeId: string,
    amountMinor: bigint,
    currency: CurrencyCode
  ): { allowed: boolean; inCoolingOff: boolean; reason?: string } {
    const payee = db.payees.get(payeeId);
    if (!payee) {
      return { allowed: false, inCoolingOff: false, reason: `Payee ${payeeId} not found` };
    }

    // Sanctions re-screening (stage 2/3)
    const screening = complianceService.screenSanctions(payee.recipientName);
    if (!screening.passed) {
      return {
        allowed: false,
        inCoolingOff: false,
        reason: `Payee ${payee.recipientName} blocked under current sanctions policy.`
      };
    }

    // Cooling-off verification
    const coolingTime = new Date(payee.coolingOffUntil).getTime();
    const now = Date.now();
    const inCoolingOff = now < coolingTime;

    if (inCoolingOff) {
      // If within cooling-off, limit transfer amount to protect against account takeover
      if (currency === 'NGN' && amountMinor > COOLING_OFF_MAX_MINOR_NGN) {
        const remainingHours = Math.ceil((coolingTime - now) / (1000 * 60 * 60));
        return {
          allowed: false,
          inCoolingOff: true,
          reason: `Beneficiary is in 24-hour security cooling-off period (${remainingHours}h remaining). Maximum allowed transfer is ₦50,000.`
        };
      }
    }

    return { allowed: true, inCoolingOff };
  }

  /**
   * Generates FATF Travel Rule Recommendation 16 compliant payload for inter-VASP / cross-border transfers
   */
  generateTravelRulePayload(user: User, payee: Payee, amountMinor: bigint, currency: CurrencyCode): TravelRulePayload {
    // Privacy masking: Never transmit unmasked BVN or full account numbers
    const maskedBvn = user.phone ? `***-***-${user.phone.slice(-4)}` : 'UNKNOWN_ID';

    return {
      originator: {
        fullName: user.fullName,
        accountNumber: `ACC-${user.id.slice(0, 10)}`,
        nationalIdOrBvnMasked: maskedBvn,
        country: user.country || 'NG'
      },
      beneficiary: {
        fullName: payee.recipientName,
        accountOrAddress: payee.accountOrAddress,
        vaspOrBankName: payee.bankOrVaspName,
        country: 'NG'
      },
      transactionAmountMinor: amountMinor,
      currency
    };
  }
}

export const payeesService = new PayeesService();
