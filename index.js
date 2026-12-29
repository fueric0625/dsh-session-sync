/** Host half of Session sync: manual, encrypted, fork-preserving Git handoff. */
import { randomUUID } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { SessionSyncEngine } from './lib/engine.js'
import { WorkspaceIndexStore } from './lib/workspace-index.js'
import { assert, attachmentDigest, collectAttachmentRefs, completePrefixLength, error, extractTitle } from './lib/util.js'

export const inject = ['webServer', 'credentials', 'sessionPersistence', 'sessionData', 'workspaceRegistry', 'agents', 'attachments', 'sessionController']

const API_PREFIX = '/session-sync/api'
const SCOPE = 'dsh-session-sync'

function hasAttachmentRefs(events) {
  const stack = [...events]
  while (stack.length) {
    const value = stack.pop()
    if (!value || typeof value !== 'object') continue
    if (typeof value.attachmentId === 'string' || value.type === 'image' || value.type === 'file') return true
    if (Array.isArray(value)) stack.push(...value)
    else for (const child of Object.values(value)) if (child && typeof child === 'object') stack.push(child)
  }
  return false
}

function extractSafeTitle(events) {
  return extractTitle(events).slice(0, 120)
}

function json(res, status, body) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(body))
}

async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 2 * 1024 * 1024) throw error('Request body is too large', 'body-too-large', 413)
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (!text) return {}
  try { return JSON.parse(text) } catch { throw error('Request body must be valid JSON', 'invalid-json') }
}

function credentialAdapter(ctx) {
  // Credential records use exactly one owner prefix followed by one id.
  // The kind is folded into the id; a second slash is rejected when the
  // credentials provider reloads from disk.
  const key = (kind, id) => `${SCOPE}/${kind}-${id}`
  return {
    async setToken(id, token) {
      await ctx.credentials.modifyRecord(key('connection', id), async () => ({ kind: 'grant', payload: { token } }))
    },
    async getToken(id) {
      const record = await ctx.credentials.readRecord(key('connection', id))
      return record?.kind === 'grant' ? record.payload?.token : undefined
    },
    async hasToken(id) {
      return (await ctx.credentials.describeRecord(key('connection', id)))?.configured === true
    },
    async setPassphrase(id, passphrase) {
      await ctx.credentials.modifyRecord(key('destination', id), async () => ({ kind: 'grant', payload: { passphrase } }))
    },
    async getPassphrase(id) {
      const record = await ctx.credentials.readRecord(key('destination', id))
      return record?.kind === 'grant' ? record.payload?.passphrase : undefined
    },
    async hasPassphrase(id) {
      return (await ctx.credentials.describeRecord(key('destination', id)))?.configured === true
    },
  }
}

function dataRoot() {
  const home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  return join(home, 'data', 'session-sync')
}

