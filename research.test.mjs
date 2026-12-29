import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { snapshotFolder, buildIndex } from './indexer.mjs'
import { research } from './research.mjs'

function folder(t) {
  const root = mkdtempSync(join(tmpdir(), 'forge-research-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}
const fixture = {
  files: ['launch.md', 'team.txt', 'unrelated.md'],
  notes: [['', 'Atlas needs ZX42'], ['ZX42 belongs to Priya'], ['Private details']]
}
const supported = { verdict: 'SUPPORTED', reason: 'Matches evidence' }
const plan = { objectives: ['Atlas'] }
const summary = { findings: ['Priya owns ZX42 [1:1]'], conflicts: [], questions: [] }
function scripted(...responses) {
  return async () => {
    assert.ok(responses.length, 'Unexpected model call')
    return responses.shift()
  }
}

test('recursive snapshots use stable relative paths and skip hidden, build, oversized and binary files', t => {
  const root = folder(t)
  for (const dir of ['sub', '.git', 'node_modules', 'dist']) {
    mkdirSync(join(root, dir))
    writeFileSync(join(root, dir, 'note.TXT'), 'two')
  }
  writeFileSync(join(root, 'a.md'), 'one\r\nline')
  writeFileSync(join(root, '.secret.md'), 'hidden')
  writeFileSync(join(root, 'code.js'), 'ignored')
  writeFileSync(join(root, 'large.md'), 'a'.repeat(65537))
  writeFileSync(join(root, 'binary.txt'), '\0')
  assert.deepEqual(snapshotFolder(root), {
    files: ['a.md', 'sub/note.TXT'], notes: [['one', 'line'], ['two']], skipped: ['binary.txt', 'large.md']
  })
  assert.throws(() => snapshotFolder(join(root, 'a.md')), /directory/)
})

test('empty and excessively large folders fail explicitly', t => {
  const root = folder(t)
  assert.throws(() => snapshotFolder(root), /No eligible/)
  for (let i = 0; i < 101; i++) writeFileSync(join(root, i + '.txt'), 'x')
  assert.throws(() => snapshotFolder(root), /100 notes/)
})

test('ranked searches diversify sources, keep line numbers and deduplicate context', () => {
  const memory = new Map()
  const { search } = buildIndex({ files: ['a', 'b'], notes: [['', 'Atlas', 'Atlas', 'Atlas'], ['ATLAS']] })
  assert.deepEqual(search('Atlas', memory, 4).map(r => r.ref), ['[0:2]', '[1:1]', '[0:3]', '[0:4]'])
  assert.deepEqual(search('atlas', memory, 4), [])
})

test('follow-up uses the discovered ticket and keeps both sources in working memory', async () => {
  const calls = []
  const model = scripted(plan, { searches: ['ZX42'] }, summary, supported)
  const out = await research('Who owns Atlas?', fixture, input => {
    calls.push(input)
    return model()
  }, { limit: 2 })
  assert.deepEqual(out.research.queries, ['Atlas', 'ZX42'])
  assert.deepEqual(calls[1].evidence, { '[0:2]': 'Atlas needs ZX42' })
  assert.deepEqual(calls[2].evidence, { ...calls[1].evidence, '[1:1]': 'ZX42 belongs to Priya' })
  assert.match(out.answer, /Priya owns ZX42 \[1:1\]/)
  assert.match(out.answer, /team.txt L1/)
  assert.doesNotMatch(out.answer, /Private details/)
})

test('unretrieved citations cannot pass, even if the line exists on disk', async () => {
  const draft = { ...summary, findings: ['Secret [2:1]'] }
  let correction
  const model = scripted(plan, draft, { answer: 'Still secret [2:1]' })
  const out = await research('Atlas', fixture, input => {
    if (input.feedback) correction = input
    return model()
  }, { limit: 1 })
  assert.deepEqual(Object.keys(correction.evidence), ['[0:2]'])
  assert.equal(out.research.reviews[0].accepted, false)
  assert.doesNotMatch(out.answer, /Secret|secret/)
})

test('only verified corrections are published and uncertain claims stay in review history', async () => {
  const draft = { ...summary, findings: ['Atlas needs XY [0:2]', 'Other claim [0:2]'] }
  const out = await research('Atlas', fixture, scripted(plan, draft,
    { verdict: 'UNSUPPORTED', reason: 'wrong ID' }, { answer: 'Atlas needs ZX42 [0:2]' },
    supported, { verdict: 'UNCERTAIN', reason: 'unclear' }), { limit: 1 })
  assert.equal(out.research.reviews[0].judge.corrected, true)
  assert.match(out.answer, /Atlas needs ZX42/)
  assert.doesNotMatch(out.answer, /Other claim|needs XY/)
  assert.equal(out.research.reviews[1].withheld, 'UNCERTAIN')
})

test('conflicts need two distinct sources of evidence and exhausted folders skip extra searches', async () => {
  const draft = { findings: [], conflicts: ['May or June [0:1] [1:1]', 'Bad [1:1] [1:1]'], questions: ['Which date?'] }
  const out = await research('Atlas', { files: ['a', 'b'], notes: [['Atlas May'], ['Atlas June']] },
    scripted(plan, draft, supported, supported))
  assert.match(out.answer, /Conflicting evidence/)
  assert.match(out.answer, /May or June/)
  assert.match(out.answer, /Which date/)
  assert.doesNotMatch(out.answer, /Bad/)
  assert.equal(out.research.queries.length, 1)
})

test('empty searches return an open question without invented findings', async () => {
  const out = await research('Missing?', fixture, scripted({ objectives: ['Absent'] }))
  assert.deepEqual(out.research.questions, ['Missing?'])
  assert.match(out.answer, /No supported findings/)
  assert.equal(out.research.evidence.length, 0)
})

test('malformed model output produces an actionable failure', async () => {
  await assert.rejects(research('Atlas', fixture, scripted({ tool: 'invalid JSON' })), /Invalid research response/)
})

test('an overlong correction stays in the audit trail, outside the report', async () => {
  const draft = { ...summary, findings: ['Wrong [0:2]'] }
  const out = await research('Atlas', fixture, scripted(plan, draft,
    { verdict: 'UNSUPPORTED', reason: 'wrong' },
    { answer: 'Unrelated material '.repeat(22) + '[0:2]' }, supported), { limit: 1 })
  assert.equal(out.research.reviews[0].withheld, 'Expected a short claim')
  assert.doesNotMatch(out.answer, /Unrelated material/)
})

test('working memory is capped at 24 distinct excerpts even with a large search budget', async () => {
  const notes = [Array(100).fill('Atlas issue ticket ' + 'x'.repeat(400))]
  const out = await research('Atlas', { files: ['a.md'], notes },
    scripted(plan, { searches: ['issue', 'ticket'] }, { findings: [], conflicts: [], questions: [] }),
    { limit: 100 })
  const { evidence } = out.research
  assert.equal(new Set(evidence.map(r => r.ref)).size, 24)
  assert.ok(evidence.every(r => r.clipped && r.text.length === 350))
})

test('an unsuccessful follow-up ends retrieval and a repeated query is skipped', async () => {
  const out = await research('Atlas', fixture, scripted(plan,
    { searches: ['ATLAS', 'missing'] }, { findings: [], conflicts: [], questions: [] }))
  assert.deepEqual(out.research.queries, ['Atlas', 'missing'])
})

test('a failed judge request cannot put a draft claim into Findings', async () => {
  const model = scripted(plan, { ...summary, findings: ['Draft [0:2]'] })
  const out = await research('Atlas', fixture, async input => {
    if (input.answer) throw Error('timeout')
    return model()
  }, { limit: 1 })
  assert.doesNotMatch(out.answer, /Draft/)
  assert.equal(out.research.reviews[0].judge.verdict, 'UNCERTAIN')
})

const cli = fileURLToPath(new URL('./forge.mjs', import.meta.url))
test('CLI writes a new report, emits JSON, tracks progress and replays without Ollama', t => {
  const root = folder(t)
  writeFileSync(join(root, 'note.md'), 'Atlas needs ZX42')
  const responses = [plan, { ...summary, findings: ['Atlas needs ZX42 [0:1]'] }, supported]
  writeFileSync(join(root, 'stub.mjs'), 'const replies = ' + JSON.stringify(responses) +
    '; globalThis.fetch = async () => Response.json({ message: { content: JSON.stringify(replies.shift()) } })')
  const invoke = (...args) => spawnSync(process.execPath, ['--import', './stub.mjs', cli, ...args],
    { cwd: root, encoding: 'utf8' })
  const args = ['--quiet', '--json', '--score', '--stats', '--mission', '--record', 'session.json',
    '--report', 'out.md', '--research', 'stub', 'What does Atlas need?', '.']
  const result = invoke(...args)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stderr, '')
  const output = JSON.parse(result.stdout)
  assert.equal(output.mission['Verify findings'], true)
  assert.equal(output.score, 75)
  assert.equal(output.stats.turns, 6)
  assert.equal(readFileSync(join(root, 'out.md'), 'utf8'), output.answer + '\n')
  assert.equal(JSON.parse(invoke('--replay', 'session.json').stdout).at(-1).answer, output.answer)
  assert.match(invoke(...args).stderr, /already exists/)
  assert.match(invoke('--research', 'stub', 'task').stderr, /Usage/)
  assert.match(invoke('--report', 'test.md', '--demo').stderr, /requires --research/)
})
