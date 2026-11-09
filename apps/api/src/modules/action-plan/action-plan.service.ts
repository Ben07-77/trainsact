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
  verifyActionPlanSignature
} from '../../../../../packages/shared/src/crypto.ts';
import { db } from '../../db/store.ts';

export interface CreateActionPlanInput {
  userId: string;
  deviceKeyId?: string;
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
  complianceDecision?: ComplianceDecisionRecord;
  disclaimers?: string[];
  ttlSeconds?: number;
}

export class ActionPlanService {
  private secretKey: string;

  constructor(secretKey = process.env.ACTION_PLAN_SECRET || 'trainsact-secret-key-2026') {
    this.secretKey = secretKey;
  }

  /**
   * Builds an immutable, HMAC-signed Action Plan with a widened payload including:
   * - userId
   * - complianceDecision
   * - quote expiry
   * - calculated planHash for hardware enclave / device-key signing
   */
  createPlan(input: CreateActionPlanInput): ActionPlan {
    const planId = `plan_${randomUUID()}`;
    const ttl = input.ttlSeconds || 60; // 60s default quote window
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
      deviceKeyId: input.deviceKeyId,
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
      complianceDecision,
      expiresAt,
      createdAt: now.toISOString()
    };

    const planHash = calculatePlanHash(payload);
    const hmacSignature = signActionPlan(payload, this.secretKey);

    const plan: ActionPlan = {
      ...payload,
      planHash,
      hmacSignature,
      status: 'PENDING'
    };

    db.actionPlans.set(planId, plan);
    return plan;
  }

  getPlan(planId: string): ActionPlan | undefined {
    return db.actionPlans.get(planId);
  }

  /**
   * Validates an Action Plan for execution: checks signature, expiration, status, and widened compliance payload.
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
      return { valid: false, reason: 'Action Plan quote has expired. Please request a fresh quote.' };
    }

    // 3. Widened Cryptographic Signature Check (HMAC over canonical payload)
    const { hmacSignature, planHash, status, executionId, clientAuthorization, ...payload } = plan;
    const isAuthentic = verifyActionPlanSignature(payload as ActionPlanPayload, hmacSignature, this.secretKey);

    if (!isAuthentic) {
      return { valid: false, reason: 'Cryptographic signature mismatch: Action Plan payload has been modified or forged' };
    }

    // 4. Verify planHash matches payload
    const computedHash = calculatePlanHash(payload as ActionPlanPayload);
    if (computedHash !== plan.planHash) {
      return { valid: false, reason: 'Plan hash mismatch: Integrity seal corrupted' };
    }

    // 5. Verify embedded compliance decision was approved
    if (!plan.complianceDecision?.passed) {
      return { valid: false, reason: 'Plan cannot execute: Embedded compliance policy was not approved' };
    }

    return { valid: true };
  }

  updatePlanStatus(planId: string, status: ActionPlanStatus, executionId?: string, clientAuth?: ClientPlanAuthorization): ActionPlan {
    const plan = db.actionPlans.get(planId);
    if (!plan) throw new Error(`Action plan ${planId} not found`);

    plan.status = status;
    if (executionId) plan.executionId = executionId;
    if (clientAuth) plan.clientAuthorization = clientAuth;
    db.actionPlans.set(planId, plan);
    return plan;
  }
}

export const actionPlanService = new ActionPlanService();
