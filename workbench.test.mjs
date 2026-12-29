import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { workbench } from './workbench.mjs'
import { dockerTests } from './workbench-sandbox.mjs'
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
const yes = { approved: true, reason: 'General addition' }
const rows = (...statuses) => statuses.map((status, i) => ({
  file: 'sum.test.mjs', id: JSON.stringify(['sum.test.mjs', 4 + i]), name: 'case ' + i, status, error: 'expected a sum'
}))
const baseline = rows('pass', 'fail', 'fail'), passing = rows('pass', 'pass', 'pass')
function sequence(...values) {
  return async () => {
    assert.ok(values.length, 'Unexpected call')
    return values.shift()
  }
}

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

test('a clean baseline makes no model calls or changes', async t => {
  const root = fixture(t)
  const result = await workbench('Fix sum', root, assert.fail, { run: sequence(passing) })
  assert.equal(result.output.workbench.status, 'already passing')
  assert.equal(read(root), code)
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

test('fresh verification and approval are both necessary before applying', async t => {
  for (const decision of [true, false, undefined]) {
    const root = fixture(t)
    let calls = 0
    const result = await workbench('Fix sum', root, sequence(proposal, yes), {
      run: async project => {
        calls++
        return project.files.get(proposal.file) === code ? baseline : passing
      },
      approve: async patch => {
        assert.equal(calls, 3)
        assert.equal(read(root), code)
        assert.match(patch, /lib\/add.mjs/)
        return decision
      }
    })
    assert.equal(read(root), decision ? fixed : code)
    assert.equal(result.output.workbench.status, decision ? 'applied' : decision === false ? 'rejected' : 'ready for review')
  }
})

test('fewer failures cannot hide regressions, removed tests, skips or flaky verification', async t => {
  for (const trial of [rows('fail', 'pass', 'pass'), rows('pass', 'pass'), rows('pass', 'skip', 'pass'), passing]) {
    const root = fixture(t)
    const result = await workbench('Fix sum', root, sequence(proposal), {
      run: sequence(baseline, trial, baseline), limit: 1, approve: assert.fail
    })
    assert.equal(result.output.workbench.status, 'no verified patch')
    assert.equal(read(root), code)
  }
})

test('partial improvements survive rollback of a later regression', async t => {
  const root = fixture(t)
  const update = (find, replacement) => ({ ...proposal, find, replacement })
  const seen = []
  const run = sequence(baseline, rows('pass', 'pass', 'fail'), rows('fail', 'pass', 'pass'), passing, passing)
  const model = sequence(update('a-b', 'a'), update('return a', 'return b'), update('return a', 'return a+b'), yes)
  const result = await workbench('Fix sum', root, async input => {
    if (input.editable) seen.push(input.editable[0].code.split('\n')[1])
    else assert.deepEqual(input.edits, [
      { file: proposal.file, OLD: 'a-b', NEW: 'a' },
      { file: proposal.file, OLD: 'return a', NEW: 'return a+b' }
    ])
    return model()
  }, { run })
  assert.deepEqual(seen, ['  return a-b', '  return a', '  return a'])
  assert.deepEqual(result.output.workbench.attempts.map(a => a.outcome), ['Improved checkpoint', 'Regression', 'Verified'])
  assert.equal(read(root), code)
})

test('a missing approval verdict never makes a passing trial publishable', async t => {
  const root = fixture(t)
  const result = await workbench('Fix sum', root, sequence(proposal, { approved: 'true' }), {
    limit: 1, run: sequence(baseline, passing, passing), approve: assert.fail
  })
  assert.equal(result.output.workbench.status, 'no verified patch')
  assert.equal(read(root), code)
})

test('an invalid edit is retried without executing it, and a rejected review blocks approval', async t => {
  const root = fixture(t)
  const model = sequence({ file: 'sum.test.mjs' }, proposal, { approved: false, reason: 'hardcoded' })
  const result = await workbench('Fix sum', root, model, {
    limit: 2, run: sequence(baseline, passing, passing), approve: assert.fail
  })
  assert.equal(result.output.workbench.patch, '')
  assert.equal(result.output.workbench.attempts[1].feedback, 'hardcoded')
  assert.equal(read(root), code)
})

test('changed files invalidate the approval snapshot', async t => {
  const root = fixture(t)
  await assert.rejects(workbench('Fix sum', root, sequence(proposal, yes), {
    run: sequence(baseline, passing, passing),
    approve: async () => {
      writeFileSync(join(root, 'lib/add.mjs'), 'human edit')
      return true
    }
  }), /Project changed/)
  assert.equal(read(root), 'human edit')
})

test('work CLI explains usage and rejects excessive attempts before execution', t => {
  const cli = fileURLToPath(new URL('./forge.mjs', import.meta.url))
  const invoke = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' })
  assert.match(invoke('--help').stdout, /--work MODEL/)
  assert.match(invoke('--work', 'model').stderr, /Usage/)
  assert.match(invoke('--limit', '6', '--work', 'model', 'task', fixture(t)).stderr, /1–5/)
})

if (process.env.FORGE_TEST_DOCKER === '1') {
  test('Docker runs real assertions, restricts writes and child processes, verifies and applies a fix', async t => {
    const root = fixture(t)
    writeFileSync(join(root, 'isolation.test.mjs'), [
      "import test from 'node:test'",
      "import assert from 'node:assert/strict'",
      "import { writeFileSync } from 'node:fs'",
      "import { execFileSync } from 'node:child_process'",
      "test('read-only', () => assert.throws(() => writeFileSync('sum.test.mjs','bad'), { code: 'ERR_ACCESS_DENIED' }))",
      "test('no children', () => assert.throws(() => execFileSync('node',['-v']), { code: 'ERR_ACCESS_DENIED' }))"
    ].join('\n'))
    const { output } = await workbench('Fix sum', root, sequence(proposal, yes), { approve: async () => true })
    assert.equal(output.workbench.status, 'applied')
    assert.equal(output.workbench.baseline.failed, 2)
    assert.equal(output.workbench.best.passed, 5)
    assert.equal(read(root), fixed)
    assert.equal(dockerTests(loadProject(root)).every(r => r.status === 'pass'), true)
  })
}
