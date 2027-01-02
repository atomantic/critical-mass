import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import EmptyState from '../src/components/ui/EmptyState'

describe('EmptyState', () => {
  it('renders title, omits optional description and action button when not provided, and merges className', () => {
    const { container } = render(<EmptyState title="No open orders" className="py-4" />)
    const root = container.firstElementChild
    expect(root.className).toContain('py-4')
    expect(screen.getByText('No open orders')).toBeTruthy()
    expect(root.querySelectorAll('p')).toHaveLength(1)
    expect(screen.queryByRole('button')).toBeNull()
    expect(root.querySelector('div.mt-2')).toBeNull()
  })

  it('renders optional description when provided', () => {
    render(
      <EmptyState
        title="No alerts yet"
        description="News Sentinel is monitoring your configured feeds."
      />
    )
    expect(screen.getByText('No alerts yet')).toBeTruthy()
    expect(screen.getByText('News Sentinel is monitoring your configured feeds.')).toBeTruthy()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('omits the action container when only actionLabel or only onAction is provided', () => {
    const { container, rerender } = render(
      <EmptyState title="Filtered out" actionLabel="Reset filters" />
    )
    expect(screen.queryByRole('button')).toBeNull()
    expect(container.querySelector('div.mt-2')).toBeNull()

    rerender(<EmptyState title="Filtered out" onAction={vi.fn()} />)
    expect(screen.queryByRole('button')).toBeNull()
    expect(container.querySelector('div.mt-2')).toBeNull()
  })

  it('renders a compact secondary Button with always-touch target and invokes onAction on click', () => {
    const onAction = vi.fn()
    render(
      <EmptyState
        title="No funds match"
        description="Try resetting your filters."
        actionLabel="Reset filters"
        onAction={onAction}
      />
    )
    const button = screen.getByRole('button', { name: 'Reset filters' })
    expect(button.disabled).toBe(false)
    // size="compact" -> px-3 py-1.5 text-sm
    expect(button.className).toContain('px-3 py-1.5 text-sm')
    // default actionVariant="secondary" -> bg-gray-700
    expect(button.className).toContain('bg-gray-700')
    // touchTarget="always" -> min-h-11 min-w-11 without fine-pointer reset
    expect(button.className).toContain('min-h-11')
    expect(button.className).toContain('min-w-11')
    expect(button.className).not.toContain('md:pointer-fine:min-h-6')

    fireEvent.click(button)
    expect(onAction).toHaveBeenCalledTimes(1)
  })

  it('applies actionVariant and actionDisabled to the rendered Button', () => {
    const onAction = vi.fn()
    render(
      <EmptyState
        title="Monitor is disabled"
        actionLabel="Enable monitor"
        actionVariant="success"
        actionDisabled
        onAction={onAction}
      />
    )
    const button = screen.getByRole('button', { name: 'Enable monitor' })
    expect(button.className).toContain('bg-green-800')
    expect(button.className).toContain('px-3 py-1.5 text-sm')
    expect(button.disabled).toBe(true)

    fireEvent.click(button)
    expect(onAction).not.toHaveBeenCalled()
  })
})
