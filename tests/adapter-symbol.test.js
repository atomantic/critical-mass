// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { toGeminiSymbol } = require('../src/adapters/gemini/symbol');
const { toCryptocomSymbol } = require('../src/adapters/cryptocom/symbol');

describe('exchange symbol helpers', () => {
  it('maps standard product IDs to Gemini symbols, aliasing usdc to usd', () => {
    assert.equal(toGeminiSymbol('BTC-USDC'), 'btcusd');
    assert.equal(toGeminiSymbol('ETH-USD'), 'ethusd');
  });

  it('maps standard product IDs to Crypto.com instrument names', () => {
    assert.equal(toCryptocomSymbol('CRO-USD'), 'CRO_USD');
    assert.equal(toCryptocomSymbol('btc-usdt'), 'BTC_USDT');
  });
});
