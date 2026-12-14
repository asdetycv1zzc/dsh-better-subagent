import { timingSafeEqual, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { listTeammates } from './control.js'

const HOST = '127.0.0.1'
const PORT = 3007
const MAX_BODY_BYTES = 256 * 1024
const MAX_ACTIVE_REQUESTS = 16
const TOKEN_MIN_BYTES = 32
const TOKEN_MAX_BYTES = 4096

class ApiError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

function sendJson(res, status, value) {
  if (res.writableEnded || res.destroyed) return
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

function tokenConfigured(token) {
  const bytes = typeof token === 'string' ? Buffer.byteLength(token, 'utf8') : 0
  return bytes >= TOKEN_MIN_BYTES && bytes <= TOKEN_MAX_BYTES
}

function authorized(req, token) {
  if (!tokenConfigured(token)) throw new ApiError(503, 'API token is not configured (must be 32 to 4096 UTF-8 bytes).')
  const header = req.headers.authorization
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) {
    throw new ApiError(401, 'Provide Authorization: Bearer <token>.')
  }
  const supplied = Buffer.from(header.slice('Bearer '.length), 'utf8')
  const expected = Buffer.from(token, 'utf8')
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    throw new ApiError(401, 'Invalid bearer token.')
  }
}

function checkLocalRequest(req) {
  const host = req.headers.host?.toLowerCase()
  if (host !== `${HOST}:${PORT}` && host !== `localhost:${PORT}`) {
    throw new ApiError(421, 'Use the loopback Host header.')
  }
  // This API is for scripts, not browser pages; no CORS or ambient-cookie access.
  if (req.headers.origin !== undefined) throw new ApiError(403, 'Browser-origin requests are not accepted.')
}

function requiredString(value, key, max = 65536) {
  if (typeof value !== 'string' || value.length === 0 || Buffer.byteLength(value, 'utf8') > max) {
    throw new ApiError(400, `${key} must be a non-empty string of at most ${max} UTF-8 bytes.`)
  }
  return value
}

function integerParam(value, key, min = 0, max = Number.MAX_SAFE_INTEGER) {
  if (value === null) return undefined
  if (!/^-?\d+$/u.test(value)) throw new ApiError(400, `${key} must be an integer.`)
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new ApiError(400, `${key} must be an integer from ${min} to ${max}.`)
  }
  return parsed
}

async function readJson(req) {
  const declaredLength = req.headers['content-length']
  if (declaredLength !== undefined && (!/^\d+$/u.test(declaredLength) || Number(declaredLength) > MAX_BODY_BYTES)) {
    throw new ApiError(413, `Request body exceeds ${MAX_BODY_BYTES} bytes.`)
  }
  const contentType = req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase()
  if (contentType !== 'application/json') throw new ApiError(415, 'Content-Type must be application/json.')
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new ApiError(413, `Request body exceeds ${MAX_BODY_BYTES} bytes.`)
    chunks.push(chunk)
  }
  if (size === 0) throw new ApiError(400, 'A JSON request body is required.')
  let parsed
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch (error) {
    if (error instanceof SyntaxError) throw new ApiError(400, 'Request body is not valid JSON.')
    throw error
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ApiError(400, 'Request body must be a JSON object.')
  }
  return parsed
}

function onlyKeys(value, allowed) {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new ApiError(400, `Unknown field: ${key}.`)
  }
}

function querySession(url) {
  return requiredString(url.searchParams.get('session_id'), 'session_id', 128)
}

function bodySession(body) {
  return requiredString(body.session_id, 'session_id', 128)
}

function liveRoot(ctx, sessionId) {
  const agent = ctx.agents.get(sessionId)
  if (agent === undefined) throw new ApiError(409, 'Lead Session is not live; resume it in DSH before calling this API.')
  try {
    if (ctx.subagents.rootOf(agent) !== agent) {
      throw new ApiError(403, 'session_id must identify the root Lead of the Team tree.')
    }
  } catch (error) {
    if (error instanceof ApiError) throw error
    throw new ApiError(403, 'Session is not an authorized subagent-tree root.')
  }
  return agent
}

async function invokeTool(ctx, agent, name, args, signal) {
  const callId = randomUUID()
  let batch
  try {
    batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }],
      signal,
      agent,
    })
  } catch (error) {
    throw new ApiError(422, error instanceof Error ? error.message : String(error))
  }
  const outcome = batch.results.find(item => item.callId === callId)?.result
  if (outcome === undefined) throw new ApiError(502, 'DSH returned no result for the tool call.')
  if (outcome.isError) throw new ApiError(422, outcome.error?.message ?? 'DSH rejected the tool call.')
  return outcome.value
}

