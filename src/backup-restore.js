// @ts-check
/**
 * Full backup restore
 *
 * Inspects a backup (pre-flight disclosure of what a restore would change),
 * checks its preconditions, and restores it through a staging tree that the
 * transactional applier commits. Handles legacy (pre-manifest, pre-multi-pair)
 * archives.
 */

const fs = require('fs');
const { isDeepStrictEqual } = require('node:util');
const { BASE_SNAPSHOT_FILENAME } = require('./config-base-drift');
const path = require('path');
const { applyStagedFiles, STAGE_PREFIX, JOURNAL_FILENAME } = require('./restore-apply');
const { LEGACY_EXCHANGE } = require('./legacy-namespace-migration');
const { RUNNING_FLAG } = require('./engine-liveness');
const {
  buildConfigSnapshot,
  reconstructConfigOverride,
  diffSnapshotAgainstConfig,
} = require('./config-snapshot');
const { invalidateConfigCache } = require('./config-utils');
const { mergeConfig } = require('./config-schema');
const { normalizeExchangeTreeToPairs, normalizeLegacyRootToNamespace } = require('./migration');
const {
  isRestoreSkippedPath,
  MANIFEST_FILENAME,
  MANIFEST_VERSION,
  readEffectiveConfig,
  readJsonFile,
  resolveArchivePath,
  resolvePaths,
  SILENT_LOGGER,
} = require('./backup-common');
const {
  groupExchangeFiles,
  collectRootFilesFromEntries,
  describeLayoutTranslation,
  findLegacyIntentCollisions,
  FUND_STATE_FILENAMES,
  intentCollisionError,
  planLayoutTranslation,
  projectedArchivePaths,
} = require('./backup-layout-translation');
const {
  checkPersistedPayloads,
  fundsWithPendingDcaImport,
  pendingDcaImportRefusal,
  planAbsentFundState,
  isSafeFundStateSegment,
  restoredArchiveFunds,
  stageMergedPlacementIntents,
} = require('./fund-state-snapshots');
const {
  checkArchivedDcaImports,
  checkDestinationAliases,
  inspectArchivePathsAsync,
  extractArchiveToStage,
  readArchiveManifestAsync,
  readManifestSnapshot,
} = require('./backup-archive');

/**
 * Whether (exchange, pair) still has fund-scoped state on disk under `dataDir`.
 *
 * Checked directly against `dataDir` rather than through
 * fund-paths.resolveFundDataDir, which resolves against the module-level
 * DATA_DIR constant and would ignore the `paths` override every restore path
 * here takes for tests — this must see the same directory a restore itself
 * would touch (issue #533).
 * @param {string} dataDir
 * @param {string} exchange
 * @param {string} pair
 * @returns {boolean}
 */
const hasFundStateOnDisk = (dataDir, exchange, pair) =>
  FUND_STATE_FILENAMES.some((name) => fs.existsSync(path.join(dataDir, exchange, pair, name)));

/**
 * Shape the funds a restore would remove for the pre-flight report: identity
 * plus enough of the destination's own settings for the confirmation UI to
 * show what is at stake, and whether it still holds on-disk state.
 * @param {string} dataDir
 * @param {Array<{exchange: string, pair: string, fund: Object}>} removed
 * @returns {Array<Object>}
 */
const buildRemovedFundsReport = (dataDir, removed) => removed.map(({ exchange, pair, fund }) => ({
  exchange,
  pair,
  productId: fund?.productId ?? pair,
  totalAllocation: fund?.totalAllocation ?? null,
  enabled: fund?.enabled === true,
  dryRun: fund?.dryRun !== false,
  hasStateOnDisk: hasFundStateOnDisk(dataDir, exchange, pair),
}));

/**
 * Check the translated archive destinations and the files restore generates.
 * @param {string} dataDir
 * @param {string[]} entries
 * @param {Parameters<typeof projectedArchivePaths>[1]} layout
 * @param {Object|null} snapshot
 */
const checkProjectedDestinationAliases = (dataDir, entries, layout, snapshot) => {
  const pathsToWrite = projectedArchivePaths(entries, layout);
  pathsToWrite.push(BASE_SNAPSHOT_FILENAME);
  if (snapshot) pathsToWrite.push('config.json');
  return checkDestinationAliases(dataDir, pathsToWrite);
};

