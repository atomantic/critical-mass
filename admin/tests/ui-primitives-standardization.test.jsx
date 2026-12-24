import React, { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import Card from '../src/components/ui/Card'
import CollapsibleSection from '../src/components/ui/CollapsibleSection'
import DestructiveConfirmation from '../src/components/ui/DestructiveConfirmation'
import SaveBar from '../src/components/ui/SaveBar'
import ServiceStatusBar from '../src/components/ui/ServiceStatusBar'

describe('standardized UI primitives', () => {
  it('SaveBar disables clean saves by default, uses primary blue, and gates status/Discard on dirty', () => {
    const onSave = vi.fn()
    const onDiscard = vi.fn()
    const { rerender } = render(<SaveBar dirty={false} saving={false} onSave={onSave} onDiscard={onDiscard} />)

    const saveBtn = screen.getByRole('button', { name: 'Save' })
    const discardBtn = screen.getByRole('button', { name: 'Discard' })
    expect(saveBtn.disabled).toBe(true)
    expect(saveBtn.className).toContain('bg-blue-600')
    expect(discardBtn.disabled).toBe(true)
    expect(screen.getByRole('status').textContent).toBe('')

    rerender(<SaveBar dirty={true} saving={false} onSave={onSave} onDiscard={onDiscard} />)
    expect(screen.getByRole('status').textContent).toBe('Unsaved changes')
    expect(saveBtn.disabled).toBe(false)
    expect(discardBtn.disabled).toBe(false)

    fireEvent.click(discardBtn)
    expect(onDiscard).toHaveBeenCalledTimes(1)
    fireEvent.click(saveBtn)
    expect(onSave).toHaveBeenCalledTimes(1)
  })

  it('ServiceStatusBar separates service state badge from explicit Stream connectivity indicator', () => {
    const { container, rerender } = render(
      <ServiceStatusBar serviceState="stopped" serviceLabel="Disabled" connectionState="live" />,
    )
    expect(screen.getByText('Disabled')).toBeTruthy()
    expect(screen.getByText('Stream: Live')).toBeTruthy()
    expect(container.querySelector('.w-px.bg-gray-700')).toBeTruthy()

    rerender(<ServiceStatusBar serviceState="running" connectionState="offline" />)
    expect(screen.getByText('Running')).toBeTruthy()
    expect(screen.getByText('Stream: Offline')).toBeTruthy()

    rerender(<ServiceStatusBar serviceState="running" connectionState="live" connectionLabel="Data live" />)
    expect(screen.getByText('Data live')).toBeTruthy()
  })

  it('CollapsibleSection renders rotating SVG chevron in native details and controlled button modes', () => {
    function ControlledDemo() {
      const [open, setOpen] = useState(false)
      return (
        <CollapsibleSection as="button" title="Regime Settings" open={open} onToggle={() => setOpen(v => !v)}>
          <p>Controlled body</p>
        </CollapsibleSection>
      )
    }

    const { container: detailsContainer, rerender: rerenderDetails } = render(
      <CollapsibleSection title="Sentinel Settings" defaultOpen={true}>
        <p>Details body</p>
      </CollapsibleSection>,
    )
    const detailsEl = detailsContainer.querySelector('details')
    const summary = detailsContainer.querySelector('summary')
    expect(summary.textContent).not.toMatch(/[▶▼▸▾]/)
    const chevron = summary.querySelector('svg')
    expect(chevron).toBeTruthy()
    expect(detailsEl.open).toBe(true)
    expect(chevron.getAttribute('class')).toContain('rotate-180')

    // Uncontrolled click closes even when defaultOpen={true}
    fireEvent.click(summary)
    expect(detailsEl.open).toBe(false)
    expect(chevron.getAttribute('class')).not.toContain('rotate-180')

    // Uncontrolled click re-opens and survives pinned toggle without desync
    fireEvent.click(summary)
    expect(detailsEl.open).toBe(true)
    rerenderDetails(
      <CollapsibleSection title="Sentinel Settings" defaultOpen={true} pinned={true}>
        <p>Details body</p>
      </CollapsibleSection>,
    )
    fireEvent.click(summary)
    expect(detailsEl.open).toBe(true)
    rerenderDetails(
      <CollapsibleSection title="Sentinel Settings" defaultOpen={true} pinned={false}>
        <p>Details body</p>
      </CollapsibleSection>,
    )
    expect(detailsEl.open).toBe(true)
    expect(chevron.getAttribute('class')).toContain('rotate-180')

    const { container: btnContainer } = render(<ControlledDemo />)
    const toggle = screen.getByRole('button', { name: /Regime Settings/ })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByText('Controlled body')).toBeNull()
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByText('Controlled body')).toBeTruthy()
    expect(btnContainer.querySelector('svg').getAttribute('class')).toContain('rotate-180')
  })

  it('DestructiveConfirmation supports cancelLabel, busyLabel, structured description, and inline errors', async () => {
    const onConfirm = vi.fn().mockRejectedValue(new Error('Delete failed'))
    const onClose = vi.fn()
    render(
      <DestructiveConfirmation
        id="test-delete-dialog"
        title="Delete Backup"
        confirmLabel="Delete"
        cancelLabel="Keep Backup"
        busyLabel="Deleting..."
        onConfirm={onConfirm}
        onClose={onClose}
      >
        <div><strong>archive.zip</strong> will be permanently removed.</div>
      </DestructiveConfirmation>,
    )

    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(screen.getByText('archive.zip')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Keep Backup' })).toBeTruthy()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    })
    expect(onConfirm).toHaveBeenCalledTimes(1)
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByRole('alert').textContent).toContain('Delete failed')
    expect(screen.getByRole('dialog')).toBeTruthy()
  })

  it('Card applies border border-gray-700 and rounded-lg by default and supports polymorphic as', () => {
    const { container } = render(
      <Card as="section" border="border-indigo-500">
        <p>Card content</p>
      </Card>,
    )
    const section = container.querySelector('section')
    expect(section).toBeTruthy()
    expect(section.className).toContain('rounded-lg')
    expect(section.className).toContain('border')
    expect(section.className).toContain('border-indigo-500')

    const { container: defaultContainer } = render(<Card>Default</Card>)
    expect(defaultContainer.firstChild.className).toContain('border-gray-700')
    expect(defaultContainer.firstChild.className).toContain('rounded-lg')

    const { container: borderlessContainer } = render(<Card border="">Borderless</Card>)
    expect(borderlessContainer.firstChild.className.split(/\s+/)).not.toContain('border')
  })
})
