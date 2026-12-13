const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

// Guards the engineering docs (AI-facing references) against drift after a
// reorganisation: every repo path they name must exist, every relative
// markdown link (with its #anchor) must resolve, every backticked function or
// constant name must still appear in tracked source, and every bare file name
// in the AGENTS.md module index must exist under its src/<dir>/.

const root = path.join(__dirname, '..');
const docFiles = [
  ...fs.readdirSync(path.join(root, 'docs'))
    .filter((name) => name.endsWith('.md'))
    .map((name) => path.join('docs', name)),
  'UPGRADE.md',
  'README.md',
  'AGENTS.md',
];

// Repo-relative paths named in prose or code, e.g. `src/regime/regime-engine.js:runEngine`.
const PATH_RE = /(?<![\w./-])((?:admin\/(?:src|tests)|src|scripts|engines|shared|tests|docs|\.changelogs)\/[A-Za-z0-9_./-]+\.(?:jsx|js|mjs|cjs|ts|json|sh|md))(?![\w/-])/g;
const LINK_RE = /\]\(([^)\s]+)\)/g;
// Lines that mention a path only to say it no longer exists are historical, not stale.
const HISTORICAL_RE = /\b(retired|removed|deleted)\b/i;
// Release-file templates such as .changelogs/vX.Y.Z.md name a version, not a file.
const PLACEHOLDER_RE = /X\.Y\.Z/;

const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

// Tracked files only, so untracked build output and node_modules never count.
const tracked = new Set(execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean));
const SOURCE_RE = /\.(?:js|jsx|mjs|cjs|ts|json|sh|ya?ml|css|html)$/;
const LOCKFILE_RE = /(?:^|\/)package-lock\.json$/;
// Backticked camelCase or UPPER_SNAKE names; shell variables in examples go in the allowlist.
const SYMBOL_RE = /^(?:[a-z][a-zA-Z0-9]*[A-Z][a-zA-Z0-9]*|[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)$/;
const SYMBOL_ALLOWLIST = new Set(['OPERATOR_PASSWORD']);
// Names from the docs that appear as whole identifiers somewhere in tracked source.
// Markdown is excluded from the corpus, so a doc cannot vouch for its own name.
const namesFoundInSource = (names) => {
  const found = new Set();
  if (names.size === 0) return found;
  const re = new RegExp(`(?<![A-Za-z0-9_$])(?:${[...names].join('|')})(?![A-Za-z0-9_$])`, 'g');
  for (const rel of tracked) {
    if (!SOURCE_RE.test(rel) || LOCKFILE_RE.test(rel)) continue;
    for (const match of read(rel).matchAll(re)) found.add(match[0]);
  }
  return found;
};

const headingSlugs = (text) => {
  const slugs = new Set();
  let fenced = false;
  for (const line of text.split('\n')) {
    if (line.startsWith('```')) { fenced = !fenced; continue; }
    const match = !fenced && line.match(/^#{1,6}\s+(.*)$/);
    if (!match) continue;
    slugs.add(match[1]
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/`/g, '')
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N} _-]/gu, '')
      .replace(/ /g, '-'));
  }
  return slugs;
};

test('every repo path named in the engineering docs exists', () => {
  const missing = [];
  for (const doc of docFiles) {
    read(doc).split('\n').forEach((line, index) => {
      if (HISTORICAL_RE.test(line)) return;
      for (const match of line.matchAll(PATH_RE)) {
        if (PLACEHOLDER_RE.test(match[1])) continue;
        if (!fs.existsSync(path.join(root, match[1]))) {
          missing.push(`${doc}:${index + 1} ${match[1]}`);
        }
      }
    });
  }
  assert.deepEqual(missing, []);
});

test('every relative markdown link in the docs resolves, including anchors', () => {
  const broken = [];
  for (const doc of docFiles) {
    const text = read(doc);
    for (const match of text.matchAll(LINK_RE)) {
      const target = match[1];
      if (/^(https?:|mailto:)/.test(target)) continue;
      const [file, anchor] = target.split('#');
      const targetDoc = file ? path.normalize(path.join(path.dirname(doc), file)) : doc;
      const targetPath = path.join(root, targetDoc);
      if (!fs.existsSync(targetPath)) {
        broken.push(`${doc}: ${target} (missing file)`);
        continue;
      }
      if (anchor && targetDoc.endsWith('.md') && !headingSlugs(read(targetDoc)).has(anchor)) {
        broken.push(`${doc}: ${target} (missing anchor)`);
      }
    }
  }
  assert.deepEqual(broken, []);
});

test('every backticked function or constant name in the docs appears in tracked source', () => {
  const uses = [];
  for (const doc of docFiles) {
    read(doc).split('\n').forEach((line, index) => {
      for (const match of line.matchAll(/`([^`\s]+)`/g)) {
        const name = match[1];
        if (SYMBOL_RE.test(name) && !SYMBOL_ALLOWLIST.has(name)) uses.push({ doc, line: index + 1, name });
      }
    });
  }
  const found = namesFoundInSource(new Set(uses.map((use) => use.name)));
  const missing = uses.filter((use) => !found.has(use.name)).map((use) => `${use.doc}:${use.line} ${use.name}`);
  assert.deepEqual(missing, []);
});

test('every bare file name in the AGENTS.md module index exists under its src/<dir>/', () => {
  // Bullets look like "- **`src/engine/`, `src/ipc/`** (...): `ipc-server.js` ...". A bare name
  // resolves under any src/ dir opened on its line, at any depth (adapters and dca-legacy nest files).
  const missing = [];
  read('AGENTS.md').split('\n').forEach((line, index) => {
    if (!line.startsWith('- **`src/')) return;
    const dirs = [...line.matchAll(/\*\*((?:`src\/[^`]+`,?\s*)+)\*\*/g)]
      .flatMap((m) => [...m[1].matchAll(/`(src\/[^`]+)`/g)].map((d) => d[1]));
    for (const match of line.matchAll(/`([\w.-]+\.(?:js|mjs|cjs|jsx))`/g)) {
      const name = match[1];
      const found = [...tracked].some((rel) => path.posix.basename(rel) === name
        && dirs.some((dir) => rel.startsWith(dir)));
      if (!found) missing.push(`AGENTS.md:${index + 1} ${name} (not under ${dirs.join(', ')})`);
    }
  });
  assert.deepEqual(missing, []);
});

test('every root-level or config file name in the docs is a tracked file', () => {
  const basenames = new Set([...tracked].map((rel) => path.posix.basename(rel)));
  const missing = [];
  for (const doc of docFiles) {
    read(doc).split('\n').forEach((line, index) => {
      if (HISTORICAL_RE.test(line)) return;
      // Data files (state.json, config.json) live under data/ and are not tracked, so only code, config and docs count.
      for (const match of line.matchAll(/`([\w.-]+\.(?:js|mjs|cjs|jsx|ts|ya?ml|sh|md))`/g)) {
        if (!basenames.has(match[1])) missing.push(`${doc}:${index + 1} ${match[1]}`);
      }
    });
  }
  assert.deepEqual(missing, []);
});
