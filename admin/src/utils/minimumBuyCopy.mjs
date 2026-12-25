// Operator copy for Minimum Buy and the Daily Buy Limit: the cost note on the
// Settings card and the two lines on the fund page.
import { formatDuration, quoteFormatters } from './format.mjs'
import { fieldValue } from './regimeFieldValue.mjs'

const DAY_MS = 86_400_000

const HOLD_TEXT = {
  spacing: 'spacing settings',
  own_take_profit: 'your take-profit is the best offer',
  cancel_unconfirmed: 'the last bid is still being cancelled',
  unrecorded_buy: 'an earlier buy is still being recorded',
}

// Whole amounts read without cents: "$100", "$58.40".
const money = (value, quoteCurrency) =>
  quoteFormatters(quoteCurrency).formatMoney(value, { decimals: Number.isInteger(value) ? 0 : 2 })

// "hour", "5min", "5hr"; an interval those would print as a fraction reads "1h 40m".
function intervalLabel(ms) {
  if (ms === 3_600_000) return 'hour'
  const whole = ms % 3_600_000 === 0 || (ms < 3_600_000 && ms % 60_000 === 0)
  return formatDuration(ms, whole ? 'interval' : 'roundedMinutes')
}

/**
 * The most Minimum Buy spends in a day with these settings, which may be the
 * unsaved text of a form being edited. `text` is null while the amount or the
 * interval is not yet a positive number.
 *
 * @returns {{text: string|null, warning: string|null}}
 */
export function minimumBuyCostNote(regimeConfig, quoteCurrency) {
  const amount = Number(fieldValue(regimeConfig, 'minBuyUsdc'))
  const intervalMs = Number(fieldValue(regimeConfig, 'minBuyIntervalMs'))
  if (!(amount > 0) || !(intervalMs > 0)) return { text: null, warning: null }

  // Every buy that can start within 24 hours, not the average: a weekly buy still
  // spends its whole amount on the day it goes out.
  const perDay = Math.round(amount * Math.ceil(DAY_MS / intervalMs) * 100) / 100
  const limit = Number(fieldValue(regimeConfig, 'dailyBuyLimitUsdc'))
  return {
    text: `${money(amount, quoteCurrency)} every ${intervalLabel(intervalMs)} is up to ${money(perDay, quoteCurrency)} a day, plus fees.`,
    warning: limit > 0 && limit < perDay
      ? `The Daily Buy Limit of ${money(limit, quoteCurrency)} is lower, so buying waits once that much is unsold.`
      : null,
  }
}

/**
 * When the next minimum buy is due, or what holds it. Null while the feature is
 * off or the engine does not report it.
 *
 * @param {{dueAt: number, shortfallUsdc: number, hold: string|null}|null|undefined} minimumBuy - status.entryGate.minimumBuy
 * @param {string|null} entryBlock - why buys are blocked, from deriveEntryBlock
 * @returns {string|null}
 */
export function minimumBuyStatus(minimumBuy, entryBlock, now, quoteCurrency) {
  if (!minimumBuy) return null
  const { dueAt, shortfallUsdc, hold } = minimumBuy
  if (hold === 'ladder') return 'Minimum buy: paused while a ladder is in use'

  const buy = `Minimum buy: ${money(shortfallUsdc, quoteCurrency)}`
  if (hold) return `${buy} waiting, ${HOLD_TEXT[hold] ?? entryBlock ?? 'a safety check'}`
  if (dueAt <= now) return `${buy} due now`
  // The last half minute would otherwise round to "0m".
  return `${buy} due in ${formatDuration(Math.max(dueAt - now, 60_000), 'roundedMinutes')}`
}

/**
 * What was bought in the last 24 hours and is still held, against the Daily Buy
 * Limit, or null while there is no limit.
 *
 * @param {{heldUsdc: number, limitUsdc: number}|null|undefined} dailyBuy - status.entryGate.dailyBuy
 * @returns {string|null}
 */
export function dailyBuyStatus(dailyBuy, quoteCurrency) {
  if (!dailyBuy) return null
  return `Bought in 24h, unsold: ${money(dailyBuy.heldUsdc, quoteCurrency)} of ${money(dailyBuy.limitUsdc, quoteCurrency)}`
}
