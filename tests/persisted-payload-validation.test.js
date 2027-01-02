// @ts-check
// The restore preflight applies the accounting readers' own refusal rules
// (issue #1811); this pins the shared pure validator.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  LEDGER_FORMAT_VERSION,
  classifyPayloadPath,
  findIncompatiblePayloadReason,
  findInvalidManualTradesReason,
  validatePersistedPayload,
} = require('../src/storage/persisted-payload-validation');

const row = (overrides = {}) => ({ tradeId: 't1', side: 'buy', size: 1, price: 10, quoteAmount: 10, netFee: 0, timestamp: 1, ...overrides });

describe('classifyPayloadPath', () => {
  it('recognizes fund-level and root accounting files only', () => {
    assert.equal(classifyPayloadPath('coinbase/BTC-USDC/fill-ledger.json'), 'ledger');
    assert.equal(classifyPayloadPath('coinbase/fill-ledger.json'), 'ledger');
    assert.equal(classifyPayloadPath('coinbase/BTC-USDC/state.json'), 'fund-state');
    assert.equal(classifyPayloadPath('coinbase/BTC-USDC/regime-state.json'), 'fund-state');
    assert.equal(classifyPayloadPath('coinbase/BTC-USDC/placement-intents.json'), 'placement-intents');
    assert.equal(classifyPayloadPath('coinbase/BTC-USDC/placement-intents.json.lock'), null);
    assert.equal(classifyPayloadPath('backups/fund-state/x/coinbase/BTC-USDC/placement-intents.json'), null);
    assert.equal(classifyPayloadPath('coinbase/BTC-USDC/manual-trades.json'), 'manual-trades');
    assert.equal(classifyPayloadPath('coinbase/BTC-USDC/pending-corrective-buys.json'), null, 'retired (#3445): no reader contract');
    assert.equal(classifyPayloadPath('backups/fund-state/x/coinbase/BTC-USDC/manual-trades.json'), null);
    assert.equal(classifyPayloadPath('updown-state.json'), 'updown-state');
    assert.equal(classifyPayloadPath('updown-trades.json'), 'updown-trades');
    assert.equal(classifyPayloadPath('updown/updown-trades.json'), null);
    assert.equal(classifyPayloadPath('backups/fund-state/x/coinbase/BTC-USDC/fill-ledger.json'), null);
    assert.equal(classifyPayloadPath('backups/fill-ledger.json'), null);
    assert.equal(classifyPayloadPath('updown/scorecard/state.json'), null);
    assert.equal(classifyPayloadPath('coinbase/BTC-USDC/closed-trades.json'), null);
  });
});

describe('validatePersistedPayload — placement intents (#1843)', () => {
  const file = 'coinbase/BTC-USDC/placement-intents.json';
  it('accepts a valid envelope, including an empty one', () => {
    assert.deepEqual(validatePersistedPayload(file, JSON.stringify({ version: 1, intents: [] })), { ok: true });
    assert.deepEqual(validatePersistedPayload(file, JSON.stringify({ version: 1, intents: [{ id: 'a', status: 'unresolved' }] })), { ok: true });
  });

  it('rejects corrupt JSON, a missing envelope and malformed rows', () => {
    for (const bad of ['{not valid json', '[]', JSON.stringify({ intents: [{ id: 'a' }] }), JSON.stringify({ intents: [null] })]) {
      const result = validatePersistedPayload(file, bad);
      assert.equal(result.ok, false, bad);
      assert.match(String(result.error), /placement-intents\.json/);
    }
  });
});

describe('findIncompatiblePayloadReason', () => {
  it('accepts unversioned, fee-only and current-format ledgers', () => {
    assert.equal(findIncompatiblePayloadReason('ledger', []), null);
    assert.equal(findIncompatiblePayloadReason('ledger', [row()]), null);
    const { netFee, ...legacy } = row();
    assert.equal(findIncompatiblePayloadReason('ledger', [{ ...legacy, fee: 0.1 }]), null);
    assert.equal(findIncompatiblePayloadReason('ledger', [row({ formatVersion: LEDGER_FORMAT_VERSION })]), null);
  });

  it('refuses non-arrays, newer formats and malformed rows', () => {
    assert.match(String(findIncompatiblePayloadReason('ledger', { fills: [] })), /not an array/);
    assert.match(String(findIncompatiblePayloadReason('ledger', null)), /got null/);
    assert.match(String(findIncompatiblePayloadReason('ledger', [row({ formatVersion: LEDGER_FORMAT_VERSION + 1 })])), /newer build/);
    assert.match(String(findIncompatiblePayloadReason('ledger', [row(), row()])), /duplicate tradeId/);
    assert.match(String(findIncompatiblePayloadReason('ledger', [null])), /non-object entry/);
  });

  it('requires state files to be objects and gates the UpDown format', () => {
    assert.equal(findIncompatiblePayloadReason('fund-state', { anything: 1 }), null);
    assert.match(String(findIncompatiblePayloadReason('fund-state', [])), /object/);
    assert.match(String(findIncompatiblePayloadReason('fund-state', null)), /object/);
    assert.equal(findIncompatiblePayloadReason('updown-state', { contract: {} }), null);
    assert.match(String(findIncompatiblePayloadReason('updown-state', { formatVersion: 99 })), /newer build/);
  });
});

