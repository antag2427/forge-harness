import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('./forge.mjs', import.meta.url))
const invoke = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' })

test('JSON output preserves the multiline answer without trace data', () => {
  const output = invoke('--json', '--quiet', '--demo')
  assert.deepEqual(JSON.parse(output.stdout), { answer: invoke('--demo').stdout.trim() })
})

test('stats include the final decision and elapsed time', () => {
  const { stats } = JSON.parse(invoke('--json', '--stats', '--demo').stdout)
  assert.equal(stats.turns, 3)
  assert.equal(stats.errors, 0)
  assert.ok(stats.elapsedMs >= 0)
})

const sample = fileURLToPath(new URL('./example.md', import.meta.url))

test('offline list preserves input order and assigns IDs', () => {
  const rows = JSON.parse(invoke('--list', sample, sample).stdout)
  assert.deepEqual(rows.map(row => row.id), [0, 1])
  assert.equal(rows[0].path, sample)
  assert.ok(rows[0].lines >= 5)
})

test('offline search returns matching lines and handles missing terms', () => {
  const hits = JSON.parse(invoke('--search', 'BLOCKER', sample).stdout)
  assert.equal(hits[0].line, 3)
  assert.deepEqual(JSON.parse(invoke('--search', 'absent', sample).stdout), [])
})

test('offline read starts at the requested line and rejects out-of-range input', () => {
  const lines = JSON.parse(invoke('--read', '4', sample).stdout)
  assert.deepEqual(lines[0], [4, 'Owner: Priya'])
  assert.match(invoke('--read', '0', sample).stderr, /Invalid starting line/)
})

test('quiet mode hides traces and preserves the answer', () => {
  const normal = invoke('--demo')
  const quiet = invoke('--quiet', '--limit', '3', '--demo')
  assert.match(normal.stderr, /search/)
  assert.equal(quiet.status, 0)
  assert.equal(quiet.stderr, '')
  assert.equal(quiet.stdout, normal.stdout)
  assert.match(quiet.stdout, /Priya/)
})

test('quiet mode still reports failures', () => {
  const result = invoke('--limit', '1', '--quiet', '--demo')
  assert.equal(result.status, 1)
  assert.equal(result.stderr.trim(), 'Turn limit reached without a final answer')
})

test('turn budget includes the final answer', () => {
  const short = invoke('--limit', '2', '--demo')
  assert.equal(short.status, 1)
  assert.match(short.stderr, /Turn limit reached/)
  assert.equal(invoke('--limit', '3', '--demo').status, 0)
})

test('rejects invalid turn limits before running', () => {
  for (const value of ['0', '-1', '2.5', 'abc']) {
    assert.match(invoke('--limit', value, '--demo').stderr, /positive integer/)
  }
})

test('Support -h for CLI help', () => {
  assert.equal(invoke('-h').stdout, invoke('--help').stdout)
})

test('Add a short quiet flag', () => {
  assert.equal(invoke('-q', '--demo').stderr, '')
})

test('Explain the default turn budget in help', () => {
  assert.match(invoke('--help').stdout, /default 8/)
})

test('Report missing offline search terms directly', () => {
  assert.match(invoke('--search').stderr, /search term/)
})

test('Flag unknown long options before loading notes', () => {
  assert.match(invoke('--dmo').stderr, /Unknown option: --dmo/)
})

test('score charges for both demo tool turns', () => {
  assert.equal(JSON.parse(invoke('--score', '--json', '--demo').stdout).score, 90)
})

test('map links notes with shared keywords', () => {
  const map = JSON.parse(invoke('--json', '--map', sample, sample).stdout)
  assert.equal(map.links.length, 1)
  assert.ok(map.links[0].words.length > 0)
})

import { mkdtempSync, unlinkSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('sessions replay individual turns and never overwrite', () => {
  const dir = mkdtempSync(join(tmpdir(), 'forge-'))
  const file = join(dir, 'session.json')
  try {
    assert.equal(invoke('--record', file, '--demo').status, 0)
    assert.equal(invoke('--record', file, '--demo').status, 1)
    assert.equal(JSON.parse(invoke('--replay', file, '2').stdout)[0].action.tool, 'read')
    assert.match(JSON.parse(invoke('--replay', file).stdout)[2].answer, /Priya/)
  } finally {
    unlinkSync(file)
    rmdirSync(dir)
  }
})

test('mission reports evidence before completion', () => {
  const result = invoke('--mission', '--json', '--demo')
  assert.match(result.stderr, /\[x\] Find evidence  \[ \] Produce answer/)
  assert.deepEqual(Object.values(JSON.parse(result.stdout).mission), [true, true, true])
})

import { investigate } from './detective.mjs'
import { ollama } from './ollama.mjs'

test('detective requires two notes and sends numbered evidence to Ollama', async () => {
  assert.match(invoke('--detective', 'model', sample).stderr, /two notes/)
  const decide = ollama('model', async (_, request) => {
    const { task } = JSON.parse(JSON.parse(request.body).messages[1].content)
    assert.match(task, /0:1 Owner A/)
    assert.match(task, /1:2 Owner B/)
    return { ok: true, json: async () => ({
      message: { content: JSON.stringify({ tool: 'finish', answer: 'Conflict [0:1] [1:2]' }) }
    }) }
  })
  const result = await decide({ task: investigate([['Owner A'], ['', 'Owner B']]) })
  assert.match(result.answer, /Conflict/)
})

test('detective distinguishes complete notes from clipped previews', () => {
  assert.match(investigate([['A'], ['B']]), /shown in full/)
  assert.match(investigate([Array(9).fill('A'), ['B']]), /partial previews/)
  assert.match(investigate([['A'.repeat(121)], ['B']]), /partial previews/)
})

test('offline judge reports citation checks separately from model support', () => {
  const result = invoke('--quiet', '--json', '--judge', '--demo')
  const { judge } = JSON.parse(result.stdout)
  assert.deepEqual(judge.valid, ['[0:3]', '[0:4]', '[0:5]'])
  assert.equal(judge.verdict, 'CITATIONS_ONLY')
})
