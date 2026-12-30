// @ts-check
/**
 * Simulated single-lot 0.01-BTC perpetual-long book (OPEN / HOLD / CLOSE).
 *
 * OPEN buys one 0.01 BTC contract when flat. While long, BUY/STRONG_BUY and
 * NO_TRADE_ZONE are HOLD (no pyramiding; keep the open contract through the
 * no-trade zone). SELL/STRONG_SELL or NEUTRAL is CLOSE and flattens the book.
 *
 * P&L includes adverse execution slippage and a USD fee per contract per side
 * when configured. Open P&L estimates the net proceeds of flattening at the mark.
 */

const { resolveAction, signalSide } = require('../../shared/signal-actions.mjs')
const { PERP_CONTRACT_SIZE_BTC, calculatePerpPnl, addRoundBySource, roundBySourceNet } = require('./perp-contract')

const { round2 } = require('../value-guards')
const round8 = (n) => Math.round(n * 1e8) / 1e8

const livePerpCosts = (env = process.env) => {
  const read = (value, fallback, max = Infinity) => {
    const n = value?.trim() ? Number(value) : fallback
    return Number.isFinite(n) && n >= 0 && n < max ? n : fallback
  }
  return {
    feePerContract: read(env.UPDOWN_PERP_FEE_PER_CONTRACT, 0.5),
    slippageBps: read(env.UPDOWN_PERP_SLIPPAGE_BPS, 2, 10000),
  }
}

const cloneLot = (lot) => ({
  entryPrice: lot.entryPrice,
  executionPrice: lot.executionPrice,
  entryFee: lot.entryFee,
  entryTs: lot.entryTs,
  action: lot.action,
  // Absent on lots saved before the opening setup was recorded.
  ...(lot.openedBy ? { openedBy: lot.openedBy } : {}),
})

const MAX_CLOSED_TRADES = 200

/** @typedef {Record<string, {rounds: number, wins: number, net: number}>} BySource */
/** @returns {{rounds: number, wins: number, losses: number, winPnlSum: number, lossPnlSum: number, bySource: BySource}} */
const emptyTotals = () => ({ rounds: 0, wins: 0, losses: 0, winPnlSum: 0, lossPnlSum: 0, bySource: {} })

const addToTotals = (t, pnl, openedBy) => {
  t.rounds++
  if (pnl > 0) { t.wins++; t.winPnlSum = round8(t.winPnlSum + pnl) } else { t.losses++; t.lossPnlSum = round8(t.lossPnlSum + pnl) }
  addRoundBySource(t.bySource, openedBy, pnl)
}

/**
 * The saved per-setup tallies, or everything under `unknown` when they are
 * missing or do not account for every lifetime round.
 */
const hydrateBySource = (saved, totals, pnlScale) => {
  const entries = Object.entries(saved ?? {})
  const valid = entries.every(([, t]) => Number.isInteger(t?.rounds) && Number.isInteger(t.wins) && Number.isFinite(t.net)) &&
    entries.reduce((sum, [, t]) => sum + t.rounds, 0) === totals.rounds
  if (valid) return Object.fromEntries(entries.map(([source, t]) => [source, { rounds: t.rounds, wins: t.wins, net: round8(t.net * pnlScale) }]))
  return totals.rounds > 0
    ? { unknown: { rounds: totals.rounds, wins: totals.wins, net: round8(totals.winPnlSum + totals.lossPnlSum) } }
    : {}
}

const normalizeClosedTrade = (trade, pnlScale) => ({
  ...trade,
  pnl: Number.isFinite(trade?.pnl) ? round8(trade.pnl * pnlScale) : trade?.pnl,
})

/**
 * @param {Object} [initial]
 * @param {Array<{entryPrice: number, executionPrice?: number, entryFee?: number, entryTs: number, action?: string}>} [initial.lots]
 * @param {number} [initial.realizedPnl]
 * @param {Array<Object>} [initial.closedTrades]
 * @param {number} [initial.maxContracts]
 * @param {string} [initial.lastSide]
 * @param {boolean} [initial.open]
 * @param {number} [initial.contractSizeBtc]
 * @param {Omit<ReturnType<typeof emptyTotals>, 'bySource'> & {bySource?: BySource}} [initial.totals]
 * @param {boolean} [initial.hasLegacyRealizedPnl]
 * @param {{feePerContract?: number, slippageBps?: number}} [costs]
 */
