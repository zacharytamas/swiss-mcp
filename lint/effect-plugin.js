// oxlint exports its plugin and ESTree types only through RuleTester, so they are derived from it.
/** @typedef {Parameters<import('oxlint/plugins-dev').RuleTester['run']>[1]} Rule */
/** @typedef {Parameters<NonNullable<ReturnType<NonNullable<Rule['create']>>[string]>>[0]} Node */

const wrappers = new Set([
  'TSAsExpression',
  'TSSatisfiesExpression',
  'TSNonNullExpression',
  'TSInstantiationExpression',
])

/** @type {(node: Node | null | undefined, name?: string) => boolean} */
const isEffect = (node, name) =>
  node?.type === 'MemberExpression' &&
  node.object.type === 'Identifier' &&
  node.object.name === 'Effect' &&
  !node.computed &&
  (name === undefined || node.property.name === name)

// `Effect.runPromise`, `runtime.runSync` and the like turn an Effect into something that isn't one.
/** @type {(node: Node | undefined) => boolean} */
const isRunner = (node) => {
  const key = node?.type === 'MemberExpression' ? node.property : node
  return (
    (key?.type === 'Identifier' || key?.type === 'PrivateIdentifier') &&
    key.name.startsWith('run')
  )
}

// `Effect.gen(...)`, `Effect.gen(...).pipe(...)` or `Effect.scoped(Effect.gen(...))`, but not a run of one.
/** @type {(node: Node | null | undefined) => boolean} */
const isGen = (node) => {
  if (node?.type !== 'CallExpression') {
    return false
  }
  if (isEffect(node.callee, 'gen')) {
    return true
  }
  if (isRunner(node.callee) || node.arguments.some(isRunner)) {
    return false
  }
  if (node.callee.type === 'MemberExpression' && !isEffect(node.callee)) {
    return isGen(node.callee.object)
  }
  return isEffect(node.callee) && isGen(node.arguments[0])
}

/** @type {Rule} */
const noGenWrapper = {
  create(context) {
    return {
      ArrowFunctionExpression(node) {
        if (!node.expression || !isGen(node.body)) {
          return
        }
        /** @type {Node} */
        let bound = node
        while (wrappers.has(bound.parent.type)) {
          bound = bound.parent
        }
        if (bound.parent.type !== 'VariableDeclarator') {
          return
        }
        context.report({
          node: bound.parent.id,
          message:
            "Write a function that returns Effect.gen as Effect.fn('Name')(function* (...) {...}). See node_modules/effect/AGENTS.md.",
        })
      },
    }
  },
}

export default {
  meta: { name: 'effect' },
  rules: { 'no-gen-wrapper': noGenWrapper },
}
