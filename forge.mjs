import { judge, correct } from './judge.mjs'
import { workbench, askApproval } from './workbench.mjs'
import { research } from './research.mjs'
import { snapshotFolder } from './indexer.mjs'
import { brainMap } from './map.mjs'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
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
  let record, report, workLimit, base, maxFunctions, reuse
  let limit = 8
  const flags = new Set()
  while (['--limit', '--base', '--functions', '--save-tests', '--reuse', '--fix', '-q', '--quiet', '--json', '--stats', '--score', '--record', '--report', '--judge', '--mission'].includes(args[0])) {
    const option = args.shift()
    if (option === '--reuse') {
      const path = args.shift()
      if (!path || path.startsWith('-')) throw Error('--reuse requires a Guardian recording')
      reuse = JSON.parse(readFileSync(path, 'utf8')).history
      if (!Array.isArray(reuse)) throw Error('Invalid recording')
      continue
    }
    if (option === '--functions') {
      maxFunctions = Number(args.shift())
      continue
    }
    if (option === '--base') {
      base = args.shift()
      if (!base || base.startsWith('-')) throw Error('--base requires a Git revision')
      continue
    }
    if (option === '--report') {
      report = args.shift()
      if (!report || report.startsWith('-')) throw Error('--report requires a new file path')
      continue
    }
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
    workLimit = limit
  }
  const quiet = flags.has('--quiet')
  let [model, task, ...paths] = args
  if (!model || model === '--help' || model === '-h') {
    console.log('node forge.mjs [options] --demo\nnode forge.mjs [options] MODEL "task" note.md [more.txt ...]')
    console.log('Options: -h/--help -q/--quiet --limit N (default 8) --json --stats --score --mission --judge')
    console.log('Offline: --map note.md more.txt')
    console.log('Sessions: --record FILE before MODEL or --demo, --replay FILE [TURN]')
    console.log('Compare: --detective MODEL first.md second.md [more.txt ...]')
    console.log('Research: [--report NEW.md] [--limit SEARCHES] --research MODEL "question" DIRECTORY')
    console.log('Workbench: [--limit 1-5] --work MODEL "fix failing tests" DIRECTORY (Docker, default 3 attempts)')
    console.log('Guardian: [--base REV] [--limit 1-20] --mutate DIRECTORY or --regression DIRECTORY')
    console.log('Guardian: [--functions 1-3] [--reuse FILE] [--fix] [--save-tests] --guardian MODEL DIRECTORY')
    console.log('Cases: --generate-tests MODEL DIRECTORY or --reproduce MODEL "bug description" DIRECTORY')
    console.log('Offline: --list note.md [more.txt ...]')
    console.log('Offline: --search "text" note.md [more.txt ...]')
    console.log('Offline: --read START_LINE note.md')
    return
  }
  if (report && model !== '--research') throw Error('--report requires --research')
  async function approve(patch) {
    if (flags.has('--json') || quiet || !process.stdin.isTTY || !process.stderr.isTTY) return
    console.error(patch)
    return askApproval()
  }
  if (['--guardian', '--mutate', '--regression', '--generate-tests', '--reproduce'].includes(model)) {
    if (record && existsSync(record)) throw Error('File already exists: ' + record)
    const started = performance.now()
    const { guardian, parseGuardian } = await import('./guardian.mjs').catch(error => {
      if (error.code === 'ERR_MODULE_NOT_FOUND' && error.message.includes('acorn'))
        throw Error('Guardian requires Acorn. Run npm ci in the Forge directory.')
      throw error
    })
    const options = parseGuardian(model, args.slice(1))
    const result = await guardian({ ...options, base, limit: workLimit, maxFunctions, approve, reuse,
      model: options.modelName ? ollama(options.modelName) : undefined,
      fix: flags.has('--fix'), saveTests: flags.has('--save-tests'),
      log(tool, data) {
        if (!quiet) console.error(tool, JSON.stringify(data).slice(0, 300).replace(/[\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ''))
      }
    })
    if (result.failed) process.exitCode = 1
    return finish(result.output, result.history, record, flags, started)
  }
  if (base || reuse || maxFunctions !== undefined || flags.has('--fix') || flags.has('--save-tests'))
    throw Error('--base, --reuse, --functions, --fix and --save-tests require a Guardian command')
  if (model === '--work') {
    if (!task || task.startsWith('-') || paths.length !== 2)
      throw Error('Usage: --work MODEL "task" DIRECTORY')
    if (record && existsSync(record)) throw Error('File already exists: ' + record)
    const started = performance.now()
    const { history, output } = await workbench(paths[0], paths[1], ollama(task), {
      limit: workLimit,
      log({ action, result }) {
        if (!quiet) console.error(action.tool, JSON.stringify(result).slice(0, 400).replace(/[\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ''))
      },
      approve
    })
    if (output.workbench.status === 'no verified patch') process.exitCode = 1
    return finish(output, history, record, flags, started)
  }
  if (model === '--research') {
    if (!task || task.startsWith('-') || paths.length !== 2 || !paths[0].trim())
      throw Error('Usage: --research MODEL "question" DIRECTORY')
    if (report && record && resolve(report) === resolve(record)) throw Error('Choose separate report and record paths')
    for (const path of [report, record]) {
      if (path && existsSync(path)) throw Error('File already exists: ' + path)
    }
    const started = performance.now()
    const [question, directory] = paths
    const result = await research(question, snapshotFolder(directory), ollama(task), {
      limit,
      log({ turn, action, result }) {
        if (quiet) return
        const detail = {
          index: result.files?.length + ' files',
          plan: JSON.stringify(result),
          search: JSON.stringify(action.query) + ' → ' + result.length + ' lines',
          'cross-check': result.length + ' follow-ups',
          synthesize: 'checking claims',
          verify: result.withheld ? 'withheld (' + result.withheld + ')' : result.judge?.verdict
        }
        console.error('[' + turn + '] ' + action.tool + ' ' + detail[action.tool])
      }
    })
    const { answer, research: data } = result
    const output = { answer, research: data }
    if (report) writeFileSync(report, answer + '\n', { flag: 'wx', mode: 0o600 })
    if (flags.has('--mission')) {
      output.mission = { 'Index notes': true, 'Find evidence': !!data.evidence.length,
        'Verify findings': data.reviews.some(r => r.accepted), 'Produce report': true }
      if (!quiet && !flags.has('--json')) console.error(JSON.stringify(output.mission))
    }
    return finish(output, result.history, record, flags, started)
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
  if (mission) {
    checklist['Produce answer'] = true
    progress()
    if (flags.has('--json')) output.mission = checklist
  }
  finish(output, result.history, record, flags, started)
}

function finish(output, history, record, flags, started) {
  if (record) writeFileSync(record, JSON.stringify({ history, answer: output.answer }),
    { flag: 'wx', mode: 0o600 })
  const errors = history.filter(event => event.result?.error).length
  if (flags.has('--score')) {
    const calls = history.length
    output.score = Math.max(0, 100 - 5 * calls - 15 * errors)
    if (!flags.has('--json')) console.error('Forge Score: ' + output.score + '/100')
  }
  if (flags.has('--stats')) {
    output.stats = {
      turns: history.length + 1,
      errors,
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