/**
 * Describe what a restore of `filename` would do to the destination's
 * configuration, without touching a single destination file.
 *
 * @param {string} filename - Backup filename
 * @param {{ paths?: { dataDir?: string, baseConfigFile?: string}}} [options]
 * @returns {Promise<{ success: boolean, filename?: string, legacy?: boolean, compatible?: boolean,
 *   manifestVersion?: number|null, snapshotVersion?: number|null,
 *   snapshotFieldRevision?: number|null, droppedFields?: Array<string>,
 *   createdAt?: string, funds?: Array<Object>, removedFunds?: Array<Object>, error?: string, code?: string}>}
 */
const inspectBackup = async (filename, { paths: pathOverrides } = {}) => {
  const paths = resolvePaths(pathOverrides);
  const resolved = resolveArchivePath(filename, paths.backupsDir);
  if (resolved.ok === false) return { success: false, error: resolved.error };

  const archive = await inspectArchivePathsAsync(resolved.zipPath);
  if (archive.ok === false) return { success: false, code: archive.code, error: archive.error };
  const inspectLayout = async (snapshot, destinationConfig) => {
    const layout = await describeLayoutTranslation({ zipPath: resolved.zipPath, archive, snapshot, destinationConfig });
    const aliases = checkProjectedDestinationAliases(paths.dataDir, archive.entries, {
      translations: layout.layoutTranslations,
      rootTranslation: layout.rootTranslation,
    }, snapshot);
    return { layout, aliases };
  };
  const manifestName = archive.members.get(MANIFEST_FILENAME);
  const read = manifestName ? await readArchiveManifestAsync(resolved.zipPath, manifestName) : { present: false };
  if (read.error) {
    return { success: true, filename, legacy: !read.present, compatible: false, manifestVersion: null, funds: [], removedFunds: [], error: read.error };
  }
  if (!read.present) {
    const destination = readEffectiveConfig(paths);
    const { layout, aliases } = await inspectLayout(null, destination.ok ? destination.config : {});
    if (aliases.ok === false) return { success: false, code: aliases.code, error: aliases.error };
    return {
      success: true,
      filename,
      legacy: true,
      compatible: false,
      manifestVersion: null,
      funds: [],
      removedFunds: [],
      ...layout,
      code: 'legacy-archive-missing-base',
      error: `This archive predates configuration manifests, so it does not carry the fund configuration it was taken with. Restoring it replays data files only — the destination keeps its OWN config.json, which may name a different pair or allocation.`,
    };
  }

  const envelope = readManifestSnapshot(read.manifest);
  if (envelope.ok === false) {
    return { success: true, filename, legacy: false, compatible: false, manifestVersion: read.manifest?.manifestVersion ?? null, funds: [], removedFunds: [], error: envelope.error };
  }

  const effective = readEffectiveConfig(paths);
  if (effective.ok === false) return { success: false, error: effective.error };

  const rebuilt = reconstructConfigOverride({
    snapshot: envelope.snapshot,
    baseConfig: effective.base,
    destinationGlobal: effective.config.global,
  });

  const funds = [];
  for (const [exchange, block] of Object.entries(envelope.snapshot?.exchanges || {})) {
    for (const [pair, fund] of Object.entries(block?.pairs || {})) {
      funds.push({
        exchange,
        pair,
        productId: fund?.productId ?? pair,
        totalAllocation: fund?.totalAllocation ?? null,
        enabled: fund?.enabled === true,
        dryRun: fund?.dryRun !== false,
      });
    }
  }

  // What restoring this archive would remove from the destination — computed
  // against the FULL effective config, so a fund defined only in this
  // machine's data/config.json override is disclosed too (issue #533).
  const removedFunds = buildRemovedFundsReport(
    paths.dataDir,
    diffSnapshotAgainstConfig({ snapshot: envelope.snapshot, effectiveConfig: effective.config }),
  );
  const { layout, aliases } = await inspectLayout(envelope.snapshot, effective.config);
  if (aliases.ok === false) return { success: false, code: aliases.code, error: aliases.error };

  return {
    success: true,
    filename,
    legacy: false,
    compatible: rebuilt.ok,
    manifestVersion: MANIFEST_VERSION,
    snapshotVersion: envelope.snapshot?.version ?? null,
    // An archive from a newer build stays COMPATIBLE (#567): the settings this
    // build has no concept of are listed here as a pre-restore warning instead
    // of blocking the whole restore.
    snapshotFieldRevision: Number.isInteger(envelope.snapshot?.fieldRevision) ? envelope.snapshot.fieldRevision : null,
    droppedFields: rebuilt.ok ? rebuilt.droppedFields : [],
    createdAt: envelope.createdAt,
    funds,
    removedFunds,
    ...layout,
    ...(rebuilt.ok === false ? { error: rebuilt.error } : {}),
  };
};

