// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { acceptsBtcTick, createBtcTickListener } = require('../src/btc-tick-filter');

const accepts = (exchange, pair, defaultPair) => acceptsBtcTick(exchange, pair, () => defaultPair);

describe('acceptsBtcTick', () => {
  for (const [name, exchange, pair, defaultPair, expected] of /** @type {Array<[string, string, any, any, boolean]>} */ ([
    ['rejects CRO from a CRO default', 'cryptocom', 'CRO_USD', 'CRO_USD', false],
    ['rejects a non-default BTC pair', 'cryptocom', 'BTC_USD', 'CRO_USD', false],
    ['accepts the BTC default', 'coinbase', 'BTC-USDC', 'BTC-USDC', true],
    ['accepts an unlabeled tick when the default is BTC', 'coinbase', undefined, 'BTC-USDC', true],
    ['rejects an unlabeled tick when the default is not BTC', 'cryptocom', undefined, 'CRO_USD', false],
    ['accepts Gemini BTCUSD', 'gemini', 'BTCUSD', 'BTCUSD', true],
    ['rejects Gemini ETHUSD', 'gemini', 'ETHUSD', 'ETHUSD', false],
    ['rejects wrapped BTC', 'coinbase', 'CBBTC-USD', 'CBBTC-USD', false],
    ['keeps accepting when nothing is configured or labeled', 'coinbase', undefined, null, true],
  ])) {
    it(name, () => assert.equal(accepts(exchange, pair, defaultPair), expected));
  }

  it('asks for the default pair of the tick\'s own exchange', () => {
    const asked = [];
    acceptsBtcTick('gemini', 'BTCUSD', (exchange) => { asked.push(exchange); return 'BTCUSD'; });
    assert.deepEqual(asked, ['gemini']);
  });
});

describe('gateway tick listener', () => {
  const status = (pair, lastPrice) => ({ channel: 'regime:status', payload: { pair, status: { market: { lastPrice, volume24h: 1 } } } });

  it('feeds the cache and predictor only Coinbase BTC ticks', () => {
    const ticks = [];
    const predictions = [];
    const defaults = { cryptocom: 'BTC_USD', gemini: 'BTCUSD', coinbase: 'BTC-USDC' };
    const onStatus = createBtcTickListener({
      onCoinbaseTick: (price) => predictions.push(price),
      getDefaultPair: (e) => defaults[e], candleCache: { processTick: (name, price) => ticks.push([name, price]) },
    });
    onStatus('cryptocom', status('BTC_USD', 61001));
    onStatus('gemini', status('BTCUSD', 61002));
    onStatus('coinbase', status('BTC-USDC', 61000));
    assert.deepEqual(ticks, [['coinbase', 61000]]);
    assert.deepEqual(predictions, [61000]);
  });

  it('keeps a non-BTC Coinbase default out of the BTC predictor', () => {
    const run = (defaultPair) => {
      const prices = [];
      createBtcTickListener({
        candleCache: { processTick() {} },
        getDefaultPair: () => defaultPair, onCoinbaseTick: (price) => prices.push(price),
      })('coinbase', status(defaultPair, 3000));
      return prices;
    };
    assert.deepEqual(run('ETH-USDC'), []);
    assert.deepEqual(run('BTC-USDC'), [3000]);
  });
  it('delivers the same Coinbase tick despite a cache failure and reports the first error', () => {
    const observed = [];
    const onStatus = createBtcTickListener({
      getDefaultPair: () => 'BTC-USDC',
      candleCache: { processTick: (name, price, timestamp) => { observed.push([price, timestamp]); throw Error('cache'); } },
      onCoinbaseTick: (price, timestamp) => { observed.push([price, timestamp]); throw Error('predictor'); },
    });
    assert.throws(() => onStatus('coinbase', status('BTC-USDC', 61000)), /cache/);
    assert.equal(observed.length, 2);
    assert.deepEqual(observed[0], observed[1]);
  });

});
