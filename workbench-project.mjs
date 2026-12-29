import { lstatSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve, posix } from 'node:path'

export const ignored = new Set(['node_modules', 'dist', 'build', 'coverage', 'vendor', 'venv'])
export const isTest = file => /(^|\/)(test|tests|__tests__)(\/|\.|$)|(^|[./-])(test|spec)\.[cm]?js$/i.test(file)

export function loadProject(directory) {
  const root = resolve(directory)
  if (!lstatSync(root).isDirectory()) throw Error('Expected a project directory, not a link')
  const files = new Map(), tests = [], sources = []
  let size = 0, count = 0
  function visit(dir) {
    for (const name of readdirSync(join(root, dir)).sort()) {
      if (++count > 5000) throw Error('Choose a smaller project (5000 entries maximum)')
      if (name.startsWith('.') || ignored.has(name.toLowerCase())) continue
      const file = dir ? dir + '/' + name : name
      const path = join(root, file)
      const stat = lstatSync(path)
      if (stat.isSymbolicLink()) continue
      if (!/^[a-zA-Z0-9_@+ .-]+$/.test(name)) throw Error('Unsupported project path: ' + JSON.stringify(file))
      if (stat.isDirectory()) visit(file)
      if (!stat.isFile() || !(name === 'package.json' || /\.[cm]?js$/.test(name))) continue
      if (stat.nlink !== 1 || stat.size > 65536 || (size += stat.size) > 1048576 || files.size >= 100)
        throw Error('Expected unlinked files up to 64 KiB, 100 files and 1 MiB total')
      const text = readFileSync(path, 'utf8')
      if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\ufffd\u202a-\u202e\u2066-\u2069]/.test(text))
        throw Error('Expected plain UTF-8 code: ' + file)
      files.set(file, text)
      if (name !== 'package.json') (isTest(file) ? tests : sources).push(file)
    }
  }
  visit('')
  if (!tests.length || !sources.length) throw Error('Supply JavaScript source and node:test files such as cart.test.mjs')
  return { root, files, tests, sources }
}

