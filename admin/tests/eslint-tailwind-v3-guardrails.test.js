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

describe('ESLint Tailwind v3 deprecation guardrails', () => {
  const eslint = createLinter()

  const rejectedCases = [
    {
      name: 'bare rounded in className literal',
      snippet: 'export default function Demo() { return <div className="p-2 rounded bg-gray-800" /> }\n',
      expectedMessage: 'rounded-sm',
    },
    {
      name: 'bare rounded in className template literal',
      snippet: 'export default function Demo({ extra }) { return <div className={`p-2 rounded ${extra}`} /> }\n',
      expectedMessage: 'rounded-sm',
    },
    {
      name: 'bare rounded with variant prefix',
      snippet: 'export default function Demo() { return <div className="hover:rounded" /> }\n',
      expectedMessage: 'rounded-sm',
    },
    {
      name: 'bare rounded in className variable literal',
      snippet: 'export default function Demo() { const className = "inline-flex items-center rounded text-xs"; return <div className={className} /> }\n',
      expectedMessage: 'rounded-sm',
    },
    {
      name: 'bare rounded in *Class variable template literal',
      snippet: 'export default function Demo({ extra }) { const chipClass = `inline-flex rounded ${extra}`; return <span className={chipClass} /> }\n',
      expectedMessage: 'rounded-sm',
    },
    {
      name: 'bare rounded in classes array variable',
      snippet: 'export default function Demo() { const classes = ["p-2", "rounded", "text-xs"]; return <div className={classes.join(" ")} /> }\n',
      expectedMessage: 'rounded-sm',
    },
    {
      name: 'bare rounded in className object property',
      snippet: 'export default function Demo() { const badge = { label: "OK", className: "rounded bg-gray-800" }; return <span className={badge.className}>{badge.label}</span> }\n',
      expectedMessage: 'rounded-sm',
    },
    {
      name: 'bare rounded in className default parameter',
      snippet: 'export default function Demo({ className = "rounded p-2" }) { return <div className={className} /> }\n',
      expectedMessage: 'rounded-sm',
    },
    {
      name: 'bare rounded in class variable reassignment',
      snippet: 'export default function Demo({ active }) { let chipClass = "p-2"; if (active) chipClass = "rounded p-2"; return <div className={chipClass} /> }\n',
      expectedMessage: 'rounded-sm',
    },
    {
      name: 'bare rounded with v4 important suffix (rounded!)',
      snippet: 'export default function Demo() { return <div className="p-2 rounded! bg-gray-800" /> }\n',
      expectedMessage: 'rounded-sm',
    },
    {
      name: 'bare rounded with legacy important prefix (!rounded)',
      snippet: 'export default function Demo() { return <div className="p-2 !rounded bg-gray-800" /> }\n',
      expectedMessage: 'rounded-sm',
    },
    {
      name: 'bare rounded with variant and important prefix/suffix in class variable',
      snippet: 'export default function Demo() { const chipClass = "hover:!rounded"; return <div className={chipClass} /> }\n',
      expectedMessage: 'rounded-sm',
    },
    {
      name: 'bare directional rounded-r',
      snippet: 'export default function Demo() { return <div className="border-l-2 rounded-r p-3" /> }\n',
      expectedMessage: 'rounded-*-sm',
    },
    {
      name: 'bare directional rounded-r with v4 important suffix (rounded-r!)',
      snippet: 'export default function Demo() { return <div className="border-l-2 rounded-r! p-3" /> }\n',
      expectedMessage: 'rounded-*-sm',
    },
    {
      name: 'bare directional rounded-r with legacy important prefix (!rounded-r)',
      snippet: 'export default function Demo() { return <div className="border-l-2 !rounded-r p-3" /> }\n',
      expectedMessage: 'rounded-*-sm',
    },
    {
      name: 'deprecated break-words in className literal',
      snippet: 'export default function Demo() { return <span className="text-xs break-words" /> }\n',
      expectedMessage: 'wrap-break-word',
    },
    {
      name: 'deprecated break-words with variant and v4 important suffix (hover:break-words!)',
      snippet: 'export default function Demo() { return <span className="text-xs hover:break-words!" /> }\n',
      expectedMessage: 'wrap-break-word',
    },
    {
      name: 'deprecated break-words with legacy important prefix (!break-words)',
      snippet: 'export default function Demo() { return <span className="text-xs !break-words" /> }\n',
      expectedMessage: 'wrap-break-word',
    },
    {
      name: 'deprecated break-words in template literal before interpolation',
      snippet: 'export default function Demo({ compact }) { return <div className={`text-xs break-words${compact ? " max-h-24" : ""}`} /> }\n',
      expectedMessage: 'wrap-break-word',
    },
    {
      name: 'deprecated bg-gradient-to-l',
      snippet: 'export default function Demo() { return <div className="bg-gradient-to-l from-gray-900 to-transparent" /> }\n',
      expectedMessage: 'bg-linear-to-*',
    },
    {
      name: 'deprecated bg-gradient-to-l with v4 important suffix (bg-gradient-to-l!)',
      snippet: 'export default function Demo() { return <div className="bg-gradient-to-l! from-gray-900 to-transparent" /> }\n',
      expectedMessage: 'bg-linear-to-*',
    },
    {
      name: 'deprecated bg-gradient-to-l with legacy important prefix (!bg-gradient-to-l)',
      snippet: 'export default function Demo() { return <div className="!bg-gradient-to-l from-gray-900 to-transparent" /> }\n',
      expectedMessage: 'bg-linear-to-*',
    },
    {
      name: 'deprecated bg-gradient-to-r in template literal',
      snippet: 'export default function Demo({ from }) { return <div className={`bg-gradient-to-r ${from} to-transparent`} /> }\n',
      expectedMessage: 'bg-linear-to-*',
    },
    {
      name: 'outline-none in className literal',
      snippet: 'export default function Demo() { return <div className="focus-visible:outline-none focus-visible:ring-2" /> }\n',
      expectedMessage: 'forced-colors',
    },
    {
      name: 'bare outline-none in template literal',
      snippet: 'export default function Demo({ extra }) { return <div className={`outline-none ${extra}`} /> }\n',
      expectedMessage: 'outline-hidden',
    },
    {
      name: 'outline-none with v4 important suffix (focus:outline-none!)',
      snippet: 'export default function Demo() { return <div className="focus:outline-none! ring-2" /> }\n',
      expectedMessage: 'outline-hidden',
    },
    {
      name: 'deprecated leading ! important prefix in className literal (!bg-gray-900)',
      snippet: 'export default function Demo() { return <div className="!bg-gray-900 text-xs" /> }\n',
      expectedMessage: 'trailing `!`',
    },
    {
      name: 'deprecated leading ! important prefix in custom *Class JSX attribute',
      snippet: 'export default function Demo() { return <input inputClass="!bg-gray-900 text-xs" controlClassName="p-2 !bg-gray-900" /> }\n',
      expectedMessage: 'trailing `!`',
    },
    {
      name: 'deprecated leading ! important prefix with variant (hover:!bg-gray-900)',
      snippet: 'export default function Demo() { return <div className="hover:!bg-gray-900" /> }\n',
      expectedMessage: 'trailing `!`',
    },
    {
      name: 'deprecated leading ! important prefix on negative utility (!-mt-2)',
      snippet: 'export default function Demo() { return <div className="!-mt-2 p-2" /> }\n',
      expectedMessage: 'trailing `!`',
    },
    {
      name: 'deprecated leading ! important prefix on arbitrary property (![color:red])',
      snippet: 'export default function Demo() { return <div className="![color:red] hover:![margin:0]" /> }\n',
      expectedMessage: 'trailing `!`',
    },
    {
      name: 'deprecated leading ! important prefix in class variable template literal',
      snippet: 'export default function Demo({ extra }) { const chipClass = `p-2 !rounded-sm ${extra}`; return <div className={chipClass} /> }\n',
      expectedMessage: 'trailing `!`',
    },
  ]

  for (const { name, snippet, expectedMessage } of rejectedCases) {
    it(`rejects ${name} in src/components/**`, async () => {
      const messages = await lintSnippet(eslint, snippet, 'src/components/Demo.jsx')
      expect(messages.length).toBeGreaterThan(0)
      expect(messages.some(m => m.message.includes(expectedMessage))).toBe(true)
    })

    it(`rejects ${name} in src/components/ui/**`, async () => {
      const messages = await lintSnippet(eslint, snippet, 'src/components/ui/Demo.jsx')
      expect(messages.length).toBeGreaterThan(0)
      expect(messages.some(m => m.message.includes(expectedMessage))).toBe(true)
    })
  }

  const acceptedCases = [
    {
      name: 'Tailwind v4 rounded-sm, rounded-r-sm, wrap-break-word, and bg-linear-to-l',
      snippet: 'export default function Demo({ extra }) { return <div className={`rounded-sm rounded-r-sm wrap-break-word bg-linear-to-l ${extra}`} /> }\n',
    },
    {
      name: 'Tailwind v4 utilities with trailing important suffix (rounded-sm!, rounded-r-sm!, rounded-full!, wrap-break-word!, bg-linear-to-l!, bg-gray-900!, outline-hidden!)',
      snippet: 'export default function Demo() { const className = "rounded-sm! rounded-r-sm! rounded-full! hover:wrap-break-word! bg-linear-to-l! bg-gray-900! focus-visible:outline-hidden!"; return <div className={className} /> }\n',
    },
    {
      name: 'Tailwind v4 outline-hidden and trailing ! in JSX class attributes',
      snippet: 'export default function Demo() { return <div className="focus-visible:outline-hidden focus-visible:ring-2" inputClass="bg-gray-900! text-xs" controlClassName="hover:bg-gray-900! text-xs" /> }\n',
    },
    {
      name: 'other valid rounded utilities (rounded-md, rounded-lg, rounded-full, rounded-none, rounded-[4px])',
      snippet: 'export default function Demo() { return <div className="rounded-md rounded-lg rounded-full rounded-none rounded-[4px]" /> }\n',
    },
    {
      name: 'dynamic rounded-* template prefix',
      snippet: 'export default function Demo({ size }) { return <div className={`rounded-${size}`} /> }\n',
    },
    {
      name: 'English prose containing "rounded" in JSX text',
      snippet: 'export default function Demo() { return <p>Values are rounded to 2 decimal places.</p> }\n',
    },
    {
      name: 'English prose containing "rounded" in title and aria-label attributes',
      snippet: 'export default function Demo() { return <span title="Prices are rounded to the nearest cent" aria-label="Amount rounded down">$1.00</span> }\n',
    },
    {
      name: 'English prose containing "rounded" or "rounded!" in non-class variables and object labels',
      snippet: 'const note = "Prices are rounded to 2 decimals";\nconst badge = { label: "Values are rounded!", className: "rounded-sm" };\nexport default function Demo({ n }) { const msg = `Value rounded to ${n} places`; return <p title={note} className={badge.className}>{badge.label} {msg}</p> }\n',
    },
    {
      name: 'non-class strings and prose containing leading exclamation marks',
      snippet: 'const note = "!important notice";\nconst badge = { label: "!alert", className: "bg-gray-900!" };\nexport default function Demo({ code }) { const msg = `Error: !${code}`; return <p title="!warning" aria-label="!info" className={badge.className}>!ok {note} {badge.label} {msg}</p> }\n',
    },
    {
      name: 'non-class prose containing "outline-none" in JSX attributes, variables, and labels',
      snippet: 'const help = "Avoid outline-none when a visible forced-colors outline is required";\nconst item = { description: "Use outline-hidden instead of outline-none" };\nexport default function Demo() { return <p title="Use outline-none when drawing an alternative focus indicator">{help} {item.description}</p> }\n',
    },
    {
      name: 'non-class identifiers containing "class" substring (e.g. classification, aiClassification)',
      snippet: 'export default function Demo({ classification = "!critical" }) { const aiClassification = "!alert"; const info = { classification: "rounded outline-none !warn" }; return <p data-classification="!ok">{classification} {aiClassification} {info.classification}</p> }\n',
    },
  ]

  for (const { name, snippet } of acceptedCases) {
    it(`accepts ${name}`, async () => {
      const messages = await lintSnippet(eslint, snippet, 'src/components/Demo.jsx')
      expect(messages).toHaveLength(0)
    })
  }
})
