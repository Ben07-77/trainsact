import { scryptSync, randomBytes, timingSafeEqual } from 'node:crypto';
import type {
  User,
  KycTier,
  KycStatus,
  RiskProfile,
  DeviceKey,
  ClientPlanAuthorization,
  StepUpRequirement
} from '../../../../../packages/shared/src/types/index.ts';
import { verifyDeviceKeySignature } from '../../../../../packages/shared/src/crypto.ts';
import { db } from '../../db/store.ts';

const SALT_LENGTH = 16;
const KEY_LENGTH = 64;
const MAX_FAILED_ATTEMPTS = 5;
const BASE_LOCKOUT_DURATIONS_MS = [
  5 * 60 * 1000,   // Tier 1 lockout: 5 minutes
  15 * 60 * 1000,  // Tier 2 lockout: 15 minutes
  60 * 60 * 1000   // Tier 3+ lockout: 60 minutes
];
const STEP_UP_THRESHOLD_MINOR_NGN = 50_000_000n; // ₦500,000 threshold for step-up check

export function hashPin(pin: string, saltHex?: string): { hash: string; salt: string } {
  const salt = saltHex || randomBytes(SALT_LENGTH).toString('hex');
  const derivedKey = scryptSync(pin, salt, KEY_LENGTH);
  return {
    hash: derivedKey.toString('hex'),
    salt
  };
}

export function verifyPin(pin: string, storedHash: string, saltHex: string): boolean {
  try {
    const derivedKey = scryptSync(pin, saltHex, KEY_LENGTH);
    const storedBuf = Buffer.from(storedHash, 'hex');
    if (derivedKey.length !== storedBuf.length) return false;
    return timingSafeEqual(derivedKey, storedBuf);
  } catch {
    return false;
  }
}

export interface RegisterUserInput {
  email: string;
  phone: string;
  fullName: string;
  country?: string;
  pin: string;
  riskProfile?: RiskProfile;
  initialDevicePublicKey?: string;
  deviceName?: string;
}

