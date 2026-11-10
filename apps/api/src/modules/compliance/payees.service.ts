import { randomUUID } from 'node:crypto';
import type {
  Payee,
  User,
  CurrencyCode,
  TravelRulePayload
} from '../../../../../packages/shared/src/types/index.ts';
import { getDb } from '../../db/kysely.ts';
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
  private mapRow(r: any): Payee {
    return {
      id: r.id,
      userId: r.user_id,
      recipientName: r.recipient_name,
      accountOrAddress: r.account_or_address,
      bankOrVaspName: r.bank_or_vasp_name,
      rail: r.rail,
      currency: r.currency as CurrencyCode,
      complianceStatus: r.compliance_status as 'PASSED' | 'BLOCKED',
      coolingOffUntil: new Date(r.cooling_off_until).toISOString(),
      createdAt: new Date(r.created_at).toISOString()
    };
  }

  async createPayee(input: CreatePayeeInput): Promise<{ payee: Payee; coolingOffUntil: string }> {
    const screening = complianceService.screenSanctions(input.recipientName);
    if (!screening.passed) {
      throw new Error(
        `Sanctions Compliance Block: Beneficiary "${input.recipientName}" matched sanctions entity (${screening.matchedName})`
      );
    }

    const payeeId = `payee_${randomUUID()}`;
    const now = Date.now();
    const createdAt = new Date(now).toISOString();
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
      createdAt
    };

    const db = await getDb();
    await db
      .insertInto('payees')
      .values({
        id: payee.id,
        user_id: payee.userId,
        recipient_name: payee.recipientName,
        account_or_address: payee.accountOrAddress,
        bank_or_vasp_name: payee.bankOrVaspName,
        rail: payee.rail,
        currency: payee.currency,
        compliance_status: payee.complianceStatus,
        cooling_off_until: coolingOffUntil,
        created_at: createdAt
      })
      .execute();

    await complianceService.recordAudit(
      'USER',
      input.userId,
      'PAYEE_CREATED_WITH_COOLING_OFF',
      'PAYEE',
      payeeId,
      {
        recipientName: payee.recipientName,
        coolingOffUntil
      }
    );

    return { payee, coolingOffUntil };
  }

  async getPayeesForUser(userId: string): Promise<Payee[]> {
    const db = await getDb();
    const rows = await db
      .selectFrom('payees')
      .selectAll()
      .where('user_id', '=', userId)
      .orderBy('created_at', 'desc')
      .execute();
    return rows.map((r) => this.mapRow(r));
  }

  async getPayeeById(payeeId: string): Promise<Payee | undefined> {
    const db = await getDb();
    const row = await db
      .selectFrom('payees')
      .selectAll()
      .where('id', '=', payeeId)
      .executeTakeFirst();
    return row ? this.mapRow(row) : undefined;
  }

  async validatePayeeTransfer(
    payeeId: string,
    amountMinor: bigint,
    currency: CurrencyCode
  ): Promise<{ allowed: boolean; inCoolingOff: boolean; reason?: string }> {
    const payee = await this.getPayeeById(payeeId);
    if (!payee) {
      return { allowed: false, inCoolingOff: false, reason: `Payee ${payeeId} not found` };
    }

    const screening = complianceService.screenSanctions(payee.recipientName);
    if (!screening.passed) {
      return {
        allowed: false,
        inCoolingOff: false,
        reason: `Payee ${payee.recipientName} blocked under current sanctions policy.`
      };
    }

    const coolingTime = new Date(payee.coolingOffUntil).getTime();
    const now = Date.now();
    const inCoolingOff = now < coolingTime;

    if (inCoolingOff && currency === 'NGN' && amountMinor > COOLING_OFF_MAX_MINOR_NGN) {
      const remainingHours = Math.ceil((coolingTime - now) / (1000 * 60 * 60));
      return {
        allowed: false,
        inCoolingOff: true,
        reason: `Beneficiary is in 24-hour security cooling-off period (${remainingHours}h remaining). Maximum allowed transfer is ₦50,000.`
      };
    }

    return { allowed: true, inCoolingOff };
  }

  generateTravelRulePayload(
    user: User,
    payee: Payee,
    amountMinor: bigint,
    currency: CurrencyCode
  ): TravelRulePayload {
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
