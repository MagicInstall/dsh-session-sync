import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync, promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PROTOCOL_VERSION, SyncEngine } from '../lib/engine.js'
import { packBatch, unpackBatch, writeFileAtomic, safeSegment, batchName, pathExists } from '../lib/store.js'

const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'session-sync-test-'))
const shared = path.join(root, 'shared')
const wsA = path.join(root, 'ws-a')
const wsB = path.join(root, 'ws-b')
await fsp.mkdir(wsA, { recursive: true })
await fsp.mkdir(wsB, { recursive: true })

class FakeHandle {
  constructor(store, session, access) {
    this.store = store
    this.session = session
    this.access = access
    this.id = session.header.id
    this.header = session.header
    this.inheritedEventCount = session.inheritedEventCount
    this.closed = false
  }
  async read(offset = 0, length) {
    if (this.closed) throw new Error('closed')
    const events = this.session.events.slice(offset, length === undefined ? undefined : offset + length)
    return { eventState: 'detached', events: events.map(event => structuredClone(event)) }
  }
  async append(events) {
    if (this.closed) throw new Error('closed')
    if (this.access !== 'write') throw new Error('read-only')
    if (events.length === 0) return
    if (events[0].seq !== this.session.events.length) {
      throw new Error(`seq gap: expected ${this.session.events.length}, got ${events[0].seq}`)
    }
    for (const event of events) this.session.events.push(structuredClone(event))
  }
  async flush() {}
  async close() { this.closed = true }
}

let persistenceCounter = 0
class FakePersistence {
  constructor() {
    this.sessions = new Map()
    this.openWriters = new Set()
    this.dir = path.join(root, 'sessions', `p${persistenceCounter += 1}`)
  }
  locationFor(id) {
    return { kind: 'jsonl', path: path.join(this.dir, safeSegment(id), 'session.jsonl') }
  }
  materialize(id) {
    const file = this.locationFor(id).path
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, '')
  }
  async list() {
    return [...this.sessions.values()].map(session => ({
      header: structuredClone(session.header),
      sizeBytes: JSON.stringify(session.events).length,
      eventCount: session.events.length,
      revision: String(session.events.length),
      location: this.locationFor(session.header.id),
    }))
  }
  async stat(id) {
    const session = this.sessions.get(id)
    if (session === undefined) return undefined
    return {
      header: structuredClone(session.header),
      sizeBytes: JSON.stringify(session.events).length,
      eventCount: session.events.length,
      revision: String(session.events.length),
      location: this.locationFor(id),
    }
  }
  async create(header, options) {
    if (this.sessions.has(header.id)) throw new Error('already exists')
    const session = {
      header: structuredClone(header),
      events: [],
      inheritedEventCount: options?.inheritedEventCount ?? 0,
    }
    this.sessions.set(header.id, session)
    this.materialize(header.id)
    return new FakeHandle(this, session, 'write')
  }
  async open(id, access) {
    const session = this.sessions.get(id)
    if (session === undefined) throw new Error('not found')
    return new FakeHandle(this, session, access)
  }
  async delete(id) {
    this.sessions.delete(id)
    await fsp.rm(path.dirname(this.locationFor(id).path), { recursive: true, force: true })
  }
  async flush() {}
  addSession(id, cwd, events) {
    this.sessions.set(id, {
      header: { id, cwd, createdAt: Date.now(), isSeeded: false, delegationDepth: 0, agentPreset: 'standard' },
      events: events.map((event, seq) => ({ seq, ...event })),
      inheritedEventCount: 0,
    })
    this.materialize(id)
  }
  appendEvents(id, events) {
    const session = this.sessions.get(id)
    for (const event of events) {
      session.events.push({ seq: session.events.length, ...event })
    }
  }
}

class FakeWorkspace {
  constructor(registry, id, dir, title) {
    this.registry = registry
    this.id = id
    this.path = dir
    this.title = title
    this.sessionIds = []
    this.createdAt = new Date().toISOString()
  }
  async attachSession(id) {
    if (!this.sessionIds.includes(id)) this.sessionIds.unshift(id)
  }
  async setTitle(title) { this.title = title }
}

class FakeRegistry {
  constructor() {
    this.workspaces = []
    this.archived = []
    this.pinned = []
    this.activeArchiveIds = new Set()
    this.headerIndexRefreshes = 0
  }
  list() { return this.workspaces }
  get archivedSessionIds() { return [...this.archived] }
  get pinnedSessionIds() { return [...this.pinned] }
  async archiveSession(id) {
    if (this.activeArchiveIds.has(id)) throw new Error('active session')
    if (!this.archived.includes(id)) this.archived.push(id)
  }
  async unarchiveSession(id) { this.archived = this.archived.filter(item => item !== id) }
  async pinSession(id) {
    if (!this.pinned.includes(id)) this.pinned.push(id)
  }
  async unpinSession(id) { this.pinned = this.pinned.filter(item => item !== id) }
  async replaceHeaderIndex(headers) {
    this.headerIndexRefreshes += 1
    this.headerIndex = headers
  }
  async listStoredHeaders() { return [] }
  async create(dir, title) {
    const real = await fsp.realpath(dir)
    const existing = this.workspaces.find(workspace => workspace.path === real)
    if (existing !== undefined) return existing
    const workspace = new FakeWorkspace(this, `ws-${this.workspaces.length + 1}`, real, title ?? path.basename(real))
    this.workspaces.push(workspace)
    return workspace
  }
  async delete(id) {
    this.workspaces = this.workspaces.filter(workspace => workspace.id !== id)
    return true
  }
}

class FakeProjectionCache {
  constructor() {
    this.records = new Map()
  }
  get table() {
    const records = this.records
    return {
      get: id => records.get(id),
      put: async (id, record) => { records.set(id, structuredClone(record)) },
      delete: async id => { records.delete(id) },
    }
  }
}

function makeCtx(persistence, registry, projectionCache) {
  return {
    get(name) {
      if (name === 'sessionPersistence') return persistence
      if (name === 'workspaceRegistry') return registry
      if (name === 'sessionProjectionCache') return projectionCache
      if (name === 'agents' || name === 'sessions') return { get: () => undefined }
      return undefined
    },
  }
}

