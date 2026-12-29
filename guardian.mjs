import { loadProject } from './workbench-project.mjs'
import { dockerTests } from './workbench-sandbox.mjs'
import { gitSnapshot } from './guardian-git.mjs'
import { analyzeProject } from './guardian-analysis.mjs'
import { compareProject, mutationRun } from './guardian-checks.mjs'

export function parseGuardian(mode, args) {
  const [directory] = args
  if (args.length !== 1 || !directory || directory.startsWith('-'))
    throw Error('Usage: ' + mode + ' DIRECTORY')
  return { mode, directory }
}

function report(data) {
  const { impact, comparison, mutations } = data
  const { baseline, previous } = comparison
  const lines = ['Forge Guardian', 'Revision: ' + (impact.base || 'no Git baseline'),
    'Working tree: ' + baseline.passed + '/' + baseline.total + ' tests passed']
  if (previous) lines.push('Reference: ' + previous.passed + '/' + previous.total + ' current tests passed')
  if (comparison.inconclusive) lines.push('Comparison inconclusive: ' + comparison.inconclusive)
  for (const c of impact.changes) lines.push(c.status + ' ' + c.file)
  if (impact.affected.length) lines.push('Affected: ' + impact.affected.join(', '))
  for (const fn of impact.functions.filter(f => f.impact !== 'other'))
    lines.push('  ' + fn.impact + ' ' + fn.file + ':' + fn.line + ' ' + fn.name)
  for (const warning of impact.warnings) lines.push('Analysis skipped: ' + warning)
  for (const change of comparison.changes) lines.push(change.change + ' ' + change.file + ' / ' + change.name)
  for (const failure of comparison.failures || [])
    lines.push(failure.file + ' / ' + failure.name + ' — ' + failure.status + ' ' + failure.matches + '/3')
  if (mutations) {
    const { score, killed, survived, inconclusive } = mutations
    lines.push('Mutation score: ' + (score === null ? 'n/a' : score + '%') +
      ' (' + killed + ' killed, ' + survived + ' survived, ' + inconclusive + ' inconclusive)')
    for (const m of mutations.outcomes) lines.push('  ' + m.file + ':' + m.line + ' ' +
      (m.functionName || '<module>') + ' ' + m.from + ' → ' + m.to + ' ' + m.status +
      (m.error ? ' (' + m.error + ')' : ''))
  }
  return lines.join('\n').replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '')
}

export async function guardian({ mode, directory, base, limit = 6, run = dockerTests, log = () => {} }) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw Error('Guardian --limit must be 1–20 mutations')
  const history = []
  function event(tool, result) {
    history.push({ turn: history.length + 1, action: { tool }, result })
    log(tool, result)
  }
  const project = loadProject(directory)
  const reference = gitSnapshot(project, base)
  if (mode === '--regression' && !reference) throw Error('Regression comparison requires a Git commit')
  const { impact, sites } = analyzeProject(project, reference)
  event('impact', impact)
  const { current, result: comparison } = await compareProject(project, reference, run)
  event('compare', comparison)
  const data = { mode, impact, comparison, availableMutations: sites.length }
  if (mode === '--mutate' && !comparison.baseline.failed)
    data.mutations = await mutationRun(project, current, sites.slice(0, limit), run, event)
  const failed = !!comparison.baseline.failed || !!comparison.inconclusive || !!data.mutations?.inconclusive
  return { history, failed, output: { answer: report(data), guardian: data } }
}
