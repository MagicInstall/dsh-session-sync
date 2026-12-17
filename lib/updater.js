/**
 * Plugin self-update.
 *
 * Checks the configured GitHub Releases endpoint for a newer semver version,
 * downloads the release zip, verifies it, stages a complete replacement and
 * swaps it into the plugin directory. When DSH's HMR service is available the
 * bundle is then reloaded in place (Host and Client); otherwise the installed
 * update is reported as waiting for the next DSH launch.
 */
import { createHash, randomUUID } from 'node:crypto'
import { promises as fsp, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { ensureDir, isInside, readJson, writeJsonAtomic } from './store.js'

export const DEFAULT_UPDATE_CHECK_MS = 6 * 60 * 60 * 1000
export const DEFAULT_UPDATE_START_DELAY_MS = 20_000
export const DEFAULT_UPDATE_URL = 'https://api.github.com/repos/MagicInstall/dsh-session-sync/releases/latest'

const STATE_VERSION = 1
const FETCH_TIMEOUT_MS = 30_000
const MAX_RELEASE_BYTES = 1024 * 1024
const MAX_ARCHIVE_BYTES = 32 * 1024 * 1024
const MAX_UNPACKED_BYTES = 48 * 1024 * 1024
const MAX_ARCHIVE_ENTRIES = 500

const ZIP_LOCAL_SIGNATURE = 0x04034b50
const ZIP_CENTRAL_SIGNATURE = 0x02014b50
const ZIP_EOCD_SIGNATURE = 0x06054b50

/** Parse `vX.Y.Z[-pre][+build]`. Returns null for anything else. */
export function parseVersion(value) {
  if (typeof value !== 'string') return null
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u.exec(value.trim())
  if (match === null) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] === undefined ? [] : match[4].split('.'),
  }
}

function comparable(value) {
  return typeof value === 'string' ? parseVersion(value) : value
}

/** Semantic-version comparison (major.minor.patch, then prerelease rules). */
export function compareVersions(left, right) {
  const a = comparable(left)
  const b = comparable(right)
  if (a === null || b === null) return null
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] > b[key] ? 1 : -1
  }
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0
  if (a.prerelease.length === 0) return 1
  if (b.prerelease.length === 0) return -1
  const length = Math.max(a.prerelease.length, b.prerelease.length)
  for (let index = 0; index < length; index += 1) {
    const one = a.prerelease[index]
    const two = b.prerelease[index]
    if (one === undefined) return -1
    if (two === undefined) return 1
    if (one === two) continue
    const numericOne = /^\d+$/u.test(one)
    const numericTwo = /^\d+$/u.test(two)
    if (numericOne && numericTwo) return Number(one) > Number(two) ? 1 : -1
    if (numericOne !== numericTwo) return numericOne ? -1 : 1
    return one > two ? 1 : -1
  }
  return 0
}

export function isNewerVersion(candidate, current) {
  const result = compareVersions(candidate, current)
  return result === 1
}

function versionText(parsed) {
  const core = `${parsed.major}.${parsed.minor}.${parsed.patch}`
  return parsed.prerelease.length === 0 ? core : `${core}-${parsed.prerelease.join('.')}`
}

function releaseVersion(release) {
  for (const candidate of [release?.tag_name, release?.name]) {
    const parsed = parseVersion(candidate)
    if (parsed !== null) return parsed
  }
  return null
}

/**
 * A zip entry path may never escape the package directory. Hidden files
 * (`.git`, `.DS_Store`, ...) and development-only directories are refused so
 * a release archive cannot overwrite the checkout's own metadata or tests.
 */
export function validateArchivePath(name) {
  if (typeof name !== 'string' || name === '') throw new Error('更新包包含空文件名')
  if (name.length > 300 || name.includes('\\') || name.includes('\u0000')) {
    throw new Error(`更新包包含不安全的路径：${String(name).slice(0, 120)}`)
  }
  if (name.startsWith('/') || /^[A-Za-z]:/u.test(name)) {
    throw new Error(`更新包包含绝对路径：${name}`)
  }
  const segments = name.split('/')
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new Error(`更新包包含不安全的路径：${name}`)
    }
    if (segment.startsWith('.')) throw new Error(`更新包包含隐藏文件：${name}`)
  }
  if (segments[0] === 'test' || segments[0] === 'node_modules') {
    throw new Error(`更新包包含不允许的目录：${name}`)
  }
  return name
}

