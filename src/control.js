import { randomUUID } from 'node:crypto'
import { delegationDepthOf } from '@deepseek-ai/dsh-subagent'
import { registerTool, routeParameters, callerOf, ownedChild, listDirectChildren, nonempty, pageBounds, boundedPage } from './common.js'
import { formatPrompt, promptParameter } from './prompt.js'

export function nativeBackend(ctx, config, context, caller) {
  const backend = context === 'fork' ? config.forkProvider : config.freshProvider
  const provider = ctx.subagents.getProvider(backend)
  if (provider === undefined || typeof provider.prepareContinuable !== 'function' || !provider.capabilities.agentOptions) {
    throw new Error(`Backend ${backend} must be a registered native continuable provider with agentOptions support.`)
  }
  const maxDepth = ctx.subagents.resolveMaxDepth()
  if (maxDepth !== undefined && delegationDepthOf(caller) + 1 > maxDepth) {
    throw new Error(`Delegation would exceed the current subagent depth limit ${maxDepth}.`)
  }
  return { backend, provider, maxDepth }
}

export async function listTeammates(ctx, caller, args, config, signal) {
  const descendants = args.scope === 'descendants'
  const entries = descendants
    ? await ctx.subagents.listDescendants(caller.id, signal)
    : await listDirectChildren(ctx, caller.id, signal)
  const { start, end } = pageBounds(args, entries.length, config.maxListEntries)
  const rows = entries.slice(start, end).map(entry => {
    const name = entry.path ?? entry.name ?? entry.id
    if (entry.kind === 'diagnostic') {
      return { name, agent_id: entry.id, status: 'unknown' }
    }
    const live = ctx.agents.get(entry.id)
    const status = entry.mode === 'external' || entry.mode === 'unknown'
      ? 'unknown'
      : live?.status ?? 'idle'
    return { name, agent_id: entry.id, status }
  })
  return boundedPage({ kind: 'agents', total: entries.length, start }, rows, config.maxResponseBytes)
}

