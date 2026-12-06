// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { resolveNoTradeZoneType, scoreVWAP } = require('../../../src/updown/signal-engine');

describe('scoreVWAP continuity across ±2 ATR (#2819)', () => {
  const scoreAt = (distance, bias) => scoreVWAP(100 + distance * 10, 100, 10, bias);

  it('is continuous across distance = ±2 and 0 in bullish, bearish, and neutral bias', () => {
    for (const bias of ['bullish', 'bearish', 'neutral']) {
      assert.ok(Object.is(scoreAt(0, bias), 0), `${bias}: distance 0 must be +0`);
      for (let d = -3; d <= 3; d += 0.02) {
        const a = scoreAt(d, bias);
        const b = scoreAt(d + 0.02, bias);
        assert.ok(
          Math.abs(b - a) <= 2,
          `${bias}: discontinuity between ${d.toFixed(2)} (${a}) and ${(d + 0.02).toFixed(2)} (${b})`,
        );
      }
    }
    // Verify exact boundary caps and asymmetric trend/counter-trend slopes.
    assert.equal(scoreAt(-2.01, 'bullish'), 70);
    assert.equal(scoreAt(-1.99, 'bullish'), 70);
    assert.equal(scoreAt(-1, 'bullish'), 35);
    assert.equal(scoreAt(1, 'bullish'), -10);
    assert.equal(scoreAt(1.99, 'bullish'), -20);
    assert.equal(scoreAt(2.01, 'bullish'), -20);

    assert.equal(scoreAt(-2.01, 'bearish'), 20);
    assert.equal(scoreAt(-1.99, 'bearish'), 20);
    assert.equal(scoreAt(-1, 'bearish'), 10);
    assert.equal(scoreAt(1, 'bearish'), -35);
    assert.equal(scoreAt(1.99, 'bearish'), -70);
    assert.equal(scoreAt(2.01, 'bearish'), -70);

    assert.equal(scoreAt(-2.01, 'neutral'), 70);
    assert.equal(scoreAt(-1.99, 'neutral'), 70);
    assert.equal(scoreAt(1.99, 'neutral'), -70);
    assert.equal(scoreAt(2.01, 'neutral'), -70);
  });
});

// issue #108 — NO_TRADE_ZONE must suppress entries near expiry but still
// surface an EXIT signal for a held position so the operator can avoid riding
// a losing position to settlement.
describe('resolveNoTradeZoneType (issue #108)', () => {
  it('passes the raw signal through when not in the no-trade zone', () => {
    assert.equal(resolveNoTradeZoneType('STRONG_BUY', false, null), 'STRONG_BUY');
    assert.equal(resolveNoTradeZoneType('SELL', false, { direction: 'up' }), 'SELL');
  });

  it('masks entry signals as NO_TRADE_ZONE when no position is held', () => {
    assert.equal(resolveNoTradeZoneType('STRONG_BUY', true, null), 'NO_TRADE_ZONE');
    assert.equal(resolveNoTradeZoneType('SELL', true, null), 'NO_TRADE_ZONE');
    assert.equal(resolveNoTradeZoneType('NEUTRAL', true, null), 'NO_TRADE_ZONE');
  });

  it('surfaces a SELL/STRONG_SELL exit for a held UP position in the zone', () => {
    assert.equal(resolveNoTradeZoneType('SELL', true, { direction: 'up' }), 'SELL');
    assert.equal(resolveNoTradeZoneType('STRONG_SELL', true, { direction: 'up' }), 'STRONG_SELL');
  });

  it('surfaces a BUY/STRONG_BUY exit for a held DOWN position in the zone', () => {
    assert.equal(resolveNoTradeZoneType('BUY', true, { direction: 'down' }), 'BUY');
    assert.equal(resolveNoTradeZoneType('STRONG_BUY', true, { direction: 'down' }), 'STRONG_BUY');
  });

  it('surfaces both exit sides when holding an open perp long and a manual DOWN position', () => {
    assert.equal(resolveNoTradeZoneType('SELL', true, { direction: 'both' }), 'SELL');
    assert.equal(resolveNoTradeZoneType('STRONG_SELL', true, { direction: 'both' }), 'STRONG_SELL');
    assert.equal(resolveNoTradeZoneType('BUY', true, { direction: 'both' }), 'BUY');
    assert.equal(resolveNoTradeZoneType('STRONG_BUY', true, { direction: 'both' }), 'STRONG_BUY');
    assert.equal(resolveNoTradeZoneType('NEUTRAL', true, { direction: 'both' }), 'NO_TRADE_ZONE');
  });

  it('still masks a signal that points WITH the held position (would be an entry, not an exit)', () => {
    // Holding UP and seeing BUY is not an exit — stay masked.
    assert.equal(resolveNoTradeZoneType('STRONG_BUY', true, { direction: 'up' }), 'NO_TRADE_ZONE');
    // Holding DOWN and seeing SELL is not an exit — stay masked.
    assert.equal(resolveNoTradeZoneType('STRONG_SELL', true, { direction: 'down' }), 'NO_TRADE_ZONE');
  });
});
