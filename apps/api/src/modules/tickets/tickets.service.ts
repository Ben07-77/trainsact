import { randomUUID } from 'node:crypto';
import type {
  CurrencyCode,
  SpendingTicket,
  TicketRedemption,
  TicketStatus
} from '../../../../../packages/shared/src/types/index.ts';
import { getDb, sql } from '../../db/kysely.ts';
import { ledgerService, type PostEntryInput } from '../ledger/ledger.service.ts';
import { authService } from '../auth/auth.service.ts';
import { complianceService } from '../compliance/compliance.service.ts';

export interface CreateTicketServiceInput {
  grantorUserId: string;
  granteeIdentifier: string;
  currency: CurrencyCode;
  amountMinor: bigint;
  purpose: string;
  expiresInDays?: number;
  antiScamWarningAcknowledged: boolean;
  coolingOffMinutes?: number;
  idempotencyKey?: string;
}

export interface RedeemTicketServiceInput {
  ticketId: string;
  granteeUserId: string;
  amountMinor: bigint;
  payoutMethod?: 'INTERNAL_LEDGER' | 'BANK_PAYOUT';
  destinationAccount?: string;
  idempotencyKey: string;
}

export interface RevokeTicketServiceInput {
  ticketId: string;
  grantorUserId: string;
  reason?: string;
}

export class TicketsService {
  /**
   * Resolves a user by ID, username (@handle), or 10-digit account number
   */
  async resolveGrantee(identifier: string): Promise<{ id: string; username?: string | null; fullName: string } | null> {
    const db = await getDb();
    const clean = identifier.trim();

    // Check direct user ID
    let row = await db.selectFrom('users').selectAll().where('id', '=', clean).executeTakeFirst();

    // Check @username
    if (!row) {
      const handle = clean.startsWith('@') ? clean.slice(1).toLowerCase() : clean.toLowerCase();
      row = await db.selectFrom('users').selectAll().where((eb) => eb(eb.fn('lower', ['username']), '=', handle)).executeTakeFirst();
    }

    // Check 10-digit account number
    if (!row && /^\d{10}$/.test(clean)) {
      row = await db.selectFrom('users').selectAll().where('account_number', '=', clean).executeTakeFirst();
    }

    if (!row) return null;
    return {
      id: row.id,
      username: row.username,
      fullName: row.full_name
    };
  }

