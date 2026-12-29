import { parse } from 'acorn'
import { posix } from 'node:path'

const operators = new Map([
  ['+', '-'], ['-', '+'], ['*', '/'], ['/', '*'], ['%', '*'],
  ['<', '<='], ['<=', '<'], ['>', '>='], ['>=', '>'],
  ['===', '!=='], ['!==', '==='], ['==', '!='], ['!=', '=='],
  ['&&', '||'], ['||', '&&']
])
const functionTypes = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'])

function walk(root, visit) {
  const stack = [root]
  while (stack.length) {
    const node = stack.pop()
    if (!node?.type || typeof node.type !== 'string') continue
    visit(node)
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) stack.push(...value)
      else if (value?.type) stack.push(value)
    }
  }
}

function analyze(file, source) {
  const tokens = []
  const tree = parse(source, { ecmaVersion: 'latest', sourceType: file.endsWith('.cjs') ? 'commonjs' : 'module',
    locations: true, onToken: tokens, allowHashBang: true })
  const imports = new Set(), functions = [], sites = [], exported = new Map()
  const byEnd = new Map(tokens.map((token, i) => [token.end, i]))
  function add(node, name, key) {
    if (!functionTypes.has(node?.type) || !name) return
    functions.push({ file, name, key, line: node.loc.start.line,
      start: node.start, end: node.end, code: source.slice(node.start, node.end) })
  }
  for (const statement of tree.body) {
    const named = statement.type === 'ExportNamedDeclaration'
    const def = statement.type === 'ExportDefaultDeclaration'
    const value = named || def ? statement.declaration : statement
    if (named && !statement.source)
      for (const s of statement.specifiers) exported.set(s.local.name, s.exported.name)
    if (def && value.type === 'Identifier') exported.set(value.name, 'default')
    if (value?.type === 'VariableDeclaration') {
      for (const item of value.declarations) add(item.init, item.id.name, named ? item.id.name : undefined)
    } else if (value?.type === 'ExpressionStatement' && value.expression.type === 'AssignmentExpression') {
      const { left, right } = value.expression
      const lhs = source.slice(left.start, left.end)
      const key = /^(?:module\.)?exports\.([\w$]+)$/.exec(lhs)?.[1]
      if (key || lhs === 'module.exports') add(right, key || right.id?.name || 'default', key || 'default')
    } else {
      const name = value?.id?.name || (def ? 'default' : undefined)
      add(value, name, def ? 'default' : named ? name : undefined)
    }
  }
  for (const fn of functions) fn.key ??= exported.get(fn.name)
  walk(tree, node => {
    let spec = node.source?.value
    if (node.type === 'CallExpression' && node.callee.name === 'require') spec = node.arguments[0]?.value
    if (typeof spec === 'string' && spec.startsWith('.')) imports.add(posix.join(posix.dirname(file), spec))
    if (node.type === 'Literal' && typeof node.value === 'boolean') {
      sites.push({ file, offset: node.start, line: node.loc.start.line, from: String(node.value), to: String(!node.value) })
    }
    if (!['BinaryExpression', 'LogicalExpression'].includes(node.type) || !operators.has(node.operator)) return
    // A parenthesized left operand can have closing parens before the operator.
    const endIndex = byEnd.get(node.left.end)
    if (endIndex === undefined) return
    let i = endIndex + 1
    while (tokens[i]?.type.label === ')') i++
    const token = tokens[i]
    if (!token || source.slice(token.start, token.end) !== node.operator) return
    sites.push({ file, offset: token.start, line: token.loc.start.line, from: node.operator, to: operators.get(node.operator) })
  })
  return { imports, functions, sites: sites.sort((a, b) => a.offset - b.offset) }
}

export function analyzeProject(project, reference, task = '') {
  const changed = new Set(reference?.changed.map(c => c.file))
  const affected = new Set(changed)
  const functions = [], sites = [], dependencies = new Map(), warnings = []
  for (const file of [...project.sources, ...project.tests]) {
    let parsed
    try { parsed = analyze(file, project.files.get(file)) }
    catch (error) { warnings.push(file + ': ' + error.message); continue }
    const deps = []
    for (const path of parsed.imports) {
      const match = ['', '.js', '.cjs', '.mjs', '/index.js', '/index.mjs', '/index.cjs']
        .map(ext => path + ext).find(f => project.files.has(f) || changed.has(f))
      if (match) deps.push(match)
    }
    dependencies.set(file, deps)
    if (!project.sources.includes(file)) continue
    for (const fn of parsed.functions) {
      const prior = reference?.project.files.get(file)
      fn.changed = changed.has(file) && !prior?.replaceAll('\r\n', '\n').includes(fn.code.replaceAll('\r\n', '\n'))
      functions.push(fn)
    }
    sites.push(...parsed.sites)
  }
  for (const target of affected)
    for (const [file, deps] of dependencies) if (deps.includes(target)) affected.add(file)
  const rank = file => changed.has(file) ? 2 : affected.has(file) ? 1 : 0
  for (const fn of functions) fn.impact = fn.changed ? 'changed' : affected.has(fn.file) ? 'affected' : 'other'
  const words = task.toLowerCase().match(/[a-z0-9_]{4,}/g) || []
  const priority = fn => (fn.changed ? 10 : rank(fn.file)) +
    words.filter(w => (fn.name + ' ' + fn.code).toLowerCase().includes(w)).length * 3
  functions.sort((a, b) => priority(b) - priority(a))
  for (const site of sites) {
    const owner = functions.find(fn => fn.file === site.file && fn.start <= site.offset && fn.end > site.offset)
    site.functionName = owner?.name
    site.priority = owner?.changed ? 3 : rank(site.file)
  }
  sites.sort((a, b) => b.priority - a.priority)
  return { functions, sites, impact: {
    base: reference?.sha ?? null, changes: reference?.changed ?? [], affected: [...affected],
    tests: project.tests.filter(f => affected.has(f)), dependencies: Object.fromEntries(dependencies),
    functions: functions.map(({ file, name, line, impact }) => ({ file, name, line, impact })), warnings
  } }
}

export function mutate(project, site) {
  const { file, offset, from, to } = site
  const source = project.files.get(file)
  if (!project.sources.includes(file) || source.slice(offset, offset + from.length) !== from)
    throw Error('Mutation does not match the source snapshot')
  const replacement = source.slice(0, offset) + to + source.slice(offset + from.length)
  return { ...project, files: new Map(project.files).set(file, replacement) }
}
