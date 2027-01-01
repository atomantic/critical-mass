import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import AppQuoteForm, { ScreenshotQuote } from '../src/components/updown/AppQuoteForm.jsx'

const api = vi.hoisted(() => ({ post: vi.fn(), del: vi.fn() }))
vi.mock('../src/utils/apiClient', () => ({ apiPost: api.post, apiDelete: api.del, describeMutationFailure: (res, fallback) => res.data?.error || fallback }))

const NOW = Date.parse('2026-11-23T22:59:30Z')
const extracted = { screenType: 'select', direction: 'Up', range: 2000, currentPrice: 61118.69, upPrice: 61172, downPrice: 61074, target: 62200, stop: 60200, maxLoss: '-$486.00', expiryMs: NOW + 4 * 86_400_000 }
const ok = (quote = { halfSpread: 49 }) => ({ ok: true, data: { success: true, quote } })
const bad = (error) => ({ ok: false, data: { success: false, error } })
const bodies = () => api.post.mock.calls.map(([, body]) => body)
const record = () => screen.getByRole('button', { name: /record quote/i })

beforeEach(() => { vi.spyOn(Date, 'now').mockReturnValue(NOW); api.post.mockResolvedValue(ok()) })
afterEach(() => { vi.restoreAllMocks(); api.post.mockReset() })

