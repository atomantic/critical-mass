import { useCallback, useEffect, useRef, useState } from 'react'

/**
 * Headless dropdown action-menu controller managing open state, initial
 * `[role="menuitem"]` focus, roving keyboard navigation, outside `pointerdown`
 * dismissal, and capture-phase `Escape` dismissal with focus restoration.
 *
 * @param {{ enabled?: boolean }} [options]
 */
export function useActionMenu({ enabled = true } = {}) {
  const [open, setOpen] = useState(false)
  const containerRef = useRef(null)
  const triggerRef = useRef(null)
  const menuRef = useRef(null)
  const pendingFocusRef = useRef(null)

  const isOpen = open && enabled

  useEffect(() => {
    if (!enabled) setOpen(false)
  }, [enabled])

  useEffect(() => {
    if (!isOpen) return undefined
    const focusTarget = pendingFocusRef.current ?? 'first'
    pendingFocusRef.current = null
    const items = menuRef.current
      ? [...menuRef.current.querySelectorAll('[role="menuitem"]')]
      : []
    if (items.length > 0) {
      const target = focusTarget === 'last' ? items[items.length - 1] : items[0]
      target?.focus()
    }

    const handlePointerDown = (event) => {
      if (containerRef.current && !containerRef.current.contains(event.target)) {
        setOpen(false)
      }
    }
    const handleKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        setOpen(false)
        triggerRef.current?.focus()
      }
    }
    document.addEventListener('pointerdown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown, true)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown, true)
    }
  }, [isOpen])

  const openMenu = useCallback((focusTarget = 'first') => {
    if (!enabled) return
    pendingFocusRef.current = focusTarget
    setOpen(true)
  }, [enabled])

  const close = useCallback((options) => {
    if (options?.restoreFocus) {
      triggerRef.current?.focus()
    }
    setOpen(false)
  }, [])

  const toggle = useCallback(() => {
    if (!enabled) return
    pendingFocusRef.current = 'first'
    setOpen((prev) => !prev)
  }, [enabled])

  const handleTriggerKeyDown = useCallback((event) => {
    const trigger = event.currentTarget ?? triggerRef.current
    if (
      !enabled ||
      trigger?.disabled ||
      trigger?.getAttribute?.('aria-disabled') === 'true' ||
      trigger?.getAttribute?.('aria-busy') === 'true'
    ) {
      return
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      pendingFocusRef.current = event.key === 'ArrowUp' ? 'last' : 'first'
      setOpen(true)
    }
  }, [enabled])

  const handleMenuKeyDown = useCallback((event) => {
    if (event.key === 'Tab') {
      setOpen(false)
      return
    }
    const menuElement = menuRef.current ?? event.currentTarget
    const items = menuElement
      ? [...menuElement.querySelectorAll('[role="menuitem"]')]
      : []
    if (items.length === 0) return
    const currentIndex = items.indexOf(document.activeElement)
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      items[(currentIndex + 1) % items.length]?.focus()
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      const prevIndex = currentIndex === -1
        ? items.length - 1
        : (currentIndex - 1 + items.length) % items.length
      items[prevIndex]?.focus()
    } else if (event.key === 'Home') {
      event.preventDefault()
      items[0]?.focus()
    } else if (event.key === 'End') {
      event.preventDefault()
      items[items.length - 1]?.focus()
    }
  }, [])

  return {
    isOpen,
    openMenu,
    close,
    toggle,
    containerRef,
    triggerRef,
    menuRef,
    handleTriggerKeyDown,
    handleMenuKeyDown,
  }
}

export default useActionMenu