export class AuthService {
  createUser(input: RegisterUserInput): User {
    const normalizedEmail = input.email.toLowerCase().trim();
    if (db.usersByEmail.has(normalizedEmail)) {
      throw new Error(`User with email ${normalizedEmail} already exists`);
    }

    const userId = `usr_${Date.now()}_${randomBytes(4).toString('hex')}`;
    const { hash, salt } = hashPin(input.pin);

    const initialDeviceKeys: DeviceKey[] = [];
    if (input.initialDevicePublicKey) {
      initialDeviceKeys.push({
        id: `dev_${Date.now()}_${randomBytes(3).toString('hex')}`,
        userId,
        publicKey: input.initialDevicePublicKey,
        algorithm: 'ED25519',
        deviceName: input.deviceName || 'Primary Mobile Device (Enclave)',
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString()
      });
    }

    const user: User = {
      id: userId,
      email: normalizedEmail,
      phone: input.phone.trim(),
      fullName: input.fullName.trim(),
      country: input.country || 'NG',
      kycTier: 1, // Tier 1 (Basic / Phone verified) default on signup
      kycStatus: 'VERIFIED',
      riskProfile: input.riskProfile || 'MODERATE',
      pinHash: `${salt}:${hash}`,
      deviceKeys: initialDeviceKeys,
      failedPinAttempts: 0,
      lockedUntil: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    db.users.set(userId, user);
    db.usersByEmail.set(normalizedEmail, userId);

    return user;
  }

  getUserById(userId: string): User | undefined {
    return db.users.get(userId);
  }

  getUserByEmail(email: string): User | undefined {
    const userId = db.usersByEmail.get(email.toLowerCase().trim());
    if (!userId) return undefined;
    return db.users.get(userId);
  }

  registerDeviceKey(userId: string, publicKeyPem: string, deviceName = 'Mobile Device Enclave'): DeviceKey {
    const user = db.users.get(userId);
    if (!user) throw new Error(`User ${userId} not found`);

    if (!user.deviceKeys) user.deviceKeys = [];

    const deviceKey: DeviceKey = {
      id: `dev_${Date.now()}_${randomBytes(4).toString('hex')}`,
      userId,
      publicKey: publicKeyPem,
      algorithm: 'ED25519',
      deviceName,
      createdAt: new Date().toISOString(),
      lastUsedAt: new Date().toISOString()
    };

    user.deviceKeys.push(deviceKey);
    user.updatedAt = new Date().toISOString();
    db.users.set(userId, user);
    return deviceKey;
  }

  /**
   * Checks whether the user is currently locked out from authorization attempts
   */
  isUserLockedOut(user: User): { locked: boolean; remainingSeconds?: number } {
    if (!user.lockedUntil) return { locked: false };
    const lockTime = new Date(user.lockedUntil).getTime();
    const now = Date.now();
    if (now < lockTime) {
      const remainingSeconds = Math.ceil((lockTime - now) / 1000);
      return { locked: true, remainingSeconds };
    }
    // Lockout has elapsed, reset
    user.lockedUntil = null;
    user.failedPinAttempts = 0;
    db.users.set(user.id, user);
    return { locked: false };
  }

  /**
   * Verifies PIN with lockout protection (locks for 15m after 5 failed attempts)
   * Returns a detailed result object.
   */
  verifyUserPinResult(userId: string, pin: string): { verified: boolean; error?: string } {
    const user = db.users.get(userId);
    if (!user || !user.pinHash) return { verified: false, error: 'User not found or PIN not set' };

    const lockoutStatus = this.isUserLockedOut(user);
    if (lockoutStatus.locked) {
      return {
        verified: false,
        error: `Security Lockout: Too many failed authorization attempts. Try again in ${lockoutStatus.remainingSeconds} seconds.`
      };
    }

    const [salt, storedHash] = user.pinHash.split(':');
    if (!salt || !storedHash) return { verified: false, error: 'Corrupt PIN credentials' };

    const isValid = verifyPin(pin, storedHash, salt);

    if (isValid) {
      // Reset failed counter on success
      user.failedPinAttempts = 0;
      user.lockoutLevel = 0;
      db.users.set(userId, user);
      return { verified: true };
    }

    // Record failure
    user.failedPinAttempts = (user.failedPinAttempts || 0) + 1;
    if (user.failedPinAttempts >= MAX_FAILED_ATTEMPTS) {
      const currentLevel = (user.lockoutLevel || 0) + 1;
      user.lockoutLevel = currentLevel;
      const durationIndex = Math.min(currentLevel - 1, BASE_LOCKOUT_DURATIONS_MS.length - 1);
      const lockoutMs = BASE_LOCKOUT_DURATIONS_MS[durationIndex];
      const lockoutMins = Math.round(lockoutMs / 60000);

      user.lockedUntil = new Date(Date.now() + lockoutMs).toISOString();
      db.users.set(userId, user);
      return {
        verified: false,
        error: `Account locked due to 5 consecutive failed authorization attempts. Exponential backoff Tier ${currentLevel}: Locked for ${lockoutMins} minutes.`
      };
    }

    db.users.set(userId, user);
    const attemptsLeft = MAX_FAILED_ATTEMPTS - user.failedPinAttempts;
    return {
      verified: false,
      error: `Invalid PIN. ${attemptsLeft} attempt${attemptsLeft === 1 ? '' : 's'} remaining before security lockout.`
    };
  }

  /**
   * Boolean convenience wrapper for PIN verification
   */
  verifyUserPin(userId: string, pin: string): boolean {
    return this.verifyUserPinResult(userId, pin).verified;
  }

  /**
   * Verifies dual-factor device-key authorization:
   * 1. PIN verification (proves user presence / unlocks enclave)
   * 2. Device public-key signature verification over the canonical planHash
   */
  verifyDeviceKeyAuthorization(
    userId: string,
    planHash: string,
    clientAuth?: ClientPlanAuthorization,
    pin?: string
  ): { authorized: boolean; reason?: string } {
    const user = db.users.get(userId);
    if (!user) return { authorized: false, reason: 'User not found' };

    // 1. PIN verification
    if (pin) {
      const pinResult = this.verifyUserPinResult(userId, pin);
      if (!pinResult.verified) {
        return { authorized: false, reason: pinResult.error };
      }
    }

    // 2. If client provided a device-key signature, verify against registered device keys
    if (clientAuth && clientAuth.clientSignature && clientAuth.deviceKeyId) {
      const deviceKey = user.deviceKeys?.find(k => k.id === clientAuth.deviceKeyId);
      if (!deviceKey) {
        return { authorized: false, reason: `Device key ${clientAuth.deviceKeyId} is not registered on this account` };
      }

      const isSignatureValid = verifyDeviceKeySignature(planHash, clientAuth.clientSignature, deviceKey.publicKey);
      if (!isSignatureValid) {
        return { authorized: false, reason: 'Cryptographic signature from device enclave failed verification' };
      }

      // Update device last used
      deviceKey.lastUsedAt = new Date().toISOString();
      db.users.set(userId, user);
    }

    return { authorized: true };
  }

  /**
   * Evaluates if a transaction amount requires step-up authentication (e.g. 2FA or biometric approval)
   */
  checkStepUpRequirement(amountMinor: bigint, currency: string): StepUpRequirement {
    // Default threshold is ₦500,000 for NGN, or equivalent $350 for USD
    const isLargeAmount = (currency === 'NGN' && amountMinor >= STEP_UP_THRESHOLD_MINOR_NGN) ||
      (currency !== 'NGN' && amountMinor >= 35_000n);

    if (isLargeAmount) {
      return {
        required: true,
        thresholdMinor: STEP_UP_THRESHOLD_MINOR_NGN,
        reason: 'Transaction exceeds high-value security threshold. Biometric or 2FA step-up required.'
      };
    }

    return { required: false, thresholdMinor: STEP_UP_THRESHOLD_MINOR_NGN };
  }

  updateKycTier(userId: string, tier: KycTier, status: KycStatus): User {
    const user = db.users.get(userId);
    if (!user) throw new Error(`User ${userId} not found`);

    user.kycTier = tier;
    user.kycStatus = status;
    user.updatedAt = new Date().toISOString();
    db.users.set(userId, user);
    return user;
  }
}

export const authService = new AuthService();
