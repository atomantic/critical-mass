const { describe, it } = require('node:test')
const assert = require('node:assert/strict')

const loadLogStreamEvent = () => import('../admin/src/utils/logStreamEvent.mjs')

describe('log stream event scoping (matchesActiveSubscription)', () => {
  it('accepts events matching active processName and subscriptionId', async () => {
    const { matchesActiveSubscription } = await loadLogStreamEvent()
    const active = { processName: 'critical-mass', subscriptionId: 5 }

    assert.equal(matchesActiveSubscription(active, { processName: 'critical-mass', subscriptionId: 5 }), true)
    // Legacy gateway payload without subscriptionId is accepted when processName matches.
    assert.equal(matchesActiveSubscription(active, { processName: 'critical-mass' }), true)
  })

  it('rejects events for other processes, stale subscriptionIds, missing active state, or malformed payloads', async () => {
    const { matchesActiveSubscription } = await loadLogStreamEvent()
    const active = { processName: 'critical-mass', subscriptionId: 5 }

    assert.equal(matchesActiveSubscription(active, { processName: 'critical-mass-coinbase', subscriptionId: 5 }), false)
    assert.equal(matchesActiveSubscription(active, { processName: 'critical-mass', subscriptionId: 4 }), false)
    assert.equal(matchesActiveSubscription(active, { processName: 'critical-mass', subscriptionId: 6 }), false)
    assert.equal(matchesActiveSubscription(active, undefined), false)
    assert.equal(matchesActiveSubscription(active, null), false)
    assert.equal(matchesActiveSubscription(active, {}), false)
    assert.equal(matchesActiveSubscription(null, { processName: 'critical-mass', subscriptionId: 5 }), false)
    assert.equal(matchesActiveSubscription({ processName: 'critical-mass', subscriptionId: null }, { processName: 'critical-mass' }), false)
  })
})

describe('log stream error classification (classifyLogError)', () => {
  it('routes scoped flush errors only to a matching pending flush', async () => {
    const { classifyLogError } = await loadLogStreamEvent()
    const active = { processName: 'critical-mass', subscriptionId: 2 }
    const pendingFlush = { processName: 'critical-mass', requestId: 9 }

    assert.equal(
      classifyLogError(active, pendingFlush, { operation: 'flush', processName: 'critical-mass', requestId: 9, error: 'boom' }, 'critical-mass'),
      'flush',
    )
    // Stale requestId is ignored.
    assert.equal(
      classifyLogError(active, pendingFlush, { operation: 'flush', processName: 'critical-mass', requestId: 8, error: 'boom' }, 'critical-mass'),
      'ignore',
    )
    // Different processName is ignored.
    assert.equal(
      classifyLogError(active, pendingFlush, { operation: 'flush', processName: 'other', requestId: 9, error: 'boom' }, 'critical-mass'),
      'ignore',
    )
    // No pending flush means flush error is ignored (never corrupts stream status).
    assert.equal(
      classifyLogError(active, null, { operation: 'flush', processName: 'critical-mass', requestId: 9, error: 'boom' }, 'critical-mass'),
      'ignore',
    )
  })

  it('routes scoped subscribe errors only to a matching active subscription', async () => {
    const { classifyLogError } = await loadLogStreamEvent()
    const active = { processName: 'critical-mass', subscriptionId: 3 }
    const pendingFlush = { processName: 'critical-mass', requestId: 1 }

    assert.equal(
      classifyLogError(active, pendingFlush, { operation: 'subscribe', processName: 'critical-mass', subscriptionId: 3, error: 'bad' }, 'critical-mass'),
      'subscribe',
    )
    // Stale subscriptionId is ignored and does not abort the pending flush.
    assert.equal(
      classifyLogError(active, pendingFlush, { operation: 'subscribe', processName: 'critical-mass', subscriptionId: 2, error: 'bad' }, 'critical-mass'),
      'ignore',
    )
    // Other process is ignored.
    assert.equal(
      classifyLogError(active, pendingFlush, { operation: 'subscribe', processName: 'other', subscriptionId: 3, error: 'bad' }, 'critical-mass'),
      'ignore',
    )
    // Unknown operation is ignored.
    assert.equal(
      classifyLogError(active, pendingFlush, { operation: 'unknown', processName: 'critical-mass', error: 'bad' }, 'critical-mass'),
      'ignore',
    )
  })

  it('preserves backward compatibility for legacy unscoped logs:error payloads', async () => {
    const { classifyLogError } = await loadLogStreamEvent()
    const active = { processName: 'critical-mass', subscriptionId: 1 }
    const pendingFlush = { processName: 'critical-mass', requestId: 1 }

    assert.equal(classifyLogError(active, null, { error: 'IPC timeout' }, 'critical-mass'), 'subscribe')
    assert.equal(classifyLogError(active, pendingFlush, { error: 'Invalid process: critical-mass' }, 'critical-mass'), 'flush')
    assert.equal(classifyLogError(active, null, { processName: 'other', error: 'bad' }, 'critical-mass'), 'ignore')
    assert.equal(classifyLogError(null, null, { error: 'orphan' }, 'critical-mass'), 'ignore')
  })
})
