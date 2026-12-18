/**
 * dsh-workspace-auto-sort
 *
 * Automatically keeps DeepSeek Harness workspaces ordered by usage:
 * 1. On activation, sorts existing workspaces by the latest `assistant/message`
 *    timestamp across their sessions (falling back to session createdAt /
 *    workspace updatedAt when a workspace has no replies yet).
 * 2. On `session/event` with `type === 'user/message'`, immediately moves the
 *    owning workspace to the top of the durable registry order via
 *    `workspaceRegistry.insertBefore`.
 *
 * Clicking, resuming, or background assistant replies do NOT trigger any
 * reorder, so multiple busy workspaces never fight for the top slot.
 */

export const inject = ['workspaceRegistry']

/** Check whether a session is a root conversation (not a subagent or side chat). */
function isRootSession(session) {
  const header = session?.header
  if (!header) return false
  if (header.parentSession) return false
  if (header.origin === 'subagent' || header.origin === 'side') return false
  return true
}

/**
 * Find the workspace that currently owns a session.
 */
function findWorkspaceBySessionId(registry, sessionId) {
  if (!sessionId) return undefined
  const workspaces = registry.list()
  for (const ws of workspaces) {
    if (ws.sessionIds && ws.sessionIds.includes(sessionId)) {
      return ws
    }
  }
  return undefined
}

/**
 * Move a workspace to the front of the registry order if it isn't already there.
 */
async function moveWorkspaceToTop(ctx, workspaceId) {
  const registry = ctx.workspaceRegistry
  const list = registry.list()
  if (list.length <= 1) return
  const first = list[0]
  if (first.id === workspaceId) return
  try {
    await registry.insertBefore(workspaceId, first.id)
  } catch (err) {
    ctx.logger?.warn?.(`[workspace-auto-sort] insertBefore failed: ${err?.message ?? err}`)
  }
}

/**
 * Get the latest `assistant/message` timestamp for a single session.
 */
async function getSessionLastReplyAt(ctx, sessionId) {
  // 1. Live session in memory
  const sessionsSvc = ctx.get?.('sessions')
  const live = typeof sessionsSvc?.get === 'function' ? sessionsSvc.get(sessionId) : undefined
  if (live && typeof live.ownEvents === 'function') {
    try {
      const events = live.ownEvents()
      for (let i = events.length - 1; i >= 0; i--) {
        const ev = events[i]
        if (ev?.type === 'assistant/message' && typeof ev.time === 'number') {
          return ev.time
        }
      }
    } catch {
      // Fall through to sessionQuery
    }
  }

  // 2. Persisted / cold session via sessionQuery
  const sessionQuery = ctx.get?.('sessionQuery')
  if (sessionQuery && typeof sessionQuery.filterEvents === 'function') {
    try {
      const docs = await sessionQuery.filterEvents(sessionId, [
        { kind: 'type', values: ['assistant/message'] },
      ])
      if (Array.isArray(docs) && docs.length > 0) {
        const last = docs[docs.length - 1]
        if (typeof last?.time === 'number') return last.time
      }
    } catch {
      // ignore and fall back
    }
  } else if (sessionQuery && typeof sessionQuery.listEvents === 'function') {
    try {
      const records = await sessionQuery.listEvents(sessionId)
      for (let i = records.length - 1; i >= 0; i--) {
        const rec = records[i]
        if (rec?.type === 'assistant/message' && typeof rec.time === 'number') {
          return rec.time
        }
      }
    } catch {
      // ignore and fall back
    }
  }

  return 0
}

/**
 * Compute the latest assistant reply timestamp for a workspace.
 */
async function computeWorkspaceLastReply(ctx, ws) {
  let latest = 0
  const sessionIds = Array.isArray(ws.sessionIds) ? ws.sessionIds : []

  for (const sid of sessionIds) {
    const replyAt = await getSessionLastReplyAt(ctx, sid)
    if (replyAt > latest) latest = replyAt
  }

  // Fallback when a workspace has no assistant replies yet
  if (latest === 0) {
    try {
      const headers = typeof ws.getSessionHeaders === 'function' ? ws.getSessionHeaders() : []
      for (const h of headers) {
        if (typeof h?.createdAt === 'number' && h.createdAt > latest) {
          latest = h.createdAt
        }
      }
    } catch {
      // ignore
    }
  }

  if (latest === 0) {
    const parsed = Date.parse(ws.updatedAt || ws.createdAt || '')
    if (Number.isFinite(parsed)) latest = parsed
  }

  return latest
}

/**
 * Sort all existing workspaces in descending order of their latest reply time.
 */
async function sortAllWorkspaces(ctx) {
  const registry = ctx.workspaceRegistry
  const list = registry.list()
  if (list.length <= 1) return

  const scored = []
  for (const ws of list) {
    const lastReply = await computeWorkspaceLastReply(ctx, ws)
    scored.push({ id: ws.id, lastReply })
  }

  // Newest reply first
  scored.sort((a, b) => b.lastReply - a.lastReply)

  // Skip writes if order already matches
  const unchanged = scored.every((item, idx) => list[idx]?.id === item.id)
  if (unchanged) return

  for (let i = 0; i < scored.length; i++) {
    const current = registry.list()
    const targetId = scored[i].id
    if (current[i]?.id === targetId) continue
    const anchorId = current[i]?.id
    try {
      await registry.insertBefore(targetId, anchorId)
    } catch (err) {
      ctx.logger?.warn?.(`[workspace-auto-sort] initial sort failed for ${targetId}: ${err?.message ?? err}`)
    }
  }
}

export function apply(ctx) {
  const registry = ctx.workspaceRegistry

  // 1. Initial sort of existing workspaces by latest assistant reply time
  sortAllWorkspaces(ctx).catch((err) => {
    ctx.logger?.warn?.(`[workspace-auto-sort] initial sort error: ${err?.message ?? err}`)
  })

  // Serialize bump operations so concurrent events don't race
  let bumpChain = Promise.resolve()
  const scheduleBump = (sessionId) => {
    bumpChain = bumpChain
      .then(async () => {
        const ws = findWorkspaceBySessionId(registry, sessionId)
        if (ws) {
          await moveWorkspaceToTop(ctx, ws.id)
        }
      })
      .catch((err) => {
        ctx.logger?.warn?.(`[workspace-auto-sort] bump error: ${err?.message ?? err}`)
      })
  }

  // 2. Bump workspace immediately ONLY when the user sends a message in a root session.
  //    Background assistant replies no longer reorder workspaces, preventing busy
  //    workspaces from fighting over the top slot.
  const onSessionEvent = (session, event) => {
    if (event?.type !== 'user/message') return
    if (!isRootSession(session)) return
    const sid = session?.id
    if (sid) scheduleBump(sid)
  }

  const disposer = ctx.on('session/event', onSessionEvent, { global: true })
  return () => {
    if (typeof disposer === 'function') disposer()
  }
}