/**
 * Work out which configuration snapshot a restore would apply, or why it must
 * refuse.
 * @param {string} tempDir
 * @param {boolean} legacy
 * @param {RestoreOptions} options
 * @returns {{ ok: true, snapshot: Object|null} | { ok: false, code: string, error: string}}
 */
const resolveRestoreSnapshot = (tempDir, legacy, { legacyBaseConfig, acceptLegacyWithoutBase }) => {
  if (!legacy) {
    const manifestRead = readJsonFile(path.join(tempDir, MANIFEST_FILENAME));
    if (manifestRead.ok === false) return { ok: false, code: 'manifest-malformed', error: manifestRead.error };
    const envelope = readManifestSnapshot(manifestRead.value);
    if (envelope.ok === false) return envelope;
    return { ok: true, snapshot: envelope.snapshot };
  }
  if (legacyBaseConfig) {
    // The archive carries only the base-relative override; pairing it with the
    // source's base reconstructs what the source machine actually ran.
    const archivedOverride = readJsonFile(path.join(tempDir, 'config.json'));
    if (archivedOverride.ok === false) return { ok: false, code: 'manifest-malformed', error: archivedOverride.error };
    return { ok: true, snapshot: buildConfigSnapshot(mergeConfig(legacyBaseConfig, archivedOverride.value || {})) };
  }
  if (!acceptLegacyWithoutBase) {
    return {
      ok: false,
      code: 'legacy-archive-missing-base',
      error: `This archive has no ${MANIFEST_FILENAME}, so it does not carry the configuration it was taken with. `
        + 'Supply the source machine\'s config.json (legacyBaseConfig) to make it portable, or explicitly accept a '
        + 'data-only restore (acceptLegacyWithoutBase) that keeps this machine\'s current fund configuration. '
        + 'No files were changed.',
    };
  }
  return { ok: true, snapshot: null };
};

/**
 * Rebuild the destination override from a snapshot and refuse an
 * unacknowledged fund removal.
 *
 * The reconstruction already tombstones base-defined pairs the snapshot lacks;
 * the removal check catches every fund the destination actually runs (base OR
 * override-defined) that would disappear, and refuses unless the operator has
 * explicitly accepted it — mirroring acceptLegacyWithoutBase rather than
 * inventing a second idiom (issue #533).
 * @param {Object} params
 * @param {Object} params.snapshot
 * @param {{config: Object, base: Object}} params.destination - Destination effective + base config
 * @param {RestoreOptions} params.options
 * @returns {{ ok: true, override: Object, droppedFields: Array<string>} | { ok: false, code: string, error: string}}
 */
const planRestoreConfig = ({ snapshot, destination, options: { acceptFundRemoval, acknowledgedRemovedFunds = null } }) => {
  const rebuilt = reconstructConfigOverride({
    snapshot,
    baseConfig: destination.base,
    destinationGlobal: destination.config.global,
  });
  if (rebuilt.ok === false) return { ok: false, code: 'config-snapshot-invalid', error: rebuilt.error };
  const removedFunds = diffSnapshotAgainstConfig({ snapshot, effectiveConfig: destination.config });
  const removedKeys = removedFunds.map(({ exchange, pair }) => `${exchange}/${pair}`);
  const removalAllowed = acknowledgedRemovedFunds === null
    ? acceptFundRemoval
    : removedKeys.every(key => acknowledgedRemovedFunds.includes(key));
  if (removedFunds.length > 0 && !removalAllowed) {
    const describe = removedKeys.join(', ');
    return {
      ok: false,
      code: 'fund-removal-unacknowledged',
      error: `Restoring this archive would remove ${removedFunds.length} fund${removedFunds.length === 1 ? "" : "s"} this machine currently runs that the archive does not carry (${describe}). `
        + 'They may still hold on-disk state or a live exchange order. Review and acknowledge the funds to proceed. No files were changed.',
    };
  }
  return { ok: true, override: rebuilt.override, droppedFields: rebuilt.droppedFields ?? [] };
};

