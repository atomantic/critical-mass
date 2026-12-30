const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

// Discover write-then-publish publishers: a sync or async write (or descriptor
// open for write/append) to the same name that is then renamed or hard-linked
// into place. Moves/quarantines without a write to that source are fine.
const PUBLISH = String.raw`fs\.(?:promises\.)?(?:renameSync|rename|linkSync|link)\(\s*([A-Za-z_$][\w$]*)\s*,`;
const ownsPublication = (source) => {
  const names = [...source.matchAll(new RegExp(PUBLISH, 'g'))].map((match) => match[1]);
  return names.some((name) => {
    const escaped = name.replace(/[$]/g, '\\$');
    return new RegExp(`fs\\.(?:writeFileSync|appendFileSync)\\(\\s*${escaped}\\s*,`).test(source)
      || new RegExp(`fs\\.copyFileSync\\([^,]+,\\s*${escaped}\\s*[,)]`).test(source)
      || new RegExp(`fs\\.openSync\\(\\s*${escaped}\\s*,\\s*['"](?:w|a)`).test(source)
      || new RegExp(`fs\\.promises\\.(?:writeFile|appendFile)\\(\\s*${escaped}\\s*,`).test(source)
      || new RegExp(`fs\\.promises\\.copyFile\\([^,]+,\\s*${escaped}\\s*[,)]`).test(source)
      || new RegExp(`fs\\.promises\\.open\\(\\s*${escaped}\\s*,\\s*['"](?:w|a)`).test(source)
      || new RegExp(`fs\\.(?:writeFile|appendFile)\\(\\s*${escaped}\\s*,`).test(source)
      || new RegExp(`fs\\.copyFile\\([^,]+,\\s*${escaped}\\s*[,)]`).test(source)
      || new RegExp(`fs\\.open\\(\\s*${escaped}\\s*,\\s*['"](?:w|a)`).test(source);
  });
};

test('publication discovery detects direct, copied and descriptor writes but excludes moves', () => {
  for (const write of ["fs.writeFileSync(tmp, data)", "fs.copyFileSync(src, tmp)", "const fd = fs.openSync(tmp, 'wx'); fs.writeFileSync(fd, data)"]) {
    assert.equal(ownsPublication(`${write}; fs.renameSync(tmp, target)`), true);
  }
  assert.equal(ownsPublication('fs.writeFileSync(other, bytes); fs.renameSync(source, quarantine)'), false);
});

test('publication discovery detects hard-link publishers and async rename/link publishers', () => {
  assert.equal(ownsPublication('fs.writeFileSync(tmp, data); fs.linkSync(tmp, target)'), true);
  assert.equal(ownsPublication("fs.openSync(tmp, 'w'); fs.linkSync(tmp, target)"), true);
  assert.equal(ownsPublication('await fs.promises.writeFile(tmp, data); await fs.promises.rename(tmp, target)'), true);
  assert.equal(ownsPublication("await fs.promises.open(tmp, 'wx'); await fs.promises.link(tmp, target)"), true);
  assert.equal(ownsPublication('await fs.promises.copyFile(src, tmp); await fs.promises.link(tmp, target)'), true);
});

test('publication discovery detects callback-style writes followed by a rename or link', () => {
  assert.equal(ownsPublication('fs.writeFile(tmp, data, () => fs.rename(tmp, target, done))'), true);
  assert.equal(ownsPublication("fs.open(tmp, 'w', (err, fd) => fs.link(tmp, target, done))"), true);
  assert.equal(ownsPublication('fs.copyFile(src, tmp, () => fs.rename(tmp, target, done))'), true);
  assert.equal(ownsPublication('fs.writeFile(other, bytes, done); fs.rename(source, quarantine, done)'), false);
});

test('publication discovery excludes async move-only renames and links without a write to the source', () => {
  assert.equal(ownsPublication('await fs.promises.writeFile(other, bytes); await fs.promises.rename(source, quarantine)'), false);
  assert.equal(ownsPublication('await fs.promises.link(source, alias); await fs.promises.unlink(source)'), false);
});

test('durable publication has one owner: storage/durable-write.js', () => {
  const root = path.join(__dirname, '..', 'src');
  const allowlist = new Set(['storage/durable-write.js']);
  const offenders = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.name.endsWith('.js') && !allowlist.has(path.relative(root, file)) && ownsPublication(fs.readFileSync(file, 'utf8'))) {
        offenders.push(path.relative(root, file));
      }
    }
  };
  walk(root);
  assert.deepEqual(offenders, [], 'Move new file publishers into durable-write.js');
  const owner = fs.readFileSync(path.join(root, 'storage/durable-write.js'), 'utf8');
  assert.deepEqual([...owner.matchAll(/require\(['"]([^'"]+)['"]\)/g)].map((match) => match[1]).sort(), ['crypto', 'fs', 'path', './fsync-dir'].sort());
  for (const name of ['backup/backup-legacy-layout.js', 'logger.js']) {
    assert.doesNotMatch(fs.readFileSync(path.join(root, name), 'utf8'), /require\(['"][^'"]*(?:dca-legacy-state|regime-state-store)['"]\)/);
  }
});
