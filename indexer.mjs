import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { brainMap } from './map.mjs'

const excluded = new Set(['node_modules', 'vendor', 'dist', 'build', 'coverage', 'venv'])

export function snapshotFolder(folder) {
  const root = resolve(folder)
  if (!lstatSync(root).isDirectory()) throw Error('Research requires a directory, not a file or link')
  const files = [], notes = [], skipped = []
  let entries = 0
  function visit(dir) {
    for (const name of readdirSync(dir).sort()) {
      if (++entries > 10000) throw Error('More than 10000 entries. Choose a smaller directory.')
      if (name.startsWith('.')) continue
      const path = join(dir, name)
      const stat = lstatSync(path)
      if (stat.isDirectory()) {
        if (!excluded.has(name.toLowerCase())) visit(path)
      } else if (stat.isFile() && /\.(md|txt)$/i.test(name)) {
        const file = relative(root, path).replaceAll('\\', '/')
        if (stat.size > 65536) {
          skipped.push(file)
          continue
        }
        if (files.length >= 100) throw Error('More than 100 notes. Choose a smaller directory.')
        const text = readFileSync(path, 'utf8')
        if (text.includes('\0') || text.includes('\uFFFD')) {
          skipped.push(file)
          continue
        }
        files.push(file)
        notes.push(text.split(/\r?\n/))
      }
    }
  }
  visit(root)
  if (!files.length) throw Error('No eligible .md or .txt notes up to 64 KiB in directory')
  return { files, notes, skipped }
}

const stop = new Set('a an and are at be by do does for from how in is it of on or the to was what when where which who why with'.split(' '))
function words(text) {
  return new Set((text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(w => !stop.has(w)))
}

// Rank line hits, then take context from different files before returning to a long note.
export function buildIndex({ files, notes }) {
  const links = brainMap(notes, files).links
  const rows = []
  const names = files.map(file => words(file.replace(/\.(md|txt)$/i, '')))
  for (const [id, lines] of notes.entries()) {
    for (const [i, line] of lines.entries()) {
      if (!line.trim()) continue
      if (rows.length >= 30000) throw Error('More than 30000 nonempty lines. Choose a smaller directory.')
      rows.push({ id, line: i + 1, terms: words(line) })
    }
  }
  function search(query, memory, count) {
    const terms = [...words(query)]
    const related = new Set()
    for (const { from, to, words } of links) {
      if (words.some(word => terms.includes(word))) {
        related.add(from)
        related.add(to)
      }
    }
    const hits = []
    for (const { id, line, terms: tokens } of rows) {
      if (memory.has('[' + id + ':' + line + ']')) continue
      let score = 0
      for (const term of terms) {
        if (tokens.has(term)) score += 3
        if (names[id].has(term)) score++
      }
      if (score) hits.push({ id, line, score: score + Number(related.has(id)) * 0.5 })
    }
    hits.sort((a, b) => b.score - a.score)
    const seen = new Set(), first = [], rest = []
    for (const hit of hits) {
      (seen.has(hit.id) ? rest : first).push(hit)
      seen.add(hit.id)
    }
    const added = []
    function add(id, line) {
      const ref = '[' + id + ':' + line + ']'
      const text = notes[id][line - 1]?.trim()
      if (!text || memory.has(ref) || added.length >= count) return
      const row = { ref, id, line, text: text.slice(0, 350), clipped: text.length > 350 }
      memory.set(ref, row)
      added.push(row)
    }
    const ranked = first.concat(rest)
    for (const { id, line } of ranked.slice(0, Math.ceil(count / 2))) add(id, line)
    for (const { id, line } of ranked) {
      if (added.length >= count) break
      add(id, line)
      add(id, line - 1)
      add(id, line + 1)
    }
    return added
  }
  return { search, totalLines: rows.length }
}