/**
 * @param {string[]} unresolvable - Exchanges with root- or exchange-level fund files and no known pair
 * @returns {string}
 */
const unresolvableLayoutError = (unresolvable) =>
  `This archive predates the multi-pair layout and holds per-fund files at the data root or exchange level for ${unresolvable.join(', ')}, `
  + 'but neither the archive nor this machine names a fund for those exchanges, so there is no directory to restore them into. '
  + 'Configure the fund before restoring. No files were changed.';

/**
 * @param {Array<{artifact: string, existing: string}>} conflicts
 * @returns {string}
 */
const ambiguousLayoutError = (conflicts) =>
  `This archive holds two different generations of the same legacy data (${conflicts.map(({ artifact, existing }) => `${artifact} vs ${existing}`).join(', ')}), `
  + 'and there is no way to tell which one is current. Remove the stale copy from the archive and retry. No files were changed.';

/**
 * Resolve the request and read the destination before opening the archive.
 * @param {string} filename
 * @param {{ paths?: Parameters<typeof resolvePaths>[0], legacyBaseConfig: Object|null}} options
 * @returns {{ ok: true, paths: ReturnType<typeof resolvePaths>, zipPath: string, destination: {config: Object, base: Object}}
 *   | { ok: false, code?: string, error: string}}
 */
const prepareRestoreContext = (filename, { paths: pathOverrides, legacyBaseConfig }) => {
  if (legacyBaseConfig !== null && (typeof legacyBaseConfig !== 'object' || Array.isArray(legacyBaseConfig))) {
    return { ok: false, code: 'legacy-base-invalid', error: 'legacyBaseConfig must be the source machine\'s config.json object' };
  }
  const paths = resolvePaths(pathOverrides);
  const resolved = resolveArchivePath(filename, paths.backupsDir);
  if (resolved.ok === false) return { ok: false, error: resolved.error };
  const destination = readEffectiveConfig(paths);
  if (destination.ok === false) return { ok: false, code: 'destination-config-unreadable', error: destination.error };
  return { ok: true, paths, zipPath: resolved.zipPath, destination };
};

/**
 * Resolve the archive's configuration and stage the destination override and base.
 * @param {Object} options
 * @param {string} options.tempDir
 * @param {{config: Object, base: Object}} options.destination
 * @param {RestoreOptions} options.acknowledgements
 * @param {string} options.filename
 * @param {{warn: Function}} options.logger
 * @returns {{ ok: true, snapshot: Object|null, override: Object|null, legacy: boolean, droppedFields: string[]}
 *   | { ok: false, code: string, error: string}}
 */
const stageRestoreConfig = ({ tempDir, destination, acknowledgements, filename, logger }) => {
  const legacy = !fs.existsSync(path.join(tempDir, MANIFEST_FILENAME));
  const resolvedSnapshot = resolveRestoreSnapshot(tempDir, legacy, acknowledgements);
  if (resolvedSnapshot.ok === false) return resolvedSnapshot;
  const { snapshot } = resolvedSnapshot;

  let override = null;
  /** @type {Array<string>} */
  let droppedFields = [];
  if (snapshot) {
    const planned = planRestoreConfig({ snapshot, destination, options: acknowledgements });
    if (planned.ok === false) return planned;
    override = planned.override;
    droppedFields = planned.droppedFields;
    if (droppedFields.length > 0) {
      logger.warn(`⚠️ 💾 Restore ${filename}: archive written by a newer build — ignoring ${droppedFields.length} setting(s) this build has no concept of, destination keeps its own defaults (${droppedFields.join(', ')})`, {
        action: 'restore-dropped-fields', filename, droppedFields, count: droppedFields.length,
      });
    }
  }

  if (override) {
    // Stage the reconstruction OVER the archived config.json rather than writing
    // it after the copy: the archived diff was relative to the SOURCE's base and
    // is meaningless against this one, and staging it makes the config
    // replacement part of the same all-or-nothing application below (#431).
    // 0600 because an override can hold secrets (Telegram token) — matching
    // writeUserConfigFile's default for a brand-new file.
    fs.writeFileSync(path.join(tempDir, 'config.json'), JSON.stringify(override, null, 2), { mode: 0o600 });
  }

  // A source baseline is not portable: the reconstructed override is relative
  // to THIS base. Stage both in the same rollback transaction, including for
  // legacy data-only restores, which retain the destination configuration.
  fs.writeFileSync(path.join(tempDir, BASE_SNAPSHOT_FILENAME), JSON.stringify(destination.base, null, 2), { mode: 0o600 });
  fs.chmodSync(path.join(tempDir, BASE_SNAPSHOT_FILENAME), 0o600);
  return { ok: true, snapshot, override, legacy, droppedFields };
};

