// @ts-check
const { markIncomplete } = require('../base-adapter');

/** @typedef {'throw'|'incomplete'|'stop'} Policy */
/** @typedef {'malformed-page'|'missing-cursor'|'repeated-cursor'|'missing-has-next'|'page-budget'} StopReason */
/** @typedef {{reason: StopReason, cursor?: string}} PaginationFailure */

/** Validate opaque tokens without changing their value unless the endpoint trims them. */
const readOpaqueCursor = (value) => typeof value === 'string' && value.trim() ? value : '';

/**
 * Read Coinbase cursor pages. A strict false ends the scan even when a cursor is
 * echoed. For endpoints that accept a missing flag, the legacy terminal test
 * decides whether to finish or fall back to cursor validation.
 *
 * @param {(cursor: string) => Promise<any>} fetchPage
 * @param {object} options
 * @param {string} options.itemsKey
 * @param {number} options.maxPages
 * @param {Policy} options.onMissingCursor
 * @param {Policy} options.onMissingHasNext
 * @param {Policy} options.onBudget
 * @param {Policy} [options.onMalformedPage]
 * @param {Policy} [options.onRepeatedCursor]
 * @param {(value: unknown) => string} [options.readCursor]
 * @param {(hasNext: unknown, cursor: unknown, usableCursor: string) => boolean} [options.isLegacyLastPage]
 * @param {boolean} [options.allowMalformedHasNext]
 * @param {(item: any) => boolean} [options.findItem]
 * @param {(item: any) => boolean} [options.filterItem]
 * @param {(failure: PaginationFailure) => Error} [options.errorFor]
 * @returns {Promise<{items: any[], match?: any, stoppedAt?: StopReason}>}
 */
const paginateCursor = async (fetchPage, {
  itemsKey, maxPages, onMissingCursor, onMissingHasNext, onBudget,
  onMalformedPage = 'throw', onRepeatedCursor = 'throw',
  readCursor = readOpaqueCursor,
  isLegacyLastPage = (_hasNext, _cursor, usableCursor) => !usableCursor,
  allowMalformedHasNext = false,
  findItem, filterItem, errorFor = ({ reason }) => new Error(`Coinbase pagination failed: ${reason}`),
}) => {
  const items = [];
  const seenCursors = new Set();
  let cursor = '';

  /** @param {Policy} policy @param {PaginationFailure} failure */
  const stop = (policy, failure) => {
    if (policy === 'throw') throw errorFor(failure);
    if (policy === 'incomplete') markIncomplete(items, failure.reason);
    return { items, stoppedAt: failure.reason };
  };

  for (let page = 0; page < maxPages; page++) {
    const data = await fetchPage(cursor);
    const rows = data?.[itemsKey];
    if (!Array.isArray(rows) || rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))) {
      return stop(onMalformedPage, { reason: 'malformed-page' });
    }

    const { has_next: hasNext, cursor: rawCursor } = data;
    const nextCursor = hasNext === false ? '' : readCursor(rawCursor);
    let lastPage = hasNext === false;
    if (typeof hasNext !== 'boolean') {
      if (onMissingHasNext !== 'stop') {
        // Retain usable rows when the continuation flag is invalid.
        items.push(...rows);
        return stop(onMissingHasNext, { reason: 'missing-has-next' });
      }
      if (hasNext !== undefined && !allowMalformedHasNext) {
        return stop(onMalformedPage, { reason: 'malformed-page' });
      }
      lastPage = isLegacyLastPage(hasNext, rawCursor, nextCursor);
    }

    if (filterItem) items.push(...rows.filter(filterItem));
    else if (!findItem) items.push(...rows);
    if (!lastPage && seenCursors.has(nextCursor)) {
      return stop(onRepeatedCursor, { reason: 'repeated-cursor', cursor: nextCursor });
    }
    const match = findItem && rows.find(findItem);
    if (match) return { items, match };
    if (lastPage) return { items };
    if (!nextCursor) return stop(onMissingCursor, { reason: 'missing-cursor' });
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  return stop(onBudget, { reason: 'page-budget' });
};

module.exports = { paginateCursor };
