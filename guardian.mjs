import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { assertUnchanged, loadProject } from './workbench-project.mjs'
import { workbench } from './workbench.mjs'
import { checkGenerated, evaluateCases, proposeCases, testSource, withCases } from './guardian-cases.mjs'
import { dockerTests } from './workbench-sandbox.mjs'
import { gitSnapshot } from './guardian-git.mjs'
import { analyzeProject } from './guardian-analysis.mjs'
import { compareProject, mutationRun, mutationStats } from './guardian-checks.mjs'

export function parseGuardian(mode, args) {
  const useModel = mode !== '--mutate' && (mode !== '--regression' || args.length === 2)
  const expected = mode === '--reproduce' ? 3 : useModel ? 2 : 1
  if (args.length !== expected || args.some(arg => !arg.trim() || arg.startsWith('-')))
    throw Error('Usage: ' + mode + (useModel ? ' MODEL' : '') + (mode === '--reproduce' ? ' "bug description"' : '') + ' DIRECTORY')
  const task = mode === '--reproduce' ? args[1] : 'Check for regressions and missing edge cases.'
  if (task.length > 500) throw Error('Keep the bug description within 500 characters')
  return { mode, directory: args.at(-1), modelName: useModel ? args[0] : undefined, task }
}

function report(data) {
  const { impact, comparison, mutations } = data
  const { baseline, previous } = comparison
  const lines = ['Forge Guardian', 'Revision: ' + (impact.base || 'no Git baseline'),
    'Initial working tree: ' + baseline.passed + '/' + baseline.total + ' tests passed']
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
  for (const warning of data.warnings) lines.push('Note: ' + warning)
  for (const c of data.cases) {
    lines.push(c.name + ' ' + JSON.stringify(c.args) + ' expected ' + JSON.stringify(c.expected) +
      ' — ' + c.status + ' ' + c.matches + '/3, reference: ' + (c.before || 'unavailable'))
    if (c.error) lines.push(c.error)
  }
  if (data.strengthened) lines.push('Mutation score with passing cases: ' + (data.strengthened.score ?? 'n/a') +
    (data.strengthened.score === null ? '' : '%'))
  if (data.repair) {
    const { best, status, patch } = data.repair
    lines.push('Workbench: ' + status + ' (' + best.passed + '/' + best.total + ' at best checkpoint)', patch)
    if (status === 'applied') lines.push('Scores above describe the initial source. Run --mutate again to rescore.')
  }
  if (data.saved) lines.push('Saved ' + data.saved + ' (' + data.savedCases.length + ' tests)')
  if (data.testSource) lines.push('Generated tests for review:', data.testSource)
  return lines.join('\n').replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '')
}

async function generate({ model, project, prior, functions, task, data, event, maxFunctions, modelName, reuse }) {
  const candidates = functions.filter(fn => fn.key && fn.code.length <= 1400).slice(0, maxFunctions)
  const cases = []
  for (const fn of candidates) {
    const old = prior.find(other => other.file === fn.file && other.key === fn.key)
    const survivors = (data.mutations?.outcomes || []).filter(m => m.status === 'survived' &&
      m.file === fn.file && m.functionName === fn.name).map(m => m.from + ' to ' + m.to)
    const examples = project.tests.map(file => project.files.get(file)).filter(s => s.includes(fn.key)).join('\n').slice(0, 700)
    const proposal = await proposeCases(model, fn, {
      task, survivors, examples, modelName, reuse, reference: old && old.code !== fn.code ? old.code.slice(0, 1400) : undefined
    })
    for (const c of proposal.cases) cases.push({ ...c, name: 'Guardian ' + (cases.length + 1) + ' ' + c.key })
    const { fingerprint, inputs, reused, rejected } = proposal
    event('generate', { file: fn.file, function: fn.name, proposed: proposal.cases.length, rejected, reused, fingerprint, inputs })
    if (proposal.rejected) data.warnings.push(fn.name + ': dropped ' + proposal.rejected + ' invalid or duplicate cases')
  }
  return cases
}

async function strengthen(data, project, current, filename, passing, run, event) {
  const survivors = data.mutations?.outcomes.filter(m => m.status === 'survived')
  if (!survivors?.length || !passing.length) return
  const augmented = withCases(project, filename, passing)
  const suite = await run(augmented)
  checkGenerated(suite, filename, passing, current)
  if (suite.some(r => r.status !== 'pass')) throw Error('Generated tests were unstable')
  const retest = await mutationRun(augmented, suite, survivors, run, event)
  const kept = data.mutations.outcomes.filter(m => m.status !== 'survived')
  data.strengthened = { ...mutationStats([...kept, ...retest.outcomes]), retested: retest.outcomes }
}

