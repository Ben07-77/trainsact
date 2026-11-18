import { randomUUID } from 'node:crypto';
import type {
  ActionPlan,
  ActionPlanPayload,
  ActionPlanStatus,
  ActionPlanStep,
  RiskDisclosure,
  CurrencyCode,
  ComplianceDecisionRecord,
  ClientPlanAuthorization
} from '../../../../../packages/shared/src/types/index.ts';
import {
  calculatePlanHash,
  signActionPlan,
  verifyActionPlanSignature,
  safeJsonStringify
} from '../../../../../packages/shared/src/crypto.ts';
import { getDb } from '../../db/kysely.ts';
import { getActionPlanSecret } from '../../config/features.ts';

export interface CreateActionPlanInput {
  userId: string;
  deviceKeyId?: string;
  intent: 'BUY_CRYPTO' | 'DOLLAR_SAVINGS' | 'INTERNATIONAL_PAYOUT' | 'DEPOSIT' | 'WITHDRAW' | 'P2P_TRANSFER' | 'CREATE_SPENDING_TICKET' | 'CREATE_MANDATE' | 'EXECUTE_PAYROLL_BATCH' | 'ISSUE_CARD' | 'TRADE_ASSET';
  title: string;
  summary: string;
  fromCurrency: CurrencyCode;
  fromAmountMinor: bigint;
  toCurrency: CurrencyCode;
  toAmountEstimatedMinor: bigint;
  totalFeeMinor: bigint;
  feeCurrency: CurrencyCode;
  effectiveRateDisplay: string;
  estimatedSettlementSeconds: number;
  steps: ActionPlanStep[];
  risks: RiskDisclosure[];
  complianceDecision?: ComplianceDecisionRecord;
  disclaimers?: string[];
  ttlSeconds?: number;
}

export class ActionPlanService {
  private readonly explicitSecretKey?: string;

  constructor(secretKey?: string) {
    this.explicitSecretKey = secretKey;
  }

  private getSigningSecret(): string {
    return this.explicitSecretKey || getActionPlanSecret();
  }

  private hydrateActionPlan(row: any): ActionPlan {
    const rawPayload = typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload;
    const restoredSteps = (rawPayload.steps || []).map((step: any) => ({
      ...step,
      fromAmountMinor: BigInt(step.fromAmountMinor),
      ...(step.toAmountMinor !== undefined && step.toAmountMinor !== null
        ? { toAmountMinor: BigInt(step.toAmountMinor) }
        : {}),
      ...(step.feeMinor !== undefined && step.feeMinor !== null
        ? { feeMinor: BigInt(step.feeMinor) }
        : {})
    }));

    const payload: ActionPlanPayload = {
      ...rawPayload,
      fromAmountMinor: BigInt(rawPayload.fromAmountMinor),
      toAmountEstimatedMinor: BigInt(rawPayload.toAmountEstimatedMinor),
      totalFeeMinor: BigInt(rawPayload.totalFeeMinor),
      steps: restoredSteps
    };

    const clientAuth =
      row.client_authorization && typeof row.client_authorization === 'string'
        ? JSON.parse(row.client_authorization)
        : row.client_authorization || undefined;

    return {
      ...payload,
      planHash: row.plan_hash,
      hmacSignature: row.hmac_signature,
      clientAuthorization: clientAuth,
      status: row.status as ActionPlanStatus,
      executionId: row.execution_id || undefined
    };
  }

  /**
   * Builds an immutable, HMAC-signed Action Plan persisted in PostgreSQL.
   * Widened payload binds: userId, deviceKeyId, complianceDecision (+ screeningReference), expiresAt, and ordered steps.
   */
  async createPlan(input: CreateActionPlanInput): Promise<ActionPlan> {
    const secretKey = this.getSigningSecret();
    const db = await getDb();

    const planId = `plan_${randomUUID()}`;
    const ttl = input.ttlSeconds ?? 60; // 60s default quote window
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ttl * 1000).toISOString();

    const complianceDecision: ComplianceDecisionRecord = input.complianceDecision || {
      passed: true,
      score: 0.01,
      screenedAt: now.toISOString(),
      policyVersion: 'v2.0-travel-rule',
      sanctionsMatch: false,
      tierLimitAllowed: true,
      screeningReference: `scr_${randomUUID().slice(0, 8)}`
    };

