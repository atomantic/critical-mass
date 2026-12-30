const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const routeSource = fs.readFileSync(
  path.join(__dirname, '../../../admin/src/routeChunks.js'),
  'utf8',
)
const appSource = fs.readFileSync(
  path.join(__dirname, '../../../admin/src/App.jsx'),
  'utf8',
)

const routeComponents = [
  'ConfigEditor',
  'TransactionsRegime',
  'Overview',
  'ExchangeKeysPage',
  'NotificationsConfig',
  'BackupRestore',
  'RegimeDashboard',
]

// The render-observable route behaviour (shared loading status, chunk-failure
// recovery, per-fund remounts) is covered by admin/tests/app-route-loading.test.jsx.
// What remains cannot be observed by rendering: that route modules are split
// into lazy chunks instead of static imports.
describe('admin route code splitting', () => {
  it('loads route-only dashboard modules through dynamic imports', () => {
    for (const component of routeComponents) {
      const inlineLazy = new RegExp(
        `const ${component} = lazyRoute\\(routePaths\\.\\w+, \\(\\) => import\\(['"]\\./components/${component}['"]\\)\\)`,
      )
      const sharedLazy = new RegExp(
        `const (\\w+) = \\(\\) => import\\(['"]\\./components/${component}['"]\\)[\\s\\S]*?const ${component} = lazyRoute\\(routePaths\\.\\w+, \\1\\)`,
      )
      assert.ok(
        inlineLazy.test(routeSource) || sharedLazy.test(routeSource),
        `expected ${component} to be lazily loaded via lazyRoute`,
      )
      assert.doesNotMatch(
        routeSource + appSource,
        new RegExp(`import ${component} from ['\"]\\./components/${component}['\"]`),
      )
    }
  })
})
