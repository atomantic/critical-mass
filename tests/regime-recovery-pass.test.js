// @ts-check
// Unit tests for the recovery pass (Recovery Targets, spec §5.4, §5.5, §5.10):
// its guards, the re-place phase (adopt or re-target a stranded body's sell
// under the reconcile lock) and the collapse phase (one same-source group per
// pass under one merge-lock hold). Every collaborator is a spy fake except the
// merge: the collapse runs the real batchRollupBodies.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { getTierConfig } = require('../src/regime/celestial-hierarchy');
const { createRecoveryPass } = require('../src/regime/regime-recovery-pass');
const { createOperatorActions } = require('../src/regime/regime-operator-actions');
const { tradeEvents } = require('../src/trade-events');

const LEVELS = { ema200h: 56500, ema20d: 58700, ema50d: 66400, asOf: 1 };
const NO_LEVELS = { ema200h: null, ema20d: null, ema50d: null, asOf: null };

/** A recovery state tracked since 900_000.
 * @param {Partial<import('../src/regime/recovery-targets').RecoveryState>} [over]
 * @returns {import('../src/regime/recovery-targets').RecoveryState}
 */
const rec = (over = {}) => ({ source: 'ema200h', targetPrice: 56500, strandedAt: 900_000, updatedAt: 900_000, ...over });

/** An auto body with a resting TP `tp-<id>`.
 * @param {string} id
 * @param {Partial<import('../src/regime/celestial-hierarchy').CelestialBody> & {avgPrice: number, tpPrice: number}} opts
 * @returns {import('../src/regime/celestial-hierarchy').CelestialBody}
 */
const body = (id, { avgPrice, tpPrice, costBasis = 1000, ...rest }) => ({
  id, tier: 'planet', avgPrice, costBasis, assetQty: costBasis / avgPrice,
  tpOrderId: `tp-${id}`, tpPrice, assetOnOrder: 0, createdAt: 0, lastMergedAt: 0, mergeCount: 0, sourceOrderIds: [], buyOrders: [], ...rest,
});

/**
 * A pass over `bodies` with spy fakes. `floors` maps a body id to its floor
 * (the fake planBodyTp at override 0). `over.config`, `over.core` and
 * `over.locks` patch the config, the core and the engine locks;
 * `over.cancelBodyTpOrder` and `over.placeBodyTpWithRetry` are the merge's
 * exchange calls; any other key of `over` replaces a pass dependency.
 * `calls.merge` records `[targetId, sourceIds, label]` per roll-up.
 */
/**
 * @typedef {Record<string, unknown> & {
 *   config?: Partial<import('../src/regime/regime-recovery-pass').RecoveryPassContext['config']>,
 *   core?: Partial<import('../src/regime/regime-recovery-pass').RecoveryPassContext>,
 *   locks?: Partial<import('../src/regime/regime-recovery-pass').RecoveryPassContext['engineLocks']>,
 *   cancelBodyTpOrder?: (bodyId: string, orderId: string) => Promise<object>,
 *   placeBodyTpWithRetry?: (body: any, context: string) => Promise<boolean>
 * }} RecoveryFixtureOverrides
 */
/** @param {{bodies?: import('../src/regime/celestial-hierarchy').CelestialBody[], levels?: typeof LEVELS,
 * lastPrice?: number, floors?: Record<string, number>, over?: RecoveryFixtureOverrides}} [options] */
const make = ({ bodies = [], levels = LEVELS, lastPrice = 44000, floors = {}, over = {} } = {}) => {
  const {
    config: configOver, core: coreOver, locks: locksOver, tpPlacementInFlight,
    cancelBodyTpOrder = async () => ({ cancelled: true, filled: false, filledSize: 0 }), placeBodyTpWithRetry,
    ...depsOver
  } = over;
  const clock = { t: 1_000_000 };
  const calls = { cancel: [], place: [], placeRetry: [], merge: [], tpCancel: [], getOrder: [], saves: 0 };
  const core = {
    exchange: 'coinbase', pair: 'BTC-USDC', isDryRun: false,
    config: { recoveryTargetsEnabled: true, recoveryStrandedPct: 10, recoveryRetargetPct: 1.5, maxUsdcDeployed: 10000, ...configOver },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    positionState: { celestialBodies: bodies },
    marketState: { lastPrice },
    macroRegime: { getRecoveryLevels: () => levels },
    tpPlacementInFlight: /** @type {Set<string>} */ (tpPlacementInFlight) || new Set(),
    isRunning: true,
    lastMetricsFetchFailed: false,
    engineLocks: { isMutatingPosition: () => false, withReconcileLock: (fn) => fn(), withMergeLock: (fn) => fn(), ...locksOver },
    orphanGate: { blocks: () => false },
    getAdapter: () => ({ getOrder: async (id) => { calls.getOrder.push(id); return { filledSize: 0 }; } }),
    lookupOrNull: (_label, _subject, lookup) => lookup,
    saveLiveState: () => { calls.saves++; },
    cancelBodyTpForReplace: async (b, context) => { calls.cancel.push([b.id, context]); return /** @type {const} */ ('cancelled'); },
    placeBodyTp: async (b) => { calls.place.push(b.id); return true; },
    baseCurrency: 'BTC',
    fillLedger: { annotateFillsByOrderId: () => {}, persist: () => {} },
    pendingMergeTpOrders: new Map(),
    getOrderExecutor: () => ({
      cancelBodyTpOrder: async (bodyId, orderId) => { calls.tpCancel.push(orderId); return cancelBodyTpOrder(bodyId, orderId); },
    }),
    ...coreOver,
  };
  const { batchRollupBodies } = createOperatorActions(/** @type {any} */ ({
    ctx: core,
    callbacks: {},
    getState: () => ({}),
    completeMergeSnapshot: () => {},
    placeBodyTpWithRetry: async (b, context) => {
      calls.placeRetry.push([b.id, context]);
      if (placeBodyTpWithRetry) return placeBodyTpWithRetry(b, context);
      Object.assign(b, { tpOrderId: 'tp-combined', tpPrice: 56500 });
      return true;
    },
  }));
  const pass = createRecoveryPass({
    ctx: core,
    planBodyTp: (b) => ({
      tpPrice: floors[b.id], sellQty: b.assetQty, holdbackQty: 0, finalTpPct: 0,
      tierCfg: getTierConfig(b.tier), fullQtyFallback: null,
    }),
    batchRollupBodies: async (opts) => {
      calls.merge.push([opts.target.id, opts.sources.map((b) => b.id), opts.label]);
      return /** @type {any} */ (batchRollupBodies)(opts);
    },
    isSafeMode: () => false,
    now: () => clock.t,
    ...depsOver,
  });
  return { ...pass, calls, clock, core };
};

