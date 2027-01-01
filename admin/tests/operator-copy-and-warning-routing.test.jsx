import React from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { BrowserRouter } from '../src/lib/router'
import App from '../src/App'
import PlacementIntentsPanel from '../src/components/regime/PlacementIntentsPanel'
import SignalBanner from '../src/components/updown/SignalBanner'
import FundLifecycleDialogs from '../src/components/shell/FundLifecycleDialogs'
import {
  formatHttpStatusError,
  formatOperatorAction,
  formatOperatorError,
  formatOperatorErrorText,
  formatOperatorReason,
  formatRegimeHealthToast,
  isTransportError,
  scrubOperatorErrorText,
} from '../src/utils/formatOperatorError.mjs'
import { formatDroppedFieldLabel, formatLayoutConflictSummary } from '../src/utils/backupCompatibilityFormat.mjs'
import { describeMutationFailure } from '../src/utils/apiClient'
import { isBackgroundSystemWarning, tradeEventToToast } from '../src/utils/tradeEventToToast.mjs'
import { fakeRealtime } from './fixtures/fakeRealtime'
import { jsonReply, mockApi } from './fixtures/vitestApi'

vi.mock('../src/components/sentinel/AlertBanner', () => ({ default: () => null }))

let socket
beforeEach(() => {
  socket = fakeRealtime({ shared: true, startConnected: true })
})

