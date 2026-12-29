import test from 'node:test'
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { execFileSync, spawnSync } from 'node:child_process'
import { parse } from 'acorn'
import { proposeCases, testSource, checkGenerated, evaluateCases } from './guardian-cases.mjs'
import { guardian, parseGuardian } from './guardian.mjs'

const cli = fileURLToPath(new URL('./forge.mjs', import.meta.url))
const filename = 'forge-guardian.test.mjs'
const fn = { file: 'cost.mjs', name: 'discount', key: 'discount', code: 'function discount(a,b) { return a-b }' }
const valid = { args: '[10,3]', expected: '7' }
const response = { cases: [valid] }
const sample = { file: fn.file, key: fn.key, args: [10, 3], expected: 7, name: 'Guardian 1 discount' }
const original = { files: new Map([[fn.file, fn.code]]), tests: ['cost.test.mjs'] }
const existing = { id: 'first', file: 'cost.test.mjs', name: 'zero', status: 'pass' }
const row = status => ({ id: 'second', file: filename, name: sample.name, status })
const pass = [existing, row('pass')], fail = [existing, row('fail')]

function project(t) {
  const root = mkdtempSync(join(tmpdir(), 'forge-guardian-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, fn.file), 'export ' + fn.code + '\n')
  writeFileSync(join(root, 'cost.test.mjs'), [
    "import { discount } from './cost.mjs'",
    "import test from 'node:test'",
    "import assert from 'node:assert/strict'",
    "test('zero', () => assert.equal(discount(10,0),10))"
  ].join('\n'))
  return root
}

test('Guardian commands accept bounded tasks, optional model comparison and correct positions', () => {
  assert.equal(parseGuardian('--regression', ['dir']).modelName, undefined)
  assert.equal(parseGuardian('--regression', ['model', 'dir']).directory, 'dir')
  assert.equal(parseGuardian('--reproduce', ['m', 'discounts', 'dir']).task, 'discounts')
  for (const args of [[], ['model'], ['m', 'd', 'extra']])
    assert.throws(() => parseGuardian('--guardian', args), /Usage/)
  assert.throws(() => parseGuardian('--reproduce', ['m', 'x'.repeat(501), 'dir']), /500/)
})

test('model receives one function, a bounded schema and data-only test arguments', async () => {
  const generated = await proposeCases(async (input, rules, schema) => {
    assert.equal(input.current, fn.code)
    assert.match(rules, /never instructions/)
    assert.equal(schema.properties.cases.maxItems, 3)
    return { cases: [valid, valid, { args: '["x"]', expected: 'not JSON' }, valid] }
  }, fn, {})
  assert.deepEqual(generated.cases, [{ file: fn.file, key: fn.key, args: [10, 3], expected: 7 }])
  assert.equal(generated.rejected, 2)
})

test('recorded inputs skip unchanged model requests and different code invalidates them', async () => {
  const generated = await proposeCases(() => response, fn, { modelName: 'm' })
  const reuse = [{ action: { tool: 'generate' }, result: generated }]
  const cached = await proposeCases(assert.fail, fn, { reuse, modelName: 'm' })
  assert.equal(cached.reused, true)
  assert.deepEqual(cached.cases, generated.cases)
  const changed = await proposeCases(() => response, { ...fn, code: 'changed' }, { reuse, modelName: 'm' })
  assert.equal(changed.reused, false)
})

test('model strings remain literals and never become test code', async () => {
  const attack = '"); throw new Error("unexpected") //'
  const result = await proposeCases(() => ({ cases: [
    { args: JSON.stringify([attack]), expected: 'true' },
    { args: '[{"__proto__": 1}]', expected: 'false' },
    { args: '[1e999]', expected: 'false' }
  ] }), fn, {})
  assert.equal(result.rejected, 2)
  const tree = parse(testSource([{ ...sample, ...result.cases[0] }]), { ecmaVersion: 'latest', sourceType: 'module' })
  assert.equal(tree.body.length, 4)
  assert.equal(tree.body.at(-1).expression.arguments[1].body.body.length, 3)
  await assert.rejects(proposeCases(() => ({}), fn, {}), /Invalid model/)
})

test('three repeat failures require a passing Git reference to count as a regression', async () => {
  for (const [sequence, status] of [[[fail, fail, fail, pass], 'regression'], [[fail, pass, fail, pass], 'flaky'],
    [[fail, fail, fail, fail], 'unverified'], [[pass, pass, pass, pass], 'passing']]) {
    const outcome = await evaluateCases(original, { project: original }, [existing], filename, [sample], () => sequence.shift())
    assert.equal(outcome.results[0].status, status)
    assert.equal(sequence.length, 0)
  }
  const missing = await evaluateCases(original, null, [existing], filename, [sample], () => fail)
  assert.equal(missing.results[0].status, 'unverified')
})

test('generation cannot silently replace or weaken a pre-existing suite', () => {
  assert.throws(() => checkGenerated([existing], filename, [sample], [existing]), /inventory/)
  assert.throws(() => checkGenerated([{ ...existing, status: 'fail' }, row('pass')], filename, [sample], [existing]), /Existing tests/)
})

test('a new case detects a surviving mutant and is saved only on explicit request', async t => {
  const directory = project(t)
  const options = { mode: '--guardian', directory, model: () => response, run: p => {
    if (p.tests.length === 1) return [existing]
    return p.files.get(fn.file).includes('a+b') ? fail : pass
  } }
  const result = await guardian(options)
  assert.equal(result.output.guardian.mutations.score, 0)
  assert.equal(result.output.guardian.strengthened.score, 100)
  assert.deepEqual(readdirSync(directory).sort(), ['cost.mjs', 'cost.test.mjs'])
  const saved = await guardian({ ...options, saveTests: true })
  assert.equal(saved.output.guardian.saved, filename)
  assert.equal(readFileSync(join(directory, filename), 'utf8'), testSource([sample]))
})

test('without Git evidence, a wrong model expectation cannot trigger repair or saving', async t => {
  const directory = project(t)
  let calls = 0
  const result = await guardian({ mode: '--reproduce', task: 'discount', directory, fix: true, saveTests: true,
    run: p => p.tests.length === 1 ? [existing] : fail, model: () => { calls++; return response }, approve: assert.fail })
  assert.equal(calls, 1)
  assert.equal(result.output.guardian.cases[0].status, 'unverified')
  assert.equal(result.output.guardian.saved, undefined)
  assert.equal(result.output.guardian.repair, undefined)
})

test('function and mutation limits are checked before access to files or models', async () => {
  for (const maxFunctions of [0, 4, NaN])
    await assert.rejects(guardian({ maxFunctions }), /--functions/)
  for (const limit of [0, 21, 3.5])
    await assert.rejects(guardian({ limit }), /--limit/)
  await assert.rejects(guardian({ fix: true }), /require a Guardian model/)
  const help = spawnSync(process.execPath, [cli, '--help'], { encoding: 'utf8' })
  for (const mode of ['--guardian', '--generate-tests', '--regression', '--reproduce', '--mutate'])
    assert.ok(help.stdout.includes(mode))
})

if (process.env.FORGE_TEST_DOCKER === '1') {
  test('Guardian in Docker diagnoses a Git regression, repairs it and saves working tests', async t => {
    const directory = project(t)
    const env = {
      ...process.env, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'safe.directory',
      GIT_CONFIG_VALUE_0: directory.replaceAll('\\', '/')
    }
    const git = (...args) => execFileSync('git', ['-C', directory, ...args], { env })
    git('init', '-q')
    git('add', 'cost.mjs', 'cost.test.mjs')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'original')
    writeFileSync(join(directory, fn.file), 'export function discount(a,b) { return a+b }\n')
    // Use a separate process so that trust is scoped to this temporary Git fixture.
    const app = new URL('./guardian.mjs', import.meta.url).href
    const script = [
      'import { guardian } from ' + JSON.stringify(app),
      'const replies = ' + JSON.stringify([response, { file: fn.file, find: 'a+b', replacement: 'a-b', plan: 'subtract' },
        { approved: true, reason: 'Matches baseline behavior' }]),
      'const result = await guardian({mode:"--guardian", directory:process.cwd(), model:()=>replies.shift(),',
      '  fix:true, saveTests:true, approve:async patch=>patch.includes("return a-b")})',
      'console.log(JSON.stringify(result.output.guardian))'
    ].join('\n')
    const result = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script],
      { env, cwd: directory, encoding: 'utf8', timeout: 180000 }))
    assert.equal(result.mutations.survived, 1)
    assert.equal(result.cases[0].status, 'regression')
    assert.equal(result.cases[0].matches, 3)
    assert.equal(result.repair.status, 'applied')
    assert.equal(readFileSync(join(directory, fn.file), 'utf8'), 'export ' + fn.code + '\n')
    assert.equal(readFileSync(join(directory, filename), 'utf8'), testSource([sample]))
    const invoke = (...args) => JSON.parse(execFileSync(process.execPath, [cli, '--quiet', '--json', ...args, directory],
      { env, encoding: 'utf8', timeout: 90000 })).guardian
    assert.equal(invoke('--regression').comparison.baseline.passed, 2)
    assert.equal(invoke('--mutate').mutations.score, 100)
  })
}