/**
 * make() with a switch that turns the setting off or stops the engine, per
 * `stop`, and the pass's warnings collected. `over(goInactive)` returns the
 * make() overrides; the collaborator that should flip the switch calls
 * goInactive() as a racing operator save or engine stop would.
 */
const makeGoingInactive = (stop, { over, ...opts }) => {
  const warnings = [];
  const goInactive = () => {
    if (stop === 'setting off') harness.core.config.recoveryTargetsEnabled = false;
    else harness.core.isRunning = false;
  };
  const { core: coreOver = {}, ...depsOver } = over(goInactive);
  const harness = make({
    ...opts,
    over: {
      ...depsOver,
      core: { logger: { info: () => {}, warn: (m) => warnings.push(m) }, ...coreOver },
    },
  });
  return { ...harness, warnings };
};

/** Collect the trade events `run` emits. */
const captureTradeEvents = async (run) => {
  const events = [];
  const listener = (event) => events.push(event);
  tradeEvents.on('trade', listener);
  try {
    await run();
  } finally {
    tradeEvents.removeListener('trade', listener);
  }
  return events;
};

describe('re-place phase', () => {
  it('adopts a newly stranded sell within the step without touching the order', async () => {
    const planet = body('planet', { avgPrice: 51405, tpOrderId: 'tp-p', tpPrice: 57000, costBasis: 5140.5 });
    const { runRecoveryPass, calls } = make({ bodies: [planet], floors: { planet: 51600 } });

    const result = await runRecoveryPass();

    assert.deepEqual(result.adopted, ['planet']);
    assert.deepEqual(calls.cancel, []);
    assert.deepEqual(calls.place, []);
    assert.deepEqual(planet.recovery, { source: 'ema200h', targetPrice: 57000, strandedAt: 1_000_000, updatedAt: 1_000_000 });
    assert.equal(calls.saves, 1, 'the adopted target is saved');
  });

  it('cancels and re-places a newly stranded sell far from its target', async () => {
    const satellite = body('satellite', { avgPrice: 49675, tpPrice: 50900 });
    const { runRecoveryPass, calls } = make({ bodies: [satellite], floors: { satellite: 49900 } });

    const result = await runRecoveryPass();

    assert.deepEqual(calls.cancel, [['satellite', 'Recovery retarget']]);
    assert.deepEqual(calls.place, ['satellite']);
    assert.deepEqual(result.retargeted, ['satellite']);
    assert.equal(satellite.recovery, undefined, 'placeBodyTp strands it at placement, not the pass');
  });

  it('lowers a tracked target past the step, never below the floor', async () => {
    for (const [ema200h, expected] of /** @type {const} */ ([
      [55000, rec({ targetPrice: 55000, updatedAt: 1_000_000 })],
      [50000, rec({ source: 'floor', targetPrice: 51600, updatedAt: 1_000_000 })],
    ])) {
      const planet = body('planet', { avgPrice: 51405, tpPrice: 56500, recovery: rec() });
      const atCancel = [];
      const { runRecoveryPass, calls } = make({
        bodies: [planet], levels: { ...LEVELS, ema200h }, floors: { planet: 51600 },
        over: { core: { cancelBodyTpForReplace: async (b) => { atCancel.push(structuredClone(b.recovery)); return /** @type {const} */ ('cancelled'); } } },
      });

      const result = await runRecoveryPass();

      assert.deepEqual(atCancel, [expected], `ema200h ${ema200h}: the new target is set before the cancel`);
      assert.deepEqual(planet.recovery, expected);
      assert.deepEqual(calls.place, ['planet']);
      assert.deepEqual(result.retargeted, ['planet']);
    }
  });

  it('leaves a tracked target alone inside the step', async () => {
    const planet = body('planet', { avgPrice: 51405, tpPrice: 56500, recovery: rec() });
    const { runRecoveryPass, calls } = make({ bodies: [planet], levels: { ...LEVELS, ema200h: 55700 }, floors: { planet: 51600 } });

    const result = await runRecoveryPass();

    assert.deepEqual(calls.cancel, []);
    assert.deepEqual(calls.place, []);
    assert.deepEqual(result.retargeted, []);
    assert.deepEqual(planet.recovery, rec());
    assert.equal(calls.saves, 0, 'nothing changed, nothing saved');
  });

  it('re-places only after a clean cancel', async () => {
    for (const outcome of /** @type {const} */ (['filled', 'unresolved', 'booked', 'booking_failed'])) {
      const planet = body('planet', { avgPrice: 51405, tpPrice: 56500, recovery: rec() });
      const { runRecoveryPass, calls } = make({
        bodies: [planet], levels: { ...LEVELS, ema200h: 55000 }, floors: { planet: 51600 },
        over: { core: { cancelBodyTpForReplace: async () => outcome } },
      });

      const result = await runRecoveryPass();

      assert.deepEqual(calls.place, [], `${outcome}: left to the existing outcome handling`);
      assert.deepEqual(result.retargeted, [], outcome);
      const expectedTarget = outcome === 'unresolved' ? 56500 : 55000;
      assert.equal(planet.recovery.targetPrice, expectedTarget, outcome);
      assert.equal(calls.saves, 1, outcome);
    }
  });

  it('does not collapse a body into a new target group when its old sell could not be cancelled', async () => {
    const a = body('a', { avgPrice: 51000, tpPrice: 58700, recovery: rec({ source: 'ema20d', targetPrice: 58700 }) });
    const b = body('b', { avgPrice: 52000, tpPrice: 56500, recovery: rec() });
    const { runRecoveryPass, calls } = make({
      bodies: [a, b], floors: { a: 52000, b: 53000 },
      over: { core: { cancelBodyTpForReplace: async () => 'unresolved' } },
    });

    assert.equal((await runRecoveryPass()).collapsed, null);
    assert.deepEqual(calls.merge, []);
    assert.equal(a.recovery.source, 'ema20d');
    assert.equal(a.tpOrderId, 'tp-a');
  });

  it('does not report a re-target whose placement failed', async () => {
    const satellite = body('satellite', { avgPrice: 49675, tpPrice: 50900 });
    const { runRecoveryPass, calls } = make({
      bodies: [satellite], floors: { satellite: 49900 },
      over: { core: { placeBodyTp: async (b) => { calls.place.push(b.id); return false; } } },
    });

    const events = await captureTradeEvents(async () => {
      assert.deepEqual((await runRecoveryPass()).retargeted, []);
    });

    assert.deepEqual(calls.place, ['satellite']);
    assert.deepEqual(events, []);
  });

  it('skips a body whose floor plan is skipped', async () => {
    const satellite = body('satellite', { avgPrice: 49675, tpPrice: 50900 });
    const { runRecoveryPass, calls } = make({
      bodies: [satellite],
      over: { planBodyTp: () => ({ skip: 'dust', tpPrice: 49900 }) },
    });

    await runRecoveryPass();

    assert.deepEqual(calls.cancel, []);
  });

  it('skips gated, in-flight, pending-cancel and manual bodies', async () => {
    // Each would be adopted (its resting sell is within the step of the 200h EMA).
    const stranded = (id, extra = {}) => body(id, { avgPrice: 51405, tpPrice: 57000, ...extra });
    const bodies = [
      stranded('g'),
      stranded('f'),
      stranded('p', { pendingTpCancelExecution: { orderId: 'tp-p', filledSize: 0.001 } }),
      stranded('m', { manualTpPct: 2.5 }),
      stranded('control'),
    ];
    const { runRecoveryPass, calls } = make({
      bodies, floors: { g: 51600, f: 51600, p: 51600, m: 51600, control: 51600 },
      over: { core: { orphanGate: { blocks: (id) => id === 'g' } }, tpPlacementInFlight: new Set(['f']) },
    });

    const result = await runRecoveryPass();

    assert.deepEqual(result.adopted, ['control']);
    assert.deepEqual(bodies.filter((b) => b.recovery).map((b) => b.id), ['control']);
    assert.deepEqual([calls.cancel, calls.place, calls.merge], [[], [], []]);
  });

  it('stops before the next body once the pass goes inactive, but re-places the sell it cancelled', async () => {
    for (const stop of ['setting off', 'engine stopped']) {
      const cancels = [];
      // The satellite is far from its target (cancel and re-place); the planet
      // sits within the step of it (adopt).
      const satellite = body('satellite', { avgPrice: 49675, tpPrice: 50900 });
      const planet = body('planet', { avgPrice: 51405, tpPrice: 57000, costBasis: 5140.5 });
      const harness = makeGoingInactive(stop, {
        bodies: [satellite, planet], floors: { satellite: 49900, planet: 51600 },
        over: (goInactive) => ({
          core: {
            cancelBodyTpForReplace: async (b, context) => {
              cancels.push([b.id, context]);
              goInactive();
              return /** @type {const} */ ('cancelled');
            },
          },
        }),
      });

      const result = await harness.runRecoveryPass();

      assert.deepEqual(cancels, [['satellite', 'Recovery retarget']], stop);
      assert.deepEqual(harness.calls.place, ['satellite'], `${stop}: a cancelled sell is always re-placed`);
      assert.deepEqual(result.adopted, [], `${stop}: the next body is left alone`);
      assert.equal(planet.recovery, undefined, stop);
      assert.equal(harness.calls.saves, 1, `${stop}: the re-place is saved`);
    }
  });

  it('retargets bodies in bounded parallel (max 5) and preserves input order in adopted/retargeted', async () => {
    // 8 bodies: b0 and b4 adopt in place; the other 6 cancel-and-replace with
    // staggered delays so later bodies finish before earlier ones.
    const bodies = [
      body('b0', { avgPrice: 51405, tpPrice: 57000, costBasis: 5140.5 }),
      body('b1', { avgPrice: 49675, tpPrice: 50900 }),
      body('b2', { avgPrice: 49675, tpPrice: 50900 }),
      body('b3', { avgPrice: 49675, tpPrice: 50900 }),
      body('b4', { avgPrice: 51405, tpPrice: 57000, costBasis: 5140.5 }),
      body('b5', { avgPrice: 49675, tpPrice: 50900 }),
      body('b6', { avgPrice: 49675, tpPrice: 50900 }),
      body('b7', { avgPrice: 49675, tpPrice: 50900 }),
    ];
    const floors = Object.fromEntries(bodies.map((b) => [b.id, b.avgPrice + 200]));
    const delays = { b1: 30, b2: 25, b3: 20, b5: 15, b6: 10, b7: 5 };
    let inFlight = 0;
    let maxInFlight = 0;
    const { runRecoveryPass, calls } = make({
      bodies, floors,
      over: {
        batchRollupBodies: async () => ({ mergedIds: [], refusal: null, unsold: false }),
        core: {
          cancelBodyTpForReplace: async (b) => {
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            await new Promise((r) => setTimeout(r, delays[b.id] ?? 5));
            inFlight -= 1;
            return /** @type {const} */ ('cancelled');
          },
        },
      },
    });

    const result = await runRecoveryPass();

    assert.equal(maxInFlight, 5, `expected max concurrency 5, got ${maxInFlight}`);
    assert.deepEqual(result.adopted, ['b0', 'b4']);
    assert.deepEqual(result.retargeted, ['b1', 'b2', 'b3', 'b5', 'b6', 'b7']);
    assert.equal(calls.saves, 1);
  });

  it('stops scheduling unstarted bodies when inactive mid-wave while finishing in-flight replacements', async () => {
    for (const stop of ['setting off', 'engine stopped']) {
      const bodies = Array.from({ length: 8 }, (_, i) => body(`b${i}`, { avgPrice: 49675, tpPrice: 50900 }));
      const floors = Object.fromEntries(bodies.map((b) => [b.id, 49900]));
      const cancelled = [];
      /** @type {PromiseWithResolvers<void>} */
      const gate = Promise.withResolvers();
      const harness = makeGoingInactive(stop, {
        bodies, floors,
        over: (goInactive) => ({
          core: {
            cancelBodyTpForReplace: async (b) => {
              cancelled.push(b.id);
              await gate.promise;
              if (b.id === 'b0') goInactive();
              return /** @type {const} */ ('cancelled');
            },
          },
        }),
      });

      const run = harness.runRecoveryPass();
      // Wait a microtask so the first 5 workers are in flight.
      await Promise.resolve();
      assert.deepEqual(cancelled, ['b0', 'b1', 'b2', 'b3', 'b4'], stop);
      gate.resolve();

      const result = await run;

      assert.deepEqual(result.retargeted, ['b0', 'b1', 'b2', 'b3', 'b4'], `${stop}: all cancelled bodies are re-placed in order`);
      assert.deepEqual([...harness.calls.place].sort(), ['b0', 'b1', 'b2', 'b3', 'b4'], `${stop}: no cancelled body left without a TP`);
      assert.equal(cancelled.length, 5, `${stop}: unstarted bodies 5..7 are skipped`);
      assert.equal(harness.calls.saves, 1, stop);
    }
  });

  it('rolls back recovery on unresolved/throwing cancel, drains in-flight workers, saves state, and rethrows firstError', async () => {
    const bodies = Array.from({ length: 8 }, (_, i) =>
      body(`b${i}`, { avgPrice: 51405, tpPrice: 56500, recovery: rec() }));
    const floors = Object.fromEntries(bodies.map((b) => [b.id, 51600]));
    const started = [];
    const finished = [];
    /** @type {PromiseWithResolvers<void>} */
    const gate = Promise.withResolvers();
    const { runRecoveryPass, calls } = make({
      bodies,
      levels: { ...LEVELS, ema200h: 55000 },
      floors,
      over: {
        core: {
          cancelBodyTpForReplace: async (b) => {
            started.push(b.id);
            if (b.id === 'b2') {
              await new Promise((r) => setTimeout(r, 5));
              throw new Error('cancel-boom-b2');
            }
            if (b.id === 'b1') {
              await gate.promise;
              return /** @type {const} */ ('unresolved');
            }
            await gate.promise;
            finished.push(b.id);
            return /** @type {const} */ ('cancelled');
          },
        },
      },
    });

    const run = runRecoveryPass();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(started, ['b0', 'b1', 'b2', 'b3', 'b4']);
    gate.resolve();

    await assert.rejects(run, /cancel-boom-b2/);
    assert.deepEqual(finished.sort(), ['b0', 'b3', 'b4'], 'in-flight workers drained before rethrowing');
    assert.deepEqual([...calls.place].sort(), ['b0', 'b3', 'b4'], 'cleanly cancelled siblings still get re-placed');
    assert.equal(started.length, 5, 'unstarted bodies 5..7 are not dispatched after error');
    assert.equal(bodies[1].recovery.targetPrice, 56500, 'unresolved cancel rolled back recovery');
    assert.equal(bodies[2].recovery.targetPrice, 56500, 'throwing cancel rolled back recovery');
    assert.equal(bodies[0].recovery.targetPrice, 55000, 'completed sibling kept new target');
    assert.equal(calls.saves, 1, 'completed state changes persisted in finally');
  });
});

