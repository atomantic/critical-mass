// @ts-check
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const { createPerpBook } = require('../src/updown/perp-book')
const { PERP_CONTRACT_SIZE_BTC, calculatePerpPnl } = require('../src/updown/perp-contract')
const { resolveAction, signalSide, isHeldLong, labelHistoryActions } = require('../shared/signal-actions.mjs')
const { createStabilityState, stabilizeSignal, MIN_ENTER_MS, MIN_EXIT_MS } = require('../src/updown/signal-stability')

describe('resolveAction (Open / Hold / Close)', () => {
  it('maps BUY while flat to OPEN and BUY while long to HOLD (single-lot)', () => {
    assert.equal(resolveAction('BUY'), 'OPEN')
    assert.equal(resolveAction('STRONG_BUY', null), 'OPEN')
    assert.equal(resolveAction('BUY', { direction: 'up' }), 'HOLD')
    assert.equal(resolveAction('STRONG_BUY', { contracts: 1, direction: 'up' }), 'HOLD')
    assert.equal(resolveAction('BUY', true), 'HOLD')
  })

  it('maps SELL while long to CLOSE and SELL while flat to HOLD (never short)', () => {
    assert.equal(resolveAction('SELL', { direction: 'up' }), 'CLOSE')
    assert.equal(resolveAction('STRONG_SELL', { contracts: 1 }), 'CLOSE')
    assert.equal(resolveAction('SELL', true), 'CLOSE')
    assert.equal(resolveAction('STRONG_SELL', true), 'CLOSE')
    assert.equal(resolveAction('SELL', null), 'HOLD')
    assert.equal(resolveAction('STRONG_SELL'), 'HOLD')
    assert.equal(resolveAction('SELL', { direction: 'down' }), 'HOLD')
  })

  it('maps NO_TRADE_ZONE to HOLD even while long, and NEUTRAL to CLOSE while long', () => {
    assert.equal(resolveAction('NEUTRAL'), 'HOLD')
    assert.equal(resolveAction('NEUTRAL', { contracts: 1 }), 'CLOSE')
    assert.equal(resolveAction('NO_TRADE_ZONE'), 'HOLD')
    assert.equal(resolveAction('NO_TRADE_ZONE', true), 'HOLD')
    assert.equal(resolveAction('NO_TRADE_ZONE', { direction: 'up', contracts: 1 }), 'HOLD')
    assert.equal(resolveAction(null), 'HOLD')
  })

  it('treats contracts>0 as held long unless direction is down', () => {
    assert.equal(isHeldLong({ contracts: 1 }), true)
    assert.equal(isHeldLong({ contracts: 0 }), false)
    assert.equal(isHeldLong({ contracts: 1, direction: 'down' }), false)
  })

  it('collapses BUY/STRONG_BUY and SELL/STRONG_SELL to one fill side', () => {
    assert.equal(signalSide('BUY'), 'BUY')
    assert.equal(signalSide('STRONG_BUY'), 'BUY')
    assert.equal(signalSide('SELL'), 'SELL')
    assert.equal(signalSide('NEUTRAL'), 'HOLD')
    assert.equal(signalSide('NO_TRADE_ZONE'), 'HOLD')
  })
})

describe('labelHistoryActions never prints OPEN until after CLOSE', () => {
  it('treats NEUTRAL while long as CLOSE so the next BUY is a new OPEN', () => {
    const rows = [
      { type: 'BUY', timestamp: 100, action: 'OPEN' },
      { type: 'NEUTRAL', timestamp: 200 },
      { type: 'BUY', timestamp: 300, action: 'OPEN' },
      { type: 'NEUTRAL', timestamp: 400 },
      { type: 'BUY', timestamp: 500, action: 'OPEN' },
    ]
    const labeled = labelHistoryActions(rows)
    assert.deepEqual(labeled.map(r => r.action), ['OPEN', 'CLOSE', 'OPEN', 'CLOSE', 'OPEN'])
  })

  it('allows OPEN again only after CLOSE', () => {
    const rows = [
      { type: 'BUY', timestamp: 100 },
      { type: 'SELL', timestamp: 200 },
      { type: 'BUY', timestamp: 300 },
    ]
    const labeled = labelHistoryActions(rows)
    assert.deepEqual(labeled.map(r => r.action), ['OPEN', 'CLOSE', 'OPEN'])
  })

  it('keeps NO_TRADE_ZONE as HOLD while long so a following BUY stays HOLD until SELL closes', () => {
    const rows = [
      { type: 'BUY', timestamp: 100 },
      { type: 'NO_TRADE_ZONE', timestamp: 200 },
      { type: 'BUY', timestamp: 300 },
      { type: 'SELL', timestamp: 400 },
      { type: 'BUY', timestamp: 500 },
    ]
    const labeled = labelHistoryActions(rows)
    assert.deepEqual(labeled.map(r => r.action), ['OPEN', 'HOLD', 'HOLD', 'CLOSE', 'OPEN'])
  })

  it('is order-stable when the array is newest-first', () => {
    const rows = [
      { type: 'BUY', timestamp: 300 },
      { type: 'NEUTRAL', timestamp: 200 },
      { type: 'BUY', timestamp: 100 },
    ]
    const labeled = labelHistoryActions(rows)
    assert.equal(labeled[2].action, 'OPEN')
    assert.equal(labeled[1].action, 'CLOSE')
    assert.equal(labeled[0].action, 'OPEN')
  })
})

