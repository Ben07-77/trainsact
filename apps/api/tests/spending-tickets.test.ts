import './test-env.ts';
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { resetTestDatabase, getDb } from '../src/db/kysely.ts';
import { createApiServer } from '../src/server.ts';
import { authService } from '../src/modules/auth/auth.service.ts';
import { ledgerService } from '../src/modules/ledger/ledger.service.ts';
import { ticketsService } from '../src/modules/tickets/tickets.service.ts';
import { agentToolExecutor } from '../src/modules/agent/tools.ts';
import { generateDeviceKeyPair, signPlanWithDeviceKey } from '../../../packages/shared/src/crypto.ts';

describe('Spending Tickets (Delegated Allowance Vouchers & Pooled Escrow)', () => {
  let server: Server;
  let baseUrl: string;
  let grantor: any;
  let grantee: any;
  let grantorKeyId: string;
  let grantorKeys: any;

  beforeEach(async () => {
    await resetTestDatabase();
    grantorKeys = generateDeviceKeyPair();

    // 1. Create Grantor with funded ₦200,000 NGN (20000000 minor)
    grantor = await authService.createUser({
      email: 'grantor.folake@example.com',
      phone: '+2348011112222',
      fullName: 'Folake Grantor',
      username: 'folake_grantor',
      accountNumber: '3020008801',
      country: 'NG',
      pin: '1234'
    });
    const db = await getDb();
    await db.updateTable('users').set({ kyc_tier: 2 }).where('id', '=', grantor.id).execute();
    grantor = (await authService.getUserById(grantor.id))!;
    const grantorDevKey = await authService.registerDeviceKey(grantor.id, grantorKeys.publicKey, 'Folake Secure Enclave');
    grantorKeyId = grantorDevKey.id;

    const grantorAccount = await ledgerService.getUserAccount(grantor.id, 'NGN');
    const sysTreasury = await ledgerService.getSystemAccount('TREASURY', 'NGN');
    await ledgerService.postTransaction({
      idempotencyKey: `fund_grantor_${Date.now()}`,
      reference: 'FUND-GRANTOR',
      description: 'Initial funding for grantor',
      entries: [
        {
          accountId: sysTreasury.id,
          entryType: 'CREDIT',
          amountMinor: 20_000_000n, // ₦200,000.00
          currency: 'NGN',
          description: 'Treasury disbursement'
        },
        {
          accountId: grantorAccount.id,
          entryType: 'DEBIT',
          amountMinor: 20_000_000n,
          currency: 'NGN',
          description: 'Grantor funding'
        }
      ]
    });

    // 2. Create Grantee (Amaka) with ₦0 balance
    grantee = await authService.createUser({
      email: 'grantee.amaka@example.com',
      phone: '+2348022223333',
      fullName: 'Amaka Grantee',
      username: 'amaka_student',
      accountNumber: '3020008802',
      country: 'NG',
      pin: '5678'
    });

    // 3. Start API Server
    server = createApiServer();
    await new Promise<void>((resolve) => {
      server.listen(0, () => {
        const addr = server.address() as any;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test('refuses to issue ticket when anti-scam warning is not acknowledged', async () => {
    await assert.rejects(
      async () => {
        await ticketsService.createTicket({
          grantorUserId: grantor.id,
          granteeIdentifier: '@amaka_student',
          currency: 'NGN',
          amountMinor: 5_000_000n, // ₦50,000
          purpose: 'School textbooks',
          antiScamWarningAcknowledged: false
        });
      },
      (err: any) => {
        assert.ok(err.message.includes('ANTI_SCAM_ACKNOWLEDGEMENT_REQUIRED'));
        return true;
      }
    );
  });

  test('creates ticket: locks funds in TICKET_ESCROW and satisfies escrow invariant', async () => {
    const ticket = await ticketsService.createTicket({
      grantorUserId: grantor.id,
      granteeIdentifier: '@amaka_student',
      currency: 'NGN',
      amountMinor: 5_000_000n, // ₦50,000.00
      purpose: 'School Books & Supplies',
      antiScamWarningAcknowledged: true
    });

    assert.equal(ticket.status, 'ACTIVE');
    assert.equal(ticket.amountMinor, 5_000_000n);
    assert.equal(ticket.remainingMinor, 5_000_000n);
    assert.equal(ticket.granteeUserId, grantee.id);

    // Grantor balance decreased by ₦50,000: 200,000 - 50,000 = 150,000 (15000000 minor)
    const grantorBal = await ledgerService.getUserBalances(grantor.id);
    const grantorNgn = grantorBal.find((b) => b.currency === 'NGN');
    assert.equal(grantorNgn?.balanceMinor, 15_000_000n);

    // Escrow balance holds exactly ₦50,000
    const invariant = await ticketsService.verifyTicketEscrowInvariant('NGN');
    assert.equal(invariant.valid, true);
    assert.equal(invariant.activeTicketsSum, 5_000_000n);
    assert.equal(invariant.escrowBalance, 5_000_000n);
  });

  test('supports partial redemption and full redemption with double-spend protection', async () => {
    const ticket = await ticketsService.createTicket({
      grantorUserId: grantor.id,
      granteeIdentifier: '3020008802',
      currency: 'NGN',
      amountMinor: 5_000_000n, // ₦50,000
      purpose: 'Monthly groceries allowance',
      antiScamWarningAcknowledged: true
    });

    // 1. Partial Redemption: Amaka claims ₦20,000 (2000000 minor)
    const partialRes = await ticketsService.redeemTicket({
      ticketId: ticket.id,
      granteeUserId: grantee.id,
      amountMinor: 2_000_000n,
      idempotencyKey: `redeem_part1_${ticket.id}`
    });

    assert.equal(partialRes.ticket.status, 'ACTIVE');
    assert.equal(partialRes.ticket.remainingMinor, 3_000_000n); // ₦30,000 remaining

    const granteeBal1 = await ledgerService.getUserBalances(grantee.id);
    const granteeNgn1 = granteeBal1.find((b) => b.currency === 'NGN');
    assert.equal(granteeNgn1?.balanceMinor, 2_000_000n);

    // Invariant holds
    const inv1 = await ticketsService.verifyTicketEscrowInvariant('NGN');
    assert.equal(inv1.valid, true);
    assert.equal(inv1.activeTicketsSum, 3_000_000n);
    assert.equal(inv1.escrowBalance, 3_000_000n);

    // 2. Over-redemption attempt (trying to claim ₦40,000 when only ₦30,000 remains)
    await assert.rejects(
      async () => {
        await ticketsService.redeemTicket({
          ticketId: ticket.id,
          granteeUserId: grantee.id,
          amountMinor: 4_000_000n,
          idempotencyKey: `redeem_excess_${ticket.id}`
        });
      },
      (err: any) => {
        assert.ok(err.message.includes('Insufficient ticket allowance'));
        return true;
      }
    );

    // 3. Full Final Redemption: Amaka claims remaining ₦30,000
    const fullRes = await ticketsService.redeemTicket({
      ticketId: ticket.id,
      granteeUserId: grantee.id,
      amountMinor: 3_000_000n,
      idempotencyKey: `redeem_part2_${ticket.id}`
    });

    assert.equal(fullRes.ticket.status, 'REDEEMED');
    assert.equal(fullRes.ticket.remainingMinor, 0n);

    const granteeBal2 = await ledgerService.getUserBalances(grantee.id);
    const granteeNgn2 = granteeBal2.find((b) => b.currency === 'NGN');
    assert.equal(granteeNgn2?.balanceMinor, 5_000_000n); // Amaka received full ₦50,000 total

    // Invariant holds (0 active tickets, 0 in escrow)
    const inv2 = await ticketsService.verifyTicketEscrowInvariant('NGN');
    assert.equal(inv2.valid, true);
    assert.equal(inv2.activeTicketsSum, 0n);
    assert.equal(inv2.escrowBalance, 0n);

    // 4. Double redemption attempt after REDEEMED status
    await assert.rejects(
      async () => {
        await ticketsService.redeemTicket({
          ticketId: ticket.id,
          granteeUserId: grantee.id,
          amountMinor: 1_000_000n,
          idempotencyKey: `redeem_after_done_${ticket.id}`
        });
      },
      (err: any) => {
        assert.ok(err.message.includes('Ticket cannot be redeemed: status is REDEEMED'));
        return true;
      }
    );
  });

  test('revokes active ticket: refunds remaining balance to grantor from TICKET_ESCROW', async () => {
    const ticket = await ticketsService.createTicket({
      grantorUserId: grantor.id,
      granteeIdentifier: '@amaka_student',
      currency: 'NGN',
      amountMinor: 10_000_000n, // ₦100,000
      purpose: 'Emergency hostel rent',
      antiScamWarningAcknowledged: true
    });

    // Grantor balance drops to ₦100,000 (10000000 minor)
    let gBal = (await ledgerService.getUserBalances(grantor.id)).find((b) => b.currency === 'NGN');
    assert.equal(gBal?.balanceMinor, 10_000_000n);

    // Amaka redeems ₦30,000 partially
    await ticketsService.redeemTicket({
      ticketId: ticket.id,
      granteeUserId: grantee.id,
      amountMinor: 3_000_000n,
      idempotencyKey: `redeem_rent_${ticket.id}`
    });

    // Grantor revokes remaining ₦70,000
    const revoked = await ticketsService.revokeTicket({
      ticketId: ticket.id,
      grantorUserId: grantor.id,
      reason: 'Hostel plan cancelled'
    });

    assert.equal(revoked.status, 'REVOKED');
    assert.equal(revoked.remainingMinor, 0n);
    assert.equal(revoked.revocationReason, 'Hostel plan cancelled');

    // Grantor balance refunded by ₦70,000: 100,000 + 70,000 = 170,000 (17000000 minor)
    gBal = (await ledgerService.getUserBalances(grantor.id)).find((b) => b.currency === 'NGN');
    assert.equal(gBal?.balanceMinor, 17_000_000n);

    // Escrow balance returns to 0
    const inv = await ticketsService.verifyTicketEscrowInvariant('NGN');
    assert.equal(inv.valid, true);
    assert.equal(inv.activeTicketsSum, 0n);
    assert.equal(inv.escrowBalance, 0n);

    // Attempting to redeem revoked ticket fails
    await assert.rejects(
      async () => {
        await ticketsService.redeemTicket({
          ticketId: ticket.id,
          granteeUserId: grantee.id,
          amountMinor: 10_000n,
          idempotencyKey: `redeem_revoked_${ticket.id}`
        });
      },
      (err: any) => {
        assert.ok(err.message.includes('status is REVOKED'));
        return true;
      }
    );
  });

  test('blocks redemption during active cooling-off period', async () => {
    const ticket = await ticketsService.createTicket({
      grantorUserId: grantor.id,
      granteeIdentifier: '@amaka_student',
      currency: 'NGN',
      amountMinor: 2_000_000n,
      purpose: 'Cooling-off test ticket',
      antiScamWarningAcknowledged: true,
      coolingOffMinutes: 30 // 30 minutes in future
    });

    await assert.rejects(
      async () => {
        await ticketsService.redeemTicket({
          ticketId: ticket.id,
          granteeUserId: grantee.id,
          amountMinor: 500_000n,
          idempotencyKey: `redeem_cooling_${ticket.id}`
        });
      },
      (err: any) => {
        assert.ok(err.message.includes('cooling-off period'));
        return true;
      }
    );
  });

  test('HTTP API: creates, lists, redeems, and checks escrow status via endpoints', async () => {
    // 1. POST /api/tickets/create
    const createRes = await fetch(`${baseUrl}/api/tickets/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grantorUserId: grantor.id,
        granteeIdentifier: '@amaka_student',
        currency: 'NGN',
        amountMinor: '4000000', // ₦40,000
        purpose: 'Weekly family allowance',
        antiScamWarningAcknowledged: true,
        pin: '1234'
      })
    });
    assert.equal(createRes.status, 201);
    const createData = await createRes.json();
    assert.ok(createData.ticket?.id);
    const ticketId = createData.ticket.id;

    // 2. GET /api/tickets?userId=...
    const listRes = await (await fetch(`${baseUrl}/api/tickets?userId=${grantor.id}`)).json();
    assert.ok(listRes.granted.length >= 1);
    assert.equal(listRes.granted[0].id, ticketId);

    const granteeListRes = await (await fetch(`${baseUrl}/api/tickets?userId=${grantee.id}`)).json();
    assert.ok(granteeListRes.received.length >= 1);

    // 3. GET /api/tickets/escrow-check?currency=NGN
    const escrowRes = await (await fetch(`${baseUrl}/api/tickets/escrow-check?currency=NGN`)).json();
    assert.equal(escrowRes.valid, true);

    // 4. POST /api/tickets/redeem
    const redeemRes = await fetch(`${baseUrl}/api/tickets/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ticketId,
        granteeUserId: grantee.id,
        amountMinor: '4000000',
        payoutMethod: 'INTERNAL_LEDGER',
        idempotencyKey: `api_redeem_${Date.now()}`
      })
    });
    assert.equal(redeemRes.status, 200);
    const redeemData = await redeemRes.json();
    assert.equal(redeemData.ticket.status, 'REDEEMED');
  });

  test('Agent Tool & Saga: draft_ticket_plan produces signed Action Plan executed by saga', async () => {
    // 1. AI agent tool drafts ticket plan
    const draft = await agentToolExecutor.executeTool('draft_ticket_plan', {
      userId: grantor.id,
      granteeIdentifier: '@amaka_student',
      currency: 'NGN',
      amountMinor: '6000000', // ₦60,000
      purpose: 'School semester tuition'
    });

    assert.ok(draft.planId);
    assert.ok(draft.signature);
    assert.equal(draft.actionPlan.intent, 'CREATE_SPENDING_TICKET');
    assert.equal(draft.actionPlan.steps.length, 2);

    // 2. User confirms plan with device passkey signature
    const sig = signPlanWithDeviceKey(draft.actionPlan.planHash, grantorKeys.privateKey);
    const confirmRes = await fetch(`${baseUrl}/api/action-plans/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: grantor.id,
        planId: draft.planId,
        pin: '1234',
        clientAuth: {
          planId: draft.planId,
          planHash: draft.actionPlan.planHash,
          deviceKeyId: grantorKeyId,
          clientSignature: sig
        },
        idempotencyKey: `saga_ticket_${Date.now()}`
      })
    });

    assert.equal(confirmRes.status, 200);
    const confirmData = await confirmRes.json();
    assert.equal(confirmData.success, true);
    assert.equal(confirmData.saga?.status, 'COMPLETED');

    // 3. Verify ticket was issued and escrow is balanced
    const invariant = await ticketsService.verifyTicketEscrowInvariant('NGN');
    assert.equal(invariant.valid, true);
    assert.equal(invariant.activeTicketsSum, 6_000_000n);
  });
});
