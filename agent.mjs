// The model proposes one action per turn. Only the host executes tools.
export async function run(task, decide, tools, { limit = 8, log = () => {} } = {}) {
  if (!task?.trim()) throw Error('Provide a task')
  const history = []
  for (let turn = 1; turn <= limit; turn++) {
    const action = await decide({ task, history: structuredClone(history), turn, limit })
    if (action?.tool === 'finish' && typeof action.answer === 'string' && action.answer.trim()) {
      return { answer: action.answer, history }
    }
    let result
    try {
      if (typeof action?.tool !== 'string' || !Object.hasOwn(tools, action.tool))
        throw Error('Unknown tool. Choose a listed tool or finish.')
      result = await tools[action.tool](action)
    } catch (error) {
      result = { error: error.message }
    }
    const event = { turn, action, result }
    history.push(event)
    log(event)
  }
  throw Error('Turn limit reached without a final answer')
}
