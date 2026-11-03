import type { User, KycTier } from '../../../../../packages/shared/src/types/index.ts';
import { db } from '../../db/store.ts';
import type { KycRecord } from '../../db/store.ts';
import { authService } from '../auth/auth.service.ts';
import type { IKycProviderAdapter, KycVerificationRequest } from './kyc.adapter.ts';
import { MockSmileIdentityAdapter } from './kyc.adapter.ts';

export class KycService {
  private adapter: IKycProviderAdapter;

  constructor(adapter?: IKycProviderAdapter) {
    this.adapter = adapter || new MockSmileIdentityAdapter();
  }

  async submitVerification(
    userId: string,
    data: Omit<KycVerificationRequest, 'userId'>
  ): Promise<{ user: User; record: KycRecord }> {
    const user = authService.getUserById(userId);
    if (!user) throw new Error(`User ${userId} not found`);

    const result = await this.adapter.verify({
      userId,
      ...data
    });

    const record: KycRecord = {
      id: `kyc_rec_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
      userId,
      provider: this.adapter.providerId,
      providerRef: result.providerRef,
      targetTier: result.targetTier,
      status: result.verified ? 'APPROVED' : 'REJECTED',
      documentType: data.documentType,
      verifiedAt: result.verified ? new Date().toISOString() : undefined,
      notes: result.failureReason
    };

    db.kycRecords.push(record);

    if (result.verified && result.targetTier > user.kycTier) {
      authService.updateKycTier(userId, result.targetTier, 'VERIFIED');
    }

    return {
      user: authService.getUserById(userId)!,
      record
    };
  }

  getUserKycHistory(userId: string): KycRecord[] {
    return db.kycRecords.filter(r => r.userId === userId);
  }
}

export const kycService = new KycService();
