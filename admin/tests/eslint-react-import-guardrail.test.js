import path from 'node:path'
import { describe, it, expect } from 'vitest'
import { ESLint } from 'eslint'

const adminDir = path.resolve(import.meta.dirname, '..')

function createLinter() {
  return new ESLint({
    cwd: adminDir,
    overrideConfigFile: path.join(adminDir, 'eslint.config.js'),
  })
}

async function lintRestrictedImports(eslint, code, relPath) {
  const [result] = await eslint.lintText(code, {
    filePath: path.join(adminDir, relPath),
  })
  return result.messages.filter(m => m.ruleId === 'no-restricted-imports')
}

describe('ESLint named React import guardrails', () => {
  const eslint = createLinter()

  it("rejects default React import from 'react' under src/", async () => {
    const messages = await lintRestrictedImports(
      eslint,
      "import React from 'react'\nexport default React.memo(function Demo() { return null })\n",
      'src/components/Demo.jsx',
    )
    expect(messages).toHaveLength(1)
    expect(messages[0].message).toContain("named imports from 'react'")
  })

  it("rejects mixed default and named imports from 'react' under src/", async () => {
    const messages = await lintRestrictedImports(
      eslint,
      "import React, { useState } from 'react'\nexport default React.memo(function Demo() { const [n] = useState(0); return n })\n",
      'src/components/Demo.jsx',
    )
    expect(messages).toHaveLength(1)
    expect(messages[0].message).toContain("named imports from 'react'")
  })

  it("rejects default ReactDOM import from 'react-dom/client' under src/", async () => {
    const messages = await lintRestrictedImports(
      eslint,
      "import ReactDOM from 'react-dom/client'\nReactDOM.createRoot(document.getElementById('root'))\n",
      'src/main.jsx',
    )
    expect(messages).toHaveLength(1)
    expect(messages[0].message).toContain("named imports from 'react-dom/client'")
  })

  it("allows named imports from 'react' and 'react-dom/client' under src/", async () => {
    const messages = await lintRestrictedImports(
      eslint,
      "import { StrictMode, memo } from 'react'\nimport { createRoot } from 'react-dom/client'\nconst App = memo(function App() { return null })\ncreateRoot(document.getElementById('root')).render(<StrictMode><App /></StrictMode>)\n",
      'src/main.jsx',
    )
    expect(messages).toHaveLength(0)
  })

  it("continues rejecting usePolling imports under src/", async () => {
    const messages = await lintRestrictedImports(
      eslint,
      "import { usePolling } from '../hooks/usePolling'\nexport default function Demo() { usePolling(); return null }\n",
      'src/components/Demo.jsx',
    )
    expect(messages).toHaveLength(1)
    expect(messages[0].message).toContain('realtime events instead of polling')
  })

  it("rejects default React import from 'react' under tests/", async () => {
    const messages = await lintRestrictedImports(
      eslint,
      "import React from 'react'\nexport const el = React.createElement('div')\n",
      'tests/demo.test.jsx',
    )
    expect(messages).toHaveLength(1)
    expect(messages[0].message).toContain("named imports from 'react'")
  })

  it("rejects mixed default and named imports from 'react' under tests/", async () => {
    const messages = await lintRestrictedImports(
      eslint,
      "import React, { useState } from 'react'\nexport function Demo() { const [n] = useState(0); return React.createElement('div', null, n) }\n",
      'tests/demo.test.jsx',
    )
    expect(messages).toHaveLength(1)
    expect(messages[0].message).toContain("named imports from 'react'")
  })

  it("rejects default ReactDOM import from 'react-dom/client' under tests/", async () => {
    const messages = await lintRestrictedImports(
      eslint,
      "import ReactDOM from 'react-dom/client'\nReactDOM.createRoot(document.getElementById('root'))\n",
      'tests/demo.test.jsx',
    )
    expect(messages).toHaveLength(1)
    expect(messages[0].message).toContain("named imports from 'react-dom/client'")
  })

  it("allows named imports from 'react' and 'react-dom/client' under tests/", async () => {
    const messages = await lintRestrictedImports(
      eslint,
      "import { StrictMode, createElement } from 'react'\nimport { createRoot } from 'react-dom/client'\ncreateRoot(document.getElementById('root')).render(createElement(StrictMode))\n",
      'tests/demo.test.jsx',
    )
    expect(messages).toHaveLength(0)
  })

  it("keeps usePolling import restriction scoped to src/", async () => {
    const messages = await lintRestrictedImports(
      eslint,
      "import { usePolling } from '../src/hooks/usePolling'\nexport const fn = usePolling\n",
      'tests/demo.test.jsx',
    )
    expect(messages).toHaveLength(0)
  })
})
