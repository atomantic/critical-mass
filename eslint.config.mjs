import js from '@eslint/js';
import globals from 'globals';

const baseRules = {
  ...js.configs.recommended.rules,
  'no-unused-vars': ['error', {
    varsIgnorePattern: '^_',
    argsIgnorePattern: '^_',
    caughtErrorsIgnorePattern: '^_',
    ignoreRestSiblings: true,
  }],
};

export default [
  { ignores: ['admin/**', 'node_modules/**'] },
  {
    files: [
      'src/**/*.js',
      'engines/**/*.js',
      'scripts/**/*.js',
      'server.js',
      'index.js',
      'ecosystem.config.cjs',
    ],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'commonjs',
      globals: globals.node,
    },
    rules: baseRules,
  },
  {
    files: ['shared/**/*.mjs'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: globals.node,
    },
    rules: baseRules,
  },
];
