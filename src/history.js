import { registerTool, callerOf, ownedChild, integer, byteLength, textSlice } from './common.js'

const HIDDEN_FIELDS = new Set([
  'reasoning', 'reasoningcontent', 'reasoningdetails', 'thinking', 'analysis',
  'chainofthought', 'encryptedcontent', 'encryptedreasoning', 'signature', 'replaystate',
])
const HIDDEN_TYPES = new Set(['reasoning', 'thinking', 'analysis', 'redacted_thinking'])
const OMIT = Symbol('omitted reasoning')

/** Tagged reasoning is removed before slicing, including an unclosed block's tail. */
function withoutThoughtTags(text) {
  const pattern = /<\/?(think|thinking|analysis|reasoning|chain_of_thought)\b[^>]*>/gi
  let depth = 0
  let start = 0
  let result = ''
  for (const match of text.matchAll(pattern)) {
    const closing = match[0].startsWith('</')
    if (depth === 0 && !closing) result += text.slice(start, match.index)
    if (closing) depth = Math.max(0, depth - 1)
    else depth += 1
    start = match.index + match[0].length
  }
  if (depth === 0) result += text.slice(start)
  return result
}

/** Nested reasoning fields and blocks are removed recursively. */
function safeValue(value, depth = 0) {
  if (depth > 64) return '[nested content omitted]'
  if (typeof value === 'string') {
    const cleaned = withoutThoughtTags(value)
    const trimmed = cleaned.trimStart()
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      let parsed
      try {
        parsed = JSON.parse(cleaned)
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error
        return cleaned
      }
      const safe = safeValue(parsed, depth + 1)
      return safe === OMIT ? '' : JSON.stringify(safe)
    }
    return cleaned
  }
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return value
  if (Array.isArray(value)) {
    const result = []
    for (const item of value) {
      const safe = safeValue(item, depth + 1)
      if (safe !== OMIT) result.push(safe)
    }
    return result
  }
  if (typeof value !== 'object') return null
  if (HIDDEN_TYPES.has(value.type) || HIDDEN_TYPES.has(value.channel)) return OMIT
  const result = Object.create(null)
  for (const [key, item] of Object.entries(value)) {
    if (HIDDEN_FIELDS.has(key.replace(/[_-]/g, '').toLowerCase())) continue
    const safe = safeValue(item, depth + 1)
    if (safe !== OMIT) result[key] = safe
  }
  return result
}

function safeBlocks(content) {
  if (typeof content === 'string') return [{ type: 'text', text: safeValue(content) }]
  if (!Array.isArray(content)) return []
  const result = []
  for (const block of content) {
    if (block?.type === 'text') result.push({ type: 'text', text: safeValue(block.text ?? '') })
    else if (block?.type === 'image') result.push({ type: 'image', binary_omitted: true })
    else if (block?.type === 'file') {
      result.push({ type: 'file', name: safeValue(block.name ?? ''), binary_omitted: true })
    } else if (block?.type === 'tool-addition' || block?.type === 'tool-removal') {
      result.push({ type: block.type, tool_name: safeValue(block.toolName ?? '') })
    }
  }
  return result
}

function safeArguments(args) {
  if (typeof args !== 'string') {
    const safe = safeValue(args)
    return safe === OMIT ? null : safe
  }
  let parsed
  try {
    parsed = JSON.parse(args)
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    return { invalid_json: true, raw_omitted: true }
  }
  const safe = safeValue(parsed)
  return safe === OMIT ? null : safe
}

function eventKind(event) {
  switch (event.type) {
    case 'user/message': return 'user'
    case 'system/message': return 'system'
    case 'developer/message': return 'developer'
    case 'assistant/message': return 'assistant'
    case 'assistant/attempt': return 'assistant_attempt'
    case 'tool/call':
    case 'tool/ptc-dispatch-start': return 'tool_call'
    case 'tool/result':
    case 'tool/ptc-dispatch': return 'tool_result'
    default: return undefined
  }
}

