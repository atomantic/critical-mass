// @vitest-environment node
import { it } from 'vitest'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { createRequire } from 'node:module'

const adminDir = path.join(import.meta.dirname, '..')
const adminRequire = createRequire(import.meta.url)

it('compiles the admin stylesheet with responsive layout and accessible control utilities', async () => {
  const postcss = adminRequire('postcss')
  const config = (await import('../postcss.config.js')).default
  const plugins = Object.entries(config.plugins).map(([name, options]) =>
    adminRequire(name)({ ...options, base: adminDir, optimize: false }))
  const from = path.join(adminDir, 'src', 'index.css')
  const result = await postcss(plugins).process(await fs.readFile(from, 'utf8'), { from })
  const rules = []
  result.root.walkRules(rule => rules.push(rule))
  const findRule = selector => rules.find(rule => rule.selector === selector)
  const declaration = (rule, prop) => rule?.nodes.find(node => node.prop === prop)?.value

  assert.equal(declaration(findRule('body'), 'background-color'), 'var(--color-gray-900)')
  assert.equal(declaration(findRule('.min-h-11'), 'min-height'), 'calc(var(--spacing) * 11)')
  const wideLayout = findRule('.\\33 xl\\:max-w-\\[2000px\\]')
  assert.ok(wideLayout, 'the custom desktop breakpoint must generate its layout utility')
  assert.equal(wideLayout.parent.name, 'media')
  assert.match(wideLayout.parent.params, /width >= 120rem/)
  const focusOutline = findRule('.focus\\:outline-hidden:focus')
  assert.ok(focusOutline?.nodes.some(node => node.name === 'media' && node.params === '(forced-colors: active)'),
    'migrated focus controls retain a forced-colors outline')
  assert.ok(findRule('.rounded-sm'), 'migrated compact controls retain their border radius')
  assert.ok(findRule('.rounded-r-sm'), 'migrated directional rounded controls retain their right border radius')
  assert.ok(findRule('.wrap-break-word'), 'migrated word-wrap utility must be generated')
  assert.ok(findRule('.bg-linear-to-l'), 'migrated linear gradient utility must be generated')
  const invalidBorder = findRule('.aria-invalid\\:border-red-500[aria-invalid="true"]')
  assert.ok(invalidBorder, 'the error border is scoped to aria-invalid="true"')
  assert.equal(declaration(invalidBorder, 'border-color'), 'var(--color-red-500)')
  const placeholderRule = rules.find(rule => rule.selector.replace(/\s+/g, ' ').trim() === 'input::placeholder, textarea::placeholder')
  assert.equal(declaration(placeholderRule, 'color'), 'var(--color-gray-300)')
  assert.equal(declaration(placeholderRule, 'opacity'), '1')
  assert.match(result.css, /prefers-reduced-motion: reduce/)
  const tableTargets = rules.find(rule => rule.selector.includes('.regime-order-touch-target') && rule.selector.includes('.trade-history-touch-target'))
  assert.ok(tableTargets, 'desktop table touch-target rule must be present')
  assert.equal(declaration(tableTargets, 'min-height'), '24px')
  assert.equal(declaration(tableTargets, 'min-width'), '24px')
  const checkboxRule = findRule("input[type='checkbox']")
  assert.ok(checkboxRule, 'checkbox minimum target rule must be present')
  assert.equal(declaration(checkboxRule, 'min-width'), '24px')
  assert.equal(declaration(checkboxRule, 'min-height'), '24px')

  const rootRule = rules.find(rule => rule.selector === ':root' && declaration(rule, 'color-scheme'))
  assert.ok(rootRule, ':root dark color-scheme rule must be present')
  assert.equal(declaration(rootRule, 'color-scheme'), 'dark')
  assert.equal(declaration(rootRule, '--alert-banner-height'), '0px')

  const htmlScrollPadding = rules.find(rule => rule.selector === 'html' && declaration(rule, 'scroll-padding-bottom'))
  assert.ok(htmlScrollPadding, 'html scroll-padding-bottom rule must be present')
  assert.equal(declaration(htmlScrollPadding, 'scroll-padding-bottom'), 'calc(var(--alert-banner-height) + 1rem)')

  const globalFocusVisible = findRule(':focus-visible')
  assert.ok(globalFocusVisible, 'global :focus-visible outline rule must be present')
  assert.equal(declaration(globalFocusVisible, 'outline'), '2px solid var(--color-blue-400)')
  assert.equal(declaration(globalFocusVisible, 'outline-offset'), '2px')

  const indexHtml = await fs.readFile(path.join(adminDir, 'index.html'), 'utf8')
  assert.match(indexHtml, /<meta\s+name="color-scheme"\s+content="dark"\s*\/?>/)
})
