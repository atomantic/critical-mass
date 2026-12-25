import { describe, expect, it } from 'vitest'
import { dailyBuyStatus, minimumBuyCostNote, minimumBuyStatus } from '../src/utils/minimumBuyCopy.mjs'

const NOW = 1_000_000
const hourly = { minBuyUsdc: 100, minBuyIntervalMs: 3_600_000, dailyBuyLimitUsdc: 5000 }
const note = (patch, quote = 'USDC') => minimumBuyCostNote({ ...hourly, ...patch }, quote)

describe('minimumBuyCostNote', () => {
  it('says what a day can cost', () => {
    expect(note({})).toEqual({ text: '$100 every hour is up to $2,400 a day, plus fees.', warning: null })
  })

  it('warns when the Daily Buy Limit can hold a minimum buy', () => {
    expect(note({ dailyBuyLimitUsdc: 1000 }).warning)
      .toBe('The Daily Buy Limit of $1,000 is lower, so buying waits once that much is unsold.')
  })

  it('does not warn for no limit or a limit equal to a day of buying', () => {
    expect(note({ dailyBuyLimitUsdc: 0 }).warning).toBeNull()
    expect(note({ dailyBuyLimitUsdc: 2400 }).warning).toBeNull()
  })

  it('names other intervals by their length', () => {
    expect(note({ minBuyIntervalMs: 300_000 }).text).toBe('$100 every 5min is up to $28,800 a day, plus fees.')
  })

  it.each([
    ['5 hours', 18_000_000, 490, '$100 every 5hr is up to $500 a day, plus fees.', '$490'],
    ['a week', 604_800_000, 50, '$100 every 168hr is up to $100 a day, plus fees.', '$50'],
  ])('counts every buy that 24 hours can hold at %s', (_, minBuyIntervalMs, dailyBuyLimitUsdc, text, limit) => {
    expect(note({ minBuyIntervalMs, dailyBuyLimitUsdc })).toEqual({
      text, warning: `The Daily Buy Limit of ${limit} is lower, so buying waits once that much is unsold.`,
    })
  })

  it.each([
    [6_000_000, '1h 40m'],
    [5_400_000, '1h 30m'],
    [400_000, '7m'],
  ])('reads an uneven interval of %i ms as %s', (minBuyIntervalMs, every) => {
    expect(note({ minBuyIntervalMs }).text).toContain(`$100 every ${every} is up to`)
  })

  it('reads the text a field holds while it is edited', () => {
    expect(note({ minBuyUsdc: '12.5', dailyBuyLimitUsdc: '' }))
      .toEqual({ text: '$12.50 every hour is up to $300 a day, plus fees.', warning: null })
  })

  it('uses the shared defaults for settings never saved', () => {
    expect(minimumBuyCostNote({}, 'USDC').text).toBe('$100 every hour is up to $2,400 a day, plus fees.')
  })

  it('names a quote currency that is not dollars', () => {
    expect(note({}, 'EUR').text).toBe('100 EUR every hour is up to 2,400 EUR a day, plus fees.')
  })

  it.each([
    { minBuyUsdc: '' }, { minBuyUsdc: 'abc' }, { minBuyUsdc: 0 }, { minBuyUsdc: -5 },
    { minBuyIntervalMs: '' }, { minBuyIntervalMs: 0 }, { minBuyIntervalMs: NaN },
  ])('says nothing for %o', patch => {
    expect(note(patch)).toEqual({ text: null, warning: null })
  })
})

describe('minimumBuyStatus', () => {
  const buy = (patch) => ({ dueAt: NOW - 1, shortfallUsdc: 58, hold: null, ...patch })
  const status = (patch, entryBlock = null) => minimumBuyStatus(buy(patch), entryBlock, NOW, 'USDC')

  it('counts down to the next buy', () => {
    expect(status({ dueAt: NOW + 720_000 })).toBe('Minimum buy: $58 due in 12m')
    expect(status({ dueAt: NOW + 5_000 })).toBe('Minimum buy: $58 due in 1m')
    expect(status({})).toBe('Minimum buy: $58 due now')
  })

  it.each([
    ['blocked', 'drawdown pause', 'drawdown pause'],
    ['blocked', null, 'a safety check'],
    ['own_take_profit', null, 'your take-profit is the best offer'],
    ['spacing', null, 'spacing settings'],
    ['cancel_unconfirmed', null, 'the last bid is still being cancelled'],
    ['unrecorded_buy', null, 'an earlier buy is still being recorded'],
  ])('says why a %s hold waits', (hold, entryBlock, why) => {
    expect(status({ hold }, entryBlock)).toBe(`Minimum buy: $58 waiting, ${why}`)
  })

  it('says a ladder pauses it, due or not', () => {
    expect(status({ dueAt: NOW + 1, hold: 'ladder' })).toBe('Minimum buy: paused while a ladder is in use')
  })

  it('says nothing while the feature is off or unreported', () => {
    expect(minimumBuyStatus(null, null, NOW, 'USDC')).toBeNull()
    expect(minimumBuyStatus(undefined, null, NOW, 'USDC')).toBeNull()
  })
})

describe('dailyBuyStatus', () => {
  it('shows what was bought and is still held against the limit', () => {
    expect(dailyBuyStatus({ heldUsdc: 1900, limitUsdc: 5000, reached: false }, 'USDC'))
      .toBe('Bought in 24h, unsold: $1,900 of $5,000')
  })

  it('says nothing without a limit', () => {
    expect(dailyBuyStatus(null, 'USDC')).toBeNull()
    expect(dailyBuyStatus(undefined, 'USDC')).toBeNull()
  })
})
