import { useEffect } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import { renderWithToasts } from './renderWithToasts'
import { jsonReply, mockApi } from './fixtures/vitestApi'
import { useMutationLocks } from '../src/hooks/useMutationLocks'
import useRegimeDashboardActions from '../src/components/regime/useRegimeDashboardActions'
import ConfirmDialog from '../src/components/ui/ConfirmDialog'
import TpEditDialog from '../src/components/regime/TpEditDialog'
import BackupRestore from '../src/components/BackupRestore'
import AIProviders from '../src/components/ai/Providers'

describe('useMutationLocks', () => {
  it('blocks pre-render re-entry on the same key and always releases in finally on rejection', async () => {
    const { result } = renderHook(() => useMutationLocks())
    const deferred = Promise.withResolvers()
    const fn = vi.fn(() => deferred.promise)

    let firstPromise
    act(() => {
      firstPromise = result.current.runLocked('alpha', fn)
      // Synchronous second call before React commits state
      result.current.runLocked('alpha', fn)
    })

    expect(fn).toHaveBeenCalledTimes(1)
    expect(result.current.isLocked('alpha')).toBe(true)
    expect(result.current.isBusy('alpha')).toBe(true)
    expect(result.current.hasBusy()).toBe(true)

    await act(async () => {
      deferred.reject(new Error('boom'))
      await expect(firstPromise).rejects.toThrow('boom')
    })

    expect(result.current.isLocked('alpha')).toBe(false)
    expect(result.current.isBusy('alpha')).toBe(false)
    expect(result.current.hasBusy()).toBe(false)
  })
})

describe('useRegimeDashboardActions synchronous ref guards', () => {
  const setupActions = (routes) => {
    const api = mockApi(routes)
    const hook = renderHook(() => useRegimeDashboardActions({
      exchange: 'coinbase',
      pairQuery: '?pair=BTC-USD',
      addToast: vi.fn(),
      fetchStatus: vi.fn(),
      fetchConfig: vi.fn(),
      fetchFills: vi.fn(),
    }))
    return { api, hook }
  }

  it.each([
    ['handleRollUp', 'rollup-body', (a) => a.handleRollUp('b1')],
    ['handleCollapseAll', 'rollup-all', (a) => a.handleCollapseAll()],
    ['handleResetCycle', 'reset-cycle', (a) => a.handleResetCycle()],
    ['handleExecuteCancelLadder', 'cancel-ladder', (a) => a.handleExecuteCancelLadder()],
    ['handleResumeFromAuthDenied', 'resume', (a) => a.handleResumeFromAuthDenied()],
  ])('calling %s twice before a React re-render dispatches only one POST', async (_name, endpoint, invoke) => {
    const deferred = Promise.withResolvers()
    const path = `/api/coinbase/regime/${endpoint}?pair=BTC-USD`
    const { api, hook } = setupActions({
      [`POST ${path}`]: () => deferred.promise,
    })

    let p1, p2
    act(() => {
      p1 = invoke(hook.result.current)
      p2 = invoke(hook.result.current)
    })

    expect(api.calls).toHaveLength(1)

    await act(async () => {
      deferred.resolve(jsonReply({ success: true }))
      await Promise.all([p1, p2])
    })

    // Lock is released after completion so a subsequent call succeeds
    const secondDeferred = Promise.withResolvers()
    mockApi({ [`POST ${path}`]: () => secondDeferred.promise })
    let p3
    act(() => {
      p3 = invoke(hook.result.current)
    })
    await act(async () => {
      secondDeferred.resolve(jsonReply({ success: true }))
      await p3
    })
  })

  it('guards handleSetTp, handleClearManualTp, and handleSplitTp against pre-render re-entry', async () => {
    const setTpDeferred = Promise.withResolvers()
    const splitDeferred = Promise.withResolvers()
    const api = mockApi({
      'POST /api/coinbase/regime/set-body-tp?pair=BTC-USD': () => setTpDeferred.promise,
      'POST /api/coinbase/regime/clear-body-tp?pair=BTC-USD': () => jsonReply({ success: true }),
      'POST /api/coinbase/regime/split-body?pair=BTC-USD': () => splitDeferred.promise,
    })

    const { result } = renderHook(() => useRegimeDashboardActions({
      exchange: 'coinbase',
      pairQuery: '?pair=BTC-USD',
      addToast: vi.fn(),
      fetchStatus: vi.fn(),
      fetchConfig: vi.fn(),
      fetchFills: vi.fn(),
    }))

    act(() => {
      result.current.setTpEditModal({
        bodyId: 'b1',
        bodyLabel: '1',
        mode: 'pct',
        inputValue: '3.5',
        priceValue: '103.50',
        avgPrice: 100,
      })
      result.current.setSplitTp({ bodyId: 'b1', bodyLabel: '1' })
    })

    let tp1, tp2, clearAttempt, split1, split2
    act(() => {
      tp1 = result.current.handleSetTp('pct')
      tp2 = result.current.handleSetTp('pct')
      // Sharing the 'tp' lock also blocks handleClearManualTp while set-body-tp is in flight
      clearAttempt = result.current.handleClearManualTp()
      split1 = result.current.handleSplitTp(['o1'])
      split2 = result.current.handleSplitTp(['o1'])
    })

    const postPaths = api.calls.map(c => new URL(c.url).pathname)
    expect(postPaths.filter(p => p.endsWith('/set-body-tp'))).toHaveLength(1)
    expect(postPaths.filter(p => p.endsWith('/clear-body-tp'))).toHaveLength(0)
    expect(postPaths.filter(p => p.endsWith('/split-body'))).toHaveLength(1)
    expect(result.current.settingTp).toBe(true)
    expect(result.current.splittingTp).toBe(true)

    await act(async () => {
      setTpDeferred.resolve(jsonReply({ success: true }))
      splitDeferred.resolve(jsonReply({ success: true }))
      await Promise.all([tp1, tp2, clearAttempt, split1, split2])
    })

    expect(result.current.settingTp).toBe(false)
    expect(result.current.splittingTp).toBe(false)
  })
})

