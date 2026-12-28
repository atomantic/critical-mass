// @ts-check
/**
 * UpDown AI-vision client.
 *
 * Builds and sends the OpenAI-compatible vision request that extracts contract
 * fields from an UpDown screenshot, then parses and sanitizes the model reply.
 * Screenshots are processed from memory only and never persisted. No Express
 * dependency: the route validates the HTTP request and shapes the response.
 */

const { extractJsonObject, scrubSecretText, stripThinkBlocks } = require('../gateway/ai-security');
const { parseFiniteNumber } = require('../shared-utils');

const ALLOWED_EXTRACTED_KEYS = new Set([
  'screenType', 'currentPrice', 'direction', 'range', 'target', 'stop',
  'expiresIn', 'upPrice', 'downPrice', 'maxProfit', 'maxLoss',
  'contractPrice', 'contracts', 'maxProfitAmount', 'maxLossAmount',
  'youPay', 'priceToClose', 'unrealizedPnl', 'entryPrice', 'expiresOn',
]);

const EXTRACTED_NUMERIC_KEYS = new Set([
  'currentPrice', 'range', 'target', 'stop', 'upPrice', 'downPrice',
  'contractPrice', 'contracts', 'maxProfitAmount', 'maxLossAmount',
  'youPay', 'priceToClose', 'unrealizedPnl', 'entryPrice',
]);
const EXTRACTED_STRING_KEYS = new Set(['expiresIn', 'expiresOn', 'maxProfit', 'maxLoss']);
const EXTRACTED_SCREEN_TYPES = new Set(['select', 'order', 'position']);
const EXTRACTED_DIRECTIONS = new Set(['Up', 'Down']);

/**
 * Keep model-produced screenshot fields inside the types expected by the UI.
 * Invalid or unreadable values are represented as null, matching the prompt.
 * @param {unknown} value
 * @returns {Record<string, unknown>}
 */
const sanitizeExtractedFields = (value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};

  /** @type {Record<string, unknown>} */
  const extracted = {};
  for (const [key, raw] of Object.entries(value)) {
    if (!ALLOWED_EXTRACTED_KEYS.has(key)) continue;
    if (raw == null) {
      extracted[key] = null;
    } else if (EXTRACTED_NUMERIC_KEYS.has(key)) {
      const number = parseFiniteNumber(raw);
      extracted[key] = Number.isFinite(number) && (key === 'unrealizedPnl' || number > 0) ? number : null;
    } else if (EXTRACTED_STRING_KEYS.has(key)) {
      extracted[key] = typeof raw === 'string' && raw.length <= 64 ? raw : null;
    } else if (key === 'screenType') {
      extracted[key] = typeof raw === 'string' && EXTRACTED_SCREEN_TYPES.has(raw) ? raw : null;
    } else if (key === 'direction') {
      extracted[key] = typeof raw === 'string' && EXTRACTED_DIRECTIONS.has(raw) ? raw : null;
    }
  }
  return extracted;
};

