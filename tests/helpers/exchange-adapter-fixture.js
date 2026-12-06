// @ts-check

/** @typedef {import('../../src/types').ExchangeAdapter} ExchangeAdapter */
/** @typedef {import('../../src/types').OrderDetails} OrderDetails */
/** @typedef {Partial<Omit<OrderDetails, 'status'>> & {status?: string}} OrderEvidence */
/** @typedef {import('../../src/types').OrderFill} OrderFill */
/** @typedef {Partial<{[K in keyof OrderFill]: OrderFill[K] extends number ? number|string : OrderFill[K]}>} FillEvidence */

/**
 * Minimal transport implementations for tests. Exchanges can omit order fields
 * or return unexpected statuses. A fixture can model either case without
 * requiring unrelated adapter methods.
 * @typedef {Omit<Partial<ExchangeAdapter>, 'getOrder'|'findOrderByClientOrderId'|'placeLimitBuy'|'placeLimitSell'|'getCandles'|'getOpenOrders'|'getOrderFills'|'getAccountBalance'|'loadCredentials'> & {
 *   getOrder?: (orderId: string) => Promise<OrderEvidence|null>,
 *   findOrderByClientOrderId?: (clientOrderId: string, productId?: string|null, options?: {placedAt?: number}) => Promise<OrderEvidence|null>,
 *   placeLimitBuy?: (...args: Parameters<ExchangeAdapter['placeLimitBuy']>) => Promise<Partial<Awaited<ReturnType<ExchangeAdapter['placeLimitBuy']>>>>,
 *   placeLimitSell?: (...args: Parameters<ExchangeAdapter['placeLimitSell']>) => Promise<Partial<Awaited<ReturnType<ExchangeAdapter['placeLimitSell']>>>>,
 *   getOpenOrders?: (...args: Parameters<ExchangeAdapter['getOpenOrders']>) => Promise<Array<Partial<import('../../src/types').OpenOrder>> & {incomplete?: boolean}|{orders: unknown[]}|null>,
 *   getOrderFills?: (orderId: string) => Promise<FillEvidence[]>,
 *   getAccountBalance?: (currency: string) => Promise<{available: number|string, hold?: number, total?: number}>,
 *   loadCredentials?: () => Partial<import('../../src/types').ApiCredentials>,
 *   getCandles?: (...args: Parameters<ExchangeAdapter['getCandles']>) => Promise<Partial<import('../../src/types').Candle>[]>
 * }} AdapterFixture
 */

/**
 * @template {AdapterFixture} T
 * @param {T} fixture
 * @returns {T & ExchangeAdapter}
 */
function exchangeAdapterFixture(fixture) {
  // Leave the original object and method availability intact for capability
  // checks and tests of missing exchange evidence.
  return /** @type {T & ExchangeAdapter} */ (fixture);
}

module.exports = { exchangeAdapterFixture };
