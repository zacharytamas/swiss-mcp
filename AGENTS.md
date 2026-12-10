# Agent conventions

## Read Effect's own agent guide before writing Effect code

The `effect` package ships best-practice guidance for agents at `node_modules/effect/AGENTS.md`. Read it before you write or change Effect code. A new worktree has no `node_modules`, so run `bun install` first. Its examples put Schemas and errors next to the code that uses them. The location rules below still apply here.

The `effect/no-gen-wrapper` rule in `lint/effect-plugin.js` enforces the guide's "use `Effect.fn` instead of a function that returns `Effect.gen`" advice. `lint/effect.test.ts` covers it.

## Named Schemas live in `*-schema.ts`

A named Schema goes in a sibling file named after the module that primarily uses it. A named Schema is a variable or function whose value is a `Schema.*` expression, or a factory that returns one. For example, `src/due.ts` imports its Schemas from `src/due-schema.ts`.

- Export what the module needs. Keep helpers that only build those Schemas (e.g. `Name`, `LocalDateTime` in `due-schema.ts`) unexported.
- Inline, unnamed Schemas at a call site (e.g. `contract(Schema.Struct({ op: ... }), ...)`) stay where they are.
- Values produced from a Schema (`Schema.decodeUnknownSync(Reminder)(payload)`, `Schema.is(Reminder)`, `Schema.isNonEmpty()`) are not Schemas and may live anywhere. Combinators that return a Schema (`Schema.decodeTo`, `Schema.encodeTo`, `Schema.decode`, `Schema.make`, `Schema.toCodecJson`) are Schemas.
- Tests (`*.test.ts`) may define throwaway Schemas inline.

The `location/schema-location` rule in `lint/location-plugin.js` enforces this as an oxlint JS plugin, so `bun run check` fails on a named Schema anywhere else.

## Error classes live in `*-errors.ts`

A class that extends `Schema.TaggedError`, `Schema.Error`, `Data.TaggedError`, `Data.Error` or `Error` goes in a sibling `*-errors.ts` file, along with the union type of those errors. For example, `src/shortcuts.ts` imports its errors from `src/shortcuts-errors.ts`. Field records shared only by the errors (e.g. `fields`) stay unexported there. Tests may define error classes inline.

The `location/error-location` rule in the same plugin enforces this. `lint/location.test.ts` covers both rules, so add a case there when you change either one.

# Ultracite Code Standards

This project uses **Ultracite**, a zero-config preset that enforces strict code quality standards through automated formatting and linting.

## Quick Reference

- **Format code**: `bunx ultracite fix`
- **Check for issues**: `bunx ultracite check`
- **Diagnose setup**: `bunx ultracite doctor`

Oxlint + Oxfmt (the underlying engine) provides robust linting and formatting. Most issues are automatically fixable.

---

## Core Principles

Write code that is **accessible, performant, type-safe, and maintainable**. Focus on clarity and explicit intent over brevity.

### Type Safety & Explicitness

- Use explicit types for function parameters and return values when they enhance clarity
- Prefer `unknown` over `any` when the type is genuinely unknown
- Use const assertions (`as const`) for immutable values and literal types
- Leverage TypeScript's type narrowing instead of type assertions
- Use meaningful variable names instead of magic numbers - extract constants with descriptive names

### Modern JavaScript/TypeScript

- Write functions as arrow functions assigned to `const`, and define them above where they're used
- Prefer `for...of` loops over `.forEach()` and indexed `for` loops
- Use optional chaining (`?.`) and nullish coalescing (`??`) for safer property access
- Prefer template literals over string concatenation
- Use destructuring for object and array assignments
- Use `const` by default, `let` only when reassignment is needed, never `var`

### Async & Promises

- Always `await` promises in async functions - don't forget to use the return value
- Use `async/await` syntax instead of promise chains for better readability
- Handle errors appropriately in async code with try-catch blocks
- Don't use async functions as Promise executors

### React & JSX

- Use function components over class components
- Call hooks at the top level only, never conditionally
- When a hook dependency rule fires, first check whether the effect is needed, and whether adding the dependency changes when it runs
- Use the `key` prop for elements in iterables (prefer unique IDs over array indices)
- Nest children between opening and closing tags instead of passing as props
- Don't define components inside other components
- In JSX, work out a multi-way condition in a variable or helper above the `return`, not in a chain of ternaries

### Accessibility

- Use semantic HTML first; add ARIA only when no native element fits
- Provide meaningful alt text for images
- Use proper heading hierarchy
- Add labels for form inputs
- Make anything clickable a `<button>` or a link, so it works from the keyboard; don't add key handlers to a `<div>`
- Use semantic elements (`<button>`, `<nav>`, etc.) instead of divs with roles

### Error Handling & Debugging

- Remove `console.log`, `debugger`, and `alert` statements from production code
- Throw `Error` objects with descriptive messages, not strings or other values
- Use `try-catch` blocks meaningfully - don't catch errors just to rethrow them
- Prefer early returns over nested conditionals for error cases

### Code Organization

- Keep functions focused and under reasonable cognitive complexity limits
- Extract complex conditions into well-named boolean variables
- Use early returns to reduce nesting, and put braces around every `if` body, including a one-line guard
- Use a single ternary for a choice between two values. For three or more outcomes, use early returns or a lookup; never nest ternaries
- Group related code together and separate concerns
- Avoid import cycles; move shared code into a module both sides import
- Don't leave TODO or FIXME comments in new code. For an existing one, do the task, delete it if it's done, or leave it; never reword it to get past the linter

### Security

- Add `rel="noopener noreferrer"` when using `target="_blank"` on links
- Avoid `dangerouslySetInnerHTML` unless absolutely necessary
- Don't use `eval()` or assign directly to `document.cookie`
- Validate and sanitize user input

### Performance

- Avoid spread syntax in accumulators within loops
- Use top-level regex literals instead of creating them in loops, unless the regex has the `g` or `y` flag (a shared one keeps its position between calls)
- Avoid barrel files (index files that only re-export other modules) inside an app; a package's entry point is fine
- Use proper image components (e.g., Next.js `<Image>`) over `<img>` tags

### Framework-Specific Guidance

**Next.js:**

- Use Next.js `<Image>` component for images
- Use `next/head` or App Router metadata API for head elements
- Use Server Components for async data fetching instead of async Client Components

**React 19+:**

- Use ref as a prop instead of `React.forwardRef`

**Solid/Svelte/Vue/Qwik:**

- Use `class` and `for` attributes (not `className` or `htmlFor`)

---

## Testing

- Write assertions inside `it()` or `test()` blocks
- Avoid done callbacks in async tests - use async/await instead
- Don't use `.only` or `.skip` in committed code
- Keep test suites reasonably flat - avoid excessive `describe` nesting

## When Oxlint + Oxfmt Can't Help

Oxlint + Oxfmt will catch most mechanical issues automatically. Focus your attention on:

1. **Business logic correctness** - Oxlint + Oxfmt can't validate your algorithms
2. **Meaningful naming** - Use descriptive names for functions, variables, and types
3. **Architecture decisions** - Component structure, data flow, and API design
4. **Edge cases** - Handle boundary conditions and error states
5. **User experience** - Accessibility, performance, and usability considerations
6. **Documentation** - Add comments for complex logic, but prefer self-documenting code

---

Most formatting and common issues are automatically fixed by Oxlint + Oxfmt. Run `bunx ultracite fix` before committing to ensure compliance.
