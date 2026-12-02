// WATT lint rules. Flat config, ESLint 9.
//
// The rules that matter here are the money rules. Everything else is formatting
// opinion and is kept deliberately thin. See spec/ledger.md §2 for why the float rules
// exist.

import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      'node_modules/**',
      'dist/**',
      'build/**',
      'coverage/**',
      'site/**',
      'web/**',
      'contracts/**',
      'data/**',
    ],
  },

  js.configs.recommended,
  ...tseslint.configs.recommended,

  {
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
      globals: {
        process: 'readonly',
        console: 'readonly',
        URL: 'readonly',
        TextEncoder: 'readonly',
        TextDecoder: 'readonly',
        crypto: 'readonly',
        fetch: 'readonly',
        setTimeout: 'readonly',
        clearTimeout: 'readonly',
        setInterval: 'readonly',
        clearInterval: 'readonly',
        structuredClone: 'readonly',
        AbortController: 'readonly',
        Buffer: 'readonly',
      },
    },
    rules: {
      // `x == null` is the idiomatic null-or-undefined check and is permitted; every
      // other loose comparison is not.
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      'no-var': 'error',
      'prefer-const': 'error',
      'no-console': 'off',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/consistent-type-imports': 'error',

      // Node's type stripping cannot erase these. tsconfig `erasableSyntaxOnly`
      // catches them too; this is the second lock.
      'no-restricted-syntax': [
        'error',
        {
          selector: 'TSEnumDeclaration',
          message:
            'No enums — Node strips types at runtime and cannot erase them. Use a const object plus a union type.',
        },
        {
          selector: 'TSModuleDeclaration[kind="namespace"]',
          message: 'No namespaces — they do not erase. Use modules.',
        },
      ],
    },
  },

  // Money code. These paths may not touch floating point arithmetic at all.
  {
    files: [
      'src/ledger/**/*.ts',
      'src/payments/**/*.ts',
      'src/receipts/**/*.ts',
      'src/books/**/*.ts',
      'src/compute/metering/**/*.ts',
      'src/marketplace/**/*.ts',
    ],
    rules: {
      'no-restricted-globals': [
        'error',
        { name: 'parseFloat', message: 'No floats in money code. See spec/ledger.md §2.' },
      ],
      'no-restricted-properties': [
        'error',
        { object: 'Number', property: 'parseFloat', message: 'No floats in money code.' },
        { object: 'Math', property: 'round', message: 'Money never rounds. floor() to charge, ceil() to credit. See spec/ledger.md §3.' },
        { object: 'Math', property: 'trunc', message: 'Use Math.floor so negative amounts cannot creep upward.' },
        { object: 'Math', property: 'random', message: 'Money code must be deterministic.' },
      ],
    },
  },
);
