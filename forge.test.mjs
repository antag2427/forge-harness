import { fileURLToPath } from 'node:url'
import test from 'node:test'
import assert from 'node:assert/strict'
import { run } from './agent.mjs'
import { noteTools, loadNotes } from './tools.mjs'
import { ollama } from './ollama.mjs'

const tools = noteTools([['Alpha', 'Beta'], ['gamma']])

test('search returns IDs and one-based lines', () => {
  assert.deepEqual(tools.search({ query: 'GAM' }), [{ id: 1, line: 1, text: 'gamma' }])
  assert.deepEqual(tools.read({ id: 0, start: 2 }), [[2, 'Beta']])
})

test('rejects non-note files and nonnumeric IDs', () => {
  assert.throws(() => loadNotes([fileURLToPath(new URL('./package.json', import.meta.url))]), /regular/)
  assert.throws(() => tools.read({ id: '0' }), /ID/)
})

test('loop recovers from invalid tool and invalid arguments', async () => {
  const steps = [{ tool: 'toString' }, { tool: 'read', id: -1 }, { tool: 'list' }]
  const result = await run('count', ({ history }) => steps.shift() ??
    { tool: 'finish', answer: String(history.at(-1).result.length) }, tools)
  assert.equal(result.answer, '2')
  assert.match(result.history[0].result.error, /Unknown/)
  assert.match(result.history[1].result.error, /ID/)
})

test('stops at the turn budget', async () => {
  let calls = 0
  await assert.rejects(run('loop', () => { calls++; return null }, tools), /limit/)
  assert.equal(calls, 8)
})

test('Ollama request carries tool observations and recovers from malformed JSON', async () => {
  const replies = ['oops', '{"tool":"list"}', '{"tool":"finish","answer":"two"}']
  const decide = ollama('test', async (url, options) => {
    const state = JSON.parse(JSON.parse(options.body).messages[1].content)
    if (state.turn === 3) assert.equal(state.history[1].result.length, 2)
    return Response.json({ message: { content: replies.shift() } })
  })
  assert.equal((await run('count', decide, tools)).answer, 'two')
})

test('CPU profile and timeout diagnostics', async t => {
  const env = {...process.env}
  t.after(() => { process.env = env })
  process.env.FORGE_CPU = '1'
  process.env.FORGE_TIMEOUT_SECONDS = '45'
  const decide = ollama('test', async (_, request) => {
    const options = JSON.parse(request.body).options
    assert.equal(options.num_gpu, 0)
    assert.equal(options.num_batch, 64)
    throw new DOMException('timeout', 'TimeoutError')
  })
  await assert.rejects(decide({}), /timed out after 45s/)
  process.env.FORGE_TIMEOUT_SECONDS = '0'
  assert.throws(() => ollama('test'), /FORGE_TIMEOUT_SECONDS/)
})
