import { parentAgentOptionsForDelegation } from '@deepseek-ai/dsh-subagent'
import { callerOf, integer, nonempty, pageBounds, boundedPage, registerTool } from './common.js'

function copyRoute(route) {
  nonempty(route.provider, 'provider')
  nonempty(route.model, 'model')
  return { provider: route.provider, model: route.model }
}

/** An existing Session allowlist is intersected with any configured allowlist. */
export function createModels(ctx, config) {
  const configured = config.allowedModels.map(copyRoute)
  const keys = new Set(configured.map(route => JSON.stringify([route.provider, route.model])))
  if (keys.size !== configured.length) throw new Error('allowedModels contains duplicate provider/model routes.')

  function allowed(parent) {
    const baseline = parentAgentOptionsForDelegation(parent)
    const events = parent.session.snapshotEvents()
    const recorded = events.find(event => event.type === 'subagent/model-selection-policy')
    if (recorded !== undefined) {
      const routes = recorded.data.allowedModels.map(copyRoute)
      return configured.length === 0 ? routes : routes.filter(route =>
        keys.has(JSON.stringify([route.provider, route.model])))
    }
    if (configured.length > 0) return configured.map(route => ({ ...route }))
    return [copyRoute(baseline)]
  }

  async function resolve(parent, request, signal) {
    const baseline = parentAgentOptionsForDelegation(parent)
    const explicit = request.provider !== undefined || request.model !== undefined || request.reasoning_effort !== undefined
    if ((request.provider === undefined) !== (request.model === undefined)) {
      throw new Error('provider and model must be supplied together.')
    }
    const provider = nonempty(request.provider ?? baseline.provider, 'provider')
    const model = nonempty(request.model ?? baseline.model, 'model')
    const changed = provider !== baseline.provider || model !== baseline.model
    const effort = request.reasoning_effort ?? (changed ? undefined : baseline.reasoningEffort)
    if (effort !== undefined) nonempty(effort, 'reasoning_effort')
    if (explicit && !allowed(parent).some(route => route.provider === provider && route.model === model)) {
      throw new Error(`LLM route ${provider}/${model} is not authorized for this Session. Use better_subagent_models.`)
    }
    const selection = { provider, model, ...(effort === undefined ? {} : { reasoningEffort: effort }) }
    await ctx.llm.resolveCallConfig(selection, signal)
    signal.throwIfAborted()
    return selection
  }

  registerTool(ctx, {
    name: 'better_subagent_models',
    description: 'List authorized child LLM routes; specify provider and model to inspect supported reasoning efforts. Does not change any Agent.',
    parameters: {
      provider: { type: 'string', description: 'Filter to this LLM provider.' },
      model: { type: 'string', description: 'Inspect this exact model; requires provider.' },
      offset: { type: 'integer', description: 'Zero-based route offset; defaults to 0.' },
      limit: { type: 'integer', description: `Maximum routes; at most ${config.maxListEntries}.` },
    },
    async execute(args, exec) {
      const caller = callerOf(ctx, exec)
      if (args.model !== undefined && args.provider === undefined) throw new Error('model requires provider.')
      if (args.provider !== undefined) nonempty(args.provider, 'provider')
      if (args.model !== undefined) nonempty(args.model, 'model')
      const routes = allowed(caller).filter(route =>
        (args.provider === undefined || args.provider === route.provider)
        && (args.model === undefined || args.model === route.model))
      const { start, end } = pageBounds(args, routes.length, config.maxListEntries)
      const providers = new Set(ctx.llm.listProviders().map(provider => provider.id))
      const rows = []
      for (const route of routes.slice(start, end)) {
        exec.signal.throwIfAborted()
        const row = { ...route, available: providers.has(route.provider) }
        if (args.model !== undefined && row.available) {
          const info = await ctx.llm.resolveModelInfo(route.provider, route.model, exec.signal)
          row.reasoning_efforts = (info.reasoning?.efforts ?? []).map(effort => ({
            id: effort.id,
            default: effort.id === info.reasoning?.defaultEffort,
          }))
        }
        rows.push(row)
      }
      integer(rows.length, 'route count', 0, config.maxListEntries)
      return boundedPage({ kind: 'models', total: routes.length, start }, rows, config.maxResponseBytes)
    },
  })

  return { allowed, resolve }
}

/** Effective selection is read from the child's own descriptor, selections, and requests. */
export function selectionFromEvents(events, inheritedEventCount = 0) {
  let result
  for (let index = inheritedEventCount; index < events.length; index += 1) {
    const event = events[index]
    if (event.type === 'subagent/descriptor' && event.data.agentProvider && event.data.agentModel) {
      result = {
        provider: event.data.agentProvider,
        model: event.data.agentModel,
        ...(event.data.agentReasoningEffort === undefined ? {} : { reasoningEffort: event.data.agentReasoningEffort }),
      }
    } else if (event.type === 'model/selection') {
      result = {
        provider: event.data.provider,
        model: event.data.model,
        ...(event.data.reasoningEffort === undefined ? {} : { reasoningEffort: event.data.reasoningEffort }),
      }
    } else if (event.type === 'request/header') {
      const { config: route, adapterDefaults } = event.data.header
      result = {
        provider: route.provider,
        model: route.model,
        ...(adapterDefaults?.reasoningEffort === true || route.reasoningEffort === undefined
          ? {} : { reasoningEffort: route.reasoningEffort }),
      }
    }
  }
  return result
}
