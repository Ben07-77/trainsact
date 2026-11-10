import { randomUUID } from 'node:crypto';
import type { WebhookEvent, ProviderTransactionStatus } from '../../../../../packages/shared/src/types/index.ts';
import { safeJsonStringify } from '../../../../../packages/shared/src/crypto.ts';
import { getDb } from '../../db/kysely.ts';
import { providerRegistry } from './registry.ts';

export interface IngestWebhookResult {
  accepted: boolean;
  duplicate: boolean;
  eventId?: string;
  providerRef?: string;
  status?: ProviderTransactionStatus;
  error?: string;
}

export class WebhookInboxService {
  /**
   * Signature-verified ingestion of provider webhooks with PostgreSQL unique deduplication on provider_event_id
   */
  async ingestWebhook(
    providerId: string,
    rawBody: string,
    signature: string,
    providerEventId: string,
    eventType: string,
    payload: Record<string, unknown>
  ): Promise<IngestWebhookResult> {
    const adapter = providerRegistry.getAdapter(providerId);
    if (!adapter) {
      return { accepted: false, duplicate: false, error: `Unknown provider ${providerId}` };
    }

    if (adapter.verifyWebhookSignature) {
      const isValid = adapter.verifyWebhookSignature(rawBody, signature);
      if (!isValid) {
        return { accepted: false, duplicate: false, error: 'Cryptographic webhook signature verification failed' };
      }
    }

    const db = await getDb();

    // Check existing by provider_event_id
    const existing = await db
      .selectFrom('webhook_inbox')
      .selectAll()
      .where('provider_event_id', '=', providerEventId)
      .executeTakeFirst();

    if (existing) {
      const existingPayload =
        typeof existing.payload === 'string' ? JSON.parse(existing.payload) : existing.payload;
      return {
        accepted: true,
        duplicate: true,
        eventId: existing.id,
        status: existingPayload?.status || 'COMPLETED'
      };
    }

    const eventId = `wh_inbox_${randomUUID()}`;
    const receivedAt = new Date().toISOString();
    const webhookEvent: WebhookEvent = {
      id: eventId,
      providerId,
      providerEventId,
      eventType,
      payload,
      signature,
      receivedAt,
      status: 'UNPROCESSED'
    };

    try {
      await db
        .insertInto('webhook_inbox')
        .values({
          id: eventId,
          provider_id: providerId,
          provider_event_id: providerEventId,
          event_type: eventType,
          payload: safeJsonStringify(payload),
          signature,
          status: 'UNPROCESSED',
          attempts: 0,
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
        return { accepted: true, duplicate: true, eventId: raced.id, status: 'COMPLETED' };
      }
      throw new Error('Failed to store webhook event in inbox');
    }

    let providerRef = '';
    let transStatus: ProviderTransactionStatus = 'PROCESSING';

    if (adapter.processWebhookEvent) {
      const procResult = await adapter.processWebhookEvent(webhookEvent);
      providerRef = procResult.providerRef;
      transStatus = procResult.status;
    }

    await db
      .updateTable('webhook_inbox')
      .set({
        status: 'PROCESSED',
        attempts: 1,
        processed_at: new Date().toISOString()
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
  }

  async getEventById(eventId: string): Promise<WebhookEvent | undefined> {
    const db = await getDb();
    const row = await db
      .selectFrom('webhook_inbox')
      .selectAll()
      .where('id', '=', eventId)
      .executeTakeFirst();
    if (!row) return undefined;

    return {
      id: row.id,
      providerId: row.provider_id,
      providerEventId: row.provider_event_id,
      eventType: row.event_type,
      payload: typeof row.payload === 'string' ? JSON.parse(row.payload) : (row.payload as Record<string, unknown>),
      signature: row.signature,
      status: row.status,
      receivedAt: new Date(row.received_at).toISOString(),
      processedAt: row.processed_at ? new Date(row.processed_at).toISOString() : undefined
    };
  }

  async getEventByProviderEventId(providerEventId: string): Promise<WebhookEvent | undefined> {
    const db = await getDb();
    const row = await db
      .selectFrom('webhook_inbox')
      .selectAll()
      .where('provider_event_id', '=', providerEventId)
      .executeTakeFirst();
    if (!row) return undefined;

    return {
      id: row.id,
      providerId: row.provider_id,
      providerEventId: row.provider_event_id,
      eventType: row.event_type,
      payload: typeof row.payload === 'string' ? JSON.parse(row.payload) : (row.payload as Record<string, unknown>),
      signature: row.signature,
      status: row.status,
      receivedAt: new Date(row.received_at).toISOString(),
      processedAt: row.processed_at ? new Date(row.processed_at).toISOString() : undefined
    };
  }
}

export const webhookInboxService = new WebhookInboxService();
