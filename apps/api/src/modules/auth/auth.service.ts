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
import { getDb } from '../../db/kysely.ts';
import { getStepUpThresholdMinor } from '../../config/features.ts';
import { deriveDeterministicEvmAddress, deriveDeterministicSolanaAddress } from '../wallets/wallet.service.ts';

const SALT_LENGTH = 16;
const KEY_LENGTH = 64;
const MAX_FAILED_ATTEMPTS = 5;
const BASE_LOCKOUT_DURATIONS_MS = [
  5 * 60 * 1000,   // Tier 1 lockout: 5 minutes
  15 * 60 * 1000,  // Tier 2 lockout: 15 minutes
  60 * 60 * 1000   // Tier 3+ lockout: 60 minutes
];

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
  username?: string;
  accountNumber?: string;
  country?: string;
  pin: string;
  riskProfile?: RiskProfile;
  initialDevicePublicKey?: string;
  deviceAlgorithm?: 'ED25519' | 'ECDSA_P256';
  deviceName?: string;
}

export interface PublicDirectoryUser {
  id: string;
  fullName: string;
  username: string;
  accountNumber: string;
  evmAddress?: string;
  solanaAddress?: string;
  country: string;
  kycTier: KycTier;
}

export class AuthService {
  private normalizeHandleBase(raw?: string, fallbackFullName?: string): string {
    const source = (raw || '').trim().replace(/^@+/, '').toLowerCase();
    const cleaned = source.replace(/[^a-z0-9_.]/g, '');
    if (cleaned.length >= 2) return cleaned.slice(0, 48);

    const firstToken = (fallbackFullName || 'user')
      .trim()
      .toLowerCase()
      .split(/\s+/)[0]
      .replace(/[^a-z0-9_]/g, '');
    return firstToken.length >= 2 ? firstToken.slice(0, 32) : 'user';
  }

  private async resolveUniqueUsername(requested?: string, fallbackFullName?: string): Promise<string> {
    const db = await getDb();
    const base = this.normalizeHandleBase(requested, fallbackFullName);
    const hasExplicitRequest = Boolean(requested && requested.trim().length > 0);

    const checkTaken = async (candidate: string) => {
      const rows = await db
        .selectFrom('users')
        .select('id')
        .where('username', 'is not', null)
        .execute();
      // Case-insensitive match via hydrated rows or query
      if (rows.length === 0) return false;
      const allUsers = await db.selectFrom('users').select(['id', 'username']).execute();
      return allUsers.some((u) => (u.username || '').toLowerCase() === candidate.toLowerCase());
    };

    if (!(await checkTaken(base))) {
      return base;
    }

    if (hasExplicitRequest) {
      throw new Error(`Username @${base} is already taken`);
    }

    for (let i = 0; i < 10; i++) {
      const candidate = `${base}_${randomBytes(2).toString('hex')}`;
      if (!(await checkTaken(candidate))) {
        return candidate;
      }
    }
    return `${base}_${Date.now().toString(36)}`;
  }

  private async resolveUniqueAccountNumber(preferred?: string): Promise<string> {
    const db = await getDb();
    const cleanedPref = (preferred || '').replace(/\D/g, '');

    if (cleanedPref.length === 10) {
      const existing = await db
        .selectFrom('users')
        .select('id')
        .where('account_number', '=', cleanedPref)
        .executeTakeFirst();
      if (existing) {
        throw new Error(`Account number ${cleanedPref} is already in use`);
      }
      return cleanedPref;
    }

    for (let i = 0; i < 25; i++) {
      const candidate = `30${Math.floor(10_000_000 + Math.random() * 89_999_999)}`;
      const existing = await db
        .selectFrom('users')
        .select('id')
        .where('account_number', '=', candidate)
        .executeTakeFirst();
      if (!existing) return candidate;
    }

    return `30${Date.now().toString().slice(-8)}`;
  }

