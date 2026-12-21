/**
 * protocolVersion compatibility gate tests.
 *
 * - pluginVersion differences with the same protocol never pause syncing.
 *   They are only an update hint and may trigger an update check.
 * - A peer on a newer protocol blocks this device; a peer on an older protocol
 *   is ignored by this device and cannot block it.
 * - Shared documents from a newer protocol are refused (metadata preflight and
 *   batch reads) without ACK/delete; older-protocol and legacy documents stay
 *   readable.
 */
import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PROTOCOL_VERSION, SyncEngine } from '../lib/engine.js'
import { batchName, packBatch, safeSegment, writeFileAtomic } from '../lib/store.js'

const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'session-sync-version-gate-'))

function makeCtx() {
  const persistence = {
    async list() { return [] },
    async stat() { return undefined },
    async open() { throw new Error('no sessions') },
    async create() { throw new Error('no sessions') },
  }
  const registry = { list() { return [] } }
  return {
    get(name) {
      if (name === 'sessionPersistence') return persistence
      if (name === 'workspaceRegistry') return registry
      if (name === 'agents' || name === 'sessions') return { get: () => undefined }
      return undefined
    },
  }
}

function makeEngine(name, version, shared, options = {}) {
  const engine = new SyncEngine({
    ctx: makeCtx(),
    config: {
      defaultWorkspaceClosed: false,
      stateDir: path.join(root, `state-${name}`),
      syncDir: shared,
      deviceName: name,
      machineId: options.machineId ?? name,
    },
    log: () => {},
    pluginVersion: version,
    protocolVersion: options.protocolVersion ?? PROTOCOL_VERSION,
  })
  if (options.updater !== undefined) engine.updater = options.updater
  return engine
}

function fakeUpdater(autoUpdate = true) {
  const calls = []
  return {
    calls,
    autoUpdate,
    async check(options) {
      calls.push(options)
      return { ok: true, outcome: 'up-to-date', status: {} }
    },
  }
}

async function readDevice(shared, engine) {
  return JSON.parse(await fsp.readFile(
    path.join(shared, 'meta', 'devices', `${safeSegment(engine.state.deviceId)}.json`),
    'utf8',
  ))
}

async function writeDeviceRecord(shared, { id, name, pluginVersion = '1.0.0', protocolVersion = PROTOCOL_VERSION }) {
  await writeFileAtomic(
    path.join(shared, 'meta', 'devices', `${safeSegment(id)}.json`),
    `${JSON.stringify({
      v: 1, id, name, pluginVersion, protocolVersion,
      lastSeenAt: new Date().toISOString(),
    })}\n`,
  )
}

/* ------------------------------------------------------------------ */
/* same protocol, different pluginVersion: sync continues normally     */
/* ------------------------------------------------------------------ */
{
  const shared = path.join(root, 'shared-compatible')
  const old = makeEngine('older', '1.0.0', shared, { updater: fakeUpdater() })
  await old.init()
  await old.sync('baseline')
  const oldDevice = await readDevice(shared, old)
  assert.equal(oldDevice.pluginVersion, '1.0.0')
  assert.equal(oldDevice.protocolVersion, PROTOCOL_VERSION)
  const oldId = safeSegment(old.state.deviceId)
  const exclusions = JSON.parse(await fsp.readFile(
    path.join(shared, 'meta', 'exclusions', `${oldId}.json`), 'utf8',
  ))
  assert.equal(exclusions.protocolVersion, PROTOCOL_VERSION)
  const catalog = JSON.parse(await fsp.readFile(
    path.join(shared, 'meta', 'catalog', `${oldId}.json`), 'utf8',
  ))
  assert.equal(catalog.protocolVersion, PROTOCOL_VERSION)

  const newer = makeEngine('newer', '1.1.0', shared, { updater: fakeUpdater() })
  await newer.init()
  assert.equal(newer.lastError, null, 'a pluginVersion-only difference must not pause sync')
  assert.equal(newer.updater.calls.length, 0, 'an older peer is not an update hint')

  const newerReport = await newer.compatibilityReport()
  assert.equal(newerReport.ok, true)
  assert.deepEqual(newerReport.peers, [])
  assert.deepEqual(newerReport.ignored, [])
  assert.equal(newerReport.updateHint, null)

  const newSync = await newer.sync('same-protocol')
  assert.equal(newSync.skipped, undefined, 'same-protocol peers must still sync')
  assert.equal(newer.lastError, null)

  // The older plugin sees a newer pluginVersion as an update hint only.
  const oldSync = await old.sync('same-protocol')
  assert.equal(oldSync.skipped, undefined)
  assert.equal(old.lastError, null)
  assert.equal(old.updater.calls.length, 1)
  assert.deepEqual(old.updater.calls[0], { install: true, reason: 'peer' })
  assert.equal((await old.compatibilityReport()).updateHint, '1.1.0')
  await old.sync('same-protocol-again')
  assert.equal(old.updater.calls.length, 1, 'the update hint is cooled down')
}