const logs = []
const log = (level, ...args) => logs.push([level, ...args])
// Tests run every simulated device in one process, so the OS-level machine
// identity would make them look like duplicates of one computer. Scope the
// simulated machine to the state directory: one machine per device, while a
// recreated engine with the same state directory keeps the same identity.
const testMachineIds = new Map()
let untrackedMachines = 0
const Engine = SyncEngine
function testMachineId(stateDir) {
  let key = stateDir
  if (typeof key !== 'string' || key === '') key = `untracked-${untrackedMachines += 1}`
  if (!testMachineIds.has(key)) testMachineIds.set(key, `test-machine-${testMachineIds.size + 1}`)
  return testMachineIds.get(key)
}
function makeEngine(options) {
  return new Engine({
    ...options,
    config: {
      ...options.config,
      machineId: options.config?.machineId ?? testMachineId(options.config?.stateDir),
    },
  })
}
const a = makeEngine({ ctx: makeCtx(new FakePersistence(), new FakeRegistry()), config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-a'), syncDir: shared, autoSyncMs: 0 }, log })
const b = makeEngine({ ctx: makeCtx(new FakePersistence(), new FakeRegistry()), config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-b'), syncDir: shared, autoSyncMs: 0 }, log })

a.state = undefined
await a.registry().create(wsA, 'ws-a')
b.state = undefined
await b.init()
await a.init()

assert.equal(a.service('sessionPersistence').sessions.size, 0)
assert.equal(b.service('sessionPersistence').sessions.size, 0)

a.service('sessionPersistence').addSession('session-1', wsA, [
  { type: 'user/message', text: 'hello' },
  { type: 'assistant/message', text: 'hi' },
  { type: 'working-directory/change', data: { cwd: wsA } },
])
a.service('sessionPersistence').addSession('session-2', wsA, [
  { type: 'user/message', text: 'second' },
])

await a.sync('test-export')
console.log('after A export', await a.status())
const wsAReal = await fsp.realpath(wsA)
const key = Object.entries(a.state.workspaces).find(([, record]) => record.path === wsAReal)?.[0]
console.log('A key', key)
assert.ok(typeof key === 'string')
const mapped = await b.mapWorkspace(key, wsB)
console.log('map result', mapped)
console.log('B state', JSON.stringify(b.state.workspaces))
console.log('logs tail', logs.slice(-12))
console.log('B pending', await b.pendingWorkspaces())
console.log('B scan', await b.scanRemote())
const entries = await b.scanRemote()
for (const entry of entries) {
  try {
    console.log('direct import', entry.sessionId, await b.importSession(entry))
  } catch (error) {
    console.log('direct import threw', entry.sessionId, error.message)
  }
}
console.log('B size now', b.service('sessionPersistence').sessions.size)
assert.equal(mapped.ok, true)
assert.equal(b.service('sessionPersistence').sessions.size, 2)
const wsBReal = await fsp.realpath(wsB)
assert.equal(b.service('sessionPersistence').sessions.get('session-1').header.cwd, wsBReal)
assert.equal(b.service('sessionPersistence').sessions.get('session-1').events.length, 3)
assert.equal(b.service('sessionPersistence').sessions.get('session-1').events[2].data.cwd, wsBReal)
assert.equal(b.registry().list().find(workspace => workspace.path === wsBReal).sessionIds.length, 2)

await a.sync('gc-1')
await b.sync('ack-1')
await a.sync('gc-2')
const outAfter = await a.outboxStats()
console.log('outbox after gc', outAfter)
assert.equal(outAfter.files, 0)
const verification = await a.verify()
console.log('verify', verification)
assert.equal(verification.ok, true)

a.service('sessionPersistence').appendEvents('session-1', [
  { type: 'user/message', text: 'third' },
  { type: 'assistant/message', text: 'fourth' },
])
await a.sync('incremental-a')
await b.sync('incremental-b')
assert.equal(b.service('sessionPersistence').sessions.get('session-1').events.length, 5)

b.service('sessionPersistence').appendEvents('session-1', [
  { type: 'user/message', text: 'fifth from B' },
])
await b.sync('incremental-b2')
await a.sync('incremental-a2')
assert.equal(a.service('sessionPersistence').sessions.get('session-1').events.length, 6)
assert.equal(a.service('sessionPersistence').sessions.get('session-1').events[5].text, 'fifth from B')
// Sequential handoff is a fast-forward: no new session/thread is created.
assert.equal(a.service('sessionPersistence').sessions.size, 2)
assert.equal(b.service('sessionPersistence').sessions.size, 2)
assert.equal(a.threadOf('session-1'), 'session-1')

// Divergence: both append a different event at seq 6.
a.service('sessionPersistence').appendEvents('session-1', [{ type: 'user/message', text: 'A diverge' }])
b.service('sessionPersistence').appendEvents('session-1', [{ type: 'user/message', text: 'B diverge' }])
await a.sync('diverge-a')
await b.sync('diverge-b')
const conflicts = await b.status()
console.log('conflicts', conflicts.conflicts)
assert.equal(conflicts.conflicts, 0, 'the conflict is split into sessions without writing a warning record')
assert.equal(b.lastReport.inbound.autoForked, 1)
const afterBIds = [...b.service('sessionPersistence').sessions.keys()].sort()
assert.equal(afterBIds.length, 3)
const forkId = afterBIds.find(id => id !== 'session-1' && id !== 'session-2')
assert.ok(forkId, 'a deterministic conflict fork session is created')
assert.equal(afterBIds.filter(id => !['session-1', 'session-2'].includes(id)).length, 1)
const afterBTexts = afterBIds.map(id => b.service('sessionPersistence').sessions.get(id).events.at(-1)?.text)
assert.ok(afterBTexts.includes('A diverge'))
assert.ok(afterBTexts.includes('B diverge'))
assert.equal(b.threadOf(forkId), 'session-1')
assert.deepEqual(
  (await b.branchGroups()).find(group => group.threadId === 'session-1')?.sessionIds,
  ['session-1', forkId].sort(),
)

// The winner can scan the same unresolved remote branch again before the
// other machine catches up; that must not create a second fork.
await b.sync('diverge-b-retry')
assert.deepEqual([...b.service('sessionPersistence').sessions.keys()].sort(), afterBIds)

// The other machine computes the same split on its next normal sync pass.
await a.sync('diverge-a2')
assert.deepEqual(
  [...a.service('sessionPersistence').sessions.keys()].sort(),
  afterBIds,
)
for (const id of afterBIds) {
  assert.deepEqual(
    a.service('sessionPersistence').sessions.get(id).events.map(event => event.text ?? event.type),
    b.service('sessionPersistence').sessions.get(id).events.map(event => event.text ?? event.type),
    `both machines agree on the contents of ${id}`,
  )
}
const allAfterTexts = afterBIds.map(id => a.service('sessionPersistence').sessions.get(id).events.at(-1)?.text)
assert.ok(allAfterTexts.includes('A diverge'))
assert.ok(allAfterTexts.includes('B diverge'))
assert.deepEqual(await a.branchGroups(), await b.branchGroups())
assert.equal((await a.status()).conflicts, 0)
assert.ok(a.registry().list().some(workspace => workspace.sessionIds.includes('session-1')))
assert.ok(a.registry().list().some(workspace => workspace.sessionIds.includes(forkId)))
assert.equal(
  (await fsp.readdir(path.join(shared, 'meta', 'conflicts')))
    .filter(name => name.endsWith('.json')).length,
  0,
  'auto-resolved conflicts leave no warning files',
)

// A fork is an ordinary session: continuing it syncs normally.
a.service('sessionPersistence').appendEvents(forkId, [{ type: 'user/message', text: 'continue on fork' }])
await a.sync('fork-continue-a')
await b.sync('fork-continue-b')
assert.equal(
  b.service('sessionPersistence').sessions.get(forkId).events.at(-1).text,
  'continue on fork',
)
await a.sync('fork-continue-a2')
assert.equal((await b.status()).conflicts, 0)

// relink
const wsB2 = path.join(root, 'ws-b2')
await fsp.mkdir(wsB2, { recursive: true })
await fsp.rm(wsB, { recursive: true, force: true })
const relinked = await b.relinkWorkspace(key, wsB2)
console.log('relink', relinked)
assert.equal(relinked.ok, true)
const lstat = await fsp.lstat(wsB)
assert.equal(lstat.isSymbolicLink(), true)

await a.sync('final-a')
await b.sync('final-b')
console.log('final outbox', await a.outboxStats(), await b.outboxStats())
// Custom incrementsDir: all batches land there even without a peer.
const sharedC = path.join(root, 'shared-c')
const incC = path.join(root, 'increments-c')
const pc = new FakePersistence()
const rc = new FakeRegistry()
const c = makeEngine({
  ctx: makeCtx(pc, rc),
  config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-c'), syncDir: sharedC, incrementsDir: incC },
  log,
})
await rc.create(wsA, 'ws-a')
await c.init()
pc.addSession('session-c', wsA, [
  { type: 'user/message', text: 'c1' },
  { type: 'user/message', text: 'c2' },
])
const reportC = await c.sync('custom')
assert.equal(reportC.outbound.sessions, 1)
const walk = async (dir) => {
  const out = []
  for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
    const target = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...await walk(target))
    else out.push(target)
  }
  return out
}
const filesC = await walk(incC)
assert.ok(filesC.some(file => file.endsWith('.jsonl.zst')))
assert.equal((await c.status()).incrementsDir, incC)
console.log('custom incrementsDir ok', filesC.length)

// Workspace migration: a session attached to another workspace after it was exported
// must be re-exported under the new workspace key instead of the stale cached one.
const wsM1 = path.join(root, 'ws-m1')
const wsM2 = path.join(root, 'ws-m2')
const wsM3 = path.join(root, 'ws-m3')
for (const dir of [wsM1, wsM2, wsM3]) await fsp.mkdir(dir, { recursive: true })
const sharedM = path.join(root, 'shared-m')
const pm = new FakePersistence()
const rm = new FakeRegistry()
const m = makeEngine({
  ctx: makeCtx(pm, rm),
  config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-m'), syncDir: sharedM },
  log,
})
await rm.create(wsM1, 'ws-m1')
await m.init()
pm.addSession('session-moved', wsM1, [
  { type: 'user/message', text: 'm1' },
  { type: 'working-directory/change', data: { cwd: wsM1 } },
])
await m.sync('move-export')
const m1Real = await fsp.realpath(wsM1)
const m2Real = await fsp.realpath(wsM2)
const keyM1 = Object.entries(m.state.workspaces).find(([, record]) => record.path === m1Real)?.[0]
assert.ok(typeof keyM1 === 'string')
assert.equal(m.state.export['session-moved'].workspaceKey, keyM1)

// DSH migration rewrites the header cwd and the registry; the event size is unchanged.
await rm.create(wsM2, 'ws-m2')
pm.sessions.get('session-moved').header.cwd = m2Real
await m.sync('move-rebind')
const keyM2 = Object.entries(m.state.workspaces).find(([, record]) => record.path === m2Real)?.[0]
assert.ok(typeof keyM2 === 'string')
assert.notEqual(keyM2, keyM1)
assert.equal(m.state.export['session-moved'].workspaceKey, keyM2)
const movedDir = path.join(sharedM, 'out', m.state.deviceId, safeSegment('session-moved'))
const movedBatches = (await fsp.readdir(movedDir)).filter(name => name.endsWith('.jsonl.zst'))
assert.ok(movedBatches.length > 0)
for (const name of movedBatches) {
  const batch = unpackBatch(await fsp.readFile(path.join(movedDir, name)))
  assert.equal(batch.meta.workspaceKey, keyM2)
  if (batch.fromSeq === 0) assert.equal(batch.meta.header.cwd, m2Real)
}

// A fresh peer maps the new key to its own directory and creates the session there.
// (Map before init: otherwise the peer auto-binds the remote paths that also exist
// on this machine, which would hide the key used for creation.)
const pn = new FakePersistence()
const rn = new FakeRegistry()
const n = makeEngine({
  ctx: makeCtx(pn, rn),
  config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-n'), syncDir: sharedM },
  log,
})
const mappedNew = await n.mapWorkspace(keyM2, wsM3)
assert.equal(mappedNew.ok, true)
assert.equal(pn.sessions.get('session-moved').header.cwd, await fsp.realpath(wsM3))
await n.init()
console.log('workspace migration rebind ok', keyM1, '->', keyM2)

// Partial producer: batch advertises localEndSeq 5 but only 3 events arrived.
const partialId = 'session-partial-test'
const partialDir = path.join(shared, 'out', 'dev_peerpart', safeSegment(partialId))
await writeFileAtomic(
  path.join(shared, 'meta', 'devices', 'dev_peerpart.json'),
  `${JSON.stringify({
    v: 1,
    id: 'dev_peerpart',
    name: 'Peer Part',
    lastSeenAt: new Date().toISOString(),
    pluginVersion: '0.0.0',
    protocolVersion: PROTOCOL_VERSION,
  }, null, 2)}\n`,
)
const partialBase = {
  kind: 'batch',
  v: 1,
  device: 'dev_peerpart',
  sessionId: partialId,
  workspaceKey: `path:${wsAReal}`,
  originCwd: wsAReal,
  localEndSeq: 5,
  header: { version: 4, id: partialId, createdAt: Date.now(), cwd: wsAReal, isSeeded: false },
  inheritedEventCount: 0,
}
const mkEvents = (from, to) => Array.from({ length: to - from }, (_, index) => ({
  seq: from + index,
  type: 'user/message',
  text: `p${from + index}`,
}))
await writeFileAtomic(
  path.join(partialDir, batchName(0, 3)),
  packBatch({ ...partialBase, fromSeq: 0, toSeq: 3 }, mkEvents(0, 3)),
)
await a.importSessions()
const partialStatus = await a.status()
console.log('partial status', partialStatus.partialSessions)
assert.ok(partialStatus.partialSessions.some(item => item.sessionId === partialId && item.expectedSeq === 5))

await writeFileAtomic(
  path.join(partialDir, batchName(3, 5)),
  packBatch({ ...partialBase, fromSeq: 3, toSeq: 5 }, mkEvents(3, 5)),
)
await a.importSessions()
const completeStatus = await a.status()
assert.ok(!completeStatus.partialSessions.some(item => item.sessionId === partialId))

// Unmapped workspace: the first incoming session creates a placeholder directory
// under workspaceRoot, registers it, and imports the session in the same pass.
const wsRemote = path.join(root, 'remote-project')
await fsp.mkdir(wsRemote, { recursive: true })
const sharedP = path.join(root, 'shared-p')
const pp = new FakePersistence()
const rp = new FakeRegistry()
const remoteProducer = makeEngine({
  ctx: makeCtx(pp, rp),
  config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-pp'), syncDir: sharedP },
  log,
})
await rp.create(wsRemote, 'Team / App')
await remoteProducer.init()
pp.addSession('session-placeholder', wsRemote, [
  { type: 'user/message', text: 'from remote' },
  { type: 'working-directory/change', data: { cwd: wsRemote } },
])
await remoteProducer.sync('producer-placeholder')
const remoteKey = remoteProducer.state.export['session-placeholder'].workspaceKey
assert.ok(remoteKey.startsWith('ws_'))
// The project folder does not exist on the receiving machine.
await fsp.rm(wsRemote, { recursive: true, force: true })

// Turning the switch off restores the old "pending" behavior. Run this while
// only the producer's workspace record exists, so the remote path is missing.
const qd = new FakePersistence()
const rd = new FakeRegistry()
const strict = makeEngine({
  ctx: makeCtx(qd, rd),
  config: { defaultWorkspaceClosed: false,
    stateDir: path.join(root, 'state-strict'),
    syncDir: sharedP,
    workspaceRoot: path.join(root, 'strict-placeholders'),
    createMissingWorkspaces: false,
  },
  log,
})
await strict.init()
assert.equal(qd.sessions.has('session-placeholder'), false)
const strictStatus = await strict.status()
assert.equal(strictStatus.createMissingWorkspaces, false)
assert.equal(strictStatus.pendingWorkspaces.length, 1)
assert.equal(strictStatus.pendingWorkspaces[0].key, remoteKey)

const qp = new FakePersistence()
const rq = new FakeRegistry()
const placeholders = path.join(root, 'placeholders')
const consumer = makeEngine({
  ctx: makeCtx(qp, rq),
  config: { defaultWorkspaceClosed: false,
    stateDir: path.join(root, 'state-pp-consumer'),
    syncDir: sharedP,
    workspaceRoot: placeholders,
  },
  log,
})
await consumer.init()
const importedPlaceholder = qp.sessions.get('session-placeholder')
assert.ok(importedPlaceholder !== undefined)
assert.equal(importedPlaceholder.events.length, 2)
const placeholderDir = path.join(placeholders, 'Team App')
assert.equal(await fsp.realpath(importedPlaceholder.header.cwd), await fsp.realpath(placeholderDir))
assert.equal(importedPlaceholder.events[1].data.cwd, importedPlaceholder.header.cwd)
assert.equal((await consumer.status()).pendingWorkspaces.length, 0)
const consumerRecord = consumer.state.workspaces[remoteKey]
assert.equal(consumerRecord.provisional, true)
assert.equal(consumerRecord.path, importedPlaceholder.header.cwd)
assert.equal(rq.list().length, 1)
assert.deepEqual(rq.list()[0].sessionIds, ['session-placeholder'])
const provisionalText = await consumer.statusText()
assert.ok(provisionalText.includes('占位，项目文件不在本机'))
assert.ok(provisionalText.includes(placeholders))
console.log('placeholder import ok', consumerRecord)

// A remote workspace with no sessions still becomes visible on a new machine:
// the shared workspace record alone creates a placeholder, without waiting for
// a first session or a manual map/sync.
const sharedEmpty = path.join(root, 'shared-empty')
const emptyProducerRoot = path.join(root, 'empty-producer-ws')
await fsp.mkdir(emptyProducerRoot, { recursive: true })
const epPersist = new FakePersistence()
const epRegistry = new FakeRegistry()
await epRegistry.create(emptyProducerRoot, 'Empty Project')
const emptyProducer = makeEngine({
  ctx: makeCtx(epPersist, epRegistry),
  config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-empty-producer'), syncDir: sharedEmpty, deviceName: 'EP' },
  log,
})
await emptyProducer.init()
// Simulate a different machine: the producer's local directory does not exist here.
await fsp.rm(emptyProducerRoot, { recursive: true, force: true })
const ecPersist = new FakePersistence()
const ecRegistry = new FakeRegistry()
const emptyConsumer = makeEngine({
  ctx: makeCtx(ecPersist, ecRegistry),
  config: { defaultWorkspaceClosed: false,
    stateDir: path.join(root, 'state-empty-consumer'), syncDir: sharedEmpty,
    workspaceRoot: path.join(root, 'empty-placeholders'), deviceName: 'EC',
  },
  log,
})
await emptyConsumer.init()
assert.equal(ecPersist.sessions.size, 0)
assert.equal(ecRegistry.list().length, 1)
assert.equal(ecRegistry.list()[0].title, 'Empty Project')
const emptyRecord = Object.values(emptyConsumer.state.workspaces).find(record => record.title === 'Empty Project')
assert.ok(emptyRecord?.provisional === true)
assert.equal((await emptyConsumer.pendingWorkspaces()).length, 0)
console.log('empty remote workspace placeholder ok')

// A later sync must keep the provisional flag and not create a second workspace.
await consumer.sync('consumer-again')
assert.equal(consumer.state.workspaces[remoteKey].provisional, true)
assert.equal(rq.list().length, 1)

// Deleting the placeholder recreates the recorded path instead of a new one.
await fsp.rm(placeholderDir, { recursive: true, force: true })
const recreated = await consumer.resolveImportPath(remoteKey, '/nonexistent')
assert.equal(await fsp.realpath(recreated), await fsp.realpath(placeholderDir))
assert.equal((await fsp.stat(placeholderDir)).isDirectory(), true)

// Relinking a placeholder to a real directory removes the empty placeholder,
// leaves a symlink behind, and migrates the session.
const realProject = path.join(root, 'real-project')
await fsp.mkdir(realProject, { recursive: true })
const relinkedPlaceholder = await consumer.relinkWorkspace(remoteKey, realProject)
assert.equal(relinkedPlaceholder.ok, true)
assert.equal((await fsp.lstat(placeholderDir)).isSymbolicLink(), true)
assert.equal(await fsp.realpath(consumer.state.workspaces[remoteKey].path), await fsp.realpath(realProject))
assert.equal(consumer.state.workspaces[remoteKey].provisional, undefined)
assert.equal(rq.list().length, 1)
assert.deepEqual(rq.list()[0].sessionIds, ['session-placeholder'])

// path: keys (sessions outside any registered workspace) materialize too.
const missingPath = path.join(root, 'loose-project-missing')
const looseDir = await consumer.resolveImportPath(`path:${missingPath}`, missingPath)
assert.equal(await fsp.realpath(looseDir), await fsp.realpath(path.join(placeholders, 'loose-project-missing')))
assert.equal(consumer.state.workspaces[`path:${missingPath}`].provisional, true)

// An existing unrelated folder under the root is never adopted; the placeholder
// gets the hash suffix instead.
const occupied = path.join(placeholders, 'Occupied')
await fsp.mkdir(occupied, { recursive: true })
const occupiedKey = 'ws_occupied_test'
const occupiedPath = await consumer.resolveImportPath(occupiedKey, path.join(root, 'from-remote', 'Occupied'))
assert.ok(occupiedPath !== undefined)
assert.notEqual(await fsp.realpath(occupiedPath), await fsp.realpath(occupied))
assert.ok(path.basename(occupiedPath).startsWith('Occupied-'))
assert.equal(consumer.state.workspaces[occupiedKey].provisional, true)
const occupiedReal = await fsp.realpath(occupied)
assert.equal(rq.list().some(workspace => workspace.path === occupiedReal), false)

// Workspace exclusion: a workspace stops exporting and importing on this
// machine, other workspaces keep syncing, and re-including resends history.
const sharedX = path.join(root, 'shared-x')
const wsX = path.join(root, 'ws-x')
const wsY = path.join(root, 'ws-y')
for (const dir of [wsX, wsY]) await fsp.mkdir(dir, { recursive: true })
const pex = new FakePersistence()
const rex = new FakeRegistry()
const pey = new FakePersistence()
const rey = new FakeRegistry()
await rex.create(wsX, 'ws-x')
await rex.create(wsY, 'ws-y')
const ex = makeEngine({
  ctx: makeCtx(pex, rex),
  config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-ex'), syncDir: sharedX },
  log,
})
const ey = makeEngine({
  ctx: makeCtx(pey, rey),
  config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-ey'), syncDir: sharedX },
  log,
})
await ex.init()
await ey.init()
const wsXReal = await fsp.realpath(wsX)
const keyX = Object.entries(ex.state.workspaces).find(([, record]) => record.path === wsXReal)?.[0]
assert.ok(typeof keyX === 'string')
const keyXy = Object.entries(ey.state.workspaces).find(([, record]) => record.path === wsXReal)?.[0]
assert.equal(keyXy, keyX)

pex.addSession('ex-1', wsX, [
  { type: 'user/message', text: 'before exclusion' },
])
pex.addSession('keep-1', wsY, [
  { type: 'user/message', text: 'other workspace' },
])
await ex.sync('ex-first-export')
await ey.sync('ex-first-import')
assert.equal(pey.sessions.get('ex-1').events.length, 1)
assert.equal(pey.sessions.get('keep-1').events.length, 1)

const excludedOnce = await ex.setWorkspaceExcluded(keyX, true)
assert.equal(excludedOnce.ok, true)
assert.match(excludedOnce.text, /已排除工作区/)
assert.equal(ex.state.workspaces[keyX].excluded, true)
assert.equal(ex.state.export['ex-1'], undefined)
const exOutboxDir = path.join(sharedX, 'out', ex.state.deviceId)
const exOneFiles = await fsp.readdir(path.join(exOutboxDir, safeSegment('ex-1'))).catch(() => [])
assert.equal(exOneFiles.filter(name => name.endsWith('.jsonl.zst')).length, 0)
assert.equal(await pathExists(path.join(exOutboxDir, safeSegment('keep-1'))), true)
const statesAfterExclude = await ex.workspaceSyncStates()
assert.equal(statesAfterExclude.find(item => item.key === keyX)?.excluded, true)
assert.ok((await ex.statusText()).includes('仅本机排除同步'))

pex.appendEvents('ex-1', [{ type: 'user/message', text: 'while excluded' }])
pex.addSession('ex-2', wsX, [{ type: 'user/message', text: 'new while excluded' }])
pex.appendEvents('keep-1', [{ type: 'user/message', text: 'keep going' }])
const excludedReport = await ex.sync('ex-export-while-excluded')
assert.equal(excludedReport.outbound.excluded, 2)
assert.equal(excludedReport.outbound.sessions, 1)
assert.equal(await pathExists(path.join(sharedX, 'out', ex.state.deviceId, safeSegment('ex-1'))), false)
assert.equal(await pathExists(path.join(sharedX, 'out', ex.state.deviceId, safeSegment('ex-2'))), false)
await ey.sync('ex-import-while-excluded')
assert.equal(pey.sessions.get('ex-1').events.length, 1)
assert.equal(pey.sessions.has('ex-2'), false)
assert.equal(pey.sessions.get('keep-1').events.length, 2)

// Re-including starts the excluded workspace over: the whole history is sent
// again, and the peer catches up without a conflict.
const includedAgain = await ex.setWorkspaceExcluded(wsX, false)
assert.equal(includedAgain.ok, true)
assert.equal(ex.state.workspaces[keyX].excluded, undefined)
await ex.sync('ex-reinclude-export')
await ey.sync('ex-reinclude-import')
assert.equal(pey.sessions.get('ex-1').events.length, 2)
assert.equal(pey.sessions.get('ex-2').events.length, 1)
assert.equal(ey.state.export['ex-1'].workspaceKey, keyX)

// Import-side exclusion: Y publishes its exclusion, so X reclaims its new
// batch at once instead of retaining it for an ACK that will never come. Y
// stays behind until it re-includes, then X resends the whole history.
const excludedOnY = await ey.setWorkspaceExcluded('ws-x', true)
assert.equal(excludedOnY.ok, true)
assert.equal(excludedOnY.removed, true)
assert.ok(excludedOnY.removedSessions >= 1)
assert.equal(pey.sessions.has('ex-1'), false)
assert.equal(pey.sessions.get('keep-1').events.length, 2)
assert.equal(ey.state.workspaces[keyX].detached, true)
assert.equal(ey.state.workspaces[keyX].excluded, true)
assert.equal(ey.state.workspaces[keyX].workspaceId, undefined)
assert.equal(rey.list().some(workspace => workspace.path === wsXReal), false)
assert.equal((await ey.workspaceSyncStates()).some(item => item.key === keyX), false)
assert.ok((await ey.statusText()).includes('本机已排除并移除'))
assert.equal(
  (await ey.status()).localExcludedWorkspaces.some(item => item.key === keyX),
  true,
)
const yExclusionDoc = JSON.parse(await fsp.readFile(
  path.join(sharedX, 'meta', 'exclusions', `${safeSegment(ey.state.deviceId)}.json`),
  'utf8',
))
assert.deepEqual(yExclusionDoc.excluded, [keyX])
pex.appendEvents('ex-1', [{ type: 'user/message', text: 'after Y excluded' }])
await ex.sync('ex-export-after-y-exclude')
assert.equal(await pathExists(path.join(sharedX, 'out', ex.state.deviceId, safeSegment('ex-1'))), false)
await ey.sync('ex-y-skip-import')
assert.equal(pey.sessions.has('ex-1'), false)
assert.equal(ey.lastReport.inbound.excluded, 0)

const includedOnY = await ey.setWorkspaceExcluded(keyX, false)
assert.equal(includedOnY.ok, true)
assert.equal((await ey.status()).localExcludedWorkspaces.length, 0)
assert.equal(rey.list().some(workspace => workspace.path === wsXReal), true)
const yResumedDoc = JSON.parse(await fsp.readFile(
  path.join(sharedX, 'meta', 'exclusions', `${safeSegment(ey.state.deviceId)}.json`),
  'utf8',
))
assert.deepEqual(yResumedDoc.excluded, [])
assert.equal(typeof yResumedDoc.resumed[keyX], 'string')
await ex.sync('ex-resend-after-reinclude')
await ey.sync('ex-y-include-import')
assert.equal(pey.sessions.get('ex-1').events.length, 3)
assert.equal(pey.sessions.get('ex-1').events[2].text, 'after Y excluded')

// Exclusion-aware reclaim with three devices: A excludes the shared workspace
// while B and C keep it. B stops waiting for A but still waits for C, and a
// later re-include makes B resend the reclaimed history.
const sharedR = path.join(root, 'shared-reclaim')
const reclaimA = path.join(root, 'reclaim-a')
const reclaimB = path.join(root, 'reclaim-b')
const reclaimC = path.join(root, 'reclaim-c')
for (const dir of [reclaimA, reclaimB, reclaimC]) await fsp.mkdir(dir, { recursive: true })
const pRA = new FakePersistence()
const rRA = new FakeRegistry()
const pRB = new FakePersistence()
const rRB = new FakeRegistry()
const pRC = new FakePersistence()
const rRC = new FakeRegistry()
await rRA.create(reclaimA, 'reclaim')
await rRB.create(reclaimB, 'reclaim')
await rRC.create(reclaimC, 'reclaim')
const rma = makeEngine({
  ctx: makeCtx(pRA, rRA),
  config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-r-a'), syncDir: sharedR },
  log,
})
const rmb = makeEngine({
  ctx: makeCtx(pRB, rRB),
  config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-r-b'), syncDir: sharedR },
  log,
})
const rmc = makeEngine({
  ctx: makeCtx(pRC, rRC),
  config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-r-c'), syncDir: sharedR },
  log,
})
await rma.init()
await rmb.init()
await rmc.init()
const keyR = Object.keys(rma.state.workspaces)[0]
assert.equal(Object.keys(rmb.state.workspaces)[0], keyR)
assert.equal(Object.keys(rmc.state.workspaces)[0], keyR)
const reclaimBatches = async (engine, sessionId) => {
  const directory = path.join(sharedR, 'out', safeSegment(engine.state.deviceId), safeSegment(sessionId))
  return (await fsp.readdir(directory).catch(() => [])).filter(name => name.endsWith('.jsonl.zst'))
}

// Baseline: B's session reaches A and C, then B reclaims its batch.
pRB.addSession('reclaim-1', reclaimB, [{ type: 'user/message', text: 'b1' }])
await rmb.sync('r-b1')
await rmc.sync('r-c1')
await rma.sync('r-a1')
await rmb.sync('r-b2')
assert.equal(pRA.sessions.get('reclaim-1').events.length, 1)
assert.equal((await reclaimBatches(rmb, 'reclaim-1')).length, 0)

const excludedA = await rma.setWorkspaceExcluded(keyR, true)
assert.equal(excludedA.ok, true)
const rExclusionDoc = JSON.parse(await fsp.readFile(
  path.join(sharedR, 'meta', 'exclusions', `${safeSegment(rma.state.deviceId)}.json`),
  'utf8',
))
assert.deepEqual(rExclusionDoc.excluded, [keyR])

pRB.appendEvents('reclaim-1', [{ type: 'user/message', text: 'b2' }])
await rmb.sync('r-b3')
assert.equal((await reclaimBatches(rmb, 'reclaim-1')).length, 1)
// A skips the batch and never acknowledges it...
await rma.sync('r-a2')
assert.equal(pRA.sessions.get('reclaim-1').events.length, 1)
assert.equal(rma.lastReport.inbound.excluded, 1)
// ... but B still waits for C, the remaining included peer.
await rmb.sync('r-b4')
assert.equal((await reclaimBatches(rmb, 'reclaim-1')).length, 1)
await rmc.sync('r-c2')
assert.equal(pRC.sessions.get('reclaim-1').events.length, 2)
await rmb.sync('r-b5')
assert.equal((await reclaimBatches(rmb, 'reclaim-1')).length, 0)

// Re-including publishes a resume stamp; B sends the full history even though
// it already reclaimed the batches, so A catches up after all.
const includedA = await rma.setWorkspaceExcluded(keyR, false)
assert.equal(includedA.ok, true)
const rResumedDoc = JSON.parse(await fsp.readFile(
  path.join(sharedR, 'meta', 'exclusions', `${safeSegment(rma.state.deviceId)}.json`),
  'utf8',
))
assert.deepEqual(rResumedDoc.excluded, [])
assert.equal(typeof rResumedDoc.resumed[keyR], 'string')
await rmb.sync('r-b6')
assert.ok((await reclaimBatches(rmb, 'reclaim-1')).length >= 1)
await rma.sync('r-a3')
assert.equal(pRA.sessions.get('reclaim-1').events.length, 2)
assert.equal(pRA.sessions.get('reclaim-1').events[1].text, 'b2')
await rmb.sync('r-b7')
assert.equal((await reclaimBatches(rmb, 'reclaim-1')).length, 0)

// An excluded workspace keeps the last synced seq in the shared catalog, so a
// peer that was offline still sees its copy is incomplete; excluding locally
// then unblocks the session instead of leaving it stuck forever.
pRB.appendEvents('reclaim-1', [{ type: 'user/message', text: 'b3' }])
await rmb.sync('r-b8')
await rma.sync('r-a4')
assert.equal(pRA.sessions.get('reclaim-1').events.length, 3)
await rmb.setWorkspaceExcluded(keyR, true)
await rmb.sync('r-b-exclude')
await rma.setWorkspaceExcluded(keyR, true)
await rma.sync('r-a-exclude')
assert.equal((await reclaimBatches(rmb, 'reclaim-1')).length, 0)
assert.equal((await reclaimBatches(rma, 'reclaim-1')).length, 0)
const heldCatalog = JSON.parse(await fsp.readFile(
  path.join(sharedR, 'meta', 'catalog', `${safeSegment(rma.state.deviceId)}.json`),
  'utf8',
))
assert.equal(heldCatalog.sessions['reclaim-1'].seq, 3)

await rmc.sync('r-c-boot')
const partialBeforeExclude = await rmc.computePartialSessions()
assert.ok(partialBeforeExclude.some(item => item.sessionId === 'reclaim-1'
  && item.localSeq === 2 && item.expectedSeq === 3))
await rmc.setWorkspaceExcluded(keyR, true)
assert.equal((await rmc.computePartialSessions()).some(item => item.sessionId === 'reclaim-1'), false)
assert.equal(pRC.sessions.has('reclaim-1'), false)
assert.equal(rmc.state.workspaces[keyR].detached, true)
assert.equal(rmc.state.workspaces[keyR].excluded, true)

// Both A and C re-include: A resends the whole history and C catches up.
await rmc.setWorkspaceExcluded(keyR, false)
await rma.setWorkspaceExcluded(keyR, false)
await rma.sync('r-a-recover')
await rmc.sync('r-c-recover')
assert.equal(pRC.sessions.get('reclaim-1').events.length, 3)
assert.equal(pRC.sessions.get('reclaim-1').events[2].text, 'b3')

// Resolve helpers used by commands: key, title, path, and local workspace id.
assert.equal((await ex.resolveWorkspaceRef(keyX)).key, keyX)
assert.equal((await ex.resolveWorkspaceRef('ws-x')).key, keyX)
assert.equal((await ex.resolveWorkspaceRef(wsX)).key, keyX)
assert.equal((await ex.resolveWorkspaceRef(rex.list().find(workspace => workspace.path === wsXReal).id)).key, keyX)
const unknown = await ex.setWorkspaceExcluded('no-such-workspace', true)
assert.equal(unknown.ok, false)

// The flag survives a restart but never enters the shared workspace mapping.
await ex.setWorkspaceExcluded(keyX, true)
const reloaded = makeEngine({
  ctx: makeCtx(pex, rex),
  config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-ex'), syncDir: sharedX },
  log,
})
await reloaded.prepare()
assert.equal(reloaded.state.workspaces[keyX].excluded, true)
const sharedWorkspaceFile = JSON.parse(await fsp.readFile(
  path.join(sharedX, 'meta', 'workspaces', `${safeSegment(ex.state.deviceId)}.json`),
  'utf8',
))
assert.equal(sharedWorkspaceFile.workspaces.some(item => 'excluded' in item), false)
console.log('workspace exclusion ok', keyX)

// ── Legacy participant exclusion migrates to removal; live sessions defer ──
{
  const sharedM = path.join(root, 'shared-exclusion-migrate')
  const migDirA = path.join(root, 'mig-a')
  const migDirB = path.join(root, 'mig-b')
  for (const dir of [migDirA, migDirB]) await fsp.mkdir(dir, { recursive: true })
  const pMigA = new FakePersistence(), rMigA = new FakeRegistry()
  const pMigB = new FakePersistence(), rMigB = new FakeRegistry()
  await rMigA.create(migDirA, 'Exclusion Migration')
  await rMigB.create(migDirB, 'Exclusion Migration')
  const live = new Set()
  const migCtxB = makeCtx(pMigB, rMigB)
  const baseGet = migCtxB.get.bind(migCtxB)
  migCtxB.get = name => (
    name === 'agents' || name === 'sessions'
      ? { get: id => live.has(id) }
      : baseGet(name)
  )
  const migA = makeEngine({
    ctx: makeCtx(pMigA, rMigA),
    config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-mig-a'), syncDir: sharedM, deviceName: 'MigA' },
    log,
  })
  const migB = makeEngine({
    ctx: migCtxB,
    config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-mig-b'), syncDir: sharedM, deviceName: 'MigB' },
    log,
  })
  await migA.init()
  await migB.init()
  const keyMig = Object.keys(migA.state.workspaces)[0]
  assert.ok(migB.state.workspaces[keyMig] !== undefined)
  pMigA.addSession('mig-1', migDirA, [{ type: 'user/message', text: 'one' }])
  await migA.sync('mig-a1')
  await migB.sync('mig-b1')
  assert.equal(pMigB.sessions.get('mig-1').events.length, 1)

  // State from before the new semantics: excluded flag but the local copy is
  // still present. The next reconcile pass removes it and keeps the tombstone.
  migB.state.workspaces[keyMig].excluded = true
  await migB.persistState()
  await migB.sync('mig-legacy-excluded')
  assert.equal(migB.state.workspaces[keyMig].detached, true)
  assert.equal(migB.state.workspaces[keyMig].excluded, true)
  assert.equal(pMigB.sessions.has('mig-1'), false)
  assert.equal((await migB.workspaceSyncStates()).some(item => item.key === keyMig), false)

  // Include restores the workspace, then excluding while the session is live
  // must keep the workspace hidden and retry the session deletion later.
  assert.equal((await migB.setWorkspaceExcluded(keyMig, false)).ok, true)
  await migA.sync('mig-a2')
  await migB.sync('mig-b2')
  assert.equal(pMigB.sessions.get('mig-1').events.length, 1)
  live.add('mig-1')
  const liveExclude = await migB.setWorkspaceExcluded(keyMig, true)
  assert.equal(liveExclude.ok, true)
  assert.equal(liveExclude.removed, true)
  assert.equal(liveExclude.pending, 1)
  assert.equal(pMigB.sessions.has('mig-1'), true)
  assert.equal(migB.state.workspaces[keyMig].detached, true)
  assert.equal(migB.state.workspaces[keyMig].excluded, true)
  assert.equal(migB.state.workspaces[keyMig].detachPending, true)
  await migB.sync('mig-live-still-open')
  assert.equal(pMigB.sessions.has('mig-1'), true)
  live.delete('mig-1')
  await migB.sync('mig-live-finished')
  assert.equal(pMigB.sessions.has('mig-1'), false)
  assert.equal(migB.state.workspaces[keyMig].detachPending, false)
  assert.equal(migB.state.workspaces[keyMig].detached, true)
  assert.equal(migB.state.workspaces[keyMig].excluded, true)
  console.log('participant exclusion migration + deferred live purge ok')
}

// ── Participant purge clears the same local DSH artifacts as a thorough delete ──
{
  const sharedClean = path.join(root, 'shared-cleanup')
  const cleanDirA = path.join(root, 'clean-a')
  const cleanDirB = path.join(root, 'clean-b')
  const cleanOther = path.join(root, 'clean-other')
  for (const dir of [cleanDirA, cleanDirB, cleanOther]) await fsp.mkdir(dir, { recursive: true })
  const pCleanA = new FakePersistence()
  const rCleanA = new FakeRegistry()
  const pCleanB = new FakePersistence()
  const rCleanB = new FakeRegistry()
  const cacheCleanB = new FakeProjectionCache()
  await rCleanA.create(cleanDirA, 'Cleanup Project')
  await rCleanB.create(cleanDirB, 'Cleanup Project')
  const cleanA = makeEngine({
    ctx: makeCtx(pCleanA, rCleanA),
    config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-clean-a'), syncDir: sharedClean, deviceName: 'CleanA' },
    log,
  })
  const cleanB = makeEngine({
    ctx: makeCtx(pCleanB, rCleanB, cacheCleanB),
    config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-clean-b'), syncDir: sharedClean, deviceName: 'CleanB' },
    log,
  })
  await cleanA.init()
  await cleanB.init()
  const keyClean = Object.keys(cleanA.state.workspaces)[0]
  assert.equal(Object.keys(cleanB.state.workspaces)[0], keyClean)
  pCleanA.addSession('clean-1', cleanDirA, [{ type: 'user/message', text: 'cleanup' }])
  await cleanA.sync('clean-a1')
  await cleanB.sync('clean-b1')
  assert.ok(pCleanB.sessions.has('clean-1'))
  cacheCleanB.records.set('clean-1', { identity: {}, rows: {} })
  rCleanB.archived.push('clean-1')
  rCleanB.pinned.push('clean-1')

  const cleanStart = await cleanA.closeWorkspace(keyClean)
  assert.equal(cleanStart.ok, true)
  await cleanB.sync('clean-b-seal')
  await cleanA.sync('clean-a-commit')
  await cleanB.sync('clean-b-ack')
  await cleanA.sync('clean-a-closed')

  // A delegated child with a different cwd still belongs to the removed set.
  pCleanB.addSession('clean-child', cleanOther, [{ type: 'user/message', text: 'child' }])
  pCleanB.sessions.get('clean-child').header.parentSession = 'clean-1'
  cacheCleanB.records.set('clean-child', { identity: {}, rows: {} })
  rCleanB.pinned.push('clean-child')
  const cleanRefreshesBefore = rCleanB.headerIndexRefreshes
  const originalCleanDelete = rCleanB.delete.bind(rCleanB)
  let failCleanDelete = true
  rCleanB.delete = async id => {
    if (failCleanDelete) {
      failCleanDelete = false
      throw new Error('simulated registry failure')
    }
    return originalCleanDelete(id)
  }
  await cleanB.sync('clean-b-purge')
  const cleanDirBReal = await fsp.realpath(cleanDirB)

  assert.equal(pCleanB.sessions.has('clean-1'), false)
  assert.equal(pCleanB.sessions.has('clean-child'), false)
  assert.equal(cacheCleanB.records.has('clean-1'), false)
  assert.equal(cacheCleanB.records.has('clean-child'), false)
  assert.deepEqual([...rCleanB.archived], [])
  assert.deepEqual([...rCleanB.pinned], [])
  assert.ok(rCleanB.headerIndexRefreshes > cleanRefreshesBefore)
  assert.equal(cleanB.state.workspaces[keyClean]?.detached, true)
  assert.equal(cleanB.state.workspaces[keyClean]?.detachPending, true)
  assert.equal(rCleanB.list().some(workspace => workspace.path === cleanDirBReal), true)
  await cleanB.sync('clean-b-purge-retry')
  assert.equal(rCleanB.list().some(workspace => workspace.path === cleanDirBReal), false)
  assert.equal(cleanB.state.workspaces[keyClean], undefined)
  assert.deepEqual(Object.keys(cleanB.state.workspaces), [], 'the failed unregister retry must not leave a fresh key for the same workspace')
  assert.equal(await pathExists(pCleanB.dir), false)
  const cleanBDevice = safeSegment(cleanB.state.deviceId)
  const cleanBShared = async name => JSON.parse(await fsp.readFile(
    path.join(sharedClean, 'meta', name, `${cleanBDevice}.json`),
    'utf8',
  ))
  assert.equal((await cleanBShared('workspaces')).workspaces.some(item => item.key === keyClean), false)
  const cleanBCatalog = await cleanBShared('catalog')
  assert.equal(Object.hasOwn(cleanBCatalog.sessions, 'clean-1'), false)
  assert.equal(Object.hasOwn(cleanBCatalog.sessions, 'clean-child'), false)
  const cleanBAcks = await cleanBShared('acks')
  assert.equal(Object.keys(cleanBAcks.acks).some(key => key.endsWith('/clean-1') || key.endsWith('/clean-child')), false)
  assert.deepEqual((await cleanBShared('exclusions')).excluded, [])
  // The only intentional per-session leftovers are the unarchive LWW stamps.
  const cleanBArchive = await cleanBShared('archive')
  assert.equal(cleanBArchive.records['clean-1']?.archived, false)
  assert.equal(cleanB.state.archiveRecords['clean-1']?.archived, false)
  console.log('participant purge clears projection/pin/lineage/header-index/empty project dir ok')
}

// A nested workspace blocks the local purge, matching the migration plugin's delete guard.
{
  const sharedNested = path.join(root, 'shared-nested')
  const nestedRoot = path.join(root, 'nested-root')
  const nestedChild = path.join(nestedRoot, 'child')
  await fsp.mkdir(nestedChild, { recursive: true })
  const pNested = new FakePersistence()
  const rNested = new FakeRegistry()
  await rNested.create(nestedRoot, 'Nested Root')
  await rNested.create(nestedChild, 'Nested Child')
  const nestedEngine = makeEngine({
    ctx: makeCtx(pNested, rNested),
    config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-nested'), syncDir: sharedNested },
    log,
  })
  await nestedEngine.init()
  const nestedRootReal = await fsp.realpath(nestedRoot)
  const nestedKey = Object.keys(nestedEngine.state.workspaces)
    .find(key => nestedEngine.state.workspaces[key].path === nestedRootReal)
  assert.ok(typeof nestedKey === 'string')
  pNested.addSession('nested-1', nestedRoot, [{ type: 'user/message', text: 'nested' }])
  const nestedResult = await nestedEngine.purgeClosedWorkspace(
    nestedKey,
    { owner: 'other-device', ownerName: 'Owner', closedAt: new Date().toISOString() },
    { keepRecord: true },
  )
  assert.match(nestedResult.blocked ?? '', /其它工作区/)
  assert.equal(pNested.sessions.has('nested-1'), true)
  assert.equal(rNested.list().some(workspace => workspace.path === nestedRootReal), true)
  const rootBlock = await nestedEngine.workspacePurgeBlockReason(
    { path: path.parse(root).root },
    rNested,
  )
  assert.match(rootBlock ?? '', /根目录/)
  console.log('nested workspace blocks participant purge ok')
}

// A participant's local exclusion marker is a rejoin ticket, not permanent
// state: once the creator closes or reopens the set, the participant forgets
// it and a later open workspace is adopted as a fresh participant.
{
  const checkExcludedParticipantRejoin = async (name, observeClosed) => {
    const sharedEx = path.join(root, `shared-${name}`)
    const exDirA = path.join(root, `${name}-a`)
    const exDirB = path.join(root, `${name}-b`)
    for (const dir of [exDirA, exDirB]) await fsp.mkdir(dir, { recursive: true })
    const pExA = new FakePersistence(), rExA = new FakeRegistry()
    const pExB = new FakePersistence(), rExB = new FakeRegistry()
    await rExA.create(exDirA, name)
    await rExB.create(exDirB, name)
    const exA = makeEngine({
      ctx: makeCtx(pExA, rExA),
      config: { defaultWorkspaceClosed: false, stateDir: path.join(root, `state-${name}-a`), syncDir: sharedEx, deviceName: `${name} A` },
      log,
    })
    const exB = makeEngine({
      ctx: makeCtx(pExB, rExB),
      config: { defaultWorkspaceClosed: false, stateDir: path.join(root, `state-${name}-b`), syncDir: sharedEx, deviceName: `${name} B` },
      log,
    })
    await exA.init()
    await exB.init()
    const keyEx = Object.keys(exA.state.workspaces)[0]
    assert.ok(exB.state.workspaces[keyEx] !== undefined)
    pExA.addSession(`${name}-1`, exDirA, [{ type: 'user/message', text: 'one' }])
    await exA.sync(`${name}-a1`)
    await exB.sync(`${name}-b1`)
    assert.equal((await exB.setWorkspaceExcluded(keyEx, true)).ok, true)
    assert.equal(exB.state.workspaces[keyEx]?.excluded, true)
    assert.equal(exB.state.workspaces[keyEx]?.detached, true)
    assert.equal((await exA.closeWorkspace(keyEx)).ok, true)
    if (observeClosed) {
      await exB.sync(`${name}-b-closed`)
      assert.equal(exB.state.workspaces[keyEx], undefined)
    }
    assert.equal((await exA.reopenWorkspace(keyEx)).ok, true)
    await exA.sync(`${name}-a-reopen`)
    await exB.sync(`${name}-b-rejoin`)
    await exA.sync(`${name}-a-resend`)
    await exB.sync(`${name}-b-rejoin-import`)
    assert.ok(exB.state.workspaces[keyEx] !== undefined)
    assert.equal(exB.state.workspaces[keyEx].excluded, undefined)
    assert.equal(exB.state.workspaces[keyEx].detached, undefined)
    assert.equal(pExB.sessions.get(`${name}-1`)?.events.length, 1)
    const exclusionDoc = JSON.parse(await fsp.readFile(
      path.join(sharedEx, 'meta', 'exclusions', `${safeSegment(exB.state.deviceId)}.json`),
      'utf8',
    ))
    assert.deepEqual(exclusionDoc.excluded, [])
  }
  await checkExcludedParticipantRejoin('excluded-rejoin', true)
  await checkExcludedParticipantRejoin('excluded-reopen', false)
  console.log('participant local exclusion marker is forgotten on close/reopen ok')
}

// ── Workspace creator ownership and creator-managed close / reopen ──────────
// A puts a workspace into sync first, so A owns that set. Only A may close it.
// B and C learn it is closed and remove their local workspace and sessions.
// When A reopens, the full history is uploaded again before the open state is
// published, and B/C rebuild the workspace from that complete set.
const sharedL = path.join(root, 'shared-lifecycle')
const lifeA = path.join(root, 'life-a')
const lifeB = path.join(root, 'life-b')
const lifeC = path.join(root, 'life-c')
for (const dir of [lifeA, lifeB, lifeC]) await fsp.mkdir(dir, { recursive: true })
const pLA = new FakePersistence()
const rLA = new FakeRegistry()
const pLB = new FakePersistence()
const rLB = new FakeRegistry()
const pLC = new FakePersistence()
const rLC = new FakeRegistry()
await rLA.create(lifeA, 'Shared Project')
await rLB.create(lifeB, 'Shared Project')
await rLC.create(lifeC, 'Shared Project')
const lla = makeEngine({
  ctx: makeCtx(pLA, rLA),
  config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-life-a'), syncDir: sharedL, deviceName: 'A' },
  log,
})
const llb = makeEngine({
  ctx: makeCtx(pLB, rLB),
  config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-life-b'), syncDir: sharedL, deviceName: 'B' },
  log,
})
const llc = makeEngine({
  ctx: makeCtx(pLC, rLC),
  config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-life-c'), syncDir: sharedL, deviceName: 'C' },
  log,
})
await lla.init()
await llb.init()
await llc.init()
const keyL = Object.keys(lla.state.workspaces)[0]
assert.equal(Object.keys(llb.state.workspaces)[0], keyL)
assert.equal(Object.keys(llc.state.workspaces)[0], keyL)
const lifeFile = path.join(sharedL, 'meta', 'lifecycle', `${safeSegment(keyL)}.json`)
const readLife = async () => JSON.parse(await fsp.readFile(lifeFile, 'utf8'))
const lifeBatches = async (engine, sessionId) => {
  const directory = path.join(sharedL, 'out', safeSegment(engine.state.deviceId), safeSegment(sessionId))
  return (await fsp.readdir(directory).catch(() => [])).filter(name => name.endsWith('.jsonl.zst'))
}
let life = await readLife()
assert.equal(life.state, 'open')
assert.equal(life.owner, lla.state.deviceId)
assert.equal(life.ownerName, 'A')
assert.equal(life.generation, 1)

// Migration from a release without lifecycle documents: all three devices
// already publish the same key. The oldest workspace registration becomes the
// creator instead of every device waiting for someone else to claim it.
await fsp.rm(lifeFile)
rLA.list()[0].createdAt = '2026-01-01T00:00:00.000Z'
rLB.list()[0].createdAt = '2026-01-02T00:00:00.000Z'
rLC.list()[0].createdAt = '2026-01-03T00:00:00.000Z'
await lla.refreshWorkspaces()
await llb.refreshWorkspaces()
await llc.refreshWorkspaces()
await lla.reconcileWorkspaceLifecycles()
await llb.reconcileWorkspaceLifecycles()
await llc.reconcileWorkspaceLifecycles()
life = await readLife()
assert.equal(life.owner, lla.state.deviceId)
assert.equal(life.ownerName, 'A')

pLA.addSession('life-1', lifeA, [
  { type: 'user/message', text: 'created by A' },
])
await lla.sync('life-a1')
await llb.sync('life-b1')
await llc.sync('life-c1')
assert.equal(pLB.sessions.get('life-1').events.length, 1)
assert.equal(pLC.sessions.get('life-1').events.length, 1)
// Importing from another device records a lightweight origin for the runtime context.
assert.equal(llb.state.sessionOrigins['life-1']?.deviceId, lla.state.deviceId)
assert.equal(llb.state.sessionOrigins['life-1']?.deviceName, 'A')
assert.match(llb.sessionSyncContext('life-1'), /Cross-device sync: this conversation was synced from "A" and is now on "B"/)
assert.equal(lla.sessionSyncContext('life-1'), '')

// Only the creator can close the shared set.
const deniedClose = await llb.closeWorkspace(keyL)
assert.equal(deniedClose.ok, false)
assert.match(deniedClose.text, /只有创建者 A/)
assert.equal((await readLife()).state, 'open')
assert.equal(rLB.list().length, 1)
assert.equal(pLB.sessions.get('life-1').events.length, 1)

// ── Graceful close: A offline while B still has a new increment ────────────
// Closing starts a drain. Peers keep their copy, flush and seal what they have;
// the creator only publishes `closed` after importing those sealed increments.
const started = await lla.closeWorkspace(keyL)
assert.equal(started.ok, true)
assert.equal(started.closing, true)
life = await readLife()
assert.equal(life.state, 'closing')
assert.equal(life.generation, 2)
assert.equal(lla.state.workspaces[keyL].closing, true)
assert.equal(lla.state.workspaces[keyL].excluded, undefined)
assert.equal(lla.state.workspaces[keyL].closed, false)
assert.equal(pLA.sessions.get('life-1').events.length, 1)

// A is offline now. B adds an increment and syncs while the lifecycle is
// moving to `closing`: its copy stays, the new increment is exported, and it
// publishes a seal for the closing generation.
pLB.appendEvents('life-1', [{ type: 'user/message', text: 'from B while A offline' }])
await llb.sync('life-b-while-closing')
assert.equal(pLB.sessions.get('life-1').events.length, 2)
assert.equal(rLB.list().length, 1)
assert.equal(llb.state.workspaces[keyL].detached, undefined)
const sealBFile = path.join(
  sharedL, 'meta', 'lifecycle-seals', safeSegment(keyL), `${safeSegment(llb.state.deviceId)}.json`,
)
const sealB = JSON.parse(await fsp.readFile(sealBFile, 'utf8'))
assert.equal(sealB.generation, life.generation)
assert.equal(sealB.sessions['life-1'], 2)
assert.equal((await readLife()).state, 'closing')
// The participant hides the workspace (and its session rows) as soon as it
// sees closing, without touching any data.
const bHiddenState = (await llb.workspaceSyncStates()).find(item => item.key === keyL)
assert.equal(bHiddenState?.closing, true)
assert.equal(bHiddenState?.hidden, true)
assert.equal(bHiddenState?.isOwner, false)
assert.equal(bHiddenState?.hiddenSessionIds.includes('life-1'), true)
const aClosingState = (await lla.workspaceSyncStates()).find(item => item.key === keyL)
assert.equal(aClosingState?.hidden, false)
assert.equal(lla.state.workspaces[keyL].detached, undefined)

// A comes back online before C has sealed: it imports B's increment but must
// keep waiting for C — the set is not closed yet.
assert.equal(pLA.sessions.get('life-1').events.length, 1)
assert.equal((await readLife()).state, 'closing')
await lla.sync('life-a-midclosing')
assert.equal(pLA.sessions.get('life-1').events.length, 2)
assert.equal(pLA.sessions.get('life-1').events[1].text, 'from B while A offline')
assert.equal((await readLife()).state, 'closing')
assert.equal(lla.state.workspaces[keyL].excluded, undefined)

// C seals too and keeps its copy.
await llc.sync('life-c-while-closing')
assert.equal(llc.state.workspaces[keyL].detached, undefined)
assert.equal(rLC.list().length, 1)

// Once every participant has sealed and its increments have arrived, the
// creator publishes `committing` and waits for each participant to confirm
// that exact seal. Only after those acks does it become `closed`.
await lla.sync('life-a-online')
assert.equal(pLA.sessions.get('life-1').events.length, 2)
assert.equal(pLA.sessions.get('life-1').events[1].text, 'from B while A offline')
life = await readLife()
assert.equal(life.state, 'committing')
await llb.sync('life-b-commit-ack')
await llc.sync('life-c-commit-ack')
assert.equal((await readLife()).state, 'committing')
const ackB = JSON.parse(await fsp.readFile(
  path.join(sharedL, 'meta', 'lifecycle-acks', safeSegment(keyL), `${safeSegment(llb.state.deviceId)}.json`),
  'utf8',
))
assert.equal(ackB.generation, life.generation)
assert.equal(ackB.sessions['life-1'], 2)
await lla.sync('life-a-close')
life = await readLife()
assert.equal(life.state, 'closed')
assert.equal(typeof life.closedAt, 'string')
assert.equal(lla.state.workspaces[keyL].closed, true)
assert.equal(lla.state.workspaces[keyL].excluded, true)
assert.equal(lla.state.workspaces[keyL].notEnabled, false, 'an explicitly closed workspace is not the not-enabled state')
assert.equal(lla.state.workspaces[keyL].closing, false)
// The creator keeps its workspace and the drained session; its outbox is gone.
assert.equal((await lifeBatches(lla, 'life-1')).length, 0)
assert.equal(await pathExists(path.join(sharedL, 'meta', 'lifecycle-seals', safeSegment(keyL))), false)

// A peer cannot reopen, and a plain include must not resurrect a closing set.
const deniedReopen = await llb.reopenWorkspace(keyL)
assert.equal(deniedReopen.ok, false)
assert.match(deniedReopen.text, /只有创建者 A/)
const deniedInclude = await llb.setWorkspaceExcluded(keyL, false)
assert.equal(deniedInclude.ok, false)
// A closed state cannot be taken over: the old creator would be purged as a
// participant without ever having sealed, losing its post-close local work.
const deniedBecomeClosed = await llb.becomeCreator(keyL)
assert.equal(deniedBecomeClosed.ok, false)

// B removes its local workspace and the session under it, plus its outbox copy.
const bSessionDir = path.dirname(pLB.locationFor('life-1').path)
assert.equal(await pathExists(bSessionDir), true)
const bStatesDuringClose = await llb.workspaceSyncStates()
assert.equal(bStatesDuringClose.find(item => item.key === keyL)?.closed, true)
await llb.sync('life-b-closed')
assert.equal(pLB.sessions.has('life-1'), false)
assert.equal(await pathExists(bSessionDir), false)
// A real project directory is never deleted by a creator's close.
assert.equal(await pathExists(lifeB), true)
assert.equal(rLB.list().length, 0)
assert.equal(llb.state.workspaces[keyL], undefined, 'full purge deletes the detached record too')
assert.equal((await llb.workspaceSyncStates()).some(item => item.key === keyL), false)
assert.equal(Object.keys(llb.acks).some(key => key.endsWith('/life-1')), false, 'ack entries for purged sessions are removed')
assert.equal(llb.state.sessionOrigins['life-1'], undefined)
assert.equal((await lifeBatches(llb, 'life-1')).length, 0)
const bWorkspaceDoc = JSON.parse(await fsp.readFile(
  path.join(sharedL, 'meta', 'workspaces', `${safeSegment(llb.state.deviceId)}.json`),
  'utf8',
))
assert.equal(bWorkspaceDoc.workspaces.some(item => item.key === keyL), false)
const bStatusClosed = await llb.status()
assert.equal(bStatusClosed.workspaces.some(item => item.key === keyL), false)
assert.equal(bStatusClosed.removedWorkspaces.some(item => item.key === keyL), false, 'fully purged workspace is no longer a remembered record')

// C does the same.
const cSessionDir = path.dirname(pLC.locationFor('life-1').path)
await llc.sync('life-c-closed')
assert.equal(pLC.sessions.has('life-1'), false)
assert.equal(await pathExists(cSessionDir), false)
assert.equal(rLC.list().length, 0)
assert.equal(llc.state.workspaces[keyL], undefined)

// Reopening uploads the complete history before the open state is published.
const reopenedA = await lla.reopenWorkspace(keyL)
assert.equal(reopenedA.ok, true)
life = await readLife()
assert.equal(life.state, 'open')
assert.equal(life.generation, 3)
assert.equal(lla.state.workspaces[keyL].excluded, undefined)
const reOutbox = path.join(sharedL, 'out', safeSegment(lla.state.deviceId), safeSegment('life-1'))
const reFiles = (await fsp.readdir(reOutbox)).filter(name => name.endsWith('.jsonl.zst')).sort()
assert.ok(reFiles.length > 0)
const firstBatch = unpackBatch(await fsp.readFile(path.join(reOutbox, reFiles[0])))
assert.equal(firstBatch.meta.fromSeq, 0)
assert.equal(firstBatch.meta.localEndSeq, 2)

// A participant that fully cleaned up has no path memory now. It rediscovers
// the reopened remote workspace like a new machine (in this shared-fs harness
// the creator path exists, so that is the path it adopts) and imports history.
await llb.sync('life-b-reopened')
assert.equal(pLB.sessions.get('life-1').events.length, 2)
assert.equal(pLB.sessions.get('life-1').events[1].text, 'from B while A offline')
assert.equal(rLB.list().length, 1)
assert.equal(llb.state.workspaces[keyL].detached, undefined)
assert.equal(llb.state.workspaces[keyL].path, await fsp.realpath(lifeA))
const bStates = await llb.workspaceSyncStates()
const bState = bStates.find(item => item.key === keyL)
assert.equal(bState?.isOwner, false)
assert.equal(bState?.ownerName, 'A')
assert.equal(bState?.closed, false)
assert.equal(bState?.hidden, false)
assert.deepEqual(bState?.hiddenSessionIds, [])

await llc.sync('life-c-reopened')
assert.equal(pLC.sessions.get('life-1').events.length, 2)
assert.equal(rLC.list().length, 1)
assert.equal(llc.state.workspaces[keyL].detached, undefined)

// The creator can cancel a closing drain by reopening. If a peer never comes
// back to seal, `force` closes without waiting (at the cost of losing that
// peer's still-unreturned increments).
const closingAgain = await lla.closeWorkspace(keyL)
assert.equal(closingAgain.ok, true)
assert.equal(closingAgain.closing, true)
const cancelledClose = await lla.reopenWorkspace(keyL)
assert.equal(cancelledClose.ok, true)
life = await readLife()
assert.equal(life.state, 'open')
await llb.sync('life-b-after-cancel')
assert.equal(pLB.sessions.get('life-1').events.length, 2)
assert.equal(llb.state.workspaces[keyL].detached, undefined)

const closingForForce = await lla.closeWorkspace(keyL)
assert.equal(closingForForce.closing, true)
const forced = await lla.closeWorkspace(keyL, { force: true })
assert.equal(forced.ok, true)
assert.equal(forced.closed, true)
life = await readLife()
assert.equal(life.state, 'closed')
await llb.sync('life-b-forced')
assert.equal(pLB.sessions.has('life-1'), false)
assert.equal(llb.state.workspaces[keyL], undefined)
console.log('workspace ownership close/reopen ok', keyL)

// ── A late-joining device after reclaimed increments ───────────────────────
// A and B finish syncing and A reclaims its batches. C installs afterwards.
// The new peer must still receive the whole history: exportSessions() sees a
// peer outside knownPeers and re-exports every session from seq 0.
const sharedLate = path.join(root, 'shared-late')
const lateA = path.join(root, 'late-a')
const lateB = path.join(root, 'late-b')
const lateC = path.join(root, 'late-c')
for (const dir of [lateA, lateB, lateC]) await fsp.mkdir(dir, { recursive: true })
const pNA = new FakePersistence()
const rNA = new FakeRegistry()
const pNB = new FakePersistence()
const rNB = new FakeRegistry()
const pNC = new FakePersistence()
const rNC = new FakeRegistry()
await rNA.create(lateA, 'Late Project')
await rNB.create(lateB, 'Late Project')
await rNC.create(lateC, 'Late Project')
const na = makeEngine({
  ctx: makeCtx(pNA, rNA),
  config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-late-a'), syncDir: sharedLate, deviceName: 'A' },
  log,
})
const nb = makeEngine({
  ctx: makeCtx(pNB, rNB),
  config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-late-b'), syncDir: sharedLate, deviceName: 'B' },
  log,
})
await na.init()
await nb.init()
pNA.addSession('late-1', lateA, [
  { type: 'user/message', text: 'late 1' },
  { type: 'assistant/message', text: 'late 2' },
  { type: 'user/message', text: 'late 3' },
])
await na.sync('late-a1')
await nb.sync('late-b1')
assert.equal(pNB.sessions.get('late-1').events.length, 3)
// A now knows B, B has acknowledged, and A's next pass reclaims its batches.
await na.sync('late-a2')
assert.equal((await na.outboxStats()).files, 0)
assert.equal(na.state.gcRemoved > 0, true)
assert.equal(pNB.sessions.get('late-1').events.length, 3)

// C installs after the increments are gone.
const nc = makeEngine({
  ctx: makeCtx(pNC, rNC),
  config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-late-c'), syncDir: sharedLate, deviceName: 'C' },
  log,
})
await nc.init()
assert.equal(pNC.sessions.size, 0)

// A's next sync sees a peer it has never exported to and re-sends from seq 0.
const lateReport = await na.sync('late-a-sees-c')
assert.equal(lateReport.outbound.sessions, 1)
const lateDir = path.join(sharedLate, 'out', safeSegment(na.state.deviceId), safeSegment('late-1'))
const lateBatches = (await fsp.readdir(lateDir)).filter(name => name.endsWith('.jsonl.zst')).sort()
assert.ok(lateBatches.length > 0)
const lateFirst = unpackBatch(await fsp.readFile(path.join(lateDir, lateBatches[0])))
assert.equal(lateFirst.meta.fromSeq, 0)
assert.equal(lateFirst.meta.localEndSeq, 3)

await nc.sync('late-c1')
assert.equal(pNC.sessions.get('late-1').events.length, 3)
assert.equal(pNC.sessions.get('late-1').events[2].text, 'late 3')
// Once C is known, the next pass is incremental again.
const settled = await na.sync('late-a-settled')
assert.equal(settled.outbound.sessions, 0)
console.log('late-joining device backfill ok', keyL)




// ── Device lease + explicit creator promotion ─────────────────────────────
// A participant that goes dormant stops holding back reclaim/close. The
// CREATOR is the exception: it may stay offline indefinitely, its reserved
// batches are never reclaimed by timeout, and no automatic takeover happens.
const sharedLZ = path.join(root, 'shared-lease')
const lzA = path.join(root, 'lz-a')
const lzB = path.join(root, 'lz-b')
for (const dir of [lzA, lzB]) await fsp.mkdir(dir, { recursive: true })
const pLZA = new FakePersistence()
const rLZA = new FakeRegistry()
const pLZB = new FakePersistence()
const rLZB = new FakeRegistry()
await rLZA.create(lzA, 'Lease Project')
await rLZB.create(lzB, 'Lease Project')
const lza = makeEngine({
  ctx: makeCtx(pLZA, rLZA),
  config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-lz-a'), syncDir: sharedLZ, deviceName: 'A' },
  log,
})
const lzb = makeEngine({
  ctx: makeCtx(pLZB, rLZB),
  config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-lz-b'), syncDir: sharedLZ, deviceName: 'B' },
  log,
})
await lza.init()
await lzb.init()
const keyLZ = Object.keys(lza.state.workspaces)[0]
const lzDeviceFile = engine => path.join(sharedLZ, 'meta', 'devices', `${safeSegment(engine.state.deviceId)}.json`)
const expireLzDevice = async (engine) => {
  const file = lzDeviceFile(engine)
  const doc = JSON.parse(await fsp.readFile(file, 'utf8'))
  doc.lastSeenAt = '2001-01-01T00:00:00.000Z'
  await fsp.writeFile(file, JSON.stringify(doc))
}
const readLzLife = async () => JSON.parse(await fsp.readFile(
  path.join(sharedLZ, 'meta', 'lifecycle', `${safeSegment(keyLZ)}.json`),
  'utf8',
))
pLZA.addSession('lz-1', lzA, [{ type: 'user/message', text: 'one' }])
await lza.sync('lz-a1')
await lzb.sync('lz-b1')
assert.equal(pLZB.sessions.get('lz-1').events.length, 1)

// B (participant) goes dormant. A adds an increment; B has not acknowledged
// it, but lease expiry lets A reclaim its own batch and drop B from knownPeers.
await expireLzDevice(lzb)
pLZA.appendEvents('lz-1', [{ type: 'user/message', text: 'while B dormant' }])
await lza.sync('lz-a-b-dormant')
assert.equal((await lza.outboxStats()).files, 0)
assert.equal(lza.state.knownPeers.includes(lzb.state.deviceId), false)
assert.equal(lzb.state.knownPeers.includes(lza.state.deviceId), true)

// B comes back (fresh lastSeenAt); A treats it as a new peer and forceFull
// re-sends the whole history so B catches up despite the reclaim.
await lzb.sync('lz-b-returns')
await lza.sync('lz-a-sees-b-return')
assert.ok((await lza.outboxStats()).files > 0)
await lzb.sync('lz-b-catchup')
assert.equal(pLZB.sessions.get('lz-1').events.length, 2)

// Now A (the CREATOR) goes dormant. B has a new increment; its outbox must NOT
// be reclaimed by lease timeout, and nobody becomes creator automatically.
await expireLzDevice(lza)
pLZB.appendEvents('lz-1', [{ type: 'user/message', text: 'while creator dormant' }])
await lzb.sync('lz-b-creator-dormant')
assert.ok((await lzb.outboxStats()).files > 0)
assert.equal((await readLzLife()).owner, lza.state.deviceId)
assert.equal((await readLzLife()).ownerName, 'A')

// Forgetting the creator also does not transfer ownership automatically.
assert.equal((await lzb.forgetDevice(lza.state.deviceId)).ok, true)
await lzb.sync('lz-b-after-forget')
assert.equal((await readLzLife()).owner, lza.state.deviceId)

// A participant can explicitly become the creator (cloud menu action).
const promotedLz = await lzb.becomeCreator(keyLZ)
assert.equal(promotedLz.ok, true)
assert.equal(promotedLz.owner, lzb.state.deviceId)
const lzLifeAfter = await readLzLife()
assert.equal(lzLifeAfter.owner, lzb.state.deviceId)
assert.equal(lzLifeAfter.ownerName, 'B')
assert.ok(lzLifeAfter.generation > 1)

// Dormant participants no longer block a closing drain either.
const sharedLZ2 = path.join(root, 'shared-lease-close')
const lz2A = path.join(root, 'lz2-a')
const lz2B = path.join(root, 'lz2-b')
for (const dir of [lz2A, lz2B]) await fsp.mkdir(dir, { recursive: true })
const pLZ2A = new FakePersistence()
const rLZ2A = new FakeRegistry()
const pLZ2B = new FakePersistence()
const rLZ2B = new FakeRegistry()
await rLZ2A.create(lz2A, 'Lease Close Project')
await rLZ2B.create(lz2B, 'Lease Close Project')
const lz2a = makeEngine({
  ctx: makeCtx(pLZ2A, rLZ2A),
  config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-lz2-a'), syncDir: sharedLZ2, deviceName: 'A' },
  log,
})
const lz2b = makeEngine({
  ctx: makeCtx(pLZ2B, rLZ2B),
  config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-lz2-b'), syncDir: sharedLZ2, deviceName: 'B' },
  log,
})
await lz2a.init()
await lz2b.init()
const keyLZ2 = Object.keys(lz2a.state.workspaces)[0]
pLZ2A.addSession('lz2-1', lz2A, [{ type: 'user/message', text: 'x' }])
await lz2a.sync('lz2-a1')
await lz2b.sync('lz2-b1')
const lz2bDevice = path.join(sharedLZ2, 'meta', 'devices', `${safeSegment(lz2b.state.deviceId)}.json`)
const lz2bDoc = JSON.parse(await fsp.readFile(lz2bDevice, 'utf8'))
lz2bDoc.lastSeenAt = '2001-01-01T00:00:00.000Z'
await fsp.writeFile(lz2bDevice, JSON.stringify(lz2bDoc))
const closeLz2 = await lz2a.closeWorkspace(keyLZ2)
assert.equal(closeLz2.ok, true)
assert.equal(closeLz2.closed, true)
assert.equal(closeLz2.closing, undefined)
console.log('device lease + explicit creator promotion ok')


// ── Archive state sync (DSH workspace domain archivedSessionIds) ───────────
const sharedAR = path.join(root, 'shared-archive')
const arDirA = path.join(root, 'archive-a')
const arDirB = path.join(root, 'archive-b')
for (const dir of [arDirA, arDirB]) await fsp.mkdir(dir, { recursive: true })
const pArchA = new FakePersistence()
const rArchA = new FakeRegistry()
const pArchB = new FakePersistence()
const rArchB = new FakeRegistry()
await rArchA.create(arDirA, 'Archive Project')
await rArchB.create(arDirB, 'Archive Project')
const archA = makeEngine({
  ctx: makeCtx(pArchA, rArchA),
  config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-ar-a'), syncDir: sharedAR, deviceName: 'A' },
  log,
})
const archB = makeEngine({
  ctx: makeCtx(pArchB, rArchB),
  config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-ar-b'), syncDir: sharedAR, deviceName: 'B' },
  log,
})
await archA.init()
await archB.init()
pArchA.addSession('arch-1', arDirA, [{ type: 'user/message', text: 'archive me' }])
await archA.sync('arch-a1')
await archB.sync('arch-b1')
assert.equal(pArchB.sessions.get('arch-1').events.length, 1)
assert.deepEqual([...rArchB.archivedSessionIds], [])

// A archives the session (the same thing archiveAllSessions does per id).
await rArchA.archiveSession('arch-1')
assert.deepEqual([...rArchA.archivedSessionIds], ['arch-1'])
await archA.sync('arch-a-archive')
const archiveFileA = JSON.parse(await fsp.readFile(
  path.join(sharedAR, 'meta', 'archive', `${safeSegment(archA.state.deviceId)}.json`), 'utf8',
))
assert.equal(archiveFileA.records['arch-1'].archived, true)
assert.ok(Number.isFinite(archiveFileA.records['arch-1'].at))
assert.equal(typeof archiveFileA.pluginVersion, 'string')
await archB.sync('arch-b-archive')
assert.equal(rArchB.archivedSessionIds.includes('arch-1'), true)

// B unarchives: A follows the newer decision after its next sync.
await rArchB.unarchiveSession('arch-1')
await archB.sync('arch-b-unarchive')
await archA.sync('arch-a-unarchive')
assert.equal(rArchA.archivedSessionIds.includes('arch-1'), false)

// An active local session cannot be archived yet: the remote archive decision
// is retried on the next pass after the session becomes idle.
await rArchA.archiveSession('arch-1')
await archA.sync('arch-a-archive-again')
rArchB.activeArchiveIds.add('arch-1')
await archB.sync('arch-b-archive-active')
assert.equal(rArchB.archivedSessionIds.includes('arch-1'), false)
rArchB.activeArchiveIds.delete('arch-1')
await archB.sync('arch-b-archive-idle')
assert.equal(rArchB.archivedSessionIds.includes('arch-1'), true)

// archiveSeen is persisted: after B unarchives, recreating A from the same
// state must not treat its stale archive as a fresh local action.
await rArchB.unarchiveSession('arch-1')
await archB.sync('arch-b-unarchive-2')
const archAReload = makeEngine({
  ctx: makeCtx(pArchA, rArchA),
  config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-ar-a'), syncDir: sharedAR, deviceName: 'A' },
  log,
})
await archAReload.prepare()
await archAReload.sync('arch-a-reload')
assert.equal(rArchA.archivedSessionIds.includes('arch-1'), false)
await archB.sync('arch-b-after-reload')
assert.equal(rArchB.archivedSessionIds.includes('arch-1'), false)
// Forget must drop the device's archive record as well, or the forgotten
// device would keep voting in the archive LWW merge.
assert.equal((await archB.forgetDevice(archA.state.deviceId)).ok, true)
assert.equal(await pathExists(path.join(
  sharedAR, 'meta', 'archive', `${safeSegment(archA.state.deviceId)}.json`,
)), false)
console.log('archive state sync ok')


// ── Regression: close must not treat a conflict as drained ─────────────────
const sharedCF = path.join(root, 'shared-conflict-close')
const cfDirA = path.join(root, 'cf-a')
const cfDirB = path.join(root, 'cf-b')
for (const dir of [cfDirA, cfDirB]) await fsp.mkdir(dir, { recursive: true })
const pCfA = new FakePersistence()
const rCfA = new FakeRegistry()
const pCfB = new FakePersistence()
const rCfB = new FakeRegistry()
await rCfA.create(cfDirA, 'Conflict Close')
await rCfB.create(cfDirB, 'Conflict Close')
const cfA = makeEngine({
  ctx: makeCtx(pCfA, rCfA),
  config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-cf-a'), syncDir: sharedCF, deviceName: 'A' },
  log,
})
const cfB = makeEngine({
  ctx: makeCtx(pCfB, rCfB),
  config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-cf-b'), syncDir: sharedCF, deviceName: 'B' },
  log,
})
await cfA.init()
await cfB.init()
const keyCF = Object.keys(cfA.state.workspaces)[0]
const cfLifecycle = path.join(sharedCF, 'meta', 'lifecycle', `${safeSegment(keyCF)}.json`)
pCfA.addSession('cf-1', cfDirA, [
  { type: 'user/message', text: 'base0' },
  { type: 'user/message', text: 'base1' },
])
await cfA.sync('cf-a1')
await cfB.sync('cf-b1')
assert.equal(pCfB.sessions.get('cf-1').events.length, 2)
pCfA.appendEvents('cf-1', [{ type: 'user/message', text: 'A-new' }])
pCfB.appendEvents('cf-1', [{ type: 'user/message', text: 'B-new' }])
const cfClose = await cfA.closeWorkspace(keyCF)
assert.equal(cfClose.closing, true)
await cfB.sync('cf-b2')
await cfA.sync('cf-a2')
assert.equal(JSON.parse(await fsp.readFile(cfLifecycle, 'utf8')).state, 'closing')
assert.ok(cfA.conflictSessions.has('cf-1'))
assert.equal(pCfA.sessions.get('cf-1').events[2].text, 'A-new')
console.log('conflict-aware close drain ok')

// ── Regression: events written after a seal are still exported ─────────────
const sharedSW = path.join(root, 'shared-seal-write')
const swDirA = path.join(root, 'sw-a')
const swDirB = path.join(root, 'sw-b')
for (const dir of [swDirA, swDirB]) await fsp.mkdir(dir, { recursive: true })
const pSwA = new FakePersistence()
const rSwA = new FakeRegistry()
const pSwB = new FakePersistence()
const rSwB = new FakeRegistry()
await rSwA.create(swDirA, 'Seal Write')
await rSwB.create(swDirB, 'Seal Write')
const swA = makeEngine({
  ctx: makeCtx(pSwA, rSwA),
  config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-sw-a'), syncDir: sharedSW, deviceName: 'A' },
  log,
})
const swB = makeEngine({
  ctx: makeCtx(pSwB, rSwB),
  config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-sw-b'), syncDir: sharedSW, deviceName: 'B' },
  log,
})
await swA.init()
await swB.init()
const keySW = Object.keys(swA.state.workspaces)[0]
pSwA.addSession('sw-1', swDirA, [{ type: 'user/message', text: 'first' }])
await swA.sync('sw-a1')
await swB.sync('sw-b1')
await swA.closeWorkspace(keySW)
await swB.sync('sw-b-seal')
const swSealFile = path.join(sharedSW, 'meta', 'lifecycle-seals', safeSegment(keySW), `${safeSegment(swB.state.deviceId)}.json`)
assert.equal(JSON.parse(await fsp.readFile(swSealFile, 'utf8')).sessions['sw-1'], 1)
// B writes again after sealing; this must still be exported and refresh the seal.
pSwB.appendEvents('sw-1', [{ type: 'user/message', text: 'after seal' }])
await swB.sync('sw-b-after-seal-write')
assert.ok((await swB.outboxStats()).files > 0)
assert.equal(JSON.parse(await fsp.readFile(swSealFile, 'utf8')).sessions['sw-1'], 2)
await swA.sync('sw-a-catchup')
assert.equal(pSwA.sessions.get('sw-1').events.length, 2)
assert.equal(pSwA.sessions.get('sw-1').events[1].text, 'after seal')
assert.equal(JSON.parse(await fsp.readFile(
  path.join(sharedSW, 'meta', 'lifecycle', `${safeSegment(keySW)}.json`), 'utf8',
)).state, 'committing')
await swB.sync('sw-b-commit-ack')
await swA.sync('sw-a-close')
assert.equal(JSON.parse(await fsp.readFile(
  path.join(sharedSW, 'meta', 'lifecycle', `${safeSegment(keySW)}.json`), 'utf8',
)).state, 'closed')
console.log('seal-refresh export ok')

// ── Regression: reopening during closing must really upload from seq 0 ─────
const sharedRW = path.join(root, 'shared-reopen-closing')
const rwDirA = path.join(root, 'rw-a')
const rwDirB = path.join(root, 'rw-b')
for (const dir of [rwDirA, rwDirB]) await fsp.mkdir(dir, { recursive: true })
const pRwA = new FakePersistence()
const rRwA = new FakeRegistry()
const pRwB = new FakePersistence()
const rRwB = new FakeRegistry()
await rRwA.create(rwDirA, 'Reopen Closing')
await rRwB.create(rwDirB, 'Reopen Closing')
const rwA = makeEngine({
  ctx: makeCtx(pRwA, rRwA),
  config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-rw-a'), syncDir: sharedRW, deviceName: 'A' },
  log,
})
const rwB = makeEngine({
  ctx: makeCtx(pRwB, rRwB),
  config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-rw-b'), syncDir: sharedRW, deviceName: 'B' },
  log,
})
await rwA.init()
await rwB.init()
const keyRW = Object.keys(rwA.state.workspaces)[0]
pRwA.addSession('rw-1', rwDirA, [{ type: 'user/message', text: 'one' }])
await rwA.sync('rw-a1')
await rwB.sync('rw-b1')
await rwA.closeWorkspace(keyRW)
const rwReopened = await rwA.reopenWorkspace(keyRW)
assert.equal(rwReopened.ok, true)
const rwLife = JSON.parse(await fsp.readFile(
  path.join(sharedRW, 'meta', 'lifecycle', `${safeSegment(keyRW)}.json`), 'utf8',
))
assert.equal(rwLife.state, 'open')
const rwOutbox = path.join(sharedRW, 'out', safeSegment(rwA.state.deviceId), safeSegment('rw-1'))
const rwBatches = (await fsp.readdir(rwOutbox).catch(() => [])).filter(name => name.endsWith('.jsonl.zst')).sort()
assert.ok(rwBatches.length > 0, 'reopen during closing must upload from seq 0')
assert.equal(unpackBatch(await fsp.readFile(path.join(rwOutbox, rwBatches[0]))).meta.fromSeq, 0)
assert.equal(rwA.state.export['rw-1']?.seq, 1)
await rwB.sync('rw-b2')
assert.equal(pRwB.sessions.get('rw-1').events.length, 1)
console.log('reopen-during-closing upload ok')

// ── Regression: an export failure must not keep a dormant peer "known" ─────
const sharedKP = path.join(root, 'shared-knownpeers')
const kpDirA = path.join(root, 'kp-a')
const kpDirB = path.join(root, 'kp-b')
for (const dir of [kpDirA, kpDirB]) await fsp.mkdir(dir, { recursive: true })
const pKpA = new FakePersistence()
const rKpA = new FakeRegistry()
const pKpB = new FakePersistence()
const rKpB = new FakeRegistry()
await rKpA.create(kpDirA, 'Known Peers')
await rKpB.create(kpDirB, 'Known Peers')
const kpA = makeEngine({
  ctx: makeCtx(pKpA, rKpA),
  config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-kp-a'), syncDir: sharedKP, deviceName: 'A' },
  log,
})
const kpB = makeEngine({
  ctx: makeCtx(pKpB, rKpB),
  config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-kp-b'), syncDir: sharedKP, deviceName: 'B' },
  log,
})
await kpA.init()
await kpB.init()
const keyKP = Object.keys(kpA.state.workspaces)[0]
pKpA.addSession('kp-1', kpDirA, [{ type: 'user/message', text: 'one' }])
await kpA.sync('kp-a1')
await kpB.sync('kp-b1')
assert.equal(pKpB.sessions.get('kp-1').events.length, 1)
// B goes dormant.
const kpBDeviceFile = path.join(sharedKP, 'meta', 'devices', `${safeSegment(kpB.state.deviceId)}.json`)
const kpBDevice = JSON.parse(await fsp.readFile(kpBDeviceFile, 'utf8'))
kpBDevice.lastSeenAt = '2001-01-01T00:00:00.000Z'
await fsp.writeFile(kpBDeviceFile, JSON.stringify(kpBDevice))
// A gains a new event plus a session whose export fails, so failures > 0 while
// GC (dormant B) already removes A's un-acked batch.
pKpA.appendEvents('kp-1', [{ type: 'user/message', text: 'two' }])
pKpA.addSession('kp-fail', kpDirA, [{ type: 'user/message', text: 'x' }])
const kpOriginalOpen = pKpA.open
pKpA.open = async function openForTest(id, access) {
  if (id === 'kp-fail' && access === 'read') throw new Error('injected export failure')
  return kpOriginalOpen.call(this, id, access)
}
await kpA.sync('kp-a-failing')
pKpA.open = kpOriginalOpen
assert.equal(kpA.lastReport.outbound.failures > 0, true)
assert.equal(kpA.state.knownPeers.includes(kpB.state.deviceId), false)
assert.equal((await kpA.outboxStats()).files, 0)
// B wakes up; A must treat it as new and forceFull the whole history again.
await kpB.sync('kp-b-returns')
await kpA.sync('kp-a-sees-returned')
assert.ok((await kpA.outboxStats()).files > 0)
await kpB.sync('kp-b-catchup')
assert.equal(pKpB.sessions.get('kp-1').events.length, 2)
assert.equal(pKpB.sessions.has('kp-fail'), true)
console.log('knownPeers dropped despite export failure ok')


// ── Quiesce gate + late-write guard after closed ──────────────────────────
const sharedLG = path.join(root, 'shared-late-guard')
const lgDirA = path.join(root, 'lg-a')
const lgDirB = path.join(root, 'lg-b')
for (const dir of [lgDirA, lgDirB]) await fsp.mkdir(dir, { recursive: true })
const pLgA = new FakePersistence()
const rLgA = new FakeRegistry()
const pLgB = new FakePersistence()
const rLgB = new FakeRegistry()
await rLgA.create(lgDirA, 'Late Guard')
await rLgB.create(lgDirB, 'Late Guard')
const lgCtxA = makeCtx(pLgA, rLgA)
const lgCtxB = makeCtx(pLgB, rLgB)
let lgActive = false
lgCtxB.waterfall = async (name, _payload, next) => {
  if (name === 'workspace/session-activity') return lgActive ? [{ kind: 'turn' }] : []
  return next()
}
const lgA = makeEngine({
  ctx: lgCtxA,
  config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-lg-a'), syncDir: sharedLG, deviceName: 'A' },
  log,
})
const lgB = makeEngine({
  ctx: lgCtxB,
  config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-lg-b'), syncDir: sharedLG, deviceName: 'B' },
  log,
})
await lgA.init()
await lgB.init()
const keyLG = Object.keys(lgA.state.workspaces)[0]
pLgA.addSession('lg-1', lgDirA, [{ type: 'user/message', text: 'one' }])
await lgA.sync('lg-a1')
await lgB.sync('lg-b1')
await lgA.closeWorkspace(keyLG)
const lgSealFile = path.join(
  sharedLG, 'meta', 'lifecycle-seals', safeSegment(keyLG), `${safeSegment(lgB.state.deviceId)}.json`,
)
// While activity exists, the participant must not seal yet.
lgActive = true
await lgB.sync('lg-b-active')
assert.equal(await pathExists(lgSealFile), false)
assert.equal(lgB.state.workspaces[keyLG].sealing, true)
// While active work delays the seal, the participant keeps the workspace
// visible in a distinct closingWait state (so the sidebar can show its cloud
// and short note); only the actual closing state hides rows.
let lgWaitState = (await lgB.workspaceSyncStates()).find(item => item.key === keyLG)
assert.equal(lgWaitState?.closing, true)
assert.equal(lgWaitState?.closingWaiting, true)
assert.equal(lgWaitState?.hidden, false)
assert.deepEqual(lgWaitState?.hiddenSessionIds, [])
lgActive = false
await lgB.sync('lg-b-idle')
assert.equal(await pathExists(lgSealFile), true)
lgWaitState = (await lgB.workspaceSyncStates()).find(item => item.key === keyLG)
assert.equal(lgWaitState?.closingWaiting, false)
assert.equal(lgWaitState?.hidden, true)
assert.equal(lgWaitState?.hiddenSessionIds.includes('lg-1'), true)
// Finish the three-phase close (committing + ack) so state becomes closed.
await lgA.sync('lg-a-commit')
await lgB.sync('lg-b-ack')
await lgA.sync('lg-a-close')
let lgLife = JSON.parse(await fsp.readFile(
  path.join(sharedLG, 'meta', 'lifecycle', `${safeSegment(keyLG)}.json`), 'utf8',
))
assert.equal(lgLife.state, 'closed')
const lgGen = lgLife.generation
// B writes a new event after acking, but before it has seen closed.
pLgB.appendEvents('lg-1', [{ type: 'user/message', text: 'late after ack' }])
await lgB.sync('lg-b-late')
assert.equal(lgB.state.workspaces[keyLG].detached, undefined)
assert.equal(lgB.state.workspaces[keyLG].lateGeneration, lgGen)
assert.equal(rLgB.list().length, 1)
assert.equal(pLgB.sessions.get('lg-1').events.length, 2)
assert.equal(JSON.parse(await fsp.readFile(
  path.join(sharedLG, 'meta', 'lifecycle', `${safeSegment(keyLG)}.json`), 'utf8',
)).state, 'closed')
// Creator sees the late report: reverts closed -> closing with a new generation,
// imports the late event, then the normal three-phase close runs again.
await lgA.sync('lg-a-sees-late')
lgLife = JSON.parse(await fsp.readFile(
  path.join(sharedLG, 'meta', 'lifecycle', `${safeSegment(keyLG)}.json`), 'utf8',
))
assert.equal(lgLife.state, 'closing')
assert.equal(lgLife.generation, lgGen + 1)
assert.equal(pLgA.sessions.get('lg-1').events.length, 2)
assert.equal(pLgA.sessions.get('lg-1').events[1].text, 'late after ack')
await lgB.sync('lg-b-reseal')
await lgA.sync('lg-a-commit-again')
await lgB.sync('lg-b-ack-again')
await lgA.sync('lg-a-close-again')
lgLife = JSON.parse(await fsp.readFile(
  path.join(sharedLG, 'meta', 'lifecycle', `${safeSegment(keyLG)}.json`), 'utf8',
))
assert.equal(lgLife.state, 'closed')
await lgB.sync('lg-b-purge')
assert.equal(pLgB.sessions.has('lg-1'), false)
assert.equal(lgB.state.workspaces[keyLG], undefined)
console.log('quiesce gate + late-write guard ok')


// ── Deferred purge with a live session: late guard stays armed ─────────────
const sharedLP = path.join(root, 'shared-live-pending')
const lpDirA = path.join(root, 'lp-a')
const lpDirB = path.join(root, 'lp-b')
for (const dir of [lpDirA, lpDirB]) await fsp.mkdir(dir, { recursive: true })
const pLpA = new FakePersistence()
const rLpA = new FakeRegistry()
const pLpB = new FakePersistence()
const rLpB = new FakeRegistry()
await rLpA.create(lpDirA, 'Live Pending')
await rLpB.create(lpDirB, 'Live Pending')
const lpCtxA = makeCtx(pLpA, rLpA)
const lpCtxB = makeCtx(pLpB, rLpB)
const lpBaseGet = lpCtxB.get.bind(lpCtxB)
let lpLive = false
lpCtxB.get = (name) => {
  if (lpLive && (name === 'agents' || name === 'sessions')) {
    return { get: id => (id === 'lp-1' ? { live: true } : undefined) }
  }
  return lpBaseGet(name)
}
const lpA = makeEngine({
  ctx: lpCtxA,
  config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-lp-a'), syncDir: sharedLP, deviceName: 'A' },
  log,
})
const lpB = makeEngine({
  ctx: lpCtxB,
  config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-lp-b'), syncDir: sharedLP, deviceName: 'B' },
  log,
})
await lpA.init()
await lpB.init()
const keyLP = Object.keys(lpA.state.workspaces)[0]
pLpA.addSession('lp-1', lpDirA, [{ type: 'user/message', text: 'one' }])
await lpA.sync('lp-a1')
await lpB.sync('lp-b1')
await lpA.closeWorkspace(keyLP)
await lpB.sync('lp-b-seal')
await lpA.sync('lp-a-commit')
await lpB.sync('lp-b-ack')
await lpA.sync('lp-a-close')
let lpLife = JSON.parse(await fsp.readFile(
  path.join(sharedLP, 'meta', 'lifecycle', `${safeSegment(keyLP)}.json`), 'utf8',
))
assert.equal(lpLife.state, 'closed')
const lpGen = lpLife.generation
// The session is still live (idle) when closed arrives: the purge is deferred
// but the seal snapshot and pre-step hold must stay armed.
lpLive = true
await lpB.sync('lp-b-closed-live')
assert.equal(pLpB.sessions.has('lp-1'), true)
assert.equal(lpB.state.workspaces[keyLP].detached, true)
assert.equal(lpB.state.workspaces[keyLP].detachPending, true)
assert.equal(lpB.state.workspaces[keyLP].sealedGeneration, lpGen)
assert.equal(await lpB.isSessionClosingHold('lp-1'), true)
// A late local write is still noticed (no snapshot was discarded).
pLpB.appendEvents('lp-1', [{ type: 'user/message', text: 'late while live' }])
await lpB.sync('lp-b-late-live')
assert.equal(lpB.state.workspaces[keyLP].lateGeneration, lpGen)
assert.equal(pLpB.sessions.get('lp-1').events.length, 2)
// The closed purge removed the registry entry before discovering the late write.
assert.equal(rLpB.list().length, 0)
// Reviewer sees late, reverts to closing gen+1, imports the late event.
await lpA.sync('lp-a-sees-late-live')
lpLife = JSON.parse(await fsp.readFile(
  path.join(sharedLP, 'meta', 'lifecycle', `${safeSegment(keyLP)}.json`), 'utf8',
))
// The deferred-purge device is still published as a participant, so the
// creator's revert stops at closing and waits for its new-generation seal.
assert.equal(lpLife.state, 'closing')
assert.equal(lpLife.generation, lpGen + 1)
assert.equal(pLpA.sessions.get('lp-1').events.length, 2)
// B reattaches the workspace (it had been detached by the deferred purge),
// re-seals the new generation and the normal close round completes again.
await lpB.sync('lp-b-reattach')
assert.equal(lpB.state.workspaces[keyLP].detached, undefined)
assert.equal(lpB.state.workspaces[keyLP].detachPending, undefined)
assert.equal(lpB.state.workspaces[keyLP].sealedGeneration, lpGen + 1)
await lpA.sync('lp-a-commit-2')
lpLife = JSON.parse(await fsp.readFile(
  path.join(sharedLP, 'meta', 'lifecycle', `${safeSegment(keyLP)}.json`), 'utf8',
))
assert.equal(lpLife.state, 'committing')
await lpB.sync('lp-b-ack-2')
await lpA.sync('lp-a-close-2')
lpLife = JSON.parse(await fsp.readFile(
  path.join(sharedLP, 'meta', 'lifecycle', `${safeSegment(keyLP)}.json`), 'utf8',
))
assert.equal(lpLife.state, 'closed')
// B is still live: the purge is deferred again, with its snapshot intact.
await lpB.sync('lp-b-closed-live-2')
assert.equal(lpB.state.workspaces[keyLP].detachPending, true)
assert.equal(pLpB.sessions.has('lp-1'), true)
lpLive = false
await lpB.sync('lp-b-final-purge')
assert.equal(pLpB.sessions.has('lp-1'), false)
assert.equal(lpB.state.workspaces[keyLP], undefined)
console.log('deferred live purge late guard ok')


// ── Overlapping committing pass: old ack cannot be overwritten ─────────────
const sharedP0 = path.join(root, 'shared-p0')
const p0DirA = path.join(root, 'p0-a')
const p0DirB = path.join(root, 'p0-b')
for (const dir of [p0DirA, p0DirB]) await fsp.mkdir(dir, { recursive: true })
const pP0A = new FakePersistence()
const rP0A = new FakeRegistry()
const pP0B = new FakePersistence()
const rP0B = new FakeRegistry()
await rP0A.create(p0DirA, 'Overlap P0')
await rP0B.create(p0DirB, 'Overlap P0')
const p0A = makeEngine({
  ctx: makeCtx(pP0A, rP0A),
  config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-p0-a'), syncDir: sharedP0, deviceName: 'A' },
  log,
})
const p0B = makeEngine({
  ctx: makeCtx(pP0B, rP0B),
  config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-p0-b'), syncDir: sharedP0, deviceName: 'B' },
  log,
})
await p0A.init()
await p0B.init()
const keyP0 = Object.keys(p0A.state.workspaces)[0]
pP0A.addSession('p0-1', p0DirA, [{ type: 'user/message', text: 'one' }])
await p0A.sync('p0-a1')
await p0B.sync('p0-b1')
await p0A.closeWorkspace(keyP0)
await p0B.sync('p0-b-seal')
await p0A.sync('p0-a-commit')
await p0B.sync('p0-b-ack')
// B writes before it next syncs and will export while its cached lifecycle is
// still `committing`. Mid-pass A finalizes using B's earlier seal/ack (seq 1).
pP0B.appendEvents('p0-1', [{ type: 'user/message', text: 'stranded late' }])
const p0OrigExport = p0B.exportSessions.bind(p0B)
let p0Injected = false
p0B.exportSessions = async function (...args) {
  if (!p0Injected) {
    p0Injected = true
    await p0A.sync('p0-a-finalize-during-b')
  }
  return p0OrigExport(...args)
}
await p0B.sync('p0-b-stale-commit-pass')
p0B.exportSessions = p0OrigExport
let p0Life = JSON.parse(await fsp.readFile(
  path.join(sharedP0, 'meta', 'lifecycle', `${safeSegment(keyP0)}.json`), 'utf8',
))
assert.equal(p0Life.state, 'closed')
assert.equal(pP0A.sessions.get('p0-1').events.length, 1)
assert.equal(pP0B.sessions.get('p0-1').events.length, 2)
assert.equal(p0B.state.workspaces[keyP0].lateGeneration, p0Life.generation)
assert.equal(p0B.state.workspaces[keyP0].sealedSessions['p0-1'], 1)
// The late path must survive the next sync and the creator must see the late
// report, revert, import the stranded event, and close again.
await p0B.sync('p0-b-hold-late')
assert.equal(pP0B.sessions.has('p0-1'), true)
await p0A.sync('p0-a-sees-stale-late')
p0Life = JSON.parse(await fsp.readFile(
  path.join(sharedP0, 'meta', 'lifecycle', `${safeSegment(keyP0)}.json`), 'utf8',
))
assert.equal(p0Life.state, 'closing')
assert.equal(pP0A.sessions.get('p0-1').events.length, 2)
assert.equal(pP0A.sessions.get('p0-1').events[1].text, 'stranded late')
await p0B.sync('p0-b-reseal')
await p0A.sync('p0-a-commit-2')
await p0B.sync('p0-b-ack-2')
await p0A.sync('p0-a-close-2')
p0Life = JSON.parse(await fsp.readFile(
  path.join(sharedP0, 'meta', 'lifecycle', `${safeSegment(keyP0)}.json`), 'utf8',
))
assert.equal(p0Life.state, 'closed')
await p0B.sync('p0-b-purge')
assert.equal(pP0B.sessions.has('p0-1'), false)
console.log('overlapping committing pass late guard ok')

// ── becomeCreator after local exclusion re-requests full history ──────────
const sharedBC = path.join(root, 'shared-become-excluded')
const bcDirA = path.join(root, 'bc-a')
const bcDirB = path.join(root, 'bc-b')
for (const dir of [bcDirA, bcDirB]) await fsp.mkdir(dir, { recursive: true })
const pBcA = new FakePersistence()
const rBcA = new FakeRegistry()
const pBcB = new FakePersistence()
const rBcB = new FakeRegistry()
await rBcA.create(bcDirA, 'Become Excluded')
await rBcB.create(bcDirB, 'Become Excluded')
const bcA = makeEngine({
  ctx: makeCtx(pBcA, rBcA),
  config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-bc-a'), syncDir: sharedBC, deviceName: 'A' },
  log,
})
const bcB = makeEngine({
  ctx: makeCtx(pBcB, rBcB),
  config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-bc-b'), syncDir: sharedBC, deviceName: 'B' },
  log,
})
await bcA.init()
await bcB.init()
const keyBC = Object.keys(bcA.state.workspaces)[0]
pBcA.addSession('bc-1', bcDirA, [{ type: 'user/message', text: 'one' }])
await bcA.sync('bc-a1')
await bcB.sync('bc-b1')
assert.equal((await bcB.setWorkspaceExcluded(keyBC, true)).ok, true)
pBcA.appendEvents('bc-1', [{ type: 'user/message', text: 'while B excluded' }])
await bcA.sync('bc-a2')
assert.equal(pBcB.sessions.has('bc-1'), false)
const bcTakeover = await bcB.becomeCreator(keyBC)
assert.equal(bcTakeover.ok, true)
await bcA.sync('bc-a3')
await bcB.sync('bc-b3')
assert.equal(pBcA.sessions.get('bc-1').events.length, 2)
assert.equal(pBcB.sessions.get('bc-1').events.length, 2)
console.log('becomeCreator after exclusion full resend ok')


// ── A dormant participant returning with unsealed local events is not purged ─
const sharedDM = path.join(root, 'shared-dormant-unsent')
const dmDirA = path.join(root, 'dm-a')
const dmDirB = path.join(root, 'dm-b')
for (const dir of [dmDirA, dmDirB]) await fsp.mkdir(dir, { recursive: true })
const pDmA = new FakePersistence()
const rDmA = new FakeRegistry()
const pDmB = new FakePersistence()
const rDmB = new FakeRegistry()
await rDmA.create(dmDirA, 'Dormant Unsent')
await rDmB.create(dmDirB, 'Dormant Unsent')
const dmA = makeEngine({
  ctx: makeCtx(pDmA, rDmA),
  config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-dm-a'), syncDir: sharedDM, deviceName: 'A' },
  log,
})
const dmB = makeEngine({
  ctx: makeCtx(pDmB, rDmB),
  config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-dm-b'), syncDir: sharedDM, deviceName: 'B' },
  log,
})
await dmA.init()
await dmB.init()
const keyDM = Object.keys(dmA.state.workspaces)[0]
pDmA.addSession('dm-1', dmDirA, [{ type: 'user/message', text: 'one' }])
await dmA.sync('dm-a1')
await dmB.sync('dm-b1')
// B writes locally without exporting, then its lease expires.
pDmB.appendEvents('dm-1', [{ type: 'user/message', text: 'unexported while dormant' }])
const dmBDeviceFile = path.join(sharedDM, 'meta', 'devices', `${safeSegment(dmB.state.deviceId)}.json`)
const dmBDevice = JSON.parse(await fsp.readFile(dmBDeviceFile, 'utf8'))
dmBDevice.lastSeenAt = '2001-01-01T00:00:00.000Z'
await fsp.writeFile(dmBDeviceFile, JSON.stringify(dmBDevice))
// A's close does not wait for the dormant B and immediately becomes closed.
await dmA.closeWorkspace(keyDM)
let dmLife = JSON.parse(await fsp.readFile(
  path.join(sharedDM, 'meta', 'lifecycle', `${safeSegment(keyDM)}.json`), 'utf8',
))
assert.equal(dmLife.state, 'closed')
assert.equal(dmB.state.workspaces[keyDM].sealedGeneration, undefined)
// B returns with data that was never sealed. It must report late instead of
// blindly purging (previous behavior lost these 1 event).
await dmB.sync('dm-b-returns')
assert.equal(pDmB.sessions.get('dm-1').events.length, 2)
assert.equal(dmB.state.workspaces[keyDM].lateGeneration, dmLife.generation)
await dmA.sync('dm-a-sees-dormant-late')
dmLife = JSON.parse(await fsp.readFile(
  path.join(sharedDM, 'meta', 'lifecycle', `${safeSegment(keyDM)}.json`), 'utf8',
))
assert.equal(dmLife.state, 'closing')
assert.equal(pDmA.sessions.get('dm-1').events.length, 2)
assert.equal(pDmA.sessions.get('dm-1').events[1].text, 'unexported while dormant')
await dmB.sync('dm-b-reseal')
await dmA.sync('dm-a-commit')
await dmB.sync('dm-b-ack')
await dmA.sync('dm-a-close')
dmLife = JSON.parse(await fsp.readFile(
  path.join(sharedDM, 'meta', 'lifecycle', `${safeSegment(keyDM)}.json`), 'utf8',
))
assert.equal(dmLife.state, 'closed')
await dmB.sync('dm-b-purge')
assert.equal(pDmB.sessions.has('dm-1'), false)
console.log('dormant participant missing-seal late guard ok')


// ── Excluding while closing must not leave a hidden but excluded row ───────
const sharedHX = path.join(root, 'shared-hidden-excluded')
const hxDirA = path.join(root, 'hx-a')
const hxDirB = path.join(root, 'hx-b')
for (const dir of [hxDirA, hxDirB]) await fsp.mkdir(dir, { recursive: true })
const pHxA = new FakePersistence()
const rHxA = new FakeRegistry()
const pHxB = new FakePersistence()
const rHxB = new FakeRegistry()
await rHxA.create(hxDirA, 'Hidden Excluded')
await rHxB.create(hxDirB, 'Hidden Excluded')
const hxA = makeEngine({
  ctx: makeCtx(pHxA, rHxA),
  config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-hx-a'), syncDir: sharedHX, deviceName: 'A' },
  log,
})
const hxB = makeEngine({
  ctx: makeCtx(pHxB, rHxB),
  config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-hx-b'), syncDir: sharedHX, deviceName: 'B' },
  log,
})
await hxA.init()
await hxB.init()
const keyHX = Object.keys(hxA.state.workspaces)[0]
pHxA.addSession('hx-1', hxDirA, [{ type: 'user/message', text: 'one' }])
await hxA.sync('hx-a1')
await hxB.sync('hx-b1')
await hxA.closeWorkspace(keyHX)
await hxB.sync('hx-b-closing')
let hxState = (await hxB.workspaceSyncStates()).find(item => item.key === keyHX)
assert.equal(hxState?.hidden, true)
// The closing hold now resolves from persistence too when no export cursor
// exists yet (an unexported session must not bypass the pre-step gate).
const hxExportEntry = hxB.state.export['hx-1']
delete hxB.state.export['hx-1']
assert.equal(await hxB.isSessionClosingHold('hx-1'), true)
hxB.state.export['hx-1'] = hxExportEntry
// detachPending fallback must never outrank a live workspace with the same path.
const hxLocalPath = hxB.state.workspaces[keyHX].path
hxB.state.workspaces['zz-old-pending'] = {
  ...hxB.state.workspaces[keyHX], detached: true, detachPending: true,
}
assert.equal(await hxB.keyForCwd(hxB.state.workspaces[keyHX].path), keyHX)
delete hxB.state.workspaces['zz-old-pending']
// A participant opting out while the creator is closing still removes its
// local copy at once; the creator's close drain no longer waits for it.
const hxExclude = await hxB.setWorkspaceExcluded(keyHX, true)
assert.equal(hxExclude.ok, true)
assert.equal(hxExclude.removed, true)
assert.equal(pHxB.sessions.has('hx-1'), false)
assert.equal(rHxB.list().some(workspace => workspace.path === hxLocalPath), false)
assert.equal((await hxB.workspaceSyncStates()).some(item => item.key === keyHX), false)
assert.equal(hxB.state.workspaces[keyHX].detached, true)
assert.equal(hxB.state.workspaces[keyHX].excluded, true)
console.log('participant exclude during closing removes local workspace ok')

// ── Three machines diverging from the same point all converge by sync ─────
const sharedF3 = path.join(root, 'shared-conflict-three')
const dirsF3 = ['a', 'b', 'c'].map(name => path.join(root, `f3-${name}`))
for (const dir of dirsF3) await fsp.mkdir(dir, { recursive: true })
const r3 = dirsF3.map((dir, index) => new FakeRegistry())
for (const [index, registry] of r3.entries()) await registry.create(dirsF3[index], 'Conflict Three')
const p3 = [new FakePersistence(), new FakePersistence(), new FakePersistence()]
const e3 = p3.map((persistence, index) => makeEngine({
  ctx: makeCtx(persistence, r3[index]),
  config: { defaultWorkspaceClosed: false, stateDir: path.join(root, `state-f3-${index}`), syncDir: sharedF3, deviceName: `F3-${index}` },
  log,
}))
for (const engine of e3) await engine.init()
p3[0].addSession('f3-1', dirsF3[0], [{ type: 'user/message', text: 'base' }])
for (const engine of e3) await engine.sync('f3-init')
for (const [index, persistence] of p3.entries()) {
  persistence.appendEvents('f3-1', [{ type: 'user/message', text: `branch-${index}` }])
}
for (let round = 0; round < 4; round += 1) {
  for (const engine of e3) await engine.sync(`f3-round-${round}`)
}
const f3Ids = e3.map(engine => [...engine.service('sessionPersistence').sessions.keys()].sort())
assert.deepEqual(f3Ids[1], f3Ids[0])
assert.deepEqual(f3Ids[2], f3Ids[0])
assert.equal(f3Ids[0].length, 3)
for (const id of f3Ids[0]) {
  const contents = p3.map(persistence => persistence.sessions.get(id).events.map(event => event.text ?? event.type))
  assert.deepEqual(contents[1], contents[0], `three machines agree on ${id}`)
  assert.deepEqual(contents[2], contents[0], `three machines agree on ${id}`)
}
const f3Tails = f3Ids[0].map(id => p3[0].sessions.get(id).events.at(-1).text ?? p3[0].sessions.get(id).events.at(-1).type)
assert.ok(f3Tails.includes('branch-0'))
assert.ok(f3Tails.includes('branch-1'))
assert.ok(f3Tails.includes('branch-2'))
const f3Groups = await e3[0].branchGroups()
assert.equal(f3Groups.length, 1)
assert.equal(f3Groups[0].threadId, 'f3-1')
assert.equal(f3Groups[0].sessionIds.length, 3)
assert.equal((await e3[0].status()).conflicts, 0)
console.log('three-way conflict auto-fork ok')

// ── Fresh install: pre-existing local workspaces start with sync closed ─────
const sharedDef = path.join(root, 'shared-default-closed')
const dirDef = path.join(root, 'default-closed-ws')
await fsp.mkdir(dirDef, { recursive: true })
const rDef = new FakeRegistry()
await rDef.create(dirDef, 'Default Closed')
const pDef = new FakePersistence()
pDef.addSession('def-1', dirDef, [{ type: 'user/message', text: 'local before plugin install' }])
const eDef = makeEngine({
  ctx: makeCtx(pDef, rDef),
  config: {
    stateDir: path.join(root, 'state-default-closed'),
    syncDir: sharedDef,
    defaultWorkspaceClosed: true,
  },
  log,
})
await eDef.init()
const dirDefReal = await fsp.realpath(dirDef)
const defKey = Object.keys(eDef.state.workspaces).find(key => eDef.state.workspaces[key].path === dirDefReal)
assert.ok(defKey, 'the pre-existing local workspace must be present')
const defState = (await eDef.workspaceSyncStates()).find(item => item.key === defKey)
assert.equal(defState.closed, true, 'a brand-new install starts with workspace sync closed')
assert.equal(defState.excluded, true)
assert.equal(defState.isOwner, true)
assert.equal(defState.notEnabled, true, 'never-opened default-closed workspace is "not enabled" for the badge')
const defLifecycle = JSON.parse(await fsp.readFile(
  path.join(sharedDef, 'meta', 'lifecycle', `${safeSegment(defKey)}.json`), 'utf8',
))
assert.equal(defLifecycle.state, 'closed')
await eDef.sync('def-closed-sync')
assert.equal((await eDef.outboxStats()).sessions, 0, 'a default-closed workspace exports nothing')
const defReopened = await eDef.reopenWorkspace(defKey)
assert.equal(defReopened.ok, true)
assert.equal(JSON.parse(await fsp.readFile(
  path.join(sharedDef, 'meta', 'lifecycle', `${safeSegment(defKey)}.json`), 'utf8',
)).state, 'open')
await eDef.sync('def-reopened-sync')
assert.ok((await eDef.outboxStats()).sessions > 0)
const defReopenedState = (await eDef.workspaceSyncStates()).find(item => item.key === defKey)
assert.equal(defReopenedState.closed, false)
assert.equal(defReopenedState.notEnabled, false)
console.log('fresh-install workspace defaults to closed sync ok')

// Same-title workspaces on different paths must not bypass the default-closed
// install by binding to a remote open workspace.
const sharedTitle = path.join(root, 'shared-default-title')
const dirTitleOld = path.join(root, 'title-old')
const dirTitleNew = path.join(root, 'title-new')
for (const dir of [dirTitleOld, dirTitleNew]) await fsp.mkdir(dir, { recursive: true })
const rTitleOld = new FakeRegistry(); await rTitleOld.create(dirTitleOld, 'SameTitle')
const pTitleOld = new FakePersistence()
const eTitleOld = makeEngine({
  ctx: makeCtx(pTitleOld, rTitleOld),
  config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-title-old'), syncDir: sharedTitle },
  log,
})
await eTitleOld.init()
pTitleOld.addSession('title-old-1', dirTitleOld, [{ type: 'user/message', text: 'old' }])
await eTitleOld.sync('title-old-sync')
const titleOldKey = Object.keys(eTitleOld.state.workspaces)[0]

const rTitleNew = new FakeRegistry(); await rTitleNew.create(dirTitleNew, 'SameTitle')
const pTitleNew = new FakePersistence()
pTitleNew.addSession('title-new-1', dirTitleNew, [{ type: 'user/message', text: 'new machine' }])
const eTitleNew = makeEngine({
  ctx: makeCtx(pTitleNew, rTitleNew),
  config: {
    stateDir: path.join(root, 'state-title-new'),
    syncDir: sharedTitle,
    workspaceRoot: path.join(root, 'title-new-root'),
    defaultWorkspaceClosed: true,
  },
  log,
})
await eTitleNew.init()
const dirTitleNewReal = await fsp.realpath(dirTitleNew)
const titleNewRecord = Object.entries(eTitleNew.state.workspaces)
  .find(([, record]) => record.path === dirTitleNewReal)
assert.ok(titleNewRecord !== undefined)
assert.notEqual(titleNewRecord[0], titleOldKey, 'same title on a different path must not auto-bind')
assert.equal(titleNewRecord[1].closed, true)
assert.equal((await eTitleNew.workspaceSyncStates()).find(item => item.key === titleNewRecord[0]).closed, true)
const titleOldState = (await eTitleNew.workspaceSyncStates()).find(item => item.key === titleOldKey)
assert.equal(titleOldState?.closed, false, 'the remote open workspace itself stays open')
console.log('same-title different-path stays closed on default install ok')


// ── Legacy 1.0.2 detached record: stale ACK must not eat the full re-export ─
const sharedLEG = path.join(root, 'shared-legacy-ack')
const legDirA = path.join(root, 'leg-a')
const legDirB = path.join(root, 'leg-b')
for (const dir of [legDirA, legDirB]) await fsp.mkdir(dir, { recursive: true })
const pLegA = new FakePersistence()
const rLegA = new FakeRegistry()
const pLegB = new FakePersistence()
const rLegB = new FakeRegistry()
await rLegA.create(legDirA, 'Legacy Ack')
await rLegB.create(legDirB, 'Legacy Ack')
const legA = makeEngine({
  ctx: makeCtx(pLegA, rLegA),
  config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-leg-a'), syncDir: sharedLEG, deviceName: 'A' },
  log,
})
const legB = makeEngine({
  ctx: makeCtx(pLegB, rLegB),
  config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-leg-b'), syncDir: sharedLEG, deviceName: 'B' },
  log,
})
await legA.init()
await legB.init()
const keyLeg = Object.keys(legA.state.workspaces)[0]
pLegA.addSession('leg-1', legDirA, [{ type: 'user/message', text: 'one' }])
await legA.sync('leg-a1')
await legB.sync('leg-b1')
await legA.closeWorkspace(keyLeg)
await legB.sync('leg-b-seal')
await legA.sync('leg-a-commit')
await legB.sync('leg-b-ack')
await legA.sync('leg-a-close')
await legB.sync('leg-b-purged')
assert.equal(legB.state.workspaces[keyLeg], undefined)
const legAckKey = `${legA.state.deviceId}/leg-1`
assert.equal(legB.acks[legAckKey], undefined)
// Simulate the exact leftover a 1.0.2 participant could have: its detached
// workspace record is still around and the ACK was never cleared.
legB.state.workspaces[keyLeg] = {
  path: await fsp.realpath(legDirB),
  title: 'Legacy Ack',
  owner: legA.state.deviceId,
  ownerName: 'A',
  closed: true,
  detached: true,
  detachPending: false,
}
legB.acks[legAckKey] = 1
await legB.sync('leg-b-legacy-migrate')
assert.equal(legB.state.workspaces[keyLeg], undefined)
assert.equal(legB.acks[legAckKey], undefined)
const legAckDoc = JSON.parse(await fsp.readFile(
  path.join(sharedLEG, 'meta', 'acks', `${safeSegment(legB.state.deviceId)}.json`), 'utf8',
))
assert.equal(Object.hasOwn(legAckDoc.acks, legAckKey), false)
// The creator reopens: the full export from seq 0 must NOT be GC'd by the
// stale ACK; B (fully forgotten) rediscovers and imports the session again.
await legA.reopenWorkspace(keyLeg)
await legA.sync('leg-a-reopened')
await legB.sync('leg-b-rejoin')
assert.ok(legB.state.workspaces[keyLeg] !== undefined)
assert.equal(pLegB.sessions.get('leg-1')?.events.length, 1)
console.log('legacy detached stale ACK cleanup ok')

// ── Purge unarchive decision survives a reopen (LWW newer archived:false) ──
const sharedARC = path.join(root, 'shared-archive-purge')
const arcDirA = path.join(root, 'arc-a')
const arcDirB = path.join(root, 'arc-b')
for (const dir of [arcDirA, arcDirB]) await fsp.mkdir(dir, { recursive: true })
const pArcA = new FakePersistence()
const rArcA = new FakeRegistry()
const pArcB = new FakePersistence()
const rArcB = new FakeRegistry()
await rArcA.create(arcDirA, 'Archive Purge')
await rArcB.create(arcDirB, 'Archive Purge')
const arcA = makeEngine({
  ctx: makeCtx(pArcA, rArcA),
  config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-arc-a'), syncDir: sharedARC, deviceName: 'A' },
  log,
})
const arcB = makeEngine({
  ctx: makeCtx(pArcB, rArcB),
  config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-arc-b'), syncDir: sharedARC, deviceName: 'B' },
  log,
})
await arcA.init()
await arcB.init()
const keyArc = Object.keys(arcA.state.workspaces)[0]
pArcA.addSession('arc-1', arcDirA, [{ type: 'user/message', text: 'one' }])
await arcA.sync('arc-a1')
await arcB.sync('arc-b1')
await rArcA.archiveSession('arc-1')
arcA.noteArchiveChange()
arcA.archiveChangeAt = 1000
await arcA.sync('arc-a-archived')
await arcB.sync('arc-b-see-archived')
assert.equal(rArcB.archivedSessionIds.includes('arc-1'), true)
await arcA.closeWorkspace(keyArc)
await arcB.sync('arc-b-seal')
await arcA.sync('arc-a-commit')
await arcB.sync('arc-b-ack')
await arcA.sync('arc-a-close')
await arcB.sync('arc-b-purge')
assert.equal(rArcB.archivedSessionIds.includes('arc-1'), false)
assert.equal(arcB.state.archiveRecords['arc-1']?.archived, false)
assert.equal(Object.hasOwn(arcB.state.archiveSeen, 'arc-1'), false)
await arcA.reopenWorkspace(keyArc)
await arcA.sync('arc-a-reopened')
await arcB.sync('arc-b-rejoin')
assert.equal(pArcB.sessions.get('arc-1')?.events.length, 1)
assert.equal(rArcB.archivedSessionIds.includes('arc-1'), false, 'the newer unarchive decision must win after re-import')
console.log('purge archive unarchive LWW ok')


// ── protocol bump while one device is offline, then it catches up ─────────
// A and B switch to protocol 2 and continue syncing; C is still protocol 1
// (with a fresh lease, not dormant). New-protocol peers ignore C, reclaim
// batches among themselves, and must fully resend when C finally upgrades.
{
  const sharedPV = path.join(root, 'shared-protocol-upgrade')
  const pvA = path.join(root, 'pv-a'), pvB = path.join(root, 'pv-b'), pvC = path.join(root, 'pv-c')
  for (const dir of [pvA, pvB, pvC]) await fsp.mkdir(dir, { recursive: true })
  const pPVA = new FakePersistence(), rPVA = new FakeRegistry()
  const pPVB = new FakePersistence(), rPVB = new FakeRegistry()
  const pPVC = new FakePersistence(), rPVC = new FakeRegistry()
  await rPVA.create(pvA, 'Protocol Project')
  await rPVB.create(pvB, 'Protocol Project')
  await rPVC.create(pvC, 'Protocol Project')
  const pva = makeEngine({
    ctx: makeCtx(pPVA, rPVA),
    config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-pv-a'), syncDir: sharedPV, deviceName: 'PVA' },
    log, protocolVersion: 1,
  })
  const pvb = makeEngine({
    ctx: makeCtx(pPVB, rPVB),
    config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-pv-b'), syncDir: sharedPV, deviceName: 'PVB' },
    log, protocolVersion: 1,
  })
  const pvc = makeEngine({
    ctx: makeCtx(pPVC, rPVC),
    config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-pv-c'), syncDir: sharedPV, deviceName: 'PVC' },
    log, protocolVersion: 1,
  })
  await pva.init(); await pvb.init(); await pvc.init()
  pPVA.addSession('pv-1', pvA, [{ type: 'user/message', text: 'base' }])
  await pva.sync('pv-a-base')
  await pvb.sync('pv-b-base')
  await pvc.sync('pv-c-base')
  assert.equal(pPVB.sessions.get('pv-1').events.length, 1)
  assert.equal(pPVC.sessions.get('pv-1').events.length, 1)
  await pva.sync('pv-a-gc-base')
  assert.ok(pva.state.gcRemoved > 0, 'A must reclaim the initial batch after B/C acks')
  assert.equal((await pva.outboxStats()).files, 0)

  // A and B switch to protocol 2; C is offline with its protocol-1 record.
  pva.protocolVersion = 2; pvb.protocolVersion = 2
  pPVA.appendEvents('pv-1', [{ type: 'user/message', text: 'new protocol' }])
  await pva.sync('pv-a-newproto')
  await pvb.sync('pv-b-newproto')
  assert.equal(pPVB.sessions.get('pv-1').events.length, 2)
  await pva.sync('pv-a-newproto-2')
  // A's batch is delivered to (and acked by) the same-protocol peer B, then reclaimed.
  assert.equal(pva.state.knownPeers.includes(pvb.state.deviceId), true)
  assert.equal(pva.state.knownPeers.includes(pvc.state.deviceId), false)
  assert.equal((await pva.outboxStats()).files, 0)

  // C returns still speaking protocol 1: it pauses itself, so its old record
  // stays in iCloud but it neither writes nor consumes data.
  const cBlocked = await pvc.sync('pv-c-old')
  assert.equal(cBlocked.skipped, 'protocol-version-mismatch')
  assert.match(pvc.lastError, /插件协议版本不兼容/u)
  assert.equal(pPVC.sessions.get('pv-1').events.length, 1)

  // C upgrades to protocol 2. A sees the formerly-ignored peer as new again
  // (knownPeers dropped it) and forceFull resends from seq 0 since gcRemoved>0.
  pvc.protocolVersion = 2
  const cUp = await pvc.sync('pv-c-upgraded')
  assert.equal(cUp.skipped, undefined)
  await pva.sync('pv-a-sees-c')
  await pvc.sync('pv-c-catchup')
  assert.equal(pPVC.sessions.get('pv-1').events.length, 2)
  assert.equal(pva.state.knownPeers.includes(pvc.state.deviceId), true)

  // C's ACK lets A reclaim the re-sent batch; nothing blocks on the old protocol.
  await pva.sync('pv-a-final-gc')
  assert.equal((await pva.outboxStats()).files, 0)
  console.log('protocol upgrade offline peer catch-up + reclaim ok')
}

// ── a previous identity of the same machine must not hold back reclamation ──
{
  const sharedDup = path.join(root, 'shared-duplicate-identity')
  const dupA = path.join(root, 'dup-a')
  const dupB = path.join(root, 'dup-b')
  await fsp.mkdir(dupA, { recursive: true })
  await fsp.mkdir(dupB, { recursive: true })
  const pDA = new FakePersistence(), rDA = new FakeRegistry()
  const pDB = new FakePersistence(), rDB = new FakeRegistry()
  await rDA.create(dupA, 'Duplicate Identity')
  await rDB.create(dupB, 'Duplicate Identity')
  const da = makeEngine({
    ctx: makeCtx(pDA, rDA),
    config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-dup-a'), syncDir: sharedDup, deviceName: 'DupA' },
    log,
  })
  const db = makeEngine({
    ctx: makeCtx(pDB, rDB),
    config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-dup-b'), syncDir: sharedDup, deviceName: 'DupB' },
    log,
  })
  await da.init()
  await db.init()
  pDA.addSession('dup-1', dupA, [{ type: 'user/message', text: 'one' }])
  await da.sync('dup-a-1')
  await db.sync('dup-b-1')
  await da.sync('dup-a-gc-1')
  assert.equal((await da.outboxStats()).files, 0)

  // A legacy record of DupB's previous identity: same platform and name, no
  // machineId, last seen before the current DupB record was created.
  const ghostId = 'dev_dup_ghost'
  const bJoined = Date.parse(db.state.joinedAt)
  const writeGhost = async (id, lastSeenAt, extra = {}) => {
    await fsp.writeFile(
      path.join(sharedDup, 'meta', 'devices', `${safeSegment(id)}.json`),
      `${JSON.stringify({
        v: 1,
        id,
        name: db.deviceName,
        platform: process.platform,
        pluginVersion: db.pluginVersion,
        protocolVersion: PROTOCOL_VERSION,
        joinedAt: new Date(bJoined - 120_000).toISOString(),
        lastSeenAt: new Date(lastSeenAt).toISOString(),
        ...extra,
      })}\n`,
    )
  }
  await writeGhost(ghostId, bJoined - 60_000)
  const ghostStatus = await da.status()
  assert.equal(
    ghostStatus.peers.find(peer => peer.id === ghostId)?.superseded,
    true,
    'the previous identity must be reported as superseded',
  )
  const ambiguousForget = await da.forgetDevice(db.deviceName)
  assert.equal(ambiguousForget.ok, false)
  assert.match(ambiguousForget.text, /dev_dup_ghost/u)
  assert.match(ambiguousForget.text, /旧身份/u)

  pDA.appendEvents('dup-1', [{ type: 'user/message', text: 'two' }])
  await da.sync('dup-a-2')
  await db.sync('dup-b-2')
  await da.sync('dup-a-gc-2')
  assert.equal((await da.outboxStats()).files, 0,
    'a dead previous identity of the same machine must not block reclaim')
  assert.equal(da.state.knownPeers.includes(ghostId), false)

  // A second record of the same name that was seen after DupB appeared could
  // be a live parallel installation; it must still count as a participant.
  const liveId = 'dev_dup_live'
  await writeGhost(liveId, Date.now())
  pDA.appendEvents('dup-1', [{ type: 'user/message', text: 'three' }])
  await da.sync('dup-a-3')
  await db.sync('dup-b-3')
  await da.sync('dup-a-gc-3')
  assert.equal(da.state.knownPeers.includes(liveId), true,
    'a recently active same-machine identity stays in the quorum')
  assert.ok((await da.outboxStats()).files > 0,
    'the live duplicate must keep waiting for its ACK')
  console.log('duplicate machine identity reclaim quarantine ok')
}

// ── Imported session titles are seeded into the cold-list projection cache ──
{
  const sharedT = path.join(root, 'shared-title-seed')
  const dirT = path.join(root, 'title-seed')
  await fsp.mkdir(dirT, { recursive: true })
  const pTA = new FakePersistence()
  const rTA = new FakeRegistry()
  await rTA.create(dirT, 'Title Seed')
  const eTA = makeEngine({
    ctx: makeCtx(pTA, rTA),
    config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-title-a'), syncDir: sharedT },
    log,
  })
  await eTA.init()
  pTA.addSession('title-1', dirT, [
    { type: 'user/message', text: 'hello from A' },
    { type: 'session/title', data: { title: 'Seeded title', messageSeqs: [0], source: { kind: 'fallback' } } },
  ])
  await eTA.sync('title-a-export')

  const pTB = new FakePersistence()
  const rTB = new FakeRegistry()
  const cacheTB = new FakeProjectionCache()
  const eTB = makeEngine({
    ctx: makeCtx(pTB, rTB, cacheTB),
    config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-title-b'), syncDir: sharedT },
    log,
  })
  // init imports through persistence but does not run the repair pass; the
  // title must already be usable by the cold sidebar list.
  await eTB.init()
  assert.equal(pTB.sessions.has('title-1'), true)
  const seeded = cacheTB.records.get('title-1')
  assert.equal(seeded?.rows?.title?.val, 'Seeded title')
  assert.equal(seeded?.rows?.title?.seq, 2)

  // Opening a session flushes it even when no event was appended.
  let flushSchedules = 0
  const originalSchedule = eTB.scheduleFlushSync.bind(eTB)
  eTB.scheduleFlushSync = () => { flushSchedules += 1 }
  await eTB.sessionFlushed('title-1')
  assert.equal(flushSchedules, 0, 'opening an unchanged session must not schedule sync')
  pTB.appendEvents('title-1', [{ type: 'user/message', text: 'new event' }])
  await eTB.sessionFlushed('title-1')
  assert.equal(flushSchedules, 1, 'a longer durable log still schedules sync')
  eTB.scheduleFlushSync = originalSchedule

  // Existing imported sessions without a cache record are repaired.
  pTB.addSession('title-legacy', dirT, [
    { type: 'user/message', text: 'legacy' },
    { type: 'session/title', data: { title: 'Legacy title', messageSeqs: [0], source: { kind: 'fallback' } } },
  ])
  await eTB.repairProjectionTitles()
  assert.equal(cacheTB.records.get('title-legacy')?.rows?.title?.val, 'Legacy title')
  console.log('title projection seeding and flush gate ok')
}

// ── Moving a session to a workspace without sync retracts peer copies ──────
{
  const sharedR = path.join(root, 'shared-session-removal')
  const dirR1 = path.join(root, 'removal-one')
  const dirR2 = path.join(root, 'removal-two')
  await fsp.mkdir(dirR1, { recursive: true })
  await fsp.mkdir(dirR2, { recursive: true })
  const pRA = new FakePersistence()
  const rRA = new FakeRegistry()
  const pRB = new FakePersistence()
  const rRB = new FakeRegistry()
  await rRA.create(dirR1, 'Removal One')
  const eRA = makeEngine({
    ctx: makeCtx(pRA, rRA),
    config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-removal-a'), syncDir: sharedR },
    log,
  })
  const eRB = makeEngine({
    ctx: makeCtx(pRB, rRB),
    config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-removal-b'), syncDir: sharedR },
    log,
  })
  await eRA.init()
  await eRB.init()
  pRA.addSession('session-removed', dirR1, [{ type: 'user/message', text: 'shared before move' }])
  await eRA.sync('removal-a-1')
  await eRB.sync('removal-b-1')
  assert.equal(pRB.sessions.has('session-removed'), true)

  await rRA.create(dirR2, 'Removal Two')
  await eRA.refreshWorkspaces()
  const dirR2Real = await fsp.realpath(dirR2)
  const keyR2 = Object.entries(eRA.state.workspaces)
    .find(([, record]) => record.path === dirR2Real)?.[0]
  assert.ok(typeof keyR2 === 'string')
  await eRA.setWorkspaceExcluded(keyR2, true)
  pRA.sessions.get('session-removed').header.cwd = dirR2Real
  await eRA.sync('removal-a-move')
  assert.equal(eRA.state.sessionRemovals['session-removed'] !== undefined, true)
  const catalogA = JSON.parse(await fsp.readFile(eRA.catalogFile(eRA.me), 'utf8'))
  assert.equal(catalogA.removed['session-removed'] !== undefined, true)
  assert.equal(catalogA.sessions['session-removed'], undefined)

  await eRB.sync('removal-b-remove')
  assert.equal(pRB.sessions.has('session-removed'), false)
  assert.equal(eRB.state.export['session-removed'], undefined)

  // Re-enabling the target publishes the full history again, clearing the
  // tombstone so the peer can rebuild the session.
  await eRA.setWorkspaceExcluded(keyR2, false)
  await eRA.sync('removal-a-include')
  assert.equal(eRA.state.sessionRemovals['session-removed'], undefined)
  await eRB.sync('removal-b-reinclude')
  assert.equal(pRB.sessions.has('session-removed'), true)
  console.log('session removal propagation ok')
}

// ── A session imported once and then continued here is not partial just ─────
// because the peer echoes the new tail back. The process keeps the imported
// sequence in localSeqById; when the peer imports our export and publishes a
// newer catalog, that stale cache used to beat the exported sequence and mark
// the still-live session partial, locking it until the echo could be imported.
{
  const sharedStale = path.join(root, 'shared-stale-partial')
  const dirStale = path.join(root, 'stale-partial-ws')
  await fsp.mkdir(dirStale, { recursive: true })
  const pSA = new FakePersistence()
  const rSA = new FakeRegistry()
  const pSB = new FakePersistence()
  const rSB = new FakeRegistry()
  await rSA.create(dirStale, 'Stale Partial')
  await rSB.create(dirStale, 'Stale Partial')
  let liveStaleId
  const baseCtxA = makeCtx(pSA, rSA)
  const staleCtxA = {
    ...baseCtxA,
    get(name) {
      if (name === 'agents') return { get: id => (id === liveStaleId ? { id } : undefined) }
      return baseCtxA.get(name)
    },
  }
  const eSA = makeEngine({
    ctx: staleCtxA,
    config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-stale-a'), syncDir: sharedStale },
    log,
  })
  const eSB = makeEngine({
    ctx: makeCtx(pSB, rSB),
    config: { defaultWorkspaceClosed: false, stateDir: path.join(root, 'state-stale-b'), syncDir: sharedStale },
    log,
  })
  await eSA.init()
  await eSB.init()
  const staleId = 'session-stale-partial'
  pSB.addSession(staleId, dirStale, [
    { type: 'user/message', text: 'one' },
    { type: 'assistant/message', text: 'two' },
    { type: 'user/message', text: 'three' },
  ])
  await eSB.sync('stale-b-create')
  await eSA.sync('stale-a-import')
  assert.equal(eSA.localSeqById.get(staleId), 3)

  pSA.appendEvents(staleId, [
    { type: 'assistant/message', text: 'four' },
    { type: 'user/message', text: 'five' },
  ])
  // The session is running on this machine, so import skips it (including the
  // peer's old batches and, later, the echo) and localSeqById stays at 3.
  liveStaleId = staleId
  await eSA.sync('stale-a-continue')
  assert.equal(eSA.state.export[staleId].seq, 5)
  await eSB.sync('stale-b-echo')
  const staleCatalog = JSON.parse(await fsp.readFile(eSB.catalogFile(eSB.me), 'utf8'))
  assert.equal(staleCatalog.sessions[staleId].seq, 5)
  assert.equal(eSA.localSeqById.get(staleId), 3)

  await eSA.sync('stale-a-live')
  assert.equal(eSA.localSeqById.get(staleId), 3)
  const staleStatus = await eSA.status()
  assert.equal(staleStatus.partialSessions.some(item => item.sessionId === staleId), false)
  assert.equal(eSA.isPartial(staleId), false)
  console.log('stale import-cache partial guard ok')
}

console.log('logs', logs.slice(-6))
console.log('OK')
