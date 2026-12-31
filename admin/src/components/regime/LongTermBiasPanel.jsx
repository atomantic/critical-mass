import Button from '../ui/Button'
import Card from '../ui/Card'
import StatusAlert from '../ui/StatusAlert'
import StatusBadge from '../ui/StatusBadge'
import ToggleSwitch from '../ui/ToggleSwitch'
import { describeConfigSaveError } from '../../utils/configSaveError.mjs'
import { saveFundConfig } from '../../utils/fundConfigSave.mjs'
import { REGIME_FIELDS } from '../../../../shared/regime-fields.mjs'
import LongTermBiasDetails from './LongTermBiasDetails'
import { memo, useEffect, useState } from 'react'
import { detectAggressivenessLevel, computeAggressivenessParams, AGGRESSIVENESS_LEVEL_META } from './aggressiveness'
import { useAggressivenessAdvisoryToast } from './useAggressivenessAdvisoryToast'
import { SUGGESTED_LEVEL_STYLES, CACHE_HEALTH_STYLES } from './regimeStyles'
import { ConfigTooltip } from './RegimeHelp'
import { RECOMMENDED_AGGRESSIVENESS_TOOLTIP } from './regimeTooltips'

const fieldHint = (key) => REGIME_FIELDS.find(field => field.key === key)?.hint
const AUTO_FOLLOW_HINT = fieldHint('aggressivenessAutoFollow')
const CASH_PACING_HINT = fieldHint('cashPacingEnabled')
const NEUTRAL_STYLE = { border: 'border-gray-700', bg: 'bg-gray-900/40', text: 'text-gray-300' }
const CACHE_HEALTH_TONES = {
  full: 'healthy',
  partial: 'degraded',
  sparse: 'unreachable',
  empty: 'muted',
}

const yesNo = (value) => (value ? 'Yes' : 'No')

function Row({ label, value }) {
  return (
    <div className="flex items-center justify-between text-2xs gap-2">
      <span className="text-gray-400">{label}</span>
      <span className="font-mono text-gray-300">{value}</span>
    </div>
  )
}

// Why the switches are inactive. The status carries the reason while the engine
// runs with Macro Regime on; otherwise the saved config answers.
function inactiveReasonOf(aggressiveness, config) {
  if (aggressiveness) return aggressiveness.active ? null : aggressiveness.inactiveReason
  if (!config) return null
  if (config.macroEnabled !== true) return 'Macro Regime is off'
  if (config.longTermBiasEnabled === false) return 'Long-Term Bias is off'
  return null
}

// What Cash Pacing is doing to buys right now. Only claims a slowdown that exists.
// Sizes under 1% read "less than 1%"; 99.5% and up counts as full size. A heavily
// slowed fund still places the minimum order, just less often (status cannot say
// whether it is at the minimum, so the wording covers both).
const FULL_SIZE_FROM = 0.995
const MINIMUM_ORDER_BELOW = 0.25
function pacingText({ multiplier, ladderShare }) {
  const ladders = ladderShare < 1 ? `Ladders use ${Math.round(ladderShare * 100)}% of remaining cash.` : null
  if (multiplier < FULL_SIZE_FROM) {
    const pct = multiplier < 0.01 ? 'less than 1%' : `${Math.round(multiplier * 100)}%`
    const size = multiplier < MINIMUM_ORDER_BELOW
      ? `Buys at ${pct} of normal size, or the minimum order less often.`
      : `Buys at ${pct} of normal size.`
    return [size, ladders].filter(Boolean).join(' ')
  }
  return ladders ? `Buys at full size while little cash is used. ${ladders}` : 'Using cash freely'
}

