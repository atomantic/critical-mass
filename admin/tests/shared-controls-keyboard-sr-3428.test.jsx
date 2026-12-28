import { act, fireEvent, render, screen } from '@testing-library/react'
import { expect, it } from 'vitest'
import { ToastProvider } from '../src/components/ui/Toast'
import { useToast } from '../src/components/useToast'
import ModalDialog from '../src/components/ui/ModalDialog'
import AddFundModal from '../src/components/AddFundModal'

function ToastTrigger() {
  const { addToast } = useToast()
  return (
    <>
      <button type="button" onClick={() => addToast({ type: 'error', message: 'First' })}>add-first</button>
      <button type="button" onClick={() => addToast({ type: 'error', message: 'Second' })}>add-second</button>
    </>
  )
}

it('keeps focus on a toast control after keyboard dismissal instead of BODY', () => {
  render(<ToastProvider><ToastTrigger /></ToastProvider>)
  const trigger = screen.getByRole('button', { name: 'add-first' })
  trigger.focus()
  act(() => { fireEvent.click(trigger) })
  act(() => { fireEvent.click(screen.getByRole('button', { name: 'add-second' })) })

  const [firstDismiss] = screen.getAllByRole('button', { name: 'Dismiss notification' })
  firstDismiss.focus()
  // A keyboard-activated click has detail 0.
  act(() => { fireEvent.click(firstDismiss, { detail: 0 }) })

  expect(document.activeElement).not.toBe(document.body)
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Dismiss notification' }))
})

it('does not move focus when a toast is dismissed with the mouse', () => {
  render(<ToastProvider><ToastTrigger /></ToastProvider>)
  const trigger = screen.getByRole('button', { name: 'add-first' })
  trigger.focus()
  act(() => { fireEvent.click(trigger) })

  act(() => { fireEvent.click(screen.getByRole('button', { name: 'Dismiss notification' }), { detail: 1 }) })
  expect(document.activeElement).toBe(trigger)
})

it('does not reopen the discard prompt behind the form on a non-cancelable cancel', () => {
  render(<ModalDialog onClose={() => {}} ariaLabel="Form" dirty><input aria-label="Field" /></ModalDialog>)
  const dialog = document.querySelector('dialog')
  const field = screen.getByLabelText('Field')
  field.focus()

  act(() => { dialog.dispatchEvent(new Event('cancel', { cancelable: true })) })
  expect(screen.getByRole('button', { name: 'Keep Editing' })).toBeTruthy()
  // Chrome's third Escape: a non-cancelable cancel followed by close.
  act(() => { dialog.dispatchEvent(new Event('cancel', { cancelable: false })) })
  act(() => { dialog.open = false; dialog.dispatchEvent(new Event('close')) })
  expect(screen.getAllByRole('button', { name: 'Keep Editing' })).toHaveLength(1)
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Keep Editing' }))
})

it('moves focus to the invalid Pair field on every invalid submit', () => {
  render(<AddFundModal open exchanges={[]} />)
  const pair = screen.getByLabelText('Pair')
  const submit = screen.getByRole('button', { name: 'Create Fund' })

  for (let i = 0; i < 2; i += 1) {
    fireEvent.change(pair, { target: { value: '' } })
    submit.focus()
    act(() => { fireEvent.click(submit) })
    expect(document.activeElement).toBe(pair)
  }
})