// Follow local imports from the failing test before considering unrelated source.
export function focus(project, failure, task) {
  const { files, sources } = project
  const queue = new Set([failure.file])
  for (const file of queue) {
    for (const [, spec] of files.get(file).matchAll(/(?:from\s*|import\s*|require\(\s*)['"](\.[^'"]+)['"]/g)) {
      const base = posix.join(posix.dirname(file), spec)
      const found = ['', '.js', '.mjs', '.cjs', '/index.js'].map(ext => base + ext).find(f => files.has(f))
      if (found) queue.add(found)
    }
  }
  const keywords = new Set((task + ' ' + failure.name + ' ' + files.get(failure.file).slice(0, 1200))
    .toLowerCase().match(/[a-z_]\w{3,}/g))
  const ranked = sources.map(file => {
    const lines = files.get(file).split(/\r?\n/)
    let score = -1, center = 0
    for (const [i, line] of lines.entries()) {
      const matches = new Set((line.toLowerCase().match(/[a-z_]\w{3,}/g) || []).filter(w => keywords.has(w)))
      if (matches.size > score) { score = matches.size; center = i }
    }
    const frame = failure.error.split('/tmp/project/' + file + ':')[1]
    if (frame) center = parseInt(frame) - 1
    const start = Math.max(0, center - 8)
    const excerpt = []
    let length = 0
    for (let i = start; i < Math.min(start + 24, lines.length); i++) {
      if ((length += lines[i].length + 8) > 1100) break
      excerpt.push([i + 1, lines[i]])
    }
    return { file, excerpt, score: score + (queue.has(file) ? 20 : 0) + (frame ? 50 : 0) }
  })
  return ranked.sort((a, b) => b.score - a.score).filter(r => r.excerpt.length)
    .slice(0, 3).map(({ file, excerpt }) => ({ file, excerpt }))
}

// Resolve Qwen's literal snippet to a unique visible region. Never guess line numbers.
export function locate(visible, proposal) {
  const { file, find, replacement } = proposal || {}
  const view = visible.find(v => v.file === file)
  if (!view || typeof find !== 'string' || !find.trim() || typeof replacement !== 'string')
    throw Error('Quote an exact source fragment and its replacement')
  const text = view.excerpt.map(([, line]) => line).join('\n')
  const needle = find.trim()
  const offset = text.indexOf(needle)
  if (offset < 0 || text.lastIndexOf(needle) !== offset) throw Error('Source fragment must match once in the excerpt')
  const prefix = text.slice(0, offset)
  const suffix = text.slice(offset + needle.length)
  const start = view.excerpt[0][0] + prefix.split('\n').length - 1
  const end = start + needle.split('\n').length - 1
  return { file, start, end, replacement: prefix.split('\n').at(-1) + replacement.trim() + suffix.split('\n')[0] }
}

export function edit(project, visible, proposal) {
  const { file, start, end, replacement } = proposal || {}
  const view = visible.find(v => v.file === file)
  if (!project.sources.includes(file) || !view) throw Error('Choose a displayed source file')
  if (!Number.isInteger(start) || !Number.isInteger(end) || start > end || end - start >= 10 ||
    start < view.excerpt[0][0] || end > view.excerpt.at(-1)[0]) throw Error('Invalid visible line range')
  if (typeof replacement !== 'string' || replacement.length > 800 || replacement.split('\n').length > 12 ||
    /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(replacement))
    throw Error('Invalid replacement text')
  if (/\b(process|eval|Function|require|import|fetch|__proto__|prototype|globalThis|assert|test|describe|it)\b|node:|\.skip\(/.test(replacement))
    throw Error('Only local logic edits are allowed')
  const old = project.files.get(file)
  const lines = old.split('\n')
  const begin = lines.slice(0, start - 1).reduce((n, line) => n + line.length + 1, 0)
  const region = lines.slice(start - 1, end).join('\n').replace(/\r$/, '')
  const newline = lines[start - 1].endsWith('\r') ? '\r\n' : '\n'
  const text = old.slice(0, begin) + replacement.replaceAll('\n', newline) + old.slice(begin + region.length)
  if (text === old || Buffer.byteLength(text) > 65536) throw Error('No change or file too large')
  return { ...project, files: new Map(project.files).set(file, text) }
}

export function changes(original, candidate) {
  return original.sources.filter(f => original.files.get(f) !== candidate.files.get(f))
}

export function diff(original, candidate) {
  const output = []
  for (const file of changes(original, candidate)) {
    const lines = text => text.match(/[^\n]*\n|[^\n]+$/g) || []
    const before = lines(original.files.get(file)), after = lines(candidate.files.get(file))
    let start = 0, tail = 0
    while (start < Math.min(before.length, after.length) && before[start] === after[start]) start++
    while (tail < Math.min(before.length, after.length) - start && before.at(-1 - tail) === after.at(-1 - tail)) tail++
    const left = Math.max(0, start - 3), right = Math.max(0, tail - 3)
    output.push('--- a/' + file + '\n', '+++ b/' + file + '\n',
      '@@ -' + (left + 1) + ',' + (before.length - left - right) + ' +' + (left + 1) + ',' + (after.length - left - right) + ' @@\n')
    function emit(prefix, rows) {
      for (const row of rows) output.push(prefix + row + (row.endsWith('\n') ? '' : '\n\\ No newline at end of file\n'))
    }
    emit(' ', before.slice(left, start))
    emit('-', before.slice(start, before.length - tail))
    emit('+', after.slice(start, after.length - tail))
    emit(' ', after.slice(after.length - tail, after.length - right))
  }
  return output.join('')
}

export function assertUnchanged(original) {
  const current = loadProject(original.root)
  if (current.files.size !== original.files.size || [...original.files].some(([f, t]) => current.files.get(f) !== t))
    throw Error('Project changed during review. Run Workbench again.')
}

export function applyVerified(original, candidate) {
  assertUnchanged(original)
  const written = []
  try {
    for (const file of changes(original, candidate)) {
      const path = join(original.root, file)
      writeFileSync(path, candidate.files.get(file))
      written.push(file)
    }
  } catch (error) {
    for (const file of written.reverse()) writeFileSync(join(original.root, file), original.files.get(file))
    throw error
  }
}
