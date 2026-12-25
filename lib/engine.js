import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { decodeEnvelope, deriveKey, encodeEnvelope, newSalt, open, publicKdf, seal, sealImmutable } from './crypto.js'
import { GitTransport, createGitAskpass } from './git.js'
import { decryptBlobChunk, encryptAttachmentToDirectory, expectedAttachmentHash } from './attachments.js'
import { applyTransaction, diffManifest, ensureSharedManifest } from './metadata-v2.js'
import {
  FORMAT_VERSION, LEGACY_FORMAT_VERSION, assert, assertPackId, attachmentDigest, canonical, clone, collectAttachmentRefs,
  completePrefixLength, error, extractTitle,
  isRecord, newId, normalizeRemoteUrl, nowIso, sha256,
} from './util.js'

const STATE_VERSION = 2

function emptyManifest(spaceId, name) {
  const at = nowIso()
  return {
    version: FORMAT_VERSION, spaceId: spaceId ?? null, name: name ?? '', createdAt: at, updatedAt: at,
    workspaces: {}, sessions: {}, blobs: {},
  }
}

function normalizeHeads(session, candidates) {
  const unique = [...new Set(candidates.filter(Boolean))]
  return unique.filter(head => !unique.some(other => other !== head && isAncestor(session, head, other))).sort()
}

function isAncestor(session, ancestor, descendant) {
  if (!ancestor || !descendant) return false
  let cursor = descendant
  const seen = new Set()
  while (cursor) {
    if (cursor === ancestor) return true
    if (seen.has(cursor)) return false
    seen.add(cursor)
    cursor = session.packs?.[cursor]?.parentId ?? null
  }
  return false
}

function logFingerprint(session) {
  if (!session) return ''
  return canonical({ main: session.mainHead ?? null, heads: [...(session.heads ?? [])].sort(), packs: Object.keys(session.packs ?? {}).sort() })
}

function metaFingerprint(session) {
  if (!session) return ''
  return canonical({ workspaceId: session.workspaceId ?? '', title: session.title ?? '', pinned: !!session.pinned, archived: !!session.archived })
}

function workspaceFingerprint(workspace) {
  if (!workspace) return ''
  return canonical({ title: workspace.title ?? '', order: workspace.order ?? 0 })
}

function manifestFingerprint(manifest) {
  if (!manifest) return ''
  return canonical({
    workspaces: Object.fromEntries(Object.entries(manifest.workspaces ?? {}).sort().map(([id, value]) => [id, workspaceFingerprint(value)])),
    sessions: Object.fromEntries(Object.entries(manifest.sessions ?? {}).sort().map(([id, value]) => [id, {
      workspaceId: value.workspaceId, log: logFingerprint(value), meta: metaFingerprint(value),
    }])),
    blobs: Object.fromEntries(Object.entries(manifest.blobs ?? {}).sort().map(([hash, value]) => [hash, {
      key: value.key, size: value.size, chunkCount: value.chunkCount,
    }])),
  })
}

function mergeMeta(local, base, remote, fields) {
  let conflict = false
  for (const field of fields) {
    const b = base?.[field]
    const l = local?.[field]
    const r = remote?.[field]
    const lc = !Object.is(l, b)
    const rc = !Object.is(r, b)
    if (lc && rc && !Object.is(l, r)) conflict = true
  }
  return conflict
}

function validateManifest(manifest) {
  assert(isRecord(manifest) && [LEGACY_FORMAT_VERSION, FORMAT_VERSION].includes(manifest.version), 'Unsupported sync manifest version', 'unsupported-format', 422)
  assert(isRecord(manifest.workspaces) && isRecord(manifest.sessions), 'Malformed sync manifest', 'invalid-manifest', 422)
  ensureSharedManifest(manifest)
  for (const session of Object.values(manifest.sessions)) {
    assert(isRecord(session) && isRecord(session.packs) && Array.isArray(session.heads), 'Malformed session in sync manifest', 'invalid-manifest', 422)
    if (session.mainHead) assertPackId(session.mainHead)
    for (const head of session.heads) assertPackId(head)
    for (const pack of Object.values(session.packs)) assertPackId(pack.id)
  }
  return manifest
}

function packId(pack) {
  const { id: ignored, ...body } = pack
  return sha256(canonical(body))
}

function newConflict(sessionId, baseHead, localHead, remoteHead, remoteRevision) {
  return {
    id: newId(), sessionId, baseHead: baseHead ?? null, localHead: localHead ?? null, remoteHead: remoteHead ?? null,
    candidates: [...new Set([localHead, remoteHead].filter(Boolean))], remoteRevision, detectedAt: nowIso(),
  }
}

export class SessionSyncEngine {
  constructor(options) {
    assert(options?.root, 'A data root is required')
    this.root = options.root
    this.credentials = options.credentials
    assert(this.credentials, 'A credential adapter is required')
    this.now = options.now ?? nowIso
    this.makeId = options.makeId ?? newId
    this.dshVersion = options.dshVersion ?? '0.3.0-rc.4'
    this.transportFactory = options.transportFactory
    this.attachments = options.attachments ?? null
    this.state = null
    this._queue = Promise.resolve()
    this._askpassPromise = null
  }

  get statePath() { return join(this.root, 'state.json') }
  get packsRoot() { return join(this.root, 'packs') }

  async init() {
    await mkdir(this.root, { recursive: true })
    await mkdir(this.packsRoot, { recursive: true })
    try {
      this.state = JSON.parse(await readFile(this.statePath, 'utf8'))
    } catch (cause) {
      if (cause.code !== 'ENOENT') throw cause
      this.state = { version: STATE_VERSION, deviceId: this.makeId(), connections: {}, destinations: {}, activeDestinationId: null }
      await this._saveState()
    }
    assert([1, STATE_VERSION].includes(this.state.version), 'Unsupported local sync state version', 'unsupported-format', 422)
    if (this.state.version !== STATE_VERSION) {
      this.state.version = STATE_VERSION
      await this._saveState()
    }
    this.state.connections ??= {}
    this.state.destinations ??= {}
    for (const destination of Object.values(this.state.destinations)) {
      destination.bindings ??= {}
      destination.localSessions ??= {}
      destination.conflicts ??= []
      destination.appliedTx ??= []
      destination.appliedGeneration ??= 0
      destination.undo ??= []
      destination.titleConflicts ??= []
      if (destination.manifest) ensureSharedManifest(destination.manifest)
      if (destination.base) ensureSharedManifest(destination.base)
    }
    return this
  }

  _exclusive(operation) {
    const run = this._queue.then(operation, operation)
    this._queue = run.catch(() => {})
    return run
  }

