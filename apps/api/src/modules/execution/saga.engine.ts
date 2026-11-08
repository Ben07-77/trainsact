import { randomUUID } from 'node:crypto';
import type {
  ActionPlan,
  SagaExecutionRecord,
  SagaStatus,
  SagaStepDefinition,
  SagaStepContext,
  ProviderTransactionStatus
} from '../../../../../packages/shared/src/types/index.ts';
import { db } from '../../db/store.ts';
import { ledgerService } from '../ledger/ledger.service.ts';
import { providerRegistry } from '../providers/registry.ts';
import { actionPlanService } from '../action-plan/action-plan.service.ts';

// In-memory cache of active saga contexts so async sagas can resume
const activeContexts = new Map<string, {
  context: SagaStepContext;
  steps: SagaStepDefinition[];
  executedSteps: SagaStepDefinition[];
}>();

export class SagaEngine {
  /**
   * Executes an Action Plan using a resilient Saga pattern with compensation on failure.
   * Supports asynchronous provider rails with WAITING_EXTERNAL_EVENT state.
   */
  async executePlan(plan: ActionPlan, idempotencyKey: string): Promise<SagaExecutionRecord> {
    const sagaId = `saga_${randomUUID()}`;
    const steps = this.buildStepsForPlan(plan);

    const record: SagaExecutionRecord = {
      id: sagaId,
      planId: plan.id,
      status: 'RUNNING',
      currentStepIndex: 0,
      totalSteps: steps.length,
      stepResults: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    db.sagaExecutions.set(sagaId, record);
    actionPlanService.updatePlanStatus(plan.id, 'EXECUTING', sagaId);

    const context: SagaStepContext = {
      plan,
      idempotencyKey,
      stepData: {}
    };

    const executedSteps: SagaStepDefinition[] = [];
    activeContexts.set(sagaId, { context, steps, executedSteps });

    // Forward execution loop
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      record.currentStepIndex = i;

      try {
        const result = await step.execute(context);
        if (!result.success) {
          throw new Error(result.error || `Step ${step.name} failed`);
        }

        executedSteps.push(step);

        if (result.waitingForEvent) {
          record.status = 'WAITING_EXTERNAL_EVENT';
          record.waitingForEventRef = result.waitingForEventRef;
          record.stepResults.push({ stepName: step.name, status: 'WAITING' });
          record.updatedAt = new Date().toISOString();
          db.sagaExecutions.set(sagaId, record);
          return record;
        }

        record.stepResults.push({ stepName: step.name, status: 'SUCCESS' });
      } catch (err: unknown) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        record.stepResults.push({ stepName: step.name, status: 'FAILED', error: errorMsg });

        // Trigger Compensation in reverse order
        await this.runCompensation(record, executedSteps, context, errorMsg);
        return record;
      }
    }

    // All steps succeeded immediately
    record.status = 'COMPLETED';
    record.updatedAt = new Date().toISOString();
    db.sagaExecutions.set(sagaId, record);
    actionPlanService.updatePlanStatus(plan.id, 'EXECUTED', sagaId);
    activeContexts.delete(sagaId);

