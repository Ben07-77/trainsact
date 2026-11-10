import type { User } from '../../../../../packages/shared/src/types/index.ts';
import { getDb } from '../../db/kysely.ts';
import { authService } from '../auth/auth.service.ts';
import type { IKycProviderAdapter, KycVerificationRequest } from './kyc.adapter.ts';
import { MockSmileIdentityAdapter } from './kyc.adapter.ts';

export interface KycRecord {
  id: string;
  userId: string;
  provider: string;
  providerRef: string;
  targetTier: number;
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  documentType: string;
  verifiedAt?: string;
  notes?: string;
}

export class KycService {
  private adapter: IKycProviderAdapter;

  constructor(adapter?: IKycProviderAdapter) {
    this.adapter = adapter || new MockSmileIdentityAdapter();
  }

  async submitVerification(
    userId: string,
    data: Omit<KycVerificationRequest, 'userId'>
  ): Promise<{ user: User; record: KycRecord }> {
    const user = await authService.getUserById(userId);
    if (!user) throw new Error(`User ${userId} not found`);

    const result = await this.adapter.verify({
      userId,
      ...data
    });

    const now = new Date().toISOString();
    const record: KycRecord = {
      id: `kyc_rec_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
      userId,
      provider: this.adapter.providerId,
      providerRef: result.providerRef,
      targetTier: result.targetTier,
      status: result.verified ? 'APPROVED' : 'REJECTED',
      documentType: data.documentType,
      verifiedAt: result.verified ? now : undefined,
      notes: result.failureReason
    };

    const db = await getDb();
    await db
      .insertInto('kyc_records')
      .values({
        id: record.id,
        user_id: record.userId,
        provider: record.provider,
        provider_ref: record.providerRef,
        target_tier: record.targetTier,
        status: record.status,
        document_type: record.documentType,
        verified_at: record.verifiedAt || null,
        notes: record.notes || null,
        created_at: now
      })
      .execute();

    if (result.verified && result.targetTier > user.kycTier) {
      await authService.updateKycTier(userId, result.targetTier, 'VERIFIED');
    }

    const refreshed = await authService.getUserById(userId);
    if (!refreshed) throw new Error(`User ${userId} disappeared`);

    return {
      user: refreshed,
      record
    };
  }

  async getUserKycHistory(userId: string): Promise<KycRecord[]> {
    const db = await getDb();
    const rows = await db
      .selectFrom('kyc_records')
      .selectAll()
      .where('user_id', '=', userId)
      .orderBy('created_at', 'desc')
      .execute();

    return rows.map((r) => ({
      id: r.id,
      userId: r.user_id,
      provider: r.provider,
      providerRef: r.provider_ref,
      targetTier: r.target_tier,
      status: r.status as 'PENDING' | 'APPROVED' | 'REJECTED',
      documentType: r.document_type,
      verifiedAt: r.verified_at ? new Date(r.verified_at).toISOString() : undefined,
      notes: r.notes || undefined
    }));
  }
}

export const kycService = new KycService();
