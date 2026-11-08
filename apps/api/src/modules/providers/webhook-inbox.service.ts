import { randomUUID } from 'node:crypto';
import type { WebhookEvent, ProviderTransactionStatus } from '../../../../../packages/shared/src/types/index.ts';
import { db } from '../../db/store.ts';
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
   * Signature-verified ingestion of provider webhooks with deduplication by providerEventId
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

    // 1. Signature Verification
    if (adapter.verifyWebhookSignature) {
      const isValid = adapter.verifyWebhookSignature(rawBody, signature);
      if (!isValid) {
        return { accepted: false, duplicate: false, error: 'Cryptographic webhook signature verification failed' };
      }
    }

    // 2. Deduplication check by providerEventId
    if (db.webhookEventsByProviderEventId.has(providerEventId)) {
      const existingId = db.webhookEventsByProviderEventId.get(providerEventId)!;
      const existingEvent = db.webhookEvents.get(existingId);
      return {
        accepted: true,
        duplicate: true,
        eventId: existingId,
        status: (existingEvent?.payload as any)?.status || 'COMPLETED'
      };
    }

    // 3. Persist into Inbox Table
    const eventId = `wh_inbox_${randomUUID()}`;
    const webhookEvent: WebhookEvent = {
      id: eventId,
      providerId,
      providerEventId,
      eventType,
      payload,
      signature,
      receivedAt: new Date().toISOString(),
      status: 'UNPROCESSED'
    };

    db.webhookEvents.set(eventId, webhookEvent);
    db.webhookEventsByProviderEventId.set(providerEventId, eventId);

    // 4. Process event via provider adapter
    let providerRef = '';
    let transStatus: ProviderTransactionStatus = 'PROCESSING';

    if (adapter.processWebhookEvent) {
      const procResult = await adapter.processWebhookEvent(webhookEvent);
      providerRef = procResult.providerRef;
      transStatus = procResult.status;
      webhookEvent.status = 'PROCESSED';
      webhookEvent.processedAt = new Date().toISOString();
    } else {
      webhookEvent.status = 'PROCESSED';
      webhookEvent.processedAt = new Date().toISOString();
    }

    return {
      accepted: true,
      duplicate: false,
      eventId,
      providerRef,
      status: transStatus
    };
  }

  getEventById(eventId: string): WebhookEvent | undefined {
    return db.webhookEvents.get(eventId);
  }

  getEventByProviderEventId(providerEventId: string): WebhookEvent | undefined {
    const id = db.webhookEventsByProviderEventId.get(providerEventId);
    return id ? db.webhookEvents.get(id) : undefined;
  }
}

export const webhookInboxService = new WebhookInboxService();
