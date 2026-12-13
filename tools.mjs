import { readFileSync, lstatSync } from 'node:fs'
import { extname } from 'node:path'

// Snapshot explicitly supplied files. Model actions never become filesystem paths.
export function loadNotes(paths) {
  if (!paths.length || paths.length > 12) throw Error('Supply 1–12 notes')
  return paths.map(path => {
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.size > 65536 || !['.md', '.txt'].includes(extname(path)))
      throw Error('Expected a regular .md or .txt file up to 64 KiB')
    return readFileSync(path, 'utf8').split(/\r?\n/)
  })
}

export function noteTools(notes) {
  return {
    list: () => notes.map((lines, id) => ({ id, lines: lines.length })),
    search({ query }) {
      if (typeof query !== 'string' || !query.trim()) throw Error('Expected a search term')
      const hits = []
      for (const [id, lines] of notes.entries()) {
        for (const [i, line] of lines.entries()) {
          if (line.toLowerCase().includes(query.toLowerCase()))
            hits.push({ id, line: i + 1, text: line.slice(0, 180) })
          if (hits.length === 10) return hits
        }
      }
      return hits
    },
    read({ id, start = 1 }) {
      if (!Number.isInteger(id) || !notes[id]) throw Error('Invalid note ID')
      if (!Number.isInteger(start) || start < 1 || start > notes[id].length)
        throw Error('Invalid starting line')
      return notes[id].slice(start - 1, start + 11)
        .map((line, i) => [start + i, line.slice(0, 300)])
    }
  }
}
