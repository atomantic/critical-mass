const { describe } = require('node:test');

describe('app pricing', () => require('./cases/updown-units/app-pricing'));
describe('position tracker', () => require('./cases/updown-units/position-tracker'));
describe('replay integrity', () => require('./cases/updown-units/replay-integrity'));
describe('trade log', () => require('./cases/updown-units/trade-log'));
describe('up-dip paper reset', () => require('./cases/updown-units/up-dip-paper-reset'));
describe('up-dip signal', () => require('./cases/updown-units/up-dip-signal'));
