import { formatDateTime } from '../../utils/format.mjs'
import React from 'react'

// The depression score and its components. Information only: the recommended
// level comes from the long-term trend, not from this score.
export default function LongTermBiasDetails({ bias }) {
  if (!bias) return null
  if (!bias.ready) {
    return (
      <div className="text-2xs text-gray-400">
        Need ≥30 daily candles for the depression score. Currently have {bias.sampleSize || 0}.
        {bias.cache?.lastRefresh ? ` Last refresh ${formatDateTime(bias.cache.lastRefresh, 'localStamp')}.` : ' Refreshing...'}
      </div>
    )
  }
  const c = bias.components || {}
  const coveragePct = bias.cache?.coveragePct || 0
  const scorePct = (bias.score * 100).toFixed(0)
  return (
    <>
      <div className="space-y-1 text-2xs">
        <div className="flex items-center justify-between">
          <span className="text-gray-300">Depression score (information only)</span>
          <span className="font-mono text-gray-300">{scorePct}/100</span>
        </div>
        <div className="flex items-center justify-between">
          <span className="text-gray-400">Percentile of range ({(c.percentile?.weight * 100 || 0).toFixed(0)}%)</span>
          <span className="font-mono text-gray-300">{((c.percentile?.score || 0) * 100).toFixed(0)}</span>
        </div>
        <div className="flex items-center justify-between">
          <span className="text-gray-400">Drawdown from high ({(c.drawdown?.weight * 100 || 0).toFixed(0)}%)</span>
          <span className="font-mono text-gray-300">
            {((c.drawdown?.score || 0) * 100).toFixed(0)}
            <span className="text-gray-400 ml-1">(-{(c.drawdown?.drawdownPct || 0).toFixed(1)}%)</span>
          </span>
        </div>
        <div className="flex items-center justify-between">
          <span className="text-gray-400">Z-score vs mean ({(c.zscore?.weight * 100 || 0).toFixed(0)}%)</span>
          <span className="font-mono text-gray-300">
            {((c.zscore?.score || 0) * 100).toFixed(0)}
            <span className="text-gray-400 ml-1">(σ {(c.zscore?.zscore || 0).toFixed(2)})</span>
          </span>
        </div>
      </div>

      <div className="text-2xs text-gray-400 mt-2 pt-2 border-t border-gray-700 flex items-center justify-between">
        <span>
          {bias.sampleSize || 0} / {bias.cache?.lookbackDays || 0}d
          <span className="text-gray-400 ml-1">({coveragePct.toFixed(0)}%)</span>
        </span>
        {bias.cache?.lastRefresh && (
          <span>refreshed {formatDateTime(bias.cache.lastRefresh, 'localStamp')}</span>
        )}
      </div>
    </>
  )
}
