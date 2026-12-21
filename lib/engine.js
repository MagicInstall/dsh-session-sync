/**
 * Sync engine: exports local session increments to a shared folder, imports
 * other devices' increments, keeps per-device workspace path mappings, and
 * reclaims acknowledged increments.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  batchName,
  canonicalJson,
  ensureDir,
  fingerprint,
  formatBytes,
  isDirectory,
  isInside,
  listDirents,
  packBatch,
  parseBatchName,
  pathExists,
  randomId,
  readJson,
  realpathOrNull,
  safeSegment,
  unpackBatch,
  writeFileAtomic,
  writeJsonAtomic,
} from './store.js'
import { compareVersions, isNewerVersion, parseVersion } from './version.js'

const FORMAT_VERSION = 1
const LIFECYCLE_VERSION = 1
const STATE_VERSION = 2
// Bump this only when the shared data format or sync semantics become
// incompatible. Plugin patch/minor releases with the same protocol never
// pause syncing with each other.
export const PROTOCOL_VERSION = 1
const CHUNK_EVENTS = 800
const CHUNK_BYTES = 6 * 1024 * 1024
const PEER_UPDATE_HINT_COOLDOWN_MS = 30 * 60 * 1000

/** A shared document uses a sync protocol newer than this plugin knows. */
class NewerPluginDataError extends Error {
  constructor(label, protocolVersion, pluginVersion) {
    super(`共享目录里有更新协议（v${String(protocolVersion)}）写入的数据（${label}），已暂停同步；请先更新本插件`)
    this.name = 'NewerPluginDataError'
    this.code = 'NEWER_PLUGIN_DATA'
    this.dataVersion = protocolVersion
    this.pluginVersion = typeof pluginVersion === 'string' ? pluginVersion : null
    this.label = label
  }
}

function defaultSyncDir() {
  const icloud = path.join(
    os.homedir(),
    'Library',
    'Mobile Documents',
    'com~apple~CloudDocs',
    'Harness',
    'DshSync',
  )
  const icloudRoot = path.dirname(path.dirname(icloud))
  return pathExistsSync(icloudRoot) ? icloud : path.join(os.homedir(), 'DSH-Sync')
}

function defaultWorkspaceRoot() {
  return path.join(os.homedir(), 'Documents', 'deepseek-harness')
}

/**
 * Turn a workspace title into one safe directory name. Titles are arbitrary
 * user text (and may contain slashes from project names), so everything that
 * could escape the workspace root or be invalid on macOS is folded to spaces.
 */
function sanitizeFolderName(value, fallback) {
  let name = typeof value === 'string' ? value : ''
  name = name.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/gu, ' ')
  name = name.replace(/\s+/gu, ' ').trim()
  name = name.replace(/^[.\s]+|[.\s]+$/gu, '')
  if (name.length > 64) name = name.slice(0, 64).trim()
  // APFS caps a name at 255 UTF-8 bytes; astral characters can exceed that at
  // 64 code points, so trim by bytes as well (leaving room for the suffix).
  if (Buffer.byteLength(name, 'utf8') > 180) {
    let clipped = ''
    for (const character of name) {
      if (Buffer.byteLength(clipped + character, 'utf8') > 180) break
      clipped += character
    }
    name = clipped.trim()
  }
  if (name === '' || name === '.' || name === '..') return fallback
  return name
}

function pathExistsSync(target) {
  try {
    return existsSync(target)
  } catch {
    return false
  }
}

function legacyDeviceName() {
  try {
    return `${os.userInfo().username}@${os.hostname()}`
  } catch {
    return os.hostname()
  }
}

/**
 * macOS's "About This Mac" name (`ComputerName`). The hostname is often just
 * "mac" and is shared by restored devices; the ComputerName is what users set
 * per machine in System Settings.
 */
