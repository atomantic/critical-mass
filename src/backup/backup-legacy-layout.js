// @ts-check
/** Layout translation for historical archives, never run as a live migration. */
const fs = require('node:fs');
const path = require('node:path');
const { resolveFundPath, PER_FUND_FILES } = require('../config/fund-paths');
const { discoverLegacyArtifacts, filesIdentical, lstatOrNull, LEGACY_EXCHANGE } = require('../config/legacy-namespace-migration');

/**
 * Check if a filename should be migrated to a fund subdirectory.
 * Matches:
 *   - Exact PER_FUND_FILES names (state.json, regime-state.json, ...)
 *   - Names starting with a per-fund file followed by '.' or '-' (catches
 *     .bak, .backup, .backup-1234, .tmp, etc.)
 * @param {string} filename
 * @returns {boolean}
 */
const isPerFundFile = (filename) => {
  if (PER_FUND_FILES.includes(filename)) return true;
  // Match backup/temp variants of per-fund files (e.g. state.json.backup-1234, regime-state.json.bak)
  for (const f of PER_FUND_FILES) {
    if (filename.startsWith(f + '.') || filename.startsWith(f + '-')) return true;
  }
  return false;
};

/**
 * Move every per-fund file sitting directly under `<root>/<exchange>/` into
 * `<root>/<exchange>/<pair>/`, translating a pre-multi-pair tree into the
 * current layout.
 *
 * Applies only to the archive staging tree. Idempotent: a tree
 * already in per-fund layout has nothing at the exchange level to move, so the
 * call is a no-op and never creates the pair directory.
 *
 * An existing target is never overwritten by this helper. When the fund already
 * has an active per-fund file of the same name, the exchange-level copy is set
 * aside as `<pair>/<name>.exchange-level`, which the startup layout check
 * ignores; left where it was it would make every process refuse to start.
 * Colliding `.bak`/`.backup` variants stay where they are.
 *
 * @param {Object} params
 * @param {string} params.root - Data-directory root holding `<exchange>/`
 * @param {string} params.exchange - Exchange directory name
 * @param {string} params.pair - Destination fund subdirectory
 * @param {string} [params.liveRoot] - Destination data directory, so a set-aside copy saved there is never replaced
 * @returns {{moved: string[], setAside: string[], skipped: string[]}} File names relocated, set aside and skipped
 * @throws {Error} When the set-aside name is taken in the tree, or holds different bytes under `liveRoot`
 */
const normalizeExchangeTreeToPairs = ({ root, exchange, pair, liveRoot }) => {
  const exchangeDir = path.join(root, exchange);
  if (!fs.existsSync(exchangeDir)) return { moved: [], setAside: [], skipped: [] };

  const stragglers = fs.readdirSync(exchangeDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && isPerFundFile(entry.name))
    .map((entry) => entry.name);
  // Return before resolveFundPath/mkdir so an already-migrated tree is left
  // byte-identical — no empty pair directory conjured as a side effect.
  if (stragglers.length === 0) return { moved: [], setAside: [], skipped: [] };

  const fundDir = resolveFundPath(exchangeDir, pair);
  fs.mkdirSync(fundDir, { recursive: true });

  const moved = [];
  const setAside = [];
  const skipped = [];
  for (const name of stragglers) {
    const src = path.join(exchangeDir, name);
    const dst = path.join(fundDir, name);
    if (!fs.existsSync(dst)) {
      fs.renameSync(src, dst);
      moved.push(name);
    } else if (PER_FUND_FILES.includes(name)) {
      const aside = `${dst}.exchange-level`;
      const relative = path.relative(root, aside);
      const live = liveRoot && path.join(liveRoot, relative);
      if (fs.existsSync(aside) || (live && fs.existsSync(live) && !filesIdentical(src, live))) {
        throw new Error(`Cannot set aside ${exchange}/${name}: ${relative} already exists`);
      }
      fs.renameSync(src, aside);
      setAside.push(name);
    } else {
      skipped.push(name);
    }
  }
  return { moved, setAside, skipped };
};

