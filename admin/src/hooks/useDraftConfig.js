import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { useNotify } from '../components/useToast'
import { useUnsavedChanges } from '../lib/routerContext'

// Drafts contain immutable JSON settings from the API. Compare by value so
// reordering fields in a response or recreating a snapshot does not mark it dirty.
function equalSettings(a, b) {
  if (Object.is(a, b)) return true
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length &&
    keys.every(key => Object.hasOwn(b, key) && equalSettings(a[key], b[key]))
}

const pristine = saved => ({ draft: saved, baseline: saved, latest: saved, dirty: false, saving: false })

/**
 * Edit a saved settings snapshot. save(draft, baseline) may return the
 * server-confirmed snapshot (for normalized values) or throw a displayable error.
 * Callers arbitrate request ordering before publishing their saved snapshots.
 */
export function useDraftConfig({ saved, save }) {
  const notify = useNotify()
  const [state, setState] = useState(() => pristine(saved))
  const current = useRef(state)
  const observedSaved = useRef(saved)
  // Event handlers share the new snapshot immediately, including when an edit
  // and submit happen in one event or a second submit arrives before rerender.
  const commit = useCallback(next => {
    current.current = next
    setState(next)
  }, [])

  useLayoutEffect(() => {
    if (equalSettings(saved, observedSaved.current)) return
    observedSaved.current = saved
    const form = current.current
    commit(form.dirty || form.saving ? { ...form, latest: saved } : pristine(saved))
  }, [saved, commit])

  useUnsavedChanges(state.dirty || state.saving)

  const setField = (name, value) => {
    const form = current.current
    if (form.saving || form.draft == null) return
    const nextValue = typeof value === 'function' ? value(form.draft[name]) : value
    const draft = { ...form.draft, [name]: nextValue }
    const dirty = !equalSettings(draft, form.baseline)
    commit(dirty ? { ...form, draft, dirty } : pristine(form.latest))
  }

  const reset = () => {
    if (!current.current.saving) commit(pristine(current.current.latest))
  }

  const submit = async () => {
    const form = current.current
    if (form.saving || form.draft == null) return false
    commit({ ...form, saving: true })
    try {
      const confirmed = await save(form.draft, form.baseline)
      commit(pristine(confirmed ?? form.draft))
      notify('success', 'Settings saved.')
      return true
    } catch (error) {
      const latest = current.current
      commit(latest.dirty ? { ...latest, saving: false } : pristine(latest.latest))
      notify('error', error?.message || 'Failed to save settings')
      return false
    }
  }

  return { draft: state.draft, setField, dirty: state.dirty, saving: state.saving, reset, submit }
}