  /**
   * Issues a Delegated Spending Allowance Ticket:
   * 1. Requires explicit anti-scam warning acknowledgement.
   * 2. Checks compliance limits & step-up requirements.
   * 3. Locks full amount into TICKET_ESCROW_<ccy> via balanced double-entry transaction.
   * 4. Persists ticket record in PostgreSQL.
   */
  async createTicket(input: CreateTicketServiceInput): Promise<SpendingTicket> {
    if (!input.antiScamWarningAcknowledged) {
      throw new Error(
        'ANTI_SCAM_ACKNOWLEDGEMENT_REQUIRED: Grantor must explicitly acknowledge anti-scam notice before issuing a ticket'
      );
    }

    if (input.amountMinor <= 0n) {
      throw new Error('Ticket amount must be positive');
    }

    const grantor = await authService.getUserById(input.grantorUserId);
    if (!grantor) throw new Error(`Grantor user ${input.grantorUserId} not found`);

    // Verify compliance limits
    const limitCheck = await complianceService.checkLimits(grantor, input.amountMinor, input.currency);
    if (!limitCheck.allowed) {
      throw new Error(`Compliance limit check failed: ${limitCheck.reason}`);
    }

    // Attempt to pre-resolve grantee if already on trAInsact
    const grantee = await this.resolveGrantee(input.granteeIdentifier);
    const granteeUserId = grantee ? grantee.id : null;

    if (granteeUserId === input.grantorUserId) {
      throw new Error('Cannot issue spending ticket to your own account');
    }

    // Verify grantor balance
    const grantorAccount = await ledgerService.getUserAccount(input.grantorUserId, input.currency);
    const grantorBalance = await ledgerService.getAccountBalance(grantorAccount.id);
    if (grantorBalance.balanceMinor < input.amountMinor) {
      throw new Error(
        `Insufficient balance: available ${grantorBalance.formatted}, required minor ${input.amountMinor.toString()}`
      );
    }

    const ticketId = `tkt_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const now = new Date();
    const expiryDays = input.expiresInDays ?? 7;
    const expiresAt = new Date(now.getTime() + expiryDays * 24 * 60 * 60 * 1000).toISOString();

    const coolingOffUntil = input.coolingOffMinutes
      ? new Date(now.getTime() + input.coolingOffMinutes * 60 * 1000).toISOString()
      : null;

    const escrowAccount = await ledgerService.getSystemAccount('TICKET_ESCROW', input.currency);

    // 1. Post double-entry transaction locking funds in TICKET_ESCROW
    const idempotencyKey = input.idempotencyKey || `tkt_issue_${ticketId}`;
    const ledgerTx = await ledgerService.postTransaction({
      idempotencyKey,
      reference: `TICKET-ISSUE-${ticketId.slice(0, 8)}`,
      description: `Lock funds in Ticket Escrow for ticket ${ticketId} (${input.purpose})`,
      metadata: {
        ticketId,
        grantorUserId: input.grantorUserId,
        granteeIdentifier: input.granteeIdentifier,
        granteeUserId
      },
      entries: [
        {
          accountId: grantorAccount.id,
          entryType: 'CREDIT',
          amountMinor: input.amountMinor,
          currency: input.currency,
          description: `Debit grantor balance for ticket ${ticketId}`
        },
        {
          accountId: escrowAccount.id,
          entryType: 'DEBIT',
          amountMinor: input.amountMinor,
          currency: input.currency,
          description: `Hold ticket allowance in TICKET_ESCROW for ticket ${ticketId}`
        }
      ]
    });

    // 2. Persist ticket record
    const db = await getDb();
    await db
      .insertInto('tickets')
      .values({
        id: ticketId,
        grantor_user_id: input.grantorUserId,
        grantee_identifier: input.granteeIdentifier,
        grantee_user_id: granteeUserId,
        currency: input.currency,
        amount_minor: input.amountMinor.toString(),
        remaining_minor: input.amountMinor.toString(),
        purpose: input.purpose,
        status: 'ACTIVE',
        expires_at: expiresAt,
        anti_scam_warning_acknowledged: true,
        cooling_off_until: coolingOffUntil,
        created_at: now.toISOString(),
        revoked_at: null,
        revocation_reason: null
      })
      .execute();

    await complianceService.recordAudit('USER', input.grantorUserId, 'SPENDING_TICKET_CREATED', 'TICKET', ticketId, {
      granteeIdentifier: input.granteeIdentifier,
      granteeUserId,
      amountMinor: input.amountMinor.toString(),
      currency: input.currency,
      purpose: input.purpose,
      ledgerTxId: ledgerTx.id
    });

    return {
      id: ticketId,
      grantorUserId: input.grantorUserId,
      granteeIdentifier: input.granteeIdentifier,
      granteeUserId,
      currency: input.currency,
      amountMinor: input.amountMinor,
      remainingMinor: input.amountMinor,
      purpose: input.purpose,
      status: 'ACTIVE',
      expiresAt,
      antiScamWarningAcknowledged: true,
      coolingOffUntil,
      createdAt: now.toISOString(),
      revokedAt: null,
      revocationReason: null
    };
  }

  /**
   * Redeems allowance from an active ticket (supports partial and full redemption):
   * - Protects against concurrent over-redemption via atomic SQL conditional deduction.
   * - Releases funds from TICKET_ESCROW to grantee's account balance (or bank rail).
   */
  async redeemTicket(input: RedeemTicketServiceInput): Promise<{ ticket: SpendingTicket; redemption: TicketRedemption }> {
    if (input.amountMinor <= 0n) {
      throw new Error('Redemption amount must be positive');
    }

    const grantee = await authService.getUserById(input.granteeUserId);
    if (!grantee) throw new Error(`Grantee user ${input.granteeUserId} not found`);

    const db = await getDb();
    const ticketRow = await db
      .selectFrom('tickets')
      .selectAll()
      .where('id', '=', input.ticketId)
      .executeTakeFirst();

    if (!ticketRow) {
      throw new Error(`Ticket ${input.ticketId} not found`);
    }

    if (ticketRow.status !== 'ACTIVE') {
      throw new Error(`Ticket cannot be redeemed: status is ${ticketRow.status}`);
    }

    // Check expiration
    if (new Date(ticketRow.expires_at).getTime() <= Date.now()) {
      await this.expireTicket(ticketRow.id);
      throw new Error('Ticket has expired and was returned to grantor');
    }

    // Check cooling-off
    if (ticketRow.cooling_off_until && new Date(ticketRow.cooling_off_until).getTime() > Date.now()) {
      throw new Error(`Ticket is in cooling-off period until ${ticketRow.cooling_off_until}`);
    }

    // Verify authorized grantee
    if (ticketRow.grantee_user_id && ticketRow.grantee_user_id !== input.granteeUserId) {
      throw new Error('This ticket is designated for a different grantee');
    }

    // If grantee was by identifier, verify grantee identity matches
    if (!ticketRow.grantee_user_id) {
      const match =
        ticketRow.grantee_identifier === `@${grantee.username}` ||
        ticketRow.grantee_identifier === grantee.username ||
        ticketRow.grantee_identifier === grantee.accountNumber ||
        ticketRow.grantee_identifier === grantee.email ||
        ticketRow.grantee_identifier === grantee.phone;

      if (!match) {
        throw new Error('User profile does not match ticket grantee identifier');
      }

      // Link grantee user ID
      await db
        .updateTable('tickets')
        .set({ grantee_user_id: input.granteeUserId })
        .where('id', '=', input.ticketId)
        .execute();
    }

    const currentRemaining = BigInt(ticketRow.remaining_minor);
    if (input.amountMinor > currentRemaining) {
      throw new Error(
        `Insufficient ticket allowance: remaining minor ${currentRemaining.toString()}, requested ${input.amountMinor.toString()}`
      );
    }

    // Atomic conditional SQL deduction guaranteeing concurrency safety
    const updatedTicket = await db.transaction().execute(async (trx) => {
      const updated = await trx
        .updateTable('tickets')
        .set({
          remaining_minor: sql<any>`(remaining_minor - ${input.amountMinor.toString()}::numeric)`,
          status: sql<any>`CASE WHEN (remaining_minor - ${input.amountMinor.toString()}::numeric) = 0 THEN 'REDEEMED' ELSE 'ACTIVE' END`
        })
        .where('id', '=', input.ticketId)
        .where('status', '=', 'ACTIVE')
        .where(sql<boolean>`remaining_minor >= ${input.amountMinor.toString()}::numeric`)
        .returningAll()
        .executeTakeFirst();

      if (!updated) {
        throw new Error('CONCURRENT_REDEMPTION_ERROR: Ticket allowance was claimed or altered concurrently');
      }

      return updated;
    });

    const currency = ticketRow.currency as CurrencyCode;
    const escrowAccount = await ledgerService.getSystemAccount('TICKET_ESCROW', currency);
    const granteeAccount = await ledgerService.getUserAccount(input.granteeUserId, currency);

    const payoutMethod = input.payoutMethod || 'INTERNAL_LEDGER';

    // Post double-entry settlement from TICKET_ESCROW to Grantee
    const ledgerTx = await ledgerService.postTransaction({
      idempotencyKey: input.idempotencyKey,
      reference: `TKT-REDEEM-${input.ticketId.slice(0, 8)}`,
      description: `Redeem allowance from ticket ${input.ticketId} (${ticketRow.purpose})`,
      metadata: {
        ticketId: input.ticketId,
        granteeUserId: input.granteeUserId,
        amountMinor: input.amountMinor.toString(),
        currency,
        payoutMethod
      },
      entries: [
        {
          accountId: escrowAccount.id,
          entryType: 'CREDIT',
          amountMinor: input.amountMinor,
          currency,
          description: `Release funds from TICKET_ESCROW for redemption`
        },
        {
          accountId: granteeAccount.id,
          entryType: 'DEBIT',
          amountMinor: input.amountMinor,
          currency,
          description: `Credit grantee balance from spending ticket ${input.ticketId}`
        }
      ]
    });

    const redemptionId = `red_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const nowIso = new Date().toISOString();

    await db
      .insertInto('ticket_redemptions')
      .values({
        id: redemptionId,
        ticket_id: input.ticketId,
        grantee_user_id: input.granteeUserId,
        amount_minor: input.amountMinor.toString(),
        currency,
        payout_method: payoutMethod,
        destination_account: input.destinationAccount || null,
        idempotency_key: input.idempotencyKey,
        ledger_tx_id: ledgerTx.id,
        created_at: nowIso
      })
      .execute();

    await complianceService.recordAudit('USER', input.granteeUserId, 'SPENDING_TICKET_REDEEMED', 'TICKET', input.ticketId, {
      redemptionId,
      amountMinor: input.amountMinor.toString(),
      remainingMinor: updatedTicket.remaining_minor,
      currency,
      ledgerTxId: ledgerTx.id
    });

    const mappedTicket: SpendingTicket = {
      id: updatedTicket.id,
      grantorUserId: updatedTicket.grantor_user_id,
      granteeIdentifier: updatedTicket.grantee_identifier,
      granteeUserId: updatedTicket.grantee_user_id,
      currency: updatedTicket.currency as CurrencyCode,
      amountMinor: BigInt(updatedTicket.amount_minor),
      remainingMinor: BigInt(updatedTicket.remaining_minor),
      purpose: updatedTicket.purpose,
      status: updatedTicket.status as TicketStatus,
      expiresAt: new Date(updatedTicket.expires_at).toISOString(),
      antiScamWarningAcknowledged: updatedTicket.anti_scam_warning_acknowledged,
      coolingOffUntil: updatedTicket.cooling_off_until ? new Date(updatedTicket.cooling_off_until).toISOString() : null,
      createdAt: new Date(updatedTicket.created_at).toISOString(),
      revokedAt: updatedTicket.revoked_at ? new Date(updatedTicket.revoked_at).toISOString() : null,
      revocationReason: updatedTicket.revocation_reason
    };

    const redemption: TicketRedemption = {
      id: redemptionId,
      ticketId: input.ticketId,
      granteeUserId: input.granteeUserId,
      amountMinor: input.amountMinor,
      currency,
      payoutMethod,
      destinationAccount: input.destinationAccount || null,
      idempotencyKey: input.idempotencyKey,
      ledgerTxId: ledgerTx.id,
      createdAt: nowIso
    };

    return { ticket: mappedTicket, redemption };
  }

