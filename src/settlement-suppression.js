function isSettlementNotice(message) {
  return message?.source?.kind === 'subagent-settled'
}

function hasPendingTaskInput(agent) {
  return [...agent.inbox.nextStep, ...agent.inbox.nextTurn].some(message => !isSettlementNotice(message))
}

function isLead(ctx, agent) {
  if (ctx.agents.get(agent.id) !== agent) return false
  try {
    return ctx.subagents.rootOf(agent) === agent
  } catch {
    return false
  }
}

function removeSettlementNotices(ctx, agent, messages) {
  for (const message of messages) {
    if (!isSettlementNotice(message)) continue
    try {
      agent.inbox.remove(message.id)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      ctx.logger.warn(`Could not remove automatic subagent completion notice from Lead ${agent.id}: ${detail}`)
    }
  }
}

/** Suppress automatic subagent completion notices in root Lead inboxes and model input. */
export function registerSettlementSuppression(ctx, config) {
  if (!config.suppressLeadSettlementNotices) return
  const suppressedIdleWakes = new WeakSet()

  const clearPending = agent => {
    if (!isLead(ctx, agent)) return
    const messages = [...agent.inbox.nextStep, ...agent.inbox.nextTurn]
    if (agent.status === 'idle' && messages.some(isSettlementNotice)) suppressedIdleWakes.add(agent)
    removeSettlementNotices(ctx, agent, messages)
  }

  ctx.on('agent/created', ({ agent }) => clearPending(agent), { global: true })

  ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    if (!isSettlementNotice(message) || !isLead(ctx, agent)) return
    if (agent.status === 'idle') suppressedIdleWakes.add(agent)
    removeSettlementNotices(ctx, agent, [message])
  }, { global: true })

  ctx.on('agent/pre-step', async ({ agent, messages: claimed, step }, next) => {
    const suppressedWake = suppressedIdleWakes.delete(agent)
    if (!isLead(ctx, agent)) return next()
    // Decide before context producers run: time or catalog updates cannot turn
    // a canceled completion-only wake into new work. Later tool steps continue.
    if (step === 1 && (suppressedWake || claimed.some(isSettlementNotice))
      && claimed.every(isSettlementNotice) && !hasPendingTaskInput(agent)) {
      return { kind: 'enter', messages: [] }
    }
    const decision = await next()
    if (decision.kind === 'reject') return decision
    const messages = decision.messages.filter(message => !isSettlementNotice(message))
    return messages.length === decision.messages.length ? decision : { ...decision, messages }
  }, { global: true, prepend: true })

  for (const agent of ctx.agents.list()) clearPending(agent)
}