describe('quote from a screenshot', () => {
  it('shows the spread and hands the parent the body to record, without recording it', async () => {
    const onDraft = vi.fn()
    render(<ScreenshotQuote extracted={extracted} onDraft={onDraft} />)
    expect(await screen.findByText(/spread \$49 a side/i)).toBeTruthy()
    expect(bodies()).toEqual([{ preview: true, source: 'screenshot', direction: 'Up', range: 2000, shown: 61118.69, up: 61172, down: 61074, floor: 60200, ceiling: 62200, maxLoss: '-$486.00', expiry: extracted.expiryMs }])
    expect(onDraft).toHaveBeenLastCalledWith(expect.objectContaining({ source: 'screenshot', up: 61172, floor: 60200 }))
    expect(onDraft.mock.calls.at(-1)[0].preview).toBeUndefined()
    expect(screen.queryByRole('button', { name: /record quote/i })).toBeNull()
  })

  it('shows why a quote cannot be recorded and gives the parent no body to record', async () => {
    api.post.mockResolvedValue(bad('Max Loss should be about 486'))
    const onDraft = vi.fn()
    render(<ScreenshotQuote extracted={extracted} onDraft={onDraft} />)
    expect((await screen.findByRole('alert')).textContent).toContain('Max Loss should be about 486')
    expect(onDraft).toHaveBeenLastCalledWith(null)
    expect(screen.queryByRole('button', { name: /record quote/i })).toBeNull()
  })

  it('checks again with the time an older screenshot was taken, shifting its countdown', async () => {
    api.post.mockResolvedValueOnce(bad('far from Coinbase'))
    render(<ScreenshotQuote extracted={extracted} />)
    await screen.findByRole('alert')
    const captured = NOW - 2 * 3_600_000
    const local = new Date(captured - new Date(captured).getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
    fireEvent.change(screen.getByLabelText(/captured/i), { target: { value: local } })
    await waitFor(() => expect(bodies()).toHaveLength(2))
    const at = new Date(local).getTime()
    expect(bodies()[1]).toMatchObject({ preview: true, capturedAt: at, expiry: extracted.expiryMs - (NOW - at) })
    expect(await screen.findByText(/spread \$49 a side/i)).toBeTruthy()
  })

  it('takes a screenshot capture time to the second', async () => {
    render(<ScreenshotQuote extracted={extracted} />)
    await screen.findByText(/spread \$49 a side/i)
    const input = screen.getByLabelText(/captured/i)
    expect(input.getAttribute('step')).toBe('1')
    fireEvent.change(input, { target: { value: '2026-11-23T10:00:05' } })
    await waitFor(() => expect(bodies()).toHaveLength(2))
    expect(bodies()[1].capturedAt).toBe(new Date(2026, 10, 23, 10, 0, 5).getTime())
  })

  it('ignores a check that answers after a newer one', async () => {
    const { promise: firstPromise, resolve: first } = Promise.withResolvers()
    api.post.mockReturnValueOnce(firstPromise)
    render(<ScreenshotQuote extracted={extracted} />)
    fireEvent.change(screen.getByLabelText(/captured/i), { target: { value: '2026-11-23T10:00' } })
    await screen.findByText(/spread \$49 a side/i)
    await act(async () => { first(bad('stale answer')) })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('hands the parent a fresh body when the capture time changes', async () => {
    const onDraft = vi.fn()
    render(<ScreenshotQuote extracted={extracted} onDraft={onDraft} />)
    await screen.findByText(/spread \$49 a side/i)
    const captured = new Date(2026, 10, 23, 10, 0, 5).getTime()
    fireEvent.change(screen.getByLabelText(/captured/i), { target: { value: '2026-11-23T10:00:05' } })
    await waitFor(() => expect(onDraft).toHaveBeenLastCalledWith(expect.objectContaining({ capturedAt: captured })))
  })
})

describe('manual quote', () => {
  const type = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } })
  const fill = () => { type(/bitcoin price/i, '61118.69'); type(/^up/i, '61172'); type(/^down/i, '61074'); type(/stop/i, '60200') }

  it('posts numbers and the default range, and reports what was recorded', async () => {
    const onRecorded = vi.fn()
    render(<AppQuoteForm onRecorded={onRecorded} />)
    fill()
    fireEvent.click(record())
    expect(await screen.findByText(/spread \$49 a side recorded/i)).toBeTruthy()
    expect(api.post).toHaveBeenCalledWith('/api/updown/app-quotes', { source: 'manual', range: 2000, shown: 61118.69, up: 61172, down: 61074, floor: 60200 })
    expect(onRecorded).toHaveBeenCalled()
  })

  it('posts a captured time and an expiry when given', async () => {
    render(<AppQuoteForm onRecorded={() => {}} />)
    fill()
    type(/captured/i, '2026-11-23T14:58')
    type(/expiry/i, '2026-11-28')
    fireEvent.click(record())
    await waitFor(() => expect(bodies()).toHaveLength(1))
    expect(bodies()[0].capturedAt).toBe(new Date('2026-11-23T14:58').getTime())
    expect(bodies()[0].expiry).toBe(Date.parse('2026-11-28T09:00:00Z'))
  })

  it('takes the captured time to the second, and says what to enter', async () => {
    render(<AppQuoteForm onRecorded={() => {}} />)
    expect(screen.getByText("Enter the captured time to the second (from the screenshot), and import the app's order history after trading — they show which price the app uses.")).toBeTruthy()
    expect(screen.getByLabelText(/captured/i).getAttribute('step')).toBe('1')
    fill()
    type(/captured/i, '2026-11-23T14:58:07')
    fireEvent.click(record())
    await waitFor(() => expect(bodies()).toHaveLength(1))
    expect(bodies()[0].capturedAt).toBe(new Date(2026, 10, 23, 14, 58, 7).getTime())
  })

  it('locks the draft until the save finishes and shows Recording...', async () => {
    const { promise: pending, resolve: finish } = Promise.withResolvers()
    api.post.mockReturnValue(pending)
    render(<AppQuoteForm onRecorded={() => {}} />)
    fill()
    fireEvent.click(record())
    const fields = [/range/i, /bitcoin price/i, /^up/i, /^down/i, /stop/i, /expiry/i, /captured/i]
      .map(label => screen.getByLabelText(label))
    expect(fields.every(field => field.disabled)).toBe(true)
    expect(screen.getByRole('button', { name: 'Recording...' })).toBeTruthy()
    await act(async () => { finish(bad('gateway down')) })
    expect(fields.every(field => !field.disabled)).toBe(true)
    expect(record()).toBeTruthy()
    expect(screen.getByLabelText(/^up/i).value).toBe('61172')
  })

  it('blocks submission and shows inline errors for blank or non-positive numeric fields', () => {
    render(<AppQuoteForm onRecorded={() => {}} />)
    fireEvent.click(record())
    expect(api.post).not.toHaveBeenCalled()
    for (const label of [/bitcoin price/i, /^up/i, /^down/i, /stop/i]) {
      const input = screen.getByLabelText(label)
      expect(input.getAttribute('aria-invalid')).toBe('true')
    }
    expect(screen.getAllByText(/enter a price greater than 0/i)).toHaveLength(4)

    type(/bitcoin price/i, '0')
    type(/^up/i, '-10')
    type(/^down/i, '61074')
    type(/stop/i, '60200')
    fireEvent.click(record())
    expect(api.post).not.toHaveBeenCalled()
    expect(screen.getByLabelText(/bitcoin price/i).getAttribute('aria-invalid')).toBe('true')
    expect(screen.getByLabelText(/^up/i).getAttribute('aria-invalid')).toBe('true')
    expect(screen.getByLabelText(/^down/i).getAttribute('aria-invalid')).toBeNull()
    expect(screen.getByLabelText(/stop/i).getAttribute('aria-invalid')).toBeNull()
  })

  it('shows a rejection and keeps what was typed', async () => {
    api.post.mockResolvedValue(bad('the shown price must be between Down and Up'))
    render(<AppQuoteForm onRecorded={() => {}} />)
    fill()
    fireEvent.click(record())
    expect((await screen.findByRole('alert')).textContent).toContain('between Down and Up')
    expect(screen.getByLabelText(/^up/i).value).toBe('61172')
  })
})

