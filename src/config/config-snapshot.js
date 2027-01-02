// @ts-check
/**
 * Configuration archive snapshot (issue #430)
 *
 * data/config.json holds credentials (Telegram, Sentinel), so archives leave
 * it out and instead carry a self-contained, schema-allowlisted snapshot of
 * the effective non-secret configuration in their manifest. Restore applies
 * that snapshot to the destination's own complete configuration, keeping the
 * destination's credentials.
 */

const { isDeepStrictEqual } = require('node:util');
const {
  DEFAULTS,
  GLOBAL_DEFAULTS,
  GLOBAL_PORTABLE_SECTION_KEYS,
  REGIME_DEFAULTS,
  LEGACY_CELESTIAL_FLAG,
  RETIRED_REGIME_SETTINGS,
  EXCHANGE_LEVEL_KEYS,
  normalizeToMultiExchange,
  normalizeExchangeBlock,
  resolveFundConfig,
  resolveRegimeConfig,
  PAIR_RE,
} = require('./config-schema');

/**
 * Snapshot SHAPE version. Bump only for a breaking shape change — a field
 * removed, re-typed, or moved. Additive growth of the allowlists below does
 * NOT move it; that is what `CONFIG_SNAPSHOT_FIELD_REVISION` is for (#567).
 */
const CONFIG_SNAPSHOT_VERSION = 1;

/**
 * DCA consolidation settings and the value the former Simple DCA engine treated
 * exactly like an absent key ("off"). A snapshot omits a key holding its off value, so an
 * archive written before these keys were carried (#1420) — which has neither —
 * compares equal to one whose fund has consolidation explicitly off.
 */
const CONSOLIDATION_OFF = Object.freeze({
  consolidateAfterOrders: 0,
  consolidateInterval: 'never',
});

/**
 * Whether a consolidation setting is off, using the engine's own tests:
 * `consolidateAfterOrders > 0` arms the threshold trigger, and a falsy or
 * `'never'` `consolidateInterval` disables the scheduled one.
 * @param {string} key - A key of CONSOLIDATION_OFF
 * @param {*} value
 * @returns {boolean}
 */
const isConsolidationOff = (key, value) => (key === 'consolidateAfterOrders'
  ? !(value > 0)
  : !value || value === CONSOLIDATION_OFF.consolidateInterval);

/**
 * Fund-level fields carried by a snapshot. Allowlisted from the fund schema so
 * a stray/unknown key on disk — or a crafted archive — can never smuggle a
 * credential through the snapshot.
 */
const SNAPSHOT_FUND_KEYS = Object.freeze([
  ...Object.keys(DEFAULTS),
  // DCA auto-consolidation (#1420). Not in DEFAULTS (absent means off), so it
  // must be listed explicitly or a restore silently turns consolidation off.
  ...Object.keys(CONSOLIDATION_OFF),
]);

/** Regime (strategy) fields carried by a snapshot. */
const SNAPSHOT_REGIME_KEYS = Object.freeze([
  ...Object.keys(REGIME_DEFAULTS),
  // Keep v1 archives readable after removing this inactive setting from defaults.
  'cancelRateLimitMs',
  // Retired display-only Ready marker (#2639); v1 archives may still carry it.
  'enabled',
  // Recovery metadata is written atomically with corrected capital (#836).
  // Omitting it from a restored pending correction would apply its delta again.
  'appliedBuyCorrections',
  'buyCorrectionCapitalRemainder',
  'appliedSellCorrections',
  'sellCorrectionCapitalRemainder',
]);

/**
 * Global fields carried by a snapshot.
 *
 * Deliberately EXCLUDES `notifications` and `sentinel`: those hold the Telegram
 * bot token and the AI-classification credentials. Restore leaves the
 * destination's own copies of both untouched.
 */
const SNAPSHOT_GLOBAL_KEYS = Object.freeze([...new Set([
  ...Object.keys(GLOBAL_DEFAULTS),
  ...GLOBAL_PORTABLE_SECTION_KEYS,
])]);

const RETIRED_REGIME_FIELDS = [LEGACY_CELESTIAL_FLAG, ...RETIRED_REGIME_SETTINGS];

/**
 * Snapshot FIELD revision: allowlist size plus two per retired field,
 * so each addition or retirement advances the marker by one.
 *
 * The allowlists are derived from the live defaults objects, so they widen on
 * every ordinary feature commit while `CONFIG_SNAPSHOT_VERSION` deliberately
 * stays put. It also advances when the reader can migrate a retired field.
 * Without a second marker a reader cannot tell "a version-1 payload
 * written by a newer build" from "a version-1 payload it fully understands",
 * so it took the strict-rejection path meant for crafted archives and refused
 * the whole restore over one unknown knob (#567).
 */
