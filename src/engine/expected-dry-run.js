// @ts-check
/**
 * Shared validation and error-envelope helpers for the optional
 * `expectedDryRun` precondition across gateway routes, engine lifecycle
 * handlers, start supervision, and regime IPC handlers.
 *
 * Intentionally dependency-free so gateway routes do not pull in engine
 * runtime or maintenance modules.
 */

const EXPECTED_DRY_RUN_TYPE_ERROR = 'expectedDryRun must be a boolean';

/**
 * Parse and validate an optional `expectedDryRun` boolean precondition.
 * Treats `undefined` and `null` as absent.
 *
 * @param {unknown} raw
 * @returns {{ value: boolean | null, error: string | null }}
 */
const parseExpectedDryRun = (raw) => {
  if (raw === undefined || raw === null) return { value: null, error: null };
  if (typeof raw !== 'boolean') {
    return { value: null, error: EXPECTED_DRY_RUN_TYPE_ERROR };
  }
  return { value: raw, error: null };
};

/**
 * Build the standard 400 validation error envelope for an invalid `expectedDryRun`.
 *
 * @param {string} exchange
 * @param {string} pair
 * @param {string} [error]
 * @returns {{ success: false, statusCode: 400, exchange: string, pair: string, error: string }}
 */
const invalidExpectedDryRunResponse = (exchange, pair, error = EXPECTED_DRY_RUN_TYPE_ERROR) => ({
  success: false,
  statusCode: 400,
  exchange,
  pair,
  error,
});

/**
 * Build the standard 409 mode mismatch response envelope.
 * Any defined properties in `extra` (such as `status`) are included on the envelope.
 *
 * @param {string} exchange
 * @param {string} pair
 * @param {boolean} actualDryRun
 * @param {boolean} expectedDryRun
 * @param {Record<string, unknown>} [extra]
 * @returns {{ success: false, statusCode: 409, exchange: string, pair: string, error: string } & Record<string, unknown>}
 */
const modeMismatchResponse = (exchange, pair, actualDryRun, expectedDryRun, extra) => {
  /** @type {{ success: false, statusCode: 409, exchange: string, pair: string, error: string } & Record<string, unknown>} */
  const response = {
    success: false,
    statusCode: 409,
    exchange,
    pair,
    error: `Fund mode is ${actualDryRun ? 'Dry-Run' : 'Live'}, expected ${expectedDryRun ? 'Dry-Run' : 'Live'}`,
  };
  if (extra) {
    for (const [key, value] of Object.entries(extra)) {
      if (value !== undefined) response[key] = value;
    }
  }
  return response;
};

module.exports = {
  EXPECTED_DRY_RUN_TYPE_ERROR,
  parseExpectedDryRun,
  invalidExpectedDryRunResponse,
  modeMismatchResponse,
};
