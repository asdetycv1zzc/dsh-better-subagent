import { foldConsumedWork } from '@deepseek-ai/dsh-agent'
import { byteLength, callerOf, ownedChild, registerTool, textSlice } from './common.js'
import { selectionFromEvents } from './models.js'

/** Execution results are derived from the child's own work and current driver. */
function executionOf(observation, live, config, signal) {
  const events = observation.events.slice(observation.inheritedEventCount)
  const { end, droppedUnrun } = foldConsumedWork(events)
  const inbox = observation.projections?.values.inbox
  const pending = inbox === undefined ? null : inbox['next-turn'].length + inbox['next-step'].length
  const result = {
    state: 'unknown',
    reason: 'no_recorded_outcome',
    live: live !== undefined,
    pending_messages: pending,
    snapshot_seq: observation.cursor,
    source: observation.source,
  }
  let open
  let lastClosed
  let canceled
  for (let index = 0; index < events.length; index += 1) {
    if (index % 256 === 0) signal.throwIfAborted()
    const event = events[index]
    if (event.type === 'turn/start') open = event
    else if (event.type === 'turn/end' && event.data.reason.kind !== 'forked') {
      open = undefined
      lastClosed = event
    } else if (event.type === 'agent/inbox/spliced' && event.data.outcome === 'canceled'
      && event.data.removedCount > 0 && event.data.inserted.length === 0) canceled = event
  }
  // A repaired interrupted turn can precede its first claimed input or model step.
  const terminal = lastClosed?.data.reason.kind === 'interrupted' ? lastClosed : end
  if (terminal !== undefined) {
    const reason = terminal.data.reason
    result.last_turn = {
      turn: terminal.data.turn,
      recorded_at: terminal.time,
      seq: terminal.seq,
      reason: textSlice(reason.kind, 0, config.summaryChars),
    }
    if (reason.kind === 'aborted') result.last_turn.cancel_cause = reason.reason.kind
    if (reason.kind === 'error' && reason.error.code !== undefined) {
      result.last_turn.error_code = textSlice(reason.error.code, 0, config.summaryChars)
    }
  }
  if (live?.status === 'running') {
    return { ...result, state: 'running', reason: 'active_driver', ...(open === undefined ? {} : { turn: open.data.turn, started_at: open.time }) }
  }
  const sameCut = observation.source === 'prepared' ? live === undefined
    : live !== undefined && live.session.seq === observation.cursor
  if (!sameCut) return { ...result, reason: 'snapshot_changed' }
  if (open !== undefined) return { ...result, reason: 'unclosed_turn', turn: open.data.turn, started_at: open.time }
  if (pending > 0) return { ...result, state: 'idle', reason: 'pending_input' }
  if (terminal !== undefined) {
    const reason = terminal.data.reason.kind
    switch (reason) {
      case 'error':
      case 'aborted':
      case 'interrupted':
      case 'blocked':
      case 'max-tokens':
        return { ...result, state: 'terminated', reason }
      case 'completed':
        break
      default:
        return { ...result, reason: 'unsupported_end_reason' }
    }
  }
  if (droppedUnrun) {
    return { ...result, state: 'terminated', reason: 'input_canceled', ...(canceled === undefined ? {} : { recorded_at: canceled.time }) }
  }
  if (pending === null) return { ...result, reason: 'inbox_unavailable' }
  if (terminal !== undefined) return { ...result, state: 'completed', reason: 'completed' }
  return { ...result, state: 'idle', reason: 'no_completed_turn' }
}

/** One authorized observation supplies both execution state and model selection. */
export async function readChildState(ctx, child, config, signal) {
  if (child.mode === 'external' || child.mode === 'unknown') {
    return { execution: { state: 'unknown', reason: child.mode === 'external' ? 'external_backend' : 'unsupported_mode' } }
  }
  const observation = await ctx.sessionQuery.observeSession(child.id, { signal })
  try {
    if (observation.header.id !== child.id || observation.header.parentSession !== child.parentId) {
      throw new Error('Child lineage differs from the authorized catalog entry.')
    }
    signal.throwIfAborted()
    const live = ctx.agents.get(child.id)
    return {
      execution: executionOf(observation, live, config, signal),
      selection: live?.model.current() ?? selectionFromEvents(observation.events, observation.inheritedEventCount),
    }
  } finally {
    observation[Symbol.dispose]()
  }
}

export function registerStatus(ctx, config) {
  registerTool(ctx, {
    name: 'better_subagent_status',
    description: 'Read an owned child or descendant execution state: running, completed, terminated, idle, or unknown. Includes the recorded ending reason and time without waking the child.',
    parameters: {
      agent_id: { type: 'string', required: true, description: 'Stable Session id of your cataloged child or descendant.' },
    },
    async execute(args, exec) {
      const caller = callerOf(ctx, exec)
      const child = await ownedChild(ctx, caller, args.agent_id, exec.signal)
      const { execution } = await readChildState(ctx, child, config, exec.signal)
      const result = [{ agent_id: args.agent_id, ...execution }]
      if (byteLength(result) > config.maxResponseBytes) throw new Error('Status metadata exceeds maxResponseBytes.')
      return result
    },
  })
}