  /**
   * Revokes an active ticket:
   * Atomically locks remaining allowance and refunds full unused balance
   * back to the grantor's user account from TICKET_ESCROW.
   */
  async revokeTicket(input: RevokeTicketServiceInput): Promise<SpendingTicket> {
    const db = await getDb();
    const ticket = await db
      .selectFrom('tickets')
      .selectAll()
      .where('id', '=', input.ticketId)
      .executeTakeFirst();

    if (!ticket) throw new Error(`Ticket ${input.ticketId} not found`);

    if (ticket.grantor_user_id !== input.grantorUserId) {
      throw new Error('Only the grantor can revoke this ticket');
    }

    if (ticket.status !== 'ACTIVE') {
      throw new Error(`Cannot revoke ticket with status ${ticket.status}`);
    }

    const remainingMinor = BigInt(ticket.remaining_minor);
    const nowIso = new Date().toISOString();

    // Atomically set status = REVOKED and remaining = 0
    const updated = await db
      .updateTable('tickets')
      .set({
        status: 'REVOKED',
        remaining_minor: '0',
        revoked_at: nowIso,
        revocation_reason: input.reason || 'Revoked by grantor'
      })
      .where('id', '=', input.ticketId)
      .where('status', '=', 'ACTIVE')
      .returningAll()
      .executeTakeFirst();

    if (!updated) {
      throw new Error('Failed to revoke: ticket was already modified');
    }

    // Refund remaining balance from TICKET_ESCROW back to grantor
    if (remainingMinor > 0n) {
      const currency = ticket.currency as CurrencyCode;
      const escrowAccount = await ledgerService.getSystemAccount('TICKET_ESCROW', currency);
      const grantorAccount = await ledgerService.getUserAccount(input.grantorUserId, currency);

      await ledgerService.postTransaction({
        idempotencyKey: `tkt_revoke_refund_${input.ticketId}`,
        reference: `TKT-REVOKE-${input.ticketId.slice(0, 8)}`,
        description: `Refund remaining balance for revoked ticket ${input.ticketId}`,
        metadata: {
          ticketId: input.ticketId,
          grantorUserId: input.grantorUserId,
          refundedMinor: remainingMinor.toString(),
          currency
        },
        entries: [
          {
            accountId: escrowAccount.id,
            entryType: 'CREDIT',
            amountMinor: remainingMinor,
            currency,
            description: `Release remaining balance from TICKET_ESCROW on revocation`
          },
          {
            accountId: grantorAccount.id,
            entryType: 'DEBIT',
            amountMinor: remainingMinor,
            currency,
            description: `Refund unused ticket allowance back to grantor`
          }
        ]
      });
    }

    await complianceService.recordAudit('USER', input.grantorUserId, 'SPENDING_TICKET_REVOKED', 'TICKET', input.ticketId, {
      refundedMinor: remainingMinor.toString(),
      reason: input.reason
    });

    return {
      id: updated.id,
      grantorUserId: updated.grantor_user_id,
      granteeIdentifier: updated.grantee_identifier,
      granteeUserId: updated.grantee_user_id,
      currency: updated.currency as CurrencyCode,
      amountMinor: BigInt(updated.amount_minor),
      remainingMinor: 0n,
      purpose: updated.purpose,
      status: 'REVOKED',
      expiresAt: new Date(updated.expires_at).toISOString(),
      antiScamWarningAcknowledged: updated.anti_scam_warning_acknowledged,
      coolingOffUntil: updated.cooling_off_until ? new Date(updated.cooling_off_until).toISOString() : null,
      createdAt: new Date(updated.created_at).toISOString(),
      revokedAt: nowIso,
      revocationReason: input.reason || 'Revoked by grantor'
    };
  }

