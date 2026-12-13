// @ts-check
/**
 * createSection (#2635): one declaration drives both the merge-on-read (with
 * read-time validation) and the nested merge-on-write of a settings section.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { createSection } = require('../src/config/settings/section');
const sections = require('../shared/settings-sections.mjs');

/** A section over an in-memory config, with a logger that records warnings. */
const harness = (key, declaration, stored) => {
  const state = { config: { exchanges: {}, global: stored === undefined ? {} : { [key]: stored } } };
  const warnings = [];
  const section = createSection({ key, ...declaration }, {
    loadConfig: () => state.config,
    mutateConfigAsync: async (mutator) => {
      const next = structuredClone(state.config);
      mutator(next);
      state.config = next;
      return next;
    },
    logger: { warn: (message, data) => warnings.push({ message, data }) },
  });
  return { section, warnings, state };
};

/**
 * Every numeric and boolean leaf in a declaration, with a stored value that
 * fails its rule.
 * @returns {Array<{ path: string[], invalid: unknown }>}
 */
const invalidLeaves = (defaults, schema, prefix = []) => Object.entries(defaults).flatMap(([name, fallback]) => {
  const rule = schema[name];
  // Hand-edit-only defaults (no PUT rule) and arrays are covered separately.
  if (!rule) return [];
  if (rule.type === 'object') return invalidLeaves(fallback, rule.fields, [...prefix, name]);
  if (rule.type === 'boolean') return [{ path: [...prefix, name], invalid: 'yes' }];
  if (rule.type === 'number') return [{ path: [...prefix, name], invalid: rule.max + 1 }];
  return [];
});

const nest = (path, value) => path.reduceRight((inner, name) => ({ [name]: inner }), value);
const pick = (object, path) => path.reduce((value, name) => value[name], object);

describe('createSection read-time validation', () => {
  const minimumLeaves = { notifications: 8, backup: 6, sentinel: 5, arbitrage: 21 };
  for (const [key, declaration] of /** @type {const} */ ([
    ['notifications', sections.notifications],
    ['backup', sections.backup],
    ['sentinel', sections.sentinel],
    ['arbitrage', sections.arbitrage],
  ])) {
    const leaves = invalidLeaves(declaration.defaults, declaration.schema);

    it(`${key}: covers every numeric and boolean leaf`, () => {
      assert.ok(leaves.length >= minimumLeaves[key], `${key} leaves: ${leaves.length}`);
    });

    for (const { path, invalid } of leaves) {
      it(`${key}.${path.join('.')}: an invalid stored value reads as the default with one warning`, () => {
        const { section, warnings } = harness(key, declaration, nest(path, invalid));
        assert.deepEqual(pick(section.get(), path), pick(declaration.defaults, path));
        assert.deepEqual(pick(section.get(), path), pick(declaration.defaults, path));
        assert.equal(warnings.length, 1, JSON.stringify(warnings));
        assert.equal(warnings[0].data.field, path.join('.'));
        assert.equal(warnings[0].data.section, key);
      });
    }
  }

  it('a hand-edited rateLimitMs below the schema minimum reads as 5000', () => {
    const { section, warnings } = harness('notifications', sections.notifications, { rateLimitMs: 10 });
    assert.equal(section.get().rateLimitMs, 5000);
    assert.match(warnings[0].message, /rateLimitMs/);
    assert.match(warnings[0].data.reason, />= 1000/);
  });

  it('warns again only when the stored value changes', () => {
    const { section, warnings, state } = harness('backup', sections.backup, { maxBackups: 0 });
    section.get();
    section.get();
    assert.equal(warnings.length, 1);
    state.config.global.backup.maxBackups = -1;
    section.get();
    section.get();
    assert.equal(warnings.length, 2);
  });

  it('an invalid stored bot token is never written to the warning', () => {
    const token = '9'.repeat(201);
    const { section, warnings } = harness('notifications', sections.notifications, {
      telegram: { botToken: token, chatId: 12345 },
    });
    const config = section.get();
    assert.equal(config.telegram.botToken, '');
    assert.equal(config.telegram.chatId, '');
    assert.equal(warnings.length, 2);
    const logged = JSON.stringify(warnings);
    assert.ok(!logged.includes(token), 'the bot token must not be logged');
    assert.ok(!logged.includes('12345'), 'the chat id must not be logged');
    assert.deepEqual(warnings.map(({ data }) => data.field).sort(), ['telegram.botToken', 'telegram.chatId']);
  });

  it('a stored object field that is not an object reads as its defaults', () => {
    const { section, warnings } = harness('notifications', sections.notifications, { quietHours: 'off' });
    assert.deepEqual(section.get().quietHours, sections.notifications.defaults.quietHours);
    assert.equal(warnings.length, 1);
  });

  it('leaves out undeclared keys and never reads the read-only timezone', () => {
    const { section } = harness('notifications', sections.notifications, {
      enabled: true, timezone: 'Pacific/Honolulu', lastSentAt: 'x', telegram: { botToken: 't', extra: 1 },
    });
    const config = section.get();
    assert.equal(config.enabled, true);
    assert.equal(Object.hasOwn(config, 'timezone'), false);
    assert.equal(Object.hasOwn(config, 'lastSentAt'), false);
    assert.deepEqual(config.telegram, { botToken: 't', chatId: '' });
  });

  it('keeps legacy event keys readable', () => {
    const { section } = harness('notifications', sections.notifications, { events: { entry_filled: false } });
    assert.equal(section.get().events.entry_filled, false);
    assert.equal(section.get().events.depth_pause, false);
  });

  it('returns defaults when nothing is stored, without sharing them', () => {
    const { section } = harness('backup', sections.backup, undefined);
    const config = section.get();
    assert.deepEqual(config, sections.backup.defaults);
    config.maxBackups = 99;
    assert.equal(sections.backup.defaults.maxBackups, 7);
  });
});

