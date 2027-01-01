import { lazyRetry } from './lib/lazyRetry'
import { matchPath, rankRoutes } from './lib/routeMatching'

export const routePaths = {
  fund: '/:exchange/:pair',
  config: '/:exchange/:pair/config',
  transactions: '/:exchange/:pair/transactions',
  charts: '/:exchange/:pair/charts',
  costBasis: '/:exchange/:pair/cost-basis',
  overview: '/',
  presets: '/presets',
  globalKeys: '/keys',
  globalKeysExchange: '/keys/:exchange',
  keys: '/:exchange/:pair/keys',
  notifications: '/notifications',
  backups: '/backups',
  systems: '/systems',
  ai: '/ai',
  logs: '/:exchange/:pair/logs',
  gateway: '/gateway',
  updown: '/updown',
  updownAnalysis: '/updown/analysis',
  sentinel: '/sentinel',
  arbitrage: '/arbitrage',
  gatewayLogs: '/gateway/logs',
}

const loadChunks = new Map()
const lazyRoute = (path, load) => {
  loadChunks.set(path, load)
  return lazyRetry(load)
}

export const ConfigEditor = lazyRoute(routePaths.config, () => import('./components/ConfigEditor'))
export const TransactionsRegime = lazyRoute(routePaths.transactions, () => import('./components/TransactionsRegime'))
export const Overview = lazyRoute(routePaths.overview, () => import('./components/Overview'))
export const AggressivenessPresets = lazyRoute(routePaths.presets, () => import('./components/AggressivenessPresets'))
const loadExchangeKeys = () => import('./components/ExchangeKeysPage')
export const ExchangeKeysPage = lazyRoute(routePaths.globalKeys, loadExchangeKeys)
loadChunks.set(routePaths.globalKeysExchange, loadExchangeKeys)
export const KeysConfig = lazyRoute(routePaths.keys, () => import('./components/KeysConfig'))
export const NotificationsConfig = lazyRoute(routePaths.notifications, () => import('./components/NotificationsConfig'))
export const BackupRestore = lazyRoute(routePaths.backups, () => import('./components/BackupRestore'))
export const RegimeDashboard = lazyRoute(routePaths.fund, () => import('./components/RegimeDashboard'))
export const Systems = lazyRoute(routePaths.systems, () => import('./components/Systems'))
export const AIProviders = lazyRoute(routePaths.ai, () => import('./components/ai/Providers'))
export const GatewayAccess = lazyRoute(routePaths.gateway, () => import('./components/GatewayAccess'))
export const UpDownDashboard = lazyRoute(routePaths.updown, () => import('./components/updown/Dashboard'))
export const ScorecardAnalysis = lazyRoute(routePaths.updownAnalysis, () => import('./components/updown/ScorecardAnalysis'))
export const SentinelDashboard = lazyRoute(routePaths.sentinel, () => import('./components/sentinel/Dashboard'))
export const ArbitrageDashboard = lazyRoute(routePaths.arbitrage, () => import('./components/arbitrage/Dashboard'))
const loadLogs = () => import('./components/LogViewer')
export const LogViewer = lazyRoute(routePaths.logs, loadLogs)
loadChunks.set(routePaths.gatewayLogs, loadLogs)

// Start fetching the route's chunk while the session request is in flight.
export function preloadInitialRoute(pathname) {
  const routes = rankRoutes([...loadChunks.keys()].map(path => ({ path })))
  const route = routes.find(({ path }) => matchPath(path, pathname))
  const load = loadChunks.get(route?.path)
  // Let the route error boundary report a failure when the route renders.
  if (load) void load().catch(() => {})
}