/**
 * Translate legacy files inside the staging tree before collecting the apply set.
 * @param {{ tempDir: string, layout: ReturnType<typeof planLayoutTranslation>, entries: string[], filename: string, logger: {info: Function}}} options
 */
const translateStagedLegacyLayout = ({ tempDir, layout, entries, filename, logger }) => {
  if (layout.unresolvable.length > 0) {
    return { code: 'legacy-layout-unresolvable-pair', error: unresolvableLayoutError(layout.unresolvable) };
  }
  // The oldest layout kept state at the data root. Translate it first, in the
  // staging tree and with the destination never consulted, so it lands exactly
  // where the live root→exchange→pair migrations would put it — and so no
  // stray root artifact survives to make the next startup refuse to boot.
  if (layout.rootTranslation) {
    const { pair } = layout.rootTranslation;
    const rooted = normalizeLegacyRootToNamespace({ root: tempDir, pair });
    if (rooted.conflicts.length > 0) {
      return { code: 'legacy-layout-ambiguous-generations', error: ambiguousLayoutError(rooted.conflicts) };
    }
    logger.info(`ℹ️ 💾 Restore translated legacy root artifacts → ${LEGACY_EXCHANGE}${pair ? `/${pair}` : ''}: ${rooted.moved.length} relocated, ${rooted.reconciled.length} already present (${[...rooted.moved, ...rooted.reconciled].join(', ') || 'none'})`, {
      action: 'restore-legacy-root-layout', filename, exchange: LEGACY_EXCHANGE, pair, moved: rooted.moved.length, reconciled: rooted.reconciled.length,
    });
  }
  const intentConflicts = findLegacyIntentCollisions({ entries, translations: layout.translations });
  if (intentConflicts.length > 0) {
    return { code: 'legacy-layout-placement-intents-conflict', error: intentCollisionError(intentConflicts) };
  }
  for (const { exchange, pair } of layout.translations) {
    const { moved, skipped } = normalizeExchangeTreeToPairs({ root: tempDir, exchange, pair });
    logger.info(`ℹ️ 💾 Restore translated legacy layout ${exchange}/ → ${exchange}/${pair}: ${moved.length} file(s) relocated, ${skipped.length} skipped (${moved.join(', ') || 'none'})`, {
      action: 'restore-legacy-layout', filename, exchange, pair, moved: moved.length, skipped: skipped.length,
    });
  }
  return null;
};

/**
 * Both checks depend on live files and must hold again once writers stop.
 * @returns {{ ok: true} | { ok: false, code: string, error: string}}
 */
const checkLiveDestination = ({ dataDir, destinations, restoredFunds }) => {
  const aliases = checkDestinationAliases(dataDir, destinations);
  if (aliases.ok === false) return aliases;
  const pending = fundsWithPendingDcaImport(dataDir, restoredFunds);
  if (pending.length) return { ok: false, ...pendingDcaImportRefusal(pending, 'No files were changed.') };
  return { ok: true };
};

/**
 * Report the transaction outcome and finish post-commit work.
 * @param {Object} options
 * @param {ReturnType<typeof applyStagedFiles>} options.applied
 * @param {string} options.filename
 * @param {{warn: Function}} options.logger
 * @param {Object|null} options.override
 * @param {boolean} options.legacy
 * @param {string[]} options.droppedFields
 * @param {() => void} options.cleanStage
 */
