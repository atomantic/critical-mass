import React from 'react'
import { createRequire } from 'node:module'
import { cleanup, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { renderWithToasts as render } from './renderWithToasts'
import ConfigEditor from '../src/components/ConfigEditor'
import { REGIME_DEFAULTS, REGIME_FIELD_RULES } from '../../shared/regime-fields.mjs'
import { CONFIG_FIELD_LABELS } from '../src/utils/configSaveError.mjs'
import { DISCLOSURE_CARD_FIELDS } from '../src/utils/regimeCardState.mjs'
import { mockApi } from './fixtures/vitestApi'

vi.mock('../../shared/regime-fields.mjs', async importOriginal => {
  const actual = await importOriginal()
  const field = { key: 'testSpreadLimit', default: 5, type: 'number', min: 1, max: 10,
    label: 'Spread limit', editable: true, input: 'number', card: 'safetyTail' }
  const fields = [...actual.REGIME_FIELDS, field]
  const { defaults, rules } = actual.deriveRegimeSchema(fields)
  return { ...actual, REGIME_FIELDS: fields, REGIME_DEFAULTS: defaults, REGIME_FIELD_RULES: rules }
})

const { validateConfigUpdate } = createRequire(import.meta.url)('../../src/schema-validate')
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

it('renders, validates and saves a new card field from its declaration alone', async () => {
  const fetchMock = vi.fn(async (url, options) => Response.json(options.method === 'PUT' ? {} : { presets: {} }))
  mockApi(['GET /api/presets/aggressiveness', 'PUT /api/coinbase/config'], fetchMock)
  render(<ConfigEditor config={{ productId: 'BTC-USD', regime: {} }} regimeDefaults={REGIME_DEFAULTS} strategy="regime" />)
  const card = screen.getByText('Safety & Tail Events').closest('details')
  fireEvent.click(card.querySelector('summary'))
  const control = within(card).getByRole('textbox', { name: 'Spread limit', description: /1 to 10/ })
  expect(control.value).toBe('5')
  expect(CONFIG_FIELD_LABELS.testSpreadLimit).toBe('Spread limit')
  expect(DISCLOSURE_CARD_FIELDS.safetyTail).toContain('testSpreadLimit')
  expect(validateConfigUpdate(REGIME_FIELD_RULES, { testSpreadLimit: 11 }).errors).toEqual(['testSpreadLimit: must be <= 10'])

  fireEvent.change(control, { target: { value: '9' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save Configuration' }))
  await screen.findByText('Settings saved.')
  const [, { body }] = fetchMock.mock.calls.find(([, options]) => options.method === 'PUT')
  expect(JSON.parse(body)).toEqual({ regime: { testSpreadLimit: 9 } })
  expect(validateConfigUpdate(REGIME_FIELD_RULES, JSON.parse(body).regime)).toEqual({ value: { testSpreadLimit: 9 }, errors: [] })
})
