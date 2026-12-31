// @ts-check
'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  EXPECTED_DRY_RUN_TYPE_ERROR,
  parseExpectedDryRun,
  invalidExpectedDryRunResponse,
  modeMismatchResponse,
} = require('../src/engine/expected-dry-run');

describe('expected-dry-run helpers', () => {
  describe('parseExpectedDryRun', () => {
    it('treats undefined and null as absent', () => {
      assert.deepEqual(parseExpectedDryRun(undefined), { value: null, error: null });
      assert.deepEqual(parseExpectedDryRun(null), { value: null, error: null });
    });

    it('accepts boolean values', () => {
      assert.deepEqual(parseExpectedDryRun(true), { value: true, error: null });
      assert.deepEqual(parseExpectedDryRun(false), { value: false, error: null });
    });

    it('rejects non-boolean values with the standard error message', () => {
      for (const invalid of ['true', 'false', 0, 1, {}, []]) {
        assert.deepEqual(parseExpectedDryRun(invalid), {
          value: null,
          error: EXPECTED_DRY_RUN_TYPE_ERROR,
        });
      }
    });
  });

  describe('invalidExpectedDryRunResponse', () => {
    it('builds the standard 400 validation envelope', () => {
      assert.deepEqual(invalidExpectedDryRunResponse('coinbase', 'BTC-USDC'), {
        success: false,
        statusCode: 400,
        exchange: 'coinbase',
        pair: 'BTC-USDC',
        error: 'expectedDryRun must be a boolean',
      });
    });
  });

  describe('modeMismatchResponse', () => {
    it('formats Live vs Dry-Run mismatch envelopes with statusCode 409', () => {
      assert.deepEqual(modeMismatchResponse('coinbase', 'BTC-USDC', false, true), {
        success: false,
        statusCode: 409,
        exchange: 'coinbase',
        pair: 'BTC-USDC',
        error: 'Fund mode is Live, expected Dry-Run',
      });
      assert.deepEqual(modeMismatchResponse('gemini', 'ETH-USD', true, false), {
        success: false,
        statusCode: 409,
        exchange: 'gemini',
        pair: 'ETH-USD',
        error: 'Fund mode is Dry-Run, expected Live',
      });
    });

    it('merges defined extra fields and omits undefined extra fields', () => {
      const status = { isDryRun: false, isRunning: true };
      assert.deepEqual(modeMismatchResponse('coinbase', 'BTC-USDC', false, true, { status }), {
        success: false,
        statusCode: 409,
        exchange: 'coinbase',
        pair: 'BTC-USDC',
        error: 'Fund mode is Live, expected Dry-Run',
        status,
      });

      const withoutStatus = modeMismatchResponse('coinbase', 'BTC-USDC', false, true, { status: undefined });
      assert.equal(Object.hasOwn(withoutStatus, 'status'), false);
      assert.deepEqual(withoutStatus, {
        success: false,
        statusCode: 409,
        exchange: 'coinbase',
        pair: 'BTC-USDC',
        error: 'Fund mode is Live, expected Dry-Run',
      });
    });
  });
});
