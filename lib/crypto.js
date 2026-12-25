import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto'
import { promisify } from 'node:util'
import { scrypt as scryptCallback } from 'node:crypto'
import { error, assert } from './util.js'

const scrypt = promisify(scryptCallback)
const KDF = { name: 'scrypt', N: 16384, r: 8, p: 1, keyBytes: 32 }

export function newSalt() {
  return randomBytes(16).toString('base64')
}

export async function deriveKey(passphrase, salt) {
  assert(typeof passphrase === 'string' && passphrase.length >= 8, 'The sync passphrase must have at least 8 characters', 'weak-passphrase')
  return scrypt(passphrase, Buffer.from(salt, 'base64'), KDF.keyBytes, { N: KDF.N, r: KDF.r, p: KDF.p, maxmem: 64 * 1024 * 1024 })
}

export function publicKdf(salt) {
  return { ...KDF, salt }
}

/**
 * AES-256-GCM with a purpose-specific nonce. Random nonces are used for the
 * mutable manifest; content-addressed immutable blobs derive a unique nonce
 * from the content id under the same key, so unchanged packs stay byte-stable.
 */
export function seal(key, value, purpose, nonce) {
  const iv = nonce ?? randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(purpose, 'utf8'))
  const plaintext = Buffer.from(JSON.stringify(value), 'utf8')
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
  return {
    version: 1,
    alg: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: ciphertext.toString('base64'),
  }
}

export function open(key, envelope, purpose) {
  try {
    assert(envelope?.version === 1 && envelope?.alg === 'aes-256-gcm', 'Unsupported encrypted object', 'invalid-ciphertext')
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'base64'))
    decipher.setAAD(Buffer.from(purpose, 'utf8'))
    decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'))
    const plaintext = Buffer.concat([decipher.update(Buffer.from(envelope.data, 'base64')), decipher.final()])
    return JSON.parse(plaintext.toString('utf8'))
  } catch (cause) {
    if (cause?.code === 'invalid-ciphertext') throw cause
    throw error('Could not decrypt sync data. Check the sync passphrase and the repository.', 'decrypt-failed', 422, { cause: cause instanceof Error ? cause.message : String(cause) })
  }
}

export function stableNonce(key, purpose) {
  return createHmac('sha256', key).update(`dsh-session-sync/nonce/${purpose}`).digest().subarray(0, 12)
}

export function sealImmutable(key, value, purpose) {
  return seal(key, value, purpose, stableNonce(key, purpose))
}

export function encodeEnvelope(envelope) {
  return Buffer.from(`${JSON.stringify(envelope)}\n`, 'utf8')
}

export function decodeEnvelope(buffer) {
  try { return JSON.parse(Buffer.from(buffer).toString('utf8')) }
  catch { throw error('The remote contains an unreadable encrypted object', 'invalid-ciphertext', 422) }
}
