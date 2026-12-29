import React from 'react'
import { expect, it, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import FundLifecycleDialogs from '../src/components/shell/FundLifecycleDialogs'
import FundSubNav from '../src/components/shell/FundSubNav'
import { BrowserRouter } from '../src/lib/router'

const fundActions = (over = {}) => ({
  pendingAction: null, openDialog: null, dialogError: '', closeFundReason: '', setCloseFundReason: vi.fn(),
  start: vi.fn(), stop: vi.fn(), requestClose: vi.fn(), reopen: vi.fn(), reactivate: vi.fn(), requestReopen: vi.fn(), requestReset: vi.fn(), confirm: vi.fn(), cancel: vi.fn(),
  ...over,
})
const props = (over = {}) => ({
  currentExchange: 'coinbase', currentPair: 'BTC-USDC', exchanges: [], navigate: vi.fn(), addToast: vi.fn(), fetchExchanges: vi.fn(),
  addFundDialogOpen: false, setAddFundDialogOpen: vi.fn(),
  fundActions: fundActions(over),
})
const cases = [
  { name: 'Close Fund', dialog: 'close', title: /Close\s*coinbase\/BTC-USDC\?/, confirm: 'Close Fund', busyLabel: 'Closing...' },
  { name: 'Reset Dry-Run', dialog: 'reset', title: 'Reset Dry-Run State', confirm: 'Reset Dry-Run', busyLabel: 'Resetting…' },
]

it('renders no dialog while every lifecycle flag is closed', () => {
  render(<FundLifecycleDialogs {...props()} />)
  expect(screen.queryByRole('dialog', { name: /Close|Reactivate|Reopen|Reset/ })).toBeNull()
})

for (const c of cases) {
  it(`${c.name}: labelled dialog; Confirm runs only confirm, Cancel only cancel (#434, #699)`, () => {
    const p = props({ openDialog: c.dialog })
    const { confirm, cancel, start, stop } = p.fundActions
    render(<FundLifecycleDialogs {...p} />)
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    const dialog = screen.getByRole('dialog', { name: c.title })
    expect(dialog.getAttribute('aria-describedby')).toBeTruthy()
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Cancel' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(confirm).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole('button', { name: c.confirm }))
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(start).not.toHaveBeenCalled()
    expect(stop).not.toHaveBeenCalled()
  })

  it(`${c.name}: is pending-aware (disabled buttons, busy label, Escape blocked)`, () => {
    render(<FundLifecycleDialogs {...props({ openDialog: c.dialog, pendingAction: c.dialog })} />)
    const dialog = screen.getByRole('dialog', { name: c.title })
    expect(within(dialog).getByRole('button', { name: 'Cancel' }).disabled).toBe(true)
    expect(within(dialog).getByRole('button', { name: c.busyLabel }).getAttribute('aria-disabled')).toBe('true')
    const cancel = new Event('cancel', { cancelable: true })
    dialog.dispatchEvent(cancel)
    expect(cancel.defaultPrevented).toBe(true)
  })
}

it('Close Fund explains buy cancellation and when the fund closes', () => {
  render(<FundLifecycleDialogs {...props({ openDialog: 'close' })} />)
  const dialog = screen.getByRole('dialog', {
    description: 'This blocks all new buys and cancels any resting buy orders. Take-profit orders stay in place. ' +
      'The fund closes automatically once every open position has sold. If it holds no positions, ' +
      'it closes as soon as any resting buys are cancelled and outstanding orders settle.',
  })
  expect(within(dialog).getByText(
    'You can reactivate the fund while it is still draining, or reopen it after it closes. ' +
    'Cancelled buy orders are not restored.',
  )).toBeTruthy()
})

it('Close Fund keeps the reason input labelled, forwards edits and disables it while closing', () => {
  const p = props({ openDialog: 'close' })
  const { rerender } = render(<FundLifecycleDialogs {...p} />)
  const input = screen.getByLabelText('Reason (optional)')
  fireEvent.change(input, { target: { value: 'tax season' } })
  expect(p.fundActions.setCloseFundReason).toHaveBeenCalledWith('tax season')
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(p.fundActions.confirm).toHaveBeenCalledTimes(1)
  rerender(<FundLifecycleDialogs {...props({ openDialog: 'close', pendingAction: 'close' })} />)
  expect(screen.getByLabelText('Reason (optional)').disabled).toBe(true)
})

it('the Reset button in FundSubNav only calls requestReset (opens the confirm), never an executor (#699)', () => {
  const actions = fundActions()
  render(
    <BrowserRouter>
      <FundSubNav tabs={[]} buildPath={(t) => t} isActiveTab={() => false} currentExchange="coinbase" currentPair="BTC-USDC" exchanges={[]} onExchangeChange={vi.fn()} onAddFund={vi.fn()}
        currentStrategy="regime" regimeRunning regimeDryRun regimeLifecycle="active" wsConnected fundActions={actions} />
    </BrowserRouter>,
  )
  fireEvent.click(screen.getByTitle('Reset dry-run state'))
  expect(actions.requestReset).toHaveBeenCalledTimes(1)
  for (const other of ['confirm', 'start', 'stop', 'requestClose', 'requestReopen', 'reactivate']) expect(actions[other]).not.toHaveBeenCalled()
})

it('shows Reactivate for a draining fund and runs it directly, with no dialog', () => {
  const actions = fundActions()
  const nav = (running) => (
    <BrowserRouter>
      <FundSubNav tabs={[]} buildPath={(t) => t} isActiveTab={() => false} currentExchange="cryptocom" currentPair="CRO_USD" exchanges={[]} onExchangeChange={vi.fn()} onAddFund={vi.fn()}
        regimeRunning={running} regimeDryRun={false} regimeLifecycle="draining" wsConnected fundActions={actions} />
    </BrowserRouter>
  )
  const { rerender } = render(nav(true))
  fireEvent.click(screen.getByRole('button', { name: 'Reactivate', exact: true }))
  expect(actions.reactivate).toHaveBeenCalledTimes(1)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(actions.stop).not.toHaveBeenCalled()
  expect(screen.queryByRole('button', { name: 'Close Fund', exact: true })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Reopen', exact: true })).toBeNull()

  rerender(nav(false))
  expect(screen.getByRole('button', { name: 'Reactivate', exact: true })).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Start', exact: true })).toBeTruthy()
})

it.each([
  ['Close Fund', { openDialog: 'close', dialogError: 'Exchange rejected close' }, 'Exchange rejected close'],
  ['Reset Dry-Run', { openDialog: 'reset', dialogError: 'Reset refused' }, 'Reset refused'],
])('%s: failure renders an inline alert inside the open dialog', (_name, over, message) => {
  render(<FundLifecycleDialogs {...props(over)} />)
  const alert = within(screen.getByRole('dialog')).getByRole('alert')
  expect(alert.textContent).toBe(message)
})

it('lifecycle dialogs render no alert without an error', () => {
  render(<FundLifecycleDialogs {...props({ openDialog: 'close' })} />)
  expect(screen.queryByRole('alert')).toBeNull()
})

it.each([
  ['reset', true, true, 'active', 'Reset'],
  ['close', true, false, 'active', 'Close Fund'],
  ['reactivate', true, false, 'draining', 'Reactivate'],
  ['stop', true, false, 'active', 'Stop'],
  ['reopen', false, false, 'closed', 'Reopen'],
  ['start', false, false, 'active', 'Start'],
])('FundSubNav keeps the %s button label with aria-busy="true" while pending', (pendingAction, running, dryRun, lifecycle, label) => {
  render(
    <BrowserRouter>
      <FundSubNav
        tabs={[]}
        buildPath={(t) => t}
        isActiveTab={() => false}
        currentExchange="coinbase"
        currentPair="BTC-USDC"
        exchanges={[]}
        onExchangeChange={vi.fn()}
        onAddFund={vi.fn()}
        regimeRunning={running}
        regimeDryRun={dryRun}
        regimeLifecycle={lifecycle}
        wsConnected
        fundActions={fundActions({ pendingAction })}
      />
    </BrowserRouter>,
  )
  const button = screen.getByRole('button', { name: label, exact: true })
  expect(button.getAttribute('aria-disabled')).toBe('true')
  expect(button.getAttribute('aria-busy')).toBe('true')
  expect(screen.queryByRole('button', { name: '...', exact: true })).toBeNull()
})