  private async hydrateUser(userRow: any): Promise<User> {
    const db = await getDb();
    const keyRows = await db
      .selectFrom('device_keys')
      .selectAll()
      .where('user_id', '=', userRow.id)
      .orderBy('created_at', 'asc')
      .execute();

    return {
      id: userRow.id,
      email: userRow.email,
      phone: userRow.phone,
      fullName: userRow.full_name,
      username: userRow.username || undefined,
      accountNumber: userRow.account_number || undefined,
      evmAddress: userRow.evm_address || deriveDeterministicEvmAddress(userRow.id),
      solanaAddress: userRow.solana_address || deriveDeterministicSolanaAddress(userRow.id),
      country: userRow.country,
      kycTier: userRow.kyc_tier as KycTier,
      kycStatus: userRow.kyc_status as KycStatus,
      riskProfile: userRow.risk_profile as RiskProfile,
      pinHash: userRow.pin_hash,
      deviceKeys: keyRows.map((k) => ({
        id: k.id,
        userId: k.user_id,
        publicKey: k.public_key,
        algorithm: (k.algorithm as 'ED25519' | 'ECDSA_P256') || 'ED25519',
        deviceName: k.device_name,
        createdAt: new Date(k.created_at).toISOString(),
        lastUsedAt: new Date(k.last_used_at).toISOString()
      })),
      failedPinAttempts: Number(userRow.failed_pin_attempts || 0),
      lockoutLevel: Number(userRow.lockout_level || 0),
      lockedUntil: userRow.locked_until ? new Date(userRow.locked_until).toISOString() : null,
      createdAt: new Date(userRow.created_at).toISOString(),
      updatedAt: new Date(userRow.updated_at).toISOString()
    };
  }

  async createUser(input: RegisterUserInput): Promise<User> {
    const db = await getDb();
    const normalizedEmail = input.email.toLowerCase().trim();

    const existing = await db
      .selectFrom('users')
      .select('id')
      .where('email', '=', normalizedEmail)
      .executeTakeFirst();

    if (existing) {
      throw new Error(`User with email ${normalizedEmail} already exists`);
    }

    const assignedUsername = await this.resolveUniqueUsername(input.username, input.fullName);
    const assignedAccountNumber = await this.resolveUniqueAccountNumber(input.accountNumber);

    const userId = `usr_${Date.now()}_${randomBytes(4).toString('hex')}`;
    const { hash, salt } = hashPin(input.pin);
    const evmAddress = deriveDeterministicEvmAddress(userId);
    const solanaAddress = deriveDeterministicSolanaAddress(userId);
    const now = new Date().toISOString();

    await db.transaction().execute(async (trx) => {
      await trx
        .insertInto('users')
        .values({
          id: userId,
          email: normalizedEmail,
          phone: input.phone.trim(),
          full_name: input.fullName.trim(),
          username: assignedUsername,
          account_number: assignedAccountNumber,
          evm_address: evmAddress,
          solana_address: solanaAddress,
          country: input.country || 'NG',
          kyc_tier: 1,
          kyc_status: 'VERIFIED',
          risk_profile: input.riskProfile || 'MODERATE',
          pin_hash: `${salt}:${hash}`,
          failed_pin_attempts: 0,
          lockout_level: 0,
          locked_until: null,
          created_at: now,
          updated_at: now
        })
        .execute();

      const walletId = `wal_emb_${Date.now()}_${randomBytes(3).toString('hex')}`;
      await trx
        .insertInto('wallets')
        .values({
          id: walletId,
          user_id: userId,
          wallet_type: 'EMBEDDED',
          chain_type: 'MULTI_CHAIN',
          address: evmAddress,
          label: 'Primary trAInsact Vault (Embedded)',
          is_primary: true,
          created_at: now,
          updated_at: now
        })
        .execute();

      if (input.initialDevicePublicKey) {
        const keyId = `dev_${Date.now()}_${randomBytes(3).toString('hex')}`;
        await trx
          .insertInto('device_keys')
          .values({
            id: keyId,
            user_id: userId,
            public_key: input.initialDevicePublicKey,
            algorithm: input.deviceAlgorithm || 'ED25519',
            device_name: input.deviceName || 'Primary Mobile Device (Enclave)',
            created_at: now,
            last_used_at: now
          })
          .execute();
      }
    });

    const user = await this.getUserById(userId);
    if (!user) throw new Error('Failed to retrieve created user');
    return user;
  }

