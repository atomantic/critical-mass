import { act } from '@testing-library/react'
import { vi } from 'vitest'
import ConfigEditor from '../../src/components/ConfigEditor'
import { mockApi } from './vitestApi'

export async function renderFundConfig(render, config, props = {}) {
  const { exchange = 'coinbase', pair } = props
  const query = pair ? `?pair=${encodeURIComponent(pair)}` : ''
  const url = `/api/${exchange}/config${query}`
  const fetchMock = vi.isMockFunction(globalThis.fetch) ? globalThis.fetch
    : mockApi({ 'GET /api/presets/aggressiveness': { presets: {} } }).fetch
  vi.stubGlobal('fetch', vi.fn((input, options) =>
    input === url && (options?.method ?? 'GET') === 'GET'
      ? Promise.resolve(Response.json(config))
      : fetchMock(input, options),
  ))
  let view
  await act(async () => { view = render(<ConfigEditor {...props} />) })
  return view
}
