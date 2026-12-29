import React from 'react'
import { expect, it } from 'vitest'
import { fireEvent, screen } from '@testing-library/react'
import { renderWithToasts as render } from './renderWithToasts'
import BackupRestore from '../src/components/BackupRestore'
import { jsonReply, mockApi } from './fixtures/vitestApi'

// Issue #3096: the fund-state retention hint follows the snapshot interval instead of always saying "Hourly".
const listingWithInterval = (fundStateIntervalMs) => ({
  config: { enabled: true, intervalMs: 24 * 60 * 60 * 1000, fundStateIntervalMs, fundStateMaxBackups: 48, maxBackups: 10 },
  backups: [],
  fundStateBackups: [],
})

const mountWithInterval = async (fundStateIntervalMs) => {
  mockApi(['GET /api/backups'], async () => jsonReply(listingWithInterval(fundStateIntervalMs)))
  render(<BackupRestore />)
  fireEvent.click(await screen.findByRole('tab', { name: 'Settings' }))
}

it('says Hourly only for a one-hour snapshot interval, and states the real spacing otherwise', async () => {
  await mountWithInterval(2 * 60 * 60 * 1000)
  expect(await screen.findByText('Recovery points retained every 2 hours')).toBeTruthy()
  expect(screen.queryByText('Hourly recovery points retained')).toBeNull()
})

it('keeps the Hourly wording when the snapshot interval is one hour', async () => {
  await mountWithInterval(60 * 60 * 1000)
  expect(await screen.findByText('Hourly recovery points retained')).toBeTruthy()
})
