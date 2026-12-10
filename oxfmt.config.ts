import { defineConfig } from 'oxfmt'
import ultracite from 'ultracite/oxfmt'

export default defineConfig({
  ...ultracite,
  printWidth: 80,
  singleQuote: true,
  semi: false,
  sortImports: {
    newlinesBetween: false,
    partitionByNewline: true,
  },
})