const finishRestore = ({ applied, filename, logger, override, legacy, droppedFields, cleanStage }) => {
  // Post-commit: invalidate first, and never let cleanup fail a committed restore.
  if (applied.success && override) {
    try { invalidateConfigCache(); } catch (e) {
      logger.warn(`⚠️ 💾 Restore ${filename} committed but the config cache could not be invalidated: ${e.message}`, { action: 'restore-cache-invalidate', filename });
    }
  }
  // The applier cleans staging itself once a journal exists; this covers the
  // earlier refusals (invalid staged set, snapshot or journal write failure),
  // which return before one is written.
  if (applied.success || applied.rolledBack) cleanStage();

  if (!applied.success) {
    return { success: false, code: applied.code, error: applied.error, rolledBack: applied.rolledBack, ...(applied.recovery ? { recovery: applied.recovery } : {}) };
  }

  return { success: true, filesRestored: applied.filesRestored, configRestored: Boolean(override), legacy, droppedFields };
};

/**
 * An archive taken while a fund traded carries its running flag. A restore
 * applied with the stack down must not resume those funds at the next boot:
 * drop the staged flag and remove the live one in the same transaction.
 * @param {string} stageDir
 * @param {Array<{exchange: string, pair: string}>} funds
 */
const planStoppedFunds = (stageDir, funds) => funds.map(({ exchange, pair }) => {
  if (!isSafeFundStateSegment(exchange) || !isSafeFundStateSegment(pair)) {
    throw new Error('Unsafe fund identity in restore plan');
  }
  const dest = path.join(exchange, pair, RUNNING_FLAG);
  fs.rmSync(path.join(stageDir, dest), { force: true });
  return { dest, operation: 'remove' };
});

/**
 * @typedef {Object} RestoreOptions
 * @property {{ dataDir?: string, baseConfigFile?: string}} [paths]
 * @property {Object|null} [legacyBaseConfig]
 * @property {boolean} [acceptLegacyWithoutBase]
 * @property {boolean} [acceptFundRemoval]
 * @property {string[]|null} [acknowledgedRemovedFunds]
 * @property {boolean} [stopRestoredFunds] - Remove every restored fund's running flag in the transaction
 * @property {{info: Function, warn: Function, error: Function}} [logger]
 */

/**
 * Extract, translate and validate a private generation before any writer stops.
 * The caller owns the handle until it either discards it or passes it to applyStaged.
 * @param {string} filename
 * @param {RestoreOptions} [options]
 * @returns {Promise<{ ok: true, handle: { tempDir: string, live: Object, absent: Array<Object>,
 *   filename: string, logger: Object, override: Object|null, legacy: boolean, droppedFields: string[],
 *   checkConfig: Function, discard: Function}} | { ok: false, code?: string, error: string}>}
 */
