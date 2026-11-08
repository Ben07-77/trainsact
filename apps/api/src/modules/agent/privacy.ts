/**
 * Privacy and Data Protection Masking Utility
 * Ensures sensitive user PII (BVN, NIN, full account numbers, debit cards)
 * are NEVER passed to external LLMs.
 */

// Regex patterns for Nigerian & international financial identifiers
const BVN_OR_NIN_REGEX = /\b\d{11}\b/g;
const ACCOUNT_NUMBER_REGEX = /\b\d{10}\b/g;
const CARD_NUMBER_REGEX = /\b(?:\d{4}[ -]?){3}\d{4}\b/g;

export function maskPII(text: string): string {
  if (!text) return text;

  let sanitized = text;

  // Mask 16-digit card numbers
  sanitized = sanitized.replace(CARD_NUMBER_REGEX, (match) => {
    const digits = match.replace(/\D/g, '');
    return `****-****-****-${digits.slice(-4)}`;
  });

  // Mask 11-digit BVN or NIN (e.g. 22233344455 -> *******4455)
  sanitized = sanitized.replace(BVN_OR_NIN_REGEX, (match) => {
    return `*******${match.slice(-4)}`;
  });

  // Mask 10-digit bank account numbers (e.g. 0123456789 -> ******6789)
  sanitized = sanitized.replace(ACCOUNT_NUMBER_REGEX, (match) => {
    return `******${match.slice(-4)}`;
  });

  return sanitized;
}

/**
 * Sanitizes user profile before providing context to agent prompts
 */
export function sanitizeUserProfileForAgent(user: {
  id: string;
  fullName: string;
  country?: string;
  kycTier: number;
  phone?: string;
  riskProfile?: string;
}): Record<string, unknown> {
  return {
    userId: user.id,
    fullName: user.fullName,
    country: user.country || 'NG',
    kycTier: user.kycTier,
    maskedPhone: user.phone ? `+***-***-${user.phone.slice(-4)}` : undefined,
    riskProfile: user.riskProfile || 'MODERATE'
  };
}
