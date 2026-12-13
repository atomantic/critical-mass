// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { toGeminiSymbol, splitGeminiSymbol } = require('../../../src/adapters/gemini/symbol');
const { toCryptocomSymbol } = require('../../../src/adapters/cryptocom/symbol');

describe('exchange symbol helpers', () => {
  it('maps standard product IDs to Gemini symbols, aliasing usdc to usd', () => {
    assert.equal(toGeminiSymbol('BTC-USDC'), 'btcusd');
    assert.equal(toGeminiSymbol('ETH-USD'), 'ethusd');
  });

  it('splits Gemini symbols and delimited product IDs into base and quote currencies', () => {
    assert.deepEqual(splitGeminiSymbol('btcusd'), { base: 'BTC', quote: 'USD' });
    assert.deepEqual(splitGeminiSymbol('ETHUSD'), { base: 'ETH', quote: 'USD' });
    assert.deepEqual(splitGeminiSymbol('BTC-USDC'), { base: 'BTC', quote: 'USDC' });
    assert.deepEqual(splitGeminiSymbol('btcusdc'), { base: 'BTC', quote: 'USDC' });
    assert.deepEqual(splitGeminiSymbol('btcgusd'), { base: 'BTC', quote: 'GUSD' });
    assert.deepEqual(splitGeminiSymbol('ethgusd'), { base: 'ETH', quote: 'GUSD' });
    assert.deepEqual(splitGeminiSymbol('paxgusd'), { base: 'PAXG', quote: 'USD' });
    assert.deepEqual(splitGeminiSymbol('omgusd'), { base: 'OMG', quote: 'USD' });
    assert.deepEqual(splitGeminiSymbol('usdgusd'), { base: 'USDG', quote: 'USD' });
    assert.deepEqual(splitGeminiSymbol('gusdusd'), { base: 'GUSD', quote: 'USD' });
    assert.deepEqual(splitGeminiSymbol('BTC-GUSD'), { base: 'BTC', quote: 'GUSD' });
    assert.deepEqual(splitGeminiSymbol('ethbtc'), { base: 'ETH', quote: 'BTC' });
    assert.deepEqual(splitGeminiSymbol('btceur'), { base: 'BTC', quote: 'EUR' });
    assert.deepEqual(splitGeminiSymbol(''), { base: '', quote: 'USD' });
  });

  it('maps standard product IDs to Crypto.com instrument names', () => {
    assert.equal(toCryptocomSymbol('CRO-USD'), 'CRO_USD');
    assert.equal(toCryptocomSymbol('btc-usdt'), 'BTC_USDT');
  });
});
