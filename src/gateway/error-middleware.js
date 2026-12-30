// @ts-check
/**
 * Centralized JSON error boundary (issue #530).
 *
 * Registered in src/gateway/gateway-app.js after every route registration, the static file
 * server, and the SPA catch-all, so it is Express's last-resort handler for
 * every rejection in the app — replacing Express's built-in final handler,
 * which responds with an HTML page containing the full stack trace (and the
 * install's filesystem path) whenever NODE_ENV isn't 'production'. Every
 * route that awaits throwing I/O without its own try/catch or `.catch()`
 * relies on Express 5 forwarding the rejected promise to this middleware via
 * `next(err)` — some routes do this explicitly via the `asyncRoute` wrapper
 * in src/routes/route-utils.js, and Express 5 also does it automatically for
 * a plain async handler/middleware, which is how the pre-auth `requireAuth`
 * 429 path (src/gateway/operator-auth.js) reaches here.
 *
 * Extracted into its own module (rather than inlined in the gateway body) so it can
 * be unit-tested directly — see tests/route-error-handling.test.js.
 */

const { createContextLogger } = require('../logger');
const { scrubSecretText, stripStackFrames } = require('./ai-security');

/**
 * The value when it is a usable HTTP error status (400-599) for our own
 * response. Guards against adapter/exchange errors whose `.status` carries a
 * different convention (e.g. the string 'network' or 'unknown' set by the
 * exchange adapters — see each src/adapters/<exchange>/api.js), which would otherwise crash
 * `res.status()` or produce a nonsensical code.
 * @param {unknown} value
 * @returns {number|undefined}
 */
const asHttpErrorStatus = (value) =>
  (typeof value === 'number' && Number.isInteger(value) && value >= 400 && value < 600 ? value : undefined);

const routeErrorLogger = createContextLogger({ module: 'server' });

/**
 * @param {(Error & { status?: unknown, statusCode?: unknown, type?: unknown, headers?: Record<string, string> })} err
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 */
const errorMiddleware = (err, req, res, next) => {
  if (res.headersSent) return next(err);

  const status = asHttpErrorStatus(err?.status) ?? asHttpErrorStatus(err?.statusCode) ?? 500;

  // Unexpected details are useful to the signed-in operator, but must not be
  // disclosed on errors raised before authentication succeeds. Never include
  // the stack: only the scrubbed message crosses the HTTP boundary.
  const authenticatedOperator = /** @type {any} */ (req).operator?.role === 'operator';
  // A malformed JSON body makes V8 quote the text around the error, which can
  // be a password or token. Replace the parser text and drop the stack.
  const malformedBody = err?.type === 'entity.parse.failed';
  const errMessage = malformedBody ? 'Request body is not valid JSON' : err?.message;
  // Scrubbed text is what leaves the process: the HTTP body and both log fields.
  const safeMessage = scrubSecretText(stripStackFrames(errMessage));
  const url = scrubSecretText(req.originalUrl);
  const message = status < 500
    ? (safeMessage || 'Request failed')
    : authenticatedOperator
      ? (safeMessage || 'Internal server error')
      : 'Internal server error';

  // Restores headers the throw site attached (e.g. Retry-After on the
  // operator-auth rate-limit path), which Express's default handler ignores.
  if (err?.headers && typeof err.headers === 'object') {
    for (const [key, value] of Object.entries(err.headers)) res.set(key, value);
  }

  routeErrorLogger.error(`❌ [${status}] ${req.method} ${url} → ${safeMessage}`, {
    action: 'route-error',
    method: req.method,
    url,
    status,
    stack: malformedBody || typeof err?.stack !== 'string' ? undefined : scrubSecretText(err.stack),
  });

  res.status(status).json({ success: false, error: message });
};

module.exports = { errorMiddleware };