const createPerpBook = (initial = {}, { feePerContract = 0, slippageBps = 0 } = {}) => {
  if (!Number.isFinite(feePerContract) || feePerContract < 0 ||
      !Number.isFinite(slippageBps) || slippageBps < 0 || slippageBps >= 10000) {
    throw new RangeError('Invalid perp execution costs')
  }
  let lots = []
  let realizedPnl = 0
  let closedTrades = []
  // Lifetime running aggregates: closedTrades is capped, so stats cannot be derived from it.
  let totals = emptyTotals()
  let maxContracts = 0
  let lastSide = 'HOLD'
  let open = false
  let hasLegacyRealizedPnl = false

  const executionAt = (price, side) => price * (1 + side * slippageBps / 10000)
  const exitFees = () => lots.length * feePerContract
  const entryFees = () => lots.reduce((sum, lot) => sum + lot.entryFee, 0)
  const netAt = (execution) => lots.reduce((sum, lot) =>
    sum + calculatePerpPnl(lot.executionPrice, execution, 1), 0) - entryFees() - exitFees()

  const isLong = () => open || lots.length > 0
  const contracts = () => lots.length

  const avgEntry = () => {
    if (lots.length === 0) return 0
    return lots.reduce((s, l) => s + l.executionPrice, 0) / lots.length
  }

  const closedStats = () => {
    const { rounds, wins, losses, winPnlSum, lossPnlSum } = totals
    return {
      rounds,
      wins,
      losses,
      winRate: rounds > 0 ? Math.round(wins / rounds * 10000) / 100 : null,
      avgWin: round2(wins > 0 ? winPnlSum / wins : 0),
      avgLoss: round2(losses > 0 ? lossPnlSum / losses : 0),
    }
  }

  /**
   * @param {number} [markPrice]
   * @param {{includeHistory?: boolean}} [options]
   */
  const snapshot = (markPrice, { includeHistory = true } = {}) => {
    const n = contracts()
    const markAvailable = Number.isFinite(markPrice) && markPrice > 0
    const unrealized = markAvailable ? netAt(executionAt(markPrice, -1)) : 0
    const stats = closedStats()
    return {
      contracts: n,
      contractSizeBtc: PERP_CONTRACT_SIZE_BTC,
      btcSize: round8(n * PERP_CONTRACT_SIZE_BTC),
      avgEntry: n > 0 ? round2(avgEntry()) : 0,
      realizedPnl: round2(realizedPnl),
      unrealizedPnl: round2(unrealized),
      totalPnl: round2(realizedPnl + unrealized),
      markAvailable,
      feePerContract,
      slippageBps,
      hasLegacyRealizedPnl,
      maxContracts,
      lastSide,
      ...stats,
      bySource: roundBySourceNet(totals.bySource),
      ...(includeHistory ? {
        lots: lots.map(cloneLot),
        closedTrades: closedTrades.slice(-50),
      } : {}),
    }
  }

  /**
   * The action for a published type given this book.
   * @param {string} type
   * @returns {'OPEN'|'HOLD'|'CLOSE'}
   */
  const actionFor = (type) => resolveAction(type, isLong())

  /**
   * Apply a published engine type at `price`. Single-lot: BUY while already
   * long is HOLD (no fill); NO_TRADE_ZONE while long is HOLD (keeps the open
   * contract until a genuine SELL/STRONG_SELL or post-zone NEUTRAL closes it).
   * @param {string} type - BUY / STRONG_BUY / NEUTRAL / SELL / STRONG_SELL / NO_TRADE_ZONE
   * @param {number} price
   * @param {number} [ts]
   * @param {string} [source] - Setup that published the type; recorded on the round it opens
   * @returns {{action: 'OPEN'|'HOLD'|'CLOSE', fill: Object|null, trade: Object|null}}
   */
  const applySignal = (type, price, ts = Date.now(), source) => {
    const action = actionFor(type)
    if (action === 'HOLD') {
      if (signalSide(type) === 'HOLD') lastSide = 'HOLD'
      return { action, fill: null, trade: null }
    }
    return applyFill(action, price, ts, source)
  }

  /**
   * Apply a single-lot paper fill (`OPEN` / `HOLD` / `CLOSE`).
   * @param {'OPEN'|'HOLD'|'CLOSE'} action
   * @param {number} price
   * @param {number} [ts]
   * @param {string} [source]
   * @returns {{action: 'OPEN'|'HOLD'|'CLOSE', fill: Object|null, trade: Object|null}}
   */
  const applyFill = (action, price, ts = Date.now(), source) => {
    if (action === 'HOLD') {
      lastSide = 'HOLD'
      return { action, fill: null, trade: null }
    }
    if (action === 'CLOSE') {
      // An unavailable mark cannot settle or discard an open position.
      if (!Number.isFinite(price) || price <= 0) return { action, fill: null, trade: null }
      lastSide = 'SELL'
      open = false
      if (lots.length === 0) {
        lots = []
        return { action, fill: null, trade: null }
      }
      const n = lots.length
      const avg = avgEntry()
      const executionPrice = executionAt(price, -1)
      const feeUsd = exitFees()
      const pnl = round2(netAt(executionPrice))
      const { openedBy } = lots[0]
      const trade = {
        ...(openedBy ? { openedBy } : {}),
        contracts: n,
        avgEntry: round2(avg),
        exitPrice: executionPrice,
        feesUsd: round8(entryFees() + feeUsd),
        pnl,
        openedAt: lots[0].entryTs,
        closedAt: ts,
        contractSizeBtc: PERP_CONTRACT_SIZE_BTC,
        btcSize: round8(n * PERP_CONTRACT_SIZE_BTC),
      }
      realizedPnl = round8(realizedPnl + pnl)
      closedTrades.push(trade)
      if (closedTrades.length > MAX_CLOSED_TRADES) closedTrades.splice(0, closedTrades.length - MAX_CLOSED_TRADES)
      addToTotals(totals, pnl, openedBy)
      lots = []
      return {
        action,
        fill: { side: 'sell', action, contracts: n, price, executionPrice, feeUsd, ts, pnl },
        trade,
      }
    }
    if (!Number.isFinite(price) || price <= 0) {
      return { action, fill: null, trade: null }
    }
    if (action === 'OPEN') {
      if (isLong()) return { action: 'HOLD', fill: null, trade: null }
      lastSide = 'BUY'
      open = true
      const executionPrice = executionAt(price, 1)
      lots.push(cloneLot({ entryPrice: price, executionPrice, entryFee: feePerContract, entryTs: ts, action, openedBy: source }))
      if (lots.length > maxContracts) maxContracts = lots.length
      return {
        action,
        fill: {
          side: 'buy',
          action,
          contracts: 1,
          price,
          executionPrice,
          feeUsd: feePerContract,
          ts,
          ...(source ? { openedBy: source } : {}),
        },
        trade: null,
      }
    }
    return { action, fill: null, trade: null }
  }

  /**
   * Replace book state (restart hydration).
   * @param {Object} [next]
   */
  const hydrate = (next = {}) => {
    lots = Array.isArray(next.lots) ? next.lots.filter(l => Number.isFinite(l?.entryPrice)).map(lot => ({
        ...cloneLot(lot),
        executionPrice: Number.isFinite(lot.executionPrice) ? lot.executionPrice : executionAt(lot.entryPrice, 1),
        entryFee: Number.isFinite(lot.entryFee) ? lot.entryFee : feePerContract,
      })) : []
    // Pre-contractSizeBtc state reported dollars as if a contract were 1 BTC.
    const previousContractSize = Number.isFinite(next.contractSizeBtc) && next.contractSizeBtc > 0
      ? next.contractSizeBtc
      : 1
    const pnlScale = PERP_CONTRACT_SIZE_BTC / previousContractSize
    realizedPnl = Number.isFinite(next.realizedPnl) ? next.realizedPnl * pnlScale : 0
    closedTrades = Array.isArray(next.closedTrades)
      ? next.closedTrades.map(trade => normalizeClosedTrade(trade, pnlScale))
      : []
    const saved = next.totals
    const count = (k) => Number.isInteger(saved?.[k]) && saved[k] >= 0
    if (count('rounds') && count('wins') && count('losses') && Number.isFinite(saved.winPnlSum) && Number.isFinite(saved.lossPnlSum)) {
      totals = { rounds: saved.rounds, wins: saved.wins, losses: saved.losses,
        winPnlSum: round8(saved.winPnlSum * pnlScale), lossPnlSum: round8(saved.lossPnlSum * pnlScale), bySource: {} }
      totals.bySource = hydrateBySource(saved.bySource, totals, pnlScale)
    } else {
      // State saved before lifetime totals existed: the retained trades are all the history there is.
      totals = emptyTotals()
      for (const t of closedTrades) addToTotals(totals, t.pnl, t.openedBy)
    }
    if (closedTrades.length > MAX_CLOSED_TRADES) closedTrades = closedTrades.slice(-MAX_CLOSED_TRADES)
    hasLegacyRealizedPnl = next.hasLegacyRealizedPnl === true ||
      (next.hasLegacyRealizedPnl == null && (realizedPnl !== 0 || closedTrades.some(t => !Number.isFinite(t.feesUsd))))
    maxContracts = Number.isFinite(next.maxContracts) ? next.maxContracts : lots.length
    lastSide = next.lastSide === 'BUY' || next.lastSide === 'SELL' || next.lastSide === 'HOLD'
      ? next.lastSide
      : (lots.length > 0 ? 'BUY' : 'HOLD')
    open = next.open === true || lots.length > 0
  }

  const serialize = () => ({
    contractSizeBtc: PERP_CONTRACT_SIZE_BTC,
    lots: lots.map(cloneLot),
    realizedPnl,
    hasLegacyRealizedPnl,
    closedTrades: closedTrades.slice(),
    totals: structuredClone(totals),
    maxContracts,
    lastSide,
    open: isLong(),
  })

  hydrate(initial)
  return {
    actionFor,
    applySignal,
    applyFill,
    snapshot,
    hydrate,
    serialize,
    isLong,
    contracts,
  }
}

module.exports = { createPerpBook, livePerpCosts }
