import { expect, it, vi } from 'vitest'
import { render, screen, fireEvent, within } from '@testing-library/react'
import Button from '../src/components/ui/Button'
import RetryBanner from '../src/components/ui/RetryBanner'
import ToggleSwitch from '../src/components/ui/ToggleSwitch'

it('Button applies variant colours, touch targets and defaults to type=button', () => {
  render(<Button>Go</Button>)
  const b = screen.getByRole('button', { name: 'Go' })
  expect(b.getAttribute('type')).toBe('button')
  expect(b.className).toContain('bg-blue-600')
  expect(b.className).toContain('min-h-11')
  expect(b.className).toContain('min-w-11')
  expect(b.className).toContain('md:pointer-fine:min-h-6')
  expect(b.className).toContain('md:pointer-fine:min-w-6')
  expect(b.className).not.toContain('md:pointer-fine:min-h-0')
  expect(b.className).not.toContain('md:pointer-fine:min-w-0')
  expect(b.className).not.toContain('md:min-h-0')
  expect(b.className).not.toContain('md:min-w-0')
  // Whole-token match: `forced-colors:aria-pressed:not-focus-visible:outline-*` is allowed.
  expect(b.className.split(' ')).not.toEqual(expect.arrayContaining([expect.stringMatching(/^focus-visible:outline-/)]))
})

it('Button outlines the pressed state with an inset ring so selection does not rely on fill colour', () => {
  render(<>
    <Button aria-pressed={true}>On</Button>
    <Button aria-pressed={false}>Off</Button>
    <Button>Plain</Button>
    <Button size="inline" aria-pressed={true}>Inline</Button>
  </>)
  const on = screen.getByRole('button', { name: 'On' })
  expect(on.className).toContain('aria-pressed:ring-2')
  expect(on.className).toContain('aria-pressed:ring-inset')
  expect(on.className).toContain('aria-pressed:ring-current')
  expect(screen.getByRole('button', { name: 'Inline' }).className).toContain('aria-pressed:ring-current')
  expect(screen.getByRole('button', { name: 'Off' }).className).toContain('aria-pressed:ring-current')
  expect(screen.getByRole('button', { name: 'Plain' }).className).toContain('aria-pressed:ring-current')
})

it('Button supports the secondary variant and extra classes', () => {
  render(<Button variant="secondary" className="ml-2">X</Button>)
  const b = screen.getByRole('button', { name: 'X' })
  expect(b.className).toContain('bg-gray-700')
  expect(b.className).toContain('ml-2')
})

it('Button maps dialog variants to their colours', () => {
  render(<><Button variant="cancel">C</Button><Button variant="warning">W</Button><Button variant="destructive">D</Button></>)
  expect(screen.getByRole('button', { name: 'C' }).className).toContain('text-gray-200')
  expect(screen.getByRole('button', { name: 'W' }).className).toContain('bg-yellow-800')
  expect(screen.getByRole('button', { name: 'D' }).className).toContain('bg-red-700')
})

it('RetryBanner shows the message and fires onRetry', () => {
  const onRetry = vi.fn()
  render(<RetryBanner message="Boom" onRetry={onRetry} />)
  expect(screen.getByRole('alert').textContent).toContain('Boom')
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(onRetry).toHaveBeenCalledTimes(1)
})

it('Button maps tinted, text-only and responsive-size options', () => {
  render(<>
    <Button variant="soft-danger" size="compact">S</Button>
    <Button variant="quiet">Q</Button>
    <Button variant="link" size="responsive">L</Button>
    <Button variant="primary-muted">M</Button>
  </>)
  const soft = screen.getByRole('button', { name: 'S' })
  expect(soft.className).toContain('bg-red-500/20')
  expect(soft.className).toContain('px-3 py-1.5')
  expect(screen.getByRole('button', { name: 'Q' }).className).toContain('hover:text-white')
  const link = screen.getByRole('button', { name: 'L' })
  expect(link.className).toContain('text-blue-400')
  expect(link.className).toContain('md:px-3')
  expect(screen.getByRole('button', { name: 'M' }).className).toContain('bg-blue-600/50')
})

// These controls were already 44px on desktop before adopting Button.
it('keeps an always-touch target and forwards form, accessibility and ref props', () => {
  const ref = { current: null }
  const onClick = vi.fn()
  render(<Button ref={ref} touchTarget="always" type="submit" aria-label="Create fund" disabled onClick={onClick}>Create</Button>)
  const button = screen.getByRole('button', { name: 'Create fund' })
  expect(ref.current).toBe(button)
  expect(button.type).toBe('submit')
  expect(button.disabled).toBe(true)
  expect(button.className).toContain('min-h-11')
  expect(button.className).not.toContain('md:pointer-fine:min-h-6')
  expect(button.className).not.toContain('md:pointer-fine:min-w-6')
  fireEvent.click(button)
  expect(onClick).not.toHaveBeenCalled()
})

it('keeps in-sentence links inline while retaining explicit always-touch controls', () => {
  const { container } = render(<p>Could not load. <Button variant="link" size="inline">Retry</Button><Button variant="quiet-red" size="inline" touchTarget="always">Delete</Button></p>)
  const retry = within(container).getByRole('button', { name: 'Retry' })
  const remove = within(container).getByRole('button', { name: 'Delete' })
  expect(retry.className).toContain('inline')
  expect(retry.className).not.toContain('min-h-11')
  expect(retry.className).not.toContain('min-w-11')
  expect(retry.className).not.toContain('pointer-fine:')
  expect(remove.className).toContain('min-h-11')
  expect(remove.className).not.toContain('pointer-fine:')
  expect(remove.className).toContain('hover:text-red-400')
  expect(remove.className).toContain('text-gray-400')
})

