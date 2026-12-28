const { describe } = require('node:test');

describe('error envelope issue 1329', () => require('./cases/updown-routes/error-envelope-issue-1329'));
describe('trade source stamp', () => require('./cases/updown-routes/trade-source-stamp'));
describe('candle history', () => require('./cases/updown-routes/candle-history'));
describe('switch start and stop', () => require('./cases/updown-routes/switch-start-stop-issue-3430'));
