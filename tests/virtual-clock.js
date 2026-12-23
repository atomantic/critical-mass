'use strict';

/**
 * Controlled clock for tests that exercise production retry, poll and throttle
 * delays. It mocks `setTimeout` and `Date` through the test context (`t.mock`),
 * so the Node test runner restores both when the test ends, even if it fails.
 * `setImmediate` stays real and is used to let promise chains settle between
 * ticks, so time only moves when a test asks it to.
 */

const { beforeEach, afterEach, mock } = require('node:test');
const { getPendingWrites } = require('../src/storage/pending-writes');

const DEFAULT_NOW = 1_700_000_000_000;
const DEFAULT_STEP_MS = 50;
const DEFAULT_MAX_MS = 120_000;
const LEDGER_IO_BUDGET_NS = 5_000_000_000n;

/** Let every promise continuation that is already runnable finish, including in-flight async ledger disk I/O. */
const settle = async (rounds = 3) => {
  const deadline = process.hrtime.bigint() + LEDGER_IO_BUDGET_NS;
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setImmediate(resolve));
  while (getPendingWrites().some((w) => w.label.startsWith('fill-ledger:')) && process.hrtime.bigint() < deadline) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setImmediate(resolve));
};

/**
 * Mock `setTimeout` and `Date` for the running test.
 * @param {import('node:test').TestContext} t
 * @param {{ now?: number, stepMs?: number, maxMs?: number }} [options]
 *   stepMs: tick granularity while waiting; timers firing inside one step run together,
 *   so keep it smaller than the shortest interval a test needs to observe in order.
 */
const useVirtualClock = (t, { now = DEFAULT_NOW, stepMs = DEFAULT_STEP_MS, maxMs = DEFAULT_MAX_MS } = {}) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now });

  /** Move virtual time forward by `ms`, letting promise chains settle after each step. */
  const advance = async (ms) => {
    for (let left = ms; left > 0; left -= stepMs) {
      t.mock.timers.tick(Math.min(stepMs, left));
      await settle();
    }
  };

  /** Resolve `promise`, advancing virtual time only while it is still pending. */
  const run = async (promise) => {
    let outcome = null;
    Promise.resolve(promise).then(
      (value) => { outcome = { value }; },
      (error) => { outcome = { error }; },
    );
    await settle();
    for (let elapsed = 0; !outcome; elapsed += stepMs) {
      if (elapsed >= maxMs) throw new Error(`virtual clock: promise still pending after ${maxMs} virtual ms`);
      t.mock.timers.tick(stepMs);
      await settle();
    }
    if ('error' in outcome) throw outcome.error;
    return outcome.value;
  };

  return { advance, run, now: () => Date.now() };
};

/**
 * Keep virtual time running for every test in the calling file, for suites whose
 * production waits (cancel verification, retry backoff) sit too deep to step by
 * hand. Only for tests whose assertions do not depend on how much time passed.
 */
const skipRealDelays = () => {
  let stop = async () => {};
  beforeEach(() => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    let running = true;
    const pump = (async () => {
      while (running) {
        mock.timers.tick(DEFAULT_STEP_MS);
        await settle(1);
      }
    })();
    stop = async () => {
      running = false;
      await pump;
      mock.timers.reset();
    };
  });
  afterEach(() => stop());
};

module.exports = { useVirtualClock, skipRealDelays, settle };
