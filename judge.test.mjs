import test from 'node:test'
import assert from 'node:assert/strict'
import { judge } from './judge.mjs'
import { ollama } from './ollama.mjs'

const notes = [['Priya owns Atlas', '', 'unrelated'], ['Sam owns Atlas']]
test('missing, malformed, blank and out-of-bounds references fail before inference', async () => {
  for (const answer of ['none', '[0:0]', '[0:2]', '[0:4]', '[2:1]', '[0:1] [1:x]', '[1:1] [0:3']) {
    const result = await judge(answer, notes, () => assert.fail())
    assert.equal(result.verdict, 'FAIL')
  }
})
test('review receives unique cited lines without uncited material or agent history', async () => {
  const review = ollama('fake', async (_, request) => {
    const { messages, format } = JSON.parse(request.body)
    assert.ok(format.properties.verdict)
    assert.deepEqual(JSON.parse(messages[1].content).evidence, [{ ref: '[0:1]', text: notes[0][0] }])
    return Response.json({ message: { content: JSON.stringify({ verdict: 'UNSUPPORTED', reason: 'Wrong owner' }) } })
  })
  const result = await judge('Sam [0:1] [0:1]', notes, review)
  assert.equal(result.verdict, 'UNSUPPORTED')
})
test('incomplete or failed reviews never pass', async () => {
  for (const review of [async () => ({}), async () => { throw Error('timeout') }])
    assert.equal((await judge('Sam [1:1]', notes, review)).verdict, 'UNCERTAIN')
})