function macComputerName() {
  if (process.platform !== 'darwin') return undefined
  for (const command of ['/usr/sbin/scutil', 'scutil']) {
    try {
      const value = execFileSync(command, ['--get', 'ComputerName'], {
        encoding: 'utf8',
        timeout: 2000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim()
      if (value !== '') return value
    } catch {
      // try the next command / the fallback
    }
  }
  return undefined
}

function defaultDeviceName() {
  const computerName = macComputerName()
  if (computerName !== undefined) return computerName
  return legacyDeviceName()
}

function formatRelativeTimeText(value) {
  const time = Date.parse(value)
  if (!Number.isFinite(time)) return '未知'
  const elapsed = Math.max(0, Date.now() - time)
  const minutes = Math.floor(elapsed / 60_000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时前`
  const days = Math.floor(hours / 24)
  if (days < 30) return `${days} 天前`
  const months = Math.floor(days / 30)
  if (months < 12) return `${months} 个月前`
  return `${Math.max(1, Math.floor(days / 365))} 年前`
}

/**
 * Stable identity of the *machine*, not of one plugin state directory. A
 * device entry is keyed by a random id generated in `state.json`; resetting or
 * losing that file used to register the same computer again and again, and the
 * ghost entries then held back increment reclamation. Hardware UUID (or the
 * OS machine id) stays put across reinstallations and profiles.
 */
let cachedMachineIdentity
function detectMachineIdentity() {
  if (cachedMachineIdentity !== undefined) return cachedMachineIdentity
  let raw
  if (process.platform === 'darwin') {
    for (const command of ['/usr/sbin/ioreg', 'ioreg']) {
      try {
        const output = execFileSync(command, ['-rd1', '-c', 'IOPlatformExpertDevice'], {
          encoding: 'utf8',
          timeout: 2000,
          stdio: ['ignore', 'pipe', 'ignore'],
        })
        const match = /"IOPlatformUUID"\s*=\s*"([^"]+)"/u.exec(output)
        if (match !== null) {
          raw = match[1]
          break
        }
      } catch {
        // try the next command / the fallback
      }
    }
  } else if (process.platform === 'linux') {
    for (const file of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
      try {
        const value = readFileSync(file, 'utf8').trim()
        if (value !== '') {
          raw = value
          break
        }
      } catch {
        // try the next file / the fallback
      }
    }
  }
  if (raw === undefined || raw === '') raw = os.hostname()
  cachedMachineIdentity = `mach_${createHash('sha256')
    .update(`${process.platform}\0${raw}`)
    .digest('hex')
    .slice(0, 24)}`
  return cachedMachineIdentity
}

function expandHome(value) {
  if (value === '~') return os.homedir()
  if (value.startsWith('~/')) return path.join(os.homedir(), value.slice(2))
  return value
}

function logicalHeader(raw, cwd) {
  const header = {
    version: raw?.version ?? 4,
    id: raw?.id,
    createdAt: raw?.createdAt,
    isSeeded: raw?.isSeeded === true,
  }
  if (cwd !== undefined) header.cwd = cwd
  if (raw?.parentSession !== undefined) header.parentSession = raw.parentSession
  if (raw?.origin !== undefined) header.origin = raw.origin
  if (raw?.delegationDepth !== undefined) header.delegationDepth = raw.delegationDepth
  if (raw?.agentPreset !== undefined) header.agentPreset = raw.agentPreset
  return header
}

/**
 * A divergent-history fingerprint must be equal on every machine. The only
 * event the sync layer rewrites per machine is the working directory it
 * records in `working-directory/change`; hide that path from the hash and keep
 * the rest of the event exactly as stored.
 */
function conflictFingerprintInput(events) {
  return events.map(event => {
    if (event?.type === 'working-directory/change'
      && event.data !== null && typeof event.data === 'object'
      && typeof event.data.cwd === 'string') {
      return { ...event, data: { ...event.data, cwd: '<workspace>' } }
    }
    return event
  })
}

/**
 * The identity of one branch at the first event where it diverges from
 * another. It hashes the shared prefix through that event, so later appends
 * to either branch never change the identity.
 */
function conflictBranchKey(events, divergence) {
  return fingerprint(conflictFingerprintInput(events.slice(0, divergence + 1)))
}

/** Deterministic new-session id for one side of a divergent session log. */
function conflictForkId(sessionId, branchKey) {
  const digest = fingerprint({ kind: 'session-sync/conflict-fork/v1', sessionId, branchKey })
  return `session-${digest.slice(0, 8)}-${digest.slice(8, 12)}-${digest.slice(12, 16)}-${digest.slice(16, 20)}-${digest.slice(20, 32)}`
}

function chunksOf(events) {
  const chunks = []
  let current = []
  let bytes = 0
  for (const event of events) {
    const size = JSON.stringify(event).length + 1
    if (current.length >= CHUNK_EVENTS || (current.length > 0 && bytes + size > CHUNK_BYTES)) {
      chunks.push(current)
      current = []
      bytes = 0
    }
    current.push(event)
    bytes += size
  }
  if (current.length > 0) chunks.push(current)
  return chunks
}

function isInsideOrEqual(child, parent) {
  return child === parent || isInside(child, parent)
}

export class SyncEngine {
  constructor({ ctx, config, log, pluginVersion, protocolVersion }) {
    this.ctx = ctx
    this.config = {
      enabled: true,
      // The recursive filesystem watcher is the main trigger. This timer is
      // only the last-resort reconciliation pass; startup, resume, and local
      // flush syncs cover the cases a wake can miss.
      autoSyncMs: 86_400_000,
      flushDebounceMs: 15_000,
      watch: true,
      watchDebounceMs: 1_000,
      // A workspace that appears for the first time starts with its shared
      // sync set closed. The creator can reopen it explicitly (which uploads
      // the full history before publishing the open state).
      defaultWorkspaceClosed: true,
      gc: true,
      deviceLeaseMs: 7 * 24 * 60 * 60 * 1000,
      ...(config ?? {}),
    }
    this.pluginVersion = typeof pluginVersion === 'string' && pluginVersion !== ''
      ? pluginVersion
      : typeof this.config.pluginVersion === 'string' && this.config.pluginVersion !== ''
        ? this.config.pluginVersion
        : '0.0.0'
    this.protocolVersion = Number.isInteger(protocolVersion) && protocolVersion >= 0
      ? protocolVersion
      : Number.isInteger(this.config.protocolVersion) && this.config.protocolVersion >= 0
        ? this.config.protocolVersion
        : PROTOCOL_VERSION
    this.machineId = typeof this.config.machineId === 'string' && this.config.machineId !== ''
      ? this.config.machineId
      : detectMachineIdentity()
    this.syncDir = path.resolve(expandHome(this.config.syncDir ?? defaultSyncDir()))
    this.incrementsDir = path.resolve(expandHome(
      this.config.incrementsDir ?? path.join(this.syncDir, 'out'),
    ))
    this.stateDir = path.resolve(expandHome(
      this.config.stateDir ?? path.join(os.homedir(), '.dsh', 'session-sync'),
    ))
    this.stateFile = path.join(this.stateDir, 'state.json')
    this.workspaceRoot = path.resolve(expandHome(
      this.config.workspaceRoot ?? defaultWorkspaceRoot(),
    ))
    this.createMissingWorkspaces = this.config.createMissingWorkspaces !== false
    this.remoteWorkspaceIndex = new Map()
    this.lifecycleIndex = new Map()
    this.logSink = log
    this.state = undefined
    this.acks = {}
    this.acksDirty = false
    this.prepared = false
    this.preparing = null
    this.running = null
    this.queuedSyncReason = undefined
    this.lastSyncAt = 0
    this.lastError = null
    this.lastReport = { inbound: null, outbound: null, gc: null, archive: null }
    this.lastArchiveError = null
    this.archiveChangeAt = null
    this.pendingKeys = new Set()
    this.partialSessions = new Map()
    this.partialCache = new Set()
    this.conflictSessions = new Set()
    this.localSeqById = new Map()
    // Sessions a peer has taken out of the shared set (for example by moving
    // them into a workspace without sync). Refreshed from peer catalogs by
    // every import pass; export must stop while a copy is still live.
    this.remoteRemovalIndex = new Map()
    // Cold sessions whose projection title was already checked in this
    // process. Keeps the startup repair from opening every log on each pass.
    this.projectionTitleChecked = new Set()
    this.timer = null
    this.flushTimer = null
    this.peerUpdateHint = null
  }

  get me() {
    return this.state?.deviceId ?? 'unknown'
  }

  get deviceName() {
    return this.state?.deviceName ?? os.hostname()
  }

  /** The thread a session belongs to. A plain session is its own thread. */
  threadOf(sessionId) {
    const threadId = this.state?.threads?.[sessionId]
    return typeof threadId === 'string' && threadId !== '' ? threadId : sessionId
  }

  rememberThread(sessionId, threadId) {
    if (typeof sessionId !== 'string' || sessionId === '') return
    if (typeof threadId !== 'string' || threadId === '' || threadId === sessionId) {
      if (this.state.threads?.[sessionId] !== undefined) delete this.state.threads[sessionId]
      return
    }
    if (this.state.threads?.[sessionId] !== threadId) this.state.threads[sessionId] = threadId
  }

  service(name) {
    const ctx = this.ctx
    try {
      if (typeof ctx.get === 'function') return ctx.get(name)
      return ctx[name]
    } catch {
      return undefined
    }
  }

  /**
   * The projection cache is what a cold sidebar row reads for its title. A
   * session imported through persistence has no cache record yet; opening it
   * once makes DSH fold and cache the title, but until then the row is
   * "untitled". Seed only the title row so the list is right without making
   * the session live.
   */
  titleProjectionTable() {
    const service = this.service('sessionProjectionCache')
    const table = service?.table
    if (table === undefined || table === null) return undefined
    if (typeof table.get !== 'function' || typeof table.put !== 'function') return undefined
    return table
  }

  latestTitleFromEvents(events) {
    if (!Array.isArray(events)) return undefined
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]
      if (event?.type !== 'session/title') continue
      const title = event.data?.title
      if (typeof title === 'string' && title !== '') return title
    }
    return undefined
  }

  projectionIdentity(header, inheritedEventCount) {
    return {
      formatVersion: Number.isInteger(header?.version) ? header.version : 4,
      createdAt: header?.createdAt,
      ...(typeof header?.cwd === 'string' ? { cwd: header.cwd } : {}),
      isSeeded: header?.isSeeded === true,
      inheritedEventCount: Number.isFinite(inheritedEventCount) ? inheritedEventCount : 0,
    }
  }

  projectionLifecycleMatches(identity, expected) {
    return identity !== null
      && identity !== undefined
      && identity.formatVersion === expected.formatVersion
      && identity.createdAt === expected.createdAt
      && (identity.cwd ?? undefined) === expected.cwd
      && (identity.isSeeded ?? false) === expected.isSeeded
  }

  projectionIdentityMatches(identity, expected) {
    return this.projectionLifecycleMatches(identity, expected)
      && (identity.inheritedEventCount ?? 0) === expected.inheritedEventCount
  }

  async seedProjectionTitle(sessionId, { header, inheritedEventCount, events, eventCount }) {
    if (typeof sessionId !== 'string' || sessionId === '') return false
    const table = this.titleProjectionTable()
    if (table === undefined) return false
    const title = this.latestTitleFromEvents(events)
    if (title === undefined) return false
    const expected = this.projectionIdentity(header, inheritedEventCount)
    if (!Number.isFinite(expected.createdAt)) return false
    let existing
    try {
      existing = table.get(sessionId)
    } catch (error) {
      this.log('warn', `could not read the projection cache for ${sessionId}: ${error?.message ?? String(error)}`)
      return false
    }
    const seq = Number.isFinite(eventCount) ? eventCount : (Array.isArray(events) ? events.length : 0)
    let next
    if (this.projectionIdentityMatches(existing?.identity, expected)) {
      const row = existing.rows?.title
      if (row?.val === title && row?.seq === seq) return false
      next = structuredClone(existing)
      next.rows = next.rows ?? {}
      next.rows.title = {
        ver: Number.isInteger(row?.ver) ? row.ver : 1,
        seq,
        val: title,
      }
    } else {
      next = {
        identity: expected,
        rows: { title: { ver: 1, seq, val: title } },
      }
    }
    try {
      await table.put(sessionId, next)
      return true
    } catch (error) {
      this.log('warn', `could not seed the projection title for ${sessionId}: ${error?.message ?? String(error)}`)
      return false
    }
  }

  /** Repair titles imported before the cache was seeded, one check per session per process. */
  async repairProjectionTitles() {
    const table = this.titleProjectionTable()
    if (table === undefined) return new Set()
    const persistence = this.service('sessionPersistence')
    if (!persistence || typeof persistence.list !== 'function') return new Set()
    let snapshots
    try {
      snapshots = await persistence.list()
    } catch {
      return new Set()
    }
    const repaired = new Set()
    for (const snapshot of snapshots) {
      const sessionId = snapshot?.header?.id
      if (typeof sessionId !== 'string' || sessionId === '') continue
      if (this.projectionTitleChecked.has(sessionId)) continue
      if (this.isLive(sessionId)) {
        this.projectionTitleChecked.add(sessionId)
        continue
      }
      let record
      try {
        record = table.get(sessionId)
      } catch {
        record = undefined
      }
      const expected = this.projectionIdentity(snapshot.header, 0)
      const cachedTitle = this.projectionLifecycleMatches(record?.identity, expected)
        ? record?.rows?.title?.val
        : undefined
      if (typeof cachedTitle === 'string' && cachedTitle !== '') {
        this.projectionTitleChecked.add(sessionId)
        continue
      }
      let handle
      try {
        handle = await persistence.open(sessionId, 'read')
        const read = await handle.read(0)
        const events = read?.events ?? []
        if (this.latestTitleFromEvents(events) === undefined) {
          this.projectionTitleChecked.add(sessionId)
          continue
        }
        const changed = await this.seedProjectionTitle(sessionId, {
          header: snapshot.header,
          inheritedEventCount: handle.inheritedEventCount,
          events,
          eventCount: events.length,
        })
        this.projectionTitleChecked.add(sessionId)
        if (changed) repaired.add(sessionId)
      } catch (error) {
        this.log('warn', `could not repair the projection title for ${sessionId}: ${error?.message ?? String(error)}`)
      } finally {
        if (handle !== undefined) {
          try {
            await handle.close()
          } catch {
            // ignore close failures on a read handle
          }
        }
      }
    }
    if (repaired.size > 0) await this.notifySessions(repaired)
    return repaired
  }

  log(level, ...args) {
    const sink = this.logSink
    if (typeof sink === 'function') {
      sink(level, ...args)
      return
    }
    const method = typeof console[level] === 'function' ? console[level] : console.log
    method('[session-sync]', ...args)
  }

  /* ------------------------------------------------------------------ */
  /* setup                                                              */
  /* ------------------------------------------------------------------ */

  async prepare() {
    if (this.prepared) return
    if (this.preparing !== null) return this.preparing
    // Several entry points (startup sync, the status route, a command) can ask
    // for preparation at once; share one pass so they cannot write two states.
    this.preparing = this.doPrepare().finally(() => {
      this.preparing = null
    })
    return this.preparing
  }

  async doPrepare() {
    await ensureDir(this.syncDir)
    await ensureDir(path.join(this.syncDir, 'meta', 'devices'))
    await ensureDir(path.join(this.syncDir, 'meta', 'workspaces'))
    await ensureDir(path.join(this.syncDir, 'meta', 'acks'))
    await ensureDir(path.join(this.syncDir, 'meta', 'conflicts'))
    await ensureDir(path.join(this.syncDir, 'meta', 'catalog'))
    await ensureDir(path.join(this.syncDir, 'meta', 'exclusions'))
    await ensureDir(path.join(this.syncDir, 'meta', 'lifecycle'))
    await ensureDir(path.join(this.syncDir, 'meta', 'archive'))
    await ensureDir(this.incrementsDir)
    await ensureDir(this.stateDir)

    const stored = await readJson(this.stateFile, undefined)
    if (stored !== undefined && stored?.v !== 1 && stored?.v !== STATE_VERSION) {
      throw new Error(`unsupported local state version: ${String(stored?.v)}`)
    }
    this.state = stored ?? {
      v: STATE_VERSION,
      deviceId: randomId('dev'),
      deviceName: this.config.deviceName ?? defaultDeviceName(),
      workspaces: {},
      export: {},
      knownPeers: [],
      gcRemoved: 0,
      syncDir: this.syncDir,
      incrementsDir: this.incrementsDir,
    }
    this.state.workspaces ??= {}
    this.state.export ??= {}
    this.state.knownPeers ??= []
    this.state.joinedAt ??= new Date().toISOString()
    this.state.gcRemoved ??= 0
    this.state.resumed ??= {}
    this.state.resumedSeen ??= {}
    this.state.excludedCatalog ??= {}
    this.state.archiveSeen ??= {}
    this.state.archiveRecords ??= {}
    // sessionId -> { at, workspaceKey } for a session this machine took out of
    // the shared set by moving it into a workspace that is not synced. Peers
    // read this tombstone from the catalog and remove their stale copy.
    this.state.sessionRemovals ??= {}
    // sessionId -> threadId. The original session is the root of its thread;
    // only automatic conflict forks need an entry (and inherited forks inherit
    // the same value through batch metadata).
    this.state.threads ??= {}
    // sessionId -> { deviceId, deviceName, at } for sessions imported from another
    // device. Used only for the lightweight runtime context shown to the agent.
    this.state.sessionOrigins ??= {}
    let resetExport = false
    if (this.state.v === 1) {
      // Old state predates the always-export layout: rebuild the outbox from scratch.
      this.state.v = STATE_VERSION
      resetExport = true
    }
    if (this.config.deviceName) this.state.deviceName = this.config.deviceName
    else {
      // Existing installs used user@hostname. Adopt the macOS ComputerName and
      // keep following System Settings -> About This Mac after renames.
      this.state.deviceName = defaultDeviceName()
    }
    if (this.state.syncDir !== this.syncDir || this.state.incrementsDir !== this.incrementsDir) {
      this.state.syncDir = this.syncDir
      this.state.incrementsDir = this.incrementsDir
      resetExport = true
    }
    if (resetExport) {
      this.state.export = {}
      this.state.knownPeers = []
      this.state.gcRemoved = 0
    }

    const ackFile = this.myAckFile()
    const ackDocument = await readJson(ackFile, undefined)
    if (ackDocument?.v === FORMAT_VERSION && typeof ackDocument.acks === 'object') {
      this.acks = ackDocument.acks
    }
    this.prepared = true
  }

  myAckFile() {
    return path.join(this.syncDir, 'meta', 'acks', `${safeSegment(this.me)}.json`)
  }

  async persistState() {
    await writeJsonAtomic(this.stateFile, this.state)
  }

  async touchDevice() {
    const file = path.join(this.syncDir, 'meta', 'devices', `${safeSegment(this.me)}.json`)
    await writeJsonAtomic(file, {
      v: FORMAT_VERSION,
      id: this.me,
      name: this.deviceName,
      platform: process.platform,
      machineId: this.machineId,
      pluginVersion: this.pluginVersion,
      protocolVersion: this.protocolVersion,
      joinedAt: this.state.joinedAt ?? null,
      lastSeenAt: new Date().toISOString(),
    })
  }

  async remoteDevices() {
    const directory = path.join(this.syncDir, 'meta', 'devices')
    const devices = []
    for (const entry of await listDirents(directory)) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue
      const document = await readJson(path.join(directory, entry.name), undefined)
      if (document?.id === undefined || document.id === this.me) continue
      devices.push({
        id: String(document.id),
        name: typeof document.name === 'string' ? document.name : String(document.id),
        platform: typeof document.platform === 'string' ? document.platform : null,
        machineId: typeof document.machineId === 'string' && document.machineId !== ''
          ? document.machineId
          : null,
        joinedAt: typeof document.joinedAt === 'string' ? document.joinedAt : null,
        lastSeenAt: typeof document.lastSeenAt === 'string' ? document.lastSeenAt : null,
        pluginVersion: typeof document.pluginVersion === 'string' ? document.pluginVersion : null,
        protocolVersion: Number.isInteger(document.protocolVersion) ? document.protocolVersion : null,
      })
    }
    return devices.sort((left, right) => left.id.localeCompare(right.id))
  }

  /**
   * Two device records describe the same computer when they carry the same
   * machine identity. Records from releases before machineId existed can only
   * be matched by platform + display name; that fallback is deliberately
   * limited to those legacy records, never between two known machines that
   * merely happen to share a name.
   */
  isSameMachine(left, right) {
    if (left === undefined || right === undefined) return false
    const leftKnown = typeof left.machineId === 'string' && left.machineId !== ''
    const rightKnown = typeof right.machineId === 'string' && right.machineId !== ''
    if (leftKnown && rightKnown) {
      return left.machineId === right.machineId && left.platform === right.platform
    }
    return typeof left.name === 'string'
      && left.name === right.name
      && left.platform === right.platform
  }

  /**
   * A record is superseded when the same machine registered a newer identity
   * after this one was last seen. That is a previous state/installation of
   * this computer, not a live participant: it will never ACK the batches that
   * are waiting for it. A returning superseded identity is handled exactly
   * like a returning dormant peer (it leaves knownPeers here and triggers a
   * full re-export because gcRemoved is non-zero).
   */
  supersededDeviceIds(devices) {
    const superseded = new Set()
    for (const device of devices) {
      const seen = Date.parse(device.lastSeenAt)
      const joined = Date.parse(device.joinedAt)
      if (!Number.isFinite(seen) || !Number.isFinite(joined)) continue
      for (const other of devices) {
        if (other.id === device.id) continue
        if (!this.isSameMachine(device, other)) continue
        const otherJoined = Date.parse(other.joinedAt)
        if (!Number.isFinite(otherJoined) || otherJoined <= joined) continue
        if (seen > otherJoined) continue
        superseded.add(device.id)
        break
      }
    }
    return superseded
  }

  /**
   * All device records plus this computer's current identity. The local
   * record participates so that legacy duplicate entries can be matched
   * against the identity that replaced them.
   */
  async deviceSet() {
    const remote = await this.remoteDevices()
    const local = {
      id: this.me,
      name: this.deviceName,
      platform: process.platform,
      machineId: this.machineId,
      joinedAt: typeof this.state?.joinedAt === 'string' ? this.state.joinedAt : null,
      lastSeenAt: new Date().toISOString(),
    }
    return {
      remote,
      local,
      superseded: this.supersededDeviceIds([...remote, local]),
    }
  }

  /**
   * Compare sync protocol versions, not plugin versions. Only a peer on a
   * *newer protocol* blocks this machine: we might not understand its data.
   * A peer on an older protocol is ignored for shared data work, while
   * same-protocol peers (even on different plugin patch/minor versions)
   * continue to sync normally. pluginVersion is only an update hint.
   *
   * Dormant peers are covered by their lease and return through this check
   * when they wake up.
   */
  async compatibilityReport() {
    const { remote, superseded } = await this.deviceSet()
    const peers = remote.filter(peer => !superseded.has(peer.id))
    const blocking = []
    const ignored = []
    let updateHint = null
    for (const peer of peers) {
      if (this.isDeviceDormant(peer)) continue
      if (typeof peer.pluginVersion === 'string'
        && isNewerVersion(peer.pluginVersion, this.pluginVersion)
        && (updateHint === null || compareVersions(peer.pluginVersion, updateHint) > 0)) {
        updateHint = peer.pluginVersion
      }
      if (peer.protocolVersion === this.protocolVersion) continue
      const entry = {
        id: peer.id,
        name: peer.name,
        pluginVersion: peer.pluginVersion,
        protocolVersion: peer.protocolVersion,
        status: Number.isInteger(peer.protocolVersion) && peer.protocolVersion > this.protocolVersion
          ? 'newer'
          : 'older',
      }
      if (entry.status === 'newer') blocking.push(entry)
      else ignored.push(entry)
    }
    return {
      ok: blocking.length === 0,
      localVersion: this.pluginVersion,
      localProtocolVersion: this.protocolVersion,
      protocolVersion: this.protocolVersion,
      peers: blocking,
      ignored,
      updateHint,
    }
  }

  compatibilityMessage(report) {
    const peers = report.peers
      .map(peer => `${peer.name}（插件 v${peer.pluginVersion ?? '未知'}，协议 v${peer.protocolVersion ?? '未知'}）`)
      .join('、')
    const canAutoUpdate = this.updater !== undefined && this.updater !== null
      && this.updater.autoUpdate === true
    const hint = canAutoUpdate
      ? '本机正在检查更新，也可以运行 /sync update 手动更新后再继续'
      : '请运行 /sync update 手动更新后再继续'
    return `插件协议版本不兼容，已暂停同步：本机协议 v${report.localProtocolVersion ?? this.protocolVersion}（插件 v${report.localVersion ?? this.pluginVersion}），对端 ${peers} 使用更新的协议。${hint}。`
  }

  /**
   * Devices that speak this sync protocol. Older-protocol peers are left out
   * of ACK/GC/closing/partial quorum calculations until they update; they are
   * removed from knownPeers so their return triggers the usual full resend.
   */
  async syncPeers() {
    const { remote, superseded } = await this.deviceSet()
    return remote.filter(peer => (
      !superseded.has(peer.id)
      && peer.protocolVersion === this.protocolVersion
    ))
  }

  /**
   * If any active peer has a newer plugin version, check the official release
   * source now instead of waiting for the periodic GitHub poll. pluginVersion
   * is only a hint; downloads and verification still go through the updater.
   */
  requestUpdateForVersion(version) {
    const updater = this.updater
    if (updater === undefined || updater === null || updater.autoUpdate !== true) return
    if (typeof updater.check !== 'function') return
    if (typeof version !== 'string' || parseVersion(version) === null) return
    const now = Date.now()
    const last = this.peerUpdateHint
    if (last !== null && last.version === version && now - last.at < PEER_UPDATE_HINT_COOLDOWN_MS) return
    this.peerUpdateHint = { version, at: now }
    this.log('info', `peer plugin v${version} is newer; checking for an update now`)
    try {
      void Promise.resolve(updater.check({ install: true, reason: 'peer' })).catch((error) => {
        this.log('warn', `peer-triggered update check failed: ${error?.message ?? String(error)}`)
      })
    } catch (error) {
      this.log('warn', `peer-triggered update check failed: ${error?.message ?? String(error)}`)
    }
  }

  /**
   * Return why a shared document cannot be read by this plugin's protocol, or
   * undefined when there is no newer/unknown protocolVersion marker. Documents
   * from older protocols are intentional: a new version must still read the
   * history that is already in the shared folder. Missing protocolVersion is
   * legacy data and is also allowed; pluginVersion never gates data.
   */
  documentVersionIssue(document) {
    if (document === null || document === undefined || typeof document !== 'object') return undefined
    const protocol = document.protocolVersion
    if (protocol === undefined) return undefined
    if (!Number.isInteger(protocol) || protocol < 0) {
      return { protocolVersion: protocol, invalid: true }
    }
    return protocol > this.protocolVersion
      ? { protocolVersion: protocol, invalid: false }
      : undefined
  }

  /**
   * Preflight before any shared write/import/export: look for metadata written
   * by a newer protocol even when its device record has not arrived yet (iCloud
   * does not promise file ordering). `meta/devices` is handled by the report.
   */
  async findNewerSharedDocuments() {
    const root = path.join(this.syncDir, 'meta')
    const devicesDir = path.join(root, 'devices')
    const hits = []
    const visit = async (directory) => {
      for (const entry of await listDirents(directory)) {
        const file = path.join(directory, entry.name)
        if (entry.isDirectory()) {
          if (file !== devicesDir) await visit(file)
          continue
        }
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue
        let document
        try {
          document = JSON.parse(await fsp.readFile(file, 'utf8'))
        } catch {
          continue
        }
        const issue = this.documentVersionIssue(document)
        if (issue !== undefined) {
          hits.push({
            file: path.relative(this.syncDir, file),
            protocolVersion: typeof issue.protocolVersion === 'number' ? issue.protocolVersion : null,
            pluginVersion: typeof document.pluginVersion === 'string' ? document.pluginVersion : null,
            invalid: issue.invalid === true,
          })
        }
      }
    }
    await visit(root)
    return hits
  }

  /**
   * Gate for every pass that would read/write shared data. Returns
   * `{ blocked: false, ... }` or `{ blocked: true, reason, message, ... }`.
   */
  async versionGate() {
    const compatibility = await this.compatibilityReport()
    if (typeof compatibility.updateHint === 'string') {
      this.requestUpdateForVersion(compatibility.updateHint)
    }
    if (!compatibility.ok) {
      const message = this.compatibilityMessage(compatibility)
      this.lastError = message
      this.log('warn', `sync paused: ${message}`)
      return { blocked: true, reason: 'protocol-version-mismatch', message, compatibility }
    }
    const newer = await this.findNewerSharedDocuments()
    if (newer.length > 0) {
      const protocols = newer
        .map(hit => hit.protocolVersion)
        .filter(version => Number.isInteger(version))
      const newestProtocol = protocols.length > 0 ? Math.max(...protocols) : null
      const pluginVersions = newer
        .map(hit => hit.pluginVersion)
        .filter(version => version !== null && parseVersion(version) !== null)
        .sort(compareVersions)
      const newestPlugin = pluginVersions.length > 0 ? pluginVersions[pluginVersions.length - 1] : null
      const shown = newestProtocol ?? newer[0].protocolVersion ?? '未知'
      const message = `共享目录已有更新协议（v${shown}）写入的数据，已暂停同步；请先更新本插件`
      this.lastError = message
      if (newestPlugin !== null) this.requestUpdateForVersion(newestPlugin)
      this.log('warn', `sync paused: ${message}`)
      return { blocked: true, reason: 'newer-protocol-data', message, newer }
    }
    return { blocked: false, compatibility }
  }

  /** Guard for user-invoked mutations that would write shared metadata. */
  async mutationCompatibilityBlock() {
    await this.prepare()
    const gate = await this.versionGate()
    return gate.blocked
      ? { ok: false, text: gate.message, code: gate.reason }
      : undefined
  }

  /** How long a device may miss syncs before peers stop waiting for it. */
  deviceLeaseMs() {
    const value = this.config.deviceLeaseMs
    if (value === 0 || value === false) return Infinity
    const numeric = Number(value)
    return Number.isFinite(numeric) && numeric > 0 ? numeric : 7 * 24 * 60 * 60 * 1000
  }

  /** An expired lease marks a device dormant (not deleted, not blocked forever). */
  isDeviceDormant(device, now = Date.now()) {
    if (typeof device?.lastSeenAt !== 'string') return false
    const seen = Date.parse(device.lastSeenAt)
    if (!Number.isFinite(seen)) return false
    return now - seen > this.deviceLeaseMs()
  }

  /* ------------------------------------------------------------------ */
  /* workspaces                                                         */
  /* ------------------------------------------------------------------ */

  registry() {
    return this.service('workspaceRegistry')
  }

  async refreshWorkspaces() {
    const registry = this.registry()
    if (!registry) return
    const remote = await this.remoteWorkspaces()
    this.remoteWorkspaceIndex = new Map(remote.map(workspace => [workspace.key, workspace]))
    const list = registry.list()
    for (const workspace of list) {
      const byPathRaw = this.keyForPath(workspace.path)
      // A deferred purge (live sessions or a failed unregister) still owns
      // this registry entry. Keep it bound to the same key so refresh does not
      // start a duplicate key for the workspace the purge is about to remove.
      let pendingDetached
      if (byPathRaw === undefined) {
        for (const [key, record] of Object.entries(this.state.workspaces)) {
          if (record?.detached === true
            && record?.detachPending === true
            && record?.path === workspace.path
            && (record?.workspaceId === undefined || record.workspaceId === workspace.id)) {
            pendingDetached = key
            break
          }
        }
      }
      // A record detached by a creator's close is not a live binding; a
      // workspace recreated at the same path starts under a fresh key.
      const byPath = byPathRaw ?? pendingDetached
      if (byPath !== undefined) {
        // Keep extra local flags (for example `provisional`) across refreshes.
        const previous = this.state.workspaces[byPath] ?? {}
        this.state.workspaces[byPath] = {
          ...previous,
          path: workspace.path,
          workspaceId: workspace.id,
          title: workspace.title,
          createdAt: typeof workspace.createdAt === 'string' ? workspace.createdAt : previous.createdAt,
        }
        continue
      }
      // A default-closed install must not turn a pre-existing local workspace
      // into an open participant just because it has the same title as a
      // remote workspace. Only an identical path is strong enough to identify
      // it; otherwise the user maps/relinks explicitly.
      const titleCandidates = remote.filter(candidate => (
        (this.config.defaultWorkspaceClosed === false || candidate.path === workspace.path)
        && candidate.title === workspace.title
        && candidate.closed !== true
        && this.state.workspaces[candidate.key] === undefined
      ))
      const key = titleCandidates.length === 1 ? titleCandidates[0].key : randomId('ws')
      this.state.workspaces[key] = {
        path: workspace.path,
        workspaceId: workspace.id,
        title: workspace.title,
        createdAt: typeof workspace.createdAt === 'string' ? workspace.createdAt : undefined,
      }
    }
    await this.writeWorkspaceFile()
    await this.adoptRemoteWorkspaces(registry, remote)
  }

  keyForPath(target) {
    for (const [key, record] of Object.entries(this.state.workspaces)) {
      // A detached record is a memory for a later reopen, not a live mapping;
      // a workspace recreated at that path must get its own key.
      if (record?.detached === true) continue
      if (record.path === target) return key
    }
    return undefined
  }

  /** Whether this machine excludes one workspace key from import and export. */
  isWorkspaceExcluded(key) {
    if (typeof key !== 'string' || key === '') return false
    return this.state?.workspaces?.[key]?.excluded === true
  }

  /**
   * A participant excluded this workspace on this machine and its local copy
   * was removed. The tombstone stays in local state (hidden from the sidebar)
   * only to keep publishing the exclusion and to remember how to re-include.
   */
  isLocalExcludedTombstone(record) {
    return record?.detached === true && record?.excluded === true
  }

  /**
   * Whether a workspace is out of the shared sync set here: locally excluded,
   * or removed locally because its creator closed the set.
   */
  isWorkspaceInactive(key) {
    if (typeof key !== 'string' || key === '') return false
    const record = this.state?.workspaces?.[key]
    if (record === undefined) return false
    if (record.excluded === true) return true
    if (record.detached !== true) return false
    // A participant whose live purge was deferred can discover late events.
    // In that late state it must keep exporting/importing until re-drained.
    const document = this.lifecycleIndex?.get(key)
    return !(document !== undefined && record.lateGeneration === document.generation)
  }

  /**
   * The per-workspace sync state consumed by the sidebar decoration. Keys and
   * paths are local-only facts; `excluded` never enters the shared workspace
   * file (it is published separately in `meta/exclusions/<device>.json` so that
   * peers can tell which ACKs they still have to wait for).
   */
  async workspaceSyncStates() {
    await this.prepare()
    const states = []
    for (const [key, record] of Object.entries(this.state.workspaces)) {
      if (typeof record?.path !== 'string' || record?.detached === true) continue
      const isOwner = record.owner === this.me
      // Pre-1.0.2 state files have no notEnabled cache; recover it from the
      // lifecycle document so the first status poll after upgrading is right.
      let notEnabled = record.notEnabled === true
      if (record.closed === true && record.notEnabled === undefined) {
        const document = this.lifecycleIndex.get(key) ?? await this.readLifecycle(key)
        notEnabled = document?.openedAt === null
      }
      // While the creator is closing, participants hide the workspace from
      // their DSH sidebar/session list so nobody keeps working in it during
      // the silent close handshake. No data is deleted yet.
      const waiting = record.closing === true && !isOwner && record.excluded !== true && record.closingWaiting === true
      const hidden = record.closing === true && !isOwner && record.excluded !== true && !waiting
      states.push({
        key,
        workspaceId: typeof record.workspaceId === 'string' ? record.workspaceId : null,
        title: typeof record.title === 'string' ? record.title : key,
        path: record.path,
        excluded: record.excluded === true,
        provisional: record.provisional === true,
        closed: record.closed === true,
        notEnabled,
        closing: record.closing === true,
        owner: typeof record.owner === 'string' ? record.owner : null,
        ownerName: typeof record.ownerName === 'string' ? record.ownerName : null,
        isOwner,
        hidden,
        closingWaiting: waiting,
        hiddenSessionIds: hidden ? await this.sessionIdsForWorkspace(key) : [],
      })
    }
    return states
  }

  /** Session ids that currently belong to a workspace (for the closing hide). */
  async sessionIdsForWorkspace(key) {
    const ids = new Set()
    for (const [sessionId, entry] of Object.entries(this.state.export ?? {})) {
      if (entry?.workspaceKey === key) ids.add(sessionId)
    }
    const persistence = this.service('sessionPersistence')
    if (persistence && typeof persistence.list === 'function') {
      try {
        for (const snapshot of await persistence.list()) {
          const cwd = snapshot?.header?.cwd
          if (typeof cwd === 'string' && await this.keyForCwd(cwd) === key) ids.add(snapshot.header.id)
        }
      } catch {
        // the mapping-based set above is enough to hide the usual case
      }
    }
    return [...ids]
  }

  /** Resolve a workspace by key, local DSH workspace id, path, or unique title. */
  async resolveWorkspaceRef(ref) {
    if (typeof ref !== 'string' || ref.trim() === '') return undefined
    await this.prepare()
    const query = ref.trim()
    if (this.state.workspaces[query] !== undefined) {
      return { key: query, record: this.state.workspaces[query] }
    }
    const entries = Object.entries(this.state.workspaces)
      .filter(([, record]) => record?.detached !== true || this.isLocalExcludedTombstone(record))
    const byId = entries.find(([, record]) => record?.workspaceId === query)
    if (byId !== undefined) return { key: byId[0], record: byId[1] }
    const expanded = path.resolve(expandHome(query))
    const real = (await realpathOrNull(expanded)) ?? expanded
    const byPath = entries.find(([, record]) => record?.path === real || record?.path === expanded)
    if (byPath !== undefined) return { key: byPath[0], record: byPath[1] }
    const lower = query.toLowerCase()
    const byTitle = entries.filter(([, record]) => (
      typeof record?.title === 'string' && record.title.toLowerCase() === lower
    ))
    if (byTitle.length === 1) return { key: byTitle[0][0], record: byTitle[0][1] }
    if (byTitle.length > 1) {
      return {
        ambiguous: byTitle.map(([key, record]) => `${key}  ${record.title}  ${record.path}`),
      }
    }
    return undefined
  }

  /**
   * Stop advertising a workspace: delete this device's queued batches for its
   * sessions and forget their export cursors, so a later re-include starts the
   * whole history again. Already imported copies on peers are left alone.
   *
   * The last exported seq of those sessions is kept in `excludedCatalog` so the
   * shared catalog still tells peers how far this device got before it stopped
   * syncing; peers can then report a truncated copy instead of silently
   * accepting it.
   */
  async purgeWorkspaceExports(key, { keepCatalog = true } = {}) {
    if (keepCatalog) {
      for (const [sessionId, entry] of Object.entries(this.state.export ?? {})) {
        if (entry?.workspaceKey !== key) continue
        const seq = Number.isFinite(entry.seq) ? entry.seq : 0
        this.state.excludedCatalog[sessionId] = { seq, workspaceKey: key }
      }
    }
    const sessionIds = new Set()
    for (const [sessionId, entry] of Object.entries(this.state.export ?? {})) {
      if (entry?.workspaceKey === key) sessionIds.add(sessionId)
    }
    const persistence = this.service('sessionPersistence')
    if (persistence) {
      for (const snapshot of await persistence.list()) {
        const cwd = snapshot?.header?.cwd
        if (typeof cwd !== 'string') continue
        if (await this.keyForCwd(cwd) === key) sessionIds.add(snapshot.header.id)
      }
    }
    for (const sessionId of sessionIds) {
      await this.dropExportedSession(sessionId)
      delete this.state.export[sessionId]
    }
    if (sessionIds.size > 0) await this.persistState()
    return sessionIds.size
  }

  /** Exclude or re-include one workspace. The flag stays in this machine's state. */
  async setWorkspaceExcluded(ref, excluded) {
    await this.prepare()
    await this.settleRunningSync()
    const blocked = await this.mutationCompatibilityBlock()
    if (blocked !== undefined) return blocked
    const registry = this.registry()
    // Give a workspace added since the last sync its stable key before resolving.
    if (registry) await this.refreshWorkspaces()
    const resolved = await this.resolveWorkspaceRef(ref)
    if (resolved?.ambiguous !== undefined) {
      return {
        ok: false,
        text: `工作区名称不唯一：\n  ${resolved.ambiguous.join('\n  ')}\n请改用工作区键或路径。`,
      }
    }
    if (resolved === undefined) {
      return { ok: false, text: `找不到工作区：${ref}。运行 /sync 可查看工作区键。` }
    }
    const record = this.state.workspaces[resolved.key]
    const title = typeof record?.title === 'string' ? record.title : resolved.key
    const wasLocalTombstone = this.isLocalExcludedTombstone(record)
    let lifecycleDocument = await this.readLifecycle(resolved.key)
    if (excluded === false) {
      // A workspace closed by its creator is a shared set that only that
      // creator may reopen; a plain include must not resurrect it quietly.
      const document = await this.ensureLifecycle(resolved.key)
      lifecycleDocument = document ?? lifecycleDocument
      if (document !== undefined) {
        this.applyLifecycle(record, document)
        if (document.state === 'closed' || document.state === 'closing' || document.state === 'committing') {
          if (document.owner === this.me) return await this.reopenWorkspace(resolved.key)
          return {
            ok: false,
            text: document.state === 'closing' || document.state === 'committing'
              ? `创建者 ${document.ownerName} 正在关闭工作区「${title}」的同步：等它把尚未送达的增量收完并确认后才会真正关闭；只有创建者可以重新开启。`
              : `工作区「${title}」的同步已由创建者 ${document.ownerName} 关闭；只有创建者可以重新开启。`,
          }
        }
      }
    }
    const ownerId = typeof lifecycleDocument?.owner === 'string' && lifecycleDocument.owner !== ''
      ? lifecycleDocument.owner
      : typeof record?.owner === 'string' && record.owner !== ''
        ? record.owner
        : undefined
    // A participant opting out locally behaves like a participant removed by
    // the creator's close: its local workspace and sessions go away. The
    // creator keeps its own copy when it excludes locally.
    const removesLocally = excluded === true && ownerId !== undefined && ownerId !== this.me
    if (excluded === true) {
      const closingDocument = lifecycleDocument
      if ((closingDocument?.state === 'closing' || closingDocument?.state === 'committing') && closingDocument.owner === this.me) {
        return {
          ok: false,
          text: `工作区「${title}」正在关闭同步：先把其他设备尚未送达的增量收完再关闭；要停止可等它完成，或 /sync reopen 取消关闭。`,
        }
      }
      record.excluded = true
      if (removesLocally) {
        if (typeof lifecycleDocument?.openedAt === 'string') record.excludedOpenedAt = lifecycleDocument.openedAt
        else delete record.excludedOpenedAt
      }
    } else {
      // A re-included workspace must be re-sent by peers that already reclaimed
      // their batches. The stamp tells them to export the whole history again.
      if (record.excluded === true) {
        this.state.resumed[resolved.key] = new Date().toISOString()
        for (const [sessionId, held] of Object.entries(this.state.excludedCatalog)) {
          if (held?.workspaceKey === resolved.key) delete this.state.excludedCatalog[sessionId]
        }
      }
      delete record.excluded
    }
    let purged = 0
    let removed = 0
    let pending = 0
    let purgeBlocked
    if (excluded === true) {
      if (removesLocally) {
        try {
          const result = await this.purgeClosedWorkspace(
            resolved.key,
            lifecycleDocument ?? {
              owner: ownerId,
              ownerName: typeof record.ownerName === 'string' ? record.ownerName : '',
              closedAt: null,
            },
            { keepExcluded: true, keepRecord: true },
          )
          removed = result?.removedSessions ?? 0
          pending = result?.pending ?? 0
          purged = removed
          purgeBlocked = typeof result?.blocked === 'string' ? result.blocked : undefined
        } catch (error) {
          // The exclusion itself still stands; the workspace record remains
          // excluded, and the next reconcile pass retries the local removal.
          this.log('warn', `could not remove workspace ${resolved.key} locally: ${error?.message ?? String(error)}`)
        }
      } else {
        try {
          purged = await this.purgeWorkspaceExports(resolved.key)
        } catch (error) {
          // The exclusion itself still stands; leftover batches will be removed
          // by the next export pass, which skips excluded sessions.
          this.log('warn', `could not purge outbox for ${resolved.key}: ${error?.message ?? String(error)}`)
        }
      }
    } else if (wasLocalTombstone) {
      await this.reviveDetachedWorkspace(resolved.key, 're-included on this machine')
    }
    await this.persistState()
    // Publish after the local flag is durable; a failed write is retried by the
    // next sync instead of leaving the two views disagreeing.
    await this.writeExclusions()
    const text = excluded === true
      ? (removesLocally
        ? (purgeBlocked !== undefined
          ? `已排除工作区「${title}」（${resolved.key}）：本机副本暂时无法移除（${purgeBlocked}）。其他机器不再等待本机的确认；修复后会自动重试。`
          : `已排除工作区「${title}」（${resolved.key}）：已在本机移除工作区${removed > 0 ? `及 ${removed} 个会话` : ''}${pending > 0 ? `，另有 ${pending} 个正在使用的会话会在结束后删除` : ''}。其他机器不再等待本机的确认；需要时可运行 /sync include ${resolved.key} 重新加入。`)
        : `已排除工作区「${title}」（${resolved.key}）：不再导入或导出它的会话${purged > 0 ? `，已删除本机待发送的 ${purged} 个会话增量` : ''}。其他机器不再等待本机的确认。`)
      : (wasLocalTombstone
        ? `已恢复工作区「${title}」（${resolved.key}）的同步；本机将重新导入，其他机器会重新发送它的完整历史。`
        : `已恢复工作区「${title}」（${resolved.key}）的同步；本机和其他机器都会重新发送它的完整历史。`)
    return {
      ok: true,
      text,
      key: resolved.key,
      workspaceId: record.workspaceId ?? null,
      title,
      excluded: excluded === true,
      removed: removesLocally && purgeBlocked === undefined,
      removedSessions: removed,
      pending,
      ...(purgeBlocked === undefined ? {} : { blocked: purgeBlocked }),
    }
  }

  /**
   * Close the shared sync set of a workspace. Only the creator may do it. The
   * creator keeps its own local workspace and sessions; every peer removes its
   * local copy the next time it reads the lifecycle document.
   */
  async closeWorkspace(ref, { force = false } = {}) {
    await this.prepare()
    await this.settleRunningSync()
    const blocked = await this.mutationCompatibilityBlock()
    if (blocked !== undefined) return blocked
    const registry = this.registry()
    if (registry) await this.refreshWorkspaces()
    const resolved = await this.resolveWorkspaceRef(ref)
    if (resolved?.ambiguous !== undefined) {
      return {
        ok: false,
        text: `工作区名称不唯一：\n  ${resolved.ambiguous.join('\n  ')}\n请改用工作区键或路径。`,
      }
    }
    if (resolved === undefined) {
      return { ok: false, text: `找不到工作区：${ref}。运行 /sync 可查看工作区键。` }
    }
    const record = this.state.workspaces[resolved.key]
    if (record?.detached === true) {
      return { ok: false, text: `工作区「${resolved.key}」在这台机器上已被创建者关闭并移除。` }
    }
    const title = typeof record?.title === 'string' ? record.title : resolved.key
    let document = await this.ensureLifecycle(resolved.key)
    if (document === undefined) {
      return {
        ok: false,
        text: `无法确认工作区「${title}」的创建者：共享目录里还没有它的 lifecycle 记录。请让最早同步该工作区的机器先完成一次同步，再试关闭。`,
      }
    }
    this.applyLifecycle(record, document)
    if (document.owner !== this.me) {
      return {
        ok: false,
        text: `只有创建者 ${document.ownerName}（${document.owner}）可以关闭工作区「${title}」的同步。`
          + '创建者长期不在线也不会自动移交；参与者可以在云朵菜单里选择“成为创建者”。',
      }
    }
    if (document.state === 'closed') {
      record.excluded = true
      await this.persistState()
      return {
        ok: true,
        text: `工作区「${title}」（${resolved.key}）已经处于关闭状态；创建者 ${document.ownerName} 重新开启后会完整上传一次。`,
        key: resolved.key,
        title,
        closed: true,
        excluded: true,
        owner: document.owner,
      }
    }

    // While closing, the creator still imports what peers had already sent
    // (and what they send after seeing `closing`) and only publishes `closed`
    // once every participant has sealed and those events have arrived. That is
    // what lets an offline creator come back and still receive peers' pending
    // increments instead of losing them to the peer-side purge.
    if (document.state === 'closing' || document.state === 'committing') {
      if (!force) {
        const drain = await this.closingDrained(resolved.key, document)
        if (!drain.ready) {
          const names = await this.deviceNames(drain.pending)
          return {
            ok: true,
            closing: true,
            text: `工作区「${title}」正在关闭中：还在等待 ${names || '其他设备'} 回传并确认尚未送达的增量；收齐后才会真正关闭，其他机器也才会移除本地副本。`,
            key: resolved.key,
            title,
            closed: false,
            closing: true,
            owner: document.owner,
            ownerName: document.ownerName,
          }
        }
        if (document.state === 'closing') {
          const committing = await this.writeLifecycle({ ...document, state: 'committing' })
          this.applyLifecycle(record, committing)
          await this.persistState()
          return {
            ok: true,
            closing: true,
            text: `工作区「${title}」的增量已收齐，正在等待其他设备确认最终关闭…`,
            key: resolved.key,
            title,
            closed: false,
            closing: true,
            owner: document.owner,
            ownerName: document.ownerName,
          }
        }
        if (!await this.committingAcked(resolved.key, document)) {
          return {
            ok: true,
            closing: true,
            text: `工作区「${title}」的增量已收齐，正在等待其他设备确认最终关闭…`,
            key: resolved.key,
            title,
            closed: false,
            closing: true,
            owner: document.owner,
            ownerName: document.ownerName,
          }
        }
      }
      await this.finalizeClose(resolved.key, force ? { ...document, forced: true } : document)
      const closedDocument = await this.readLifecycle(resolved.key)
      return {
        ok: true,
        text: force
          ? `已强制关闭工作区「${title}」（${resolved.key}）的同步，没有等待其他设备回传尚未送达的增量。`
          : `已关闭工作区「${title}」（${resolved.key}）的同步；其他机器下次同步时会移除本地该工作区及其会话。`,
        key: resolved.key,
        workspaceId: record.workspaceId ?? null,
        title,
        closed: true,
        excluded: true,
        owner: closedDocument?.owner ?? document.owner,
        ownerName: closedDocument?.ownerName ?? document.ownerName,
      }
    }

    const nextGeneration = (document.generation ?? 1) + 1
    if (force) {
      await this.finalizeClose(resolved.key, {
        ...document,
        state: 'closing',
        generation: nextGeneration,
        closingAt: new Date().toISOString(),
        forced: true,
      })
      return {
        ok: true,
        text: `已强制关闭工作区「${title}」（${resolved.key}）的同步，没有等待其他设备回传尚未送达的增量。`,
        key: resolved.key,
        workspaceId: record.workspaceId ?? null,
        title,
        closed: true,
        excluded: true,
        owner: document.owner,
        ownerName: document.ownerName,
      }
    }

    const closing = await this.writeLifecycle({
      ...document,
      state: 'closing',
      generation: nextGeneration,
      closingAt: new Date().toISOString(),
    })
    this.applyLifecycle(record, closing)
    delete record.excluded
    delete record.closingPending
    await this.persistState()
    await this.writeExclusions()
    await this.writeWorkspaceFile()
    const participants = await this.closingParticipantIds(resolved.key)
    if (participants.length === 0) {
      // No other machine takes part in this workspace: nothing to drain.
      await this.finalizeClose(resolved.key, closing)
      return {
        ok: true,
        text: `已关闭工作区「${title}」（${resolved.key}）的同步（没有其他参与设备需要等待回传）。`,
        key: resolved.key,
        workspaceId: record.workspaceId ?? null,
        title,
        closed: true,
        excluded: true,
        owner: document.owner,
        ownerName: document.ownerName,
      }
    }
    const names = await this.deviceNames(participants)
    return {
      ok: true,
      text: `已开始关闭工作区「${title}」（${resolved.key}）的同步：本机停止上传，但会继续接收${names ? ` ${names} ` : '其他设备'}尚未送达的增量；等它们回传并确认后才真正关闭，随后其他机器才会移除本地副本。`,
      key: resolved.key,
      workspaceId: record.workspaceId ?? null,
      title,
      closed: false,
      closing: true,
      excluded: false,
      owner: document.owner,
      ownerName: document.ownerName,
    }
  }

  async deviceNames(ids) {
    if (ids === undefined || ids.length === 0) return ''
    const devices = await this.remoteDevices()
    return ids
      .map(id => devices.find(device => device.id === id)?.name ?? id)
      .join('、')
  }

  /**
   * Reopen a workspace its creator closed. The whole history is uploaded again
   * before the open state is published, so peers that deleted their copies can
   * rebuild from a complete set instead of a half-written one.
   */
  async reopenWorkspace(ref) {
    await this.prepare()
    await this.settleRunningSync()
    const blocked = await this.mutationCompatibilityBlock()
    if (blocked !== undefined) return blocked
    const registry = this.registry()
    if (registry) await this.refreshWorkspaces()
    const resolved = await this.resolveWorkspaceRef(ref)
    if (resolved?.ambiguous !== undefined) {
      return {
        ok: false,
        text: `工作区名称不唯一：\n  ${resolved.ambiguous.join('\n  ')}\n请改用工作区键或路径。`,
      }
    }
    if (resolved === undefined) {
      return { ok: false, text: `找不到工作区：${ref}。运行 /sync 可查看工作区键。` }
    }
    const record = this.state.workspaces[resolved.key]
    const title = typeof record?.title === 'string' ? record.title : resolved.key
    let document = await this.ensureLifecycle(resolved.key)
    if (document === undefined) {
      return { ok: false, text: `无法确认工作区「${title}」的创建者，暂时不能重新开启；请让创建者设备先完成一次同步。` }
    }
    if (document.owner !== this.me) {
      return {
        ok: false,
        text: `只有创建者 ${document.ownerName}（${document.owner}）可以重新开启工作区「${title}」的同步。`
          + '创建者长期不在线也不会自动移交；参与者可以在云朵菜单里选择“成为创建者”。',
      }
    }
    if (document.state !== 'closed' && document.state !== 'closing' && document.state !== 'committing') {
      return { ok: false, text: `工作区「${title}」（${resolved.key}）的同步没有关闭，不需要重新开启。` }
    }

    delete record.excluded
    delete record.closed
    delete record.closedAt
    for (const [sessionId, held] of Object.entries(this.state.excludedCatalog ?? {})) {
      if (held?.workspaceKey === resolved.key) delete this.state.excludedCatalog[sessionId]
    }
    await this.persistState()
    await this.resetWorkspaceExports(resolved.key)
    // Reopening from `closing`: the on-disk lifecycle is still closing while
    // we upload. Temporarily expose it as open in the in-memory index so
    // exportSessions does not skip this workspace as "owner closing". On
    // failure the previous index entry is restored and the lifecycle on disk
    // stays closing.
    const previousLifecycle = this.lifecycleIndex.get(resolved.key) ?? document
    this.lifecycleIndex.set(resolved.key, { ...document, state: 'open' })
    let outbound
    try {
      outbound = await this.exportSessions()
    } catch (error) {
      this.lifecycleIndex.set(resolved.key, previousLifecycle)
      record.excluded = true
      await this.persistState()
      return {
        ok: false,
        text: `重新开启前完整上传失败：${error?.message ?? String(error)}。工作区仍保持关闭，可重试。`,
      }
    }
    if ((outbound?.failures ?? 0) > 0) {
      this.lifecycleIndex.set(resolved.key, previousLifecycle)
      record.excluded = true
      await this.persistState()
      return {
        ok: false,
        text: `重新开启前完整上传有 ${outbound.failures} 个会话失败，工作区仍保持关闭；详见 /sync 状态后可重试。`,
      }
    }
    const opened = await this.writeLifecycle({
      ...document,
      state: 'open',
      openedAt: new Date().toISOString(),
      closedAt: null,
      generation: (document.generation ?? 1) + 1,
    })
    this.applyLifecycle(record, opened)
    delete record.sealing
    delete record.sealedGeneration
    delete record.sealedSessions
    delete record.lateGeneration
    delete record.closingPending
    await this.persistState()
    await this.writeExclusions()
    await this.writeWorkspaceFile()
    try {
      await fsp.rm(this.sealDirectory(resolved.key), { recursive: true, force: true })
      await fsp.rm(this.commitDirectory(resolved.key), { recursive: true, force: true })
      await fsp.rm(this.lateDirectory(resolved.key), { recursive: true, force: true })
    } catch {
      // stale seals are ignored by generation anyway
    }
    return {
      ok: true,
      text: `已重新开启工作区「${title}」（${resolved.key}）的同步，并在发布前完整上传了 ${outbound?.sessions ?? 0} 个会话；其他机器会重新导入完整历史。`,
      key: resolved.key,
      workspaceId: record.workspaceId ?? null,
      title,
      closed: false,
      excluded: false,
      owner: document.owner,
      ownerName: document.ownerName,
    }
  }

  /** Whether one local session lives in an inactive workspace. */
  async isSessionExcluded(sessionId) {
    const cached = this.state?.export?.[sessionId]?.workspaceKey
    if (typeof cached === 'string') return this.isWorkspaceInactive(cached)
    const persistence = this.service('sessionPersistence')
    if (!persistence) return false
    let snapshot
    try {
      snapshot = await persistence.stat(sessionId)
    } catch {
      return false
    }
    const cwd = snapshot?.header?.cwd
    if (typeof cwd !== 'string') return false
    return this.isWorkspaceInactive(await this.keyForCwd(cwd))
  }

  async writeWorkspaceFile() {
    // A workspace removed because its creator closed the set is no longer this
    // machine's mapping and must not be published as one.
    const entries = Object.entries(this.state.workspaces)
      // A deferred (live-session) purge is still this device's mapping: keep it
      // published so a late-close revert waits for this device to re-seal
      // instead of finalizing without it. A local exclusion is different: the
      // participant is out of the shared set, so it stops publishing the key.
      .filter(([, record]) => {
        if (record?.detached !== true) return true
        if (this.isLocalExcludedTombstone(record)) return false
        return record?.detachPending === true
      })
      .map(([key, record]) => ({
        key,
        title: record.title,
        path: record.path,
        workspaceId: record.workspaceId,
        createdAt: record.createdAt ?? null,
        updatedAt: new Date().toISOString(),
      }))
    await writeJsonAtomic(
      path.join(this.syncDir, 'meta', 'workspaces', `${safeSegment(this.me)}.json`),
      {
        v: FORMAT_VERSION,
        pluginVersion: this.pluginVersion,
        protocolVersion: this.protocolVersion,
        deviceId: this.me,
        workspaces: entries,
      },
    )
  }

  exclusionsFile(deviceId) {
    return path.join(this.syncDir, 'meta', 'exclusions', `${safeSegment(deviceId)}.json`)
  }

  /**
   * Publish which workspaces this machine excludes from sync. Peers read it so
   * their garbage collection stops waiting for an ACK that will never come; the
   * `resumed` stamps tell peers to send the whole history again after a
   * workspace is re-included.
   */
  async writeExclusions() {
    const excluded = Object.entries(this.state.workspaces)
      .filter(([, record]) => record?.excluded === true)
      .map(([key]) => key)
    await writeJsonAtomic(this.exclusionsFile(this.me), {
      v: FORMAT_VERSION,
      pluginVersion: this.pluginVersion,
      protocolVersion: this.protocolVersion,
      deviceId: this.me,
      updatedAt: new Date().toISOString(),
      excluded,
      resumed: this.state.resumed ?? {},
    })
  }

  /** Exclusions published by every other device, keyed by device id. */
  async remoteExclusions() {
    const directory = path.join(this.syncDir, 'meta', 'exclusions')
    const documents = new Map()
    for (const entry of await listDirents(directory)) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue
      const document = await readJson(path.join(directory, entry.name), undefined)
      if (typeof document?.deviceId !== 'string' || document.deviceId === this.me) continue
      if (this.documentVersionIssue(document) !== undefined) continue
      documents.set(document.deviceId, {
        excluded: new Set(Array.isArray(document.excluded)
          ? document.excluded.filter(key => typeof key === 'string')
          : []),
        resumed: document.resumed !== null && typeof document.resumed === 'object'
          ? document.resumed
          : {},
      })
    }
    return documents
  }

  async remoteWorkspaces() {
    const directory = path.join(this.syncDir, 'meta', 'workspaces')
    const records = new Map()
    for (const entry of await listDirents(directory)) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue
      const document = await readJson(path.join(directory, entry.name), undefined)
      if (document?.deviceId === this.me || !Array.isArray(document?.workspaces)) continue
      if (this.documentVersionIssue(document) !== undefined) continue
      for (const workspace of document.workspaces) {
        if (typeof workspace?.key !== 'string') continue
        const createdAt = typeof workspace.createdAt === 'string' ? workspace.createdAt : null
        const existing = records.get(workspace.key)
        if (existing === undefined) {
          records.set(workspace.key, {
            key: workspace.key,
            title: typeof workspace.title === 'string' ? workspace.title : workspace.key,
            path: typeof workspace.path === 'string' ? workspace.path : null,
            deviceId: document.deviceId,
            createdAt,
            closed: false,
          })
          continue
        }
        // Several devices publish the same key. The oldest mapping is the one
        // closest to the workspace's creation, and it decides ownership.
        if (createdAt !== null && (existing.createdAt === null || createdAt < existing.createdAt)) {
          existing.createdAt = createdAt
          existing.deviceId = document.deviceId
          existing.title = typeof workspace.title === 'string' ? workspace.title : existing.title
          if (typeof workspace.path === 'string') existing.path = workspace.path
        }
      }
    }
    // Closed workspaces must not be adopted by a machine that never mapped
    // them: the creator has removed them from the sync set.
    for (const workspace of records.values()) {
      const lifecycle = await this.readLifecycle(workspace.key)
      if (lifecycle?.state === 'closed' || lifecycle?.state === 'closing' || lifecycle?.state === 'committing') {
        // closing is also not adoptable: the set is on its way out.
        workspace.closed = true
        workspace.owner = lifecycle.owner
        workspace.ownerName = lifecycle.ownerName
      }
    }
    return [...records.values()]
  }

  /* ------------------------------------------------------------------ */
  /* workspace lifecycle (creator-owned open / closed state)            */
  /* ------------------------------------------------------------------ */

  /**
   * A workspace's sync set is owned by the machine that first put it into
   * sync. The owner publishes `meta/lifecycle/<key>.json`; every other machine
   * reads it. Only the owner may close the shared set or open it again, and a
   * close is what tells peers to drop their local copies.
   */
  lifecycleFile(key) {
    return path.join(this.syncDir, 'meta', 'lifecycle', `${safeSegment(key)}.json`)
  }

  normalizeLifecycle(key, document) {
    if (document === undefined || document === null) return undefined
    if (document?.key !== undefined && document.key !== key) return undefined
    if (typeof document?.owner !== 'string' || document.owner === '') return undefined
    return {
      key,
      owner: document.owner,
      ownerName: typeof document.ownerName === 'string' && document.ownerName !== ''
        ? document.ownerName
        : document.owner,
      state: document.state === 'closed' || document.state === 'closing' || document.state === 'committing'
        ? document.state
        : 'open',
      generation: Number.isFinite(document.generation) ? document.generation : 1,
      openedAt: typeof document.openedAt === 'string' ? document.openedAt : null,
      closingAt: typeof document.closingAt === 'string' ? document.closingAt : null,
      closedAt: typeof document.closedAt === 'string' ? document.closedAt : null,
      forced: document.state === 'closed' && document.forced === true,
    }
  }

  async readLifecycle(key) {
    if (typeof key !== 'string' || key === '') return undefined
    let document
    try {
      document = await readJson(this.lifecycleFile(key), undefined)
    } catch (error) {
      // iCloud can expose a half-written document for a moment; retry next pass.
      this.log('warn', `unreadable lifecycle for ${key}: ${error?.message ?? String(error)}`)
      return undefined
    }
    if (this.documentVersionIssue(document) !== undefined) return undefined
    return this.normalizeLifecycle(key, document)
  }

  /**
   * Read every lifecycle document once per pass. Import consults this index
   * before accepting a new session, so stale batches for a closed workspace
   * cannot be imported by a machine that has no local record of it yet.
   */
  async refreshLifecycleIndex() {
    const index = new Map()
    for (const entry of await listDirents(path.join(this.syncDir, 'meta', 'lifecycle'))) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue
      let document
      try {
        document = await readJson(path.join(this.syncDir, 'meta', 'lifecycle', entry.name), undefined)
      } catch {
        continue
      }
      if (this.documentVersionIssue(document) !== undefined) continue
      const key = typeof document?.key === 'string' ? document.key : undefined
      if (key === undefined) continue
      const normalized = this.normalizeLifecycle(key, document)
      if (normalized !== undefined) index.set(key, normalized)
    }
    this.lifecycleIndex = index
    return index
  }

  /**
   * Whether another machine's creator closed this workspace. The creator's own
   * copy is stopped through `record.excluded` instead, so a reopen can upload
   * the full history before the open state is published.
   */
  isWorkspaceClosed(key) {
    if (typeof key !== 'string' || key === '') return false
    const document = this.lifecycleIndex?.get(key)
    if (document?.state !== 'closed' || document.owner === this.me) return false
    // A late participant is still draining its extra events and must not be
    // treated as fully closed here (export/import must keep working).
    return this.state?.workspaces?.[key]?.lateGeneration !== document.generation
  }

  /**
   * A closing workspace has already fixed the session set in its seals. A
   * brand-new fork would not be covered by them, so conflict resolution stays
   * in its old (blocking) form until the close has been cancelled or finished.
   */
  isWorkspaceClosing(key) {
    if (typeof key !== 'string' || key === '') return false
    if (this.state?.workspaces?.[key]?.closing === true) return true
    const document = this.lifecycleIndex?.get(key)
    return document?.state === 'closing' || document?.state === 'committing'
  }

  async writeLifecycle(document) {
    const payload = {
      v: LIFECYCLE_VERSION,
      pluginVersion: this.pluginVersion,
      protocolVersion: this.protocolVersion,
      key: document.key,
      owner: document.owner,
      ownerName: document.ownerName,
      state: document.state === 'closed' || document.state === 'closing' || document.state === 'committing'
        ? document.state
        : 'open',
      generation: document.generation,
      openedAt: document.openedAt,
      closingAt: document.closingAt ?? null,
      closedAt: document.closedAt,
      forced: document.state === 'closed' && document.forced === true,
      updatedAt: new Date().toISOString(),
    }
    await writeJsonAtomic(this.lifecycleFile(document.key), payload)
    const normalized = this.normalizeLifecycle(document.key, payload)
    if (normalized !== undefined) this.lifecycleIndex.set(document.key, normalized)
    return { ...document, updatedAt: payload.updatedAt }
  }

  /** Remember the published owner on the local record and in the UI state. */
  applyLifecycle(record, document) {
    if (record === undefined || document === undefined) return
    record.owner = document.owner
    record.ownerName = document.ownerName
    record.closed = document.state === 'closed'
    record.notEnabled = document.state === 'closed' && document.openedAt === null
    record.closing = document.state === 'closing' || document.state === 'committing'
      || (document.state === 'closed' && record.detachPending === true)
    if (!record.closing) {
      delete record.closingWaiting
      delete record.committedGeneration
    }
    record.closedAt = document.closedAt ?? null
  }

  /**
   * Explicit creator hand-over: a participating device chooses to become the
   * creator from the cloud menu. This is the ONLY way ownership changes
   * (besides a brand-new key being claimed by its creator) — lease expiry and
   * forgetting the creator device never trigger it automatically.
   */
  async becomeCreator(ref) {
    await this.prepare()
    await this.settleRunningSync()
    const blocked = await this.mutationCompatibilityBlock()
    if (blocked !== undefined) return blocked
    const registry = this.registry()
    if (registry) await this.refreshWorkspaces()
    const resolved = await this.resolveWorkspaceRef(ref)
    if (resolved?.ambiguous !== undefined) {
      return {
        ok: false,
        text: `工作区名称不唯一：\n  ${resolved.ambiguous.join('\n  ')}\n请改用工作区键或路径。`,
      }
    }
    if (resolved === undefined) {
      return { ok: false, text: `找不到工作区：${ref}。运行 /sync 可查看工作区键。` }
    }
    const key = resolved.key
    const record = this.state.workspaces[key]
    const title = typeof record?.title === 'string' ? record.title : key
    const localTombstone = this.isLocalExcludedTombstone(record)
    if (record?.detached === true && !localTombstone) {
      return {
        ok: false,
        text: `工作区「${title}」在本机已因创建者关闭同步而被移除，不能成为它的创建者。`,
      }
    }
    let document = await this.readLifecycle(key)
    if (document === undefined) document = await this.ensureLifecycle(key)
    if (document === undefined) {
      return { ok: false, text: `找不到工作区「${title}」的 lifecycle 记录，暂时不能成为创建者。` }
    }
    this.applyLifecycle(record, document)
    if (document.owner === this.me) {
      return {
        ok: true,
        alreadyOwner: true,
        text: `本机已经是工作区「${title}」（${key}）的创建者。`,
        key,
        title,
        owner: this.me,
        ownerName: this.deviceName,
      }
    }
    if (document.state === 'closed') {
      return {
        ok: false,
        text: `工作区「${title}」的同步已关闭，不能在这个状态接管创建者；请让创建者重新开启后再接管。`,
      }
    }
    const previousOwner = document.owner
    const previousName = document.ownerName
    const next = await this.writeLifecycle({
      ...document,
      owner: this.me,
      ownerName: this.deviceName,
      generation: (document.generation ?? 1) + 1,
    })
    const wasExcluded = record.excluded === true
    delete record.excluded
    if (wasExcluded) {
      // Same full re-send request a normal include issues. Without it, peers
      // that reclaimed history while this device was excluded never resend it.
      this.state.resumed[key] = new Date().toISOString()
      for (const [sessionId, held] of Object.entries(this.state.excludedCatalog ?? {})) {
        if (held?.workspaceKey === key) delete this.state.excludedCatalog[sessionId]
      }
    }
    if (localTombstone) {
      await this.reviveDetachedWorkspace(key, 're-included for creator takeover')
    }
    this.applyLifecycle(record, next)
    if (document.state === 'closing' || document.state === 'committing') {
      // The old creator was not a sealing participant; the new creator is not
      // one either. Participants re-seal for the new generation.
      delete record.sealing
      delete record.sealedGeneration
      delete record.sealedSessions
    }
    delete record.lateGeneration
    delete record.committedGeneration
    await this.persistState()
    await this.writeExclusions()
    await this.writeWorkspaceFile()
    this.log('warn', `workspace ${key} creator changed explicitly: ${previousOwner} -> ${this.me}`)
    return {
      ok: true,
      text: `已把工作区「${title}」（${key}）的创建者改为本机 ${this.deviceName}（原创建者 ${previousName} 仍可继续同步，但不再拥有创建者权限）。`,
      key,
      title,
      owner: this.me,
      ownerName: this.deviceName,
      previousOwner,
      previousOwnerName: previousName,
      generation: next.generation,
    }
  }

  /**
   * Claim ownership when this machine is the one introducing the key. A key a
   * peer already publishes is not claimed here: that peer writes the lifecycle
   * document, and waiting one pass avoids two machines racing for the owner.
   */
  async claimLifecycle(key) {
    const existing = await this.readLifecycle(key)
    if (existing !== undefined) return existing
    const record = this.state.workspaces[key]
    if (record === undefined || record.detached === true) return undefined
    const remote = (await this.remoteWorkspaces()).filter(workspace => workspace.key === key)
    if (remote.length > 0) {
      // The key already exists on another machine. Upgraded pairs publish the
      // same keys without a lifecycle document, so elect one deterministically:
      // the oldest workspace registration wins, then the earliest joined device.
      const winner = await this.electOwner(key, remote)
      if (winner !== this.me) return undefined
    }
    // Only a brand-new key introduced by this machine starts closed. A key
    // already published by a peer is an existing sync set: claiming its
    // lifecycle during an upgrade must not close it for everyone.
    const defaultClosed = remote.length === 0 && this.config.defaultWorkspaceClosed !== false
    const now = new Date().toISOString()
    const document = {
      v: LIFECYCLE_VERSION,
      key,
      owner: this.me,
      ownerName: this.deviceName,
      state: defaultClosed ? 'closed' : 'open',
      generation: 1,
      openedAt: defaultClosed ? null : now,
      closedAt: defaultClosed ? now : null,
      updatedAt: now,
    }
    await ensureDir(path.dirname(this.lifecycleFile(key)))
    try {
      // `wx` makes the first writer the owner even when two machines start at once.
      await fsp.writeFile(
        this.lifecycleFile(key),
        `${JSON.stringify(document, null, 2)}\n`,
        { encoding: 'utf8', flag: 'wx' },
      )
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      return await this.readLifecycle(key)
    }
    this.log('info', `claimed workspace ${key} as its creator (${this.deviceName})${defaultClosed ? '; closed by default' : ''}`)
    return document
  }

  /**
   * Pick the creator of a key that several machines already publish. Creation
   * time comes from the DSH workspace record; when an older peer has not
   * published one, device join order breaks the tie, then the device id.
   */
  async electOwner(key, remote) {
    const record = this.state.workspaces[key]
    const candidates = remote.map(workspace => ({
      deviceId: workspace.deviceId,
      createdAt: typeof workspace.createdAt === 'string' ? workspace.createdAt : null,
    }))
    candidates.push({
      deviceId: this.me,
      createdAt: typeof record?.createdAt === 'string' ? record.createdAt : null,
    })
    const dated = candidates.filter(candidate => candidate.createdAt !== null)
    if (dated.length > 0) {
      dated.sort((left, right) => (
        left.createdAt.localeCompare(right.createdAt)
        || left.deviceId.localeCompare(right.deviceId)
      ))
      return dated[0].deviceId
    }
    const joined = new Map((await this.remoteDevices()).map(device => [device.id, device.joinedAt]))
    joined.set(this.me, this.state.joinedAt ?? null)
    const ranked = [...new Set(candidates.map(candidate => candidate.deviceId))]
      .sort((left, right) => {
        const leftJoined = joined.get(left) ?? '9999-12-31T23:59:59.999Z'
        const rightJoined = joined.get(right) ?? '9999-12-31T23:59:59.999Z'
        return leftJoined.localeCompare(rightJoined) || left.localeCompare(right)
      })
    return ranked[0]
  }

  async ensureLifecycle(key) {
    const existing = await this.readLifecycle(key)
    if (existing === undefined) return await this.claimLifecycle(key)
    // Ownership never changes because the creator has been offline for a long
    // time or its device file was forgotten: a participant must explicitly
    // choose to become the creator (`becomeCreator`).
    return existing
  }

  /**
   * Apply remote lifecycle documents: purge copies of a workspace the creator
   * closed, and revive a workspace that was reopened. Runs before import so a
   * closure also stops this pass from accepting stale batches.
   */
  async reconcileWorkspaceLifecycles() {
    await this.refreshLifecycleIndex()
    let exclusionMarkersDropped = false
    let reopenedTombstone = false
    for (const [key, record] of Object.entries(this.state.workspaces)) {
      if (record === undefined) continue
      if (this.isLocalExcludedTombstone(record)) {
        const document = this.lifecycleIndex.get(key) ?? await this.readLifecycle(key)
        if (record.detachPending === true) {
          const fallbackDocument = document ?? {
            owner: typeof record.owner === 'string' ? record.owner : '',
            ownerName: typeof record.ownerName === 'string' ? record.ownerName : '',
            closedAt: null,
          }
          try {
            // Retry the deferred purge of sessions that were still open when
            // the participant excluded this workspace.
            await this.purgeClosedWorkspace(key, fallbackDocument, {
              keepExcluded: true,
              keepRecord: true,
            })
          } catch (error) {
            this.log('warn', `could not finish local exclusion of ${key}: ${error?.message ?? String(error)}`)
          }
          continue
        }
        const owner = typeof document?.owner === 'string' ? document.owner : undefined
        const creatorClosed = document?.state === 'closed'
          && owner !== undefined && owner !== this.me
        const creatorReopened = document?.state === 'open'
          && owner !== undefined && owner !== this.me
          && typeof record.excludedOpenedAt === 'string'
          && typeof document.openedAt === 'string'
          && document.openedAt !== record.excludedOpenedAt
        if (creatorClosed || creatorReopened) {
          // The creator closed the shared set (or reopened it after an earlier
          // close). The local exclusion no longer needs a rejoin ticket: a later
          // reopen is a fresh join, so drop the hidden tombstone and its
          // exclusion publication.
          delete this.state.workspaces[key]
          for (const [sessionId, held] of Object.entries(this.state.excludedCatalog ?? {})) {
            if (held?.workspaceKey === key) delete this.state.excludedCatalog[sessionId]
          }
          delete this.state.resumed[key]
          delete this.state.resumedSeen[key]
          exclusionMarkersDropped = true
          if (creatorReopened) {
            // A creator reopen is a re-inclusion from this participant's point
            // of view: publish a resume stamp so the creator sends the full
            // history again instead of relying on a batch that its GC may have
            // reclaimed while this machine was still excluded.
            this.state.resumed[key] = new Date().toISOString()
            reopenedTombstone = true
          }
          this.log(
            'info',
            `workspace ${key}: creator ${document.ownerName ?? owner} ${creatorClosed ? 'closed' : 'reopened'}`
              + ' the shared set; forgetting the local exclusion marker',
          )
        } else if (document?.state === 'open'
          && owner !== undefined && owner !== this.me
          && typeof document.openedAt === 'string'
          && typeof record.excludedOpenedAt !== 'string') {
          // Baseline a tombstone written by an older version so a future
          // close+reopen can still be detected while the creator is open.
          record.excludedOpenedAt = document.openedAt
        }
        continue
      }
      let document = this.lifecycleIndex.get(key) ?? await this.readLifecycle(key)
      if (record.excluded === true && record.detached !== true
        && document?.owner !== undefined && document.owner !== this.me) {
        // State written before local exclusion removed the copy: migrate it so
        // an already-excluded participant workspace disappears on the next
        // pass instead of lingering with a slashed cloud.
        try {
          await this.purgeClosedWorkspace(key, document, {
            keepExcluded: true,
            keepRecord: true,
          })
        } catch (error) {
          this.log('warn', `could not migrate local exclusion of ${key}: ${error?.message ?? String(error)}`)
        }
        continue
      }
      if (document === undefined) {
        if (record.detached === true || record.excluded === true) continue
        if (record.workspaceId === undefined) continue
        document = await this.ensureLifecycle(key)
        if (document === undefined) continue
      }
      if (document.owner === this.me && document.ownerName !== this.deviceName) {
        document = await this.writeLifecycle({ ...document, ownerName: this.deviceName })
      }
      this.applyLifecycle(record, document)
      if (document.state === 'closed') {
        if (document.owner === this.me) {
          if (await this.hasLateClose(key, document)) {
            await this.revertLateClose(key, document)
            continue
          }
          // Re-assert the local stop in case state was restored from a backup.
          record.excluded = true
        } else {
          if (record.lateGeneration === document.generation) {
            // Still held: the creator has not yet re-drained our late events.
            record.closing = true
            continue
          }
          if (await this.isLateAfterClose(key, record, document)) {
            record.lateGeneration = document.generation
            record.closing = true
            await this.persistState()
            this.log('warn', `workspace ${key}: local events are newer than the sealed snapshot; holding the purge until the creator re-drains`)
            continue
          }
          await this.purgeClosedWorkspace(key, document)
        }
        continue
      }
      if (document.state === 'closing' || document.state === 'committing') {
        if (document.state === 'closing' || record.lateGeneration !== document.generation) {
          delete record.lateGeneration
        }
        if (record.detached === true) {
          // The creator reverted `closed` after our late report, but we had
          // already started a deferred (live session) purge. Reattach the
          // workspace and keep its intact sessions so it can re-seal.
          await this.reviveDetachedWorkspace(key)
          this.applyLifecycle(record, document)
        }
        if (document.owner === this.me) {
          // The creator keeps importing while closing so pending increments
          // from peers can be drained before the set really closes.
          delete record.excluded
        } else if (record.detached !== true && record.excluded !== true) {
          // Keep the local copy: flush and seal this generation for the
          // creator, and wait for the final `closed` before removing anything.
          record.sealing = true
        }
        continue
      }
      if (record.detached === true) {
        await this.reviveDetachedWorkspace(key)
      } else if (record.sealing === true || record.sealedGeneration !== undefined) {
        delete record.sealing
        delete record.sealedGeneration
        delete record.sealedSessions
        delete record.lateGeneration
      }
    }
    if (exclusionMarkersDropped) await this.writeExclusions()
    if (reopenedTombstone) await this.refreshWorkspaces()
    await this.persistState()
  }

  /* ------------------------------------------------------------------ */
  /* graceful close: closing -> seals -> closed                         */
  /* ------------------------------------------------------------------ */

  sealDirectory(key) {
    return path.join(this.syncDir, 'meta', 'lifecycle-seals', safeSegment(key))
  }

  sealFile(key, deviceId) {
    return path.join(this.sealDirectory(key), `${safeSegment(deviceId)}.json`)
  }

  async readSeal(key, deviceId) {
    try {
      const document = await readJson(this.sealFile(key, deviceId), undefined)
      if (this.documentVersionIssue(document) !== undefined) return undefined
      if (document === undefined || document?.key !== key || document?.deviceId !== deviceId) return undefined
      if (!Number.isFinite(document.generation)) return undefined
      const sessions = {}
      if (document.sessions !== null && typeof document.sessions === 'object') {
        for (const [sessionId, seq] of Object.entries(document.sessions)) {
          if (Number.isFinite(seq)) sessions[sessionId] = seq
        }
      }
      return {
        key,
        deviceId,
        generation: document.generation,
        sealedAt: typeof document.sealedAt === 'string' ? document.sealedAt : null,
        sessions,
      }
    } catch {
      return undefined
    }
  }

  /**
   * A peer announces that it has exported everything it is going to export for
   * this closing generation. Sessions map to the sequence number it exported.
   * The creator waits for every participant's seal and for those events to have
   * arrived before switching the workspace to `closed`.
   */
  /** The per-session seqs this device would seal right now. */
  exportedSeqsFor(key) {
    const sessions = {}
    for (const [sessionId, entry] of Object.entries(this.state.export ?? {})) {
      if (entry?.workspaceKey !== key) continue
      sessions[sessionId] = Number.isFinite(entry.seq) ? entry.seq : 0
    }
    return sessions
  }

  async writeSeal(key, document) {
    const record = this.state.workspaces[key]
    const sessions = {}
    for (const [sessionId, entry] of Object.entries(this.state.export ?? {})) {
      if (entry?.workspaceKey !== key) continue
      sessions[sessionId] = Number.isFinite(entry.seq) ? entry.seq : 0
    }
    await writeJsonAtomic(this.sealFile(key, this.me), {
      v: LIFECYCLE_VERSION,
      pluginVersion: this.pluginVersion,
      protocolVersion: this.protocolVersion,
      key,
      deviceId: this.me,
      generation: document.generation,
      sealedAt: new Date().toISOString(),
      sessions,
    })
    record.sealedGeneration = document.generation
    record.sealedSessions = sessions
    await this.persistState()
    this.log('info', `sealed workspace ${key} for closing generation ${document.generation} (${Object.keys(sessions).length} sessions)`)
  }

  commitDirectory(key) {
    return path.join(this.syncDir, 'meta', 'lifecycle-acks', safeSegment(key))
  }

  commitAckFile(key, deviceId) {
    return path.join(this.commitDirectory(key), `${safeSegment(deviceId)}.json`)
  }

  async readCommitAck(key, deviceId) {
    try {
      const document = await readJson(this.commitAckFile(key, deviceId), undefined)
      if (document === undefined || document?.key !== key || document?.deviceId !== deviceId) return undefined
      if (this.documentVersionIssue(document) !== undefined) return undefined
      if (!Number.isFinite(document.generation)) return undefined
      const sessions = {}
      if (document.sessions !== null && typeof document.sessions === 'object') {
        for (const [sessionId, seq] of Object.entries(document.sessions)) {
          if (Number.isFinite(seq)) sessions[sessionId] = seq
        }
      }
      return {
        key,
        deviceId,
        generation: document.generation,
        acknowledgedAt: typeof document.acknowledgedAt === 'string' ? document.acknowledgedAt : null,
        sessions,
      }
    } catch {
      return undefined
    }
  }

  /** Participant's confirmation that its last seal for this generation is final. */
  async writeCommitAck(key, document) {
    const sessions = {}
    for (const [sessionId, entry] of Object.entries(this.state.export ?? {})) {
      if (entry?.workspaceKey !== key) continue
      sessions[sessionId] = Number.isFinite(entry.seq) ? entry.seq : 0
    }
    await writeJsonAtomic(this.commitAckFile(key, this.me), {
      v: LIFECYCLE_VERSION,
      pluginVersion: this.pluginVersion,
      protocolVersion: this.protocolVersion,
      key,
      deviceId: this.me,
      generation: document.generation,
      acknowledgedAt: new Date().toISOString(),
      sessions,
    })
    const record = this.state.workspaces[key]
    if (record !== undefined) record.committedGeneration = document.generation
  }

  /**
   * The creator has written `committing` after importing all sealed events.
   * Only when every participant's commit ack still matches its latest seal
   * (same generation and same seqs) may the creator write `closed`.
   */
  async committingAcked(key, document) {
    if (await this.hasLateClose(key, document)) return false
    const participants = await this.closingParticipantIds(key)
    for (const peerId of participants) {
      const seal = await this.readSeal(key, peerId)
      const ack = await this.readCommitAck(key, peerId)
      if (seal === undefined || seal.generation !== document.generation) return false
      if (ack === undefined || ack.generation !== document.generation) return false
      if (canonicalJson(ack.sessions) !== canonicalJson(seal.sessions)) return false
    }
    return true
  }

  lateDirectory(key) {
    return path.join(this.syncDir, 'meta', 'lifecycle-late', safeSegment(key))
  }

  lateFile(key, deviceId) {
    return path.join(this.lateDirectory(key), `${safeSegment(deviceId)}.json`)
  }

  /** A participant saw `closed` but still has events beyond its sealed snapshot. */
  async writeLateClose(key, document) {
    const sessions = {}
    for (const [sessionId, entry] of Object.entries(this.state.export ?? {})) {
      if (entry?.workspaceKey !== key) continue
      sessions[sessionId] = Number.isFinite(entry.seq) ? entry.seq : 0
    }
    await writeJsonAtomic(this.lateFile(key, this.me), {
      v: LIFECYCLE_VERSION,
      pluginVersion: this.pluginVersion,
      protocolVersion: this.protocolVersion,
      key,
      deviceId: this.me,
      generation: document.generation,
      at: new Date().toISOString(),
      sessions,
    })
  }

  async hasLateClose(key, document) {
    for (const entry of await listDirents(this.lateDirectory(key))) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue
      let late
      try {
        late = await readJson(path.join(this.lateDirectory(key), entry.name), undefined)
      } catch {
        continue
      }
      if (late?.key !== key || late?.generation !== document.generation) continue
      if (typeof late.deviceId === 'string' && late.deviceId === this.me) continue
      if (this.documentVersionIssue(late) !== undefined) continue
      return true
    }
    return false
  }

  /**
   * A participant whose local log is ahead of the seq it sealed may not let the
   * creator finalize silently. Called before any purge of a closed workspace.
   */
  async isLateAfterClose(key, record, document) {
    // A forced close is explicitly lossy (documented escape hatch): don't turn
    // it back into a re-drain when a peer with unsealed local data returns.
    if (document?.forced === true) return false
    // Excluding is still this machine's explicit opt-out: a later close purges
    // that local copy as before.
    if (record?.excluded === true) return false
    const hasSeal = record?.sealedGeneration === document.generation
      && record?.sealedSessions !== undefined && record?.sealedSessions !== null
    for (const sessionId of await this.sessionIdsForWorkspace(key)) {
      const count = await this.localEventCount(sessionId)
      if (count <= 0) continue
      // No seal for this generation means we were never drained for it (e.g.
      // we were dormant while it closed). Local data must not be purged
      // silently: report late and let the creator re-drain.
      if (!hasSeal) return true
      const sealed = Number.isFinite(record.sealedSessions[sessionId]) ? record.sealedSessions[sessionId] : 0
      if (count > sealed) return true
    }
    return false
  }

  /** Creator: undo a premature `closed` after a late seal and re-drain. */
  async revertLateClose(key, document) {
    const record = this.state.workspaces[key]
    const next = await this.writeLifecycle({
      ...document,
      state: 'closing',
      generation: (document.generation ?? 1) + 1,
      closedAt: null,
      closingAt: new Date().toISOString(),
    })
    this.applyLifecycle(record, next)
    delete record.excluded
    delete record.closingPending
    delete record.sealing
    delete record.sealedGeneration
    delete record.sealedSessions
    delete record.committedGeneration
    await this.persistState()
    await this.writeExclusions()
    await this.writeWorkspaceFile()
    try {
      await fsp.rm(this.lateDirectory(key), { recursive: true, force: true })
    } catch {
      // stale late files are ignored by generation anyway
    }
    this.log('warn', `workspace ${key}: late events arrived after closed; reverted to closing generation ${next.generation}`)
  }

  /** After export: participants with a late-close flag refresh their seal and report. */
  async flushLateClosedWorkspaces() {
    for (const [key, record] of Object.entries(this.state.workspaces)) {
      const document = this.lifecycleIndex.get(key)
      if ((document?.state !== 'closed' && document?.state !== 'committing') || document.owner === this.me) continue
      if (record.lateGeneration !== document.generation) continue
      await this.writeSeal(key, document)
      await this.writeLateClose(key, document)
    }
  }

  /** Whether an active agent/work item still owns one of the workspace's sessions. */
  async sessionActivity(sessionId) {
    const ctx = this.ctx
    if (ctx !== undefined && typeof ctx.waterfall === 'function') {
      try {
        const value = await ctx.waterfall('workspace/session-activity', { sessionId }, () => Promise.resolve([]))
        return Array.isArray(value) ? value : []
      } catch {
        // An unknown activity state must not let us seal while something may
        // still be writing. Report a synthetic activity and retry next pass.
        return [{ kind: 'activity-check-error' }]
      }
    }
    return []
  }

  async workspaceHasActiveWork(key) {
    for (const sessionId of await this.sessionIdsForWorkspace(key)) {
      if ((await this.sessionActivity(sessionId)).length > 0) return true
    }
    return false
  }

  /** pre-step gate: a participant must not start new model steps while closing. */
  async isSessionClosingHold(sessionId) {
    if (typeof sessionId !== 'string') return false
    let key = this.state?.export?.[sessionId]?.workspaceKey
    if (typeof key !== 'string') {
      const persistence = this.service('sessionPersistence')
      if (!persistence || typeof persistence.stat !== 'function') return false
      try {
        const snapshot = await persistence.stat(sessionId)
        const cwd = snapshot?.header?.cwd
        if (typeof cwd !== 'string') return false
        key = await this.keyForCwd(cwd)
      } catch {
        return false
      }
    }
    const record = this.state?.workspaces?.[key]
    if (record === undefined) return false
    return record.closing === true && record.owner !== this.me
  }

  /**
   * Runtime context for an agent turn on this machine. Empty for sessions that
   * were never imported from another device, so ordinary chat stays unchanged.
   */
  sessionSyncContext(sessionId) {
    if (typeof sessionId !== 'string') return ''
    const origin = this.state?.sessionOrigins?.[sessionId]
    if (origin === undefined) return ''
    const source = typeof origin.deviceName === 'string' && origin.deviceName !== ''
      ? origin.deviceName
      : String(origin.deviceId ?? 'another device')
    return `Cross-device sync: this conversation was synced from ${JSON.stringify(source)} and is now on ${JSON.stringify(this.deviceName)}.`
      + ' Absolute paths in earlier messages or tool output may belong to another machine and may not exist here.'
      + ' Treat the current working directory as authoritative and verify paths outside it before use.'
  }

  /** Peers that publish this workspace and have not opted out locally. */
  async closingParticipantIds(key) {
    const exclusions = await this.remoteExclusions()
    const dormantPeers = new Set((await this.remoteDevices())
      .filter(device => this.isDeviceDormant(device))
      .map(device => device.id))
    const allowedPeers = new Set((await this.syncPeers()).map(device => device.id))
    const participants = new Set()
    for (const entry of await listDirents(path.join(this.syncDir, 'meta', 'workspaces'))) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue
      const document = await readJson(path.join(this.syncDir, 'meta', 'workspaces', entry.name), undefined)
      if (document?.deviceId === this.me || !Array.isArray(document?.workspaces)) continue
      if (!allowedPeers.has(document.deviceId)) continue
      if (this.documentVersionIssue(document) !== undefined) continue
      if (!document.workspaces.some(workspace => workspace?.key === key)) continue
      if (exclusions.get(document.deviceId)?.excluded.has(key)) continue
      // A device whose lease expired does not block the closing drain forever.
      if (dormantPeers.has(document.deviceId)) continue
      participants.add(document.deviceId)
    }
    return [...participants].sort()
  }

  async localEventCount(sessionId) {
    const persistence = this.service('sessionPersistence')
    if (!persistence) return 0
    try {
      const snapshot = await persistence.stat(sessionId)
      if (snapshot === undefined) return 0
      if (Number.isFinite(snapshot.eventCount)) return snapshot.eventCount
      const handle = await persistence.open(sessionId, 'read')
      try {
        return (await handle.read(0)).events.length
      } finally {
        await handle.close()
      }
    } catch {
      return 0
    }
  }

  /**
   * Whether every participant of a closing workspace has sealed this
   * generation and the creator has imported everything up to those seals.
   */
  async closingDrained(key, document) {
    const participants = await this.closingParticipantIds(key)
    const pending = []
    for (const peerId of participants) {
      const seal = await this.readSeal(key, peerId)
      if (seal === undefined || seal.generation !== document.generation) {
        pending.push(peerId)
        continue
      }
      let behind = false
      for (const [sessionId, seq] of Object.entries(seal.sessions)) {
        // A count alone is not proof: a divergent event at the same seq leaves
        // the local count equal while the import is refused as a conflict.
        if (this.conflictSessions.has(sessionId) || await this.localEventCount(sessionId) < seq) {
          behind = true
          break
        }
      }
      if (behind) pending.push(peerId)
    }
    return { ready: pending.length === 0, pending, participants }
  }

  async finalizeClose(key, document) {
    const record = this.state.workspaces[key]
    if (record === undefined) return
    let purged = 0
    try {
      purged = await this.purgeWorkspaceExports(key, { keepCatalog: false })
    } catch (error) {
      this.log('warn', `could not purge outbox for closed ${key}: ${error?.message ?? String(error)}`)
    }
    for (const [sessionId, held] of Object.entries(this.state.excludedCatalog ?? {})) {
      if (held?.workspaceKey === key) delete this.state.excludedCatalog[sessionId]
    }
    record.excluded = true
    const closed = await this.writeLifecycle({
      ...document,
      state: 'closed',
      closedAt: new Date().toISOString(),
    })
    this.applyLifecycle(record, closed)
    record.excluded = true
    delete record.closingPending
    delete record.sealing
    delete record.sealedGeneration
    delete record.sealedSessions
    delete record.lateGeneration
    await this.persistState()
    await this.writeExclusions()
    await this.writeWorkspaceFile()
    try {
      await fsp.rm(this.sealDirectory(key), { recursive: true, force: true })
      await fsp.rm(this.commitDirectory(key), { recursive: true, force: true })
      await fsp.rm(this.lateDirectory(key), { recursive: true, force: true })
    } catch {
      // seal documents are advisory metadata; leaving one behind is harmless
    }
    this.log('info', `workspace ${key} is now closed after draining (${purged} local outbox sessions purged)`)
  }

  /**
   * Runs after export in each pass: peers seal their closing generation, the
   * creator finalizes once every participant's sealed events have arrived.
   */
  async advanceClosingLifecycles(outbound) {
    for (const [key, record] of Object.entries(this.state.workspaces)) {
      const document = this.lifecycleIndex.get(key)
      if (document?.state !== 'closing' && document?.state !== 'committing') continue
      if (document.owner === this.me) {
        if (document.state === 'committing' && await this.hasLateClose(key, document)) {
          await this.revertLateClose(key, document)
          continue
        }
        const drain = await this.closingDrained(key, document)
        record.closingPending = drain.pending
        if (!drain.ready) continue
        if (document.state === 'closing') {
          // Everything is drained. Ask participants to confirm they are still
          // at the same sealed seqs instead of writing closed immediately.
          const committing = await this.writeLifecycle({ ...document, state: 'committing' })
          this.applyLifecycle(record, committing)
          continue
        }
        if (await this.committingAcked(key, document)) {
          await this.finalizeClose(key, document)
        }
        continue
      }
      if (record.detached === true || record.excluded === true) continue
      if (record.lateGeneration === document.generation) continue
      // An ack is final for the seqs it acknowledged. If local export grew
      // after that ack, never overwrite the acknowledged snapshot and re-ack:
      // an owner that already finalized on the old ack would then lose these
      // events. Report late instead and let the creator start a new generation.
      if (document.state === 'committing' && record.committedGeneration === document.generation
        && canonicalJson(this.exportedSeqsFor(key)) !== canonicalJson(record.sealedSessions ?? {})) {
        record.lateGeneration = document.generation
        await this.writeLateClose(key, document)
        await this.persistState()
        continue
      }
      // Quiesce first: no seal while an agent turn / job / subagent of this
      // workspace is still active. New pre-steps are rejected by the
      // agent/pre-step gate while record.closing is true. While waiting we
      // expose `closingWaiting` to the sidebar (a distinct cloud + tiny note)
      // instead of hiding the workspace.
      const activeWork = await this.workspaceHasActiveWork(key)
      if (activeWork) {
        if (record.closingWaiting !== true) {
          record.closingWaiting = true
          await this.persistState()
        }
        continue
      }
      if (record.closingWaiting === true) {
        delete record.closingWaiting
        await this.persistState()
      }
      if ((outbound?.failures ?? 0) > 0) continue
      // Re-written every pass: a participant may have exported more events
      // after an earlier seal, and the creator must see the latest seq before
      // it can finalize.
      await this.writeSeal(key, document)
      if (document.state === 'committing') await this.writeCommitAck(key, document)
    }
    await this.persistState()
  }

  async removeLocalSession(sessionId) {
    const persistence = this.service('sessionPersistence')
    if (!persistence) return false
    if (typeof persistence.delete === 'function') {
      try {
        await persistence.delete(sessionId)
      } catch (error) {
        this.log('warn', `could not delete ${sessionId}: ${error?.message ?? String(error)}`)
        return false
      }
      try {
        this.ctx.emit('api-session/removed', sessionId)
      } catch {
        // no connected client
      }
      return true
    }
    let snapshot
    try {
      snapshot = await persistence.stat(sessionId)
    } catch {
      return false
    }
    // Already gone (a previous pass removed it): the goal is satisfied.
    if (snapshot === undefined) return true
    const location = snapshot?.location
    if (location?.kind !== 'jsonl' || typeof location.path !== 'string') return false
    await fsp.rm(path.dirname(location.path), { recursive: true, force: true })
    try {
      this.ctx.emit('api-session/removed', sessionId)
    } catch {
      // no connected client
    }
    return true
  }

  /** Delete the cached title row of a session removed locally. */
  async forgetSessionProjection(sessionId) {
    const service = this.service('sessionProjectionCache')
    const table = service?.table
    if (table === undefined || table === null || typeof table.delete !== 'function') return false
    try {
      await table.delete(sessionId)
      return true
    } catch (error) {
      this.log('warn', `could not delete the projection cache for ${sessionId}: ${error?.message ?? String(error)}`)
      return false
    }
  }

  /** Live (possibly unmaterialized) sessions whose cwd is inside a directory. */
  async liveSessionIdsUnder(directory) {
    const ids = []
    if (typeof directory !== 'string' || directory === '') return ids
    const sessions = this.service('sessions')
    if (!sessions || typeof sessions.list !== 'function') return ids
    let list
    try {
      list = await sessions.list()
    } catch {
      return ids
    }
    for (const session of Array.isArray(list) ? list : []) {
      const id = session?.header?.id
      const cwd = session?.header?.cwd
      if (typeof id !== 'string' || typeof cwd !== 'string') continue
      if (isInsideOrEqual(cwd, directory)) {
        ids.push(id)
        continue
      }
      const real = await realpathOrNull(cwd)
      if (real !== null && isInsideOrEqual(real, directory)) ids.push(id)
    }
    return ids
  }

  /**
   * Conditions under which a local workspace copy must not be removed, mirroring
   * the migration plugin's thorough delete: never a filesystem root, never a
   * non-directory path, and never a directory containing another workspace.
   */
  async workspacePurgeBlockReason(record, registry) {
    const target = typeof record?.path === 'string' && record.path !== '' ? record.path : undefined
    if (target === undefined) return undefined
    if (path.dirname(target) === target) return `工作区目录是文件系统根目录：${target}`
    if (await pathExists(target) && !(await isDirectory(target))) {
      return `工作区路径不是目录：${target}`
    }
    const workspaceId = typeof record?.workspaceId === 'string' ? record.workspaceId : undefined
    const others = (typeof registry?.list === 'function' ? registry.list() : [])
      .filter(candidate => candidate !== undefined
        && candidate.id !== workspaceId
        && typeof candidate.path === 'string'
        && candidate.path !== target
        && isInsideOrEqual(candidate.path, target))
    if (others.length > 0) {
      return `该目录内还有其它工作区：${others.map(candidate => candidate.path).join('、')}`
    }
    return undefined
  }

  /** Rebuild the registry's stored-header index after deleting local sessions. */
  async refreshRegistryHeaderIndex() {
    const registry = this.registry()
    if (!registry
      || typeof registry.replaceHeaderIndex !== 'function'
      || typeof registry.listStoredHeaders !== 'function') return
    try {
      await registry.replaceHeaderIndex(await registry.listStoredHeaders())
    } catch (error) {
      this.log('warn', `could not refresh the workspace header index: ${error?.message ?? String(error)}`)
    }
  }

  /** Best-effort removal of an empty session-storage project directory. */
  async pruneEmptyProjectDir(directory) {
    try {
      const entries = await fsp.readdir(directory)
      if (entries.length === 0) await fsp.rmdir(directory)
    } catch {
      // best effort only
    }
  }

  /**
   * Drop this machine's copy of a workspace its creator closed. Sessions are
   * removed, the workspace registration disappears from the sidebar. Once no
   * live session defers the purge, the workspace record itself is deleted too
   * (like a fresh install); a later creator reopen rediscovers it as a new
   * remote open workspace. A real project directory is never deleted; only an
   * empty auto-created placeholder is.
   */
  async purgeClosedWorkspace(key, document, { keepExcluded = false, keepRecord = false } = {}) {
    const record = this.state.workspaces[key]
    if (record === undefined) return { removedSessions: 0, removedWorkspace: false }
    const persistence = this.service('sessionPersistence')
    const registry = this.registry()
    const workspacePath = typeof record.path === 'string' && record.path !== '' ? record.path : undefined
    const blocked = await this.workspacePurgeBlockReason(record, registry)
    if (blocked !== undefined) {
      this.log('warn', `workspace ${key} cannot be removed locally yet: ${blocked}`)
      return { removedSessions: 0, removedWorkspace: false, pending: 0, blocked }
    }
    const workspaceId = typeof record.workspaceId === 'string' ? record.workspaceId : undefined
    const registryWorkspace = typeof registry?.list === 'function'
      ? registry.list().find(candidate => (
        workspaceId !== undefined
          ? candidate?.id === workspaceId
          : workspacePath !== undefined && candidate?.path === workspacePath
      ))
      : undefined
    let snapshots
    try {
      snapshots = persistence ? await persistence.list() : []
    } catch (error) {
      const reason = `无法读取本机会话列表：${error?.message ?? String(error)}`
      this.log('warn', `workspace ${key} cannot be removed locally yet: ${reason}`)
      return { removedSessions: 0, removedWorkspace: false, pending: 0, blocked: reason }
    }
    const snapshotById = new Map()
    for (const snapshot of snapshots) {
      const id = snapshot?.header?.id
      if (typeof id === 'string' && id !== '') snapshotById.set(id, snapshot)
    }
    const sessionIds = new Set()
    const workspaceMemberIds = new Set()
    const addMember = (id) => {
      if (typeof id !== 'string' || id === '') return
      sessionIds.add(id)
      workspaceMemberIds.add(id)
    }
    for (const id of registryWorkspace?.sessionIds ?? []) addMember(id)
    for (const id of Array.isArray(record.purgePendingIds) ? record.purgePendingIds : []) addMember(id)
    if (workspacePath !== undefined) {
      for (const snapshot of snapshots) {
        const id = snapshot?.header?.id
        const cwd = snapshot?.header?.cwd
        if (typeof id !== 'string' || typeof cwd !== 'string') continue
        if (isInsideOrEqual(cwd, workspacePath)) {
          addMember(id)
          continue
        }
        const real = await realpathOrNull(cwd)
        if (real !== null && isInsideOrEqual(real, workspacePath)) addMember(id)
      }
      for (const id of await this.liveSessionIdsUnder(workspacePath)) addMember(id)
    }
    for (const [sessionId, entry] of Object.entries(this.state.export ?? {})) {
      if (entry?.workspaceKey === key) sessionIds.add(sessionId)
    }
    // Follow parentSession so a delegated child with a different cwd is removed
    // with its parent, like the migration plugin's thorough delete.
    let grew = true
    while (grew) {
      grew = false
      for (const snapshot of snapshots) {
        const id = snapshot?.header?.id
        const parent = snapshot?.header?.parentSession
        if (typeof id !== 'string' || typeof parent !== 'string') continue
        if (!sessionIds.has(id) && sessionIds.has(parent)) {
          addMember(id)
          grew = true
        }
      }
    }
    let removed = 0
    let pending = 0
    const pendingIds = new Set()
    const purgedIds = new Set()
    const projectDirs = new Set()
    for (const sessionId of sessionIds) {
      let snapshot = snapshotById.get(sessionId)
      if (snapshot === undefined && persistence) {
        try {
          snapshot = await persistence.stat(sessionId)
        } catch {
          snapshot = undefined
        }
      }
      // A stale export cursor can name this key after the session moved to
      // another workspace; never delete a session that now lives elsewhere.
      if (!workspaceMemberIds.has(sessionId)) {
        const cwd = snapshot?.header?.cwd
        if (typeof cwd === 'string' && await this.keyForCwd(cwd) !== key) {
          delete this.state.export[sessionId]
          await this.dropExportedSession(sessionId)
          continue
        }
      }
      if (this.isLive(sessionId)) {
        // An open session must not have its log pulled out from under the Agent;
        // it is retried on the next pass while the workspace stays inactive.
        pending += 1
        pendingIds.add(sessionId)
        continue
      }
      try {
        if (await this.removeLocalSession(sessionId)) {
          removed += 1
          purgedIds.add(sessionId)
        } else {
          pending += 1
          pendingIds.add(sessionId)
          continue
        }
      } catch (error) {
        pending += 1
        pendingIds.add(sessionId)
        this.log('warn', `could not remove ${sessionId} of closed ${key}: ${error?.message ?? String(error)}`)
        continue
      }
      const location = snapshot?.location
      if (location?.kind === 'jsonl' && typeof location.path === 'string') {
        projectDirs.add(path.dirname(path.dirname(location.path)))
      }
      await this.forgetSessionProjection(sessionId)
      this.projectionTitleChecked.delete(sessionId)
      delete this.state.export[sessionId]
      delete this.state.excludedCatalog[sessionId]
      delete this.state.threads[sessionId]
      this.localSeqById.delete(sessionId)
      this.partialSessions.delete(sessionId)
      this.partialCache.delete(sessionId)
    }
    for (const sessionId of sessionIds) {
      // Keep the export cursor of a pending session: it still needs the
      // sealed snapshot to detect events written while it was deferred.
      if (!pendingIds.has(sessionId)) await this.dropExportedSession(sessionId)
    }
    for (const [sessionId, held] of Object.entries(this.state.excludedCatalog ?? {})) {
      if (held?.workspaceKey === key) delete this.state.excludedCatalog[sessionId]
    }
    // Session-level leftovers (acks, archive records, cached thread ids) are
    // cleared as soon as the sessions are really gone, even when another live
    // session still defers the workspace record's final removal.
    await this.forgetPurgedSessionResiduals(purgedIds)
    // Legacy 1.0.2 detached records lost their state.export and sessions, so
    // purgedIds is empty when they are migrated. Sweep any ACK whose session no
    // longer exists locally, then persist the ACK removal before dropping the
    // last workspace record (a creator reopen may race this very next write).
    await this.pruneAckEntriesForMissingSessions()
    await this.writeAcks()
    await this.writeArchiveFile()

    record.detached = true
    record.detachedAt = new Date().toISOString()
    record.ownerClosedAt = keepExcluded ? null : document.closedAt
    record.detachPending = pending > 0
    if (pending > 0) record.purgePendingIds = [...pendingIds]
    else delete record.purgePendingIds
    delete record.closingPending
    if (pending > 0) {
      // Deferred live sessions: keep the seal snapshot, export cursor and the
      // closing hold. Otherwise a write arriving before the retry would slip
      // past isLateAfterClose and be lost when the session is finally deleted.
      record.closing = true
    } else {
      delete record.closing
      delete record.closingWaiting
      delete record.sealing
      delete record.sealedGeneration
      delete record.sealedSessions
      delete record.lateGeneration
    }
    if (keepExcluded) record.excluded = true
    else delete record.excluded
    if (record.provisional === true
      && typeof record.path === 'string'
      && isInside(record.path, this.workspaceRoot)) {
      try {
        // Non-recursive: a placeholder that somehow holds files is kept.
        await fsp.rmdir(record.path)
      } catch {
        // keep the directory; the sidebar entry is gone either way
      }
    }
    let workspaceUnregistered = workspaceId === undefined || registry === undefined
    if (registry && workspaceId !== undefined) {
      try {
        await registry.delete(workspaceId)
        workspaceUnregistered = true
      } catch (error) {
        this.log('warn', `could not unregister ${key}: ${error?.message ?? String(error)}`)
      }
    }
    if (workspaceUnregistered) delete record.workspaceId
    if (!workspaceUnregistered) record.detachPending = true
    await this.refreshRegistryHeaderIndex()
    for (const projectDir of projectDirs) await this.pruneEmptyProjectDir(projectDir)
    if (pending === 0 && workspaceUnregistered && !keepRecord && !keepExcluded) {
      // Fully cleaned: do not keep a detached path/title record. When the
      // creator later reopens the sync set this machine will rediscover the
      // open remote workspace as a brand-new participant and full-import it.
      delete this.state.workspaces[key]
      delete this.state.resumed[key]
      delete this.state.resumedSeen[key]
    }
    await this.writeWorkspaceFile()
    await this.persistState()
    this.log(
      'info',
      keepExcluded
        ? `workspace ${key} was excluded on this machine; removed ${removed} local session(s)`
          + (pending > 0 ? `, ${pending} busy session(s) deferred` : '')
        : `workspace ${key} was closed by ${document.ownerName}; removed ${removed} local session(s)`
        + (pending > 0 ? `, ${pending} busy session(s) deferred` : ', forgot the local workspace record entirely'),
    )
    return {
      removedSessions: removed,
      removedWorkspace: workspaceId !== undefined && workspaceUnregistered,
      pending,
    }
  }

  /** Drop per-session leftovers once a closed workspace's sessions are purged. */
  async forgetPurgedSessionResiduals(sessionIds) {
    if (sessionIds.size === 0) return
    const registry = this.registry()
    for (const sessionId of sessionIds) {
      for (const ackKey of Object.keys(this.acks ?? {})) {
        if (ackKey.endsWith(`/${sessionId}`)) {
          delete this.acks[ackKey]
          this.acksDirty = true
        }
      }
      delete this.state.sessionOrigins?.[sessionId]
      // Publish a newer unarchive LWW decision instead of only deleting our
      // records: a peer's older archived:true decision would otherwise be
      // applied again right after the session is re-imported.
      this.state.archiveRecords ??= {}
      this.state.archiveSeen ??= {}
      const previous = this.state.archiveRecords[sessionId]
      let at = Date.now()
      if (Number.isFinite(previous?.at) && previous.at >= at) at = previous.at + 1
      this.state.archiveRecords[sessionId] = { archived: false, at }
      let stillArchived = Array.isArray(registry?.archivedSessionIds)
        && registry.archivedSessionIds.includes(sessionId)
      if (stillArchived && typeof registry.unarchiveSession === 'function') {
        try {
          await registry.unarchiveSession(sessionId)
          stillArchived = Array.isArray(registry.archivedSessionIds)
            && registry.archivedSessionIds.includes(sessionId)
        } catch (error) {
          // Keep archiveSeen so the next syncArchiveState retries applying the
          // newer false record via the merged LWW state.
          this.log('warn', `could not unarchive purged session ${sessionId}: ${error?.message ?? String(error)}`)
        }
      }
      if (!stillArchived) delete this.state.archiveSeen[sessionId]
      if (typeof registry?.unpinSession === 'function') {
        try {
          await registry.unpinSession(sessionId)
        } catch (error) {
          this.log('warn', `could not unpin purged session ${sessionId}: ${error?.message ?? String(error)}`)
        }
      }
    }
  }

  /** Remove ACK entries whose session no longer exists locally (legacy purge). */
  async pruneAckEntriesForMissingSessions() {
    const persistence = this.service('sessionPersistence')
    if (!persistence || typeof persistence.list !== 'function') return 0
    let snapshots
    try {
      snapshots = await persistence.list()
    } catch {
      return 0
    }
    const existing = new Set()
    for (const snapshot of snapshots ?? []) {
      const id = snapshot?.header?.id
      if (typeof id === 'string') existing.add(id)
    }
    let removed = 0
    for (const ackKey of Object.keys(this.acks ?? {})) {
      const slash = ackKey.indexOf('/')
      const sessionId = slash < 0 ? ackKey : ackKey.slice(slash + 1)
      if (!existing.has(sessionId)) {
        delete this.acks[ackKey]
        removed += 1
      }
    }
    if (removed > 0) this.acksDirty = true
    return removed
  }

  /** Re-bind a detached workspace after its creator reopened the sync set. */
  async reviveDetachedWorkspace(key, reason = 'reopened by its creator') {
    const record = this.state.workspaces[key]
    if (record === undefined) return
    delete record.detached
    delete record.excluded
    delete record.detachPending
    delete record.detachedAt
    delete record.ownerClosedAt
    delete record.purgePendingIds
    delete record.excludedOpenedAt
    delete record.closing
    delete record.closingWaiting
    delete record.sealing
    delete record.sealedGeneration
    delete record.sealedSessions
    delete record.lateGeneration
    delete record.committedGeneration
    const registry = this.registry()
    const target = typeof record.path === 'string' ? record.path : undefined
    let revived
    if (registry && target !== undefined && await isDirectory(target)) {
      let workspace = registry.list().find(candidate => candidate.path === target)
      if (workspace === undefined) {
        try {
          workspace = await registry.create(target, record.title)
        } catch (error) {
          this.log('warn', `could not revive workspace ${key}: ${error?.message ?? String(error)}`)
        }
      }
      if (workspace !== undefined) {
        record.workspaceId = workspace.id
        record.path = workspace.path
        record.title = workspace.title
        revived = workspace
      }
    }
    await this.writeWorkspaceFile()
    await this.persistState()
    this.log(
      'info',
      revived === undefined
        ? `workspace ${key} was ${reason}; waiting for the first batch to recreate its directory`
        : `workspace ${key} was ${reason}; recreated at ${revived.path}`,
    )
  }

  /** Forget this machine's export cursors and batches for one workspace. */
  async resetWorkspaceExports(key) {
    const sessionIds = new Set()
    for (const [sessionId, entry] of Object.entries(this.state.export ?? {})) {
      if (entry?.workspaceKey === key) sessionIds.add(sessionId)
    }
    const persistence = this.service('sessionPersistence')
    if (persistence) {
      for (const snapshot of await persistence.list()) {
        const cwd = snapshot?.header?.cwd
        if (typeof cwd !== 'string') continue
        if (await this.keyForCwd(cwd) !== key) continue
        sessionIds.add(snapshot.header.id)
      }
    }
    for (const sessionId of sessionIds) {
      await this.dropExportedSession(sessionId)
      delete this.state.export[sessionId]
    }
    await this.persistState()
    return sessionIds.size
  }

  async adoptRemoteWorkspaces(registry, remote) {
    let changed = false
    const remoteList = remote ?? await this.remoteWorkspaces()
    for (const workspace of remoteList) {
      if (this.state.workspaces[workspace.key] !== undefined) continue
      // A closed set must not be re-adopted under a new key by a machine that
      // never had it; that is how a removed workspace would come back.
      if (workspace.closed === true) continue
      if (workspace.path === null || !await isDirectory(workspace.path)) {
        // The workspace record alone is enough to surface a remote set on a
        // new machine. Without a local directory, create the same placeholder
        // used when its first session arrives; otherwise an empty synced
        // workspace stays pending until a session exists or the user maps it.
        if (this.createMissingWorkspaces === true) {
          await this.ensureWorkspaceDir(workspace.key, workspace.path ?? undefined)
        }
        continue
      }
      const byPath = this.keyForPath(workspace.path)
      let local = registry.list().find(candidate => candidate.path === workspace.path)
      if (local === undefined && byPath !== undefined) {
        const record = this.state.workspaces[byPath]
        this.state.workspaces[workspace.key] = { ...record }
        changed = true
        continue
      }
      if (local === undefined) {
        try {
          local = await registry.create(workspace.path, workspace.title)
        } catch (error) {
          this.log('warn', `could not adopt workspace ${workspace.key}: ${error?.message ?? String(error)}`)
          continue
        }
      }
      this.state.workspaces[workspace.key] = {
        path: local.path,
        workspaceId: local.id,
        title: local.title,
        createdAt: typeof local.createdAt === 'string' ? local.createdAt : undefined,
      }
      changed = true
    }
    if (changed) {
      await this.writeWorkspaceFile()
      await this.persistState()
    }
  }

  async pendingWorkspaces() {
    const mapped = this.state.workspaces
    return (await this.remoteWorkspaces())
      .filter(workspace => workspace.closed !== true)
      .filter(workspace => mapped[workspace.key] === undefined)
      .filter(workspace => workspace.path === null || !this.keyForPath(workspace.path))
  }

  async keyForCwd(cwd) {
    const real = (await realpathOrNull(cwd)) ?? cwd
    let best = null
    for (const [key, record] of Object.entries(this.state.workspaces)) {
      if (record?.detached === true) continue
      if (record.path === real) return key
      if (isInside(real, record.path)) {
        if (best === null || record.path.length > best.path.length) best = { key, path: record.path }
      }
    }
    if (best !== null) return best.key
    // Only when no live workspace owns this cwd: a closed workspace being
    // purged may still have deferred live sessions; keep mapping their cwd to
    // the same key so their export cursor and closing hold stay intact.
    for (const [key, record] of Object.entries(this.state.workspaces)) {
      if (record?.detached !== true || record?.detachPending !== true) continue
      if (record.path === real) return key
      if (isInside(real, record.path)) {
        if (best === null || record.path.length > best.path.length) best = { key, path: record.path }
      }
    }
    return best?.key ?? `path:${cwd}`
  }

  async localPathForKey(key, fallbackCwd) {
    const record = this.state.workspaces[key]
    if (record !== undefined && await isDirectory(record.path)) return record.path
    if (key.startsWith('path:')) {
      const candidate = key.slice('path:'.length) || fallbackCwd
      const real = await realpathOrNull(candidate)
      if (real !== null && await isDirectory(real)) return real
    }
    return undefined
  }

  async workspaceTitleFor(key, remoteCwd) {
    const record = this.state.workspaces[key]
    if (typeof record?.title === 'string' && record.title !== '') return record.title
    let remote = this.remoteWorkspaceIndex.get(key)
    if (remote === undefined) {
      const list = await this.remoteWorkspaces()
      this.remoteWorkspaceIndex = new Map(list.map(workspace => [workspace.key, workspace]))
      remote = this.remoteWorkspaceIndex.get(key)
    }
    if (typeof remote?.title === 'string' && remote.title !== '') return remote.title
    if (typeof remoteCwd === 'string' && remoteCwd !== '') {
      const base = path.basename(remoteCwd)
      if (base !== '' && base !== path.sep) return base
    }
    return key
  }

  /**
   * Decide where an imported session should live. A mapped directory wins; when
   * the workspace has never been seen on this machine, a placeholder directory
   * is created under `workspaceRoot` so the session can be imported immediately
   * instead of waiting for a manual `/sync map`.
   */
  async resolveImportPath(key, fallbackCwd) {
    const mapped = await this.localPathForKey(key, fallbackCwd)
    if (mapped !== undefined) return mapped
    const record = this.state.workspaces[key]
    // A record that points at a real (non-provisional) directory which vanished
    // stays pending: recreating a user's deleted project folder would be surprising.
    if (record !== undefined && record.provisional !== true) return undefined
    return this.ensureWorkspaceDir(key, fallbackCwd)
  }

  async ensureWorkspaceDir(key, remoteCwd) {
    if (this.createMissingWorkspaces !== true) return undefined
    const registry = this.registry()
    if (!registry) return undefined

    const known = this.state.workspaces[key]
    if (known !== undefined && known.provisional === true) {
      // The placeholder was deleted; recreate the recorded path so the key keeps
      // addressing one location.
      try {
        await ensureDir(known.path)
        const real = (await realpathOrNull(known.path)) ?? known.path
        let workspace = registry.list().find(candidate => candidate.path === real)
        if (workspace === undefined) workspace = await registry.create(real, known.title)
        this.state.workspaces[key] = {
          ...known,
          path: workspace.path,
          workspaceId: workspace.id,
          title: workspace.title,
          provisional: true,
          createdAt: typeof workspace.createdAt === 'string' ? workspace.createdAt : known.createdAt,
        }
        await this.writeWorkspaceFile()
        await this.persistState()
        return workspace.path
      } catch (error) {
        this.log('warn', `could not recreate placeholder for ${key}: ${error?.message ?? String(error)}`)
        return undefined
      }
    }

    const title = await this.workspaceTitleFor(key, remoteCwd)
    const remoteBase = typeof remoteCwd === 'string' ? path.basename(remoteCwd) : ''
    const fallback = sanitizeFolderName(remoteBase, 'workspace')
    const base = sanitizeFolderName(title, fallback)
    const suffix = fingerprint(key).slice(0, 6)
    try {
      await ensureDir(this.workspaceRoot)
    } catch (error) {
      this.log('warn', `could not create workspace root ${this.workspaceRoot}: ${error?.message ?? String(error)}`)
      return undefined
    }
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const name = attempt === 0
        ? base
        : `${base}-${suffix}${attempt === 1 ? '' : `-${attempt}`}`
      const candidate = path.join(this.workspaceRoot, name)
      try {
        // Non-recursive: EEXIST means the name is already taken. Never adopt an
        // unrelated directory that happens to share the workspace title, since
        // the root also holds the user's real project folders.
        await fsp.mkdir(candidate)
      } catch (error) {
        if (error?.code === 'EEXIST' || error?.code === 'ENOTDIR') continue
        this.log('warn', `could not create ${candidate}: ${error?.message ?? String(error)}`)
        return undefined
      }
      const real = (await realpathOrNull(candidate)) ?? candidate
      const owner = this.keyForPath(real)
      if (owner !== undefined && owner !== key) {
        try {
          await fsp.rmdir(candidate)
        } catch {
          // ignore: the directory was just created and is empty
        }
        continue
      }
      let workspace = registry.list().find(candidateWorkspace => candidateWorkspace.path === real)
      if (workspace === undefined) {
        try {
          workspace = await registry.create(real, title)
        } catch (error) {
          this.log('warn', `could not register workspace ${real}: ${error?.message ?? String(error)}`)
          try {
            await fsp.rmdir(candidate)
          } catch {
            // ignore: leave the empty directory rather than fail the import twice
          }
          return undefined
        }
      }
      this.state.workspaces[key] = {
        ...(this.state.workspaces[key] ?? {}),
        path: workspace.path,
        workspaceId: workspace.id,
        title: workspace.title,
        provisional: true,
        createdAt: typeof workspace.createdAt === 'string' ? workspace.createdAt : undefined,
      }
      await this.writeWorkspaceFile()
      await this.persistState()
      this.log('info', `created placeholder workspace ${key} at ${workspace.path}`)
      return workspace.path
    }
    this.log('warn', `no free directory under ${this.workspaceRoot} for ${key}`)
    return undefined
  }

  /* ------------------------------------------------------------------ */
  /* import                                                             */
  /* ------------------------------------------------------------------ */

  /**
   * Read every currently available batch of one remote session into a full
   * mapped log. Conflict resolution needs the whole remote branch, not only
   * the batch where the comparison stopped. A missing batch or an incomplete
   * tail means "try again on the next pass" — never split a half-known branch.
   */
  async readRemoteBranch(entry, localPath, localEvents) {
    // GC keeps only the unacknowledged tail, so the first surviving batch can
    // start well after seq 0. Everything before it was already verified equal
    // to the local log by an earlier pass; use that shared prefix as the base.
    const firstFrom = entry.batches[0]?.fromSeq ?? 0
    if (firstFrom > localEvents.length) {
      return { events: [], expectedSeq: firstFrom, complete: false }
    }
    const events = localEvents.slice(0, firstFrom)
    let expectedSeq = 0
    let gap = false
    for (const batch of entry.batches) {
      const { meta, events: raw } = await this.readBatch(batch)
      if (Number.isFinite(meta.localEndSeq)) expectedSeq = Math.max(expectedSeq, meta.localEndSeq)
      expectedSeq = Math.max(expectedSeq, batch.toSeq)
      if (batch.fromSeq > events.length) {
        gap = true
        continue
      }
      if (batch.toSeq <= events.length) continue
      const mapped = this.mapEvents(raw, meta.originCwd, localPath)
      const start = Math.max(batch.fromSeq, events.length) - batch.fromSeq
      events.push(...mapped.slice(start))
    }
    return { events, expectedSeq, complete: !gap && events.length >= expectedSeq }
  }

  /**
   * Publish the branch that lost the deterministic tie as its own session.
   * The id is derived from the original id and the branch prefix at the first
   * divergence, so every machine independently computes the same identity.
   */
  async ensureConflictFork(forkId, header, inheritedEventCount, events, localPath) {
    const persistence = this.service('sessionPersistence')
    const existing = await persistence.stat(forkId)
    if (existing !== undefined) {
      // A previous attempt may have died after creating an empty/partial fork.
      // Compare its stored prefix with the branch and append only what is
      // missing; never rewrite or delete an existing (possibly already used)
      // fork.
      if (!Number.isFinite(existing.eventCount) || existing.eventCount >= events.length) {
        return { created: false }
      }
      let reader
      let prefix
      try {
        reader = await persistence.open(forkId, 'read')
        prefix = (await reader.read(0)).events
      } finally {
        if (reader !== undefined) await reader.close()
      }
      if (prefix.length !== existing.eventCount
        || canonicalJson(prefix) !== canonicalJson(events.slice(0, prefix.length))) {
        throw new Error(`conflict fork ${forkId} exists with a different history`)
      }
      let writer
      try {
        writer = await persistence.open(forkId, 'write')
        for (const chunk of chunksOf(events.slice(prefix.length))) await writer.append(chunk)
        await writer.flush()
      } finally {
        if (writer !== undefined) await writer.close()
      }
      this.localSeqById.set(forkId, events.length)
      await this.attachToWorkspace(forkId, localPath)
      return { created: false }
    }

    const forkHeader = { ...header, id: forkId }
    const options = forkHeader.isSeeded === true
      ? { inheritedEventCount: inheritedEventCount ?? 0 }
      : undefined
    let handle
    let createdNow = false
    try {
      handle = await persistence.create(forkHeader, options)
      createdNow = true
      for (const chunk of chunksOf(events)) await handle.append(chunk)
      await handle.flush()
    } catch (error) {
      if (createdNow) {
        try {
          await handle.close()
        } catch {
          // ignore: the handle may already be unusable after the failure
        }
        handle = undefined
        await this.removeLocalSession(forkId)
      }
      throw error
    } finally {
      if (handle !== undefined) {
        try {
          await handle.close()
        } catch (error) {
          this.log('warn', `close conflict fork ${forkId} failed: ${error?.message ?? String(error)}`)
        }
      }
    }
    this.localSeqById.set(forkId, events.length)
    delete this.state.export[forkId]
    await this.attachToWorkspace(forkId, localPath)
    return { created: true }
  }

  /**
   * Resolve a divergent log without asking the user. Of the two branches, the
   * lexicographically smaller branch fingerprint keeps the original session
   * id; the other is cloned as a normal session whose id is derived from the
   * same fingerprint. Both machines compute the same answer. If the local
   * branch loses, its log is first cloned to the fork id, then the original id
   * is rebuilt from the winning log. Nothing from either side is dropped.
   */
  async resolveSessionConflict({ sessionId, entry, localEvents, localHeader, inheritedEventCount, localPath }) {
    const remote = await this.readRemoteBranch(entry, localPath, localEvents)
    if (!remote.complete) return { resolved: false, reason: 'incomplete-remote-branch' }
    const remoteEvents = remote.events
    const shared = Math.min(localEvents.length, remoteEvents.length)
    let divergence = -1
    for (let index = 0; index < shared; index += 1) {
      if (canonicalJson(localEvents[index]) !== canonicalJson(remoteEvents[index])) {
        divergence = index
        break
      }
    }
    if (divergence < 0) return { resolved: false, reason: 'no-divergence' }

    const localKey = conflictBranchKey(localEvents, divergence)
    const remoteKey = conflictBranchKey(remoteEvents, divergence)
    if (localKey === remoteKey) return { resolved: false, reason: 'fingerprint-collision' }
    const localWins = localKey < remoteKey
    const forkKey = localWins ? remoteKey : localKey
    const forkId = conflictForkId(sessionId, forkKey)
    // A fork belongs to the same user-facing thread as the session it came
    // from. The thread id is only metadata for display/grouping; it does not
    // decide which branch keeps the original sessionId.
    this.rememberThread(forkId, this.threadOf(sessionId))

    if (localWins) {
      await this.ensureConflictFork(forkId, localHeader, inheritedEventCount, remoteEvents, localPath)
      this.localSeqById.set(sessionId, localEvents.length)
      this.partialSessions.delete(sessionId)
      this.partialCache.delete(sessionId)
      this.acknowledgeImport(entry.device, sessionId, remoteEvents.length)
      await this.clearConflictRecords(sessionId)
      return {
        resolved: true,
        replaced: false,
        localSeq: localEvents.length,
        imported: 0,
        forkIds: [forkId],
        changed: [forkId],
      }
    }

    // The local branch loses the tie: preserve it under its fork id first, so
    // the original id can be rebuilt from the winning branch without losing
    // the local history.
    await this.ensureConflictFork(forkId, localHeader, inheritedEventCount, localEvents, localPath)
    if (!(await this.removeLocalSession(sessionId))) {
      throw new Error(`could not replace conflicting session ${sessionId}`)
    }
    const persistence = this.service('sessionPersistence')
    const options = localHeader.isSeeded === true
      ? { inheritedEventCount: inheritedEventCount ?? 0 }
      : undefined
    let handle
    try {
      handle = await persistence.create(localHeader, options)
      for (const chunk of chunksOf(remoteEvents)) await handle.append(chunk)
      await handle.flush()
    } catch (error) {
      if (handle !== undefined) {
        try {
          await handle.close()
        } catch {
          // ignore: the handle may already be unusable after the failure
        }
        handle = undefined
      }
      await this.removeLocalSession(sessionId)
      // Keep the losing branch usable under its original id so the next pass
      // can retry; the fork id already holds the same history as a backup.
      try {
        let restore
        try {
          restore = await persistence.create(localHeader, options)
          for (const chunk of chunksOf(localEvents)) await restore.append(chunk)
          await restore.flush()
        } finally {
          if (restore !== undefined) await restore.close()
        }
        await this.attachToWorkspace(sessionId, localPath)
      } catch (restoreError) {
        this.log('warn', `could not restore ${sessionId} after a failed fork: ${restoreError?.message ?? String(restoreError)}`)
      }
      throw error
    } finally {
      if (handle !== undefined) {
        try {
          await handle.close()
        } catch (error) {
          this.log('warn', `close restored session ${sessionId} failed: ${error?.message ?? String(error)}`)
        }
      }
    }
    // We just replaced this id's contents; every old batch exported under the
    // losing branch must disappear, and the winning branch is uploaded afresh.
    delete this.state.export[sessionId]
    try {
      await this.dropExportedSession(sessionId)
    } catch (error) {
      this.log('warn', `could not drop losing conflict batches for ${sessionId}: ${error?.message ?? String(error)}`)
    }
    // Removing the old copy (and emitting api-session/removed) also detached
    // it from the workspace; the rebuilt canonical session must be visible
    // exactly where the original was.
    await this.attachToWorkspace(sessionId, localPath)
    this.localSeqById.set(sessionId, remoteEvents.length)
    this.partialSessions.delete(sessionId)
    this.partialCache.delete(sessionId)
    this.acknowledgeImport(entry.device, sessionId, remoteEvents.length)
    await this.clearConflictRecords(sessionId)
    return {
      resolved: true,
      replaced: true,
      localSeq: remoteEvents.length,
      imported: remoteEvents.length,
      forkIds: [forkId],
      changed: [forkId, sessionId],
    }
  }

  acknowledgeImport(deviceId, sessionId, seq) {
    const key = `${deviceId}/${sessionId}`
    if (seq > (this.acks[key] ?? 0)) {
      this.acks[key] = seq
      this.acksDirty = true
    }
  }

  isLive(sessionId) {
    const agents = this.service('agents')
    if (agents && typeof agents.get === 'function' && agents.get(sessionId)) return true
    const sessions = this.service('sessions')
    if (sessions && typeof sessions.get === 'function' && sessions.get(sessionId)) return true
    return false
  }

  async scanRemote() {
    const outRoot = this.incrementsDir
    // Only read increments from devices that announced this exact plugin
    // version. A new device's batch can arrive before its device record
    // (iCloud does not order files), so an unknown directory is skipped.
    const peers = await this.remoteDevices()
    const allowed = new Set(
      peers
        .filter(peer => peer.protocolVersion === this.protocolVersion)
        .map(peer => safeSegment(peer.id)),
    )
    const peerNames = new Map(peers.map(peer => [peer.id, peer.name]))
    const result = []
    for (const deviceEntry of await listDirents(outRoot)) {
      if (!deviceEntry.isDirectory() || deviceEntry.name === this.me) continue
      const deviceId = deviceEntry.name
      if (!allowed.has(deviceId)) continue
      const deviceDir = path.join(outRoot, deviceId)
      for (const sessionEntry of await listDirents(deviceDir)) {
        if (!sessionEntry.isDirectory()) continue
        const sessionDir = path.join(deviceDir, sessionEntry.name)
        const batches = []
        for (const fileEntry of await listDirents(sessionDir)) {
          if (!fileEntry.isFile()) continue
          const parsed = parseBatchName(fileEntry.name)
          if (parsed === undefined) continue
          batches.push({ ...parsed, file: path.join(sessionDir, fileEntry.name) })
        }
        if (batches.length === 0) continue
        batches.sort((left, right) => left.fromSeq - right.fromSeq)
        result.push({
          device: deviceId,
          deviceName: peerNames.get(deviceId) ?? deviceId,
          sessionId: decodeURIComponent(sessionEntry.name),
          batches,
        })
      }
    }
    result.sort((left, right) => left.sessionId.localeCompare(right.sessionId))
    return result
  }

  /** Session tombstones published by peers' catalogs. */
  async remoteSessionRemovals() {
    const peers = await this.syncPeers()
    const removed = new Map()
    for (const peer of peers) {
      const document = await readJson(this.catalogFile(peer.id), undefined)
      if (this.documentVersionIssue(document) !== undefined) continue
      const entries = document?.removed
      if (entries === null || entries === undefined || typeof entries !== 'object') continue
      for (const [sessionId, entry] of Object.entries(entries)) {
        if (typeof sessionId !== 'string' || sessionId === '') continue
        const at = typeof entry?.at === 'string' ? entry.at : ''
        const previous = removed.get(sessionId)
        if (previous !== undefined && previous.at >= at) continue
        removed.set(sessionId, {
          at,
          workspaceKey: typeof entry?.workspaceKey === 'string' ? entry.workspaceKey : undefined,
          source: peer.id,
        })
      }
    }
    return removed
  }

  /**
   * A peer moved a session into a workspace without sync. Drop this machine's
   * shared copy too; a live session is kept until it closes and retried on the
   * next pass. A session this machine itself removed locally is never deleted
   * here: its copy is the local-only original.
   */
  async applyRemoteSessionRemovals(removed) {
    if (!(removed instanceof Map) || removed.size === 0) return { removed: 0, deferred: 0 }
    const persistence = this.service('sessionPersistence')
    const purged = new Set()
    let deferred = 0
    for (const sessionId of removed.keys()) {
      if (this.state.sessionRemovals?.[sessionId] !== undefined) continue
      if (this.isLive(sessionId)) {
        deferred += 1
        continue
      }
      let existed = false
      if (persistence) {
        try {
          existed = (await persistence.stat(sessionId)) !== undefined
        } catch {
          existed = true
        }
      }
      if (existed && !(await this.removeLocalSession(sessionId))) {
        deferred += 1
        continue
      }
      delete this.state.export[sessionId]
      delete this.state.excludedCatalog[sessionId]
      delete this.state.threads?.[sessionId]
      this.localSeqById.delete(sessionId)
      this.partialSessions.delete(sessionId)
      this.partialCache.delete(sessionId)
      await this.dropExportedSession(sessionId)
      purged.add(sessionId)
    }
    if (purged.size > 0) {
      await this.forgetPurgedSessionResiduals(purged)
      await this.pruneAckEntriesForMissingSessions()
      await this.writeAcks()
      await this.writeArchiveFile()
      this.log('info', `removed ${purged.size} session(s) another device took out of the shared set`)
    }
    return { removed: purged.size, deferred }
  }

  async readBatch(batch) {
    const buffer = await fsp.readFile(batch.file)
    const parsed = unpackBatch(buffer)
    const issue = this.documentVersionIssue(parsed.meta)
    if (issue !== undefined) {
      throw new NewerPluginDataError(batch.file, issue.protocolVersion, parsed.meta?.pluginVersion)
    }
    return parsed
  }

  async importSessions({ budgetMs = 0 } = {}) {
    const persistence = this.service('sessionPersistence')
    if (!persistence) return { imported: 0, created: 0, scanned: 0, pending: 0, conflicts: 0, autoForked: 0, skipped: 0, excluded: 0 }
    await this.refreshLifecycleIndex()
    const remote = await this.scanRemote()
    // A session moved into a workspace without sync stays local to the machine
    // that moved it. Its catalog tombstone removes stale copies on peers and
    // keeps them from re-importing the same session from another producer.
    this.remoteRemovalIndex = await this.remoteSessionRemovals()
    await this.applyRemoteSessionRemovals(this.remoteRemovalIndex)
    const suppressed = new Set([
      ...this.remoteRemovalIndex.keys(),
      ...Object.keys(this.state.sessionRemovals ?? {}),
    ])
    const started = Date.now()
    let imported = 0
    let created = 0
    let skipped = 0
    let pending = 0
    let conflicts = 0
    let autoForked = 0
    let excluded = 0
    const changedSessions = new Set()
    this.pendingKeys.clear()
    this.conflictSessions.clear()
    this.lastImportError = null

    for (const entry of remote) {
      if (budgetMs > 0 && Date.now() - started > budgetMs) {
        pending += 1
        continue
      }
      if (suppressed.has(entry.sessionId)) continue
      try {
        const outcome = await this.importSession(entry)
        imported += outcome.imported
        created += outcome.created ? 1 : 0
        if (outcome.created || outcome.imported > 0) changedSessions.add(entry.sessionId)
        for (const changedId of outcome.changed ?? []) changedSessions.add(changedId)
        if (outcome.autoForked) autoForked += 1
        if (outcome.pending) pending += 1
        if (outcome.conflict) {
          conflicts += 1
          this.conflictSessions.add(entry.sessionId)
        }
        if (outcome.excluded) excluded += 1
      } catch (error) {
        if (error?.code === 'NEWER_PLUGIN_DATA') {
          this.requestUpdateForVersion(error.pluginVersion)
          throw error
        }
        skipped += 1
        this.lastImportError = `${entry.sessionId}: ${error?.message ?? String(error)}`
        this.log('warn', `import ${entry.sessionId} failed: ${this.lastImportError}`)
      }
    }
    await this.writeAcks()
    await this.notifySessions(changedSessions)
    this.lastReport.inbound = {
      scanned: remote.length,
      imported,
      created,
      pending,
      conflicts,
      autoForked,
      skipped,
      excluded,
    }
    return this.lastReport.inbound
  }

  async importSession(entry) {
    const persistence = this.service('sessionPersistence')
    const sessionId = entry.sessionId
    if (this.isLive(sessionId)) return { imported: 0, created: false, pending: 0, skipped: true }

    const snapshot = await persistence.stat(sessionId)
    let header
    let localPath
    let workspaceKey
    let inheritedEventCount
    let incomingThreadId

    if (snapshot === undefined) {
      const first = entry.batches[0]
      if (first.fromSeq !== 0) return { imported: 0, created: false, pending: 1, missingPrefix: true }
      const { meta } = await this.readBatch(first)
      if (meta?.header === undefined || typeof meta.header.cwd !== 'string') {
        return { imported: 0, created: false, pending: 1, malformed: true }
      }
      workspaceKey = typeof meta.workspaceKey === 'string' ? meta.workspaceKey : `path:${meta.header.cwd}`
      if (this.isWorkspaceInactive(workspaceKey) || this.isWorkspaceClosed(workspaceKey)) {
        // Do not import and do not acknowledge: the producer keeps the batches
        // so a later re-include can catch up instead of losing the prefix.
        return { imported: 0, created: false, pending: 0, excluded: true }
      }
      localPath = await this.resolveImportPath(workspaceKey, meta.originCwd ?? meta.header.cwd)
      if (localPath === undefined) {
        this.pendingKeys.add(workspaceKey)
        return { imported: 0, created: false, pending: 1, unmapped: workspaceKey }
      }
      if (meta.header.isSeeded === true && typeof meta.inheritedEventCount !== 'number') {
        return { imported: 0, created: false, pending: 1, malformed: true }
      }
      header = logicalHeader(meta.header, localPath)
      inheritedEventCount = meta.inheritedEventCount
      incomingThreadId = typeof meta.threadId === 'string' && meta.threadId !== ''
        ? meta.threadId
        : sessionId
    } else {
      localPath = snapshot.header.cwd
      workspaceKey = await this.keyForCwd(localPath)
      if (this.isWorkspaceInactive(workspaceKey) || this.isWorkspaceClosed(workspaceKey)) {
        return { imported: 0, created: false, pending: 0, excluded: true }
      }
    }

    let handle
    let createdNow = false
    let beforeSeq = 0
    let currentSeq = 0
    let expectedSeq = 0
    let localEvents = []
    let conflict = false
    try {
      if (snapshot === undefined) {
        const options = header.isSeeded === true
          ? { inheritedEventCount: inheritedEventCount ?? 0 }
          : undefined
        handle = await persistence.create(header, options)
        createdNow = true
      } else {
        handle = await persistence.open(sessionId, 'write')
        const read = await handle.read(0)
        localEvents = read.events
        currentSeq = localEvents.length
        beforeSeq = currentSeq
        if (workspaceKey === undefined) workspaceKey = await this.keyForCwd(snapshot.header.cwd)
      }

      // ACK only what this source's batches actually proved. Starting at the
      // local event count would let a device that is ahead acknowledge a peer
      // past the divergence point; the peer would then GC the very batch that
      // reveals the conflict before anyone could preserve its branch.
      let verifiedSeq = 0
      for (const batch of entry.batches) {
        if (batch.fromSeq > currentSeq) break
        const { meta, events } = await this.readBatch(batch)
        if (events.length === 0) continue
        if (Number.isFinite(meta.localEndSeq)) expectedSeq = Math.max(expectedSeq, meta.localEndSeq)
        const originCwd = typeof meta.originCwd === 'string' ? meta.originCwd : undefined
        const mapped = this.mapEvents(events, originCwd, localPath)
        const overlapLength = Math.min(currentSeq - batch.fromSeq, mapped.length)
        if (overlapLength > 0) {
          const localSlice = localEvents.slice(batch.fromSeq, batch.fromSeq + overlapLength)
          const remoteSlice = mapped.slice(0, overlapLength)
          if (canonicalJson(localSlice) !== canonicalJson(remoteSlice)) {
            conflict = true
            verifiedSeq = Math.min(verifiedSeq, batch.fromSeq)
            break
          }
        }
        if (batch.toSeq <= currentSeq) {
          verifiedSeq = Math.max(verifiedSeq, batch.toSeq)
          continue
        }
        if (batch.fromSeq === currentSeq) {
          for (const chunk of chunksOf(mapped)) await handle.append(chunk)
          localEvents = localEvents.concat(mapped)
          currentSeq += mapped.length
          verifiedSeq = currentSeq
          continue
        }
        const rest = mapped.slice(overlapLength)
        for (const chunk of chunksOf(rest)) await handle.append(chunk)
        localEvents = localEvents.concat(rest)
        currentSeq += rest.length
        verifiedSeq = currentSeq
      }

      if (conflict && !this.isWorkspaceClosing(workspaceKey)) {
        // Divide the two histories into ordinary sessions instead of leaving
        // a conflict that needs manual attention. This only runs after the
        // read handle has been closed: the losing local branch is about to be
        // cloned under a new id and the original id rebuilt from the winner.
        const inherited = handle.inheritedEventCount
        await handle.flush()
        await handle.close()
        handle = undefined
        let resolution
        try {
          resolution = await this.resolveSessionConflict({
            sessionId,
            entry,
            localEvents,
            localHeader: snapshot.header,
            inheritedEventCount: inherited,
            localPath,
          })
        } catch (error) {
          this.log('warn', `conflict auto-fork ${sessionId} failed: ${error?.message ?? String(error)}`)
          resolution = undefined
        }
        if (resolution?.resolved) {
          this.localSeqById.set(sessionId, resolution.localSeq)
          return {
            imported: resolution.imported,
            created: false,
            conflict: false,
            autoForked: true,
            changed: resolution.changed,
          }
        }
        // Cannot split yet (normally a branch whose remaining batches have
        // not arrived). Reopen the unchanged local session and fall back to
        // the visible conflict state, which will be retried next pass.
        handle = await persistence.open(sessionId, 'write')
      }

      await handle.flush()
      this.localSeqById.set(sessionId, currentSeq)
      if (!conflict && expectedSeq > currentSeq) {
        this.partialSessions.set(sessionId, {
          sessionId,
          localSeq: currentSeq,
          expectedSeq,
          source: entry.device,
          reason: 'batch',
        })
        this.partialCache.add(sessionId)
      } else if (!conflict) {
        this.partialSessions.delete(sessionId)
        this.partialCache.delete(sessionId)
      }

      if (conflict) {
        await this.writeConflict({
          sessionId,
          source: entry.device,
          localSeq: currentSeq,
          batches: entry.batches.map(batch => ({ fromSeq: batch.fromSeq, toSeq: batch.toSeq })),
        })
      }

      const key = `${entry.device}/${sessionId}`
      const previous = this.acks[key] ?? 0
      if (verifiedSeq > previous) {
        this.acks[key] = verifiedSeq
        this.acksDirty = true
      }

      if (createdNow) {
        this.state.export[sessionId] = {
          seq: currentSeq,
          sizeBytes: (await persistence.stat(sessionId))?.sizeBytes ?? 0,
          workspaceKey,
        }
        await this.attachToWorkspace(sessionId, localPath)
        if (incomingThreadId !== undefined) this.rememberThread(sessionId, incomingThreadId)
      }
      if (createdNow || currentSeq > beforeSeq) {
        this.state.sessionOrigins ??= {}
        this.state.sessionOrigins[sessionId] = {
          deviceId: entry.device,
          deviceName: typeof entry.deviceName === 'string' && entry.deviceName !== ''
            ? entry.deviceName
            : entry.device,
          at: new Date().toISOString(),
        }
      }
      if (createdNow || currentSeq > beforeSeq) {
        await this.seedProjectionTitle(sessionId, {
          header: createdNow ? header : snapshot.header,
          inheritedEventCount: handle.inheritedEventCount,
          events: localEvents,
          eventCount: currentSeq,
        })
      }

      return {
        imported: currentSeq - beforeSeq,
        created: createdNow,
        conflict,
      }
    } catch (error) {
      if (createdNow) {
        if (handle !== undefined) {
          try {
            await handle.close()
          } catch {
            // ignore: the handle may already be unusable after the failure
          }
          handle = undefined
        }
        await this.discardLocalSession(sessionId)
      }
      throw error
    } finally {
      if (handle !== undefined) {
        try {
          await handle.close()
        } catch (error) {
          this.log('warn', `close ${sessionId} failed: ${error?.message ?? String(error)}`)
        }
      }
    }
  }

  /** Remove a partially written imported session so a later sync can retry it cleanly. */
  async discardLocalSession(sessionId) {
    try {
      if (await this.removeLocalSession(sessionId)) {
        this.log('info', `discarded partial import ${sessionId}`)
      }
    } catch (error) {
      this.log('warn', `could not discard ${sessionId}: ${error?.message ?? String(error)}`)
    }
  }

  /**
   * Rewrite recorded working-directory transitions so imported history stays on
   * this machine's path. A session may have changed its directory many times;
   * the remote absolute paths are meaningless here, so every transition settles
   * on the mapped local workspace directory.
   */
  mapEvents(events, originCwd, localCwd) {
    if (typeof localCwd !== 'string') return events
    return events.map(event => {
      if (event?.type !== 'working-directory/change') return event
      if (event.data?.cwd === localCwd) return event
      return { ...event, data: { ...event.data, cwd: localCwd } }
    })
  }

  async attachToWorkspace(sessionId, cwd) {
    const registry = this.registry()
    if (!registry) return false
    const real = (await realpathOrNull(cwd)) ?? cwd
    const workspace = registry.list().find(candidate => candidate.path === real)
    if (workspace === undefined) return false
    try {
      await workspace.attachSession(sessionId)
      return true
    } catch (error) {
      this.log('warn', `attach ${sessionId} failed: ${error?.message ?? String(error)}`)
      return false
    }
  }

  /** Tell a connected Client about sessions that just appeared or grew through import. */
  async notifySessions(sessionIds) {
    if (sessionIds.size === 0) return
    const controller = this.service('sessionController')
    if (controller === undefined || typeof controller.list !== 'function') return
    try {
      const value = await controller.list({}, new AbortController().signal)
      for (const item of value?.items ?? []) {
        if (!sessionIds.has(item.sessionId)) continue
        try {
          this.ctx.emit('api-session/added', item)
        } catch (error) {
          this.log('warn', `could not announce ${item.sessionId}: ${error?.message ?? String(error)}`)
        }
      }
    } catch (error) {
      this.log('warn', `could not refresh session list: ${error?.message ?? String(error)}`)
    }
  }

  async writeConflict(detail) {
    const file = path.join(
      this.syncDir,
      'meta',
      'conflicts',
      `${safeSegment(detail.source)}-${safeSegment(detail.sessionId)}-${Date.now()}.json`,
    )
    await writeJsonAtomic(file, {
      v: FORMAT_VERSION,
      pluginVersion: this.pluginVersion,
      protocolVersion: this.protocolVersion,
      deviceId: this.me,
      at: new Date().toISOString(),
      ...detail,
    })
  }

  /**
   * Once a session has been split automatically, its old warning records no
   * longer describe anything actionable. Remove only records that name this
   * session; unresolved conflicts for other sessions keep their records.
   */
  async clearConflictRecords(sessionId) {
    const directory = path.join(this.syncDir, 'meta', 'conflicts')
    try {
      for (const entry of await listDirents(directory)) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue
        try {
          const document = await readJson(path.join(directory, entry.name), undefined)
          if (document?.sessionId !== sessionId) continue
          await fsp.unlink(path.join(directory, entry.name))
        } catch (error) {
          this.log('warn', `could not clear conflict record ${entry.name}: ${error?.message ?? String(error)}`)
        }
      }
    } catch (error) {
      this.log('warn', `could not scan conflict records: ${error?.message ?? String(error)}`)
    }
  }

  async writeAcks() {
    if (!this.acksDirty) return
    await writeJsonAtomic(this.myAckFile(), {
      v: FORMAT_VERSION,
      pluginVersion: this.pluginVersion,
      protocolVersion: this.protocolVersion,
      deviceId: this.me,
      updatedAt: new Date().toISOString(),
      acks: this.acks,
    })
    this.acksDirty = false
  }

  /* ------------------------------------------------------------------ */
  /* export                                                             */
  /* ------------------------------------------------------------------ */

  /** Remove this device's exported batches for one session (before a full re-export). */
  async dropExportedSession(sessionId) {
    const directory = path.join(this.incrementsDir, safeSegment(this.me), safeSegment(sessionId))
    for (const entry of await listDirents(directory)) {
      if (!entry.isFile() || parseBatchName(entry.name) === undefined) continue
      try {
        await fsp.unlink(path.join(directory, entry.name))
      } catch (error) {
        this.log('warn', `could not remove stale batch ${entry.name}: ${error?.message ?? String(error)}`)
      }
    }
  }

  /** Record that a previously shared session is now local to this machine. */
  noteSessionRemoval(sessionId, workspaceKey, seq) {
    this.state.sessionRemovals ??= {}
    const previous = this.state.sessionRemovals[sessionId]
    const sameWorkspace = previous?.workspaceKey === workspaceKey
    const previousSeq = previous?.seq
    if (previous !== undefined
      && sameWorkspace
      && (!Number.isFinite(seq) || !Number.isFinite(previousSeq) || seq <= previousSeq)) return
    const previousAt = typeof previous?.at === 'string' ? previous.at : ''
    const at = new Date().toISOString()
    this.state.sessionRemovals[sessionId] = {
      at: at > previousAt ? at : previousAt,
      workspaceKey: typeof workspaceKey === 'string' ? workspaceKey : undefined,
      seq: Number.isFinite(seq) ? seq : undefined,
    }
  }

  async exportSessions() {
    const persistence = this.service('sessionPersistence')
    if (!persistence) return { skipped: 'no-persistence' }
    const peers = await this.syncPeers()
    const activePeers = peers.filter(peer => !this.isDeviceDormant(peer))
    // Forget dormant peers from knownPeers BEFORE any export work. Otherwise a
    // pass with a failed session would keep them known, while GC in the same
    // pass may already reclaim their batches; their return would then never
    // trigger the full re-send and they would stay permanently behind.
    const activeIds = new Set(activePeers.map(peer => peer.id))
    if (this.state.knownPeers.some(id => !activeIds.has(id))) {
      this.state.knownPeers = this.state.knownPeers.filter(id => activeIds.has(id))
    }
    const newPeers = activePeers.filter(peer => !this.state.knownPeers.includes(peer.id))
    const forceFull = newPeers.length > 0 && this.state.gcRemoved > 0
    // A peer that re-included a workspace may have reclaimed our batches there
    // while it was excluded, so its full history is sent again.
    const exclusions = await this.remoteExclusions()
    const resendKeys = new Set()
    const latestResumed = new Map()
    for (const document of exclusions.values()) {
      for (const [key, stamp] of Object.entries(document.resumed ?? {})) {
        if (typeof key !== 'string' || key === '' || typeof stamp !== 'string') continue
        const seen = this.state.resumedSeen[key]
        if (seen !== undefined && stamp <= seen) continue
        resendKeys.add(key)
        const current = latestResumed.get(key)
        if (current === undefined || stamp > current) latestResumed.set(key, stamp)
      }
    }
    const outRoot = path.join(this.incrementsDir, safeSegment(this.me))
    let sessions = 0
    let events = 0
    let bytes = 0
    let failures = 0
    let excluded = 0

    for (const snapshot of await persistence.list()) {
      const sessionId = snapshot.header.id
      const previous = this.state.export[sessionId]
      const entry = previous ?? { seq: 0, sizeBytes: -1, workspaceKey: undefined }
      const mappedKey = typeof snapshot.header.cwd === 'string'
        ? await this.keyForCwd(snapshot.header.cwd)
        : entry.workspaceKey
      const removedLocally = this.state.sessionRemovals?.[sessionId] !== undefined
      const lifecycle = this.lifecycleIndex.get(mappedKey)
      if ((lifecycle?.state === 'closing' || lifecycle?.state === 'committing') && lifecycle.owner === this.me) {
        // The creator stops exporting while draining. A peer keeps exporting
        // until the close is final: its seal is refreshed each pass, so events
        // written after an earlier seal still reach the creator before closed.
        continue
      }
      if (this.remoteRemovalIndex?.has(sessionId)) {
        // Another device moved this session into a workspace without sync.
        // Stop exporting it here too; the import pass removes the local copy,
        // or retries after a live session closes.
        delete this.state.export[sessionId]
        await this.dropExportedSession(sessionId)
        continue
      }
      if (this.isWorkspaceInactive(mappedKey) || this.isWorkspaceClosed(mappedKey)) {
        // Exclusion is per machine: drop any queued batches and the export
        // cursor so a later re-include sends the whole history again. Keep the
        // last seq in the catalog so peers can still see they are behind.
        // A workspace closed by its creator was removed locally, so it must
        // not leave a catalog entry behind either.
        const record = this.state.workspaces[mappedKey]
        const held = this.state.excludedCatalog?.[sessionId]
        const changedWorkspace = (typeof previous?.workspaceKey === 'string' && previous.workspaceKey !== mappedKey)
          || (typeof held?.workspaceKey === 'string' && held.workspaceKey !== mappedKey)
        // A session that was in the shared set and is now in a workspace that
        // is not synced must not linger on peers. The never-enabled check also
        // catches sessions moved before this version tracked the old key.
        if ((previous !== undefined || held !== undefined)
          && (changedWorkspace || record?.notEnabled === true)) {
          this.noteSessionRemoval(sessionId, mappedKey, previous?.seq ?? held?.seq)
        }
        if (previous !== undefined && !this.state.workspaces[mappedKey]?.detached) {
          this.state.excludedCatalog[sessionId] = {
            seq: Number.isFinite(previous.seq) ? previous.seq : 0,
            workspaceKey: mappedKey,
          }
          delete this.state.export[sessionId]
        }
        await this.dropExportedSession(sessionId)
        excluded += 1
        continue
      }
      // A session can be attached to another workspace after it was exported once
      // (workspace migration). The cached key is stale then, so the whole session is
      // re-exported under its new key; otherwise peers create it in the old workspace.
      const rebind = !forceFull
        && typeof entry.workspaceKey === 'string'
        && mappedKey !== entry.workspaceKey
      const resend = !forceFull && !rebind && resendKeys.has(mappedKey)
      if (
        !forceFull
        && !rebind
        && !removedLocally
        && !resend
        && entry.seq > 0
        && typeof snapshot.sizeBytes === 'number'
        && entry.sizeBytes === snapshot.sizeBytes
      ) continue

      if (removedLocally) {
        // The session moved back into the shared set. Publish the full history
        // again; peers removed their copy while the tombstone was in effect.
        this.log('info', `session ${sessionId} returned to ${mappedKey}; re-exporting from the start`)
        await this.dropExportedSession(sessionId)
      } else if (rebind) {
        this.log('info', `session ${sessionId} moved to ${mappedKey}; re-exporting from the start`)
        await this.dropExportedSession(sessionId)
      } else if (resend) {
        // This machine reclaimed the batches while a peer had the workspace
        // excluded; resend the whole session so that peer can catch up.
        this.log('info', `session ${sessionId} re-exported after ${mappedKey} was re-included`)
        await this.dropExportedSession(sessionId)
      }
      const fromSeq = forceFull || removedLocally || rebind || resend ? 0 : entry.seq
      let handle
      try {
        handle = await persistence.open(sessionId, 'read')
        const read = await handle.read(fromSeq)
        const tail = read.events
        const total = fromSeq + tail.length
        const workspaceKey = forceFull || removedLocally || rebind || resend || entry.workspaceKey === undefined
          ? mappedKey
          : entry.workspaceKey
        if (tail.length === 0) {
          entry.seq = total
          entry.sizeBytes = snapshot.sizeBytes ?? entry.sizeBytes
          entry.workspaceKey = workspaceKey
          this.state.export[sessionId] = entry
          if (removedLocally) delete this.state.sessionRemovals[sessionId]
          continue
        }

        const sessionDir = path.join(outRoot, safeSegment(sessionId))
        let cursor = fromSeq
        let chunkIndex = 0
        const chunks = chunksOf(tail)
        for (const chunk of chunks) {
          const meta = {
            kind: 'batch',
            v: FORMAT_VERSION,
            pluginVersion: this.pluginVersion,
            protocolVersion: this.protocolVersion,
            device: this.me,
            sessionId,
            threadId: this.threadOf(sessionId),
            fromSeq: cursor,
            toSeq: cursor + chunk.length,
            workspaceKey,
            originCwd: snapshot.header.cwd,
            localEndSeq: total,
          }
          if (cursor === 0) {
            meta.header = snapshot.header
            meta.inheritedEventCount = handle.inheritedEventCount
          }
          const target = path.join(sessionDir, batchName(cursor, cursor + chunk.length))
          const packed = packBatch(meta, chunk)
          await writeFileAtomic(target, packed)
          bytes += packed.length
          cursor += chunk.length
          chunkIndex += 1
          events += chunk.length
        }
        if (chunkIndex > 0) sessions += 1
        this.state.export[sessionId] = {
          seq: total,
          sizeBytes: snapshot.sizeBytes ?? entry.sizeBytes,
          workspaceKey,
        }
        if (removedLocally) delete this.state.sessionRemovals[sessionId]
      } catch (error) {
        failures += 1
        this.log('warn', `export ${sessionId} failed: ${error?.message ?? String(error)}`)
      } finally {
        if (handle !== undefined) {
          try {
            await handle.close()
          } catch {
            // ignore close failures on a read handle
          }
        }
      }
    }

    if (failures === 0) {
      for (const [key, stamp] of latestResumed) this.state.resumedSeen[key] = stamp
      // A dormant peer is dropped from knownPeers: when it comes back its
      // lease is fresh again and it is treated as a new peer, which triggers
      // the full re-export it needs after its reclaimed batches.
      this.state.knownPeers = activePeers.map(peer => peer.id)
    }
    await this.persistState()
    this.lastReport.outbound = { sessions, events, bytes, excluded, failures }
    return this.lastReport.outbound
  }

  /* ------------------------------------------------------------------ */
  /* archive state (DSH workspace domain)                               */
  /* ------------------------------------------------------------------ */

  /**
   * DSH keeps archiving in the workspace domain's global archivedSessionIds
   * set (single-session archive and archiveAllSessions both land there), not
   * in session logs. We replicate it with a per-device record of decisions:
   * meta/archive/<device>.json = { records: { sessionId: { archived, at } } }.
   * Every pass merges all devices' records by (at, deviceId) and applies the
   * newest decision locally through workspaceRegistry.archiveSession /
   * unarchiveSession. A local change observed since the previous pass becomes
   * this device's record with a fresh timestamp.
   */
  archiveFile(deviceId) {
    return path.join(this.syncDir, 'meta', 'archive', `${safeSegment(deviceId)}.json`)
  }

  archiveRecordNewer(left, right) {
    if (right === undefined) return true
    if (left.at !== right.at) return left.at > right.at
    return left.deviceId > right.deviceId
  }

  async readArchiveRecords() {
    const merged = new Map()
    for (const entry of await listDirents(path.join(this.syncDir, 'meta', 'archive'))) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue
      let document
      try {
        document = await readJson(path.join(this.syncDir, 'meta', 'archive', entry.name), undefined)
      } catch {
        continue
      }
      if (this.documentVersionIssue(document) !== undefined) continue
      if (typeof document?.deviceId !== 'string' || document.deviceId === this.me) continue
      if (document.records === null || typeof document.records !== 'object') continue
      for (const [sessionId, record] of Object.entries(document.records)) {
        if (typeof record?.archived !== 'boolean' || !Number.isFinite(record.at)) continue
        const candidate = { archived: record.archived, at: record.at, deviceId: document.deviceId }
        if (this.archiveRecordNewer(candidate, merged.get(sessionId))) merged.set(sessionId, candidate)
      }
    }
    for (const [sessionId, record] of Object.entries(this.state.archiveRecords ?? {})) {
      if (typeof record?.archived !== 'boolean' || !Number.isFinite(record.at)) continue
      const candidate = { archived: record.archived, at: record.at, deviceId: this.me }
      if (this.archiveRecordNewer(candidate, merged.get(sessionId))) merged.set(sessionId, candidate)
    }
    return merged
  }

  /** The workspace domain's archived set changed on this machine just now. */
  noteArchiveChange() {
    this.archiveChangeAt = Date.now()
  }

  async writeArchiveFile() {
    await writeJsonAtomic(this.archiveFile(this.me), {
      v: FORMAT_VERSION,
      pluginVersion: this.pluginVersion,
      protocolVersion: this.protocolVersion,
      deviceId: this.me,
      updatedAt: new Date().toISOString(),
      records: this.state.archiveRecords ?? {},
    })
  }

  async syncArchiveState() {
    const registry = this.registry()
    if (!registry || !Array.isArray(registry.archivedSessionIds)
      || typeof registry.archiveSession !== 'function'
      || typeof registry.unarchiveSession !== 'function') {
      return { skipped: true }
    }
    this.state.archiveSeen ??= {}
    this.state.archiveRecords ??= {}
    const local = new Set(registry.archivedSessionIds.map(String))
    const seen = new Set(Object.keys(this.state.archiveSeen))
    let published = 0
    // The domain/changed listener notes the moment a local archive/unarchive
    // happened; use that instead of the later sync time so an old offline
    // decision cannot beat a newer decision from another machine.
    const localChangeAt = this.archiveChangeAt ?? Date.now()
    this.archiveChangeAt = null
    // Local archive / unarchive actions since the previous pass: record our
    // decision. Applied remote decisions update archiveSeen below, so they are
    // never echoed back as another local action.
    for (const sessionId of new Set([...local, ...seen])) {
      const archived = local.has(sessionId)
      if (archived === seen.has(sessionId)) continue
      this.state.archiveRecords[sessionId] = { archived, at: localChangeAt }
      if (archived) this.state.archiveSeen[sessionId] = true
      else delete this.state.archiveSeen[sessionId]
      published += 1
    }
    const merged = await this.readArchiveRecords()
    let applied = 0
    for (const [sessionId, record] of merged) {
      if (local.has(sessionId) === record.archived) continue
      try {
        if (record.archived) await registry.archiveSession(sessionId)
        else await registry.unarchiveSession(sessionId)
        if (record.archived) {
          local.add(sessionId)
          this.state.archiveSeen[sessionId] = true
        } else {
          local.delete(sessionId)
          delete this.state.archiveSeen[sessionId]
        }
        applied += 1
      } catch (error) {
        // Unknown (not synced here yet) or active session: retry next pass.
        this.lastArchiveError = `${sessionId}: ${error?.message ?? String(error)}`
        this.log('warn', `archive state for ${sessionId} could not be applied: ${this.lastArchiveError}`)
      }
    }
    await this.writeArchiveFile()
    await this.persistState()
    this.lastReport.archive = { published, applied }
    return { published, applied }
  }

  /* ------------------------------------------------------------------ */
  /* garbage collection                                                 */
  /* ------------------------------------------------------------------ */

  /**
   * Workspace a queued outbox session belongs to, used to skip excluded peers
   * during garbage collection. The export cursor is fresh because export runs
   * before GC in each pass; older or orphaned entries fall back to the session
   * header and finally to the batch metadata.
   */
  async outboxWorkspaceKey(sessionId, sessionDir) {
    const cached = this.state.export?.[sessionId]?.workspaceKey
    if (typeof cached === 'string') return cached
    const persistence = this.service('sessionPersistence')
    if (persistence) {
      try {
        const snapshot = await persistence.stat(sessionId)
        const cwd = snapshot?.header?.cwd
        if (typeof cwd === 'string') return await this.keyForCwd(cwd)
      } catch {
        // The session may no longer exist locally; the batch still knows its key.
      }
    }
    for (const entry of await listDirents(sessionDir)) {
      if (!entry.isFile() || parseBatchName(entry.name) === undefined) continue
      try {
        const { meta } = await this.readBatch({ file: path.join(sessionDir, entry.name) })
        if (typeof meta?.workspaceKey === 'string') return meta.workspaceKey
      } catch {
        // ignore an unreadable batch; another one may carry the key
      }
    }
    return undefined
  }

  async collectGarbage() {
    if (this.config.gc === false) return { removed: 0, bytes: 0 }
    const peers = await this.syncPeers()
    if (peers.length === 0) return { removed: 0, bytes: 0 }
    const ackRoot = path.join(this.syncDir, 'meta', 'acks')
    const byPeer = new Map()
    for (const peer of peers) {
      const document = await readJson(path.join(ackRoot, `${safeSegment(peer.id)}.json`), undefined)
      byPeer.set(peer.id, this.documentVersionIssue(document) === undefined ? (document?.acks ?? {}) : {})
    }
    const exclusions = await this.remoteExclusions()
    const dormantPeers = new Set(peers.filter(peer => this.isDeviceDormant(peer)).map(peer => peer.id))

    const outRoot = path.join(this.incrementsDir, safeSegment(this.me))
    let removed = 0
    let bytes = 0
    for (const sessionEntry of await listDirents(outRoot)) {
      if (!sessionEntry.isDirectory()) continue
      const sessionDir = path.join(outRoot, sessionEntry.name)
      const sessionId = decodeURIComponent(sessionEntry.name)
      const workspaceKey = await this.outboxWorkspaceKey(sessionId, sessionDir)
      let workspaceOwner = null
      if (workspaceKey !== undefined) {
        const lifecycle = this.lifecycleIndex.get(workspaceKey) ?? await this.readLifecycle(workspaceKey)
        workspaceOwner = lifecycle?.owner ?? null
      }
      // A participant holding a late-write report must keep its freshly
      // exported batches; the creator (already excluded after closed) cannot
      // ACK them until it reverts to closing and imports again.
      if (workspaceKey !== undefined && this.state.workspaces[workspaceKey]?.lateGeneration !== undefined) continue
      for (const fileEntry of await listDirents(sessionDir)) {
        if (!fileEntry.isFile()) continue
        const parsed = parseBatchName(fileEntry.name)
        if (parsed === undefined) continue
        let acknowledged = true
        for (const [peerId, acks] of byPeer) {
          // A peer that excluded this workspace will never acknowledge its
          // batches, so waiting for it would retain them forever.
          if (workspaceKey !== undefined
            && exclusions.get(peerId)?.excluded.has(workspaceKey)) continue
          // A dormant participant no longer holds back reclaim (its return
          // triggers a full re-export). The workspace's CREATOR is the
          // exception: it may stay offline indefinitely and the batches
          // reserved for it are never reclaimed by timeout.
          if (dormantPeers.has(peerId) && workspaceOwner !== peerId) continue
          const ack = acks[`${this.me}/${sessionId}`] ?? 0
          if (ack < parsed.toSeq) {
            acknowledged = false
            break
          }
        }
        if (!acknowledged) continue
        const file = path.join(sessionDir, fileEntry.name)
        try {
          const stat = await fsp.stat(file)
          await fsp.unlink(file)
          removed += 1
          bytes += stat.size
        } catch (error) {
          this.log('warn', `gc ${file} failed: ${error?.message ?? String(error)}`)
        }
      }
      try {
        const rest = await fsp.readdir(sessionDir)
        if (rest.length === 0) await fsp.rmdir(sessionDir)
      } catch {
        // ignore
      }
    }
    this.state.gcRemoved += removed
    if (removed > 0) await this.persistState()
    this.lastReport.gc = { removed, bytes }
    return { removed, bytes }
  }

  /* ------------------------------------------------------------------ */
  /* orchestration                                                      */
  /* ------------------------------------------------------------------ */

  async init() {
    if (this.config.enabled === false) return
    try {
      await this.prepare()
      await this.touchDevice()
      const gate = await this.versionGate()
      if (gate.blocked) return
      await this.refreshWorkspaces()
      await this.reconcileWorkspaceLifecycles()
      await this.importSessions({ budgetMs: 12_000 })
      await this.syncArchiveState()
      this.lastSyncAt = Date.now()
      this.lastError = null
      await this.persistState()
    } catch (error) {
      this.lastError = error?.message ?? String(error)
      this.log('error', `init failed: ${this.lastError}`)
    }
  }

  async sync(reason = 'manual') {
    if (this.config.enabled === false) return { skipped: 'disabled' }
    // A sync requested while another pass is running still needs its own
    // pass afterwards: the running pass may already have scanned before this
    // change landed. With the 24h fallback, silently dropping such a trigger
    // could delay convergence for a day. Keep one coalesced follow-up reason.
    if (this.running !== null) {
      this.queuedSyncReason = reason
      return this.running
    }
    this.running = (async () => {
      let current = reason
      try {
        for (;;) {
          const report = await this.runSync(current)
          if (this.queuedSyncReason === undefined) return report
          current = this.queuedSyncReason
          this.queuedSyncReason = undefined
        }
      } finally {
        this.queuedSyncReason = undefined
        this.running = null
      }
    })()
    return this.running
  }

  /**
   * Wait for an in-flight pass before a workspace lifecycle change. The route
   * starts a background sync after every action, and a reconcile that already
   * read the old lifecycle must not overwrite the new local flag afterwards.
   */
  async settleRunningSync() {
    while (this.running !== null) {
      try {
        await this.running
      } catch {
        // the pass records its own failure in lastError
      }
    }
  }

  async runSync(reason) {
    await this.prepare()
    await this.touchDevice()
    const gate = await this.versionGate()
    if (gate.blocked) {
      return { skipped: gate.reason, compatibility: gate.compatibility ?? null }
    }
    await this.refreshWorkspaces()
    // Read the creator's lifecycle first: a close must also stop this pass from
    // importing stale batches, and a reopen must be visible before import.
    await this.reconcileWorkspaceLifecycles()
    // Re-publish every pass so a peer that missed an earlier toggle (or an old
    // state file without the field) converges before GC decides what to keep.
    await this.writeExclusions()
    let inbound
    try {
      inbound = await this.importSessions({ budgetMs: 0 })
    } catch (error) {
      if (error?.code !== 'NEWER_PLUGIN_DATA') throw error
      this.lastError = error.message
      if (typeof error.pluginVersion === 'string') this.requestUpdateForVersion(error.pluginVersion)
      this.log('warn', `sync paused: ${error.message}`)
      return { skipped: 'newer-protocol-data', error: error.message }
    }
    // List rows read titles from the projection cache. Imported sessions have
    // no record until opened; seed the title now so the peer sees it without
    // loading the conversation.
    await this.repairProjectionTitles()
    const archive = await this.syncArchiveState()
    const outbound = await this.exportSessions()
    // A closed workspace may still receive late local events on a participant.
    // Re-seal and report them so the creator reverts to closing and re-drains.
    await this.flushLateClosedWorkspaces()
    // Graceful close: a peer seals its closing generation after flushing its
    // outbox; the creator finalizes only once every seal has arrived.
    await this.advanceClosingLifecycles(outbound)
    await this.writeCatalog()
    const gc = await this.collectGarbage()
    await this.writeAcks()
    await this.persistState()
    this.lastSyncAt = Date.now()
    this.lastError = null
    this.log('info', `sync(${reason}) finished`, { inbound, outbound, gc, archive })
    return { inbound, outbound, gc, archive }
  }

  scheduleSync(delayMs) {
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = null
      void this.sync('timer').catch(error => {
        this.lastError = error?.message ?? String(error)
        this.log('warn', `scheduled sync failed: ${this.lastError}`)
      })
    }, delayMs)
    if (typeof this.timer.unref === 'function') this.timer.unref()
  }

  scheduleFlushSync() {
    if (this.flushTimer !== null) clearTimeout(this.flushTimer)
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null
      void this.sync('flush').catch(error => {
        this.lastError = error?.message ?? String(error)
        this.log('warn', `flush sync failed: ${this.lastError}`)
      })
    }, this.config.flushDebounceMs)
    if (typeof this.flushTimer.unref === 'function') this.flushTimer.unref()
  }

  /**
   * DSH flushes a restored session even when it appended nothing. Merely
   * opening a cold session must not trigger another sync pass, so only a
   * genuinely longer durable log schedules work. A title event has its own
   * trigger because the title service appends it without a turn flush.
   */
  async sessionFlushed(sessionId) {
    if (this.config.enabled === false) return
    if (typeof sessionId !== 'string' || sessionId === '') return
    const persistence = this.service('sessionPersistence')
    if (!persistence || typeof persistence.stat !== 'function' || this.state === undefined) {
      this.scheduleFlushSync()
      return
    }
    let snapshot
    try {
      snapshot = await persistence.stat(sessionId)
    } catch {
      snapshot = undefined
    }
    if (snapshot === undefined) return
    if (!Number.isFinite(snapshot.eventCount)) {
      this.scheduleFlushSync()
      return
    }
    const exported = this.state.export?.[sessionId]
    const held = this.state.excludedCatalog?.[sessionId]
    const known = Number.isFinite(exported?.seq)
      ? exported.seq
      : Number.isFinite(held?.seq)
        ? held.seq
        : undefined
    if (known === undefined) {
      if (snapshot.eventCount > 0) this.scheduleFlushSync()
      return
    }
    if (snapshot.eventCount > known) this.scheduleFlushSync()
  }

  /** A log-only title event is a real change even though no turn flushes it. */
  async noteTitleChange() {
    if (this.config.enabled === false) return
    const persistence = this.service('sessionPersistence')
    try {
      if (typeof persistence?.flush === 'function') await persistence.flush()
    } catch (error) {
      this.log('warn', `could not flush a title change: ${error?.message ?? String(error)}`)
    }
    this.scheduleFlushSync()
  }

  dispose() {
    if (this.timer !== null) clearTimeout(this.timer)
    if (this.flushTimer !== null) clearTimeout(this.flushTimer)
    this.timer = null
    this.flushTimer = null
  }

  /* ------------------------------------------------------------------ */
  /* operations                                                         */
  /* ------------------------------------------------------------------ */

  async mapWorkspace(key, targetPath) {
    await this.prepare()
    const blocked = await this.mutationCompatibilityBlock()
    if (blocked !== undefined) return blocked
    const registry = this.registry()
    if (!registry) return { ok: false, text: '工作区服务不可用' }
    const expanded = path.resolve(expandHome(targetPath))
    const real = await realpathOrNull(expanded)
    if (real === null || !await isDirectory(real)) {
      return { ok: false, text: `目录不存在：${expanded}` }
    }
    const existingKey = this.keyForPath(real)
    const inheritExcluded = existingKey !== undefined
      && existingKey !== key
      && this.state.workspaces[existingKey]?.excluded === true
    let workspace = registry.list().find(candidate => candidate.path === real)
    if (workspace === undefined) {
      workspace = await registry.create(real, this.state.workspaces[key]?.title)
    }
    if (existingKey !== undefined && existingKey !== key) {
      this.state.workspaces[existingKey] = {
        ...(this.state.workspaces[existingKey] ?? {}),
        path: workspace.path,
        workspaceId: workspace.id,
        title: workspace.title,
      }
      delete this.state.workspaces[existingKey].provisional
    }
    this.state.workspaces[key] = {
      ...(this.state.workspaces[key] ?? {}),
      path: workspace.path,
      workspaceId: workspace.id,
      title: workspace.title,
      createdAt: typeof workspace.createdAt === 'string' ? workspace.createdAt : undefined,
    }
    delete this.state.workspaces[key].provisional
    if (inheritExcluded) this.state.workspaces[key].excluded = true
    await this.writeWorkspaceFile()
    await this.persistState()
    await this.importSessions({ budgetMs: 20_000 })
    return {
      ok: true,
      text: `已把 ${key} 映射到 ${workspace.path}（工作区 ${workspace.title}）`,
    }
  }

  async relinkWorkspace(key, newPath) {
    await this.prepare()
    const blocked = await this.mutationCompatibilityBlock()
    if (blocked !== undefined) return blocked
    const registry = this.registry()
    if (!registry) return { ok: false, text: '工作区服务不可用' }
    const record = this.state.workspaces[key]
    if (record === undefined) return { ok: false, text: `未知的工作区键：${key}` }
    const expanded = path.resolve(expandHome(newPath))
    const real = await realpathOrNull(expanded)
    if (real === null || !await isDirectory(real)) {
      return { ok: false, text: `新目录不存在：${expanded}` }
    }
    const oldPath = record.path
    if (oldPath === real) return { ok: false, text: '新旧路径相同' }

    let needLink = false
    if (await pathExists(oldPath)) {
      const lstat = await fsp.lstat(oldPath)
      if (!lstat.isSymbolicLink()) {
        // An automatically created placeholder is empty and disposable; replace
        // it with the symlink in one step so relinking needs no manual cleanup.
        if (record.provisional === true) {
          try {
            await fsp.rmdir(oldPath)
          } catch {
            return { ok: false, text: `占位目录不是空的，无法自动移除：${oldPath}` }
          }
          needLink = true
        } else {
          return { ok: false, text: `旧路径仍存在，请先移动或删除：${oldPath}` }
        }
      } else {
        const target = await realpathOrNull(oldPath)
        if (target !== real) return { ok: false, text: `旧路径的符号链接指向 ${target ?? '未知'}，不是 ${real}` }
      }
    } else {
      needLink = true
    }
    if (needLink) await fsp.symlink(real, oldPath, 'dir')

    const workspaces = registry.list()
    const oldWorkspace = workspaces.find(candidate => candidate.path === oldPath)
    let newWorkspace = workspaces.find(candidate => candidate.path === real)
    if (newWorkspace === undefined) {
      newWorkspace = await registry.create(real, record.title)
    }

    let sessionIds = oldWorkspace?.sessionIds ?? []
    if (sessionIds.length === 0) {
      const persistence = this.service('sessionPersistence')
      if (persistence) {
        const stored = await persistence.list()
        sessionIds = stored
          .filter(snapshot => snapshot.header.cwd === oldPath
            || (typeof snapshot.header.cwd === 'string' && isInside(snapshot.header.cwd, oldPath)))
          .map(snapshot => snapshot.header.id)
      }
    }
    let attached = 0
    let failed = 0
    for (const sessionId of sessionIds) {
      try {
        await newWorkspace.attachSession(sessionId)
        attached += 1
      } catch (error) {
        failed += 1
        this.log('warn', `relink attach ${sessionId} failed: ${error?.message ?? String(error)}`)
      }
    }
    if (failed > 0) {
      return {
        ok: false,
        text: `有 ${failed} 个会话无法迁移到新工作区，已保留旧工作区记录；旧路径现在是指向新路径的符号链接，可重试 /sync relink。`,
      }
    }
    if (oldWorkspace !== undefined && oldWorkspace.id !== newWorkspace.id) {
      await registry.delete(oldWorkspace.id)
    }
    for (const [otherKey, other] of Object.entries(this.state.workspaces)) {
      if (other.path === oldPath) {
        this.state.workspaces[otherKey] = {
          ...other,
          path: newWorkspace.path,
          workspaceId: newWorkspace.id,
          title: newWorkspace.title,
        }
        delete this.state.workspaces[otherKey].provisional
      }
    }
    this.state.workspaces[key] = {
      ...(this.state.workspaces[key] ?? {}),
      path: newWorkspace.path,
      workspaceId: newWorkspace.id,
      title: newWorkspace.title,
      createdAt: typeof newWorkspace.createdAt === 'string' ? newWorkspace.createdAt : undefined,
    }
    delete this.state.workspaces[key].provisional
    await this.writeWorkspaceFile()
    await this.persistState()
    return {
      ok: true,
      text: `已重指向 ${oldPath} → ${newWorkspace.path}（迁移 ${attached} 个会话，旧路径保留为符号链接）`,
    }
  }

  async forgetDevice(query) {
    await this.prepare()
    const blocked = await this.mutationCompatibilityBlock()
    if (blocked !== undefined) return blocked
    const { remote: devices, superseded } = await this.deviceSet()
    const byId = devices.find(device => device.id === query)
    const byName = devices.filter(device => device.name.toLowerCase() === query.toLowerCase())
    if (byId === undefined && byName.length > 1) {
      const choices = byName
        .map(device => `${device.id}${superseded.has(device.id) ? '（旧身份）' : ''}`)
        .join('、')
      return {
        ok: false,
        text: `设备名「${query}」对应多个设备，请用设备 id 指定：${choices}`,
      }
    }
    const match = byId ?? byName[0]
    if (match === undefined) return { ok: false, text: `未知设备：${query}` }
    // `archive` is part of the shared state too: leaving it behind would let a
    // forgotten device keep voting in the archive last-writer-wins merge.
    for (const sub of ['devices', 'acks', 'workspaces', 'exclusions', 'archive']) {
      const file = path.join(this.syncDir, 'meta', sub, `${safeSegment(match.id)}.json`)
      try {
        await fsp.unlink(file)
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
      }
    }
    this.state.knownPeers = this.state.knownPeers.filter(id => id !== match.id)
    await this.persistState()
    return { ok: true, text: `已忘记设备 ${match.name}（${match.id}）` }
  }

  /* ------------------------------------------------------------------ */
  /* status / command                                                   */
  /* ------------------------------------------------------------------ */

  catalogFile(deviceId) {
    return path.join(this.syncDir, 'meta', 'catalog', `${safeSegment(deviceId)}.json`)
  }

  /** Publish this device's per-session event counts so peers can verify convergence. */
  async writeCatalog() {
    const sessions = {}
    for (const [sessionId, entry] of Object.entries(this.state.export)) {
      if (entry === undefined || !Number.isFinite(entry.seq)) continue
      if (this.state.sessionRemovals?.[sessionId] !== undefined) continue
      sessions[sessionId] = { seq: entry.seq }
    }
    // An excluded workspace exports nothing, but peers should still learn the
    // last seq this device had so their copies are flagged as incomplete
    // instead of silently accepted.
    for (const [sessionId, held] of Object.entries(this.state.excludedCatalog ?? {})) {
      if (sessions[sessionId] !== undefined) continue
      if (this.state.sessionRemovals?.[sessionId] !== undefined) continue
      if (!Number.isFinite(held?.seq)) continue
      if (!this.isWorkspaceExcluded(held.workspaceKey)) continue
      sessions[sessionId] = { seq: held.seq }
    }
    const removed = {}
    for (const [sessionId, entry] of Object.entries(this.state.sessionRemovals ?? {})) {
      if (typeof sessionId !== 'string' || sessionId === '') continue
      removed[sessionId] = {
        at: typeof entry?.at === 'string' ? entry.at : new Date().toISOString(),
        workspaceKey: typeof entry?.workspaceKey === 'string' ? entry.workspaceKey : undefined,
        seq: Number.isFinite(entry?.seq) ? entry.seq : undefined,
      }
    }
    await writeJsonAtomic(this.catalogFile(this.me), {
      v: FORMAT_VERSION,
      pluginVersion: this.pluginVersion,
      protocolVersion: this.protocolVersion,
      deviceId: this.me,
      updatedAt: new Date().toISOString(),
      sessions,
      removed,
    })
  }

  /** Compare local event counts with every peer's published catalog. */
  async verify() {
    const persistence = this.service('sessionPersistence')
    if (!persistence) return { ok: false, text: '会话存储不可用' }
    const local = new Map()
    for (const snapshot of await persistence.list()) {
      const sessionId = snapshot.header.id
      let handle
      try {
        handle = await persistence.open(sessionId, 'read')
        const read = await handle.read(0)
        local.set(sessionId, read.events.length)
      } catch {
        local.set(sessionId, -1)
      } finally {
        if (handle !== undefined) {
          try {
            await handle.close()
          } catch {
            // ignore
          }
        }
      }
    }

    const peers = await this.syncPeers()
    const reports = []
    for (const peer of peers) {
      const document = await readJson(this.catalogFile(peer.id), undefined)
      if (this.documentVersionIssue(document) !== undefined) continue
      if (document?.sessions === undefined) continue
      let same = 0
      let different = 0
      let missing = 0
      const samples = []
      for (const [sessionId, entry] of Object.entries(document.sessions)) {
        if (!local.has(sessionId)) {
          missing += 1
          if (samples.length < 5) samples.push({ kind: 'missing', sessionId })
          continue
        }
        if (local.get(sessionId) === entry.seq) {
          same += 1
        } else {
          different += 1
          if (samples.length < 5) {
            samples.push({
              kind: 'different',
              sessionId,
              local: local.get(sessionId),
              peer: entry.seq,
            })
          }
        }
      }
      reports.push({ peer: peer.name, same, different, missing, samples })
    }

    if (reports.length === 0) {
      return { ok: true, reports: [], text: '没有可核对的对端目录；先让另一台机器完成一次同步。' }
    }
    const lines = []
    let mismatched = false
    for (const report of reports) {
      lines.push(`${report.peer}：一致 ${report.same}，计数不同 ${report.different}，本机缺失 ${report.missing}`)
      for (const sample of report.samples) {
        lines.push(sample.kind === 'missing'
          ? `  ${sample.sessionId}: 本机缺失`
          : `  ${sample.sessionId}: 本机 ${sample.local} / ${report.peer} ${sample.peer}`)
      }
      if (report.different > 0 || report.missing > 0) mismatched = true
    }
    return { ok: !mismatched, reports, text: lines.join('\n') }
  }

  /** Sessions whose local event log is known to be shorter than the producer's. */
  async computePartialSessions() {
    await this.prepare()
    await this.refreshLifecycleIndex()
    // Dormant participants no longer block sessions as "not fully synced".
    // A creator's catalog still counts even if it is offline indefinitely —
    // but only for the workspace that creator owns, not for every workspace.
    const peers = await this.syncPeers()
    const partial = new Map(this.partialSessions)
    for (const peer of peers) {
      const peerDormant = this.isDeviceDormant(peer)
      const document = await readJson(this.catalogFile(peer.id), undefined)
      if (this.documentVersionIssue(document) !== undefined) continue
      if (document?.sessions === undefined) continue
      for (const [sessionId, entry] of Object.entries(document.sessions)) {
        if (peerDormant) {
          const workspaceKey = this.state.export[sessionId]?.workspaceKey
          const owner = typeof workspaceKey === 'string'
            ? this.lifecycleIndex.get(workspaceKey)?.owner
            : undefined
          if (owner !== peer.id) continue
        }
        // localSeqById is only refreshed by imports. A live session that keeps
        // running cannot import the peer's echo, so its entry stays at the
        // sequence it had when it was imported even after this device exported
        // the newer tail. The exported sequence is also a local lower bound
        // (it is only advanced from events read here), so use the larger one;
        // otherwise the peer's catalog for our own exported tail looks like
        // data we are still missing and falsely locks the running session.
        const importedSeq = this.localSeqById.get(sessionId)
        const exportedSeq = this.state.export[sessionId]?.seq
        const localSeq = importedSeq === undefined
          ? exportedSeq
          : exportedSeq === undefined
            ? importedSeq
            : Math.max(importedSeq, exportedSeq)
        if (localSeq === undefined || !Number.isFinite(entry?.seq) || entry.seq <= localSeq) continue
        const current = partial.get(sessionId)
        if (current === undefined || entry.seq > current.expectedSeq) {
          partial.set(sessionId, {
            sessionId,
            localSeq,
            expectedSeq: entry.seq,
            source: peer.name,
            reason: 'catalog',
          })
        }
      }
    }
    // An excluded workspace will not receive the missing tail, so keep its
    // sessions openable instead of blocking them forever.
    for (const sessionId of [...partial.keys()]) {
      if (await this.isSessionExcluded(sessionId)) partial.delete(sessionId)
    }
    this.partialCache = new Set(partial.keys())
    return [...partial.values()].sort((left, right) => left.sessionId.localeCompare(right.sessionId))
  }

  /** Whether this session must not accept new work until its sync tail arrives. */
  isPartial(sessionId) {
    if (typeof sessionId !== 'string') return false
    return this.partialCache.has(sessionId) || this.partialSessions.has(sessionId)
  }

  /**
   * Session-level view of the conflict branches. A plain session is a thread
   * with one branch and is omitted; a conflict thread lists every visible
   * branch session so the UI can mark them without treating one as the only
   * valid copy.
   */
  async branchGroups() {
    await this.prepare()
    const persistence = this.service('sessionPersistence')
    if (!persistence) return []
    const groups = new Map()
    for (const snapshot of await persistence.list()) {
      const sessionId = snapshot?.header?.id
      if (typeof sessionId !== 'string' || sessionId === '') continue
      const threadId = this.threadOf(sessionId)
      const group = groups.get(threadId) ?? { threadId, sessionIds: [] }
      group.sessionIds.push(sessionId)
      groups.set(threadId, group)
    }
    return [...groups.values()]
      .filter(group => group.sessionIds.length > 1)
      .map(group => ({ threadId: group.threadId, sessionIds: [...group.sessionIds].sort() }))
      .sort((left, right) => left.threadId.localeCompare(right.threadId))
  }

  async status() {
    await this.prepare()
    const persistence = this.service('sessionPersistence')
    const localSessions = persistence ? (await persistence.list()).length : 0
    const { remote: peers, superseded } = await this.deviceSet()
    const protocolPeers = peers.filter(peer => peer.protocolVersion === this.protocolVersion)
    const pending = await this.pendingWorkspaces()
    const conflicts = await listDirents(path.join(this.syncDir, 'meta', 'conflicts'))
    const outbox = await this.outboxStats()
    const inbox = await this.inboxStats(protocolPeers)
    const partialSessions = await this.computePartialSessions()
    const compatibility = await this.compatibilityReport()

    return {
      enabled: this.config.enabled !== false,
      pluginVersion: this.pluginVersion,
      protocolVersion: this.protocolVersion,
      compatibility,
      syncDir: this.syncDir,
      incrementsDir: this.incrementsDir,
      cloud: this.syncDir.includes('Mobile Documents'),
      incrementsCloud: this.incrementsDir.includes('Mobile Documents'),
      webOrigin: (() => {
        try {
          const web = this.service('webServer')
          return typeof web?.getOrigin === 'function' ? web.getOrigin() : null
        } catch {
          return null
        }
      })(),
      deviceId: this.me,
      deviceName: this.deviceName,
      workspaceRoot: this.workspaceRoot,
      createMissingWorkspaces: this.createMissingWorkspaces,
      localSessions,
      localWorkspaces: this.registry()?.list().length ?? 0,
      workspaces: Object.entries(this.state.workspaces)
        .filter(([, record]) => record?.detached !== true)
        .map(([key, record]) => ({
          key,
          title: record.title,
          path: record.path,
          workspaceId: record.workspaceId,
          provisional: record.provisional === true,
          excluded: record.excluded === true,
          closed: record.closed === true,
          closing: record.closing === true,
          owner: record.owner ?? null,
          ownerName: record.ownerName ?? null,
          isOwner: record.owner === this.me,
        })),
      removedWorkspaces: Object.entries(this.state.workspaces)
        .filter(([, record]) => record?.detached === true && !this.isLocalExcludedTombstone(record))
        .map(([key, record]) => ({
          key,
          title: record.title,
          path: record.path,
          owner: record.owner ?? null,
          ownerName: record.ownerName ?? null,
          closedAt: record.ownerClosedAt ?? null,
        })),
      localExcludedWorkspaces: Object.entries(this.state.workspaces)
        .filter(([, record]) => this.isLocalExcludedTombstone(record))
        .map(([key, record]) => ({
          key,
          title: record.title,
          path: record.path,
          owner: record.owner ?? null,
          ownerName: record.ownerName ?? null,
        })),
      lastSyncAt: this.lastSyncAt === 0 ? null : new Date(this.lastSyncAt).toISOString(),
      lastError: this.lastError,
      lastImportError: this.lastImportError ?? null,
      peers: peers.map(peer => ({
        id: peer.id,
        name: peer.name,
        platform: peer.platform,
        machineId: peer.machineId,
        pluginVersion: peer.pluginVersion,
        protocolVersion: peer.protocolVersion,
        lastSeenAt: peer.lastSeenAt,
        dormant: this.isDeviceDormant(peer),
        superseded: superseded.has(peer.id),
      })),
      pendingWorkspaces: pending.map(workspace => ({
        key: workspace.key,
        title: workspace.title,
        remotePath: workspace.path,
      })),
      conflicts: conflicts.filter(entry => entry.isFile()).length,
      partialSessions,
      outbox,
      inbox,
      update: this.updater !== undefined && typeof this.updater.status === 'function'
        ? await this.updater.status()
        : null,
    }
  }

  async outboxStats() {
    const outRoot = path.join(this.incrementsDir, safeSegment(this.me))
    let sessions = 0
    let files = 0
    let bytes = 0
    for (const sessionEntry of await listDirents(outRoot)) {
      if (!sessionEntry.isDirectory()) continue
      sessions += 1
      for (const fileEntry of await listDirents(path.join(outRoot, sessionEntry.name))) {
        if (!fileEntry.isFile() || parseBatchName(fileEntry.name) === undefined) continue
        files += 1
        try {
          bytes += (await fsp.stat(path.join(outRoot, sessionEntry.name, fileEntry.name))).size
        } catch {
          // ignore
        }
      }
    }
    return { sessions, files, bytes }
  }

  async inboxStats(peers) {
    const outRoot = this.incrementsDir
    let sessions = 0
    let files = 0
    let bytes = 0
    for (const peer of peers) {
      const deviceDir = path.join(outRoot, safeSegment(peer.id))
      for (const sessionEntry of await listDirents(deviceDir)) {
        if (!sessionEntry.isDirectory()) continue
        sessions += 1
        for (const fileEntry of await listDirents(path.join(deviceDir, sessionEntry.name))) {
          if (!fileEntry.isFile() || parseBatchName(fileEntry.name) === undefined) continue
          files += 1
          try {
            bytes += (await fsp.stat(path.join(deviceDir, sessionEntry.name, fileEntry.name))).size
          } catch {
            // ignore
          }
        }
      }
    }
    return { sessions, files, bytes }
  }

  async statusText() {
    const status = await this.status()
    const lines = []
    lines.push('跨终端同步')
    lines.push(`  元数据目录：${status.syncDir}${status.cloud ? '（iCloud）' : '（非 iCloud 路径）'}`)
    lines.push(`  增量目录：${status.incrementsDir}${status.incrementsCloud ? '（iCloud）' : '（其他存储）'}`)
    if (status.createMissingWorkspaces) {
      lines.push(`  占位目录根：${status.workspaceRoot}（本机缺少工作区目录时自动创建）`)
    }
    lines.push(`  本机：${status.deviceName}（${status.deviceId}）`)
    lines.push(`  本地会话：${status.localSessions}，工作区：${status.localWorkspaces}`)
    if (status.update) {
      const update = status.update
      let text = `  插件版本：v${update.currentVersion}`
      if (update.restartRequired) {
        text += `；已安装 v${update.installedVersion ?? update.latestVersion}，重启 DSH 后生效`
      } else if (update.updateAvailable) {
        text += `；有可用更新 v${update.latestVersion}（/sync update 安装）`
      } else if (update.latestVersion !== null) {
        text += '；已是最新版本'
      }
      if (update.autoUpdate !== true) text += '；自动更新已关闭'
      if (update.lastError) text += `；上次检查失败：${update.lastError}`
      else if (update.lastCheckedAt) text += `；上次检查 ${update.lastCheckedAt}`
      if (update.reloadError) text += `；自动重载：${update.reloadError}`
      lines.push(text)
    }
    const excludedCount = status.workspaces.filter(workspace => workspace.excluded).length
    const closedCount = status.workspaces.filter(workspace => workspace.closed).length
    const closingCount = status.workspaces.filter(workspace => workspace.closing).length
    if (excludedCount > 0) {
      lines.push(`  仅本机排除同步：${excludedCount} 个工作区（/sync include <键|名称|路径> 恢复）`)
    }
    if (closedCount > 0) {
      lines.push(`  创建者已关闭同步：${closedCount} 个工作区（只有创建者可以 /sync reopen <键|名称|路径>）`)
    }
    if (closingCount > 0) {
      lines.push(`  正在关闭同步：${closingCount} 个工作区（创建者会先收齐其他设备尚未送达的增量，再真正关闭）`)
    }
    if (status.removedWorkspaces.length > 0) {
      lines.push(`  已因创建者关闭同步而移除：${status.removedWorkspaces.length} 个工作区（重新开启后会重新导入）`)
    }
    if (status.localExcludedWorkspaces.length > 0) {
      lines.push(`  本机已排除并移除：${status.localExcludedWorkspaces.length} 个工作区（/sync include <键> 恢复）`)
      for (const workspace of status.localExcludedWorkspaces) {
        lines.push(`    ${workspace.key}  ${workspace.title}  ${workspace.path}`)
      }
    }
    lines.push(`  上次同步：${status.lastSyncAt ?? '尚未同步'}`)
    lines.push(`  待发送：${status.outbox.files} 个批次 / ${formatBytes(status.outbox.bytes)}`)
    lines.push(`  待接收：${status.inbox.files} 个批次 / ${formatBytes(status.inbox.bytes)}`)
    if (status.peers.length === 0) {
      lines.push('  对端设备：无（在另一台机器安装并在同一共享目录上启动后出现）')
    } else {
      for (const peer of status.peers) {
        const marks = []
        if (peer.superseded) marks.push('旧身份：同机已有更新的设备记录，不阻塞回收')
        if (peer.dormant) marks.push('休眠：已超过租约')
        lines.push(`  对端：${peer.name}（${peer.id}），插件 v${peer.pluginVersion ?? '未知'}，协议 v${peer.protocolVersion ?? '未知'}，最后出现 ${peer.lastSeenAt !== null ? formatRelativeTimeText(peer.lastSeenAt) : '未知'}${marks.length > 0 ? `（${marks.join('；')}）` : ''}`)
      }
    }
    if (status.compatibility !== undefined && status.compatibility.ok === false) {
      lines.push(`  协议门禁：${this.compatibilityMessage(status.compatibility)}`)
    }
    if (Array.isArray(status.compatibility?.ignored) && status.compatibility.ignored.length > 0) {
      const ignored = status.compatibility.ignored
        .map(peer => `${peer.name}（协议 v${peer.protocolVersion ?? '未知'}）`)
        .join('、')
      lines.push(`  已忽略旧协议对端（暂不与它们同步，更新插件后自动恢复）：${ignored}`)
    }
    if (status.workspaces.length > 0) {
      lines.push('  本机工作区（用于 /sync relink <key> <新路径>）：')
      let provisional = 0
      for (const workspace of status.workspaces) {
        if (workspace.provisional) provisional += 1
        const marks = []
        if (workspace.provisional) marks.push('占位，项目文件不在本机')
        if (workspace.closed) marks.push(`创建者 ${workspace.ownerName ?? workspace.owner} 已关闭同步`)
        else if (workspace.closing) marks.push('正在关闭同步，等待其他设备回传并确认增量')
        else if (workspace.excluded) marks.push('仅本机排除同步')
        if (workspace.ownerName !== null) marks.push(`创建者 ${workspace.ownerName}`)
        const mark = marks.length > 0 ? `（${marks.join('；')}）` : ''
        lines.push(`    ${workspace.key}  ${workspace.title}${mark}  ${workspace.path}`)
      }
      if (provisional > 0) {
        lines.push('  占位工作区是本机自动创建的目录；真实项目目录就位后用 /sync relink <key> <真实路径> 指过去。')
      }
      if (excludedCount > 0) {
        lines.push('  仅本机排除的工作区不再导入或导出会话，其他机器也不再等待本机确认；恢复用 /sync include <键|名称|路径>。')
      }
      if (closedCount > 0) {
        lines.push('  创建者关闭同步后，其他机器会移除本地该工作区及其会话；创建者 /sync reopen 会先完整上传一次，其他机器再完整导入。')
      }
      if (closingCount > 0) {
        lines.push('  关闭中的工作区：创建者仍会导入其他设备回传的增量；全部到齐并确认后才发布关闭，其他机器随后清理本地副本。')
      }
    }
    if (status.pendingWorkspaces.length > 0) {
      lines.push('  待映射工作区（用 /sync map <key> <本机路径>）：')
      for (const workspace of status.pendingWorkspaces) {
        lines.push(`    ${workspace.key}  ${workspace.title}  远端路径 ${workspace.remotePath ?? '未知'}`)
      }
    }
    if (status.partialSessions.length > 0) {
      lines.push(`  未同步完的会话：${status.partialSessions.length} 个`)
      for (const item of status.partialSessions.slice(0, 5)) {
        lines.push(`    ${item.sessionId}  本地 ${item.localSeq} / ${item.source} ${item.expectedSeq}`)
      }
    }
    if (status.conflicts > 0) {
      lines.push(`  冲突：${status.conflicts} 个，详见共享目录 meta/conflicts/`)
    }
    if (status.lastError) lines.push(`  上次错误：${status.lastError}`)
    return lines.join('\n')
  }

  async executeCommand(rawInput) {
    const tokens = rawInput.trim().split(/\s+/u).filter(Boolean)
    const verb = tokens[0] ?? 'status'
    try {
      if (verb === 'status' || verb === '') {
        return { kind: 'success', text: await this.statusText() }
      }
      if (verb === 'now' || verb === 'sync') {
        const report = await this.sync('command')
        const statusText = await this.statusText()
        return { kind: 'success', text: `${statusText}\n  本次结果：${JSON.stringify(report)}` }
      }
      if (verb === 'update') {
        if (this.updater === undefined) return { kind: 'error', text: '自动更新不可用' }
        const checkOnly = tokens[1] === 'check'
        const result = await this.updater.check({ install: !checkOnly, reason: 'command' })
        if (result.ok === false) return { kind: 'error', text: `检查更新失败：${result.error}` }
        if (result.outcome === 'up-to-date') {
          return { kind: 'success', text: `已是最新版本 v${result.fromVersion}。` }
        }
        if (result.outcome === 'available') {
          return {
            kind: 'success',
            text: `发现新版本 v${result.toVersion}（当前 v${result.fromVersion}）。运行 /sync update 安装。`,
          }
        }
        if (result.outcome === 'updated') {
          return { kind: 'success', text: `已更新到 v${result.toVersion} 并重新加载插件。` }
        }
        if (result.outcome === 'installed') {
          const reason = result.reload?.reason === 'hmr-unavailable'
            ? '当前 DSH 没有启用热重载'
            : '自动重新加载未完成'
          const detail = result.status?.reloadError ? `（${result.status.reloadError}）` : ''
          return {
            kind: 'success',
            text: `已安装 v${result.toVersion}，${reason}，重启 DSH 后生效。${detail}`,
          }
        }
        return { kind: 'error', text: `更新结果无法识别：${String(result.outcome)}` }
      }
      if (verb === 'map' || verb === 'relink') {
        const match = /^\s*\S+\s+(\S+)\s+([\s\S]+)$/u.exec(rawInput)
        if (match === null) {
          return { kind: 'error', text: `用法：/sync ${verb} <key> <路径>` }
        }
        const key = match[1]
        const target = match[2].trim()
        const result = verb === 'map'
          ? await this.mapWorkspace(key, target)
          : await this.relinkWorkspace(key, target)
        return { kind: result.ok ? 'success' : 'error', text: result.text }
      }
      if (verb === 'exclude' || verb === 'include') {
        const match = /^\s*\S+\s+([\s\S]+)$/u.exec(rawInput)
        if (match === null || match[1].trim() === '') {
          return { kind: 'error', text: `用法：/sync ${verb} <工作区键、名称或路径>` }
        }
        const result = await this.setWorkspaceExcluded(match[1].trim(), verb === 'exclude')
        if (!result.ok) return { kind: 'error', text: result.text }
        void this.sync('workspace-toggle').catch((error) => {
          this.lastError = error?.message ?? String(error)
          this.log('warn', `workspace toggle sync failed: ${this.lastError}`)
        })
        return { kind: 'success', text: result.text }
      }
      if (verb === 'close' || verb === 'reopen') {
        const match = /^\s*\S+\s+([\s\S]+)$/u.exec(rawInput)
        if (match === null || match[1].trim() === '') {
          return { kind: 'error', text: `用法：/sync ${verb} <工作区键、名称或路径>` }
        }
        let target = match[1].trim()
        let force = false
        if (verb === 'close' && /^--force(?:\s|$)/u.test(target)) {
          force = true
          target = target.replace(/^--force\s*/u, '').trim()
        }
        if (target === '') {
          return { kind: 'error', text: `用法：/sync ${verb} <工作区键、名称或路径>` }
        }
        const result = verb === 'close'
          ? await this.closeWorkspace(target, { force })
          : await this.reopenWorkspace(target)
        if (!result.ok) return { kind: 'error', text: result.text }
        void this.sync('workspace-lifecycle').catch((error) => {
          this.lastError = error?.message ?? String(error)
          this.log('warn', `workspace lifecycle sync failed: ${this.lastError}`)
        })
        return { kind: 'success', text: result.text }
      }
      if (verb === 'become' || verb === 'creator') {
        const match = /^\s*\S+\s+([\s\S]+)$/u.exec(rawInput)
        if (match === null || match[1].trim() === '') {
          return { kind: 'error', text: '用法：/sync become <工作区键、名称或路径>' }
        }
        const result = await this.becomeCreator(match[1].trim())
        if (!result.ok) return { kind: 'error', text: result.text }
        void this.sync('workspace-lifecycle').catch((error) => {
          this.lastError = error?.message ?? String(error)
          this.log('warn', `workspace lifecycle sync failed: ${this.lastError}`)
        })
        return { kind: 'success', text: result.text }
      }
      if (verb === 'verify') {
        const result = await this.verify()
        return { kind: result.ok ? 'success' : 'error', text: result.text }
      }
      if (verb === 'forget') {
        const query = tokens[1]
        if (!query) return { kind: 'error', text: '用法：/sync forget <设备 id 或名称>' }
        const result = await this.forgetDevice(query)
        return { kind: result.ok ? 'success' : 'error', text: result.text }
      }
      return {
        kind: 'error',
        text: '用法：/sync [status|now|verify|update [check]|exclude <工作区>|include <工作区>'
          + '|close [--force] <工作区>|reopen <工作区>|become <工作区>'
          + '|map <key> <path>|relink <key> <path>|forget <device>]',
      }
    } catch (error) {
      return { kind: 'error', text: error?.message ?? String(error) }
    }
  }
}
