import { useEffect } from 'react'
import { AGGRESSIVENESS_LEVEL_META, detectAggressivenessLevel } from './aggressiveness'

const seenAdvisories = new Set()

export function useAggressivenessAdvisoryToast({ aggressiveness, config, presets, exchange, pairQuery, addToast }) {
  const recommended = aggressiveness?.recommendation?.level || null
  const advisory = aggressiveness?.advisory
  useEffect(() => {
    if (!advisory || !addToast || !exchange) return
    const current = detectAggressivenessLevel(config, presets)
    if (current !== advisory.currentLevel || recommended !== advisory.suggestedLevel) return
    const key = `aggressiveness-advisory:${exchange}:${pairQuery || ''}:${advisory.id}`
    if (seenAdvisories.has(key)) return
    try { if (sessionStorage.getItem(key)) return } catch { /* storage may be disabled */ }
    seenAdvisories.add(key)
    try { sessionStorage.setItem(key, '1') } catch { /* in-memory dedup still applies */ }
    addToast({
      type: 'info',
      title: 'Aggressiveness suggestion',
      message: `${exchange}${pairQuery ? ` ${new URLSearchParams(pairQuery).get('pair') || ''}` : ''}: The recommendation is ${AGGRESSIVENESS_LEVEL_META[advisory.suggestedLevel]?.label || advisory.suggestedLevel} (stable for ${advisory.hours}h). Apply the suggestion manually to switch presets.`,
    })
  }, [advisory, addToast, exchange, pairQuery, config, presets, recommended])
}
