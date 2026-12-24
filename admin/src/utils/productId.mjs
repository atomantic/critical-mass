import {
  getBaseCurrency,
  getQuoteCurrency as getSharedQuoteCurrency,
} from '../../../shared/product-id.mjs'

export { getBaseCurrency }

// Extract quote currency from product ID (e.g., "BTC-USDC" -> "USDC", "CRO_USD" -> "USD", "BTCUSD" -> "USD")
export function getQuoteCurrency(productId) {
  return getSharedQuoteCurrency(productId, { defaultQuote: 'USDC' })
}
