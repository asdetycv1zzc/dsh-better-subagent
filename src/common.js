import { defineTool } from '@deepseek-ai/dsh-tools'

export const routeParameters = {
  provider: { type: 'string', description: 'LLM provider from better_subagent_models; supply with model.' },
  model: { type: 'string', description: 'Exact LLM model id; supply with provider.' },
  reasoning_effort: { type: 'string', description: 'Effort id supported by that model. Omission inherits only on an unchanged route.' },
}

/** Tools use DSH validation and remain registered for the owning plugin's lifetime. */
export function registerTool(ctx, definition) {
  const optional = new Set()
  const parameters = Object.fromEntries(Object.entries(definition.parameters).map(([key, schema]) => {
    if (schema.required === true) return [key, schema]
    optional.add(key)
    const { description, ...valueSchema } = schema
    return [key, { description, oneOf: [valueSchema, { type: 'null' }] }]
  }))
  return ctx.effect(() => ctx.tools.register(defineTool({
    ...definition,
    parameters,
    execute(args, exec) {
      const normalized = { ...args }
      for (const key of optional) {
        if (normalized[key] === null) delete normalized[key]
      }
      return definition.execute(normalized, exec)
    },
    output: {
      schema: { type: 'array', items: { type: 'object', additionalProperties: true } },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
  })))
}

export function callerOf(ctx, exec) {
  const caller = exec.agent
  if (caller === undefined || ctx.agents.get(caller.id) !== caller) {
    throw new Error('This operation requires the exact live calling Agent.')
  }
  exec.signal.throwIfAborted()
  return caller
}

export function nonempty(value, field) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${field} must be a non-empty string.`)
  }
  return value
}

export function integer(value, field, min, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${field} must be an integer from ${min} through ${max}.`)
  }
  return value
}

export function byteLength(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

/** Chunk ends preserve complete UTF-16 surrogate pairs. */
export function textSlice(text, start, count) {
  let end = Math.min(text.length, start + count)
  if (end < text.length && end > start) {
    const last = text.charCodeAt(end - 1)
    if (last >= 0xd800 && last <= 0xdbff) end -= 1
  }
  return text.slice(start, end)
}

export function pageBounds(args, total, limit) {
  const start = integer(args.offset ?? 0, 'offset', 0, total)
  const count = integer(args.limit ?? limit, 'limit', 1, limit)
  return { start, end: Math.min(total, start + count) }
}

/** The byte limit includes the complete serialized response and its metadata. */
export function boundedPage(header, rows, maxBytes) {
  const result = [{ ...header, returned: 0, next_offset: null }]
  for (const row of rows) {
    const next = result.length
    const count = next
    const cursor = header.start + count
    const candidateHeader = {
      ...result[0],
      returned: count,
      next_offset: cursor < header.total ? cursor : null,
    }
    if (byteLength([candidateHeader, ...result.slice(1), row]) > maxBytes) break
    result[0] = candidateHeader
    result.push(row)
  }
  if (result.length === 1 && rows.length > 0) {
    throw new Error('A list entry exceeds maxResponseBytes; shorten its metadata or increase the configured bound.')
  }
  if (result.length === 1) {
    result[0].next_offset = header.start < header.total ? header.start : null
  }
  if (byteLength(result) > maxBytes) throw new Error('Response metadata exceeds maxResponseBytes.')
  return result
}

/** Read the direct catalog without traversing child Sessions. */
export async function listDirectChildren(ctx, parentSessionId, signal) {
  const observation = await ctx.sessionQuery.observeSession(parentSessionId, { signal })
  try {
    const entries = observation.projections?.values.subagentCatalog
    if (entries === undefined) throw new Error('The subagent catalog projection is unavailable.')
    return entries.map(entry => {
      const parent = { parentId: parentSessionId, depth: 1 }
      if (entry.mode === 'unknown') {
        return { id: entry.id, kind: 'diagnostic', reason: 'unsupported', ...parent }
      }
      const { createdAt: _createdAt, ...identity } = entry
      return {
        ...identity,
        kind: 'child',
        ...parent,
        activity: ctx.agents.get(entry.id) === undefined ? 'inactive' : 'running',
        ...entry.name === undefined ? {} : { path: entry.name },
      }
    })
  } finally {
    observation[Symbol.dispose]()
  }
}

/** Descendant access is authorized from the caller's child catalogs. */
export async function ownedChild(ctx, caller, agentId, signal) {
  nonempty(agentId, 'agent_id')
  if (agentId === caller.id) throw new Error('agent_id must identify your child, not yourself.')
  const direct = await listDirectChildren(ctx, caller.id, signal)
  const immediate = direct.find(entry => entry.id === agentId && entry.kind === 'child')
  if (immediate !== undefined) return immediate
  const descendants = await ctx.subagents.listDescendants(caller.id, signal)
  const child = descendants.find(entry => entry.id === agentId && entry.kind === 'child')
  if (child === undefined) throw new Error('The requested Agent is not an accessible cataloged descendant of the caller.')
  return child
}
