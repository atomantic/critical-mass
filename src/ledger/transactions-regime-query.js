// Transaction rows are enriched lazily once per revision, using the complete
// ledger before filtering or paging. Aggregates share only the raw snapshot.
// This owner never writes ledger rows or persists trading state.
const { computeFillsWithPnL } = require('../../shared/transactions-regime-pnl.mjs');
const { sortFills, summarizeFills, paginate } = require('../../shared/transactions-regime-page.mjs');
const { aggregateRegimeFills } = require('../../shared/regime-fill-aggregates.mjs');
const { compareCycleIds, pairCycleFills } = require('../../shared/cycle-pairing.mjs');

// Page rows contain only table fields. Ledger ownership annotations and raw
// exchange records remain server-side; accounting still uses the full ledger.
const PAGE_FIELDS = ['tradeId', 'orderId', 'timestamp', 'cycleId', 'side', 'size', 'price', 'quoteAmount', 'fee', 'netFee', 'feeAsset', 'pnl', 'holdbackAsset', 'holdbackValue'];
const projectPageRow = row => Object.fromEntries(PAGE_FIELDS.filter(key => key in row).map(key => [key, row[key]]));

const DEFAULT_MAX_PAGE_SIZE = 100;
const EXPORT_PAGE_SIZE = 1000;
const SORT_FIELDS = new Set(['timestamp', 'cycleId', 'side', 'size', 'price', 'quoteAmount', 'fee', 'holdbackAsset', 'pnl']);
const ISO_DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:[Zz]|([+-])(\d{2}):(\d{2}))$/;

/**
 * Validate and parse an ISO 8601 date (`YYYY-MM-DD`) or timestamp string.
 * Returns epoch milliseconds, or `null` when malformed or out of calendar range.
 * @param {unknown} value
 * @param {boolean} endOfDay
 * @returns {number | null}
 */
