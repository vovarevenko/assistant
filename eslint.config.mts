import { defineConfigEslintBase } from '@govnotech/conventions/eslint'

export default defineConfigEslintBase({
  files: ['tests/**/*.ts'],
  rules: {
    // node:test settles the promise returned by test() on its own.
    '@typescript-eslint/no-floating-promises': [
      'error',
      {
        allowForKnownSafeCalls: [
          { from: 'package', name: 'test', package: 'node:test' },
        ],
      },
    ],
  },
})