const stageRestore = async (filename, options = {}) => {
  const { logger = SILENT_LOGGER, legacyBaseConfig = null } = options;
  const context = prepareRestoreContext(filename, { paths: options.paths, legacyBaseConfig });
  if (context.ok === false) return context;
  const { paths, zipPath, destination } = context;
  const { dataDir } = paths;
  let tempDir;
  let ready = false;
  const discard = () => {
    if (!tempDir) return;
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (error) {
      logger.warn(`⚠️ 💾 Could not remove restore staging directory for ${filename}: ${error.message}`, { action: 'restore-stage-cleanup', filename });
    }
  };
  try {
    tempDir = await fs.promises.mkdtemp(path.join(dataDir, STAGE_PREFIX));
    const extracted = await extractArchiveToStage(zipPath, tempDir);
    if (extracted.ok === false) return extracted;
    const { entries } = extracted;
    const archivedImport = checkArchivedDcaImports(entries);
    if (archivedImport) return { ok: false, ...archivedImport };

    const config = stageRestoreConfig({ tempDir, destination, acknowledgements: options, filename, logger });
    if (config.ok === false) return config;
    const { snapshot, override, legacy, droppedFields } = config;
    const layout = planLayoutTranslation({
      exchangeFiles: groupExchangeFiles(entries), rootFiles: collectRootFilesFromEntries(entries),
      snapshot, destinationConfig: destination.config,
    });
    // Check the original files, including a legacy file its translated copy
    // would shadow. Root accounting uses the same fund paths as its reader.
    const targets = new Map((layout.rootTranslation?.files || []).map(({ name, target }) => [name, target]));
    const compatible = checkPersistedPayloads(tempDir, entries, targets);
    const refusal = translateStagedLegacyLayout({ tempDir, layout, entries, filename, logger });
    if (refusal) return { ok: false, ...refusal };

    const restoredFunds = restoredArchiveFunds(tempDir, snapshot);
    const destinations = projectedArchivePaths(entries, layout).concat(BASE_SNAPSHOT_FILENAME);
    if (override) destinations.push('config.json');
    // A translated legacy fund can have only a cache file. Check its import
    // journal too, without treating it as an authoritative accounting snapshot.
    const touchedFunds = new Map(restoredFunds.map(fund => [`${fund.exchange}/${fund.pair}`, fund]));
    for (const fund of [...layout.translations, layout.rootTranslation].filter(fund => fund?.pair)) {
      touchedFunds.set(`${fund.exchange}/${fund.pair}`, fund);
    }
    const live = { dataDir, destinations, restoredFunds: [...touchedFunds.values()] };
    const checked = checkLiveDestination(live);
    if (checked.ok === false) return checked;

    if (compatible.ok === false) return { ok: false, code: 'payload-incompatible',
      error: `Archive accounting is not readable by this build: ${compatible.error}. No files were changed.` };
    const absent = planAbsentFundState(tempDir, restoredFunds);
    if (options.stopRestoredFunds) absent.push(...planStoppedFunds(tempDir, live.restoredFunds));
    const absentPaths = absent.map(file => file.dest);
    const aliases = checkDestinationAliases(dataDir, absentPaths);
    if (aliases.ok === false) return aliases;
    destinations.push(...absentPaths);
    const checkConfig = () => {
      const current = readEffectiveConfig(paths);
      if (current.ok === false) return { code: 'destination-config-unreadable', error: current.error };
      if (isDeepStrictEqual(current, destination)) return null;
      if (snapshot) {
        const revised = planRestoreConfig({ snapshot, destination: current, options });
        if (revised.ok === false) return revised;
      }
      return { code: 'destination-config-changed',
        error: 'The destination configuration changed while preparing the restore. Review the archive against the current configuration and retry. No files were changed.' };
    };
    ready = true;
    return { ok: true, handle: { tempDir, live, absent, filename, logger, override, legacy, droppedFields, checkConfig, discard } };
  } catch (error) {
    return { ok: false, code: 'staging-failed', error: `Restore failed while preparing the archive: ${error.message}. No files were changed.` };
  } finally {
    if (!ready) discard();
  }
};

/** Commit the validated staging tree under the existing rollback journal. */
const applyStaged = (handle) => {
  const { tempDir, live, absent, filename, logger, override, legacy, droppedFields, discard } = handle;
  const { dataDir } = live;
  let handedOff = false;
  try {
    const checked = checkLiveDestination(live);
    const refusal = checked.ok === false ? checked : handle.checkConfig();
    if (refusal) {
      discard();
      return { success: false, code: refusal.code, error: refusal.error };
    }
    stageMergedPlacementIntents(tempDir, dataDir);
    handedOff = true;
    const applied = applyStagedFiles({
      dataDir, stageDir: tempDir, filename, logger, absent,
      skip: (name, isRoot, rel) => isRestoreSkippedPath(name, isRoot, rel, { legacy, hasOverride: Boolean(override) }),
    });
    return finishRestore({ applied, filename, logger, override, legacy, droppedFields, cleanStage: discard });
  } catch (error) {
    const journaled = handedOff && fs.existsSync(path.join(dataDir, JOURNAL_FILENAME));
    if (!journaled) discard();
    logger.error(`❌ 💾 Restore failed while preparing ${filename}: ${error.message}`, { action: 'restore-stage', filename, error: error.message });
    return { success: false, code: 'staging-failed', ...(journaled && { rolledBack: false }),
      error: `Restore failed while preparing the archive: ${error.message}. ${journaled ? 'The rollback journal will recover the data directory on next start.' : 'No files were changed.'}` };
  }
};

/** Restore directly when the caller already owns writer quiescence. */
const restoreBackup = async (filename, options = {}) => {
  const result = await stageRestore(filename, options);
  if (result.ok === false) {
    return { success: false, error: result.error, ...(result.code && { code: result.code }) };
  }
  return applyStaged(result.handle);
};

module.exports = { inspectBackup, stageRestore, applyStaged, restoreBackup };
