import { defineConfig } from 'oxlint'
import core from 'ultracite/oxlint/core'

export default defineConfig({
  env: core.env,
  extends: [core],
  ignorePatterns: core.ignorePatterns,
  jsPlugins: ['./lint/location-plugin.js', './lint/effect-plugin.js'],
  rules: {
    'location/schema-location': 'error',
    'location/error-location': 'error',
    'effect/no-gen-wrapper': 'error',
    // Group related classes by module across the project, as in error files and the OmniFocus fake.
    'eslint/max-classes-per-file': 'off',
  },
  options: {
    typeAware: true,
  },
  overrides: [
    {
      // Effect error classes extend `Schema.TaggedError<X>()(...)`, which this rule misreads as a throw; its autofix inserts a breaking `new`.
      files: ['src/*-errors.ts'],
      rules: { 'unicorn/throw-new-error': 'off' },
    },
    {
      // These functions are serialized with toString and run inside OmniFocus, so helpers can't live at module scope.
      files: ['src/omnifocus-scripts.ts'],
      rules: { 'unicorn/consistent-function-scoping': 'off' },
    },
    {
      // A Schema and its type share a name (`const X = Schema…` / `type X`); tsc already rejects real redeclarations.
      files: ['**/*-schema.ts'],
      rules: { 'eslint/no-redeclare': 'off' },
    },
    {
      // These drive a real app one call at a time: each call is timed, and some repeat a call to check a retry.
      files: ['scripts/verify-*.ts'],
      rules: { 'eslint/no-await-in-loop': 'off' },
    },
  ],
})
