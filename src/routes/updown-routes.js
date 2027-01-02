// @ts-check
/**
 * UpDown Dashboard API Routes
 *
 * REST endpoints for the UpDown BTC perp-long signal dashboard.
 * Controls contract config, position tracking, signal engine lifecycle.
 */

const { createContextLogger } = require('../logger');
const { parsePaging, pagedEnvelope, sendValidationErrors, asyncRoute } = require('./route-utils');
const { readLastArchiveAsync } = require('../updown/source-switch');
const { validateConfigUpdate } = require('../schema-validate');
const { UPDOWN_CONFIG_SCHEMA } = require('../config/settings/updown');
const { stripImageMetadata } = require('../updown/image-metadata');
const { parseFiniteNumber, sanitizeExtractedFields } = require('../updown/vision-client');
const { TIMEFRAME_KEYS } = require('../storage/candle-aggregator');

const VALID_TIMEFRAME_KEYS = new Set(TIMEFRAME_KEYS);

/**
 * Context logger for the UpDown routes. UpDown is a single paper-traded BTC
 * perp book with no exchange behind it, so `route` carries the operator-facing
 * scope instead of exchange/pair.
 * @param {string} route - Express route pattern being served
 * @returns {{info: (message: string, data?: Object) => void, warn: (message: string, data?: Object) => void, error: (message: string, data?: Object) => void}} Context logger
 */
const updownRouteLogger = (route) => createContextLogger({
  module: 'updown-routes',
  route,
});

/** HTTP status of a refused price source switch; anything else is a 500. */
const SWITCH_REFUSAL_STATUS = {
  UPDOWN_UNKNOWN_SOURCE: 400,
  UPDOWN_SAME_SOURCE: 409,
  UPDOWN_SWITCH_BUSY: 409,
  UPDOWN_RESET_BUSY: 409,
  UPDOWN_MAINTENANCE: 409,
  UPDOWN_HELD: 409,
  UPDOWN_UNKNOWN_BOOK: 400,
  UPDOWN_BOOK_UNAVAILABLE: 503,
};

/**
 * Run a contract/position edit, answering 409 with the reason while UpDown is
 * held or switching sources. Other failures propagate.
 * @param {{status: (code: number) => any}} res
 * @param {() => void} edit
 * @returns {boolean} whether the edit ran
 */
const unlessHeld = (res, edit) => {
  try {
    edit();
    return true;
  } catch (err) {
    if (err?.code === 'UPDOWN_SWITCH_BUSY') {
      res.status(409).json({ success: false, error: err.message, code: err.code });
    } else if (err?.code === 'UPDOWN_HELD') {
      res.status(409).json({ success: false, error: err.message });
    } else {
      throw err;
    }
    return false;
  }
};

// Hard cap on the raw screenshot body read from the request stream. A
// screenshot is a single PNG/JPEG frame — 25MB is generous headroom while
// still bounding worst-case memory use per request (issue #215-B).
const MAX_SCREENSHOT_BYTES = 25 * 1024 * 1024;

/**
 * Operator-entered buy time ("Bought at"). Trades are logged after they close,
 * so the log time is not the entry — this is what the flush-setup calibration
 * needs to line up entries with the chart. Accepts ISO strings or epoch ms;
 * rejects unparseable and future times.
 * @param {unknown} value
 * @param {number} [now]
 * @returns {number|null|undefined} ms, null when invalid, undefined when absent
 */
const parseBoughtAt = (value, now = Date.now()) => {
  if (value == null || value === '') return undefined;
  const ms = typeof value === 'number' ? value : Date.parse(String(value));
  if (!Number.isFinite(ms) || ms > now + 60_000) return null;
  return ms;
};

const parseTradeDate = (value) => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const ms = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value;
};

const parseTradeTime = (value, now = Date.now()) => {
  if (value == null || value === '') return { absent: true };
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) || !parseTradeDate(value.slice(0, 10)))) return { error: true };
  const ms = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(ms) || Math.abs(ms) > 8.64e15 || ms > now) return { error: true };
  return { ms, iso: new Date(ms).toISOString() };
};

