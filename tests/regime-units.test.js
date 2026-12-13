const { describe } = require('node:test');

describe('aggregate baseline', () => require('./cases/regime-units/aggregate-baseline'));
describe('cycle reset', () => require('./cases/regime-units/cycle-reset'));
describe('detect preset level', () => require('./cases/regime-units/fields-detect-preset-level'));
describe('placement reconciler', () => require('./cases/regime-units/placement-reconciler'));
