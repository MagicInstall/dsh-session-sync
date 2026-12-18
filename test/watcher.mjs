/**
 * Watcher tests: which events are ours, recursive filesystem delivery,
 * debouncing and a trailing pass, the queued-sync guarantee, and resume
 * detection. All filesystem activity is confined to a temp directory.
 */
import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { SyncEngine } from '../lib/engine.js'
import { writeJsonAtomic } from '../lib/store.js'
import {
  createResumeDetector,
  createSyncWatcher,
  isOwnSharedPath,
  watchRoots,
} from '../lib/watcher.js'

const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'session-sync-watcher-'))
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function waitFor(predicate, label, timeoutMs = 5000) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await sleep(20)
  }
}

/* self-write classification: only remote/peer paths should wake a sync   */
const shared = path.join(root, 'filter-shared')
const externalIncrements = path.join(root, 'filter-increments')
const own = { syncDir: shared, incrementsDir: externalIncrements, deviceId: 'dev-a' }
assert.equal(isOwnSharedPath(path.join(shared, 'out', 'dev-a', 's', 'a.zst'), own), true)
assert.equal(isOwnSharedPath(path.join(shared, 'out', 'dev-b', 's', 'a.zst'), own), false)
assert.equal(isOwnSharedPath(path.join(shared, 'meta', 'acks', 'dev-a.json'), own), true)
assert.equal(isOwnSharedPath(path.join(shared, 'meta', 'acks', 'dev-a.json.tmp-123-456-1'), own), true)
assert.equal(isOwnSharedPath(path.join(shared, 'meta', 'acks', 'dev-b.json'), own), false)
assert.equal(isOwnSharedPath(path.join(shared, 'meta', 'catalog', 'dev-a.json'), own), true)
assert.equal(isOwnSharedPath(path.join(shared, 'meta', 'workspaces', 'dev-a.json'), own), true)
assert.equal(isOwnSharedPath(path.join(shared, 'meta', 'devices', 'dev-a.json'), own), true)
assert.equal(isOwnSharedPath(path.join(shared, 'meta', 'lifecycle-seals', 'ws%201', 'dev-a.json'), own), true)
assert.equal(isOwnSharedPath(path.join(shared, 'meta', 'lifecycle-seals', 'ws%201', 'dev-b.json'), own), false)
assert.equal(isOwnSharedPath(path.join(shared, 'meta', 'lifecycle-acks', 'ws%201', 'dev-a.json'), own), true)
assert.equal(isOwnSharedPath(path.join(shared, 'meta', 'lifecycle-late', 'ws%201', 'dev-b.json'), own), false)
assert.equal(isOwnSharedPath(path.join(shared, 'meta', 'lifecycle', 'ws%201.json'), own), false)
assert.equal(isOwnSharedPath(path.join(shared, 'meta', 'conflicts', 'dev-b-s-1.json'), own), true)
assert.equal(isOwnSharedPath(path.join(externalIncrements, 'dev-a', 's', 'a.zst'), own), true)
assert.equal(isOwnSharedPath(path.join(externalIncrements, 'dev-b', 's', 'a.zst'), own), false)
assert.equal(isOwnSharedPath(path.join(shared, 'out', 'dev-a', 's', 'a.zst'), { ...own, deviceId: 'unknown' }), false)
assert.deepEqual(watchRoots(shared, path.join(shared, 'out')), [shared])
assert.deepEqual(watchRoots(shared, externalIncrements), [shared, externalIncrements])
console.log('watcher self-write classification ok')

