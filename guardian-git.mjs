import { spawnSync } from 'node:child_process'
import { ignored, isTest } from './workbench-project.mjs'

function git(root, args, input) {
  const result = spawnSync('git', ['-C', root, ...args], {
    input, windowsHide: true, timeout: 12000, maxBuffer: 2 * 1024 * 1024,
    env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' }
  })
  if (result.error) throw Error('Git: ' + result.error.message)
  if (result.status !== 0) throw Error('Git: ' + result.stderr.toString().trim().slice(0, 350))
  return result.stdout
}

function eligible(file) {
  const parts = file.split('/')
  return (parts.at(-1) === 'package.json' || /\.[cm]?js$/.test(file)) &&
    parts.every(p => !p.startsWith('.') && /^[a-zA-Z0-9_@+ .-]+$/.test(p) && !ignored.has(p.toLowerCase()))
}

// Read blobs by object ID, never check out the revision or run clean/smudge filters.
export function gitSnapshot(project, base) {
  const { root } = project
  if (!base) {
    try { git(root, ['rev-parse', '--show-toplevel']) }
    catch (error) {
      if (error.message.includes('not a git repository')) return null
      throw error
    }
    const heads = git(root, ['rev-list', '--all', '--max-count=1']).toString().trim()
    if (!heads) return null
    base = 'HEAD'
  }
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9_./~^-]{0,150}$/.test(base)) throw Error('Invalid --base revision')
  const sha = git(root, ['rev-parse', '--verify', '--end-of-options', base + '^{commit}']).toString().trim()
  const entries = []
  let total = 0
  for (const row of git(root, ['ls-tree', '-rlz', sha, '--', '.']).toString().split('\0')) {
    if (!row) continue
    const [meta, file] = row.split('\t')
    const [mode, type, id, size] = meta.split(/\s+/)
    if (!mode.startsWith('100') || type !== 'blob' || !eligible(file)) continue
    if (entries.length >= 100 || Number(size) > 65536 || (total += Number(size)) > 1048576)
      throw Error('Git snapshot exceeds Workbench project limits')
    entries.push({ file, id, size: Number(size) })
  }
  const input = entries.map(e => e.id + '\n').join('')
  const data = git(root, ['cat-file', '--batch'], input)
  const files = new Map()
  let offset = 0
  for (const { file, id, size } of entries) {
    const end = data.indexOf(10, offset)
    if (end < 0 || data.toString('utf8', offset, end) !== id + ' blob ' + size)
      throw Error('Incomplete Git snapshot')
    const source = data.toString('utf8', end + 1, end + 1 + size)
    if (/[\0\ufffd]/.test(source)) throw Error('Expected UTF-8 in Git revision: ' + file)
    files.set(file, source)
    offset = end + size + 2
  }
  const changed = []
  for (const file of new Set([...project.files.keys(), ...files.keys()])) {
    const before = files.get(file), after = project.files.get(file)
    if (before?.replaceAll('\r\n', '\n') === after?.replaceAll('\r\n', '\n')) continue
    changed.push({ file, status: before === undefined ? 'added' : after === undefined ? 'deleted' : 'modified' })
  }
  // Run exactly the current tests against both source versions.
  for (const file of files.keys()) if (isTest(file)) files.delete(file)
  for (const file of project.tests) files.set(file, project.files.get(file))
  const sources = [...files.keys()].filter(f => !isTest(f) && !/(^|\/)package\.json$/.test(f))
  return { sha, changed, project: { ...project, files, sources } }
}
