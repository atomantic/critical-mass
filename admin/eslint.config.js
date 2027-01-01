import js from '@eslint/js';
import globals from 'globals';
import reactHooks from 'eslint-plugin-react-hooks';
import reactRefresh from 'eslint-plugin-react-refresh';
import { REGIME_FIELDS } from '../shared/regime-fields.mjs';

const INTERVAL_SELECTORS = [
  {
    selector: "CallExpression[callee.name='setInterval']",
    message: 'Interval timers must be UI-only, with no network reads',
  },
  {
    selector: "CallExpression[callee.property.name='setInterval']",
    message: 'Interval timers must be UI-only, with no network reads',
  },
];

// A regime setting read with a literal fallback restates a default that
// shared/regime-fields.mjs already owns (and `||` also replaces a stored 0).
// Read it with fieldValue(config, key) instead. `enabled` is too generic a name.
const REGIME_KEY_PATTERN = REGIME_FIELDS.map((field) => field.key).filter((key) => key !== 'enabled').join('|');
const REGIME_DEFAULT_SELECTORS = [
  {
    selector: `LogicalExpression[operator=/^(\\?\\?|\\|\\|)$/][right.type='Literal']:has(MemberExpression[property.name=/^(${REGIME_KEY_PATTERN})$/])`,
    message: 'Read regime settings with fieldValue(config, key) from utils/regimeFieldValue.mjs, not a literal fallback',
  },
];

// The fund pages share one money, price and quantity style, owned by utils/format.mjs
// (the only file exempt from these). A base-asset quantity goes through formatAsset,
// and formatUsd takes no grouping or locale option.
const FORMAT_SELECTORS = [
  {
    selector: "CallExpression[callee.property.name='toFixed'][arguments.0.value=8]",
    message: 'Format a base-asset quantity with formatAsset from utils/format.mjs, not toFixed(8)',
  },
  {
    selector: "Property[key.name=/^(grouping|locale)$/], Property[key.value=/^(grouping|locale)$/]",
    message: 'formatUsd has one style: do not pass a grouping or locale option',
  },
];

const CONTRAST_MESSAGE = 'Below the 4.5:1 text contrast floor';
const CONTRAST_PATTERNS = [
  'text-gray-(500|600)',
  'placeholder-gray-(400|500|600)',
  'bg-(green|yellow|red)-600',
  'text-red-500',
  'text-(red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-[0-9]+\\/[0-9]+',
];
// ESLint replaces rule options across config blocks instead of merging them, so the
// .jsx block repeats INTERVAL_SELECTORS and adds the class-string selectors. The
// block below it repeats both and adds RAW_BUTTON_SELECTORS, so files under
// src/components/ui/ keep the interval and contrast checks and are exempt only from
// the button rule.
const CONTRAST_SELECTORS = CONTRAST_PATTERNS.flatMap((pattern) => [
  { selector: `Literal[value=/${pattern}/]`, message: CONTRAST_MESSAGE },
  { selector: `TemplateElement[value.raw=/${pattern}/]`, message: CONTRAST_MESSAGE },
]);

// Tailwind CSS v4 renamed these v3 utilities and moved the important modifier from
// a leading prefix (`!bg-gray-900`) to a trailing suffix (`bg-gray-900!`). Local
// accessibility policy also prefers `outline-hidden` over `outline-none` so focus
// indicators remain visible in forced-colors mode. Optional prefix and suffix
// important modifiers are matched on every utility rule. Bare `rounded`,
// `outline-none`, and leading `!` are scoped to class-valued JSX attributes,
// variables, assignments, defaults, and object properties matching class naming
// conventions (e.g. `className`, `*Class`, `*ClassName`, `*Classes`) so non-class
// strings, prose, and unrelated identifiers like `classification` do not trigger
// false positives.
const TAILWIND_V3_PREFIX = '(^|[\\s:])!?';
const TAILWIND_V3_SUFFIX = '!?($|\\s)';
const TAILWIND_V3_CLASS_NAME_PATTERN = '/(?:^|_)class(?:Names?|_?names?|es)?$|(?:^|_)CLASS(?:_?NAMES?|ES)?$|Class(?:Names?|es)?$/';
const TAILWIND_V3_CLASS_CONTEXT = ':matches('
  + `JSXAttribute[name.name=${TAILWIND_V3_CLASS_NAME_PATTERN}], `
  + `VariableDeclarator[id.name=${TAILWIND_V3_CLASS_NAME_PATTERN}], `
  + `AssignmentExpression[left.name=${TAILWIND_V3_CLASS_NAME_PATTERN}], `
  + `AssignmentExpression[left.property.name=${TAILWIND_V3_CLASS_NAME_PATTERN}], `
  + `AssignmentPattern[left.name=${TAILWIND_V3_CLASS_NAME_PATTERN}], `
  + `Property[key.name=${TAILWIND_V3_CLASS_NAME_PATTERN}], `
  + `Property[key.value=${TAILWIND_V3_CLASS_NAME_PATTERN}]`
  + ')';
