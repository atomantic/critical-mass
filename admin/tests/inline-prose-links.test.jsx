import React from 'react'
import { describe, expect, it } from 'vitest'
import { act, render, screen } from '@testing-library/react'
import { renderWithToasts } from './renderWithToasts'
import NotificationsConfig from '../src/components/NotificationsConfig'
import PositionCoverageBanner from '../src/components/regime/PositionCoverageBanner'
import { BrowserRouter } from '../src/lib/router'
import { mockApi } from './fixtures/vitestApi'

describe('inline prose link underlines', () => {
  it('renders persistent underlines on @BotFather and @userinfobot links in NotificationsConfig', async () => {
    mockApi({
      'GET /api/notifications/config': {
        enabled: false,
        telegram: { botToken: '', chatId: '' },
        events: {},
        rateLimitMs: 5000,
        dailySummaryHour: 8,
        quietHours: { enabled: false, start: 23, end: 7 },
      },
      'GET /api/notifications/stats': {
        sent: 0,
        errors: 0,
        queueDepth: 0,
        isRunning: false,
        lastSentAt: null,
      },
    })
    await act(async () => { renderWithToasts(<NotificationsConfig />) })

    const botFather = screen.getByRole('link', { name: '@BotFather' })
    const userInfoBot = screen.getByRole('link', { name: '@userinfobot' })

    for (const link of [botFather, userInfoBot]) {
      expect(link.classList.contains('underline')).toBe(true)
      expect(link.classList.contains('underline-offset-2')).toBe(true)
      expect(link.getAttribute('target')).toBe('_blank')
      expect(link.getAttribute('rel')).toBe('noreferrer')
    }
  })

  it('renders a persistent underline on Review in Manual Trades in PositionCoverageBanner', () => {
    render(
      <BrowserRouter>
        <PositionCoverageBanner
          coverage={{ hasLedgerGap: false }}
          fillDrift={{
            checkedAt: Date.now(),
            own: { orders: 2, orderIds: ['ord-1', 'ord-2'] },
          }}
          asset="BTC"
          exchange="coinbase"
          pair="BTC-USDC"
        />
      </BrowserRouter>,
    )

    const link = screen.getByRole('link', { name: 'Review in Manual Trades' })
    expect(link.getAttribute('href')).toBe('/coinbase/BTC-USDC/transactions')
    expect(link.classList.contains('underline')).toBe(true)
    expect(link.classList.contains('underline-offset-2')).toBe(true)
    expect(link.classList.contains('hover:underline')).toBe(false)
    expect(link.classList.contains('hover:text-blue-200')).toBe(true)
  })
})
