// @ts-check
/**
 * Issue #2619: every notification event type is catalogued once in
 * shared/notification-events.mjs, and everything else (emoji, critical set,
 * settings defaults and schema, aliases, UI groups) derives from it.
 *
 * This test ties the emitters to the catalog by scanning the backend for
 * `emitTradeEvent('<type>'` literals, so a new event type cannot ship without
 * an entry (and therefore a mute switch), and a catalog entry cannot outlive
 * its emitter.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const catalog = require('../shared/notification-events.mjs');
const { NOTIFICATION_DEFAULTS, NOTIFICATION_CONFIG_SCHEMA } = require('../src/config/settings/notification');
const { CRITICAL_EVENTS, resolveNotificationEventKey } = require('../src/gateway/notifier');

const ROOT = path.join(__dirname, '..');
const SCAN_TARGETS = ['src', 'server.js', 'engines'];
// The only places allowed to touch the raw 'trade' channel: the emitter itself
// and the gateway's IPC re-emit of an engine's already-built event.
const RAW_EMIT_ALLOWED = new Set(['src/trade-events.js', 'src/ipc/realtime-proxy.js']);

const LITERAL_RE = /\bemitTradeEvent\(\s*(['"`])([A-Za-z0-9_]+)\1/g;
const RAW_EMIT_RE = /\.emit\(\s*(['"`])trade\1/;

/** Drop comments so a commented-out or documented call is not an emitter. */
const stripComments = (source) => source
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:'"`])\/\/.*$/gm, '$1');

/**
 * @param {string} source
 * @returns {string[]} event types passed as literals to emitTradeEvent
 */
const emittedLiterals = (source) => [...stripComments(source).matchAll(LITERAL_RE)].map((match) => match[2]);

