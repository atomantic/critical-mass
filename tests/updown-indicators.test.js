const { describe } = require('node:test');

describe('insufficient data', () => require('./cases/updown-indicators/insufficient-data'));
describe('obv slope', () => require('./cases/updown-indicators/obv-slope'));
describe('combined indicators', () => require('./cases/updown-indicators/combined-indicators'));
describe('shared indicators parity', () => require('./cases/updown-indicators/shared-indicators-parity'));
