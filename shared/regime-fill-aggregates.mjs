import { buyPairKey, sellPairKey, pairCycleFills, quoteOf, displayBuyKeysBySell, sumPairedSellsByCycle, compareCycleIds, isBodyOwnedFill, baseFeeCashflow, quoteFeeOf } from './cycle-pairing.mjs'

const MAX_CYCLES = 250
const MAX_POINTS = 500
const MAX_DETAIL_FILLS = 500
const MAX_OPEN_FILLS = 100
const FIELDS = [
  'tradeId', 'orderId', 'timestamp', 'filledAt', 'cycleId', 'side', 'size', 'price',
  'quoteAmount', 'fee', 'netFee', 'feeAsset', 'sellOrderId', 'bodyId', 'isBodyOwned', 'isSatellite',
  'bodyPnl', 'satellitePnl', 'bodyHoldbackAsset', 'satelliteHoldbackAsset',
  'bodyReservesSoldAsset', 'bodyCostBasis', 'satelliteCostBasis', 'duplicateTpNote',
  'untrackedSell', 'fillTimeMs', 'holdbackCostCharged',
]
const project = row => Object.fromEntries(FIELDS.filter(field => field in row).map(field => [field, row[field]]))
const cycleNumber = id => parseInt((id || '').replace('cycle-', ''), 10) || 0
const liveCycleNumber = id => /^cycle-(\d+)$/.test(id || '') ? Number(id.slice(6)) : -1
const time = row => {
  const value = row.timestamp || row.filledAt || 0
  if (typeof value === 'number') return value
  if (typeof value === 'string') return Number.isFinite(Number(value)) ? Number(value) : Date.parse(value) || 0
  return 0
}

// Runs only when createTransactionsReadView advances its ledger revision.
// Pairing remains owned by the shared cycle rules; this projection never
// mutates fill rows or trading state.
/**
 * @param {any[]} rows
 * @param {string} [baseCurrency]
 * @param {import('./cycle-pairing.mjs').CyclePairing} [precomputedPairing]
 */
