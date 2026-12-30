import { fieldValue } from '../../utils/regimeFieldValue.mjs'
import { quoteFormatters, formatDateTime } from '../../utils/format.mjs'
import React from 'react'
import Card from '../ui/Card'
import StatusBadge from '../ui/StatusBadge'
import { MACRO_BADGE_TONES } from '../ui/statusBadgeTones.mjs'
import { ConfigTooltip } from './RegimeHelp'
import { REGIME_TOOLTIPS } from './regimeTooltips'
import { MACRO_COLORS } from './regimeStyles'
import { RECOVERY_LEVEL_NAMES, RECOVERY_SOURCE_LABELS } from '../../../../shared/recovery-sources.mjs'

const RECOVERY_LEVEL_ROWS = RECOVERY_LEVEL_NAMES.map(key => [key, RECOVERY_SOURCE_LABELS[key]])

function MacroRegimePanel({ config, macro, quoteCurrency }) {
  const { formatPrice } = quoteFormatters(quoteCurrency)
  return (
    <>
      {config?.macroEnabled && macro && (() => {
        const m = macro
        const macroStyle = MACRO_COLORS[m.mode] || MACRO_COLORS.RANGING
        const macroTone = MACRO_BADGE_TONES[m.mode] || MACRO_BADGE_TONES.RANGING
        const mults = m.stale ? { size: 1.0, tp: 1.0, offset: 1.0 } : (() => {
          switch (m.mode) {
            case 'ACCUMULATION': return { size: fieldValue(config, 'macroAccumulationSizeMult'), tp: fieldValue(config, 'macroAccumulationTpMult'), offset: fieldValue(config, 'macroAccumulationOffsetMult') }
            case 'MARKUP': return { size: fieldValue(config, 'macroMarkupSizeMult'), tp: fieldValue(config, 'macroMarkupTpMult'), offset: fieldValue(config, 'macroMarkupOffsetMult') }
            case 'DECLINE': return { size: fieldValue(config, 'macroDeclineSizeMult'), tp: fieldValue(config, 'macroDeclineTpMult'), offset: fieldValue(config, 'macroDeclineOffsetMult') }
            default: return { size: 1.0, tp: 1.0, offset: 1.0 }
          }
        })()
        return (
          <Card padding="p-3" border={macroStyle.border}>
            <div className="flex items-center justify-between mb-2">
              <h2 className="text-xs font-medium text-gray-400">
                Macro Regime<ConfigTooltip topic="Macro Regime" tip={REGIME_TOOLTIPS.macro} align="left" width="w-80" />
              </h2>
              <StatusBadge tone={macroTone} appearance="soft" size="compact" className="font-medium">
                {macroStyle.label} ({m.score?.toFixed(0)})
              </StatusBadge>
              {m.stale && (
                <StatusBadge tone="stale" appearance="soft" size="compact" className="font-medium" role="status">
                  Stale (neutral 1.0x)
                </StatusBadge>
              )}
            </div>
            <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
              <div className="flex justify-between">
                <span className="text-gray-400">21h EMA</span>
                <span className="text-white font-mono">{formatPrice(m.emas?.h21)}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-gray-400">50h EMA</span>
                <span className="text-white font-mono">{formatPrice(m.emas?.h50)}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-gray-400">200h EMA</span>
                <span className="text-white font-mono">{formatPrice(m.emas?.h200)}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-gray-400">20d EMA</span>
                <span className="text-white font-mono">{formatPrice(m.emas?.d20)}</span>
              </div>
            </div>
            {config.recoveryTargetsEnabled === true && (
              <div className="mt-2 pt-2 border-t border-gray-700">
                <h3 className="text-2xs font-medium text-gray-400 mb-1">Recovery levels</h3>
                <div className="grid grid-cols-3 gap-x-3 text-xs">
                  {RECOVERY_LEVEL_ROWS.map(([key, label]) => (
                    <div key={key} className="flex justify-between">
                      <span className="text-gray-400">{label}</span>
                      <span className="text-white font-mono">{Number.isFinite(m.recoveryLevels?.[key]) ? formatPrice(m.recoveryLevels[key]) : '—'}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
            <div className="grid grid-cols-3 gap-2 mt-2 pt-2 border-t border-gray-700">
              <div className="text-center">
                <div className="text-2xs text-gray-400">Size</div>
                <div className={`text-xs font-mono ${mults.size !== 1.0 ? macroStyle.text : 'text-gray-400'}`}>{mults.size}x</div>
              </div>
              <div className="text-center">
                <div className="text-2xs text-gray-400">TP</div>
                <div className={`text-xs font-mono ${mults.tp !== 1.0 ? macroStyle.text : 'text-gray-400'}`}>{mults.tp}x</div>
              </div>
              <div className="text-center">
                <div className="text-2xs text-gray-400">Offset</div>
                <div className={`text-xs font-mono ${mults.offset !== 1.0 ? macroStyle.text : 'text-gray-400'}`}>{mults.offset}x</div>
              </div>
            </div>
            <div className="text-2xs text-gray-400 mt-1">
              Updated {m.lastUpdate ? formatDateTime(m.lastUpdate, 'localStamp') : 'never'} | {m.candles?.hourly || 0}h/{m.candles?.daily || 0}d candles
            </div>
          </Card>
        )
      })()}
    </>
  )
}

export default React.memo(MacroRegimePanel)
