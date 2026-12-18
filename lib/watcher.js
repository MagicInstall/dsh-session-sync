/**
 * Event-driven sync triggers.
 *
 * iCloud Drive is just a local folder as far as Node is concerned. When the
 * local File Provider materializes a change made on another Mac, macOS
 * delivers a filesystem event to a recursive watcher. The watcher is only a
 * hint: every trigger still runs the normal, idempotent sync so missed or
 * coalesced events cannot corrupt state. A low-frequency fallback timer and a
 * resume detector remain as the correctness nets.
 */
import fs from 'node:fs'
import path from 'node:path'
import { safeSegment } from './store.js'

const DEVICE_FILE_AREAS = new Set(['devices', 'workspaces', 'exclusions', 'archive', 'catalog', 'acks'])
const LIFECYCLE_DEVICE_AREAS = new Set(['lifecycle-seals', 'lifecycle-acks', 'lifecycle-late'])

/**
 * Return the file path relative to `root`, or undefined when it escapes it.
 * The empty string covers `candidate === root`.
 */
function relativeInside(root, candidate) {
  const relative = path.relative(path.resolve(root), path.resolve(candidate))
  if (relative === '') return ''
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return undefined
  return relative
}

/**
 * Watch the shared metadata directory and the increments directory. When the
 * increments live inside syncDir (the default), one recursive watch covers
 * both; a separately configured incrementsDir gets its own watcher.
 */
export function watchRoots(syncDir, incrementsDir) {
  const roots = [path.resolve(syncDir)]
  if (relativeInside(syncDir, incrementsDir) === undefined) roots.push(path.resolve(incrementsDir))
  return [...new Set(roots)]
}

function partsOf(relative) {
  return relative.split(path.sep).filter(Boolean)
}

/**
 * Whether a filesystem event was caused by this device's own writes. Those
 * writes are the sync engine's normal output; feeding them back into the
 * trigger would make every pass schedule another one forever.
 *
 * Device-scoped files are easy to recognise (out/<me>, meta/<area>/<me>.json).
 * Conflicts are written only by the local importer, and the shared lifecycle
 * document is deliberately not filtered: a rare local state transition may
 * cause one extra pass, but it is not rewritten on every pass and therefore
 * cannot form a loop.
 */
export function isOwnSharedPath(candidate, { syncDir, incrementsDir, deviceId }) {
  if (typeof deviceId !== 'string' || deviceId === '' || deviceId === 'unknown') return false
  const device = safeSegment(deviceId)
  const ownFile = `${device}.json`
  // Atomic JSON writes first create `<name>.tmp-<pid>-<time>-<counter>` in
  // the same directory and then rename it. Those temp names are part of the
  // same local write and must not be mistaken for a remote change.
  const isOwnFile = name => typeof name === 'string' && (name === ownFile || name.startsWith(`${ownFile}.tmp-`))

  const incrementsRelative = relativeInside(incrementsDir, candidate)
  if (incrementsRelative !== undefined) {
    if (partsOf(incrementsRelative)[0] === device) return true
  }

  const syncRelative = relativeInside(syncDir, candidate)
  if (syncRelative !== undefined) {
    const parts = partsOf(syncRelative)
    if (parts[0] === 'out') return parts[1] === device
    if (parts[0] === 'meta') {
      const area = parts[1]
      // Conflict records are informational and written only by the local
      // importer. Watching them would turn an unresolved conflict into a
      // self-sustaining loop (the record is rewritten on every import retry).
      if (area === 'conflicts') return true
      if (DEVICE_FILE_AREAS.has(area)) return isOwnFile(parts[2])
      if (LIFECYCLE_DEVICE_AREAS.has(area)) return isOwnFile(parts[3])
    }
  }
  return false
}

/**
 * Coalescing trigger shared by the filesystem watcher and the optional test
 * hook. `run` is expected to call engine.sync(), whose own queue guarantees a
 * follow-up pass for calls made while a pass is already in flight.
 */
export function createSyncWatcher({
  syncDir,
  incrementsDir = path.join(syncDir, 'out'),
  getDeviceId,
  run,
  debounceMs = 1000,
  log = () => {},
  onError = () => {},
  onWatchError = () => {},
  watch = fs.watch,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}) {
  const roots = watchRoots(syncDir, incrementsDir)
  const watchers = []
  let started = false
  let disposed = false
  let timer = null
  let pending = false
  let running = null

  function arm() {
    if (disposed || timer !== null || running !== null) return
    timer = setTimer(() => {
      timer = null
      void pump()
    }, debounceMs)
    if (timer !== null && typeof timer.unref === 'function') timer.unref()
  }

  function trigger() {
    if (disposed) return
    pending = true
    arm()
  }

  async function pump() {
    if (disposed || running !== null || !pending) return
    pending = false
    let promise
    try {
      promise = Promise.resolve(run())
    } catch (error) {
      onError(error)
      if (pending) arm()
      return
    }
    running = promise
    try {
      await promise
    } catch (error) {
      onError(error)
    } finally {
      running = null
      if (pending && !disposed) arm()
    }
  }

  function listen(root) {
    return (eventType, filename) => {
      if (disposed) return
      const name = Buffer.isBuffer(filename) ? filename.toString('utf8') : filename
      if (typeof name === 'string' && name !== '') {
        const candidate = path.resolve(root, name)
        if (isOwnSharedPath(candidate, { syncDir, incrementsDir, deviceId: getDeviceId() })) return
      }
      trigger()
    }
  }

  function start() {
    if (started || disposed) return watchers.length
    started = true
    for (const root of roots) {
      try {
        const watcher = watch(root, { recursive: true }, listen(root))
        watcher.on('error', (error) => {
          if (disposed) return
          log('warn', `watcher error on ${root}: ${error?.message ?? String(error)}`)
          onWatchError(error)
        })
        watchers.push(watcher)
      } catch (error) {
        log('warn', `could not watch ${root}: ${error?.message ?? String(error)}`)
        onWatchError(error)
      }
    }
    return watchers.length
  }

  function dispose() {
    if (disposed) return
    disposed = true
    if (timer !== null) clearTimer(timer)
    timer = null
    pending = false
    for (const watcher of watchers) {
      try {
        watcher.close()
      } catch {
        // ignore close errors during plugin unload
      }
    }
    watchers.length = 0
    running = null
  }

  return { start, dispose, trigger, roots }
}

/**
 * A sleeping Mac pauses timers too. An FSEvents watcher can miss changes made
 * while the system was suspended, so on the first tick after a wall-clock gap
 * larger than two intervals, run one ordinary sync. The check itself does no
 * I/O and never touches iCloud.
 */
export function createResumeDetector({
  onResume,
  intervalMs = 30_000,
  now = Date.now,
  setInterval: setIntervalFn = setInterval,
  clearInterval: clearIntervalFn = clearInterval,
}) {
  let previous = now()
  const timer = setIntervalFn(() => {
    const current = now()
    const gap = current - previous
    previous = current
    if (gap > intervalMs * 2) onResume()
  }, intervalMs)
  if (timer !== null && typeof timer.unref === 'function') timer.unref()
  return () => clearIntervalFn(timer)
}