  async _saveState() {
    const tmp = `${this.statePath}.tmp-${process.pid}-${Date.now()}`
    await writeFile(tmp, `${JSON.stringify(this.state, null, 2)}\n`, 'utf8')
    let lastError
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try { await rename(tmp, this.statePath); return }
      catch (cause) {
        lastError = cause
        if (!['EPERM', 'EBUSY', 'EACCES'].includes(cause.code)) break
        await delay(25 * (attempt + 1))
      }
    }
    // Windows can refuse to replace a file briefly while another reader or a
    // scanner has it open. The state is already safely written to tmp.
    if (lastError && ['EPERM', 'EBUSY', 'EACCES'].includes(lastError.code)) {
      await rm(this.statePath, { force: true })
      await rename(tmp, this.statePath)
      return
    }
    throw lastError
  }

  _destination(id) {
    const destination = this.state.destinations[id]
    if (!destination) throw error('Sync destination was not found', 'destination-not-found', 404)
    return destination
  }

  _connection(id) {
    const connection = this.state.connections[id]
    if (!connection) throw error('Git connection was not found', 'connection-not-found', 404)
    return connection
  }

  _packPath(destinationId, id) {
    assertPackId(id)
    return join(this.packsRoot, destinationId, `${id}.json`)
  }

  async _readPack(destinationId, id) {
    const pack = JSON.parse(await readFile(this._packPath(destinationId, id), 'utf8'))
    assert(pack.id === id && packId(pack) === id, 'A local sync pack failed its integrity check', 'pack-corrupt', 422)
    return pack
  }

  async _writePack(destinationId, pack) {
    const path = this._packPath(destinationId, pack.id)
    try {
      await stat(path)
      return
    } catch (cause) { if (cause.code !== 'ENOENT') throw cause }
    await mkdir(dirname(path), { recursive: true })
    const tmp = `${path}.tmp-${process.pid}-${Date.now()}`
    await writeFile(tmp, `${JSON.stringify(pack)}\n`, 'utf8')
    await rename(tmp, path)
  }

  async _getAskpass() {
    this._askpassPromise ??= createGitAskpass(this.root)
    return this._askpassPromise
  }

  async _transport(destination) {
    if (this.transportFactory) return await this.transportFactory(destination)
    const connection = this._connection(destination.connectionId)
    const askpass = await this._getAskpass()
    const transport = new GitTransport({
      cacheDir: join(this.root, 'destinations', destination.id, 'git'),
      remoteUrl: connection.remoteUrl,
      username: connection.username,
      askpass,
      getToken: () => this.credentials.getToken(connection.id),
    })
    await transport.init()
    return transport
  }

  async addConnection({ label, remoteUrl, username, token }) {
    return await this._exclusive(async () => {
      const cleanLabel = String(label ?? '').trim().slice(0, 80)
      assert(cleanLabel, 'Connection name is required')
      const cleanUrl = normalizeRemoteUrl(remoteUrl)
      const cleanToken = String(token ?? '').trim()
      assert(cleanToken, 'Access token is required')
      const id = this.makeId()
      const connection = { id, label: cleanLabel, remoteUrl: cleanUrl, username: String(username ?? 'x-access-token').trim() || 'x-access-token', createdAt: this.now() }
      await this.credentials.setToken(id, cleanToken)
      this.state.connections[id] = connection
      await this._saveState()
      return clone(connection)
    })
  }

  async setConnectionToken(connectionId, token) {
    return await this._exclusive(async () => {
      this._connection(connectionId)
      const clean = String(token ?? '').trim()
      assert(clean, 'Access token is required')
      await this.credentials.setToken(connectionId, clean)
      return { id: connectionId, hasToken: true }
    })
  }

  async addDestination({ connectionId, name, passphrase, activate = true }) {
    return await this._exclusive(async () => {
      this._connection(connectionId)
      const cleanName = String(name ?? '').trim().slice(0, 100)
      assert(cleanName, 'Destination name is required')
      assert(typeof passphrase === 'string' && passphrase.length >= 8, 'The sync passphrase must have at least 8 characters', 'weak-passphrase')
      const id = this.makeId()
      await this.credentials.setPassphrase(id, passphrase)
      const destination = {
        id, connectionId, name: cleanName, createdAt: this.now(), spaceId: null, salt: null,
        lastRemoteRev: null, lastSyncAt: null, manifest: null, base: null,
        bindings: {}, localSessions: {}, conflicts: [], lastResult: null,
      }
      this.state.destinations[id] = destination
      if (activate || !this.state.activeDestinationId) this.state.activeDestinationId = id
      await this._saveState()
      return this._publicDestination(destination)
    })
  }

  async setActiveDestination(id) {
    return await this._exclusive(async () => {
      this._destination(id)
      this.state.activeDestinationId = id
      await this._saveState()
      return this._publicDestination(this._destination(id))
    })
  }

  _publicDestination(destination) {
    const basePackIds = new Set()
    for (const session of Object.values(destination.base?.sessions ?? {})) for (const id of Object.keys(session.packs ?? {})) basePackIds.add(id)
    let pendingPacks = 0
    for (const session of Object.values(destination.manifest?.sessions ?? {})) {
      for (const id of Object.keys(session.packs ?? {})) if (!basePackIds.has(id)) pendingPacks += 1
    }
    return {
      id: destination.id, connectionId: destination.connectionId, name: destination.name, createdAt: destination.createdAt,
      spaceId: destination.spaceId, lastRemoteRev: destination.lastRemoteRev, lastSyncAt: destination.lastSyncAt,
      initialized: !!destination.lastRemoteRev, pending: manifestFingerprint(destination.manifest) !== manifestFingerprint(destination.base),
      pendingPacks,
      workspaceCount: Object.keys(destination.manifest?.workspaces ?? {}).length,
      sessionCount: Object.keys(destination.manifest?.sessions ?? {}).length,
      bindings: clone(destination.bindings ?? {}), conflicts: clone(destination.conflicts ?? []),
      titleConflicts: clone(destination.titleConflicts ?? []),
      undo: (destination.undo ?? []).filter(item => item.status === 'done').map(item => ({
        id: item.id, kind: item.kind, summary: clone(item.summary), createdAt: item.createdAt,
      })),
      lastResult: clone(destination.lastResult ?? null),
    }
  }

  async snapshot() {
    return {
      deviceId: this.state.deviceId,
      activeDestinationId: this.state.activeDestinationId,
      connections: await Promise.all(Object.values(this.state.connections).map(async connection => ({
        id: connection.id, label: connection.label, remoteUrl: connection.remoteUrl, username: connection.username, createdAt: connection.createdAt,
        hasToken: await this.credentials.hasToken(connection.id),
      }))),
      destinations: await Promise.all(Object.values(this.state.destinations).map(async destination => ({
        ...this._publicDestination(destination),
        hasPassphrase: await this.credentials.hasPassphrase(destination.id),
        workspaces: Object.values(destination.manifest?.workspaces ?? {}).map(workspace => ({
          ...clone(workspace),
          localWorkspaceId: destination.bindings?.[workspace.id]?.localWorkspaceId ?? null,
          localPath: destination.bindings?.[workspace.id]?.localPath ?? null,
        })),
        sessions: Object.values(destination.manifest?.sessions ?? {}).map(session => ({
          id: session.id, workspaceId: session.workspaceId, title: session.title, mainHead: session.mainHead,
          archived: !!session.archived, pinned: !!session.pinned,
          activeLocalId: Object.entries(destination.localSessions ?? {}).find(([, mapping]) => mapping.logicalSessionId === session.id)?.[0] ?? null,
          branchCount: Math.max(1, session.heads?.length ?? 0),
          branches: (session.heads ?? []).map(head => ({ head, main: head === session.mainHead })),
        })),
      }))),
    }
  }

  async destination(id) {
    return clone(this._destination(id))
  }

  async manifest(id) {
    return clone(this._destination(id).manifest)
  }

  async packs(id) {
    const destination = this._destination(id)
    return clone(Object.keys(destination.manifest?.sessions ?? {}))
  }

  async bindWorkspace(destinationId, logicalWorkspaceId, { localWorkspaceId, localPath, ignoredSessionIds = [] }) {
    return await this._exclusive(async () => {
      const destination = this._destination(destinationId)
      assert(destination.manifest?.workspaces?.[logicalWorkspaceId], 'Synced workspace was not found', 'workspace-not-found', 404)
      assert(typeof localWorkspaceId === 'string' && localWorkspaceId.trim(), 'Local workspace id is required')
      for (const [logicalId, binding] of Object.entries(destination.bindings ?? {})) {
        if (binding.localWorkspaceId === localWorkspaceId && logicalId !== logicalWorkspaceId) {
          throw error('That local workspace is already bound to another synced workspace', 'workspace-already-bound', 409)
        }
      }
      destination.bindings[logicalWorkspaceId] = {
        localWorkspaceId, localPath: String(localPath ?? ''), updatedAt: this.now(),
        ignoredSessionIds: [...new Set((ignoredSessionIds ?? []).map(String))].sort(),
      }
      await this._saveState()
      return clone(destination.bindings[logicalWorkspaceId])
    })
  }

  async setActiveLocalCopy(destinationId, logicalSessionId, localSessionId, headId, nativeTitle) {
    return await this._exclusive(async () => {
      const destination = this._destination(destinationId)
      const session = destination.manifest?.sessions?.[logicalSessionId]
      assert(session, 'Synced session was not found', 'session-not-found', 404)
      if (headId) assert(session.packs[headId], 'Synced branch head was not found', 'pack-not-found', 404)
      for (const [localId, mapping] of Object.entries(destination.localSessions ?? {})) {
        if (mapping.logicalSessionId === logicalSessionId) delete destination.localSessions[localId]
      }
      destination.localSessions[localSessionId] = {
        logicalSessionId, headId: headId ?? null, updatedAt: this.now(), kind: 'materialized',
        ...(nativeTitle === undefined ? {} : { nativeTitle }),
      }
      await this._saveState()
      return clone(destination.localSessions[localSessionId])
    })
  }

  async recordNativeTitle(destinationId, localSessionId, title) {
    return await this._exclusive(async () => {
      const destination = this._destination(destinationId)
      const mapping = destination.localSessions?.[localSessionId]
      assert(mapping, 'A local sync mapping was not found', 'mapping-not-found', 404)
      mapping.nativeTitle = String(title ?? '').slice(0, 200)
      mapping.updatedAt = this.now()
      await this._saveState()
      return clone(mapping)
    })
  }

  async moveSession(destinationId, sessionId, targetWorkspaceId) {
    return await this._exclusive(async () => {
      const destination = this._destination(destinationId)
      const session = destination.manifest?.sessions?.[sessionId]
      assert(session, 'Synced session was not found', 'session-not-found', 404)
      const target = destination.manifest?.workspaces?.[targetWorkspaceId]
      assert(target, 'The destination workspace was not found', 'workspace-not-found', 404)
      assert(session.workspaceId !== targetWorkspaceId, 'The conversation is already in that workspace.', 'same-workspace', 400)
      const previousWorkspaceId = session.workspaceId
      session.workspaceId = targetWorkspaceId
      session.updatedAt = this.now()
      destination.undo = []
      await this._saveState()
      return { sessionId, fromWorkspaceId: previousWorkspaceId, toWorkspaceId: targetWorkspaceId, title: session.title || '' }
    })
  }

  async clearActiveLocalCopy(destinationId, localSessionId) {
    return await this._exclusive(async () => {
      const destination = this._destination(destinationId)
      const removed = delete destination.localSessions?.[localSessionId]
      if (removed) await this._saveState()
      return { removed }
    })
  }

  /**
   * Capture new complete turns from one machine-local workspace. The caller
   * supplies already-read canonical Session events. The engine creates only
   * complete boundary packs; an unfinished turn is left for a later upload.
   */
  async captureWorkspace(destinationId, input) {
    return await this._exclusive(async () => {
      const destination = this._destination(destinationId)
      const localWorkspaceId = String(input.localWorkspaceId ?? '')
      assert(localWorkspaceId, 'Local workspace id is required')
      assert(Array.isArray(input.sessions), 'Local sessions are required')
      destination.manifest ??= emptyManifest(destination.spaceId, destination.name)
      const manifest = destination.manifest
      let binding = Object.entries(destination.bindings ?? {}).find(([, item]) => item.localWorkspaceId === localWorkspaceId)
      let logicalWorkspace
      if (!binding) {
        const id = this.makeId()
        logicalWorkspace = { id, title: String(input.title ?? '').trim() || 'Workspace', order: Object.keys(manifest.workspaces).length + 1, createdAt: this.now(), updatedAt: this.now() }
        manifest.workspaces[id] = logicalWorkspace
        destination.bindings[id] = { localWorkspaceId, localPath: String(input.localPath ?? ''), updatedAt: this.now() }
      } else {
        ;[logicalWorkspace] = [manifest.workspaces[binding[0]]]
        assert(logicalWorkspace, 'Bound synced workspace is missing from the manifest', 'workspace-not-found', 422)
        if (typeof input.title === 'string' && input.title.trim()) logicalWorkspace.title = input.title.trim().slice(0, 200)
        logicalWorkspace.updatedAt = this.now()
      }
      let newPacks = 0
      let capturedSessions = 0
      for (const native of input.sessions) {
        const localId = String(native.localId ?? '')
        if (!localId) continue
        let mapping = destination.localSessions[localId]
        let session
        let newMapping = false
        if (!mapping) {
          newMapping = true
          const id = this.makeId()
          mapping = { logicalSessionId: id, headId: null, updatedAt: this.now() }
          destination.localSessions[localId] = mapping
          session = {
            id, workspaceId: logicalWorkspace.id, title: '', createdAt: new Date(Number(native.createdAt) || Date.now()).toISOString(),
            updatedAt: this.now(), pinned: false, archived: false, heads: [], mainHead: null, packs: {},
          }
          manifest.sessions[id] = session
        } else {
          session = manifest.sessions[mapping.logicalSessionId]
          assert(session, 'A local mapping points to a missing synced session', 'session-not-found', 422)
          if (session.workspaceId !== logicalWorkspace.id) {
            session.workspaceId = logicalWorkspace.id
            session.updatedAt = this.now()
          }
        }
        const events = Array.isArray(native.events) ? native.events : []
        const inferred = extractTitle(events)
        const observedTitle = (typeof native.title === 'string' && native.title.trim() ? native.title.trim() : inferred).slice(0, 200)
        if (mapping.nativeTitle === undefined) {
          mapping.nativeTitle = observedTitle
          if (newMapping && observedTitle) session.title = observedTitle
          else if (!session.title && observedTitle) session.title = observedTitle
        } else if (observedTitle && observedTitle !== mapping.nativeTitle) {
          // Only a native title differing from the last recorded local baseline
          // is a user edit. A remote title change that could not yet be applied
          // to the native copy must not be overwritten by that stale local copy.
          session.title = observedTitle
          mapping.nativeTitle = observedTitle
        }
        session.pinned = !!native.pinned
        session.archived = !!native.archived
        session.updatedAt = this.now()
        const boundary = completePrefixLength(events)
        const oldHead = mapping.headId ?? null
        const oldMeta = oldHead ? session.packs?.[oldHead] : null
        const start = oldMeta ? oldMeta.seqEnd + 1 : 0
        if (boundary <= start) continue
        for (let i = 0; i < boundary; i += 1) assert(events[i]?.seq === i, 'Session events are not contiguous from seq 0', 'non-contiguous-events', 422)
        assert(events[boundary - 1]?.type === 'turn/end', 'Only completed turns can be packaged', 'incomplete-turn', 409)
        if (oldHead) {
          if (session.mainHead !== oldHead) throw error('The local copy is not the selected main branch; select it before continuing', 'not-main-branch', 409)
        } else if (session.mainHead) {
          throw error('This local copy has no recorded parent for the selected main branch', 'mapping-parent-missing', 409)
        }
        const slice = events.slice(start, boundary)
        const blobRefs = [...new Set(collectAttachmentRefs(slice).map(attachmentDigest))].sort()
        const pack = {
          version: FORMAT_VERSION, sessionId: session.id, parentId: oldHead,
          seqStart: start, seqEnd: boundary - 1, createdAt: this.now(), createdBy: this.state.deviceId,
          dshVersion: native.dshVersion ?? this.dshVersion, sessionFormatVersion: native.formatVersion ?? null,
          blobRefs, events: slice,
        }
        const id = packId(pack)
        pack.id = id
        await this._writePack(destination.id, pack)
        assert(!session.packs[id] || canonical(session.packs[id]) === canonical({
          id, sessionId: session.id, parentId: oldHead, seqStart: start, seqEnd: boundary - 1, eventCount: boundary - start,
          createdAt: pack.createdAt, createdBy: this.state.deviceId, dshVersion: pack.dshVersion, sessionFormatVersion: pack.sessionFormatVersion,
          blobRefs,
        }), 'A pack id collision was detected', 'pack-collision', 409)
        session.packs[id] = {
          id, sessionId: session.id, parentId: oldHead, seqStart: start, seqEnd: boundary - 1, eventCount: boundary - start,
          createdAt: pack.createdAt, createdBy: this.state.deviceId, dshVersion: pack.dshVersion, sessionFormatVersion: pack.sessionFormatVersion,
          blobRefs,
        }
        mapping.headId = id
        mapping.updatedAt = this.now()
        session.mainHead = id
        session.heads = normalizeHeads(session, [...session.heads, id])
        newPacks += 1
        capturedSessions += 1
      }
      if (newPacks) manifest.updatedAt = this.now()
      await this._saveState()
      return { logicalWorkspaceId: logicalWorkspace.id, newPacks, capturedSessions }
    })
  }

  async eventsForHead(destinationId, logicalSessionId, headId) {
    const destination = this._destination(destinationId)
    const session = destination.manifest?.sessions?.[logicalSessionId]
    assert(session, 'Synced session was not found', 'session-not-found', 404)
    assert(headId && session.packs[headId], 'Synced branch head was not found', 'pack-not-found', 404)
    const chain = []
    let cursor = headId
    const seen = new Set()
    while (cursor) {
      assert(!seen.has(cursor), 'A pack cycle was detected', 'pack-cycle', 422)
      seen.add(cursor)
      const meta = session.packs[cursor]
      assert(meta, 'A pack is missing from the manifest', 'pack-not-found', 422)
      chain.push(await this._readPack(destinationId, cursor))
      cursor = meta.parentId
    }
    chain.reverse()
    let expected = 0
    const events = []
    const usedBlobs = new Set()
    for (const pack of chain) {
      assert(pack.seqStart === expected, 'A session branch has a sequence gap', 'sequence-gap', 422)
      for (const event of pack.events) {
        assert(event.seq === expected, 'A session branch has a sequence gap', 'sequence-gap', 422)
        events.push(event)
        expected += 1
      }
      for (const hash of pack.blobRefs ?? []) usedBlobs.add(hash)
    }
    return { events, usedBlobs: [...usedBlobs].sort() }
  }

  async resolveConflict(destinationId, sessionId, chosenHead) {
    return await this._exclusive(async () => {
      const destination = this._destination(destinationId)
      const conflict = destination.conflicts.find(item => item.sessionId === sessionId)
      assert(conflict, 'This session has no unresolved fork', 'conflict-not-found', 404)
      const session = destination.manifest?.sessions?.[sessionId]
      assert(session && session.packs[chosenHead], 'Chosen branch was not found', 'pack-not-found', 404)
      assert(session.heads.includes(chosenHead), 'Chosen head is not a current branch of this session', 'not-a-branch', 409)
      session.mainHead = chosenHead
      session.updatedAt = this.now()
      destination.conflicts = destination.conflicts.filter(item => item.sessionId !== sessionId)
      destination.undo = []
      await this._saveState()
      return { sessionId, mainHead: chosenHead }
    })
  }

  async resolveTitleConflict(destinationId, sessionId, choice) {
    return await this._exclusive(async () => {
      const destination = this._destination(destinationId)
      const conflict = (destination.titleConflicts ?? []).find(item => item.sessionId === sessionId)
      assert(conflict, 'This conversation has no unresolved title conflict', 'title-conflict-not-found', 404)
      assert(choice === 'local' || choice === 'remote', 'Choose either the local or the remote title.', 'invalid-title-choice', 400)
      const session = destination.manifest?.sessions?.[sessionId]
      assert(session, 'The conversation was not found', 'session-not-found', 404)
      session.title = choice === 'remote' ? conflict.remoteTitle : conflict.localTitle
      session.updatedAt = this.now()
      destination.titleConflicts = destination.titleConflicts.filter(item => item.sessionId !== sessionId)
      await this._saveState()
      return { sessionId, choice, title: session.title }
    })
  }

  _spaceConfig(destination, salt, name) {
    return {
      format: FORMAT_VERSION, kind: 'dsh-session-sync-space', spaceId: destination.spaceId, name,
      createdAt: destination.createdAt, cipher: 'aes-256-gcm', kdf: publicKdf(salt),
    }
  }

  async _readRemoteHeader(transport, revision, destination) {
    const config = JSON.parse((await transport.readFile(revision, 'space.json')).toString('utf8'))
    assert([LEGACY_FORMAT_VERSION, FORMAT_VERSION].includes(config?.format) && config?.kind === 'dsh-session-sync-space', 'The repository is not a supported session sync space', 'unsupported-format', 422)
    assert(config.kdf?.name === 'scrypt' && config.kdf.N === 16384 && config.kdf.r === 8 && config.kdf.p === 1 && config.kdf.keyBytes === 32, 'Unsupported passphrase derivation settings', 'unsupported-format', 422)
    const passphrase = await this.credentials.getPassphrase(destination.id)
    assert(passphrase, 'The sync passphrase is not configured for this destination', 'passphrase-missing', 401)
    let key
    try { key = await deriveKey(passphrase, config.kdf.salt) }
    catch (cause) { if (cause?.code === 'weak-passphrase') throw error('The stored sync passphrase is too short', 'weak-passphrase', 422); throw cause }
    if (await transport.exists(revision, 'root.enc')) {
      const rootBytes = await transport.readFile(revision, 'root.enc')
      const root = open(key, decodeEnvelope(rootBytes), 'root-v2')
      assert(root?.version === 2 && root.kind === 'root', 'Unsupported sync root version', 'unsupported-format', 422)
      assert(root.spaceId === config.spaceId, 'The sync root belongs to another space', 'invalid-root', 422)
      const actualTree = await transport.treeWithout(revision, 'root.enc')
      assert(root.contentTree === actualTree, 'The sync root does not authenticate this content tree', 'invalid-root', 422)
      const parents = await transport.commitParents(revision)
      assert((root.parentCommit ?? null) === (parents[0] ?? null), 'The sync root does not match the Git parent', 'invalid-root', 422)
      if (parents[0] && await transport.exists(parents[0], 'root.enc')) {
        assert(root.previousRootDigest === sha256(await transport.readFile(parents[0], 'root.enc')),
          'The sync root does not authenticate the previous root', 'invalid-root', 422)
      } else {
        assert(root.previousRootDigest === null, 'A first sync root cannot claim a previous root', 'invalid-root', 422)
      }
      const files = await transport.listFiles(revision)
      const txFiles = files.filter(path => /^tx\/[^/]+\.enc$/.test(path)).sort()
      assert(txFiles.length === root.generation && root.transaction === txFiles.at(-1), 'The sync transaction chain is inconsistent', 'invalid-root', 422)
      return {
        config, key, version: 2, root, rootDigest: sha256(rootBytes), txFiles,
      }
    }
    const manifest = validateManifest(open(key, decodeEnvelope(await transport.readFile(revision, 'manifest.enc')), 'manifest'))
    return { config, key, version: 1, manifest }
  }

  async _readRemoteManifest(transport, revision, destination, header) {
    if (header.version === 1) return header.manifest
    const prefix = destination.base ? (destination.appliedTx ?? []) : []
    assert(header.txFiles.length >= prefix.length && prefix.every((path, index) => path === header.txFiles[index]),
      'The destination transaction history does not match the remote', 'invalid-root', 422)
    let manifest = destination.base ? clone(destination.base) : emptyManifest(header.config.spaceId, header.config.name)
    manifest = ensureSharedManifest(manifest)
    for (let index = prefix.length; index < header.txFiles.length; index += 1) {
      const path = header.txFiles[index]
      const envelope = decodeEnvelope(await transport.readFile(revision, path))
      const tx = open(header.key, envelope, `transaction:${path}`)
      assert(tx?.version === 2 && tx.generation === index + 1, 'The sync transaction has an invalid sequence', 'invalid-transaction', 422)
      manifest = applyTransaction(manifest, tx)
    }
    validateManifest(manifest)
    return manifest
  }

  async _prepareBlobs(destination, manifest, key, baseManifest) {
    const existing = new Set(Object.keys(baseManifest?.blobs ?? {}))
    const needed = new Map()
    const basePacks = new Set(Object.values(baseManifest?.sessions ?? {}).flatMap(session => Object.keys(session.packs ?? {})))
    for (const session of Object.values(manifest.sessions)) {
      for (const [id, meta] of Object.entries(session.packs)) {
        if (basePacks.has(id)) continue
        const pack = await this._readPack(destination.id, id)
        for (const ref of collectAttachmentRefs(pack.events)) needed.set(attachmentDigest(ref), ref)
      }
    }
    const files = new Map()
    let newBytes = 0
    for (const [hash, ref] of needed) {
      if (existing.has(hash)) continue
      assert(this.attachments?.open, 'Attachment storage is unavailable; refusing to publish a conversation with unreadable attachments.', 'attachments-unavailable', 503)
      const blobKey = this.makeId().replace(/-/g, '') + this.makeId().replace(/-/g, '').slice(0, 8)
      const outDir = join(this.root, 'blob-temp', destination.id, blobKey)
      const source = await this.attachments.open(ref)
      const result = await encryptAttachmentToDirectory({ source, key, blobKey, outDir, expectedHash: hash })
      manifest.blobs[hash] = {
        hash, key: result.key, size: result.size, chunkCount: result.chunkCount, chunkSize: result.chunkSize,
      }
      files.set(hash, result.files)
      newBytes += result.size
    }
    // Also retain descriptors that a previous interrupted upload already built.
    for (const [hash, entry] of Object.entries(manifest.blobs)) {
      if (files.has(hash) || existing.has(hash)) continue
      const dir = join(this.root, 'blob-temp', destination.id, entry.key)
      const built = []
      try {
        for (let index = 0; index < entry.chunkCount; index += 1) built.push({ index, path: join(dir, `${index}.bin`) })
        await Promise.all(built.map(item => stat(item.path)))
        files.set(hash, built)
      } catch { /* rebuilt when still referenced by a new pack */ }
    }
    return { files, newBytes }
  }

  async _publishV2(transport, destination, key, manifest, parentRevision, previous, generation, ops, blobFiles) {
    const txId = this.makeId()
    const txPath = `tx/${String(generation).padStart(12, '0')}-${txId}.enc`
    const tx = { version: 2, id: txId, generation, parentCommit: parentRevision ?? null, ops }
    const files = {
      'space.json': Buffer.from(`${JSON.stringify(this._spaceConfig(destination, destination.salt, manifest.name))}\n`, 'utf8'),
    }
    for (const session of Object.values(manifest.sessions)) {
      for (const id of Object.keys(session.packs)) {
        const packPath = `packs/${id}.enc`
        if (files[packPath]) continue
        const pack = await this._readPack(destination.id, id)
        files[packPath] = encodeEnvelope(sealImmutable(key, pack, `pack:${id}`))
      }
    }
    for (const [hash, chunks] of blobFiles) {
      const entry = manifest.blobs[hash]
      for (const chunk of chunks) files[`blobs/${entry.key}/${chunk.index}.bin`] = { path: chunk.path }
    }
    files[txPath] = encodeEnvelope(seal(key, tx, `transaction:${txPath}`))
    const rootPlain = {
      version: 2, kind: 'root', spaceId: destination.spaceId, generation,
      parentCommit: parentRevision ?? null, previousRootDigest: previous?.rootDigest ?? null,
      transaction: txPath, createdAt: this.now(),
    }
    const committed = await transport.commitSnapshotV2(
      parentRevision, files, ['root.enc', 'manifest.enc'], 'Session sync snapshot',
      async contentTree => {
        rootPlain.contentTree = contentTree
        return encodeEnvelope(seal(key, rootPlain, 'root-v2'))
      },
    )
    await transport.push(committed.commit)
    return {
      commit: committed.commit, txPath, generation, rootDigest: sha256(committed.rootBytes), newBytes: blobFiles.size,
    }
  }

  async upload(destinationId) {
    return await this._exclusive(async () => {
      const destination = this._destination(destinationId)
      assert(destination.manifest, 'There is no bound local workspace to upload', 'nothing-to-upload', 409)
      assert(destination.conflicts.length === 0, 'Choose a main branch for every fork before uploading', 'conflict-unresolved', 409)
      assert((destination.titleConflicts ?? []).length === 0, 'Resolve the two different local titles before uploading.', 'title-conflict-unresolved', 409)
      const transport = await this._transport(destination)
      const remoteRevision = await transport.fetch()
      if (!remoteRevision) {
        assert(!destination.lastRemoteRev && !destination.base, 'The remote sync history disappeared; refusing to replace it', 'remote-disappeared', 409)
        const passphrase = await this.credentials.getPassphrase(destination.id)
        assert(passphrase, 'The sync passphrase is not configured for this destination', 'passphrase-missing', 401)
        destination.spaceId ??= this.makeId()
        destination.salt ??= newSalt()
        const key = await deriveKey(passphrase, destination.salt)
        destination.manifest.spaceId = destination.spaceId
        destination.manifest.name = destination.name
        destination.manifest.updatedAt = this.now()
        ensureSharedManifest(destination.manifest)
        const prepared = await this._prepareBlobs(destination, destination.manifest, key, null)
        const ops = diffManifest(null, destination.manifest)
        const published = await this._publishV2(transport, destination, key, destination.manifest, null, null, 1, ops, prepared.files)
        destination.lastRemoteRev = published.commit
        destination.base = clone(destination.manifest)
        destination.appliedTx = [published.txPath]
        destination.appliedGeneration = published.generation
        destination.undo = []
        destination.lastSyncAt = this.now()
        destination.lastResult = { action: 'upload', ok: true, at: destination.lastSyncAt, createdRemote: true, newAttachmentBytes: prepared.newBytes }
        await this._saveState()
        return { ok: true, createdRemote: true, commit: published.commit, uploadedPacks: Object.values(destination.manifest.sessions).reduce((n, s) => n + Object.keys(s.packs).length, 0), newAttachmentBytes: prepared.newBytes }
      }
      assert(destination.base && destination.lastRemoteRev, 'This repository already has synced data. Download it before uploading local changes.', 'download-required', 409)
      if (remoteRevision !== destination.lastRemoteRev) {
        throw error('The remote has new progress. Download it before uploading.', 'download-required', 409)
      }
      if (manifestFingerprint(destination.manifest) === manifestFingerprint(destination.base)) {
        return { ok: true, uploadedPacks: 0, commit: remoteRevision, unchanged: true }
      }
      const header = await this._readRemoteHeader(transport, remoteRevision, destination)
      assert(destination.spaceId === header.config.spaceId && destination.salt === header.config.kdf.salt, 'The destination belongs to a different sync space', 'different-space', 409)
      if (header.version === 2) {
        assert(destination.appliedGeneration === header.root.generation, 'The local transaction cursor does not match the remote root', 'download-required', 409)
      }
      destination.manifest.spaceId = header.config.spaceId
      destination.manifest.updatedAt = this.now()
      const newPacks = Object.values(destination.manifest.sessions).reduce((n, session) => {
        return n + Object.keys(session.packs).filter(id => !destination.base.sessions[session.id]?.packs?.[id]).length
      }, 0)
      const migration = header.version === 1
      const ops = diffManifest(migration ? null : destination.base, destination.manifest)
      const prepared = await this._prepareBlobs(destination, destination.manifest, header.key, migration ? null : destination.base)
      const generation = header.version === 2 ? header.root.generation + 1 : 1
      const published = await this._publishV2(
        transport, destination, header.key, destination.manifest, remoteRevision,
        header.version === 2 ? header : null, generation, ops, prepared.files,
      )
      destination.lastRemoteRev = published.commit
      destination.base = clone(destination.manifest)
      destination.appliedTx = header.version === 2 ? [...header.txFiles, published.txPath] : [published.txPath]
      destination.appliedGeneration = generation
      destination.undo = []
      destination.lastSyncAt = this.now()
      destination.lastResult = { action: 'upload', ok: true, at: destination.lastSyncAt, uploadedPacks: newPacks, newAttachmentBytes: prepared.newBytes }
      await this._saveState()
      await rm(join(this.root, 'blob-temp', destination.id), { recursive: true, force: true }).catch(() => {})
      return { ok: true, commit: published.commit, uploadedPacks: newPacks, newAttachmentBytes: prepared.newBytes }
    })
  }

  _mergeManifest(base, local, remote) {
    const result = clone(local ?? emptyManifest(remote.spaceId, remote.name))
    result.spaceId = remote.spaceId
    result.name = remote.name
    result.createdAt = remote.createdAt
    result.updatedAt = this.now()
    result.workspaces ??= {}
    result.sessions ??= {}
    result.blobs = { ...(remote.blobs ?? {}), ...(local?.blobs ?? {}) }
    for (const [id, remoteWorkspace] of Object.entries(remote.workspaces)) {
      const b = base?.workspaces?.[id]
      const l = local?.workspaces?.[id]
      if (!l) { result.workspaces[id] = clone(remoteWorkspace); continue }
      const lc = workspaceFingerprint(l) !== workspaceFingerprint(b)
      const rc = workspaceFingerprint(remoteWorkspace) !== workspaceFingerprint(b)
      if (!rc) continue
      if (!lc) { result.workspaces[id] = clone(remoteWorkspace); continue }
      const merged = clone(l)
      for (const key of ['title', 'order']) {
        if (!Object.is(l[key], b?.[key]) && Object.is(remoteWorkspace[key], b?.[key])) merged[key] = l[key]
        else if (Object.is(l[key], b?.[key])) merged[key] = remoteWorkspace[key]
        // Both changed differently: local wins and the pending local value is uploaded.
      }
      merged.updatedAt = this.now()
      result.workspaces[id] = merged
    }
    const divergent = new Map()
    const resolvedSessions = new Set()
    const titleConflicts = new Map()
    for (const [id, remoteSession] of Object.entries(remote.sessions)) {
      const b = base?.sessions?.[id]
      const l = local?.sessions?.[id]
      if (!l) { result.sessions[id] = clone(remoteSession); continue }
      const localLogChanged = logFingerprint(l) !== logFingerprint(b)
      const remoteLogChanged = logFingerprint(remoteSession) !== logFingerprint(b)
      const localMetaChanged = metaFingerprint(l) !== metaFingerprint(b)
      const remoteMetaChanged = metaFingerprint(remoteSession) !== metaFingerprint(b)
      if (!remoteLogChanged && !remoteMetaChanged) continue
      const merged = clone(l)
      merged.packs = { ...l.packs }
      for (const [packIdValue, meta] of Object.entries(remoteSession.packs)) merged.packs[packIdValue] ??= clone(meta)
      merged.heads = normalizeHeads(merged, [...l.heads, ...remoteSession.heads])
      const localMoved = l.workspaceId !== b?.workspaceId
      const remoteMoved = remoteSession.workspaceId !== b?.workspaceId
      if (remoteMoved && !localMoved) merged.workspaceId = remoteSession.workspaceId
      else if (localMoved) merged.workspaceId = l.workspaceId
      for (const key of ['title', 'pinned', 'archived']) {
        const lc = !Object.is(l[key], b?.[key])
        const rc = !Object.is(remoteSession[key], b?.[key])
        if (key === 'title' && lc && rc && l[key] !== remoteSession[key]) {
          merged.title = l.title
          titleConflicts.set(id, {
            baseTitle: b?.title ?? '', localTitle: l.title ?? '', remoteTitle: remoteSession.title ?? '',
          })
        } else if (rc && !lc) merged[key] = remoteSession[key]
        else if (lc) merged[key] = l[key]
      }
      merged.updatedAt = this.now()
      if (!localLogChanged) {
        merged.mainHead = remoteSession.mainHead
        merged.heads = normalizeHeads(merged, [...l.heads, ...remoteSession.heads])
      } else if (!remoteLogChanged) {
        merged.mainHead = l.mainHead
      } else if (l.mainHead === remoteSession.mainHead) {
        merged.mainHead = l.mainHead
      } else if (remoteSession.heads.includes(l.mainHead) || remoteSession.mainHead === l.mainHead) {
        merged.mainHead = remoteSession.mainHead
        resolvedSessions.add(id)
      } else if (l.heads.includes(remoteSession.mainHead)) {
        merged.mainHead = l.mainHead
        resolvedSessions.add(id)
      } else if (isAncestor(merged, l.mainHead, remoteSession.mainHead)) {
        merged.mainHead = remoteSession.mainHead
      } else if (isAncestor(merged, remoteSession.mainHead, l.mainHead)) {
        merged.mainHead = l.mainHead
      } else {
        merged.mainHead = l.mainHead
        divergent.set(id, { baseHead: b?.mainHead ?? null, localHead: l.mainHead, remoteHead: remoteSession.mainHead })
      }
      merged.heads = normalizeHeads(merged, [...merged.heads, ...(merged.mainHead ? [merged.mainHead] : [])])
      result.sessions[id] = merged
    }
    return { manifest: result, divergent, resolvedSessions, titleConflicts }
  }

  async download(destinationId) {
    return await this._exclusive(async () => {
      const destination = this._destination(destinationId)
      const transport = await this._transport(destination)
      const remoteRevision = await transport.fetch()
      if (!remoteRevision) throw error('The repository has no sync data yet. Upload the first machine to initialize it.', 'remote-empty', 404)
      const header = await this._readRemoteHeader(transport, remoteRevision, destination)
      if (destination.spaceId && destination.spaceId !== header.config.spaceId) {
        throw error('That repository holds a different sync space. Add it as a separate destination.', 'different-space', 409)
      }
      if (destination.lastRemoteRev && destination.lastRemoteRev !== remoteRevision) {
        assert(await transport.isAncestor(destination.lastRemoteRev, remoteRevision),
          'The remote history was rewritten or rolled back. Refusing to merge it automatically.', 'remote-rewritten', 409)
      }
      if (destination.lastRemoteRev === remoteRevision && destination.base) {
        return {
          ok: true, unchanged: true, commit: remoteRevision, conflicts: clone(destination.conflicts),
          remoteManifest: clone(destination.base),
        }
      }
      const remoteManifest = await this._readRemoteManifest(transport, remoteRevision, destination, header)
      ensureSharedManifest(remoteManifest)
      remoteManifest.version = FORMAT_VERSION
      if (header.version === 2 && destination.appliedGeneration > header.root.generation) {
        throw error('The remote root is older than the last applied version.', 'remote-rewritten', 409)
      }
      let verifiedBlobs = 0
      if (header.version === 2) {
        for (const [hash, entry] of Object.entries(remoteManifest.blobs ?? {})) {
          if (destination.base?.blobs?.[hash]) continue
          await this._verifyRemoteBlob(transport, remoteRevision, header.key, entry)
          verifiedBlobs += 1
        }
      }
      const newPacks = []
      for (const session of Object.values(remoteManifest.sessions)) {
        for (const [id, meta] of Object.entries(session.packs)) {
          assert(meta.id === id && meta.sessionId === session.id, 'A remote pack index is inconsistent', 'invalid-manifest', 422)
          try { await stat(this._packPath(destination.id, id)); continue } catch (cause) { if (cause.code !== 'ENOENT') throw cause }
          let envelope
          try { envelope = decodeEnvelope(await transport.readFile(remoteRevision, `packs/${id}.enc`)) }
          catch (cause) { throw error(`Remote pack ${id} could not be read`, 'pack-missing', 422, { cause: cause.message }) }
          const pack = open(header.key, envelope, `pack:${id}`)
          assert(pack?.id === id && pack.sessionId === session.id && packId(pack) === id, 'A remote pack failed its integrity check', 'pack-corrupt', 422)
          assert([LEGACY_FORMAT_VERSION, FORMAT_VERSION].includes(pack.version) && Array.isArray(pack.events) && Number.isInteger(pack.seqStart) && Number.isInteger(pack.seqEnd), 'A remote pack is malformed', 'invalid-pack', 422)
          newPacks.push(pack)
        }
      }
      for (const pack of newPacks) await this._writePack(destination.id, pack)
      const firstJoin = !destination.salt || !destination.lastRemoteRev
      const mergedResult = firstJoin && !destination.manifest
        ? { manifest: clone(remoteManifest), divergent: new Map(), resolvedSessions: new Set(), titleConflicts: new Map() }
        : this._mergeManifest(destination.base, destination.manifest, remoteManifest)
      const prior = new Map((destination.conflicts ?? []).map(item => [item.sessionId, item]))
      for (const id of mergedResult.resolvedSessions) prior.delete(id)
      for (const [id, info] of mergedResult.divergent) {
        const existing = prior.get(id)
        prior.set(id, newConflict(id, info.baseHead, info.localHead, info.remoteHead, remoteRevision))
        if (existing && canonical(existing.candidates) === canonical([info.localHead, info.remoteHead].filter(Boolean))) {
          // Keep the stable conflict id while its heads are unchanged.
          prior.set(id, { ...existing, remoteRevision })
        }
      }
      const priorTitles = new Map((destination.titleConflicts ?? []).map(item => [item.sessionId, item]))
      for (const [id, existing] of [...priorTitles]) {
        const remoteTitle = remoteManifest.sessions[id]?.title
        const chosenTitle = mergedResult.manifest.sessions[id]?.title
        if (remoteTitle === undefined || chosenTitle === undefined || remoteTitle === chosenTitle) priorTitles.delete(id)
        else existing.remoteTitle = remoteTitle
      }
      for (const [id, info] of mergedResult.titleConflicts ?? []) {
        const existing = priorTitles.get(id)
        priorTitles.set(id, {
          ...(existing ?? { id: newId(), sessionId: id, detectedAt: this.now() }),
          baseTitle: info.baseTitle, localTitle: info.localTitle, remoteTitle: info.remoteTitle, remoteRevision,
        })
      }
      destination.spaceId = header.config.spaceId
      destination.salt = header.config.kdf.salt
      destination.base = clone(remoteManifest)
      destination.manifest = mergedResult.manifest
      destination.lastRemoteRev = remoteRevision
      if (header.version === 2) {
        destination.appliedTx = [...header.txFiles]
        destination.appliedGeneration = header.root.generation
      }
      destination.undo = []
      destination.lastSyncAt = this.now()
      destination.conflicts = [...prior.values()]
      destination.titleConflicts = [...priorTitles.values()]
      destination.lastResult = {
        action: 'download', ok: true, at: destination.lastSyncAt, downloadedPacks: newPacks.length,
        verifiedBlobs, conflicts: destination.conflicts.length, unchanged: false,
      }
      await this._saveState()
      return {
        ok: true, commit: remoteRevision, downloadedPacks: newPacks.length,
        verifiedBlobs, conflicts: clone(destination.conflicts), remoteManifest: clone(remoteManifest),
        titleConflicts: clone(destination.titleConflicts),
        manifest: clone(destination.manifest),
      }
    })
  }

  async _verifyRemoteBlob(transport, revision, key, entry) {
    const digest = createHash('sha256')
    let total = 0
    for (let index = 0; index < entry.chunkCount; index += 1) {
      const ciphertext = await transport.readFile(revision, `blobs/${entry.key}/${index}.bin`)
      const plaintext = decryptBlobChunk(key, entry.key, index, ciphertext)
      digest.update(plaintext)
      total += plaintext.length
    }
    assert(total === entry.size && digest.digest('hex') === entry.hash, 'A downloaded attachment failed its content hash check.', 'blob-corrupt', 422)
  }

  async *blobStream(destinationId, hash) {
    const destination = this._destination(destinationId)
    const entry = destination.manifest?.blobs?.[hash]
    assert(entry, 'The requested attachment object was not found in this sync space.', 'blob-not-found', 404)
    const passphrase = await this.credentials.getPassphrase(destination.id)
    assert(passphrase, 'The sync passphrase is not configured for this destination', 'passphrase-missing', 401)
    const key = await deriveKey(passphrase, destination.salt)
    const transport = await this._transport(destination)
    for (let index = 0; index < entry.chunkCount; index += 1) {
      const ciphertext = await transport.readFile(destination.lastRemoteRev, `blobs/${entry.key}/${index}.bin`)
      yield decryptBlobChunk(key, entry.key, index, ciphertext)
    }
  }

  async beginUndo(destinationId, entry) {
    return await this._exclusive(async () => {
      const destination = this._destination(destinationId)
      const record = {
        id: this.makeId(), kind: entry.kind, createdAt: this.now(), status: 'pending',
        summary: clone(entry.summary), before: clone(entry.before), effects: {},
      }
      destination.undo ??= []
      destination.undo.push(record)
      if (destination.undo.length > 20) destination.undo.splice(0, destination.undo.length - 20)
      await this._saveState()
      return clone(record)
    })
  }

  async finishUndo(destinationId, undoId, effects) {
    return await this._exclusive(async () => {
      const destination = this._destination(destinationId)
      const record = destination.undo?.find(item => item.id === undoId)
      assert(record, 'The pending local operation was not found', 'undo-not-found', 404)
      record.status = 'done'
      record.effects = clone(effects ?? {})
      await this._saveState()
      return clone(record)
    })
  }

  async discardUndo(destinationId, undoId, reason = '') {
    return await this._exclusive(async () => {
      const destination = this._destination(destinationId)
      destination.undo = (destination.undo ?? []).filter(item => item.id !== undoId)
      await this._saveState()
      return { id: undoId, discarded: true, reason }
    })
  }

  async latestUndo(destinationId) {
    const destination = this._destination(destinationId)
    return clone((destination.undo ?? []).filter(item => item.status === 'done').at(-1) ?? null)
  }

  async restoreUndo(destinationId, undoId) {
    return await this._exclusive(async () => {
      const destination = this._destination(destinationId)
      const record = destination.undo?.find(item => item.id === undoId && item.status === 'done')
      assert(record, 'The local operation to undo was not found', 'undo-not-found', 404)
      destination.bindings = clone(record.before.bindings)
      destination.localSessions = clone(record.before.localSessions)
      destination.undo = destination.undo.filter(item => item.id !== undoId)
      await this._saveState()
      return { undone: record.id, kind: record.kind, summary: clone(record.summary) }
    })
  }

  async recordResult(destinationId, result) {
    await this._exclusive(async () => {
      const destination = this._destination(destinationId)
      destination.lastResult = { ...result, at: this.now() }
      await this._saveState()
    })
  }

  async workspaceForLocal(destinationId, localWorkspaceId) {
    const destination = this._destination(destinationId)
    return Object.entries(destination.bindings ?? {}).find(([, binding]) => binding.localWorkspaceId === localWorkspaceId)?.[0] ?? null
  }

  async localCopyFor(destinationId, localSessionId) {
    const destination = this._destination(destinationId)
    return clone(destination.localSessions?.[localSessionId] ?? null)
  }
}

export const _internal = { manifestFingerprint, normalizeHeads, isAncestor, packId, emptyManifest, metaFingerprint, workspaceFingerprint }