describe('guards', () => {
  // In the order the pass checks them.
  /** @type {[string, {over?: RecoveryFixtureOverrides, lastPrice?: number, levels?: typeof LEVELS}][]} */
  const GUARDS = [
    ['disabled', { over: { config: { recoveryTargetsEnabled: false } } }],
    ['dry-run', { over: { core: { isDryRun: true } } }],
    ['not-running', { over: { core: { isRunning: false } } }],
    ['busy', { over: { locks: { isMutatingPosition: () => true } } }],
    ['safe-mode', { over: { isSafeMode: () => true } }],
    ['metrics-fetch-failed', { over: { core: { lastMetricsFetchFailed: true } } }],
    ['no-levels', { levels: NO_LEVELS }],
    ['no-price', { lastPrice: 0 }],
  ];
  // A body to re-place and a pair to collapse, so a missed guard makes calls.
  const workload = () => ({
    bodies: [
      body('satellite', { avgPrice: 49675, tpPrice: 50900 }),
      body('a', { avgPrice: 52000, tpPrice: 56500, recovery: rec() }),
      body('b', { avgPrice: 52000, tpPrice: 56500, recovery: rec() }),
    ],
    floors: { satellite: 49900, a: 52200, b: 52200 },
  });
  const assertInert = (harness, result, skipped) => {
    assert.deepEqual(result, { skipped, adopted: [], retargeted: [], collapsed: null }, skipped);
    assert.deepEqual([harness.calls.cancel, harness.calls.place, harness.calls.merge], [[], [], []], skipped);
  };

  it('does nothing when busy, in SAFE mode, after a failed metrics fetch, without levels or without a price', async () => {
    for (const [reason, opts] of GUARDS) {
      const harness = make({ ...workload(), ...opts });
      assertInert(harness, await harness.runRecoveryPass(), reason);
    }
    const withoutMacro = make({ ...workload(), over: { core: { macroRegime: null } } });
    assertInert(withoutMacro, await withoutMacro.runRecoveryPass(), 'no-levels');
  });

  it('checks its guards in order', async () => {
    /** @param {{config?: object, core?: object, locks?: object}} [a]
     * @param {{config?: object, core?: object, locks?: object}} [b] */
    const mergeOver = (a = {}, b = {}) => ({
      ...a, ...b,
      config: { ...a.config, ...b.config }, core: { ...a.core, ...b.core }, locks: { ...a.locks, ...b.locks },
    });
    for (let i = 0; i < GUARDS.length; i++) {
      // Trip this guard and every later one: this one must win.
      const tripped = GUARDS.slice(i).reduce((acc, [, opts]) => ({ ...acc, ...opts, over: mergeOver(acc.over, opts.over) }), /** @type {{over?: RecoveryFixtureOverrides}} */ ({}));
      const { runRecoveryPass } = make({ ...workload(), ...tripped });
      assert.equal((await runRecoveryPass()).skipped, GUARDS[i][0]);
    }
  });

  it('reports a busy reconcile lock as busy', async () => {
    const harness = make({ ...workload(), over: { locks: { withReconcileLock: () => undefined } } });
    assertInert(harness, await harness.runRecoveryPass(), 'busy');
  });

  it('runs one pass at a time', async () => {
    /** @type {PromiseWithResolvers<void>} */
    const gate = Promise.withResolvers();
    let cancels = 0;
    const satellite = body('satellite', { avgPrice: 49675, tpPrice: 50900 });
    const { runRecoveryPass } = make({
      bodies: [satellite], floors: { satellite: 49900 },
      over: { core: { cancelBodyTpForReplace: async () => { cancels++; await gate.promise; return /** @type {const} */ ('cancelled'); } } },
    });

    const first = runRecoveryPass();
    const second = runRecoveryPass();
    gate.resolve();
    assert.deepEqual(await second, { skipped: 'in-flight', adopted: [], retargeted: [], collapsed: null });
    assert.deepEqual((await first).retargeted, ['satellite']);
    assert.equal(cancels, 1, 'only the first pass cancelled');
    assert.equal((await runRecoveryPass()).skipped, undefined, 'the flag clears when a pass ends');
  });
});

