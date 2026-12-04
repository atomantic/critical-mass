// @ts-check
/**
 * createSection (#2635): one declaration drives both the merge-on-read (with
 * read-time validation) and the nested merge-on-write of a settings section.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { createSection } = require('../src/config-settings/section');
const sections = require('../shared/settings-sections.mjs');

/** A section over an in-memory config, with a logger that records warnings. */
const harness = (key, declaration, stored) => {
  const state = { config: { exchanges: {}, global: stored === undefined ? {} : { [key]: stored } } };
  const warnings = [];
  const section = createSection({ key, ...declaration }, {
    loadConfig: () => state.config,
    mutateConfig: (mutator) => {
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
  if (rule.type === 'object') return invalidLeaves(fallback, rule.fields, [...prefix, name]);
  if (rule.type === 'boolean') return [{ path: [...prefix, name], invalid: 'yes' }];
  if (rule.type === 'number') return [{ path: [...prefix, name], invalid: rule.max + 1 }];
  return [];
});

const nest = (path, value) => path.reduceRight((inner, name) => ({ [name]: inner }), value);
const pick = (object, path) => path.reduce((value, name) => value[name], object);

describe('createSection read-time validation', () => {
  for (const [key, declaration] of [['notifications', sections.notifications], ['backup', sections.backup]]) {
    const leaves = invalidLeaves(declaration.defaults, declaration.schema);

    it(`${key}: covers every numeric and boolean leaf`, () => {
      assert.ok(leaves.length >= (key === 'backup' ? 6 : 8), `${key} leaves: ${leaves.length}`);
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

describe('createSection update', () => {
  it('merges nested objects and keeps stored siblings and invalid values untouched', () => {
    const { section, state } = harness('notifications', sections.notifications, {
      enabled: true,
      rateLimitMs: 10,
      telegram: { botToken: 'secret', chatId: '1' },
      events: { buy_filled: false, entry_filled: true },
    });
    section.update({ telegram: { chatId: '2' }, events: { tp_filled: false } });
    assert.deepEqual(state.config.global.notifications, {
      enabled: true,
      rateLimitMs: 10,
      telegram: { botToken: 'secret', chatId: '2' },
      events: { buy_filled: false, entry_filled: true, tp_filled: false },
    });
  });

  it('a stored 60 Max Backups survives an unrelated edit', () => {
    const { section, state } = harness('backup', sections.backup, { maxBackups: 60 });
    section.update({ enabled: false });
    assert.deepEqual(state.config.global.backup, { maxBackups: 60, enabled: false });
    assert.equal(section.get().maxBackups, 60);
    section.update({ maxBackups: 100 });
    assert.equal(section.get().maxBackups, 100);
  });

  it('creates the section when none is stored', () => {
    const { section, state } = harness('backup', sections.backup, undefined);
    section.update({ includePriceCache: true });
    assert.deepEqual(state.config.global.backup, { includePriceCache: true });
  });
});

describe('clampToRule', () => {
  it('clamps to the rule bounds and truncates integer rules', () => {
    const rule = sections.backup.schema.maxBackups;
    assert.equal(sections.clampToRule(rule, 100), 100);
    assert.equal(sections.clampToRule(rule, 101), 100);
    assert.equal(sections.clampToRule(rule, 0), 1);
    assert.equal(sections.clampToRule(rule, 60.7), 60);
  });
});
