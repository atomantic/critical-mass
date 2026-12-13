// @ts-check
// Real adapter -> manual importer -> disk-backed ledger, with synthetic HTTP
// responses and disposable storage only. Historical ledger rows are not repaired.
const { fetchFixture, parseFixtureJson } = require('./helpers/fetch-fixture');
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { useVirtualClock } = require('./virtual-clock');
const { createCryptocomAdapter } = require('../src/adapters/cryptocom/api');
const fundPaths = require('../src/config/fund-paths');
const ledgerModule = require.resolve('../src/ledger/fill-ledger');
const originalGetExchangeDataDir = fundPaths.getExchangeDataDir;
const PAIR = 'BTC-USDT';

let tempDir;
let originalFetch;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cryptocom-fill-fees-'));
  originalFetch = global.fetch;
  fundPaths.getExchangeDataDir = (exchange) => {
    const dir = path.join(tempDir, exchange);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };
  delete require.cache[ledgerModule];
});
afterEach(() => {
  global.fetch = originalFetch;
  fundPaths.getExchangeDataDir = originalGetExchangeDataDir;
  delete require.cache[ledgerModule];
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const setupBuy = (fields, quotePrice = () => undefined, injectBody = null) => {
  const now = Date.now();
  const raw = {
    trade_id: 'trade-1', order_id: 'buy-1', instrument_name: 'BTC_USDT',
    side: 'BUY', traded_price: '100', traded_quantity: '1',
    create_time: now - 1000, fee_instrument_name: 'USDT', ...fields,
  };
  global.fetch = fetchFixture(async (url, options) => {
    let result;
    if (options.method === 'GET') {
      const ticker = new URL(url);
      assert.match(ticker.pathname, /\/public\/get-tickers$/);
      assert.equal(ticker.searchParams.get('instrument_name'), 'CRO_USDT');
      const price = quotePrice();
      result = { data: price === undefined ? [] : [{ i: 'CRO_USDT', a: price }] };
    } else {
      const request = parseFixtureJson(options.body);
      if (request.method === 'private/get-order-detail') {
        result = { order_info: {
          order_id: 'buy-1', instrument_name: 'BTC_USDT', side: 'BUY',
          create_time: now - 2000, update_time: now - 1000, cumulative_quantity: '1',
        } };
      } else {
        assert.equal(request.method, 'private/get-trades');
        result = { data: [raw] };
      }
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ code: 0, result }) };
  });
  const keysPath = path.join(tempDir, 'keys.json');
  fs.writeFileSync(keysPath, JSON.stringify({ apiKey: 'fixture', apiSecret: 'fixture' }));
  const adapter = createCryptocomAdapter(keysPath);
  const { createFillLedger } = require('../src/ledger/fill-ledger');
  const { createManualTradeStore } = require('../src/ledger/manual-trade-store');
  const { createManualTradeImporter } = require('../src/ledger/manual-trade-import');
  const ledger = createFillLedger('cryptocom', PAIR, PAIR);
  ledger.load();
  const store = createManualTradeStore('cryptocom', PAIR);
  store.load();
  const logger = { info() {}, warn() {}, error() {} };
  const importer = createManualTradeImporter({
    exchange: 'cryptocom', pair: PAIR, adapter, fillLedger: ledger, store, injectBody,
    fundConfig: { productId: PAIR }, logger,
  });
  return { now, adapter, createFillLedger, ledger, store, importer, logger };
};

describe('Crypto.com quote fee ingestion (#1800)', () => {
  for (const { name, fields, expected } of [
    { name: 'signed charge', fields: { fees: '-0.25', fee: '9' }, expected: 0.25 },
    { name: 'signed rebate', fields: { fees: '0.15' }, expected: -0.15 },
    { name: 'explicit string zero', fields: { fees: '0', fee: '9' }, expected: 0 },
    { name: 'explicit numeric zero', fields: { fees: 0, fee: '9' }, expected: 0 },
    { name: 'legacy charge', fields: { fee: '0.3' }, expected: 0.3 },
    { name: 'legacy rebate', fields: { fee: '-0.1' }, expected: -0.1 },
  ]) {
    it(`preserves ${name} across both readers, import, reload and replay`, async (t) => {
      const clock = useVirtualClock(t); // request pacing runs on virtual time
      const { now, adapter, createFillLedger, store, importer } = setupBuy(fields);
      const fills = await clock.run(adapter.getOrderFills('buy-1'));
      const reconciled = await clock.run(adapter.getReconciliationFills(PAIR, now - 3000));
      assert.equal(fills.length, 1);
      assert.equal(reconciled.length, 1);
      // +0 and -0 are equivalent economic fees.
      assert.equal(fills[0].netFee + 0, expected);
      assert.equal(fills[0].commission + 0, expected);
      assert.equal(reconciled[0].fee + 0, expected);
      assert.equal(reconciled[0].feeCurrency, 'USDT');

      assert.equal((await clock.run(importer.importBuy({ buyOrderId: 'buy-1', createBody: false }))).success, true);
      assert.equal((await clock.run(importer.importBuy({ buyOrderId: 'buy-1', createBody: false }))).success, true);
      const reloaded = createFillLedger('cryptocom', PAIR, PAIR);
      reloaded.load();
      const rows = reloaded.getAllFills();
      assert.equal(rows.length, 1, 'replay does not duplicate execution quantity or fees');
      assert.equal(rows[0].size, 1);
      assert.equal(rows[0].quoteAmount, 100);
      assert.equal(rows[0].netFee, expected);
      assert.equal(store.getAll().length, 1, 'replay keeps one manual trade');
    });
  }
});