describe('formatOperatorError, formatOperatorReason, and formatOperatorAction', () => {
  it('translates Engine <exchange> is disconnected transport errors cleanly', () => {
    expect(isTransportError('Engine coinbase is disconnected')).toBe(true)
    const parsed = formatOperatorError('Engine coinbase is disconnected')
    expect(parsed.headline).toBe('Coinbase engine is offline')
    expect(parsed.technicalDetail).toBe('Engine coinbase is disconnected')
    expect(parsed.isTransport).toBe(true)

    const formatted = formatOperatorErrorText('Scheduled backup failed 1 time(s): Engine coinbase is disconnected. Next retry in 5 min.')
    expect(formatted).toBe('Scheduled backup failed 1 time(s): Coinbase engine is offline. Next retry in 5 min.')
    expect(formatted).not.toContain('Engine coinbase is disconnected')
  })

  it('scrubs fabricated authorization, secret, password, URL userinfo, and proxy token fields across summaries and technical details', () => {
    const proxyPayload = [
      'Upstream 502 from https://ops:fab-url-pass@proxy.internal/api?api_key=fab-query-key-111&ok=1',
      'Authorization: Bearer fab-bearer-222',
      'Proxy-Authorization: Basic ZmFiLWJhc2ljLTMzMw==',
      '{"password": "fab-json-pass-444", "api_secret": "fab-json-secret-555", "token": "fab-json-tok-666"}',
      'X-Operator-Bootstrap: fab-boot-777; secret=fab-kv-secret-888; sk-fabopenai1234567890',
      '    at ProxyClient.request (/app/src/proxy.js:42:13)',
    ].join('\n')

    const scrubbed = scrubOperatorErrorText(proxyPayload)
    for (const leaked of [
      'fab-url-pass',
      'fab-query-key-111',
      'fab-bearer-222',
      'ZmFiLWJhc2ljLTMzMw==',
      'fab-json-pass-444',
      'fab-json-secret-555',
      'fab-json-tok-666',
      'fab-boot-777',
      'fab-kv-secret-888',
      'sk-fabopenai1234567890',
      'ProxyClient.request',
    ]) {
      expect(scrubbed).not.toContain(leaked)
    }
    expect(scrubbed).toContain('https://[REDACTED]@proxy.internal/api?api_key=[REDACTED]&ok=1')
    expect(scrubbed).toContain('Authorization: Bearer [REDACTED]')
    expect(scrubbed).toContain('Proxy-Authorization: Basic [REDACTED]')
    expect(scrubbed).toContain('"password": "[REDACTED]"')
    expect(scrubbed).toContain('"api_secret": "[REDACTED]"')
    expect(scrubbed).toContain('X-Operator-Bootstrap: [REDACTED]')

    // formatOperatorError and formatOperatorErrorText also scrub both summary and technicalDetail
    const structured = formatOperatorError(`Engine error: Authorization: Bearer fab-bearer-999 secret=fab-sec-999`, { exchange: 'coinbase' })
    expect(structured.summary).toContain('Bearer [REDACTED]')
    expect(structured.summary).toContain('secret=[REDACTED]')
    expect(structured.summary).not.toContain('fab-bearer-999')
    expect(structured.summary).not.toContain('fab-sec-999')

    const unknownStructured = formatOperatorError('Proxy 502: password=fab-pw-999', { exchange: 'coinbase' })
    expect(unknownStructured.technicalDetail).toContain('password=[REDACTED]')
    expect(unknownStructured.technicalDetail).not.toContain('fab-pw-999')

    // Legitimate operator copy without secret key-value assignments is preserved verbatim
    expect(scrubOperatorErrorText('That password was not accepted.')).toBe('That password was not accepted.')
    expect(scrubOperatorErrorText('API key denied — trading paused')).toBe('API key denied — trading paused')
    expect(scrubOperatorErrorText('Token expired')).toBe('Token expired')
  })

  it('strips complete Cookie/Set-Cookie headers and multiline or truncated private-key PEM blocks before generic redaction', () => {
    const payload = [
      'Upstream 403 from proxy',
      'Cookie: cm_session=fab-cookie-first-111; cm_csrf=fab-cookie-second-222; extra=fab-cookie-third-333',
      'Set-Cookie: cm_session=fab-setcookie-444; Path=/; HttpOnly; SameSite=Strict',
      '{"Cookie": "a=fab-json-cookie-1; b=fab-json-cookie-2", "Set-Cookie": "c=fab-json-setcookie-3; HttpOnly", "status": 403}',
      '-----BEGIN EC PRIVATE KEY-----',
      'MHcCAQEEIFabricatedEcPrivateKeyBodyLine1',
      'FabricatedEcPrivateKeyBodyLine2==',
      '-----END EC PRIVATE KEY-----',
      '-----BEGIN RSA PRIVATE KEY-----',
      'MIIEowIBAAKCAQEAfabricatedRsaKeyLine1',
      '-----END RSA PRIVATE KEY-----',
      'Tail diagnostics preserved',
    ].join('\n')

    const scrubbed = scrubOperatorErrorText(payload)
    for (const leaked of [
      'fab-cookie-first-111',
      'fab-cookie-second-222',
      'fab-cookie-third-333',
      'fab-setcookie-444',
      'fab-json-cookie-1',
      'fab-json-cookie-2',
      'fab-json-setcookie-3',
      'MHcCAQEEIFabricatedEcPrivateKeyBodyLine1',
      'FabricatedEcPrivateKeyBodyLine2==',
      'MIIEowIBAAKCAQEAfabricatedRsaKeyLine1',
      'BEGIN EC PRIVATE KEY',
      'END EC PRIVATE KEY',
      'BEGIN RSA PRIVATE KEY',
      'END RSA PRIVATE KEY',
    ]) {
      expect(scrubbed).not.toContain(leaked)
    }
    expect(scrubbed).toContain('Cookie: [REDACTED]')
    expect(scrubbed).toContain('Set-Cookie: [REDACTED]')
    expect(scrubbed).toContain('"Cookie": "[REDACTED]"')
    expect(scrubbed).toContain('"Set-Cookie": "[REDACTED]"')
    expect(scrubbed).toContain('"status": 403')
    expect(scrubbed).toContain('Tail diagnostics preserved')

    // Truncated PEM private-key blocks without an END marker are also stripped completely
    const truncated = scrubOperatorErrorText('Key load failed:\n-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw')
    expect(truncated).toBe('Key load failed:\n[REDACTED]')
    expect(truncated).not.toContain('MIIEvQIBADAN')

    // Prose mentioning cookie without header/assignment syntax is preserved
    expect(scrubOperatorErrorText('Session cookie expired. Sign in again.')).toBe('Session cookie expired. Sign in again.')
  })

  it('redacts quoted Set-Cookie/Cookie header arrays and folded RFC 7230 continuations across scrubber and expanded TechnicalDetails', () => {
    const jsonSetCookieArray = JSON.stringify({
      headers: {
        'set-cookie': [
          'session=synthetic-first-value; HttpOnly',
          'csrf=synthetic-second-value; Secure',
        ],
        'x-status': '502',
      },
    })
    const scrubbedJson = scrubOperatorErrorText(jsonSetCookieArray)
    expect(scrubbedJson).not.toContain('synthetic-first-value')
    expect(scrubbedJson).not.toContain('synthetic-second-value')
    expect(scrubbedJson).toBe('{"headers":{"set-cookie":["[REDACTED]"],"x-status":"502"}}')
    // Idempotent across repeated scrubbing calls
    expect(scrubOperatorErrorText(scrubbedJson)).toBe(scrubbedJson)

    // Pretty-printed multiline array, single-quoted util.inspect style, unquoted key array, and truncated array
    const multilineArray = JSON.stringify({
      headers: {
        'Set-Cookie': ['session=synthetic-ml-1; Path=/', 'csrf=synthetic-ml-2; Secure'],
      },
    }, null, 2)
    const scrubbedMultiline = scrubOperatorErrorText(multilineArray)
    expect(scrubbedMultiline).not.toContain('synthetic-ml-1')
    expect(scrubbedMultiline).not.toContain('synthetic-ml-2')
    expect(scrubbedMultiline).toContain('"Set-Cookie": ["[REDACTED]"]')

    const inspectArray = "{ headers: { 'set-cookie': [ 'session=synthetic-inspect-1; HttpOnly', 'csrf=synthetic-inspect-2' ], host: 'proxy.internal' } }"
    const scrubbedInspect = scrubOperatorErrorText(inspectArray)
    expect(scrubbedInspect).not.toContain('synthetic-inspect-1')
    expect(scrubbedInspect).not.toContain('synthetic-inspect-2')
    expect(scrubbedInspect).toContain("'set-cookie': [\"[REDACTED]\"]")
    expect(scrubbedInspect).toContain("host: 'proxy.internal'")

    const unquotedArray = 'set-cookie: ["session=synthetic-unq-1", "csrf=synthetic-unq-2"], status: 502'
    const scrubbedUnquoted = scrubOperatorErrorText(unquotedArray)
    expect(scrubbedUnquoted).not.toContain('synthetic-unq-1')
    expect(scrubbedUnquoted).not.toContain('synthetic-unq-2')
    expect(scrubbedUnquoted).toBe('set-cookie: ["[REDACTED]"], status: 502')
    expect(scrubOperatorErrorText(scrubbedUnquoted)).toBe(scrubbedUnquoted)

    const truncatedArray = '{"headers":{"set-cookie":["session=synthetic-trunc-1; HttpOnly","csrf=synthetic-trunc-2'
    const scrubbedTruncated = scrubOperatorErrorText(truncatedArray)
    expect(scrubbedTruncated).not.toContain('synthetic-trunc-1')
    expect(scrubbedTruncated).not.toContain('synthetic-trunc-2')
    expect(scrubbedTruncated).toBe('{"headers":{"set-cookie":["[REDACTED]"]')

    // Folded Cookie and Set-Cookie headers (CRLF/LF + SP/HTAB, leading-fold, and escaped-newline folds)
    const foldedHeaders = [
      'Upstream 502',
      'Cookie: session=synthetic-fold-first;',
      '  csrf=synthetic-fold-second;',
      '\tthird=synthetic-fold-third',
      'Set-Cookie:',
      '  lead=synthetic-lead-fold-1; HttpOnly',
      '  second=synthetic-lead-fold-2; Secure',
      'X-Request-Id: req-keep-123',
    ].join('\r\n')
    const scrubbedFolded = scrubOperatorErrorText(foldedHeaders)
    for (const leaked of [
      'synthetic-fold-first',
      'synthetic-fold-second',
      'synthetic-fold-third',
      'synthetic-lead-fold-1',
      'synthetic-lead-fold-2',
    ]) {
      expect(scrubbedFolded).not.toContain(leaked)
    }
    expect(scrubbedFolded).toContain('Cookie: [REDACTED]')
    expect(scrubbedFolded).toContain('Set-Cookie:[REDACTED]')
    expect(scrubbedFolded).toContain('X-Request-Id: req-keep-123')
    expect(scrubOperatorErrorText(scrubbedFolded)).toBe(scrubbedFolded)

    const escapedFolded = 'Cookie: session=synthetic-esc-1;\\r\\n csrf=synthetic-esc-2\\r\\nHost: proxy.internal'
    const scrubbedEscaped = scrubOperatorErrorText(escapedFolded)
    expect(scrubbedEscaped).not.toContain('synthetic-esc-1')
    expect(scrubbedEscaped).not.toContain('synthetic-esc-2')
    expect(scrubbedEscaped).toBe('Cookie: [REDACTED]\\r\\nHost: proxy.internal')
  })

  it('translates known backend reason tokens and humanizes unknown underscore/kebab tokens safely', () => {
    expect(formatOperatorReason('ipc-timeout')).toBe('did not respond in time')
    expect(formatOperatorReason('no-ack')).toBe('did not confirm shutdown')
    expect(formatOperatorReason('pending-writes-in-flight')).toBe('still writing data')
    expect(formatOperatorReason('ema-bearish')).toBe('1h EMA trend is bearish')
    expect(formatOperatorReason('macd-obv-bearish')).toBe('15m/1h momentum and volume are bearish')
    expect(formatOperatorReason('insufficient-data')).toBe('not enough candle history')
    expect(formatOperatorReason('knock_out_floor')).toBe('KO floor')
    expect(formatOperatorReason('knock_out_ceiling')).toBe('KO ceiling')
    expect(formatOperatorReason('venue_disabled')).toBe('venue disabled')
    expect(formatOperatorReason('monitor_stopped')).toBe('monitor stopped')
    expect(formatOperatorReason('cancel_unconfirmed')).toBe('order cancellation not confirmed')

    // Unknown tokens degrade gracefully to readable humanized text
    expect(formatOperatorReason('custom_backend_reason')).toBe('custom backend reason')
    expect(formatOperatorReason('exchange-rate-limit')).toBe('exchange rate limit')

    // Plain sentences and embedded transport errors
    expect(formatOperatorReason('cooling down after exit (30 min)')).toBe('cooling down after exit (30 min)')
    expect(formatOperatorReason('IPC not connected (gemini)')).toContain('Gemini engine is offline')

    // Nullish/empty fallback
    expect(formatOperatorReason(null)).toBe('')
    expect(formatOperatorReason('', { fallback: 'unknown' })).toBe('unknown')
  })

  it('translates uppercase action enums and humanizes unknown action tokens', () => {
    expect(formatOperatorAction('ENTER')).toBe('Enter position')
    expect(formatOperatorAction('ADD')).toBe('Add to position')
    expect(formatOperatorAction('EXIT')).toBe('Exit position')
    expect(formatOperatorAction('HOLD')).toBe('Hold position')
    expect(formatOperatorAction('STAND_ASIDE')).toBe('Stand aside')
    expect(formatOperatorAction('CHECK_APP')).toBe('Check app')
    expect(formatOperatorAction('STALE')).toBe('Waiting for fresh data')
    expect(formatOperatorAction('FORCE_CLOSE')).toBe('Force close')
    expect(formatOperatorAction(null)).toBe('')
  })

  it('formats HTTP status failures into plain language without raw HTTP codes', () => {
    for (const status of [0, 200, 400, 401, 403, 404, 408, 409, 429, 500, 502, 503, 504]) {
      const msg = formatHttpStatusError(status)
      expect(msg.length).toBeGreaterThan(10)
      expect(msg).not.toMatch(/HTTP\s+\d+/)
    }
    expect(formatHttpStatusError(503, { prefix: 'Failed to load backups' })).toBe(
      'Failed to load backups: the server is temporarily unavailable. Wait a moment and try again.',
    )
    expect(formatHttpStatusError(429, { prefix: 'Sign-in failed' })).toBe(
      'Sign-in failed: too many requests were sent. Wait a moment and try again.',
    )
    expect(formatHttpStatusError(500, { prefix: 'Presets unavailable' })).toBe(
      'Presets unavailable: the server encountered an internal error. Try again or check the engine logs.',
    )
  })

  it('advises refreshing status before retrying ambiguous mutation statuses (0, 408, 500, 502, 503, 504)', () => {
    for (const status of [0, 408, 500, 502, 503, 504]) {
      const msg = formatHttpStatusError(status, { mutation: true })
      expect(msg).toMatch(/refresh status\b.*\bbefore retrying/i)
      expect(msg).not.toMatch(/wait a moment and try again/i)
      expect(msg).not.toMatch(/HTTP\s+\d+/)
    }
    // Definite 4xx rejections keep standard retry/fix advice even for mutations
    expect(formatHttpStatusError(400, { mutation: true })).toBe(
      'The server rejected the request. Check your input and try again.',
    )
    expect(formatHttpStatusError(429, { mutation: true })).toBe(
      'Too many requests were sent. Wait a moment and try again.',
    )
  })

  it('translates regime:health mode enums into plain-language toast titles', () => {
    expect(formatRegimeHealthToast('SAFE')).toEqual({
      type: 'warning',
      title: 'Safe mode active — new entries paused',
    })
    expect(formatRegimeHealthToast('ACTIVE')).toEqual({
      type: 'success',
      title: 'Trading health restored',
    })
    expect(formatRegimeHealthToast('AUTH_DENIED')).toEqual({
      type: 'error',
      title: 'API key denied — trading paused',
    })
    expect(formatRegimeHealthToast('AUTH_DENIED', { denialScope: 'orders' })).toEqual({
      type: 'error',
      title: 'Exchange refusing new orders — trading paused',
    })
    expect(formatRegimeHealthToast('UNKNOWN')).toBeNull()
  })

  it('translates raw exchange API HTTP errors into plain-language guidance', () => {
    expect(formatOperatorErrorText('Coinbase API 401: Unauthorized', { exchange: 'coinbase' })).toBe(
      'Coinbase could not verify these credentials. Check that the ECDSA private key matches your API key name and has account read permissions.',
    )
    expect(formatOperatorErrorText('Gemini API 400: Bad Request (InvalidSignature)', { exchange: 'gemini' })).toBe(
      'Gemini could not verify these credentials. Check your API key, secret, and account permissions.',
    )
    expect(formatOperatorErrorText('Crypto.com API 429: Too Many Requests', { exchange: 'cryptocom' })).toBe(
      'Crypto.com rate-limited the request. Wait a moment and try again.',
    )
    expect(formatOperatorErrorText('Coinbase API 503: Service Unavailable', { exchange: 'coinbase' })).toBe(
      'Coinbase is temporarily unavailable.',
    )
    expect(formatOperatorErrorText('Coinbase API 503: Service Unavailable', { exchange: 'coinbase', allowRetry: true })).toBe(
      'Coinbase is temporarily unavailable. Wait a moment and try again.',
    )
  })

  it('preserves refresh-before-retry guidance without contradictory retry advice when describeMutationFailure formats exchange 5xx errors', () => {
    const message = describeMutationFailure(
      { status: 503, error: 'Gemini API 503: Service Unavailable' },
      'Failed',
      { exchange: 'gemini' },
    )
    expect(message).toBe(
      'Gemini is temporarily unavailable. The request may have been applied; refresh status before retrying.',
    )
    expect(message).not.toMatch(/wait a moment and try again/i)
    expect(message).not.toContain('Gemini API 503')

    // Even if a caller passes allowRetry: true, mutation failures never emit blind retry advice
    const guarded = describeMutationFailure(
      { status: 502, error: 'Coinbase API 502: Bad Gateway' },
      'Failed',
      { exchange: 'coinbase', allowRetry: true },
    )
    expect(guarded).toBe(
      'Coinbase is temporarily unavailable. The request may have been applied; refresh status before retrying.',
    )
    expect(guarded).not.toMatch(/wait a moment and try again/i)
  })

  it('humanizes known and unknown backup droppedFields and layoutConflicts safely', () => {
    expect(formatDroppedFieldLabel('global.aggressivenessPresets')).toBe('Global aggressiveness presets')
    expect(formatDroppedFieldLabel('global.smartRouter')).toBe('Global smart router')
    expect(formatDroppedFieldLabel('coinbase/BTC-USDC.regime.maxCycleBuys')).toBe('Coinbase BTC-USDC strategy: max cycle buys')
    expect(formatDroppedFieldLabel('cryptocom/ETH-USD.new_feature_flag')).toBe('Crypto.com ETH-USD: new feature flag')
    expect(formatDroppedFieldLabel('futureSection.nestedKey')).toBe('Future section: nested key')

    expect(formatLayoutConflictSummary({ artifact: 'fill-ledger.json', existing: 'coinbase/BTC-USDC/fill-ledger.json' })).toBe(
      'conflicting fill ledger for Coinbase BTC-USDC',
    )
    expect(formatLayoutConflictSummary({ artifact: 'custom_cache.json', existing: 'gemini/custom_cache.json' })).toBe(
      'conflicting custom cache for Gemini',
    )
  })
})

