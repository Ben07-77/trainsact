import { randomUUID } from 'node:crypto';
import type {
  ActionPlan,
  SagaExecutionRecord,
  SagaStatus,
  SagaStepDefinition,
  SagaStepContext,
  ProviderTransactionStatus,
  ProviderAdapterCompatStatus
} from '../../../../../packages/shared/src/types/index.ts';
import { safeJsonStringify } from '../../../../../packages/shared/src/crypto.ts';
import { getDb } from '../../db/kysely.ts';
import { ledgerService, type PostEntryInput } from '../ledger/ledger.service.ts';
import { unifiedBalanceService } from '../ledger/unified-balance.service.ts';
import { complianceService } from '../compliance/compliance.service.ts';
import { providerRegistry } from '../providers/registry.ts';
import { actionPlanService } from '../action-plan/action-plan.service.ts';
import { ticketsService } from '../tickets/tickets.service.ts';
import { mandatesService } from '../mandates/mandates.service.ts';
import { cardService } from '../cards/card.service.ts';
import { marketService } from '../markets/market.service.ts';

export interface ExecutePlanOptions {
  timeoutMs?: number;
  providerMetadata?: Record<string, unknown>;
}

export class SagaEngine {
  private normalizeProviderStatus(status: ProviderAdapterCompatStatus | 'CANCELLED'): ProviderTransactionStatus {
    if (status === 'SUCCESS') return 'COMPLETED';
    if (status === 'CANCELLED') return 'FAILED';
    return status;
  }

  private async saveSagaRecord(
    record: SagaExecutionRecord,
    context?: SagaStepContext,
    timeoutAt?: string | null
  ): Promise<void> {
    const db = await getDb();
    const existing = await db
      .selectFrom('saga_executions')
      .select('id')
      .where('id', '=', record.id)
      .executeTakeFirst();

    const stepResultsJson = safeJsonStringify(record.stepResults);
    const contextDataJson = context ? safeJsonStringify(context.stepData) : '{}';

    if (existing) {
      await db
        .updateTable('saga_executions')
        .set({
          status: record.status,
          current_step_index: record.currentStepIndex,
          waiting_for_event_ref: record.waitingForEventRef || null,
          step_results: stepResultsJson,
          ...(context ? { context_data: contextDataJson } : {}),
          ...(timeoutAt !== undefined ? { timeout_at: timeoutAt } : {}),
          updated_at: record.updatedAt
        })
        .where('id', '=', record.id)
        .execute();
    } else {
      await db
        .insertInto('saga_executions')
        .values({
          id: record.id,
          plan_id: record.planId,
          status: record.status,
          current_step_index: record.currentStepIndex,
          total_steps: record.totalSteps,
          waiting_for_event_ref: record.waitingForEventRef || null,
          step_results: stepResultsJson,
          context_data: contextDataJson,
          timeout_at: timeoutAt ?? null,
          created_at: record.createdAt,
          updated_at: record.updatedAt
        })
        .execute();
    }
  }

  private mapRowToRecord(row: any): SagaExecutionRecord {
    return {
      id: row.id,
      planId: row.plan_id,
      status: row.status as SagaStatus,
      currentStepIndex: Number(row.current_step_index),
      totalSteps: Number(row.total_steps),
      waitingForEventRef: row.waiting_for_event_ref || undefined,
      stepResults:
        typeof row.step_results === 'string'
          ? JSON.parse(row.step_results)
          : (row.step_results as any[]) || [],
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString()
    };
  }

  private async insertDeadLetter(params: {
    sourceType: 'SAGA_TIMEOUT' | 'WEBHOOK_EXHAUSTED' | 'LATE_WEBHOOK_CONFLICT';
    sagaId: string;
    planId: string;
    providerId: string;
    providerRef?: string;
    currency: string;
    amountMinor: bigint;
    reason: string;
    payload?: Record<string, unknown>;
  }): Promise<string> {
    const db = await getDb();
    const dlId = `dlq_${randomUUID()}`;
    await db
      .insertInto('saga_dead_letters')
      .values({
        id: dlId,
        source_type: params.sourceType,
        saga_id: params.sagaId,
        plan_id: params.planId,
        provider_id: params.providerId,
        provider_ref: params.providerRef || null,
        currency: params.currency,
        amount_minor: params.amountMinor.toString(),
        reason: params.reason,
        status: 'OPEN',
        payload: safeJsonStringify(params.payload || {}),
        created_at: new Date().toISOString(),
        resolved_at: null
      })
      .execute();
    return dlId;
  }

  private async resolveDeadLettersForSaga(
    sagaId: string,
    resolution: 'RESOLVED_COMPLETED' | 'RESOLVED_REFUNDED',
    resolvedAt: string
  ): Promise<void> {
    const db = await getDb();
    await db
      .updateTable('saga_dead_letters')
      .set({
        status: resolution,
        resolved_at: resolvedAt
      })
      .where('saga_id', '=', sagaId)
      .where('status', '=', 'OPEN')
      .execute();
  }

