// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup } from '@testing-library/react'
import SettingsPageLayout from '../src/components/ui/SettingsPageLayout'
import SaveBar from '../src/components/ui/SaveBar'
import StatusAlert from '../src/components/ui/StatusAlert'

afterEach(() => {
  cleanup()
})

describe('SettingsPageLayout', () => {
  it('renders PageHeader with divider, subtitle, actions, and children without sticky SaveBar when clean', () => {
    const { container } = render(
      <SettingsPageLayout
        title="Telegram Notifications"
        description="Configure alerts and summaries"
        actions={<button type="button">Send Test</button>}
        saveBar={{
          dirty: false,
          saving: false,
          onSave: vi.fn(),
          onDiscard: vi.fn(),
          saveLabel: 'Save Settings',
        }}
      >
        <div>Settings body content</div>
      </SettingsPageLayout>
    )

    expect(screen.getByRole('heading', { level: 1, name: 'Telegram Notifications' })).toBeTruthy()
    expect(screen.getByText('Configure alerts and summaries')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Send Test' })).toBeTruthy()
    expect(screen.getByText('Settings body content')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Save Settings' })).toBeNull()
    expect(container.querySelector('[data-settings-save-bar]')).toBeNull()
  })

  it('renders top-level alert slot from both descriptor objects and JSX elements', () => {
    const { rerender } = render(
      <SettingsPageLayout
        title="Backups"
        alert={{ tone: 'error', message: 'Backup failed' }}
      >
        <div>Body</div>
      </SettingsPageLayout>
    )

    expect(screen.getByRole('alert').textContent).toContain('Backup failed')

    rerender(
      <SettingsPageLayout
        title="Backups"
        alert={<StatusAlert tone="success">Backup created</StatusAlert>}
      >
        <div>Body</div>
      </SettingsPageLayout>
    )

    expect(screen.getByRole('status').textContent).toContain('Backup created')
  })

  it('reveals in-flow sticky SaveBar when dirty or saving and keeps actions right-aligned', () => {
    const onSave = vi.fn()
    const onDiscard = vi.fn()
    const { container, rerender } = render(
      <SettingsPageLayout
        title="Exchange Keys"
        saveBar={{
          dirty: true,
          saving: false,
          onSave,
          onDiscard,
          saveLabel: 'Save Changes',
        }}
      >
        <div>Form fields</div>
      </SettingsPageLayout>
    )

    const saveBarContainer = container.querySelector('[data-settings-save-bar]')
    expect(saveBarContainer).toBeTruthy()
    expect(saveBarContainer.className).toContain('sticky')
    expect(saveBarContainer.className).toContain('z-10')
    expect(saveBarContainer.className).not.toContain('fixed')
    expect(screen.getByText('Unsaved changes')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
    expect(onDiscard).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }))
    expect(onSave).toHaveBeenCalledTimes(1)

    rerender(
      <SettingsPageLayout
        title="Exchange Keys"
        saveBar={{
          dirty: false,
          saving: true,
          onSave,
          onDiscard,
          saveLabel: 'Save Changes',
        }}
      >
        <div>Form fields</div>
      </SettingsPageLayout>
    )

    const saveBtn = screen.getByRole('button', { name: 'Save Changes' })
    expect(saveBtn.getAttribute('aria-disabled')).toBe('true')
    expect(saveBtn.getAttribute('aria-busy')).toBe('true')
    expect(saveBtn.parentElement.className).toContain('ml-auto')
  })
})

describe('SaveBar loading state', () => {
  it('uses Button loading state without swapping label text to Saving...', () => {
    render(
      <SaveBar
        dirty
        saving
        onSave={vi.fn()}
        onDiscard={vi.fn()}
        saveLabel="Save Settings"
      />
    )

    expect(screen.queryByRole('button', { name: 'Saving...' })).toBeNull()
    const saveBtn = screen.getByRole('button', { name: 'Save Settings' })
    expect(saveBtn.getAttribute('aria-disabled')).toBe('true')
    expect(saveBtn.getAttribute('aria-busy')).toBe('true')
    expect(screen.getByRole('button', { name: 'Discard' }).disabled).toBe(true)
  })
})