/** Response bodies retain filtered message blocks and parsed tool arguments. */
function bodyOf(event) {
  const data = event.data
  switch (event.type) {
    case 'user/message': return { content: safeBlocks(data.content) }
    case 'system/message':
    case 'developer/message':
    case 'assistant/message':
    case 'tool/result': return { content: safeBlocks(data.message.content) }
    case 'tool/call':
    case 'tool/ptc-dispatch-start': return { arguments: safeArguments(data.arguments) }
    case 'tool/ptc-dispatch': return { content: safeBlocks(data.content) }
    case 'assistant/attempt': {
      let text = ''
      const completed = []
      for (const record of data.stream) {
        if (record.type === 'text-chunks') text += record.texts.join('')
        else if (record.type === 'chunk') {
          const chunk = record.chunk
          if (chunk.type === 'text-delta') text += chunk.text
          else if (chunk.type === 'block-end' && chunk.block.type === 'text') completed.push(chunk.block)
        }
      }
      return { content: safeBlocks(text.length > 0 ? [{ type: 'text', text }] : completed), committed_message: false }
    }
    default: throw new Error('Unsupported transcript event.')
  }
}

function metadata(event, index, kind) {
  const data = event.data
  const result = { index, id: `${event.seq}:${kind}`, kind, seq: event.seq, time: event.time }
  if (data.turn !== undefined) result.turn = data.turn
  if (data.step !== undefined) result.step = data.step
  if (kind === 'tool_call' || kind === 'tool_result') {
    const nested = event.type.startsWith('tool/ptc-')
    result.call_id = nested ? data.subCallId : data.callId ?? data.message.toolCallId
    if (data.name !== undefined) result.tool = data.name
    if (nested) {
      result.root_call_id = data.rootCallId
      result.parent_call_id = data.parentCallId
    }
    if (kind === 'tool_result') result.is_error = nested ? data.isError : data.message.isError === true
  }
  if (data.interrupted === true) result.interrupted = true
  return result
}

function locateRecords(observation, throughSeq, signal) {
  const records = []
  const byKind = { system: 0, developer: 0, user: 0, assistant: 0, assistant_attempt: 0, tool_call: 0, tool_result: 0 }
  const events = observation.events
  for (let index = observation.inheritedEventCount; index < events.length; index += 1) {
    if (index % 256 === 0) signal.throwIfAborted()
    const event = events[index]
    if (event.seq > throughSeq) break
    const kind = eventKind(event)
    if (kind === undefined) continue
    byKind[kind] += 1
    records.push({ event, kind })
  }
  return { records, byKind }
}

function contentRow(base, text, offset, length, view) {
  const content = textSlice(text, offset, length)
  const next = offset + content.length
  return {
    ...base,
    view,
    content,
    content_offset: offset,
    content_total_chars: text.length,
    truncated: next < text.length,
    next_content_offset: view === 'full' && next < text.length ? next : null,
  }
}

function selectedPage(header, records, start, end, args, config, signal) {
  const result = [{ ...header, start, end, view: args.view ?? 'summary', returned: 0, omitted_before: start, omitted_after: header.total - start, next_start: start < end ? start : null }]
  const view = args.view ?? 'summary'
  const offset = args.content_offset ?? 0
  const limit = view === 'summary' ? config.summaryChars : args.content_chars ?? config.fullChunkChars
  for (let index = start; index < end; index += 1) {
    signal.throwIfAborted()
    const { event, kind } = records[index]
    const base = metadata(event, index, kind)
    const text = JSON.stringify(bodyOf(event))
    if (offset > text.length) throw new Error(`content_offset exceeds this record's ${text.length} UTF-16 code units.`)
    if (offset > 0) {
      const unit = text.charCodeAt(offset)
      const previous = text.charCodeAt(offset - 1)
      if (unit >= 0xdc00 && unit <= 0xdfff && previous >= 0xd800 && previous <= 0xdbff) {
        throw new Error('content_offset splits a surrogate pair; use the returned next_content_offset.')
      }
    }
    const nextHeader = {
      ...result[0],
      returned: result.length,
      omitted_after: header.total - index - 1,
      next_start: index + 1 < end ? index + 1 : null,
    }
    let low = 0
    let high = Math.min(limit, text.length - offset)
    let selected
    while (low <= high) {
      const length = Math.floor((low + high) / 2)
      const row = contentRow(base, text, offset, length, view)
      if (byteLength([nextHeader, ...result.slice(1), row]) <= config.maxResponseBytes) {
        selected = row
        low = length + 1
      } else high = length - 1
    }
    if (selected === undefined || (selected.content.length === 0 && offset < text.length)) break
    result[0] = nextHeader
    result.push(selected)
  }
  if (result.length === 1 && start < end) throw new Error('Record metadata exceeds the configured response bound.')
  if (byteLength(result) > config.maxResponseBytes) throw new Error('Response metadata exceeds the configured response bound.')
  return result
}