    return record;
  }

  /**
   * Resumes an asynchronous Saga waiting for a provider webhook or external settlement event.
   */
  async resumeSagaByProviderRef(
    providerRef: string,
    targetStatus: ProviderTransactionStatus,
    eventDetails?: Record<string, unknown>
  ): Promise<SagaExecutionRecord | null> {
    let targetSagaId: string | null = null;
    let targetRecord: SagaExecutionRecord | null = null;

    for (const [id, rec] of db.sagaExecutions.entries()) {
      if (rec.waitingForEventRef === providerRef && rec.status === 'WAITING_EXTERNAL_EVENT') {
        targetSagaId = id;
        targetRecord = rec;
        break;
      }
    }

    if (!targetSagaId || !targetRecord) {
      return null;
    }

    const cached = activeContexts.get(targetSagaId);
    if (!cached) {
      // Reconstitute context if restarted
      const plan = actionPlanService.getPlan(targetRecord.planId);
      if (!plan) return null;
      const steps = this.buildStepsForPlan(plan);
      cached = {
        context: { plan, idempotencyKey: `resume_${targetSagaId}`, stepData: { providerRef, ...eventDetails } },
        steps,
        executedSteps: steps.slice(0, targetRecord.currentStepIndex + 1)
      };
      activeContexts.set(targetSagaId, cached);
    }

    if (targetStatus === 'FAILED' || targetStatus === 'CANCELLED') {
      const errorMsg = (eventDetails?.error as string) || 'Provider transaction failed externally';
      targetRecord.stepResults[targetRecord.currentStepIndex] = {
        stepName: cached.steps[targetRecord.currentStepIndex].name,
        status: 'FAILED',
        error: errorMsg
      };
      await this.runCompensation(targetRecord, cached.executedSteps, cached.context, errorMsg);
      activeContexts.delete(targetSagaId);
      return targetRecord;
    }

    if (targetStatus === 'REQUIRES_REVIEW') {
      targetRecord.updatedAt = new Date().toISOString();
      db.sagaExecutions.set(targetSagaId, targetRecord);
      return targetRecord;
    }

    if (targetStatus === 'COMPLETED') {
      targetRecord.stepResults[targetRecord.currentStepIndex] = {
        stepName: cached.steps[targetRecord.currentStepIndex].name,
        status: 'SUCCESS'
      };

      // Continue remaining steps (e.g. Step 3 Ledger Settle)
      for (let i = targetRecord.currentStepIndex + 1; i < cached.steps.length; i++) {
        const step = cached.steps[i];
        targetRecord.currentStepIndex = i;

        try {
          const result = await step.execute(cached.context);
          if (!result.success) throw new Error(result.error || `Step ${step.name} failed`);
          cached.executedSteps.push(step);
          targetRecord.stepResults.push({ stepName: step.name, status: 'SUCCESS' });
        } catch (err: unknown) {
          const errorMsg = err instanceof Error ? err.message : String(err);
          targetRecord.stepResults.push({ stepName: step.name, status: 'FAILED', error: errorMsg });
          await this.runCompensation(targetRecord, cached.executedSteps, cached.context, errorMsg);
          activeContexts.delete(targetSagaId);
          return targetRecord;
        }
      }

      targetRecord.status = 'COMPLETED';
      targetRecord.updatedAt = new Date().toISOString();
      db.sagaExecutions.set(targetSagaId, targetRecord);
      actionPlanService.updatePlanStatus(cached.context.plan.id, 'EXECUTED', targetSagaId);
      activeContexts.delete(targetSagaId);
      return targetRecord;
    }

    return targetRecord;
  }

  /**
   * Polling fallback job: checks external provider status for all sagas currently in WAITING_EXTERNAL_EVENT
   */
  async pollWaitingSagas(): Promise<number> {
    let resolvedCount = 0;
    for (const [sagaId, record] of db.sagaExecutions.entries()) {
      if (record.status === 'WAITING_EXTERNAL_EVENT' && record.waitingForEventRef) {
        try {
          const plan = actionPlanService.getPlan(record.planId);
          if (!plan) continue;
          const providerStep = plan.steps.find(s => s.type === 'EXECUTE_CONVERSION' || s.type === 'PAYOUT');
          const providerId = providerStep?.providerId || 'yellow-card';
          const provider = providerRegistry.getAdapter(providerId);
          const statusResult = await provider.status(record.waitingForEventRef);

          if (statusResult.status === 'COMPLETED' || statusResult.status === 'FAILED' || statusResult.status === 'CANCELLED') {
            await this.resumeSagaByProviderRef(record.waitingForEventRef, statusResult.status, statusResult.details);
            resolvedCount++;
          }
        } catch (pollErr) {
          // Continue loop
        }
      }
    }
    return resolvedCount;
  }

  /**
   * Runs compensation actions in reverse order for all successfully completed steps.
   */
  private async runCompensation(
    record: SagaExecutionRecord,
    executedSteps: SagaStepDefinition[],
    context: SagaStepContext,
    reason: string
  ): Promise<void> {
    record.status = 'COMPENSATING';
    db.sagaExecutions.set(record.id, record);

    const stepsToRollback = [...executedSteps].reverse();
    let compensationFailed = false;

    for (const step of stepsToRollback) {
      try {
        const compResult = await step.compensate(context);
        if (!compResult.compensated) {
          compensationFailed = true;
        }
      } catch (compErr) {
        compensationFailed = true;
      }
    }

    record.status = compensationFailed ? 'FAILED' : 'COMPENSATED';
    record.updatedAt = new Date().toISOString();
    db.sagaExecutions.set(record.id, record);
    actionPlanService.updatePlanStatus(context.plan.id, 'FAILED', record.id);
  }

  /**
   * Builds the Saga steps corresponding to the Action Plan intent and steps.
   */
  private buildStepsForPlan(plan: ActionPlan): SagaStepDefinition[] {
    const steps: SagaStepDefinition[] = [];

    // Step 1: HOLD_FUNDS_IN_ESCROW
    steps.push({
      name: 'HOLD_FUNDS_IN_ESCROW',
      execute: async (ctx) => {
        const userAccount = ledgerService.getUserAccount(ctx.plan.userId, ctx.plan.fromCurrency);
        const escrowAccount = ledgerService.getSystemAccount('ESCROW', ctx.plan.fromCurrency);

        const tx = ledgerService.postTransaction({
          idempotencyKey: `${ctx.idempotencyKey}_step1_hold`,
          reference: `HOLD-${ctx.plan.id.slice(0, 8)}`,
          description: `Escrow hold for ${ctx.plan.title}`,
          entries: [
            {
              accountId: userAccount.id,
              entryType: 'CREDIT',
              amountMinor: ctx.plan.fromAmountMinor,
              currency: ctx.plan.fromCurrency,
              description: 'Debit user balance to escrow'
            },
            {
              accountId: escrowAccount.id,
              entryType: 'DEBIT',
              amountMinor: ctx.plan.fromAmountMinor,
              currency: ctx.plan.fromCurrency,
              description: 'Hold in settlement escrow'
            }
          ]
        });

        ctx.stepData.holdTxId = tx.id;
        ctx.stepData.fundsLocation = 'ESCROW';
        return { success: true, data: { txId: tx.id } };
      },
      compensate: async (ctx) => {
        const userAccount = ledgerService.getUserAccount(ctx.plan.userId, ctx.plan.fromCurrency);
        const sourceHoldingAccount = ctx.stepData.fundsLocation === 'CLEARING'
          ? ledgerService.getSystemAccount('CLEARING', ctx.plan.fromCurrency)
          : ledgerService.getSystemAccount('ESCROW', ctx.plan.fromCurrency);

        ledgerService.postTransaction({
          idempotencyKey: `${ctx.idempotencyKey}_step1_comp`,
          reference: `COMP-HOLD-${ctx.plan.id.slice(0, 8)}`,
          description: `Refund hold for failed plan ${ctx.plan.id}`,
          entries: [
            {
              accountId: sourceHoldingAccount.id,
              entryType: 'CREDIT',
              amountMinor: ctx.plan.fromAmountMinor,
              currency: ctx.plan.fromCurrency,
              description: 'Release hold back to user wallet'
            },
            {
              accountId: userAccount.id,
              entryType: 'DEBIT',
              amountMinor: ctx.plan.fromAmountMinor,
              currency: ctx.plan.fromCurrency,
              description: 'Refund user balance'
            }
          ]
        });

        return { compensated: true };
      }
    });

    // Step 2: EXECUTE_PROVIDER_RAIL (with clearing account transit for money in flight)
    steps.push({
      name: 'EXECUTE_PROVIDER_RAIL',
      execute: async (ctx) => {
        const providerStep = ctx.plan.steps.find(s => s.type === 'EXECUTE_CONVERSION' || s.type === 'PAYOUT');
        const providerId = providerStep?.providerId || 'mock-fx-swap';
        const provider = providerRegistry.getAdapter(providerId);

        // Simulation flag for testing failure compensation
        if ((ctx.plan as any)._simulateProviderFailure) {
          throw new Error('Partner rail simulated connectivity timeout');
        }

        // Transit funds from ESCROW to CLEARING for money in flight
        const escrowAccount = ledgerService.getSystemAccount('ESCROW', ctx.plan.fromCurrency);
        const clearingAccount = ledgerService.getSystemAccount('CLEARING', ctx.plan.fromCurrency);
        ledgerService.postTransaction({
          idempotencyKey: `${ctx.idempotencyKey}_step2_clearing_transit`,
          reference: `CLR-${ctx.plan.id.slice(0, 8)}`,
          description: `Transit to clearing for provider rail`,
          entries: [
            {
              accountId: escrowAccount.id,
              entryType: 'CREDIT',
              amountMinor: ctx.plan.fromAmountMinor,
              currency: ctx.plan.fromCurrency,
              description: 'Release escrow to in-flight clearing'
            },
            {
              accountId: clearingAccount.id,
              entryType: 'DEBIT',
              amountMinor: ctx.plan.fromAmountMinor,
              currency: ctx.plan.fromCurrency,
              description: 'Funds held in-flight clearing'
            }
          ]
        });
        ctx.stepData.fundsLocation = 'CLEARING';

        const result = await provider.execute({
          transactionId: ctx.idempotencyKey,
          quoteId: `q_${ctx.plan.id}`,
          idempotencyKey: `${ctx.idempotencyKey}_provider`,
          userId: ctx.plan.userId
        });

        if (result.status !== 'SUCCESS') {
          return { success: false, error: result.failureReason || 'Provider execution failed' };
        }

        ctx.stepData.providerRef = result.providerRef;

        // If provider is async (like Yellow Card) or plan specifies async rail, pause for external webhook
        const isAsync = provider.providerId === 'yellow-card' || (ctx.plan as any)._asyncRail === true;
        if (isAsync) {
          return {
            success: true,
            waitingForEvent: true,
            waitingForEventRef: result.providerRef,
            data: result
          };
        }

        return { success: true, data: result };
      },
      compensate: async (ctx) => {
        const providerRef = ctx.stepData.providerRef as string;
        if (providerRef) {
          const providerStep = ctx.plan.steps.find(s => s.type === 'EXECUTE_CONVERSION' || s.type === 'PAYOUT');
          const provider = providerRegistry.getAdapter(providerStep?.providerId || 'mock-fx-swap');
          await provider.cancel(providerRef);
        }
        return { compensated: true };
      }
    });

    // Step 3: SETTLE_TARGET_ASSET_IN_LEDGER
    steps.push({
      name: 'SETTLE_ASSET_IN_LEDGER',
      execute: async (ctx) => {
        const userTargetAccount = ledgerService.getUserAccount(ctx.plan.userId, ctx.plan.toCurrency);
        const treasuryTarget = ledgerService.getSystemAccount('TREASURY', ctx.plan.toCurrency);
        const sourceHolding = ctx.stepData.fundsLocation === 'CLEARING'
          ? ledgerService.getSystemAccount('CLEARING', ctx.plan.fromCurrency)
          : ledgerService.getSystemAccount('ESCROW', ctx.plan.fromCurrency);
        const settlementSource = ledgerService.getSystemAccount('SETTLEMENT', ctx.plan.fromCurrency);

        // Multi-currency settlement transaction:
        // Leg 1: Clear In-Flight Holding -> Settlement Source
        // Leg 2: Credit User Target -> Debit Treasury Target
        ledgerService.postTransaction({
          idempotencyKey: `${ctx.idempotencyKey}_step3_settle`,
          reference: `SETTLE-${ctx.plan.id.slice(0, 8)}`,
          description: `Settle ${ctx.plan.toCurrency} for ${ctx.plan.title}`,
          entries: [
            // Clear source holding
            {
              accountId: sourceHolding.id,
              entryType: 'CREDIT',
              amountMinor: ctx.plan.fromAmountMinor,
              currency: ctx.plan.fromCurrency,
              description: 'Clear in-flight holding to settlement'
            },
            {
              accountId: settlementSource.id,
              entryType: 'DEBIT',
              amountMinor: ctx.plan.fromAmountMinor,
              currency: ctx.plan.fromCurrency,
              description: 'Transfer to settlement clearing'
            },
            // Deliver target asset
            {
              accountId: treasuryTarget.id,
              entryType: 'CREDIT',
              amountMinor: ctx.plan.toAmountEstimatedMinor,
              currency: ctx.plan.toCurrency,
              description: 'Disburse asset from treasury'
            },
            {
              accountId: userTargetAccount.id,
              entryType: 'DEBIT',
              amountMinor: ctx.plan.toAmountEstimatedMinor,
              currency: ctx.plan.toCurrency,
              description: 'Credit user asset balance'
            }
          ]
        });

        return { success: true };
      },
      compensate: async () => {
        return { compensated: true };
      }
    });

    return steps;
  }
}

export const sagaEngine = new SagaEngine();
