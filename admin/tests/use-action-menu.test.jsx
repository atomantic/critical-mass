import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup } from '@testing-library/react'
import { useActionMenu } from '../src/hooks/useActionMenu'

afterEach(() => {
  cleanup()
})

function MenuHarness({
  items = ['First', 'Second', 'Third'],
  enabled = true,
  triggerDisabled = false,
  triggerAriaDisabled,
  triggerAriaBusy,
  onSelect,
}) {
  const {
    isOpen,
    openMenu,
    close,
    toggle,
    containerRef,
    triggerRef,
    menuRef,
    handleTriggerKeyDown,
    handleMenuKeyDown,
  } = useActionMenu({ enabled })

  return (
    <div>
      <button type="button" data-testid="outside">Outside</button>
      <button type="button" onClick={() => openMenu('last')}>Open last</button>
      <button type="button" onClick={() => close()}>External close</button>
      <button type="button" onClick={() => close({ restoreFocus: true })}>Close and focus</button>
      <div ref={containerRef}>
        <button
          ref={triggerRef}
          type="button"
          disabled={triggerDisabled}
          aria-disabled={triggerAriaDisabled}
          aria-busy={triggerAriaBusy}
          aria-haspopup="menu"
          aria-expanded={isOpen}
          onClick={toggle}
          onKeyDown={handleTriggerKeyDown}
        >
          Actions
        </button>
        {isOpen && (
          <div
            ref={menuRef}
            role="menu"
            aria-label="Actions menu"
            onKeyDown={handleMenuKeyDown}
          >
            {items.map((label) => (
              <button
                key={label}
                type="button"
                role="menuitem"
                onClick={() => {
                  close({ restoreFocus: true })
                  onSelect?.(label)
                }}
              >
                {label}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

describe('useActionMenu', () => {
  it('opens on click and focuses the first menuitem, and toggles closed on second click', () => {
    render(<MenuHarness />)

    const trigger = screen.getByRole('button', { name: 'Actions' })
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByRole('menu')).toBeNull()

    fireEvent.click(trigger)
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByRole('menu')).toBeTruthy()
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'First' }))

    fireEvent.click(trigger)
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('opens on trigger ArrowDown focusing first item and ArrowUp focusing last item', () => {
    render(<MenuHarness />)

    const trigger = screen.getByRole('button', { name: 'Actions' })
    trigger.focus()

    fireEvent.keyDown(trigger, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'First' }))

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(trigger)

    fireEvent.keyDown(trigger, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Third' }))
  })

  it('supports roving ArrowDown, ArrowUp, Home, and End navigation with wrap-around', () => {
    render(<MenuHarness />)

    fireEvent.click(screen.getByRole('button', { name: 'Actions' }))
    const menu = screen.getByRole('menu')
    const first = screen.getByRole('menuitem', { name: 'First' })
    const second = screen.getByRole('menuitem', { name: 'Second' })
    const third = screen.getByRole('menuitem', { name: 'Third' })

    expect(document.activeElement).toBe(first)

    fireEvent.keyDown(menu, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(second)

    fireEvent.keyDown(menu, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(third)

    // Wraps from last to first
    fireEvent.keyDown(menu, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(first)

    // Wraps from first to last
    fireEvent.keyDown(menu, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(third)

    fireEvent.keyDown(menu, { key: 'Home' })
    expect(document.activeElement).toBe(first)

    fireEvent.keyDown(menu, { key: 'End' })
    expect(document.activeElement).toBe(third)

    // When focus is outside items, ArrowUp moves to last and ArrowDown moves to first
    screen.getByTestId('outside').focus()
    fireEvent.keyDown(menu, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(third)

    screen.getByTestId('outside').focus()
    fireEvent.keyDown(menu, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(first)
  })

  it('dismisses on Tab without preventing default', () => {
    render(<MenuHarness />)

    fireEvent.click(screen.getByRole('button', { name: 'Actions' }))
    const menu = screen.getByRole('menu')

    const tabEvent = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    fireEvent(menu, tabEvent)
    expect(tabEvent.defaultPrevented).toBe(false)
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('dismisses on capture-phase Escape with preventDefault, stopPropagation, and focus return', () => {
    const bubbleEscapeSpy = vi.fn()
    document.addEventListener('keydown', bubbleEscapeSpy)

    try {
      render(<MenuHarness />)
      const trigger = screen.getByRole('button', { name: 'Actions' })
      fireEvent.click(trigger)
      const menu = screen.getByRole('menu')
      expect(menu).toBeTruthy()

      const escapeEvent = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      fireEvent(menu, escapeEvent)

      expect(escapeEvent.defaultPrevented).toBe(true)
      expect(bubbleEscapeSpy).not.toHaveBeenCalled()
      expect(screen.queryByRole('menu')).toBeNull()
      expect(document.activeElement).toBe(trigger)
    } finally {
      document.removeEventListener('keydown', bubbleEscapeSpy)
    }
  })

  it('dismisses on outside pointerdown but stays open on inside pointerdown', () => {
    render(<MenuHarness />)

    const trigger = screen.getByRole('button', { name: 'Actions' })
    fireEvent.click(trigger)
    expect(screen.getByRole('menu')).toBeTruthy()

    // Pointerdown inside the container keeps the menu open
    fireEvent.pointerDown(screen.getByRole('menuitem', { name: 'First' }))
    expect(screen.getByRole('menu')).toBeTruthy()

    // Pointerdown outside the container closes the menu
    fireEvent.pointerDown(screen.getByTestId('outside'))
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('guards cleanly against empty menus with zero menuitems', () => {
    render(<MenuHarness items={[]} />)

    const trigger = screen.getByRole('button', { name: 'Actions' })
    trigger.focus()
    fireEvent.click(trigger)
    const menu = screen.getByRole('menu')

    expect(() => {
      fireEvent.keyDown(menu, { key: 'ArrowDown' })
      fireEvent.keyDown(menu, { key: 'ArrowUp' })
      fireEvent.keyDown(menu, { key: 'Home' })
      fireEvent.keyDown(menu, { key: 'End' })
    }).not.toThrow()

    // Escape still closes an empty menu and returns focus to trigger
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  it('respects the enabled option: blocks opening, closes when disabled, and stays closed when re-enabled', () => {
    const { rerender } = render(<MenuHarness enabled={false} />)
    const trigger = screen.getByRole('button', { name: 'Actions' })

    fireEvent.click(trigger)
    expect(screen.queryByRole('menu')).toBeNull()

    fireEvent.keyDown(trigger, { key: 'ArrowDown' })
    expect(screen.queryByRole('menu')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Open last' }))
    expect(screen.queryByRole('menu')).toBeNull()

    rerender(<MenuHarness enabled={true} />)
    fireEvent.click(trigger)
    expect(screen.getByRole('menu')).toBeTruthy()

    rerender(<MenuHarness enabled={false} />)
    expect(screen.queryByRole('menu')).toBeNull()

    // Re-enabling must not unexpectedly reopen the previously closed menu
    rerender(<MenuHarness enabled={true} />)
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('supports external close with and without focus restoration', () => {
    render(<MenuHarness />)
    const trigger = screen.getByRole('button', { name: 'Actions' })
    const externalClose = screen.getByRole('button', { name: 'External close' })
    const closeAndFocus = screen.getByRole('button', { name: 'Close and focus' })

    fireEvent.click(trigger)
    externalClose.focus()
    fireEvent.click(externalClose)
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(externalClose)

    fireEvent.click(trigger)
    fireEvent.click(closeAndFocus)
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  it('keeps trigger ArrowDown/ArrowUp inert when trigger is disabled, aria-disabled, or aria-busy without closing an open menu', () => {
    const { rerender } = render(<MenuHarness triggerAriaDisabled="true" />)
    const trigger = screen.getByRole('button', { name: 'Actions' })
    trigger.focus()

    fireEvent.keyDown(trigger, { key: 'ArrowDown' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(trigger)

    fireEvent.keyDown(trigger, { key: 'ArrowUp' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(trigger)

    rerender(<MenuHarness triggerAriaBusy="true" />)
    fireEvent.keyDown(trigger, { key: 'ArrowDown' })
    expect(screen.queryByRole('menu')).toBeNull()

    rerender(<MenuHarness triggerDisabled={true} />)
    fireEvent.keyDown(trigger, { key: 'ArrowUp' })
    expect(screen.queryByRole('menu')).toBeNull()

    // Enabling the trigger allows opening, and subsequently setting aria-disabled="true"
    // while enabled remains true does not close the already-open menu.
    rerender(<MenuHarness triggerAriaDisabled={false} />)
    fireEvent.keyDown(trigger, { key: 'ArrowDown' })
    expect(screen.getByRole('menu')).toBeTruthy()

    rerender(<MenuHarness triggerAriaDisabled="true" />)
    expect(screen.getByRole('menu')).toBeTruthy()
  })
})
