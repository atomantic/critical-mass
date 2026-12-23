import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import InfoTooltip, { HOVER_CLOSE_DELAY_MS } from '../src/components/ui/InfoTooltip'
import { GAP } from '../src/components/tooltipPosition.mjs'

function pointerEnter(target, pointerType = 'mouse') {
  const event = new MouseEvent('pointerover', { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'pointerType', { value: pointerType })
  fireEvent(target, event)
}

function pointerLeave(target, pointerType = 'mouse') {
  const event = new MouseEvent('pointerout', { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'pointerType', { value: pointerType })
  fireEvent(target, event)
}

describe('InfoTooltip hover bridge and dismissal interactions', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('delays hover dismissal by 150-200ms and cancels closing when entering the hover bridge or popup', () => {
    expect(HOVER_CLOSE_DELAY_MS).toBeGreaterThanOrEqual(150)
    expect(HOVER_CLOSE_DELAY_MS).toBeLessThanOrEqual(200)

    render(<InfoTooltip tip="Explains ATR volatility" label="About ATR" />)
    const trigger = screen.getByRole('button', { name: 'About ATR' })
    trigger.getBoundingClientRect = () => ({ left: 200, top: 300, right: 224, bottom: 324, width: 24, height: 24 })

    pointerEnter(trigger)
    const tooltip = screen.getByRole('tooltip')
    expect(tooltip.textContent).toContain('Explains ATR volatility')

    // Bridge spans the 8px GAP below the popup when placed above the trigger.
    const bridge = document.querySelector('[data-tooltip-bridge]')
    expect(bridge).toBeTruthy()
    expect(bridge.style.height).toBe(`${GAP}px`)
    expect(bridge.style.top).toBe('100%')

    // Leaving the trigger starts the close timer without closing immediately.
    pointerLeave(trigger)
    act(() => { vi.advanceTimersByTime(HOVER_CLOSE_DELAY_MS - 30) })
    expect(screen.getByRole('tooltip')).toBeTruthy()

    // Entering the bridge cancels the pending close timer; tooltip stays open indefinitely.
    pointerEnter(bridge)
    act(() => { vi.advanceTimersByTime(HOVER_CLOSE_DELAY_MS * 3) })
    expect(screen.getByRole('tooltip')).toBeTruthy()

    // Leaving the popup closes after the delay.
    pointerLeave(tooltip)
    act(() => { vi.advanceTimersByTime(HOVER_CLOSE_DELAY_MS - 1) })
    expect(screen.getByRole('tooltip')).toBeTruthy()
    act(() => { vi.advanceTimersByTime(1) })
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('places the hover bridge above the popup when the tooltip flips below the trigger', () => {
    render(<InfoTooltip tip="Top-edge help" label="Top help" />)
    const trigger = screen.getByRole('button', { name: 'Top help' })
    trigger.getBoundingClientRect = () => ({ left: 200, top: 4, right: 224, bottom: 28, width: 24, height: 24 })

    pointerEnter(trigger)
    const bridge = document.querySelector('[data-tooltip-bridge]')
    expect(bridge).toBeTruthy()
    expect(bridge.style.height).toBe(`${GAP}px`)
    expect(bridge.style.bottom).toBe('100%')
  })

  it('closes immediately on Escape while hovering without moving keyboard focus', () => {
    render(
      <div>
        <button type="button">Other Control</button>
        <InfoTooltip tip="Hover help" label="Hover info" />
      </div>
    )
    const other = screen.getByRole('button', { name: 'Other Control' })
    other.focus()
    expect(document.activeElement).toBe(other)

    const trigger = screen.getByRole('button', { name: 'Hover info' })
    pointerEnter(trigger)
    expect(screen.getByRole('tooltip')).toBeTruthy()

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('tooltip')).toBeNull()
    expect(document.activeElement).toBe(other)
  })

  it('keeps tooltip open when focused and closes immediately on Escape while keeping trigger focus', () => {
    render(<InfoTooltip tip="Keyboard help" label="Keyboard info" />)
    const trigger = screen.getByRole('button', { name: 'Keyboard info' })
    trigger.focus()
    fireEvent.click(trigger)
    expect(screen.getByRole('tooltip')).toBeTruthy()

    // Mouse leave while focused must not close the tooltip.
    pointerLeave(trigger)
    act(() => { vi.advanceTimersByTime(HOVER_CLOSE_DELAY_MS * 2) })
    expect(screen.getByRole('tooltip')).toBeTruthy()

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('tooltip')).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  it('cleans up pending hover close timers on unmount', () => {
    const { unmount } = render(<InfoTooltip tip="Cleanup help" label="Cleanup info" />)
    const trigger = screen.getByRole('button', { name: 'Cleanup info' })
    pointerEnter(trigger)
    pointerLeave(trigger)

    expect(vi.getTimerCount()).toBe(1)
    unmount()
    expect(vi.getTimerCount()).toBe(0)
  })
})