  async executePlan(
    plan: ActionPlan,
    idempotencyKey: string,
    options: ExecutePlanOptions = {}
  ): Promise<SagaExecutionRecord> {
    const sagaId = `saga_${randomUUID()}`;
    const steps = this.buildStepsForPlan(plan);
    const now = new Date().toISOString();

    const record: SagaExecutionRecord = {
      id: sagaId,
      planId: plan.id,
      status: 'RUNNING',
      currentStepIndex: 0,
      totalSteps: steps.length,
      stepResults: [],
      createdAt: now,
      updatedAt: now
    };

    const providerMetadata = options.providerMetadata || (plan as any)._providerMetadata;
    const context: SagaStepContext = {
      plan,
      idempotencyKey,
      stepData: {
        idempotencyKey,
        ...(providerMetadata ? { providerMetadata } : {})
      }
    };

    await this.saveSagaRecord(record, context);
    await actionPlanService.updatePlanStatus(plan.id, 'EXECUTING', sagaId);

    const executedSteps: SagaStepDefinition[] = [];
    const timeoutMs = options.timeoutMs ?? (plan as any)._timeoutMs ?? 300_000;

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
          const isReview = (result.data as { status?: string } | undefined)?.status === 'REQUIRES_REVIEW';
          record.status = isReview ? 'REQUIRES_REVIEW' : 'WAITING_EXTERNAL_EVENT';
          record.waitingForEventRef = result.waitingForEventRef;
          record.stepResults.push({ stepName: step.name, status: 'WAITING' });
          record.updatedAt = new Date().toISOString();
          const timeoutAt = new Date(Date.now() + timeoutMs).toISOString();
          await this.saveSagaRecord(record, context, timeoutAt);

          await complianceService.recordAudit(
            'SYSTEM',
            'saga_engine',
            isReview ? 'SAGA_REQUIRES_REVIEW' : 'SAGA_AWAITING_EXTERNAL_EVENT',
            'SAGA',
            record.id,
            { planId: plan.id, providerRef: result.waitingForEventRef, timeoutAt }
          );
          return record;
        }

