const { describe, it, before } = require('node:test')
const assert = require('node:assert/strict')

let formatDuration, TF_ORDER

before(async () => {
  ;({ formatDuration } = await import('../../../admin/src/utils/format.mjs'))
  ;({ TF_ORDER } = await import('../../../admin/src/utils/timeframes.mjs'))
})

describe('formatDuration', () => {
  it('compact style spans days, hours, minutes and seconds', () => {
    assert.equal(formatDuration(0, 'compact'), 'now')
    assert.equal(formatDuration(-5, 'compact'), 'now')
    assert.equal(formatDuration(NaN, 'compact'), 'now')
    assert.equal(formatDuration(5000, 'compact'), '5s')
    assert.equal(formatDuration(65000, 'compact'), '1m 5s')
    assert.equal(formatDuration(3725000, 'compact'), '1h 2m 5s')
    assert.equal(formatDuration(((26 * 60) + 4) * 60000, 'compact'), '1d 2h 4m')
  })

  it('clock style is zero-padded HH:MM:SS', () => {
    assert.equal(formatDuration(0, 'clock'), '00:00:00')
    assert.equal(formatDuration(3725000, 'clock'), '01:02:05')
  })

  it('minutes style is M:SS', () => {
    assert.equal(formatDuration(undefined, 'minutes'), '0:00')
    assert.equal(formatDuration(65000, 'minutes'), '1:05')
    assert.equal(formatDuration(3725000, 'minutes'), '62:05')
  })
})

describe('TF_ORDER', () => {
  it('lists every timeframe longest first', () => {
    assert.deepEqual(TF_ORDER, ['1w', '1d', '4h', '2h', '1h', '30m', '15m', '10m', '5m', '3m', '1m'])
  })
})