  async getUserById(userId: string): Promise<User | undefined> {
    const db = await getDb();
    const row = await db
      .selectFrom('users')
      .selectAll()
      .where('id', '=', userId)
      .executeTakeFirst();
    if (!row) return undefined;
    return this.hydrateUser(row);
  }

  async getUserByEmail(email: string): Promise<User | undefined> {
    const db = await getDb();
    const row = await db
      .selectFrom('users')
      .selectAll()
      .where('email', '=', email.toLowerCase().trim())
      .executeTakeFirst();
    if (!row) return undefined;
    return this.hydrateUser(row);
  }

  /**
   * Ensures pre-existing DB users created before migration 003 get a stable @username & 10-digit account_number.
   */
  async ensureUserHandleAndAccount(
    userId: string,
    preferredUsername?: string,
    preferredAccountNumber?: string
  ): Promise<User> {
    const db = await getDb();
    const row = await db
      .selectFrom('users')
      .selectAll()
      .where('id', '=', userId)
      .executeTakeFirst();
    if (!row) throw new Error(`User ${userId} not found`);

    if (row.username && row.account_number) {
      return this.hydrateUser(row);
    }

    const assignedUsername = row.username || (await this.resolveUniqueUsername(preferredUsername, row.full_name));
    const assignedAccountNumber = row.account_number || (await this.resolveUniqueAccountNumber(preferredAccountNumber));

    await db
      .updateTable('users')
      .set({
        username: assignedUsername,
        account_number: assignedAccountNumber,
        updated_at: new Date().toISOString()
      })
      .where('id', '=', userId)
      .execute();

    const updated = await db
      .selectFrom('users')
      .selectAll()
      .where('id', '=', userId)
      .executeTakeFirstOrThrow();
    return this.hydrateUser(updated);
  }

  private toPublicDirectoryEntry(row: any): PublicDirectoryUser {
    return {
      id: row.id,
      fullName: row.full_name,
      username: row.username || '',
      accountNumber: row.account_number || '',
      evmAddress: row.evm_address || deriveDeterministicEvmAddress(row.id),
      solanaAddress: row.solana_address || deriveDeterministicSolanaAddress(row.id),
      country: row.country,
      kycTier: Number(row.kyc_tier) as KycTier
    };
  }

  async searchPublicDirectory(query: string): Promise<PublicDirectoryUser[]> {
    const trimmed = (query || '').trim();
    if (!trimmed) return [];

    const cleanHandle = trimmed.replace(/^@+/, '').toLowerCase();
    const digitsOnly = trimmed.replace(/\D/g, '');
    const lowerQuery = trimmed.toLowerCase();
    const queryTokens = lowerQuery.split(/\s+/).filter((tok) => tok.length >= 2);

    const db = await getDb();
    const rows = await db.selectFrom('users').selectAll().execute();

    const scored = rows.map((u) => {
      let score = 0;
      const uAccount = u.account_number || '';
      const uUsername = (u.username || '').toLowerCase();
      const uFullName = (u.full_name || '').toLowerCase();
      const uEvm = (u.evm_address || deriveDeterministicEvmAddress(u.id)).toLowerCase();

      // Exact EVM wallet address match (0x...)
      if (lowerQuery.startsWith('0x') && (uEvm === lowerQuery || uEvm.includes(lowerQuery))) {
        score += 100;
      }
      // Exact 10-digit (or >=6 digit) account number match
      if (digitsOnly.length >= 6 && uAccount === digitsOnly) {
        score += 100;
      }
      // Exact username match (case-insensitive, with/without @)
      if (cleanHandle && uUsername === cleanHandle) {
        score += 90;
      }
      // Exact full name match
      if (uFullName === lowerQuery) {
        score += 85;
      }
      // Full name contains complete query substring
      else if (uFullName.includes(lowerQuery)) {
        score += 70;
      }
      // Username contains clean handle
      else if (cleanHandle.length >= 3 && uUsername.includes(cleanHandle)) {
        score += 60;
      }
      // Token overlap in full name or username
      else if (queryTokens.length > 0) {
        let tokenMatches = 0;
        for (const tok of queryTokens) {
          if (uFullName.includes(tok) || uUsername.includes(tok)) {
            tokenMatches++;
          }
        }
        if (tokenMatches > 0) {
          score += 40 + (tokenMatches * 10);
        }
      }

      return { row: u, score };
    });

    return scored
      .filter((s) => s.score > 0)
      .sort((a, b) => b.score - a.score)
      .map((s) => this.toPublicDirectoryEntry(s.row));
  }