function teammateId(segments) {
  try {
    return requiredString(decodeURIComponent(segments[2] ?? ''), 'agent_id', 128)
  } catch (error) {
    if (error instanceof URIError) throw new ApiError(400, 'agent_id is not valid URL encoding.')
    throw error
  }
}

async function route(ctx, config, req, res, signal) {
  checkLocalRequest(req)
  const url = new URL(req.url ?? '/', `http://${HOST}:${PORT}`)
  const path = url.pathname

  if (req.method === 'GET' && path === '/health') {
    return { ok: true, service: 'dsh-better-subagent', port: PORT, token_configured: tokenConfigured(config.apiToken) }
  }

  authorized(req, config.apiToken)

  if (path === '/v1/teammates' && req.method === 'GET') {
    const sessionId = querySession(url)
    const args = {}
    const scope = url.searchParams.get('scope')
    if (scope !== null) {
      if (scope !== 'children' && scope !== 'descendants') throw new ApiError(400, 'scope must be children or descendants.')
      args.scope = scope
    }
    const offset = integerParam(url.searchParams.get('offset'), 'offset')
    const limit = integerParam(url.searchParams.get('limit'), 'limit', 1, 200)
    if (offset !== undefined) args.offset = offset
    if (limit !== undefined) args.limit = limit
    const lead = liveRoot(ctx, sessionId)
    try {
      return await listTeammates(ctx, lead, args, config, signal)
    } catch (error) {
      throw new ApiError(422, error instanceof Error ? error.message : String(error))
    }
  }

  if (path === '/v1/teammates' && req.method === 'POST') {
    const body = await readJson(req)
    onlyKeys(body, new Set(['session_id', 'name', 'description', 'prompt', 'context', 'provider', 'model', 'reasoning_effort']))
    const sessionId = bodySession(body)
    const args = Object.fromEntries(Object.entries(body).filter(([key, value]) => key !== 'session_id' && value !== null))
    requiredString(args.name, 'name', 32)
    requiredString(args.description, 'description', 4096)
    requiredString(args.prompt, 'prompt', 65536)
    if (args.context !== undefined && args.context !== 'fresh' && args.context !== 'fork') {
      throw new ApiError(400, 'context must be fresh or fork.')
    }
    if (args.provider !== undefined) requiredString(args.provider, 'provider', 128)
    if (args.model !== undefined) requiredString(args.model, 'model', 128)
    if (args.reasoning_effort !== undefined) requiredString(args.reasoning_effort, 'reasoning_effort', 64)
    if ((args.provider === undefined) !== (args.model === undefined)) {
      throw new ApiError(400, 'provider and model must be supplied together.')
    }
    return invokeTool(ctx, liveRoot(ctx, sessionId), 'better_spawn_teammate', args, signal)
  }

  const segments = path.split('/').filter(Boolean)
  if (segments[0] === 'v1' && segments[1] === 'teammates' && segments.length >= 3) {
    const agentId = teammateId(segments)
    let operation
    if (segments.length === 3) operation = req.method === 'GET' ? 'status' : undefined
    else if (segments.length === 4 && segments[3] === 'messages') {
      if (req.method === 'GET' || req.method === 'POST') operation = req.method === 'GET' ? 'transcript' : 'message'
    } else if (segments.length === 4 && segments[3] === 'interrupt' && req.method === 'POST') operation = 'interrupt'
    else if (segments.length === 4 && segments[3] === 'model' && req.method === 'PATCH') operation = 'model'
    if (operation === undefined) throw new ApiError(405, 'Method or route is not supported.')

    const body = req.method === 'GET' ? undefined : await readJson(req)
    const sessionId = body === undefined ? querySession(url) : bodySession(body)
    const lead = liveRoot(ctx, sessionId)

    if (operation === 'status') {
      return invokeTool(ctx, lead, 'better_subagent_status', { agent_id: agentId }, signal)
    }
    if (operation === 'transcript') {
      const args = { agent_id: agentId }
      const start = integerParam(url.searchParams.get('start'), 'start')
      const end = integerParam(url.searchParams.get('end'), 'end')
      const contentOffset = integerParam(url.searchParams.get('content_offset'), 'content_offset')
      const contentChars = integerParam(url.searchParams.get('content_chars'), 'content_chars', 2, config.fullChunkChars)
      const throughSeq = integerParam(url.searchParams.get('through_seq'), 'through_seq', -1)
      const view = url.searchParams.get('view')
      if ((start === undefined) !== (end === undefined)) throw new ApiError(400, 'start and end must be supplied together.')
      if (start !== undefined) { args.start = start; args.end = end }
      if (contentOffset !== undefined) args.content_offset = contentOffset
      if (contentChars !== undefined) args.content_chars = contentChars
      if (throughSeq !== undefined) args.through_seq = throughSeq
      if (view !== null) {
        if (view !== 'summary' && view !== 'full') throw new ApiError(400, 'view must be summary or full.')
        args.view = view
      }
      return invokeTool(ctx, lead, 'better_subagent_messages', args, signal)
    }
    if (operation === 'message') {
      onlyKeys(body, new Set(['session_id', 'message']))
      requiredString(body.message, 'message', 65536)
      return invokeTool(ctx, lead, 'better_send_message', { agent_id: agentId, message: body.message }, signal)
    }
    if (operation === 'interrupt') {
      onlyKeys(body, new Set(['session_id']))
      return invokeTool(ctx, lead, 'better_interrupt_agent', { agent_id: agentId }, signal)
    }
    if (operation === 'model') {
      onlyKeys(body, new Set(['session_id', 'provider', 'model', 'reasoning_effort']))
      requiredString(body.provider, 'provider', 128)
      requiredString(body.model, 'model', 128)
      const args = { agent_id: agentId, provider: body.provider, model: body.model }
      if (body.reasoning_effort !== undefined) args.reasoning_effort = requiredString(body.reasoning_effort, 'reasoning_effort', 64)
      return invokeTool(ctx, lead, 'better_set_agent_model', args, signal)
    }
  }

  throw new ApiError(404, 'Route not found.')
}