describe('perp book paper-trades 0.01 BTC per contract and flattens on Close', () => {
  it('opens one 0.01 BTC contract on the first BUY, does not pyramid while BUY stays printed', () => {
    const book = createPerpBook()
    const open = book.applySignal('BUY', 100_000, 1)
    assert.equal(open.action, 'OPEN')
    assert.equal(open.fill.contracts, 1)
    assert.equal(book.snapshot().btcSize, PERP_CONTRACT_SIZE_BTC)
    assert.equal(book.contracts(), 1)

    const still = book.applySignal('BUY', 101_000, 2)
    assert.equal(still.action, 'HOLD', 'single-lot book does not pyramid while already long')
    assert.equal(still.fill, null, 'continuous BUY does not add another contract')
    assert.equal(book.contracts(), 1)

    const strong = book.applySignal('STRONG_BUY', 102_000, 3)
    assert.equal(strong.action, 'HOLD')
    assert.equal(strong.fill, null, 'BUY→STRONG_BUY is the same side')
    assert.equal(book.contracts(), 1)
  })

  it('keeps an open long through NO_TRADE_ZONE and closes only on a genuine SELL/STRONG_SELL', () => {
    const book = createPerpBook()
    const open = book.applySignal('BUY', 100_000, 1)
    assert.equal(open.action, 'OPEN')
    assert.equal(book.contracts(), 1)

    const ntz = book.applySignal('NO_TRADE_ZONE', 101_000, 2)
    assert.equal(ntz.action, 'HOLD')
    assert.equal(ntz.fill, null)
    assert.equal(ntz.trade, null)
    assert.equal(book.contracts(), 1)
    assert.equal(book.isLong(), true)

    // Exiting NO_TRADE_ZONE back to BUY while still long must not pyramid.
    const buyAfterNtz = book.applySignal('BUY', 102_000, 3)
    assert.equal(buyAfterNtz.action, 'HOLD')
    assert.equal(buyAfterNtz.fill, null)
    assert.equal(book.contracts(), 1)

    // Re-entering NO_TRADE_ZONE still holds; a genuine SELL closes the open lot.
    assert.equal(book.applySignal('NO_TRADE_ZONE', 103_000, 4).action, 'HOLD')
    assert.equal(book.contracts(), 1)

    const close = book.applySignal('SELL', 105_000, 5)
    assert.equal(close.action, 'CLOSE')
    assert.equal(close.fill.contracts, 1)
    assert.equal(close.trade.pnl, 50)
    assert.equal(book.contracts(), 0)
    assert.equal(book.isLong(), false)
  })

  it('does not close on an unconfirmed SELL kiss or pending BUY transition out of NO_TRADE_ZONE', () => {
    const book = createPerpBook()
    let stability = createStabilityState()
    const applyStabilized = (rawType, score, price, now) => {
      const out = stabilizeSignal({ rawType, score, now }, stability)
      stability = out.state
      return { published: out.type, ...book.applySignal(out.type, price, now) }
    }

    // Confirm STRONG_BUY across MIN_ENTER_MS so a single 5s spike from flat does not open.
    assert.equal(applyStabilized('STRONG_BUY', 35, 100_000, 1_000 - MIN_ENTER_MS).action, 'HOLD')
    assert.equal(applyStabilized('STRONG_BUY', 35, 100_000, 1_000).action, 'OPEN')
    assert.equal(book.contracts(), 1)

    // Enter NO_TRADE_ZONE while long → HOLD.
    assert.equal(applyStabilized('NO_TRADE_ZONE', 20, 101_000, 6_000).action, 'HOLD')
    assert.equal(book.contracts(), 1)

    // One-cycle unconfirmed SELL kiss inside NO_TRADE_ZONE must NOT emit bridge NEUTRAL or close.
    const sellKiss = applyStabilized('SELL', -18, 100_500, 11_000)
    assert.equal(sellKiss.published, 'NO_TRADE_ZONE')
    assert.equal(sellKiss.action, 'HOLD')
    assert.equal(sellKiss.fill, null)
    assert.equal(book.contracts(), 1)

    // Zone ends while still BUY: pending BUY confirmation must stay HOLD (no close-and-reopen).
    const pendingBuy = applyStabilized('BUY', 20, 101_500, 16_000)
    assert.equal(pendingBuy.published, 'NO_TRADE_ZONE')
    assert.equal(pendingBuy.action, 'HOLD')
    assert.equal(pendingBuy.fill, null)
    assert.equal(book.contracts(), 1)
    const confirmedBuy = applyStabilized('BUY', 20, 102_000, 16_000 + MIN_ENTER_MS)
    assert.equal(confirmedBuy.published, 'BUY')
    assert.equal(confirmedBuy.action, 'HOLD')
    assert.equal(confirmedBuy.fill, null)
    assert.equal(book.contracts(), 1)

    // Re-enter NO_TRADE_ZONE, then a persisted SELL confirms after MIN_EXIT_MS and closes.
    assert.equal(applyStabilized('NO_TRADE_ZONE', 20, 102_000, 100_000).action, 'HOLD')
    assert.equal(applyStabilized('SELL', -18, 101_000, 105_000).action, 'HOLD')
    assert.equal(book.contracts(), 1)
    const confirmedSell = applyStabilized('SELL', -19, 101_000, 105_000 + MIN_EXIT_MS)
    assert.equal(confirmedSell.published, 'SELL')
    assert.equal(confirmedSell.action, 'CLOSE')
    assert.equal(confirmedSell.fill.contracts, 1)
    assert.equal(book.contracts(), 0)
  })

  it('closes when BUY fades to NEUTRAL so the next BUY is a fresh OPEN', () => {
    const book = createPerpBook()
    book.applySignal('BUY', 100_000, 1)
    const faded = book.applySignal('NEUTRAL', 99_000, 2)
    assert.equal(faded.action, 'CLOSE')
    assert.equal(faded.fill.contracts, 1)
    assert.equal(book.contracts(), 0)

    const reopen = book.applySignal('BUY', 98_000, 3)
    assert.equal(reopen.action, 'OPEN')
    assert.equal(reopen.fill.contracts, 1)
    assert.equal(book.contracts(), 1)
    assert.equal(book.snapshot().avgEntry, 98_000)
  })

  it('closes even when lastSide is already HOLD (faded BUY clip)', () => {
    const book = createPerpBook()
    book.applySignal('BUY', 100_000, 1)
    book.applyFill('HOLD', 99_000, 2)
    const faded = book.applySignal('NEUTRAL', 98_000, 3)
    assert.equal(faded.action, 'CLOSE')
    assert.equal(book.contracts(), 0)
  })

  it('closes the entire book on SELL and records P&L at 0.01 BTC per contract', () => {
    const book = createPerpBook()
    book.applySignal('BUY', 100_000, 1)
    book.applySignal('STRONG_BUY', 100_000, 2)
    const still = book.applySignal('BUY', 110_000, 3)
    assert.equal(still.fill, null)

    const close = book.applySignal('SELL', 120_000, 4)
    assert.equal(close.action, 'CLOSE')
    assert.equal(close.fill.contracts, 1)
    // (120k−100k) × 0.01 = 200
    assert.equal(close.trade.pnl, 200)
    assert.equal(book.contracts(), 0)
    assert.equal(book.snapshot().realizedPnl, 200)
    assert.equal(book.snapshot().wins, 1)
    assert.equal(book.snapshot().winRate, 100)
  })

  it('does not short: SELL while flat is HOLD with no fill', () => {
    const book = createPerpBook()
    const out = book.applySignal('SELL', 100_000, 1)
    assert.equal(out.action, 'HOLD')
    assert.equal(out.fill, null)
    assert.equal(book.contracts(), 0)
  })

  it('marks open lots to market without realizing', () => {
    const book = createPerpBook()
    book.applySignal('BUY', 100_000, 1)
    const snap = book.snapshot(101_000)
    assert.equal(snap.unrealizedPnl, 10)
    assert.equal(snap.realizedPnl, 0)
    assert.equal(snap.totalPnl, 10)
    assert.equal(book.contracts(), 1)
  })

  it('counts a losing close as a loss and the next BUY as a fresh OPEN', () => {
    const book = createPerpBook()
    book.applySignal('BUY', 100_000, 1)
    const close = book.applySignal('SELL', 90_000, 2)
    assert.equal(close.trade.pnl, -100)
    assert.equal(book.snapshot().losses, 1)
    assert.equal(book.snapshot().winRate, 0)

    const reopen = book.applySignal('BUY', 90_000, 3)
    assert.equal(reopen.action, 'OPEN')
    assert.equal(book.contracts(), 1)
  })

  it('treats a BUY after a flat HOLD as OPEN', () => {
    const book = createPerpBook({ open: false, lastSide: 'HOLD' })
    assert.equal(book.isLong(), false)
    const open = book.applySignal('BUY', 100_000, 1)
    assert.equal(open.action, 'OPEN')
    assert.equal(book.contracts(), 1)
  })

  it('hydrates lots so a restart still closes a faded live long before reopening', () => {
    const book = createPerpBook()
    book.applySignal('BUY', 100_000, 1)
    const saved = book.serialize()

    const restored = createPerpBook(saved)
    assert.equal(restored.contracts(), 1)
    const close = restored.applySignal('NEUTRAL', 100_000, 2)
    assert.equal(close.action, 'CLOSE')
    assert.equal(close.fill.contracts, 1)
    assert.equal(restored.contracts(), 0)
    const again = restored.applySignal('BUY', 101_000, 3)
    assert.equal(again.action, 'OPEN')
    assert.equal(restored.contracts(), 1)
  })

  it('enforces single-lot on applyFill (OPEN while long is HOLD; legacy ADD is ignored)', () => {
    const book = createPerpBook()
    assert.equal(book.applyFill('OPEN', 100_000, 1).fill.contracts, 1)
    const repeatOpen = book.applyFill('OPEN', 110_000, 2)
    assert.equal(repeatOpen.action, 'HOLD')
    assert.equal(repeatOpen.fill, null)
    const ignoredAdd = book.applyFill(/** @type {any} */ ('ADD'), 110_000, 2)
    assert.equal(ignoredAdd.fill, null)
    assert.equal(book.contracts(), 1)
    assert.equal(book.snapshot().avgEntry, 100_000)
    const close = book.applyFill('CLOSE', 120_000, 3)
    assert.equal(close.trade.pnl, 200)
  })

  it('ignores a fill when price is missing so a dead tick cannot open a $0 lot', () => {
    const book = createPerpBook()
    const out = book.applySignal('BUY', NaN, 1)
    assert.equal(out.action, 'OPEN')
    assert.equal(out.fill, null)
    assert.equal(book.contracts(), 0)
    const retry = book.applySignal('BUY', 100_000, 2)
    assert.equal(retry.action, 'OPEN')
    assert.equal(retry.fill.contracts, 1)
  })

  it('bounds closedTrades at 200 and keeps lifetime stats across restarts', () => {
    const book = createPerpBook()
    for (let i = 0; i < 250; i++) {
      book.applySignal('BUY', 100_000, i * 2)
      book.applySignal('SELL', i % 5 === 0 ? 99_000 : 101_000, i * 2 + 1)
    }
    const check = (b) => {
      const snap = b.snapshot()
      assert.equal(snap.rounds, 250)
      assert.equal(snap.losses, 50)
      assert.equal(snap.wins, 200)
      assert.equal(snap.winRate, 80)
      assert.equal(snap.avgWin, 10)
      assert.equal(snap.avgLoss, -10)
    }
    check(book)
    assert.equal(book.serialize().closedTrades.length, 200)
    const restored = createPerpBook(JSON.parse(JSON.stringify(book.serialize())))
    check(restored)
    assert.equal(restored.serialize().closedTrades.length, 200)
  })

  it('derives totals from retained trades when state predates lifetime totals', () => {
    const restored = createPerpBook({
      contractSizeBtc: PERP_CONTRACT_SIZE_BTC,
      closedTrades: [{ pnl: 5 }, { pnl: -3 }, { pnl: 1 }],
    })
    const snap = restored.snapshot()
    assert.equal(snap.rounds, 3)
    assert.equal(snap.wins, 2)
    assert.equal(snap.avgLoss, -3)
  })

  it('normalizes 1-BTC legacy saved P&L when hydrating', () => {
    const restored = createPerpBook({
      realizedPnl: 30_000,
      closedTrades: [{ pnl: 30_000 }],
    })
    const snap = restored.snapshot()
    assert.equal(snap.realizedPnl, 300)
    assert.equal(snap.closedTrades[0].pnl, 300)
    assert.equal(restored.serialize().contractSizeBtc, PERP_CONTRACT_SIZE_BTC)
  })

  it('charges both sides on every lot and retains entry costs through hydration (including legacy multi-lot state)', () => {
    const costs = { feePerContract: 0.5, slippageBps: 2 }
    const book = createPerpBook({}, costs)
    book.applyFill('OPEN', 100_000, 1)
    const restoredSingle = createPerpBook(book.serialize(), costs)
    assert.equal(restoredSingle.snapshot(100_000).unrealizedPnl, -1.40)
    const singleClose = restoredSingle.applyFill('CLOSE', 100_000, 2)
    assert.equal(singleClose.trade.pnl, -1.40)
    assert.equal(singleClose.trade.feesUsd, 1)

    // Hydrating a legacy pre-single-lot book with 2 lots still settles both lots accurately.
    const restoredLegacy = createPerpBook({
      contractSizeBtc: PERP_CONTRACT_SIZE_BTC,
      lots: [
        { entryPrice: 100_000, entryTs: 1, action: 'OPEN' },
        { entryPrice: 99_000, entryTs: 2, action: 'ADD' },
      ],
    }, costs)
    assert.equal(restoredLegacy.snapshot(99_500).unrealizedPnl, -2.80)
    const { trade } = restoredLegacy.applyFill('CLOSE', 99_500, 3)
    assert.equal(trade.pnl, -2.80)
    assert.equal(trade.feesUsd, 2)
    assert.equal(restoredLegacy.snapshot().realizedPnl, -2.80)
  })
})

