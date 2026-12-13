// @ts-check
/**
 * Delete one tracked manual trade (issue #3089): the undo for a paired import,
 * a recorded sell or a dismissed record. A pair's ledger link is cleared and
 * the record removed; fill rows are never deleted and no exchange order is
 * touched.
 */

const { STATUS } = require('./manual-trade-store');

const refuse = (error, statusCode = 409) => ({ success: false, statusCode, error });

/** @returns {string|null} Why the record must be kept, or null */
const removalRefusal = (trade) => {
  if (trade.status === STATUS.BUY_PENDING || trade.recoveryIntent) {
    return `Manual trade ${trade.id} has a recovery buy that may be pending on the exchange; use Check Status first`;
  }
  if (trade.tradeType === 'paired' || trade.status === STATUS.SELL_RECORDED || trade.status === STATUS.DISMISSED) return null;
  return `Manual trade ${trade.id} is ${trade.status}; only a pair, a recorded sell or a dismissed trade can be deleted`;
};

const isEngineBooked = (row) => row.bodyId || row.isBodyOwned || row.bodyBooked || row.bodyPnl != null || row.satellitePnl != null;

/**
 * @param {Object} deps
 * @param {Object} deps.store - Manual trade store for the fund
 * @param {() => Object} deps.getFillLedger - The fund's live fill ledger (read only for a pair)
 * @param {string} deps.tradeId
 * @returns {Promise<{success: boolean, statusCode?: number, error?: string, tradeId?: string}>}
 */
const removeManualTrade = async ({ store, getFillLedger, tradeId }) => {
  const missing = () => refuse(`Manual trade ${tradeId} not found`, 404);
  const found = store.getById(tradeId);
  if (!found) return missing();

  const remove = async () => {
    const trade = store.getById(tradeId);
    if (!trade) return missing();
    const refusal = removalRefusal(trade);
    if (refusal) return refuse(refusal);

    // Only a paired import links ledger rows. A recorded sell may name a sell
    // the engine booked itself, whose links are not this record's to clear.
    // The ledger is written first, so a crash between the two leaves a record
    // that can be deleted again; a failed store write puts the links back.
    let relink = () => {};
    if (trade.tradeType === 'paired') {
      const fillLedger = getFillLedger();
      if (fillLedger.getFillsForOrder(trade.sellOrderId).some(isEngineBooked)) {
        return refuse(`Sell order ${trade.sellOrderId} was booked by the engine since this pair was imported; it cannot be unpaired`);
      }
      relink = fillLedger.unlinkSell(trade.sellOrderId, trade.buyOrderId);
    }
    try {
      store.removeTrade(tradeId);
    } catch (err) {
      relink();
      throw err;
    }
    return { success: true, tradeId };
  };

  // Same order as a paired import (buy, then sell), so the two cannot deadlock.
  const underSellLock = () => (found.sellOrderId ? store.withSellLock(found.sellOrderId, remove) : remove());
  return found.tradeType === 'paired' ? store.withBuyLock(found.buyOrderId, underSellLock) : underSellLock();
};

module.exports = { removeManualTrade };
