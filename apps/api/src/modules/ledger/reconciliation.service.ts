import { randomUUID } from 'node:crypto';
import type {
  CurrencyCode,
  ReconciliationReport
} from '../../../../../packages/shared/src/types/index.ts';
import { db } from '../../db/store.ts';
import { complianceService } from '../compliance/compliance.service.ts';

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
   * Runs daily automated reconciliation comparing provider transaction statements to the double-entry ledger.
   */
  runDailyReconciliation(
    providerId: string,
    statementItems: ProviderStatementItem[],
    reconciliationDate: string = new Date().toISOString().split('T')[0]
  ): ReconciliationReport {
    const discrepancies: ReconciliationReport['discrepancies'] = [];
    let matchedCount = 0;

    // Collect all sagas and plans that routed through this provider
    const providerSagas = new Map<string, { sagaId: string; planId: string; status: string; amountMinor: bigint; currency: CurrencyCode }>();

    for (const [sagaId, saga] of db.sagaExecutions.entries()) {
      const plan = db.actionPlans.get(saga.planId);
      if (!plan) continue;

      const providerStep = plan.steps.find(s => s.type === 'EXECUTE_CONVERSION' || s.type === 'PAYOUT');
      if (providerStep && (providerStep.providerId === providerId || (saga.waitingForEventRef && saga.waitingForEventRef.startsWith(providerId.slice(0, 2))))) {
        const ref = saga.waitingForEventRef || (saga as any).providerRef || `ref_${sagaId}`;
        providerSagas.set(ref, {
          sagaId,
          planId: plan.id,
          status: saga.status,
          amountMinor: plan.fromAmountMinor,
          currency: plan.fromCurrency
        });
      }
    }

    const matchedProviderRefs = new Set<string>();

    // 1. Reconcile provider statement items against ledger sagas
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

      // Check amount matching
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

      // Check status matching
      const ledgerStatusNormalized = (ledgerRecord.status === 'COMPLETED' || ledgerRecord.status === 'EXECUTED') ? 'COMPLETED' :
        (ledgerRecord.status === 'FAILED' || ledgerRecord.status === 'COMPENSATED') ? 'FAILED' : 'PROCESSING';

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

    // 2. Check for transactions in ledger that are missing in the provider statement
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
    db.reconciliationReports.set(reportId, report);

    complianceService.recordAudit('SYSTEM', 'reconciliation_engine', 'DAILY_RECONCILIATION_RUN', 'RECONCILIATION', reportId, {
      providerId,
      reconciled: report.reconciled,
      matchedCount,
      discrepanciesCount: discrepancies.length
    });

    return report;
  }

  getReport(date: string, providerId: string): ReconciliationReport | undefined {
    return db.reconciliationReports.get(`rec_${date}_${providerId}`);
  }
}

export const reconciliationService = new ReconciliationService();
