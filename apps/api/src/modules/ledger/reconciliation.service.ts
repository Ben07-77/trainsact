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
  status: 'COMPLETED' | 'FAILED' | 'PROCESSING';
  timestamp: string;
  externalFeeMinor?: bigint;
}

export class ReconciliationService {
  /**
   * Runs daily automated reconciliation comparing provider transaction statements to the double-entry Postgres ledger.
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
          (saga.waiting_for_event_ref && saga.waiting_for_event_ref.startsWith(providerId.slice(0, 2))))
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

      const ledgerStatusNormalized =
        ledgerRecord.status === 'COMPLETED' || ledgerRecord.status === 'EXECUTED'
          ? 'COMPLETED'
          : ledgerRecord.status === 'FAILED' || ledgerRecord.status === 'COMPENSATED'
            ? 'FAILED'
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

    const report: ReconciliationReport = {
      reconciliationDate,
      totalLedgerTxCount: providerSagas.size,
      totalProviderTxCount: statementItems.length,
      matchedCount,
      discrepancies,
      reconciled: discrepancies.length === 0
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
