import { scryptSync, randomBytes, timingSafeEqual } from 'node:crypto';
import type { User, KycTier, KycStatus, RiskProfile } from '../../../../../packages/shared/src/types/index.ts';
import { db } from '../../db/store.ts';

const SALT_LENGTH = 16;
const KEY_LENGTH = 64;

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
}

export class AuthService {
  createUser(input: RegisterUserInput): User {
    const normalizedEmail = input.email.toLowerCase().trim();
    if (db.usersByEmail.has(normalizedEmail)) {
      throw new Error(`User with email ${normalizedEmail} already exists`);
    }

    const userId = `usr_${Date.now()}_${randomBytes(4).toString('hex')}`;
    const { hash, salt } = hashPin(input.pin);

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

  verifyUserPin(userId: string, pin: string): boolean {
    const user = db.users.get(userId);
    if (!user || !user.pinHash) return false;

    const [salt, storedHash] = user.pinHash.split(':');
    if (!salt || !storedHash) return false;

    return verifyPin(pin, storedHash, salt);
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
