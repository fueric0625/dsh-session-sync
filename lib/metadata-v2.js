import { assert, canonical, clone, isRecord } from './util.js'

export function ensureSharedManifest(manifest) {
  if (!manifest) return manifest
  manifest.version ??= 2
  manifest.workspaces ??= {}
  manifest.sessions ??= {}
  manifest.blobs ??= {}
  return manifest
}

function sessionMeta(session) {
  return {
    id: session.id, workspaceId: session.workspaceId, title: session.title ?? '', createdAt: session.createdAt,
    updatedAt: session.updatedAt, pinned: !!session.pinned, archived: !!session.archived,
  }
}

function comparableMeta(meta) {
  return canonical({ ...meta, updatedAt: undefined })
}

/**
 * Describe the difference between the last remote manifest and the current
 * local one as append-only operations. No unchanged workspace or session is
 * rewritten, and no entity is encoded again as a whole-corpus snapshot.
 */
export function diffManifest(base, current) {
  const before = base ?? { workspaces: {}, sessions: {}, blobs: {} }
  const ops = []
  for (const workspace of Object.values(current.workspaces ?? {})) {
    if (!before.workspaces?.[workspace.id] || canonical(before.workspaces[workspace.id]) !== canonical(workspace)) {
      ops.push({ type: 'workspace.put', workspace: clone(workspace) })
    }
  }
  for (const session of Object.values(current.sessions ?? {})) {
    const old = before.sessions?.[session.id]
    if (!old) ops.push({ type: 'session.put', session: sessionMeta(session) })
    else if (comparableMeta(sessionMeta(session)) !== comparableMeta(sessionMeta(old))) {
      ops.push({ type: 'session.meta.put', sessionId: session.id, meta: sessionMeta(session) })
    }
    for (const [id, pack] of Object.entries(session.packs ?? {})) {
      if (!old?.packs?.[id]) ops.push({ type: 'pack.add', sessionId: session.id, pack: clone(pack) })
    }
    if (!old || canonical(old.heads ?? []) !== canonical(session.heads ?? []) ||
        (old.mainHead ?? null) !== (session.mainHead ?? null)) {
      ops.push({
        type: 'session.branch.put', sessionId: session.id, heads: [...(session.heads ?? [])].sort(),
        mainHead: session.mainHead ?? null, updatedAt: session.updatedAt,
      })
    }
  }
  for (const [hash, entry] of Object.entries(current.blobs ?? {})) {
    if (!before.blobs?.[hash]) ops.push({ type: 'blob.put', blob: clone(entry) })
  }
  return ops
}

export function applyTransaction(manifest, transaction) {
  const target = ensureSharedManifest(clone(manifest))
  assert(transaction?.version === 2 && Array.isArray(transaction.ops), 'Malformed sync transaction', 'invalid-transaction', 422)
  for (const op of transaction.ops) {
    assert(isRecord(op) && typeof op.type === 'string', 'Malformed sync operation', 'invalid-transaction', 422)
    if (op.type === 'workspace.put') {
      target.workspaces[op.workspace.id] = clone(op.workspace)
    } else if (op.type === 'session.put') {
      const session = clone(op.session)
      target.sessions[session.id] = { ...session, packs: {}, heads: [], mainHead: null }
    } else if (op.type === 'session.meta.put') {
      const session = target.sessions[op.sessionId]
      assert(session, 'Transaction names a missing session', 'invalid-transaction', 422)
      Object.assign(session, clone(op.meta))
    } else if (op.type === 'pack.add') {
      const session = target.sessions[op.sessionId]
      assert(session, 'Transaction adds a pack to a missing session', 'invalid-transaction', 422)
      assert(op.pack.id && op.pack.sessionId === op.sessionId, 'Transaction contains a malformed pack record', 'invalid-transaction', 422)
      session.packs[op.pack.id] = clone(op.pack)
    } else if (op.type === 'session.branch.put') {
      const session = target.sessions[op.sessionId]
      assert(session, 'Transaction changes a missing session branch', 'invalid-transaction', 422)
      session.heads = [...op.heads].sort()
      session.mainHead = op.mainHead
      session.updatedAt = op.updatedAt
    } else if (op.type === 'blob.put') {
      target.blobs[op.blob.hash] = clone(op.blob)
    } else {
      throw Object.assign(new Error(`Unsupported sync operation: ${op.type}`), { code: 'invalid-transaction', status: 422 })
    }
  }
  return target
}
