import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionSyncEngine } from '../lib/engine.js'
import { CHUNK_SIZE, encryptAttachmentToDirectory, decryptBlobChunk } from '../lib/attachments.js'

class MemoryCredentials {
  constructor() { this.tokens = new Map(); this.passphrases = new Map() }
  async setToken(id, value) { this.tokens.set(id, value) }
  async getToken(id) { return this.tokens.get(id) }
  async hasToken(id) { return this.tokens.has(id) }
  async setPassphrase(id, value) { this.passphrases.set(id, value) }
  async getPassphrase(id) { return this.passphrases.get(id) }
  async hasPassphrase(id) { return this.passphrases.has(id) }
}

class FakeAttachmentStore {
  constructor() { this.data = new Map() }
  putBytes(bytes, kind = 'file', name = 'notes.txt') {
    const digest = createHash('sha256').update(bytes).digest('hex')
    const attachmentId = `sha256:${digest}`
    this.data.set(attachmentId, Buffer.from(bytes))
    const ref = kind === 'image'
      ? { attachmentId, mediaType: 'image/png', bytes: bytes.length, width: 3, height: 2, name }
      : { attachmentId, name, bytes: bytes.length }
    return ref
  }
  async open(ref) {
    const value = this.data.get(ref.attachmentId)
    if (!value) throw Object.assign(new Error('missing fixture attachment'), { code: 'ENOENT' })
    return value
  }
}

function messageTurn(seq, number, text, attachments = []) {
  return [
    { type: 'turn/start', seq, time: seq + 1, data: { turn: number } },
    {
      type: 'user/message', seq: seq + 1, time: seq + 2, surfaceOp: 'append',
      data: {
        id: `message-${number}`, role: 'user', source: { kind: 'user' },
        content: [{ type: 'text', text }, ...attachments],
      },
    },
    { type: 'turn/end', seq: seq + 2, time: seq + 3, data: { turn: number, reason: { kind: 'completed' } } },
  ]
}

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-session-sync-files-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const remote = join(root, 'remote.git')
  execFileSync('git', ['init', '--bare', remote])
  return { root, remote }
}

async function connect(root, name, remote, attachments) {
  const engine = await new SessionSyncEngine({ root: join(root, name), credentials: new MemoryCredentials(), attachments }).init()
  const connection = await engine.addConnection({ label: 'local', remoteUrl: remote, username: 'x-access-token', token: 'fixture-token' })
  const destination = await engine.addDestination({ connectionId: connection.id, name: 'files', passphrase: 'correct horse battery staple' })
  return { engine, destinationId: destination.id }
}

