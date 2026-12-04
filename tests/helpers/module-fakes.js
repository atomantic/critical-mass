// Load one production module fresh over fakes seeded into require.cache, for
// modules that destructure their dependencies at load time.
const Module = require('node:module');
const path = require('node:path');

const SRC = path.join(__dirname, '..', '..', 'src');
const resolve = (id) => require.resolve(path.join(SRC, id));

const cached = (file, exports) => {
  const entry = new Module(file);
  entry.filename = file;
  entry.loaded = true;
  entry.exports = exports;
  return entry;
};

/**
 * Require the src-relative module `id` fresh, with each `fakes[depId]`
 * (a `(actual) => exports` function, given the real module's exports) replacing
 * that module while it loads. Modules first loaded under the fakes are evicted
 * afterwards and the previous cache entries come back, so nothing leaks.
 * @param {string} id
 * @param {Record<string, (actual: any) => any>} [fakes]
 * @returns {any}
 */
const loadWithFakes = (id, fakes = {}) => {
  const target = resolve(id);
  // Load the real graph first so only the target and its fakes are replaced.
  require(target);
  const seeded = Object.entries(fakes).map(([depId, fake]) => {
    const file = resolve(depId);
    return [file, fake(require(file))];
  });
  const before = new Set(Object.keys(require.cache));
  const saved = new Map();
  for (const file of [target, ...seeded.map(([file]) => file)]) {
    if (!saved.has(file)) saved.set(file, require.cache[file]);
    delete require.cache[file];
  }
  for (const [file, exports] of seeded) require.cache[file] = cached(file, exports);
  try {
    return require(target);
  } finally {
    for (const file of Object.keys(require.cache)) {
      if (!before.has(file)) delete require.cache[file];
    }
    for (const [file, entry] of saved) {
      if (entry) require.cache[file] = entry;
      else delete require.cache[file];
    }
  }
};

module.exports = { loadWithFakes };