const validateTradeDescription = (body) => {
  if (body.date != null && !parseTradeDate(body.date)) return 'date must be a valid YYYY-MM-DD date';
  if (body.note != null && (typeof body.note !== 'string' || body.note.length > 500)) return 'note must be a string of at most 500 characters';
  if (body.direction != null && body.direction !== 'up' && body.direction !== 'down') return 'direction must be "up" or "down"';
  if (body.exitTime != null) {
    const time = parseTradeTime(body.exitTime);
    if (time.error || time.absent) return 'exitTime must be a valid time that is not in the future';
  }
  return null;
};

/**
 * Read a request body stream into a Buffer, aborting once `maxBytes` is
 * exceeded instead of buffering an unbounded amount of attacker-controlled
 * data into memory (issue #215-B: unbounded body read -> memory-exhaustion
 * DoS on the process that also runs the trade scheduler).
 * @param {AsyncIterable<Buffer|Uint8Array> & Pick<import('node:http').IncomingMessage, 'headers'>} req
 * @param {number} maxBytes
 * @returns {Promise<Buffer>}
 */
async function readBodyWithLimit(req, maxBytes) {
  const declaredLength = Number(req.headers['content-length']);
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    const err = /** @type {Error & {status?: number}} */ (new Error(`Request body exceeds maximum of ${maxBytes} bytes`));
    err.status = 413;
    throw err;
  }

  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      const err = /** @type {Error & {status?: number}} */ (new Error(`Request body exceeds maximum of ${maxBytes} bytes`));
      err.status = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * Parse an expiry value to a millisecond timestamp.
 * Accepts: number (ms), ISO string, or null.
 * @param {*} value
 * @returns {number | null}
 */