it('a loading Button stays focusable, ignores activation and blocks its form; disabled stays native', () => {
  const onClick = vi.fn()
  const onSubmit = vi.fn(event => event.preventDefault())
  const onParentClick = vi.fn()
  const onCapture = vi.fn()
  const form = loading => (
    <div onClick={onParentClick}>
      <form onSubmit={onSubmit}>
        <Button type="submit" loading={loading} onClick={onClick} onClickCapture={onCapture}>Save</Button>
      </form>
      <Button disabled loading={loading}>Locked</Button>
    </div>
  )
  const { container, rerender } = render(form(false))
  const save = within(container).getByRole('button', { name: 'Save' })
  save.focus()
  rerender(form(true))
  expect(save.disabled).toBe(false)
  expect(save.getAttribute('aria-disabled')).toBe('true')
  expect(save.getAttribute('aria-busy')).toBe('true')
  expect(document.activeElement).toBe(save)
  fireEvent.click(save)
  fireEvent.click(save)
  expect(onClick).not.toHaveBeenCalled()
  expect(onCapture).not.toHaveBeenCalled()
  expect(onSubmit).not.toHaveBeenCalled()
  expect(onParentClick).not.toHaveBeenCalled()

  const locked = within(container).getByRole('button', { name: 'Locked' })
  expect(locked.disabled).toBe(true)
  expect(locked.hasAttribute('aria-disabled')).toBe(false)

  rerender(form(false))
  expect(save.hasAttribute('aria-disabled')).toBe(false)
  fireEvent.click(save)
  expect(onClick).toHaveBeenCalledOnce()
  expect(onSubmit).toHaveBeenCalledOnce()
})

it('ToggleSwitch keeps focus and ignores activation while busy, and stays natively disabled when locked', () => {
  const onChange = vi.fn()
  const toggle = props => <ToggleSwitch label="Dry Run" checked onChange={onChange} {...props} />
  const { container, rerender } = render(toggle({ busy: true }))
  const control = within(container).getByRole('switch', { name: 'Dry Run' })
  control.focus()
  fireEvent.click(control)
  expect(onChange).not.toHaveBeenCalled()
  expect(control.disabled).toBe(false)
  expect(control.getAttribute('aria-disabled')).toBe('true')
  expect(control.getAttribute('aria-busy')).toBe('true')
  expect(document.activeElement).toBe(control)

  rerender(toggle({ disabled: true }))
  expect(control.disabled).toBe(true)
  expect(control.hasAttribute('aria-disabled')).toBe(false)

  rerender(toggle({}))
  fireEvent.click(control)
  expect(onChange).toHaveBeenCalledExactlyOnceWith(false)
})

it('RetryBanner keeps the retry action unavailable until the pending request clears', () => {
  const onRetry = vi.fn()
  const { container, rerender } = render(<RetryBanner variant="inline" message="Disconnected" onRetry={onRetry} retrying touchTarget="always" />)
  const pending = within(container).getByRole('button', { name: 'Retrying...' })
  expect(pending.disabled).toBe(false)
  expect(pending.getAttribute('aria-disabled')).toBe('true')
  expect(pending.classList.contains('min-h-11')).toBe(true)
  expect(pending.classList.contains('md:pointer-fine:min-h-6')).toBe(false)
  fireEvent.click(pending)
  expect(onRetry).not.toHaveBeenCalled()

  rerender(<RetryBanner variant="inline" message="Disconnected" onRetry={onRetry} />)
  fireEvent.click(within(container).getByRole('button', { name: 'Retry' }))
  expect(onRetry).toHaveBeenCalledOnce()
})

it('Button and ToggleSwitch keep their state in Windows High Contrast (forced colors), where fills and rings are dropped', () => {
  render(<>
    <Button aria-pressed={true}>Pressed</Button>
    <Button aria-pressed={false}>Unpressed</Button>
  </>)
  const pressed = screen.getByRole('button', { name: 'Pressed' })
  // Only unfocused: the global focus outline must still show on a focused pressed button.
  expect(pressed.className).toContain('forced-colors:aria-pressed:not-focus-visible:outline-2')
  expect(pressed.className).toContain('forced-colors:aria-pressed:not-focus-visible:outline-offset-[-2px]')
  expect(screen.getByRole('button', { name: 'Unpressed' }).className).toContain('forced-colors:aria-pressed:not-focus-visible:outline-2')

  const { container, unmount } = render(<ToggleSwitch label="Dry Run" checked onChange={() => {}} />)
  const on = within(container).getByRole('switch', { name: 'Dry Run' })
  const onTrack = on.querySelector('span.inline-flex')
  expect(onTrack.className).toContain('forced-colors:bg-[Highlight]')
  expect(onTrack.className).toContain('forced-colors:forced-color-adjust-none')
  expect(onTrack.querySelector('span.inline-block').className).toContain('forced-colors:bg-[HighlightText]')
  unmount()

  const off = render(<ToggleSwitch label="Dry Run" checked={false} onChange={() => {}} />)
  const offControl = within(off.container).getByRole('switch', { name: 'Dry Run' })
  const offTrack = offControl.querySelector('span.inline-flex')
  // An off track keeps its border, which forced colors draws, so it has no forced fill.
  expect(offTrack.className).not.toContain('forced-colors:bg-[Highlight]')
  expect(offTrack.querySelector('span.inline-block').className).toContain('forced-colors:bg-[ButtonText]')
})