/**
 * Relative POSIX path (under the data root) a pre-namespace root artifact lands at in
 * the current layout: per-fund files go into the fund directory, everything
 * else (price caches) stays at exchange level — the same end state the live
 * root→exchange→pair migrations reach.
 * @param {string} name
 * @param {string|null} pair
 * @returns {string}
 */
const legacyRootArtifactTarget = (name, pair) =>
  (isPerFundFile(name) ? path.posix.join(LEGACY_EXCHANGE, /** @type {string} */ (pair), name) : path.posix.join(LEGACY_EXCHANGE, name));

/**
 * Every relative path an existing copy of a root artifact could occupy: the
 * exchange-level name and, for per-fund files, the fund-level name. Mirrors
 * the candidates `planArtifact` in legacy-namespace-migration weighs.
 * @param {string} name
 * @param {string|null} pair
 * @returns {string[]}
 */
const legacyRootArtifactCandidates = (name, pair) => (isPerFundFile(name)
  ? [path.posix.join(LEGACY_EXCHANGE, name), path.posix.join(LEGACY_EXCHANGE, /** @type {string} */ (pair), name)]
  : [path.posix.join(LEGACY_EXCHANGE, name)]);

/**
 * Translate pre-namespace artifacts sitting at `<root>/` into the current
 * per-fund layout under `<root>/coinbase/`, inside a restore's staging tree.
 *
 * The whole inventory is judged before
 * anything moves: a byte-identical existing copy retires the root file, and a
 * differing copy (or a non-regular file) is a conflict that leaves the tree
 * untouched — the archive carries two generations and nothing here may guess
 * a winner.
 *
 * @param {Object} params
 * @param {string} params.root - Staging root holding the archive's files
 * @param {string|null} params.pair - Fund directory for per-fund artifacts (required when any is present)
 * @returns {{moved: string[], reconciled: string[], conflicts: Array<{artifact: string, existing: string, reason: string}>}}
 */
const normalizeLegacyRootToNamespace = ({ root, pair }) => {
  const result = { moved: [], reconciled: [], conflicts: [] };
  const names = discoverLegacyArtifacts(root);
  if (names.length === 0) return result;

  const fundDir = pair ? resolveFundPath(path.join(root, LEGACY_EXCHANGE), pair) : null;
  if (!fundDir && names.some(isPerFundFile)) throw new Error('A fund pair is required to place legacy root state');

  const plans = names.map((name) => {
    const source = path.join(root, name);
    const existing = legacyRootArtifactCandidates(name, pair)
      .map((rel) => ({ rel, abs: path.join(root, rel) }))
      .filter(({ abs }) => lstatOrNull(abs));
    for (const { rel, abs } of existing) {
      if (!lstatOrNull(abs)?.isFile()) {
        result.conflicts.push({ artifact: name, existing: rel, reason: 'existing copy is not a regular file' });
      } else if (!filesIdentical(source, abs)) {
        result.conflicts.push({ artifact: name, existing: rel, reason: 'archive holds a different generation' });
      }
    }
    return { name, source, target: path.join(root, legacyRootArtifactTarget(name, pair)), reconcile: existing.length > 0 };
  });
  if (result.conflicts.length > 0) return result;

  for (const { name, source, target, reconcile } of plans) {
    if (reconcile) {
      fs.rmSync(source);
      result.reconciled.push(name);
      continue;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.renameSync(source, target);
    result.moved.push(name);
  }
  return result;
};

/**
 * Per-fund files whose skip on a both-copies collision could lose accounting
 * or unresolved placement blockers. When both copies exist the migration
 * cannot safely choose one, so it refuses rather than skip (issue #1399).
 */
const PAIR_MIGRATION_CONFLICT_FILES = [
  'state.json',
  'regime-state.json',
  'fill-ledger.json',
  'closed-trades.json',
  'manual-trades.json',
  'placement-intents.json',
];

module.exports = {
  PAIR_MIGRATION_CONFLICT_FILES,
  normalizeExchangeTreeToPairs,
  normalizeLegacyRootToNamespace,
  legacyRootArtifactTarget,
  legacyRootArtifactCandidates,
  isPerFundFile,
};
