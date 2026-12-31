// @ts-check
/**
 * Server-side formatting and query parsing for regime fill exports (CSV/JSON).
 * Escapes CSV fields per RFC 4180 and neutralizes spreadsheet formula prefixes
 * on string ID/text fields.
 */

const { EXPORT_PAGE_SIZE, parseFillsQuery } = require('./transactions-regime-query');

const EXPORT_FORMATS = new Set(['csv', 'json']);
const FORMULA_PREFIX_RE = /^(?:[\t\r\n]|[\s]*[=+\-@])/;

const CSV_COLUMNS = [
  'timestamp',
  'orderId',
  'tradeId',
  'cycleId',
  'side',
  'size',
  'price',
  'quoteAmount',
  'fee',
  'feeAsset',
  'holdbackAsset',
  'holdbackValue',
  'pnl',
];

/**
 * Neutralize spreadsheet formula prefixes (`=`, `+`, `-`, `@`, including after
 * leading whitespace, plus leading tab/CR/LF) on string fields so spreadsheet
 * applications do not evaluate text cells as formulas.
 * @param {unknown} value
 * @returns {string}
 */
function neutralizeCsvFormula(value) {
  if (value === null || value === undefined) return '';
  const text = String(value);
  return FORMULA_PREFIX_RE.test(text) ? `'${text}` : text;
}

/**
 * Escape a single CSV cell according to RFC 4180.
 * @param {unknown} value
 * @returns {string}
 */
