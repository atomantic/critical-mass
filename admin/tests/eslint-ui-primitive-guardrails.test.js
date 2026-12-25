import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it, expect } from 'vitest'
import { ESLint } from 'eslint'

const adminDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function createLinter() {
  return new ESLint({
    cwd: adminDir,
    overrideConfigFile: path.join(adminDir, 'eslint.config.js'),
  })
}

async function lintSnippet(eslint, code, relPath) {
  const [result] = await eslint.lintText(code, {
    filePath: path.join(adminDir, relPath),
  })
  return result.messages.filter(m => m.ruleId === 'no-restricted-syntax')
}

describe('ESLint shared UI primitive guardrails', () => {
  const cases = [
    {
      name: 'raw checkbox input',
      snippet: 'export default function Demo() { return <input type="checkbox" /> }\n',
      expectedMessage: 'FormCheckbox',
    },
    {
      name: 'raw role="switch"',
      snippet: 'export default function Demo() { return <div role="switch" aria-checked="false" /> }\n',
      expectedMessage: 'ToggleSwitch',
    },
    {
      name: 'raw role="alert"',
      snippet: 'export default function Demo() { return <div role="alert">Boom</div> }\n',
      expectedMessage: 'StatusAlert',
    },
    {
      name: 'raw triangle disclosure glyph (▶)',
      snippet: 'export default function Demo() { return <span>▶</span> }\n',
      expectedMessage: 'CollapsibleSection',
    },
    {
      name: 'raw triangle disclosure entity (&#9654;)',
      snippet: 'export default function Demo() { return <span>&#9654;</span> }\n',
      expectedMessage: 'CollapsibleSection',
    },
  ]

  for (const { name, snippet, expectedMessage } of cases) {
    it(`rejects ${name} outside src/components/ui/**`, async () => {
      const eslint = createLinter()
      const messages = await lintSnippet(eslint, snippet, 'src/components/Demo.jsx')
      expect(messages.length).toBeGreaterThan(0)
      expect(messages.some(m => m.message.includes(expectedMessage))).toBe(true)
    })

    it(`allows ${name} inside src/components/ui/**`, async () => {
      const eslint = createLinter()
      const messages = await lintSnippet(eslint, snippet, 'src/components/ui/Demo.jsx')
      expect(messages).toHaveLength(0)
    })
  }
})
