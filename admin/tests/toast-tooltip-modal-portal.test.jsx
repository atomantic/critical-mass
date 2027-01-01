import React, { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import ModalDialog from '../src/components/ui/ModalDialog'
import { ToastProvider } from '../src/components/ui/Toast'
import { useNotify } from '../src/components/useToast'
import InfoTooltip from '../src/components/ui/InfoTooltip'

describe('ToastProvider and InfoTooltip portaling into active ModalDialog', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('portals toast-stack into an open ModalDialog (including fullscreen and drawer) and returns it to normal flow on close', () => {
    function Harness() {
      const [mode, setMode] = useState(null)
      const notify = useNotify()
      return (
        <div>
          <button type="button" onClick={() => notify('error', 'Restore blocked', { title: 'Restore failed' })}>
            Emit Error
          </button>
          <button type="button" onClick={() => setMode('modal')}>Open Modal</button>
          <button type="button" onClick={() => setMode('fullscreen')}>Open Fullscreen</button>
          <button type="button" onClick={() => setMode('drawer')}>Open Drawer</button>
          {mode && (
            <ModalDialog
              fullscreen={mode === 'fullscreen'}
              drawer={mode === 'drawer'}
              ariaLabel={`Active ${mode}`}
              onClose={() => setMode(null)}
            >
              <button type="button" data-dialog-initial-focus onClick={() => setMode(null)}>
                Close {mode}
              </button>
            </ModalDialog>
          )}
        </div>
      )
    }

    const { container } = render(
      <ToastProvider>
        <Harness />
      </ToastProvider>,
    )

    const toastStack = screen.getByTestId('toast-stack')
    expect(toastStack.closest('dialog')).toBeNull()
    expect(container.contains(toastStack)).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'Emit Error' }))
    expect(within(toastStack).getByText('Restore blocked')).toBeTruthy()

    for (const [buttonName, label] of [
      ['Open Modal', 'Active modal'],
      ['Open Fullscreen', 'Active fullscreen'],
      ['Open Drawer', 'Active drawer'],
    ]) {
      fireEvent.click(screen.getByRole('button', { name: buttonName }))
      const dialog = screen.getByRole('dialog', { name: label })
      expect(dialog.contains(screen.getByTestId('toast-stack'))).toBe(true)
      expect(within(dialog).getByText('Restore blocked')).toBeTruthy()

      fireEvent.click(within(dialog).getByRole('button', { name: /Close / }))
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(screen.getByTestId('toast-stack').closest('dialog')).toBeNull()
      expect(container.contains(screen.getByTestId('toast-stack'))).toBe(true)
      expect(screen.getByText('Restore blocked')).toBeTruthy()
    }
  })

  it('preserves toast hover-pause, dismiss interaction, and focus without triggering backdrop close', () => {
    const onClose = vi.fn()
    function Harness() {
      const [open, setOpen] = useState(true)
      const notify = useNotify()
      return (
        <div>
          {open && (
            <ModalDialog
              labelledBy="restore-title"
              onClose={() => {
                onClose()
                setOpen(false)
              }}
            >
              <h2 id="restore-title">Restore Fund State</h2>
              <input aria-label="Confirmation note" data-dialog-initial-focus />
              <button type="button" onClick={() => notify('error', 'Coinbase engine did not confirm shutdown')}>
                Trigger Restore Conflict
              </button>
              <button type="button" onClick={() => notify('info', 'Live trade executed')}>
                Trigger Live Trade
              </button>
            </ModalDialog>
          )}
        </div>
      )
    }

    render(
      <ToastProvider>
        <Harness />
      </ToastProvider>,
    )

    const dialog = screen.getByRole('dialog', { name: 'Restore Fund State' })
    const input = within(dialog).getByLabelText('Confirmation note')
    expect(document.activeElement).toBe(input)

    // Emitting toasts while input is focused must not steal focus.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Trigger Restore Conflict' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Trigger Live Trade' }))
    input.focus()
    expect(document.activeElement).toBe(input)

    // Both toasts are portaled into the dialog.
    expect(dialog.contains(screen.getByTestId('toast-stack'))).toBe(true)
    const infoAlert = within(dialog).getByText('Live trade executed').closest('[role="alert"]')
    const errorAlert = within(dialog).getByText('Coinbase engine did not confirm shutdown').closest('[role="alert"]')

    // Hovering pauses auto-dismiss inside the modal.
    fireEvent.mouseEnter(infoAlert)
    act(() => { vi.advanceTimersByTime(10000) })
    expect(within(dialog).getByText('Live trade executed')).toBeTruthy()
    fireEvent.mouseLeave(infoAlert)

    // Clicking the error toast body or dismiss button must NOT close the dialog.
    fireEvent.click(errorAlert)
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog', { name: 'Restore Fund State' })).toBe(dialog)

    fireEvent.click(within(errorAlert).getByRole('button', { name: 'Dismiss notification' }))
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog', { name: 'Restore Fund State' })).toBe(dialog)
    expect(screen.queryByText('Coinbase engine did not confirm shutdown')).toBeNull()

    // Keyboard dismissal returns focus inside the modal.
    const infoDismiss = within(infoAlert).getByRole('button', { name: 'Dismiss notification' })
    fireEvent.focus(infoDismiss, { relatedTarget: input })
    fireEvent.click(infoDismiss, { detail: 0 })
    expect(screen.queryByText('Live trade executed')).toBeNull()
    expect(document.activeElement).toBe(input)
    expect(onClose).not.toHaveBeenCalled()

    // Real backdrop click on the dialog itself still closes the dialog.
    fireEvent.click(dialog)
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('promotes active toasts into nested discard dialogs and restores them to parent/body without losing timers', () => {
    function DirtyHarness() {
      const [open, setOpen] = useState(true)
      const notify = useNotify()
      return (
        <div>
          {open && (
            <ModalDialog labelledBy="edit-title" dirty onClose={() => setOpen(false)}>
              <h2 id="edit-title">Edit Config</h2>
              <button type="button" onClick={() => notify('info', 'Timed alert')}>
                Notify
              </button>
            </ModalDialog>
          )}
        </div>
      )
    }

    render(
      <ToastProvider>
        <DirtyHarness />
      </ToastProvider>,
    )

    const parentDialog = screen.getByRole('dialog', { name: 'Edit Config' })
    fireEvent.click(within(parentDialog).getByRole('button', { name: 'Notify' }))
    expect(parentDialog.contains(screen.getByTestId('toast-stack'))).toBe(true)

    // Advance 3s of the 5s timer.
    act(() => { vi.advanceTimersByTime(3000) })
    expect(screen.getByText('Timed alert')).toBeTruthy()

    // Trigger nested discard confirmation dialog via backdrop click.
    fireEvent.click(parentDialog)
    const discardDialog = screen.getByRole('dialog', { name: 'Discard Unsaved Changes?' })
    expect(discardDialog.contains(screen.getByTestId('toast-stack'))).toBe(true)
    expect(within(discardDialog).getByText('Timed alert')).toBeTruthy()

    // Advance 1s (total 4s) — still present, timer was not reset.
    act(() => { vi.advanceTimersByTime(1000) })
    expect(within(discardDialog).getByText('Timed alert')).toBeTruthy()

    // Keep Editing closes nested dialog and moves toasts back to parent dialog.
    fireEvent.click(within(discardDialog).getByRole('button', { name: 'Keep Editing' }))
    expect(screen.queryByRole('dialog', { name: 'Discard Unsaved Changes?' })).toBeNull()
    expect(parentDialog.contains(screen.getByTestId('toast-stack'))).toBe(true)
    expect(within(parentDialog).getByText('Timed alert')).toBeTruthy()

    // Remaining 1s completes the original 5s auto-dismiss timer.
    act(() => { vi.advanceTimersByTime(1000) })
    expect(screen.queryByText('Timed alert')).toBeNull()
  })

  it('portals InfoTooltip into its enclosing ModalDialog, prevents Escape from closing the dialog, and falls back to document.body outside modals', () => {
    const onClose = vi.fn()
    render(
      <div>
        <InfoTooltip tip="Outside modal help" label="Outside help" />
        <ModalDialog labelledBy="modal-tip-title" onClose={onClose}>
          <h2 id="modal-tip-title">Modal With Tooltip</h2>
          <InfoTooltip tip="Inside modal help" label="Inside help" />
        </ModalDialog>
      </div>,
    )

    const dialog = screen.getByRole('dialog', { name: 'Modal With Tooltip' })
    const insideTrigger = within(dialog).getByRole('button', { name: 'Inside help' })
    fireEvent.click(insideTrigger)

    const insideTooltip = screen.getByRole('tooltip')
    expect(insideTooltip.textContent).toContain('Inside modal help')
    expect(dialog.contains(insideTooltip)).toBe(true)

    // Clicking inside the tooltip does not close the dialog.
    fireEvent.click(insideTooltip)
    expect(onClose).not.toHaveBeenCalled()

    // Pressing Escape dismisses the tooltip and prevents default so the dialog stays open.
    const escapeEvent = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    act(() => { insideTrigger.dispatchEvent(escapeEvent) })
    expect(escapeEvent.defaultPrevented).toBe(true)
    expect(screen.queryByRole('tooltip')).toBeNull()
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog', { name: 'Modal With Tooltip' })).toBe(dialog)

    // Outside modal, InfoTooltip still portals to document.body.
    const outsideTrigger = screen.getByRole('button', { name: 'Outside help' })
    fireEvent.click(outsideTrigger)
    const outsideTooltip = screen.getByRole('tooltip')
    expect(outsideTooltip.textContent).toContain('Outside modal help')
    expect(dialog.contains(outsideTooltip)).toBe(false)
    expect(document.body.contains(outsideTooltip)).toBe(true)
  })

  it('does not swallow Escape or steal focus when an outside tooltip is hidden behind a keyboard-opened modal', () => {
    function Harness() {
      const [open, setOpen] = useState(false)
      return (
        <div>
          <InfoTooltip tip="Background help" label="Background help" />
          <button type="button" onClick={() => setOpen(true)}>Open Modal</button>
          {open && (
            <ModalDialog labelledBy="kb-modal-title" onClose={() => setOpen(false)}>
              <h2 id="kb-modal-title">Keyboard Modal</h2>
              <button type="button" data-dialog-initial-focus onClick={() => setOpen(false)}>
                Modal Action
              </button>
            </ModalDialog>
          )}
        </div>
      )
    }

    render(<Harness />)

    // Keyboard-activate the outside tooltip (no pointerdown).
    const outsideTrigger = screen.getByRole('button', { name: 'Background help' })
    outsideTrigger.focus()
    fireEvent.click(outsideTrigger)
    expect(screen.getByRole('tooltip').textContent).toContain('Background help')

    // Tab to Open Modal and keyboard-activate it (no pointerdown).
    const openModalButton = screen.getByRole('button', { name: 'Open Modal' })
    openModalButton.focus()
    fireEvent.click(openModalButton)

    const dialog = screen.getByRole('dialog', { name: 'Keyboard Modal' })
    const modalAction = within(dialog).getByRole('button', { name: 'Modal Action' })
    expect(document.activeElement).toBe(modalAction)

    // Escape on the modal's focused control must NOT be prevented or stopped by the background tooltip.
    const onDialogKeyDown = vi.fn()
    dialog.addEventListener('keydown', onDialogKeyDown)
    const escapeEvent = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    act(() => { modalAction.dispatchEvent(escapeEvent) })
    dialog.removeEventListener('keydown', onDialogKeyDown)

    expect(escapeEvent.defaultPrevented).toBe(false)
    expect(onDialogKeyDown).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('tooltip')).toBeNull()
    expect(document.activeElement).toBe(modalAction)
  })

  it('does not swallow Escape or move focus when a parent modal tooltip is hidden behind a nested dialog', () => {
    function NestedHarness() {
      const [nestedOpen, setNestedOpen] = useState(false)
      return (
        <ModalDialog labelledBy="parent-modal-title" onClose={() => {}}>
          <h2 id="parent-modal-title">Parent Modal</h2>
          <InfoTooltip tip="Parent modal help" label="Parent help" />
          <button type="button" onClick={() => setNestedOpen(true)}>Open Nested</button>
          {nestedOpen && (
            <ModalDialog labelledBy="nested-modal-title" onClose={() => setNestedOpen(false)}>
              <h2 id="nested-modal-title">Nested Confirm</h2>
              <button type="button" data-dialog-initial-focus onClick={() => setNestedOpen(false)}>
                Keep Editing
              </button>
            </ModalDialog>
          )}
        </ModalDialog>
      )
    }

    render(<NestedHarness />)

    const parentDialog = screen.getByRole('dialog', { name: 'Parent Modal' })
    const parentTipTrigger = within(parentDialog).getByRole('button', { name: 'Parent help' })
    parentTipTrigger.focus()
    fireEvent.click(parentTipTrigger)
    expect(within(parentDialog).getByRole('tooltip').textContent).toContain('Parent modal help')

    // Keyboard-activate nested dialog without pointerdown so the parent tooltip remains open behind it.
    const openNestedBtn = within(parentDialog).getByRole('button', { name: 'Open Nested' })
    openNestedBtn.focus()
    fireEvent.click(openNestedBtn)

    const nestedDialog = screen.getByRole('dialog', { name: 'Nested Confirm' })
    const keepEditingBtn = within(nestedDialog).getByRole('button', { name: 'Keep Editing' })
    expect(document.activeElement).toBe(keepEditingBtn)

    const onNestedKeyDown = vi.fn()
    nestedDialog.addEventListener('keydown', onNestedKeyDown)
    const escapeEvent = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    act(() => { keepEditingBtn.dispatchEvent(escapeEvent) })
    nestedDialog.removeEventListener('keydown', onNestedKeyDown)

    expect(escapeEvent.defaultPrevented).toBe(false)
    expect(onNestedKeyDown).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('tooltip')).toBeNull()
    expect(document.activeElement).toBe(keepEditingBtn)
  })
})
