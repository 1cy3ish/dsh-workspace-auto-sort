import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { setImmediate as drain } from 'node:timers/promises'
import { test } from 'node:test'
import { apply } from '../index.js'

const reply = time => ({ type: 'assistant/message', time })

function fixture(listEvents = async () => [], headers = {}, legacy = false) {
  const items = ['a', 'b', 'c'].map(id => {
    const sessions = headers[id] ?? [{ id, createdAt: 1 }]
    return {
      id, updatedAt: new Date(2).toISOString(), sessionIds: sessions.map(h => h.id),
      getSessionHeaders: () => sessions,
    }
  })
  const calls = []
  const warnings = []
  const registry = {
    list: () => items.slice(),
    get: id => items.find(ws => ws.id === id),
    resolveBySession: id => items.find(ws => ws.sessionIds.includes(id)),
    async insertBefore(id, before) {
      calls.push([id, before])
      const item = this.get(id)
      const anchor = this.get(before)
      assert.ok(item && anchor && item !== anchor)
      items.splice(items.indexOf(item), 1)
      items.splice(items.indexOf(anchor), 0, item)
      return items.map(ws => ws.id)
    },
  }
  if (legacy) delete registry.resolveBySession
  const ctx = Object.assign(new EventEmitter(), {
    workspaceRegistry: registry, sessionQuery: { listEvents },
    logger: { warn: (...args) => warnings.push(args) },
  })
  const dispose = apply(ctx)
  return {
    ctx, registry, calls, warnings, dispose, items,
    send: id => ctx.emit('api-session/activity', id, Date.now()),
    order: () => items.map(ws => ws.id).join(''),
  }
}

test('startup uses the latest reply across root sessions, not newer creation or tool times', async () => {
  const history = { a: [reply(4), { type: 'tool/result', time: 20 }], b: [reply(3), reply(6)], b2: [reply(12)] }
  const f = fixture(async id => history[id] ?? [], {
    a: [{ id: 'a', createdAt: 1 }, { id: 'empty', createdAt: 30 }],
    b: [{ id: 'b', createdAt: 1 }, { id: 'b2', createdAt: 2 }],
    c: [{ id: 'c', createdAt: 8 }],
  })
  await drain()
  assert.equal(f.order(), 'bca')
  assert.deepEqual(f.warnings, [])
})

test('empty workspace uses update time; equal timestamps preserve order', async () => {
  const f = fixture(undefined, { c: [] })
  await drain()
  assert.equal(f.order(), 'cab')
  assert.deepEqual(f.calls, [['c', 'a']])
})

test('opening, background events, unowned sessions, children and side chats cannot bump', async () => {
  const read = []
  const f = fixture(async id => { read.push(id); return [] }, {
    c: [{ id: 'c', createdAt: 1 }, { id: 'child', parentSession: 'c', createdAt: 10 },
      { id: 'side', origin: 'side', createdAt: 11 }, { id: 'bot', origin: 'subagent', createdAt: 12 }],
  })
  await drain()
  f.ctx.emit('session/created', { id: 'b' })
  for (const type of ['assistant/message', 'tool/result', 'user/message']) {
    f.ctx.emit('session/event', { id: 'c' }, { type, data: { source: { kind: 'system' } } })
  }
  for (const id of ['unknown', 'child', 'side', 'bot', 'a']) f.send(id)
  await drain()
  assert.deepEqual(read, ['a', 'b', 'c'])
  assert.deepEqual(f.calls, [])
  assert.deepEqual(f.warnings, [])
})

test('a prompt wins immediately during slow startup, even when already first', async () => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const f = fixture(async id => id === 'a' ? gate : [reply(90)])
  f.send('a')
  await drain()
  release([reply(1)])
  await drain()
  assert.deepEqual(f.calls, [])
  assert.equal(f.order(), 'abc')
})

test('concurrent prompts bypass pending reads and late background replies are excluded', async () => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const f = fixture(async id => id === 'a' ? gate : [reply(80), reply(Date.now() + 10000)])
  f.send('c')
  await drain()
  assert.equal(f.order(), 'cab')
  release([reply(100)])
  await drain()
  assert.equal(f.order(), 'cab')
  f.send('b')
  f.send('a')
  f.send('a')
  await drain()
  assert.equal(f.order(), 'abc')
  assert.equal(f.calls.length, 3)
})

test('a prompt during an in-flight startup write remains first', async () => {
  const f = fixture(async id => [reply({ a: 1, b: 2, c: 3 }[id])])
  const move = f.registry.insertBefore.bind(f.registry)
  let release
  const gate = new Promise(resolve => { release = resolve })
  f.registry.insertBefore = async (...args) => { await gate; return move(...args) }
  await drain()
  f.send('a')
  release()
  await drain()
  assert.equal(f.order(), 'acb')
  assert.deepEqual(f.warnings, [])
})

test('unload cancels queued writes and stops a pending scan', async () => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const f = fixture(async () => gate)
  f.send('c')
  f.dispose()
  release([reply(10)])
  await drain()
  assert.deepEqual(f.calls, [])
  assert.deepEqual(f.warnings, [])
})

test('legacy membership lookup and failed reads do not break subsequent prompts', async () => {
  const f = fixture(async id => {
    if (id === 'a') throw new Error('unavailable')
    return [reply(4)]
  }, {}, true)
  await drain()
  assert.equal(f.order(), 'bca')
  assert.equal(f.warnings.length, 1)
  f.send('a')
  await drain()
  assert.equal(f.order(), 'abc')
})