function findEndOfCentralDirectory(buffer) {
  const lowest = Math.max(0, buffer.length - 22 - 0xffff)
  for (let offset = buffer.length - 22; offset >= lowest; offset -= 1) {
    if (buffer.readUInt32LE(offset) !== ZIP_EOCD_SIGNATURE) continue
    const commentLength = buffer.readUInt16LE(offset + 20)
    if (offset + 22 + commentLength === buffer.length) return offset
  }
  return -1
}

/**
 * Read a small (non-ZIP64) zip into a Map<relative path, Buffer>.
 * Rejects absolute and traversal names, hidden/test paths, symlinks,
 * encrypted entries, duplicate names, oversized output and CRC mismatches.
 */
export function readZipEntries(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) throw new Error('更新包不是有效的 zip 文件')
  const eocd = findEndOfCentralDirectory(buffer)
  if (eocd < 0) throw new Error('更新包不是有效的 zip 文件')
  if (eocd + 22 > buffer.length) throw new Error('更新包目录损坏')
  const diskNumber = buffer.readUInt16LE(eocd + 4)
  const centralDisk = buffer.readUInt16LE(eocd + 6)
  const entryCount = buffer.readUInt16LE(eocd + 10)
  const centralSize = buffer.readUInt32LE(eocd + 12)
  const centralOffset = buffer.readUInt32LE(eocd + 16)
  if (diskNumber !== 0 || centralDisk !== 0) throw new Error('不支持分卷 zip 更新包')
  if (entryCount === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
    throw new Error('不支持 ZIP64 更新包')
  }
  if (entryCount > MAX_ARCHIVE_ENTRIES) throw new Error('更新包文件数过多')
  if (centralOffset + centralSize > eocd) throw new Error('更新包目录损坏')

  const entries = new Map()
  let cursor = centralOffset
  let totalBytes = 0
  let fileCount = 0
  for (let index = 0; index < entryCount; index += 1) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== ZIP_CENTRAL_SIGNATURE) {
      throw new Error('更新包目录损坏')
    }
    const flags = buffer.readUInt16LE(cursor + 8)
    const method = buffer.readUInt16LE(cursor + 10)
    const expectedCrc = buffer.readUInt32LE(cursor + 16)
    const compressedSize = buffer.readUInt32LE(cursor + 20)
    const uncompressedSize = buffer.readUInt32LE(cursor + 24)
    const nameLength = buffer.readUInt16LE(cursor + 28)
    const extraLength = buffer.readUInt16LE(cursor + 30)
    const commentLength = buffer.readUInt16LE(cursor + 32)
    const externalAttributes = buffer.readUInt32LE(cursor + 38)
    const localOffset = buffer.readUInt32LE(cursor + 42)
    const next = cursor + 46 + nameLength + extraLength + commentLength
    if (next > buffer.length) throw new Error('更新包目录损坏')
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8')
    cursor = next
    if (name.includes('\uFFFD')) throw new Error('更新包包含无法解码的文件名')
    if ((flags & 0x0001) !== 0) throw new Error(`不支持加密的更新包条目：${name}`)

    if (name.endsWith('/')) {
      validateArchivePath(name.slice(0, -1))
      continue
    }
    validateArchivePath(name)
    if (entries.has(name)) throw new Error(`更新包包含重复文件：${name}`)
    fileCount += 1
    if (fileCount > MAX_ARCHIVE_ENTRIES) throw new Error('更新包文件数过多')
    if (method !== 0 && method !== 8) throw new Error(`更新包使用了不支持的压缩方式：${name}`)

    const unixMode = (externalAttributes >>> 16) & 0xffff
    if (unixMode !== 0) {
      const type = unixMode & 0o170000
      if (type === 0o120000) throw new Error(`更新包不允许符号链接：${name}`)
      if (type !== 0 && type !== 0o100000) throw new Error(`更新包条目不是普通文件：${name}`)
    }

    totalBytes += uncompressedSize
    if (totalBytes > MAX_UNPACKED_BYTES) throw new Error('更新包解压后过大')
    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== ZIP_LOCAL_SIGNATURE) {
      throw new Error(`更新包条目损坏：${name}`)
    }
    const localNameLength = buffer.readUInt16LE(localOffset + 26)
    const localExtraLength = buffer.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    if (dataStart + compressedSize > buffer.length) throw new Error(`更新包条目损坏：${name}`)
    const localName = buffer.subarray(
      localOffset + 30,
      localOffset + 30 + localNameLength,
    ).toString('utf8')
    if (localName !== name) throw new Error(`更新包条目名称不一致：${name}`)
    const compressed = buffer.subarray(dataStart, dataStart + compressedSize)

    let data
    if (method === 0) {
      data = Buffer.from(compressed)
    } else {
      try {
        data = zlib.inflateRawSync(compressed, { maxOutputLength: MAX_UNPACKED_BYTES })
      } catch {
        throw new Error(`更新包解压失败：${name}`)
      }
    }
    if (data.length !== uncompressedSize) throw new Error(`更新包条目大小不符：${name}`)
    if (typeof zlib.crc32 === 'function' && (zlib.crc32(data) >>> 0) !== expectedCrc) {
      throw new Error(`更新包条目校验失败：${name}`)
    }
    entries.set(name, data)
  }
  return entries
}