describe('Crypto.com non-quote fees (#2793)', () => {
  it('values a third-currency (CRO) fee in quote units before reporting fees or booking cost basis', async (t) => {
    const clock = useVirtualClock(t);
    const { now, adapter, ledger, importer } = setupBuy(
      { fee_instrument_name: 'CRO', fees: '-2' },
      () => '0.125',
      async (body) => {
        assert.equal(body.costBasis, 100.25);
        return { success: true };
      },
    );
    const [fill] = await clock.run(adapter.getOrderFills('buy-1'));
    assert.equal(fill.commission, 0.25);
    assert.equal(fill.netFee, 0.25);
    assert.equal(fill.commissionAsset, 'USDT');
    const [reconciled] = await clock.run(adapter.getReconciliationFills(PAIR, now - 3000));
    assert.equal(reconciled.fee, 0.25);
    assert.equal(reconciled.feeCurrency, 'USDT');
    assert.equal((await clock.run(importer.importBuy({ buyOrderId: 'buy-1', createBody: true }))).success, true);
    const [row] = ledger.getAllFills();
    assert.equal(row.netFee, 0.25);
    assert.equal(row.feeAsset, 'USDT');
  });

  it('keeps a base-asset (BTC) fee in base units through import, ledger net and reserves (#2989)', async (t) => {
    const clock = useVirtualClock(t);
    const { now, adapter, createFillLedger, ledger, importer } = setupBuy(
      { fee_instrument_name: 'BTC', fees: '-0.0025' },
      () => assert.fail('a base-asset fee needs no conversion price'),
      async (body) => {
        assert.equal(body.costBasis, 100, 'no phantom quote fee in cost basis');
        return { success: true };
      },
    );
    const [fill] = await clock.run(adapter.getOrderFills('buy-1'));
    assert.equal(fill.size, 1);
    assert.equal(fill.commission, -0.0025);
    assert.equal(fill.netFee, -0.0025);
    assert.equal(fill.commissionAsset, 'BTC');
    const [reconciled] = await clock.run(adapter.getReconciliationFills(PAIR, now - 3000));
    assert.equal(reconciled.fee, -0.0025);
    assert.equal(reconciled.feeCurrency, 'BTC');
    assert.equal((await clock.run(importer.importBuy({ buyOrderId: 'buy-1', createBody: true }))).success, true);

    const reloaded = createFillLedger('cryptocom', PAIR, PAIR);
    reloaded.load();
    for (const l of [ledger, reloaded]) {
      const [row] = l.getAllFills();
      assert.equal(row.feeAsset, 'BTC');
      assert.equal(row.netFee, -0.0025);
      const derived = l.getDerivedRealizedPnL();
      assert.equal(derived.ledgerNetAsset, 0.9975, 'ledger net matches the wallet after the fee');
      assert.equal(derived.realizedAssetPnL, -0.0025, 'the fee comes out of reserves');
    }
  });

  it('leaves the fill unbooked while the CRO price is unavailable and allows a retry', async (t) => {
    const clock = useVirtualClock(t);
    let price;
    const { now, adapter, ledger, store, importer, logger } = setupBuy(
      { fee_instrument_name: 'CRO', fees: '-2' }, () => price,
    );
    const { createFillHandler } = require('../src/regime/regime-fill-handler');
    const { handleOrderFill } = createFillHandler({
      ctx: {
        productId: 'BTC_USDT', baseCurrency: 'BTC', fundLabel: 'Cryptocom BTC_USDT',
        positionState: require('../src/regime/regime-state-store').createInitialRegimePositionState(),
        completedMergeTpOrders: require('../src/storage/ttl-store').createTtlStore(1000),
        getOrderExecutor: () => assert.fail('unexpected executor access'),
        saveLiveState: () => assert.fail('unexpected state save'),
        exchange: 'cryptocom', logger, fillLedger: ledger, getAdapter: () => adapter,
        engineLocks: { withFillGate: async run => run() },
      },
      fencedWrite: async (_label, run) => run(),
      FillValidationError: require('../src/ledger/fill-ledger').FillValidationError,
      isBodyTpSellOrder: () => false,
      handleBuyOrderFill: async () => assert.fail('unexpected buy booking'),
      handleSellOrderFill: async () => assert.fail('unexpected sell booking'),
      completeMergeSnapshot: () => assert.fail('unexpected merge'),
    });
    const priceUnavailable = { incompleteFills: true, feePriceUnavailable: true };
    await assert.rejects(clock.run(adapter.getOrderFills('buy-1')), priceUnavailable);
    await assert.rejects(clock.run(adapter.getReconciliationFills(PAIR, now - 3000)), priceUnavailable);
    const status = {
      orderId: 'buy-1', side: 'buy', status: 'FILLED', filledSize: 1,
      averageFilledPrice: 100, placedAt: now - 2000, totalFees: 2,
    };
    await assert.rejects(clock.run(handleOrderFill(status)), priceUnavailable);
    assert.equal((await clock.run(importer.importBuy({ buyOrderId: 'buy-1' }))).success, false);
    const missingTrades = t.mock.method(adapter, 'getOrderFills', async () => []);
    await assert.rejects(clock.run(handleOrderFill(status)), /Trade fees unconfirmed/);
    missingTrades.mock.restore();
    assert.equal(ledger.getAllFills().length, 0);
    assert.equal(store.getAll().length, 0);

    price = '0.125';
    assert.equal((await clock.run(importer.importBuy({ buyOrderId: 'buy-1', createBody: false }))).success, true);
    assert.equal(ledger.getAllFills()[0].netFee, 0.25);
  });
});
