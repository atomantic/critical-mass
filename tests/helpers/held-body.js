// @ts-check

let count = 0;

/**
 * An open body holding one buy, as the engine saves it.
 * @param {number} usdc - What the buy cost, fees included
 * @param {number} filledAt
 * @param {number} [soldShare] - The part of it earlier sales took, 0 to 1
 */
const heldBody = (usdc, filledAt, soldShare = 0) => {
  const orderId = `held-${++count}`;
  return /** @type {any} */ ({
    id: `body-${orderId}`, tier: 'satellite', assetQty: 1 - soldShare, costBasis: usdc * (1 - soldShare), avgPrice: usdc,
    tpOrderId: null, tpPrice: 0, assetOnOrder: 0, createdAt: filledAt, lastMergedAt: filledAt, sourceOrderIds: [orderId], mergeCount: 0,
    buyOrders: [{ orderId, price: usdc, assetQty: 1, sizeUsdc: usdc, filledAt, consumedQty: soldShare }],
  });
};

module.exports = { heldBody };
