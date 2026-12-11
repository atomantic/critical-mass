import { describe, expect, it } from 'vitest'
import { defaultRecoveryBuyPrice } from '../src/components/manual-trades/useImportPanel'
import { computeMatchSuggestions } from '../src/components/manual-trades/tradeRules'

// Issue #2910: the server used to round avgPrice to cents, so sub-dollar
// assets lost the precision the recovery-buy default and pair preview need.

describe('defaultRecoveryBuyPrice for sub-dollar sells (issue #2910)', () => {
  it('prices the recovery buy below the sell, not above it', () => {
    const sell = { side: 'sell', avgPrice: 0.0951 }
    expect(Number(defaultRecoveryBuyPrice(sell))).toBeCloseTo(0.092247, 6)
    expect(Number(defaultRecoveryBuyPrice(sell))).toBeLessThan(0.0951)
  })

  it('keeps the 3% discount for a 0.0948 sell', () => {
    expect(defaultRecoveryBuyPrice({ side: 'sell', avgPrice: 0.0948 })).toBe('0.091956')
  })

  it('leaves buy orders without a default', () => {
    expect(defaultRecoveryBuyPrice({ side: 'buy', avgPrice: 0.0951 })).toBe('')
  })
})

describe('computeMatchSuggestions with sub-dollar prices (issue #2910)', () => {
  it('shows a positive spread for a 0.0912 buy and a 0.0948 sell', () => {
    const now = '2026-09-01T12:00:00Z'
    const buy = { orderId: 'b1', side: 'buy', totalBtc: 10000, avgPrice: 0.0912, time: now }
    const sell = { orderId: 's1', side: 'sell', totalBtc: 10000, avgPrice: 0.0948, time: now }

    const [match] = computeMatchSuggestions(buy, [sell])
    expect(match.spreadPct).toBeGreaterThan(0)
    expect(match.spreadPct).toBeCloseTo(3.947, 2)
  })
})
