// @ts-check
// Regression test for issue #701: RegimeDashboard's "Available capital" form
// silently clamped the depositedCapital/maxUsdcDeployed it sent to the server
// while the toast reported the operator's full, unclamped delta.
// computeCapitalAdjustment (admin/src/utils/capitalAdjustment.mjs) computes the
// raw values and blocks an out-of-range save instead of rewriting the numbers.
// Its bounds are the ones the settings accept: deposited >= $0, max > $0.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const load = () => import(pathToFileURL(path.join(__dirname, '../admin/src/utils/capitalAdjustment.mjs')).href);

test('rejects a non-numeric or negative target', async () => {
  const { computeCapitalAdjustment } = await load();
  const apy = { availableCapital: 500, capitalBasis: 1000, maxUsdcDeployed: 1000 };

  assert.deepEqual(computeCapitalAdjustment(apy, NaN), { ok: false, error: 'Enter a valid positive number' });
  assert.deepEqual(computeCapitalAdjustment(apy, -1), { ok: false, error: 'Enter a valid positive number' });
});

test('reports a noop when the typed value matches current available capital', async () => {
  const { computeCapitalAdjustment } = await load();
  const apy = { availableCapital: 500, capitalBasis: 1000, maxUsdcDeployed: 1000 };

  assert.deepEqual(computeCapitalAdjustment(apy, 500), { ok: true, noop: true, delta: 0 });
  // Within the existing 1-cent dead zone too.
  assert.deepEqual(computeCapitalAdjustment(apy, 500.005), { ok: true, noop: true, delta: 0 });
});

test('an ordinary deposit/withdrawal that needs no clamping computes the raw delta', async () => {
  const { computeCapitalAdjustment } = await load();
  const apy = { availableCapital: 500, capitalBasis: 1000, maxUsdcDeployed: 1000 };

  const result = computeCapitalAdjustment(apy, 750);
  assert.equal(result.ok, true);
  assert.equal(result.noop, false);
  assert.equal(result.delta, 250);
  assert.deepEqual(result.updates, { depositedCapital: 1250, maxUsdcDeployed: 1250 });
});

test('withdrawing all the way to exactly $0 deposited is the intentional auto-derive sentinel — allowed', async () => {
  const { computeCapitalAdjustment } = await load();
  // currentDeposited (1000) + delta (-1000) == 0 exactly, no clamp needed.
  const apy = { availableCapital: 1000, capitalBasis: 1000, maxUsdcDeployed: 2000 };

  const result = computeCapitalAdjustment(apy, 0);
  assert.equal(result.ok, true);
  assert.equal(result.noop, false);
  assert.deepEqual(result.updates, { depositedCapital: 0, maxUsdcDeployed: 1000 });
});

test('a withdrawal that leaves deposited capital between $0 and $100 is allowed, matching the Deposited Capital setting', async () => {
  const { computeCapitalAdjustment } = await load();
  const apy = { availableCapital: 1000, capitalBasis: 1000, maxUsdcDeployed: 2000 };

  const result = computeCapitalAdjustment(apy, 50);
  assert.equal(result.ok, true);
  assert.deepEqual(result.updates, { depositedCapital: 50, maxUsdcDeployed: 1050 });
});

test('a withdrawal that would drive deposited capital negative is blocked, not silently zeroed', async () => {
  const { computeCapitalAdjustment } = await load();
  const apy = { availableCapital: 1000, capitalBasis: 500, maxUsdcDeployed: 2000 };

  const result = computeCapitalAdjustment(apy, 0);
  assert.equal(result.ok, false);
  assert.match(result.error, /-500\.00/);
});

test('a small fund can lower max deployed below $1000', async () => {
  const { computeCapitalAdjustment } = await load();
  const apy = { availableCapital: 1200, capitalBasis: 1200, maxUsdcDeployed: 1200 };

  const result = computeCapitalAdjustment(apy, 900);
  assert.equal(result.ok, true);
  assert.deepEqual(result.updates, { depositedCapital: 900, maxUsdcDeployed: 900 });
});

test('a withdrawal that would drop max deployed to $0 is blocked, because a $0 max reads as the default', async () => {
  const { computeCapitalAdjustment } = await load();
  const apy = { availableCapital: 500, capitalBasis: 1000, maxUsdcDeployed: 500 };

  const result = computeCapitalAdjustment(apy, 0);
  assert.equal(result.ok, false);
  assert.match(result.error, /max deployed capital/);
});