/** Validate that an extracted archive is the expected plugin release. */
export function validateUpdatePackage(entries, { expectedName, expectedVersion } = {}) {
  const manifestBytes = entries.get('package.json')
  if (manifestBytes === undefined) throw new Error('更新包缺少 package.json')
  let manifest
  try {
    manifest = JSON.parse(manifestBytes.toString('utf8'))
  } catch {
    throw new Error('更新包里的 package.json 不是有效的 JSON')
  }
  if (manifest === null || typeof manifest !== 'object') throw new Error('更新包里的 package.json 无法识别')
  if (expectedName !== undefined && manifest.name !== expectedName) {
    throw new Error(`更新包的包名不符：${String(manifest.name)}`)
  }
  if (expectedVersion !== undefined && manifest.version !== expectedVersion) {
    throw new Error(`更新包的版本不符：${String(manifest.version)}（预期 ${expectedVersion}）`)
  }
  if (manifest.type !== 'module') throw new Error('更新包的 package.json 不是 ESM 模块')
  if (manifest.dsh?.bundle === undefined || typeof manifest.dsh.bundle.patch !== 'string') {
    throw new Error('更新包没有声明 DSH bundle patch')
  }
  for (const required of ['index.js', 'client.js']) {
    if (!entries.has(required)) throw new Error(`更新包缺少 ${required}`)
  }
  return manifest
}

async function readResponseBytes(response, limit, label) {
  if (response === null || response === undefined || typeof response.arrayBuffer !== 'function') {
    throw new Error(`${label}没有返回响应体`)
  }
  const declared = Number(response.headers?.get?.('content-length'))
  if (Number.isFinite(declared) && declared > limit) throw new Error(`${label}过大`)
  if (response.body !== null && response.body !== undefined && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader()
    const chunks = []
    let size = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
        size += chunk.length
        if (size > limit) throw new Error(`${label}过大`)
        chunks.push(chunk)
      }
    } catch (error) {
      try { await reader.cancel(error) } catch { /* already closed */ }
      throw error
    } finally {
      try { reader.releaseLock() } catch { /* already released */ }
    }
    return Buffer.concat(chunks)
  }
  const bytes = Buffer.from(await response.arrayBuffer())
  if (bytes.length > limit) throw new Error(`${label}过大`)
  return bytes
}

