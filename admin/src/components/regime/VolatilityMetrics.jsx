import Card from '../ui/Card'
import { quoteFormatters } from '../../utils/format.mjs'
import React from 'react'

function VolatilityMetrics({ market, quoteCurrency }) {
  const { formatPrice } = quoteFormatters(quoteCurrency)
  return (
    <>
      <Card padding="p-3">
        <h2 className="text-xs font-medium text-gray-400 mb-2">Volatility</h2>
        <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
          <div className="flex justify-between">
            <span className="text-gray-400">ATR 1m</span>
            <span className="text-white font-mono">{formatPrice(market.atr1m)}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-gray-400">ATR 5m</span>
            <span className="text-white font-mono">{formatPrice(market.atr5m)}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-gray-400">VWAP</span>
            <span className="text-white font-mono">{formatPrice(market.vwap)}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-gray-400">VWAP Dist</span>
            <span className={`font-mono ${Math.abs(market.vwapDistance || 0) > 1 ? 'text-yellow-400' : 'text-white'}`}>
              {market.vwapDistance?.toFixed(2) || '-'} ATR
            </span>
          </div>
          <div className="flex justify-between">
            <span className="text-gray-400">RVol</span>
            <span className="text-white font-mono">{market.realizedVol?.toFixed(2) || '-'}%</span>
          </div>
          <div className="flex justify-between">
            <span className="text-gray-400">Expansion</span>
            <span className={`font-mono ${(market.realizedVol / market.volBaseline) > 1.5 ? 'text-yellow-400' : 'text-white'}`}>
              {market.volBaseline ? (market.realizedVol / market.volBaseline).toFixed(2) : '-'}x
            </span>
          </div>
        </div>
      </Card>
    </>
  )
}

export default React.memo(VolatilityMetrics)