export function registerControls(ctx, config, models) {
  const selections = new Map()
  const shutdown = new AbortController()
  const active = new Set()

  ctx.on('agent/created', ({ agent, source, signal }) => {
    const request = selections.get(agent.id)
    if (request === undefined || source !== 'startup') return
    request.signal.throwIfAborted()
    signal?.throwIfAborted()
    if (agent.session.header.parentSession !== request.parent.id || ctx.agents.get(request.parent.id) !== request.parent) {
      throw new Error('The reserved child no longer belongs to the live calling Agent.')
    }
    // A fork inherits recorded model state, so this selection must precede its first request.
    agent.model.select(request.selection)
    request.confirmed = true
  }, { global: true })

  registerTool(ctx, {
    name: 'better_subagent',
    description: 'Start a reusable native child and return its stable agent_id. Continue the same child with better_send_message, including after it finishes.',
    parameters: {
      description: { type: 'string', required: true, description: 'Short label for this child task.' },
      prompt: promptParameter(config, 'Self-contained task for the child.'),
      context: { type: 'string', enum: ['fresh', 'fork'], description: 'fresh (default) starts empty; fork inherits completed parent turns.' },
      cwd: { type: 'string', description: 'Initial child directory; relative to the caller, or inherited when omitted.' },
      ...routeParameters,
    },
    async execute(args, exec) {
      const caller = callerOf(ctx, exec)
      nonempty(args.description, 'description')
      if (args.cwd !== undefined) nonempty(args.cwd, 'cwd')
      const context = args.context ?? 'fresh'
      const { backend, provider, maxDepth } = nativeBackend(ctx, config, context, caller)
      const signal = AbortSignal.any([exec.signal, shutdown.signal])
      const childId = randomUUID()
      const operation = Promise.resolve().then(async () => {
        const selection = await models.resolve(caller, args, signal)
        const prompt = await formatPrompt(ctx, caller, args.prompt, config, signal, 'prompt')
        signal.throwIfAborted()
        if (ctx.subagents.getProvider(backend) !== provider) throw new Error('The child backend changed during model resolution; retry.')
        const request = { parent: caller, selection, signal, confirmed: false }
        selections.set(childId, request)
        const started = await ctx.subagents.startActivation({
          childId,
          provider: backend,
          label: args.description,
          parent: caller,
          prompt: [{ type: 'text', text: prompt.text }],
          agentOptions: selection,
          ...(args.cwd === undefined ? {} : { cwd: args.cwd }),
          ...(maxDepth === undefined ? {} : { maxDepth }),
          signal,
          delivery: 'parent',
        })
        if (!request.confirmed) {
          ctx.subagents.interrupt(started.childId, { kind: 'ancestor', agent: caller })
          throw new Error('The creation hook did not confirm model selection; interruption was requested for the child.')
        }
        return [{ agent_id: started.childId, mode: 'continuable', context, llm: selection, prompt_bytes: prompt.bytes }]
      })
      active.add(operation)
      try {
        return await operation
      } finally {
        active.delete(operation)
        selections.delete(childId)
      }
    },
  })

  registerTool(ctx, {
    name: 'better_send_message',
    description: 'Send a message to another member of your subagent tree by stable agent_id. Acceptance does not mean the target has processed it.',
    parameters: {
      agent_id: { type: 'string', required: true, description: 'Session id of another root or member in your subagent tree; this field does not accept a name.' },
      message: promptParameter(config, 'Message to deliver.'),
    },
    async execute(args, exec) {
      const caller = callerOf(ctx, exec)
      nonempty(args.agent_id, 'agent_id')
      const signal = AbortSignal.any([exec.signal, shutdown.signal])
      const operation = Promise.resolve().then(async () => {
        const message = await formatPrompt(ctx, caller, args.message, config, signal, 'message')
        signal.throwIfAborted()
        const messageId = await ctx.subagents.sendMessage(caller, args.agent_id,
          [{ type: 'text', text: message.text }], { signal })
        return [{ agent_id: args.agent_id, message_id: messageId, accepted: true, message_bytes: message.bytes }]
      })
      active.add(operation)
      try {
        return await operation
      } finally {
        active.delete(operation)
      }
    },
  })

  registerTool(ctx, {
    name: 'better_interrupt_agent',
    description: 'Request interruption of your child or deeper descendant by agent_id. Native child conversations and queued input survive; this does not wait for cleanup or stop descendants.',
    parameters: {
      agent_id: { type: 'string', required: true, description: 'Session id of a child or descendant you own.' },
    },
    async execute(args, exec) {
      const caller = callerOf(ctx, exec)
      nonempty(args.agent_id, 'agent_id')
      await ownedChild(ctx, caller, args.agent_id, exec.signal)
      ctx.subagents.interrupt(args.agent_id, { kind: 'ancestor', agent: caller })
      return [{ agent_id: args.agent_id, accepted: true, stopped: 'not_confirmed' }]
    },
  })

  registerTool(ctx, {
    name: 'better_list_agents',
    description: 'List child agents by name, stable agent_id, and live runtime status without reading member histories. Cold local members are idle; external or unavailable entries are unknown. Use better_subagent_status for detailed completion reasons.',
    parameters: {
      scope: { type: 'string', enum: ['children', 'descendants'], description: 'children (default) or the full descendant tree.' },
      offset: { type: 'integer', description: 'Zero-based list offset; defaults to 0.' },
      limit: { type: 'integer', description: `Maximum entries; at most ${config.maxListEntries}.` },
    },
    async execute(args, exec) {
      const caller = callerOf(ctx, exec)
      return listTeammates(ctx, caller, args, config, exec.signal)
    },
  })

  ctx.effect(() => async () => {
    shutdown.abort(new Error('dsh-better-subagent native controls unloaded.'))
    await Promise.allSettled([...active])
    selections.clear()
  })
}