function selectAsset(release, version) {
  const assets = Array.isArray(release.assets)
    ? release.assets.filter(asset => asset !== null && typeof asset === 'object'
      && typeof asset.browser_download_url === 'string')
    : []
  const zips = assets.filter(asset => typeof asset.name === 'string' && /\.zip$/iu.test(asset.name))
  const expected = `dsh-session-sync-${version}.zip`
  const chosen = zips.find(asset => asset.name === expected)
    ?? (zips.length === 1 ? zips[0] : undefined)
  if (chosen === undefined) throw new Error(`发布 ${String(release.tag_name ?? version)} 中没有找到 zip 更新包`)
  if (!/^https?:\/\//iu.test(chosen.browser_download_url)) {
    throw new Error('更新包下载地址不是 http(s) URL')
  }
  return chosen
}

function verifyDigest(bytes, digest) {
  if (typeof digest !== 'string') return
  const separator = digest.indexOf(':')
  if (separator < 0) return
  const algorithm = digest.slice(0, separator).toLowerCase()
  const expected = digest.slice(separator + 1).toLowerCase()
  if (algorithm !== 'sha256') return
  if (!/^[0-9a-f]{64}$/u.test(expected)) throw new Error('更新包的摘要格式无效')
  const actual = createHash('sha256').update(bytes).digest('hex')
  if (actual !== expected) throw new Error('更新包 SHA-256 校验失败')
}

function timeoutSignal() {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(FETCH_TIMEOUT_MS)
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
  if (typeof timer.unref === 'function') timer.unref()
  return controller.signal
}

export class UpdateManager {
  /**
   * @param {object} options
   * @param {string} options.packageDir directory that contains this plugin's
   *   index.js (the directory that receives the update)
   * @param {string} options.stateDir local state directory (never synced)
   * @param {string} [options.currentVersion] defaults to the package's version
   * @param {string} [options.packageName] defaults to the package's name
   * @param {object} [options.config] autoUpdate / updateCheckMs / updateUrl
   * @param {(level: string, ...args: unknown[]) => void} [options.log]
   * @param {(name: string) => any} [options.service] Host service lookup
   * @param {typeof fetch} [options.fetchImpl]
   * @param {() => number} [options.now]
   */
  constructor({
    packageDir,
    stateDir,
    currentVersion,
    packageName,
    config = {},
    log,
    service,
    fetchImpl,
    now,
  } = {}) {
    if (typeof packageDir !== 'string' || packageDir === '') {
      throw new Error('UpdateManager requires packageDir')
    }
    this.packageDir = path.resolve(packageDir)
    this.stateDir = path.resolve(stateDir ?? path.join(os.homedir(), '.dsh', 'session-sync'))
    this.stateFile = path.join(this.stateDir, 'update.json')
    this.log = typeof log === 'function' ? log : () => {}
    this.fetchImpl = fetchImpl ?? globalThis.fetch
    this.now = typeof now === 'function' ? now : () => Date.now()
    this.service = typeof service === 'function' ? service : () => undefined
    this.config = config ?? {}

    if ((typeof currentVersion !== 'string' || currentVersion === '')
      || (typeof packageName !== 'string' || packageName === '')) {
      const manifest = JSON.parse(readFileSync(path.join(this.packageDir, 'package.json'), 'utf8'))
      currentVersion ??= manifest.version
      packageName ??= manifest.name
    }
    this.currentVersion = String(currentVersion)
    this.packageName = String(packageName)

    const rawInterval = this.config.updateCheckMs
    let interval = DEFAULT_UPDATE_CHECK_MS
    if (rawInterval !== undefined && rawInterval !== null) {
      const numeric = Number(rawInterval)
      if (Number.isFinite(numeric) && numeric >= 0) interval = Math.floor(numeric)
    }
    this.checkIntervalMs = interval
    this.autoUpdate = this.config.autoUpdate !== false && interval > 0
    this.updateUrl = typeof this.config.updateUrl === 'string' && this.config.updateUrl.trim() !== ''
      ? this.config.updateUrl.trim()
      : DEFAULT_UPDATE_URL

    this.state = {
      v: STATE_VERSION,
      lastCheckedAt: null,
      lastError: null,
      latestVersion: null,
      latestTag: null,
      releaseName: null,
      releaseUrl: null,
      publishedAt: null,
      notes: null,
      installedVersion: null,
      installedAt: null,
      updatedFrom: null,
      installedFiles: [],
      restartRequired: false,
      reloadError: null,
      lastReloadAt: null,
    }
    this.running = null
    this.busy = null
    this.timer = null
    this.started = false
    this.disposed = false
    this.ready = this.load().catch((error) => {
      this.log('warn', `could not load update state: ${error?.message ?? String(error)}`)
    })
  }