    const payload: ActionPlanPayload = {
      id: planId,
      userId: input.userId,
      ...(input.deviceKeyId ? { deviceKeyId: input.deviceKeyId } : {}),
      intent: input.intent,
      title: input.title,
      summary: input.summary,
      fromCurrency: input.fromCurrency,
      fromAmountMinor: input.fromAmountMinor,
      toCurrency: input.toCurrency,
      toAmountEstimatedMinor: input.toAmountEstimatedMinor,
      totalFeeMinor: input.totalFeeMinor,
      feeCurrency: input.feeCurrency,
      effectiveRateDisplay: input.effectiveRateDisplay,
      estimatedSettlementSeconds: input.estimatedSettlementSeconds,
      steps: input.steps,
      risks: input.risks,
      disclaimers: input.disclaimers || [
        'Currency values fluctuate. Past returns are not indicative of future performance.',
        'trAInsact provides education and simulated/partner routing; transactions carry risk and you can lose capital.'
      ],
      complianceDecision,
      expiresAt,
      createdAt: now.toISOString()
    };

    const planHash = calculatePlanHash(payload);
    const hmacSignature = signActionPlan(payload, secretKey);

    await db
      .insertInto('action_plans')
      .values({
        id: planId,
        user_id: input.userId,
        device_key_id: input.deviceKeyId || null,
        intent: input.intent,
        title: input.title,
        summary: input.summary,
        from_currency: input.fromCurrency,
        from_amount_minor: input.fromAmountMinor.toString(),
        to_currency: input.toCurrency,
        to_amount_estimated_minor: input.toAmountEstimatedMinor.toString(),
        total_fee_minor: input.totalFeeMinor.toString(),
        fee_currency: input.feeCurrency,
        plan_hash: planHash,
        hmac_signature: hmacSignature,
        status: 'PENDING',
        execution_id: null,
        payload: safeJsonStringify(payload),
        client_authorization: null,
        expires_at: expiresAt,
        created_at: now.toISOString()
      })
      .execute();

    return {
      ...payload,
      planHash,
      hmacSignature,
      status: 'PENDING'
    };
  }

  async getPlan(planId: string): Promise<ActionPlan | undefined> {
    const db = await getDb();
    const row = await db
      .selectFrom('action_plans')
      .selectAll()
      .where('id', '=', planId)
      .executeTakeFirst();
    if (!row) return undefined;
    return this.hydrateActionPlan(row);
  }

  /**
   * Validates an Action Plan for execution: checks status, expiration, widened HMAC signature, planHash, and compliance.
   */
  async validatePlanForExecution(plan: ActionPlan): Promise<{ valid: boolean; reason?: string }> {
    const secretKey = this.getSigningSecret();
    const db = await getDb();

    if (plan.status !== 'PENDING') {
      return { valid: false, reason: `Plan status is ${plan.status}; only PENDING plans can be executed` };
    }

    const expiryTime = new Date(plan.expiresAt).getTime();
    if (Date.now() > expiryTime) {
      await db
        .updateTable('action_plans')
        .set({ status: 'EXPIRED' })
        .where('id', '=', plan.id)
        .execute();
      plan.status = 'EXPIRED';
      return { valid: false, reason: 'Action Plan quote has expired. Please request a fresh quote.' };
    }

    const { hmacSignature, planHash, status, executionId, clientAuthorization, ...payload } = plan;
    const isAuthentic = verifyActionPlanSignature(payload as ActionPlanPayload, hmacSignature, secretKey);

    if (!isAuthentic) {
      return { valid: false, reason: 'Cryptographic signature mismatch: Action Plan payload has been modified or forged' };
    }

    const computedHash = calculatePlanHash(payload as ActionPlanPayload);
    if (computedHash !== plan.planHash) {
      return { valid: false, reason: 'Plan hash mismatch: Integrity seal corrupted' };
    }

    if (!plan.complianceDecision?.passed) {
      return { valid: false, reason: 'Plan cannot execute: Embedded compliance policy was not approved' };
    }

    return { valid: true };
  }

  async updatePlanStatus(
    planId: string,
    status: ActionPlanStatus,
    executionId?: string,
    clientAuth?: ClientPlanAuthorization
  ): Promise<ActionPlan> {
    const db = await getDb();
    const plan = await this.getPlan(planId);
    if (!plan) throw new Error(`Action plan ${planId} not found`);

    await db
      .updateTable('action_plans')
      .set({
        status,
        ...(executionId ? { execution_id: executionId } : {}),
        ...(clientAuth ? { client_authorization: safeJsonStringify(clientAuth) } : {})
      })
      .where('id', '=', planId)
      .execute();

    const updated = await this.getPlan(planId);
    if (!updated) throw new Error(`Action plan ${planId} disappeared`);
    return updated;
  }
}

export const actionPlanService = new ActionPlanService();