export function aggregateRegimeFills(rows, baseCurrency = '', precomputedPairing = undefined) {
  const pairing = precomputedPairing || pairCycleFills(rows, baseCurrency)
  const cycles = new Map()
  const buysByKey = new Map()
  const sellsByOrder = new Map()
  const firstRowBySell = new Map()
  let buyCount = 0
  let sellCount = 0
  const buyOrderIds = new Set()
  const feesByGroup = new Map()
  let baseFees = 0
  for (const row of rows) {
    const id = row.cycleId || 'current'
    let cycle = cycles.get(id)
    if (!cycle) {
      cycle = { cycleId: id, entryCount: 0, exitCount: 0, totalBought: 0, totalSold: 0,
        totalCost: 0, totalProceeds: 0, soldProceeds: 0, totalPnl: 0, totalHoldback: 0,
        buyCount: 0, sellCount: 0, minTs: null, maxTs: null }
      cycles.set(id, cycle)
    }
    const fee = baseFeeCashflow(row, baseCurrency)
    if (fee !== 0) {
      baseFees += fee
      cycle.totalHoldback += fee
      const groupId = row.cycleId || 'unknown'
      feesByGroup.set(groupId, (feesByGroup.get(groupId) || 0) + fee)
    }
    const ts = time(row)
    if (ts > 0) {
      cycle.minTs = cycle.minTs == null ? ts : Math.min(cycle.minTs, ts)
      cycle.maxTs = cycle.maxTs == null ? ts : Math.max(cycle.maxTs, ts)
    }
    if (row.side === 'buy') {
      buyCount++
      buyOrderIds.add(row.orderId ?? row.tradeId ?? row)
      cycle.entryCount++
      cycle.totalBought += row.size || 0
      // Raw-fill total cost behind the Filled Orders cycle rows' average entry.
      // This per-cycle breakdown is distinct from paired realized P&L above.
      cycle.totalCost += quoteOf(row) + quoteFeeOf(row, baseCurrency)
      const key = buyPairKey(row)
      if (!buysByKey.has(key)) buysByKey.set(key, [])
      buysByKey.get(key).push(row)
    } else if (row.side === 'sell') {
      sellCount++
      cycle.exitCount++
      cycle.totalSold += row.size || 0
      cycle.totalProceeds += quoteOf(row) - quoteFeeOf(row, baseCurrency)
      const sellKey = sellPairKey(row)
      let orderSells = sellsByOrder.get(sellKey)
      if (!orderSells) {
        orderSells = []
        sellsByOrder.set(sellKey, orderSells)
        firstRowBySell.set(sellKey, row)
      }
      orderSells.push(row)
    }
  }

  // The existing chart dates each aggregated sell at its first partial fill.
  const firstSellTime = sell => time(firstRowBySell.get(sell.orderId) || {})
  const orderedSells = [...pairing.sells.values()].sort((a, b) => firstSellTime(a) - firstSellTime(b))
  const displayBuyKeys = displayBuyKeysBySell(pairing)
  // Per-cycle pnl, holdback and counts come from the one shared attribution
  // (the Recalculate preview rows read it too); this loop keeps only the
  // chart points and the per-group time ranges.
  const precomputed = { firstRowBySell, displayBuyKeys }
  const cycleTotals = sumPairedSellsByCycle(pairing, rows, row => row.cycleId || 'current', orderedSells, precomputed)
  const groupTotals = sumPairedSellsByCycle(pairing, rows, row => row.cycleId || 'unknown', orderedSells, precomputed)
  for (const [id, totals] of cycleTotals) {
    const cycle = cycles.get(id)
    if (!cycle) continue
    cycle.sellCount = totals.sells
    cycle.buyCount = totals.buys
    cycle.totalPnl = totals.pnl
    // Net proceeds of the sells behind totalPnl; minus totalPnl it is their cost.
    cycle.soldProceeds = totals.proceeds
    cycle.totalHoldback += totals.holdbackAsset
  }
  const fillCycleMap = new Map()
  for (const [id, totals] of groupTotals) {
    fillCycleMap.set(id, { cycleId: id, totalSize: totals.size, totalPnl: totals.pnl,
      totalHoldback: totals.holdbackAsset + (feesByGroup.get(id) || 0), buyCount: totals.buys, sellCount: totals.sells, minTs: null, maxTs: null })
  }
  let cumulative = 0
  const allPoints = []
  const updateGroupBounds = (group, list) => {
    if (!list) return
    for (let i = 0; i < list.length; i++) {
      const ts = time(list[i])
      if (ts > 0) {
        group.minTs = group.minTs == null ? ts : Math.min(group.minTs, ts)
        group.maxTs = group.maxTs == null ? ts : Math.max(group.maxTs, ts)
      }
    }
  }
  for (const sell of orderedSells) {
    const group = fillCycleMap.get(firstRowBySell.get(sell.orderId)?.cycleId || 'unknown')
    if (group) {
      updateGroupBounds(group, sellsByOrder.get(sell.orderId))
      const buyKeys = displayBuyKeys.get(sell.orderId)
      if (buyKeys) {
        for (let i = 0; i < buyKeys.length; i++) {
          updateGroupBounds(group, buysByKey.get(buyKeys[i]))
        }
      }
    }
    if (sell.pnl != null) {
      cumulative += sell.pnl
      allPoints.push({ timestamp: firstSellTime(sell), pnl: sell.pnl, cumulative })
    }
  }
  const pnlPoints = allPoints.length <= MAX_POINTS ? allPoints
    : Array.from({ length: MAX_POINTS }, (_, i) => allPoints[Math.floor(i * (allPoints.length - 1) / (MAX_POINTS - 1))])
  const sortedCycles = [...cycles.values()].sort((a, b) => compareCycleIds(a.cycleId, b.cycleId))
  const fillCycleGroups = [...fillCycleMap.values()].sort((a, b) => compareCycleIds(a.cycleId, b.cycleId))
  const latestCycleId = [...cycles.keys()].filter(id => id !== 'current')
    .sort((a, b) => cycleNumber(b) - cycleNumber(a))[0] || null

  // Details are deliberately a separate, bounded projection. Include buys
  // paired with recent sells even when their fill timestamps are much older.
  const detail = new Map()
  const add = (row, includeBuyKeys = false) => {
    if (detail.size >= MAX_DETAIL_FILLS) return
    const display = project(row)
    const paired = row.side === 'sell' ? pairing.sells.get(sellPairKey(row)) : null
    if (paired) {
      // The stamped pnl is final; flag it so a client that pairs these rows
      // again keeps it instead of pricing the sale a second time.
      if (paired.pnl != null) {
        display.bodyPnl = paired.pnl
        display.holdbackCostCharged = true
        // Keep the cost shown beside that pnl in step with it.
        if (paired.costBasis != null) display[display.bodyCostBasis == null && display.satelliteCostBasis != null ? 'satelliteCostBasis' : 'bodyCostBasis'] = paired.costBasis
      }
      display.bodyHoldbackAsset = paired.holdback
      display.bodyReservesSoldAsset = paired.reservesSold
      // The projection drops consumedBy, so the client cannot re-link buys.
      // Once per order and cycle: repeating the list on every partial bloats the
      // payload, and the client's cycle filter must not drop the only copy.
      if (includeBuyKeys) {
        display.buyKeys = displayBuyKeys.get(paired.orderId)
      }
    }
    detail.set(row, display)
  }
  for (const sell of [...orderedSells].reverse()) {
    const sellRows = sellsByOrder.get(sell.orderId) || []
    const linked = (displayBuyKeys.get(sell.orderId) || [])
      .flatMap(key => buysByKey.get(key) || [])
    if (detail.size + sellRows.length + linked.length > MAX_DETAIL_FILLS) {
      if (detail.size >= MAX_DETAIL_FILLS) break
      continue
    }
    const seenCycles = new Set()
    for (const row of sellRows) {
      const firstForCycle = !seenCycles.has(row.cycleId)
      if (firstForCycle) seenCycles.add(row.cycleId)
      add(row, firstForCycle)
    }
    for (const row of linked) add(row)
  }
  // Unpaired buys may appear as orphan rows in Filled Orders. The same bounded
  // rows also support the Open Orders relation index and live-core fallback.
  const openFills = []
  let openFillCount = 0
  const liveCycleId = [...cycles.keys()].filter(id => liveCycleNumber(id) >= 0)
    .sort((a, b) => liveCycleNumber(b) - liveCycleNumber(a))[0] || null
  const latestCoreSell = rows.reduce((latest, row) =>
    row.side === 'sell' && !isBodyOwnedFill(row) &&
    (!liveCycleId || !row.cycleId || row.cycleId === liveCycleId) && time(row) >= time(latest || {})
      ? row : latest, null)
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]
    if (row.side !== 'buy') continue
    const key = buyPairKey(row)
    const pairedBuy = pairing.buys.get(key)
    if (!pairedBuy || !(pairedBuy.openQty > 0)) continue
    if (!isBodyOwnedFill(row) && !pairedBuy.isBodyOwned && !row.sellOrderId && !pairedBuy.sellOrderId &&
      ((liveCycleId && row.cycleId && row.cycleId !== liveCycleId) || time(row) <= time(latestCoreSell || {}))) continue
    openFillCount++
    if (openFills.length < MAX_OPEN_FILLS) {
      openFills.push(project(row))
      add(row)
    }
  }
  if (latestCoreSell) openFills.push(project(latestCoreSell))
  return {
    fillCount: rows.length, buyCount, sellCount, buyOrderCount: buyOrderIds.size, sellOrderCount: pairing.sells.size,
    cycleCount: sortedCycles.length, cycles: sortedCycles.slice(0, MAX_CYCLES),
    cyclesTruncated: sortedCycles.length > MAX_CYCLES, latestCycleId,
    fillCycleCount: fillCycleGroups.length, fillCycleGroups: fillCycleGroups.slice(0, MAX_CYCLES),
    fillCyclesTruncated: fillCycleGroups.length > MAX_CYCLES,
    totalPnl: pairing.realizedPnL, totalHoldback: pairing.realizedAssetPnL + baseFees,
    pnlPoints, pnlPointsTruncated: allPoints.length > pnlPoints.length,
    detailFills: [...detail.values()], detailsTruncated: detail.size < rows.length,
    openFills, openFillsTruncated: openFillCount > MAX_OPEN_FILLS,
  }
}