  /**
   * Automatically expires past-due tickets and returns remaining allowance to grantors.
   */
  async expireTicket(ticketId: string): Promise<void> {
    const db = await getDb();
    const ticket = await db
      .selectFrom('tickets')
      .selectAll()
      .where('id', '=', ticketId)
      .where('status', '=', 'ACTIVE')
      .executeTakeFirst();

    if (!ticket) return;

    const remainingMinor = BigInt(ticket.remaining_minor);

    await db
      .updateTable('tickets')
      .set({
        status: 'EXPIRED',
        remaining_minor: '0'
      })
      .where('id', '=', ticketId)
      .where('status', '=', 'ACTIVE')
      .execute();

    if (remainingMinor > 0n) {
      const currency = ticket.currency as CurrencyCode;
      const escrowAccount = await ledgerService.getSystemAccount('TICKET_ESCROW', currency);
      const grantorAccount = await ledgerService.getUserAccount(ticket.grantor_user_id, currency);

      await ledgerService.postTransaction({
        idempotencyKey: `tkt_expire_refund_${ticketId}`,
        reference: `TKT-EXPIRE-${ticketId.slice(0, 8)}`,
        description: `Refund expired ticket allowance to grantor for ticket ${ticketId}`,
        entries: [
          {
            accountId: escrowAccount.id,
            entryType: 'CREDIT',
            amountMinor: remainingMinor,
            currency,
            description: `Release expired allowance from TICKET_ESCROW`
          },
          {
            accountId: grantorAccount.id,
            entryType: 'DEBIT',
            amountMinor: remainingMinor,
            currency,
            description: `Refund expired ticket allowance to grantor`
          }
        ]
      });
    }
  }

