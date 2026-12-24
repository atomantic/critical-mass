// @ts-check
const TEST_DIR = require('node:path').resolve(__dirname, '../..');
const { it } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');

// Fresh processes catch partial CommonJS initialization that a warm require cache
// hides. Check that the pure consumers never pull in the disk-backed facade.
it('keeps facade, validator and snapshot contracts intact in either import order (#1719)', () => {
  const orders = [
    ['config/config-utils', 'config/config-validator', 'config/config-snapshot'],
    ['config/config-validator', 'config/config-snapshot', 'config/config-utils'],
    ['config/config-snapshot', 'config/config-validator', 'config/config-utils'],
    ['config/settings/notification', 'config/settings/aggressiveness', 'config/settings/backup', 'config/settings/sentinel', 'config/config-validator', 'config/config-snapshot'],
  ];
  for (const order of orders) {
    const output = execFileSync(process.execPath, ['--trace-warnings', '-e', `
      const assert = require('node:assert/strict');
      const warnings = [];
      process.on('warning', warning => warnings.push(warning.message));
      const order = JSON.parse(process.argv[1]);
      for (const [index, name] of order.entries()) {
        require('./src/' + name);
        if (!order.slice(0, index + 1).includes('config/config-utils')) {
          for (const diskModule of ['config/config-utils', 'config/config-reader', 'logger', 'config/fund-paths']) {
            assert.equal(require.cache[require.resolve('./src/' + diskModule)], undefined, diskModule);
          }
        }
      }
      const facade = require('./src/config/config-utils');
      const validator = require('./src/config/config-validator');
      const snapshot = require('./src/config/config-snapshot');
      const sections = require('./shared/settings-sections.mjs');
      assert.equal(facade.NOTIFICATION_DEFAULTS, require('./src/config/settings/notification').NOTIFICATION_DEFAULTS);
      assert.equal(require('./src/config/settings/backup').BACKUP_INTERVAL_BOUNDS, sections.BACKUP_INTERVAL_BOUNDS);
      assert.equal(facade.SENTINEL_DEFAULTS, require('./src/config/settings/sentinel').SENTINEL_DEFAULTS);
      assert.equal(require('./src/config/settings/sentinel').SENTINEL_POLL_INTERVAL_BOUNDS, sections.SENTINEL_POLL_INTERVAL_BOUNDS);
      assert.equal(require('./src/config/settings/sentinel').SENTINEL_MAX_ALERTS_BOUNDS, sections.SENTINEL_MAX_ALERTS_BOUNDS);
      for (const name of ['getNotificationConfig', 'updateNotificationConfigAsync', 'getAggressivenessPresets', 'updateAggressivenessPresetsAsync', 'getBackupConfig', 'updateBackupConfigAsync', 'getSentinelConfig', 'updateSentinelConfigAsync']) {
        assert.equal(typeof facade[name], 'function', name);
      }
      const schema = require('./src/config/config-schema');
      assert.equal(facade.REGIME_DEFAULTS, schema.REGIME_DEFAULTS);
      assert.equal(facade.normalizeExchangeBlock, schema.normalizeExchangeBlock);
      assert.equal(validator.validateRegimeConfig(facade.DEFAULT_AGGRESSIVENESS_PRESETS.moderate).valid, true);
      assert.equal(snapshot.buildConfigSnapshot({ exchanges: {}, global: {} }).version, snapshot.CONFIG_SNAPSHOT_VERSION);
      setImmediate(() => assert.deepEqual(warnings, []));
    `, JSON.stringify(order)], { cwd: path.join(TEST_DIR, '..'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    assert.equal(output, '', order.join(' -> '));
  }
});
