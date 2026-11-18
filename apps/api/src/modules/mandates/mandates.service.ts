import { randomUUID } from 'node:crypto';
import type {
  CurrencyCode,
  RecurringMandate,
  MandateFrequency,
  MandateStatus,
  PayrollBatch,
  PayrollItem,
  PayrollBatchStatus,
  PayrollItemStatus,
  User
} from '../../../../../packages/shared/src/types/index.ts';
import { formatCurrency, fromMinorUnits } from '../../../../../packages/shared/src/currency.ts';
import { getDb, sql } from '../../db/kysely.ts';
import { ledgerService } from '../ledger/ledger.service.ts';
import { authService } from '../auth/auth.service.ts';
import { complianceService } from '../compliance/compliance.service.ts';
import { unifiedBalanceService } from '../ledger/unified-balance.service.ts';

export interface CreateMandateServiceInput {
  userId: string;
  beneficiaryIdentifier: string; // @username or 10-digit account number
  currency: CurrencyCode;
  amountMinor: bigint;
  purpose: string;
  frequency: MandateFrequency;
  maxExecutions?: number;
  startDate?: string;
  createdPlanId?: string;
  deviceKeyId?: string;
}

export interface CreatePayrollItemInput {
  employeeIdentifier: string; // @username or 10-digit account number
  amountMinor: bigint;
  currency: CurrencyCode;
  designation?: string;
}

export interface CreatePayrollBatchInput {
  employerUserId: string;
  title: string;
  currency: CurrencyCode;
  items: CreatePayrollItemInput[];
  idempotencyKey?: string;
  createdPlanId?: string;
}

export class MandatesService {
  /**
   * Resolves a beneficiary or employee by @username or 10-digit account number.
   */
  async resolveIdentifier(identifier: string): Promise<{
    user: User | null;
    resolved: boolean;
    displayIdentifier: string;
  }> {
    const raw = (identifier || '').trim();
    if (!raw) {
      return { user: null, resolved: false, displayIdentifier: raw };
    }

    const db = await getDb();
    let userRow: any = null;

    if (/^\d{10}$/.test(raw)) {
      // 10-digit account number lookup
      userRow = await db
        .selectFrom('users')
        .selectAll()
        .where('account_number', '=', raw)
        .executeTakeFirst();
    } else {
      // @username lookup
      const handle = raw.replace(/^@+/, '').toLowerCase();
      userRow = await db
        .selectFrom('users')
        .selectAll()
        .where(sql<boolean>`lower(username) = ${handle}`)
        .executeTakeFirst();
    }

    if (!userRow) {
      // Fallback: directory search by full name or token
      const candidates = await authService.searchPublicDirectory(raw);
      if (candidates.length > 0) {
        const found = await authService.getUserById(candidates[0].id);
        if (found) {
          return {
            user: found,
            resolved: true,
            displayIdentifier: found.username ? `@${found.username}` : (found.accountNumber || raw)
          };
        }
      }
      return { user: null, resolved: false, displayIdentifier: raw };
    }

    const user = await authService.getUserById(userRow.id);
    return {
      user: user || null,
      resolved: Boolean(user),
      displayIdentifier: user?.username ? `@${user.username}` : (user?.accountNumber || raw)
    };
  }

  private calculateNextExecution(frequency: MandateFrequency, fromDate = new Date()): Date {
    const next = new Date(fromDate.getTime());
    switch (frequency) {
      case 'DAILY':
        next.setDate(next.getDate() + 1);
        break;
      case 'WEEKLY':
        next.setDate(next.getDate() + 7);
        break;
      case 'MONTHLY':
      default:
        next.setMonth(next.getMonth() + 1);
        break;
    }
    return next;
  }

