import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { apiGet } from '../utils/apiClient'
import { createRequestOwner } from '../utils/requestOwner.mjs'
import useRealtimeRefresh from './useRealtimeRefresh'

/**
 * Own a read across mount, retries and realtime refreshes. A custom read can
 * accept the same { signal } as apiGet and return its { ok, data, error } shape.
 * Use a distinct key when the read answers a different selection. Failed
 * refreshes retain the last successful response for the same selection.
 * A refresh key can request another read without discarding that snapshot.
 */
export function useOwnedResource(source, {
  key = source,
  refreshKey = key,
  enabled = true,
  errorMessage = 'Could not load data.',
  onData,
  events,
  rooms,
  filter,
  minIntervalMs,
  refreshOnFocus,
} = {}) {
  const owner = useMemo(createRequestOwner, [key])
  const [snapshot, setSnapshot] = useState(null)
  const active = useRef(null)

  useLayoutEffect(() => {
    active.current = { owner, source, enabled, errorMessage, onData }
  })
  useLayoutEffect(() => () => {
    active.current = null
    owner.invalidate()
  }, [enabled, owner, refreshKey])

  const reload = useCallback(async () => {
    const read = active.current
    if (!read?.enabled || read.owner !== owner) return null
    const token = owner.claim()
    const options = { signal: owner.getSignal() }
    setSnapshot(previous => ({
      owner, data: previous?.owner === owner ? previous.data : null,
      error: previous?.owner === owner ? previous.error : null,
      loading: true,
    }))

    let result
    try {
      result = await (typeof read.source === 'string' ? apiGet(read.source, options) : read.source(options))
    } catch (error) {
      result = { ok: false, error: error?.message }
    }
    if (!owner.owns(token)) return null
    const data = result?.ok ? result.data : null
    const error = result?.ok ? null : result?.error || read.errorMessage
    setSnapshot(previous => {
      const lastGood = previous?.owner === owner ? previous.data : null
      return { owner, data: result?.ok ? data : lastGood, error, loading: false }
    })
    if (result?.ok) active.current.onData?.(data)
    return data
  }, [owner])

  useEffect(() => {
    if (enabled) reload()
  }, [enabled, reload, refreshKey])
  useRealtimeRefresh({
    events, rooms, filter, minIntervalMs, refreshOnFocus,
    enabled: enabled && Boolean(events?.length || rooms?.length),
    onRefresh: reload,
  })

  // A completed mutation can supply immediate readback and revoke a read
  // that started before the mutation. Ignore callbacks from old selections.
  const setData = useCallback(update => {
    if (active.current?.owner !== owner) return
    owner.invalidate()
    setSnapshot(previous => {
      const data = previous?.owner === owner ? previous.data : null
      return { owner, data: typeof update === 'function' ? update(data) : update, error: null, loading: false }
    })
  }, [owner])

  const current = snapshot?.owner === owner ? snapshot : null
  return {
    data: current?.data ?? null,
    error: current?.error ?? null,
    loading: enabled && (current?.loading ?? true),
    reload,
    setData,
    invalidate: owner.invalidate,
  }
}