        record.stepResults.push({ stepName: step.name, status: 'SUCCESS' });
      } catch (err: unknown) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        record.stepResults.push({ stepName: step.name, status: 'FAILED', error: errorMsg });

        await this.runCompensation(record, executedSteps, context, errorMsg);
        return record;
      }
    }

    record.status = 'COMPLETED';
    record.updatedAt = new Date().toISOString();
    await this.saveSagaRecord(record, context);
    await actionPlanService.updatePlanStatus(plan.id, 'EXECUTED', sagaId);

    return record;
  }

  /**
   * Transitions timed-out async sagas into DEAD_LETTER and moves funds cleanly
   * from CLEARING to SUSPENSE until an operator or late webhook resolves them.
   */
  async expireTimedOutSagas(nowIso = new Date().toISOString()): Promise<{ expiredCount: number; sagaIds: string[] }> {
    const db = await getDb();
    const expiredRows = await db
      .selectFrom('saga_executions')
      .selectAll()
      .where('status', 'in', ['WAITING_EXTERNAL_EVENT', 'REQUIRES_REVIEW'])
      .where('timeout_at', 'is not', null)
      .where('timeout_at', '<=', nowIso)
      .execute();

    const expiredIds: string[] = [];

    for (const row of expiredRows) {
      const record = this.mapRowToRecord(row);
      const plan = await actionPlanService.getPlan(record.planId);
      if (!plan) continue;

      const savedContextData =
        typeof row.context_data === 'string'
          ? JSON.parse(row.context_data)
          : ((row.context_data as Record<string, unknown>) || {});

      const idempotencyKey = (savedContextData.idempotencyKey as string) || `timeout_${record.id}`;
      const context: SagaStepContext = {
        plan,
        idempotencyKey,
        stepData: { ...savedContextData }
      };

      if (context.stepData.fundsLocation === 'CLEARING') {
        const clearingAcc = await ledgerService.getSystemAccount('CLEARING', plan.fromCurrency);
        const suspenseAcc = await ledgerService.getSystemAccount('SUSPENSE', plan.fromCurrency);

        await ledgerService.postTransaction({
          idempotencyKey: `${idempotencyKey}_timeout_suspense`,
          reference: `SUSP-${plan.id.slice(0, 8)}`,
          description: `Saga timeout: move in-flight clearing funds to suspense (${record.id})`,
          entries: [
            {
              accountId: clearingAcc.id,
              entryType: 'CREDIT',
              amountMinor: plan.fromAmountMinor,
              currency: plan.fromCurrency,
              description: 'Release stalled clearing hold'
            },
            {
              accountId: suspenseAcc.id,
              entryType: 'DEBIT',
              amountMinor: plan.fromAmountMinor,
              currency: plan.fromCurrency,
              description: 'Quarantine timed-out funds in suspense'
            }
          ]
        });

        context.stepData.fundsLocation = 'SUSPENSE';
      }

      const providerStep = plan.steps.find(
        (s) => s.type === 'EXECUTE_CONVERSION' || s.type === 'PAYOUT'
      );

      record.status = 'DEAD_LETTER';
      record.updatedAt = nowIso;
      await this.saveSagaRecord(record, context, null);
      await actionPlanService.updatePlanStatus(plan.id, 'FAILED', record.id);

      const dlId = await this.insertDeadLetter({
        sourceType: 'SAGA_TIMEOUT',
        sagaId: record.id,
        planId: plan.id,
        providerId: providerStep?.providerId || 'unknown',
        providerRef: record.waitingForEventRef,
        currency: plan.fromCurrency,
        amountMinor: plan.fromAmountMinor,
        reason: `External rail timed out past ${row.timeout_at} waiting for ${record.waitingForEventRef}`,
        payload: { fundsLocation: context.stepData.fundsLocation, timedOutAt: nowIso }
      });

      await complianceService.recordAudit('SYSTEM', 'saga_engine', 'SAGA_TIMEOUT_DEAD_LETTERED', 'SAGA', record.id, {
        planId: plan.id,
        deadLetterId: dlId,
        providerRef: record.waitingForEventRef,
        fundsLocation: context.stepData.fundsLocation
      });

      expiredIds.push(record.id);
    }

    return { expiredCount: expiredIds.length, sagaIds: expiredIds };
  }

  async resumeSagaByProviderRef(
    providerRef: string,
    targetStatusRaw: ProviderAdapterCompatStatus | 'CANCELLED',
    eventDetails?: Record<string, unknown>
  ): Promise<SagaExecutionRecord | null> {
    const db = await getDb();
    const row = await db
      .selectFrom('saga_executions')
      .selectAll()
      .where('waiting_for_event_ref', '=', providerRef)
      .executeTakeFirst();

    if (!row) return null;

    const targetStatus = this.normalizeProviderStatus(targetStatusRaw);
    const targetRecord = this.mapRowToRecord(row);
    const plan = await actionPlanService.getPlan(targetRecord.planId);
    if (!plan) return null;

    const savedContextData =
      typeof row.context_data === 'string'
        ? JSON.parse(row.context_data)
        : ((row.context_data as Record<string, unknown>) || {});

    const steps = this.buildStepsForPlan(plan);
    const context: SagaStepContext = {
      plan,
      idempotencyKey: (savedContextData.idempotencyKey as string) || `resume_${targetRecord.id}`,
      stepData: {
        ...savedContextData,
        providerRef,
        ...(eventDetails || {})
      }
    };
    const executedSteps = steps.slice(0, targetRecord.currentStepIndex + 1);
    const providerStep = plan.steps.find(
      (s) => s.type === 'EXECUTE_CONVERSION' || s.type === 'PAYOUT'
    );

    // Guard 1: Terminal states prevent out-of-order / duplicate double execution
    if (targetRecord.status === 'COMPLETED') {
      if (targetStatus === 'FAILED') {
        await this.insertDeadLetter({
          sourceType: 'LATE_WEBHOOK_CONFLICT',
          sagaId: targetRecord.id,
          planId: plan.id,
          providerId: providerStep?.providerId || 'unknown',
          providerRef,
          currency: plan.fromCurrency,
          amountMinor: plan.fromAmountMinor,
          reason: `Received conflicting LATE FAILED webhook for already COMPLETED saga ${targetRecord.id}`,
          payload: { targetStatus, eventDetails }
        });
        await complianceService.recordAudit('SYSTEM', 'saga_engine', 'LATE_WEBHOOK_CONFLICT', 'SAGA', targetRecord.id, {
          providerRef,
          priorStatus: 'COMPLETED',
          incomingStatus: targetStatus
        });
      }
      return targetRecord;
    }

    if (targetRecord.status === 'COMPENSATED' || targetRecord.status === 'FAILED') {
      if (targetStatus === 'COMPLETED') {
        await this.insertDeadLetter({
          sourceType: 'LATE_WEBHOOK_CONFLICT',
          sagaId: targetRecord.id,
          planId: plan.id,
          providerId: providerStep?.providerId || 'unknown',
          providerRef,
          currency: plan.fromCurrency,
          amountMinor: plan.fromAmountMinor,
          reason: `Received conflicting LATE COMPLETED webhook for already ${targetRecord.status} saga ${targetRecord.id}`,
          payload: { targetStatus, eventDetails }
        });
        await complianceService.recordAudit('SYSTEM', 'saga_engine', 'LATE_WEBHOOK_CONFLICT', 'SAGA', targetRecord.id, {
          providerRef,
          priorStatus: targetRecord.status,
          incomingStatus: targetStatus
        });
      }
      return targetRecord;
    }

    // Guard 2: Non-terminal progress events keep current queue/review state safely
    if (targetStatus === 'PENDING' || targetStatus === 'PROCESSING') {
      targetRecord.updatedAt = new Date().toISOString();
      await this.saveSagaRecord(targetRecord, context);
      return targetRecord;
    }

    // Guard 3: Review holds keep funds quarantined in CLEARING or SUSPENSE without settling/refunding
    if (targetStatus === 'REQUIRES_REVIEW') {
      targetRecord.status = 'REQUIRES_REVIEW';
      targetRecord.updatedAt = new Date().toISOString();
      await this.saveSagaRecord(targetRecord, context);
      await complianceService.recordAudit('SYSTEM', 'saga_engine', 'SAGA_REQUIRES_REVIEW', 'SAGA', targetRecord.id, {
        providerRef,
        fundsLocation: context.stepData.fundsLocation
      });
      return targetRecord;
    }

    const wasDeadLettered = targetRecord.status === 'DEAD_LETTER';

    if (targetStatus === 'FAILED') {
      const errorMsg = (eventDetails?.error as string) || 'Provider transaction failed externally';
      targetRecord.stepResults[targetRecord.currentStepIndex] = {
        stepName: steps[targetRecord.currentStepIndex].name,
        status: 'FAILED',
        error: errorMsg
      };
      await this.runCompensation(targetRecord, executedSteps, context, errorMsg);
      if (wasDeadLettered) {
        await this.resolveDeadLettersForSaga(targetRecord.id, 'RESOLVED_REFUNDED', new Date().toISOString());
        await complianceService.recordAudit(
          'SYSTEM',
          'saga_engine',
          'LATE_FAILURE_REFUNDED_FROM_SUSPENSE',
          'SAGA',
          targetRecord.id,
          { providerRef }
        );
      }
      return targetRecord;
    }

    if (targetStatus === 'COMPLETED') {
      targetRecord.stepResults[targetRecord.currentStepIndex] = {
        stepName: steps[targetRecord.currentStepIndex].name,
        status: 'SUCCESS'
      };

      for (let i = targetRecord.currentStepIndex + 1; i < steps.length; i++) {
        const step = steps[i];
        targetRecord.currentStepIndex = i;

        try {
          const result = await step.execute(context);
          if (!result.success) throw new Error(result.error || `Step ${step.name} failed`);
          executedSteps.push(step);
          targetRecord.stepResults.push({ stepName: step.name, status: 'SUCCESS' });
        } catch (err: unknown) {
          const errorMsg = err instanceof Error ? err.message : String(err);
          targetRecord.stepResults.push({ stepName: step.name, status: 'FAILED', error: errorMsg });
          await this.runCompensation(targetRecord, executedSteps, context, errorMsg);
          return targetRecord;
        }
      }

      const nowIso = new Date().toISOString();
      targetRecord.status = 'COMPLETED';
      targetRecord.updatedAt = nowIso;
      await this.saveSagaRecord(targetRecord, context, null);
      await actionPlanService.updatePlanStatus(plan.id, 'EXECUTED', targetRecord.id);

      if (wasDeadLettered) {
        await this.resolveDeadLettersForSaga(targetRecord.id, 'RESOLVED_COMPLETED', nowIso);
        await complianceService.recordAudit(
          'SYSTEM',
          'saga_engine',
          'LATE_SUCCESS_SETTLED_FROM_SUSPENSE',
          'SAGA',
          targetRecord.id,
          { providerRef }
        );
      }
      return targetRecord;
    }

    return targetRecord;
  }

  async pollWaitingSagas(): Promise<number> {
    await this.expireTimedOutSagas();

    const db = await getDb();
    const rows = await db
      .selectFrom('saga_executions')
      .selectAll()
      .where('status', 'in', ['WAITING_EXTERNAL_EVENT', 'REQUIRES_REVIEW'])
      .execute();

    let resolvedCount = 0;
    for (const row of rows) {
      if (!row.waiting_for_event_ref) continue;
      try {
        const plan = await actionPlanService.getPlan(row.plan_id);
        if (!plan) continue;
        const providerStep = plan.steps.find(
          (s) => s.type === 'EXECUTE_CONVERSION' || s.type === 'PAYOUT'
        );
        const providerId = providerStep?.providerId || 'yellow-card';
        const provider = providerRegistry.getAdapter(providerId);
        const statusResult = await provider.status(row.waiting_for_event_ref);
        const normalized = this.normalizeProviderStatus(statusResult.status);

        if (normalized === 'COMPLETED' || normalized === 'FAILED' || normalized === 'REQUIRES_REVIEW') {
          await this.resumeSagaByProviderRef(
            row.waiting_for_event_ref,
            normalized,
            statusResult.details
          );
          if (normalized === 'COMPLETED' || normalized === 'FAILED') {
            resolvedCount++;
          }
        }
      } catch {
        // Continue polling remaining active sagas
      }
    }
    return resolvedCount;
  }

  private async runCompensation(
    record: SagaExecutionRecord,
    executedSteps: SagaStepDefinition[],
    context: SagaStepContext,
    _reason: string
  ): Promise<void> {
    record.status = 'COMPENSATING';
    await this.saveSagaRecord(record, context);

    const stepsToRollback = [...executedSteps].reverse();
    let compensationFailed = false;

    for (const step of stepsToRollback) {
      try {
        const compResult = await step.compensate(context);
        if (!compResult.compensated) {
          compensationFailed = true;
        }
      } catch {
        compensationFailed = true;
      }
    }

    record.status = compensationFailed ? 'FAILED' : 'COMPENSATED';
    record.updatedAt = new Date().toISOString();
    await this.saveSagaRecord(record, context, null);
    await actionPlanService.updatePlanStatus(context.plan.id, 'FAILED', record.id);
  }

  private resolveHoldingAccount(fundsLocation: unknown, currency: ActionPlan['fromCurrency']) {
    if (fundsLocation === 'SUSPENSE') {
      return ledgerService.getSystemAccount('SUSPENSE', currency);
    }
    if (fundsLocation === 'CLEARING') {
      return ledgerService.getSystemAccount('CLEARING', currency);
    }
    return ledgerService.getSystemAccount('ESCROW', currency);
  }

  private buildStepsForPlan(plan: ActionPlan): SagaStepDefinition[] {
    const steps: SagaStepDefinition[] = [];

    if (plan.intent === 'CREATE_SPENDING_TICKET') {
      steps.push({
        name: 'ISSUE_SPENDING_TICKET',
        execute: async (ctx) => {
          const issueStep = ctx.plan.steps.find((s) => s.type === 'ISSUE_TICKET') || ctx.plan.steps[0];
          const granteeIdentifier =
            issueStep?.recipientUsername ||
            issueStep?.recipientAccountNumber ||
            ctx.plan.title.replace('Create Spending Ticket for ', '');

          const ticket = await ticketsService.createTicket({
            grantorUserId: ctx.plan.userId,
            granteeIdentifier,
            currency: ctx.plan.fromCurrency,
            amountMinor: ctx.plan.fromAmountMinor,
            purpose: ctx.plan.summary,
            antiScamWarningAcknowledged: true,
            idempotencyKey: ctx.idempotencyKey
          });

          ctx.stepData.ticketId = ticket.id;
          ctx.stepData.fundsLocation = 'TICKET_ESCROW';
          return { success: true, data: { ticketId: ticket.id, ticket } };
        },
        compensate: async (ctx) => {
          if (ctx.stepData.ticketId) {
            await ticketsService.revokeTicket({
              ticketId: ctx.stepData.ticketId as string,
              grantorUserId: ctx.plan.userId,
              reason: 'Saga compensation rollback'
            });
          }
          return { compensated: true };
        }
      });
      return steps;
    }

    if (plan.intent === 'P2P_TRANSFER') {
      steps.push({
        name: 'EXECUTE_P2P_LEDGER_TRANSFER',
        execute: async (ctx) => {
          const transferStep = ctx.plan.steps[0];
          const recipientUserId = transferStep?.recipientUserId;
          if (!recipientUserId) {
            throw new Error('Missing recipientUserId in P2P transfer plan');
          }
          if (recipientUserId === ctx.plan.userId) {
            throw new Error('Cannot send P2P transfer to the same account');
          }

          const recipientAccount = await ledgerService.getUserAccount(recipientUserId, ctx.plan.toCurrency);
          const recipientLabel = transferStep?.recipientUsername
            ? `@${transferStep.recipientUsername}`
            : transferStep?.recipientName || recipientUserId;

          const entries: PostEntryInput[] = [];
          for (const step of ctx.plan.steps.filter((s) => s.type !== 'RESOLVE_RECIPIENT_WALLET')) {
            const senderAccount = await ledgerService.getUserAccount(ctx.plan.userId, step.fromCurrency);
            entries.push({
              accountId: senderAccount.id,
              entryType: 'CREDIT',
              amountMinor: step.fromAmountMinor,
              currency: step.fromCurrency,
              description: `Unified debit for P2P transfer to ${recipientLabel}`
            });

            if (step.fromCurrency !== ctx.plan.toCurrency) {
              const targetPortion = step.toAmountMinor ?? step.fromAmountMinor;
              const treasuryFrom = await ledgerService.getSystemAccount('TREASURY', step.fromCurrency);
              const treasuryTo = await ledgerService.getSystemAccount('TREASURY', ctx.plan.toCurrency);
              entries.push({
                accountId: treasuryFrom.id,
                entryType: 'DEBIT',
                amountMinor: step.fromAmountMinor,
                currency: step.fromCurrency,
                description: `Unified FX inward (${step.fromCurrency} -> ${ctx.plan.toCurrency})`
              });
              entries.push({
                accountId: treasuryTo.id,
                entryType: 'CREDIT',
                amountMinor: targetPortion,
                currency: ctx.plan.toCurrency,
                description: `Unified FX outward (${step.fromCurrency} -> ${ctx.plan.toCurrency})`
              });
            }
          }

          entries.push({
            accountId: recipientAccount.id,
            entryType: 'DEBIT',
            amountMinor: ctx.plan.toAmountEstimatedMinor,
            currency: ctx.plan.toCurrency,
            description: `P2P credit from user ${ctx.plan.userId}`
          });

          const tx = await ledgerService.postTransaction({
            idempotencyKey: `${ctx.idempotencyKey}_p2p_settle`,
            reference: `P2P-${ctx.plan.id.slice(0, 8)}`,
            description: `Unified P2P transfer to ${recipientLabel} (${transferStep?.recipientAccountNumber || 'account'})`,
            metadata: {
              planId: ctx.plan.id,
              senderUserId: ctx.plan.userId,
              recipientUserId,
              recipientUsername: transferStep?.recipientUsername,
              recipientAccountNumber: transferStep?.recipientAccountNumber
            },
            entries
          });

          ctx.stepData.p2pTxId = tx.id;
          ctx.stepData.fundsLocation = 'SETTLED';
          return { success: true, data: { txId: tx.id, recipientUserId } };
        },
        compensate: async () => ({ compensated: true })
      });
      return steps;
    }

    if (plan.intent === 'CREATE_MANDATE') {
      steps.push({
        name: 'SETUP_RECURRING_MANDATE',
        execute: async (ctx) => {
          const setupStep = ctx.plan.steps.find((s) => s.type === 'SETUP_MANDATE') || ctx.plan.steps[0];
          const beneficiaryIdentifier =
            setupStep?.recipientUsername ||
            setupStep?.recipientAccountNumber ||
            ctx.plan.title.replace('Create Recurring Mandate for ', '');

          const mandate = await mandatesService.createMandate({
            userId: ctx.plan.userId,
            beneficiaryIdentifier,
            currency: ctx.plan.fromCurrency,
            amountMinor: ctx.plan.fromAmountMinor,
            purpose: ctx.plan.summary,
            frequency: (ctx.plan as any).frequency || 'MONTHLY',
            maxExecutions: (ctx.plan as any).maxExecutions,
            createdPlanId: ctx.plan.id,
            deviceKeyId: ctx.plan.deviceKeyId
          });

          ctx.stepData.mandateId = mandate.id;
          return { success: true, data: { mandateId: mandate.id, mandate } };
        },
        compensate: async (ctx) => {
          if (ctx.stepData.mandateId) {
            await mandatesService.cancelMandate(
              ctx.stepData.mandateId as string,
              ctx.plan.userId,
              'Saga compensation rollback'
            );
          }
          return { compensated: true };
        }
      });
      return steps;
    }

    if (plan.intent === 'EXECUTE_PAYROLL_BATCH') {
      steps.push({
        name: 'DISBURSE_PAYROLL_BATCH',
        execute: async (ctx) => {
          let batchId = (ctx.plan as any).batchId || ctx.stepData.batchId;
          if (!batchId) {
            const db = await getDb();
            const planBatch = await db
              .selectFrom('payroll_batches')
              .select('id')
              .where('created_plan_id', '=', ctx.plan.id)
              .executeTakeFirst();
            if (planBatch) {
              batchId = planBatch.id;
            } else {
              const draftBatch = await db
                .selectFrom('payroll_batches')
                .select('id')
                .where('employer_user_id', '=', ctx.plan.userId)
                .where('status', '=', 'DRAFT')
                .orderBy('created_at', 'desc')
                .executeTakeFirst();
              if (draftBatch) {
                batchId = draftBatch.id;
              }
            }
          }

          if (!batchId) {
            throw new Error('Missing batchId in payroll execution plan');
          }

          const result = await mandatesService.executePayrollBatch(batchId, ctx.idempotencyKey);
          ctx.stepData.batchId = batchId;
          ctx.stepData.successfulDisbursements = result.successfulDisbursements;
          return { success: true, data: result };
        },
        compensate: async () => ({ compensated: true })
      });
      return steps;
    }

    if (plan.intent === 'ISSUE_CARD') {
      steps.push({
        name: 'PROVISION_VIRTUAL_CARD',
        execute: async (ctx) => {
          const step = ctx.plan.steps[0] as any;
          const cardType = step?.cardType || (ctx.plan as any)?.cardType || (ctx.plan.title.includes('Burner') || ctx.plan.title.includes('BURNER') ? 'ONE_TIME_BURNER' : 'VIRTUAL');
          const cardholderName = step?.cardholderName || (ctx.plan as any)?.cardholderName;
          const card = await cardService.createCard({
            userId: ctx.plan.userId,
            cardType,
            linkedCurrency: ctx.plan.fromCurrency,
            spendLimitMinor: ctx.plan.fromAmountMinor,
            cardholderName
          });
          ctx.stepData.cardId = card.id;
          ctx.stepData.last4 = card.last4;
          ctx.stepData.panMasked = card.panMasked;
          ctx.stepData.fundsLocation = 'CARD_ACTIVE';
          return { success: true, data: { cardId: card.id, last4: card.last4, panMasked: card.panMasked } };
        },
        compensate: async () => ({ compensated: true })
      });
      return steps;
    }

    if (plan.intent === 'TRADE_ASSET') {
      steps.push({
        name: 'EXECUTE_MARKET_TRADE',
        execute: async (ctx) => {
          const step = ctx.plan.steps[0] as any;
          const symbol = step?.symbol || (ctx.plan as any)?.symbol || 'AAPL';
          const side = (step?.side || (ctx.plan as any)?.side || 'BUY') as 'BUY' | 'SELL';
          const assetType = symbol === 'BTC' || symbol === 'ETH' || symbol === 'SOL' ? 'CRYPTO' : 'US_STOCK';
          const quote = marketService.getQuote(symbol);
          const price = quote?.currentPriceMinor || 100_00n;
          const rawQty = Number(ctx.plan.fromAmountMinor) / Number(price);
          const flooredQty = Math.max(0.0001, Math.floor(rawQty * 10_000) / 10_000);

          // Unified balance auto-sourcing for BUY orders: if direct USD is short, convert from NGN/USDC/USDT/etc.
          if (side === 'BUY') {
            const userAccount = await ledgerService.getUserAccount(ctx.plan.userId, ctx.plan.fromCurrency);
            const currentBal = await ledgerService.getAccountBalance(userAccount.id);
            if (currentBal.balanceMinor < ctx.plan.fromAmountMinor) {
              const funding = await unifiedBalanceService.planFunding(
                ctx.plan.userId,
                ctx.plan.fromCurrency,
                ctx.plan.fromAmountMinor
              );
              if (!funding.sufficient) {
                throw new Error(
                  `Insufficient unified balance across all assets (${funding.totalUnifiedFormatted} equivalent available)`
                );
              }
              const conversionLegs = funding.legs.filter((l) => l.isConversion);
              if (conversionLegs.length > 0) {
                const rebalanceEntries: PostEntryInput[] = [];
                const treasuryTo = await ledgerService.getSystemAccount('TREASURY', ctx.plan.fromCurrency);
                let totalTopUpMinor = 0n;
                for (const leg of conversionLegs) {
                  const srcAcc = await ledgerService.getUserAccount(ctx.plan.userId, leg.sourceCurrency);
                  const treasuryFrom = await ledgerService.getSystemAccount('TREASURY', leg.sourceCurrency);
                  rebalanceEntries.push(
                    {
                      accountId: srcAcc.id,
                      entryType: 'CREDIT',
                      amountMinor: leg.sourceAmountMinor,
                      currency: leg.sourceCurrency,
                      description: `Unified auto-convert to ${ctx.plan.fromCurrency} for ${symbol}`
                    },
                    {
                      accountId: treasuryFrom.id,
                      entryType: 'DEBIT',
                      amountMinor: leg.sourceAmountMinor,
                      currency: leg.sourceCurrency,
                      description: `Unified FX pool inward (${leg.sourceCurrency})`
                    }
                  );
                  totalTopUpMinor += leg.targetCoveredMinor;
                }
                rebalanceEntries.push(
                  {
                    accountId: treasuryTo.id,
                    entryType: 'CREDIT',
                    amountMinor: totalTopUpMinor,
                    currency: ctx.plan.fromCurrency,
                    description: `Unified FX pool outward (${ctx.plan.fromCurrency})`
                  },
                  {
                    accountId: userAccount.id,
                    entryType: 'DEBIT',
                    amountMinor: totalTopUpMinor,
                    currency: ctx.plan.fromCurrency,
                    description: `Unified balance auto-sourced in ${ctx.plan.fromCurrency}`
                  }
                );
                await ledgerService.postTransaction({
                  idempotencyKey: `${ctx.idempotencyKey}_trade_unified_rebalance`,
                  reference: `UNI-TRD-${ctx.plan.id.slice(0, 8)}`,
                  description: `Unified auto-conversion for ${ctx.plan.title}`,
                  entries: rebalanceEntries
                });
              }
            }
          }

          const order = await marketService.placeOrder({
            userId: ctx.plan.userId,
            symbol,
            assetType,
            side,
            orderType: 'MARKET',
            quantity: flooredQty,
            currency: ctx.plan.fromCurrency
          });
          ctx.stepData.orderId = order.id;
          ctx.stepData.fundsLocation = 'FILLED';
          return { success: true, data: { orderId: order.id, symbol, side } };
        },
        compensate: async () => ({ compensated: true })
      });
      return steps;
    }

    // Step 1: HOLD_FUNDS_IN_ESCROW
    steps.push({
      name: 'HOLD_FUNDS_IN_ESCROW',
      execute: async (ctx) => {
        const userAccount = await ledgerService.getUserAccount(ctx.plan.userId, ctx.plan.fromCurrency);
        const currentBal = await ledgerService.getAccountBalance(userAccount.id);

        // Unified balance auto-sourcing: if direct fromCurrency is short, convert automatically from funded user assets
        if (currentBal.balanceMinor < ctx.plan.fromAmountMinor) {
          const funding = await unifiedBalanceService.planFunding(
            ctx.plan.userId,
            ctx.plan.fromCurrency,
            ctx.plan.fromAmountMinor
          );
          if (!funding.sufficient) {
            throw new Error(
              `Insufficient unified balance across all assets (${funding.totalUnifiedFormatted} equivalent available)`
            );
          }

          const conversionLegs = funding.legs.filter((l) => l.isConversion);
          if (conversionLegs.length > 0) {
            const rebalanceEntries: PostEntryInput[] = [];
            const treasuryTo = await ledgerService.getSystemAccount('TREASURY', ctx.plan.fromCurrency);
            let totalTopUpMinor = 0n;

            for (const leg of conversionLegs) {
              const srcAcc = await ledgerService.getUserAccount(ctx.plan.userId, leg.sourceCurrency);
              const treasuryFrom = await ledgerService.getSystemAccount('TREASURY', leg.sourceCurrency);
              rebalanceEntries.push({
                accountId: srcAcc.id,
                entryType: 'CREDIT',
                amountMinor: leg.sourceAmountMinor,
                currency: leg.sourceCurrency,
                description: `Unified auto-convert to ${ctx.plan.fromCurrency}`
              });
              rebalanceEntries.push({
                accountId: treasuryFrom.id,
                entryType: 'DEBIT',
                amountMinor: leg.sourceAmountMinor,
                currency: leg.sourceCurrency,
                description: `Unified FX pool inward (${leg.sourceCurrency})`
              });
              totalTopUpMinor += leg.targetCoveredMinor;
            }

            rebalanceEntries.push({
              accountId: treasuryTo.id,
              entryType: 'CREDIT',
              amountMinor: totalTopUpMinor,
              currency: ctx.plan.fromCurrency,
              description: `Unified FX pool outward (${ctx.plan.fromCurrency})`
            });
            rebalanceEntries.push({
              accountId: userAccount.id,
              entryType: 'DEBIT',
              amountMinor: totalTopUpMinor,
              currency: ctx.plan.fromCurrency,
              description: `Unified balance auto-sourced in ${ctx.plan.fromCurrency}`
            });

            await ledgerService.postTransaction({
              idempotencyKey: `${ctx.idempotencyKey}_step0_unified_rebalance`,
              reference: `UNI-${ctx.plan.id.slice(0, 8)}`,
              description: `Unified multi-asset auto-conversion for ${ctx.plan.title}`,
              entries: rebalanceEntries
            });
          }
        }

        const escrowAccount = await ledgerService.getSystemAccount('ESCROW', ctx.plan.fromCurrency);

        const tx = await ledgerService.postTransaction({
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
        const userAccount = await ledgerService.getUserAccount(ctx.plan.userId, ctx.plan.fromCurrency);
        const sourceHoldingAccount = await this.resolveHoldingAccount(
          ctx.stepData.fundsLocation,
          ctx.plan.fromCurrency
        );

        await ledgerService.postTransaction({
          idempotencyKey: `${ctx.idempotencyKey}_step1_comp`,
          reference: `COMP-HOLD-${ctx.plan.id.slice(0, 8)}`,
          description: `Refund hold from ${ctx.stepData.fundsLocation || 'ESCROW'} for plan ${ctx.plan.id}`,
          entries: [
            {
              accountId: sourceHoldingAccount.id,
              entryType: 'CREDIT',
              amountMinor: ctx.plan.fromAmountMinor,
              currency: ctx.plan.fromCurrency,
              description: 'Release holding balance back to user wallet'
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

        ctx.stepData.fundsLocation = 'REFUNDED';
        return { compensated: true };
      }
    });

    // Step 2: EXECUTE_PROVIDER_RAIL (with clearing account transit for money in flight)
    steps.push({
      name: 'EXECUTE_PROVIDER_RAIL',
      execute: async (ctx) => {
        const providerStep = ctx.plan.steps.find(
          (s) => s.type === 'EXECUTE_CONVERSION' || s.type === 'PAYOUT'
        );
        const providerId = providerStep?.providerId || 'mock-fx-swap';
        const provider = providerRegistry.getAdapter(providerId);

        if ((ctx.plan as any)._simulateProviderFailure) {
          throw new Error('Partner rail simulated connectivity timeout');
        }

        const escrowAccount = await ledgerService.getSystemAccount('ESCROW', ctx.plan.fromCurrency);
        const clearingAccount = await ledgerService.getSystemAccount('CLEARING', ctx.plan.fromCurrency);
        await ledgerService.postTransaction({
          idempotencyKey: `${ctx.idempotencyKey}_step2_clearing_transit`,
          reference: `CLR-${ctx.plan.id.slice(0, 8)}`,
          description: 'Transit to clearing for provider rail',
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
          userId: ctx.plan.userId,
          metadata: (ctx.stepData.providerMetadata as Record<string, unknown> | undefined)
        });

        const normalized = this.normalizeProviderStatus(result.status);
        if (normalized === 'FAILED') {
          return { success: false, error: result.failureReason || 'Provider execution failed' };
        }

        ctx.stepData.providerRef = result.providerRef;

        const isAsync =
          provider.isAsync === true ||
          provider.providerId === 'yellow-card' ||
          provider.providerId === 'mock-async-rail' ||
          (ctx.plan as any)._asyncRail === true ||
          normalized === 'PENDING' ||
          normalized === 'PROCESSING' ||
          normalized === 'REQUIRES_REVIEW';

        if (isAsync) {
          return {
            success: true,
            waitingForEvent: true,
            waitingForEventRef: result.providerRef,
            data: { ...result, status: normalized }
          };
        }

        return { success: true, data: result };
      },
      compensate: async (ctx) => {
        const providerRef = ctx.stepData.providerRef as string;
        if (providerRef) {
          const providerStep = ctx.plan.steps.find(
            (s) => s.type === 'EXECUTE_CONVERSION' || s.type === 'PAYOUT'
          );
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
        const userTargetAccount = await ledgerService.getUserAccount(ctx.plan.userId, ctx.plan.toCurrency);
        const treasuryTarget = await ledgerService.getSystemAccount('TREASURY', ctx.plan.toCurrency);
        const sourceHolding = await this.resolveHoldingAccount(
          ctx.stepData.fundsLocation,
          ctx.plan.fromCurrency
        );
        const settlementSource = await ledgerService.getSystemAccount('SETTLEMENT', ctx.plan.fromCurrency);

        await ledgerService.postTransaction({
          idempotencyKey: `${ctx.idempotencyKey}_step3_settle`,
          reference: `SETTLE-${ctx.plan.id.slice(0, 8)}`,
          description: `Settle ${ctx.plan.toCurrency} for ${ctx.plan.title}`,
          entries: [
            {
              accountId: sourceHolding.id,
              entryType: 'CREDIT',
              amountMinor: ctx.plan.fromAmountMinor,
              currency: ctx.plan.fromCurrency,
              description: `Clear ${ctx.stepData.fundsLocation || 'holding'} balance to settlement`
            },
            {
              accountId: settlementSource.id,
              entryType: 'DEBIT',
              amountMinor: ctx.plan.fromAmountMinor,
              currency: ctx.plan.fromCurrency,
              description: 'Transfer to settlement clearing'
            },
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

        ctx.stepData.fundsLocation = 'SETTLED';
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