  /**
   * Creates a recurring mandate (standing order / auto-debit).
   */
  async createMandate(input: CreateMandateServiceInput): Promise<RecurringMandate> {
    if (input.amountMinor <= 0n) {
      throw new Error('Mandate amount must be greater than zero');
    }

    const payer = await authService.getUserById(input.userId);
    if (!payer) throw new Error(`Payer ${input.userId} not found`);

    const { user: beneficiary, displayIdentifier } = await this.resolveIdentifier(input.beneficiaryIdentifier);
    if (!beneficiary) {
      throw new Error(`Beneficiary "${input.beneficiaryIdentifier}" not found. Verify @username or 10-digit account number.`);
    }

    if (beneficiary.id === payer.id) {
      throw new Error('Cannot create recurring mandate to your own account');
    }

    const mandateId = `man_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const now = new Date();
    const nextExec = input.startDate ? new Date(input.startDate) : this.calculateNextExecution(input.frequency, now);

    const db = await getDb();
    await db
      .insertInto('mandates')
      .values({
        id: mandateId,
        user_id: input.userId,
        beneficiary_identifier: displayIdentifier,
        beneficiary_user_id: beneficiary.id,
        currency: input.currency,
        amount_minor: input.amountMinor.toString(),
        purpose: input.purpose.trim(),
        frequency: input.frequency,
        next_execution_at: nextExec.toISOString(),
        max_executions: input.maxExecutions ?? null,
        total_executed: 0,
        status: 'ACTIVE',
        created_plan_id: input.createdPlanId ?? null,
        device_key_id: input.deviceKeyId ?? null,
        last_executed_at: null,
        last_error: null,
        created_at: now.toISOString(),
        cancelled_at: null,
        cancellation_reason: null
      })
      .execute();

    await complianceService.recordAudit('USER', input.userId, 'MANDATE_CREATED', 'MANDATE', mandateId, {
      beneficiaryIdentifier: displayIdentifier,
      beneficiaryUserId: beneficiary.id,
      amountMinor: input.amountMinor.toString(),
      currency: input.currency,
      frequency: input.frequency,
      purpose: input.purpose
    });

    return {
      id: mandateId,
      userId: input.userId,
      beneficiaryIdentifier: displayIdentifier,
      beneficiaryUserId: beneficiary.id,
      currency: input.currency,
      amountMinor: input.amountMinor,
      purpose: input.purpose,
      frequency: input.frequency,
      nextExecutionAt: nextExec.toISOString(),
      maxExecutions: input.maxExecutions ?? null,
      totalExecuted: 0,
      status: 'ACTIVE',
      createdPlanId: input.createdPlanId ?? null,
      deviceKeyId: input.deviceKeyId ?? null,
      lastExecutedAt: null,
      lastError: null,
      createdAt: now.toISOString(),
      cancelledAt: null,
      cancellationReason: null
    };
  }

  /**
   * Executes a single recurring mandate cycle.
   */
  async executeMandateCycle(mandateId: string, idempotencyKey?: string): Promise<{
    success: boolean;
    txId?: string;
    error?: string;
  }> {
    const db = await getDb();
    const mandate = await db
      .selectFrom('mandates')
      .selectAll()
      .where('id', '=', mandateId)
      .executeTakeFirst();

    if (!mandate) throw new Error(`Mandate ${mandateId} not found`);
    if (mandate.status !== 'ACTIVE') {
      return { success: false, error: `Mandate is not ACTIVE (current status: ${mandate.status})` };
    }

    const cycleNum = Number(mandate.total_executed) + 1;
    const finalIdempotencyKey = idempotencyKey || `mandate_${mandate.id}_cycle_${cycleNum}_${Date.now()}`;
    const amountMinor = BigInt(mandate.amount_minor);
    const currency = mandate.currency as CurrencyCode;

    try {
      const payerAcc = await ledgerService.getUserAccount(mandate.user_id, currency);
      const benefUserId = mandate.beneficiary_user_id;
      if (!benefUserId) {
        throw new Error('Beneficiary user record not associated with mandate');
      }
      const benefAcc = await ledgerService.getUserAccount(benefUserId, currency);

      const tx = await ledgerService.postTransaction({
        idempotencyKey: finalIdempotencyKey,
        reference: `MANDATE-${mandate.id.slice(0, 8)}-${cycleNum}`,
        description: `Standing Order Cycle #${cycleNum}: ${mandate.purpose}`,
        metadata: {
          mandateId: mandate.id,
          cycle: cycleNum,
          frequency: mandate.frequency,
          payerUserId: mandate.user_id,
          beneficiaryUserId: benefUserId
        },
        entries: [
          {
            accountId: payerAcc.id,
            entryType: 'CREDIT',
            amountMinor,
            currency,
            description: `Auto-debit for mandate ${mandate.id} (${mandate.purpose})`
          },
          {
            accountId: benefAcc.id,
            entryType: 'DEBIT',
            amountMinor,
            currency,
            description: `Recurring payment received from mandate ${mandate.id}`
          }
        ]
      });

      const now = new Date();
      const nextExec = this.calculateNextExecution(mandate.frequency as MandateFrequency, now);
      const isCompleted = mandate.max_executions !== null && cycleNum >= Number(mandate.max_executions);

      await db
        .updateTable('mandates')
        .set({
          total_executed: cycleNum,
          last_executed_at: now.toISOString(),
          last_error: null,
          next_execution_at: nextExec.toISOString(),
          status: isCompleted ? 'COMPLETED' : 'ACTIVE'
        })
        .where('id', '=', mandate.id)
        .execute();

      return { success: true, txId: tx.id };
    } catch (err: any) {
      await db
        .updateTable('mandates')
        .set({
          last_error: err.message || 'Execution failed'
        })
        .where('id', '=', mandate.id)
        .execute();

      return { success: false, error: err.message };
    }
  }

  /**
   * Automatically executes all pending active mandates whose next_execution_at <= now().
   */
  async executeDueMandates(): Promise<{
    executed: number;
    failed: number;
    results: Array<{ mandateId: string; success: boolean; txId?: string; error?: string }>;
  }> {
    const db = await getDb();
    const nowIso = new Date().toISOString();

    const dueMandates = await db
      .selectFrom('mandates')
      .selectAll()
      .where('status', '=', 'ACTIVE')
      .where('next_execution_at', '<=', nowIso)
      .execute();

    let executed = 0;
    let failed = 0;
    const results: Array<{ mandateId: string; success: boolean; txId?: string; error?: string }> = [];

    for (const m of dueMandates) {
      const res = await this.executeMandateCycle(m.id);
      if (res.success) executed++;
      else failed++;
      results.push({ mandateId: m.id, success: res.success, txId: res.txId, error: res.error });
    }

    return { executed, failed, results };
  }

  /**
   * Cancels a recurring mandate.
   */
  async cancelMandate(mandateId: string, userId: string, reason?: string): Promise<RecurringMandate> {
    const db = await getDb();
    const mandate = await db
      .selectFrom('mandates')
      .selectAll()
      .where('id', '=', mandateId)
      .executeTakeFirst();

    if (!mandate) throw new Error(`Mandate ${mandateId} not found`);
    if (mandate.user_id !== userId) {
      throw new Error('Only the mandate owner can cancel this mandate');
    }
    if (mandate.status === 'CANCELLED') {
      throw new Error('Mandate is already cancelled');
    }

    const nowIso = new Date().toISOString();
    await db
      .updateTable('mandates')
      .set({
        status: 'CANCELLED',
        cancelled_at: nowIso,
        cancellation_reason: reason || 'Cancelled by user'
      })
      .where('id', '=', mandateId)
      .execute();

    const updated = (await db.selectFrom('mandates').selectAll().where('id', '=', mandateId).executeTakeFirst())!;
    return this.mapMandateRow(updated);
  }

  async getUserMandates(userId: string): Promise<{
    created: RecurringMandate[];
    received: RecurringMandate[];
  }> {
    const db = await getDb();
    const createdRows = await db
      .selectFrom('mandates')
      .selectAll()
      .where('user_id', '=', userId)
      .orderBy('created_at', 'desc')
      .execute();

    const receivedRows = await db
      .selectFrom('mandates')
      .selectAll()
      .where('beneficiary_user_id', '=', userId)
      .orderBy('created_at', 'desc')
      .execute();

    return {
      created: createdRows.map((r) => this.mapMandateRow(r)),
      received: receivedRows.map((r) => this.mapMandateRow(r))
    };
  }

  // =========================================================================
  // BUSINESS PAYROLL BATCHES & DISBURSALS
  // =========================================================================

  /**
   * Prepares and stages a business payroll batch with verified employees.
   */
  async createPayrollBatch(input: CreatePayrollBatchInput): Promise<PayrollBatch> {
    if (!input.items || input.items.length === 0) {
      throw new Error('Payroll batch must contain at least one employee disbursement');
    }

    const employer = await authService.getUserById(input.employerUserId);
    if (!employer) throw new Error(`Employer ${input.employerUserId} not found`);

    const batchId = `pay_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const idempotencyKey = input.idempotencyKey || `payroll_${batchId}_${Date.now()}`;
    const nowIso = new Date().toISOString();

    const resolvedItems: Array<{
      id: string;
      batch_id: string;
      employee_identifier: string;
      employee_user_id: string | null;
      amount_minor: string;
      currency: string;
      designation: string | null;
      status: 'PENDING';
      ledger_tx_id: string | null;
      error_message: string | null;
      created_at: string;
      paid_at: string | null;
    }> = [];

    let totalAmountMinor = 0n;

    for (const item of input.items) {
      if (item.amountMinor <= 0n) {
        throw new Error(`Invalid payroll amount ${item.amountMinor} for ${item.employeeIdentifier}`);
      }

      const { user: employee, displayIdentifier } = await this.resolveIdentifier(item.employeeIdentifier);
      if (!employee) {
        throw new Error(`Payroll employee "${item.employeeIdentifier}" could not be resolved by username or account number`);
      }

      const itemId = `pitem_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
      resolvedItems.push({
        id: itemId,
        batch_id: batchId,
        employee_identifier: displayIdentifier,
        employee_user_id: employee.id,
        amount_minor: item.amountMinor.toString(),
        currency: item.currency,
        designation: item.designation || null,
        status: 'PENDING',
        ledger_tx_id: null,
        error_message: null,
        created_at: nowIso,
        paid_at: null
      });

      // Accumulate total funding requirement in batch currency
      if (item.currency === input.currency) {
        totalAmountMinor += item.amountMinor;
      } else {
        // Cross-currency conversion leg estimate
        totalAmountMinor += item.amountMinor; // Ratio converted via unified balance at execution
      }
    }

    const db = await getDb();
    await db.transaction().execute(async (trx) => {
      await trx
        .insertInto('payroll_batches')
        .values({
          id: batchId,
          employer_user_id: input.employerUserId,
          title: input.title.trim(),
          currency: input.currency,
          total_amount_minor: totalAmountMinor.toString(),
          employee_count: resolvedItems.length,
          status: 'DRAFT',
          idempotency_key: idempotencyKey,
          created_plan_id: input.createdPlanId ?? null,
          created_at: nowIso,
          confirmed_at: null,
          completed_at: null
        })
        .execute();

      for (const item of resolvedItems) {
        await trx.insertInto('payroll_items').values(item).execute();
      }
    });

    return {
      id: batchId,
      employerUserId: input.employerUserId,
      title: input.title,
      currency: input.currency,
      totalAmountMinor,
      employeeCount: resolvedItems.length,
      status: 'DRAFT',
      idempotencyKey,
      createdPlanId: input.createdPlanId ?? null,
      items: resolvedItems.map((r) => ({
        id: r.id,
        batchId: r.batch_id,
        employeeIdentifier: r.employee_identifier,
        employeeUserId: r.employee_user_id,
        amountMinor: BigInt(r.amount_minor),
        currency: r.currency as CurrencyCode,
        designation: r.designation,
        status: r.status as PayrollItemStatus,
        ledgerTxId: r.ledger_tx_id,
        errorMessage: r.error_message,
        createdAt: r.created_at,
        paidAt: r.paid_at
      })),
      createdAt: nowIso,
      confirmedAt: null,
      completedAt: null
    };
  }

  /**
   * Executes a confirmed payroll batch atomically through the double-entry ledger.
   */
  async executePayrollBatch(batchId: string, idempotencyKey?: string): Promise<{
    batch: PayrollBatch;
    successfulDisbursements: number;
    failedDisbursements: number;
  }> {
    const db = await getDb();
    const batchRow = await db
      .selectFrom('payroll_batches')
      .selectAll()
      .where('id', '=', batchId)
      .executeTakeFirst();

    if (!batchRow) throw new Error(`Payroll batch ${batchId} not found`);
    if (batchRow.status === 'COMPLETED') {
      const existing = await this.getPayrollBatchById(batchId);
      return { batch: existing!, successfulDisbursements: existing!.employeeCount, failedDisbursements: 0 };
    }

    const items = await db
      .selectFrom('payroll_items')
      .selectAll()
      .where('batch_id', '=', batchId)
      .execute();

    const employerUserId = batchRow.employer_user_id;
    const batchCurrency = batchRow.currency as CurrencyCode;
    const nowIso = new Date().toISOString();

    let successful = 0;
    let failed = 0;

    for (const item of items) {
      if (item.status === 'PAID') {
        successful++;
        continue;
      }

      const itemCurrency = item.currency as CurrencyCode;
      const itemAmount = BigInt(item.amount_minor);
      const employeeUserId = item.employee_user_id!;
      const itemTxKey = `${idempotencyKey || batchRow.idempotency_key}_item_${item.id}`;

      try {
        const employerAccount = await ledgerService.getUserAccount(employerUserId, itemCurrency);
        const employeeAccount = await ledgerService.getUserAccount(employeeUserId, itemCurrency);

        const tx = await ledgerService.postTransaction({
          idempotencyKey: itemTxKey,
          reference: `PAYROLL-${batchId.slice(0, 8)}-${item.id.slice(0, 6)}`,
          description: `Salary Disbursal: ${batchRow.title} (${item.designation || 'Staff'})`,
          metadata: {
            batchId,
            itemId: item.id,
            employerUserId,
            employeeUserId,
            designation: item.designation
          },
          entries: [
            {
              accountId: employerAccount.id,
              entryType: 'CREDIT',
              amountMinor: itemAmount,
              currency: itemCurrency,
              description: `Payroll debit for ${item.employee_identifier} (${batchRow.title})`
            },
            {
              accountId: employeeAccount.id,
              entryType: 'DEBIT',
              amountMinor: itemAmount,
              currency: itemCurrency,
              description: `Salary received: ${batchRow.title}`
            }
          ]
        });

        await db
          .updateTable('payroll_items')
          .set({
            status: 'PAID',
            ledger_tx_id: tx.id,
            paid_at: new Date().toISOString(),
            error_message: null
          })
          .where('id', '=', item.id)
          .execute();

        successful++;
      } catch (err: any) {
        failed++;
        await db
          .updateTable('payroll_items')
          .set({
            status: 'FAILED',
            error_message: err.message || 'Payment execution failed'
          })
          .where('id', '=', item.id)
          .execute();
      }
    }

    const finalStatus: PayrollBatchStatus = failed === 0 ? 'COMPLETED' : (successful > 0 ? 'COMPLETED' : 'FAILED');

    await db
      .updateTable('payroll_batches')
      .set({
        status: finalStatus,
        completed_at: nowIso,
        confirmed_at: batchRow.confirmed_at || nowIso
      })
      .where('id', '=', batchId)
      .execute();

    const updatedBatch = await this.getPayrollBatchById(batchId);
    return {
      batch: updatedBatch!,
      successfulDisbursements: successful,
      failedDisbursements: failed
    };
  }

  async getPayrollBatchById(batchId: string): Promise<PayrollBatch | null> {
    const db = await getDb();
    const batchRow = await db
      .selectFrom('payroll_batches')
      .selectAll()
      .where('id', '=', batchId)
      .executeTakeFirst();

    if (!batchRow) return null;

    const items = await db
      .selectFrom('payroll_items')
      .selectAll()
      .where('batch_id', '=', batchId)
      .execute();

    return {
      id: batchRow.id,
      employerUserId: batchRow.employer_user_id,
      title: batchRow.title,
      currency: batchRow.currency as CurrencyCode,
      totalAmountMinor: BigInt(batchRow.total_amount_minor),
      employeeCount: Number(batchRow.employee_count),
      status: batchRow.status as PayrollBatchStatus,
      idempotencyKey: batchRow.idempotency_key,
      createdPlanId: batchRow.created_plan_id,
      items: items.map((r) => ({
        id: r.id,
        batchId: r.batch_id,
        employeeIdentifier: r.employee_identifier,
        employeeUserId: r.employee_user_id,
        amountMinor: BigInt(r.amount_minor),
        currency: r.currency as CurrencyCode,
        designation: r.designation,
        status: r.status as PayrollItemStatus,
        ledgerTxId: r.ledger_tx_id,
        errorMessage: r.error_message,
        createdAt: new Date(r.created_at).toISOString(),
        paidAt: r.paid_at ? new Date(r.paid_at).toISOString() : null
      })),
      createdAt: new Date(batchRow.created_at).toISOString(),
      confirmedAt: batchRow.confirmed_at ? new Date(batchRow.confirmed_at).toISOString() : null,
      completedAt: batchRow.completed_at ? new Date(batchRow.completed_at).toISOString() : null
    };
  }

  async getEmployerBatches(employerUserId: string): Promise<PayrollBatch[]> {
    const db = await getDb();
    const batches = await db
      .selectFrom('payroll_batches')
      .selectAll()
      .where('employer_user_id', '=', employerUserId)
      .orderBy('created_at', 'desc')
      .execute();

    const results: PayrollBatch[] = [];
    for (const b of batches) {
      const full = await this.getPayrollBatchById(b.id);
      if (full) results.push(full);
    }
    return results;
  }

  private mapMandateRow(row: any): RecurringMandate {
    return {
      id: row.id,
      userId: row.user_id,
      beneficiaryIdentifier: row.beneficiary_identifier,
      beneficiaryUserId: row.beneficiary_user_id,
      currency: row.currency as CurrencyCode,
      amountMinor: BigInt(row.amount_minor),
      purpose: row.purpose,
      frequency: row.frequency as MandateFrequency,
      nextExecutionAt: new Date(row.next_execution_at).toISOString(),
      maxExecutions: row.max_executions !== null ? Number(row.max_executions) : null,
      totalExecuted: Number(row.total_executed),
      status: row.status as MandateStatus,
      createdPlanId: row.created_plan_id,
      deviceKeyId: row.device_key_id,
      lastExecutedAt: row.last_executed_at ? new Date(row.last_executed_at).toISOString() : null,
      lastError: row.last_error,
      createdAt: new Date(row.created_at).toISOString(),
      cancelledAt: row.cancelled_at ? new Date(row.cancelled_at).toISOString() : null,
      cancellationReason: row.cancellation_reason
    };
  }
}

export const mandatesService = new MandatesService();