describe('collapse phase', () => {
  // a/b/c aim at the 200h EMA (their sells already sit on it, so nothing
  // re-targets); d aims at the 50d EMA, alone in its group.
  const group = () => [
    body('a', { avgPrice: 52000, tpPrice: 56500, costBasis: 100, recovery: rec() }),
    body('b', { avgPrice: 52000, tpPrice: 56500, costBasis: 900, recovery: rec() }),
    body('c', { avgPrice: 52000, tpPrice: 56500, costBasis: 300, recovery: rec() }),
    body('d', { avgPrice: 62000, tpPrice: 66400, costBasis: 500, recovery: rec({ source: 'ema50d', targetPrice: 66400 }) }),
  ];
  const floors = { a: 52200, b: 52200, c: 52200, d: 62300, e: 52200 };
  const MERGE = ['b', ['a', 'c'], 'Auto-collapse'];
  const ids = (core) => core.positionState.celestialBodies.map((b) => b.id);

  it('merges a same-source group of three into the largest in one roll-up', async () => {
    const { runRecoveryPass, calls, core } = make({ bodies: group(), floors });

    const result = await runRecoveryPass();

    assert.deepEqual(calls.merge, [MERGE]);
    assert.deepEqual(result.collapsed, { source: 'ema200h', targetId: 'b', mergeIds: ['a', 'c'] });
    assert.deepEqual(ids(core), ['b', 'd']);
    assert.deepEqual([...calls.getOrder].sort(), ['tp-a', 'tp-b', 'tp-c'], 'the merge reuses the lookups');
    assert.deepEqual([...calls.tpCancel].sort(), ['tp-a', 'tp-b', 'tp-c']);
    assert.deepEqual(calls.placeRetry, [['b', 'Auto-collapse']]);
    assert.deepEqual([calls.cancel, calls.place], [[], []]);
  });

  it('drops a member whose TP is partially filled', async () => {
    const getOrder = async (id) => ({ filledSize: id === 'tp-c' ? 0.001 : 0 });
    const { runRecoveryPass, calls } = make({ bodies: group(), floors, over: { core: { getAdapter: () => ({ getOrder }) } } });

    const result = await runRecoveryPass();

    assert.deepEqual(calls.merge, [['b', ['a'], 'Auto-collapse']]);
    assert.deepEqual(result.collapsed, { source: 'ema200h', targetId: 'b', mergeIds: ['a'] });
    assert.ok(!calls.tpCancel.includes('tp-c'), 'the partially filled sell is left alone');
  });

  it('re-picks the target when the largest member drops out', async () => {
    // A failed lookup reads as null: the order's state is unknown.
    const { runRecoveryPass, calls } = make({
      bodies: group(), floors,
      over: { core: { lookupOrNull: (_label, subject, lookup) => (subject === 'tp-b' ? Promise.resolve(null) : lookup) } },
    });

    const result = await runRecoveryPass();

    assert.deepEqual(calls.merge, [['c', ['a'], 'Auto-collapse']]);
    assert.deepEqual(result.collapsed, { source: 'ema200h', targetId: 'c', mergeIds: ['a'] });
  });

  it('leaves gated, in-flight and pending-cancel bodies out of a group', async () => {
    const bodies = ['a', 'g', 'f', 'p', 'e'].map((id, i) =>
      body(id, { avgPrice: 52000, tpPrice: 56500, costBasis: 100 * (i + 1), recovery: rec() }));
    bodies[3].pendingTpCancelExecution = { orderId: 'tp-p', filledSize: 0.001 };
    const { runRecoveryPass, calls } = make({
      bodies, floors: { ...floors, g: 52200, f: 52200, p: 52200 },
      over: { core: { orphanGate: { blocks: (id) => id === 'g' } }, tpPlacementInFlight: new Set(['f']) },
    });

    await runRecoveryPass();

    assert.deepEqual(calls.merge, [['e', ['a'], 'Auto-collapse']]);
    assert.deepEqual([...calls.getOrder].sort(), ['tp-a', 'tp-e']);
  });

  it('backs off five minutes after a refused merge', async () => {
    const refusals = {
      'a target cancel that fails': { cancelBodyTpOrder: async () => ({ cancelled: false, filled: false }) },
      'a merge that throws': { batchRollupBodies: async () => { throw new Error('x'); } },
    };
    for (const [label, over] of Object.entries(refusals)) {
      let lookups = 0;
      const harness = make({
        bodies: group(), floors,
        over: { ...over, core: { getAdapter: () => ({ getOrder: async () => { lookups++; return { filledSize: 0 }; } }) } },
      });

      assert.equal((await harness.runRecoveryPass()).collapsed, null, label);
      assert.equal(lookups, 3, label);
      assert.equal(harness.getCollapseRetryAfter(), 1_300_000, label);

      harness.clock.t = 1_100_000;
      await harness.runRecoveryPass();
      assert.equal(lookups, 3, `${label}: no merge while backing off`);

      harness.clock.t = 1_300_001;
      await harness.runRecoveryPass();
      assert.equal(lookups, 6, `${label}: tries again once the backoff ends`);
    }
  });

  it('reports the bodies actually merged and backs off when one source is refused', async () => {
    const { runRecoveryPass, core, getCollapseRetryAfter } = make({
      bodies: group(), floors,
      over: { cancelBodyTpOrder: async (_id, orderId) => ({ cancelled: orderId !== 'tp-c', filled: false }) },
    });

    const events = await captureTradeEvents(async () => {
      assert.deepEqual((await runRecoveryPass()).collapsed, { source: 'ema200h', targetId: 'b', mergeIds: ['a'] });
    });

    assert.deepEqual(ids(core), ['b', 'c', 'd']);
    assert.equal(getCollapseRetryAfter(), 1_300_000);
    assert.deepEqual(events.filter((e) => e.type === 'body_auto_collapse').map((e) => e.data.count), [2]);
  });

  it('does not back off when the merge lock is busy', async () => {
    const { runRecoveryPass, calls, getCollapseRetryAfter } = make({
      bodies: group(), floors,
      over: { locks: { withMergeLock: async () => ({ success: false, message: 'busy' }) } },
    });

    const result = await runRecoveryPass();

    assert.equal(getCollapseRetryAfter(), 0);
    assert.deepEqual(calls.merge, []);
    assert.equal(result.collapsed, null);
  });

  it('does not start a merge while a fill is in flight', async () => {
    // Free when the pass starts; a fill lands during the re-place phase.
    let fills = 0;
    const bodies = [...group(), body('satellite', { avgPrice: 49675, tpPrice: 50900 })];
    const { runRecoveryPass, calls, getCollapseRetryAfter } = make({
      bodies, floors: { ...floors, satellite: 49900 },
      over: {
        locks: { isMutatingPosition: () => fills > 0 },
        core: { cancelBodyTpForReplace: async () => { fills++; return /** @type {const} */ ('cancelled'); } },
      },
    });

    const result = await runRecoveryPass();

    assert.deepEqual(result.retargeted, ['satellite']);
    assert.deepEqual(calls.merge, []);
    assert.equal(getCollapseRetryAfter(), 0, 'busy is not a failure');
  });

  it('waits on a pending reshape until every expected level is available', async () => {
    const pending = rec({ source: 'ema50d', targetPrice: 66400, reshapePending: true });
    const black = body('black', { avgPrice: 62000, tpPrice: 66400, recovery: pending });
    const levels = { ...LEVELS, ema20d: null };
    const { runRecoveryPass, calls } = make({ bodies: [black], levels, floors: { black: 62300 } });

    await runRecoveryPass();

    assert.deepEqual([calls.cancel, calls.place, calls.merge], [[], [], []]);
    assert.deepEqual(black.recovery, pending);

    // Every level back: the recompute keeps the resting sell, clearing the reshape.
    levels.ema20d = 58700;
    const result = await runRecoveryPass();
    assert.deepEqual(result.adopted, ['black']);
    assert.deepEqual(black.recovery, { source: 'ema50d', targetPrice: 66400, strandedAt: 900_000, updatedAt: 1_000_000 });
  });

  it('skips the collapse without a backoff once the pass goes inactive', async () => {
    for (const stop of ['setting off', 'engine stopped']) {
      // The satellite's re-place comes last; its cancel ends the pass's run.
      const harness = makeGoingInactive(stop, {
        bodies: [...group(), body('satellite', { avgPrice: 49675, tpPrice: 50900 })],
        floors: { ...floors, satellite: 49900 },
        over: (goInactive) => ({ core: { cancelBodyTpForReplace: async () => { goInactive(); return /** @type {const} */ ('cancelled'); } } }),
      });

      const result = await harness.runRecoveryPass();

      assert.deepEqual(result.retargeted, ['satellite'], stop);
      assert.equal(result.collapsed, null, stop);
      assert.deepEqual([harness.calls.getOrder, harness.calls.merge], [[], []], stop);
      assert.equal(harness.getCollapseRetryAfter(), 0, `${stop}: not a failure`);
      assert.deepEqual(harness.warnings, [], stop);
    }
  });

  it('stops before any cancel, without a backoff, once the pass goes inactive during the lookups', async () => {
    for (const stop of ['setting off', 'engine stopped']) {
      const harness = makeGoingInactive(stop, {
        bodies: group(), floors,
        over: (goInactive) => ({ core: { getAdapter: () => ({ getOrder: async () => { goInactive(); return { filledSize: 0 }; } }) } }),
      });

      const result = await harness.runRecoveryPass();

      assert.equal(result.collapsed, null, stop);
      assert.deepEqual([harness.calls.merge, harness.calls.tpCancel], [[], []], stop);
      assert.equal(harness.getCollapseRetryAfter(), 0, `${stop}: not a failure`);
      assert.deepEqual(harness.warnings, [], stop);
    }
  });

  it('merges nothing and re-places every cancelled sell when the pass goes inactive during the cancels', async () => {
    for (const stop of ['setting off', 'engine stopped']) {
      const replaced = [];
      const harness = makeGoingInactive(stop, {
        bodies: group(), floors,
        over: (goInactive) => ({
          // All three cancels are out before the first one answers.
          cancelBodyTpOrder: async () => { await null; goInactive(); return { cancelled: true }; },
          core: { placeBodyTp: async (b) => { replaced.push(b.id); b.tpOrderId = `tp-new-${b.id}`; return true; } },
        }),
      });

      const result = await harness.runRecoveryPass();

      assert.equal(result.collapsed, null, stop);
      assert.deepEqual(ids(harness.core), ['a', 'b', 'c', 'd'], stop);
      assert.deepEqual(replaced.sort(), ['a', 'b', 'c'], stop);
    }
  });

  /**
   * The end state of an operator TP edit (setBodyTpPercent) landing on `b`:
   * its recovery target dropped, a manual target and a new sell in place.
   */
  const setManualTarget = (b) => {
    delete b.recovery;
    Object.assign(b, { manualTpPct: 2.5, tpOrderId: `tp-${b.id}-manual`, tpPrice: 53300 });
  };

  it('leaves out a member or target given a manual target during the lookups', async () => {
    for (const [edited, merge] of /** @type {const} */ ([
      ['c', ['b', ['a'], 'Auto-collapse']],
      ['b', ['c', ['a'], 'Auto-collapse']],
    ])) {
      const bodies = group();
      const operatorBody = bodies.find((b) => b.id === edited);
      const { runRecoveryPass, calls, getCollapseRetryAfter } = make({
        bodies, floors,
        over: {
          core: {
            getAdapter: () => ({
              getOrder: async (orderId) => {
                if (orderId === `tp-${edited}`) setManualTarget(operatorBody);
                return { filledSize: 0 };
              },
            }),
          },
        },
      });

      await runRecoveryPass();

      assert.deepEqual(calls.merge, [merge], edited);
      assert.equal(operatorBody.tpOrderId, `tp-${edited}-manual`, 'keeps the sell the operator just set');
      assert.equal(operatorBody.manualTpPct, 2.5);
      assert.equal(getCollapseRetryAfter(), 0);
    }
  });

  it('gives the merge callbacks that accept only settled, free bodies on the group source while active', async () => {
    let opts;
    const gated = new Set();
    const inFlight = new Set();
    const { runRecoveryPass, core } = make({
      bodies: group(), floors,
      over: {
        tpPlacementInFlight: inFlight,
        core: { orphanGate: { blocks: (id) => gated.has(id) } },
        batchRollupBodies: async (o) => { opts = o; return { mergedIds: [], refusal: null, unsold: false }; },
      },
    });
    await runRecoveryPass();

    const [a] = core.positionState.celestialBodies;
    const refused = [
      { ...a, manualTpPct: 2.5 },
      { ...a, tpOrderId: null },
      { ...a, recovery: rec({ source: 'ema50d' }) },
      { ...a, recovery: rec({ reshapePending: true }) },
      { ...a, pendingTpCancelExecution: { orderId: 'tp-a', filledSize: 0.001 } },
      { ...a, knownTpFilled: { orderId: 'tp-a', filledSize: 0.001 } },
    ];
    for (const eligible of [opts.isTargetEligible, opts.isSourceEligible]) {
      assert.equal(eligible(a), true);
      assert.deepEqual(refused.map(eligible), refused.map(() => false));
      gated.add('a');
      assert.equal(eligible(a), false, 'orphan-gated');
      gated.clear();
      inFlight.add('a');
      assert.equal(eligible(a), false, 'TP placement in flight');
      inFlight.clear();
    }
    assert.equal(opts.canContinue(), true);
    core.config.recoveryTargetsEnabled = false;
    assert.equal(opts.canContinue(), false);
  });

  it('places one sell on the merged body, capped at the price of the target sell', async () => {
    const placedCaps = [];
    const { runRecoveryPass, calls, getCollapseRetryAfter } = make({
      bodies: group(), floors,
      over: {
        placeBodyTpWithRetry: async (b) => {
          placedCaps.push(b._maxTpPct);
          Object.assign(b, { tpOrderId: 'tp-combined', tpPrice: 56500 });
          return true;
        },
      },
    });

    const events = await captureTradeEvents(runRecoveryPass);

    assert.deepEqual(calls.placeRetry, [['b', 'Auto-collapse']]);
    assert.ok(Math.abs(placedCaps[0] - (56500 / 52000 - 1) * 100) < 1e-9);
    assert.equal(getCollapseRetryAfter(), 0);
    assert.deepEqual(events.filter((e) => e.type === 'body_auto_collapse').map((e) => e.data.tpPrice), [56500]);
  });

  it('backs off five minutes when the merged sell could not be placed', async () => {
    const { runRecoveryPass, calls, getCollapseRetryAfter } = make({
      bodies: group(), floors,
      over: { placeBodyTpWithRetry: async () => false },
    });

    const result = await runRecoveryPass();

    assert.deepEqual(result.collapsed, { source: 'ema200h', targetId: 'b', mergeIds: ['a', 'c'] });
    assert.deepEqual(calls.placeRetry, [['b', 'Auto-collapse']]);
    assert.equal(getCollapseRetryAfter(), 1_300_000);
  });

  it('adopts floor in place when EMA falls below floor within retargetPct and prevents invalid auto-collapse', async () => {
    // Issue #2839 Body A / Body B scenario:
    // Body A: floor = $100.00, restingTpPrice = $100.50, retargetPct = 1.5%, stale source = 'ema200h'.
    // ema200h drops to $60; Body B strands at ema200h ($60). Body A must adopt source: 'floor'
    // without cancel/replace churn, persist it, and never merge with Body B.
    const bodyA = body('A', {
      avgPrice: 99.50, tpPrice: 100.50, costBasis: 1000,
      recovery: rec({ source: 'ema200h', targetPrice: 100.50 }),
    });
    const bodyB = body('B', {
      avgPrice: 55, tpPrice: 60, costBasis: 200,
      recovery: rec({ source: 'ema200h', targetPrice: 60 }),
    });
    const levels = { ema200h: 60, ema20d: 80, ema50d: 90, asOf: 1 };
    const { runRecoveryPass, calls } = make({
      bodies: [bodyA, bodyB],
      levels,
      lastPrice: 48,
      floors: { A: 100.00, B: 55.50 },
    });

    const events = await captureTradeEvents(async () => {
      const result = await runRecoveryPass();
      assert.deepEqual(result, { adopted: ['A'], retargeted: [], collapsed: null });
    });

    assert.deepEqual(bodyA.recovery, { source: 'floor', targetPrice: 100.50, strandedAt: 900_000, updatedAt: 1_000_000 });
    assert.deepEqual(bodyB.recovery, rec({ source: 'ema200h', targetPrice: 60 }));
    assert.deepEqual(calls.cancel, [], 'no TP cancel/replace churn when floor is within retargetPct');
    assert.deepEqual(calls.place, [], 'no TP re-place when floor is within retargetPct');
    assert.deepEqual(calls.merge, [], 'floor-pinned Body A must not collapse with EMA-targeted Body B');
    assert.equal(calls.saves, 1, 'updated floor source is persisted before collapse phase');
    assert.deepEqual(events.map((e) => [e.type, e.data.bodyId, e.data.source, e.data.kind]), [
      ['body_recovery_target', 'A', 'floor', 'adopt'],
    ]);

    // Subsequent pass is a no-op (no repeated adopt or state save churn).
    const second = await runRecoveryPass();
    assert.deepEqual(second, { adopted: [], retargeted: [], collapsed: null });
    assert.equal(calls.saves, 1);
    assert.deepEqual(calls.merge, []);
  });

  it('adopts floor in place when resting TP already sits at floor and EMA falls below it', async () => {
    const bodyA = body('A', {
      avgPrice: 99.50, tpPrice: 100.00, costBasis: 1000,
      recovery: rec({ source: 'ema200h', targetPrice: 100.00 }),
    });
    const bodyB = body('B', {
      avgPrice: 55, tpPrice: 60, costBasis: 200,
      recovery: rec({ source: 'ema200h', targetPrice: 60 }),
    });
    const { runRecoveryPass, calls } = make({
      bodies: [bodyA, bodyB],
      levels: { ema200h: 60, ema20d: 80, ema50d: 90, asOf: 1 },
      lastPrice: 48,
      floors: { A: 100.00, B: 55.50 },
    });

    const result = await runRecoveryPass();
    assert.deepEqual(result, { adopted: ['A'], retargeted: [], collapsed: null });
    assert.equal(bodyA.recovery.source, 'floor');
    assert.equal(bodyA.recovery.targetPrice, 100.00);
    assert.deepEqual([calls.cancel, calls.place, calls.merge], [[], [], []]);
    assert.equal(calls.saves, 1);
  });
});

