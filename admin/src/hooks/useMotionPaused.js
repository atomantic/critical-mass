import { useSyncExternalStore } from 'react'
import useReducedMotion from './useReducedMotion'

export const MOTION_PAUSED_STORAGE_KEY = 'celestial-motion-paused'

const listeners = new Set()
const notify = () => listeners.forEach(listener => listener())
// The choice made in this tab when storage refused to save it (quota, private
// mode, storage blocked); it still applies to every card here until a later
// save succeeds.
let unsavedPreference = null

// Browser policy can make merely touching localStorage throw.
function getLocalStorage() {
  try {
    return typeof window === 'undefined' ? null : window.localStorage
  } catch {
    return null
  }
}

// Explicit operator choice wins over the OS preference; null means "follow
// the media query" (the default until the operator touches the toggle).
function readStoredMotionPreference() {
  if (unsavedPreference !== null) return unsavedPreference
  let raw
  try {
    raw = getLocalStorage()?.getItem(MOTION_PAUSED_STORAGE_KEY) ?? null
  } catch {
    return null
  }
  if (raw === 'true') return true
  if (raw === 'false') return false
  return null
}

function subscribe(listener) {
  listeners.add(listener)
  // Another tab changing the saved preference updates this one too.
  const onStorage = (e) => {
    if (e.key !== MOTION_PAUSED_STORAGE_KEY && e.key !== null) return
    if (e.storageArea && e.storageArea !== getLocalStorage()) return
    unsavedPreference = null
    listener()
  }
  window.addEventListener('storage', onStorage)
  return () => {
    listeners.delete(listener)
    window.removeEventListener('storage', onStorage)
  }
}

export function setMotionPaused(paused) {
  try {
    const storage = getLocalStorage()
    if (!storage) throw new Error('localStorage unavailable')
    storage.setItem(MOTION_PAUSED_STORAGE_KEY, String(paused))
    unsavedPreference = null
  } catch {
    unsavedPreference = paused
  }
  notify()
}

/**
 * The celestial "Pause motion" preference, shared by every mounted 3D scene
 * (fund dashboard, Overview cards and Systems): toggling it on one card pauses
 * or resumes all of them at once.
 * Returns `[motionPaused, setMotionPaused]`; until the operator chooses, it
 * follows the OS prefers-reduced-motion setting.
 */
function useMotionPaused() {
  const prefersReducedMotion = useReducedMotion()
  const explicit = useSyncExternalStore(subscribe, readStoredMotionPreference, () => null)
  return [explicit ?? prefersReducedMotion, setMotionPaused]
}

export default useMotionPaused
