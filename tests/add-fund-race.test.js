// @ts-check
const { it } = require('node:test');
const assert = require('node:assert/strict');
const { addFundAsync, getFundConfig } = require('../src/config/config-utils');

it('refuses the second of two concurrent adds instead of overwriting the first', async () => {
  const [first, second] = await Promise.allSettled([
    addFundAsync('coinbase', 'RACE-USDC', { dryRun: true }),
    addFundAsync('coinbase', 'RACE-USDC', { dryRun: false }),
  ]);

  assert.equal(first.status, 'fulfilled');
  assert.equal(second.status, 'rejected');
  assert.match(String(second.status === 'rejected' && second.reason.message), /already exists/);
  assert.equal(getFundConfig('coinbase', 'RACE-USDC').dryRun, true);
});