const CONFIG_SNAPSHOT_FIELD_REVISION = SNAPSHOT_FUND_KEYS.length + SNAPSHOT_REGIME_KEYS.length
  + SNAPSHOT_GLOBAL_KEYS.length + 2 * RETIRED_REGIME_FIELDS.length;

// Before revision 129, the archive did not carry UpDown or arbitrage settings.
const MONITOR_SETTINGS_REVISION = 129;

/**
 * Copy only the allowlisted, defined keys of `source`, in allowlist order (so
 * two snapshots of equal content are structurally identical).
 * @param {Object|undefined} source
 * @param {ReadonlyArray<string>} keys
 * @returns {Object}
 */
const pickAllowed = (source, keys) => {
  const out = {};
  for (const key of keys) {
    if (source?.[key] !== undefined) out[key] = source[key];
  }
  return out;
};

const { isPlainObject } = require('../value-guards');

/**
 * Build a self-contained snapshot of the effective non-secret configuration.
 *
 * @param {Object} config - A full (already merged) configuration object
 * @returns {{version: number, fieldRevision: number, exchanges: Object, global: Object}} Snapshot
 */
const buildConfigSnapshot = (config) => {
  const normalized = normalizeToMultiExchange(isPlainObject(config) ? config : {});
  const exchanges = {};
  for (const [exchange, block] of Object.entries(normalized.exchanges || {})) {
    const pairs = {};
    for (const [pair, fundBlock] of Object.entries(normalizeExchangeBlock(block).pairs || {})) {
      const fund = pickAllowed(resolveFundConfig(normalized.global, fundBlock), SNAPSHOT_FUND_KEYS);
      for (const key of Object.keys(CONSOLIDATION_OFF)) {
        if (key in fund && isConsolidationOff(key, fund[key])) delete fund[key];
      }
      // Older configs may have saved a blank productId. Use the fund's pair for the backup.
      const productId = fundBlock?.productId;
      fund.productId = typeof productId === 'string' && productId.trim() ? productId : pair;
      fund.regime = pickAllowed(resolveRegimeConfig(fundBlock), SNAPSHOT_REGIME_KEYS);
      pairs[pair] = fund;
    }
    // An exchange with no live funds is represented by its absence.
    if (Object.keys(pairs).length > 0) exchanges[exchange] = { pairs };
  }
  return {
    version: CONFIG_SNAPSHOT_VERSION,
    fieldRevision: CONFIG_SNAPSHOT_FIELD_REVISION,
    exchanges,
    global: pickAllowed(normalized.global, SNAPSHOT_GLOBAL_KEYS),
  };
};

/**
 * Schema-validate a snapshot read back out of an archive.
 *
 * Two markers gate a cross-build read (#567). `version` is the SHAPE contract:
 * a mismatch is fatal because the reader cannot interpret the payload at all.
 * `fieldRevision` is the ALLOWLIST contract, and it moves on every ordinary
 * commit that adds a config field — so a payload whose revision is strictly
 * GREATER than this build's was written by a newer build, and a key this build
 * does not recognize is simply a setting that did not exist here yet: drop it
 * (the destination falls back to its own default for it) and report it in
 * `droppedFields`. That mirrors the round-trip tolerance `sanitizeRegimeConfig`
 * already applies to stored regime blocks. At an equal or older revision an
 * unknown key is still a crafted or corrupt archive, and still fatal.
 *
 * Dropped, never passed through: the returned `snapshot` is the sanitized copy
 * `restoreConfigFromSnapshot` writes into data/config.json, so the allowlist's
 * secret-smuggling guard holds in the forward direction too.
 *
 * @param {*} snapshot - Untrusted snapshot from an archive manifest
 * @returns {{valid: true, snapshot: Object, droppedFields: Array<string>}
 *   | {valid: false, error: string}}
 */
