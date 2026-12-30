// @ts-check
/**
 * Server-side formatting and query parsing for regime fill exports (CSV/JSON).
 * Escapes CSV fields per RFC 4180 and neutralizes spreadsheet formula prefixes
 * on string ID/text fields.
 */

const { parseFillsQuery } = require('./transactions-regime-query');

const EXPORT_FORMATS = new Set(['csv', 'json']);
const FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;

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
 * Neutralize spreadsheet formula prefixes (`=`, `+`, `-`, `@`, tab, CR) on
 * string fields so spreadsheet applications do not evaluate IDs as formulas.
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
  return Number.isFinite(Number(value)) ? String(value) : '';
}

/**
 * Format a fill timestamp as an ISO 8601 UTC string for CSV export.
 * @param {unknown} timestamp
 * @returns {string}
 */
function formatCsvTimestamp(timestamp) {
  if (timestamp === null || timestamp === undefined) return '';
  const ms = typeof timestamp === 'number' ? timestamp : Date.parse(String(timestamp));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : neutralizeCsvFormula(timestamp);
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
    pageSize: 100,
    side: input.side,
    cycle: input.cycle,
    search: input.search,
    from: input.from,
    to: input.to,
    sortField: input.sortField,
    sortDir: input.sortDir,
    cycleOptionsPaged: true,
    cycleLimit: 1,
  });
  if (parsed.success === false) return parsed;
  const baseQuery = {
    paged: true,
    pageSize: 100,
    side: parsed.side,
    cycle: parsed.cycle,
    sortField: parsed.sortField,
    sortDir: parsed.sortDir,
    cycleOptionsPaged: true,
    cycleLimit: 1,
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

module.exports = {
  CSV_COLUMNS,
  CSV_HEADER_LINE,
  neutralizeCsvFormula,
  escapeCsvField,
  formatFillCsvRow,
  parseExportQuery,
  buildExportFilename,
};