describe('validatePersistedPayload', () => {
  it('parses text, names the file and ignores unclassified paths', () => {
    assert.deepEqual(validatePersistedPayload('coinbase/BTC-USDC/fill-ledger.json', '[]'), { ok: true });
    assert.deepEqual(validatePersistedPayload('coinbase/BTC-USDC/closed-trades.json', 'not json'), { ok: true });
    const bad = /** @type {{ok: false, error: string}} */ (validatePersistedPayload('coinbase/BTC-USDC/fill-ledger.json', '{nope'));
    assert.equal(bad.ok, false);
    assert.match(bad.error, /^coinbase\/BTC-USDC\/fill-ledger.json is corrupted or unreadable/);
    assert.equal(validatePersistedPayload('coinbase/BTC-USDC/fill-ledger.json', Buffer.from('{}')).ok, false);
  });

  it('exposes the parsed object for JSON and placement-intent payloads without breaking ok deep-equality', () => {
    const ledger = [row()];
    const ledgerResult = validatePersistedPayload('coinbase/BTC-USDC/fill-ledger.json', JSON.stringify(ledger));
    assert.equal(ledgerResult.ok, true);
    assert.deepEqual(ledgerResult.parsed, ledger);

    const state = { regime: { mode: 'HARVEST' } };
    const stateResult = validatePersistedPayload('coinbase/BTC-USDC/regime-state.json', JSON.stringify(state));
    assert.equal(stateResult.ok, true);
    assert.deepEqual(stateResult.parsed, state);

    const intents = [{ id: 'intent-1', status: 'unresolved' }];
    const intentsResult = validatePersistedPayload(
      'coinbase/BTC-USDC/placement-intents.json',
      JSON.stringify({ version: 1, intents }),
    );
    assert.equal(intentsResult.ok, true);
    assert.deepEqual(intentsResult.parsed, intents);

    const unclassified = validatePersistedPayload('coinbase/BTC-USDC/closed-trades.json', 'not json');
    assert.equal(unclassified.ok, true);
    assert.equal(unclassified.parsed, undefined);
  });
});

describe('recovery-buy sidecars (#1893)', () => {
  const manualPath = 'coinbase/BTC-USDC/manual-trades.json';
  const check = (rel, content) => validatePersistedPayload(rel, typeof content === 'string' ? content : JSON.stringify(content));

  it('rejects malformed JSON, null/scalar containers and unreadable rows', () => {
    for (const bad of ['{not json', 'null', '7', '"x"', '[]', '{"trades":{}}', '{"trades":"x"}', '{"trades":[null]}',
      '{"trades":[1]}', '{"trades":[[]]}', '{"dismissedFillOrderIds":"x"}',
      '{"externalOrders":"x"}', '{"externalOrders":[null]}', '{"externalOrders":[{}]}',
      '{"externalOrders":[{"orderId":1}]}', '{"externalOrders":[{"orderId":"   "}]}', '']) {
      const result = check(manualPath, bad);
      assert.equal(result.ok, false, `manual ${bad}`);
    }
    assert.deepEqual(check('coinbase/BTC-USDC/pending-corrective-buys.json', '{}'), { ok: true }, 'retired file is not validated (#3445)');
  });

  it('accepts current records, legacy empty documents and unknown metadata', () => {
    const goodManual = [
      {},
      { trades: [] },
      { trades: [], dismissedFillOrderIds: [] },
      { trades: null },
      { trades: [{ id: 'mt-1', buyOrderId: 'b', status: 'buy_pending', futureField: { a: 1 } }], dismissedFillOrderIds: ['o'], extra: true },
      { externalOrders: [{ orderId: 'outside-1', note: 'manual buy', recordedAt: 1, clientOrderId: 'c', exchangeSize: 1, ledgerSize: 0.1 }] },
      { trades: [{ id: 'legacy', sellOrderId: 's' }] },
    ];
    for (const good of goodManual) assert.deepEqual(check(manualPath, good), { ok: true });
  });

  it('exposes pure checks with reasons', () => {
    assert.match(findInvalidManualTradesReason(null), /null/);
    assert.equal(findInvalidManualTradesReason({}), null);
    assert.match(findInvalidManualTradesReason({ externalOrders: [{}] }), /orderId/);
    assert.equal(findInvalidManualTradesReason({ externalOrders: [] }), null);
  });
});

describe('UpDown trade ledger payload', () => {
  const ledgerPath = 'updown-trades.json';

  it('rejects malformed JSON and invalid containers', () => {
    for (const content of ['{bad', 'null', '[]', '5', '{}', '{"trades":null}', '{"trades":{}}']) {
      const result = validatePersistedPayload(ledgerPath, content);
      assert.equal(result.ok, false, content);
      assert.match(result.error, /^updown-trades\.json /);
    }
  });

  it('accepts empty content and valid ledgers without requiring a counter', () => {
    for (const content of ['', ' \t\n', '{"trades":[]}', '{"trades":[{"id":7}],"nextId":2}']) {
      assert.deepEqual(validatePersistedPayload(ledgerPath, Buffer.from(content)), { ok: true });
    }
  });
});