  /**
   * Mathematical Invariant Check:
   * The TICKET_ESCROW_<ccy> account balance MUST strictly equal
   * the sum of remaining_minor across all ACTIVE tickets in that currency.
   */
  async verifyTicketEscrowInvariant(currency: CurrencyCode): Promise<{
    valid: boolean;
    activeTicketsSum: bigint;
    escrowBalance: bigint;
  }> {
    const db = await getDb();
    const rows = await db
      .selectFrom('tickets')
      .select('remaining_minor')
      .where('currency', '=', currency)
      .where('status', '=', 'ACTIVE')
      .execute();

    let sumActive = 0n;
    for (const r of rows) {
      sumActive += BigInt(r.remaining_minor);
    }

    const escrowAccount = await ledgerService.getSystemAccount('TICKET_ESCROW', currency);
    const balance = await ledgerService.getAccountBalance(escrowAccount.id);

    return {
      valid: balance.balanceMinor === sumActive,
      activeTicketsSum: sumActive,
      escrowBalance: balance.balanceMinor
    };
  }

  async getTicketById(ticketId: string): Promise<SpendingTicket | null> {
    const db = await getDb();
    const row = await db.selectFrom('tickets').selectAll().where('id', '=', ticketId).executeTakeFirst();
    if (!row) return null;

    return {
      id: row.id,
      grantorUserId: row.grantor_user_id,
      granteeIdentifier: row.grantee_identifier,
      granteeUserId: row.grantee_user_id,
      currency: row.currency as CurrencyCode,
      amountMinor: BigInt(row.amount_minor),
      remainingMinor: BigInt(row.remaining_minor),
      purpose: row.purpose,
      status: row.status as TicketStatus,
      expiresAt: new Date(row.expires_at).toISOString(),
      antiScamWarningAcknowledged: row.anti_scam_warning_acknowledged,
      coolingOffUntil: row.cooling_off_until ? new Date(row.cooling_off_until).toISOString() : null,
      createdAt: new Date(row.created_at).toISOString(),
      revokedAt: row.revoked_at ? new Date(row.revoked_at).toISOString() : null,
      revocationReason: row.revocation_reason
    };
  }

