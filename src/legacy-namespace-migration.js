// @ts-check
/** Read-only inventory helpers for layouts predating exchange namespaces. */
const fs = require('fs');

/** The single exchange that existed before namespacing. */
const LEGACY_EXCHANGE = 'coinbase';

/** Fixed-name legacy artifacts, in the order the original migration moved them. */
const LEGACY_FILES = ['state.json', 'transactions.tsv', 'optimizer-cache.json'];

/** Legacy price caches: `btc-price-cache-<interval>.json` (backups excluded by the suffix). */
const isLegacyPriceCache = (name) => name.startsWith('btc-price-cache') && name.endsWith('.json');

/**
 * Whether a data-root file name is one of the pre-namespace artifacts
 * `discoverLegacyArtifacts` would migrate.
 * @param {string} name
 * @returns {boolean}
 */
const isLegacyRootArtifact = (name) => LEGACY_FILES.includes(name) || isLegacyPriceCache(name);

/** Cross-process ownership marker. Dot-prefixed so exchange/backup scans skip it. */
const LOCK_FILENAME = '.legacy-namespace-migration.lock';

/** @param {string} p @returns {fs.Stats|null} */
const lstatOrNull = (p) => {
  try {
    return fs.lstatSync(p);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
};

/**
 * Byte-for-byte comparison without loading large price caches whole.
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
const filesIdentical = (a, b) => {
  const sa = fs.statSync(a);
  const sb = fs.statSync(b);
  if (sa.size !== sb.size) return false;
  if (sa.ino === sb.ino && sa.dev === sb.dev) return true;
  const CHUNK = 1 << 16;
  const bufA = Buffer.alloc(CHUNK);
  const bufB = Buffer.alloc(CHUNK);
  const fa = fs.openSync(a, 'r');
  try {
    const fb = fs.openSync(b, 'r');
    try {
      let offset = 0;
      while (offset < sa.size) {
        const na = fs.readSync(fa, bufA, 0, CHUNK, offset);
        const nb = fs.readSync(fb, bufB, 0, CHUNK, offset);
        if (na === 0 || na !== nb) return false;
        if (!bufA.subarray(0, na).equals(bufB.subarray(0, nb))) return false;
        offset += na;
      }
      return true;
    } finally {
      fs.closeSync(fb);
    }
  } finally {
    fs.closeSync(fa);
  }
};

/**
 * Every legacy artifact still sitting at the data root, as a regular file.
 * @param {string} dataDir
 * @returns {string[]}
 */
const discoverLegacyArtifacts = (dataDir) => {
  if (!fs.existsSync(dataDir)) return [];
  const entries = fs.readdirSync(dataDir, { withFileTypes: true }).filter((e) => e.isFile());
  const names = new Set(entries.map((e) => e.name));
  const fixed = LEGACY_FILES.filter((name) => names.has(name));
  const caches = entries.map((e) => e.name).filter(isLegacyPriceCache).sort();
  return [...fixed, ...caches];
};

module.exports = {
  discoverLegacyArtifacts,
  isLegacyRootArtifact,
  filesIdentical,
  lstatOrNull,
  LEGACY_EXCHANGE,
  LOCK_FILENAME,
};
