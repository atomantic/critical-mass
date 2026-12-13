const { describe } = require('node:test');

describe('analysis parity', () => require('./cases/scorecard/analysis-parity'));
describe('baseline outcomes', () => require('./cases/scorecard/baseline-outcomes'));
describe('contract expiry', () => require('./cases/scorecard/contract-expiry'));
describe('contract ring', () => require('./cases/scorecard/contract-ring'));
describe('flush entries and baseline', () => require('./cases/scorecard/flush-entries'));
describe('hydration idempotence', () => require('./cases/scorecard/hydration-idempotence'));
describe('indicators config', () => require('./cases/scorecard/indicators-config'));
describe('journal append order', () => require('./cases/scorecard/journal-append'));
describe('journal health', () => require('./cases/scorecard/journal-health'));
describe('recovery lag limit', () => require('./cases/scorecard/recovery-lag-limit'));
describe('restart backfill', () => require('./cases/scorecard/restart-backfill'));
describe('settlement order', () => require('./cases/scorecard/settlement-order'));
describe('source stamp', () => require('./cases/scorecard/source-stamp'));
describe('tally history', () => require('./cases/scorecard/tally-history'));
describe('up only', () => require('./cases/scorecard/up-only'));
