import { randomUUID } from 'node:crypto';
import type {
  ActionPlan,
  ActionPlanPayload,
  ActionPlanStatus,
  ActionPlanStep,
  RiskDisclosure,
  CurrencyCode
} from '../../../../../packages/shared/src/types/index.ts';
import {
  signActionPlan,
  verifyActionPlanSignature
} from '../../../../../packages/shared/src/crypto.ts';
import { db } from '../../db/store.ts';

export interface CreateActionPlanInput {
  userId: string;
  intent: 'BUY_CRYPTO' | 'DOLLAR_SAVINGS' | 'INTERNATIONAL_PAYOUT' | 'DEPOSIT' | 'WITHDRAW';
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
  disclaimers?: string[];
  ttlSeconds?: number;
}

export class ActionPlanService {
  private secretKey: string;

  constructor(secretKey = process.env.ACTION_PLAN_SECRET || 'trainsact-secret-key-2026') {
    this.secretKey = secretKey;
  }

  /**
   * Builds an immutable, HMAC-signed Action Plan with an expiration TTL (default 60s).
   */
  createPlan(input: CreateActionPlanInput): ActionPlan {
    const planId = `plan_${randomUUID()}`;
    const ttl = input.ttlSeconds || 60; // 60s default quote window
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ttl * 1000).toISOString();

    const payload: ActionPlanPayload = {
      id: planId,
      userId: input.userId,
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
        'Bridge/trAInsact provides education and routing; transactions carry risk and you can lose capital.'
      ],
      expiresAt,
      createdAt: now.toISOString()
    };

    const hmacSignature = signActionPlan(payload, this.secretKey);

    const plan: ActionPlan = {
      ...payload,
      hmacSignature,
      status: 'PENDING'
    };

    db.actionPlans.set(planId, plan);
    return plan;
  }

  /**
   * Retrieves an Action Plan by ID.
   */
  getPlan(planId: string): ActionPlan | undefined {
    return db.actionPlans.get(planId);
  }

  /**
   * Validates an Action Plan for execution: checks signature, expiration, and status.
   */
  validatePlanForExecution(plan: ActionPlan): { valid: boolean; reason?: string } {
    // 1. Status Check
    if (plan.status !== 'PENDING') {
      return { valid: false, reason: `Plan status is ${plan.status}; only PENDING plans can be executed` };
    }

    // 2. Expiration Check
    const expiryTime = new Date(plan.expiresAt).getTime();
    if (Date.now() > expiryTime) {
      plan.status = 'EXPIRED';
      db.actionPlans.set(plan.id, plan);
      return { valid: false, reason: 'Action Plan quote has expired. Please request a new quote.' };
    }

    // 3. Cryptographic Signature Check
    const { hmacSignature, status, executionId, ...payload } = plan;
    const isAuthentic = verifyActionPlanSignature(payload as ActionPlanPayload, hmacSignature, this.secretKey);

    if (!isAuthentic) {
      return { valid: false, reason: 'Cryptographic signature mismatch: Action Plan has been modified or forged' };
    }

    return { valid: true };
  }

  /**
   * Updates plan status
   */
  updatePlanStatus(planId: string, status: ActionPlanStatus, executionId?: string): ActionPlan {
    const plan = db.actionPlans.get(planId);
    if (!plan) throw new Error(`Action plan ${planId} not found`);

    plan.status = status;
    if (executionId) plan.executionId = executionId;
    db.actionPlans.set(planId, plan);
    return plan;
  }
}

export const actionPlanService = new ActionPlanService();
