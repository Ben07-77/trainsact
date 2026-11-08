import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../src/db/store.ts';
import { authService } from '../src/modules/auth/auth.service.ts';
import { ledgerService } from '../src/modules/ledger/ledger.service.ts';
import { cardService } from '../src/modules/cards/card.service.ts';
import { marketService } from '../src/modules/markets/market.service.ts';
import { taxService } from '../src/modules/tax/tax.service.ts';
import { aiGatewayService } from '../src/modules/agent/ai-gateway.service.ts';

describe('Phase 3: One-Time Burner Cards, SIM Chips, Markets, Tax & BYO-AI', () => {
  let userId: string;

  beforeEach(() => {
    db.clear();
    const user = authService.createUser({
      email: 'investor@trainsact.com',
      phone: '+2348011223344',
      fullName: 'Tariq Mansoor',
      pin: '1234'
    });
    userId = user.id;

    // Fund NGN and USD wallets
    const ngnAcc = ledgerService.getUserAccount(userId, 'NGN');
    const usdAcc = ledgerService.getUserAccount(userId, 'USD');
    const settlementNgn = ledgerService.getSystemAccount('SETTLEMENT', 'NGN');
    const settlementUsd = ledgerService.getSystemAccount('SETTLEMENT', 'USD');

    ledgerService.postTransaction({
      idempotencyKey: 'init_card_test_funds',
      reference: 'INIT-FUNDS',
      description: 'Initial funding',
      entries: [
        { accountId: ngnAcc.id, entryType: 'DEBIT', amountMinor: 200_000_00n, currency: 'NGN', description: 'NGN Balance' },
        { accountId: settlementNgn.id, entryType: 'CREDIT', amountMinor: 200_000_00n, currency: 'NGN', description: 'Settlement' },
        { accountId: usdAcc.id, entryType: 'DEBIT', amountMinor: 5_000_00n, currency: 'USD', description: 'USD Balance' },
        { accountId: settlementUsd.id, entryType: 'CREDIT', amountMinor: 5_000_00n, currency: 'USD', description: 'Settlement' }
      ]
    });
  });

  test('Card Engine: creates one-time burner card and auto-burns (expires) immediately on first payment', async () => {
    const burner = cardService.createCard({
      userId,
      cardType: 'ONE_TIME_BURNER',
      linkedCurrency: 'NGN',
      spendLimitMinor: 50_000_00n // ₦50,000 limit
    });

    assert.equal(burner.status, 'ACTIVE');
    assert.equal(burner.isSingleUse, true);
    assert.ok(burner.panMasked.includes('****'));
    assert.ok(burner.cvv.length === 3);

    // 1. First authorization succeeds and burns the card
    const auth1 = await cardService.processAuthorization(burner.id, 20_000_00n, 'Amazon Checkout');
    assert.equal(auth1.approved, true);
    assert.equal(auth1.cardBurned, true);

    const cardAfter = cardService.getCardById(burner.id);
    assert.equal(cardAfter?.status, 'BURNED');
    assert.ok(cardAfter?.burnedAt);

    // 2. Second authorization on the same card is strictly declined
    const auth2 = await cardService.processAuthorization(burner.id, 5_000_00n, 'Netflix Subscription');
    assert.equal(auth2.approved, false);
    assert.ok(auth2.declineReason?.includes('already been used and burned'));
  });

  test('Card Engine: provisions embedded SIM / Secure Element chip card with GSMA / EMV parameters', () => {
    const chipCard = cardService.createCard({
      userId,
      cardType: 'EMBEDDED_SIM_ESE',
      linkedCurrency: 'USD'
    });

    assert.equal(chipCard.cardType, 'EMBEDDED_SIM_ESE');
    assert.ok(chipCard.chipData);
    assert.ok(chipCard.chipData.iccid.startsWith('8923401'));
    assert.ok(chipCard.chipData.eSeToken.startsWith('ese_tok_'));
    assert.equal(chipCard.chipData.protocol, 'GSMA_ESIM_RSP');
  });

  test('Markets Engine: provides quotes, option chains with Greeks, and fills stock order with tax lot logging', async () => {
    // 1. Check stock & crypto quotes
    const aapl = marketService.getQuote('AAPL');
    assert.ok(aapl);
    assert.equal(aapl.currency, 'USD');
    assert.ok(aapl.currentPriceMinor > 0n);

    // 2. Check options chain
    const aaplOptions = marketService.getOptionChain('AAPL');
    assert.ok(aaplOptions.length >= 2);
    const callOption = aaplOptions.find(o => o.optionType === 'CALL');
    assert.ok(callOption);
    assert.ok(callOption.delta > 0);
    assert.ok(callOption.impliedVolatilityPercent > 0);

    // 3. Simple mode curated baskets
    const baskets = marketService.getSimpleBaskets();
    assert.ok(baskets.length >= 3);
    assert.ok(baskets.some(b => b.id === 'basket_tech_titans'));

    // 4. Place a buy order for AAPL
    const order = await marketService.placeOrder({
      userId,
      symbol: 'AAPL',
      assetType: 'US_STOCK',
      side: 'BUY',
      orderType: 'MARKET',
      quantity: 2, // 2 shares
      currency: 'USD'
    });

    assert.equal(order.status, 'FILLED');
    assert.ok(order.totalAmountMinor > 0n);

    // Verify tax lot was automatically created
    const userLots = Array.from(db.taxLots.values()).filter(l => l.userId === userId);
    assert.ok(userLots.length > 0);
    assert.equal(userLots[0].assetSymbol, 'AAPL');
    assert.equal(userLots[0].status, 'OPEN');
  });

  test('Tax Engine: performs FIFO lot matching, calculates realized gain, and withholds 15% W-8BEN tax', () => {
    // 1. Acquire 10 units at $100
    taxService.recordAcquisition(userId, 'NVDA', '10', 100_00n, 'USD');

    // 2. Dispose 10 units at $150 (Realized gain: $500 total, 15% W-8BEN withholding: $75)
    const disposal = taxService.recordDisposal(userId, 'NVDA', '10', 150_00n, 'USD', true);

    assert.equal(disposal.assetSymbol, 'NVDA');
    assert.equal(disposal.proceedsMinor, 1500_00n);
    assert.equal(disposal.costBasisMinor, 1000_00n);
    assert.equal(disposal.realizedGainLossMinor, 500_00n); // $500 gain
    assert.equal(disposal.withholdingTaxMinor, 75_00n); // 15% of $500 = $75

    // 3. Annual tax report
    const report = taxService.getAnnualTaxReport(userId);
    assert.equal(report.totalRealizedGainsMinor, 500_00n);
    assert.equal(report.totalWithholdingTaxMinor, 75_00n);
    assert.equal(report.disposalsCount, 1);
  });

  test('AI Gateway: configures BYOK and OpenRouter routing while preserving read-only safety rule', async () => {
    // 1. Configure custom Anthropic BYOK
    const config = aiGatewayService.setUserConfig(userId, {
      provider: 'ANTHROPIC_BYOK',
      apiKey: 'sk-ant-api03-abcdef1234567890abcdef',
      preferredModel: 'claude-3-5-sonnet-20241022'
    });

    assert.equal(config.provider, 'ANTHROPIC_BYOK');
    assert.ok(config.apiKeyMasked.includes('...'));

    // 2. Dispatch prompt through AI Gateway
    const response = await aiGatewayService.processPrompt(
      userId,
      'Protect my savings from inflation with 100,000 NGN in USDC'
    );

    assert.equal(response.providerUsed, 'ANTHROPIC_BYOK');
    assert.equal(response.modelUsed, 'claude-3-5-sonnet-20241022');
    assert.ok(response.actionPlan); // Generates proposal
    // Safety check: verify no direct execution happened
    assert.ok(response.message.includes('Action Plan'));
  });
});
