import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import { TP_GLOW_BOOST, getTpProximity } from './celestialConstants'

/**
 * A mutable price cell the celestial scene reads per frame. Price ticks write
 * to it without re-rendering the scene: frame callbacks read `current`, a
 * demand-rendered (paused, off-screen) canvas redraws once through
 * `subscribe`, and only components that show the price as text subscribe to
 * it as React state.
 */
export function createLivePrice(initial = 0) {
  const listeners = new Set()
  const live = {
    current: Number(initial) || 0,
    set(value) {
      const next = Number(value) || 0
      if (next === live.current) return
      live.current = next
      listeners.forEach(listener => listener())
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  return live
}

/** One stable live price per component, kept in step with `price`. */
export function useLivePrice(price) {
  const [live] = useState(() => createLivePrice(price))
  useEffect(() => { live.set(price) }, [live, price])
  return live
}

const noSubscribe = () => () => {}

/** The live price as React state, for text that shows it (the tooltip). */
export function useLivePriceValue(live) {
  return useSyncExternalStore(live?.subscribe ?? noSubscribe, () => live?.current ?? 0)
}

/**
 * Multiplier for a body's glow: 1 far from its take-profit, rising to
 * 1 + TP_GLOW_BOOST as the price reaches it. Read per frame, so it follows the
 * live price without a React render.
 */
export function useTpGlowScale(body, live) {
  return useCallback(() => 1 + TP_GLOW_BOOST * getTpProximity(body, live?.current), [body, live])
}
