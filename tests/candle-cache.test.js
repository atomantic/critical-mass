const { describe } = require('node:test');

describe('derive', () => require('./cases/candle-cache/derive'));
describe('seed retry', () => require('./cases/candle-cache/seed-retry'));
describe('volume delta', () => require('./cases/candle-cache/volume-delta'));
describe('feed gap', () => require('./cases/candle-cache/feed-gap'));