  async findByHandleOrAccount(identifier: string): Promise<PublicDirectoryUser | undefined> {
    const trimmed = (identifier || '').trim();
    if (!trimmed) return undefined;

    const results = await this.searchPublicDirectory(trimmed);
    return results[0];
  }

  async listPublicDirectory(): Promise<PublicDirectoryUser[]> {
    const db = await getDb();
    const rows = await db
      .selectFrom('users')
      .selectAll()
      .orderBy('created_at', 'desc')
      .limit(50)
      .execute();

    return rows.map((r) => this.toPublicDirectoryEntry(r));
  }

  async registerDeviceKey(
    userId: string,
    publicKeyPemOrJwk: string,
    deviceName = 'Mobile Device Enclave',
    algorithm: 'ED25519' | 'ECDSA_P256' = 'ED25519'
  ): Promise<DeviceKey> {
    const db = await getDb();
    const userRow = await db
      .selectFrom('users')
      .select('id')
      .where('id', '=', userId)
      .executeTakeFirst();
    if (!userRow) throw new Error(`User ${userId} not found`);

    const now = new Date().toISOString();
    const keyId = `dev_${Date.now()}_${randomBytes(4).toString('hex')}`;

    await db
      .insertInto('device_keys')
      .values({
        id: keyId,
        user_id: userId,
        public_key: publicKeyPemOrJwk,
        algorithm,
        device_name: deviceName,
        created_at: now,
        last_used_at: now
      })
      .execute();

    return {
      id: keyId,
      userId,
      publicKey: publicKeyPemOrJwk,
      algorithm,
      deviceName,
      createdAt: now,
      lastUsedAt: now
    };
  }

  async isUserLockedOut(user: User): Promise<{ locked: boolean; remainingSeconds?: number }> {
    if (!user.lockedUntil) return { locked: false };
    const lockTime = new Date(user.lockedUntil).getTime();
    const now = Date.now();
    if (now < lockTime) {
      const remainingSeconds = Math.ceil((lockTime - now) / 1000);
      return { locked: true, remainingSeconds };
    }

    // Lockout duration has elapsed — persist reset in PostgreSQL
    const db = await getDb();
    await db
      .updateTable('users')
      .set({
        locked_until: null,
        failed_pin_attempts: 0,
        updated_at: new Date().toISOString()
      })
      .where('id', '=', user.id)
      .execute();

    return { locked: false };
  }

  /**
   * Verifies PIN with PostgreSQL-persisted lockout protection (survives process restart).
   */
  async verifyUserPinResult(userId: string, pin: string): Promise<{ verified: boolean; error?: string }> {
    const user = await this.getUserById(userId);
    if (!user || !user.pinHash) return { verified: false, error: 'User not found or PIN not set' };

    const lockoutStatus = await this.isUserLockedOut(user);
    if (lockoutStatus.locked) {
      return {
        verified: false,
        error: `Security Lockout: Too many failed authorization attempts. Try again in ${lockoutStatus.remainingSeconds} seconds.`
      };
    }

    const [salt, storedHash] = user.pinHash.split(':');
    if (!salt || !storedHash) return { verified: false, error: 'Corrupt PIN credentials' };

    const isValid = verifyPin(pin, storedHash, salt);
    const db = await getDb();
    const nowIso = new Date().toISOString();

    if (isValid) {
      await db
        .updateTable('users')
        .set({
          failed_pin_attempts: 0,
          lockout_level: 0,
          locked_until: null,
          updated_at: nowIso
        })
        .where('id', '=', userId)
        .execute();
      return { verified: true };
    }

    // Persist incremented failure count & exponential backoff tier directly in PostgreSQL
    const nextFailedAttempts = (user.failedPinAttempts || 0) + 1;
    if (nextFailedAttempts >= MAX_FAILED_ATTEMPTS) {
      const currentLevel = (user.lockoutLevel || 0) + 1;
      const durationIndex = Math.min(currentLevel - 1, BASE_LOCKOUT_DURATIONS_MS.length - 1);
      const lockoutMs = BASE_LOCKOUT_DURATIONS_MS[durationIndex];
      const lockoutMins = Math.round(lockoutMs / 60000);
      const lockedUntil = new Date(Date.now() + lockoutMs).toISOString();

      await db
        .updateTable('users')
        .set({
          failed_pin_attempts: nextFailedAttempts,
          lockout_level: currentLevel,
          locked_until: lockedUntil,
          updated_at: nowIso
        })
        .where('id', '=', userId)
        .execute();

      return {
        verified: false,
        error: `Account locked due to 5 consecutive failed authorization attempts. Exponential backoff Tier ${currentLevel}: Locked for ${lockoutMins} minutes.`
      };
    }

    await db
      .updateTable('users')
      .set({
        failed_pin_attempts: nextFailedAttempts,
        updated_at: nowIso
      })
      .where('id', '=', userId)
      .execute();

    const attemptsLeft = MAX_FAILED_ATTEMPTS - nextFailedAttempts;
    return {
      verified: false,
      error: `Invalid PIN. ${attemptsLeft} attempt${attemptsLeft === 1 ? '' : 's'} remaining before security lockout.`
    };
  }