const listJsFiles = (target) => {
  const full = path.join(ROOT, target);
  if (!fs.existsSync(full)) return [];
  if (fs.statSync(full).isFile()) return [target];
  return fs.readdirSync(full, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.js'))
    .map((entry) => path.relative(ROOT, path.join(entry.parentPath, entry.name)));
};

/** @returns {Array<{ file: string, source: string }>} */
const backendSources = () => SCAN_TARGETS.flatMap(listJsFiles)
  .map((file) => ({ file: file.split(path.sep).join('/'), source: fs.readFileSync(path.join(ROOT, file), 'utf8') }));

/**
 * Compare a set of emitted literals with the catalog.
 * @param {Iterable<string>} literals
 * @returns {{ uncatalogued: string[], unemitted: string[] }}
 */
const checkAgainstCatalog = (literals) => {
  const emitted = new Set(literals);
  const known = new Set(catalog.NOTIFICATION_EVENTS.map((event) => event.key));
  // A switch whose only emitter is an alias (body_tp_filled -> tp_filled) is emitted.
  const emittedKeys = new Set([...emitted].map((type) => resolveNotificationEventKey(type)));
  return {
    uncatalogued: [...emitted].filter((type) => !known.has(type)).sort(),
    unemitted: catalog.NOTIFICATION_EVENTS
      .filter((event) => !event.legacy)
      .filter((event) => !emitted.has(event.key) && !emittedKeys.has(event.key))
      .map((event) => event.key)
      .sort(),
  };
};

describe('notification event catalog matches the emitters (issue #2619)', () => {
  const sources = backendSources();

  it('scans the backend sources', () => {
    assert.ok(sources.some(({ file }) => file === 'src/regime/regime-engine.js'));
    assert.ok(sources.some(({ file }) => file === 'src/trade-events.js'));
  });

  it('every emitTradeEvent literal is catalogued, and every live catalog entry has an emitter', () => {
    const literals = sources.flatMap(({ source }) => emittedLiterals(source));
    const { uncatalogued, unemitted } = checkAgainstCatalog(literals);
    assert.deepEqual(uncatalogued, [], 'emitted types missing from shared/notification-events.mjs');
    assert.deepEqual(unemitted, [], 'catalog entries nothing emits (mark them legacy, or delete them)');
  });

  it('no raw emit(\'trade\') remains outside the emitter and the IPC re-emit', () => {
    const offenders = sources
      .filter(({ file, source }) => !RAW_EMIT_ALLOWED.has(file) && RAW_EMIT_RE.test(stripComments(source)))
      .map(({ file }) => file);
    assert.deepEqual(offenders, []);
  });

  it('flags an uncatalogued literal and an emitter-less entry (the scan can fail)', () => {
    const planted = emittedLiterals(`
      tradeEvents.emitTradeEvent('brand_new_event', 'coinbase', 'hi');
      // tradeEvents.emitTradeEvent('commented_out', 'coinbase', 'ignored');
      tradeEvents.emitTradeEvent(
        'multi_line_event',
        'coinbase',
        'hi',
      );
    `);
    assert.deepEqual(planted, ['brand_new_event', 'multi_line_event']);
    assert.deepEqual(checkAgainstCatalog(planted).uncatalogued, ['brand_new_event', 'multi_line_event']);
    assert.ok(checkAgainstCatalog([]).unemitted.includes('safe_mode'));
    assert.deepEqual(checkAgainstCatalog(['tp_filled']).unemitted.includes('tp_filled'), false);
    assert.deepEqual(checkAgainstCatalog(['body_tp_filled']).unemitted.includes('tp_filled'), false);
  });
});

describe('everything else derives from the catalog (issue #2619)', () => {
  const switches = catalog.NOTIFICATION_SWITCHES;

  it('has unique keys, and aliases point at a real switch', () => {
    const keys = catalog.NOTIFICATION_EVENTS.map((event) => event.key);
    assert.equal(new Set(keys).size, keys.length);
    for (const event of catalog.NOTIFICATION_EVENTS.filter((entry) => entry.aliasOf)) {
      assert.ok(switches.some((entry) => entry.key === event.aliasOf), `${event.key} -> ${event.aliasOf}`);
    }
  });

  it('settings defaults and the schema carry exactly one boolean per switch', () => {
    const keys = switches.map((event) => event.key).sort();
    assert.deepEqual(Object.keys(NOTIFICATION_DEFAULTS.events).sort(), keys);
    assert.deepEqual(Object.keys(NOTIFICATION_CONFIG_SCHEMA.events.fields).sort(), keys);
    for (const event of switches) assert.equal(NOTIFICATION_DEFAULTS.events[event.key], event.defaultEnabled === true, event.key);
  });

  it('the notifier critical set is the catalog critical flag', () => {
    const critical = catalog.NOTIFICATION_EVENTS.filter((event) => event.critical).map((event) => event.key).sort();
    assert.deepEqual([...CRITICAL_EVENTS].sort(), critical);
    assert.ok(CRITICAL_EVENTS.has('api_key_denied'));
  });

  it('keeps the legacy keys loadable but never renders them', () => {
    assert.deepEqual([...catalog.LEGACY_NOTIFICATION_EVENT_KEYS].sort(),
      ['depth_pause', 'entry_filled', 'orders_consolidated', 'sell_placed']);
    const rendered = catalog.notificationEventGroups().flatMap(({ events }) => events.map((event) => event.key));
    for (const key of catalog.LEGACY_NOTIFICATION_EVENT_KEYS) {
      assert.ok(key in NOTIFICATION_DEFAULTS.events, `${key} is still accepted on load`);
      assert.equal(rendered.includes(key), false, `${key} is not rendered`);
    }
  });

  it('renders every non-legacy switch exactly once, under no Simple DCA heading', () => {
    const groups = catalog.notificationEventGroups();
    const rendered = groups.flatMap(({ events }) => events.map((event) => event.key));
    const expected = switches.filter((event) => !event.legacy).map((event) => event.key);
    assert.deepEqual([...rendered].sort(), [...expected].sort());
    assert.equal(groups.some(({ group }) => group === 'Simple DCA'), false);
    assert.equal(catalog.NOTIFICATION_EVENT_GROUPS.includes('Simple DCA'), false);
  });

  it('body_tp_* events use their TP switch and its emoji', () => {
    assert.equal(catalog.notificationEmoji('body_tp_filled'), catalog.notificationEmoji('tp_filled'));
    assert.equal(catalog.notificationEmoji('body_tp_placed'), catalog.notificationEmoji('tp_placed'));
    assert.notEqual(catalog.notificationEmoji('body_tp_filled'), catalog.DEFAULT_NOTIFICATION_EMOJI);
    assert.equal(catalog.notificationEmoji('never_heard_of_it'), catalog.DEFAULT_NOTIFICATION_EMOJI);
  });
});