function createHost(ctx, engine, workspaceIndex = null) {
  let operationQueue = Promise.resolve()
  const serial = operation => {
    const current = operationQueue.then(operation, operation)
    operationQueue = current.catch(() => {})
    return current
  }
  // DSH 0.4 moved a workspace's directory into its default environment.
  const workspacePath = workspace => ctx.workspaceRegistry.environments.mainDirectory(workspace.defaultEnvironmentId)

  const nativeWorkspaces = () => {
    const archived = new Set(ctx.workspaceRegistry.archivedSessionIds ?? [])
    const pinned = new Set(ctx.workspaceRegistry.pinnedSessionIds ?? [])
    return ctx.workspaceRegistry.list().map(workspace => {
      const accounts = workspace.getSessionHeaders?.().map(header => header.id) ?? []
      return {
        id: workspace.id, title: workspace.title, path: workspacePath(workspace), status: 'recorded',
        sessionCount: accounts.length,
        sessions: accounts.map(id => ({ id, archived: archived.has(id), pinned: pinned.has(id) })),
        archived, pinned,
      }
    })
  }

  const localWorkspaceList = () => nativeWorkspaces().map(({ archived, pinned, sessions, ...workspace }) => {
    const workspaceEntity = ctx.workspaceRegistry.get(workspace.id)
    const eligible = new Set((workspaceEntity?.getSessionHeaders?.() ?? [])
      .filter(header => !header.origin && !header.delegationDepth)
      .map(header => header.id))
    return { ...workspace, sessions: sessions.filter(session => eligible.has(session.id)), sessionCount: eligible.size }
  })

  const readNativeSession = async (sessionId) => {
    const snapshot = await ctx.sessionPersistence.stat(sessionId)
    if (!snapshot || snapshot.formatStatus === 'migration-required') return null
    const handle = await ctx.sessionPersistence.open(sessionId, 'read')
    try {
      const result = snapshot.eventCount === undefined ? await handle.read(0) : await handle.read(0, snapshot.eventCount)
      return {
        events: result.events,
        formatVersion: handle.header?.version ?? snapshot.header?.version ?? null,
        createdAt: handle.header?.createdAt ?? snapshot.header?.createdAt ?? Date.now(),
        cwd: handle.header?.cwd ?? snapshot.header?.cwd,
      }
    } finally {
      await handle.close()
    }
  }

  const renameNativeSession = async (localSessionId, title) => {
    const before = await readNativeSession(localSessionId)
    if (!before) throw error('The local conversation copy is missing.', 'session-not-found', 404)
    const currentTitle = extractTitle(before.events)
    if (currentTitle === title) return { changed: false, title: currentTitle }
    assert(ctx.sessionController?.rename, 'The DSH session controller cannot rename this local copy.', 'rename-unavailable', 503)
    const renamed = await ctx.sessionController.rename({ sessionId: localSessionId, title })
    // rename() appends to the live Session immediately; flush makes that event
    // visible to the persistence reader before we update the sync baseline.
    await ctx.sessionPersistence.flush?.()
    const after = await readNativeSession(localSessionId)
    const observed = extractTitle(after?.events ?? [])
    const accepted = renamed?.title ?? title
    assert(observed === accepted || observed === title, `The local conversation title did not accept “${title}” (accepted: ${JSON.stringify(accepted)}, observed: ${JSON.stringify(observed)}).`, 'rename-failed', 422)
    return { changed: true, title: accepted }
  }

  const importAttachments = async (destinationId, events) => {
    const refs = collectAttachmentRefs(events)
    if (refs.length === 0) return events
    const replacements = new Map()
    const savedFiles = new Set()
    for (const ref of refs) {
      const hash = attachmentDigest(ref)
      if (typeof ref.mediaType === 'string') {
        const parts = []
        for await (const chunk of engine.blobStream(destinationId, hash)) parts.push(chunk)
        const data = Buffer.concat(parts)
        const saved = await ctx.attachments.saveImage({ data, mediaType: ref.mediaType, name: ref.name })
        if (saved.attachmentId === ref.attachmentId) await ctx.attachments.readImage(ref)
        else {
          await ctx.attachments.readImage(saved)
          replacements.set(ref.attachmentId, saved)
        }
      } else {
        const key = `${ref.attachmentId}\0${ref.name}`
        if (savedFiles.has(key)) continue
        const saved = await ctx.attachments.saveFileStream({ data: engine.blobStream(destinationId, hash), name: ref.name })
        assert(saved.attachmentId === ref.attachmentId && saved.bytes === ref.bytes, 'A restored file attachment did not retain its content identity.', 'attachment-restore-failed', 422)
        savedFiles.add(key)
      }
    }
    if (replacements.size === 0) return events
    const rewritten = structuredClone(events)
    const stack = [...rewritten]
    const seen = new Set()
    while (stack.length) {
      const value = stack.pop()
      if (!value || typeof value !== 'object' || seen.has(value)) continue
      seen.add(value)
      if (typeof value.attachmentId === 'string' && replacements.has(value.attachmentId) && typeof value.mediaType === 'string') {
        const next = replacements.get(value.attachmentId)
        value.attachmentId = next.attachmentId
        value.mediaType = next.mediaType
        value.bytes = next.bytes
        value.width = next.width
        value.height = next.height
      }
      if (Array.isArray(value)) stack.push(...value)
      else for (const child of Object.values(value)) if (child && typeof child === 'object') stack.push(child)
    }
    return rewritten
  }

  const captureDestination = async (destinationId, workspaceIds) => {
    const before = await engine.destination(destinationId)
    const bound = Object.values(before.bindings ?? {}).map(binding => binding.localWorkspaceId)
    let selected = Array.isArray(workspaceIds) ? [...new Set([...bound, ...workspaceIds.map(String)])] : bound
    if (selected.length === 0) throw error('Choose at least one local workspace to sync for the first upload.', 'no-workspace-selected', 400)
    const summary = []
    const warnings = []
    for (const localWorkspaceId of selected) {
      const workspace = ctx.workspaceRegistry.get(localWorkspaceId)
      if (!workspace) throw error('The selected local workspace no longer exists.', 'workspace-not-found', 404)
      const headers = new Map(workspace.getSessionHeaders().map(header => [header.id, header]))
      const archived = new Set(ctx.workspaceRegistry.archivedSessionIds ?? [])
      const pinned = new Set(ctx.workspaceRegistry.pinnedSessionIds ?? [])
      const boundEntry = Object.values(before.bindings ?? {}).find(binding => binding.localWorkspaceId === localWorkspaceId)
      const ignored = new Set(boundEntry?.ignoredSessionIds ?? [])
      const sessions = []
      for (const sessionId of workspace.sessionIds) {
        const header = headers.get(sessionId)
        if (!header || header.origin || header.delegationDepth) continue
        const mapping = before.localSessions?.[sessionId]
        if (!mapping && ignored.has(sessionId)) continue
        // Materialized copies replaced after a pull are archived and no longer
        // have a mapping; never mistake them for new user conversations.
        if (!mapping && archived.has(sessionId)) continue
        const native = await readNativeSession(sessionId)
        if (!native) continue
        sessions.push({
          localId: sessionId, events: native.events, formatVersion: native.formatVersion,
          createdAt: native.createdAt, archived: archived.has(sessionId), pinned: pinned.has(sessionId),
        })
      }
      const result = await engine.captureWorkspace(destinationId, {
        localWorkspaceId, localPath: workspacePath(workspace), title: workspace.title, sessions,
      })
      summary.push({ localWorkspaceId, title: workspace.title, ...result })
    }
    return { workspaces: summary, warnings }
  }

  const archiveNativeCopy = async (localWorkspaceId, localSessionId) => {
    const live = ctx.agents.get(localSessionId)
    if (live?.status === 'running') throw error('A synced copy is still running and cannot be replaced yet.', 'session-running', 409)
    if (!ctx.workspaceRegistry.get(localWorkspaceId)?.sessionIds.includes(localSessionId)) return
    if ((ctx.workspaceRegistry.archivedSessionIds ?? []).includes(localSessionId)) return
    await ctx.workspaceRegistry.archiveSession(localSessionId, { stopActivity: false })
  }

  const materializeDestination = async (destinationId, options = {}) => {
    const destination = await engine.destination(destinationId)
    const warnings = []
    const created = []
    const archivedOld = []
    const manifest = destination.manifest
    if (!manifest) return { created, warnings, archivedOld }
    for (const [logicalWorkspaceId, binding] of Object.entries(destination.bindings ?? {})) {
      const logicalWorkspace = manifest.workspaces?.[logicalWorkspaceId]
      const nativeWorkspace = ctx.workspaceRegistry.get(binding.localWorkspaceId)
      if (!logicalWorkspace || !nativeWorkspace) continue
      if (nativeWorkspace.title !== logicalWorkspace.title) {
        try { await nativeWorkspace.setTitle(logicalWorkspace.title) } catch (cause) { warnings.push(`Could not rename local workspace: ${cause.message}`) }
      }
    }
    const containingWorkspace = localId => ctx.workspaceRegistry.list().find(workspace => workspace.sessionIds.includes(localId)) ?? null
    for (const session of Object.values(manifest.sessions)) {
      if (!session.mainHead) continue
      const logicalWorkspace = manifest.workspaces?.[session.workspaceId]
      const binding = destination.bindings?.[session.workspaceId]
      const targetNative = binding ? ctx.workspaceRegistry.get(binding.localWorkspaceId) : null
      if (!logicalWorkspace) {
        warnings.push(`The target workspace for “${session.title || session.id}” is missing.`)
        continue
      }
      const force = options.forceWorkspaceId === session.workspaceId
      const active = Object.entries(destination.localSessions ?? {}).find(([, mapping]) => mapping.logicalSessionId === session.id)
      const oldNative = active ? containingWorkspace(active[0]) : null
      const alreadyInTarget = !!(active && targetNative && oldNative?.id === targetNative.id)
      if (active && alreadyInTarget && active[1].headId === session.mainHead && !force) {
        if (!session.archived && session.title) {
          try {
            const titleResult = await renameNativeSession(active[0], session.title)
            if (titleResult.changed || active[1].nativeTitle !== titleResult.title) {
              await engine.recordNativeTitle(destinationId, active[0], titleResult.title)
            }
          } catch (cause) {
            warnings.push(`Could not update the local title of “${session.title || session.id}”: ${cause.message}`)
          }
        }
        continue
      }
      let oldWasArchived = false
      if (active) {
        // Normal pulls replace an old-version copy or an old-workspace copy.
        // Rebinding only archives plugin-created copies unless chosen otherwise.
        const relocate = !alreadyInTarget
        const shouldArchive = alreadyInTarget ||
          (relocate && !force) ||
          (force && options.archiveOldMaterialized && active[1].kind === 'materialized')
        if (shouldArchive) {
          if (oldNative) {
            try {
              await archiveNativeCopy(oldNative.id, active[0])
              archivedOld.push(active[0])
              oldWasArchived = true
            } catch (cause) {
              warnings.push(`Could not ${relocate ? 'move' : 'replace'} the local copy of “${session.title || session.id}”: ${cause.message}`)
              continue
            }
          } else oldWasArchived = true
        }
      }
      if (oldWasArchived && active) await engine.clearActiveLocalCopy(destinationId, active[0])
      if (!targetNative) {
        if (active || oldWasArchived) warnings.push(`“${session.title || session.id}” was moved to a workspace that is not bound to a local folder on this computer. Bind that workspace to finish the move.`)
        else warnings.push(`“${session.title || session.id}” is waiting for a local folder binding for its new workspace.`)
        continue
      }
      if (session.archived) continue
      try {
        const { events } = await engine.eventsForHead(destinationId, session.id, session.mainHead)
        const restoredEvents = await importAttachments(destinationId, events)
        const localId = randomUUID()
        const data = await ctx.sessionData.create(localId, {
          cwd: binding.localPath,
          createdAt: Number.isFinite(Date.parse(session.createdAt)) ? Date.parse(session.createdAt) : Date.now(),
        }, { seed: restoredEvents })
        try { await data.flush() } finally { await data.close() }
        await targetNative.attachSession(localId)
        if (session.pinned) {
          try { await ctx.workspaceRegistry.pinSession(localId) } catch (cause) { warnings.push(`Could not pin synced session: ${cause.message}`) }
        }
        let finalTitle = extractTitle(restoredEvents)
        if (session.title && finalTitle !== session.title) {
          try { finalTitle = (await renameNativeSession(localId, session.title)).title }
          catch (cause) { warnings.push(`Could not set the local title of “${session.title || session.id}”: ${cause.message}`) }
        }
        await engine.setActiveLocalCopy(destinationId, session.id, localId, session.mainHead, finalTitle)
        created.push({ logicalSessionId: session.id, localSessionId: localId, title: session.title || '' })
      } catch (cause) {
        warnings.push(`Could not open “${session.title || session.id}” locally: ${cause.message}`)
      }
    }
    return { created, warnings, archivedOld }
  }

  const resolveLocalDirectory = async (path) => {
    assert(typeof path === 'string' && path.trim(), 'Choose an existing local directory.')
    let resolved
    try {
      const info = await stat(path.trim())
      if (!info.isDirectory()) throw error('The selected path is not a directory.', 'directory-not-found', 400)
      resolved = await realpath(path.trim())
    } catch (cause) {
      if (cause?.code === 'directory-not-found') throw cause
      throw error('The selected local directory does not exist.', 'directory-not-found', 400)
    }
    // Several 0.4 workspaces may start in one directory; resolveByPath picks
    // the first one in registry order, matching DSH's own "new session" rule.
    const native = await ctx.workspaceRegistry.resolveByPath(resolved) ?? null
    return { path: resolved, native }
  }

  const unsyncedTurns = async (destination, logicalWorkspaceId) => {
    const blocked = []
    for (const [localId, mapping] of Object.entries(destination.localSessions ?? {})) {
      const session = destination.manifest?.sessions?.[mapping.logicalSessionId]
      if (!session || session.workspaceId !== logicalWorkspaceId) continue
      if (ctx.agents.get(localId)?.status === 'running') {
        blocked.push({ sessionId: session.id, title: session.title || '', reason: 'running' })
        continue
      }
      const meta = mapping.headId ? session.packs?.[mapping.headId] : null
      const expected = meta ? meta.seqEnd + 1 : 0
      const native = await readNativeSession(localId).catch(() => null)
      if (!native) continue
      if (completePrefixLength(native.events) > expected) {
        blocked.push({ sessionId: session.id, title: session.title || '', reason: 'unsynced' })
      }
    }
    return blocked
  }

  const previewRebind = async (input) => {
    const destinationId = assertDestination(input.destinationId)
    const destination = await engine.destination(destinationId)
    const logical = destination.manifest?.workspaces?.[input.workspaceId]
    assert(logical, 'Synced workspace was not found', 'workspace-not-found', 404)
    const oldBinding = destination.bindings?.[logical.id]
    assert(oldBinding, 'Only a workspace already bound on this computer can be rebound.', 'workspace-not-bound', 409)
    const target = await resolveLocalDirectory(input.path)
    if (target.native?.id === oldBinding.localWorkspaceId ||
        target.path.toLowerCase() === String(oldBinding.localPath).toLowerCase()) {
      throw error('The new directory is already the current binding for this workspace.', 'same-directory', 400)
    }
    const headers = target.native?.getSessionHeaders?.() ?? []
    const eligible = headers.filter(header => !header.origin && !header.delegationDepth)
    const archived = new Set(ctx.workspaceRegistry.archivedSessionIds ?? [])
    const blocked = await unsyncedTurns(destination, logical.id)
    return {
      destinationId, logicalWorkspaceId: logical.id, workspaceTitle: logical.title,
      fromPath: oldBinding.localPath, fromLocalWorkspaceId: oldBinding.localWorkspaceId,
      toPath: target.native ? workspacePath(target.native) : target.path,
      toLocalWorkspaceId: target.native?.id ?? null,
      targetTitle: target.native?.title ?? null, targetExists: !!target.native,
      existingSessionCount: eligible.filter(header => !archived.has(header.id)).length,
      ignoredSessionIds: eligible.map(header => header.id),
      blocked, canApply: blocked.length === 0,
    }
  }

  const rebindWorkspace = input => serial(async () => {
    const preview = await previewRebind(input)
    if (!preview.canApply) {
      const unsynced = preview.blocked.filter(item => item.reason === 'unsynced')
      if (unsynced.length) {
        throw error('The old directory has complete local turns that have not been uploaded. Upload them before rebinding.',
          'unsynced-local-turns', 409)
      }
      throw error('A local conversation in this workspace is still running. Wait for it to finish before rebinding.',
        'session-running', 409)
    }
    const destinationId = assertDestination(input.destinationId)
    const before = await engine.destination(destinationId)
    const logical = before.manifest.workspaces[preview.logicalWorkspaceId]
    const pinnedBefore = new Set(ctx.workspaceRegistry.pinnedSessionIds ?? [])
    let target = preview.toLocalWorkspaceId ? ctx.workspaceRegistry.get(preview.toLocalWorkspaceId) : null
    let createdWorkspaceId = null
    if (!target) {
      target = await ctx.workspaceRegistry.create(preview.toPath, logical.title)
      createdWorkspaceId = target.id
    }
    const priorTitle = createdWorkspaceId ? null : target.title
    const record = await engine.beginUndo(destinationId, {
      kind: 'rebind',
      summary: {
        title: logical.title, fromPath: preview.fromPath, toPath: workspacePath(target),
        workspaceId: logical.id,
      },
      before: {
        bindings: structuredClone(before.bindings),
        localSessions: structuredClone(before.localSessions),
      },
    })
    try {
      await engine.bindWorkspace(destinationId, logical.id, {
        localWorkspaceId: target.id, localPath: workspacePath(target), ignoredSessionIds: preview.ignoredSessionIds,
      })
      const local = await materializeDestination(destinationId, {
        forceWorkspaceId: logical.id, archiveOldMaterialized: input.archiveOldMaterialized !== false,
      })
      await engine.finishUndo(destinationId, record.id, {
        createdLocalSessionIds: local.created.map(item => item.localSessionId),
        archivedOldLocalIds: local.archivedOld,
        archivedOldPinnedIds: local.archivedOld.filter(id => pinnedBefore.has(id)),
        targetWorkspaceId: target.id, targetTitle: priorTitle, createdWorkspaceId,
        targetOwnTitleBefore: priorTitle,
      })
      return {
        undoId: record.id, local, preview, status: await updateStatus(),
        warnings: [ ...(local.warnings ?? []), ...(createdWorkspaceId ? [] : []) ],
      }
    } catch (cause) {
      await engine.discardUndo(destinationId, record.id, cause.message).catch(() => {})
      throw cause
    }
  })

  const undoLastLocal = input => serial(async () => {
    const destinationId = assertDestination(input.destinationId)
    const destination = await engine.destination(destinationId)
    const record = await engine.latestUndo(destinationId)
    assert(record && record.kind === 'rebind', 'There is no local rebind to undo.', 'undo-not-found', 404)
    const workspaceId = record.summary.workspaceId
    const blocked = await unsyncedTurns(destination, workspaceId)
    if (blocked.length) {
      throw error('The new directory has local turns that have not been uploaded. Upload them or keep those conversations before undoing the rebind.',
        'undo-has-local-turns', 409)
    }
    const effects = record.effects ?? {}
    const newIds = effects.createdLocalSessionIds ?? []
    for (const localId of newIds) {
      if (ctx.agents.get(localId)?.status === 'running') {
        throw error('A copy created by the rebind is still running.', 'session-running', 409)
      }
    }
    const oldBinding = record.before?.bindings?.[workspaceId]
    const oldWorkspace = oldBinding ? ctx.workspaceRegistry.get(oldBinding.localWorkspaceId) : null
    assert(oldWorkspace, 'The previous local workspace no longer exists; the rebind cannot be undone safely.', 'undo-target-missing', 409)
    const archived = new Set(ctx.workspaceRegistry.archivedSessionIds ?? [])
    let archivedNew = 0
    for (const localId of newIds) {
      const containing = ctx.workspaceRegistry.list().find(workspace => workspace.sessionIds.includes(localId))
      if (containing && !archived.has(localId)) {
        await ctx.workspaceRegistry.archiveSession(localId, { stopActivity: false })
        archivedNew += 1
      }
    }
    let restoredOld = 0
    const archivedAfter = new Set(ctx.workspaceRegistry.archivedSessionIds ?? [])
    for (const localId of effects.archivedOldLocalIds ?? []) {
      if (archivedAfter.has(localId)) {
        await ctx.workspaceRegistry.unarchiveSession(localId)
        if ((effects.archivedOldPinnedIds ?? []).includes(localId)) {
          await ctx.workspaceRegistry.pinSession(localId).catch(() => {})
        }
        restoredOld += 1
      }
    }
    if (effects.createdWorkspaceId) {
      const created = ctx.workspaceRegistry.get(effects.createdWorkspaceId)
      if (created && created.sessionIds.every(id => newIds.includes(id))) {
        await ctx.workspaceRegistry.delete(created.id)
      }
    } else if (effects.targetWorkspaceId && effects.targetOwnTitleBefore != null) {
      const targetWorkspace = ctx.workspaceRegistry.get(effects.targetWorkspaceId)
      if (targetWorkspace && targetWorkspace.title === record.summary.title) {
        await targetWorkspace.setTitle(effects.targetOwnTitleBefore).catch(() => {})
      }
    }
    const restored = await engine.restoreUndo(destinationId, record.id)
    return {
      ...restored, archivedNew, restoredOld, status: await updateStatus(),
    }
  })

  const updateStatus = async () => {
    const snapshot = await engine.snapshot()
    const local = localWorkspaceList()
    return { ...snapshot, localWorkspaces: local }
  }

  return {
    serial,
    workspaceIndex: () => serial(async () => {
      assert(workspaceIndex, 'Workspace index storage is unavailable.', 'workspace-index-unavailable', 503)
      return workspaceIndex.snapshot()
    }),
    importWorkspaceIndex: input => serial(async () => {
      assert(workspaceIndex, 'Workspace index storage is unavailable.', 'workspace-index-unavailable', 503)
      return await workspaceIndex.importMarkdown(input.path)
    }),
    updateWorkspaceProject: input => serial(async () => {
      assert(workspaceIndex, 'Workspace index storage is unavailable.', 'workspace-index-unavailable', 503)
      return await workspaceIndex.updateProject(String(input.directory ?? ''), input.patch ?? {})
    }),
    discoverWorkspaces: () => serial(async () => {
      assert(workspaceIndex, 'Workspace index storage is unavailable.', 'workspace-index-unavailable', 503)
      return await workspaceIndex.discover()
    }),
    status: async () => await updateStatus(),

    addConnection: input => engine.addConnection({
      label: input.label, remoteUrl: input.remoteUrl, username: input.username, token: input.token,
    }),
    replaceToken: input => engine.setConnectionToken(String(input.connectionId ?? ''), input.token),
    addDestination: input => engine.addDestination({
      connectionId: input.connectionId, name: input.name, passphrase: input.passphrase, activate: input.activate !== false,
    }),
    activate: input => engine.setActiveDestination(input.destinationId),

    upload: input => serial(async () => {
      const destinationId = assertDestination(input.destinationId)
      const captured = await captureDestination(destinationId, input.workspaceIds)
      try {
        const result = await engine.upload(destinationId)
        const last = await engine.destination(destinationId)
        return { ...result, captured, status: await updateStatus() }
      } catch (cause) {
        await engine.recordResult(destinationId, { action: 'upload', ok: false, code: cause.code ?? 'upload-failed', message: cause.message })
        throw cause
      }
    }),

    download: input => serial(async () => {
      const destinationId = assertDestination(input.destinationId)
      try {
        const result = await engine.download(destinationId)
        let local = { created: [], warnings: [] }
        if (!result.unchanged) local = await materializeDestination(destinationId)
        return { ...result, local, status: await updateStatus() }
      } catch (cause) {
        await engine.recordResult(destinationId, { action: 'download', ok: false, code: cause.code ?? 'download-failed', message: cause.message })
        throw cause
      }
    }),

    resolve: input => serial(async () => {
      const destinationId = assertDestination(input.destinationId)
      const result = await engine.resolveConflict(destinationId, String(input.sessionId ?? ''), String(input.head ?? ''))
      const local = await materializeDestination(destinationId)
      return { ...result, local, status: await updateStatus() }
    }),

    resolveTitle: input => serial(async () => {
      const destinationId = assertDestination(input.destinationId)
      const destination = await engine.destination(destinationId)
      const conflict = (destination.titleConflicts ?? []).find(item => item.sessionId === input.sessionId)
      assert(conflict, 'The title conflict was not found.', 'title-conflict-not-found', 404)
      assert(input.choice === 'local' || input.choice === 'remote', 'Choose the local or remote title.', 'invalid-title-choice', 400)
      if (input.choice === 'remote') {
        const active = Object.entries(destination.localSessions ?? {})
          .find(([, mapping]) => mapping.logicalSessionId === input.sessionId)
        if (active) await renameNativeSession(active[0], conflict.remoteTitle)
      }
      const result = await engine.resolveTitleConflict(destinationId, String(input.sessionId), input.choice)
      return { ...result, status: await updateStatus() }
    }),

    moveSession: input => serial(async () => {
      const destinationId = assertDestination(input.destinationId)
      const moved = await engine.moveSession(destinationId, String(input.sessionId ?? ''), String(input.workspaceId ?? ''))
      const local = await materializeDestination(destinationId)
      return { ...moved, local, status: await updateStatus() }
    }),

    rebindPreview: input => serial(() => previewRebind(input)),
    rebindWorkspace,
    undoLastLocal,

    bindWorkspace: input => serial(async () => {
      const destinationId = assertDestination(input.destinationId)
      const destination = await engine.destination(destinationId)
      const logical = destination.manifest?.workspaces?.[input.workspaceId]
      assert(logical, 'Synced workspace was not found', 'workspace-not-found', 404)
      assert(typeof input.path === 'string' && input.path.trim(), 'Choose an existing local directory for this workspace')
      const native = await ctx.workspaceRegistry.create(input.path, logical.title)
      const localPath = workspacePath(native)
      const ignoredSessionIds = native.getSessionHeaders()
        .filter(header => !header.origin && !header.delegationDepth)
        .map(header => header.id)
      await engine.bindWorkspace(destinationId, logical.id, {
        localWorkspaceId: native.id, localPath, ignoredSessionIds,
      })
      const local = await materializeDestination(destinationId)
      return { localWorkspaceId: native.id, path: localPath, local, status: await updateStatus() }
    }),

    branchPreview: async input => {
      const destination = await engine.destination(assertDestination(input.destinationId))
      const session = destination.manifest?.sessions?.[input.sessionId]
      assert(session, 'Synced session was not found', 'session-not-found', 404)
      const heads = Array.isArray(input.heads) && input.heads.length ? input.heads : session.heads
      const branches = []
      for (const head of heads) {
        try {
          const { events } = await engine.eventsForHead(destination.id, session.id, head)
          const userMessages = events.filter(event => event.type === 'user/message').map(event => {
            const content = event.data?.content
            return Array.isArray(content) ? content.filter(block => block?.type === 'text').map(block => block.text).join(' ') : ''
          }).filter(Boolean)
          branches.push({
            head, main: head === session.mainHead,
            eventCount: events.length,
            lastTurnAt: events.at(-1)?.time ?? null,
            latestPrompt: userMessages.at(-1)?.slice(0, 500) ?? '',
            promptCount: userMessages.length,
          })
        } catch (cause) {
          branches.push({ head, main: head === session.mainHead, error: cause.message })
        }
      }
      return { sessionId: session.id, title: session.title || '', branches }
    },
  }
}

