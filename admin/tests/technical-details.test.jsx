import React from 'react'
import { describe, expect, it } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import TechnicalDetails from '../src/components/ui/TechnicalDetails'

describe('TechnicalDetails', () => {
  it('renders nothing when no diagnostic text is provided', () => {
    const { container } = render(<TechnicalDetails detail="   " caption="Ignored caption" />)
    expect(container.firstChild).toBeNull()
  })

  it('supports error, warning, and neutral tones with uniform label, touch target, and ARIA attributes', () => {
    const { rerender, container } = render(<TechnicalDetails detail="IPC timeout" tone="error" />)
    const toggle = screen.getByRole('button', { name: 'Technical details' })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(toggle.className).toContain('min-h-11')
    expect(toggle.className).toContain('md:pointer-fine:min-h-6')
    expect(container.firstChild.className).toContain('border-red-900/50')

    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    const panelId = toggle.getAttribute('aria-controls')
    expect(panelId).toBeTruthy()
    const panel = document.getElementById(panelId)
    expect(panel).toBeTruthy()
    expect(panel.textContent).toBe('IPC timeout')

    rerender(<TechnicalDetails detail="Stale report" tone="warning" />)
    expect(container.firstChild.className).toContain('border-amber-900/50')
    expect(screen.getByRole('button', { name: 'Technical details' }).className).toContain('text-amber-300')

    rerender(<TechnicalDetails detail="data/coinbase/BTC-USDC/" tone="neutral" />)
    expect(container.firstChild.className).toContain('border-gray-700/80')
    expect(screen.getByRole('button', { name: 'Technical details' }).className).toContain('text-gray-400')
  })

  it('renders optional caption and multi-line items while scrubbing secrets and stack traces', () => {
    render(
      <TechnicalDetails
        tone="warning"
        caption="Gateway diagnostic Authorization: Bearer caption-secret-123"
        items={[
          'Engine failure api_key=sk-supersecret123456\n    at send (/app/src/ipc/client.js:42:9)',
          'Proxy cookie: session=topsecretvalue',
        ]}
      />,
    )

    const toggle = screen.getByRole('button', { name: 'Technical details' })
    fireEvent.click(toggle)

    const panel = document.getElementById(toggle.getAttribute('aria-controls'))
    expect(panel.textContent).toContain('Gateway diagnostic Authorization: Bearer [REDACTED]')
    expect(panel.textContent).toContain('Engine failure api_key=[REDACTED]')
    expect(panel.textContent).toContain('Proxy cookie: [REDACTED]')
    expect(panel.textContent).not.toContain('caption-secret-123')
    expect(panel.textContent).not.toContain('sk-supersecret123456')
    expect(panel.textContent).not.toContain('topsecretvalue')
    expect(panel.textContent).not.toContain('client.js:42:9')
  })

  it('collapses automatically when detail, items, or resetKey change', () => {
    const firstKey = { id: 1 }
    const secondKey = { id: 2 }
    const { rerender } = render(<TechnicalDetails detail="First error" resetKey={firstKey} />)

    const toggle = screen.getByRole('button', { name: 'Technical details' })
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByText('First error')).toBeTruthy()

    // Changing detail collapses automatically
    rerender(<TechnicalDetails detail="Second error" resetKey={firstKey} />)
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByText('Second error')).toBeNull()

    // Changing resetKey (even with identical detail) collapses automatically
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    rerender(<TechnicalDetails detail="Second error" resetKey={secondKey} />)
    expect(toggle.getAttribute('aria-expanded')).toBe('false')

    // Changing items collapses automatically
    rerender(<TechnicalDetails items={['line-a', 'line-b']} />)
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByText('line-a')).toBeTruthy()
    expect(screen.getByText('line-b')).toBeTruthy()

    rerender(<TechnicalDetails items={['line-a', 'line-c']} />)
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByText('line-c')).toBeNull()
  })
})