describe('createSection array fields', () => {
  const good = { name: 'Mine', url: 'http://192.168.1.10:1200/rss', enabled: true };
  const other = { name: 'Other', url: 'https://example.com/rss' };

  it('keeps the valid feeds and drops a bad entry with exactly one warning', () => {
    const feeds = [good, { name: 'No URL' }, other];
    const { section, warnings } = harness('sentinel', sections.sentinel, { feeds });
    assert.deepEqual(section.get().feeds, [good, other]);
    assert.deepEqual(section.get().feeds, [good, other]);
    assert.equal(warnings.length, 1, JSON.stringify(warnings));
    assert.equal(warnings[0].data.field, 'feeds[1]');
    assert.match(warnings[0].message, /dropping the entry/);
  });

  it('never logs the value of a dropped entry', () => {
    const { section, warnings } = harness('sentinel', sections.sentinel, {
      feeds: [good, { name: 'secret-feed-name', url: 42 }],
    });
    assert.deepEqual(section.get().feeds, [good]);
    assert.ok(!JSON.stringify(warnings).includes('secret-feed-name'));
  });

  it('keeps valid keywords and drops a non-string one', () => {
    const { section, warnings } = harness('sentinel', sections.sentinel, { keywords: { critical: ['a', 7, 'b'] } });
    const { keywords } = section.get();
    assert.deepEqual(keywords.critical, ['a', 'b']);
    assert.deepEqual(keywords.warning, sections.sentinel.defaults.keywords.warning);
    assert.equal(warnings.length, 1);
  });

  it('reads the default list when the stored value is not an array', () => {
    const { section, warnings } = harness('sentinel', sections.sentinel, { feeds: 'http://x' });
    assert.deepEqual(section.get().feeds, sections.sentinel.defaults.feeds);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].data.field, 'feeds');
  });

  it('reads the default list when no stored entry is valid', () => {
    const { section } = harness('sentinel', sections.sentinel, { feeds: [{ name: 'x' }, 5] });
    assert.deepEqual(section.get().feeds, sections.sentinel.defaults.feeds);
  });

  it('keeps an operator-emptied feed list empty', () => {
    const { section, warnings } = harness('sentinel', sections.sentinel, { feeds: [] });
    assert.deepEqual(section.get().feeds, []);
    assert.equal(warnings.length, 0);
  });

  it('keeps the first maxLength valid entries of an over-long list', () => {
    const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    const quoteCurrencies = Array.from({ length: 42 }, (_, i) => `A${letters[Math.floor(i / 26)]}${letters[i % 26]}`);
    const { section, warnings } = harness('arbitrage', sections.arbitrage, { quoteCurrencies });
    assert.deepEqual(section.get().quoteCurrencies, quoteCurrencies.slice(0, 40));
    assert.equal(warnings.length, 1);
    assert.match(warnings[0].message, /keeping the first 40/);
  });

  it('keeps every sentinel feed, however many there are', () => {
    const feeds = Array.from({ length: 52 }, (_, index) => ({ name: `f${index}`, url: `https://example.com/${index}` }));
    const { section, warnings } = harness('sentinel', sections.sentinel, { feeds });
    assert.deepEqual(section.get().feeds, feeds);
    assert.equal(warnings.length, 0);
  });

  it('arbitrage quoteCurrencies keeps valid codes, and falls back below minLength', () => {
    const one = harness('arbitrage', sections.arbitrage, { quoteCurrencies: ['USD', 'bad', 'EUR'] });
    assert.deepEqual(one.section.get().quoteCurrencies, ['USD', 'EUR']);
    assert.equal(one.warnings.length, 1);
    const empty = harness('arbitrage', sections.arbitrage, { quoteCurrencies: [] });
    assert.deepEqual(empty.section.get().quoteCurrencies, sections.arbitrage.defaults.quoteCurrencies);
  });

  it('a read leaves the stored list untouched', () => {
    const feeds = [good, { name: 'No URL' }];
    const { section, state } = harness('sentinel', sections.sentinel, { feeds });
    section.get();
    assert.deepEqual(state.config.global.sentinel.feeds, feeds);
  });
});