/* ------------------------------------------------------------------ */
/* protocol mismatch is directional                                    */
/* ------------------------------------------------------------------ */
{
  const shared = path.join(root, 'shared-protocol-mismatch')
  const old = makeEngine('proto-old', '1.0.0', shared, { updater: fakeUpdater() })
  await old.init()
  await old.sync('baseline')
  const oldId = safeSegment(old.state.deviceId)

  const newer = makeEngine('proto-new', '1.1.0', shared, {
    protocolVersion: PROTOCOL_VERSION + 1,
    updater: fakeUpdater(),
  })
  await newer.init()
  assert.equal(newer.lastError, null, 'a newer protocol does not block itself')
  const newReport = await newer.compatibilityReport()
  assert.equal(newReport.ok, true, 'a newer protocol ignores older-protocol peers')
  assert.deepEqual(newReport.peers, [])
  assert.deepEqual(newReport.ignored.map(peer => peer.id), [old.state.deviceId])
  assert.equal(newReport.ignored[0].status, 'older')
  assert.equal(newReport.localProtocolVersion, PROTOCOL_VERSION + 1)

  const newSync = await newer.sync('newer-protocol')
  assert.equal(newSync.skipped, undefined)
  assert.equal(newer.lastError, null)
  assert.equal(newer.state.knownPeers.includes(old.state.deviceId), false,
    'older-protocol peers leave the quorum until they update')
  assert.equal(newer.updater.calls.length, 0)

  // A second new-protocol device syncs with the first while the old peer is
  // still present in iCloud: newcomers form their own quorum.
  const newer2 = makeEngine('proto-new2', '1.1.0', shared, {
    protocolVersion: PROTOCOL_VERSION + 1,
    updater: fakeUpdater(),
  })
  await newer2.init()
  const secondSync = await newer2.sync('newer-protocol-2')
  assert.equal(secondSync.skipped, undefined)
  assert.equal(newer2.lastError, null)
  assert.equal(newer2.state.knownPeers.includes(newer.state.deviceId), true)
  assert.equal(newer2.state.knownPeers.includes(old.state.deviceId), false)

  // The old-protocol device pauses and is told to update.
  const oldReport = await old.compatibilityReport()
  assert.equal(oldReport.ok, false)
  assert.deepEqual(
    oldReport.peers.map(peer => peer.id).sort(),
    [newer.state.deviceId, newer2.state.deviceId].sort(),
  )
  assert.ok(oldReport.peers.every(peer => peer.status === 'newer'))
  assert.ok(oldReport.peers.every(peer => peer.protocolVersion === PROTOCOL_VERSION + 1))
  const blocked = await old.sync('old-protocol')
  assert.equal(blocked.skipped, 'protocol-version-mismatch')
  assert.match(old.lastError, /插件协议版本不兼容，已暂停同步/u)
  assert.equal(old.updater.calls.length, 1)
  assert.equal(old.updater.calls[0].reason, 'peer')
  await old.sync('old-protocol-again')
  assert.equal(old.updater.calls.length, 1, 'same peer version is paused but not re-fetched each pass')

  // Updating the old side to the new protocol lets both sides sync again.
  old.protocolVersion = PROTOCOL_VERSION + 1
  const recovered = await old.sync('after-protocol-upgrade')
  assert.equal(recovered.skipped, undefined)
  assert.equal(old.lastError, null)
  assert.equal((await readDevice(shared, old)).protocolVersion, PROTOCOL_VERSION + 1)
  assert.equal((await old.compatibilityReport()).ok, true)
  assert.equal((await newer.compatibilityReport()).ok, true)
  assert.ok(oldId.length > 0)
}

/* ------------------------------------------------------------------ */
/* autoUpdate: false pauses but never calls the updater                */
/* ------------------------------------------------------------------ */
{
  const shared = path.join(root, 'shared-auto-off')
  const first = makeEngine('off-old', '1.0.0', shared)
  await first.init()
  const second = makeEngine('off-new', '1.1.0', shared, {
    protocolVersion: PROTOCOL_VERSION + 1,
    updater: fakeUpdater(false),
  })
  await second.init()
  await second.sync('newer-protocol')
  assert.equal(second.updater.calls.length, 0)
  assert.equal(second.lastError, null)
  // The old side is the blocked one; with autoUpdate false it records the
  // pause but does not start an update check.
  first.updater = fakeUpdater(false)
  const blocked = await first.sync('old-protocol')
  assert.equal(blocked.skipped, 'protocol-version-mismatch')
  assert.equal(first.updater.calls.length, 0)
  assert.match(first.lastError, /插件协议版本不兼容，已暂停同步/u)
}

