// @ts-check
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const { seedCompletedCandles, TF_MS } = require('../../../src/updown/offline/replay-candles')

describe('UpDown replay integrity', () => {
  it('shares the completed-candle boundary across historical replay tools', () => {
    const decisionTs = Date.UTC(2026, 0, 1, 12)
    const candles = [
      { timestamp: decisionTs - TF_MS['1h'], close: 100 },
      { timestamp: decisionTs, close: 999 }, // unfinished future OHLC
    ]
    const seeded = {}
    seedCompletedCandles({ seedCandles: (tf, rows) => { seeded[tf] = rows } }, { '1h': candles }, decisionTs, ['1h'])
    assert.deepEqual(seeded['1h'].map(c => c.close), [100])
  })

  it('seeds nothing for a timeframe whose only candles have not completed', () => {
    const decisionTs = Date.UTC(2026, 0, 1, 12, 17)
    const seeded = {}
    seedCompletedCandles({ seedCandles: (tf, rows) => { seeded[tf] = rows } }, { '1h': [{ timestamp: decisionTs, close: 999 }] }, decisionTs, ['1h'])
    assert.equal(seeded['1h'], undefined)
  })

  it('seeds exactly the latest completed bucket on every signal timeframe, even mid-bucket', () => {
    for (const decisionTs of [Date.UTC(2026, 0, 1, 12), Date.UTC(2026, 0, 1, 12, 17)]) {
      const tfCandles = {}
      for (const [tf, tfMs] of Object.entries(TF_MS)) {
        const base = Math.floor(decisionTs / tfMs) * tfMs
        // Buckets starting before and well after the decision time on every TF
        tfCandles[tf] = Array.from({ length: 20 }, (_, i) => ({ timestamp: base + (i - 10) * tfMs, close: i }))
      }
      const seeded = {}
      seedCompletedCandles({ seedCandles: (tf, rows) => { seeded[tf] = rows } }, tfCandles, decisionTs)
      for (const [tf, tfMs] of Object.entries(TF_MS)) {
        const rows = seeded[tf]
        assert.ok(rows?.length > 0, `${tf} seeded nothing at ${decisionTs}`)
        const latestCompleted = Math.floor(decisionTs / tfMs) * tfMs - tfMs
        assert.equal(rows[rows.length - 1].timestamp, latestCompleted, `${tf} latest seeded bucket`)
        for (const c of rows) assert.ok(c.timestamp + tfMs <= decisionTs, `${tf} bucket ${c.timestamp} is unfinished`)
      }
    }
  })
})
