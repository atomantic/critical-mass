import React, { useState } from 'react'
import { expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import ModalDialog from '../src/components/ui/ModalDialog'
import ConfirmDialog from '../src/components/ui/ConfirmDialog'

function Host({ busy = false, confirmDisabled = false, onConfirm = vi.fn() }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button onClick={() => setOpen(true)}>Invoke</button>
      {open && (
        <ConfirmDialog id="demo" title="Demo title" description="Demo description" confirmLabel="Go" busyLabel="Going…"
          busy={busy} confirmDisabled={confirmDisabled} onConfirm={onConfirm} onClose={() => setOpen(false)} />
      )}
    </>
  )
}
const openDialog = () => {
  const invoker = screen.getByRole('button', { name: 'Invoke' })
  invoker.focus()
  fireEvent.click(invoker)
  return { invoker, dialog: screen.getByRole('dialog') }
}

it('opens modally with an accessible name and description and moves focus into the dialog (#434)', () => {
  render(<Host />)
  const { dialog } = openDialog()
  expect(dialog.tagName).toBe('DIALOG')
  expect(dialog.open).toBe(true)
  expect(dialog.getAttribute('aria-labelledby')).toBe('demo-title')
  expect(dialog.getAttribute('aria-describedby')).toBe('demo-description')
  expect(screen.getByRole('dialog', { name: 'Demo title' })).toBe(dialog)
  expect(document.getElementById('demo-description').textContent).toBe('Demo description')
  expect(dialog.contains(document.activeElement)).toBe(true)
})

it('uses a generated id when ConfirmDialog is given none', () => {
  render(<ConfirmDialog title="Auto" description="d" confirmLabel="Go" onConfirm={vi.fn()} onClose={vi.fn()} />)
  expect(screen.getByRole('dialog', { name: 'Auto' }).getAttribute('aria-describedby')).toBeTruthy()
})

it('restores focus to the invoking control when closed via Cancel or Escape (#434)', () => {
  render(<Host />)
  let { invoker, dialog } = openDialog()
  fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(document.activeElement).toBe(invoker)

  ;({ invoker, dialog } = openDialog())
  act(() => { dialog.dispatchEvent(new Event('cancel', { cancelable: true })); dialog.close() })
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(document.activeElement).toBe(invoker)
})

it('keeps the original focus target when Strict Mode replays the open effect', () => {
  render(<React.StrictMode><Host /></React.StrictMode>)
  const invoker = screen.getByRole('button', { name: 'Invoke' })
  const focus = invoker.focus.bind(invoker)
  vi.spyOn(invoker, 'focus').mockImplementation(() => {
    // A modal makes its trigger inert during Strict Mode's effect cleanup.
    if (!document.querySelector('dialog[open]')) focus()
  })
  invoker.focus()
  fireEvent.click(invoker)
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(document.activeElement).toBe(invoker)
})