export function registerHistory(ctx, config) {
  registerTool(ctx, {
    name: 'better_subagent_messages',
    description: 'Read an owned child transcript without waking it. No range returns a JSON array of counts only. An explicit range returns only those messages and tool events, with no reasoning blocks or provider metadata.',
    parameters: {
      agent_id: { type: 'string', required: true, description: 'Session id of your cataloged child or descendant.' },
      start: { type: 'integer', description: 'Zero-based first record, inclusive; supply with end.' },
      end: { type: 'integer', description: `Exclusive record end; request at most ${config.maxMessagesPerQuery} records. Clipped to the current total.` },
      view: { type: 'string', enum: ['summary', 'full'], description: 'summary (default) is a deterministic excerpt; full reads filtered content in bounded chunks.' },
      through_seq: { type: 'integer', description: 'Pin pagination to a previously returned snapshot_seq; omit to observe the latest committed log.' },
      content_offset: { type: 'integer', description: 'UTF-16 character offset within one full record; use next_content_offset and a single-record range.' },
      content_chars: { type: 'integer', description: `Full-content chunk size; from 2 through ${config.fullChunkChars}.` },
    },
    async execute(args, exec) {
      const caller = callerOf(ctx, exec)
      const hasRange = args.start !== undefined || args.end !== undefined
      if ((args.start === undefined) !== (args.end === undefined)) throw new Error('Supply both start and end, or omit both for counts only.')
      if ((args.content_offset !== undefined || args.content_chars !== undefined) && (!hasRange || args.view !== 'full')) {
        throw new Error('Content offsets and chunk sizes require view=full and an explicit record range.')
      }
      if (hasRange) {
        integer(args.start, 'start', 0)
        integer(args.end, 'end', args.start, args.start + config.maxMessagesPerQuery)
      }
      integer(args.content_offset ?? 0, 'content_offset', 0)
      integer(args.content_chars ?? config.fullChunkChars, 'content_chars', 2, config.fullChunkChars)
      if (args.content_offset !== undefined && args.end !== args.start + 1) {
        throw new Error('content_offset requires a single-record range: end=start+1.')
      }
      const child = await ownedChild(ctx, caller, args.agent_id, exec.signal)
      if (child.mode === 'external') throw new Error('This external backend has no local transcript; querying it is unsupported, not an empty conversation.')
      const observation = await ctx.sessionQuery.observeSession(args.agent_id, { signal: exec.signal, projectionMode: 'none' })
      try {
        if (observation.header.id !== args.agent_id || observation.header.parentSession !== child.parentId) {
          throw new Error('Child lineage differs from the authorized catalog entry.')
        }
        const throughSeq = args.through_seq === undefined ? observation.cursor
          : integer(args.through_seq, 'through_seq', -1, observation.cursor)
        const { records, byKind } = locateRecords(observation, throughSeq, exec.signal)
        const header = {
          kind: 'counts',
          agent_id: args.agent_id,
          total: records.length,
          by_kind: byKind,
          snapshot_seq: throughSeq,
          inherited_events_omitted: observation.inheritedEventCount,
        }
        if (!hasRange) {
          if (byteLength([header]) > config.maxResponseBytes) throw new Error('Count metadata exceeds the configured response bound.')
          return [header]
        }
        const start = integer(args.start, 'start', 0, records.length)
        const end = Math.min(args.end, records.length)
        return selectedPage(header, records, start, end, args, config, exec.signal)
      } finally {
        observation[Symbol.dispose]()
      }
    },
  })
}