test('images and generic files travel as encrypted chunks, are verified on download, and are deduplicated', async t => {
  const { root, remote } = await setup(t)
  const store = new FakeAttachmentStore()
  const imageBytes = Buffer.from('FAKE-PNG-IMAGE-CONTENT-ONE')
  const fileBytes = Buffer.from('external notes that must remain byte-for-byte identical\n')
  const image = store.putBytes(imageBytes, 'image', 'diagram.png')
  const file = store.putBytes(fileBytes, 'file', 'outside-notes.txt')
  const { engine: a, destinationId: aDest } = await connect(root, 'a', remote, store)
  const firstEvents = messageTurn(0, 1, 'look at these', [
    { type: 'image', attachment: image }, { type: 'file', attachment: file },
  ])
  const first = await a.captureWorkspace(aDest, {
    localWorkspaceId: 'a-ws', localPath: 'C:\\a', title: 'Files',
    sessions: [{ localId: 'a-session', events: firstEvents, formatVersion: 1 }],
  })
  assert.equal(first.logicalWorkspaceId.length > 0, true)
  const uploaded = await a.upload(aDest)
  assert.equal(uploaded.uploadedPacks, 1)
  assert.equal(uploaded.newAttachmentBytes, imageBytes.length + fileBytes.length)
  const tree = execFileSync('git', ['--git-dir', remote, 'ls-tree', '-r', '--name-only', 'main'], { encoding: 'utf8' }).split('\n').filter(Boolean)
  assert.equal(tree.includes('manifest.enc'), false)
  assert.equal(tree.filter(path => path.startsWith('tx/')).length, 1)
  assert.equal(tree.filter(path => path.startsWith('blobs/')).length, 2)

  const { engine: b, destinationId: bDest } = await connect(root, 'b', remote, new FakeAttachmentStore())
  const pulled = await b.download(bDest)
  assert.equal(pulled.verifiedBlobs, 2)
  assert.equal(pulled.conflicts.length, 0)
  const dest = await b.destination(bDest)
  const session = Object.values(dest.manifest.sessions)[0]
  assert.equal(Object.keys(session.packs).length, 1)
  assert.deepEqual(Object.keys(dest.manifest.blobs).sort(), [
    createHash('sha256').update(imageBytes).digest('hex'),
    createHash('sha256').update(fileBytes).digest('hex'),
  ].sort())
  const { events, usedBlobs } = await b.eventsForHead(bDest, session.id, session.mainHead)
  assert.equal(usedBlobs.length, 2)
  const recovered = []
  for (const hash of usedBlobs) {
    const parts = []
    for await (const chunk of b.blobStream(bDest, hash)) parts.push(chunk)
    recovered.push(Buffer.concat(parts))
  }
  assert.deepEqual(recovered.map(Buffer.from).sort(), [imageBytes, fileBytes].sort())
  assert.equal(JSON.stringify(events).includes(image.attachmentId), true)
  assert.equal(JSON.stringify(events).includes('FAKE-PNG-IMAGE-CONTENT-ONE'), false)

  // A second conversation and new turn reusing the same bytes must not upload the blobs again.
  const secondEvents = messageTurn(0, 1, 'send the same image again', [{ type: 'image', attachment: image }])
  await a.captureWorkspace(aDest, {
    localWorkspaceId: 'a-ws', localPath: 'C:\\a', title: 'Files',
    sessions: [{ localId: 'a-second', events: secondEvents, formatVersion: 1 }],
  })
  const secondUpload = await a.upload(aDest)
  assert.equal(secondUpload.newAttachmentBytes, 0)
  const tree2 = execFileSync('git', ['--git-dir', remote, 'ls-tree', '-r', '--name-only', 'main'], { encoding: 'utf8' }).split('\n').filter(Boolean)
  assert.equal(tree2.filter(path => path.startsWith('blobs/')).length, 2)
  assert.equal(tree2.filter(path => path.startsWith('tx/')).length, 2)
  assert.equal(tree2.filter(path => path.startsWith('packs/')).length, 2)
})

test('a missing local attachment aborts upload without publishing a reference-only pack', async t => {
  const { root, remote } = await setup(t)
  const store = new FakeAttachmentStore()
  const image = store.putBytes(Buffer.from('temporary-image'), 'image', 'gone.png')
  store.data.clear()
  const { engine: a, destinationId: aDest } = await connect(root, 'a', remote, store)
  await a.captureWorkspace(aDest, {
    localWorkspaceId: 'a-ws', localPath: 'C:\\a', title: 'Files',
    sessions: [{ localId: 'a-session', events: messageTurn(0, 1, 'image', [{ type: 'image', attachment: image }]), formatVersion: 1 }],
  })
  await assert.rejects(() => a.upload(aDest))
  assert.throws(() => execFileSync('git', ['--git-dir', remote, 'rev-parse', '--verify', 'main'], { stdio: 'pipe' }))
  const destination = await a.destination(aDest)
  assert.equal(destination.lastRemoteRev, null)
  assert.equal(destination.base, null)
})

test('large blobs are split into independently authenticated chunks', async () => {
  const source = Buffer.alloc(CHUNK_SIZE + 123, 0x5a)
  const key = Buffer.alloc(32, 7)
  const root = await mkdtemp(join(tmpdir(), 'dsh-session-sync-chunks-'))
  try {
    const result = await encryptAttachmentToDirectory({ source, key, blobKey: 'testblob', outDir: root })
    assert.equal(result.chunkCount, 2)
    assert.equal(result.size, source.length)
    assert.equal(result.hash, createHash('sha256').update(source).digest('hex'))
    const { readFile } = await import('node:fs/promises')
    const first = decryptBlobChunk(key, 'testblob', 0, await readFile(result.files[0].path))
    const second = decryptBlobChunk(key, 'testblob', 1, await readFile(result.files[1].path))
    assert.equal(first.length, CHUNK_SIZE)
    assert.equal(second.length, 123)
    assert.deepEqual(Buffer.concat([first, second]), source)
    const changed = Buffer.from(await readFile(result.files[1].path))
    changed[changed.length - 1] ^= 1
    assert.throws(() => decryptBlobChunk(key, 'testblob', 1, changed), error => error.code === 'blob-corrupt')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