export async function guardian({ mode, directory, base, limit = 6, run = dockerTests, log = () => {},
  task = '', model, modelName, reuse, maxFunctions = 2, fix = false, saveTests = false, approve }) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw Error('Guardian --limit must be 1–20 mutations')
  if (!Number.isInteger(maxFunctions) || maxFunctions < 1 || maxFunctions > 3) throw Error('--functions must be 1–3')
  if (!model && (fix || saveTests)) throw Error('--fix and --save-tests require a Guardian model')
  const history = []
  function event(tool, result) {
    history.push({ turn: history.length + 1, action: { tool }, result })
    log(tool, result)
  }
  const project = loadProject(directory)
  let filename = 'forge-guardian.test.mjs'
  for (let i = 2; existsSync(join(project.root, filename)); i++) filename = 'forge-guardian-' + i + '.test.mjs'
  const reference = gitSnapshot(project, base)
  if (mode === '--regression' && !reference) throw Error('Regression comparison requires a Git commit')
  const { impact, sites, functions } = analyzeProject(project, reference, mode === '--reproduce' ? task : '')
  event('impact', impact)
  const { current, result: comparison } = await compareProject(project, reference, run)
  event('compare', comparison)
  const data = { mode, impact, comparison, availableMutations: sites.length, cases: [], warnings: [] }
  if (['--mutate', '--guardian'].includes(mode) && !comparison.baseline.failed)
    data.mutations = await mutationRun(project, current, sites.slice(0, limit), run, event)
  const prior = reference && model ? analyzeProject(reference.project).functions : []
  if (model && !comparison.baseline.failed) {
    const cases = await generate({ model, project, prior, functions, task, data, event, maxFunctions, modelName, reuse })
    if (cases.length) {
      const { results, warning } = await evaluateCases(project, reference, current, filename, cases, run)
      if (warning) data.warnings.push(warning)
      data.cases = results
      event('reproduce', results)
    } else data.warnings.push('No usable cases. Check for short exported functions with JSON inputs.')
  }
  const passing = data.cases.filter(c => c.status === 'passing')
  const regressions = data.cases.filter(c => c.status === 'regression')
  const eligible = data.cases.filter(c => ['passing', 'regression'].includes(c.status))
  await strengthen(data, project, current, filename, passing, run, event)
  if (eligible.length) data.testSource = testSource(eligible)
  const confirmed = comparison.failures?.length && comparison.failures.every(f => f.regression)
  if (fix && (confirmed || regressions.length)) {
    const regressionEvidence = regressions.slice(0, 3).map(({ file, key, args, expected }) => ({
      file, function: key, args, expected,
      passingReference: prior.find(fn => fn.file === file && fn.key === key)?.code.slice(0, 520)
    }))
    const result = await workbench('Restore the behavior of the passing Git reference for the reproduced failing tests.', directory, model, {
      snapshot: project, run, limit: 3,
      approve: patch => approve?.(data.testSource ? data.testSource + '\n' + patch : patch),
      regressionEvidence: regressionEvidence.length ? regressionEvidence : undefined,
      regressionTest: eligible.length ? { file: filename, text: data.testSource } : undefined,
      log: step => event('workbench.' + step.action.tool, step.result)
    })
    data.repair = result.output.workbench
  } else if (fix) data.warnings.push('No stable Git-backed regression eligible for automatic repair.')
  const applied = data.repair?.status === 'applied'
  const toSave = applied ? eligible : passing
  if (saveTests && toSave.length) {
    const target = applied ? loadProject(directory) : project
    const augmented = withCases(target, filename, toSave)
    const rows = await run(augmented)
    checkGenerated(rows, filename, toSave, current)
    if (rows.some(row => row.status !== 'pass')) throw Error('Refusing to save failing tests')
    assertUnchanged(target)
    writeFileSync(join(target.root, filename), augmented.files.get(filename), { flag: 'wx', mode: 0o600 })
    data.saved = filename
    data.savedCases = toSave.map(c => c.name)
    event('save-tests', { filename })
  }
  const failed = (!applied && (!!comparison.baseline.failed || !!regressions.length)) ||
    !!comparison.inconclusive || !!data.mutations?.inconclusive || !!data.strengthened?.inconclusive ||
    data.cases.some(c => c.status === 'flaky')
  return { history, failed, output: { answer: report(data), guardian: data } }
}
