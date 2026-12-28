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
    // Sticky only on viewports at least 480px tall (#3426).
    expect(saveBarContainer.className).toContain('[@media(min-height:480px)]:sticky')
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

describe('SettingsPageLayout focus scroll padding (#3426)', () => {
  it('publishes the Save bar height while it is shown and resets it once saved or unmounted', () => {
    let resized
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback) { resized = callback }
      observe() {}
      disconnect() {}
    })
    const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(70)
    const published = () => document.documentElement.style.getPropertyValue('--sticky-bottom-height')
    const page = dirty => (
      <SettingsPageLayout title="Gateway" saveBar={{ dirty, saving: false, onSave: vi.fn(), onDiscard: vi.fn(), saveLabel: 'Save' }}>
        <div>Body</div>
      </SettingsPageLayout>
    )

    const { rerender, unmount } = render(page(true))
    expect(published()).toBe('70px')

    height.mockReturnValue(120)
    resized()
    expect(published()).toBe('120px')

    rerender(page(false))
    expect(published()).toBe('0px')

    rerender(page(true))
    unmount()
    expect(published()).toBe('0px')
    height.mockRestore()
  })
})

describe('SettingsPageLayout first edit (#3426)', () => {
  it('scrolls the focused field clear when the Save bar mounts over it', () => {
    const scroll = vi.fn()
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ top: 700, bottom: 740 })
    HTMLElement.prototype.scrollIntoView = scroll
    const page = dirty => (
      <SettingsPageLayout title="Gateway" saveBar={{ dirty, saving: false, onSave: vi.fn(), onDiscard: vi.fn(), saveLabel: 'Save' }}>
        <input aria-label="Field" />
      </SettingsPageLayout>
    )

    const { rerender } = render(page(false))
    screen.getByLabelText('Field').focus()
    rerender(page(true))

    expect(scroll).toHaveBeenCalledWith({ block: 'nearest' })
    // A window resize moves the bar without changing its height.
    scroll.mockClear()
    fireEvent(window, new Event('resize'))
    expect(scroll).toHaveBeenCalledWith({ block: 'nearest' })
    delete HTMLElement.prototype.scrollIntoView
    rect.mockRestore()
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
