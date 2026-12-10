// oxlint exports its plugin and ESTree types only through RuleTester, so they are derived from it.
/** @typedef {Parameters<import('oxlint/plugins-dev').RuleTester['run']>[1]} Rule */
/** @typedef {Parameters<NonNullable<ReturnType<NonNullable<Rule['create']>>[string]>>[0]} Node */
/** @typedef {Extract<Node, { type: 'TSAsExpression' | 'TSSatisfiesExpression' | 'TSNonNullExpression' | 'TSInstantiationExpression' }>} Wrapper */
/** @typedef {Extract<Node, { type: 'FunctionDeclaration' | 'FunctionExpression' | 'ArrowFunctionExpression' | 'TSDeclareFunction' | 'TSEmptyBodyFunctionExpression' }>} Fn */

const derived =
  /^Schema\.(?:(?:de|en)code(?:Unknown)?(?:Effect|Exit|Option|Promise|Result|Sync)|is(?:[A-Z]\w*)?|asserts|makeFilter(?:Group)?|makeIs\w*|resolveAnnotations(?:Key)?|to(?:JsonSchemaDocument|Equivalence|Formatter|Iso(?:Focus|Source)?|Representation|DifferJsonPatch|EncoderXml))$/u

const errorBases = new Set([
  'Error',
  'Schema.TaggedError',
  'Schema.Error',
  'Data.TaggedError',
  'Data.Error',
])

const wrappers = new Set([
  'TSAsExpression',
  'TSSatisfiesExpression',
  'TSNonNullExpression',
  'TSInstantiationExpression',
])
/** @type {(node: Node) => node is Wrapper} */
const isWrapper = (node) => wrappers.has(node.type)

const functions = new Set([
  'FunctionDeclaration',
  'FunctionExpression',
  'ArrowFunctionExpression',
])
/** @type {(node: Node) => node is Fn} */
const isFunction = (node) => functions.has(node.type)

// `Schema.Struct` for `Schema.Struct({}).pipe(f)`, `Error` for `Error`.
/** @type {(start: Node | null) => string | undefined} */
const rootPath = (start) => {
  let node = start
  /** @type {Extract<Node, { type: 'MemberExpression' }> | undefined} */
  let member
  while (node) {
    if (node.type === 'CallExpression') {
      node = node.callee
    } else if (node.type === 'MemberExpression') {
      member = node
      node = node.object
    } else if (isWrapper(node)) {
      node = node.expression
    } else {
      break
    }
  }
  if (!member) {
    return node?.type === 'Identifier' ? node.name : undefined
  }
  return node?.type === 'Identifier' &&
    member.object === node &&
    !member.computed
    ? `${node.name}.${member.property.name}`
    : undefined
}

/** @type {(node: Node | null) => boolean} */
const isSchema = (node) => {
  const path = rootPath(node)
  return path?.startsWith('Schema.') === true && !derived.test(path)
}

// The binding a function is assigned to, looking through `satisfies` and `as`.
/** @type {(fn: Fn) => Node | null} */
const nameOf = (fn) => {
  /** @type {Node} */
  let node = fn
  while (wrappers.has(node.parent.type)) {
    node = node.parent
  }
  return node.parent.type === 'VariableDeclarator' ? node.parent.id : fn.id
}

/** @type {Rule} */
const schemaLocation = {
  create(context) {
    if (/(?:-schema|\.test)\.ts$/u.test(context.filename)) {
      return {}
    }
    const reported = new Set()
    /** @type {(id: Node | null) => void} */
    const report = (id) => {
      if (!id || reported.has(id)) {
        return
      }
      reported.add(id)
      context.report({
        node: id,
        message:
          'Define named Schemas in a sibling *-schema.ts file (e.g. due.ts -> due-schema.ts) and import them. See AGENTS.md.',
      })
    }
    return {
      VariableDeclarator(node) {
        if (isSchema(node.init)) {
          report(node.id)
        }
      },
      ArrowFunctionExpression(node) {
        if (node.expression && isSchema(node.body)) {
          report(nameOf(node))
        }
      },
      ReturnStatement(node) {
        if (!isSchema(node.argument)) {
          return
        }
        /** @type {Node | null} */
        let fn = node.parent
        while (fn && !isFunction(fn)) {
          fn = fn.parent
        }
        if (fn) {
          report(nameOf(fn))
        }
      },
    }
  },
}

/** @type {Rule} */
const errorLocation = {
  create(context) {
    if (/(?:-errors|\.test)\.ts$/u.test(context.filename)) {
      return {}
    }
    return {
      /** @type {(node: Extract<Node, { type: 'ClassDeclaration' | 'ClassExpression' }>) => void} */
      'ClassDeclaration, ClassExpression'(node) {
        if (errorBases.has(rootPath(node.superClass))) {
          context.report({
            node: node.id ?? node,
            message:
              'Define error classes in a sibling *-errors.ts file (e.g. shortcuts.ts -> shortcuts-errors.ts) and import them. See AGENTS.md.',
          })
        }
      },
    }
  },
}

export default {
  meta: { name: 'location' },
  rules: { 'schema-location': schemaLocation, 'error-location': errorLocation },
}
