import { randomUUID } from 'node:crypto'
import { registerTool, routeParameters, callerOf, nonempty, ownedChild } from './common.js'
import { nativeBackend } from './control.js'
import { formatPrompt, promptParameter } from './prompt.js'

/** Register a Team-mode named-subagent wrapper with per-child model selection. */
export function registerTeam(ctx, config, models) {
  const selections = new Map()
  const shutdown = new AbortController()
  const active = new Set()

  ctx.on('agent/created', ({ agent, source, signal }) => {
    const request = selections.get(agent.id)
    if (request === undefined || source !== 'startup') return
    request.signal.throwIfAborted()
    signal?.throwIfAborted()
    if (agent.session.header.parentSession !== request.parent.id
      || ctx.agents.get(request.parent.id) !== request.parent) {
      throw new Error('The reserved child no longer belongs to the live Team Lead.')
    }
    agent.model.select(request.selection)
    request.confirmed = true
  }, { global: true })

  registerTool(ctx, {
    name: 'better_spawn_teammate',
    description: 'Create a named subagent in the enabled Team tree with an optional LLM model and reasoning effort. Team Lead only; completion is not automatically delivered to the Lead, who can inspect the member status or transcript when needed.',
    parameters: {
      name: { type: 'string', required: true, description: 'Unique lower-case name for this child in the Team tree.' },
      description: { type: 'string', required: true, description: 'Short responsibility description.' },
      prompt: promptParameter(config, 'Self-contained initial task.'),
      context: { type: 'string', enum: ['fresh', 'fork'], description: 'fresh (default) or completed-prefix fork.' },
      ...routeParameters,
    },
    async execute(args, exec) {
      let stage = 'caller validation'
      let childId
      try {
        const caller = callerOf(ctx, exec)
        stage = 'Team root validation'
        if (ctx.subagents.rootOf(caller) !== caller) throw new Error('Only the Team Lead can create teammates.')
        stage = 'Team mode validation'
        if (!ctx.agentTeams.isEnabled(caller)) throw new Error('Enable Agent Teams for this root Session before creating teammates.')
        stage = 'request validation'
        const teammateName = nonempty(args.name, 'name').trim()
        if (!/^[a-z][a-z0-9-]{0,31}$/u.test(teammateName) || teammateName === 'lead') {
          throw new Error('name must be 1–32 lower-case letters, digits, or hyphens, starting with a letter; lead is reserved.')
        }
        nonempty(args.description, 'description')
        const context = args.context ?? 'fresh'
        stage = 'backend validation'
        const { backend, provider, maxDepth } = nativeBackend(ctx, config, context, caller)
        const signal = AbortSignal.any([exec.signal, shutdown.signal])
        childId = randomUUID()
        const operation = Promise.resolve().then(async () => {
          stage = 'model selection'
          const selection = await models.resolve(caller, args, signal)
          stage = 'prompt formatting'
          const prompt = await formatPrompt(ctx, caller, args.prompt, config, signal, 'prompt')
          signal.throwIfAborted()
          if (ctx.subagents.getProvider(backend) !== provider) throw new Error('The Team backend changed during model resolution; retry.')
          const request = { parent: caller, selection, signal, confirmed: false }
          selections.set(childId, request)
          stage = 'DSH child activation'
          const started = await ctx.subagents.startActivation({
            childId,
            provider: backend,
            name: teammateName,
            label: args.description,
            parent: caller,
            prompt: [{ type: 'text', text: prompt.text }],
            agentOptions: selection,
            ...(maxDepth === undefined ? {} : { maxDepth }),
            signal,
            delivery: 'caller',
          })
          void started.result.catch(error => {
            const detail = error instanceof Error ? error.message : String(error)
            ctx.logger.warn(`Team member "${started.name}" result capture failed: ${detail}`)
          })
          stage = 'child initialization confirmation'
          if (!request.confirmed) {
            ctx.subagents.interrupt(started.childId, { kind: 'ancestor', agent: caller })
            throw new Error('The creation hook did not confirm model selection; interruption was requested for the child.')
          }
          return [{
            agent_id: started.childId,
            target: started.name,
            mode: 'continuable',
            context,
            llm: selection,
            result_delivery: 'manual',
            prompt_bytes: prompt.bytes,
          }]
        })
        active.add(operation)
        try {
          return await operation
        } finally {
          active.delete(operation)
          selections.delete(childId)
        }
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        const stack = error instanceof Error ? error.stack : undefined
        ctx.logger.warn(`better_spawn_teammate failed during ${stage}: ${stack ?? detail}`)
        throw new Error(`better_spawn_teammate failed during ${stage}:\n${stack ?? detail}`, { cause: error })
      }
    },
  })

  registerTool(ctx, {
    name: 'better_set_agent_model',
    description: 'Change the model selection for an existing, resident Team member. The new route applies to subsequent model requests; cold Sessions are not resumed.',
    parameters: {
      agent_id: { type: 'string', required: true, description: 'Session id from better_list_agents for a continuable member in this Team tree.' },
      provider: { ...routeParameters.provider, required: true },
      model: { ...routeParameters.model, required: true },
      reasoning_effort: routeParameters.reasoning_effort,
    },
    async execute(args, exec) {
      const caller = callerOf(ctx, exec)
      if (ctx.subagents.rootOf(caller) !== caller) throw new Error('Only the Team Lead can change member models.')
      if (!ctx.agentTeams.isEnabled(caller)) throw new Error('Enable Agent Teams for this root Session before changing member models.')
      nonempty(args.agent_id, 'agent_id')
      const signal = AbortSignal.any([exec.signal, shutdown.signal])
      const operation = Promise.resolve().then(async () => {
        const member = await ownedChild(ctx, caller, args.agent_id, signal)
        if (member.mode !== 'continuable') throw new Error('Only continuable Team members have a selectable Agent model.')
        const target = ctx.agents.get(member.id)
        if (target === undefined) throw new Error('The Team member is cold or inactive. Resume it before changing its model.')
        if (ctx.subagents.rootOf(target) !== caller) throw new Error('The target is not a member of this Team tree.')

        const selection = await models.resolve(caller, args, signal)
        signal.throwIfAborted()
        if (ctx.agents.get(target.id) !== target || ctx.subagents.rootOf(caller) !== caller) {
          throw new Error('The Team member or Lead is no longer live; retry after they are active.')
        }
        if (!ctx.agentTeams.isEnabled(caller)) throw new Error('Agent Teams was disabled before the model change could be applied.')

        const name = ctx.subagents.namesOf(target).self
        target.model.select(selection)
        let persisted
        try {
          persisted = await ctx.sessions.flush(target.session)
        } catch (error) {
          const detail = error instanceof Error ? ` ${error.message}` : ` ${String(error)}`
          throw new Error(`The model selection is active for subsequent requests, but persistence was not confirmed. Retry the same selection to flush it.${detail}`, { cause: error })
        }
        return [{
          agent_id: target.id,
          name,
          llm: selection,
          effective_from: 'next_request',
          persisted,
        }]
      })
      active.add(operation)
      try {
        return await operation
      } finally {
        active.delete(operation)
      }
    },
  })

  ctx.effect(() => async () => {
    shutdown.abort(new Error('dsh-better-subagent Team wrapper unloaded.'))
    await Promise.allSettled([...active])
  })
}
