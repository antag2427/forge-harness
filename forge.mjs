import { judge, correct } from './judge.mjs'
import { brainMap } from './map.mjs'
import { readFileSync, writeFileSync } from 'node:fs'
import { investigate } from './detective.mjs'
import { run } from './agent.mjs'
import { noteTools, loadNotes } from './tools.mjs'
import { ollama } from './ollama.mjs'
import { fileURLToPath } from 'node:url'

function demo({ history }) {
  if (!history.length) return { tool: 'search', query: 'Blocker:' }
  const hit = history[0].result[0]
  if (!hit) return { tool: 'finish', answer: 'No blocker found.' }
  if (history.length === 1) return { tool: 'read', id: hit.id, start: hit.line }
  const lines = history[1].result.slice(0, 3)
  return { tool: 'finish', answer: lines.map(([n, text]) => '[' + n + '] ' + text).join('\n') }
}

async function main(args) {
  let record
  let limit = 8
  const flags = new Set()
  while (['--limit', '-q', '--quiet', '--json', '--stats', '--score', '--record', '--judge', '--mission'].includes(args[0])) {
    const option = args.shift()
    if (option === '--record') {
      record = args.shift()
      if (!record || record.startsWith('-')) throw Error('--record requires a new file path')
      continue
    }
    if (option !== '--limit') {
      flags.add(option === '-q' ? '--quiet' : option)
      continue
    }
    const value = args.shift()
    if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value)))
      throw Error('--limit requires a positive integer')
    limit = Number(value)
  }
  const quiet = flags.has('--quiet')
  let [model, task, ...paths] = args
  if (!model || model === '--help' || model === '-h') {
    console.log('node forge.mjs [options] --demo\nnode forge.mjs [options] MODEL "task" note.md [more.txt ...]')
    console.log('Options: -h/--help -q/--quiet --limit N (default 8) --json --stats --score --mission --judge')
    console.log('Offline: --map note.md more.txt')
    console.log('Sessions: --record FILE before MODEL or --demo, --replay FILE [TURN]')
    console.log('Compare: --detective MODEL first.md second.md [more.txt ...]')
    console.log('Offline: --list note.md [more.txt ...]')
    console.log('Offline: --search "text" note.md [more.txt ...]')
    console.log('Offline: --read START_LINE note.md')
    return
  }
  if (model === '--replay') {
    if (!task || paths.length > 1) throw Error('Usage: --replay FILE [TURN]')
    const { history, answer } = JSON.parse(readFileSync(task, 'utf8'))
    if (!Array.isArray(history) || typeof answer !== 'string') throw Error('Invalid session')
    const steps = [...history, { turn: history.length + 1, answer }]
    const turn = Number(paths[0])
    if (paths.length && (!Number.isInteger(turn) || turn < 1 || turn > steps.length))
      throw Error('Invalid replay turn')
    const selected = paths.length ? [steps[turn - 1]] : steps
    console.log(JSON.stringify(selected, null, flags.has('--json') ? 0 : 2)
      .replace(/[\x7f-\x9f]/g, ''))
    return
  }
  if (model === '--map') {
    const files = args.slice(1)
    const map = brainMap(loadNotes(files), files)
    console.log(flags.has('--json') ? JSON.stringify(map) : [
      ...files.map((file, id) => id + ' ' + JSON.stringify(file)),
      ...map.links.map(({ from, to, words }) => from + ' <-- ' + words.join(', ') + ' --> ' + to),
      ...(!map.links.length ? ['No shared keywords'] : [])
    ].join('\n'))
    return
  }
  if (model === '--list') {
    const files = args.slice(1)
    const rows = noteTools(loadNotes(files)).list().map(row => ({ ...row, path: files[row.id] }))
    console.log(JSON.stringify(rows))
    return
  }
  if (model === '--search') {
    if (!task?.trim()) throw Error('--search requires a search term')
    const hits = noteTools(loadNotes(paths)).search({ query: task })
    console.log(JSON.stringify(hits))
    return
  }
  if (model === '--read') {
    if (paths.length !== 1) throw Error('--read requires a starting line and one note')
    const lines = noteTools(loadNotes(paths)).read({ id: 0, start: Number(task) })
    console.log(JSON.stringify(lines))
    return
  }
  let snapshot
  if (model === '--detective') {
    if (!task || task.startsWith('-') || paths.length < 2)
      throw Error('--detective requires a model and at least two notes')
    model = task
    snapshot = loadNotes(paths)
    task = investigate(snapshot)
  }
  const offline = model === '--demo'
  if (!offline && model.startsWith('--')) throw Error('Unknown option: ' + model + '. See --help.')
  if (offline) {
    if (!quiet) console.error('Offline demo • scripted decisions')
    paths = [fileURLToPath(new URL('./example.md', import.meta.url))]
    task = 'Report the release blocker, owner and next step.'
  }
  snapshot ??= loadNotes(paths)
  const tools = noteTools(snapshot)
  const decide = offline ? demo : ollama(model)
  const mission = flags.has('--mission')
  const checklist = { 'Load notes': true, 'Find evidence': false, 'Produce answer': false }
  function progress() {
    if (mission && !quiet) console.error(Object.entries(checklist)
      .map(([step, done]) => (done ? '[x] ' : '[ ] ') + step).join('  '))
  }
  progress()
  const started = performance.now()
  const result = await run(task, decide, tools, {
    limit,
    log(event) {
      if (!quiet) console.error(JSON.stringify(event))
      if (mission && !checklist['Find evidence'] && Array.isArray(event.result)
        && event.result.length && ['search', 'read'].includes(event.action.tool)) {
        checklist['Find evidence'] = true
        progress()
      }
    }
  })
  const answer = result.answer.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, '')
  let output = { answer }
  if (flags.has('--judge')) {
    const cited = offline ? answer.replace(/^\[(\d+)\]/gm, '[0:$1]') : answer
    if (offline) output.judge = await judge(cited, snapshot)
    else output = await correct(task, answer, snapshot, decide, result.history)
    if (!flags.has('--json')) console.error('Judge ' + JSON.stringify(output.judge))
  }
  if (record) writeFileSync(record, JSON.stringify({ history: result.history, answer: output.answer }),
    { flag: 'wx', mode: 0o600 })
  if (mission) {
    checklist['Produce answer'] = true
    progress()
    if (flags.has('--json')) output.mission = checklist
  }
  if (flags.has('--score')) {
    const calls = result.history.length
    const errors = result.history.filter(event => event.result?.error).length
    output.score = Math.max(0, 100 - 5 * calls - 15 * errors)
    if (!flags.has('--json')) console.error('Forge Score: ' + output.score + '/100')
  }
  if (flags.has('--stats')) {
    output.stats = {
      turns: result.history.length + 1,
      errors: result.history.filter(event => event.result?.error).length,
      elapsedMs: Math.round(performance.now() - started)
    }
    if (!flags.has('--json')) console.error(JSON.stringify(output.stats))
  }
  console.log(flags.has('--json') ? JSON.stringify(output) : output.answer)
}

main(process.argv.slice(2)).catch(error => {
  console.error(error.message === 'fetch failed' ? 'Cannot reach Ollama. Start ollama serve.' : error.message)
  process.exitCode = 1
})