  async load() {
    await ensureDir(this.stateDir)
    let stored
    try {
      stored = await readJson(this.stateFile, null)
    } catch (error) {
      this.log('warn', `could not read update state: ${error?.message ?? String(error)}`)
      stored = null
    }
    if (stored !== null && stored !== undefined) {
      if (typeof stored === 'object' && stored.v === STATE_VERSION) {
        this.state = { ...this.state, ...stored }
        this.state.installedFiles = Array.isArray(stored.installedFiles)
          ? stored.installedFiles.filter(item => typeof item === 'string')
          : []
      } else {
        this.log('warn', `ignoring unsupported update state version: ${String(stored?.v)}`)
      }
    }
    // A restart has just loaded the installed version: any earlier "restart
    // required" flag is satisfied. Keep the condition narrow so a check that
    // found an update but did not install it is not mistaken for a restart.
    if (this.state.installedVersion !== null && this.state.installedVersion === this.currentVersion) {
      const changed = this.state.restartRequired === true
      this.state.restartRequired = false
      this.state.reloadError = null
      if (changed) await this.persist()
    }
  }

  async persist() {
    await ensureDir(this.stateDir)
    await writeJsonAtomic(this.stateFile, this.state)
  }

  async start() {
    if (this.disposed || this.started) return
    this.started = true
    await this.ready
    this.rearm()
  }

  dispose() {
    this.disposed = true
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
  }

  rearm() {
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
    if (this.disposed || !this.started || !this.autoUpdate) return
    const now = this.now()
    const last = Date.parse(this.state.lastCheckedAt ?? '')
    let delay
    if (Number.isFinite(last)) {
      delay = Math.max(0, last + this.checkIntervalMs - now)
      // After a freshly saved check the math lands at the interval; rounding
      // or clock skew must not turn that into a tight loop.
      if (delay < 25) delay = Math.min(25, this.checkIntervalMs)
    } else {
      delay = Math.min(this.checkIntervalMs, DEFAULT_UPDATE_START_DELAY_MS)
    }
    this.timer = setTimeout(() => {
      this.timer = null
      void this.check({ install: true, reason: 'auto' }).catch((error) => {
        this.log('warn', `automatic update failed: ${error?.message ?? String(error)}`)
      })
    }, delay)
    if (typeof this.timer.unref === 'function') this.timer.unref()
  }

  publicStatus() {
    const latest = typeof this.state.latestVersion === 'string' ? this.state.latestVersion : null
    let nextCheckAt = null
    if (this.autoUpdate && this.started && !this.disposed) {
      const last = Date.parse(this.state.lastCheckedAt ?? '')
      if (Number.isFinite(last)) nextCheckAt = new Date(last + this.checkIntervalMs).toISOString()
    }
    return {
      autoUpdate: this.autoUpdate,
      checkIntervalMs: this.checkIntervalMs,
      updateUrl: this.updateUrl,
      currentVersion: this.currentVersion,
      latestVersion: latest,
      updateAvailable: latest !== null && isNewerVersion(latest, this.currentVersion),
      installedVersion: this.state.installedVersion ?? null,
      installing: this.busy === 'downloading' || this.busy === 'installing',
      busy: this.busy,
      restartRequired: this.state.restartRequired === true,
      reloadError: this.state.reloadError ?? null,
      lastCheckedAt: this.state.lastCheckedAt ?? null,
      nextCheckAt,
      lastError: this.state.lastError ?? null,
      releaseName: this.state.releaseName ?? null,
      releaseUrl: this.state.releaseUrl ?? null,
      publishedAt: this.state.publishedAt ?? null,
      notes: this.state.notes ?? null,
      lastReloadAt: this.state.lastReloadAt ?? null,
      installedAt: this.state.installedAt ?? null,
      updatedFrom: this.state.updatedFrom ?? null,
    }
  }

