/**
 * pluginVersion compatibility gate tests.
 *
 * A mismatched active peer pauses shared data work on both sides. A newer peer
 * triggers one update check (with a cooldown); newer-version data is refused
 * even when its device record still looks compatible (iCloud file ordering).
 * Data from older plugin versions stays readable.
 */
import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { SyncEngine } from '../lib/engine.js'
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

function makeEngine(name, version, shared, updater) {
  const engine = new SyncEngine({
    ctx: makeCtx(),
    config: { defaultWorkspaceClosed: false, stateDir: path.join(root, `state-${name}`), syncDir: shared, deviceName: name },
    log: () => {},
    pluginVersion: version,
  })
  if (updater !== undefined) engine.updater = updater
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

/* ------------------------------------------------------------------ */
/* device records carry pluginVersion; mismatch pauses both sides      */
/* ------------------------------------------------------------------ */
{
  const shared = path.join(root, 'shared-mismatch')
  const old = makeEngine('old', '1.0.0', shared)
  await old.init()
  await old.sync('baseline')
  assert.equal((await readDevice(shared, old)).pluginVersion, '1.0.0')
  const oldId = safeSegment(old.state.deviceId)
  const exclusionsDoc = JSON.parse(
    await fsp.readFile(path.join(shared, 'meta', 'exclusions', `${oldId}.json`), 'utf8'),
  )
  assert.equal(exclusionsDoc.pluginVersion, '1.0.0')
  const catalogDoc = JSON.parse(
    await fsp.readFile(path.join(shared, 'meta', 'catalog', `${oldId}.json`), 'utf8'),
  )
  assert.equal(catalogDoc.pluginVersion, '1.0.0')
  const baselineOut = await listDir(path.join(shared, 'out', safeSegment(old.state.deviceId)))
  assert.equal(baselineOut.length, 0)

  const newer = makeEngine('newer', '1.1.0', shared, fakeUpdater())
  await newer.init()
  assert.match(newer.lastError, /插件版本不一致，已暂停同步/u)
  assert.equal(newer.updater.calls.length, 0, 'a newer side waits instead of updating again')
  const blockedSync = await newer.sync('blocked')
  assert.equal(blockedSync.skipped, 'plugin-version-mismatch')
  assert.equal(newer.updater.calls.length, 0)

  const reportFromNewer = await newer.compatibilityReport()
  assert.equal(reportFromNewer.ok, false)
  assert.equal(reportFromNewer.localVersion, '1.1.0')
  assert.deepEqual(reportFromNewer.peers.map(peer => peer.status), ['older'])
  const reportFromOld = await old.compatibilityReport()
  assert.equal(reportFromOld.ok, false)
  assert.deepEqual(reportFromOld.peers.map(peer => peer.status), ['newer'])

  // The old side sees the newer peer and triggers its own update check.
  old.updater = fakeUpdater()
  const oldBlocked = await old.sync('blocked')
  assert.equal(oldBlocked.skipped, 'plugin-version-mismatch')
  assert.equal(old.updater.calls.length, 1)
  assert.deepEqual(old.updater.calls[0], { install: true, reason: 'peer' })
  await old.sync('blocked-again')
  assert.equal(old.updater.calls.length, 1, 'cooldown prevents a check on every sync')

  // No catalog/ack/workspace writes happened while blocked.
  const catalogDir = path.join(shared, 'meta', 'catalog')
  const catalogs = await listDir(catalogDir)
  assert.equal(catalogs.some(name => name === `${safeSegment(newer.state.deviceId)}.json`), false)

  // User mutations that write shared metadata are refused too.
  const refused = await newer.setWorkspaceExcluded('anything', true)
  assert.equal(refused.ok, false)
  assert.equal(refused.code, 'plugin-version-mismatch')

  // After the old side updates (simulated by the loaded version changing),
  // the next pass writes its v1.1.0 device record and sync succeeds both ways.
  old.pluginVersion = '1.1.0'
  const recovered = await old.sync('after-update')
  assert.notEqual(recovered.skipped, 'plugin-version-mismatch')
  assert.equal(old.lastError, null)
  assert.equal((await readDevice(shared, old)).pluginVersion, '1.1.0')
  assert.equal((await old.compatibilityReport()).ok, true)
  assert.equal((await newer.compatibilityReport()).ok, true)
}

/* ------------------------------------------------------------------ */
/* autoUpdate: false shows the state but never calls the updater       */
/* ------------------------------------------------------------------ */
{
  const shared = path.join(root, 'shared-auto-off')
  const first = makeEngine('off-old', '1.0.0', shared)
  await first.init()
  const second = makeEngine('off-new', '1.1.0', shared, fakeUpdater(false))
  await second.init()
  await second.sync('blocked')
  assert.equal(second.updater.calls.length, 0)
  assert.match(second.lastError, /插件版本不一致/u)
}

/* ------------------------------------------------------------------ */
/* newer metadata blocks before a pass can touch shared data            */
/* ------------------------------------------------------------------ */
{
  const shared = path.join(root, 'shared-newer-doc')
  const engine = makeEngine('doc', '2.0.0', shared, fakeUpdater())
  await engine.init()
  const peerId = 'peer-same'
  await writeFileAtomic(
    path.join(shared, 'meta', 'devices', `${peerId}.json`),
    `${JSON.stringify({
      v: 1, id: peerId, name: 'Same Device', pluginVersion: '2.0.0',
      lastSeenAt: new Date().toISOString(),
    })}\n`,
  )
  await writeFileAtomic(
    path.join(shared, 'meta', 'catalog', `${peerId}.json`),
    `${JSON.stringify({
      v: 1, pluginVersion: '2.1.0', deviceId: peerId,
      sessions: { future: { seq: 9 } },
    })}\n`,
  )
  const before = engine.updater.calls.length
  const reportBefore = engine.lastReport.inbound
  const result = await engine.sync('blocked-by-data')
  assert.equal(result.skipped, 'newer-plugin-data')
  assert.match(engine.lastError, /更新版本插件/u)
  assert.equal(engine.updater.calls.length, before + 1)
  assert.equal(engine.updater.calls.at(-1).reason, 'peer')
  assert.equal(engine.lastReport.inbound, reportBefore, 'the blocked pass must not run import')
}

/* ------------------------------------------------------------------ */
/* a newer batch is refused even when the device record matches        */
/* ------------------------------------------------------------------ */
{
  const shared = path.join(root, 'shared-newer-batch')
  const engine = makeEngine('batch', '2.0.0', shared, fakeUpdater())
  await engine.init()
  const peerId = 'peer-batch'
  await writeFileAtomic(
    path.join(shared, 'meta', 'devices', `${peerId}.json`),
    `${JSON.stringify({
      v: 1, id: peerId, name: 'Batch Device', pluginVersion: '2.0.0',
      lastSeenAt: new Date().toISOString(),
    })}\n`,
  )
  const sessionId = 'future-session'
  const dir = path.join(shared, 'out', peerId, safeSegment(sessionId))
  await fsp.mkdir(dir, { recursive: true })
  await writeFileAtomic(
    path.join(dir, batchName(0, 1)),
    packBatch({
      kind: 'batch', v: 1, pluginVersion: '2.1.0', device: peerId, sessionId,
      fromSeq: 0, toSeq: 1, workspaceKey: 'ws_future', originCwd: '/tmp/future',
      localEndSeq: 1,
      header: { version: 4, id: sessionId, createdAt: Date.now(), cwd: '/tmp/future', isSeeded: false },
      inheritedEventCount: 0,
    }, [{ seq: 0, type: 'user/message', text: 'future' }]),
  )
  const result = await engine.sync('blocked-by-batch')
  assert.equal(result.skipped, 'newer-plugin-data')
  assert.match(result.error, /更新版本插件/u)
  assert.match(engine.lastError, /更新版本插件/u)
  assert.equal(engine.updater.calls.at(-1).reason, 'peer')
  // The future batch was not acknowledged or removed.
  assert.deepEqual(await listDir(dir), [batchName(0, 1)])
  const acks = path.join(shared, 'meta', 'acks', `${safeSegment(engine.state.deviceId)}.json`)
  await assert.rejects(fsp.access(acks))
}

/* ------------------------------------------------------------------ */
/* older / missing / invalid document markers                          */
/* ------------------------------------------------------------------ */
{
  const engine = makeEngine('doc-versions', '2.0.0', path.join(root, 'shared-doc-version'))
  assert.equal(engine.documentVersionIssue({ pluginVersion: undefined }), undefined)
  assert.equal(engine.documentVersionIssue({ pluginVersion: '1.9.0' }), undefined)
  assert.equal(engine.documentVersionIssue({ pluginVersion: '2.0.0' }), undefined)
  assert.equal(engine.documentVersionIssue({ pluginVersion: '2.0.1' }).pluginVersion, '2.0.1')
  assert.equal(engine.documentVersionIssue({ pluginVersion: 'not-a-version' }).invalid, true)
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
