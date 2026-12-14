import { isUtf8 } from 'node:buffer'
import { integer, nonempty } from './common.js'

export const MAX_BUFFER_BYTES = 65536 * 1024

export function promptParameter(config, description) {
  return {
    required: true,
    description: `${description} Supply literal text or a printf object.`,
    oneOf: [
      { type: 'string' },
      {
        type: 'object',
        additionalProperties: false,
        properties: {
          str: { type: 'string', required: true, description: 'Format: %s string, %d integer, %file full UTF-8 file, %% literal percent. Inserted text is not formatted again.' },
          args: {
            type: 'array', required: true,
            description: 'One value per marker in order; %% takes none. Large integers use signed decimal strings. File paths resolve from the caller directory.',
            items: { oneOf: [{ type: 'string' }, { type: 'integer' }] },
          },
          bufSize: {
            description: `Maximum expanded UTF-8 bytes, inclusive; 1..${MAX_BUFFER_BYTES}. Omitted or null uses ${config.defaultBufSize}. Overflow fails before delivery.`,
            oneOf: [{ type: 'integer' }, { type: 'null' }],
          },
        },
      },
    ],
  }
}

function decimal(value, index) {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value)
  if (typeof value === 'string') {
    const negative = value[0] === '-'
    const unsigned = negative || value[0] === '+' ? value.slice(1) : value
    if (unsigned.length > 0 && !/[^0-9]/.test(unsigned)) {
      const digits = unsigned.replace(/^0+/, '') || '0'
      return negative && digits !== '0' ? `-${digits}` : digits
    }
  }
  throw new Error(`args[${index}] for %d must be a safe integer number or a signed decimal integer string.`)
}

function* parts(str, args, signal) {
  let offset = 0
  let index = 0
  while (offset < str.length) {
    signal.throwIfAborted()
    const marker = str.indexOf('%', offset)
    if (marker < 0) {
      yield { text: str.slice(offset) }
      break
    }
    if (marker > offset) yield { text: str.slice(offset, marker) }
    if (str[marker + 1] === '%') {
      yield { text: '%' }
      offset = marker + 2
      continue
    }
    const kind = str.startsWith('%file', marker) ? 'file' : str[marker + 1]
    if (kind !== 'd' && kind !== 's' && kind !== 'file') {
      throw new Error(`Unsupported format marker at offset ${marker}; use %d, %s, %file, or %%.`)
    }
    if (index >= args.length) throw new Error(`Missing args[${index}] for %${kind}.`)
    const value = args[index]
    if (kind === 'd') yield { text: decimal(value, index) }
    else if (kind === 's' && typeof value === 'string') yield { text: value }
    else if (kind === 'file' && typeof value === 'string' && value.trim().length > 0) yield { path: value }
    else throw new Error(`args[${index}] for %${kind} must be ${kind === 'file' ? 'a non-empty file path' : 'a string'}.`)
    index += 1
    offset = marker + (kind === 'file' ? 5 : 2)
  }
  if (index !== args.length) throw new Error(`Format consumes ${index} arguments; received ${args.length}.`)
}

/** A formatted prompt preserves file bytes and fails before sending an oversized result. */
export async function formatPrompt(ctx, caller, input, config, signal, field) {
  signal.throwIfAborted()
  if (typeof input === 'string') {
    nonempty(input, field)
    return { text: input, bytes: Buffer.byteLength(input, 'utf8') }
  }
  if (input === null || typeof input !== 'object' || typeof input.str !== 'string' || !Array.isArray(input.args)) {
    throw new Error(`${field} must be literal text or { str, args, bufSize? }.`)
  }
  const capacity = integer(input.bufSize ?? config.defaultBufSize, 'bufSize', 1, MAX_BUFFER_BYTES)
  let fixedBytes = 0
  let hasFiles = false
  // Validate the complete format and reserve literal bytes before reading any files.
  for (const part of parts(input.str, input.args, signal)) {
    if (part.path !== undefined) hasFiles = true
    else {
      if (!part.text.isWellFormed()) throw new Error('Format text and %s arguments must contain well-formed Unicode.')
      fixedBytes += Buffer.byteLength(part.text, 'utf8')
      if (fixedBytes > capacity) throw new Error(`Expanded ${field} exceeds bufSize (${capacity} UTF-8 bytes).`)
    }
  }
  const buffer = Buffer.allocUnsafe(hasFiles ? capacity : fixedBytes)
  const cwd = hasFiles ? ctx.workingDirectory.get(caller.session) : undefined
  let written = 0
  let remainingFixed = fixedBytes
  for (const part of parts(input.str, input.args, signal)) {
    if (part.path === undefined) {
      const bytes = Buffer.byteLength(part.text, 'utf8')
      written += buffer.write(part.text, written, bytes, 'utf8')
      remainingFixed -= bytes
      continue
    }
    const target = await ctx.fs.resolve(part.path, { cwd, signal })
    const available = capacity - written - remainingFixed
    let bytes
    try {
      bytes = await ctx.fs.readBytes(target, signal, available)
    } catch (error) {
      signal.throwIfAborted()
      if (error?.code === 'FS_TOO_LARGE') throw new Error(`File ${part.path} exceeds the remaining ${available} bytes of bufSize (${capacity}).`)
      throw error
    }
    signal.throwIfAborted()
    if (!isUtf8(bytes)) throw new Error(`File ${part.path} must contain valid UTF-8 text.`)
    buffer.set(bytes, written)
    written += bytes.byteLength
  }
  signal.throwIfAborted()
  const text = buffer.toString('utf8', 0, written)
  nonempty(text, field)
  return { text, bytes: written }
}
