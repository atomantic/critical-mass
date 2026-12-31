// @ts-check
// Unit tests for the recovery pass (Recovery Targets, spec §5.4, §5.5, §5.10):
// its guards, the re-place phase (adopt or re-target a stranded body's sell
// under the reconcile lock) and the collapse phase (one same-source group per
// pass under one merge-lock hold). Every collaborator is a spy fake.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { getTierConfig } = require('../src/regime/celestial-hierarchy');
const { createRecoveryPass } = require('../src/regime/regime-recovery-pass');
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
 * `over.locks` patch the config, the core and the engine locks; any other key
 * of `over` replaces a pass dependency.
 */
/**
 * @typedef {Record<string, unknown> & {
 *   config?: Partial<import('../src/regime/regime-recovery-pass').RecoveryPassContext['config']>,
 *   core?: Partial<import('../src/regime/regime-recovery-pass').RecoveryPassContext>,
 *   locks?: Partial<import('../src/regime/regime-recovery-pass').RecoveryPassContext['engineLocks']>
 * }} RecoveryFixtureOverrides
 */
/** @param {{bodies?: import('../src/regime/celestial-hierarchy').CelestialBody[], levels?: typeof LEVELS,
 * lastPrice?: number, floors?: Record<string, number>, over?: RecoveryFixtureOverrides}} [options] */
