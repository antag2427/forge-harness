import test from 'node:test'
import assert from 'node:assert/strict'
import { judge, correct } from './judge.mjs'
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

test('invalid reference gets one correction and a fresh evidence check', async () => {
  const inputs = []
  const out = await correct('Owner?', 'Priya [0:99]', notes, async input => {
    inputs.push(input)
    return input.feedback ? { answer: 'Priya [0:1]' } : { verdict: 'SUPPORTED', reason: 'Matches' }
  })
  assert.equal(inputs.length, 2)
  assert.equal(inputs[0].feedback.verdict, 'FAIL')
  assert.equal(inputs[0].evidence['[0:1]'], notes[0][0])
  assert.equal(inputs[1].answer, out.answer)
  assert.equal(out.judge.corrected, true)
  assert.equal(out.judge.verdict, 'SUPPORTED')
})

test('unsupported revision stops after one retry and preserves the original', async () => {
  let calls = 0
  const out = await correct('Owner?', 'Lee [0:1]', notes, async input => {
    calls++
    return input.feedback ? { answer: 'Alex [0:1]' } : { verdict: 'UNSUPPORTED', reason: 'Wrong name' }
  })
  assert.equal(calls, 3)
  assert.equal(out.answer, 'Lee [0:1]')
  assert.equal(out.judge.retry.verdict, 'UNSUPPORTED')
  assert.equal(out.judge.corrected, false)
})

test('supported and uncertain answers skip correction', async () => {
  for (const verdict of ['SUPPORTED', 'UNCERTAIN']) {
    let calls = 0
    await correct('Owner?', 'Priya [0:1]', notes, async () => {
      calls++
      return { verdict, reason: 'Review' }
    })
    assert.equal(calls, 1)
  }
})

test('correction timeout preserves rejected answer and reports error', async () => {
  const out = await correct('Owner?', 'Lee', notes, async () => { throw Error('timeout') })
  assert.equal(out.answer, 'Lee')
  assert.equal(out.judge.retryError, 'timeout')
})
