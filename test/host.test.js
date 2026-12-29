import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionSyncEngine } from '../lib/engine.js'
import { _testing } from '../index.js'
import { extractTitle } from '../lib/util.js'

const { createHost, credentialAdapter } = _testing

function turn(seq, number, text) {
  return [
    { type: 'turn/start', seq, time: seq + 1, data: { turn: number } },
    { type: 'user/message', seq: seq + 1, time: seq + 2, surfaceOp: 'append', data: { id: `message-${number}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } },
    { type: 'turn/end', seq: seq + 2, time: seq + 3, data: { turn: number, reason: { kind: 'completed' } } },
  ]
}

function credentialRecords() {
  const records = new Map()
  return {
    records,
    async readRecord(key) { return records.get(key) },
    async describeRecord(key) { return { configured: records.has(key), writable: true, kind: records.get(key)?.kind } },
    async modifyRecord(key, change) {
      const next = await change(records.get(key))
      if (next !== undefined) records.set(key, next)
    },
  }
}

function fakeDsh() {
  const workspaces = new Map()
  const environments = new Map()
  const sessions = new Map()
  const registry = {
    order: [],
    archivedSessionIds: [],
    pinnedSessionIds: [],
    environments: {
      mainDirectory(id) {
        const environment = environments.get(id)
        if (!environment) throw new Error(`missing environment ${id}`)
        return environment.resources[0].path
      },
      async setResources(id, resources) {
        const environment = environments.get(id)
        if (!environment) throw new Error(`missing environment ${id}`)
        environment.resources = resources.map(resource => ({ ...resource }))
        return environment
      },
    },
    list() { return this.order.map(id => workspaces.get(id)) },
    get(id) { return workspaces.get(id) },
    async resolveByPath(path) {
      for (const workspace of this.list()) {
        if (this.environments.mainDirectory(workspace.defaultEnvironmentId) === path) return workspace
      }
      return undefined
    },
    async create(path, title) {
      for (const workspace of this.list()) {
        if (this.environments.mainDirectory(workspace.defaultEnvironmentId) === path) return workspace
      }
      const workspace = {
        id: `workspace-${workspaces.size + 1}`, defaultEnvironmentId: `environment-${environments.size + 1}`,
        title: title || 'Workspace', sessionIds: [],
        getSessionHeaders() { return this.sessionIds.map(id => sessions.get(id)?.header).filter(Boolean) },
        async setTitle(next) { this.title = next },
        async attachSession(id) { if (!this.sessionIds.includes(id)) this.sessionIds.unshift(id) },
      }
      environments.set(workspace.defaultEnvironmentId, {
        id: workspace.defaultEnvironmentId,
        resources: [{ kind: 'dir', path }],
      })
      workspaces.set(workspace.id, workspace)
      this.order.unshift(workspace.id)
      return workspace
    },
    async archiveSession(id) { if (!registry.archivedSessionIds.includes(id)) registry.archivedSessionIds.push(id) },
    async unarchiveSession(id) { registry.archivedSessionIds = registry.archivedSessionIds.filter(item => item !== id) },
    async pinSession(id) { if (!registry.pinnedSessionIds.includes(id)) registry.pinnedSessionIds.push(id) },
    async delete(id) {
      const deleted = workspaces.delete(id)
      if (deleted) this.order = this.order.filter(item => item !== id)
      return deleted
    },
  }
  const persistence = {
    async stat(id) {
      const stored = sessions.get(id)
      if (!stored) return undefined
      return { header: stored.header, eventCount: stored.events.length, formatStatus: 'current' }
    },
    async open(id) {
      const stored = sessions.get(id)
      return {
        header: stored.header,
        async read(offset, length) { return { events: stored.events.slice(offset, length === undefined ? undefined : offset + length) } },
        async close() {},
      }
    },
  }
  const data = {
    async create(id, meta, options) {
      const record = { header: { id, version: 1, createdAt: meta.createdAt, cwd: meta.cwd, isSeeded: false }, events: [...(options.seed || [])] }
      let flushed = false
      return {
        async flush() { if (!flushed) { sessions.set(id, record); flushed = true } },
        async close() {},
      }
    },
  }
  const agents = { get() { return undefined } }
  const sessionController = {
    async rename({ sessionId, title }) {
      const stored = sessions.get(sessionId)
      if (!stored) throw new Error('missing session')
      const seq = stored.events.length
      stored.events.push({ type: 'session/title', seq, time: Date.now(), data: { title, messageSeqs: [], source: { kind: 'user' } } })
      return { title, seq }
    },
  }
  const credentials = credentialRecords()
  return {
    registry, environments, persistence, data, agents, credentials, sessions,
    ctx: {
      credentials, workspaceRegistry: registry, sessionPersistence: persistence, sessionData: data, agents, sessionController,
      logger: () => ({ warn() {} }),
    },
  }
}

async function sourceUpload(root, remote, events) {
  const { credentials } = fakeDsh()
  const engine = await new SessionSyncEngine({ root: join(root, 'source-engine'), credentials: credentialAdapter({ credentials }) }).init()
  const connection = await engine.addConnection({ label: 'local', remoteUrl: remote, token: 'dummy', username: 'x-access-token' })
  const destination = await engine.addDestination({ connectionId: connection.id, name: 'test', passphrase: 'correct horse battery staple' })
  await engine.captureWorkspace(destination.id, {
    localWorkspaceId: 'source-ws', localPath: 'C:\\source', title: 'Shared project',
    sessions: [{ localId: 'source-session', events, formatVersion: 1 }],
  })
  await engine.upload(destination.id)
  return engine
}

test('download binds a remote workspace, materializes the main branch as a native local session, and its continuation uploads as a child pack', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-session-sync-host-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const remote = join(root, 'remote.git')
  execFileSync('git', ['init', '--bare', remote])
  const baseEvents = [...turn(0, 1, 'office question'), ...turn(3, 2, 'office follow-up')]
  await sourceUpload(root, remote, baseEvents)

  const fake = fakeDsh()
  const engine = await new SessionSyncEngine({ root: join(root, 'receiver-engine'), credentials: credentialAdapter(fake.ctx) }).init()
  const host = createHost(fake.ctx, engine)
  const connection = await host.addConnection({ label: 'local', remoteUrl: remote, token: 'dummy', username: 'x-access-token' })
  const destination = await host.addDestination({ connectionId: connection.id, name: 'home', passphrase: 'correct horse battery staple' })

  const pulled = await host.download({ destinationId: destination.id })
  assert.equal(pulled.downloadedPacks, 1)
  assert.equal(pulled.conflicts.length, 0)
  assert.equal(fake.registry.list().length, 0, 'a remote workspace is not bound to a directory automatically')

  const status = await host.status()
  const synced = status.destinations.find(item => item.id === destination.id)
  const logicalWorkspace = synced.workspaces[0]
  const nativePath = join(root, 'home-project')
  const bound = await host.bindWorkspace({ destinationId: destination.id, workspaceId: logicalWorkspace.id, path: nativePath })
  assert.equal(bound.local.created.length, 1)
  assert.deepEqual(bound.local.warnings, [])
  const native = fake.registry.list()[0]
  const localId = native.sessionIds[0]
  assert.ok(localId)
  assert.equal(fake.sessions.get(localId).events.length, 6)
  assert.equal(fake.sessions.get(localId).header.cwd, nativePath)
  const afterBind = (await host.status()).destinations.find(item => item.id === destination.id)
  assert.equal(afterBind.sessions[0].activeLocalId, localId)

  // Continue the native copy as DSH would: the full local log now contains a third completed turn.
  const stored = fake.sessions.get(localId)
  stored.events.push(...turn(6, 3, 'home continuation'))
  const uploaded = await host.upload({ destinationId: destination.id })
  assert.equal(uploaded.ok, true)
  assert.equal(uploaded.uploadedPacks, 1)
  const remotePacks = execFileSync('git', ['--git-dir', remote, 'ls-tree', '-r', '--name-only', 'main'], { encoding: 'utf8' })
    .split('\n').filter(path => path.startsWith('packs/'))
  assert.equal(remotePacks.length, 2)
})

test('a local workspace becomes a bound logical workspace on first upload and selected conversations are uploaded', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-session-sync-host-first-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const remote = join(root, 'remote.git')
  execFileSync('git', ['init', '--bare', remote])
  const fake = fakeDsh()
  const native = await fake.registry.create('C:\\first-project', 'First project')
  fake.sessions.set('native-1', {
    header: { id: 'native-1', version: 1, createdAt: 100, cwd: fake.environments.get(native.defaultEnvironmentId).resources[0].path },
    events: turn(0, 1, 'first prompt'),
  })
  native.sessionIds.push('native-1')
  const engine = await new SessionSyncEngine({ root: join(root, 'engine'), credentials: credentialAdapter(fake.ctx) }).init()
  const host = createHost(fake.ctx, engine)
  const connection = await host.addConnection({ label: 'local', remoteUrl: remote, token: 'dummy' })
  const destination = await host.addDestination({ connectionId: connection.id, name: 'new sync', passphrase: 'correct horse battery staple' })
  await assert.rejects(() => host.upload({ destinationId: destination.id }), error => error.code === 'no-workspace-selected')
  const result = await host.upload({ destinationId: destination.id, workspaceIds: [native.id] })
  assert.equal(result.createdRemote, true)
  assert.equal(result.uploadedPacks, 1)
  const after = (await host.status()).destinations.find(item => item.id === destination.id)
  assert.equal(after.workspaces.length, 1)
  assert.equal(after.workspaces[0].localWorkspaceId, native.id)
  assert.equal(after.sessions.length, 1)
})

test('rebinding changes only the local directory, ignores pre-existing private sessions, and can be undone before sync', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-session-sync-rebind-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const remote = join(root, 'remote.git')
  execFileSync('git', ['init', '--bare', remote])
  await sourceUpload(root, remote, turn(0, 1, 'shared conversation'))
  const pathA = join(root, 'project-A')
  const pathB = join(root, 'project-B')
  await mkdir(pathA)
  await mkdir(pathB)

  const fake = fakeDsh()
  const engine = await new SessionSyncEngine({ root: join(root, 'receiver-engine'), credentials: credentialAdapter(fake.ctx) }).init()
  const host = createHost(fake.ctx, engine)
  const connection = await host.addConnection({ label: 'local', remoteUrl: remote, token: 'dummy' })
  const destination = await host.addDestination({ connectionId: connection.id, name: 'home', passphrase: 'correct horse battery staple' })
  await host.download({ destinationId: destination.id })
  let view = (await host.status()).destinations.find(item => item.id === destination.id)
  const workspaceId = view.workspaces[0].id
  const first = await host.bindWorkspace({ destinationId: destination.id, workspaceId, path: pathA })
  const oldLocalId = first.local.created[0].localSessionId
  const oldWorkspaceId = first.localWorkspaceId

  // A folder already used on this machine may contain private conversations.
  const target = await fake.registry.create(pathB, 'User project B')
  fake.sessions.set('private-existing', {
    header: { id: 'private-existing', version: 1, createdAt: 10, cwd: fake.environments.get(target.defaultEnvironmentId).resources[0].path },
    events: turn(0, 1, 'private pre-existing conversation'),
  })
  target.sessionIds.push('private-existing')

  const preview = await host.rebindPreview({ destinationId: destination.id, workspaceId, path: pathB })
  assert.equal(preview.canApply, true)
  assert.equal(preview.existingSessionCount, 1)
  assert.ok(preview.ignoredSessionIds.includes('private-existing'))
  const rebound = await host.rebindWorkspace({ destinationId: destination.id, workspaceId, path: pathB })
  assert.equal(rebound.local.warnings.length, 0)
  const newLocalId = rebound.local.created[0].localSessionId
  assert.notEqual(newLocalId, oldLocalId)
  assert.ok(fake.registry.archivedSessionIds.includes(oldLocalId))
  assert.equal(fake.registry.archivedSessionIds.includes('private-existing'), false)
  view = (await host.status()).destinations.find(item => item.id === destination.id)
  assert.equal(view.bindings[workspaceId].localWorkspaceId, target.id)
  assert.equal(view.undo.length, 1)

  // Uploading the new binding must not absorb the private session that was already there.
  const noTurns = await host.upload({ destinationId: destination.id })
  assert.equal(noTurns.unchanged, true)
  let logical = (await host.status()).destinations.find(item => item.id === destination.id)
  assert.equal(logical.sessions.length, 1)

  // Rename the target back so title restoration is also exercised by undo.
  const undone = await host.undoLastLocal({ destinationId: destination.id })
  assert.equal(undone.restoredOld, 1)
  assert.equal(undone.archivedNew, 1)
  assert.ok(!fake.registry.archivedSessionIds.includes(oldLocalId))
  assert.ok(fake.registry.archivedSessionIds.includes(newLocalId))
  view = (await host.status()).destinations.find(item => item.id === destination.id)
  assert.equal(view.bindings[workspaceId].localWorkspaceId, oldWorkspaceId)
  assert.equal(view.undo.length, 0)
  assert.equal(view.sessions[0].activeLocalId, oldLocalId)

  // A second rebind is protected against undo after new local turns exist.
  const second = await host.rebindWorkspace({ destinationId: destination.id, workspaceId, path: pathB })
  const secondLocalId = second.local.created[0].localSessionId
  const stored = fake.sessions.get(secondLocalId)
  stored.events.push(...turn(3, 2, 'new local-only turn'))
  await assert.rejects(() => host.undoLastLocal({ destinationId: destination.id }), error => error.code === 'undo-has-local-turns')
  const uploaded = await host.upload({ destinationId: destination.id })
  assert.equal(uploaded.uploadedPacks, 1)
  await assert.rejects(() => host.undoLastLocal({ destinationId: destination.id }), error => error.code === 'undo-not-found')
})

test('a rebind resolves a target directory shared by several DSH 0.4 workspaces to the first one in registry order', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-session-sync-shared-dir-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const remote = join(root, 'remote.git')
  execFileSync('git', ['init', '--bare', remote])
  await sourceUpload(root, remote, turn(0, 1, 'shared conversation'))
  const originalPath = join(root, 'original-folder')
  const targetPath = join(root, 'shared-target')
  const movedAwayPath = join(root, 'moved-away')
  await mkdir(originalPath)
  await mkdir(targetPath)
  await mkdir(movedAwayPath)

  const fake = fakeDsh()
  const engine = await new SessionSyncEngine({ root: join(root, 'engine'), credentials: credentialAdapter(fake.ctx) }).init()
  const host = createHost(fake.ctx, engine)
  const connection = await host.addConnection({ label: 'local', remoteUrl: remote, token: 'dummy' })
  const destination = await host.addDestination({ connectionId: connection.id, name: 'shared', passphrase: 'correct horse battery staple' })
  await host.download({ destinationId: destination.id })
  const workspaceId = (await host.status()).destinations.find(item => item.id === destination.id).workspaces[0].id
  await host.bindWorkspace({ destinationId: destination.id, workspaceId, path: originalPath })

  const older = await fake.registry.create(targetPath, 'Older workspace')
  await fake.registry.environments.setResources(older.defaultEnvironmentId, [{ kind: 'dir', path: movedAwayPath }])
  const newer = await fake.registry.create(targetPath, 'Newer workspace')
  assert.notEqual(older.id, newer.id)
  assert.equal(fake.registry.list()[0].id, newer.id)
  assert.equal((await fake.registry.resolveByPath(targetPath)).id, newer.id)

  const preview = await host.rebindPreview({ destinationId: destination.id, workspaceId, path: targetPath })
  assert.equal(preview.canApply, true)
  assert.equal(preview.toLocalWorkspaceId, newer.id)
  assert.equal(preview.toPath, targetPath)
  const rebound = await host.rebindWorkspace({ destinationId: destination.id, workspaceId, path: targetPath })
  assert.equal(rebound.local.warnings.length, 0)
  assert.equal(rebound.status.destinations.find(item => item.id === destination.id).bindings[workspaceId].localWorkspaceId, newer.id)
  assert.equal(fake.sessions.get(rebound.local.created[0].localSessionId).header.cwd, targetPath)
})

test('title-only edits travel in both directions, update existing native copies, and a stale local copy cannot revert a remote title', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-session-sync-title-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const remote = join(root, 'remote.git')
  execFileSync('git', ['init', '--bare', remote])
  const baseEvents = [
    ...turn(0, 1, 'opening question'),
    { type: 'session/title', seq: 3, time: 50, data: { title: 'Title A', messageSeqs: [], source: { kind: 'user' } } },
  ]
  await sourceUpload(root, remote, baseEvents)

  const makeReader = async (name, path) => {
    const fake = fakeDsh()
    const engine = await new SessionSyncEngine({ root: join(root, name), credentials: credentialAdapter(fake.ctx) }).init()
    const host = createHost(fake.ctx, engine)
    const connection = await host.addConnection({ label: 'local', remoteUrl: remote, token: 'dummy' })
    const destination = await host.addDestination({ connectionId: connection.id, name, passphrase: 'correct horse battery staple' })
    await host.download({ destinationId: destination.id })
    const view = (await host.status()).destinations.find(item => item.id === destination.id)
    const bound = await host.bindWorkspace({ destinationId: destination.id, workspaceId: view.workspaces[0].id, path })
    return { fake, engine, host, destinationId: destination.id, localId: bound.local.created[0].localSessionId }
  }
  const home = await makeReader('home-title', join(root, 'home-project'))
  const company = await makeReader('company-title', join(root, 'company-project'))
  assert.equal(extractTitle(home.fake.sessions.get(home.localId).events), 'Title A')
  assert.equal(extractTitle(company.fake.sessions.get(company.localId).events), 'Title A')
  assert.equal(home.destinationId === company.destinationId, false)

  // Home renames only. No new turn is produced; the title must still upload as metadata.
  await home.fake.ctx.sessionController.rename({ sessionId: home.localId, title: 'Home title' })
  const homeUpload = await home.host.upload({ destinationId: home.destinationId })
  assert.equal(homeUpload.ok, true)
  assert.equal(homeUpload.uploadedPacks, 0)
  assert.equal((await home.host.status()).destinations.find(item => item.id === home.destinationId).sessions[0].title, 'Home title')

  // Company pulls the metadata-only rename into its already existing native copy.
  const companyPull = await company.host.download({ destinationId: company.destinationId })
  assert.equal(companyPull.conflicts.length, 0)
  assert.equal(extractTitle(company.fake.sessions.get(company.localId).events), 'Home title')
  await company.fake.ctx.sessionController.rename({ sessionId: company.localId, title: 'Company title' })
  await company.host.upload({ destinationId: company.destinationId })

  // The first copy still has its original local title event, but must adopt the remote title rather than reverting it.
  await home.host.download({ destinationId: home.destinationId })
  assert.equal(extractTitle(home.fake.sessions.get(home.localId).events), 'Company title')
  const noRevert = await home.host.upload({ destinationId: home.destinationId })
  assert.equal(noRevert.unchanged, true)

  // Two independent renames are not silently overwritten: the user chooses.
  await home.fake.ctx.sessionController.rename({ sessionId: home.localId, title: 'Home local choice' })
  await company.fake.ctx.sessionController.rename({ sessionId: company.localId, title: 'Company remote choice' })
  await company.host.upload({ destinationId: company.destinationId })
  await assert.rejects(() => home.host.upload({ destinationId: home.destinationId }), error => error.code === 'download-required')
  const pulledConflict = await home.host.download({ destinationId: home.destinationId })
  assert.equal(pulledConflict.titleConflicts.length, 1)
  assert.equal(pulledConflict.titleConflicts[0].localTitle, 'Home local choice')
  assert.equal(pulledConflict.titleConflicts[0].remoteTitle, 'Company remote choice')
  const sessionId = (await home.host.status()).destinations.find(item => item.id === home.destinationId).sessions[0].id
  await home.host.resolveTitle({ destinationId: home.destinationId, sessionId, choice: 'remote' })
  assert.equal(extractTitle(home.fake.sessions.get(home.localId).events), 'Company remote choice')
  const afterChoice = (await home.host.status()).destinations.find(item => item.id === home.destinationId)
  assert.equal(afterChoice.titleConflicts.length, 0)
  assert.equal(afterChoice.sessions[0].title, 'Company remote choice')
})

test('moving a conversation to another logical workspace archives the old native copy and materializes it under the bound target on every computer', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-session-sync-move-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const remote = join(root, 'remote.git')
  execFileSync('git', ['init', '--bare', remote])
  const sourceFake = fakeDsh()
  const source = await new SessionSyncEngine({ root: join(root, 'source-engine'), credentials: credentialAdapter(sourceFake.ctx) }).init()
  const connection = await source.addConnection({ label: 'local', remoteUrl: remote, token: 'dummy' })
  const sourceDest = await source.addDestination({ connectionId: connection.id, name: 'source', passphrase: 'correct horse battery staple' })
  await source.captureWorkspace(sourceDest.id, {
    localWorkspaceId: 'source-one', localPath: 'C:\\Projects\\One', title: 'Workspace One',
    sessions: [{ localId: 'source-session-one', events: turn(0, 1, 'conversation to move'), formatVersion: 1 }],
  })
  await source.captureWorkspace(sourceDest.id, {
    localWorkspaceId: 'source-two', localPath: 'C:\\Projects\\Two', title: 'Workspace Two',
    sessions: [{ localId: 'source-session-two', events: turn(0, 1, 'resident conversation'), formatVersion: 1 }],
  })
  await source.upload(sourceDest.id)

  const makeComputer = async (name, onePath, twoPath) => {
    const fake = fakeDsh()
    const engine = await new SessionSyncEngine({ root: join(root, name), credentials: credentialAdapter(fake.ctx) }).init()
    const host = createHost(fake.ctx, engine)
    const conn = await host.addConnection({ label: 'local', remoteUrl: remote, token: 'dummy' })
    const dest = await host.addDestination({ connectionId: conn.id, name, passphrase: 'correct horse battery staple' })
    await host.download({ destinationId: dest.id })
    const view = (await host.status()).destinations.find(item => item.id === dest.id)
    const one = view.workspaces.find(item => item.title === 'Workspace One')
    const two = view.workspaces.find(item => item.title === 'Workspace Two')
    const boundOne = await host.bindWorkspace({ destinationId: dest.id, workspaceId: one.id, path: onePath })
    const boundTwo = await host.bindWorkspace({ destinationId: dest.id, workspaceId: two.id, path: twoPath })
    const current = (await host.status()).destinations.find(item => item.id === dest.id)
    const movingSession = current.sessions.find(item => item.title === 'conversation to move')
    return {
      fake, engine, host, destinationId: dest.id, one, two,
      oneLocalWorkspaceId: boundOne.localWorkspaceId, twoLocalWorkspaceId: boundTwo.localWorkspaceId,
      sessionId: movingSession.id, oldLocalId: movingSession.activeLocalId,
    }
  }
  const company = await makeComputer('company-move', 'C:\\Company\\One', 'C:\\Company\\Two')
  const home = await makeComputer('home-move', 'D:\\Home\\One', 'D:\\Home\\Two')
  assert.notEqual(company.oldLocalId, home.oldLocalId)

  const moved = await company.host.moveSession({ destinationId: company.destinationId, sessionId: company.sessionId, workspaceId: company.two.id })
  assert.equal(moved.local.warnings.length, 0)
  assert.equal(moved.local.created.length, 1)
  const newCompanyId = moved.local.created[0].localSessionId
  assert.notEqual(newCompanyId, company.oldLocalId)
  assert.ok(company.fake.registry.archivedSessionIds.includes(company.oldLocalId))
  assert.ok(company.fake.registry.get(company.twoLocalWorkspaceId).sessionIds.includes(newCompanyId))
  assert.ok(!company.fake.registry.get(company.oneLocalWorkspaceId).sessionIds.includes(newCompanyId))
  let companyView = (await company.host.status()).destinations.find(item => item.id === company.destinationId)
  assert.equal(companyView.sessions.find(item => item.id === company.sessionId).workspaceId, company.two.id)
  assert.equal(companyView.sessions.find(item => item.id === company.sessionId).activeLocalId, newCompanyId)

  const upload = await company.host.upload({ destinationId: company.destinationId })
  assert.equal(upload.ok, true)
  assert.equal(upload.uploadedPacks, 0)

  const pulled = await home.host.download({ destinationId: home.destinationId })
  assert.equal(pulled.conflicts.length, 0)
  const homeView = (await home.host.status()).destinations.find(item => item.id === home.destinationId)
  const movedHome = homeView.sessions.find(item => item.id === home.sessionId)
  assert.equal(movedHome.workspaceId, home.two.id)
  assert.notEqual(movedHome.activeLocalId, home.oldLocalId)
  assert.ok(home.fake.registry.archivedSessionIds.includes(home.oldLocalId))
  assert.ok(home.fake.registry.get(home.twoLocalWorkspaceId).sessionIds.includes(movedHome.activeLocalId))
  assert.equal(home.fake.sessions.get(movedHome.activeLocalId).header.cwd, 'D:\\Home\\Two')
  assert.equal(home.fake.registry.get(home.twoLocalWorkspaceId).sessionIds.filter(id => id === movedHome.activeLocalId).length, 1)
})
