// @ts-check
// The fee rate a live fund prices take-profits with comes from the exchange
// account's fee tier: the adapters' getFeeRates parsing, the engine-side
// holder's precedence and refresh pacing, and the take-profit fee floor that
// follows it.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { toAccountFeeRates } = require('../src/adapters/normalize');
const { createAccountFeeRate, REFRESH_INTERVAL_MS, RETRY_INTERVAL_MS } = require('../src/regime/account-fee-rate');

/** @param {{config?: {feeRate?: number, tpFeeBasis?: string}, getFeeRates?: (productId: string) => Promise<import('../src/types').AccountFeeRates>}} [options] */
const make = ({ config = {}, getFeeRates } = {}) => {
  const clock = { now: 1_000_000 };
  /** @type {{info: string[], warn: string[]}} */
  const logs = { info: [], warn: [] };
  const holder = createAccountFeeRate({
    exchange: 'coinbase', productId: 'BTC-USDC', config,
    logger: { info: (m) => logs.info.push(m), warn: (m) => logs.warn.push(m) },
    getAdapter: () => ({ getFeeRates }),
    now: () => clock.now,
  });
  return { holder, clock, logs };
};

describe('toAccountFeeRates', () => {
  it('reads Coinbase fraction strings', () => {
    assert.deepEqual(
      toAccountFeeRates({ maker: '0.001', taker: '0.0015', tier: 'Advanced 3' }),
      { makerRate: 0.001, takerRate: 0.0015, tier: 'Advanced 3' }
    );
  });

  it('reads basis points and treats a maker rebate as zero', () => {
    const rates = toAccountFeeRates({ maker: '-0.0200000000', taker: '32.0000000000', tier: '2', divisor: 10000 });
    assert.equal(rates.makerRate, 0);
    assert.ok(Math.abs(rates.takerRate - 0.0032) < 1e-12);
    assert.equal(rates.tier, '2');
  });

  it('reads Gemini integer basis points with no tier name', () => {
    assert.deepEqual(toAccountFeeRates({ maker: 20, taker: 40, divisor: 10000 }), { makerRate: 0.002, takerRate: 0.004, tier: null });
  });

  for (const [label, maker] of [['missing', undefined], ['empty', ''], ['not a number', 'abc'], ['above 5%', '0.2']]) {
    it(`rejects a ${label} rate`, () => {
      assert.throws(() => toAccountFeeRates({ maker, taker: '0.001' }), /Invalid account fee rate/);
    });
  }
});

describe('createAccountFeeRate', () => {
  it('uses the 10 bps default until the exchange answers, then the maker rate', async () => {
    const { holder, logs } = make({ getFeeRates: async () => ({ makerRate: 0.005, takerRate: 0.009, tier: 'Intro' }) });
    assert.equal(holder.get(), 0.001);
    await holder.refresh();
    assert.equal(holder.get(), 0.005);
    assert.equal(holder.getTaker(), 0.009);
    assert.match(logs.info[0], /Intro: maker 0\.5000%, taker 0\.9000%/);
  });

  it('uses the taker rate when tpFeeBasis is taker, following a live config change', async () => {
    /** @type {{tpFeeBasis?: string}} */
    const config = { tpFeeBasis: 'taker' };
    const { holder } = make({ config, getFeeRates: async () => ({ makerRate: 0, takerRate: 0.0032, tier: '2' }) });
    await holder.refresh();
    assert.equal(holder.get(), 0.0032);
    config.tpFeeBasis = 'maker';
    assert.equal(holder.get(), 0);
  });

  it('keeps an explicit config.feeRate, including zero', async () => {
    const { holder } = make({ config: { feeRate: 0 }, getFeeRates: async () => ({ makerRate: 0.005, takerRate: 0.009, tier: null }) });
    await holder.refresh();
    assert.equal(holder.get(), 0);
  });

  it('refreshes hourly and logs only a changed tier', async () => {
    let calls = 0;
    let maker = 0.001;
    const { holder, clock, logs } = make({ getFeeRates: async () => { calls += 1; return { makerRate: maker, takerRate: 0.0015, tier: null }; } });
    await holder.refresh();
    await holder.refresh();
    assert.equal(calls, 1);
    clock.now += REFRESH_INTERVAL_MS;
    await holder.refresh();
    assert.equal(calls, 2);
    assert.equal(logs.info.length, 1);
    maker = 0.0006;
    clock.now += REFRESH_INTERVAL_MS;
    await holder.refresh();
    assert.equal(holder.get(), 0.0006);
    assert.equal(logs.info.length, 2);
  });

  it('keeps the last rate when a refresh fails and retries sooner', async () => {
    let fail = false;
    let calls = 0;
    const { holder, clock, logs } = make({
      getFeeRates: async () => { calls += 1; if (fail) throw new Error('boom'); return { makerRate: 0.0035, takerRate: 0.0075, tier: null }; },
    });
    await holder.refresh();
    fail = true;
    clock.now += REFRESH_INTERVAL_MS;
    await holder.refresh();
    assert.equal(holder.get(), 0.0035);
    assert.match(logs.warn[0], /boom.*0\.3500% per side/);
    await holder.refresh();
    assert.equal(calls, 2);
    clock.now += RETRY_INTERVAL_MS;
    await holder.refresh();
    assert.equal(calls, 3);
    assert.equal(logs.warn.length, 1, 'one warning per outage');
  });

  it("asks for the fees of the fund's own pair", async () => {
    /** @type {string[]} */
    const asked = [];
    const { holder } = make({ getFeeRates: async (productId) => { asked.push(productId); return { makerRate: 0.002, takerRate: 0.004, tier: null }; } });
    await holder.refresh();
    assert.deepEqual(asked, ['BTC-USDC']);
  });

  it('is a no-op for an adapter without getFeeRates', async () => {
    const { holder, logs } = make({});
    await holder.refresh();
    assert.equal(holder.get(), 0.001);
    assert.deepEqual(logs.warn, []);
  });
});