describe('createSection update', () => {
  it('merges nested objects and keeps stored siblings and invalid values untouched', async () => {
    const { section, state } = harness('notifications', sections.notifications, {
      enabled: true,
      rateLimitMs: 10,
      telegram: { botToken: 'secret', chatId: '1' },
      events: { buy_filled: false, entry_filled: true },
    });
    await section.updateAsync({ telegram: { chatId: '2' }, events: { tp_filled: false } });
    assert.deepEqual(state.config.global.notifications, {
      enabled: true,
      rateLimitMs: 10,
      telegram: { botToken: 'secret', chatId: '2' },
      events: { buy_filled: false, entry_filled: true, tp_filled: false },
    });
  });

  it('a stored 60 Max Backups survives an unrelated edit', async () => {
    const { section, state } = harness('backup', sections.backup, { maxBackups: 60 });
    await section.updateAsync({ enabled: false });
    assert.deepEqual(state.config.global.backup, { maxBackups: 60, enabled: false });
    assert.equal(section.get().maxBackups, 60);
    await section.updateAsync({ maxBackups: 100 });
    assert.equal(section.get().maxBackups, 100);
  });

  it('creates the section when none is stored', async () => {
    const { section, state } = harness('backup', sections.backup, undefined);
    await section.updateAsync({ includePriceCache: true });
    assert.deepEqual(state.config.global.backup, { includePriceCache: true });
  });
});

describe('clampToRule', () => {
  it('clamps to the rule bounds and truncates integer rules', () => {
    const rule = sections.backup.schema.maxBackups;
    assert.equal(sections.clampToRule(rule, 100), 100);
    assert.equal(sections.clampToRule(rule, 101), 101);
    assert.equal(sections.clampToRule({ max: 100 }, 101), 100);
    assert.equal(sections.clampToRule(rule, 0), 1);
    assert.equal(sections.clampToRule(rule, 60.7), 60);
  });
});
