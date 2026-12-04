import { fieldValue } from '../../utils/regimeFieldValue.mjs'
import { formatPriceByMagnitude, formatDateTime } from '../../utils/format.mjs'
import React from 'react'
import { ConfigTooltip } from './RegimeHelp'
import { REGIME_TOOLTIPS } from './regimeTooltips'
import { MACRO_COLORS } from './regimeStyles'

export default function MacroRegimePanel({ config, macro }) {
  return (
    <>
      {config?.macroEnabled && macro && (() => {
        const m = macro
        const macroStyle = MACRO_COLORS[m.mode] || MACRO_COLORS.RANGING
        const mults = m.stale ? { size: 1.0, tp: 1.0, offset: 1.0 } : (() => {
          switch (m.mode) {
            case 'ACCUMULATION': return { size: fieldValue(config, 'macroAccumulationSizeMult'), tp: fieldValue(config, 'macroAccumulationTpMult'), offset: fieldValue(config, 'macroAccumulationOffsetMult') }
            case 'MARKUP': return { size: fieldValue(config, 'macroMarkupSizeMult'), tp: fieldValue(config, 'macroMarkupTpMult'), offset: fieldValue(config, 'macroMarkupOffsetMult') }
            case 'DECLINE': return { size: fieldValue(config, 'macroDeclineSizeMult'), tp: fieldValue(config, 'macroDeclineTpMult'), offset: fieldValue(config, 'macroDeclineOffsetMult') }
            default: return { size: 1.0, tp: 1.0, offset: 1.0 }
          }
        })()
        return (
          <div className={`bg-gray-800 rounded-lg p-3 border ${macroStyle.border}`}>
            <div className="flex items-center justify-between mb-2">
              <h3 className="text-xs font-medium text-gray-400">
                Macro Regime<ConfigTooltip tip={REGIME_TOOLTIPS.macro} align="left" width="w-80" />
              </h3>
              <span className={`px-1.5 py-0.5 rounded-sm text-2xs font-medium ${macroStyle.bg} ${macroStyle.text}`}>
                {macroStyle.label} ({m.score?.toFixed(0)})
              </span>
              {m.stale && <span role="status" className="px-1.5 py-0.5 rounded-sm text-2xs font-medium bg-gray-700 text-gray-300">Stale (neutral 1.0x)</span>}
            </div>
            <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
              <div className="flex justify-between">
                <span className="text-gray-400">21h EMA</span>
                <span className="text-white font-mono">{formatPriceByMagnitude(m.emas?.h21, { usd: true })}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-gray-400">50h EMA</span>
                <span className="text-white font-mono">{formatPriceByMagnitude(m.emas?.h50, { usd: true })}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-gray-400">200h EMA</span>
                <span className="text-white font-mono">{formatPriceByMagnitude(m.emas?.h200, { usd: true })}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-gray-400">20d EMA</span>
                <span className="text-white font-mono">{formatPriceByMagnitude(m.emas?.d20, { usd: true })}</span>
              </div>
            </div>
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
              Updated {m.lastUpdate ? formatDateTime(m.lastUpdate, 'localTime') : 'never'} | {m.candles?.hourly || 0}h/{m.candles?.daily || 0}d candles
            </div>
          </div>
        )
      })()}
    </>
  )
}
