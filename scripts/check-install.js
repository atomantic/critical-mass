#!/usr/bin/env node
// @ts-check
const fs = require('node:fs');
const path = require('node:path');

/** @param {string} file */
function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** @param {string} file */
function installedVersion(file) {
  try {
    return readJson(file).version;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined;
    throw error;
  }
}

/** @param {string} projectDir */
function checkInstall(projectDir) {
  if (process.env.CRITICAL_MASS_SKIP_INSTALL_CHECK === '1') return true;

  const mismatches = [];
  try {
    const manifest = readJson(path.join(projectDir, 'package.json'));
    const lockfile = readJson(path.join(projectDir, 'package-lock.json'));
    const direct = { ...manifest.dependencies, ...manifest.devDependencies };
    for (const name of Object.keys(direct).sort()) {
      const location = `node_modules/${name}`;
      const locked = lockfile.packages?.[location]?.version;
      if (!locked) {
        mismatches.push(`  ${name}: no version pinned in package-lock.json`);
        continue;
      }
      const installed = installedVersion(path.join(projectDir, location, 'package.json'));
      if (installed !== locked) {
        const state = installed ? `${installed} installed` : 'not installed';
        mismatches.push(`  ${name}: ${state} (lockfile ${locked})`);
      }
    }
  } catch (error) {
    console.error(`Could not check installed dependencies: ${error.message}`);
    return false;
  }

  if (!mismatches.length) return true;
  console.error([
    'Installed dependencies do not match package-lock.json:',
    ...mismatches,
    'Run: npm ci && npm ci --prefix admin',
  ].join('\n'));
  return false;
}

module.exports = { checkInstall };

if (require.main === module) {
  process.exitCode = checkInstall(path.resolve(process.argv[2] ?? '.')) ? 0 : 1;
}
