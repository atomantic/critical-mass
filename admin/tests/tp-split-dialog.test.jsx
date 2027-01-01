import React from 'react'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { apiGet } from '../src/utils/apiClient'
import TpSplitDialog from '../src/components/regime/TpSplitDialog'

vi.mock('../src/utils/apiClient', () => ({ apiGet: vi.fn(), apiPost: vi.fn() }))

const half = (buyCount, assetQty, costBasis, tpPrice, tpPct) => ({
  buyCount, assetQty, costBasis, avgPrice: costBasis / assetQty, tier: 'satellite', tp: { tpPrice, tpPct },
})
const preview = {
  success: true,
  body: { id: 'body-abc', assetQty: 0.04, costBasis: 4200, avgPrice: 105000 },
  units: [
    { orderId: 'b', price: 90000, assetQty: 0.01, costBasis: 900 },
    { orderId: 'd', price: 100000, assetQty: 0.01, costBasis: 1000 },
    { orderId: 'c', price: 110000, assetQty: 0.01, costBasis: 1100 },
    { orderId: 'a', price: 120000, assetQty: 0.01, costBasis: 1200 },
  ],
  suggestions: { count: 2, value: 2, price: 1 },
  cuts: [
    { cut: 1, error: null, moved: half(1, 0.01, 900, 91800, 2), kept: half(3, 0.03, 3300, 112200, 2) },
    { cut: 2, error: null, moved: half(2, 0.02, 1900, 96900, 2), kept: half(2, 0.02, 2300, 117300, 2) },
    { cut: 3, error: 'The pricier half has below the exchange minimum order size', moved: half(3, 0.03, 3000, 102000, 2), kept: half(1, 0.01, 1200, 0, 0) },
  ],
}

describe('TpSplitDialog', () => {
  beforeEach(() => {
    apiGet.mockReset()
    apiGet.mockResolvedValue({ ok: true, data: preview })
  })

  const open = (props = {}) => render(
    <TpSplitDialog split={{ bodyId: 'body-abc', bodyLabel: 'abc' }} exchange="coinbase" pairQuery="?pair=BTC-USDC" onClose={vi.fn()} onConfirm={vi.fn()} {...props} />,
  )

  it('loads the preview for the body and starts at the half-the-value line', async () => {
    const onConfirm = vi.fn()
    open({ onConfirm })
    const dialog = await screen.findByRole('dialog', { name: 'Split TP' })
    expect(apiGet.mock.calls[0][0]).toBe('/api/coinbase/regime/split-body-preview?pair=BTC-USDC&bodyId=body-abc')
    await within(dialog).findByText('New TP (cheaper buys)')
    expect(within(dialog).getByRole('button', { name: 'Half the value' }).getAttribute('aria-pressed')).toBe('true')
    expect(within(dialog).getByText(/Sell at \$96,900/)).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Split TP' }))
    expect(onConfirm).toHaveBeenCalledWith(['b', 'd'])
  })

  it('moves the line with a preset or the slider and blocks a split the engine cannot place', async () => {
    const onConfirm = vi.fn()
    open({ onConfirm })
    const dialog = await screen.findByRole('dialog', { name: 'Split TP' })
    await within(dialog).findByText('New TP (cheaper buys)')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Below avg cost' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Split TP' }))
    expect(onConfirm).toHaveBeenLastCalledWith(['b'])

    fireEvent.change(within(dialog).getByLabelText(/move to the new TP/), { target: { value: '3' } })
    expect(within(dialog).getByText(/minimum order size — move the line/)).toBeTruthy()
    expect(within(dialog).getByRole('status').textContent).toMatch(/minimum order size — move the line/)
    expect(within(dialog).getByRole('button', { name: 'Split TP' }).disabled).toBe(true)
  })

  it('keeps Split TP focusable and inert while the split runs (#3727)', async () => {
    const onConfirm = vi.fn()
    const props = { split: { bodyId: 'body-abc', bodyLabel: 'abc' }, exchange: 'coinbase', pairQuery: '?pair=BTC-USDC', onClose: vi.fn(), onConfirm }
    const view = open(props)
    await screen.findByText('New TP (cheaper buys)')
    screen.getByRole('button', { name: 'Split TP' }).focus()
    view.rerender(<TpSplitDialog {...props} busy />)
    const splitting = screen.getByRole('button', { name: 'Splitting...' })
    expect(splitting.disabled).toBe(false)
    expect(splitting.getAttribute('aria-disabled')).toBe('true')
    expect(document.activeElement).toBe(splitting)
    fireEvent.click(splitting)
    fireEvent.click(splitting)
    expect(onConfirm).not.toHaveBeenCalled()
    view.rerender(<TpSplitDialog {...props} error="Exchange rejected the split" />)
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Split TP' }))
  })

  it('shows the engine refusal when the preview fails', async () => {
    apiGet.mockResolvedValue({ ok: false, status: 409, error: 'This TP covers a single buy — nothing to split' })
    open()
    expect(await screen.findByText('This TP covers a single buy — nothing to split')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Split TP' }).disabled).toBe(true)
  })

  it('formats raw plan.error through formatOperatorErrorText with exchange context and names the Edit button', async () => {
    apiGet.mockResolvedValue({
      ok: true,
      data: {
        ...preview,
        cuts: [
          ...preview.cuts.slice(0, 2),
          { cut: 3, error: 'IPC request timeout', moved: half(3, 0.03, 3000, 102000, 2), kept: half(1, 0.01, 1200, 0, 0) },
        ],
      },
    })
    open({ exchange: 'gemini' })
    const dialog = await screen.findByRole('dialog', { name: 'Split TP' })
    await within(dialog).findByText('New TP (cheaper buys)')

    expect(within(dialog).getByText(/until you change them with the Edit button\./)).toBeTruthy()
    expect(dialog.textContent).not.toContain('✎')

    fireEvent.change(within(dialog).getByLabelText(/move to the new TP/), { target: { value: '3' } })
    const status = within(dialog).getByRole('status')
    expect(status.textContent).toContain('Gemini engine did not respond in time')
    expect(status.textContent).not.toContain('IPC request timeout')
  })
})
