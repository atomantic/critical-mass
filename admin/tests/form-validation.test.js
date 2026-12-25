import { describe, expect, it } from 'vitest'
import {
  describeNumberRule,
  formatDurationBound,
  formatNumberBound,
  parseStrictNumber,
  validateDateTimeField,
  validateFields,
  validateNumericField,
} from '../src/utils/formValidation.mjs'

describe('formValidation', () => {
  it('parses strict finite numbers and rejects empty or trailing junk', () => {
    expect(parseStrictNumber(42)).toBe(42)
    expect(parseStrictNumber(' 12.5 ')).toBe(12.5)
    expect(parseStrictNumber('-5')).toBe(-5)
    expect(parseStrictNumber('1e3')).toBe(1000)
    expect(parseStrictNumber('')).toBeNull()
    expect(parseStrictNumber('   ')).toBeNull()
    expect(parseStrictNumber('100abc')).toBeNull()
    expect(parseStrictNumber(NaN)).toBeNull()
    expect(parseStrictNumber(Infinity)).toBeNull()
  })

  it('formats numeric and duration bounds concisely', () => {
    expect(formatNumberBound(10000)).toBe('10,000')
    expect(formatDurationBound(15_000)).toBe('15 s')
    expect(formatDurationBound(3_600_000)).toBe('1 h')
    expect(formatDurationBound(120_000)).toBe('2 min')
    expect(formatDurationBound(500)).toBe('500 ms')
  })

  it('describes numeric rules matching operator-facing range messages', () => {
    expect(describeNumberRule({ min: 0, max: 10_000 })).toBe('Enter a number from 0 to 10,000.')
    expect(describeNumberRule({ min: 1, max: 20, integer: true })).toBe('Enter a whole number from 1 to 20.')
    expect(describeNumberRule({ min: 1, integer: true })).toBe('Enter a whole number of at least 1.')
    expect(describeNumberRule({ min: 0, max: Number.MAX_VALUE, exclusiveMin: true })).toBe('Enter a number greater than 0.')
    expect(describeNumberRule({ min: 0.01, max: 10, allowZero: true })).toBe('Enter 0 or a number from 0.01 to 10.')
    expect(describeNumberRule({ type: 'number', min: 0, allowZero: true })).toBe('Enter a number of at least 0.')
    expect(describeNumberRule({ type: 'number', min: 0, exclusiveMin: true, allowZero: true })).toBe('Enter 0 or a number greater than 0.')
  })

  it('validates numeric bounds, integers, exclusiveMin, allowZero, and required fields', () => {
    expect(validateNumericField('-5', { min: 0, max: 10_000 })).toBe('Enter a number from 0 to 10,000.')
    expect(validateNumericField('0', { min: 1, max: 20, integer: true })).toBe('Enter a whole number from 1 to 20.')
    expect(validateNumericField('2.5', { min: 1, max: 20, integer: true })).toBe('Enter a whole number from 1 to 20.')
    expect(validateNumericField('15', { min: 1, max: 20, integer: true })).toBeNull()
    expect(validateNumericField('0', { min: 0, exclusiveMin: true })).toBe('Enter a number greater than 0.')
    expect(validateNumericField('0', { min: 0.01, max: 10, allowZero: true })).toBeNull()
    expect(validateNumericField('', { min: 1, required: false })).toBeNull()
    expect(validateNumericField('', { min: 1 })).toBe('Enter a number of at least 1.')
  })

  it('validates date-time strings and field maps', () => {
    expect(validateDateTimeField('')).toBeNull()
    expect(validateDateTimeField('', { required: true })).toBe('Enter a valid date and time.')
    expect(validateDateTimeField('2026-06-01T12:00')).toBeNull()
    expect(validateDateTimeField('not-a-date')).toBe('Enter a valid date and time.')

    const errors = validateFields(
      { minBps: '-5', polls: '0', expiry: 'bad-date', valid: '10' },
      {
        minBps: { min: 0, max: 10_000 },
        polls: { min: 1, max: 20, integer: true },
        expiry: { type: 'datetime' },
        valid: { min: 1, max: 20 },
      },
    )
    expect(errors).toEqual({
      minBps: 'Enter a number from 0 to 10,000.',
      polls: 'Enter a whole number from 1 to 20.',
      expiry: 'Enter a valid date and time.',
    })
  })
})