const validateConfigSnapshot = (snapshot) => {
  if (!isPlainObject(snapshot)) {
    return { valid: false, error: 'configuration snapshot is missing or is not an object' };
  }
  if (snapshot.version !== CONFIG_SNAPSHOT_VERSION) {
    return {
      valid: false,
      error: `configuration snapshot version ${JSON.stringify(snapshot.version)} is not supported by this build (expected ${CONFIG_SNAPSHOT_VERSION}) — upgrade critical-mass before restoring this archive`,
    };
  }
  if (!isPlainObject(snapshot.exchanges)) {
    return { valid: false, error: 'configuration snapshot has no `exchanges` object' };
  }
  if (snapshot.global !== undefined && !isPlainObject(snapshot.global)) {
    return { valid: false, error: 'configuration snapshot `global` is not an object' };
  }

  // A missing/non-integer marker is an archive from before this contract
  // existed: revision 0, strict. Only a STRICTLY newer revision earns tolerance.
  const payloadRevision = Number.isInteger(snapshot.fieldRevision) ? snapshot.fieldRevision : 0;
  const fromNewerBuild = payloadRevision > CONFIG_SNAPSHOT_FIELD_REVISION;

  const sanitized = structuredClone(snapshot);
  /** @type {Array<string>} */
  const droppedFields = [];
  /**
   * Handle one unknown key: drop it from the sanitized copy when the payload
   * comes from a newer build, otherwise hand back the fatal error to return.
   * @param {Object} container - Object in `sanitized` holding the key
   * @param {string} key
   * @param {string} fieldPath - Reporting path, e.g. `coinbase/BTC-USDC.regime.foo`
   * @param {string} error - Fatal message when tolerance does not apply
   * @returns {string|null}
   */
  const dropOrReject = (container, key, fieldPath, error) => {
    if (!fromNewerBuild) return error;
    delete container[key];
    droppedFields.push(fieldPath);
    return null;
  };

  for (const key of Object.keys(sanitized.global || {})) {
    if (SNAPSHOT_GLOBAL_KEYS.includes(key)) continue;
    const fatal = dropOrReject(sanitized.global, key, `global.${key}`, `configuration snapshot carries unsupported global field "${key}"`);
    if (fatal) return { valid: false, error: fatal };
  }
  const allowedFundKeys = new Set([...SNAPSHOT_FUND_KEYS, 'regime']);
  for (const [exchange, block] of Object.entries(sanitized.exchanges)) {
    if (!isPlainObject(block) || !isPlainObject(block.pairs)) {
      return { valid: false, error: `configuration snapshot entry for exchange "${exchange}" has no \`pairs\` object` };
    }
    for (const [pair, fund] of Object.entries(block.pairs)) {
      if (!PAIR_RE.test(pair)) {
        return { valid: false, error: `configuration snapshot has an invalid pair identifier "${exchange}/${pair}"` };
      }
      if (!isPlainObject(fund)) {
        return { valid: false, error: `configuration snapshot fund "${exchange}/${pair}" is not an object` };
      }
      if (typeof fund.productId !== 'string' || !fund.productId) {
        return { valid: false, error: `configuration snapshot fund "${exchange}/${pair}" has no productId` };
      }
      for (const key of Object.keys(fund)) {
        if (allowedFundKeys.has(key)) continue;
        const fatal = dropOrReject(fund, key, `${exchange}/${pair}.${key}`, `configuration snapshot fund "${exchange}/${pair}" carries unsupported field "${key}"`);
        if (fatal) return { valid: false, error: fatal };
      }
      if (fund.regime !== undefined) {
        if (!isPlainObject(fund.regime)) {
          return { valid: false, error: `configuration snapshot fund "${exchange}/${pair}" has a non-object regime block` };
        }
        for (const key of Object.keys(fund.regime)) {
          if (SNAPSHOT_REGIME_KEYS.includes(key)) continue;
          if (RETIRED_REGIME_FIELDS.includes(key)) {
            delete fund.regime[key];
            continue;
          }
          const fatal = dropOrReject(fund.regime, key, `${exchange}/${pair}.regime.${key}`, `configuration snapshot fund "${exchange}/${pair}" carries unsupported regime field "${key}"`);
          if (fatal) return { valid: false, error: fatal };
        }
      }
    }
  }
  return { valid: true, snapshot: sanitized, droppedFields };
};

/**
 * Build the complete destination configuration that reproduces the archived
 * funds and portable global settings. Everything else — credentials
 * (`notifications`, `sentinel`), exchange-level settings and any other
 * destination-only key — stays as the destination has it.
 *
 * Pure: the caller writes the result only after it reproduced the archive.
 *
 * @param {Object} args
 * @param {*} args.snapshot - Snapshot from the archive manifest (validated here)
 * @param {Object} args.destinationConfig - Destination's complete configuration, read before the restore
 * @returns {{ok: true, config: Record<string, any>, droppedFields: Array<string>}
 *   | {ok: false, error: string}}
 */
