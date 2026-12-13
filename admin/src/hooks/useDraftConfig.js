import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { useNotify } from '../components/useToast'
import { useUnsavedChanges } from '../lib/routerContext'

// Drafts contain immutable JSON settings from the API. Compare by value so
// reordering fields in a response or recreating a snapshot does not mark it dirty.
export function equalSettings(a, b) {
  if (Object.is(a, b)) return true
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length &&
    keys.every(key => Object.hasOwn(b, key) && equalSettings(a[key], b[key]))
}

const pristine = saved => ({ draft: saved, baseline: saved, latest: saved, dirty: false, saving: false })

/**
 * save(draft, baseline, context) can return server-confirmed values or throw a
 * displayable error. A submit may stage an edit atomically or persist a partial
 * patch while leaving unsubmitted fields in the draft.
 */
export function useDraftConfig({
  saved, save, equals = equalSettings, allowEditsDuringSave = false, scope, feedback,
}) {
  const notify = useNotify()
  const report = feedback ?? notify
  const [state, setState] = useState(() => pristine(saved))
  const current = useRef(state)
  const observed = useRef({ saved, scope, generation: 0 })
  // Event handlers share the new snapshot immediately, including when an edit
  // and submit happen in one event or a second submit arrives before rerender.
  const commit = useCallback(next => {
    current.current = next
    setState(next)
  }, [])

  useLayoutEffect(() => {
    const previous = observed.current
    if (scope !== previous.scope) {
      observed.current = { saved, scope, generation: previous.generation + 1 }
      commit(pristine(saved))
    } else if (!equalSettings(saved, previous.saved)) {
      observed.current = { ...previous, saved }
      const form = current.current
      commit(form.dirty || form.saving ? { ...form, latest: saved } : pristine(saved))
    }
  }, [saved, scope, commit])

  useUnsavedChanges(state.dirty || state.saving)

  const setField = (name, value) => {
    const form = current.current
    if ((form.saving && !allowEditsDuringSave) || form.draft == null) return
    const nextValue = typeof value === 'function' ? value(form.draft[name]) : value
    const draft = { ...form.draft, [name]: nextValue }
    const dirty = !equals(draft, form.baseline)
    commit(form.saving || dirty ? { ...form, draft, dirty } : pristine(form.latest))
  }

  const reset = () => {
    if (!current.current.saving) commit(pristine(current.current.latest))
  }

  // Replace the form with a read the caller has just confirmed.
  const adopt = value => commit(pristine(value))

  const getDraftState = useCallback(() => current.current, [])
  const submit = async ({ edit, patch, context } = {}) => {
    const form = current.current
    if (form.saving || form.draft == null) return false
    const generation = observed.current.generation
    const draft = edit ? edit(form.draft) : form.draft
    const submitted = patch ? { ...form.baseline, ...patch } : draft
    commit({ ...form, draft, dirty: !equals(draft, form.baseline), saving: true })
    try {
      const confirmed = await save(submitted, form.baseline, context) ?? submitted
      if (generation !== observed.current.generation) return false
      const next = pristine(confirmed)
      if (allowEditsDuringSave || patch) {
        // Raw edits made while the request ran, or fields deliberately omitted
        // from a partial update, take precedence over the write's response.
        const unsent = Object.entries(current.current.draft)
          .filter(([key, value]) => !equalSettings(value, submitted[key]))
        if (unsent.length) {
          next.draft = { ...confirmed, ...Object.fromEntries(unsent) }
          next.dirty = !equals(next.draft, confirmed)
        }
      }
      commit(next)
      report('success', 'Settings saved.', { dirty: next.dirty })
      return true
    } catch (error) {
      if (generation !== observed.current.generation) return false
      const latest = current.current
      commit(latest.dirty ? { ...latest, saving: false } : pristine(latest.latest))
      report('error', error?.message || 'Failed to save settings')
      return false
    }
  }

  return { draft: state.draft, baseline: state.baseline, setField, dirty: state.dirty, saving: state.saving, reset, adopt, submit, getDraftState }
}
