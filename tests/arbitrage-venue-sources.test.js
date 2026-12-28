const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  createCoinbaseSource,
  createGeminiSource,
  createCryptocomSource,
  createKrakenSource,
  fetchReferenceFx,
} = require('../src/arbitrage/venue-sources');

// Every source takes an injected fetchJson, so these tests never reach the network.
// Each fixture records the URLs it was asked for.
const fixture = (responder) => {
  const calls = [];
  const fetchJson = async (url) => {
    calls.push(url);
    return responder(url);
  };
  return { fetchJson, calls };
};

describe('coinbase venue source', () => {
  it('lists only online, enabled products and normalizes currency codes', async () => {
    const { fetchJson } = fixture(() => [
      { id: 'BTC-USD', status: 'online', base_currency: 'XBT', quote_currency: 'USD' },
      { id: 'ETH-USD', status: 'online', base_currency: 'ETH', quote_currency: 'USD', trading_disabled: true },
      { id: 'SOL-USD', status: 'online', base_currency: 'SOL', quote_currency: 'USD', cancel_only: true },
      { id: 'DOGE-USD', status: 'online', base_currency: 'DOGE', quote_currency: 'USD', auction_mode: true },
      { id: 'OLD-USD', status: 'delisted', base_currency: 'OLD', quote_currency: 'USD' },
      null,
    ]);
    const markets = await createCoinbaseSource({ fetchJson }).listMarkets();
    assert.deepEqual(markets, [{ symbol: 'BTC-USD', base: 'BTC', quote: 'USD' }]);
  });

  it('throws when the products response is not an array', async () => {
    const { fetchJson } = fixture(() => ({ message: 'rate limited' }));
    await assert.rejects(createCoinbaseSource({ fetchJson }).listMarkets(), /Coinbase products: unexpected response/);
  });

  it('fetches the level-2 book for an encoded product and caps each side at depth', async () => {
    const { fetchJson, calls } = fixture(() => ({
      bids: [['99', '1'], ['101', '2'], ['100', '3']],
      asks: [['103', '1'], ['102', '2'], ['104', '3']],
    }));
    // A slash must be percent-encoded in the path segment.
    const book = await createCoinbaseSource({ fetchJson }).fetchBook('BTC/USD', 2);
    assert.equal(calls[0], 'https://api.exchange.coinbase.com/products/BTC%2FUSD/book?level=2');
    assert.deepEqual(book, { bids: [[101, 2], [100, 3]], asks: [[102, 2], [103, 1]] });
  });
});

describe('gemini venue source', () => {
  it('splits concatenated symbols using the known currencies and skips the rest', async () => {
    const { fetchJson } = fixture(() => ['btcgusd', 'ethusd', 'ethbtc', 'nonsense', 42]);
    const source = createGeminiSource({ fetchJson, knownCurrencies: ['GUSD', 'ETH'] });
    const markets = await source.listMarkets();
    // 'ethusd' is not split: USD is not in knownCurrencies.
    assert.deepEqual(markets, [
      { symbol: 'btcgusd', base: 'BTC', quote: 'GUSD' },
      { symbol: 'ethbtc', base: 'ETH', quote: 'BTC' },
    ]);
  });

  it('throws when the symbols response is not an array', async () => {
    const { fetchJson } = fixture(() => ({}));
    await assert.rejects(createGeminiSource({ fetchJson }).listMarkets(), /Gemini symbols: unexpected response/);
  });

  it('maps {price, amount} levels and requests the depth limit', async () => {
    const { fetchJson, calls } = fixture(() => ({
      bids: [{ price: '99.5', amount: '2' }, { price: 'bad', amount: '1' }],
      asks: [{ price: '100.5', amount: '3' }],
    }));
    const book = await createGeminiSource({ fetchJson }).fetchBook('btcgusd', 5);
    assert.equal(calls[0], 'https://api.gemini.com/v1/book/btcgusd?limit_bids=5&limit_asks=5');
    assert.deepEqual(book, { bids: [[99.5, 2]], asks: [[100.5, 3]] });
  });
});

describe('crypto.com venue source', () => {
  it('keeps only tradable CCY_PAIR instruments', async () => {
    const { fetchJson } = fixture(() => ({
      result: {
        data: [
          { symbol: 'CRO_USDT', inst_type: 'CCY_PAIR', base_ccy: 'CRO', quote_ccy: 'USDT' },
          { symbol: 'BTCUSD-PERP', inst_type: 'PERPETUAL_SWAP', base_ccy: 'BTC', quote_ccy: 'USD' },
          { symbol: 'ETH_USD', inst_type: 'CCY_PAIR', base_ccy: 'ETH', quote_ccy: 'USD', tradable: false },
        ],
      },
    }));
    const markets = await createCryptocomSource({ fetchJson }).listMarkets();
    assert.deepEqual(markets, [{ symbol: 'CRO_USDT', base: 'CRO', quote: 'USDT' }]);
  });

  it('throws when the instruments payload is malformed', async () => {
    const { fetchJson } = fixture(() => ({ result: {} }));
    await assert.rejects(createCryptocomSource({ fetchJson }).listMarkets(), /Crypto\.com instruments: unexpected response/);
  });

  it('caps the requested book depth at the public 50-level limit', async () => {
    const { fetchJson, calls } = fixture(() => ({ result: { data: [{ bids: [['1', '1']], asks: [['2', '1']] }] } }));
    const book = await createCryptocomSource({ fetchJson }).fetchBook('CRO_USDT', 500);
    assert.match(calls[0], /instrument_name=CRO_USDT&depth=50$/);
    assert.deepEqual(book, { bids: [[1, 1]], asks: [[2, 1]] });
  });
});

