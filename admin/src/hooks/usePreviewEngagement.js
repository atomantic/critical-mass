import { useCallback, useEffect, useState } from 'react'

const EMPTY_PROPS = {}

/**
 * Tracks pointer hover and keyboard focus within a preview container so compact
 * 3D scenes animate only while engaged. Resets both flags whenever `enabled`
 * turns false (for example when scrolled off-screen or in a hidden tab) so a
 * preview cannot remain stuck animating when it returns to view.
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
    }
  }, [enabled])

  const onPointerEnter = useCallback(() => {
    if (enabled) setHovered(true)
  }, [enabled])

  const onPointerLeave = useCallback(() => {
    setHovered(false)
  }, [])

  const onFocus = useCallback(() => {
    if (enabled) setFocused(true)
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
      ? { onPointerEnter, onPointerLeave, onFocus, onBlur }
      : EMPTY_PROPS,
  }
}

export default usePreviewEngagement
