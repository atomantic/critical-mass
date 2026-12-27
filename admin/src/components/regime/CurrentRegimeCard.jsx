import { formatDateTime } from '../../utils/format.mjs'
import React from 'react'
import StatusBadge from '../ui/StatusBadge'
import { AGGRESSIVENESS_BADGE_TONES, HEALTH_BADGE_TONES, MACRO_BADGE_TONES } from '../ui/statusBadgeTones.mjs'
import { ConfigTooltip } from './RegimeHelp'
import { REGIME_TOOLTIPS } from './regimeTooltips'
import { REGIME_COLORS, HEALTH_COLORS, MACRO_COLORS, SUGGESTED_LEVEL_STYLES } from './regimeStyles'

export default function CurrentRegimeCard({ regime, healthMode, macroEnabled, macro, aggressiveness }) {
  const regimeStyle = REGIME_COLORS[regime.mode] || REGIME_COLORS.HARVEST
  const healthLabel = HEALTH_COLORS[healthMode]?.label || healthMode || HEALTH_COLORS.ACTIVE.label
  const healthTone = HEALTH_BADGE_TONES[healthMode] || HEALTH_BADGE_TONES.ACTIVE
  return (
    <>
      <div className={`col-span-1 ${regimeStyle.bg} border ${regimeStyle.border} rounded-sm p-1.5`}>
        <div className="flex items-center justify-between">
          <span className="text-2xs text-gray-400">
            Regime<ConfigTooltip topic="Regime" tip={REGIME_TOOLTIPS.micro} align="left" width="w-80" />
          </span>
          <StatusBadge tone={healthTone} appearance="soft" size="compact">
            {healthLabel}
          </StatusBadge>
        </div>
        <div className={`text-xl font-bold ${regimeStyle.text}`}>
          {regime.mode || 'HARVEST'}
        </div>
        {macroEnabled && macro ? (() => {
          const macroStyle = MACRO_COLORS[macro.mode] || MACRO_COLORS.RANGING
          const macroTone = MACRO_BADGE_TONES[macro.mode] || MACRO_BADGE_TONES.RANGING
          const ltLevel = aggressiveness?.recommendation?.level
          const ltStyle = SUGGESTED_LEVEL_STYLES[ltLevel] ?? null
          const ltTone = AGGRESSIVENESS_BADGE_TONES[ltLevel] || 'muted'
          return (
            <div className="flex items-center gap-1 mt-0.5 flex-wrap">
              <StatusBadge tone={macroTone} appearance="soft" size="compact">
                {macroStyle.label}
              </StatusBadge>
              <span className="text-2xs text-gray-400">{macro.score?.toFixed(0)}</span>
              {ltStyle && (
                <StatusBadge
                  tone={ltTone}
                  appearance="soft"
                  size="compact"
                  title={`Recommended aggressiveness: ${ltStyle.label}`}
                >
                  🤖 {ltStyle.label}
                </StatusBadge>
              )}
            </div>
          )
        })() : (
          <div className="text-2xs text-gray-400">
            Since {regime.since ? formatDateTime(regime.since, 'localStamp') : '-'}
          </div>
        )}
      </div>
    </>
  )
}
