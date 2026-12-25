import { createHash, randomUUID } from 'node:crypto'

export const FORMAT_VERSION = 2
export const LEGACY_FORMAT_VERSION = 1

export function nowIso() {
  return new Date().toISOString()
}

export function newId() {
  return randomUUID()
}

/** Stable JSON for hashes, equality, and authenticated encryption input. */
export function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  const keys = Object.keys(value).filter(key => value[key] !== undefined).sort()
  return `{${keys.map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`
}

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

export function clone(value) {
  return value === undefined ? undefined : structuredClone(value)
}

export function error(message, code, status = 400, details) {
  return Object.assign(new Error(message), { code, status, ...(details === undefined ? {} : { details }) })
}

export function assert(condition, message, code = 'invalid-input', status = 400) {
  if (!condition) throw error(message, code, status)
}

export function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export const PACK_ID = /^[a-f0-9]{64}$/

export function assertPackId(id) {
  assert(typeof id === 'string' && PACK_ID.test(id), 'Invalid pack id', 'invalid-input', 400)
  return id
}

/** Last committed event index, restricted to a complete turn boundary. */
export function completePrefixLength(events) {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i]?.type === 'turn/end') return i + 1
  }
  return 0
}

export function normalizeRemoteUrl(value) {
  assert(typeof value === 'string' && value.trim() !== '', 'Repository address is required')
  const raw = value.trim()
  if (/^[a-zA-Z]:[\\/]/.test(raw) || raw.startsWith('/') || raw.startsWith('\\\\')) return raw
  let url
  try { url = new URL(raw) } catch { throw error('Repository address must be an HTTPS URL', 'invalid-remote') }
  assert(url.protocol === 'https:', 'Repository address must use HTTPS', 'invalid-remote')
  assert(!url.password && !url.username, 'Do not put credentials in the repository address', 'secret-in-url')
  return url.toString()
}

export function safeErrorText(value) {
  return String(value ?? '').replace(/\u0000/g, '').slice(0, 4000)
}

export function extractTitle(events) {
  let title = ''
  for (const event of events) {
    if (event?.type === 'session/title') {
      const candidate = event.data?.title
      if (typeof candidate === 'string' && candidate.trim()) title = candidate.trim()
    }
  }
  if (title) return title.slice(0, 200)
  for (const event of events) {
    if (event?.type !== 'user/message') continue
    const blocks = event.data?.content
    if (!Array.isArray(blocks)) continue
    const text = blocks.filter(block => block?.type === 'text').map(block => block.text).join(' ').replace(/\s+/g, ' ').trim()
    if (text) return text.slice(0, 80)
  }
  return ''
}

/** Durable attachment references carried by canonical Session events. */
export function collectAttachmentRefs(events) {
  const found = new Map()
  const stack = [...(events ?? [])]
  const seen = new Set()
  while (stack.length) {
    const value = stack.pop()
    if (!value || typeof value !== 'object' || seen.has(value)) continue
    seen.add(value)
    if (typeof value.attachmentId === 'string' &&
        (typeof value.mediaType === 'string' || (typeof value.name === 'string' && typeof value.bytes === 'number'))) {
      if (!found.has(value.attachmentId)) found.set(value.attachmentId, clone(value))
    }
    if (Array.isArray(value)) stack.push(...value)
    else for (const child of Object.values(value)) if (child && typeof child === 'object') stack.push(child)
  }
  return [...found.values()]
}

export function attachmentDigest(ref) {
  const id = String(ref?.attachmentId ?? '')
  const digest = id.startsWith('sha256:') ? id.slice(7) : id
  if (!/^[a-f0-9]{64}$/i.test(digest)) throw error('An attachment reference has an unsupported identifier', 'invalid-attachment', 422)
  return digest.toLowerCase()
}
