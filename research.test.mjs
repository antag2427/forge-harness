import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { snapshotFolder, buildIndex } from './indexer.mjs'

function folder(t) {
  const root = mkdtempSync(join(tmpdir(), 'forge-research-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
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
