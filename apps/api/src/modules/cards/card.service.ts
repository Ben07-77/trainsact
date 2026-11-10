import { randomBytes } from 'node:crypto';
import type {
  VirtualCard,
  CardType,
  CurrencyCode
} from '../../../../../packages/shared/src/types/index.ts';
import { db } from '../../db/store.ts';
import { authService } from '../auth/auth.service.ts';
import { ledgerService } from '../ledger/ledger.service.ts';
import { complianceService } from '../compliance/compliance.service.ts';

export interface CreateCardInput {
  userId: string;
  cardType: CardType;
  cardholderName?: string;
  linkedCurrency?: CurrencyCode;
  spendLimitMinor?: bigint;
}

export interface CardAuthResult {
  approved: boolean;
  transactionId?: string;
  declineReason?: string;
  cardBurned?: boolean;
}

export class CardService {
  /**
   * Provisions a virtual card, one-time burner card, or embedded SIM/eSE chip card (LABS simulated)
   */
  async createCard(input: CreateCardInput): Promise<VirtualCard> {
    const user = await authService.getUserById(input.userId);
    if (!user) throw new Error(`User ${input.userId} not found`);

    const cardId = `crd_${Date.now()}_${randomBytes(3).toString('hex')}`;
    const isSingleUse = input.cardType === 'ONE_TIME_BURNER';
    const currency: CurrencyCode = input.linkedCurrency || 'NGN';
    const userAccount = await ledgerService.getUserAccount(input.userId, currency);

    // Generate simulated payment card numbers
    const binPrefix = isSingleUse ? '539983' : '411122'; // 5399 for Mastercard, 4111 for Visa
    const middleDigits = Math.floor(100000 + Math.random() * 900000).toString();
    const last4 = Math.floor(1000 + Math.random() * 9000).toString();
    const pan = `${binPrefix}${middleDigits}${last4}`;
    const panMasked = `${binPrefix.slice(0, 4)} **** **** ${last4}`;
    const cvv = (Math.floor(100 + Math.random() * 900)).toString();

    const now = new Date();
    // Burner cards expire in 15 minutes; reusable cards expire in 3 years
    const expiryDate = isSingleUse
      ? new Date(now.getTime() + 15 * 60 * 1000)
      : new Date(now.getFullYear() + 3, now.getMonth() + 1, 1);

    const expiryMonth = expiryDate.getMonth() + 1;
    const expiryYear = expiryDate.getFullYear() % 100;

    // Provision embedded SIM / Secure Element Chip data
    let chipData: VirtualCard['chipData'] = undefined;
    if (input.cardType === 'EMBEDDED_SIM_ESE' || input.cardType === 'PHYSICAL') {
      chipData = {
        iccid: `8923401${Date.now().toString().slice(-8)}${Math.floor(10000 + Math.random() * 90000)}`,
        atrCode: '3B 9F 96 80 1F 87 80 31 E0 73 FE 21 1B 67 47 4A 43 4F 50 34',
        eSeToken: `ese_tok_${randomBytes(8).toString('hex')}`,
        protocol: 'GSMA_ESIM_RSP'
      };
    }

    const card: VirtualCard = {
      id: cardId,
      userId: input.userId,
      cardType: input.cardType,
      cardholderName: input.cardholderName || user.fullName,
      last4,
      panMasked,
      fullPanEncrypted: pan,
      cvv,
      expiryMonth,
      expiryYear,
      status: 'ACTIVE',
      linkedCurrency: currency,
      linkedAccountId: userAccount.id,
      spendLimitMinor: input.spendLimitMinor || (isSingleUse ? 50_000_00n : 500_000_00n), // ₦50k default burner limit
      totalSpentMinor: 0n,
      isSingleUse,
      expiresAt: expiryDate.toISOString(),
      createdAt: now.toISOString(),
      chipData
    };

    db.virtualCards.set(cardId, card);
    if (!db.userCards.has(input.userId)) {
      db.userCards.set(input.userId, new Set());
    }
    db.userCards.get(input.userId)!.add(cardId);

    await complianceService.recordAudit('USER', input.userId, 'VIRTUAL_CARD_CREATED', 'CARD', cardId, {
      cardType: card.cardType,
      isSingleUse: card.isSingleUse,
      linkedCurrency: currency
    });

    return card;
  }