describe('perp rounds record the setup that opened them', () => {
  it('keeps openedBy through serialize/hydrate and tallies the round under it', () => {
    const book = createPerpBook()
    book.applySignal('BUY', 100_000, 1, 'flush-setup')
    const restored = createPerpBook(JSON.parse(JSON.stringify(book.serialize())))
    assert.equal(restored.snapshot().lots[0].openedBy, 'flush-setup')
    const { trade } = restored.applySignal('SELL', 101_000, 2, 'composite')
    assert.equal(trade.openedBy, 'flush-setup')
    const again = createPerpBook(JSON.parse(JSON.stringify(restored.serialize())))
    assert.equal(again.snapshot().closedTrades[0].openedBy, 'flush-setup')
    assert.deepEqual(again.snapshot().bySource, { 'flush-setup': { rounds: 1, wins: 1, net: 10 } })
  })

  it('loads a book saved before the setup was recorded as unknown', () => {
    const restored = createPerpBook({
      contractSizeBtc: PERP_CONTRACT_SIZE_BTC,
      lots: [{ entryPrice: 100_000, entryTs: 3, action: 'OPEN' }],
      realizedPnl: 7,
      totals: { rounds: 3, wins: 2, losses: 1, winPnlSum: 10, lossPnlSum: -3 },
    })
    assert.equal(restored.snapshot().lots[0].openedBy, undefined)
    assert.deepEqual(restored.snapshot().bySource, { unknown: { rounds: 3, wins: 2, net: 7 } })
    restored.applySignal('SELL', 99_000, 4)
    assert.deepEqual(restored.snapshot().bySource, { unknown: { rounds: 4, wins: 2, net: -3 } })
  })

  it('returns openedBy on OPEN fills and omits lots/closedTrades when includeHistory is false', () => {
    const book = createPerpBook({}, { feePerContract: 0.5, slippageBps: 2 })
    const firstOpen = book.applySignal('BUY', 100_000, 1, 'flush-setup')
    assert.equal(firstOpen.action, 'OPEN')
    assert.equal(firstOpen.fill.openedBy, 'flush-setup')
    book.applySignal('SELL', 101_000, 2, 'composite')

    const secondOpen = book.applyFill('OPEN', 100_500, 3)
    assert.equal(secondOpen.action, 'OPEN')
    assert.equal('openedBy' in secondOpen.fill, false)

    const full = book.snapshot(101_200)
    const summary = book.snapshot(101_200, { includeHistory: false })

    assert.equal(full.lots.length, 1)
    assert.equal(full.closedTrades.length, 1)
    assert.equal('lots' in summary, false)
    assert.equal('closedTrades' in summary, false)

    const { lots: _lots, closedTrades: _closedTrades, ...fullScalars } = full
    assert.deepEqual(summary, fullScalars)
  })
})

describe('UpDown perpetual contract sizing', () => {
  it('uses 0.01 BTC per contract for USD P&L', () => {
    assert.equal(calculatePerpPnl(100_000, 101_000, 2), 20)
    assert.equal(calculatePerpPnl(100_000, 99_000, 2), -20)
  })
})
