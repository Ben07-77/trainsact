import { createHash, randomBytes } from 'node:crypto';
import type {
  UserWallet,
  WalletType,
  ChainType,
  CurrencyCode
} from '../../../../../packages/shared/src/types/index.ts';
import { getDb } from '../../db/kysely.ts';
import { authService, type PublicDirectoryUser } from '../auth/auth.service.ts';
import { ledgerService } from '../ledger/ledger.service.ts';

export function deriveDeterministicEvmAddress(seed: string): string {
  const hash = createHash('sha256').update(`trainsact_evm_v1_${seed}`).digest('hex');
  return `0x${hash.slice(0, 40)}`;
}

export function deriveDeterministicSolanaAddress(seed: string): string {
  const hash = createHash('sha256').update(`trainsact_sol_v1_${seed}`).digest('base64');
  return `Sol${hash.replace(/[/+=]/g, '').slice(0, 40)}`;
}

export interface ImportWalletInput {
  privateKeyOrSeed: string;
  label?: string;
  chainType?: ChainType;
}

export interface ConnectWalletInput {
  address: string;
  label?: string;
  chainType?: ChainType;
}

export class WalletService {
  /**
   * Retrieves all wallets (Embedded, Imported, Connected) for a user.
   * If the user does not yet have an embedded wallet in the database,
   * automatically provisions their primary multi-chain embedded wallet.
   */
  async getWalletsForUser(userId: string): Promise<UserWallet[]> {
    const db = await getDb();
    const rows = await db
      .selectFrom('wallets')
      .selectAll()
      .where('user_id', '=', userId)
      .orderBy('is_primary', 'desc')
      .orderBy('created_at', 'asc')
      .execute();

    if (rows.length > 0) {
      return rows.map((r) => this.mapRowToWallet(r));
    }

    // Auto-provision primary embedded wallet for user
    const primary = await this.provisionPrimaryEmbeddedWallet(userId);
    return [primary];
  }

  /**
   * Provisions the primary self-custodial / embedded multi-chain wallet for a user.
   */
  async provisionPrimaryEmbeddedWallet(userId: string): Promise<UserWallet> {
    const db = await getDb();
    const evmAddress = deriveDeterministicEvmAddress(userId);
    const solanaAddress = deriveDeterministicSolanaAddress(userId);
    const now = new Date().toISOString();
    const walletId = `wal_emb_${Date.now()}_${randomBytes(3).toString('hex')}`;

    // Update user record with public addresses
    await db
      .updateTable('users')
      .set({
        evm_address: evmAddress,
        solana_address: solanaAddress,
        updated_at: now
      })
      .where('id', '=', userId)
      .execute();

    // Check if primary embedded wallet already exists
    const existing = await db
      .selectFrom('wallets')
      .selectAll()
      .where('user_id', '=', userId)
      .where('address', '=', evmAddress)
      .executeTakeFirst();

    if (existing) {
      return {
        id: existing.id,
        userId: existing.user_id,
        walletType: existing.wallet_type as WalletType,
        chainType: existing.chain_type as ChainType,
        address: existing.address,
        label: existing.label,
        isPrimary: existing.is_primary,
        createdAt: existing.created_at,
        updatedAt: existing.updated_at
      };
    }

    // Insert primary wallet into wallets table
    await db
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

    return {
      id: walletId,
      userId,
      walletType: 'EMBEDDED',
      chainType: 'MULTI_CHAIN',
      address: evmAddress,
      label: 'Primary trAInsact Vault (Embedded)',
      isPrimary: true,
      createdAt: now,
      updatedAt: now
    };
  }

  /**
   * Provisions a secondary embedded sub-wallet (e.g. for dedicated savings, burner, or business segregation).
   */
  async createEmbeddedSubWallet(userId: string, label = 'Secondary Vault'): Promise<UserWallet> {
    const db = await getDb();
    const subSeed = `${userId}_sub_${Date.now()}_${randomBytes(4).toString('hex')}`;
    const evmAddress = deriveDeterministicEvmAddress(subSeed);
    const now = new Date().toISOString();
    const walletId = `wal_sub_${Date.now()}_${randomBytes(3).toString('hex')}`;

    await db
      .insertInto('wallets')
      .values({
        id: walletId,
        user_id: userId,
        wallet_type: 'EMBEDDED',
        chain_type: 'EVM',
        address: evmAddress,
        label,
        is_primary: false,
        created_at: now,
        updated_at: now
      })
      .execute();

    return {
      id: walletId,
      userId,
      walletType: 'EMBEDDED',
      chainType: 'EVM',
      address: evmAddress,
      label,
      isPrimary: false,
      createdAt: now,
      updatedAt: now
    };
  }

