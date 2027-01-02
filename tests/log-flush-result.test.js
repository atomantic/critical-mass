const { describe, it } = require('node:test')
const assert = require('node:assert/strict')

// Exercises the backend flush failure payload through the frontend's pure
// result-handling logic (admin/src/utils/flushResult.mjs), without a real
// PM2 flush, a real socket, or React (#451).
const loadFlushResult = () => import('../admin/src/utils/flushResult.mjs')

describe('flush result handling (issue #451)', () => {
  it('accepts a matching success/failure payload for the pending request', async () => {
    const { shouldAcceptFlushResult } = await loadFlushResult()
    const pending = { processName: 'critical-mass' }

    assert.equal(shouldAcceptFlushResult(pending, { processName: 'critical-mass', success: true }, 'critical-mass'), true)
    assert.equal(shouldAcceptFlushResult(pending, { processName: 'critical-mass', success: false, reason: 'exit code 1' }, 'critical-mass'), true)
  })

  it('rejects a duplicate/stale completion when nothing is pending', async () => {
    const { shouldAcceptFlushResult } = await loadFlushResult()

    assert.equal(shouldAcceptFlushResult(null, { processName: 'critical-mass', success: true }, 'critical-mass'), false)
  })

  it('rejects a response for a different process than the one flushed', async () => {
    const { shouldAcceptFlushResult } = await loadFlushResult()
    const pending = { processName: 'critical-mass' }

    assert.equal(shouldAcceptFlushResult(pending, { processName: 'other-app', success: true }, 'critical-mass'), false)
  })

  it('rejects a response after the selected process has since changed', async () => {
    const { shouldAcceptFlushResult } = await loadFlushResult()
    const pending = { processName: 'critical-mass' }

    // User switched tabs to 'other-app' while the 'critical-mass' flush was
    // still in flight; the late response must not be applied.
    assert.equal(shouldAcceptFlushResult(pending, { processName: 'critical-mass', success: true }, 'other-app'), false)
  })

  it('enforces requestId matching when present while staying backward-compatible when omitted', async () => {
    const { shouldAcceptFlushResult } = await loadFlushResult()
    const pending = { processName: 'critical-mass', requestId: 4 }

    assert.equal(shouldAcceptFlushResult(pending, { processName: 'critical-mass', requestId: 4, success: true }, 'critical-mass'), true)
    assert.equal(shouldAcceptFlushResult(pending, { processName: 'critical-mass', requestId: 3, success: true }, 'critical-mass'), false)
    assert.equal(shouldAcceptFlushResult(pending, { processName: 'critical-mass', success: true }, 'critical-mass'), true)
    assert.equal(shouldAcceptFlushResult({ processName: 'critical-mass' }, { processName: 'critical-mass', requestId: 4, success: true }, 'critical-mass'), false)
  })

  it('builds a success toast only for success:true using plain service labels', async () => {
    const { flushResultToast } = await loadFlushResult()

    const gatewayToast = flushResultToast({ success: true }, 'critical-mass')
    assert.equal(gatewayToast.type, 'success')
    assert.equal(gatewayToast.title, 'Saved Logs Deleted')
    assert.match(gatewayToast.message, /Deleted saved logs for Gateway/)
    assert.doesNotMatch(gatewayToast.message, /critical-mass|PM2|\.gz|logs folder|clear/i)

    const exchangeToast = flushResultToast({ success: true }, 'critical-mass-coinbase', 'coinbase')
    assert.equal(exchangeToast.type, 'success')
    assert.match(exchangeToast.message, /Deleted saved logs for Coinbase exchange engine/)
    assert.doesNotMatch(exchangeToast.message, /critical-mass|PM2|\.gz|logs folder|clear/i)
  })

  it('builds an error toast for success:false, naming the reason when present', async () => {
    const { flushResultToast } = await loadFlushResult()

    const withReason = flushResultToast({ success: false, reason: 'exit code 1' }, 'critical-mass')
    assert.equal(withReason.type, 'error')
    assert.equal(withReason.title, 'Delete Failed')
    assert.match(withReason.message, /Failed to delete saved logs for Gateway/)
    assert.match(withReason.message, /exit code 1/)
    assert.doesNotMatch(withReason.message, /critical-mass|PM2|\.gz|logs folder|clear/i)

    const withoutReason = flushResultToast({ success: false }, 'critical-mass')
    assert.equal(withoutReason.type, 'error')
    assert.match(withoutReason.message, /Failed to delete saved logs for Gateway/)
    assert.doesNotMatch(withoutReason.message, /undefined|critical-mass|PM2|\.gz|logs folder|clear/i)
  })
})
