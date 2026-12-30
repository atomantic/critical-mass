// @ts-check
/**
 * AI provider security policy.
 *
 * Pure helpers shared by the owned AI provider/run routes, Sentinel and
 * UpDown: secret redaction for provider JSON, provider URL validation and a
 * fetch wrapper that bounds redirects and response bodies.
 */

const { BoundedFetchEndpointError, checkHttpUrl, createBoundedFetch } = require('../bounded-fetch');

const REDACTED = '[REDACTED]';
const SECRET_KEYS = /(api[-_]?key|authorization|credential|password|private[-_]?key|secret|token)$/i;
const MAX_RESPONSE_BYTES = 20 * 1024 * 1024;

/**
 * Remove configured credentials and recognizable tokens from diagnostics.
 * @param {unknown} text
 * @param {unknown[]} [secrets]
 */
const scrubSecretText = (text, secrets = []) => {
  if (typeof text !== 'string') return '';
  let scrubbed = text;
  const literals = secrets.flatMap((secret) => typeof secret === 'string' && secret.length >= 4
    ? [secret, JSON.stringify(secret).slice(1, -1)]
    : []);
  if (literals.length) {
    const pattern = [...new Set([REDACTED, ...literals])]
      .sort((a, b) => b.length - a.length)
      .map((literal) => literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('|');
    scrubbed = text.replace(new RegExp(pattern, 'g'), REDACTED);
  }
  // Preserve the authorization scheme and delimiters around the token in JSON or quoted text.
  return scrubbed
    .replace(/\b(Bearer(?:\s|\\[tnr])+)[^\s"'<>\\,;}]+/gi, `$1${REDACTED}`)
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, REDACTED);
};

// A V8 frame line is `at [async|new] <name> (<location>)` or a bare `at <location>`. A location
// ends in `:line[:col]`, or is `<anonymous>`, `native` or `index N`; a bare location must also
// contain a path separator, so `at 12:30` or `at localhost:8080` is ordinary message text.
// Each check is a single end-anchored scan of one line, so long lines cannot backtrack.
const LINE_COLUMN_SUFFIX = /:\d+(?::\d+)?$/;

/**
 * @param {string} location
 * @param {{ bare: boolean }} options - `bare` when the location is not inside parentheses
 */
const isFrameLocation = (location, { bare }) => {
  if (location === '<anonymous>' || location === 'native' || /^index \d+$/.test(location)) return !bare;
  const suffix = location.match(LINE_COLUMN_SUFFIX);
  if (!suffix) return false;
  return !bare || /[/\\]/.test(location.slice(0, suffix.index));
};

/** @param {string} line */
const isStackFrameLine = (line) => {
  const body = line.trim();
  if (!body.startsWith('at ')) return false;
  const rest = body.slice(3).trim().replace(/^(?:async|new)\s+/, '');
  if (rest === '<anonymous>' || rest === 'native') return true;
  if (!rest.endsWith(')')) return isFrameLocation(rest, { bare: true });
  const open = rest.lastIndexOf('(');
  return open >= 0 && isFrameLocation(rest.slice(open + 1, -1), { bare: false });
};

/**
 * Drop V8 stack frames from an error message, from the first frame line to the end, keeping the
 * message's own lines. Non-strings yield ''.
 * @param {unknown} text
 */
const stripStackFrames = (text) => {
  if (typeof text !== 'string') return '';
  const lines = text.split('\n');
  const frame = lines.findIndex((line, index) => index > 0 && isStackFrameLine(line));
  return frame < 0 ? text : lines.slice(0, frame).join('\n').replace(/\r$/, '');
};

/**
 * Remove complete reasoning blocks, preserving any unmatched opening tag.
 * @param {unknown} text
 */
const stripThinkBlocks = (text) => {
  if (typeof text !== 'string') return '';

  const open = '<think>';
  const close = '</think>';
  const parts = [];
  let offset = 0;
  for (;;) {
    const start = text.indexOf(open, offset);
    if (start === -1) break;
    const end = text.indexOf(close, start + open.length);
    // No later opening tag can have a closing tag either.
    if (end === -1) break;
    if (start > offset) parts.push(text.slice(offset, start));
    offset = end + close.length;
  }
  if (offset === 0) return text;
  parts.push(text.slice(offset));
  return parts.join('');
};

/**
 * Slice from the first opening brace to the last closing brace.
 * @param {unknown} text
 */
const extractJsonObject = (text) => {
  if (typeof text !== 'string') return null;
  const start = text.indexOf('{');
  if (start === -1) return null;
  const end = text.lastIndexOf('}');
  return end > start ? text.slice(start, end + 1) : null;
};

/**
 * Replace secret-looking values (and declared secretEnvVars) with REDACTED.
 * @param {any} value
 * @returns {any}
 */
const redactSecrets = (value) => {
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (!value || typeof value !== 'object') return value;
  const declaredSecrets = new Set(Array.isArray(value.secretEnvVars) ? value.secretEnvVars : []);
  return Object.fromEntries(Object.entries(value).map(([key, nested]) => [
    key,
    key === 'envVars' && nested && typeof nested === 'object'
      ? Object.fromEntries(Object.entries(nested).map(([envKey, envValue]) => [
        envKey,
        (declaredSecrets.has(envKey) || SECRET_KEYS.test(envKey)) && envValue ? REDACTED : redactSecrets(envValue),
      ]))
      : SECRET_KEYS.test(key) && nested ? REDACTED : redactSecrets(nested),
  ]));
};

/**
 * Put stored values back wherever a client echoed REDACTED.
 * @param {any} incoming
 * @param {any} existing
 * @returns {any}
 */
const restoreRedactedValues = (incoming, existing) => {
  if (incoming === REDACTED) return existing;
  if (Array.isArray(incoming)) return incoming.map((value, index) => restoreRedactedValues(value, existing?.[index]));
  if (!incoming || typeof incoming !== 'object') return incoming;
  return Object.fromEntries(Object.entries(incoming).map(([key, value]) => [
    key,
    restoreRedactedValues(value, existing?.[key]),
  ]));
};

/**
 * Why a provider may not be stored or contacted, or null when it may.
 * @param {any} provider
 * @returns {string | null}
 */
const validateProvider = (provider) => {
  if (provider?.type === 'cli') return 'CLI providers are not supported; configure an API provider';
  if (provider?.type !== 'api') return 'Provider type must be api';
  const endpoint = typeof provider.endpoint === 'string' ? URL.parse(provider.endpoint) : null;
  if (!endpoint) return 'Provider endpoint must be a valid URL';
  const error = checkHttpUrl(endpoint);
  return error ? `Provider endpoint ${error}` : null;
};

/**
 * Provider requests: manual redirects (Authorization dropped cross-origin) and
 * a bounded response body. Local endpoints such as Ollama are allowed.
 * @param {typeof fetch} [fetchImpl]
 */
const createProviderFetch = (fetchImpl) => createBoundedFetch(fetchImpl, {
  label: 'AI provider',
  maxResponseBytes: MAX_RESPONSE_BYTES,
});

module.exports = {
  AiEndpointError: BoundedFetchEndpointError,
  MAX_RESPONSE_BYTES,
  REDACTED,
  createProviderFetch,
  extractJsonObject,
  redactSecrets,
  restoreRedactedValues,
  scrubSecretText,
  stripStackFrames,
  stripThinkBlocks,
  validateProvider,
};