function escapeCsvField(value) {
  if (value === null || value === undefined) return '';
  const text = String(value);
  if (text.includes('"') || text.includes(',') || text.includes('\r') || text.includes('\n')) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

/**
 * Format a numeric value for CSV without formula-prefix mangling (negative
 * numbers remain valid numeric cells in spreadsheets).
 * @param {unknown} value
 * @returns {string}
 */
function formatCsvNumber(value) {
  if (value === null || value === undefined) return '';
  const num = typeof value === 'number'
    ? value
    : (typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN);
  return Number.isFinite(num) ? String(num) : '';
}

/**
 * Format a fill timestamp as an ISO 8601 UTC string for CSV export.
 * Guards actual Date validity so out-of-range legacy numbers (e.g. `1e20`)
 * never throw mid-export.
 * @param {unknown} timestamp
 * @returns {string}
 */
function formatCsvTimestamp(timestamp) {
  if (timestamp === null || timestamp === undefined) return '';
  const ms = typeof timestamp === 'number' ? timestamp : Date.parse(String(timestamp));
  if (Number.isFinite(ms)) {
    const date = new Date(ms);
    if (Number.isFinite(date.getTime())) {
      return date.toISOString();
    }
  }
  return neutralizeCsvFormula(timestamp);
}

const CSV_HEADER_LINE = `${CSV_COLUMNS.join(',')}\r\n`;

/**
 * Format one projected fill row as an RFC 4180 CSV line ending with CRLF.
 * @param {Record<string, unknown>} row
 * @returns {string}
 */
function formatFillCsvRow(row) {
  const quoteAmount = row.quoteAmount !== undefined && row.quoteAmount !== null
    ? row.quoteAmount
    : (Number.isFinite(Number(row.size)) && Number.isFinite(Number(row.price))
      ? Number(row.size) * Number(row.price)
      : '');
  const fee = row.netFee ?? row.fee ?? 0;
  const cells = [
    escapeCsvField(formatCsvTimestamp(row.timestamp)),
    escapeCsvField(neutralizeCsvFormula(row.orderId ?? '')),
    escapeCsvField(neutralizeCsvFormula(row.tradeId ?? '')),
    escapeCsvField(neutralizeCsvFormula(row.cycleId || 'current')),
    escapeCsvField(neutralizeCsvFormula(row.side ?? '')),
    escapeCsvField(formatCsvNumber(row.size)),
    escapeCsvField(formatCsvNumber(row.price)),
    escapeCsvField(formatCsvNumber(quoteAmount)),
    escapeCsvField(formatCsvNumber(fee)),
    escapeCsvField(neutralizeCsvFormula(row.feeAsset ?? '')),
    escapeCsvField(formatCsvNumber(row.holdbackAsset)),
    escapeCsvField(formatCsvNumber(row.holdbackValue)),
    escapeCsvField(formatCsvNumber(row.pnl)),
  ];
  return `${cells.join(',')}\r\n`;
}

/**
 * Parse and validate query parameters for `GET /api/:exchange/regime/fills/export`.
 * @param {Record<string, unknown>} [input]
 * @returns {{success: false, statusCode: number, error: string} | {
 *   success?: true,
 *   format: 'csv' | 'json',
 *   baseQuery: Record<string, unknown>,
 *   filters: {side: string, cycle: string, search: string, from: string | null, to: string | null, sortField: string, sortDir: string}
 * }}
 */
function parseExportQuery(input = {}) {
  const rawFormat = input.format === undefined ? 'csv' : input.format;
  if (typeof rawFormat !== 'string' || !EXPORT_FORMATS.has(rawFormat.toLowerCase())) {
    return { success: false, statusCode: 400, error: 'format must be csv or json' };
  }
  const format = /** @type {'csv' | 'json'} */ (rawFormat.toLowerCase());
  const parsed = parseFillsQuery({
    paged: true,
    page: 0,
    pageSize: EXPORT_PAGE_SIZE,
    exportMode: true,
    side: input.side,
    cycle: input.cycle,
    search: input.search,
    from: input.from,
    to: input.to,
    sortField: input.sortField,
    sortDir: input.sortDir,
  }, { maxPageSize: EXPORT_PAGE_SIZE, allowExportMode: true });
  if (parsed.success === false) return parsed;
  const baseQuery = {
    paged: true,
    pageSize: EXPORT_PAGE_SIZE,
    exportMode: true,
    side: parsed.side,
    cycle: parsed.cycle,
    sortField: parsed.sortField,
    sortDir: parsed.sortDir,
    ...(parsed.search ? { search: parsed.search } : {}),
    ...(parsed.from !== undefined ? { from: parsed.from } : {}),
    ...(parsed.to !== undefined ? { to: parsed.to } : {}),
  };
  const filters = {
    side: parsed.side,
    cycle: parsed.cycle,
    search: parsed.search,
    from: parsed.from ?? null,
    to: parsed.to ?? null,
    sortField: parsed.sortField,
    sortDir: parsed.sortDir,
  };
  return { format, baseQuery, filters };
}

/**
 * Build a safe download filename for a fund's transaction export.
 * @param {string} exchange
 * @param {string} pair
 * @param {'csv' | 'json'} format
 * @param {Date} [now]
 * @returns {string}
 */
function buildExportFilename(exchange, pair, format, now = new Date()) {
  const safeExchange = String(exchange || 'exchange').replace(/[^a-zA-Z0-9._-]/g, '_');
  const safePair = String(pair || 'fund').replace(/[^a-zA-Z0-9._-]/g, '_');
  const dateStamp = now.toISOString().slice(0, 10);
  return `transactions-${safeExchange}-${safePair}-${dateStamp}.${format}`;
}

/**
 * Resolve the single valuation price pinned to page 0 so multi-page exports
 * never mix live holdback prices across pages or diverge from page 0's summary.
 * Returns a positive number when a live price was active, `null` when no live
 * price was available, or `undefined` when no valuation price could be inferred.
 * @param {Array<Record<string, unknown>>} firstPageRows
 * @param {Record<string, unknown> | null} summary
 * @param {unknown} valuationPrice
 * @returns {number | null | undefined}
 */
function resolveExportValuationPrice(firstPageRows, summary, valuationPrice) {
  if (typeof valuationPrice === 'number' && Number.isFinite(valuationPrice) && valuationPrice > 0) {
    return valuationPrice;
  }
  if (valuationPrice === null) return null;
  const totalQty = typeof summary?.totalHoldbackBtc === 'number' ? summary.totalHoldbackBtc : NaN;
  const totalVal = summary?.totalHoldbackValue;
  if (Number.isFinite(totalQty) && totalQty !== 0) {
    if (typeof totalVal === 'number' && Number.isFinite(totalVal)) {
      const inferred = totalVal / totalQty;
      if (Number.isFinite(inferred) && inferred > 0) return inferred;
    }
    if (totalVal === null) return null;
  }
  for (const row of firstPageRows || []) {
    const qty = typeof row.holdbackAsset === 'number' ? row.holdbackAsset : NaN;
    if (!Number.isFinite(qty) || qty === 0) continue;
    if (typeof row.holdbackValue === 'number' && Number.isFinite(row.holdbackValue)) {
      const inferred = row.holdbackValue / qty;
      if (Number.isFinite(inferred) && inferred > 0) return inferred;
    }
    if (row.holdbackValue === null) return null;
  }
  return undefined;
}

/**
 * Compute holdback quote value for one quantity at a pinned valuation price.
 * @param {unknown} qty
 * @param {number | null} pinnedPrice
 * @returns {number | null}
 */
function computePinnedHoldbackValue(qty, pinnedPrice) {
  if (qty === null || qty === undefined) return null;
  if (qty === 0) return 0;
  return typeof pinnedPrice === 'number' && typeof qty === 'number' && Number.isFinite(qty)
    ? qty * pinnedPrice
    : null;
}

/**
 * Apply page 0's pinned valuation price to a single row from pages 1..N-1.
 * Avoids cloning rows whose `holdbackValue` already matches the pinned value.
 * @param {Record<string, unknown>} row
 * @param {number | null | undefined} pinnedPrice
 * @returns {Record<string, unknown>}
 */
function applyPinnedHoldbackToRow(row, pinnedPrice) {
  if (pinnedPrice === undefined || !Object.hasOwn(row, 'holdbackAsset')) return row;
  const nextValue = computePinnedHoldbackValue(row.holdbackAsset, pinnedPrice);
  if (row.holdbackValue === nextValue) return row;
  return { ...row, holdbackValue: nextValue };
}

/**
 * Apply page 0's pinned valuation price to all rows in one page.
 * @param {Array<Record<string, unknown>>} rows
 * @param {number | null | undefined} pinnedPrice
 * @returns {Array<Record<string, unknown>>}
 */
function pinExportPageHoldbackValuation(rows, pinnedPrice) {
  if (pinnedPrice === undefined) return rows;
  return rows.map(row => applyPinnedHoldbackToRow(row, pinnedPrice));
}

/**
 * Revalue holdback values on pages 1..N-1 using page 0's pinned valuation price
 * so every exported row matches page 0 and `summary.totalHoldbackValue`.
 * @param {Array<Array<Record<string, unknown>>>} pages
 * @param {Record<string, unknown> | null} summary
 * @param {unknown} valuationPrice
 * @returns {Array<Array<Record<string, unknown>>>}
 */
function pinExportHoldbackValuation(pages, summary, valuationPrice) {
  if (pages.length <= 1) return pages;
  const pinnedPrice = resolveExportValuationPrice(pages[0] || [], summary, valuationPrice);
  if (pinnedPrice === undefined) return pages;
  return pages.map((rows, pageIndex) => (
    pageIndex === 0 ? rows : pinExportPageHoldbackValuation(rows, pinnedPrice)
  ));
}

module.exports = {
  EXPORT_PAGE_SIZE,
  CSV_COLUMNS,
  CSV_HEADER_LINE,
  neutralizeCsvFormula,
  escapeCsvField,
  formatFillCsvRow,
  parseExportQuery,
  buildExportFilename,
  resolveExportValuationPrice,
  applyPinnedHoldbackToRow,
  pinExportPageHoldbackValuation,
  pinExportHoldbackValuation,
};