const VISION_PROMPT = `You are analyzing a screenshot from the Crypto.com UpDown Bitcoin options trading interface.

First, identify which screen this is:
- "select" = Select UpDown Option screen (shows Up/Down buttons, Contract Range 500/2000, Target, Stop, Max Profit/Loss as strings like "+$419.50")
- "order" = Place Order / Order Confirmation screen (shows Contract Price, number of Contracts, Max Profit/Loss amounts, You Pay total, and a "Place Order" or confirmation button)
- "position" = Position Details screen (shows an open position with Entry Price, Price to Close, Unrealized P&L)

Extract fields relevant to the detected screen type and return ONLY valid JSON (no markdown, no explanation):

For "select" screen:
{
  "screenType": "select",
  "currentPrice": <number - current BTC price shown at top>,
  "direction": "<string - 'Up' or 'Down' - whichever button is highlighted/selected>",
  "range": <number - 500 or 2000 - whichever Contract Range option is selected>,
  "target": <number - the Target price>,
  "stop": <number - the Stop price>,
  "expiresIn": "<string - the 'Expires in' value, e.g. '6h 20m' or '6d 18h 52m'>",
  "upPrice": <number - the price shown under the Up button>,
  "downPrice": <number - the price shown under the Down button>,
  "maxProfit": "<string - e.g. '+$419.50'>",
  "maxLoss": "<string - e.g. '-$580.50'>"
}

For "order" screen:
{
  "screenType": "order",
  "direction": "<string - 'Up' or 'Down'>",
  "contractPrice": <number - the contract/entry price>,
  "contracts": <number - number of contracts>,
  "maxProfitAmount": <number - max profit as a number>,
  "maxLossAmount": <number - max loss as a number>,
  "youPay": <number - total cost>,
  "expiresIn": "<string - expiry value if shown, e.g. '6d 18h 52m'>",
  "target": <number - target price if shown>,
  "stop": <number - stop price if shown>,
  "range": <number - 500 or 2000 if shown>
}

For "position" screen:
{
  "screenType": "position",
  "direction": "<string - 'Up' or 'Down' - from the Up/Down badge or Position sign (+1=Up, -1=Down)>",
  "entryPrice": <number - the Average Entry Price>,
  "currentPrice": <number - Bitcoin price if shown>,
  "priceToClose": <number - Price to Close value>,
  "unrealizedPnl": <number - Unrealised PnL, negative if loss>,
  "contracts": <number - absolute number from Position field, e.g. +1 or -1 means 1>,
  "expiresIn": "<string - relative time remaining if shown, e.g. '6d 18h 42m'>",
  "expiresOn": "<string - absolute expiry date if shown, e.g. 'Feb 28, 2026 at 1:00:00 AM'>",
  "target": <number - target price if visible on chart or labels>,
  "range": <number - 500 or 2000, inferred from the price range in subtitle like '$67,000 - $69,000' = 2000>
}

If you cannot read a value, use null. Return ONLY the JSON object.`;

/**
 * Strip thinking blocks and markdown fences, then parse and sanitize the JSON
 * object slice in a model reply.
 * @param {unknown} aiResponse
 * @returns {Record<string, unknown>}
 * @throws {Error} when no JSON object is found or it fails to parse
 */
const parseExtractedResponse = (aiResponse) => {
  const cleaned = stripThinkBlocks(aiResponse).replace(/```json\s*/g, '').replace(/```\s*/g, '');
  const json = extractJsonObject(cleaned);
  if (json === null) throw new Error('No JSON object found');
  const raw = JSON.parse(json);

  // Sanitize key names and value types before the fields reach expiry
  // conversion or the operator-facing contract and position forms.
  return sanitizeExtractedFields(raw);
};

const NEW_YORK_TZ = 'America/New_York';
const NEW_YORK_PARTS_FMT = new Intl.DateTimeFormat('en-US', {
  timeZone: NEW_YORK_TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

const MONTH_INDEX = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
};

const EXPLICIT_TZ_RE = /(?:Z|UTC|GMT|[ECMP][DS]T|[+-]\d{2}:?\d{2})\s*$/i;
const ISO_WALL_RE = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(AM|PM))?)?$/i;
const MONTH_NAME_WALL_RE = /^([A-Za-z]+)\.?\s+(\d{1,2}),?\s+(\d{4})(?:[,\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(AM|PM))?)?$/i;

/**
 * Format an instant in America/New_York and interpret those wall-clock parts as UTC ms.
 * @param {number} ms
 * @returns {number}
 */
const nyWallClockAsUtcMs = (ms) => {
  const parts = NEW_YORK_PARTS_FMT.formatToParts(ms);
  /** @type {Record<string, number>} */
  const map = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = Number(p.value);
  }
  return Date.UTC(map.year, map.month - 1, map.day, map.hour, map.minute, map.second);
};

/**
 * Convert an America/New_York wall-clock date/time to UTC epoch milliseconds.
 * @param {{year: number, month: number, day: number, hour: number, minute: number, second: number}} parts
 * @returns {number}
 */
const newYorkWallClockToUtcMs = ({ year, month, day, hour, minute, second }) => {
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) {
    return NaN;
  }
  const utcGuess = Date.UTC(year, month - 1, day, hour, minute, second);
  const check = new Date(utcGuess);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() + 1 !== month || check.getUTCDate() !== day) {
    return NaN;
  }
  const first = utcGuess + (utcGuess - nyWallClockAsUtcMs(utcGuess));
  const resolved = first + (utcGuess - nyWallClockAsUtcMs(first));
  // Reject nonexistent wall-clock times in the spring-forward DST gap rather
  // than silently shifting them an hour earlier.
  if (nyWallClockAsUtcMs(resolved) !== utcGuess) return NaN;
  return resolved;
};

