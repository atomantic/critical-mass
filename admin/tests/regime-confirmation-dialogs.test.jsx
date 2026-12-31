import React, { useState } from 'react'
import { expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import {
  CancelLadderConfirmation, CollapseAllConfirmation, PlaceLadderConfirmation, ResumeDrawdownConfirmation, RollUpConfirmation,
} from '../src/components/regime/RegimeActionConfirmations'
import LadderPanel from '../src/components/regime/LadderPanel'
import TpEditDialog from '../src/components/regime/TpEditDialog'
import DcaConvertDialog from '../src/components/regime/DcaConvertDialog'
import PlacementIntentsPanel from '../src/components/regime/PlacementIntentsPanel'
import { mockApi } from './fixtures/vitestApi'

const preview = { merge: false, productId: 'ETH-USDC', existingBodies: 0, pending: 2, filled: 1, pendingBaseQty: 1, pendingCostBasis: 2000, totalBaseQty: 2, totalCostBasis: 4000 }
const rollUp = { bodyId: 'b1', bodyLabel: 'one', targetLabel: 'two' }

// [name, dialog title, render(busy, handlers), confirm label, busy label]
const confirmations = [
  ['Cancel Ladder', 'Cancel ladder orders?', (h, busy) => <CancelLadderConfirmation open busy={busy} orderCount={3} {...h} />, 'Cancel ladder orders', 'Cancelling orders…', 'Keep ladder'],
  ['Collapse All', 'Collapse All Bodies', (h, busy) => <CollapseAllConfirmation open busy={busy} bodyCount={2} {...h} />, 'Collapse All', 'Collapsing…', 'Keep bodies'],
  ['Roll Up', 'Roll Up Body', (h, busy) => <RollUpConfirmation rollUp={rollUp} busy={busy} {...h} />, 'Roll Up', 'Merging...', 'Keep separate'],
  ['Place Ladder', 'Place 5 ladder orders?', (h, busy) => <PlaceLadderConfirmation open busy={busy} exchange="coinbase" orderCount={5} highPrice="$84,200.00" lowPrice="$76,400.00" totalBudget="$2,500.00" {...h} />, 'Place 5 Orders', 'Placing...', 'Cancel'],
  ['DCA conversion', 'Upgrade DCA Orders', (h, busy) => <DcaConvertDialog preview={preview} busy={busy} {...h} />, 'Confirm Upgrade', 'Upgrading…', 'Cancel'],
]

for (const [name, title, ui, confirm, busyLabel, dismiss] of confirmations) {
  it(`${name}: labelled dialog; Confirm and dismiss call only their own handlers (#434)`, () => {
    const h = { onClose: vi.fn(), onConfirm: vi.fn() }
    render(ui(h, false))
    const dialog = screen.getByRole('dialog', { name: title })
    expect(dialog.getAttribute('aria-describedby')).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: dismiss }))
    expect(h.onClose).toHaveBeenCalledTimes(1)
    expect(h.onConfirm).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole('button', { name: confirm }))
    expect(h.onConfirm).toHaveBeenCalledTimes(1)
  })

  it(`${name}: pending flag disables both buttons and blocks Escape (#434)`, () => {
    render(ui({ onClose: vi.fn(), onConfirm: vi.fn() }, true))
    const dialog = screen.getByRole('dialog', { name: title })
    expect(within(dialog).getByRole('button', { name: dismiss }).disabled).toBe(true)
    expect(within(dialog).getByRole('button', { name: busyLabel }).getAttribute('aria-disabled')).toBe('true')
    const cancel = new Event('cancel', { cancelable: true })
    dialog.dispatchEvent(cancel)
    expect(cancel.defaultPrevented).toBe(true)
  })
}

it('confirmations render nothing while closed', () => {
  const { container } = render(<><CancelLadderConfirmation open={false} /><PlaceLadderConfirmation open={false} orderCount={5} /><RollUpConfirmation rollUp={null} /><DcaConvertDialog preview={null} /></>)
  expect(container.querySelector('dialog')).toBeNull()
})

