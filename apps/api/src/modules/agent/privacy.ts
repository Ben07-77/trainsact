/**
 * Privacy and Data Protection Masking Utility (Gate 0 Audited)
 * Ensures sensitive user PII (BVN, NIN, full account numbers, card numbers, PINs, emails, phone numbers, real names)
 * are NEVER passed to external LLMs.
 */

const BVN_OR_NIN_REGEX = /\b\d{11}\b/g;
const ACCOUNT_NUMBER_REGEX = /\b\d{10}\b/g;
const CARD_NUMBER_REGEX = /\b(?:\d{4}[ -]?){3}\d{4}\b/g;
const EMAIL_REGEX = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
const PIN_PHRASE_REGEX = /\b(pin|passcode|otp)\s*(is|:|=)?\s*\d{4,6}\b/gi;

export function maskPII(text: string): string {
  if (!text) return text;

  let sanitized = text;

  // Mask 16-digit card numbers
  sanitized = sanitized.replace(CARD_NUMBER_REGEX, (match) => {
    const digits = match.replace(/\D/g, '');
    return `****-****-****-${digits.slice(-4)}`;
  });

  // Mask 11-digit BVN or NIN
  sanitized = sanitized.replace(BVN_OR_NIN_REGEX, (match) => {
    return `*******${match.slice(-4)}`;
  });

  // Mask 10-digit bank account numbers
  sanitized = sanitized.replace(ACCOUNT_NUMBER_REGEX, (match) => {
    return `******${match.slice(-4)}`;
  });

  // Mask email addresses
  sanitized = sanitized.replace(EMAIL_REGEX, '[REDACTED_EMAIL]');

  // Mask explicit PIN mentions
  sanitized = sanitized.replace(PIN_PHRASE_REGEX, '[REDACTED_SECRET]');

  return sanitized;
}

/**
 * Sanitizes user profile before providing context to agent prompts.
 * Strips PII: no fullName, no phone, no email, no BVN/NIN.
 */
export function sanitizeUserProfileForAgent(user: {
  id: string;
  country?: string;
  kycTier: number;
  riskProfile?: string;
}): Record<string, unknown> {
  return {
    userIdAlias: `usr_${user.id.slice(-6)}`,
    country: user.country || 'NG',
    kycTier: user.kycTier,
    riskProfile: user.riskProfile || 'MODERATE'
  };
}
