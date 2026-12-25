import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { attachmentDigest, error } from './util.js'

export const CHUNK_SIZE = 8 * 1024 * 1024
const MAGIC = Buffer.from('DSB2', 'ascii')

function nonceFor(key, blobKey, index) {
  return createHmac('sha256', key).update(`dsh-session-sync/blob/nonce/${blobKey}/${index}`).digest().subarray(0, 12)
}

function aadFor(blobKey, index) {
  return Buffer.from(`dsh-session-sync/blob/${blobKey}/${index}`, 'utf8')
}

export function encryptBlobChunk(key, blobKey, index, plaintext) {
  const iv = nonceFor(key, blobKey, index)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(aadFor(blobKey, index))
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()])
  return Buffer.concat([MAGIC, iv, body, cipher.getAuthTag()])
}

export function decryptBlobChunk(key, blobKey, index, bytes) {
  try {
    const data = Buffer.from(bytes)
    if (data.length < MAGIC.length + 12 + 16 || !data.subarray(0, MAGIC.length).equals(MAGIC)) {
      throw new Error('bad attachment envelope')
    }
    const iv = data.subarray(MAGIC.length, MAGIC.length + 12)
    const tag = data.subarray(data.length - 16)
    const body = data.subarray(MAGIC.length + 12, data.length - 16)
    const decipher = createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAAD(aadFor(blobKey, index))
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(body), decipher.final()])
  } catch (cause) {
    throw error('An attachment block failed its encrypted integrity check.', 'blob-corrupt', 422, { cause: cause.message })
  }
}

async function* sourceParts(source) {
  if (source instanceof Uint8Array) {
    yield Buffer.from(source)
    return
  }
  if (source?.stream?.()) {
    for await (const part of source.stream()) yield Buffer.from(part)
    return
  }
  if (source?.stream && typeof source.stream[Symbol.asyncIterator] === 'function') {
    for await (const part of source.stream) yield Buffer.from(part)
    return
  }
  if (source && (typeof source[Symbol.asyncIterator] === 'function' || typeof source[Symbol.iterator] === 'function')) {
    for await (const part of source) yield Buffer.isBuffer(part) ? part : Buffer.from(part)
    return
  }
  throw error('The attachment source cannot be read as a byte stream.', 'attachment-unreadable', 422)
}

/**
 * Read one attachment once. Plaintext is hashed, split into 8 MiB pieces, and
 * each piece is written as its own authenticated ciphertext file. The full file
 * is never held in memory.
 */
export async function encryptAttachmentToDirectory({ source, key, blobKey, outDir, expectedHash }) {
  await mkdir(outDir, { recursive: true })
  const digest = createHash('sha256')
  const usedKey = blobKey ?? randomBytes(16).toString('hex')
  let total = 0
  let index = 0
  const chunks = []
  let pending = []
  let pendingBytes = 0

  const flush = async (buffer) => {
    digest.update(buffer)
    const ciphertext = encryptBlobChunk(key, usedKey, index, buffer)
    const path = join(outDir, `${index}.bin`)
    await writeFile(path, ciphertext)
    chunks.push({ index, path, plaintextBytes: buffer.length, ciphertextBytes: ciphertext.length })
    total += buffer.length
    index += 1
  }

  const emit = async () => {
    while (pendingBytes >= CHUNK_SIZE) {
      const all = pending.length === 1 ? pending[0] : Buffer.concat(pending, pendingBytes)
      await flush(all.subarray(0, CHUNK_SIZE))
      const rest = all.subarray(CHUNK_SIZE)
      pending = rest.length ? [rest] : []
      pendingBytes = rest.length
    }
  }

  for await (const part of sourceParts(source)) {
    if (!part.length) continue
    pending.push(part)
    pendingBytes += part.length
    await emit()
  }
  if (pendingBytes > 0) {
    const all = pending.length === 1 ? pending[0] : Buffer.concat(pending, pendingBytes)
    await flush(all)
  }
  const hash = digest.digest('hex')
  if (expectedHash && expectedHash.toLowerCase() !== hash) {
    throw error('An attachment did not match the digest in its conversation reference.', 'attachment-digest-mismatch', 422)
  }
  if (chunks.length === 0) await flush(Buffer.alloc(0))
  return {
    hash, key: usedKey, size: total, chunkCount: chunks.length, chunkSize: CHUNK_SIZE, files: chunks,
  }
}

export function blobKeyForManifest(entry) {
  return entry?.key ?? entry?.blobKey
}

export function expectedAttachmentHash(ref) {
  return attachmentDigest(ref)
}
