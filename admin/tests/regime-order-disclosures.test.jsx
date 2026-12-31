import React from 'react'
import { expect, test, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import FilledOrdersSection from '../src/components/regime/FilledOrdersSection'
import OpenOrdersTable from '../src/components/regime/OpenOrdersTable'


const buy = { orderId: 'buy-one', side: 'buy', size: 1, price: 100, timestamp: 1000, cycleId: 'cycle-1', sellOrderId: 'sell-one' }
const sell = { orderId: 'sell-one', side: 'sell', size: .9, price: 120, timestamp: 2000, cycleId: 'cycle-1', bodyPnl: 18 }
const baseFilled = { liveFills: [buy, sell, { ...buy, orderId: 'orphan', sellOrderId: undefined, cycleId: 'cycle-2' }], isDryRun: false, dryRunFilled: [], pendingOrdersList: [], asset: 'BTC' }

function disclosureRegion(button) {
  expect(button.type).toBe('button')
  expect(button.getAttribute('aria-label') || button.textContent.trim()).toBeTruthy()
  expect(button.className).toMatch(/focus-visible:outline/)
  const region = document.getElementById(button.getAttribute('aria-controls'))
  expect(region.hidden).toBe(button.getAttribute('aria-expanded') === 'false')
  return region
}

test('collapsed cycle and orphan headers name their figures for screen readers', () => {
  render(<FilledOrdersSection {...baseFilled} />)
  expect(screen.getByRole('button', { name: /^Cycle #1 .*1 sell.*1 buy/ })).toBeTruthy()
  expect(screen.getByRole('button', { name: /^Orphaned .*1 buy not linked to any sell/ })).toBeTruthy()
})

test('filtering filled orders by ID announces the result, and announces nothing with no filter', () => {
  render(<FilledOrdersSection {...baseFilled} />)
  expect(screen.getByRole('status').textContent).toBe('')
  fireEvent.change(screen.getByLabelText('Filter fills by ID'), { target: { value: 'no-such-order' } })
  expect(screen.getByRole('status').textContent).toBe('No filled orders match')
  fireEvent.change(screen.getByLabelText('Filter fills by ID'), { target: { value: 'sell-one' } })
  expect(screen.getByRole('status').textContent).toBe('1 matching order')
  // A match that is only an unlinked buy is listed, so it must not be announced as no match.
  fireEvent.change(screen.getByLabelText('Filter fills by ID'), { target: { value: 'orphan' } })
  expect(screen.getByRole('status').textContent).toBe('1 matching order')
})

test('the filled-order filter announces simulated orders in dry-run mode', () => {
  const dryRunFilled = [{ ...buy, orderId: 'sim-buy', filledAt: 1000 }, { ...sell, orderId: 'sim-sell', filledAt: 2000 }]
  render(<FilledOrdersSection {...baseFilled} liveFills={[]} isDryRun dryRunFilled={dryRunFilled} />)
  fireEvent.change(screen.getByLabelText('Filter fills by ID'), { target: { value: 'sim-sell' } })
  expect(screen.getByRole('status').textContent).toBe('1 matching order')
})

test('live cycles, sell buys and orphan groups expose independent persistent disclosures', () => {
  const { container } = render(<FilledOrdersSection {...baseFilled} />)
  const cycle = screen.getByRole('button', { name: /^Cycle #1\b/ })
  const orphan = screen.getByRole('button', { name: /^Orphaned/ })
  expect(disclosureRegion(cycle).hidden).toBe(true)
  expect(disclosureRegion(orphan).hidden).toBe(true)
  fireEvent.click(cycle)
  const fill = within(disclosureRegion(cycle)).getByRole('button', { name: /Buy details for filled sell/ })
  expect(disclosureRegion(fill).hidden).toBe(true)
  fireEvent.click(fill)
  expect(disclosureRegion(fill).hidden).toBe(false)
  expect(within(disclosureRegion(fill)).getByText(/buy-one/i)).toBeTruthy()
  fireEvent.click(fill)
  expect(disclosureRegion(fill).hidden).toBe(true)
  fireEvent.click(orphan)
  expect(disclosureRegion(orphan).hidden).toBe(false)
  expect(within(disclosureRegion(orphan)).getByText('orphan')).toBeTruthy()
  expect(disclosureRegion(cycle).hidden).toBe(false)
  expect(container.querySelector('tbody > tbody')).toBeNull()
})

test('cycle toggle keeps focus on its initiating control and search stays mounted', () => {
  render(<FilledOrdersSection {...baseFilled} />)
  const toggle = screen.getByRole('button', { name: 'All Cycles' })
  const search = screen.getByRole('textbox', { name: 'Filter fills by ID' })
  fireEvent.click(toggle)
  expect(screen.getByRole('button', { name: 'Current Cycle' })).toBe(toggle)
  expect(document.activeElement).toBe(toggle)
  fireEvent.change(search, { target: { value: 'nonexistent' } })
  expect(screen.getByRole('textbox', { name: 'Filter fills by ID' })).toBe(search)
  expect(search.value).toBe('nonexistent')
  expect(screen.getByText('No matching orders')).toBeTruthy()
})

test('dry-run filled sells expose buy details and empty views have no disclosures', () => {
  const { rerender } = render(<FilledOrdersSection {...baseFilled} isDryRun dryRunFilled={[
    { ...buy, filledAt: 1000 }, { ...sell, filledAt: 2000 },
  ]} />)
  const disclosure = screen.getByRole('button', { name: /Buy details/ })
  expect(disclosureRegion(disclosure).hidden).toBe(true)
  fireEvent.click(disclosure)
  expect(disclosureRegion(disclosure).hidden).toBe(false)
  expect(within(disclosureRegion(disclosure)).getByText(/buy-one/i)).toBeTruthy()
  rerender(<FilledOrdersSection {...baseFilled} liveFills={[]} />)
  expect(document.querySelector('button[aria-controls]')).toBeNull()
})

test('open-order buy disclosure preserves table sections and does not invoke trade actions', () => {
  const setTpEditModal = vi.fn()
  const setRollUpConfirm = vi.fn()
  const { container } = render(<OpenOrdersTable
    pendingOrdersList={[{ orderId: 'sell-one', status: 'open', type: 'body_tp', price: 120, size: .9 }]}
    liveFills={[buy]} dryRunFilled={[]} isDryRun={false}
    celestialBodies={[{ id: 'body-one', tpOrderId: 'sell-one', buyOrderIds: ['buy-one'], avgPrice: 100 }]}
    position={{}} config={{}} asset="BTC" isRunning openSearchId=""
    setTpEditModal={setTpEditModal} setRollUpConfirm={setRollUpConfirm}
  />)
  const disclosure = screen.getByRole('button', { name: 'Buy details for open order sell-one' })
  expect(disclosureRegion(disclosure).hidden).toBe(true)
  fireEvent.click(disclosure)
  expect(disclosureRegion(disclosure).hidden).toBe(false)
  expect(within(disclosureRegion(disclosure)).getByText(/buy-one/i)).toBeTruthy()
  expect(container.querySelector('tbody > tbody')).toBeNull()
  expect(setTpEditModal).not.toHaveBeenCalled()
  expect(setRollUpConfirm).not.toHaveBeenCalled()
  fireEvent.click(screen.getAllByTitle('Edit TP target')[0])
  expect(setTpEditModal).toHaveBeenCalledOnce()
  expect(disclosureRegion(disclosure).hidden).toBe(false)
})
