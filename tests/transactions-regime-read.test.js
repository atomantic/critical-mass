const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { deferred } = require('./helpers/deferred');
const response = (data, status = 200) => ({ ok: status === 200, status, json: async () => data });
const flush = () => new Promise(resolve => setImmediate(resolve));

const harness = async () => {
  const { createTransactionsReader } = await import('../admin/src/utils/transactionsRead.mjs');
  const calls = [];
  const reader = createTransactionsReader((url, { signal }) => {
    const call = { url, signal, ...deferred() };
    calls.push(call);
    return call.promise;
  });

  function readPage(pair, page = 0, revision) {
    const exchange = 'coinbase';
    const query = new URLSearchParams({ paged: 'true', page: String(page), pair, ...(revision ? { revision } : {}) });
    const offset = calls.length;
    const completion = reader.read({ exchange, query });
    const requested = calls.slice(offset);
    const fillsUrl = `/api/${exchange}/regime/fills?${query}`;
    assert.deepEqual(requested.map(call => call.url), [fillsUrl]);
    return { completion, fills: requested[0] };
  }

  return { reader, calls, readPage };
};

describe('Transactions page read ownership', () => {
  it('rejects a delayed old-fund snapshot after the new fund finishes', async () => {
    const { readPage } = await harness();
    const old = readPage('BTC-USD');
    const fresh = readPage('ETH-USD');
    assert.equal(old.fills.signal.aborted, true);

    fresh.fills.resolve(response({ fund: 'ETH-USD' }));
    const current = await fresh.completion;
    assert.equal(current.owned, true);
    assert.equal(current.data.fund, 'ETH-USD');

    old.fills.resolve(response({ fund: 'BTC-USD' }));
    assert.equal((await old.completion).owned, false);
  });

  it('fences page changes while an old body is decoding', async () => {
    const { readPage } = await harness();
    const old = readPage('BTC-USD', 0);
    const body = deferred();
    let decoding = false;
    old.fills.resolve({
      ok: true, status: 200,
      json: () => {
        decoding = true;
        return body.promise;
      },
    });
    await flush();
    assert.equal(decoding, true);

    const fresh = readPage('BTC-USD', 1);
    fresh.fills.resolve(response({ page: 1 }));
    const current = await fresh.completion;
    assert.equal(current.owned, true);
    assert.equal(current.data.page, 1);
    body.resolve({ page: 0 });
    assert.equal((await old.completion).owned, false);
  });

  it('reloads stale revision at page zero without issuing any unpaged request', async () => {
    const { readPage, calls } = await harness();
    const initial = readPage('BTC-USD', 25, 'old');
    initial.fills.resolve(response({ code: 'STALE_FILL_REVISION' }, 409));
    await flush();

    assert.equal(calls.length, 2);
    const retry = calls.at(-1);
    const url = new URL(retry.url, 'http://localhost');
    assert.equal(url.pathname, '/api/coinbase/regime/fills');
    assert.equal(url.searchParams.get('page'), '0');
    assert.equal(url.searchParams.get('paged'), 'true');
    assert.equal(url.searchParams.get('pair'), 'BTC-USD');
    assert.equal(url.searchParams.get('revision'), null);
    retry.resolve(response({ revision: 'new', fills: [], pageInfo: { page: 0 } }));
    const result = await initial.completion;
    assert.equal(result.owned, true);
    assert.equal(result.data.revision, 'new');
    assert.ok(calls.filter(call => call.url.includes('/fills')).every(call => call.url.includes('paged=true')));
  });

  it('drops a revision reload after unmount/fund invalidation', async () => {
    const { reader, calls, readPage } = await harness();
    const initial = readPage('BTC-USD', 2, 'old');
    initial.fills.resolve(response({}, 409));
    await flush();

    assert.equal(calls.length, 2);
    const retry = calls.at(-1);
    reader.invalidate();
    assert.equal(retry.signal.aborted, true);
    retry.resolve(response({ fills: ['late'] }));
    assert.equal((await initial.completion).owned, false);
  });
});
