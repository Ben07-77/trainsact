import { randomUUID } from 'node:crypto';
import type {
  WebhookEvent,
  ProviderTransactionStatus,
  DeadLetterRecord
} from '../../../../../packages/shared/src/types/index.ts';
import { safeJsonStringify } from '../../../../../packages/shared/src/crypto.ts';
import { getDb } from '../../db/kysely.ts';
import { complianceService } from '../compliance/compliance.service.ts';
import { providerRegistry } from './registry.ts';

export interface IngestWebhookResult {
  accepted: boolean;
  duplicate: boolean;
  eventId?: string;
  providerRef?: string;
  status?: ProviderTransactionStatus;
  retryScheduled?: boolean;
  deadLettered?: boolean;
  error?: string;
}

export interface WebhookDispatchOptions {
  maxAttempts?: number;
  baseBackoffMs?: number;
  nowIso?: string;
  dispatchHandler?: (
    providerRef: string,
    status: ProviderTransactionStatus,
    payload: Record<string, unknown>
  ) => Promise<unknown>;
}

export interface WebhookRetrySummary {
  attempted: number;
  processed: number;
  rescheduled: number;
  deadLettered: number;
}

export class WebhookInboxService {
  private hydrateRow(row: any): WebhookEvent<Record<string, unknown>> {
    const parsedPayload =
      typeof row.payload === 'string' ? JSON.parse(row.payload) : ((row.payload as Record<string, unknown>) || {});
    return {
      id: row.id,
      providerId: row.provider_id,
      providerEventId: row.provider_event_id,
      eventType: row.event_type,
      payload: parsedPayload,
      signature: row.signature,
      receivedAt: new Date(row.received_at).toISOString(),
      status: row.status,
      attempts: Number(row.attempts ?? 0),
      maxAttempts: Number(row.max_attempts ?? 5),
      nextRetryAt: row.next_retry_at ? new Date(row.next_retry_at).toISOString() : undefined,
      lastError: row.last_error || undefined,
      providerRef: row.provider_ref || (parsedPayload?.providerRef as string | undefined),
      processedAt: row.processed_at ? new Date(row.processed_at).toISOString() : undefined
    };
  }

  /**
   * Signature-verified ingestion of provider webhooks with PostgreSQL unique deduplication
   * on provider_event_id, raw payload persistence, and exponential-backoff retry scheduling.
   */
  async ingestWebhook(
    providerId: string,
    rawBody: string,
    signature: string,
    providerEventId: string,
    eventType: string,
    payload: Record<string, unknown>,
    options: WebhookDispatchOptions = {}
  ): Promise<IngestWebhookResult> {
    let adapter;
    try {
      adapter = providerRegistry.getAdapter(providerId);
    } catch {
      return { accepted: false, duplicate: false, error: `Unknown provider ${providerId}` };
    }

    if (adapter.verifyWebhookSignature) {
      const isValid = adapter.verifyWebhookSignature(rawBody, signature);
      if (!isValid) {
        await complianceService.recordAudit(
          'SYSTEM',
          'webhook_inbox',
          'WEBHOOK_SIGNATURE_REJECTED',
          'WEBHOOK_EVENT',
          providerEventId,
          { providerId, eventType }
        );
        return { accepted: false, duplicate: false, error: 'Cryptographic webhook signature verification failed' };
      }
    }

    const db = await getDb();

    // Check existing by provider_event_id for idempotent deduplication
    const existing = await db
      .selectFrom('webhook_inbox')
      .selectAll()
      .where('provider_event_id', '=', providerEventId)
      .executeTakeFirst();

    if (existing) {
      const hydrated = this.hydrateRow(existing);
      return {
        accepted: true,
        duplicate: true,
        eventId: hydrated.id,
        providerRef: hydrated.providerRef,
        status: (hydrated.payload?.status as ProviderTransactionStatus) || 'COMPLETED',
        retryScheduled: hydrated.status === 'RETRY_SCHEDULED',
        deadLettered: hydrated.status === 'DEAD_LETTER',
        error: hydrated.lastError
      };
    }

    const eventId = `wh_inbox_${randomUUID()}`;
    const receivedAt = options.nowIso || new Date().toISOString();
    const maxAttempts = Math.max(1, options.maxAttempts ?? 5);
    const initialRef = (payload?.providerRef || payload?.id || null) as string | null;

    try {
      await db
        .insertInto('webhook_inbox')
        .values({
          id: eventId,
          provider_id: providerId,
          provider_event_id: providerEventId,
          event_type: eventType,
          payload: safeJsonStringify(payload),
          raw_body: rawBody,
          signature,
          status: 'UNPROCESSED',
          attempts: 0,
          max_attempts: maxAttempts,
          next_retry_at: null,
          provider_ref: initialRef,
          last_error: null,
          received_at: receivedAt,
          processed_at: null
        })
        .execute();
    } catch {
      // Unique constraint race fallback
      const raced = await db
        .selectFrom('webhook_inbox')
        .selectAll()
        .where('provider_event_id', '=', providerEventId)
        .executeTakeFirst();
      if (raced) {
        const hydrated = this.hydrateRow(raced);
        return {
          accepted: true,
          duplicate: true,
          eventId: hydrated.id,
          providerRef: hydrated.providerRef,
          status: (hydrated.payload?.status as ProviderTransactionStatus) || 'COMPLETED'
        };
      }
      throw new Error('Failed to store webhook event in inbox');
    }

    return this.attemptProcessRow(eventId, options);
  }