  /**
   * Processes an incoming payment authorization against the card.
   * If the card is a ONE_TIME_BURNER, it automatically burns (expires) the card upon first authorization!
   */
  async processAuthorization(
    cardId: string,
    amountMinor: bigint,
    merchantName: string,
    idempotencyKey?: string
  ): Promise<CardAuthResult> {
    const card = db.virtualCards.get(cardId);
    if (!card) {
      return { approved: false, declineReason: 'Card not found' };
    }

    // Status checks
    if (card.status === 'BURNED') {
      return { approved: false, declineReason: 'Disposable one-time card has already been used and burned' };
    }
    if (card.status === 'FROZEN') {
      return { approved: false, declineReason: 'Card is temporarily frozen by account holder' };
    }
    if (card.status === 'EXPIRED' || new Date(card.expiresAt).getTime() < Date.now()) {
      card.status = 'EXPIRED';
      return { approved: false, declineReason: 'Card has expired' };
    }

    // Limit check
    if (card.totalSpentMinor + amountMinor > card.spendLimitMinor) {
      return { approved: false, declineReason: `Transaction exceeds card spending limit of ${card.spendLimitMinor}` };
    }

    // Ledger balance check
    const accountBalance = await ledgerService.getAccountBalance(card.linkedAccountId);
    if (accountBalance.balanceMinor < amountMinor) {
      return { approved: false, declineReason: 'Insufficient available funds in linked sub-wallet' };
    }

    // Post Double-Entry Ledger Transaction
    const settlementAccount = await ledgerService.getSystemAccount('SETTLEMENT', card.linkedCurrency);
    const txId = idempotencyKey || `card_auth_${Date.now()}_${randomBytes(3).toString('hex')}`;

    await ledgerService.postTransaction({
      idempotencyKey: txId,
      reference: `CARD-${card.last4}-${Date.now().toString().slice(-4)}`,
      description: `Card Purchase at ${merchantName}`,
      entries: [
        {
          accountId: card.linkedAccountId,
          entryType: 'CREDIT',
          amountMinor,
          currency: card.linkedCurrency,
          description: `Card payment to ${merchantName}`
        },
        {
          accountId: settlementAccount.id,
          entryType: 'DEBIT',
          amountMinor,
          currency: card.linkedCurrency,
          description: `Card network interchange settlement`
        }
      ]
    });

    // Update Card State
    card.totalSpentMinor += amountMinor;
    let cardBurned = false;

    // Auto-Burn on first use for single-use burner cards
    if (card.isSingleUse || card.cardType === 'ONE_TIME_BURNER') {
      card.status = 'BURNED';
      card.burnedAt = new Date().toISOString();
      cardBurned = true;
    }

    db.virtualCards.set(cardId, card);

    await complianceService.recordAudit('SYSTEM', 'card_engine', 'CARD_PAYMENT_AUTHORIZED', 'CARD', cardId, {
      merchantName,
      amountMinor: amountMinor.toString(),
      cardBurned
    });

    return {
      approved: true,
      transactionId: txId,
      cardBurned
    };
  }

  freezeCard(cardId: string): VirtualCard {
    const card = db.virtualCards.get(cardId);
    if (!card) throw new Error('Card not found');
    if (card.status === 'BURNED') throw new Error('Cannot freeze an already burned card');
    card.status = 'FROZEN';
    db.virtualCards.set(cardId, card);
    return card;
  }

  unfreezeCard(cardId: string): VirtualCard {
    const card = db.virtualCards.get(cardId);
    if (!card) throw new Error('Card not found');
    if (card.status === 'BURNED') throw new Error('Cannot unfreeze a burned card');
    card.status = 'ACTIVE';
    db.virtualCards.set(cardId, card);
    return card;
  }

  getCardsForUser(userId: string): VirtualCard[] {
    const ids = db.userCards.get(userId);
    if (!ids) return [];
    return Array.from(ids).map(id => db.virtualCards.get(id)!).filter(Boolean);
  }

  getCardById(cardId: string): VirtualCard | undefined {
    return db.virtualCards.get(cardId);
  }
}

export const cardService = new CardService();