function parseIsoBound(value, endOfDay) {
  if (typeof value !== 'string' || value.length > 64) return null;
  const dateOnly = ISO_DATE_ONLY_RE.exec(value);
  if (dateOnly) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    const probe = new Date(Date.UTC(year, month - 1, day));
    if (probe.getUTCFullYear() !== year || probe.getUTCMonth() + 1 !== month || probe.getUTCDate() !== day) {
      return null;
    }
    return endOfDay
      ? Date.UTC(year, month - 1, day, 23, 59, 59, 999)
      : Date.UTC(year, month - 1, day, 0, 0, 0, 0);
  }
  const dateTime = ISO_DATETIME_RE.exec(value);
  if (!dateTime) return null;
  const year = Number(dateTime[1]);
  const month = Number(dateTime[2]);
  const day = Number(dateTime[3]);
  const hour = Number(dateTime[4]);
  const minute = Number(dateTime[5]);
  const second = dateTime[6] === undefined ? 0 : Number(dateTime[6]);
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() + 1 !== month || probe.getUTCDate() !== day) {
    return null;
  }
  if (hour > 23 || minute > 59 || second > 59) return null;
  if (dateTime[7]) {
    const offHour = Number(dateTime[8]);
    const offMin = Number(dateTime[9]);
    if (offHour > 23 || offMin > 59) return null;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * A rejected query. Accepted queries leave `success` unset; it is typed as an
 * optional `true` because non-strict checking cannot narrow on an absent
 * (`undefined`) discriminant, while `success === false` narrows this union.
 * @typedef {{success: false, statusCode: number, error: string}} QueryRejection
 */
/**
 * @typedef {{cycleOptionsPaged: true, cycleOffset: number, cycleLimit: number, cycleSearch: string} |
 *   {cycleOptionsPaged?: false, cycleOffset?: never, cycleLimit?: never, cycleSearch?: never}} CycleOptions
 */
/**
 * @typedef {{success?: true,
 *   paged: true, page: number, pageSize: number, sortField: string, sortDir: string, side: string, cycle: string,
 *   search: string, from?: string, to?: string, fromMs?: number, toMs?: number,
 *   revision?: string, exportMode?: true} & CycleOptions} FillsQuery
 */
/**
 * @typedef {{maxPageSize?: number, allowExportMode?: boolean}} ParseFillsQueryOptions
 */
/**
 * @typedef {{success?: true, revision?: string}} AggregateQuery
 */
/** @param {string} error @returns {QueryRejection} */
const badQuery = error => ({ success: false, statusCode: 400, error });

/**
 * @param {Record<string, any>} [input]
 * @param {ParseFillsQueryOptions} [options]
 * @returns {QueryRejection | FillsQuery}
 */
function parseFillsQuery(input = {}, options = {}) {
  if (input.paged === undefined) return badQuery('paged=true required');
  if (input.paged !== 'true' && input.paged !== true) return badQuery('paged must be true');
  const integer = (value, fallback) => value === undefined ? fallback
    : (typeof value === 'string' && /^\d+$/.test(value)) || typeof value === 'number'
      ? Number(value) : NaN;
  const page = integer(input.page, 0);
  const pageSize = integer(input.pageSize, 100);
  if (!Number.isSafeInteger(page) || page < 0 || !Number.isSafeInteger(pageSize) || pageSize < 1) {
    return badQuery('page and pageSize must be nonnegative/positive integers');
  }
  const sortField = input.sortField ?? 'timestamp';
  const sortDir = input.sortDir ?? 'desc';
  const side = input.side ?? 'all';
  const cycle = input.cycle ?? 'all';
  if (!SORT_FIELDS.has(sortField) || !['asc', 'desc'].includes(sortDir) || !['all', 'buy', 'sell'].includes(side)
    || typeof cycle !== 'string' || !cycle || cycle.length > 200
    || (input.revision !== undefined && (typeof input.revision !== 'string' || input.revision.length > 100))) {
    return badQuery('Invalid fills sort, filter or revision');
  }
  if (input.search !== undefined && (typeof input.search !== 'string' || input.search.length > 200)) {
    return badQuery('search must be a string of at most 200 characters');
  }
  const search = input.search === undefined ? '' : input.search.trim();

  let from;
  let fromMs;
  if (input.from !== undefined && input.from !== '') {
    const parsedFrom = parseIsoBound(input.from, false);
    if (parsedFrom === null) return badQuery('from must be a valid ISO date or timestamp');
    from = input.from;
    fromMs = parsedFrom;
  }

  let to;
  let toMs;
  if (input.to !== undefined && input.to !== '') {
    const parsedTo = parseIsoBound(input.to, true);
    if (parsedTo === null) return badQuery('to must be a valid ISO date or timestamp');
    to = input.to;
    toMs = parsedTo;
  }

  if (fromMs !== undefined && toMs !== undefined && fromMs > toMs) {
    return badQuery('from must not be after to');
  }

  /** @type {CycleOptions} */
  let cycleOptions = {};
  if (input.cycleOptionsPaged !== undefined && ![true, false, 'true', 'false'].includes(input.cycleOptionsPaged)) {
    return badQuery('cycleOptionsPaged must be true or false');
  }
  if (input.cycleOptionsPaged === true || input.cycleOptionsPaged === 'true') {
    const cycleOffset = integer(input.cycleOffset, 0);
    const cycleLimit = integer(input.cycleLimit, 100);
    const cycleSearch = input.cycleSearch ?? '';
    if (!Number.isSafeInteger(cycleOffset) || cycleOffset < 0 || !Number.isSafeInteger(cycleLimit) || cycleLimit < 1
      || typeof cycleSearch !== 'string' || cycleSearch.length > 200) {
      return badQuery('Invalid cycle option offset, limit or search');
    }
    cycleOptions = { cycleOptionsPaged: true, cycleOffset, cycleLimit: Math.min(cycleLimit, 100), cycleSearch };
  }
  const rawMaxPageSize = options?.maxPageSize;
  const maxPageSize = typeof rawMaxPageSize === 'number' && Number.isSafeInteger(rawMaxPageSize) && rawMaxPageSize >= 1
    ? rawMaxPageSize
    : DEFAULT_MAX_PAGE_SIZE;
  const exportMode = options?.allowExportMode === true && input.exportMode === true;
  return {
    ...cycleOptions,
    paged: true,
    page,
    pageSize: Math.min(pageSize, maxPageSize),
    sortField,
    sortDir,
    side,
    cycle,
    search,
    ...(from !== undefined ? { from, fromMs } : {}),
    ...(to !== undefined ? { to, toMs } : {}),
    revision: input.revision,
    ...(exportMode ? { exportMode: true } : {}),
  };
}

// Conditional aggregate reads accept only an opaque, bounded ledger revision.
/** @returns {QueryRejection | AggregateQuery} */
function parseAggregateQuery(input = {}) {
  if (input.revision !== undefined && (typeof input.revision !== 'string' || !input.revision || input.revision.length > 100)) {
    return badQuery('Invalid aggregate revision');
  }
  return input.revision === undefined ? {} : { revision: input.revision };
}

function createTransactionsReadView(readFills, readRevision, baseCurrency = '', readPairing) {
  let snapshot;
  let recomputations = 0;
  const queries = new Map();
  const currentSnapshot = () => {
    const revision = readRevision();
    if (!snapshot || snapshot.revision !== revision) {
      snapshot = { revision, fills: readFills(), pairing: null, rows: null, cycleIds: null, aggregates: null };
      queries.clear();
      recomputations++;
    }
    return snapshot;
  };
  const getPairing = snap => {
    if (!snap.pairing) {
      snap.pairing = typeof readPairing === 'function'
        ? readPairing()
        : pairCycleFills(snap.fills, baseCurrency);
    }
    return snap.pairing;
  };
  return {
    query(input, currentPrice) {
      const exportMode = input?.exportMode === true;
      const query = parseFillsQuery(
        input,
        exportMode ? { maxPageSize: EXPORT_PAGE_SIZE, allowExportMode: true } : undefined,
      );
      if (query.success === false) return query;
      const revision = readRevision();
      if (query.revision !== undefined && query.revision !== revision) {
        return { success: false, statusCode: 409, code: 'STALE_FILL_REVISION', revision, error: 'Fill history changed; reload page one' };
      }
      currentSnapshot();
      if (!snapshot.rows) {
        const rows = computeFillsWithPnL(snapshot.fills, baseCurrency, getPairing(snapshot));
        snapshot.cycleIds = [...new Set(rows.map(row => row.cycleId || 'current'))].sort(compareCycleIds);
        snapshot.rows = rows;
      }
      const key = JSON.stringify([query.side, query.cycle, query.search, query.from ?? '', query.to ?? '', query.sortField, query.sortDir]);
      let result = queries.get(key);
      if (!result) {
        const needle = query.search ? query.search.toLowerCase() : '';
        const { fromMs, toMs } = query;
        const filtered = snapshot.rows.filter(row => {
          if (query.side !== 'all' && row.side !== query.side) return false;
          if (query.cycle !== 'all' && (row.cycleId || 'current') !== query.cycle) return false;
          if (needle) {
            const orderMatch = String(row.orderId ?? '').toLowerCase().includes(needle);
            const tradeMatch = String(row.tradeId ?? '').toLowerCase().includes(needle);
            if (!orderMatch && !tradeMatch) return false;
          }
          if (fromMs !== undefined || toMs !== undefined) {
            const ts = typeof row.timestamp === 'number' ? row.timestamp : Date.parse(String(row.timestamp ?? ''));
            if (!Number.isFinite(ts) || !Number.isFinite(new Date(ts).getTime())) return false;
            if (fromMs !== undefined && ts < fromMs) return false;
            if (toMs !== undefined && ts > toMs) return false;
          }
          return true;
        });
        result = { rows: sortFills(filtered, query.sortField, query.sortDir), summary: summarizeFills(filtered, baseCurrency) };
        // Bound retained sort/filter variants as well as the response rows.
        if (queries.size >= 8) queries.delete(queries.keys().next().value);
        queries.set(key, result);
      }
      const { rows, ...pageInfo } = paginate(result.rows, query.page, query.pageSize);
      let cycleIds = snapshot.cycleIds;
      let cycleOptions = {};
      if (query.exportMode) {
        cycleIds = [];
      } else if (query.cycleOptionsPaged) {
        // All/Current are fixed UI controls. Search only changes available
        // options, never the exact cycle filter or its accounting summary.
        const search = query.cycleSearch.toLowerCase();
        const matches = cycleIds.filter(id => id !== 'current' && id.toLowerCase().includes(search));
        const offset = Math.min(query.cycleOffset, Math.max(0, Math.ceil(matches.length / query.cycleLimit) - 1) * query.cycleLimit);
        cycleIds = matches.slice(offset, offset + query.cycleLimit);
        cycleOptions = { cycleOptionsInfo: { offset, limit: query.cycleLimit, total: matches.length,
          hasPrev: offset > 0, hasNext: offset + query.cycleLimit < matches.length } };
      }
      // Price can change without a ledger revision. Revalue only the bounded
      // page and the filtered total; keep the cached history price-independent.
      const valuationPrice = Number.isFinite(currentPrice) && currentPrice > 0 ? currentPrice : null;
      const valueOf = qty => qty == null ? null : qty === 0 ? 0
        : valuationPrice !== null ? qty * valuationPrice : null;
      const fills = rows.map(row => ({ ...projectPageRow(row), holdbackValue: valueOf(row.holdbackAsset) }));
      const summary = { ...result.summary, totalHoldbackValue: valueOf(result.summary.totalHoldbackBtc) };
      return { fills, pageInfo, summary, cycleIds: [...cycleIds], ...cycleOptions, revision, valuationPrice };
    },
    aggregates(input = {}) {
      const query = parseAggregateQuery(input);
      if (query.success === false) return query;
      const revision = readRevision();
      // Check at the ledger owner, before enrichment or IPC serialization.
      if (query.revision === revision) return { unchanged: true, revision };
      const current = currentSnapshot();
      if (!current.aggregates) current.aggregates = { ...aggregateRegimeFills(current.fills, baseCurrency, getPairing(current)), revision: current.revision };
      return current.aggregates;
    },
    getRecomputeCount: () => recomputations,
  };
}

module.exports = { EXPORT_PAGE_SIZE, parseFillsQuery, parseAggregateQuery, createTransactionsReadView };