const TAILWIND_V3_CLASS_RULES = [
  {
    pattern: `${TAILWIND_V3_PREFIX}rounded${TAILWIND_V3_SUFFIX}`,
    message: 'Use Tailwind v4 `rounded-sm` instead of deprecated v3 `rounded`',
    classContextOnly: true,
  },
  {
    pattern: `${TAILWIND_V3_PREFIX}rounded-(t|r|b|l|tl|tr|bl|br|s|e|ss|se|es|ee)${TAILWIND_V3_SUFFIX}`,
    message: 'Use Tailwind v4 `rounded-*-sm` (e.g. `rounded-r-sm`) instead of deprecated bare directional `rounded-*`',
  },
  {
    pattern: `${TAILWIND_V3_PREFIX}break-words${TAILWIND_V3_SUFFIX}`,
    message: 'Use Tailwind v4 `wrap-break-word` instead of deprecated v3 `break-words`',
  },
  {
    pattern: `${TAILWIND_V3_PREFIX}bg-gradient-to-(t|tr|r|br|b|bl|l|tl)${TAILWIND_V3_SUFFIX}`,
    message: 'Use Tailwind v4 `bg-linear-to-*` instead of deprecated v3 `bg-gradient-to-*`',
  },
  {
    pattern: `${TAILWIND_V3_PREFIX}outline-none${TAILWIND_V3_SUFFIX}`,
    message: 'Use `outline-hidden` instead of `outline-none` so focus indicators remain visible in forced-colors mode',
    classContextOnly: true,
  },
  {
    pattern: '(^|[\\s:])!(-?[a-zA-Z]|\\[)',
    message: 'Use Tailwind v4 trailing `!` important modifier (e.g. `bg-gray-900!`) instead of deprecated v3 leading `!` prefix',
    classContextOnly: true,
  },
];
const TAILWIND_V3_SELECTORS = TAILWIND_V3_CLASS_RULES.flatMap(({ pattern, message, classContextOnly }) => {
  const prefix = classContextOnly ? `${TAILWIND_V3_CLASS_CONTEXT} ` : '';
  return [
    { selector: `${prefix}Literal[value=/${pattern}/]`, message },
    { selector: `${prefix}TemplateElement[value.raw=/${pattern}/]`, message },
  ];
});

const RAW_BUTTON_SELECTORS = [
  { selector: "JSXOpeningElement[name.name='button']", message: 'Use components/ui/Button' },
];

const RAW_PRIMITIVE_SELECTORS = [
  {
    selector: "JSXOpeningElement[name.name='input']:has(JSXAttribute[name.name='type'][value.value='checkbox'])",
    message: 'Use FormCheckbox from components/ui/FormControls',
  },
  {
    selector: "JSXOpeningElement:has(JSXAttribute[name.name='role'][value.value='switch'])",
    message: 'Use components/ui/ToggleSwitch',
  },
  {
    selector: 'JSXText[raw=/(&#9654;|&#x25b6;|▶)/i]',
    message: 'Use Chevron from components/ui/CollapsibleSection',
  },
  {
    selector: 'Literal[value=/▶/]',
    message: 'Use Chevron from components/ui/CollapsibleSection',
  },
  {
    selector: 'TemplateElement[value.raw=/▶/]',
    message: 'Use Chevron from components/ui/CollapsibleSection',
  },
];

export default [
  { ignores: ['dist/**', 'node_modules/**'] },
  js.configs.recommended,
  {
    files: ['src/**/*.{js,jsx,mjs}', 'tests/**/*.{js,jsx,mjs}', '*.js'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
    plugins: {
      'react-hooks': reactHooks,
    },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
      'no-unused-vars': ['error', { varsIgnorePattern: '^_', args: 'none', ignoreRestSiblings: true, caughtErrorsIgnorePattern: '^_' }],
    },
  },
  {
    files: ['src/**/*.{js,jsx,mjs}'],
    languageOptions: { globals: globals.browser },
    plugins: { 'react-refresh': reactRefresh },
    rules: { 'react-refresh/only-export-components': ['warn', { allowConstantExport: true }] },
  },
  {
    files: ['src/**/*.{js,jsx,mjs}'],
    rules: {
      'no-alert': 'error',
      'no-restricted-imports': ['error', {
        paths: [
          {
            name: 'react',
            importNames: ['default'],
            message: "Use direct named imports from 'react' (e.g. import { memo, useState } from 'react') instead of default React import.",
          },
          {
            name: 'react-dom/client',
            importNames: ['default'],
            message: "Use direct named imports from 'react-dom/client' (e.g. import { createRoot } from 'react-dom/client') instead of default ReactDOM import.",
          },
        ],
        patterns: [{
          group: ['**/usePolling', '**/usePolling.js'],
          message: 'Refresh from realtime events instead of polling',
        }],
      }],
      'no-restricted-syntax': ['error', ...INTERVAL_SELECTORS, ...REGIME_DEFAULT_SELECTORS, ...FORMAT_SELECTORS],
    },
  },
  {
    files: ['src/**/*.jsx'],
    rules: {
      'no-restricted-syntax': ['error', ...INTERVAL_SELECTORS, ...CONTRAST_SELECTORS, ...TAILWIND_V3_SELECTORS, ...REGIME_DEFAULT_SELECTORS, ...FORMAT_SELECTORS],
    },
  },
  {
    files: ['src/**/*.jsx'],
    ignores: ['src/components/ui/**'],
    rules: {
      'no-restricted-syntax': ['error', ...INTERVAL_SELECTORS, ...CONTRAST_SELECTORS, ...TAILWIND_V3_SELECTORS, ...REGIME_DEFAULT_SELECTORS, ...FORMAT_SELECTORS, ...RAW_BUTTON_SELECTORS, ...RAW_PRIMITIVE_SELECTORS],
    },
  },
  {
    files: ['src/utils/format.mjs'],
    rules: {
      'no-restricted-syntax': ['error', ...INTERVAL_SELECTORS, ...REGIME_DEFAULT_SELECTORS],
    },
  },
  {
    files: ['tests/**/*.{js,jsx,mjs}'],
    languageOptions: { globals: { ...globals.browser, ...globals.node, ...globals.vitest } },
    rules: {
      'no-unused-vars': ['error', { varsIgnorePattern: '^(_|React$)', args: 'none', ignoreRestSiblings: true, caughtErrorsIgnorePattern: '^_' }],
    },
  },
  {
    files: ['*.js'],
    languageOptions: { globals: globals.node },
  },
];