test('the deposited-capital error is reported ahead of a simultaneous max error', async () => {
  const { computeCapitalAdjustment } = await load();
  const apy = { availableCapital: 1000, capitalBasis: 500, maxUsdcDeployed: 1000 };

  const result = computeCapitalAdjustment(apy, 0);
  assert.equal(result.ok, false);
  assert.match(result.error, /deposited capital/);
});

test('a typed available target covers a position that is already above max', async () => {
  const { computeCapitalAdjustment } = await load();
  // Display clamps available to 0. The position costs 5000 more than max.
  const apy = { availableCapital: 0, deployedInPosition: 15000, capitalBasis: 8000, maxUsdcDeployed: 10000 };

  const result = computeCapitalAdjustment(apy, 1000);
  assert.equal(result.ok, true);
  assert.equal(result.noop, false);
  assert.equal(result.delta, 6000);
  assert.deepEqual(result.updates, { depositedCapital: 14000, maxUsdcDeployed: 16000 });
});

test('submitting the current over-max headroom changes nothing', async () => {
  const { computeCapitalAdjustment } = await load();
  const apy = { availableCapital: 0, deployedInPosition: 15000, capitalBasis: 8000, maxUsdcDeployed: 10000 };

  assert.deepEqual(computeCapitalAdjustment(apy, -5000), { ok: true, noop: true, delta: 0 });
});

test('requires a server capital basis before producing a write', async () => {
  const { computeCapitalAdjustment } = await load();
  const result = computeCapitalAdjustment({ availableCapital: 500, maxUsdcDeployed: 1000 }, 750);
  assert.equal(result.ok, false);
  assert.match(result.error, /Deposited capital is unavailable/);
});

test('fails closed when max deployed or available baseline is missing or nonfinite', async () => {
  const { computeCapitalAdjustment } = await load();

  const missingMax = computeCapitalAdjustment({ availableCapital: 20, capitalBasis: 100 }, 30);
  assert.equal(missingMax.ok, false);
  assert.match(missingMax.error, /Max deployed capital is unavailable/);

  const nonFiniteMax = computeCapitalAdjustment({ availableCapital: 20, capitalBasis: 100, maxUsdcDeployed: Infinity }, 30);
  assert.equal(nonFiniteMax.ok, false);
  assert.match(nonFiniteMax.error, /Max deployed capital is unavailable/);

  const missingAvailable = computeCapitalAdjustment({ capitalBasis: 100, maxUsdcDeployed: 100 }, 30);
  assert.equal(missingAvailable.ok, false);
  assert.match(missingAvailable.error, /Available capital is unavailable/);
});

test('rejects nonfinite targets and overflowed totals', async () => {
  const { computeCapitalAdjustment } = await load();
  const apy = { availableCapital: 500, capitalBasis: 1000, maxUsdcDeployed: 1000 };

  assert.deepEqual(computeCapitalAdjustment(apy, Infinity), { ok: false, error: 'Enter a valid positive number' });
  assert.deepEqual(computeCapitalAdjustment(apy, -Infinity), { ok: false, error: 'Enter a valid positive number' });

  const hugeApy = { availableCapital: 0, capitalBasis: 1e308, maxUsdcDeployed: 1e308 };
  assert.deepEqual(computeCapitalAdjustment(hugeApy, 1e308), { ok: false, error: 'Enter a valid positive number' });
});

test('formats bound validation errors using non-USD quoteCurrency without dollar signs', async () => {
  const { computeCapitalAdjustment } = await load();

  const belowZeroDeposited = computeCapitalAdjustment(
    { availableCapital: 1000, capitalBasis: 500, maxUsdcDeployed: 2000 },
    0,
    { quoteCurrency: 'EUR' },
  );
  assert.equal(belowZeroDeposited.ok, false);
  assert.match(belowZeroDeposited.error, /-500\.00 EUR/);
  assert.match(belowZeroDeposited.error, /0 EUR/);
  assert.doesNotMatch(belowZeroDeposited.error, /\$/);

  const zeroMax = computeCapitalAdjustment(
    { availableCapital: 500, capitalBasis: 1000, maxUsdcDeployed: 500 },
    0,
    { quoteCurrency: 'EUR' },
  );
  assert.equal(zeroMax.ok, false);
  assert.match(zeroMax.error, /0\.00 EUR/);
  assert.match(zeroMax.error, /0 EUR/);
  assert.doesNotMatch(zeroMax.error, /\$/);
});