/* ------------------------------------------------------------------ */
/* newer-protocol metadata blocks before a pass touches shared data    */
/* ------------------------------------------------------------------ */
{
  const shared = path.join(root, 'shared-newer-doc')
  const engine = makeEngine('doc', '2.0.0', shared, { updater: fakeUpdater() })
  await engine.init()
  const peerId = 'peer-same'
  await writeDeviceRecord(shared, { id: peerId, name: 'Same Device', pluginVersion: '2.0.0' })
  await writeFileAtomic(
    path.join(shared, 'meta', 'catalog', `${peerId}.json`),
    `${JSON.stringify({
      v: 1, pluginVersion: '2.1.0', protocolVersion: PROTOCOL_VERSION + 1, deviceId: peerId,
      sessions: { future: { seq: 9 } },
    })}\n`,
  )
  const before = engine.updater.calls.length
  const reportBefore = engine.lastReport.inbound
  const result = await engine.sync('blocked-by-protocol-data')
  assert.equal(result.skipped, 'newer-protocol-data')
  assert.match(engine.lastError, /更新协议/u)
  assert.equal(engine.updater.calls.length, before + 1)
  assert.equal(engine.updater.calls.at(-1).reason, 'peer')
  assert.equal(engine.lastReport.inbound, reportBefore, 'the blocked pass must not run import')
}

/* ------------------------------------------------------------------ */
/* a newer-protocol batch is refused even when the device matches      */
/* ------------------------------------------------------------------ */
{
  const shared = path.join(root, 'shared-newer-batch')
  const engine = makeEngine('batch', '2.0.0', shared, { updater: fakeUpdater() })
  await engine.init()
  const peerId = 'peer-batch'
  await writeDeviceRecord(shared, { id: peerId, name: 'Batch Device', pluginVersion: '2.0.0' })
  const sessionId = 'future-session'
  const dir = path.join(shared, 'out', peerId, safeSegment(sessionId))
  await fsp.mkdir(dir, { recursive: true })
  await writeFileAtomic(
    path.join(dir, batchName(0, 1)),
    packBatch({
      kind: 'batch', v: 1, pluginVersion: '2.1.0', protocolVersion: PROTOCOL_VERSION + 1,
      device: peerId, sessionId,
      fromSeq: 0, toSeq: 1, workspaceKey: 'ws_future', originCwd: '/tmp/future',
      localEndSeq: 1,
      header: { version: 4, id: sessionId, createdAt: Date.now(), cwd: '/tmp/future', isSeeded: false },
      inheritedEventCount: 0,
    }, [{ seq: 0, type: 'user/message', text: 'future' }]),
  )
  const result = await engine.sync('blocked-by-protocol-batch')
  assert.equal(result.skipped, 'newer-protocol-data')
  assert.match(result.error, /更新协议/u)
  assert.match(engine.lastError, /更新协议/u)
  assert.equal(engine.updater.calls.at(-1).reason, 'peer')
  // The future batch was not acknowledged or removed.
  assert.deepEqual(await listDir(dir), [batchName(0, 1)])
  const acks = path.join(shared, 'meta', 'acks', `${safeSegment(engine.state.deviceId)}.json`)
  await assert.rejects(fsp.access(acks))
}

/* ------------------------------------------------------------------ */
/* document markers now use protocolVersion, not pluginVersion         */
/* ------------------------------------------------------------------ */
{
  const engine = makeEngine('doc-versions', '2.0.0', path.join(root, 'shared-doc-version'))
  assert.equal(engine.documentVersionIssue({}), undefined)
  assert.equal(engine.documentVersionIssue({ protocolVersion: PROTOCOL_VERSION - 1 }), undefined)
  assert.equal(engine.documentVersionIssue({ protocolVersion: PROTOCOL_VERSION }), undefined)
  assert.equal(
    engine.documentVersionIssue({ protocolVersion: PROTOCOL_VERSION + 1 }).protocolVersion,
    PROTOCOL_VERSION + 1,
  )
  assert.equal(engine.documentVersionIssue({ protocolVersion: 'not-a-number' }).invalid, true)
  // A newer pluginVersion with the same protocol is not a compatibility issue.
  assert.equal(engine.documentVersionIssue({
    pluginVersion: '9.0.0', protocolVersion: PROTOCOL_VERSION,
  }), undefined)
  assert.equal(engine.documentVersionIssue({ pluginVersion: '9.0.0' }), undefined)
}

async function listDir(dir) {
  try {
    return await fsp.readdir(dir)
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
}

await fsp.rm(root, { recursive: true, force: true })
console.log('version gate OK')