  private async attemptProcessRow(
    eventId: string,
    options: WebhookDispatchOptions = {}
  ): Promise<IngestWebhookResult> {
    const db = await getDb();
    const row = await db
      .selectFrom('webhook_inbox')
      .selectAll()
      .where('id', '=', eventId)
      .executeTakeFirst();

    if (!row) {
      return { accepted: false, duplicate: false, error: `Webhook event ${eventId} not found` };
    }

    if (row.status === 'PROCESSED') {
      const hydrated = this.hydrateRow(row);
      return {
        accepted: true,
        duplicate: true,
        eventId: hydrated.id,
        providerRef: hydrated.providerRef,
        status: (hydrated.payload?.status as ProviderTransactionStatus) || 'COMPLETED'
      };
    }

    const event = this.hydrateRow(row);
    const adapter = providerRegistry.getAdapter(event.providerId);
    const nextAttempt = Number(row.attempts ?? 0) + 1;
    const maxAttempts = Number(row.max_attempts ?? 5);

    try {
      let providerRef = event.providerRef || '';
      let transStatus: ProviderTransactionStatus =
        (event.payload?.status as ProviderTransactionStatus) || 'PROCESSING';

      if (adapter.processWebhookEvent) {
        const procResult = await adapter.processWebhookEvent(event);
        providerRef = procResult.providerRef || providerRef;
        transStatus = procResult.status;
      }

      if (options.dispatchHandler && providerRef) {
        await options.dispatchHandler(providerRef, transStatus, event.payload);
      }

      const processedAt = options.nowIso || new Date().toISOString();
      await db
        .updateTable('webhook_inbox')
        .set({
          status: 'PROCESSED',
          attempts: nextAttempt,
          provider_ref: providerRef || null,
          next_retry_at: null,
          last_error: null,
          processed_at: processedAt
        })
        .where('id', '=', eventId)
        .execute();

      return {
        accepted: true,
        duplicate: false,
        eventId,
        providerRef,
        status: transStatus
      };
    } catch (err: unknown) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      const nowMs = options.nowIso ? new Date(options.nowIso).getTime() : Date.now();

      if (nextAttempt >= maxAttempts) {
        await db
          .updateTable('webhook_inbox')
          .set({
            status: 'DEAD_LETTER',
            attempts: nextAttempt,
            next_retry_at: null,
            last_error: errorMsg
          })
          .where('id', '=', eventId)
          .execute();

        const dlId = `dlq_wh_${randomUUID()}`;
        await db
          .insertInto('saga_dead_letters')
          .values({
            id: dlId,
            source_type: 'WEBHOOK_EXHAUSTED',
            saga_id: null,
            plan_id: null,
            provider_id: event.providerId,
            provider_ref: event.providerRef || null,
            currency: null,
            amount_minor: null,
            reason: `Webhook ${event.providerEventId} exhausted ${nextAttempt} attempts: ${errorMsg}`,
            status: 'OPEN',
            payload: safeJsonStringify({ webhookEventId: eventId, providerEventId: event.providerEventId }),
            created_at: new Date(nowMs).toISOString(),
            resolved_at: null
          })
          .execute();

        await complianceService.recordAudit(
          'SYSTEM',
          'webhook_inbox',
          'WEBHOOK_DEAD_LETTERED',
          'WEBHOOK_EVENT',
          eventId,
          { providerId: event.providerId, attempts: nextAttempt, error: errorMsg, deadLetterId: dlId }
        );

        return {
          accepted: true,
          duplicate: false,
          eventId,
          providerRef: event.providerRef,
          status: 'FAILED',
          deadLettered: true,
          error: errorMsg
        };
      }

      const baseBackoffMs = Math.max(10, options.baseBackoffMs ?? 1000);
      const backoffMs = baseBackoffMs * 2 ** (nextAttempt - 1);
      const nextRetryIso = new Date(nowMs + backoffMs).toISOString();

      await db
        .updateTable('webhook_inbox')
        .set({
          status: 'RETRY_SCHEDULED',
          attempts: nextAttempt,
          next_retry_at: nextRetryIso,
          last_error: errorMsg
        })
        .where('id', '=', eventId)
        .execute();

      return {
        accepted: true,
        duplicate: false,
        eventId,
        providerRef: event.providerRef,
        status: 'PROCESSING',
        retryScheduled: true,
        error: errorMsg
      };
    }
  }

  /**
   * Processes due scheduled retries with exponential backoff.
   */
  async processRetriesWithBackoff(
    nowIso = new Date().toISOString(),
    options: Omit<WebhookDispatchOptions, 'nowIso'> = {}
  ): Promise<WebhookRetrySummary> {
    const db = await getDb();
    const dueRows = await db
      .selectFrom('webhook_inbox')
      .selectAll()
      .where('status', 'in', ['UNPROCESSED', 'RETRY_SCHEDULED'])
      .where((eb) => eb.or([eb('next_retry_at', 'is', null), eb('next_retry_at', '<=', nowIso)]))
      .orderBy('received_at', 'asc')
      .execute();

    const summary: WebhookRetrySummary = {
      attempted: 0,
      processed: 0,
      rescheduled: 0,
      deadLettered: 0
    };

    for (const row of dueRows) {
      summary.attempted += 1;
      const result = await this.attemptProcessRow(row.id, { ...options, nowIso });
      if (result.deadLettered) summary.deadLettered += 1;
      else if (result.retryScheduled) summary.rescheduled += 1;
      else if (result.accepted && !result.duplicate) summary.processed += 1;
    }

    return summary;
  }

  /**
   * Helper for tests/admin replay: clears simulated error flag inside stored payload or updates payload cleanly.
   */
  async getDeadLetters(status?: 'OPEN' | 'RESOLVED_COMPLETED' | 'RESOLVED_REFUNDED'): Promise<DeadLetterRecord[]> {
    const db = await getDb();
    let query = db.selectFrom('saga_dead_letters').selectAll().orderBy('created_at', 'desc');
    if (status) {
      query = query.where('status', '=', status);
    }
    const rows = await query.execute();
    return rows.map((r) => ({
      id: r.id,
      sourceType: r.source_type as DeadLetterRecord['sourceType'],
      sagaId: r.saga_id || undefined,
      planId: r.plan_id || undefined,
      providerId: r.provider_id || undefined,
      providerRef: r.provider_ref || undefined,
      currency: (r.currency || undefined) as DeadLetterRecord['currency'],
      amountMinor: r.amount_minor !== null ? BigInt(r.amount_minor) : undefined,
      reason: r.reason,
      status: r.status,
      payload: typeof r.payload === 'string' ? JSON.parse(r.payload) : ((r.payload as Record<string, unknown>) || {}),
      createdAt: new Date(r.created_at).toISOString(),
      resolvedAt: r.resolved_at ? new Date(r.resolved_at).toISOString() : undefined
    }));
  }

  async getEventById(eventId: string): Promise<WebhookEvent | undefined> {
    const db = await getDb();
    const row = await db
      .selectFrom('webhook_inbox')
      .selectAll()
      .where('id', '=', eventId)
      .executeTakeFirst();
    if (!row) return undefined;
    return this.hydrateRow(row);
  }

  async getEventByProviderEventId(providerEventId: string): Promise<WebhookEvent | undefined> {
    const db = await getDb();
    const row = await db
      .selectFrom('webhook_inbox')
      .selectAll()
      .where('provider_event_id', '=', providerEventId)
      .executeTakeFirst();
    if (!row) return undefined;
    return this.hydrateRow(row);
  }
}

export const webhookInboxService = new WebhookInboxService();
