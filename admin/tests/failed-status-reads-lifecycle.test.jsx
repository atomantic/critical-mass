import React from 'react'
import { beforeEach, expect, it, vi } from 'vitest'
import { fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import useDcaConversion from '../src/components/regime/useDcaConversion'
import LegacyDcaPanel from '../src/components/regime/LegacyDcaPanel'
import { jsonReply, mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

beforeEach(() => { fakeRealtime({ shared: true, startConnected: true }) })

const ok = body => Response.json(body)
const fail = (status, body = {}) => jsonReply(body, status)

it('DCA state read failure keeps dcaState null, reports the error and recovers on retry', async () => {
  let down = true
  mockApi(['GET /api/coinbase/state'], async () => down ? fail(500, { error: 'boom', orders: [{ status: 'pending' }] }) : ok({ orders: [{ status: 'pending' }] }))
  const { result } = renderHook(() => useDcaConversion({ exchange: 'coinbase', pairQuery: '', status: {}, isRunning: false, addToast: vi.fn() }))
  await waitFor(() => expect(result.current.dcaStateError).toBe('boom'))
  expect(result.current.dcaState).toBeNull()
  down = false
  result.current.retryDcaState()
  await waitFor(() => expect(result.current.dcaState).toEqual({ orders: [{ status: 'pending' }] }))
  expect(result.current.dcaStateError).toBeNull()
})

it('the Simple DCA panel shows an inline error with Retry for a failed DCA read', () => {
  const retry = vi.fn()
  render(<LegacyDcaPanel isRunning={false} dcaState={null} dcaStateError="boom" retryDcaState={retry} handlePreviewConvert={vi.fn()} />)
  expect(screen.getByRole('alert').textContent).toContain('boom')
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(retry).toHaveBeenCalled()
  expect(screen.queryByRole('button', { name: 'Convert DCA' })).toBeNull()
})
