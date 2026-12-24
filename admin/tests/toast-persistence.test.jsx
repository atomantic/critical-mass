import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { ToastProvider } from '../src/components/ui/Toast'
import { useToast } from '../src/components/useToast'

beforeEach(() => vi.useFakeTimers())
afterEach(() => { vi.useRealTimers() })

function Trigger({ toast }) {
  const { addToast } = useToast()
  return <button type="button" onClick={() => addToast(toast)}>fire</button>
}

function MultiTrigger() {
  const { addToast } = useToast()
  return (
    <div>
      <button type="button" onClick={() => addToast({ type: 'info', title: 'Sync', message: 'Connected' })}>info</button>
      <button type="button" onClick={() => addToast({ type: 'success', message: 'Saved settings' })}>success</button>
      <button type="button" onClick={() => addToast({ type: 'trade', title: 'Buy Filled', message: '0.01 BTC' })}>trade</button>
      <button type="button" onClick={() => addToast({ type: 'warning', message: 'Rate limited' })}>warning</button>
      <button type="button" onClick={() => addToast({ type: 'error', message: 'Order rejected' })}>error</button>
      <button type="button" onClick={() => addToast({ type: 'info', message: 'Restart required', sticky: true })}>sticky</button>
    </div>
  )
}

function show(toast) {
  render(<ToastProvider><Trigger toast={toast} /></ToastProvider>)
  fireEvent.click(screen.getByText('fire'))
}

describe('Toast persistence and timing controls (WCAG 2.2 SC 2.2.1)', () => {
  it('keeps non-error and error toasts visible indefinitely by default until dismissed', () => {
    show({ type: 'info', message: 'hello' })
    act(() => { vi.advanceTimersByTime(60000) })
    const stack = screen.getByTestId('toast-stack')
    expect(within(stack).getByText('hello')).toBeTruthy()
    fireEvent.click(screen.getByLabelText('Dismiss notification'))
    expect(within(stack).queryByText('hello')).toBeNull()
    expect(screen.getByTestId('toast-live-polite').textContent).toBe('')
  })

  it('provides an opt-in auto-dismiss toggle that closes non-error toasts after 5s and pauses on hover/focus', () => {
    render(<ToastProvider><MultiTrigger /></ToastProvider>)
    fireEvent.click(screen.getByRole('button', { name: 'info' }))
    fireEvent.click(screen.getByRole('button', { name: 'error' }))
    fireEvent.click(screen.getByRole('button', { name: 'sticky' }))

    const toggle = screen.getByRole('button', { name: /Auto-dismiss off/i })
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(toggle)
    expect(screen.getByRole('button', { name: /Auto-dismiss on/i }).getAttribute('aria-pressed')).toBe('true')

    const stack = screen.getByTestId('toast-stack')
    const infoCard = within(stack).getByText('Connected').closest('[data-toast-card]')
    fireEvent.mouseEnter(infoCard)
    act(() => { vi.advanceTimersByTime(10000) })
    expect(within(stack).getByText('Connected')).toBeTruthy()

    fireEvent.mouseLeave(infoCard)
    act(() => { vi.advanceTimersByTime(5000) })
    expect(within(stack).queryByText('Connected')).toBeNull()
    // Error and sticky toasts stay persistent even when auto-dismiss is opted in.
    expect(within(stack).getByText('Order rejected')).toBeTruthy()
    expect(within(stack).getByText('Restart required')).toBeTruthy()
  })

  it('clears the entire toast stack via the compact Dismiss all button', () => {
    render(<ToastProvider><MultiTrigger /></ToastProvider>)
    expect(screen.queryByRole('button', { name: 'Dismiss all' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'info' }))
    fireEvent.click(screen.getByRole('button', { name: 'warning' }))
    const stack = screen.getByTestId('toast-stack')
    expect(within(stack).getByText('Connected')).toBeTruthy()
    expect(within(stack).getByText('Rate limited')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss all' }))
    expect(within(stack).queryByText('Connected')).toBeNull()
    expect(within(stack).queryByText('Rate limited')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Dismiss all' })).toBeNull()
    expect(screen.getByTestId('toast-live-polite').textContent).toBe('')
    expect(screen.getByTestId('toast-live-assertive').textContent).toBe('')
  })
})

describe('Toast live regions and decorative icons (WCAG 2.2 SC 4.1.3)', () => {
  it('pre-mounts polite and assertive live regions and removes role="alert" from visual toast cards', () => {
    render(<ToastProvider><MultiTrigger /></ToastProvider>)
    const polite = screen.getByTestId('toast-live-polite')
    const assertive = screen.getByTestId('toast-live-assertive')
    expect(polite.getAttribute('role')).toBe('status')
    expect(polite.getAttribute('aria-live')).toBe('polite')
    expect(assertive.getAttribute('role')).toBe('alert')
    expect(assertive.getAttribute('aria-live')).toBe('assertive')

    fireEvent.click(screen.getByRole('button', { name: 'info' }))
    expect(polite.textContent).toContain('Sync: Connected')
    expect(assertive.textContent).toBe('')

    fireEvent.click(screen.getByRole('button', { name: 'success' }))
    expect(polite.textContent).toContain('Saved settings')
    expect(assertive.textContent).toBe('')

    fireEvent.click(screen.getByRole('button', { name: 'trade' }))
    expect(polite.textContent).toContain('Buy Filled: 0.01 BTC')
    expect(assertive.textContent).toBe('')

    fireEvent.click(screen.getByRole('button', { name: 'warning' }))
    expect(assertive.textContent).toContain('Rate limited')

    fireEvent.click(screen.getByRole('button', { name: 'error' }))
    expect(assertive.textContent).toContain('Order rejected')

    const cards = screen.getByTestId('toast-stack').querySelectorAll('[data-toast-card]')
    expect(cards.length).toBe(5)
    for (const card of cards) {
      expect(card.hasAttribute('role')).toBe(false)
      for (const svg of card.querySelectorAll('svg')) {
        expect(svg.getAttribute('aria-hidden')).toBe('true')
      }
    }
  })
})