it('Place Ladder shows order summary, optional target floor, and focuses Cancel initially', () => {
  render(
    <PlaceLadderConfirmation
      open
      exchange="coinbase"
      orderCount={5}
      highPrice="$84,200.00"
      lowPrice="$76,400.00"
      totalBudget="$2,500.00"
      targetPrice="$75,000.00"
      onClose={vi.fn()}
      onConfirm={vi.fn()}
    />,
  )
  const dialog = screen.getByRole('dialog', { name: 'Place 5 ladder orders?' })
  expect(dialog.textContent).toContain('Coinbase')
  expect(dialog.textContent).toContain('$84,200.00')
  expect(dialog.textContent).toContain('$76,400.00')
  expect(dialog.textContent).toContain('$2,500.00')
  expect(dialog.textContent).toContain('$75,000.00')
  expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Cancel' }))
})

const ladderConfig = {
  productId: 'BTC-USD',
  entryMode: 'ladder',
  maxCycleBuys: 10,
  ladderMaxAthDropPct: 80,
  ladderMinSpacingPct: 0.5,
  ladderSpacingMode: 'sqrt',
  ladderSizeMode: 'fibonacci',
}
const ladderPreviewReply = {
  success: true,
  preview: { levels: [{ price: 90, sizeUsdc: 10, assetQty: 0.1 }], levelCount: 1, totalBudget: 10 },
}
const ladderProps = (running, config) => ({
  quoteCurrency: 'USD',
  config,
  status: { isRunning: running, entryMode: 'ladder', config },
  exchange: 'coinbase',
  pairQuery: '?pair=BTC-USD',
})