describe('scheduled backup retry warning routing on /backups', () => {
  it('routes scheduled backup retries to the non-blocking header warning instead of a red [system] Error toast', async () => {
    mockApi([
      'GET /api/exchanges',
      'GET /api/sentinel/status',
      'GET /api/legacy-dca',
      'GET /api/backups',
    ], async (url) => {
      if (url === '/api/exchanges') return jsonReply({ exchanges: [] })
      if (url === '/api/sentinel/status') return jsonReply({ criticalAlerts: 0, warningAlerts: 0 })
      if (url === '/api/legacy-dca') return jsonReply({ success: true, funds: [] })
      if (url === '/api/backups') {
        return jsonReply({
          config: { enabled: true, intervalMs: 24 * 60 * 60 * 1000, maxBackups: 7, fundStateIntervalMs: 3600000, fundStateMaxBackups: 24 },
          backups: [],
          fundStateBackups: [],
          schedulerStatus: {},
        })
      }
      return jsonReply({})
    })

    window.history.replaceState({}, '', '/backups')
    render(<BrowserRouter><App /></BrowserRouter>)
    await screen.findByRole('heading', { level: 1, name: 'Backups' })

    const retryEvent = {
      type: 'error',
      exchange: 'system',
      message: 'Scheduled backup failed 1 time(s): Engine coinbase is disconnected. Next retry in 5 min.',
      data: { kind: 'archive', failures: 1, error: 'Engine coinbase is disconnected' },
    }
    expect(isBackgroundSystemWarning(retryEvent)).toBe(true)
    expect(tradeEventToToast(retryEvent)).toMatchObject({
      type: 'warning',
      title: 'Scheduled backup warning',
      sticky: false,
    })

    act(() => {
      socket.emit('trade:event', retryEvent)
    })

    // No red [system] Error toast is pinned over /backups
    const toastStack = screen.getByTestId('toast-stack')
    expect(within(toastStack).queryByRole('alert')).toBeNull()
    expect(within(toastStack).queryByText(/\[system\] Error/)).toBeNull()

    // Non-blocking dismissible header warning appears with formatted exchange name
    const indicator = await screen.findByTestId('background-warning-indicator')
    expect(indicator.getAttribute('role')).toBe('status')
    expect(indicator.textContent).toContain('Coinbase engine is offline')
    expect(indicator.textContent).not.toContain('Engine coinbase is disconnected')

    fireEvent.click(within(indicator).getByRole('button', { name: 'Dismiss background status notice' }))
    expect(screen.queryByTestId('background-warning-indicator')).toBeNull()

    // A one-time retry-cap escalation (failures > 1) MUST remain a persistent high-severity error toast
    const escalationEvent = {
      type: 'error',
      exchange: 'system',
      message: 'Scheduled backup failed 5 time(s): Engine coinbase is disconnected. Next retry in 1440 min.',
      data: { kind: 'archive', failures: 5, error: 'Engine coinbase is disconnected' },
    }
    expect(isBackgroundSystemWarning(escalationEvent)).toBe(false)
    expect(tradeEventToToast(escalationEvent)).toMatchObject({
      type: 'error',
      title: '[system] Error',
    })

    act(() => {
      socket.emit('trade:event', escalationEvent)
    })

    const alertToast = await within(toastStack).findByRole('alert')
    expect(alertToast.textContent).toContain('[system] Error')
    expect(alertToast.textContent).toContain('Scheduled backup failed 5 time(s): Coinbase engine is offline')
    expect(alertToast.textContent).not.toContain('Engine coinbase is disconnected')
  })

  it('auto-dismisses first routine archive retry on fund routes while keeping capped escalation persistent across toast expiration and navigation', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      mockApi([
        'GET /api/exchanges',
        'GET /api/sentinel/status',
        'GET /api/legacy-dca',
        'GET /api/presets/aggressiveness',
        'GET /api/backups',
        'GET /api/coinbase/keys',
        'GET /api/coinbase/state?pair=BTC-USDC',
        'GET /api/coinbase/regime/status?pair=BTC-USDC',
        'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC',
        'GET /api/coinbase/regime/config?pair=BTC-USDC',
        'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
        'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
        'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
      ], async (url) => {
        if (url.includes('/regime/manual-trades')) return jsonReply({ success: true, trades: [] })
        if (url === '/api/exchanges') return jsonReply({ exchanges: [{ name: 'coinbase', pair: 'BTC-USDC', productId: 'BTC-USDC' }] })
        if (url === '/api/sentinel/status') return jsonReply({ criticalAlerts: 0, warningAlerts: 0 })
        if (url === '/api/legacy-dca') return jsonReply({ success: true, funds: [] })
        if (url === '/api/backups') {
          return jsonReply({
            config: { enabled: true, intervalMs: 24 * 60 * 60 * 1000, maxBackups: 7, fundStateIntervalMs: 3600000, fundStateMaxBackups: 24 },
            backups: [],
            fundStateBackups: [],
            schedulerStatus: {},
          })
        }
        if (url === '/api/coinbase/keys') return jsonReply({ configured: true })
        if (url.includes('/api/coinbase/state')) return jsonReply({ orders: [] })
        if (url.includes('/presets/aggressiveness')) return jsonReply({ presets: {} })
        if (url.includes('/regime/status')) {
          return jsonReply({
            status: { isRunning: true, health: { mode: 'ACTIVE' }, regime: { mode: 'HARVEST' }, market: { lastPrice: 64000 }, position: { cycleBuys: 0, totalAsset: 0 }, pendingOrders: [], lifecycle: { lifecycle: 'active' } },
          })
        }
        if (url.includes('/regime/config')) return jsonReply({ config: { productId: 'BTC-USDC', maxCycleBuys: 3 } })
        if (url.includes('/regime/fills/cycles')) return jsonReply({ detailFills: [], fillCount: 0, fillCycleGroups: [] })
        return jsonReply({})
      })

      window.history.replaceState({}, '', '/coinbase/BTC-USDC')
      render(<BrowserRouter><App /></BrowserRouter>)
      await screen.findByRole('heading', { level: 1, name: 'Fund Dashboard' })

      const toastStack = screen.getByTestId('toast-stack')

      // First routine retry (atCap: false) on a fund route shows an auto-dismissing warning toast
      // for both archive and fundState
      for (const [kind, label, title] of [
        ['archive', 'Scheduled backup', 'Scheduled backup warning'],
        ['fundState', 'Fund-state snapshot', 'Background snapshot warning'],
      ]) {
        act(() => {
          socket.emit('trade:event', {
            type: 'error',
            exchange: 'system',
            message: `${label} failed 1 time(s): Engine coinbase is disconnected. Next retry in 5 min.`,
            data: { kind, failures: 1, error: 'Engine coinbase is disconnected', atCap: false },
          })
        })
        const warningToast = await within(toastStack).findByRole('alert')
        expect(warningToast.textContent).toContain(title)
        expect(warningToast.textContent).toContain('Coinbase engine is offline')
        expect(warningToast.className).toContain('bg-yellow-900/90')

        act(() => {
          vi.advanceTimersByTime(10000)
        })
        expect(within(toastStack).queryByRole('alert')).toBeNull()
      }

      // At the supported 5-minute minimum interval (300,000ms === FAILURE_RETRY_MS),
      // failure #1 is already at cap (atCap: true) for both archive and fundState.
      // Verify both stay persistent on the fund route across toast expiration instead of auto-dismissing.
      for (const [kind, label] of [['archive', 'Scheduled backup'], ['fundState', 'Fund-state snapshot']]) {
        act(() => {
          socket.emit('trade:event', {
            type: 'error',
            exchange: 'system',
            message: `${label} failed 1 time(s): disk full. Next retry in 5 min.`,
            data: { kind, failures: 1, error: 'disk full', atCap: true },
          })
        })
        const capOnFirstAlert = await within(toastStack).findByRole('alert')
        expect(capOnFirstAlert.textContent).toContain('[system] Error')
        expect(capOnFirstAlert.textContent).toContain(`${label} failed 1 time(s): disk full`)
        expect(capOnFirstAlert.className).toContain('bg-red-900/90')

        act(() => {
          vi.advanceTimersByTime(20000)
        })
        expect(within(toastStack).getByRole('alert').textContent).toContain(`${label} failed 1 time(s): disk full`)

        fireEvent.click(within(toastStack).getByRole('button', { name: 'Dismiss notification' }))
        expect(within(toastStack).queryByRole('alert')).toBeNull()
      }

      // Capped escalation on a fund route MUST stay pinned and NOT auto-dismiss
      act(() => {
        socket.emit('trade:event', {
          type: 'error',
          exchange: 'system',
          message: 'Scheduled backup failed 5 time(s): disk full. Next retry in 1440 min.',
          data: { kind: 'archive', failures: 5, error: 'disk full', atCap: true },
        })
      })
      const persistentAlert = await within(toastStack).findByRole('alert')
      expect(persistentAlert.textContent).toContain('[system] Error')
      expect(persistentAlert.textContent).toContain('Scheduled backup failed 5 time(s): disk full')
      expect(persistentAlert.className).toContain('bg-red-900/90')

      // Remains visible after toast expiration on the fund route
      act(() => {
        vi.advanceTimersByTime(20000)
      })
      expect(within(toastStack).getByRole('alert').textContent).toContain('Scheduled backup failed 5 time(s): disk full')

      // Remains visible across route navigation until explicitly dismissed
      const backupsLinks = screen.getAllByRole('link', { name: 'Backups' })
      fireEvent.click(backupsLinks[0])
      await screen.findByRole('heading', { level: 1, name: 'Backups' })
      const alertAfterNav = within(toastStack).getByRole('alert')
      expect(alertAfterNav.textContent).toContain('Scheduled backup failed 5 time(s): disk full')

      fireEvent.click(within(alertAfterNav).getByRole('button', { name: 'Dismiss notification' }))
      expect(within(toastStack).queryByRole('alert')).toBeNull()

      // On global /backups route, 5-minute minimum cap-on-first-failure (atCap: true)
      // also raises a persistent error toast instead of routing to the header strip
      for (const [kind, label] of [['archive', 'Scheduled backup'], ['fundState', 'Fund-state snapshot']]) {
        act(() => {
          socket.emit('trade:event', {
            type: 'error',
            exchange: 'system',
            message: `${label} failed 1 time(s): disk full. Next retry in 5 min.`,
            data: { kind, failures: 1, error: 'disk full', atCap: true },
          })
        })
        const globalCapAlert = await within(toastStack).findByRole('alert')
        expect(globalCapAlert.textContent).toContain('[system] Error')
        expect(globalCapAlert.textContent).toContain(`${label} failed 1 time(s): disk full`)
        expect(screen.queryByTestId('background-warning-indicator')).toBeNull()

        fireEvent.click(within(globalCapAlert).getByRole('button', { name: 'Dismiss notification' }))
        expect(within(toastStack).queryByRole('alert')).toBeNull()
      }
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('operational views translate raw tokens and hide host paths behind disclosures', () => {
  it('PlacementIntentsPanel formats raw intent.reason tokens instead of displaying underscore identifiers', () => {
    render(
      <PlacementIntentsPanel
        placementIntents={[{
          id: 'intent-1',
          status: 'unresolved',
          needsAttention: true,
          action: 'buy',
          side: 'buy',
          createdAt: Date.UTC(2026, 9, 20, 12, 0, 0),
          reason: 'exchange_timeout',
        }]}
        asset="BTC"
        exchange="coinbase"
        pairQuery=""
        addToast={vi.fn()}
        fetchStatus={vi.fn()}
        fetchFills={vi.fn()}
      />,
    )
    expect(screen.getByText(/exchange did not respond in time/)).toBeTruthy()
    expect(screen.queryByText(/exchange_timeout/)).toBeNull()
  })

  it('SignalBanner translates trendGate.reason inside the GATE CLOSED tooltip', () => {
    render(
      <SignalBanner
        signal={null}
        indicators={{
          type: 'NEUTRAL',
          action: 'HOLD',
          score: 12,
          confidence: 0.4,
          timeframes: {},
          trendGate: { open: false, reason: 'macd-obv-bearish' },
        }}
      />,
    )
    const tipButton = screen.getByRole('button', { name: 'Long gate closed details' })
    fireEvent.click(tipButton)
    expect(screen.getByRole('tooltip').textContent).toContain('15m/1h momentum and volume are bearish')
    expect(screen.getByRole('tooltip').textContent).not.toContain('macd-obv-bearish')
  })

  it('FundLifecycleDialogs hides the gateway data/{exchange}/{pair}/ path behind Technical details by default', () => {
    render(
      <FundLifecycleDialogs
        currentExchange="coinbase"
        currentPair="BTC-USDC"
        exchanges={[]}
        navigate={vi.fn()}
        addToast={vi.fn()}
        fetchExchanges={vi.fn()}
        addFundDialogOpen={false}
        setAddFundDialogOpen={vi.fn()}
        fundActions={{
          pendingAction: null,
          openDialog: 'remove',
          dialogError: '',
          closeFundReason: '',
          setCloseFundReason: vi.fn(),
          confirm: vi.fn(),
          cancel: vi.fn(),
        }}
      />,
    )
    const dialog = screen.getByRole('dialog')
    expect(dialog.textContent).toContain('move or archive its saved data on the gateway host')
    expect(dialog.textContent).not.toContain('data/coinbase/BTC-USDC/')

    const toggle = within(dialog).getByRole('button', { name: 'Technical details' })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(dialog.textContent).toContain('data/coinbase/BTC-USDC/')
  })
})