/* real recursive watch: peer writes trigger, own writes do not             */
const sharedFs = path.join(root, 'fs-shared')
await fsp.mkdir(path.join(sharedFs, 'out', 'dev-a'), { recursive: true })
await fsp.mkdir(path.join(sharedFs, 'out', 'dev-b'), { recursive: true })
await fsp.mkdir(path.join(sharedFs, 'meta', 'devices'), { recursive: true })
let fsRuns = 0
const fsWatcher = createSyncWatcher({
  syncDir: sharedFs,
  incrementsDir: path.join(sharedFs, 'out'),
  getDeviceId: () => 'dev-a',
  run: async () => { fsRuns += 1 },
  debounceMs: 50,
  log: () => {},
})
assert.equal(fsWatcher.start(), 1)
// FSEvents delivers a few synthetic events for the existing directory tree
// right after a new stream starts. They are allowed to trigger one startup
// reconciliation; clear the counter before testing classification.
await sleep(400)
fsRuns = 0
await fsp.writeFile(path.join(sharedFs, 'out', 'dev-a', 'own.txt'), 'x')
await writeJsonAtomic(path.join(sharedFs, 'meta', 'devices', 'dev-a.json'), { id: 'dev-a' })
await sleep(300)
assert.equal(fsRuns, 0, 'own-device writes must not trigger a sync')
await fsp.writeFile(path.join(sharedFs, 'out', 'dev-b', 'remote.txt'), 'x')
await waitFor(() => fsRuns > 0, 'a peer write to trigger the watcher')
fsWatcher.dispose()
const runsAtDispose = fsRuns
await fsp.writeFile(path.join(sharedFs, 'out', 'dev-b', 'after-dispose.txt'), 'x')
await sleep(250)
assert.equal(fsRuns, runsAtDispose, 'dispose must stop watching')
console.log('recursive watcher + self-write filter ok')

/* debounce and one trailing pass when triggered while a run is active     */
let releaseFirst
const firstGate = new Promise(resolve => { releaseFirst = resolve })
let scheduledRuns = 0
const scheduler = createSyncWatcher({
  syncDir: path.join(root, 'scheduler'),
  incrementsDir: path.join(root, 'scheduler', 'out'),
  getDeviceId: () => 'dev-a',
  run: async () => {
    scheduledRuns += 1
    if (scheduledRuns === 1) await firstGate
  },
  debounceMs: 20,
  log: () => {},
})
scheduler.trigger()
scheduler.trigger()
scheduler.trigger()
await waitFor(() => scheduledRuns === 1, 'the first scheduled run')
scheduler.trigger()
scheduler.trigger()
await sleep(80)
assert.equal(scheduledRuns, 1, 'triggers during a run must not start a concurrent pass')
releaseFirst()
await waitFor(() => scheduledRuns === 2, 'the coalesced trailing pass')
await sleep(80)
assert.equal(scheduledRuns, 2, 'several triggers during a run collapse into one trailing pass')
scheduler.dispose()
console.log('debounce and trailing trigger ok')

/* sync() called while a pass is running queues exactly one fresh pass     */
const queueEngine = new SyncEngine({
  ctx: { get: () => undefined },
  config: { defaultWorkspaceClosed: false,
    enabled: true,
    stateDir: path.join(root, 'queue-state'),
    syncDir: path.join(root, 'queue-shared'),
  },
  log: () => {},
})
let releaseQueue
const queueGate = new Promise(resolve => { releaseQueue = resolve })
const reasons = []
let queueRuns = 0
queueEngine.runSync = async (reason) => {
  reasons.push(reason)
  queueRuns += 1
  if (queueRuns === 1) await queueGate
  return { reason }
}
const firstSync = queueEngine.sync('first')
await waitFor(() => reasons.length === 1, 'the first engine pass')
const queuedOne = queueEngine.sync('second')
const queuedTwo = queueEngine.sync('third')
releaseQueue()
const [firstReport, oneReport, twoReport] = await Promise.all([firstSync, queuedOne, queuedTwo])
assert.deepEqual(reasons, ['first', 'third'], 'the last queued reason should win one trailing pass')
assert.equal(firstReport.reason, 'third', 'callers waiting on a running pass see the trailing result')
assert.equal(oneReport.reason, 'third')
assert.equal(twoReport.reason, 'third')
queueEngine.dispose()
console.log('queued sync after an in-flight pass ok')

/* resume detector: only a wall-clock jump larger than two intervals fires  */
let tick = null
let cleared = false
let now = 1_000_000
let resumes = 0
const stopResume = createResumeDetector({
  onResume: () => { resumes += 1 },
  intervalMs: 1000,
  now: () => now,
  setInterval: (callback, ms) => {
    tick = callback
    assert.equal(ms, 1000)
    return { unref() {} }
  },
  clearInterval: () => { cleared = true },
})
now += 1000
tick()
assert.equal(resumes, 0)
now += 3000
tick()
assert.equal(resumes, 1)
now += 1000
tick()
assert.equal(resumes, 1)
stopResume()
assert.equal(cleared, true)
console.log('resume detector ok')

await fsp.rm(root, { recursive: true, force: true })
console.log('OK')
