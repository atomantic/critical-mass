import { useCallback, useEffect, useState } from 'react'

const EMPTY_PROPS = {}
const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta'])

// Reference-counted input-modality tracker so pointer-induced focus (mouse
// click or touch tap on a card's checkbox or button) is not mistaken for
// keyboard navigation. Listeners are attached only while at least one hook is
// enabled and reset cleanly when the last subscriber disables or unmounts.
let modality = null
let subscriberCount = 0

function onWindowKeyDown(event) {
  if (MODIFIER_KEYS.has(event.key)) return
  modality = 'keyboard'
}

function onWindowPointerDown() {
  modality = 'pointer'
}

function subscribeModality() {
  if (typeof window === 'undefined') return () => {}
  if (subscriberCount === 0) {
    window.addEventListener('keydown', onWindowKeyDown, true)
    window.addEventListener('pointerdown', onWindowPointerDown, true)
    window.addEventListener('mousedown', onWindowPointerDown, true)
    window.addEventListener('touchstart', onWindowPointerDown, true)
  }
  subscriberCount += 1
  return () => {
    subscriberCount = Math.max(0, subscriberCount - 1)
    if (subscriberCount === 0) {
      window.removeEventListener('keydown', onWindowKeyDown, true)
      window.removeEventListener('pointerdown', onWindowPointerDown, true)
      window.removeEventListener('mousedown', onWindowPointerDown, true)
      window.removeEventListener('touchstart', onWindowPointerDown, true)
      modality = null
    }
  }
}

function isKeyboardFocus() {
  return modality !== 'pointer'
}

/**
 * Tracks pointer hover and keyboard focus within a preview container so compact
 * 3D scenes animate only while engaged. Pointer-induced focus (mouse click or
 * touch tap on a control inside the card) does not keep the card engaged after
 * the pointer leaves, while Tab and internal keyboard focus transitions do.
 * Resets both flags whenever `enabled` turns false (for example when scrolled
 * off-screen or in a hidden tab) so a preview cannot remain stuck animating
 * when it returns to view.
 */
function usePreviewEngagement(enabled = true) {
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)

  const reset = useCallback(() => {
    setHovered(false)
    setFocused(false)
  }, [])

  useEffect(() => {
    if (!enabled) {
      setHovered(false)
      setFocused(false)
      return undefined
    }
    return subscribeModality()
  }, [enabled])

  const onPointerEnter = useCallback((event) => {
    if (enabled && event.pointerType !== 'touch') setHovered(true)
  }, [enabled])

  const onPointerLeave = useCallback(() => {
    setHovered(false)
  }, [])

  const onPointerCancel = useCallback(() => {
    setHovered(false)
  }, [])

  const clearKeyboardFocus = useCallback(() => {
    modality = 'pointer'
    setFocused(false)
  }, [])

  const onFocus = useCallback(() => {
    if (!enabled) return
    setFocused(isKeyboardFocus())
  }, [enabled])

  const onBlur = useCallback((event) => {
    if (!event.currentTarget.contains(event.relatedTarget)) {
      setFocused(false)
    }
  }, [])

  return {
    engaged: enabled && (hovered || focused),
    reset,
    engagementProps: enabled
      ? {
          onPointerEnter,
          onPointerLeave,
          onPointerCancel,
          onPointerDown: clearKeyboardFocus,
          onMouseDown: clearKeyboardFocus,
          onFocus,
          onBlur,
        }
      : EMPTY_PROPS,
  }
}

export default usePreviewEngagement
