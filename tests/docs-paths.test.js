const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

// Guards the engineering docs (AI-facing references) against drift after a
// reorganisation: every repo path they name must exist, and every relative
// markdown link (with its #anchor) must resolve.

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
const PATH_RE = /(?<![\w./-])((?:admin\/(?:src|tests)|src|scripts|engines|shared|tests|docs)\/[A-Za-z0-9_./-]+\.(?:jsx|js|mjs|cjs|ts|json|sh|md))(?![\w/-])/g;
const LINK_RE = /\]\(([^)\s]+)\)/g;
// Lines that mention a path only to say it no longer exists are historical, not stale.
const HISTORICAL_RE = /\b(retired|removed|deleted)\b/i;

const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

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