  async verifyUserPin(userId: string, pin: string): Promise<boolean> {
    const res = await this.verifyUserPinResult(userId, pin);
    return res.verified;
  }

  /**
   * Verifies dual-factor device-key authorization:
   * 1. PIN verification (proves user presence / unlocks enclave or WebAuthn key)
   * 2. Device public-key signature verification over the canonical planHash
   */
  async verifyDeviceKeyAuthorization(
    userId: string,
    planHash: string,
    clientAuth?: ClientPlanAuthorization,
    pin?: string
  ): Promise<{ authorized: boolean; reason?: string }> {
    const user = await this.getUserById(userId);
    if (!user) return { authorized: false, reason: 'User not found' };

    if (pin !== undefined) {
      const pinResult = await this.verifyUserPinResult(userId, pin);
      if (!pinResult.verified) {
        return { authorized: false, reason: pinResult.error };
      }
    }

    if (!clientAuth || !clientAuth.clientSignature || !clientAuth.deviceKeyId) {
      return {
        authorized: false,
        reason: 'Device-bound confirmation required: client device-key signature missing'
      };
    }

    const deviceKey = user.deviceKeys?.find((k) => k.id === clientAuth.deviceKeyId);
    if (!deviceKey) {
      return {
        authorized: false,
        reason: `Device key ${clientAuth.deviceKeyId} is not registered on this account`
      };
    }

    const isSignatureValid = verifyDeviceKeySignature(
      planHash,
      clientAuth.clientSignature,
      deviceKey.publicKey,
      deviceKey.algorithm
    );
    if (!isSignatureValid) {
      return { authorized: false, reason: 'Cryptographic signature from device enclave failed verification' };
    }

    const db = await getDb();
    await db
      .updateTable('device_keys')
      .set({ last_used_at: new Date().toISOString() })
      .where('id', '=', deviceKey.id)
      .execute();

    return { authorized: true };
  }

  checkStepUpRequirement(amountMinor: bigint, currency: string): StepUpRequirement {
    const thresholdMinor = getStepUpThresholdMinor(currency);
    const isLargeAmount = amountMinor >= thresholdMinor;

    if (isLargeAmount) {
      return {
        required: true,
        thresholdMinor,
        reason: 'Transaction exceeds high-value security threshold. Biometric or 2FA step-up required.'
      };
    }

    return { required: false, thresholdMinor };
  }

  async updateKycTier(userId: string, tier: KycTier, status: KycStatus): Promise<User> {
    const db = await getDb();
    const user = await this.getUserById(userId);
    if (!user) throw new Error(`User ${userId} not found`);

    await db
      .updateTable('users')
      .set({
        kyc_tier: tier,
        kyc_status: status,
        updated_at: new Date().toISOString()
      })
      .where('id', '=', userId)
      .execute();

    const updated = await this.getUserById(userId);
    if (!updated) throw new Error(`User ${userId} disappeared`);
    return updated;
  }
}

export const authService = new AuthService();
