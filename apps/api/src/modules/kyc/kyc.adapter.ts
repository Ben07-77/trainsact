import type { KycTier } from '../../../../../packages/shared/src/types/index.ts';

export interface KycVerificationRequest {
  userId: string;
  country: string;
  documentType: 'BVN' | 'NIN' | 'PASSPORT' | 'DRIVERS_LICENSE' | 'UTILITY_BILL';
  documentNumber: string;
  firstName?: string;
  lastName?: string;
  dateOfBirth?: string;
}

export interface KycVerificationResponse {
  providerRef: string;
  verified: boolean;
  targetTier: KycTier;
  confidenceScore: number;
  failureReason?: string;
}

export interface IKycProviderAdapter {
  readonly providerId: string;
  verify(request: KycVerificationRequest): Promise<KycVerificationResponse>;
}

/**
 * Mock Smile Identity / Sumsub adapter for rapid testing and realistic verification flows.
 */
export class MockSmileIdentityAdapter implements IKycProviderAdapter {
  readonly providerId = 'mock-smile-identity';

  async verify(request: KycVerificationRequest): Promise<KycVerificationResponse> {
    const ref = `sml_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

    // Simulated rejection for invalid/fraudulent mock numbers
    if (request.documentNumber.startsWith('0000')) {
      return {
        providerRef: ref,
        verified: false,
        targetTier: 1,
        confidenceScore: 0.1,
        failureReason: 'Document number marked fraudulent or not found in national registry'
      };
    }

    // Tier 2: BVN / NIN / National ID / Passport
    if (['BVN', 'NIN', 'PASSPORT', 'DRIVERS_LICENSE'].includes(request.documentType)) {
      return {
        providerRef: ref,
        verified: true,
        targetTier: 2,
        confidenceScore: 0.98
      };
    }

    // Tier 3: Proof of address / Utility Bill
    if (request.documentType === 'UTILITY_BILL') {
      return {
        providerRef: ref,
        verified: true,
        targetTier: 3,
        confidenceScore: 0.95
      };
    }

    return {
      providerRef: ref,
      verified: false,
      targetTier: 1,
      confidenceScore: 0.5,
      failureReason: 'Unsupported document type'
    };
  }
}
