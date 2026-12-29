import { mutate } from './guardian-analysis.mjs'

export function checkSuite(rows, previous) {
  if (!rows.length || rows.some(row => !['pass', 'fail'].includes(row.status)))
    throw Error('Guardian requires active named tests without skip or todo')
  const ids = new Set(rows.map(r => r.id))
  if (ids.size !== rows.length || (previous && (previous.length !== rows.length || previous.some(r => !ids.has(r.id)))))
    throw Error('Test inventory changed')
}

export function counts(rows) {
  return { total: rows.length, passed: rows.filter(r => r.status === 'pass').length,
    failed: rows.filter(r => r.status === 'fail').length }
}

export function transitions(before, after) {
  checkSuite(after)
  checkSuite(before, after)
  const previous = new Map(before.map(row => [row.id, row.status]))
  return after.filter(row => previous.get(row.id) !== row.status)
    .map(({ file, name, status }) => ({ file, name, change: status === 'fail' ? 'regressed' : 'fixed' }))
}

// Re-run the identical snapshot. Only a consistent pass-to-fail change qualifies for repair.
export async function reproduce(project, first, run) {
  const repeats = [first]
  for (let i = 1; i < 3; i++) {
    const rows = await run(project)
    checkSuite(rows, first)
    repeats.push(rows)
  }
  return first.map(row => {
    const matches = repeats.filter(rows => rows.some(r => r.id === row.id && r.status === row.status &&
      (r.status === 'pass' || r.error?.split('\n    at ')[0] === row.error?.split('\n    at ')[0]))).length
    return { id: row.id, file: row.file, name: row.name, status: row.status, matches }
  })
}

export async function compareProject(project, reference, run) {
  const current = await run(project)
  checkSuite(current)
  const baseline = counts(current)
  const result = { baseline, changes: [] }
  let previous
  if (reference) {
    try {
      previous = await run(reference.project)
      result.changes = transitions(previous, current)
      result.previous = counts(previous)
    } catch (error) {
      previous = undefined
      result.inconclusive = error.message.slice(0, 300)
    }
  }
  if (baseline.failed) {
    const evidence = await reproduce(project, current, run)
    result.failures = evidence.filter(row => row.status === 'fail' || row.matches !== 3).map(row => ({
      ...row, regression: row.status === 'fail' && row.matches === 3 &&
        !!previous?.some(r => r.id === row.id && r.status === 'pass')
    }))
  }
  return { current, result }
}

export function mutationStats(outcomes) {
  const killed = outcomes.filter(row => row.status === 'killed').length
  const survived = outcomes.filter(row => row.status === 'survived').length
  return { killed, survived, inconclusive: outcomes.length - killed - survived,
    score: killed + survived ? Math.round(killed * 1000 / (killed + survived)) / 10 : null }
}

export async function mutationRun(project, baseline, sites, run, log = () => {}) {
  checkSuite(baseline)
  if (baseline.some(r => r.status !== 'pass')) throw Error('Mutation testing requires a passing baseline')
  const outcomes = []
  for (const site of sites) {
    const { priority, ...detail } = site
    let outcome
    try {
      const rows = await run(mutate(project, site))
      checkSuite(rows, baseline)
      const failures = rows.filter(r => r.status === 'fail').map(r => r.name)
      outcome = { ...detail, status: failures.length ? 'killed' : 'survived', failures }
    } catch (error) {
      outcome = { ...detail, status: 'inconclusive', error: error.message.slice(0, 240) }
    }
    outcomes.push(outcome)
    log('mutant', outcome)
  }
  return { ...mutationStats(outcomes), outcomes }
}
