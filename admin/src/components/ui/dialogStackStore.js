import { useSyncExternalStore } from 'react'

// Ordered stack of currently open native <dialog> elements managed by ModalDialog.
// The last entry is the topmost modal dialog in the browser's CSS top layer.
const openDialogs = []
const listeners = new Set()
let topDialog = null

function syncTopDialog() {
  for (let i = openDialogs.length - 1; i >= 0; i -= 1) {
    if (!openDialogs[i]?.isConnected) {
      openDialogs.splice(i, 1)
    }
  }
  const next = openDialogs.length > 0 ? openDialogs[openDialogs.length - 1] : null
  if (next === topDialog) return
  topDialog = next
  for (const listener of listeners) listener()
}

export function registerOpenDialog(dialog) {
  if (!dialog) return
  const existingIndex = openDialogs.indexOf(dialog)
  if (existingIndex !== -1) {
    openDialogs.splice(existingIndex, 1)
  }
  openDialogs.push(dialog)
  syncTopDialog()
}

export function unregisterOpenDialog(dialog) {
  if (!dialog) return
  const existingIndex = openDialogs.indexOf(dialog)
  if (existingIndex !== -1) {
    openDialogs.splice(existingIndex, 1)
  }
  syncTopDialog()
}

export function getTopDialog() {
  return topDialog
}

export function subscribeTopDialog(listener) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

const getServerSnapshot = () => null

export function useTopDialog() {
  return useSyncExternalStore(subscribeTopDialog, getTopDialog, getServerSnapshot)
}
