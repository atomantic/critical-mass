// @ts-check
/** Refuse pre-v3.1.0 live layouts without migrating or touching their files. */
const fs = require('node:fs');
const path = require('node:path');
const { APP_ROOT, DATA_DIR } = require('./paths');
const { isLegacyRootArtifact, lstatOrNull } = require('./legacy-namespace-migration');
const { PER_FUND_FILES } = require('./fund-paths');
const exchanges = require('./exchanges');

const BRIDGE_RELEASE = 'v3.1.0';

/**
 * Exit status for a startup refusal that cannot clear on its own (BSD EX_CONFIG).
 * ecosystem.config.cjs lists it in `stop_exit_codes`, so PM2 leaves the process
 * stopped instead of restarting it into the same refusal every restart_delay.
 */
const EXIT_STARTUP_REFUSED = 78;

/** @param {string} dir @returns {string[]} */
const listIfPresent = (dir) => {
  try {
    return fs.readdirSync(dir);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
};

/** @param {{appRoot?: string, dataDir?: string}} [paths] @returns {string[]} */
const inspectLegacyLayout = ({ appRoot = APP_ROOT, dataDir = DATA_DIR } = {}) => {
  const found = ['keys.json', 'dry-run-state.json'].map((name) => path.join(appRoot, name)).filter(lstatOrNull);
  found.push(...listIfPresent(dataDir).filter(isLegacyRootArtifact).map((name) => path.join(dataDir, name)));
  // Only active filenames count. The bridge can leave older .bak/.backup
  // siblings in place; they do not make the current fund layout unsafe.
  for (const { name } of exchanges) {
    const dir = path.join(dataDir, name);
    found.push(...listIfPresent(dir).filter((file) => PER_FUND_FILES.includes(file)).map((file) => path.join(dir, file)));
  }
  return found.sort();
};

/**
 * @param {{processLabel: string, logger: {error: (message: string, data?: any) => void}, exit?: (status: number) => void, appRoot?: string, dataDir?: string}} options
 * @returns {boolean}
 */
const guardCurrentLayout = ({ processLabel, logger, exit = process.exit, appRoot, dataDir }) => {
  let found;
  try {
    found = inspectLegacyLayout({ appRoot, dataDir });
  } catch (err) {
    logger.error(`Refusing to start ${processLabel}: could not inspect the data layout: ${err.message}`);
    exit(EXIT_STARTUP_REFUSED);
    return false;
  }
  if (!found.length) return true;
  logger.error(`Refusing to start ${processLabel}: legacy data layout detected. Stop all processes and follow the ${BRIDGE_RELEASE} bridge steps in UPGRADE.md. No legacy layout files were changed.`, { legacyPaths: found });
  exit(EXIT_STARTUP_REFUSED);
  return false;
};

module.exports = { inspectLegacyLayout, guardCurrentLayout, EXIT_STARTUP_REFUSED };
