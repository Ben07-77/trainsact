import type {
  CurrencyCode,
  ReconciliationReport
} from '../../../../../packages/shared/src/types/index.ts';
import { safeJsonStringify } from '../../../../../packages/shared/src/crypto.ts';
import { getDb } from '../../db/kysely.ts';
import { complianceService } from '../compliance/compliance.service.ts';
import { actionPlanService } from '../action-plan/action-plan.service.ts';

export interface ProviderStatementItem {
  providerRef: string;
  amountMinor: bigint;
  currency: CurrencyCode;
  status: 'COMPLETED' | 'FAILED' | 'PROCESSING' | 'REQUIRES_REVIEW';
  timestamp: string;
  externalFeeMinor?: bigint;
}

export class ReconciliationService {
  /**
   * Compares daily provider statements with Postgres ledger & saga state,
   * inspects CLEARING/SUSPENSE balances & open dead letters, and flags all breaks
   * strictly without auto-fixing.
   */
  async runDailyReconciliation(
    providerId: string,
    statementItems: ProviderStatementItem[],
    reconciliationDate: string = new Date().toISOString().split('T')[0]
  ): Promise<ReconciliationReport> {
    const discrepancies: ReconciliationReport['discrepancies'] = [];
    let matchedCount = 0;

    const db = await getDb();
    const sagas = await db.selectFrom('saga_executions').selectAll().execute();

    const providerSagas = new Map<
      string,
      { sagaId: string; planId: string; status: string; amountMinor: bigint; currency: CurrencyCode }
    >();

    for (const saga of sagas) {
      const plan = await actionPlanService.getPlan(saga.plan_id);
      if (!plan) continue;

      const providerStep = plan.steps.find(
        (s) => s.type === 'EXECUTE_CONVERSION' || s.type === 'PAYOUT'
      );
      if (
        providerStep &&
        (providerStep.providerId === providerId ||
          (saga.waiting_for_event_ref &&
            ((providerId === 'yellow-card' && saga.waiting_for_event_ref.startsWith('yc_')) ||
              (providerId === 'mock-async-rail' && saga.waiting_for_event_ref.startsWith('async_')))))
      ) {
        const ref = saga.waiting_for_event_ref || `ref_${saga.id}`;
        providerSagas.set(ref, {
          sagaId: saga.id,
          planId: plan.id,
          status: saga.status,
          amountMinor: plan.fromAmountMinor,
          currency: plan.fromCurrency
        });
      }
    }

    const matchedProviderRefs = new Set<string>();

    for (const item of statementItems) {
      const ledgerRecord = providerSagas.get(item.providerRef);

      if (!ledgerRecord) {
        discrepancies.push({
          type: 'MISSING_IN_LEDGER',
          providerRef: item.providerRef,
          providerAmountMinor: item.amountMinor.toString(),
          details: `Provider statement contains transaction ${item.providerRef} for ${item.amountMinor} ${item.currency} with no corresponding record in internal ledger.`
        });
        continue;
      }

      matchedProviderRefs.add(item.providerRef);

      if (ledgerRecord.amountMinor !== item.amountMinor) {
        discrepancies.push({
          type: 'AMOUNT_MISMATCH',
          providerRef: item.providerRef,
          ledgerTxId: ledgerRecord.sagaId,
          ledgerAmountMinor: ledgerRecord.amountMinor.toString(),
          providerAmountMinor: item.amountMinor.toString(),
          details: `Amount mismatch: Internal ledger recorded ${ledgerRecord.amountMinor} ${ledgerRecord.currency}, but provider settled ${item.amountMinor} ${item.currency}.`
        });
      }

      const ledgerStatusNormalized: ProviderStatementItem['status'] =
        ledgerRecord.status === 'COMPLETED' || ledgerRecord.status === 'EXECUTED'
          ? 'COMPLETED'
          : ledgerRecord.status === 'FAILED' || ledgerRecord.status === 'COMPENSATED' || ledgerRecord.status === 'DEAD_LETTER'
            ? 'FAILED'
            : ledgerRecord.status === 'REQUIRES_REVIEW'
              ? 'REQUIRES_REVIEW'
              : 'PROCESSING';

      if (ledgerStatusNormalized !== item.status) {
        discrepancies.push({
          type: 'STATUS_MISMATCH',
          providerRef: item.providerRef,
          ledgerTxId: ledgerRecord.sagaId,
          details: `Status mismatch: Internal ledger status is ${ledgerRecord.status}, but provider statement reports ${item.status}.`
        });
      }

      if (ledgerRecord.amountMinor === item.amountMinor && ledgerStatusNormalized === item.status) {
        matchedCount++;
      }
    }

    for (const [ref, rec] of providerSagas.entries()) {
      if (!matchedProviderRefs.has(ref) && (rec.status === 'COMPLETED' || rec.status === 'RUNNING')) {
        discrepancies.push({
          type: 'MISSING_IN_PROVIDER',
          providerRef: ref,
          ledgerTxId: rec.sagaId,
          ledgerAmountMinor: rec.amountMinor.toString(),
          details: `Internal ledger has transaction ${ref} marked ${rec.status}, but it is missing from provider daily statement.`
        });
      }
    }

    // Audit CLEARING & SUSPENSE balances and flag holds/breaks WITHOUT auto-fixing
    const systemBalances = await db
      .selectFrom('accounts as a')
      .innerJoin('account_balances as b', 'b.account_id', 'a.id')
      .select(['a.code', 'a.currency', 'b.balance_minor'])
      .where((eb) => eb.or([eb('a.code', 'like', 'SYS:CLEARING:%'), eb('a.code', 'like', 'SYS:SUSPENSE:%')]))
      .execute();

    const clearingBalanceByCurrency: Record<string, string> = {};
    const suspenseBalanceByCurrency: Record<string, string> = {};

    for (const row of systemBalances) {
      const bal = BigInt(row.balance_minor);
      if (row.code.startsWith('SYS:SUSPENSE:')) {
        suspenseBalanceByCurrency[row.currency] = bal.toString();
        if (bal > 0n) {
          discrepancies.push({
            type: 'SUSPENSE_HOLD',
            providerRef: row.code,
            ledgerAmountMinor: bal.toString(),
            details: `Quarantined suspense balance of ${bal} ${row.currency} requires manual/webhook resolution (not auto-fixed).`
          });
        }
      } else if (row.code.startsWith('SYS:CLEARING:')) {
        clearingBalanceByCurrency[row.currency] = bal.toString();
        if (bal > 0n && statementItems.length > 0 && !discrepancies.some((d) => d.type === 'STATUS_MISMATCH')) {
          discrepancies.push({
            type: 'CLEARING_STALE',
            providerRef: row.code,
            ledgerAmountMinor: bal.toString(),
            details: `Unsettled clearing balance of ${bal} ${row.currency} remains in transit.`
          });
        }
      }
    }

    const openDeadLetters = await db
      .selectFrom('saga_dead_letters')
      .select(['id', 'provider_ref', 'amount_minor', 'currency', 'reason'])
      .where('status', '=', 'OPEN')
      .execute();

    const report: ReconciliationReport = {
      reconciliationDate,
      providerId,
      totalLedgerTxCount: providerSagas.size,
      totalProviderTxCount: statementItems.length,
      matchedCount,
      clearingBalanceByCurrency,
      suspenseBalanceByCurrency,
      openDeadLettersCount: openDeadLetters.length,
      discrepancies,
      reconciled: discrepancies.length === 0 && openDeadLetters.length === 0
    };

    const reportId = `rec_${reconciliationDate}_${providerId}`;
    await db
      .insertInto('reconciliation_reports')
      .values({
        id: reportId,
        reconciliation_date: reconciliationDate,
        provider_id: providerId,
        reconciled: report.reconciled,
        report_data: safeJsonStringify(report),
        created_at: new Date().toISOString()
      })
      .onConflict((oc) =>
        oc.column('id').doUpdateSet({
          reconciled: report.reconciled,
          report_data: safeJsonStringify(report)
        })
      )
      .execute();

    await complianceService.recordAudit(
      'SYSTEM',
      'reconciliation_engine',
      'DAILY_RECONCILIATION_RUN',
      'RECONCILIATION',
      reportId,
      {
        providerId,
        reconciled: report.reconciled,
        matchedCount,
        openDeadLettersCount: openDeadLetters.length,
        discrepanciesCount: discrepancies.length
      }
    );

    return report;
  }

  async getReport(date: string, providerId: string): Promise<ReconciliationReport | undefined> {
    const db = await getDb();
    const row = await db
      .selectFrom('reconciliation_reports')
      .selectAll()
      .where('id', '=', `rec_${date}_${providerId}`)
      .executeTakeFirst();
    if (!row) return undefined;
    return typeof row.report_data === 'string' ? JSON.parse(row.report_data) : (row.report_data as ReconciliationReport);
  }
}

export const reconciliationService = new ReconciliationService();
