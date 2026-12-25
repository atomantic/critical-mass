import { afterEach, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import ExchangeSelector from '../src/components/ExchangeSelector'

afterEach(() => { vi.restoreAllMocks() })

const exchanges = Array.from({ length: 12 }, (_, index) => ({ name: 'coinbase', pair: `ASSET${index}-USD` }))
function setup() {
  render(<ExchangeSelector currentExchange="coinbase" currentPair="ASSET0-USD" exchanges={exchanges} onChange={vi.fn()} onAddFund={vi.fn()} onRefresh={vi.fn()} />)
  const trigger = screen.getAllByRole('button')[0]
  vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({ bottom: 153, right: 624 })
  fireEvent.click(trigger)
  return { trigger, popup: document.getElementById('exchange-selector-options') }
}

it('bounds the entire popup including footer actions at a short viewport', () => {
  vi.stubGlobal('innerWidth', 640)
  vi.stubGlobal('innerHeight', 360)
  const { popup, trigger } = setup()
  expect(popup.style.top).toBe('161px')
  expect(popup.style.left).toBe('16px')
  expect(popup.style.width).toBe('608px')
  expect(popup.style.maxHeight).toBe('183px')
  expect(popup.classList.contains('overflow-y-auto')).toBe(true)
  expect(popup.contains(screen.getByRole('button', { name: 'Add Fund' }))).toBe(true)
  expect(popup.contains(screen.getByRole('button', { name: 'Refresh Exchanges' }))).toBe(true)
  screen.getByRole('button', { name: 'Refresh Exchanges' }).focus()
  fireEvent.keyDown(document.activeElement, { key: 'Escape' })
  expect(document.getElementById('exchange-selector-options')).toBeNull()
  expect(document.activeElement).toBe(trigger)
})

it('uses complete static badge classes for every engine status in the dropdown', () => {
  const cases = [
    [{ engineDown: true }, 'Unreachable', 'bg-orange-700/50', 'text-orange-200'],
    [{ lifecycle: 'draining' }, 'Draining', 'bg-yellow-700/50', 'text-yellow-200'],
    [{ lifecycle: 'closed' }, 'Closed', 'bg-red-700/50', 'text-red-200'],
    [{ regimeRunning: true, dryRun: true }, 'Dry-Run', 'bg-purple-600/50', 'text-purple-200'],
    [{ regimeRunning: true }, 'Running', 'bg-green-700/50', 'text-green-200'],
    [{}, 'Off', 'bg-gray-600/50', 'text-gray-300'],
  ]
  render(<ExchangeSelector
    currentExchange="coinbase" currentPair="ASSET0-USD"
    exchanges={cases.map(([state], index) => ({ name: 'coinbase', pair: `ASSET${index}-USD`, ...state }))}
    onChange={vi.fn()}
  />)
  fireEvent.click(screen.getAllByRole('button')[0])
  const popup = document.getElementById('exchange-selector-options')

  for (const [, label, background, text] of cases) {
    const badge = within(within(popup).getByRole('button', { name: new RegExp(label) })).getByText(label)
    expect(badge.className).toContain(background)
    expect(badge.className).toContain(text)
  }
})

it('recalculates desktop bounds on resize, ancestor scroll, and reopening', () => {
  vi.stubGlobal('innerWidth', 1280)
  vi.stubGlobal('innerHeight', 720)
  const { popup, trigger } = setup()
  expect(popup.style.width).toBe('320px')
  vi.stubGlobal('innerHeight', 240)
  fireEvent(window, new Event('resize'))
  expect(popup.style.top).toBe('64px')
  expect(popup.style.maxHeight).toBe('160px')
  trigger.getBoundingClientRect.mockReturnValue({ bottom: 30, right: 10 })
  fireEvent.scroll(document)
  expect(popup.style.top).toBe('38px')
  expect(popup.style.left).toBe('16px')
  fireEvent.click(trigger)
  vi.stubGlobal('innerWidth', 300)
  fireEvent.click(trigger)
  expect(document.getElementById('exchange-selector-options').style.width).toBe('268px')
})

it('tracks visual viewport changes, including zoom and viewport panning', () => {
  const viewport = Object.assign(new EventTarget(), { width: 640, height: 360, offsetLeft: 20, offsetTop: 40 })
  vi.stubGlobal('visualViewport', viewport)
  const { popup } = setup()
  expect(popup.style.left).toBe('36px')
  expect(popup.style.maxHeight).toBe('223px')
  viewport.height = 200
  viewport.offsetTop = 80
  fireEvent(viewport, new Event('resize'))
  expect(popup.style.top).toBe('104px')
  expect(popup.style.maxHeight).toBe('160px')
  viewport.offsetLeft = 70
  fireEvent(viewport, new Event('scroll'))
  expect(popup.style.left).toBe('86px')
})

it('restores focus on Escape and leaves outside focus alone on pointer dismissal', () => {
  render(<>
    <ExchangeSelector currentExchange="coinbase" currentPair="BTC-USD"
      exchanges={[{ name: 'coinbase', pair: 'BTC-USD' }]} onChange={() => {}} />
    <button type="button">Outside</button>
  </>)
  const trigger = screen.getByRole('button', { name: /BTC-USD/ })
  fireEvent.click(trigger)
  const options = document.getElementById(trigger.getAttribute('aria-controls'))
  expect(options).toBeTruthy()
  expect(trigger.getAttribute('aria-expanded')).toBe('true')

  options.querySelector('button').focus()
  expect(fireEvent.keyDown(document.activeElement, { key: 'Escape' })).toBe(false)
  expect(trigger.getAttribute('aria-expanded')).toBe('false')
  expect(document.activeElement).toBe(trigger)

  fireEvent.click(trigger)
  const outside = screen.getByRole('button', { name: 'Outside' })
  outside.focus()
  fireEvent.click(outside)
  expect(trigger.getAttribute('aria-expanded')).toBe('false')
  expect(document.activeElement).toBe(outside)
})

it('dismisses the dropdown on focusout when focus moves outside .exchange-selector without stealing focus', () => {
  render(<>
    <ExchangeSelector
      currentExchange="coinbase"
      currentPair="BTC-USD"
      exchanges={[{ name: 'coinbase', pair: 'BTC-USD' }]}
      onChange={() => {}}
      onAddFund={() => {}}
      onRefresh={() => {}}
    />
    <button type="button">Next page control</button>
  </>)
  const trigger = screen.getByRole('button', { name: /BTC-USD/ })
  const nextControl = screen.getByRole('button', { name: 'Next page control' })

  fireEvent.click(trigger)
  const addFund = screen.getByRole('button', { name: 'Add Fund' })
  const refresh = screen.getByRole('button', { name: 'Refresh Exchanges' })

  // Moving focus between controls inside .exchange-selector keeps the panel open.
  addFund.focus()
  fireEvent.blur(addFund, { relatedTarget: refresh })
  refresh.focus()
  expect(document.getElementById('exchange-selector-options')).toBeTruthy()
  expect(trigger.getAttribute('aria-expanded')).toBe('true')

  // Moving focus to a control outside .exchange-selector closes the panel and preserves the new focus target.
  fireEvent.blur(refresh, { relatedTarget: nextControl })
  nextControl.focus()
  expect(document.getElementById('exchange-selector-options')).toBeNull()
  expect(trigger.getAttribute('aria-expanded')).toBe('false')
  expect(document.activeElement).toBe(nextControl)
})
