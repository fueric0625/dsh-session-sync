import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionSyncEngine, _internal } from '../lib/engine.js'
import { GitTransport } from '../lib/git.js'
import { deriveKey, encodeEnvelope, newSalt, publicKdf, seal, sealImmutable } from '../lib/crypto.js'
import { canonical, sha256 } from '../lib/util.js'

class MemoryCredentials {
  constructor() { this.tokens = new Map(); this.passphrases = new Map() }
  async setToken(id, value) { this.tokens.set(id, value) }
  async getToken(id) { return this.tokens.get(id) }
  async hasToken(id) { return this.tokens.has(id) }
  async setPassphrase(id, value) { this.passphrases.set(id, value) }
  async getPassphrase(id) { return this.passphrases.get(id) }
  async hasPassphrase(id) { return this.passphrases.has(id) }
}

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

function turn(seq, number, text) {
  return [
    { type: 'turn/start', seq, time: 1000 + seq, data: { turn: number } },
    {
      type: 'user/message', seq: seq + 1, time: 1001 + seq, surfaceOp: 'append',
      data: { id: `message-${number}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
    },
    { type: 'turn/end', seq: seq + 2, time: 1002 + seq, data: { turn: number, reason: { kind: 'completed' } } },
  ]
}

function conversation(texts) {
  const events = []
  for (let i = 0; i < texts.length; i += 1) events.push(...turn(i * 3, i + 1, texts[i]))
  return events
}

async function machine(root, name) {
  const engine = await new SessionSyncEngine({ root: join(root, name), credentials: new MemoryCredentials() }).init()
  return engine
}

async function connect(engine, remote) {
  const connection = await engine.addConnection({ label: 'Personal', remoteUrl: remote, username: 'x-access-token', token: 'not-a-real-token' })
  const destination = await engine.addDestination({ connectionId: connection.id, name: 'Between home and office', passphrase: 'correct horse battery staple' })
  return destination.id
}

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-session-sync-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const remote = join(root, 'remote.git')
  git(root, 'init', '--bare', remote)
  const a = await machine(root, 'office')
  const b = await machine(root, 'home')
  const aDest = await connect(a, remote)
  const bDest = await connect(b, remote)
  return { root, remote, a, b, aDest, bDest }
}

const workspaceInput = (events, overrides = {}) => ({
  localWorkspaceId: 'office-workspace', localPath: 'C:\\work\\project', title: 'Project', ...overrides,
  sessions: overrides.sessions ?? [{ localId: 'office-session', events, formatVersion: 1 }],
})

test('normal handoff fast-forwards one logical conversation across different machines', async t => {
  const { remote, a, b, aDest, bDest } = await setup(t)
  const captured = await a.captureWorkspace(aDest, workspaceInput(conversation(['office day one', 'office day two'])))
  const uploaded = await a.upload(aDest)
  assert.equal(uploaded.ok, true)
  assert.equal(uploaded.uploadedPacks, 1)

  const downloaded = await b.download(bDest)
  assert.equal(downloaded.downloadedPacks, 1)
  assert.equal(downloaded.conflicts.length, 0)
  const snap = await b.snapshot()
  const dest = snap.destinations.find(item => item.id === bDest)
  const logicalWorkspace = dest.workspaces[0]
  const logicalSession = dest.sessions[0]
  assert.equal(logicalWorkspace.id, captured.logicalWorkspaceId)
  assert.equal(logicalSession.title, 'office day one')
  await b.bindWorkspace(bDest, logicalWorkspace.id, { localWorkspaceId: 'home-workspace', localPath: 'D:\\home\\project' })
  await b.setActiveLocalCopy(bDest, logicalSession.id, 'home-session', logicalSession.mainHead)
  const continued = await b.captureWorkspace(bDest, {
    localWorkspaceId: 'home-workspace', localPath: 'D:\\home\\project', title: 'Project',
    sessions: [{ localId: 'home-session', events: conversation(['office day one', 'office day two', 'home continues']), formatVersion: 1 }],
  })
  assert.equal(continued.newPacks, 1)
  await b.upload(bDest)

  const pulled = await a.download(aDest)
  assert.equal(pulled.conflicts.length, 0)
  const after = await a.snapshot()
  const session = after.destinations.find(item => item.id === aDest).sessions[0]
  assert.equal(session.branchCount, 1)
  const { events } = await a.eventsForHead(aDest, session.id, session.mainHead)
  assert.equal(events.length, 9)
  assert.equal(events.filter(event => event.type === 'turn/end').length, 3)
  assert.deepEqual(events.slice(-3).map(event => event.type), ['turn/start', 'user/message', 'turn/end'])
  assert.equal(events.at(-2).data.content[0].text, 'home continues')

  // Local state never contains the Git token or passphrase.
  const state = await readFile(join(a.root, 'state.json'), 'utf8')
  assert.equal(state.includes('not-a-real-token'), false)
  assert.equal(state.includes('correct horse battery staple'), false)
})

test('upload refuses a stale branch and download preserves both forks without merging them', async t => {
  const { remote, a, b, aDest, bDest } = await setup(t)
  await a.captureWorkspace(aDest, workspaceInput(conversation(['common base'])))
  await a.upload(aDest)
  await b.download(bDest)

  const bSnap = await b.snapshot()
  const bView = bSnap.destinations.find(item => item.id === bDest)
  const bSession = bView.sessions[0]
  await b.bindWorkspace(bDest, bView.workspaces[0].id, { localWorkspaceId: 'home-workspace', localPath: 'D:\\home\\project' })
  await b.setActiveLocalCopy(bDest, bSession.id, 'home-session', bSession.mainHead)

  await a.captureWorkspace(aDest, workspaceInput(conversation(['common base', 'office diverges'])))
  await a.upload(aDest)
  await b.captureWorkspace(bDest, {
    localWorkspaceId: 'home-workspace', localPath: 'D:\\home\\project', title: 'Project',
    sessions: [{ localId: 'home-session', events: conversation(['common base', 'home diverges']), formatVersion: 1 }],
  })
  await assert.rejects(() => b.upload(bDest), error => error.code === 'download-required')

  const pulled = await b.download(bDest)
  assert.equal(pulled.conflicts.length, 1)
  const conflict = pulled.conflicts[0]
  assert.equal(conflict.candidates.length, 2)
  assert.notEqual(conflict.localHead, conflict.remoteHead)
  const branchTexts = []
  for (const head of conflict.candidates) {
    const { events } = await b.eventsForHead(bDest, conflict.sessionId, head)
    assert.equal(events.filter(event => event.type === 'turn/end').length, 2)
    branchTexts.push(events.at(-2).data.content[0].text)
  }
  assert.deepEqual(branchTexts.sort(), ['home diverges', 'office diverges'])
  await assert.rejects(() => b.upload(bDest), error => error.code === 'conflict-unresolved')

  await b.resolveConflict(bDest, conflict.sessionId, conflict.localHead)
  const uploaded = await b.upload(bDest)
  assert.equal(uploaded.ok, true)
  const finalOnA = await a.download(aDest)
  assert.equal(finalOnA.conflicts.length, 0)
  const onA = (await a.snapshot()).destinations.find(item => item.id === aDest)
  assert.equal(onA.sessions[0].mainHead, conflict.localHead)
  assert.equal(onA.sessions[0].branchCount, 2)
  const remoteHeads = git(remote, 'ls-tree', '-r', '--name-only', 'main').split('\n').filter(Boolean)
  assert.equal(remoteHeads.filter(path => path.startsWith('packs/')).length, 3)
})

test('encrypted remote reveals no conversation text and a wrong passphrase cannot download', async t => {
  const { remote, a, aDest, bDest, b } = await setup(t)
  await a.captureWorkspace(aDest, workspaceInput(conversation(['TOP-SECRET-CONVERSATION-TEXT'])))
  await a.upload(aDest)
  const manifest = execFileSync('git', ['--git-dir', remote, 'show', 'main:root.enc'], { encoding: 'utf8' })
  const packs = git(remote, 'ls-tree', '-r', '--name-only', 'main').split('\n').filter(path => path.startsWith('packs/'))
  assert.equal(packs.length, 1)
  const packCipher = execFileSync('git', ['--git-dir', remote, 'show', `main:${packs[0]}`], { encoding: 'utf8' })
  assert.equal(manifest.includes('TOP-SECRET-CONVERSATION-TEXT'), false)
  assert.equal(packCipher.includes('TOP-SECRET-CONVERSATION-TEXT'), false)
  // The package's helper above configured a destination; replace only the stored passphrase for the wrong-key case.
  await b.credentials.setPassphrase(bDest, 'this is definitely the wrong passphrase')
  await assert.rejects(() => b.download(bDest), error => ['decrypt-failed'].includes(error.code))
})

test('download is idempotent and a staged pack is not applied twice', async t => {
  const { a, b, aDest, bDest } = await setup(t)
  await a.captureWorkspace(aDest, workspaceInput(conversation(['one'])))
  await a.upload(aDest)
  const first = await b.download(bDest)
  assert.equal(first.downloadedPacks, 1)
  assert.equal(first.conflicts.length, 0)
  const second = await b.download(bDest)
  assert.equal(second.unchanged, true)
  assert.equal(second.downloadedPacks, undefined)
})

test('a v1 full-manifest repository is readable and its next upload migrates to encrypted v2 transactions', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-session-sync-v1-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const remote = join(root, 'remote.git')
  git(root, 'init', '--bare', remote)
  const passphrase = 'correct horse battery staple'
  const salt = newSalt()
  const key = await deriveKey(passphrase, salt)
  const spaceId = '11111111-1111-4111-8111-111111111111'
  const events = conversation(['legacy prompt'])
  const createdAt = new Date().toISOString()
  const pack = { version: 1, sessionId: 'legacy-session', parentId: null, seqStart: 0, seqEnd: 2, createdAt, createdBy: 'old-device', dshVersion: '0.3.0-rc.4', sessionFormatVersion: 1, events }
  pack.id = sha256(canonical(pack))
  const meta = { id: pack.id, sessionId: pack.sessionId, parentId: null, seqStart: 0, seqEnd: 2, eventCount: 3, createdAt, createdBy: 'old-device', dshVersion: pack.dshVersion, sessionFormatVersion: 1 }
  const manifest = {
    version: 1, spaceId, name: 'legacy', createdAt, updatedAt: createdAt,
    workspaces: { 'legacy-workspace': { id: 'legacy-workspace', title: 'Legacy', order: 1, createdAt, updatedAt: createdAt } },
    sessions: { 'legacy-session': { id: 'legacy-session', workspaceId: 'legacy-workspace', title: 'legacy prompt', createdAt, updatedAt: createdAt, pinned: false, archived: false, heads: [pack.id], mainHead: pack.id, packs: { [pack.id]: meta } } },
  }
  const config = { format: 1, kind: 'dsh-session-sync-space', spaceId, name: 'legacy', createdAt, cipher: 'aes-256-gcm', kdf: publicKdf(salt) }
  const cache = join(root, 'old-writer-cache')
  const writer = new GitTransport({ cacheDir: cache, remoteUrl: remote, getToken: async () => 'dummy' })
  await writer.init()
  const commit = await writer.commitSnapshot(null, {
    'space.json': Buffer.from(JSON.stringify(config)),
    [`packs/${pack.id}.enc`]: encodeEnvelope(sealImmutable(key, pack, `pack:${pack.id}`)),
    'manifest.enc': encodeEnvelope(seal(key, manifest, 'manifest')),
  }, 'legacy snapshot')
  await writer.push(commit)

  const b = await machine(root, 'new-reader')
  const bDest = await connect(b, remote)
  const pulled = await b.download(bDest)
  assert.equal(pulled.downloadedPacks, 1)
  assert.equal(pulled.manifest.version, 2)
  const logical = (await b.snapshot()).destinations.find(item => item.id === bDest)
  assert.equal(logical.sessions[0].title, 'legacy prompt')
  await b.bindWorkspace(bDest, 'legacy-workspace', { localWorkspaceId: 'new-ws', localPath: 'D:\\new' })
  await b.setActiveLocalCopy(bDest, 'legacy-session', 'new-local', pack.id)
  await b.captureWorkspace(bDest, {
    localWorkspaceId: 'new-ws', localPath: 'D:\\new', title: 'Legacy',
    sessions: [{ localId: 'new-local', events: conversation(['legacy prompt', 'new prompt after migration']), formatVersion: 1 }],
  })
  const migrated = await b.upload(bDest)
  assert.equal(migrated.ok, true)
  const tree = git(remote, 'ls-tree', '-r', '--name-only', 'main').split('\n').filter(Boolean)
  assert.equal(tree.includes('manifest.enc'), false)
  assert.equal(tree.includes('root.enc'), true)
  assert.equal(tree.filter(path => path.startsWith('tx/')).length, 1)
  const c = await machine(root, 'fresh-v2-reader')
  const cDest = await connect(c, remote)
  const fresh = await c.download(cDest)
  assert.equal(fresh.downloadedPacks, 2)
  assert.equal(fresh.manifest.sessions['legacy-session'].packs && Object.keys(fresh.manifest.sessions['legacy-session'].packs).length, 2)
})