describe('removing the last quote', () => {
  const last = { recordedAt: 123, range: 2000, up: 61172, down: 61074, floor: 60300 }
  it('opens a confirmation dialog naming the quote, shows Removing..., and removes on confirm', async () => {
    const { promise: pending, resolve: finish } = Promise.withResolvers()
    api.del.mockReturnValue(pending)
    const onRecorded = vi.fn()
    render(<AppQuoteForm last={last} onRecorded={onRecorded} />)
    expect(screen.getByText(/last: up 61,172, down 61,074, floor 60,300/i)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /remove last quote/i }))
    expect(api.del).not.toHaveBeenCalled()
    const dialog = screen.getByRole('dialog')
    expect(dialog.textContent).toContain('Up 61,172, Down 61,074, floor 60,300')
    expect(within(dialog).getByRole('button', { name: 'Cancel' }).hasAttribute('data-dialog-initial-focus')).toBe(true)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove quote' }))
    expect(within(dialog).getByRole('button', { name: 'Removing...' })).toBeTruthy()
    await act(async () => { finish({ ok: true, data: { success: true } }) })
    await waitFor(() => expect(onRecorded).toHaveBeenCalled())
    expect(api.del).toHaveBeenCalledWith('/api/updown/app-quotes/123')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByRole('status').textContent).toBe('Last quote removed')
  })
  it('announces no removal when it fails', async () => {
    api.del.mockResolvedValue(bad('a newer quote was recorded'))
    render(<AppQuoteForm last={last} onRecorded={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: /remove last quote/i }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove quote' }))
    await within(screen.getByRole('dialog')).findByRole('alert')
    expect(screen.getByRole('status').textContent).toBe('')
  })
  it('shows why it could not be removed and formats raw transport errors', async () => {
    api.del.mockRejectedValue(new Error('IPC not connected (coinbase)'))
    render(<AppQuoteForm last={last} onRecorded={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: /remove last quote/i }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove quote' }))
    const alert = await within(screen.getByRole('dialog')).findByRole('alert')
    expect(alert.textContent).toContain('Coinbase engine is offline')
    expect(alert.textContent).not.toContain('IPC not connected')
  })
  it('does not retarget or delete a newer quote if last changes while confirmation is open', () => {
    const newer = { recordedAt: 456, range: 2000, up: 62172, down: 62074, floor: 61300 }
    const { rerender } = render(<AppQuoteForm last={last} onRecorded={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: /remove last quote/i }))
    const dialog = screen.getByRole('dialog')
    expect(dialog.textContent).toContain('Up 61,172, Down 61,074, floor 60,300')

    rerender(<AppQuoteForm last={newer} onRecorded={() => {}} />)
    expect(dialog.textContent).toContain('Up 61,172, Down 61,074, floor 60,300')
    expect(dialog.textContent).not.toContain('Up 62,172')
    expect(within(dialog).getByRole('alert').textContent).toMatch(/last recorded quote changed/i)
    const confirmBtn = within(dialog).getByRole('button', { name: 'Remove quote' })
    expect(confirmBtn.disabled).toBe(true)
    fireEvent.click(confirmBtn)
    expect(api.del).not.toHaveBeenCalled()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })
  it('invalidates confirmation cleanly if last disappears while dialog is open', () => {
    const { rerender } = render(<AppQuoteForm last={last} onRecorded={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: /remove last quote/i }))
    rerender(<AppQuoteForm last={null} onRecorded={() => {}} />)
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByRole('alert').textContent).toMatch(/last recorded quote changed/i)
    expect(within(dialog).getByRole('button', { name: 'Remove quote' }).disabled).toBe(true)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })
  it('offers nothing to remove without one', () => {
    render(<AppQuoteForm last={null} onRecorded={() => {}} />)
    expect(screen.queryByRole('button', { name: /remove last quote/i })).toBeNull()
  })
})
