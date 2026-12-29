import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { gitSnapshot } from './guardian-git.mjs'
import { analyzeProject, mutate } from './guardian-analysis.mjs'
import { mutationRun, mutationStats, compareProject, transitions } from './guardian-checks.mjs'
import { loadProject } from './workbench-project.mjs'
import { guardian } from './guardian.mjs'

const fixture = {
  files: new Map([
    ['math.mjs', 'export const sum = (x, y) => x + y'],
    ['other.mjs', 'export function twice(n) { return n * 2 }'],
    ['api.mjs', "export { sum } from './math.mjs'"],
    ['math.test.mjs', "import { sum } from './api.mjs'"]
  ]),
  sources: ['other.mjs', 'math.mjs', 'api.mjs'], tests: ['math.test.mjs']
}
const row = (status, id = 'one') => ({ file: 'math.test.mjs', id, name: id, status })
const ok = [row('pass')]
const failed = [row('fail')]

test('impact follows transitive imports and gives modified functions first priority', () => {
  const { functions, sites, impact } = analyzeProject(fixture, {
    changed: [{ file: 'math.mjs' }], project: { files: new Map() }, sha: 'base'
  })
  assert.deepEqual(impact.affected, ['math.mjs', 'api.mjs', 'math.test.mjs'])
  assert.deepEqual(impact.tests, fixture.tests)
  assert.equal(functions[0].key, 'sum')
  assert.equal(sites[0].functionName, 'sum')
  assert.equal(sites.length, 2)
})

test('operator locations ignore comments, strings, regexes and tests, including parentheses', () => {
  const source = "export function f(x) { /* x+5 */ const tag = 'a-b'; return (x) /* > */ >= 2 && /a+b/.test(tag) }"
  const files = new Map([['math.mjs', source], ['math.test.mjs', 'x + y']])
  const project = { ...fixture, files, sources: ['math.mjs'] }
  const { sites } = analyzeProject(project)
  assert.deepEqual(sites.map(m => m.from), ['>=', '&&'])
  assert.equal(mutate(project, sites[0]).files.get('math.mjs'), source.replace('>=', '>'))
  assert.equal(files.get('math.mjs'), source)
  assert.throws(() => mutate(project, { ...sites[0], file: 'math.test.mjs' }), /does not match/)
})

test('CommonJS exports and parse errors are visible in the analysis', () => {
  const project = { files: new Map([['a.cjs', 'exports.ready = () => true'], ['b.js', 'const =']]),
    sources: ['a.cjs', 'b.js'], tests: [] }
  const result = analyzeProject(project)
  assert.equal(result.functions[0].key, 'ready')
  assert.equal(result.sites[0].to, 'false')
  assert.match(result.impact.warnings[0], /b.js/)
})

test('each mutation starts from the original and invalid trials never inflate the score', async () => {
  const { sites } = analyzeProject(fixture)
  const seen = []
  const result = await mutationRun(fixture, ok, [...sites, ...sites], async candidate => {
    seen.push(candidate)
    if (seen.length === 3) throw Error('timeout')
    if (seen.length === 4) return [row('fail', 'different')]
    return seen.length === 1 ? failed : ok
  })
  assert.equal(seen[1].files.get(sites[0].file), fixture.files.get(sites[0].file))
  assert.deepEqual(result.outcomes.map(m => m.status), ['killed', 'survived', 'inconclusive', 'inconclusive'])
  assert.equal(result.score, 50)
  assert.equal(mutationStats([]).score, null)
  await assert.rejects(mutationRun(fixture, failed, sites, assert.fail), /passing baseline/)
})

test('a reproducible regression needs three failures and a passing reference test', async () => {
  const previous = { ...fixture }
  let calls = 0
  const { result } = await compareProject(fixture, { project: previous }, async p => {
    calls++
    return p === previous ? ok : failed
  })
  assert.equal(calls, 4)
  assert.equal(result.changes[0].change, 'regressed')
  assert.equal(result.failures[0].regression, true)
  assert.equal(result.failures[0].matches, 3)
  assert.equal(transitions(failed, ok)[0].change, 'fixed')
  assert.throws(() => transitions(ok, [row('skip')]), /active named/)
})

test('a flaky test and an unusable reference do not establish a regression', async () => {
  const responses = [failed, ok, ok, failed]
  const flaky = await compareProject(fixture, { project: {} }, () => responses.shift())
  assert.equal(flaky.result.failures[0].regression, false)
  const broken = await compareProject(fixture, { project: {} }, p => {
    if (p !== fixture) throw Error('import error')
    return failed
  })
  assert.match(broken.result.inconclusive, /import error/)
  assert.equal(broken.result.failures[0].regression, false)
})

test('Git comparison includes staged, unstaged, deleted and new files without touching the index', async t => {
  const root = mkdtempSync(join(tmpdir(), 'forge-history-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dir = join(root, 'nested')
  mkdirSync(dir)
  const write = (name, text) => writeFileSync(join(dir, name), text)
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim()
  // Trust only this test's disposable repository for the lifetime of this test process.
  const index = Number(process.env.GIT_CONFIG_COUNT || 0)
  const key = 'GIT_CONFIG_KEY_' + index, value = 'GIT_CONFIG_VALUE_' + index
  process.env[key] = 'safe.directory'
  process.env[value] = root.replaceAll('\\', '/')
  process.env.GIT_CONFIG_COUNT = String(index + 1)
  t.after(() => {
    delete process.env[key]
    delete process.env[value]
    process.env.GIT_CONFIG_COUNT = String(index)
  })
  git('init', '-q')
  for (const [name, text] of fixture.files) write(name, text)
  git('add', 'nested')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'base')
  write('math.mjs', 'export const sum = (x,y) => x-y')
  git('add', 'nested/math.mjs')
  write('math.test.mjs', 'updated test')
  unlinkSync(join(dir, 'other.mjs'))
  write('new.mjs', 'export default true')
  const status = git('status', '--porcelain')
  const project = loadProject(dir)
  const ref = gitSnapshot(project)
  assert.equal(ref.project.files.get('math.test.mjs'), 'updated test')
  assert.equal(ref.project.files.get('math.mjs'), fixture.files.get('math.mjs'))
  assert.deepEqual(Object.fromEntries(ref.changed.map(c => [c.file, c.status])), {
    'math.mjs': 'modified', 'math.test.mjs': 'modified', 'other.mjs': 'deleted', 'new.mjs': 'added'
  })
  assert.throws(() => gitSnapshot(project, '--help'), /Invalid --base/)
  const out = await guardian({ mode: '--mutate', directory: dir, limit: 1, run: () => ok })
  assert.equal(out.output.guardian.mutations.survived, 1)
  assert.equal(git('status', '--porcelain'), status)
})