describe('ConfirmDialog internal synchronous ref guard', () => {
  it('blocks rapid double-clicks on Confirm while onConfirm promise is pending', async () => {
    const deferred = Promise.withResolvers()
    const onConfirm = vi.fn(() => deferred.promise)

    render(
      <ConfirmDialog
        title="Confirm Action"
        description="Proceed?"
        confirmLabel="Confirm"
        busyLabel="Working…"
        onConfirm={onConfirm}
        onClose={vi.fn()}
      />,
    )

    const confirmButton = screen.getByRole('button', { name: 'Confirm' })
    fireEvent.click(confirmButton)
    fireEvent.click(confirmButton)

    expect(onConfirm).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: 'Working…' }).getAttribute('aria-disabled')).toBe('true')
    expect(screen.getByRole('button', { name: 'Cancel' }).disabled).toBe(true)

    await act(async () => {
      deferred.resolve()
      await deferred.promise
    })

    expect(screen.getByRole('button', { name: 'Confirm' }).disabled).toBe(false)
  })
})

describe('TpEditDialog busy and repeated Enter guards', () => {
  it('locks the input, mode buttons, checkbox, and submission while busy and sends one request on rapid Enter presses', async () => {
    const deferred = Promise.withResolvers()
    const api = mockApi({
      'POST /api/coinbase/regime/set-body-tp?pair=BTC-USD': () => deferred.promise,
    })

    function Harness() {
      const actions = useRegimeDashboardActions({
        exchange: 'coinbase',
        pairQuery: '?pair=BTC-USD',
        addToast: vi.fn(),
        fetchStatus: vi.fn(),
        fetchConfig: vi.fn(),
        fetchFills: vi.fn(),
      })
      useEffect(() => {
        actions.setTpEditModal({
          bodyId: 'b1',
          bodyLabel: '1',
          mode: 'pct',
          inputValue: '4.0',
          priceValue: '104.00',
          avgPrice: 100,
          sellNow: false,
        })
      // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [])
      return (
        <TpEditDialog
          tp={actions.tpEditModal}
          setTp={actions.setTpEditModal}
          busy={actions.settingTp}
          error={actions.tpError}
          onSubmit={actions.handleSetTp}
          onClearManual={actions.handleClearManualTp}
        />
      )
    }

    render(<Harness />)
    const pctInput = await screen.findByLabelText('Take-profit % above avg cost')

    // Rapid Enter presses before React re-renders
    fireEvent.keyDown(pctInput, { key: 'Enter' })
    fireEvent.keyDown(pctInput, { key: 'Enter' })
    fireEvent.keyDown(pctInput, { key: 'Enter' })

    expect(api.calls).toHaveLength(1)
    expect(pctInput.disabled).toBe(false)
    expect(pctInput.readOnly).toBe(true)
    expect(screen.getByRole('button', { name: 'Percentage' }).disabled).toBe(true)
    expect(screen.getByRole('button', { name: 'Limit Price' }).disabled).toBe(true)
    expect(screen.getByRole('checkbox', { name: /Sell now if the market is already above this price/ }).disabled).toBe(true)
    const placing = screen.getByRole('button', { name: 'Placing...' })
    expect(placing.getAttribute('aria-disabled')).toBe('true')
    // Enter and clicks after the busy render send nothing more either.
    fireEvent.keyDown(pctInput, { key: 'Enter' })
    fireEvent.click(placing)
    expect(api.calls).toHaveLength(1)
    expect(screen.getByRole('button', { name: 'Cancel' }).disabled).toBe(true)

    await act(async () => {
      deferred.resolve(jsonReply({ success: true }))
    })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })
})

describe('BackupRestore shared cross-action locks and lock notice', () => {
  const listing = {
    config: { enabled: true, intervalMs: 24 * 60 * 60 * 1000 },
    backups: [
      { filename: 'backup-2026-12-27-0000.tar.gz', sizeBytes: 12_400_000, createdAt: '2026-12-27T00:00:00Z' },
    ],
    fundStateBackups: [
      {
        snapshotId: 'snap-1',
        sizeBytes: 148_000,
        createdAt: '2026-12-27T02:00:00Z',
        funds: [{ exchange: 'kraken', pair: 'BTC-USD', files: ['a.json'] }],
      },
      {
        snapshotId: 'snap-2',
        sizeBytes: 144_000,
        createdAt: '2026-12-27T01:00:00Z',
        funds: [{ exchange: 'kraken', pair: 'BTC-USD', files: ['a.json'] }],
      },
    ],
  }

  it('disables Create Full Archive, Snapshot All Funds, Restore Fund State, full-backup Restore, and Delete during fund-state restore and shows the inline lock notice', async () => {
    const restoreDeferred = Promise.withResolvers()
    const writes = []
    mockApi([
      'GET /api/backups',
      'GET /api/backups/fund-state/snap-1/kraken/BTC-USD/preview',
      'POST /api/backups',
      'POST /api/backups/fund-state',
      'POST /api/backups/fund-state/snap-1/kraken/BTC-USD/restore',
      'DELETE /api/backups/backup-2026-12-27-0000.tar.gz',
    ], async (url, options = {}) => {
      if (options.method && options.method !== 'GET') {
        writes.push({ url, method: options.method })
        return restoreDeferred.promise
      }
      if (String(url).endsWith('/preview')) {
        return jsonReply({
          success: true,
          restorable: true,
          blocked: null,
          placementIntentsCaptured: true,
          warnings: [],
          live: { fillCount: 1, newestFillAt: null, regimeMode: 'HARVEST', regimeAvailable: true, manualTradeCount: 0, manualTradeActiveCount: 0, placementIntentCount: 0, unavailableFiles: [] },
          snapshot: { fillCount: 1, newestFillAt: null, regimeMode: 'HARVEST', regimeAvailable: true, manualTradeCount: 0, manualTradeActiveCount: 0, placementIntentCount: 0, unavailableFiles: [] },
          diff: { totalFillsDelta: 0, fillsRolledBack: 0, fillsRestored: 0, newestFillAtLive: null, newestFillAtSnapshot: null, regimeModeChanged: false, manualTradeDelta: 0, placementIntentsAfterMerge: 0 },
          files: [],
        })
      }
      return jsonReply(listing)
    })

    renderWithToasts(<BackupRestore />)
    fireEvent.click(await screen.findByRole('button', { name: /snap-1/ }))
    fireEvent.click(screen.getByRole('button', { name: /snap-2/ }))
    const fundRestoreButtons = await screen.findAllByRole('button', { name: /^Restore fund state for/ })
    expect(fundRestoreButtons).toHaveLength(2)

    fireEvent.click(fundRestoreButtons[0])
    const dialog = screen.getByRole('dialog')
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Restore Fund State' }).disabled).toBe(false))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Restore Fund State' }))

    await waitFor(() => {
      expect(screen.getByText('Restore in progress — backup actions are temporarily locked')).toBeTruthy()
    })

    expect(screen.getByRole('button', { name: 'Create Full Archive' }).disabled).toBe(true)
    expect(screen.getByRole('button', { name: 'Snapshot All Funds' }).disabled).toBe(true)
    for (const btn of screen.getAllByRole('button', { name: /^Restore fund state for/ })) {
      expect(btn.disabled).toBe(true)
    }

    fireEvent.click(screen.getByRole('tab', { name: /Full Archives/ }))
    expect(screen.getByText('Restore in progress — backup actions are temporarily locked')).toBeTruthy()
    expect(screen.getByRole('button', { name: /^Restore backup-/ }).disabled).toBe(true)
    expect(screen.getByRole('button', { name: /^Delete backup-/ }).disabled).toBe(true)

    await act(async () => {
      restoreDeferred.resolve(jsonReply({ success: true, filesRestored: 1 }))
    })

    await waitFor(() => {
      expect(screen.queryByText('Restore in progress — backup actions are temporarily locked')).toBeNull()
    })
    expect(screen.getByRole('button', { name: 'Create Full Archive' }).disabled).toBe(false)
    expect(screen.getByRole('button', { name: /^Restore backup-/ }).disabled).toBe(false)
    expect(screen.getByRole('button', { name: /^Delete backup-/ }).disabled).toBe(false)
    expect(writes).toHaveLength(1)
  })

  it('guards Create Full Archive against rapid double-clicks and locks Snapshot All Funds and other backup controls until completion', async () => {
    const createDeferred = Promise.withResolvers()
    const writes = []
    mockApi([
      'GET /api/backups',
      'POST /api/backups',
    ], async (url, options = {}) => {
      if (options.method === 'POST') {
        writes.push(url)
        return createDeferred.promise
      }
      return jsonReply(listing)
    })

    renderWithToasts(<BackupRestore />)
    fireEvent.click(await screen.findByRole('button', { name: /snap-1/ }))
    fireEvent.click(screen.getByRole('button', { name: /snap-2/ }))
    const createBtn = await screen.findByRole('button', { name: 'Create Full Archive' })
    fireEvent.click(createBtn)
    fireEvent.click(createBtn)

    expect(writes).toHaveLength(1)
    expect(screen.getByText('Backup in progress — backup actions are temporarily locked')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Snapshot All Funds' }).disabled).toBe(true)
    for (const btn of screen.getAllByRole('button', { name: /^Restore fund state for/ })) {
      expect(btn.disabled).toBe(true)
    }

    fireEvent.click(screen.getByRole('tab', { name: /Full Archives/ }))
    expect(screen.getByText('Backup in progress — backup actions are temporarily locked')).toBeTruthy()
    expect(screen.getByRole('button', { name: /^Restore backup-/ }).disabled).toBe(true)
    expect(screen.getByRole('button', { name: /^Delete backup-/ }).disabled).toBe(true)

    await act(async () => {
      createDeferred.resolve(jsonReply({ filename: 'b-new.tar.gz', sizeBytes: 100 }))
    })
    await waitFor(() => {
      expect(screen.queryByText('Backup in progress — backup actions are temporarily locked')).toBeNull()
    })
    expect(screen.getByRole('button', { name: /^Restore backup-/ }).disabled).toBe(false)
  })

  it('guards on-demand fund-state snapshot against double-clicks and locks Create Full Archive while in progress', async () => {
    const snapDeferred = Promise.withResolvers()
    const writes = []
    mockApi([
      'GET /api/backups',
      'POST /api/backups/fund-state',
    ], async (url, options = {}) => {
      if (options.method === 'POST') {
        writes.push(url)
        return snapDeferred.promise
      }
      return jsonReply(listing)
    })

    renderWithToasts(<BackupRestore />)
    const snapBtn = await screen.findByRole('button', { name: 'Snapshot All Funds' })
    fireEvent.click(snapBtn)
    fireEvent.click(snapBtn)

    expect(writes).toHaveLength(1)
    expect(screen.getByText('Snapshot in progress — backup actions are temporarily locked')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Create Full Archive' }).disabled).toBe(true)

    await act(async () => {
      snapDeferred.resolve(jsonReply({
        success: true,
        snapshotId: 'snap-3',
        sizeBytes: 512,
        files: 2,
        funds: [{ exchange: 'kraken', pair: 'BTC-USD', files: ['a.json'] }],
      }))
    })
    await waitFor(() => {
      expect(screen.queryByText('Snapshot in progress — backup actions are temporarily locked')).toBeNull()
    })
    expect(screen.getByRole('button', { name: 'Create Full Archive' }).disabled).toBe(false)
  })
})

describe('AIProviders per-provider request ownership for connectivity tests', () => {
  const providerList = [
    { id: 'p1', name: 'Primary API', type: 'api', enabled: true, endpoint: 'https://api.example.test/v1' },
    { id: 'p2', name: 'Secondary API', type: 'api', enabled: true, endpoint: 'https://other.example.test/v1' },
  ]

  it('discards a late test response when the provider is edited and saved while testing', async () => {
    const testDeferred = Promise.withResolvers()
    mockApi({
      'GET /api/providers': { providers: providerList, activeProvider: 'p1' },
      'POST /api/providers/p1/test': () => testDeferred.promise,
      'PUT /api/providers/p1': () => jsonReply({ success: true }),
    })

    renderWithToasts(<AIProviders />)
    const primaryCard = (await screen.findByRole('heading', { name: 'Primary API' })).closest('.rounded-lg')
    fireEvent.click(within(primaryCard).getByRole('button', { name: 'Test Primary API' }))

    // Edit and save while test is still in flight
    fireEvent.click(within(primaryCard).getByRole('button', { name: 'Edit Primary API' }))
    const dialog = within(screen.getByRole('dialog', { name: 'Edit Provider' }))
    fireEvent.change(dialog.getByLabelText('Name *'), { target: { value: 'Primary API v2' } })
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    // Late test response arrives and must be ignored
    await act(async () => {
      testDeferred.resolve(jsonReply({ success: true, version: 'stale-1.0' }))
    })

    expect(screen.queryByText(/Available \(stale-1\.0\)/)).toBeNull()
  })

  it('discards a late test response when the provider is toggled while testing without affecting another provider test', async () => {
    const p1Deferred = Promise.withResolvers()
    const p2Deferred = Promise.withResolvers()
    mockApi({
      'GET /api/providers': { providers: providerList, activeProvider: 'p1' },
      'POST /api/providers/p1/test': () => p1Deferred.promise,
      'POST /api/providers/p2/test': () => p2Deferred.promise,
      'PUT /api/providers/p1': () => jsonReply({ success: true }),
    })

    renderWithToasts(<AIProviders />)
    const primaryCard = (await screen.findByRole('heading', { name: 'Primary API' })).closest('.rounded-lg')
    const secondaryCard = screen.getByRole('heading', { name: 'Secondary API' }).closest('.rounded-lg')

    fireEvent.click(within(primaryCard).getByRole('button', { name: 'Test Primary API' }))
    fireEvent.click(within(secondaryCard).getByRole('button', { name: 'Test Secondary API' }))

    // Toggle p1 while both tests are in flight
    fireEvent.click(within(primaryCard).getByRole('button', { name: 'Disable Primary API' }))

    await act(async () => {
      p1Deferred.resolve(jsonReply({ success: true, version: 'stale-p1' }))
      p2Deferred.resolve(jsonReply({ success: true, version: 'fresh-p2' }))
    })

    expect(screen.queryByText(/Available \(stale-p1\)/)).toBeNull()
    expect(await screen.findByText('Available (fresh-p2)')).toBeTruthy()
  })

  it('discards a late test response when the provider is deleted while testing', async () => {
    const testDeferred = Promise.withResolvers()
    let currentProviders = [...providerList]
    mockApi([
      'GET /api/providers',
      'POST /api/providers/p1/test',
      'DELETE /api/providers/p1',
    ], async (url, options = {}) => {
      if (url === '/api/providers/p1/test') return testDeferred.promise
      if (options?.method === 'DELETE') {
        currentProviders = currentProviders.filter(p => p.id !== 'p1')
        return jsonReply({ success: true })
      }
      return jsonReply({ providers: currentProviders, activeProvider: 'p2' })
    })

    renderWithToasts(<AIProviders />)
    const primaryCard = (await screen.findByRole('heading', { name: 'Primary API' })).closest('.rounded-lg')
    fireEvent.click(within(primaryCard).getByRole('button', { name: 'Test Primary API' }))

    fireEvent.click(within(primaryCard).getByRole('button', { name: 'Delete Primary API' }))
    const dialog = screen.getByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete provider' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    await act(async () => {
      testDeferred.resolve(jsonReply({ success: false, error: 'stale failure' }))
    })

    expect(screen.queryByText('stale failure')).toBeNull()
  })
})