  async status() {
    await this.ready
    return this.publicStatus()
  }

  /**
   * Check the release and, unless install is false, install a newer version.
   * Concurrent callers share one pass. Never rejects for an update failure:
   * the outcome is `error` and the message is also saved in public status.
   */
  check(options = {}) {
    if (this.running !== null) return this.running
    const task = (async () => {
      let result
      try {
        result = await this.runCheck(options)
      } catch (error) {
        const message = error?.message ?? String(error)
        this.state.lastCheckedAt = new Date(this.now()).toISOString()
        this.state.lastError = message
        try {
          await this.persist()
        } catch (persistError) {
          this.log('warn', `could not save update state: ${persistError?.message ?? String(persistError)}`)
        }
        this.log('warn', `update failed: ${message}`)
        result = {
          ok: false,
          outcome: 'error',
          error: message,
          fromVersion: this.currentVersion,
          toVersion: this.state.latestVersion ?? null,
        }
      } finally {
        this.busy = null
        this.running = null
        this.rearm()
      }
      return { ...result, status: this.publicStatus() }
    })()
    this.running = task
    return task
  }

  async runCheck({ install = true, reason = 'manual' } = {}) {
    await this.ready
    if (typeof this.fetchImpl !== 'function') throw new Error('当前环境没有可用的 fetch')

    this.busy = 'checking'
    this.log('info', `checking for plugin updates (${reason}): ${this.updateUrl}`)
    const response = await this.fetchImpl(this.updateUrl, {
      method: 'GET',
      redirect: 'follow',
      headers: {
        accept: 'application/vnd.github+json',
        'user-agent': `dsh-session-sync/${this.currentVersion}`,
      },
      signal: timeoutSignal(),
    })
    if (response === null || response === undefined || typeof response.status !== 'number') {
      throw new Error('更新源没有返回响应')
    }
    const releaseBytes = await readResponseBytes(response, MAX_RELEASE_BYTES, '发布信息')
    if (response.status !== 200) {
      let detail = ''
      try {
        const data = JSON.parse(releaseBytes.toString('utf8'))
        if (typeof data?.message === 'string' && data.message !== '') detail = `：${data.message}`
      } catch {
        // non-JSON error page
      }
      throw new Error(`更新源返回 HTTP ${response.status}${detail}`)
    }
    let release
    try {
      release = JSON.parse(releaseBytes.toString('utf8'))
    } catch {
      throw new Error('更新源返回的发布信息不是有效的 JSON')
    }
    if (release === null || typeof release !== 'object') throw new Error('更新源返回了无法识别的发布信息')
    if (release.draft === true || release.prerelease === true) {
      throw new Error('更新源的最新发布是预发布版本，已跳过')
    }
    const parsedVersion = releaseVersion(release)
    if (parsedVersion === null) {
      throw new Error(`发布标签不是有效的版本号：${String(release.tag_name ?? release.name ?? '')}`)
    }
    const version = versionText(parsedVersion)

    const parsedCurrent = parseVersion(this.currentVersion)
    if (parsedCurrent === null) throw new Error(`当前插件版本不是有效的版本号：${this.currentVersion}`)

    this.state.lastCheckedAt = new Date(this.now()).toISOString()
    this.state.lastError = null
    this.state.latestVersion = version
    this.state.latestTag = typeof release.tag_name === 'string' ? release.tag_name : null
    this.state.releaseName = typeof release.name === 'string' ? release.name : null
    this.state.releaseUrl = typeof release.html_url === 'string' ? release.html_url : null
    this.state.publishedAt = typeof release.published_at === 'string' ? release.published_at : null
    this.state.notes = typeof release.body === 'string' ? release.body.slice(0, 4000) : null
    await this.persist()

    if (!isNewerVersion(version, this.currentVersion)) {
      return { ok: true, outcome: 'up-to-date', fromVersion: this.currentVersion, toVersion: null }
    }
    if (!install) {
      return { ok: true, outcome: 'available', fromVersion: this.currentVersion, toVersion: version }
    }
    // The files were already swapped and the reload failed or is unavailable:
    // do not download and swap the same release again on every interval.
    if (this.state.installedVersion === version && this.state.restartRequired === true) {
      return {
        ok: true,
        outcome: 'installed',
        fromVersion: this.currentVersion,
        toVersion: version,
        alreadyInstalled: true,
      }
    }

    const asset = selectAsset(release, version)
    this.busy = 'downloading'
    this.log('info', `downloading plugin update ${version}: ${asset.browser_download_url}`)
    const downloadResponse = await this.fetchImpl(asset.browser_download_url, {
      method: 'GET',
      redirect: 'follow',
      headers: { 'user-agent': `dsh-session-sync/${this.currentVersion}` },
      signal: timeoutSignal(),
    })
    if (downloadResponse === null || downloadResponse === undefined || typeof downloadResponse.status !== 'number') {
      throw new Error('更新包下载没有返回响应')
    }
    if (downloadResponse.status !== 200) {
      throw new Error(`下载更新包失败：HTTP ${downloadResponse.status}`)
    }
    const zipBytes = await readResponseBytes(downloadResponse, MAX_ARCHIVE_BYTES, '更新包')
    if (Number.isFinite(asset.size) && asset.size > 0 && zipBytes.length !== asset.size) {
      throw new Error(`更新包大小不符：预期 ${asset.size} 字节，实际 ${zipBytes.length} 字节`)
    }
    verifyDigest(zipBytes, asset.digest)

    this.busy = 'installing'
    const entries = readZipEntries(zipBytes)
    validateUpdatePackage(entries, { expectedVersion: version, expectedName: this.packageName })
    await this.installEntries(entries, version)

    this.state.installedVersion = version
    this.state.installedAt = new Date(this.now()).toISOString()
    this.state.updatedFrom = this.currentVersion
    this.state.installedFiles = [...entries.keys()].sort()
    this.state.restartRequired = true
    this.state.reloadError = null
    this.state.lastError = null
    await this.persist()

    this.busy = 'reloading'
    const reload = await this.reload()
    if (reload.reloaded) {
      this.state.restartRequired = false
      this.state.reloadError = null
      this.state.lastReloadAt = new Date(this.now()).toISOString()
      try {
        await this.persist()
      } catch (error) {
        this.log('warn', `could not save update state after reload: ${error?.message ?? String(error)}`)
      }
      return {
        ok: true,
        outcome: 'updated',
        fromVersion: this.currentVersion,
        toVersion: version,
        reloaded: true,
      }
    }
    this.state.restartRequired = true
    this.state.reloadError = reload.detail ?? reload.error
      ?? '当前 DSH 没有启用热重载，重启后生效'
    try {
      await this.persist()
    } catch (error) {
      this.log('warn', `could not save update state: ${error?.message ?? String(error)}`)
    }
    return {
      ok: true,
      outcome: 'installed',
      fromVersion: this.currentVersion,
      toVersion: version,
      reloaded: false,
      reload,
    }
  }