describe('kraken venue source', () => {
  it('skips darkpool (.d) pairs, offline pairs and pairs without a wsname, and normalizes assets', async () => {
    const { fetchJson } = fixture(() => ({
      error: [],
      result: {
        XXBTZUSD: { status: 'online', wsname: 'XBT/USD' },
        'XBTUSD.d': { status: 'online', wsname: 'XBT/USD' },
        XETHZCAD: { status: 'cancel_only', wsname: 'ETH/CAD' },
        XLTCZEUR: { wsname: 'LTC/EUR' },
        NOWSNAME: { status: 'online' },
      },
    }));
    const markets = await createKrakenSource({ fetchJson }).listMarkets();
    assert.deepEqual(markets, [
      { symbol: 'XXBTZUSD', base: 'BTC', quote: 'USD' },
      { symbol: 'XLTCZEUR', base: 'LTC', quote: 'EUR' },
    ]);
  });

  it('surfaces the error payload from AssetPairs instead of returning an empty list', async () => {
    const { fetchJson } = fixture(() => ({ error: ['EService:Unavailable'], result: {} }));
    await assert.rejects(createKrakenSource({ fetchJson }).listMarkets(), /Kraken AssetPairs: EService:Unavailable/);
  });

  it('surfaces depth error payloads', async () => {
    const { fetchJson } = fixture(() => ({ error: ['EQuery:Unknown asset pair'] }));
    await assert.rejects(createKrakenSource({ fetchJson }).fetchBook('NOPE', 10), /Kraken Depth: EQuery:Unknown asset pair/);
  });

  it('reads the book under the requested key, not the first result entry', async () => {
    const { fetchJson, calls } = fixture(() => ({
      error: [],
      result: {
        OTHER: { bids: [['1', '1']], asks: [['2', '1']] },
        XXBTZUSD: { bids: [['100', '1']], asks: [['101', '2']] },
      },
    }));
    const source = createKrakenSource({ fetchJson });
    const book = await source.fetchBook('XXBTZUSD', 10);
    assert.match(calls[0], /pair=XXBTZUSD&count=10$/);
    assert.deepEqual(book, { bids: [[100, 1]], asks: [[101, 2]] });
  });

  it('falls back to the sole result entry when the requested key is absent', async () => {
    const { fetchJson } = fixture(() => ({
      error: [],
      result: { XXBTZUSD: { bids: [['100', '1']], asks: [['101', '2']] } },
    }));
    const book = await createKrakenSource({ fetchJson }).fetchBook('XBTUSD', 10);
    assert.deepEqual(book, { bids: [[100, 1]], asks: [[101, 2]] });
  });
});

describe('fetchReferenceFx', () => {
  it('inverts the frankfurter rates into home currency per one unit', async () => {
    const { fetchJson, calls } = fixture(() => ({ base: 'CAD', rates: { usd: 0.8, EUR: 0.5 } }));
    const rates = await fetchReferenceFx('CAD', fetchJson);
    assert.equal(calls[0], 'https://api.frankfurter.app/latest?from=CAD');
    assert.equal(rates.USD, 1 / 0.8);
    assert.equal(rates.EUR, 2);
  });

  for (const [home, base] of [['USDC', 'USD'], ['EURC', 'EUR']]) {
    it(`requests ${base} rates for a ${home} home currency and includes ${base} at 1`, async () => {
      const { fetchJson, calls } = fixture(() => ({ base, rates: { CAD: 2 } }));
      const rates = await fetchReferenceFx(home, fetchJson);
      assert.equal(calls[0], `https://api.frankfurter.app/latest?from=${base}`);
      assert.deepEqual(rates, { CAD: 0.5, [base]: 1 });
    });
  }

  it('names a currency the service has no rates for, and passes other failures through', async () => {
    const failing = (status) => async () => { throw Object.assign(new Error(`HTTP ${status}`), { status }); };
    await assert.rejects(fetchReferenceFx('ABCDEF', failing(404)), /no reference rates for ABCDEF/);
    await assert.rejects(fetchReferenceFx('CAD', failing(500)), /HTTP 500/);
  });

  it('drops malformed, zero and negative rates', async () => {
    const { fetchJson } = fixture(() => ({ rates: { USD: 0, EUR: -1, GBP: 'nope', JPY: '2' } }));
    const rates = await fetchReferenceFx('CAD', fetchJson);
    assert.deepEqual(rates, { JPY: 0.5 });
  });

  it('throws when the rates object is missing', async () => {
    const { fetchJson } = fixture(() => ({ message: 'not found' }));
    await assert.rejects(fetchReferenceFx('CAD', fetchJson), /Reference FX: unexpected response/);
  });
});