it('LadderPanel closes Place Ladder confirmation if running turns false while open', async () => {
  mockApi({ 'GET /api/coinbase/regime/preview-ladder?pair=BTC-USD': () => ladderPreviewReply })
  const { rerender } = render(<LadderPanel {...ladderProps(true, ladderConfig)} />)
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Rebuild Ladder' })) })
  fireEvent.click(screen.getByRole('button', { name: 'Place 1 Order' }))
  expect(screen.getByRole('dialog', { name: 'Place 1 ladder order?' })).toBeTruthy()

  rerender(<LadderPanel {...ladderProps(false, ladderConfig)} />)
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('LadderPanel does not auto-reopen Place Ladder confirmation after external config change and Refresh Preview', async () => {
  mockApi({ 'GET /api/coinbase/regime/preview-ladder?pair=BTC-USD': () => ladderPreviewReply })
  const { rerender } = render(<LadderPanel {...ladderProps(true, ladderConfig)} />)
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Rebuild Ladder' })) })
  fireEvent.click(screen.getByRole('button', { name: 'Place 1 Order' }))
  expect(screen.getByRole('dialog', { name: 'Place 1 ladder order?' })).toBeTruthy()

  const updatedConfig = { ...ladderConfig, ladderSpacingMode: 'linear' }
  rerender(<LadderPanel {...ladderProps(true, updatedConfig)} />)
  expect(screen.queryByRole('dialog')).toBeNull()

  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Refresh Preview' })) })
  expect(screen.getByRole('button', { name: 'Place 1 Order' }).disabled).toBe(false)
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('Roll Up confirms with the body id', () => {
  const onConfirm = vi.fn()
  render(<RollUpConfirmation rollUp={rollUp} onClose={vi.fn()} onConfirm={onConfirm} />)
  fireEvent.click(screen.getByRole('button', { name: 'Roll Up' }))
  expect(onConfirm).toHaveBeenCalledWith('b1')
})

it('drawdown-resume gates on busy, blocks Escape while pending, and renders inline errors', () => {
  const onClose = vi.fn()
  const onConfirm = vi.fn()
  const { rerender } = render(<ResumeDrawdownConfirmation open onClose={onClose} onConfirm={onConfirm} />)
  const dialog = screen.getByRole('dialog', { name: 'Resume from Drawdown Pause' })
  expect(within(dialog).getByRole('button', { name: 'Cancel' }).disabled).toBe(false)
  fireEvent.click(within(dialog).getByRole('button', { name: 'Resume Trading' }))
  expect(onConfirm).toHaveBeenCalledTimes(1)

  rerender(<ResumeDrawdownConfirmation open busy onClose={onClose} onConfirm={onConfirm} />)
  expect(within(dialog).getByRole('button', { name: 'Cancel' }).disabled).toBe(true)
  expect(within(dialog).getByRole('button', { name: 'Resuming…' }).getAttribute('aria-disabled')).toBe('true')
  const cancel = new Event('cancel', { cancelable: true })
  dialog.dispatchEvent(cancel)
  expect(cancel.defaultPrevented).toBe(true)

  rerender(<ResumeDrawdownConfirmation open busy={false} error="Fund equity is depleted ($0.00)" onClose={onClose} onConfirm={onConfirm} />)
  expect(within(dialog).getByRole('alert').textContent).toBe('Fund equity is depleted ($0.00)')
  fireEvent.click(dialog)
  expect(onClose).toHaveBeenCalledTimes(1)
})

it('Cancel Ladder uses operator wording and distinct dismiss/confirm labels (#1218)', () => {
  render(<CancelLadderConfirmation open orderCount={3} onClose={vi.fn()} onConfirm={vi.fn()} />)
  const dialog = screen.getByRole('dialog', { name: 'Cancel ladder orders?' })
  expect(dialog.textContent).toContain('3 resting ladder buy orders')
  expect(dialog.textContent).toContain('switches this fund to single orders')
  expect(dialog.textContent).toContain('saved Entry Mode is not changed')
  expect(dialog.textContent).toContain('post-only limit buys below the current bid')
  expect(dialog.textContent).toContain('volatility or timer triggers')
  expect(dialog.textContent).not.toMatch(/market|fill-or-kill/i)
  expect(dialog.textContent).not.toContain('entryMode')
  expect(within(dialog).queryByRole('button', { name: 'Cancel' })).toBeNull()
  expect(within(dialog).getByRole('button', { name: 'Keep ladder' })).toBeTruthy()
})

function TpHarness({ initial, busy = false, onSubmit = vi.fn(), onClearManual }) {
  const [tp, setTp] = useState(initial)
  return <TpEditDialog tp={tp} setTp={setTp} busy={busy} onSubmit={onSubmit} onClearManual={onClearManual} />
}
const tpState = (mode) => ({ bodyLabel: 'abcd', mode, inputValue: '2', priceValue: '102', avgPrice: 100 })

it.each([['pct', 'Take-profit % above avg cost'], ['price', 'Limit sell price (USD)']])('TP editor (%s mode) focuses its labelled input on open (#434)', (mode, label) => {
  render(<TpHarness initial={tpState(mode)} />)
  const dialog = screen.getByRole('dialog', { name: 'Set TP Target' })
  expect(document.activeElement).toBe(within(dialog).getByLabelText(label))
})

it('TP editor switches modes, submits with Enter and the confirm button, and gates on busy', () => {
  const onSubmit = vi.fn()
  const { rerender } = render(<TpHarness initial={tpState('pct')} onSubmit={onSubmit} />)
  fireEvent.keyDown(screen.getByLabelText('Take-profit % above avg cost'), { key: 'Enter' })
  expect(onSubmit).toHaveBeenLastCalledWith('pct')
  fireEvent.click(screen.getByRole('button', { name: 'Limit Price' }))
  expect(document.activeElement).toBe(screen.getByLabelText('Limit sell price (USD)'))
  fireEvent.click(screen.getByRole('button', { name: 'Set Price' }))
  expect(onSubmit).toHaveBeenLastCalledWith('price')
  rerender(<TpHarness initial={tpState('pct')} busy onSubmit={onSubmit} />)
  const dialog = screen.getByRole('dialog')
  expect(within(dialog).getByRole('button', { name: 'Cancel' }).disabled).toBe(true)
  const placing = within(dialog).getByRole('button', { name: /Placing/ })
  expect(placing.disabled).toBe(false)
  expect(placing.getAttribute('aria-disabled')).toBe('true')
})

it('TP editor Cancel closes the dialog by clearing its state', () => {
  render(<TpHarness initial={tpState('pct')} />)
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('placement-intent reconcile confirmation is labelled per action and closes on Cancel', () => {
  const intents = [{ id: 'i1', action: 'place', side: 'buy', clientOrderId: 'coid-1' }]
  render(<PlacementIntentsPanel placementIntents={intents} asset="ETH" exchange="coinbase" pairQuery="" addToast={vi.fn()} fetchStatus={vi.fn()} fetchFills={vi.fn()} />)
  fireEvent.click(screen.getByRole('button', { name: 'Adopt' }))
  expect(screen.getByRole('dialog', { name: 'Adopt the exchange order' })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(screen.queryByRole('dialog')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
  expect(screen.getByRole('dialog', { name: 'Clear unresolved order' })).toBeTruthy()
})

it('shows recovery guidance and hides reconciliation for unreadable files and in-flight dispatches', () => {
  const recoveryHint = 'Repair or move aside the placement-intents.json file for this fund.'
  const intents = [
    { id: 'unreadable-intent-file', status: 'unresolved', needsAttention: true, recoveryHint },
    { id: 'i2', status: 'dispatching', needsAttention: false, clientOrderId: 'coid-2' },
  ]
  const props = { asset: 'ETH', exchange: 'coinbase', pairQuery: '', addToast: vi.fn(), fetchStatus: vi.fn(), fetchFills: vi.fn() }
  const { rerender } = render(<PlacementIntentsPanel {...props} placementIntents={[{ ...intents[1], status: 'unresolved', needsAttention: true }]} />)
  fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
  expect(screen.getByRole('dialog')).toBeTruthy()

  rerender(<PlacementIntentsPanel {...props} placementIntents={intents} />)
  expect(screen.getByText(recoveryHint)).toBeTruthy()
  expect(screen.getByText('Sending order')).toBeTruthy()
  expect(screen.getByText('Waiting for exchange response before manual reconciliation is available.')).toBeTruthy()
  expect(screen.queryByRole('button', { name: /Adopt|Discard/ })).toBeNull()
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('TP editor shows a failure as an inline alert inside the dialog', () => {
  const { rerender } = render(<TpEditDialog tp={tpState('pct')} setTp={() => {}} busy={false} onSubmit={() => {}} />)
  expect(screen.queryByRole('alert')).toBeNull()
  rerender(<TpEditDialog tp={tpState('pct')} setTp={() => {}} busy={false} error="Exchange rejected TP" onSubmit={() => {}} />)
  expect(within(screen.getByRole('dialog', { name: 'Set TP Target' })).getByRole('alert').textContent).toBe('Exchange rejected TP')
})

// Holds the dialog busy after the first submit, as the dashboard does while the request runs.
function PendingTpHarness({ mode, onSubmit }) {
  const [busy, setBusy] = useState(false)
  return (
    <>
      <button type="button" onClick={() => setBusy(false)}>Fail request</button>
      <TpHarness initial={tpState(mode)} busy={busy} onSubmit={(value) => { onSubmit(value); setBusy(true) }} />
    </>
  )
}

it.each([['pct', 'Take-profit % above avg cost', 'Set TP%'], ['price', 'Limit sell price (USD)', 'Set Price']])('TP editor (%s mode) keeps focus while placing and sends one request (#3727)', (mode, label, submit) => {
  const onSubmit = vi.fn()
  render(<PendingTpHarness mode={mode} onSubmit={onSubmit} />)
  const input = screen.getByLabelText(label)
  fireEvent.keyDown(input, { key: 'Enter' })
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(onSubmit).toHaveBeenCalledTimes(1)
  expect(input.disabled).toBe(false)
  expect(input.readOnly).toBe(true)
  expect(document.activeElement).toBe(input)
  const placing = screen.getByRole('button', { name: 'Placing...' })
  expect(placing.disabled).toBe(false)
  fireEvent.click(placing)
  expect(onSubmit).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole('button', { name: 'Fail request' }))
  expect(input.readOnly).toBe(false)
  expect(document.activeElement).toBe(input)
  fireEvent.change(input, { target: { value: '' } })
  expect(screen.getByRole('button', { name: submit }).disabled).toBe(true)
})

it('TP editor keeps Use automatic target focusable and inert while a request runs (#3727)', () => {
  const onClearManual = vi.fn()
  render(<TpHarness initial={{ ...tpState('pct'), targetMode: 'manual' }} busy onClearManual={onClearManual} />)
  const clear = screen.getByRole('button', { name: 'Use automatic target' })
  expect(clear.disabled).toBe(false)
  expect(clear.getAttribute('aria-disabled')).toBe('true')
  fireEvent.click(clear)
  expect(onClearManual).not.toHaveBeenCalled()
})