function assertDestination(value) {
  assert(typeof value === 'string' && value.trim(), 'A sync destination is required')
  return value.trim()
}

export async function apply(ctx) {
  const attachments = {
    async open(ref) {
      if (typeof ref?.mediaType === 'string') {
        const stored = await ctx.attachments.readImage(ref)
        return stored.data
      }
      return ctx.attachments.readFileStream(ref)
    },
  }
  const root = dataRoot()
  const engine = await new SessionSyncEngine({ root, credentials: credentialAdapter(ctx), attachments }).init()
  const workspaceIndex = await new WorkspaceIndexStore({ statePath: join(root, 'workspace-index.json') }).init()
  const host = createHost(ctx, engine, workspaceIndex)

  const handler = async (req, res, peer) => {
    if (peer?.principal.kind !== 'owner') return json(res, 403, { code: 'forbidden', message: 'Owner access is required' })
    const pathname = new URL(String(req.url), 'http://localhost').pathname
    const action = pathname.slice(API_PREFIX.length).replace(/^\//, '')
    try {
      if (action === 'status' && req.method === 'GET') return json(res, 200, { ok: true, ...(await host.serial(() => host.status())) })
      if (action === 'workspace-index' && req.method === 'GET') return json(res, 200, { ok: true, result: await host.workspaceIndex() })
      if (req.method !== 'POST') return json(res, 405, { code: 'method-not-allowed', message: 'Method not allowed' })
      if (req.headers['content-type']?.split(';')[0] !== 'application/json') return json(res, 415, { code: 'json-required', message: 'application/json required' })
      const input = await readBody(req)
      let value
      if (action === 'add-connection') value = await host.addConnection(input)
      else if (action === 'replace-token') value = await host.replaceToken(input)
      else if (action === 'add-destination') value = await host.addDestination(input)
      else if (action === 'activate') value = await host.activate(input)
      else if (action === 'upload') value = await host.upload(input)
      else if (action === 'download') value = await host.download(input)
      else if (action === 'resolve') value = await host.resolve(input)
      else if (action === 'resolve-title') value = await host.resolveTitle(input)
      else if (action === 'move-session') value = await host.moveSession(input)
      else if (action === 'workspace-index/import') value = await host.importWorkspaceIndex(input)
      else if (action === 'workspace-index/update') value = await host.updateWorkspaceProject(input)
      else if (action === 'workspace-index/discover') value = await host.discoverWorkspaces(input)
      else if (action === 'bind-workspace') value = await host.bindWorkspace(input)
      else if (action === 'rebind-preview') value = await host.rebindPreview(input)
      else if (action === 'rebind-workspace') value = await host.rebindWorkspace(input)
      else if (action === 'undo-local') value = await host.undoLastLocal(input)
      else if (action === 'branch-preview') value = await host.branchPreview(input)
      else return json(res, 404, { code: 'not-found', message: 'Unknown Session sync endpoint' })
      return json(res, 200, { ok: true, result: value, ...(['upload', 'download', 'resolve', 'resolve-title', 'move-session', 'bind-workspace', 'rebind-workspace', 'undo-local'].includes(action) ? { status: value.status } : {}) })
    } catch (cause) {
      ctx.logger?.('session-sync')?.warn?.(`${cause.code ?? 'error'}: ${cause.message}`)
      return json(res, cause.status ?? 500, { code: cause.code ?? 'operation-failed', message: cause instanceof Error ? cause.message : String(cause) })
    }
  }

  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: API_PREFIX, auth: 'required', handler }), 'session-sync: local API')
}

export const _testing = { createHost, credentialAdapter }