/**
 * Parse a screenshot `expiresOn` string into UTC epoch milliseconds.
 * Explicit timezone suffixes are respected verbatim; timezone-less strings
 * (such as "Feb 28, 2026 at 1:00:00 AM") are interpreted in America/New_York
 * so the result never depends on the server's local timezone.
 * @param {string} raw
 * @returns {number}
 */
const parseExpiresOn = (raw) => {
  const normalized = raw.trim().replace(/\s+at\s+/i, ' ');
  if (!normalized) return NaN;
  if (EXPLICIT_TZ_RE.test(normalized)) {
    return Date.parse(normalized);
  }
  let year; let month; let day; let hourStr; let minuteStr; let secondStr; let meridiem;
  const iso = normalized.match(ISO_WALL_RE);
  if (iso) {
    [, year, month, day, hourStr, minuteStr, secondStr, meridiem] = iso;
    year = Number(year);
    month = Number(month);
    day = Number(day);
  } else {
    const named = normalized.match(MONTH_NAME_WALL_RE);
    if (!named) return NaN;
    const [, monthName, dayStr, yearStr] = named;
    month = MONTH_INDEX[monthName.toLowerCase()];
    if (!month) return NaN;
    year = Number(yearStr);
    day = Number(dayStr);
    [, , , , hourStr, minuteStr, secondStr, meridiem] = named;
  }
  let hour = hourStr ? Number(hourStr) : 0;
  const minute = minuteStr ? Number(minuteStr) : 0;
  const second = secondStr ? Number(secondStr) : 0;
  if (meridiem) {
    if (hour < 1 || hour > 12) return NaN;
    const upper = meridiem.toUpperCase();
    if (upper === 'AM') hour = hour === 12 ? 0 : hour;
    else hour = hour === 12 ? 12 : hour + 12;
  }
  return newYorkWallClockToUtcMs({ year, month, day, hour, minute, second });
};

/**
 * Add `expiryMs` / `expiryISO` to the extracted fields from either the
 * relative "Expires in Xd Xh Ym" or absolute "Expires on Feb 28, 2026 at ..."
 * value. Mutates and returns `extracted`.
 * @param {Record<string, any>} extracted
 * @param {number} [now]
 * @returns {Record<string, any>}
 */
const applyExpiry = (extracted, now = Date.now()) => {
  if (typeof extracted.expiresIn === 'string' && extracted.expiresIn) {
    // Each unit is read on its own, anywhere in the text, so "in 6h 20m",
    // "6 hours 20 minutes" and "6H 20M" all work. The lookahead keeps a date
    // such as "28 Dec" from reading as 28 days. Any decimal or signed number
    // makes the whole text unreadable, so "20m" is not taken from "1.5h 20m".
    const text = extracted.expiresIn;
    // A unit that appears twice ("1h 2h") is ambiguous, so nothing is read.
    let repeated = false;
    const readUnit = pattern => {
      const matches = [...text.matchAll(pattern)];
      if (matches.length > 1) repeated = true;
      return matches.length ? Number(matches[0][1]) : null;
    };
    const days = readUnit(/(\d+)\s*(?:days?|d)(?![a-z])/gi);
    const hours = readUnit(/(\d+)\s*(?:hours?|hrs?|h)(?![a-z])/gi);
    const minutes = readUnit(/(\d+)\s*(?:minutes?|mins?|m)(?![a-z])/gi);
    const hasFractionSignOrChoice = /\.\d|[+-]\s*\d|\bor\b/i.test(text);
    if (!hasFractionSignOrChoice && !repeated && (days !== null || hours !== null || minutes !== null)) {
      const expiryMs = now + (days ?? 0) * 86400000 + (hours ?? 0) * 3600000 + (minutes ?? 0) * 60000;
      const expiryDate = new Date(expiryMs);
      if (Number.isFinite(expiryMs) && Number.isFinite(expiryDate.getTime())) {
        extracted.expiryMs = expiryMs;
        extracted.expiryISO = expiryDate.toISOString();
      }
    }
  }
  if (!extracted.expiryMs && typeof extracted.expiresOn === 'string' && extracted.expiresOn) {
    const ms = parseExpiresOn(extracted.expiresOn);
    if (Number.isFinite(ms)) {
      extracted.expiryMs = ms;
      extracted.expiryISO = new Date(ms).toISOString();
    }
  }
  return extracted;
};