const restoreConfigFromSnapshot = ({ snapshot: archivedSnapshot, destinationConfig }) => {
  const validation = validateConfigSnapshot(archivedSnapshot);
  if (validation.valid === false) return { ok: false, error: validation.error };
  // Materialize this build's defaults for settings added since the archive
  // was written. Archived values still win, and unknown newer-build fields
  // were already dropped above (#567).
  const { droppedFields } = validation;
  const snapshot = buildConfigSnapshot(validation.snapshot);

  const destination = normalizeToMultiExchange(structuredClone(isPlainObject(destinationConfig) ? destinationConfig : {}));
  const config = { ...destination, exchanges: {}, global: { ...destination.global } };
  // The archive's funds replace the destination's. A destination exchange the
  // archive lacks keeps its exchange-level settings with no funds.
  for (const exchange of new Set([...Object.keys(destination.exchanges || {}), ...Object.keys(snapshot.exchanges)])) {
    const block = normalizeExchangeBlock(destination.exchanges?.[exchange]);
    const exchangeLevel = Object.fromEntries(Object.entries(block).filter(([key]) => key !== 'pairs' && EXCHANGE_LEVEL_KEYS.has(key)));
    config.exchanges[exchange] = { ...exchangeLevel, pairs: structuredClone(snapshot.exchanges[exchange]?.pairs ?? {}) };
  }

  // An omitted portable setting was at its built-in default, which absence
  // reproduces. Archives before MONITOR_SETTINGS_REVISION never carried the
  // monitor sections, so those keep the destination's settings.
  const payloadRevision = Number.isInteger(archivedSnapshot.fieldRevision) ? archivedSnapshot.fieldRevision : 0;
  const archivedGlobal = validation.snapshot.global ?? {};
  for (const key of SNAPSHOT_GLOBAL_KEYS) {
    const legacyMonitor = payloadRevision < MONITOR_SETTINGS_REVISION
      && (key === 'updown' || key === 'arbitrage') && !Object.hasOwn(archivedGlobal, key);
    if (Object.hasOwn(snapshot.global, key)) config.global[key] = structuredClone(snapshot.global[key]);
    else if (!legacyMonitor) delete config.global[key];
  }

  // A snapshot omits consolidation keys holding their off value. Pin that
  // value where the destination's global block would otherwise turn it on.
  for (const block of Object.values(config.exchanges)) {
    for (const fund of Object.values(block.pairs)) {
      const resolved = resolveFundConfig(config.global, fund);
      for (const [key, offValue] of Object.entries(CONSOLIDATION_OFF)) {
        if (!(key in fund) && !isConsolidationOff(key, resolved[key])) fund[key] = offValue;
      }
    }
  }

  // Prove the round trip before the caller writes anything: re-derive a
  // snapshot through the same resolution path readers use. Restored funds
  // replace the destination's wholesale, so only a destination global that
  // resolves into a fund setting could make this fail.
  const reproduced = buildConfigSnapshot(config);
  if (!isDeepStrictEqual(reproduced.exchanges, snapshot.exchanges)) {
    const describe = (entry) => Object.keys(entry || {}).sort().join(', ') || 'none';
    return {
      ok: false,
      error: `restored configuration would not reproduce the archived funds (archived: ${describe(snapshot.exchanges)}; reconstructed: ${describe(reproduced.exchanges)}) — destination config left unchanged`,
    };
  }
  return { ok: true, config, droppedFields };
};

/**
 * Diff an archive snapshot against a full (already-merged) destination
 * configuration, returning every EFFECTIVE fund the destination currently
 * runs that the snapshot does not carry — i.e. what restoring `snapshot`
 * onto `effectiveConfig` would remove.
 *
 * Every fund the destination runs is reported, because restoreConfigFromSnapshot
 * replaces each exchange's `pairs` map wholesale rather than merging it (#533).
 *
 * @param {Object} args
 * @param {*} args.snapshot - Snapshot from the archive manifest
 * @param {Object} args.effectiveConfig - Destination's complete configuration
 * @returns {Array<{exchange: string, pair: string, fund: Object}>}
 */
const diffSnapshotAgainstConfig = ({ snapshot, effectiveConfig }) => {
  const effectiveSnapshot = buildConfigSnapshot(effectiveConfig);
  const removed = [];
  for (const [exchange, block] of Object.entries(effectiveSnapshot.exchanges || {})) {
    const snapshotPairs = isPlainObject(snapshot?.exchanges?.[exchange]?.pairs) ? snapshot.exchanges[exchange].pairs : {};
    for (const [pair, fund] of Object.entries(block.pairs || {})) {
      if (!(pair in snapshotPairs)) removed.push({ exchange, pair, fund });
    }
  }
  return removed;
};

module.exports = {
  CONFIG_SNAPSHOT_VERSION,
  CONFIG_SNAPSHOT_FIELD_REVISION,
  // Exported so a test can assert the field revision still matches the
  // allowlists it describes (#567).
  SNAPSHOT_FUND_KEYS,
  SNAPSHOT_REGIME_KEYS,
  SNAPSHOT_GLOBAL_KEYS,
  buildConfigSnapshot,
  validateConfigSnapshot,
  restoreConfigFromSnapshot,
  diffSnapshotAgainstConfig,
};