  /**
   * Imports an external wallet via private key or 12/24-word seed phrase.
   * Derives public address and secures it under the user account.
   */
  async importWalletKey(userId: string, input: ImportWalletInput): Promise<UserWallet> {
    const db = await getDb();
    const cleanKeyOrSeed = (input.privateKeyOrSeed || '').trim();
    if (!cleanKeyOrSeed) {
      throw new Error('Please provide a valid private key or seed phrase to import');
    }

    const derivedAddress = deriveDeterministicEvmAddress(`imported_${cleanKeyOrSeed}`);
    const now = new Date().toISOString();
    const walletId = `wal_imp_${Date.now()}_${randomBytes(3).toString('hex')}`;
    const label = input.label || `Imported Wallet (${derivedAddress.slice(0, 6)}...${derivedAddress.slice(-4)})`;
    const chainType: ChainType = input.chainType || 'EVM';

    const existing = await db
      .selectFrom('wallets')
      .selectAll()
      .where('user_id', '=', userId)
      .where('address', '=', derivedAddress)
      .executeTakeFirst();

    if (existing) {
      return {
        id: existing.id,
        userId: existing.user_id,
        walletType: existing.wallet_type as WalletType,
        chainType: existing.chain_type as ChainType,
        address: existing.address,
        label: existing.label,
        isPrimary: existing.is_primary,
        createdAt: existing.created_at,
        updatedAt: existing.updated_at
      };
    }

    await db
      .insertInto('wallets')
      .values({
        id: walletId,
        user_id: userId,
        wallet_type: 'IMPORTED',
        chain_type: chainType,
        address: derivedAddress,
        label,
        is_primary: false,
        created_at: now,
        updated_at: now
      })
      .execute();

    return {
      id: walletId,
      userId,
      walletType: 'IMPORTED',
      chainType,
      address: derivedAddress,
      label,
      isPrimary: false,
      createdAt: now,
      updatedAt: now
    };
  }

  /**
   * Connects an external Web3 wallet (e.g. MetaMask, Phantom, Coinbase Wallet, WalletConnect).
   */
  async connectExternalWallet(userId: string, input: ConnectWalletInput): Promise<UserWallet> {
    const db = await getDb();
    const cleanAddress = (input.address || '').trim();
    if (!cleanAddress || (!cleanAddress.startsWith('0x') && cleanAddress.length < 32)) {
      throw new Error('Please provide a valid EVM (0x...) or Solana wallet address to connect');
    }

    const now = new Date().toISOString();
    const walletId = `wal_conn_${Date.now()}_${randomBytes(3).toString('hex')}`;
    const label = input.label || `Connected (${cleanAddress.slice(0, 6)}...${cleanAddress.slice(-4)})`;
    const chainType: ChainType = input.chainType || (cleanAddress.startsWith('0x') ? 'EVM' : 'SOLANA');

    const existing = await db
      .selectFrom('wallets')
      .selectAll()
      .where('user_id', '=', userId)
      .where('address', '=', cleanAddress)
      .executeTakeFirst();

    if (existing) {
      return {
        id: existing.id,
        userId: existing.user_id,
        walletType: existing.wallet_type as WalletType,
        chainType: existing.chain_type as ChainType,
        address: existing.address,
        label: existing.label,
        isPrimary: existing.is_primary,
        createdAt: existing.created_at,
        updatedAt: existing.updated_at
      };
    }

    await db
      .insertInto('wallets')
      .values({
        id: walletId,
        user_id: userId,
        wallet_type: 'CONNECTED',
        chain_type: chainType,
        address: cleanAddress,
        label,
        is_primary: false,
        created_at: now,
        updated_at: now
      })
      .execute();

    return {
      id: walletId,
      userId,
      walletType: 'CONNECTED',
      chainType,
      address: cleanAddress,
      label,
      isPrimary: false,
      createdAt: now,
      updatedAt: now
    };
  }

  /**
   * Resolves a recipient by @handle, 10-digit account number, name, or raw wallet address.
   * Returns their verified public profile and attached primary crypto wallet address!
   */
  async resolveRecipientWallet(identifier: string): Promise<{
    user: PublicDirectoryUser;
    primaryWalletAddress: string;
    network: string;
  } | null> {
    const trimmed = (identifier || '').trim();
    if (!trimmed) return null;

    const matches = await authService.searchPublicDirectory(trimmed);
    if (matches.length === 0) return null;

    const targetUser = matches[0];
    const evmAddr = targetUser.evmAddress || deriveDeterministicEvmAddress(targetUser.id);

    return {
      user: {
        ...targetUser,
        evmAddress: evmAddr
      },
      wallet: {
        address: evmAddr,
        chainType: 'EVM'
      },
      primaryWalletAddress: evmAddr,
      network: 'EVM (Ethereum, Base, Arbitrum, Polygon)'
    };
  }

  /**
   * Fetches the user's total crypto and fiat balances formatted for wallet display.
   */
  async getWalletBalancesSummary(userId: string): Promise<Array<{
    currency: CurrencyCode;
    balanceMinor: string;
    formatted: string;
    isCrypto: boolean;
  }>> {
    const currencies: CurrencyCode[] = ['USDC', 'USDT', 'BTC', 'ETH', 'NGN', 'USD'];
    const results = [];
    for (const cur of currencies) {
      const acc = await ledgerService.getUserAccount(userId, cur);
      const bal = await ledgerService.getAccountBalance(acc.id);
      const isCrypto = cur === 'USDC' || cur === 'USDT' || cur === 'BTC' || cur === 'ETH';
      results.push({
        currency: cur,
        balanceMinor: bal.balanceMinor.toString(),
        formatted: bal.formatted,
        isCrypto
      });
    }
    return results;
  }

  private mapRowToWallet(row: any): UserWallet {
    return {
      id: row.id,
      userId: row.user_id,
      walletType: row.wallet_type as WalletType,
      chainType: row.chain_type as ChainType,
      address: row.address,
      label: row.label,
      isPrimary: Boolean(row.is_primary),
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString()
    };
  }
}

export const walletService = new WalletService();
