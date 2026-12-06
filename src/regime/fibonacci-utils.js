// @ts-check
/**
 * Fibonacci utilities:
 * - Fibonacci sequence lookup (ladder sizing)
 * - The legacy Fibonacci DCA state reader's sold-asset recovery
 */

/**
 * Pre-computed Fibonacci sequence (first 20 numbers)
 * Position 0 and 1 both return 1 (standard Fibonacci)
 * @type {number[]}
 */
const FIBONACCI = [1, 1, 2, 3, 5, 8, 13, 21, 34, 55, 89, 144, 233, 377, 610, 987, 1597, 2584, 4181, 6765];

/**
 * Get the Fibonacci number at a given position
 * @param {number} position - 0-indexed position in sequence
 * @returns {number} Fibonacci number at position
 */
const getFibonacciMultiplier = (position) => {
  if (position < 0) return 1;
  if (position >= FIBONACCI.length) {
    // Compute on-the-fly for positions beyond pre-computed
    let a = FIBONACCI[FIBONACCI.length - 2];
    let b = FIBONACCI[FIBONACCI.length - 1];
    for (let i = FIBONACCI.length; i <= position; i++) {
      const next = a + b;
      a = b;
      b = next;
    }
    return b;
  }
  return FIBONACCI[position];
};

/**
 * Asset the active Fibonacci sell's cycle already sold through earlier partial
 * sells, recovered from a state saved before fibCycleSoldAsset existed (issue
 * #1890). The legacy engine shrank each replacement by the partial of the sell
 * it replaced, so the saved coverage snapshot less pending holdback less the
 * outstanding remainder gives back that partial. A partial an earlier legacy
 * replacement already forgot left no persisted record and stays unrecoverable
 * here. No active sell, or no coverage snapshot (legacy fully-covered state),
 * means nothing sold; dust and negative remainders read as zero.
 * @param {Partial<import('../types').BotState> & {fibSellOrderCoveredAsset?: number, fibPendingHoldback?: number}} state
 *   Persisted Fibonacci fields, including the two legacy fields this recovers from
 * @returns {number} Asset already sold in the active cycle
 */
const getLegacyFibCycleSoldAsset = (state) => {
  if (!state.fibActiveSellOrderId || state.fibSellOrderCoveredAsset === undefined) return 0;
  const sold = state.fibSellOrderCoveredAsset - (state.fibPendingHoldback || 0) - (state.outstandingOrdersAsset || 0);
  return sold > 1e-8 ? sold : 0;
};

module.exports = {
  FIBONACCI,
  getFibonacciMultiplier,
  getLegacyFibCycleSoldAsset,
};