  async reload() {
    let hmr
    try {
      hmr = this.service('hmr')
    } catch {
      hmr = undefined
    }
    if (hmr === undefined || hmr === null
      || typeof hmr.runExclusive !== 'function'
      || typeof hmr.reconcileProfile !== 'function') {
      return { reloaded: false, reason: 'hmr-unavailable' }
    }
    try {
      const run = () => hmr.runExclusive(() => hmr.reconcileProfile())
      // A check scheduled while HMR was applying a recomposition inherits that
      // transaction's async context (timers keep the AsyncLocalStorage store).
      // In that context runExclusive() rejects as "nested". Leave the store
      // first; the new transaction still queues behind the current one.
      const context = hmr.executing
      const nested = context !== undefined && context !== null
        && typeof context.getStore === 'function'
        && typeof context.exit === 'function'
        && context.getStore() !== undefined
      const result = nested ? await context.exit(run) : await run()
      const pending = Array.isArray(result?.pending) ? result.pending : []
      const warnings = Array.isArray(result?.warnings)
        ? result.warnings.filter(item => typeof item === 'string')
        : []
      const related = warnings.filter(item => item.includes('session-sync')
        || item.includes(this.packageName)
        || item.includes(this.packageDir))
      if (result?.restartReason !== undefined || pending.length > 0 || related.length > 0) {
        const detail = related.join('；')
          || (result?.restartReason !== undefined
            ? `热重载需要重启：${String(result.restartReason)}`
            : `${pending.length} 个模块仍需要重启才能加载`)
        this.log('warn', `plugin update installed but reload needs a restart: ${detail}`)
        return { reloaded: false, reason: 'restart-required', detail, warnings: related, pending }
      }
      return { reloaded: true }
    } catch (error) {
      const message = error?.message ?? String(error)
      this.log('warn', `plugin update installed but reload failed: ${message}`)
      return { reloaded: false, reason: 'hmr-failed', error: message }
    }
  }

