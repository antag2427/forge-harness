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
  let limit = 8
  let quiet = false
  while (['--limit', '--quiet'].includes(args[0])) {
    if (args.shift() === '--quiet') {
      quiet = true
      continue
    }
    const value = args.shift()
    if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value)))
      throw Error('--limit requires a positive integer')
    limit = Number(value)
  }
  let [model, task, ...paths] = args
  if (!model || model === '--help') {
    console.log('node forge.mjs [--quiet] [--limit N] --demo\nnode forge.mjs [--quiet] [--limit N] MODEL "task" note.md [more.txt ...]')
    return
  }
  const offline = model === '--demo'
  if (offline) {
    if (!quiet) console.error('Offline demo • scripted decisions')
    paths = [fileURLToPath(new URL('./example.md', import.meta.url))]
    task = 'Report the release blocker, owner and next step.'
  }
  const tools = noteTools(loadNotes(paths))
  const result = await run(task, offline ? demo : ollama(model), tools, {
    limit,
    log: quiet ? undefined : event => console.error(JSON.stringify(event))
  })
  console.log(result.answer.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, ''))
}

main(process.argv.slice(2)).catch(error => {
  console.error(error.message === 'fetch failed' ? 'Cannot reach Ollama. Start ollama serve.' : error.message)
  process.exitCode = 1
})