function closeServer(server) {
  return new Promise(resolve => {
    server.close(() => resolve())
    server.closeAllConnections()
  })
}

/** Start a loopback-only, bearer-authenticated REST facade over the plugin tools. */
export function registerAutomationApi(ctx, config) {
  const shutdown = new AbortController()
  const active = new Set()
  let disposing = false
  let listenFailed = false
  const server = createServer((req, res) => {
    if (active.size >= MAX_ACTIVE_REQUESTS) {
      sendJson(res, 429, { error: 'Too many concurrent API requests.' })
      return
    }
    const requestAbort = new AbortController()
    const signal = AbortSignal.any([shutdown.signal, requestAbort.signal])
    const onAborted = () => requestAbort.abort(new Error('HTTP client disconnected.'))
    const onResponseClose = () => {
      if (!res.writableEnded) requestAbort.abort(new Error('HTTP client disconnected.'))
    }
    req.once('aborted', onAborted)
    res.once('close', onResponseClose)

    const work = route(ctx, config, req, res, signal).then(
      value => sendJson(res, 200, value),
      error => {
        if (signal.aborted || res.destroyed) return
        if (error instanceof ApiError) {
          sendJson(res, error.status, { error: error.message })
        } else {
          ctx.logger.warn(`Automation API request failed: ${error instanceof Error ? error.message : String(error)}`)
          sendJson(res, 500, { error: 'Internal server error.' })
        }
      },
    ).finally(() => {
      req.removeListener('aborted', onAborted)
      res.removeListener('close', onResponseClose)
      active.delete(work)
    })
    active.add(work)
  })
  server.requestTimeout = 10_000
  server.headersTimeout = 10_000
  server.keepAliveTimeout = 5_000
  server.on('error', error => {
    if (!server.listening) listenFailed = true
    ctx.logger.warn(`Automation API listener error: ${error.message}`)
  })
  server.on('listening', () => {
    if (!disposing) ctx.logger.info(`Automation API listening on http://${HOST}:${PORT}.`)
  })
  server.listen(PORT, HOST)

  return async () => {
    disposing = true
    shutdown.abort(new Error('dsh-better-subagent automation API is shutting down.'))
    if (server.listening) await closeServer(server)
    else if (!listenFailed) {
      await new Promise(resolve => {
        server.once('listening', () => { void closeServer(server).then(resolve) })
        server.once('error', resolve)
      })
    }
    await Promise.allSettled([...active])
  }
}
