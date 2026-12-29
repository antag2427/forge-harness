import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { loadProject, focus, locate, edit, diff } from './workbench-project.mjs'

const code = 'export function add(a,b) {\r\n  return a-b\r\n}\r\n'
const fixed = code.replace('a-b', 'a+b')
const testCode = [
  "import test from 'node:test'",
  "import assert from 'node:assert/strict'",
  "import { add } from './lib/add.mjs'",
  "test('zero', () => assert.equal(add(3,0),3))",
  "test('sum', () => assert.equal(add(3,4),7))",
  "test('negative', () => assert.equal(add(-3,1),-2))"
].join('\n')
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'forge-work-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'lib'))
  writeFileSync(join(root, 'lib/add.mjs'), code)
  writeFileSync(join(root, 'sum.test.mjs'), testCode)
  writeFileSync(join(root, '.env'), 'hidden')
  writeFileSync(join(root, 'package.json'), '{}')
  return root
}
const read = root => readFileSync(join(root, 'lib/add.mjs'), 'utf8')
const proposal = { file: 'lib/add.mjs', find: 'a-b', replacement: 'a+b', plan: 'Add both operands' }
const rows = (...statuses) => statuses.map((status, i) => ({
  file: 'sum.test.mjs', id: JSON.stringify(['sum.test.mjs', 4 + i]), name: 'case ' + i, status, error: 'expected a sum'
}))
const baseline = rows('pass', 'fail', 'fail')

test('project snapshots exclude dotfiles and rank relative imports above unrelated sources', t => {
  const root = fixture(t)
  writeFileSync(join(root, 'other.mjs'), 'export const other = true')
  const project = loadProject(root)
  assert.deepEqual(project.tests, ['sum.test.mjs'])
  assert.equal(project.files.has('.env'), false)
  const visible = focus(project, baseline[1], 'Fix sum')
  assert.equal(visible[0].file, 'lib/add.mjs')
  const candidate = edit(project, visible, locate(visible, proposal))
  assert.equal(candidate.files.get(proposal.file), fixed)
  assert.match(diff(project, candidate), /-  return a-b\r\n\+  return a\+b/)
  assert.equal(read(root), code)
})

test('rejects traversal, test edits, config changes, hidden ranges and executable imports', t => {
  const project = loadProject(fixture(t))
  const visible = focus(project, baseline[1], 'Fix sum')
  for (const change of [{ file: '../escape' }, { file: 'sum.test.mjs' }, { file: 'package.json' },
    { start: 0 }, { end: 30 }, { replacement: 'process.exit()' }, { replacement: "import 'bad'" },
    { replacement: 'x'.repeat(801) }, { replacement: '  return a-b' }])
    assert.throws(() => edit(project, visible, { ...locate(visible, proposal), ...change }))
})

test('exact snippets preserve indentation and reject missing or ambiguous text', t => {
  const project = loadProject(fixture(t))
  const visible = focus(project, baseline[1], 'sum')
  for (const find of ['a', 'x+y', '', undefined])
    assert.throws(() => locate(visible, { ...proposal, find }))
  assert.equal(locate(visible, proposal).replacement, '  return a+b')
})

test('mixed LF and CRLF endings are preserved byte for byte around an edit', t => {
  const root = fixture(t)
  const mixed = code.replaceAll('\r\n', '\n').replace(/\n$/, '\r\n')
  writeFileSync(join(root, proposal.file), mixed)
  const project = loadProject(root)
  const visible = focus(project, baseline[1], 'sum')
  const candidate = edit(project, visible, locate(visible, proposal))
  assert.equal(candidate.files.get(proposal.file), mixed.replace('a-b', 'a+b'))
})