function LongTermBiasPanel({ aggressiveness, isRunning, bias, config, presets, presetsError, onRetryPresets, exchange, pairQuery, onConfigUpdate, addToast }) {
  const [applying, setApplying] = useState(false)
  const [saving, setSaving] = useState(null)
  const [switchError, setSwitchError] = useState(null)
  useEffect(() => { setSwitchError(null) }, [config?.aggressivenessAutoFollow, config?.cashPacingEnabled, exchange, pairQuery])
  const recommendation = aggressiveness?.recommendation
  const recommended = recommendation?.level || null
  useAggressivenessAdvisoryToast({ aggressiveness, config, presets, exchange, pairQuery, addToast })

  const currentLevel = detectAggressivenessLevel(config, presets)
  const style = (recommended && SUGGESTED_LEVEL_STYLES[recommended]) || NEUTRAL_STYLE
  const following = config?.aggressivenessAutoFollow === true
  const divergent = recommended && currentLevel && currentLevel !== 'custom' && recommended !== currentLevel
  const canApply = !!(exchange && recommended && presets?.[recommended] && onConfigUpdate)
  const recommendedLabel = SUGGESTED_LEVEL_STYLES[recommended]?.label || recommended
  const currentLabel = currentLevel === 'custom'
    ? 'Custom'
    : (AGGRESSIVENESS_LEVEL_META[currentLevel]?.label || currentLevel)
  const inactiveReason = inactiveReasonOf(aggressiveness, config)
  const customized = currentLevel === 'custom'
  const used = aggressiveness?.used
  const fund = `${exchange}${pairQuery ? ` ${new URLSearchParams(pairQuery).get('pair') || ''}` : ''}`.trim()

  const handleApplySuggested = async () => {
    if (applying || !canApply) return
    setApplying(true)
    try {
      const params = computeAggressivenessParams(recommended, presets)
      const updates = { aggressiveness: recommended, ...params }
      const { kind, message } = await saveFundConfig(exchange, pairQuery || '', { regime: updates })
      if (kind === 'applied') {
        addToast?.({
          type: 'success',
          title: 'Aggressiveness applied',
          message: `${currentLabel} → ${recommendedLabel} (recommended)`,
        })
        onConfigUpdate()
      } else {
        // notApplied: saved to disk but not applied live — refetch so the saved level shows.
        const notApplied = kind === 'notApplied'
        addToast?.({
          type: notApplied ? 'warning' : 'error',
          title: notApplied ? 'Recommended level saved, not applied' : 'Could not apply recommended level',
          message,
        })
        if (notApplied) onConfigUpdate()
      }
    } catch (err) {
      addToast?.({ type: 'error', title: 'Could not apply recommended level', message: describeConfigSaveError(null, err).message })
    } finally {
      setApplying(false)
    }
  }

  // Each switch saves on its own. It shows the saved config, so a refused save
  // leaves it where it was and says why.
  const handleSwitch = async (key, label, next) => {
    if (saving) return
    setSaving(key)
    setSwitchError(null)
    try {
      const { kind, message } = await saveFundConfig(exchange, pairQuery || '', { regime: { [key]: next } })
      if (kind === 'applied') {
        onConfigUpdate?.()
      } else if (kind === 'notApplied') {
        addToast?.({ type: 'warning', title: `${label} saved, not applied`, message: `${fund}: ${message}` })
        onConfigUpdate?.()
      } else {
        setSwitchError(`${label} was not changed. ${message}`)
        addToast?.({ type: 'error', title: `Could not change ${label}`, message: `${fund}: ${message}` })
      }
    } catch (err) {
      const { message } = describeConfigSaveError(null, err)
      setSwitchError(`${label} was not changed. ${message}`)
      addToast?.({ type: 'error', title: `Could not change ${label}`, message: `${fund}: ${message}` })
    } finally {
      setSaving(null)
    }
  }

  const cacheHealth = bias?.cache?.health || 'empty'
  const healthStyle = CACHE_HEALTH_STYLES[cacheHealth] || CACHE_HEALTH_STYLES.empty
  const switchesDisabled = !exchange || !!inactiveReason || !!saving
  const autoFollowDisabled = switchesDisabled || (customized && !following)
  const inactiveHint = inactiveReason ? `${inactiveReason}. Turn it on to use these.` : null
  const pacing = aggressiveness?.active && aggressiveness.pacing?.enabled ? aggressiveness.pacing : null

  return (
    <Card padding="p-3" border={recommended ? style.border : 'border-gray-700'}>
      <div className="flex items-center justify-between mb-2">
        <h2 className="text-xs font-medium text-gray-400">
          Recommended Aggressiveness<ConfigTooltip topic="Recommended Aggressiveness" tip={RECOMMENDED_AGGRESSIVENESS_TOOLTIP} align="left" width="w-80" />
        </h2>
        {bias && (
          <StatusBadge tone={CACHE_HEALTH_TONES[cacheHealth] ?? 'muted'} appearance="soft" size="compact">
            {healthStyle.label}
          </StatusBadge>
        )}
      </div>

      {!aggressiveness && isRunning === false && !inactiveReason && (
        <div className="text-2xs text-gray-400 mb-2">The recommendation shows while the fund is running.</div>
      )}

      {aggressiveness?.active && !recommendation && (
        <div className="text-2xs text-gray-400 mb-2">Waiting for the first market data update.</div>
      )}

      {aggressiveness?.active && recommendation && (
        <div className={`p-2 rounded-sm mb-2 ${style.bg} border ${style.border}`}>
          {recommended ? (
            <>
              <div className="flex items-center justify-between text-xs">
                <span className="text-gray-400">Recommended</span>
                <span className={`font-semibold ${style.text}`}>{recommendedLabel}</span>
              </div>
              <div className="text-2xs text-gray-300 mt-0.5">{recommendation.reason}</div>
              {currentLevel && (
                <div className="flex items-center justify-between text-2xs text-gray-400 mt-0.5">
                  <span>Current</span>
                  <span>
                    {currentLabel}
                    {divergent && <span className="ml-1 text-yellow-400">⚠ diverges</span>}
                  </span>
                </div>
              )}
              {divergent && canApply && !following && (
                <div className="mt-2 space-y-1">
                  <Button
                    type="button"
                    onClick={handleApplySuggested}
                    loading={applying}
                    loadingLabel="Applying…"
                    title={`Apply ${recommendedLabel} preset to ${exchange}`}
                    variant="outline" size="micro" className={`w-full font-medium border ${style.border} ${style.text}`}
                  >
                    Apply Suggested ({recommendedLabel})
                  </Button>
                  <div className="text-2xs text-gray-400 text-center">Saves immediately</div>
                </div>
              )}
              {presetsError && !presets && (
                <StatusAlert
                  tone="warning"
                  size="compact"
                  className="mt-2 text-2xs"
                  action={onRetryPresets && (
                    <Button
                      type="button"
                      onClick={onRetryPresets}
                      variant="secondary"
                      size="micro"
                      className="shrink-0"
                    >
                      Retry presets
                    </Button>
                  )}
                >
                  {presetsError} — Apply Suggested is unavailable.
                </StatusAlert>
              )}
            </>
          ) : (
            <div className="text-2xs text-gray-300">{recommendation.reason}</div>
          )}
        </div>
      )}

      {aggressiveness?.active && (
        <div className="mb-2 space-y-0.5">
          {recommendation?.votes && (
            <>
              <Row label="Price above 200-day average" value={yesNo(recommendation.votes.priceAbove200)} />
              <Row label="50-day above 200-day" value={yesNo(recommendation.votes.sma50Above200)} />
              <Row label="200-day average rising" value={yesNo(recommendation.votes.sma200Rising)} />
            </>
          )}
          {Number.isFinite(recommendation?.distancePct) && (
            <Row label="Distance from 200-day average" value={`${recommendation.distancePct.toFixed(1)}%`} />
          )}
          <Row label="Cash used" value={Number.isFinite(used) ? `${Math.round(used * 100)}%` : 'Unknown'} />
        </div>
      )}

      {aggressiveness?.lastError && (
        <StatusAlert tone="error" size="compact" className="mb-2 text-2xs">
          Auto-follow problem: {aggressiveness.lastError}
        </StatusAlert>
      )}

      <div className="space-y-1 mb-2">
        <div className="text-2xs text-gray-400">Saves immediately</div>
        <ToggleSwitch
          name="aggressivenessAutoFollow"
          label="Auto-follow Recommendation"
          checked={following}
          disabled={saving !== 'aggressivenessAutoFollow' && autoFollowDisabled}
          busy={saving === 'aggressivenessAutoFollow'}
          onChange={(next) => handleSwitch('aggressivenessAutoFollow', 'Auto-follow', next)}
          hint={inactiveHint || (customized && !following ? 'Apply an aggressiveness level first.' : AUTO_FOLLOW_HINT)}
        />
        <ToggleSwitch
          name="cashPacingEnabled"
          label="Cash Pacing"
          checked={config?.cashPacingEnabled === true}
          disabled={saving !== 'cashPacingEnabled' && switchesDisabled}
          busy={saving === 'cashPacingEnabled'}
          onChange={(next) => handleSwitch('cashPacingEnabled', 'Cash Pacing', next)}
          hint={inactiveHint || CASH_PACING_HINT}
        />
        {pacing && <div className="text-2xs text-cyan-300">{pacingText(pacing)}</div>}
        {!inactiveReason && following !== (config?.cashPacingEnabled === true) && (
          <div className="text-2xs text-gray-400">Auto-follow and Cash Pacing work best together.</div>
        )}
        {switchError && <StatusAlert tone="error" variant="inline" className="text-2xs">{switchError}</StatusAlert>}
      </div>

      <LongTermBiasDetails bias={bias} />
    </Card>
  )
}

export default memo(LongTermBiasPanel)
