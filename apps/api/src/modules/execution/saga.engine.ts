import { randomUUID } from 'node:crypto';
import type {
  ActionPlan,
  SagaExecutionRecord,
  SagaStatus,
  SagaStepDefinition,
  SagaStepContext
} from '../../../../../packages/shared/src/types/index.ts';
import { db } from '../../db/store.ts';
import { ledgerService } from '../ledger/ledger.service.ts';
import { providerRegistry } from '../providers/registry.ts';
import { actionPlanService } from '../action-plan/action-plan.service.ts';

export class SagaEngine {
  /**
   * Executes an Action Plan using a resilient Saga pattern with compensation on failure.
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
        record.stepResults.push({ stepName: step.name, status: 'SUCCESS' });
      } catch (err: unknown) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        record.stepResults.push({ stepName: step.name, status: 'FAILED', error: errorMsg });

        // Trigger Compensation in reverse order
        await this.runCompensation(record, executedSteps, context, errorMsg);
        return record;
      }
    }

    // All steps succeeded
    record.status = 'COMPLETED';
    record.updatedAt = new Date().toISOString();
    db.sagaExecutions.set(sagaId, record);
    actionPlanService.updatePlanStatus(plan.id, 'EXECUTED', sagaId);

    return record;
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

    // Step 1: HOLD_FUNDS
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
        return { success: true, data: { txId: tx.id } };
      },
      compensate: async (ctx) => {
        // Release funds from escrow back to user account
        const userAccount = ledgerService.getUserAccount(ctx.plan.userId, ctx.plan.fromCurrency);
        const escrowAccount = ledgerService.getSystemAccount('ESCROW', ctx.plan.fromCurrency);

        ledgerService.postTransaction({
          idempotencyKey: `${ctx.idempotencyKey}_step1_comp`,
          reference: `COMP-HOLD-${ctx.plan.id.slice(0, 8)}`,
          description: `Refund escrow hold for failed plan ${ctx.plan.id}`,
          entries: [
            {
              accountId: escrowAccount.id,
              entryType: 'CREDIT',
              amountMinor: ctx.plan.fromAmountMinor,
              currency: ctx.plan.fromCurrency,
              description: 'Release from escrow back to user'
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

    // Step 2: EXECUTE_PROVIDER_CONVERSION (or provider payout)
    steps.push({
      name: 'EXECUTE_PROVIDER_RAIL',
      execute: async (ctx) => {
        // Check if a simulated failure flag was injected in plan steps
        const providerStep = ctx.plan.steps.find(s => s.type === 'EXECUTE_CONVERSION' || s.type === 'PAYOUT');
        const providerId = providerStep?.providerId || 'mock-fx-swap';
        const provider = providerRegistry.getAdapter(providerId);

        // Simulation flag for testing failure compensation
        if ((ctx.plan as any)._simulateProviderFailure) {
          throw new Error('Partner rail simulated connectivity timeout');
        }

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
        const escrowSource = ledgerService.getSystemAccount('ESCROW', ctx.plan.fromCurrency);
        const settlementSource = ledgerService.getSystemAccount('SETTLEMENT', ctx.plan.fromCurrency);

        // Multi-currency settlement transaction:
        // Leg 1: Clear Escrow Source -> Settlement Source
        // Leg 2: Credit User Target -> Debit Treasury Target
        ledgerService.postTransaction({
          idempotencyKey: `${ctx.idempotencyKey}_step3_settle`,
          reference: `SETTLE-${ctx.plan.id.slice(0, 8)}`,
          description: `Settle ${ctx.plan.toCurrency} for ${ctx.plan.title}`,
          entries: [
            // Clear escrow
            {
              accountId: escrowSource.id,
              entryType: 'CREDIT',
              amountMinor: ctx.plan.fromAmountMinor,
              currency: ctx.plan.fromCurrency,
              description: 'Clear escrow holding'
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
        // Step 3 is the terminal step; if it fails before commit, nothing was posted in step 3
        return { compensated: true };
      }
    });

    return steps;
  }
}

export const sagaEngine = new SagaEngine();
