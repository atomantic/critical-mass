#!/usr/bin/env node
/**
 * Pin the Umbrel manifests to a published release image.
 *
 *   node scripts/pin-umbrel.js v3.8.1 sha256:<index-digest>
 *
 * Rewrites the image pin in umbrel/docker-compose.yml and the version in
 * umbrel/umbrel-app.yml. The digest is the multi-arch index digest that the
 * Docker Build release job prints to its step summary. Release notes stay a
 * manual edit. Refuses to write when either pattern is not found.
 */
const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.join(__dirname, '..');
const TAG = /^v(\d+\.\d+\.\d+)$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
// Horizontal whitespace only: `\s` would also consume the line endings around the match.
const IMAGE_LINE = /^([ \t]*image:[ \t]*)ghcr\.io\/atomantic\/critical-mass:v\d+\.\d+\.\d+@sha256:[0-9a-f]{64}([ \t]*)$/m;
const VERSION_LINE = /^version:[ \t]*"?\d+\.\d+\.\d+"?[ \t]*$/m;

/**
 * @param {{ root?: string, tag: string, digest: string }} opts
 * @returns {string} the bare X.Y.Z version written to both manifests
 */
function pinUmbrel({ root = REPO_ROOT, tag, digest }) {
  const tagMatch = TAG.exec(tag || '');
  if (!tagMatch) throw new Error(`Tag must be vX.Y.Z (got: ${tag || 'none'})`);
  if (!DIGEST.test(digest || '')) throw new Error(`Digest must be sha256:<64 hex> (got: ${digest || 'none'})`);
  const version = tagMatch[1];

  const composePath = path.join(root, 'umbrel', 'docker-compose.yml');
  const appPath = path.join(root, 'umbrel', 'umbrel-app.yml');
  const compose = fs.readFileSync(composePath, 'utf8');
  const app = fs.readFileSync(appPath, 'utf8');

  if (!IMAGE_LINE.test(compose)) throw new Error(`No pinned image line found in ${composePath}`);
  if (!VERSION_LINE.test(app)) throw new Error(`No version line found in ${appPath}`);

  const image = `ghcr.io/atomantic/critical-mass:v${version}@${digest}`;
  const nextCompose = compose.replace(IMAGE_LINE, (_m, indent, trailing) => `${indent}${image}${trailing}`);
  const nextApp = app.replace(VERSION_LINE, `version: "${version}"`);

  // Write the app manifest first; if that fails, the compose file is still untouched.
  // If the compose write fails after the app write, restore the app manifest.
  fs.writeFileSync(appPath, nextApp);
  try {
    fs.writeFileSync(composePath, nextCompose);
  } catch (err) {
    fs.writeFileSync(appPath, app);
    throw err;
  }
  return version;
}

module.exports = { pinUmbrel };

if (require.main === module) {
  try {
    const [tag, digest] = process.argv.slice(2);
    const version = pinUmbrel({ tag, digest });
    console.log(`Pinned umbrel/ to v${version} (${digest}). Review releaseNotes in umbrel/umbrel-app.yml before opening the PR.`);
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    console.error('Usage: node scripts/pin-umbrel.js vX.Y.Z sha256:<index-digest>');
    process.exit(1);
  }
}
