import React from 'react'
import { expect, it, vi } from 'vitest'
import { act, fireEvent, screen } from '@testing-library/react'
import FillRecalculation from '../src/components/regime/FillRecalculation'
import { mockApi } from './fixtures/vitestApi'
import { renderWithToasts as render } from './renderWithToasts'

const cycleDetails = Array.from({ length: 12 }, (_, i) => ({
  cycleId: `cycle-${String(i + 1).padStart(3, '0')}`,
  buys: 2,
  pnl: 10 + i,
  holdbackAsset: 0.0001,
}))

const preview = {
  success: true,
  applied: false,
  orphansFixed: 0,
  changes: {
    cyclesCompleted: { before: 1, after: 12 },
    realizedPnL: { before: 100, after: 220 },
    realizedAssetPnL: { before: 0, after: 0.0012 },
    cycleBuys: { before: 4, after: 2 },
  },
  cycleDetails,
}

it('lists the completed cycle count and keeps the cycle rows in a bounded scroll area', async () => {
  mockApi({
    'POST /api/coinbase/regime/recalculate?pair=BTC-USDC': preview,
  })
  await act(async () => {
    render(
      <FillRecalculation
        asset="BTC"
        exchange="coinbase"
        pairQuery="?pair=BTC-USDC"
        fetchStatus={vi.fn()}
        fetchFills={vi.fn()}
        addToast={vi.fn()}
        quoteCurrency="USDC"
      />,
    )
  })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Recalculate from Fills' })) })

  const heading = await screen.findByRole('heading', { name: 'Completed Cycles (12):' })
  const firstRow = screen.getByText(/^#001 - /)
  const scrollArea = firstRow.closest('.max-h-48')
  expect(scrollArea).toBeTruthy()
  expect(scrollArea.className).toContain('overflow-y-auto')
  expect(scrollArea.contains(heading)).toBe(false)
  expect(scrollArea.querySelectorAll(':scope > div')).toHaveLength(12)

  expect(scrollArea.contains(screen.getByRole('button', { name: 'Apply Changes' }))).toBe(false)
  expect(scrollArea.contains(screen.getByRole('button', { name: 'Cancel' }))).toBe(false)
})

const press = button => { button.focus(); fireEvent.click(button) }
const title = () => screen.getByText('Recalculate Preview')
const trigger = () => screen.getByRole('button', { name: 'Recalculate from Fills' })

async function mountRecalculation(reply = () => preview) {
  mockApi({ 'POST /api/coinbase/regime/recalculate?pair=BTC-USDC': reply })
  await act(async () => {
    render(
      <>
        <input aria-label="Elsewhere" />
        <FillRecalculation asset="BTC" exchange="coinbase" pairQuery="?pair=BTC-USDC" fetchStatus={vi.fn()} fetchFills={vi.fn()} addToast={vi.fn()} quoteCurrency="USDC" />
      </>,
    )
  })
}

it.each(['Close recalculate preview', 'Cancel', 'Apply Changes'])('focuses the preview title, then the trigger after %s', async (name) => {
  await mountRecalculation()
  await act(async () => { press(trigger()) })
  expect(document.activeElement).toBe(title())
  expect(title().getAttribute('tabindex')).toBe('-1')
  await act(async () => { press(screen.getByRole('button', { name })) })
  expect(document.activeElement).toBe(trigger())
})

it('leaves focus where the operator moved it while the preview was loading', async () => {
  let resolve
  await mountRecalculation(() => {
    const deferred = Promise.withResolvers()
    resolve = deferred.resolve
    return deferred.promise
  })
  await act(async () => { press(trigger()) })
  screen.getByLabelText('Elsewhere').focus()
  await act(async () => { resolve(preview) })
  expect(title()).toBeTruthy()
  expect(document.activeElement).toBe(screen.getByLabelText('Elsewhere'))
})