  async listTicketsForUser(userId: string): Promise<{ granted: SpendingTicket[]; received: SpendingTicket[] }> {
    const db = await getDb();
    const user = await authService.getUserById(userId);

    const grantedRows = await db
      .selectFrom('tickets')
      .selectAll()
      .where('grantor_user_id', '=', userId)
      .orderBy('created_at', 'desc')
      .execute();

    const receivedRows = await db
      .selectFrom('tickets')
      .selectAll()
      .where((eb) =>
        eb.or([
          eb('grantee_user_id', '=', userId),
          ...(user?.username ? [eb(eb.fn('lower', ['grantee_identifier']), '=', `@${user.username.toLowerCase()}`), eb(eb.fn('lower', ['grantee_identifier']), '=', user.username.toLowerCase())] : []),
          ...(user?.accountNumber ? [eb('grantee_identifier', '=', user.accountNumber)] : [])
        ])
      )
      .orderBy('created_at', 'desc')
      .execute();

    const mapRow = (r: any): SpendingTicket => ({
      id: r.id,
      grantorUserId: r.grantor_user_id,
      granteeIdentifier: r.grantee_identifier,
      granteeUserId: r.grantee_user_id,
      currency: r.currency as CurrencyCode,
      amountMinor: BigInt(r.amount_minor),
      remainingMinor: BigInt(r.remaining_minor),
      purpose: r.purpose,
      status: r.status as TicketStatus,
      expiresAt: new Date(r.expires_at).toISOString(),
      antiScamWarningAcknowledged: r.anti_scam_warning_acknowledged,
      coolingOffUntil: r.cooling_off_until ? new Date(r.cooling_off_until).toISOString() : null,
      createdAt: new Date(r.created_at).toISOString(),
      revokedAt: r.revoked_at ? new Date(r.revoked_at).toISOString() : null,
      revocationReason: r.revocation_reason
    });

    return {
      granted: grantedRows.map(mapRow),
      received: receivedRows.map(mapRow)
    };
  }
}

export const ticketsService = new TicketsService();