/**
 * @typedef {{info: Function, warn: Function, error: Function}} VisionLogger
 * @typedef {{ok: true, extracted: Record<string, any>} | {ok: false, status: number, error: string, raw?: string}} VisionResult
 */

/**
 * @param {{providers: Pick<ReturnType<typeof import('../ai/provider-store').createProviderStore>, 'chat'>}} deps
 */
const createVisionClient = ({ providers }) => {
  /**
   * Send a screenshot to an OpenAI-compatible vision provider and return the
   * sanitized extracted fields, or an `{ ok:false, status, error }` the route
   * relays verbatim.
   * @param {{provider: Record<string, any>, providerId: string, model: string, imageBuffer: Buffer, mediaType: string, logger: VisionLogger}} args
   * @returns {Promise<VisionResult>}
   */
  const analyzeScreenshot = async ({ provider, providerId, model, imageBuffer, mediaType, logger }) => {
    const base64Image = imageBuffer.toString('base64');
    const messages = [{
      role: 'user',
      content: [
        { type: 'image_url', image_url: { url: `data:${mediaType};base64,${base64Image}` } },
        { type: 'text', text: VISION_PROMPT },
      ],
    }];

    logger.info(`ℹ️ 🤖 UpDown screenshot → ${providerId}/${model}`, {
      action: 'screenshot',
      provider: providerId,
      model,
    });
    const result = await providers.chat({ provider, model, messages, timeoutMs: provider.timeout || 120_000 });
    if (result.ok === false) {
      const { kind, error, status } = result;
      if (kind === 'config') {
        logger.warn(`⚠️ 🤖 UpDown screenshot rejected: unsafe endpoint for "${providerId}": ${error}`, {
          action: 'screenshot',
          provider: providerId,
          error,
        });
        return { ok: false, status: 400, error };
      }
      if (kind === 'http') {
        logger.error(`❌ 🤖 UpDown screenshot AI error: ${status}`, {
          action: 'screenshot',
          provider: providerId,
          model,
          status,
        });
        return { ok: false, status: 502, error: `AI provider returned ${status}: ${error.slice(0, 200)}` };
      }
      const endpointRejected = kind === 'endpoint';
      logger.error(`❌ 🤖 UpDown screenshot AI failed: ${error}`, {
        action: 'screenshot',
        provider: providerId,
        model,
        endpointRejected,
        error,
      });
      return { ok: false, status: 502, error: endpointRejected ? error : `AI request failed: ${error}` };
    }
    const aiResponse = result.content;

    let extracted;
    try {
      extracted = parseExtractedResponse(aiResponse);
    } catch (err) {
      logger.error(`❌ 🤖 UpDown screenshot parse failed`, {
        action: 'screenshot',
        provider: providerId,
        model,
        error: scrubSecretText(err.message, [provider.apiKey]),
      });
      return { ok: false, status: 422, error: 'AI returned unparseable response', raw: scrubSecretText(aiResponse, [provider.apiKey]).slice(0, 500) };
    }

    applyExpiry(extracted);

    logger.info(`ℹ️ 📸 UpDown screenshot extracted: screenType=${extracted.screenType} direction=${extracted.direction} target=${extracted.target} stop=${extracted.stop} range=${extracted.range}`, {
      action: 'screenshot',
      provider: providerId,
      model,
      screenType: extracted.screenType,
      direction: extracted.direction,
    });
    return { ok: true, extracted };
  };

  return { analyzeScreenshot };
};

module.exports = {
  createVisionClient,
  parseFiniteNumber,
  sanitizeExtractedFields,
  parseExtractedResponse,
  applyExpiry,
  VISION_PROMPT,
};