it('closes on a backdrop click when dismissible, and ignores clicks inside the card', () => {
  render(<Host />)
  const { dialog } = openDialog()
  fireEvent.click(within(dialog).getByText('Demo title'))
  expect(screen.getByRole('dialog')).toBeTruthy()
  fireEvent.click(dialog)
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('while busy: Cancel and Confirm are disabled with the busy label, Escape is blocked, backdrop ignored (#434)', () => {
  render(<Host busy />)
  const { dialog } = openDialog()
  expect(within(dialog).getByRole('button', { name: 'Cancel' }).disabled).toBe(true)
  expect(within(dialog).getByRole('button', { name: 'Going…' }).getAttribute('aria-disabled')).toBe('true')
  const cancel = new Event('cancel', { cancelable: true })
  act(() => { dialog.dispatchEvent(cancel) })
  expect(cancel.defaultPrevented).toBe(true)
  fireEvent.click(dialog)
  expect(screen.getByRole('dialog')).toBeTruthy()
})

it('reopens the dialog when a second Escape closes it despite the busy guard (#1370)', () => {
  render(<Host busy />)
  const { dialog } = openDialog()
  const showModal = vi.spyOn(dialog, 'showModal')
  act(() => { dialog.open = false; dialog.dispatchEvent(new Event('close')) })
  expect(showModal).toHaveBeenCalledTimes(1)
  expect(screen.getByRole('dialog')).toBe(dialog)
})

it('focuses Cancel first and runs onConfirm only from Confirm; confirmDisabled blocks it', () => {
  const onConfirm = vi.fn()
  const { unmount } = render(<Host onConfirm={onConfirm} />)
  const { dialog } = openDialog()
  expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Cancel' }))
  expect(onConfirm).not.toHaveBeenCalled()
  fireEvent.click(within(dialog).getByRole('button', { name: 'Go' }))
  expect(onConfirm).toHaveBeenCalledTimes(1)
  unmount()

  render(<Host confirmDisabled />)
  const second = openDialog().dialog
  expect(within(second).getByRole('button', { name: 'Go' }).disabled).toBe(true)
})

it('ModalDialog syncs parent state through the close event and calls onClose once', () => {
  const onClose = vi.fn()
  render(<ModalDialog labelledBy="t" onClose={onClose}><h2 id="t">Plain</h2></ModalDialog>)
  const dialog = screen.getByRole('dialog', { name: 'Plain' })
  act(() => { dialog.close() })
  expect(onClose).toHaveBeenCalledTimes(1)
})

it('supports optional ariaLabel and fullscreen layout without padding or outer scroll', () => {
  const onClose = vi.fn()
  render(
    <ModalDialog fullscreen ariaLabel="Gateway Logs" onClose={onClose}>
      <button data-dialog-initial-focus="">Close</button>
    </ModalDialog>
  )
  const dialog = screen.getByRole('dialog', { name: 'Gateway Logs' })
  expect(dialog.getAttribute('aria-label')).toBe('Gateway Logs')
  expect(dialog.className).toContain('w-full')
  expect(dialog.className).toContain('h-dvh')
  expect(dialog.className).toContain('max-w-none')
  expect(dialog.className).toContain('max-h-none')
  expect(dialog.className).toContain('overflow-hidden')
  expect(dialog.firstElementChild.className).toContain('h-full')
  expect(dialog.firstElementChild.className).toContain('flex-col')
  expect(dialog.firstElementChild.className).not.toContain('p-6')
  expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Close' }))

  act(() => { dialog.dispatchEvent(new Event('cancel', { cancelable: true })); dialog.close() })
  expect(onClose).toHaveBeenCalledTimes(1)
})

it('prompts before closing on Escape or backdrop click when dirty is true', () => {
  const onClose = vi.fn()
  function DirtyHost() {
    const [open, setOpen] = useState(false)
    return (
      <>
        <button onClick={() => setOpen(true)}>Open Dirty</button>
        {open && (
          <ModalDialog labelledBy="dirty-title" dirty onClose={() => { onClose(); setOpen(false) }}>
            <h2 id="dirty-title">Edit Form</h2>
            <input aria-label="Field" defaultValue="edited" />
          </ModalDialog>
        )}
      </>
    )
  }

  render(<DirtyHost />)
  const invoker = screen.getByRole('button', { name: 'Open Dirty' })
  invoker.focus()
  fireEvent.click(invoker)
  const formDialog = screen.getByRole('dialog', { name: 'Edit Form' })

  // Escape intercepts and shows Discard Unsaved Changes?
  const cancelEvent = new Event('cancel', { cancelable: true })
  act(() => { formDialog.dispatchEvent(cancelEvent) })
  expect(cancelEvent.defaultPrevented).toBe(true)
  expect(onClose).not.toHaveBeenCalled()
  const confirmDialog = screen.getByRole('dialog', { name: 'Discard Unsaved Changes?' })
  expect(document.activeElement).toBe(within(confirmDialog).getByRole('button', { name: 'Keep Editing' }))

  // Keep Editing dismisses confirmation and keeps the parent modal open
  fireEvent.click(within(confirmDialog).getByRole('button', { name: 'Keep Editing' }))
  expect(screen.queryByRole('dialog', { name: 'Discard Unsaved Changes?' })).toBeNull()
  expect(screen.getByRole('dialog', { name: 'Edit Form' })).toBe(formDialog)
  expect(onClose).not.toHaveBeenCalled()

  // Backdrop click also opens confirmation
  fireEvent.click(formDialog)
  const backdropConfirm = screen.getByRole('dialog', { name: 'Discard Unsaved Changes?' })
  expect(onClose).not.toHaveBeenCalled()

  // Discard Changes closes the parent modal and restores focus
  fireEvent.click(within(backdropConfirm).getByRole('button', { name: 'Discard Changes' }))
  expect(onClose).toHaveBeenCalledTimes(1)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(document.activeElement).toBe(invoker)
})

it('reopens a dirty ModalDialog and prompts if a second Escape fires close directly', () => {
  const onClose = vi.fn()
  render(
    <ModalDialog labelledBy="dirty-close-title" dirty onClose={onClose}>
      <h2 id="dirty-close-title">Dirty Modal</h2>
    </ModalDialog>,
  )
  const dialog = screen.getByRole('dialog', { name: 'Dirty Modal' })
  const showModal = vi.spyOn(dialog, 'showModal')
  act(() => { dialog.open = false; dialog.dispatchEvent(new Event('close')) })
  expect(showModal).toHaveBeenCalledTimes(1)
  expect(onClose).not.toHaveBeenCalled()
  expect(screen.getByRole('dialog', { name: 'Discard Unsaved Changes?' })).toBeTruthy()
})

it('supports right-aligned drawer layout mode with focus, Escape, backdrop click, and canDismiss guard', () => {
  let locked = true
  const onClose = vi.fn()
  function DrawerHost() {
    const [open, setOpen] = useState(false)
    return (
      <>
        <button onClick={() => setOpen(true)}>Open Drawer</button>
        {open && (
          <ModalDialog
            drawer
            labelledBy="drawer-title"
            canDismiss={() => !locked}
            onClose={() => { onClose(); setOpen(false) }}
          >
            <h2 id="drawer-title">Reconcile Ledger</h2>
            <button data-dialog-initial-focus="">Close Drawer</button>
          </ModalDialog>
        )}
      </>
    )
  }

  render(<DrawerHost />)
  const invoker = screen.getByRole('button', { name: 'Open Drawer' })
  invoker.focus()
  fireEvent.click(invoker)

  const dialog = screen.getByRole('dialog', { name: 'Reconcile Ledger' })
  expect(dialog.className).toContain('ml-auto')
  expect(dialog.className).toContain('h-dvh')
  expect(dialog.className).toContain('overflow-hidden')
  expect(dialog.firstElementChild.className).toContain('h-full')
  expect(dialog.firstElementChild.className).toContain('flex-col')
  expect(dialog.firstElementChild.className).not.toContain('p-6')
  expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Close Drawer' }))

  // Blocked while canDismiss returns false
  const blockedCancel = new Event('cancel', { cancelable: true })
  act(() => { dialog.dispatchEvent(blockedCancel) })
  expect(blockedCancel.defaultPrevented).toBe(true)
  fireEvent.click(dialog)
  expect(onClose).not.toHaveBeenCalled()
  expect(screen.getByRole('dialog', { name: 'Reconcile Ledger' })).toBe(dialog)

  // Unlocking allows backdrop click to close and restore focus
  locked = false
  fireEvent.click(dialog)
  expect(onClose).toHaveBeenCalledTimes(1)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(document.activeElement).toBe(invoker)
})

it('supports optional header and footer slots with overflow-hidden flex-column layout while keeping omitted-slot dialogs unchanged', () => {
  const onClose = vi.fn()
  const { unmount } = render(
    <ModalDialog labelledBy="plain-title" onClose={onClose}>
      <h2 id="plain-title">Plain Dialog</h2>
      <p>Body</p>
    </ModalDialog>,
  )
  const plainDialog = screen.getByRole('dialog', { name: 'Plain Dialog' })
  expect(plainDialog.className).toContain('m-auto')
  expect(plainDialog.className).toContain('overflow-y-auto')
  expect(plainDialog.firstElementChild.className).toBe('p-6')
  unmount()

  render(
    <ModalDialog
      labelledBy="slotted-title"
      onClose={onClose}
      header={<h2 id="slotted-title">Slotted Dialog</h2>}
      footer={<button type="button" onClick={onClose}>Done</button>}
    >
      <input aria-label="Scrollable field" data-dialog-initial-focus="" />
    </ModalDialog>,
  )
  const dialog = screen.getByRole('dialog', { name: 'Slotted Dialog' })
  expect(dialog.className).toContain('m-auto')
  expect(dialog.className).toContain('overflow-hidden')
  expect(dialog.className).toContain('open:flex-col')
  const wrapper = dialog.firstElementChild
  expect(wrapper.className).toContain('flex-col')
  expect(wrapper.className).toContain('overflow-hidden')
  expect(wrapper.children).toHaveLength(3)
  expect(wrapper.children[0].className).toContain('shrink-0')
  expect(wrapper.children[1].className).toContain('overflow-y-auto')
  expect(wrapper.children[2].className).toContain('shrink-0')
  expect(document.activeElement).toBe(within(dialog).getByLabelText('Scrollable field'))

  // Clicking inside the footer does not trigger backdrop dismissal; clicking the dialog itself does
  fireEvent.click(within(dialog).getByRole('button', { name: 'Done' }))
  expect(onClose).toHaveBeenCalledTimes(1)
  fireEvent.click(dialog)
  expect(onClose).toHaveBeenCalledTimes(2)
})

it('shows a bottom scroll cue on overflowing slotted modals, hides it at the bottom, cleans up ResizeObserver, and guards missing ResizeObserver', () => {
  let resizeCallback = null
  const observe = vi.fn()
  const disconnect = vi.fn()
  const originalResizeObserver = globalThis.ResizeObserver

  class FakeResizeObserver {
    constructor(cb) {
      resizeCallback = cb
    }
    observe(...args) {
      observe(...args)
    }
    disconnect() {
      disconnect()
    }
  }

  try {
    globalThis.ResizeObserver = FakeResizeObserver

    const { unmount } = render(
      <ModalDialog
        labelledBy="overflow-title"
        onClose={vi.fn()}
        header={<h2 id="overflow-title">Overflowing Dialog</h2>}
        footer={<button type="button">Done</button>}
      >
        <div>Tall content</div>
      </ModalDialog>,
    )

    const dialog = screen.getByRole('dialog', { name: 'Overflowing Dialog' })
    const body = dialog.firstElementChild.children[1]
    let scrollHeight = 600
    let clientHeight = 300
    let scrollTop = 0
    Object.defineProperties(body, {
      scrollHeight: { configurable: true, get: () => scrollHeight },
      clientHeight: { configurable: true, get: () => clientHeight },
      scrollTop: { configurable: true, get: () => scrollTop, set: (v) => { scrollTop = v } },
    })

    expect(observe).toHaveBeenCalled()
    expect(dialog.querySelector('[data-scroll-cue="bottom"]')).toBeNull()

    // ResizeObserver reports overflow -> bottom fade appears.
    act(() => { resizeCallback() })
    const cue = dialog.querySelector('[data-scroll-cue="bottom"]')
    expect(cue).toBeTruthy()
    expect(cue.getAttribute('aria-hidden')).toBe('true')
    expect(cue.className).toContain('pointer-events-none')

    // Scrolling to the bottom hides the cue.
    scrollTop = 300
    act(() => { fireEvent.scroll(body) })
    expect(dialog.querySelector('[data-scroll-cue="bottom"]')).toBeNull()

    // Scrolling back up shows the cue again.
    scrollTop = 100
    act(() => { fireEvent.scroll(body) })
    expect(dialog.querySelector('[data-scroll-cue="bottom"]')).toBeTruthy()

    // Unmounting disconnects ResizeObserver.
    unmount()
    expect(disconnect).toHaveBeenCalledTimes(1)

    // Missing ResizeObserver in test environments does not throw.
    globalThis.ResizeObserver = undefined
    expect(() => render(
      <ModalDialog
        labelledBy="no-ro-title"
        onClose={vi.fn()}
        header={<h2 id="no-ro-title">No RO Dialog</h2>}
        footer={<button type="button">Close</button>}
      >
        <div>Content</div>
      </ModalDialog>,
    )).not.toThrow()
  } finally {
    globalThis.ResizeObserver = originalResizeObserver
  }
})
