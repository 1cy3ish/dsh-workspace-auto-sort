// The Host owns both session membership and the durable sidebar order.
export const inject = ['workspaceRegistry', 'sessionQuery']

function isRoot(header) {
  return header && !header.parentSession && header.origin !== 'subagent' && header.origin !== 'side'
}

function ownerOf(registry, sessionId) {
  // 0.4 can have several workspaces with the same main directory.
  const workspace = typeof registry.resolveBySession === 'function'
    ? registry.resolveBySession(sessionId)
    : registry.list().find(ws => ws.sessionIds.includes(sessionId))
  const header = workspace?.getSessionHeaders().find(h => h.id === sessionId)
  return isRoot(header) ? workspace : undefined
}

async function score(ctx, workspace, cutoff, signal) {
  let reply = 0
  let created = 0
  for (const header of workspace.headers) {
    if (signal.aborted) return 0
    if (!isRoot(header)) continue
    created = Math.max(created, header.createdAt)
    try {
      // Ascending metadata only, live or persisted. Never resume an agent.
      const events = await ctx.sessionQuery.listEvents(header.id)
      const last = events.findLast(event => event.type === 'assistant/message' && event.time <= cutoff)
      if (last) reply = Math.max(reply, last.time)
    } catch (error) {
      if (!signal.aborted) ctx.logger.warn('Cannot read session %s: %s', header.id, error.message)
    }
  }
  return reply || created || Date.parse(workspace.updatedAt) || Date.parse(workspace.createdAt) || 0
}

export function apply(ctx) {
  const registry = ctx.workspaceRegistry
  const controller = new AbortController()
  const { signal } = controller
  const touched = new Set()
  let initializing = true
  let writes = Promise.resolve()

  // Only serialize writes. A prompt must never wait for the history scan.
  function enqueue(write) {
    writes = writes.then(() => {
      if (!signal.aborted) return write()
    }).catch(error => {
      if (!signal.aborted) ctx.logger.warn('Cannot reorder workspaces: %s', error.message)
    })
    return writes
  }

  // The Session Controller emits this only for user/message with source.kind === 'user'.
  ctx.on('api-session/activity', sessionId => {
    enqueue(() => {
      const workspace = ownerOf(registry, sessionId)
      if (!workspace) return
      if (initializing) touched.add(workspace.id)
      const first = registry.list()[0]
      if (first && first.id !== workspace.id) return registry.insertBefore(workspace.id, first.id)
    })
  })

  async function initialize() {
    // Freeze membership and fallback times before asynchronous history reads.
    const cutoff = Date.now()
    const initial = registry.list().map(ws => ({
      id: ws.id, updatedAt: ws.updatedAt, createdAt: ws.createdAt, headers: ws.getSessionHeaders(),
    }))
    if (initial.length < 2) return
    const scores = new Map()
    for (const workspace of initial) {
      if (signal.aborted) return
      scores.set(workspace.id, await score(ctx, workspace, cutoff, signal))
    }

    // Keep newly created and already bumped workspaces ahead of the historical order.
    // Re-read membership after each write so a deleted workspace is never an anchor.
    const ranked = [...scores.keys()].sort((a, b) => scores.get(b) - scores.get(a))
    const placed = new Set()
    for (const id of ranked) {
      if (signal.aborted) return
      await enqueue(() => {
        if (touched.has(id) || !registry.get(id)) return
        const anchor = registry.list().find(ws => scores.has(ws.id) && !touched.has(ws.id) && !placed.has(ws.id))
        placed.add(id)
        if (anchor && anchor.id !== id) return registry.insertBefore(id, anchor.id)
      })
    }
  }

  initialize().catch(error => {
    if (!signal.aborted) ctx.logger.warn('Cannot initialize workspace order: %s', error.message)
  }).finally(() => {
    initializing = false
    touched.clear()
  })

  // Cordis owns the listener. Stop late reads and queued writes on unload/HMR.
  return () => controller.abort()
}