describe('events', () => {
  it('announces an adopt, a re-target and a collapsed group', async () => {
    const planet = body('planet', { avgPrice: 51405, tpPrice: 57000, costBasis: 5140.5 });
    const satellite = body('satellite', { avgPrice: 49675, tpPrice: 50900 });
    const { runRecoveryPass } = make({
      bodies: [planet, satellite], floors: { planet: 51600, satellite: 49900 },
      over: {
        // As the real ones do: placement strands the body at its target, and the
        // merge's placement prices the merged sell.
        core: {
          placeBodyTp: async (b) => {
            Object.assign(b, { tpOrderId: `tp-new-${b.id}`, tpPrice: 56500, recovery: rec({ strandedAt: 1_000_000, updatedAt: 1_000_000 }) });
            return true;
          },
        },
        placeBodyTpWithRetry: async (b) => { Object.assign(b, { tpOrderId: 'tp-combined', tpPrice: 56800 }); return true; },
      },
    });

    const events = await captureTradeEvents(runRecoveryPass);

    assert.deepEqual(events.map((e) => e.type), ['body_recovery_target', 'body_recovery_target', 'body_rollup', 'body_auto_collapse']);
    const announced = events.filter((e) => e.type !== 'body_rollup');
    assert.deepEqual(announced.map((e) => [e.type, e.exchange, e.data]), [
      ['body_recovery_target', 'coinbase', { pair: 'BTC-USDC', bodyId: 'planet', tier: 'planet', source: 'ema200h', fromPrice: 57000, toPrice: 57000, kind: 'adopt' }],
      ['body_recovery_target', 'coinbase', { pair: 'BTC-USDC', bodyId: 'satellite', tier: 'planet', source: 'ema200h', fromPrice: 50900, toPrice: 56500, kind: 'retarget' }],
      ['body_auto_collapse', 'coinbase', { pair: 'BTC-USDC', count: 2, source: 'ema200h', targetBodyId: 'planet', tpPrice: 56800 }],
    ]);
    for (const event of announced) assert.match(event.message, /200h EMA/);
  });
});