const parseExpiryToMs = (value) => {
  if (value == null) return null;
  if (typeof value === 'number' && value > 0) {
    // Detect a seconds-epoch passed where ms is expected: anything below ~1e12
    // is a timestamp before 2001 in ms, i.e. almost certainly seconds. Treating
    // a seconds value as ms yields a 1970 date → timeToExpiry=Infinity →
    // NO_TRADE_ZONE/warning silently disabled for the whole contract (issue #108).
    return value < 1e12 ? value * 1000 : value;
  }
  if (typeof value === 'string') {
    const ms = new Date(value).getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
};

/**
 * @param {import('./route-utils').RouteRegistrar} app
 * @param {{updownService: Object, tradeLog: ReturnType<typeof import('../updown/trade-log').createTradeLog>, visionClient: ReturnType<typeof import('../updown/vision-client').createVisionClient>, readScorecardAnalysis: ReturnType<typeof import('../updown/scorecard-journal-reader').createScorecardJournalReader>, upDipPaper?: any, upDipShadow?: any, upDipSwing?: any, upDipHeld?: any, appQuotes?: any, cryptocomCandles?: any, io?: any, DATA_DIR: string, providers: Pick<ReturnType<typeof import('../ai/provider-store').createProviderStore>, 'list' | 'get' | 'chat'> & Partial<Pick<ReturnType<typeof import('../ai/provider-store').createProviderStore>, 'listAsync'>>}} deps
 */
const registerUpdownRoutes = (app, deps) => {
  const {
    updownService,
    upDipPaper = null,
    upDipShadow = null,
    upDipSwing = null,
    upDipHeld = null,
    appQuotes = null,
    cryptocomCandles = null,
    io = null,
    tradeLog, visionClient, readScorecardAnalysis,
    DATA_DIR,
    providers,
  } = deps;
  const readVisionProviders = (read, fallback, route) => {
    try {
      return read();
    } catch (error) {
      // UpDown treats malformed provider JSON as an empty configuration.
      if (error.code !== 'ERR_INVALID_JSON') throw error;
      updownRouteLogger(route).error(error.message, { action: 'read-providers', error: error.message, code: error.code });
      return fallback;
    }
  };

  const readVisionProvidersAsync = async (read, fallback, route) => {
    try {
      return await read();
    } catch (error) {
      // UpDown treats malformed provider JSON as an empty configuration.
      if (error.code !== 'ERR_INVALID_JSON') throw error;
      updownRouteLogger(route).error(error.message, { action: 'read-providers', error: error.message, code: error.code });
      return fallback;
    }
  };

  // --- AI Vision: providers list ---
  app.get('/api/updown/providers', asyncRoute(async (req, res) => {
    const list = await readVisionProvidersAsync(
      async () => (providers.listAsync
        ? await providers.listAsync({ withStoredIds: true })
        : providers.list({ withStoredIds: true })).providers,
      [],
      '/api/updown/providers',
    );
    const result = list
      .filter((p) => p.type === 'api' && p.enabled)
      .map(({ id, name, models, defaultModel }) => ({ id, name: name || id, models: models || [], defaultModel }));
    res.json({ success: true, providers: result });
  }));

  // --- AI Vision: screenshot analysis ---
  app.post('/api/updown/screenshot', async (req, res) => {
    const logger = updownRouteLogger('/api/updown/screenshot');
    const { providerId, model } = req.query;
    if (typeof providerId !== 'string' || !providerId) return res.status(400).json({ success: false, error: 'providerId query param required' });

    // Read raw image body, capped to avoid unbounded memory growth (issue #215-B).
    let imageBuffer;
    try {
      imageBuffer = await readBodyWithLimit(req, MAX_SCREENSHOT_BYTES);
    } catch (err) {
      if (err.status === 413) {
        logger.warn(`⚠️ 📸 UpDown screenshot rejected: body exceeds ${MAX_SCREENSHOT_BYTES} bytes`, {
          action: 'screenshot',
          reason: 'body-too-large',
          maxBytes: MAX_SCREENSHOT_BYTES,
        });
        return res.status(413).json({ success: false, error: 'Image body too large' });
      }
      throw err;
    }
    if (!imageBuffer.length) return res.status(400).json({ success: false, error: 'Empty image body' });

    const contentType = (req.headers['content-type'] || 'image/png').split(';', 1)[0].trim().toLowerCase();
    if (!/^image\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(contentType)) {
      return res.status(400).json({ success: false, error: 'Unsupported image type. Use PNG, JPEG, WebP, or GIF.' });
    }
    const mediaType = contentType === 'image/jpg' ? 'image/jpeg' : contentType;

    // Load provider
    const provider = readVisionProviders(() => providers.get(providerId), null, '/api/updown/screenshot');
    if (!provider) return res.status(400).json({ success: false, error: `Provider "${providerId}" not found` });
    if (provider.type !== 'api') return res.status(400).json({ success: false, error: `Provider "${providerId}" is type "${provider.type}", need "api"` });
    if (!provider.enabled) return res.status(400).json({ success: false, error: `Provider "${providerId}" is disabled` });

    const selectedModel = typeof model === 'string' && model || provider.defaultModel;
    if (!selectedModel) return res.status(400).json({ success: false, error: `No model specified and provider has no defaultModel` });

    const strippedImage = stripImageMetadata(imageBuffer, mediaType);
    if (!strippedImage) {
      logger.warn('⚠️ 📸 UpDown could not strip screenshot metadata. Sending the original image.', {
        action: 'screenshot',
        contentType,
        sizeBytes: imageBuffer.length,
      });
    }

    const result = await visionClient.analyzeScreenshot({
      provider,
      providerId,
      model: selectedModel,
      imageBuffer: strippedImage ?? imageBuffer,
      mediaType,
      logger,
    });
    if (result.ok === false) {
      const payload = { success: false, error: result.error };
      if (result.raw !== undefined) payload.raw = result.raw;
      return res.status(result.status).json(payload);
    }
    res.json({ success: true, extracted: result.extracted });
  });

  // --- Scorecard Analysis (historical) ---

  app.get('/api/updown/scorecard-analysis', async (req, res) => {
    const now = new Date();
    const fromParam = req.query.from;
    const toParam = req.query.to;

    // Validate from/to dates with the strict parseTradeDate helper, which
    // rejects impossible calendar dates (e.g. 2026-02-31) that V8 would roll over.
    if (fromParam && !parseTradeDate(fromParam)) {
      return res.status(400).json({ success: false, error: 'from must be a valid date in YYYY-MM-DD format' });
    }
    if (toParam && !parseTradeDate(toParam)) {
      return res.status(400).json({ success: false, error: 'to must be a valid date in YYYY-MM-DD format' });
    }

    const to = toParam ? new Date(toParam + 'T23:59:59Z') : now;
    const from = fromParam ? new Date(fromParam + 'T00:00:00Z') : new Date(now.getTime() - 7 * 86400000);

    // One venue's records only: the selected source, else the stamped history's,
    // else Coinbase (an unstamped record is Coinbase's).
    const { priceSource: selected, stateSource } = updownService.getSourceInfo?.() ?? updownService.getStatus?.() ?? {};
    const priceSource = selected ?? stateSource ?? 'coinbase';
    res.json(await readScorecardAnalysis(from, to, priceSource));
  });

  app.get('/api/updown/status', (req, res) => {
    res.json({ success: true, ...updownService.getStatus() });
  });

  // Chart history on the selected venue, with the other venue's closes for the overlay.
  app.get('/api/updown/candles', (req, res) => {
    const query = req.query || {};
    /** @type {string[] | undefined} */
    let timeframes;
    if (query.tf !== undefined) {
      if (typeof query.tf !== 'string' || query.tf.trim() === '') {
        return res.status(400).json({ success: false, error: `tf must be a comma-separated list of: ${TIMEFRAME_KEYS.join(', ')}` });
      }
      const parsed = query.tf.split(',').map((part) => part.trim());
      if (parsed.some((tf) => !tf || !VALID_TIMEFRAME_KEYS.has(tf))) {
        return res.status(400).json({ success: false, error: `tf must be a comma-separated list of: ${TIMEFRAME_KEYS.join(', ')}` });
      }
      timeframes = [...new Set(parsed)];
    }

    const overlayParam = query.overlay;
    const normalizedOverlay = typeof overlayParam === 'string' ? overlayParam.toLowerCase() : null;
    const includeOverlay = normalizedOverlay !== 'false' && normalizedOverlay !== '0';

    res.json({ success: true, ...updownService.getCandleHistory({ timeframes, includeOverlay }) });
  });

  app.put('/api/updown/contract', (req, res) => {
    const { expiry, target, stop, range, direction } = req.body || {};
    if (direction && direction !== 'up' && direction !== 'down') {
      return res.status(400).json({ success: false, error: 'direction must be "up" or "down"' });
    }
    const expiryMs = parseExpiryToMs(expiry);
    const numericFields = { target, stop, range };
    const parsed = {};
    for (const [key, value] of Object.entries(numericFields)) {
      if (value == null || value === '') {
        parsed[key] = null;
        continue;
      }
      parsed[key] = parseFiniteNumber(value);
      if (!Number.isFinite(parsed[key]) || parsed[key] <= 0) {
        return res.status(400).json({ success: false, error: `${key} must be a positive number` });
      }
    }
    if (expiry != null && expiry !== '' && !Number.isFinite(expiryMs)) {
      return res.status(400).json({ success: false, error: 'expiry must be a valid date or timestamp' });
    }
    let updated;
    if (!unlessHeld(res, () => { updated = updownService.setContract({ expiry: expiryMs, ...parsed, direction: direction ?? null }); })) return;
    res.json({ success: true, contract: updated });
  });

  app.put('/api/updown/position', (req, res) => {
    const { entryPrice, contracts, direction, entryTime } = req.body || {};
    if (!entryPrice || !contracts || !direction) {
      return res.status(400).json({ success: false, error: 'entryPrice, contracts, and direction are required' });
    }
    if (direction !== 'up' && direction !== 'down') {
      return res.status(400).json({ success: false, error: 'direction must be "up" or "down"' });
    }
    const parsedEntryTime = parseTradeTime(entryTime);
    if (parsedEntryTime.error || (Object.hasOwn(req.body || {}, 'entryTime') && parsedEntryTime.absent)) {
      return res.status(400).json({ success: false, error: 'entryTime must be a valid time that is not in the future' });
    }
    // Reject numeric-prefix junk and non-positive values before persistence.
    const px = parseFiniteNumber(entryPrice);
    const qty = parseFiniteNumber(contracts);
    if (!Number.isFinite(px) || px <= 0 || !Number.isFinite(qty) || qty <= 0) {
      return res.status(400).json({ success: false, error: 'entryPrice and contracts must be positive numbers' });
    }
    if (!unlessHeld(res, () => updownService.setPosition({ entryPrice: px, contracts: qty, direction, entryTime: parsedEntryTime.ms }))) return;
    res.json({ success: true });
  });

  app.delete('/api/updown/position', (req, res) => {
    if (!unlessHeld(res, () => updownService.clearPosition())) return;
    res.json({ success: true });
  });

  // --- Price source: the setting, the paper history's stamp, and the last archive ---
  app.get('/api/updown/config', asyncRoute(async (req, res) => {
    const { priceSource, stateSource } = updownService.getSourceInfo?.() ?? updownService.getStatus?.() ?? {};
    res.json({ success: true, priceSource, stateSource, lastArchive: await readLastArchiveAsync(DATA_DIR) });
  }));

  // Switching archives the paper history and restarts UpDown on the new source.
  app.put('/api/updown/config', async (req, res) => {
    const logger = updownRouteLogger('/api/updown/config');
    const { value, errors } = validateConfigUpdate(UPDOWN_CONFIG_SCHEMA, req.body, { unknown: 'error' });
    if (errors.length > 0) return sendValidationErrors(res, errors);

    try {
      const { archiveDir, summary } = await updownService.switchPriceSource(value.priceSource);
      res.json({ success: true, priceSource: value.priceSource, archiveDir, summary });
    } catch (err) {
      const status = SWITCH_REFUSAL_STATUS[err?.code] ?? 500;
      if (status !== 500) return res.status(status).json({ success: false, error: err.message, code: err.code });
      const current = (updownService.getSourceInfo?.() ?? updownService.getStatus?.() ?? {}).priceSource ?? 'the previous source';
      logger.error(`❌ 📊 UpDown price source switch failed to=${value.priceSource} err=${err.message}`, {
        action: 'switch-source',
        to: value.priceSource,
        error: err.message,
      });
      res.status(500).json({ success: false, error: `Price source switch failed; ${current} is still active: ${err.message}` });
    }
  });

  // Archive a paper book (main, shadow, swing or perp) and start it empty without a restart.
  app.post('/api/updown/paper/reset', async (req, res) => {
    const book = req.body?.book;
    try {
      const { archivePath, summary } = await updownService.resetPaperBook(book);
      res.json({ success: true, archivePath, summary });
    } catch (err) {
      const status = SWITCH_REFUSAL_STATUS[err?.code];
      if (!status) throw err;
      res.status(status).json({ success: false, error: err.message, code: err.code });
    }
  });

  app.post('/api/updown/start', async (req, res) => {
    const logger = updownRouteLogger('/api/updown/start');
    try {
      await updownService.start();
      logger.info('ℹ️ 📊 UpDown service started via API', { action: 'start' });
      res.json({ success: true });
    } catch (err) {
      logger.error(`❌ 📊 UpDown service start failed err=${err.message}`, {
        action: 'start',
        error: err.message,
      });
      const status = SWITCH_REFUSAL_STATUS[err?.code];
      if (!status) throw err;
      res.status(status).json({ success: false, error: err.message, code: err.code });
    }
  });

  app.post('/api/updown/stop', async (req, res) => {
    if (updownService.isSwitching()) {
      return res.status(409).json({
        success: false,
        error: 'A price source switch is running; stop UpDown when it finishes',
        code: 'UPDOWN_SWITCH_BUSY',
      });
    }
    await updownService.stop();
    updownRouteLogger('/api/updown/stop').info('ℹ️ 📊 UpDown service stopped via API', { action: 'stop' });
    res.json({ success: true });
  });

  // --- Up dip setup: PAPER recommendations only (no order paths) ---
  app.get('/api/updown/up-dip', asyncRoute(async (req, res) => {
    if (!upDipPaper) return res.status(503).json({ success: false, error: 'Up dip paper tracker not running' });
    // shadow: the daily-trend-filtered SHADOW paper book; swing: the multi-day SWING
    // paper book (each null when not running).
    const readStatus = (service) => (service.getStatusAsync ? service.getStatusAsync() : service.getStatus());
    const [paper, shadow, swing, quotes] = await Promise.all([
      readStatus(upDipPaper),
      upDipShadow ? readStatus(upDipShadow) : null,
      upDipSwing ? readStatus(upDipSwing) : null,
      appQuotes ? readStatus(appQuotes) : undefined,
    ]);
    const held = upDipHeld
      ? (upDipHeld.getStatusAsync ? await upDipHeld.getStatusAsync(paper.latest) : upDipHeld.getStatus(paper.latest))
      : undefined;
    res.json({ success: true, ...paper, shadow, swing,
      // held: the operator's own contract (null when none is tracked; absent when not running).
      ...(upDipHeld ? { held } : {}),
      // quotes: the app's spread in force, listing and source comparison.
      ...(appQuotes ? { quotes } : {}),
      ...(cryptocomCandles ? { candles: cryptocomCandles.getStatus() } : {}) });
  }));

  // An app quote the operator confirmed. `preview: true` only checks it.
  app.post('/api/updown/app-quotes', (req, res) => {
    if (!appQuotes) return res.status(503).json({ success: false, error: 'App quotes not running' });
    const { preview, ...input } = req.body || {};
    const { error, quote } = preview === true ? appQuotes.check(input) : appQuotes.record(input);
    if (error) return res.status(400).json({ success: false, error });
    if (preview !== true) io?.to('updown').emit('updown:up-dip', {});
    res.json({ success: true, quote });
  });

  app.delete('/api/updown/app-quotes/:recordedAt', (req, res) => {
    if (!appQuotes) return res.status(503).json({ success: false, error: 'App quotes not running' });
    const { error } = appQuotes.remove(Number(req.params.recordedAt));
    if (error) return res.status(409).json({ success: false, error });
    io?.to('updown').emit('updown:up-dip', {});
    res.json({ success: true });
  });

  app.put('/api/updown/up-dip/held', (req, res) => {
    if (!upDipHeld) return res.status(503).json({ success: false, error: 'Up dip contract tracker not running' });
    const { error } = upDipHeld.set(req.body);
    if (error) return res.status(400).json({ success: false, error });
    res.json({ success: true });
  });

  app.delete('/api/updown/up-dip/held', (req, res) => {
    if (!upDipHeld) return res.status(503).json({ success: false, error: 'Up dip contract tracker not running' });
    const expectedOpenedAt = req.query?.openedAt;
    const result = expectedOpenedAt !== undefined && expectedOpenedAt !== ''
      ? upDipHeld.clear(expectedOpenedAt)
      : upDipHeld.clear();
    if (result?.error) return res.status(409).json({ success: false, error: result.error });
    res.json({ success: true });
  });

  // --- Trade History ---
  app.get('/api/updown/trades', async (req, res, next) => {
    try {
      const { trades, summary, revision } = await tradeLog.snapshotAsync();
      const paging = parsePaging(req.query);
      const expectedRevision = typeof req.query?.revision === 'string' && req.query.revision.length > 0
        ? req.query.revision
        : null;
      const revisionMismatch = Boolean(expectedRevision && expectedRevision !== revision && paging.offset > 0);
      const effectivePaging = revisionMismatch ? { limit: paging.limit, offset: 0 } : paging;
      let page;
      if (req.query?.order === 'desc') {
        const end = trades.length - effectivePaging.offset;
        const items = end > 0 ? trades.slice(Math.max(0, end - effectivePaging.limit), end).reverse() : [];
        page = { success: true, items, total: trades.length, limit: effectivePaging.limit, offset: effectivePaging.offset };
      } else {
        page = pagedEnvelope(trades, effectivePaging);
      }

      res.json({
        ...page,
        revision,
        ...(revisionMismatch ? { revisionMismatch: true } : {}),
        summary,
      });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/updown/trades', async (req, res, next) => {
    const { date, cost, returnAmount, note, direction: bodyDirection } = req.body || {};
    if (cost == null || returnAmount == null) {
      return res.status(400).json({ success: false, error: 'cost and returnAmount are required' });
    }
    const costNum = parseFiniteNumber(cost);
    const returnNum = parseFiniteNumber(returnAmount);
    if (!Number.isFinite(costNum) || !Number.isFinite(returnNum)) {
      return res.status(400).json({ success: false, error: 'cost and returnAmount must be numbers' });
    }
    const descriptionError = validateTradeDescription(req.body || {});
    if (descriptionError) return res.status(400).json({ success: false, error: descriptionError });
    const exitTime = req.body?.exitTime == null ? null : parseTradeTime(req.body.exitTime).iso;
    const boughtAtMs = parseBoughtAt(req.body?.boughtAt);
    if (boughtAtMs === null) {
      return res.status(400).json({ success: false, error: 'boughtAt must be a valid time that is not in the future' });
    }
    try {
      const trade = await tradeLog.add(
        { date, cost: costNum, returnAmount: returnNum, note, direction: bodyDirection, exitTime, boughtAtMs },
        { ctx: updownService.getTradeContext?.() ?? {}, getPriceAt: (ms) => updownService.getPriceAt?.(ms) }
      );
      updownRouteLogger('/api/updown/trades').info(`ℹ️ 📊 UpDown trade added: id=${trade.id} cost=${trade.cost} return=${trade.returnAmount} pnl=${trade.pnl} dir=${trade.direction}`, {
        action: 'add-trade',
        tradeId: trade.id,
        cost: trade.cost,
        returnAmount: trade.returnAmount,
        pnl: trade.pnl,
        direction: trade.direction,
      });
      res.json({ success: true, trade });
    } catch (err) {
      next(err);
    }
  });

  app.put('/api/updown/trades/:id', async (req, res, next) => {
    const id = parseInt(req.params.id, 10);
    const body = req.body || {};
    try {
      const existing = await tradeLog.getAsync(id);
      if (!existing) return res.status(404).json({ success: false, error: 'Trade not found' });
      // Imported amounts are the app's fills; editing them would desync fills from pnl.
      if (existing.source === 'app-order-history' && (body.cost != null || body.returnAmount != null)
        && (Number(body.cost ?? existing.cost) !== existing.cost || Number(body.returnAmount ?? existing.returnAmount) !== existing.returnAmount)) {
        return res.status(409).json({ success: false, error: 'cost and returnAmount of an app-imported trade come from its fills; re-import instead of editing' });
      }

      const descriptionError = validateTradeDescription(body);
      if (descriptionError) return res.status(400).json({ success: false, error: descriptionError });

      // Reject non-numeric updates before mutating the trade (issue #151).
      for (const field of ['cost', 'returnAmount', 'btcPriceAtExit']) {
        if (body[field] != null && !Number.isFinite(parseFiniteNumber(body[field]))) {
          return res.status(400).json({ success: false, error: `${field} must be a number` });
        }
      }

      // An explicit null clears the buy time; parseBoughtAt returns null for an invalid one.
      const boughtAtMs = parseBoughtAt(body.boughtAt);
      if (boughtAtMs === null) {
        return res.status(400).json({ success: false, error: 'boughtAt must be a valid time that is not in the future' });
      }

      const trade = await tradeLog.update(id, {
        boughtAtMs: body.boughtAt === null ? null : boughtAtMs,
        date: body.date,
        cost: body.cost != null ? parseFiniteNumber(body.cost) : undefined,
        returnAmount: body.returnAmount != null ? parseFiniteNumber(body.returnAmount) : undefined,
        note: body.note,
        direction: body.direction,
        exitTime: body.exitTime != null ? parseTradeTime(body.exitTime).iso : undefined,
        btcPriceAtExit: body.btcPriceAtExit != null ? parseFiniteNumber(body.btcPriceAtExit) : undefined,
      }, { ctx: updownService.getTradeContext?.() ?? {}, getPriceAt: (ms) => updownService.getPriceAt?.(ms) });
      if (!trade) return res.status(404).json({ success: false, error: 'Trade not found' });
      res.json({ success: true, trade });
    } catch (err) {
      next(err);
    }
  });

  app.delete('/api/updown/trades/:id', async (req, res, next) => {
    const id = parseInt(req.params.id, 10);
    try {
      if (!(await tradeLog.remove(id))) return res.status(404).json({ success: false, error: 'Trade not found' });
      updownRouteLogger('/api/updown/trades/:id').info(`ℹ️ 📊 UpDown trade deleted: id=${id}`, {
        action: 'delete-trade',
        tradeId: id,
      });
      res.json({ success: true });
    } catch (err) {
      next(err);
    }
  });
};

// Exposed for direct unit testing (issue #215-B) alongside the default
// route-registration export; callers that only need `registerUpdownRoutes(app, deps)`
// are unaffected.
module.exports = Object.assign(registerUpdownRoutes, {
  readBodyWithLimit,
  MAX_SCREENSHOT_BYTES,
  sanitizeExtractedFields,
});
