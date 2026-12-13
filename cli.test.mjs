import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('./forge.mjs', import.meta.url))
const invoke = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' })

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
