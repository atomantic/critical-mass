import React from 'react'
import { expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import ScorecardPanel from '../src/components/updown/ScorecardPanel.jsx'

const post = vi.hoisted(() => vi.fn())
vi.mock('../src/utils/apiClient', async importOriginal => ({ ...await importOriginal(), apiPost: post }))

const perp = (over = {}) => ({ totalPnl: 120, realizedPnl: 120, rounds: 3, contracts: 0, ...over })

it('offers a perp reset next to the pre-cost note and reloads after it', async () => {
  post.mockResolvedValue({ ok: true, data: {} })
  const onPerpReset = vi.fn()
  render(<ScorecardPanel scorecard={{}} perp={perp({ hasLegacyRealizedPnl: true })} onPerpReset={onPerpReset} />)
  expect(screen.getByText('Perp P&L includes pre-cost history')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Reset book' }))
  const dialog = await screen.findByRole('dialog')
  expect(dialog.textContent).toContain('perp')
  fireEvent.click(Array.from(dialog.querySelectorAll('button')).find(b => b.textContent === 'Reset book'))
  await vi.waitFor(() => expect(onPerpReset).toHaveBeenCalled())
  expect(post).toHaveBeenCalledWith('/api/updown/paper/reset', { book: 'perp' })
})

it('shows no reset when the perp book has no pre-cost history', () => {
  render(<ScorecardPanel scorecard={{}} perp={perp()} />)
  expect(screen.queryByRole('button', { name: 'Reset book' })).toBeNull()
})
