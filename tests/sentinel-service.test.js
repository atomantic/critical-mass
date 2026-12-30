const { describe } = require('node:test');

describe('sentinel ai deadline', () => require('./cases/sentinel-service/sentinel-ai-deadline'));
describe('sentinel ai readiness', () => require('./cases/sentinel-service/sentinel-ai-readiness'));
describe('sentinel alerts ordering', () => require('./cases/sentinel-service/sentinel-alerts-ordering'));
describe('lifecycle', () => require('./cases/sentinel-service/lifecycle'));
describe('telegram messages', () => require('./cases/sentinel-service/telegram-message'));
describe('telegram poll cap', () => require('./cases/sentinel-service/telegram-poll-cap'));
describe('poll while disabled', () => require('./cases/sentinel-service/poll-disabled'));