const make = ({ bodies = [], levels = LEVELS, lastPrice = 44000, floors = {}, over = {} } = {}) => {
  const { config: configOver, core: coreOver, locks: locksOver, tpPlacementInFlight, ...depsOver } = over;
  const clock = { t: 1_000_000 };
  const calls = { cancel: [], place: [], placeRetry: [], merge: [], getOrder: [], saves: 0 };
  const core = {
    exchange: 'coinbase', pair: 'BTC-USDC', isDryRun: false,
    config: { recoveryTargetsEnabled: true, recoveryStrandedPct: 10, recoveryRetargetPct: 1.5, ...configOver },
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
    ...coreOver,
  };
  const pass = createRecoveryPass({
    ctx: core,
    planBodyTp: (b) => ({
      tpPrice: floors[b.id], sellQty: b.assetQty, holdbackQty: 0, finalTpPct: 0,
      tierCfg: getTierConfig(b.tier), fullQtyFallback: null,
    }),
    placeBodyTpWithRetry: async (b, context) => { calls.placeRetry.push([b.id, context]); return true; },
    manualMergeBody: async (id, { targetId, label }) => { calls.merge.push([id, { targetId, label }]); return { success: true, message: 'merged' }; },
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
  const MERGE = { targetId: 'b', label: 'Auto-collapse' };

  it('merges a same-source group of three into the largest, smallest first', async () => {
    const { runRecoveryPass, calls } = make({ bodies: group(), floors });

    const result = await runRecoveryPass();

    assert.deepEqual(calls.merge, [['a', MERGE], ['c', MERGE]]);
    assert.deepEqual(result.collapsed, { source: 'ema200h', targetId: 'b', mergeIds: ['a', 'c'] });
    assert.deepEqual([...calls.getOrder].sort(), ['tp-a', 'tp-b', 'tp-c']);
    assert.deepEqual([calls.cancel, calls.place], [[], []]);
  });

  it('drops a member whose TP is partially filled', async () => {
    const getOrder = async (id) => ({ filledSize: id === 'tp-c' ? 0.001 : 0 });
    const { runRecoveryPass, calls } = make({ bodies: group(), floors, over: { core: { getAdapter: () => ({ getOrder }) } } });

    const result = await runRecoveryPass();

    assert.deepEqual(calls.merge, [['a', MERGE]]);
    assert.deepEqual(result.collapsed, { source: 'ema200h', targetId: 'b', mergeIds: ['a'] });
  });

  it('re-picks the target when the largest member drops out', async () => {
    // A failed lookup reads as null: the order's state is unknown.
    const { runRecoveryPass, calls } = make({
      bodies: group(), floors,
      over: { core: { lookupOrNull: (_label, subject, lookup) => (subject === 'tp-b' ? Promise.resolve(null) : lookup) } },
    });

    const result = await runRecoveryPass();

    assert.deepEqual(calls.merge, [['a', { targetId: 'c', label: 'Auto-collapse' }]]);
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

    assert.deepEqual(calls.merge, [['a', { targetId: 'e', label: 'Auto-collapse' }]]);
    assert.deepEqual([...calls.getOrder].sort(), ['tp-a', 'tp-e']);
  });

  it('backs off five minutes after a failed merge', async () => {
    for (const manualMergeBody of [
      async () => ({ success: false, message: 'x' }),
      async () => { throw new Error('x'); },
    ]) {
      let merges = 0;
      const harness = make({ bodies: group(), floors, over: { manualMergeBody: () => { merges++; return manualMergeBody(); } } });

      assert.equal((await harness.runRecoveryPass()).collapsed, null);
      assert.equal(merges, 1, 'the group stops at the first failure');
      assert.equal(harness.getCollapseRetryAfter(), 1_300_000);

      harness.clock.t = 1_100_000;
      await harness.runRecoveryPass();
      assert.equal(merges, 1, 'no merge while backing off');

      harness.clock.t = 1_300_001;
      await harness.runRecoveryPass();
      assert.equal(merges, 2, 'tries again once the backoff ends');
    }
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

  it('stops between merges without a backoff once the pass goes inactive', async () => {
    for (const stop of ['setting off', 'engine stopped']) {
      const merges = [];
      const harness = makeGoingInactive(stop, {
        bodies: group(), floors,
        over: (goInactive) => ({
          manualMergeBody: async (id, { targetId, label }) => {
            merges.push([id, { targetId, label }]);
            goInactive();
            return { success: true, message: 'merged' };
          },
        }),
      });

      const result = await harness.runRecoveryPass();

      assert.deepEqual(merges, [['a', MERGE]], `${stop}: c is not merged`);
      assert.deepEqual(result.collapsed, { source: 'ema200h', targetId: 'b', mergeIds: ['a'] }, stop);
      assert.equal(harness.getCollapseRetryAfter(), 0, `${stop}: not a failure`);
      assert.deepEqual(harness.warnings, [], stop);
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

  it('does not merge a member that gained a manual target between merges', async () => {
    const bodies = group();
    const c = bodies.find((b) => b.id === 'c');
    const { runRecoveryPass, calls, getCollapseRetryAfter } = make({
      bodies, floors,
      over: {
        manualMergeBody: async (id, { targetId, label }) => {
          calls.merge.push([id, { targetId, label }]);
          // The operator's edit on c completes while a merges.
          if (id === 'a') setManualTarget(c);
          return { success: true, message: 'merged' };
        },
      },
    });

    const events = await captureTradeEvents(async () => {
      assert.deepEqual((await runRecoveryPass()).collapsed, { source: 'ema200h', targetId: 'b', mergeIds: ['a'] });
    });

    assert.deepEqual(calls.merge, [['a', MERGE]], 'c keeps the target the operator just set');
    assert.equal(c.manualTpPct, 2.5);
    assert.equal(getCollapseRetryAfter(), 0);
    assert.deepEqual(events.filter((e) => e.type === 'body_auto_collapse').map((e) => e.data.count), [2], 'reports the bodies actually merged');
  });

  it('stops the group without a backoff when its target no longer qualifies', async () => {
    const bodies = group();
    const target = bodies.find((b) => b.id === 'b');
    const warnings = [];
    const { runRecoveryPass, calls, getCollapseRetryAfter } = make({
      bodies, floors,
      over: {
        core: { logger: { info: () => {}, warn: (m) => warnings.push(m) } },
        manualMergeBody: async (id, { targetId, label }) => {
          calls.merge.push([id, { targetId, label }]);
          setManualTarget(target);
          return { success: true, message: 'merged' };
        },
      },
    });

    const result = await runRecoveryPass();

    assert.deepEqual(calls.merge, [['a', MERGE]]);
    assert.deepEqual(result.collapsed, { source: 'ema200h', targetId: 'b', mergeIds: ['a'] });
    assert.equal(getCollapseRetryAfter(), 0);
    assert.deepEqual(warnings, []);
  });

  it('passes deferPlacement: true, allows deferred target state across merges, and places one capped TP in finally', async () => {
    const bodies = group();
    const target = bodies.find((b) => b.id === 'b');
    const mergeOpts = [];
    const placedCaps = [];
    const { runRecoveryPass, calls, getCollapseRetryAfter } = make({
      bodies, floors,
      over: {
        manualMergeBody: async (id, opts) => {
          mergeOpts.push([id, opts.deferPlacement]);
          assert.equal(opts.canBegin(), true, `canBegin must hold for ${id}`);
          bodies.splice(bodies.findIndex((b) => b.id === id), 1);
          target.tpOrderId = null;
          target.tpPrice = 0;
          target.recovery = { ...target.recovery, reshapePending: true };
          return { success: true, message: 'merged' };
        },
        placeBodyTpWithRetry: async (b, context) => {
          calls.placeRetry.push([b.id, context]);
          placedCaps.push(b._maxTpPct);
          b.tpOrderId = 'tp-combined';
          b.tpPrice = 56500;
          delete b.recovery.reshapePending;
          return true;
        },
      },
    });

    const events = await captureTradeEvents(async () => {
      const result = await runRecoveryPass();
      assert.deepEqual(result.collapsed, { source: 'ema200h', targetId: 'b', mergeIds: ['a', 'c'] });
    });

    assert.deepEqual(mergeOpts, [['a', true], ['c', true]]);
    assert.deepEqual(calls.placeRetry, [['b', 'Auto-collapse']]);
    assert.equal(calls.saves, 1);
    assert.ok(Math.abs(placedCaps[0] - (56500 / 52000 - 1) * 100) < 1e-9);
    assert.equal(getCollapseRetryAfter(), 0);
    assert.deepEqual(events.filter((e) => e.type === 'body_auto_collapse').map((e) => e.data.tpPrice), [56500]);
  });

  it('backs off five minutes if finally TP placement leaves the target without a tpOrderId', async () => {
    const bodies = group();
    const target = bodies.find((b) => b.id === 'b');
    const { runRecoveryPass, calls, getCollapseRetryAfter } = make({
      bodies, floors,
      over: {
        manualMergeBody: async (id) => {
          bodies.splice(bodies.findIndex((b) => b.id === id), 1);
          target.tpOrderId = null;
          target.tpPrice = 0;
          return { success: true, message: 'merged' };
        },
        placeBodyTpWithRetry: async (b, context) => {
          calls.placeRetry.push([b.id, context]);
          return false;
        },
      },
    });

    const result = await runRecoveryPass();

    assert.deepEqual(result.collapsed, { source: 'ema200h', targetId: 'b', mergeIds: ['a', 'c'] });
    assert.deepEqual(calls.placeRetry, [['b', 'Auto-collapse']]);
    assert.equal(calls.saves, 1);
    assert.equal(getCollapseRetryAfter(), 1_300_000);
  });

  it('stops later merges when orphanGate blocks the deferred target mid-collapse and still runs finally placement', async () => {
    const bodies = group();
    const target = bodies.find((b) => b.id === 'b');
    let gated = false;
    const { runRecoveryPass, calls, getCollapseRetryAfter } = make({
      bodies, floors,
      over: {
        core: { orphanGate: { blocks: (id) => gated && id === 'b' } },
        manualMergeBody: async (id, { targetId, label }) => {
          calls.merge.push([id, { targetId, label }]);
          bodies.splice(bodies.findIndex((b) => b.id === id), 1);
          target.tpOrderId = null;
          target.tpPrice = 0;
          target.recovery = { ...target.recovery, reshapePending: true };
          gated = true;
          return { success: true, message: 'merged' };
        },
        placeBodyTpWithRetry: async (b, context) => {
          calls.placeRetry.push([b.id, context]);
          b.tpOrderId = 'tp-protected';
          b.tpPrice = 56500;
          return true;
        },
      },
    });

    const result = await runRecoveryPass();

    assert.deepEqual(calls.merge, [['a', MERGE]], 'c is not merged after orphanGate blocks b');
    assert.deepEqual(result.collapsed, { source: 'ema200h', targetId: 'b', mergeIds: ['a'] });
    assert.deepEqual(calls.placeRetry, [['b', 'Auto-collapse']]);
    assert.equal(calls.saves, 1);
    assert.equal(target.tpOrderId, 'tp-protected');
    assert.equal(getCollapseRetryAfter(), 0);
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
    const bodies = [planet, satellite];
    const { runRecoveryPass } = make({
      bodies, floors: { planet: 51600, satellite: 49900 },
      over: {
        // As the real ones do: placement strands the body at its target, and the
        // merge removes the source and re-places the merged sell.
        core: {
          placeBodyTp: async (b) => {
            Object.assign(b, { tpOrderId: `tp-new-${b.id}`, tpPrice: 56500, recovery: rec({ strandedAt: 1_000_000, updatedAt: 1_000_000 }) });
            return true;
          },
        },
        manualMergeBody: async (id, { targetId }) => {
          bodies.splice(bodies.findIndex((b) => b.id === id), 1);
          bodies.find((b) => b.id === targetId).tpPrice = 56800;
          return { success: true, message: 'merged' };
        },
      },
    });

    const events = await captureTradeEvents(runRecoveryPass);

    assert.deepEqual(events.map((e) => [e.type, e.exchange, e.data]), [
      ['body_recovery_target', 'coinbase', { pair: 'BTC-USDC', bodyId: 'planet', tier: 'planet', source: 'ema200h', fromPrice: 57000, toPrice: 57000, kind: 'adopt' }],
      ['body_recovery_target', 'coinbase', { pair: 'BTC-USDC', bodyId: 'satellite', tier: 'planet', source: 'ema200h', fromPrice: 50900, toPrice: 56500, kind: 'retarget' }],
      ['body_auto_collapse', 'coinbase', { pair: 'BTC-USDC', count: 2, source: 'ema200h', targetBodyId: 'planet', tpPrice: 56800 }],
    ]);
    for (const event of events) assert.match(event.message, /200h EMA/);
  });
});
