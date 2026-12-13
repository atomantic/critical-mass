const { describe } = require('node:test');

describe('normalize', () => require('./cases/adapter-units/normalize'));
describe('symbol', () => require('./cases/adapter-units/symbol'));
describe('coinbase auth', () => require('./cases/adapter-units/coinbase-auth'));