  /**
   * Copy the current plugin directory (including .git, test and other files
   * that are not part of the release) into a sibling staging directory,
   * overlay the release files, then swap directories. A failure during the
   * swap restores the original directory.
   */
  async installEntries(entries, version) {
    const parent = path.dirname(this.packageDir)
    const base = path.basename(this.packageDir)
    const unique = `${randomUUID().slice(0, 8)}`
    const staging = path.join(parent, `.${base}.update-${version}-${unique}`)
    const backup = path.join(parent, `.${base}.backup-${version}-${unique}`)
    let movedOld = false
    let movedNew = false
    let committed = false
    try {
      await fsp.cp(this.packageDir, staging, {
        recursive: true,
        force: true,
        verbatimSymlinks: true,
        preserveTimestamps: true,
      })

      // Files managed by the previous release but absent from the new one are
      // removed from the staged copy. Anything else (for example .git) stays.
      const oldFiles = Array.isArray(this.state.installedFiles) ? this.state.installedFiles : []
      for (const relative of oldFiles) {
        if (entries.has(relative)) continue
        const target = path.join(staging, relative)
        if (!isInside(target, staging) || target === staging) continue
        try {
          await fsp.rm(target, { force: true })
        } catch {
          // a stale file that cannot be removed is not worth aborting over
        }
      }

      for (const [relative, data] of entries) {
        const target = path.join(staging, relative)
        if (!isInside(target, staging) || target === staging) {
          throw new Error(`更新包路径越界：${relative}`)
        }
        await fsp.mkdir(path.dirname(target), { recursive: true })
        const existing = await fsp.lstat(target).catch(() => undefined)
        if (existing !== undefined && (existing.isSymbolicLink() || existing.isDirectory())) {
          await fsp.rm(target, { recursive: true, force: true })
        }
        await fsp.writeFile(target, data)
      }

      const stagedManifest = JSON.parse(await fsp.readFile(path.join(staging, 'package.json'), 'utf8'))
      if (stagedManifest.name !== this.packageName || stagedManifest.version !== version) {
        throw new Error('暂存目录中的 package.json 与更新版本不一致')
      }

      await fsp.rename(this.packageDir, backup)
      movedOld = true
      await fsp.rename(staging, this.packageDir)
      movedNew = true
      committed = true
      try {
        await fsp.rm(backup, { recursive: true, force: true })
      } catch (error) {
        this.log('warn', `could not remove the old plugin backup ${backup}: ${error?.message ?? String(error)}`)
      }
    } catch (error) {
      if (movedNew) {
        try {
          await fsp.rename(this.packageDir, staging)
          movedNew = false
        } catch {
          // leave the backup for manual recovery
        }
      }
      if (movedOld) {
        try {
          await fsp.rename(backup, this.packageDir)
          movedOld = false
        } catch (restoreError) {
          this.log('error', `could not restore plugin directory from ${backup}: ${restoreError?.message ?? String(restoreError)}`)
        }
      }
      throw error
    } finally {
      if (!committed && !movedNew) {
        try {
          await fsp.rm(staging, { recursive: true, force: true })
        } catch {
          // best effort cleanup
        }
      }
    }
  }
}
