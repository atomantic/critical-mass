// @ts-check
/**
 * The response fields supplied by a test transport. Individual fixtures can
 * model body-read failures or partial headers without opening a connection.
 * @typedef {Partial<Pick<Response, 'ok'|'status'|'statusText'|'url'|'redirected'>> & {
 *   headers?: Pick<Headers, 'get'>,
 *   json?: () => unknown,
 *   text?: () => string|Promise<string>,
 *   arrayBuffer?: () => ArrayBuffer|Promise<ArrayBuffer>
 * }} FetchFixtureResponse
 */

/**
 * @param {(url: string, options?: RequestInit) => FetchFixtureResponse|Response|Promise<FetchFixtureResponse|Response>} respond
 * @returns {typeof fetch}
 */
function fetchFixture(respond) {
  return async (input, options) => {
    const url = input instanceof Request ? input.url : String(input);
    // Keep omitted fields omitted. Some adapter tests deliberately simulate
    // missing metadata to exercise their fallback or retry behavior.
    return /** @type {Response} */ (await respond(url, options));
  };
}


/** @param {BodyInit|null|undefined} body */
function parseFixtureJson(body) {
  const assert = require('node:assert/strict');
  assert.ok(typeof body === 'string', 'Expected a JSON request body');
  return JSON.parse(body);
}

module.exports = { fetchFixture, parseFixtureJson };
