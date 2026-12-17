/**
 * Self-update tests: semver comparison, zip validation, staged installation,
 * HMR reload outcomes, restart fallback and the automatic timer.
 *
 * Everything runs offline against an injected fetch implementation and a
 * temporary plugin directory; the real plugin directory is never touched.
 */
import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import {
  DEFAULT_UPDATE_URL,
  UpdateManager,
  compareVersions,
  parseVersion,
  readZipEntries,
  validateUpdatePackage,
} from '../lib/updater.js'

const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'session-sync-updater-'))
const UPDATE_URL = 'https://updates.example.test/releases/latest'

const quiet = () => {}

function makeZip(files) {
  const chunks = []
  const central = []
  let offset = 0
  for (const file of files) {
    const data = Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data)
    const name = Buffer.from(file.name, 'utf8')
    const compressed = zlib.deflateRawSync(data)
    const checksum = (zlib.crc32(data) >>> 0)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(8, 8)
    local.writeUInt32LE(checksum, 14)
    local.writeUInt32LE(compressed.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)

    const entry = Buffer.alloc(46)
    entry.writeUInt32LE(0x02014b50, 0)
    entry.writeUInt16LE((3 << 8) | 20, 4)
    entry.writeUInt16LE(20, 6)
    entry.writeUInt16LE(0x0800, 8)
    entry.writeUInt16LE(8, 10)
    entry.writeUInt32LE(checksum, 16)
    entry.writeUInt32LE(compressed.length, 20)
    entry.writeUInt32LE(data.length, 24)
    entry.writeUInt16LE(name.length, 28)
    entry.writeUInt32LE(((file.mode ?? 0o100644) << 16) >>> 0, 38)
    entry.writeUInt32LE(offset, 42)

    chunks.push(local, name, compressed)
    central.push(entry, name)
    offset += local.length + name.length + compressed.length
  }
  const centralDirectory = Buffer.concat(central)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(files.length, 8)
  eocd.writeUInt16LE(files.length, 10)
  eocd.writeUInt32LE(centralDirectory.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...chunks, centralDirectory, eocd])
}

function releasePayload(version, zipBytes, overrides = {}) {
  return {
    tag_name: `v${version}`,
    name: `v${version}`,
    draft: false,
    prerelease: false,
    body: `Release notes for ${version}`,
    html_url: `https://example.test/releases/v${version}`,
    published_at: '2026-12-18T00:00:00Z',
    assets: [{
      name: `dsh-session-sync-${version}.zip`,
      size: zipBytes.length,
      digest: `sha256:${createHash('sha256').update(zipBytes).digest('hex')}`,
      browser_download_url: `https://downloads.example.test/${version}.zip`,
    }],
    ...overrides,
  }
}

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function bytesResponse(bytes) {
  return new Response(bytes, { status: 200, headers: { 'content-type': 'application/zip' } })
}

async function makePlugin(parent, version) {
  const dir = path.join(parent, 'plugin')
  await fsp.mkdir(path.join(dir, 'lib'), { recursive: true })
  await fsp.mkdir(path.join(dir, '.git'), { recursive: true })
  await fsp.mkdir(path.join(dir, 'test'), { recursive: true })
  await fsp.writeFile(path.join(dir, 'package.json'), JSON.stringify({
    name: '@local/session-sync',
    version,
    private: true,
    type: 'module',
    exports: { '.': './index.js', './client': './client.js' },
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  }, null, 2))
  await fsp.writeFile(path.join(dir, 'index.js'), `export const version = '${version}'\n`)
  await fsp.writeFile(path.join(dir, 'client.js'), `window.__syncVersion = '${version}'\n`)
  await fsp.writeFile(path.join(dir, 'lib', 'engine.js'), `export const engine = '${version}'\n`)
  await fsp.writeFile(path.join(dir, 'cordis.patch.yml'), `- insert:\n    - id: session-sync\n      name: '@local/session-sync'\n`)
  await fsp.writeFile(path.join(dir, 'README.md'), `# v${version}\n`)
  await fsp.writeFile(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  await fsp.writeFile(path.join(dir, 'test', 'keep.mjs'), '// preserved non-package file\n')
  return dir
}

function releaseFiles(version, extra = {}) {
  const files = [
    ['package.json', JSON.stringify({
      name: '@local/session-sync',
      version,
      private: true,
      type: 'module',
      exports: { '.': './index.js', './client': './client.js' },
      dsh: { bundle: { patch: './cordis.patch.yml' } },
    }, null, 2)],
    ['index.js', `export const version = '${version}'\n`],
    ['client.js', `window.__syncVersion = '${version}'\n`],
    ['lib/engine.js', `export const engine = '${version}'\n`],
    ['cordis.patch.yml', `- insert:\n    - id: session-sync\n      name: '@local/session-sync'\n`],
    ['README.md', `# v${version}\n`],
  ]
  for (const [name, data] of Object.entries(extra)) files.push([name, data])
  return files.map(([name, data]) => ({ name, data }))
}

function makeManager(dir, stateDir, options = {}) {
  return new UpdateManager({
    packageDir: dir,
    stateDir,
    currentVersion: '0.15.0',
    packageName: '@local/session-sync',
    config: { autoUpdate: false, updateUrl: UPDATE_URL, ...options.config },
    fetchImpl: options.fetchImpl,
    service: options.service,
    now: options.now,
    log: quiet,
  })
}

function makeFetch(release, zipBytes) {
  const calls = []
  const fetchImpl = async (url) => {
    calls.push(url)
    if (url === UPDATE_URL) return jsonResponse(release)
    if (url === release.assets[0].browser_download_url) return bytesResponse(zipBytes)
    return jsonResponse({ message: 'not found' }, 404)
  }
  return { calls, fetchImpl }
}

async function leftoverStaging(parent) {
  return (await fsp.readdir(parent)).filter(name => name.startsWith('.'))
}

/* ------------------------------------------------------------------ */
/* semver                                                              */
/* ------------------------------------------------------------------ */
assert.equal(parseVersion('v1.2.3').major, 1)
assert.equal(parseVersion('not-a-version'), null)
assert.equal(compareVersions('0.16.0', '0.15.9'), 1)
assert.equal(compareVersions('v1.0.0', '1.0.0'), 0)
assert.equal(compareVersions('1.0.0-alpha', '1.0.0'), -1)
assert.equal(compareVersions('1.0.0-alpha.1', '1.0.0-alpha.2'), -1)
assert.equal(compareVersions('1.0.0-beta', '1.0.0-alpha'), 1)
assert.equal(compareVersions('garbage', '1.0.0'), null)

/* ------------------------------------------------------------------ */
/* zip rejection                                                       */
/* ------------------------------------------------------------------ */
{
  const ok = makeZip(releaseFiles('0.16.0'))
  const entries = readZipEntries(ok)
  assert.equal(entries.get('package.json').toString('utf8').includes('0.16.0'), true)
  assert.equal(validateUpdatePackage(entries, {
    expectedName: '@local/session-sync',
    expectedVersion: '0.16.0',
  }).version, '0.16.0')
  assert.throws(
    () => validateUpdatePackage(entries, { expectedVersion: '0.17.0' }),
    /版本不符/u,
  )
  assert.throws(
    () => readZipEntries(makeZip([...releaseFiles('0.16.0'), { name: '../evil.js', data: 'x' }])),
    /不安全的路径/u,
  )
  assert.throws(
    () => readZipEntries(makeZip([...releaseFiles('0.16.0'), { name: '.git/config', data: 'x' }])),
    /隐藏文件/u,
  )
  assert.throws(
    () => readZipEntries(makeZip([...releaseFiles('0.16.0'), { name: 'test/extra.mjs', data: 'x' }])),
    /不允许的目录/u,
  )
  assert.throws(
    () => readZipEntries(makeZip([...releaseFiles('0.16.0'), {
      name: 'link-to-etc', data: '/etc/passwd', mode: 0o120777,
    }])),
    /符号链接/u,
  )
  assert.throws(
    () => readZipEntries(makeZip([...releaseFiles('0.16.0'), { name: 'index.js', data: 'dupe' }])),
    /重复文件/u,
  )
  assert.throws(() => readZipEntries(Buffer.from('not a zip')), /有效的 zip/u)
}

/* ------------------------------------------------------------------ */
/* up to date                                                          */
/* ------------------------------------------------------------------ */
{
  const dir = await makePlugin(path.join(root, 'up-to-date'), '0.15.0')
  const stateDir = path.join(root, 'up-to-date', 'state')
  const zip = makeZip(releaseFiles('0.15.0'))
  const { calls, fetchImpl } = makeFetch(releasePayload('0.15.0', zip), zip)
  const manager = makeManager(dir, stateDir, { fetchImpl })
  const before = await manager.status()
  assert.equal(before.currentVersion, '0.15.0')
  assert.equal(before.autoUpdate, false)
  const result = await manager.check({ install: true, reason: 'test' })
  assert.equal(result.outcome, 'up-to-date')
  assert.equal(result.status.updateAvailable, false)
  assert.equal(result.status.latestVersion, '0.15.0')
  assert.equal(calls.length, 1)
  assert.equal(await fsp.readFile(path.join(dir, 'package.json'), 'utf8').then(JSON.parse).then(pkg => pkg.version), '0.15.0')
  manager.dispose()
}

/* ------------------------------------------------------------------ */
/* successful install + HMR reload, preserving non-package files       */
/* ------------------------------------------------------------------ */
{
  const parent = path.join(root, 'happy')
  const dir = await makePlugin(parent, '0.15.0')
  const stateDir = path.join(parent, 'state')
  const zip = makeZip(releaseFiles('0.16.0', { 'lib/added.js': 'export const added = true\n' }))
  const { calls, fetchImpl } = makeFetch(releasePayload('0.16.0', zip), zip)
  let reconcileCalls = 0
  let exclusiveCalls = 0
  const hmr = {
    runExclusive(operation) {
      exclusiveCalls += 1
      return operation()
    },
    async reconcileProfile() {
      reconcileCalls += 1
      return { warnings: [], pending: [] }
    },
  }
  const manager = makeManager(dir, stateDir, { fetchImpl, service: () => hmr })
  const result = await manager.check({ install: true, reason: 'test' })
  assert.equal(result.ok, true)
  assert.equal(result.outcome, 'updated')
  assert.equal(result.fromVersion, '0.15.0')
  assert.equal(result.toVersion, '0.16.0')
  assert.equal(result.status.restartRequired, false)
  assert.equal(result.status.installedVersion, '0.16.0')
  assert.equal(reconcileCalls, 1)
  assert.equal(exclusiveCalls, 1)
  assert.equal(calls.filter(url => url === UPDATE_URL).length, 1)
  assert.equal(calls.filter(url => url.endsWith('0.16.0.zip')).length, 1)

  const pkg = JSON.parse(await fsp.readFile(path.join(dir, 'package.json'), 'utf8'))
  assert.equal(pkg.version, '0.16.0')
  assert.equal(await fsp.readFile(path.join(dir, 'index.js'), 'utf8'), "export const version = '0.16.0'\n")
  assert.equal(await fsp.readFile(path.join(dir, 'lib', 'added.js'), 'utf8'), 'export const added = true\n')
  assert.equal(await fsp.readFile(path.join(dir, '.git', 'HEAD'), 'utf8'), 'ref: refs/heads/main\n')
  assert.equal(await fsp.readFile(path.join(dir, 'test', 'keep.mjs'), 'utf8'), '// preserved non-package file\n')
  assert.deepEqual(await leftoverStaging(parent), [])

  // A new release without lib/added.js removes the file this updater installed.
  const zip2 = makeZip(releaseFiles('0.16.1'))
  const second = makeFetch(releasePayload('0.16.1', zip2), zip2)
  const manager2 = makeManager(dir, stateDir, {
    fetchImpl: second.fetchImpl,
    service: () => hmr,
  })
  manager2.currentVersion = '0.16.0'
  const result2 = await manager2.check({ install: true, reason: 'test' })
  assert.equal(result2.outcome, 'updated')
  await assert.rejects(fsp.access(path.join(dir, 'lib', 'added.js')))
  assert.equal(await fsp.readFile(path.join(dir, '.git', 'HEAD'), 'utf8'), 'ref: refs/heads/main\n')
  assert.equal(JSON.parse(await fsp.readFile(path.join(dir, 'package.json'), 'utf8')).version, '0.16.1')
manager.dispose()
  manager2.dispose()
}

/* ------------------------------------------------------------------ */
/* a check that inherits an HMR transaction context must still reload  */
/* ------------------------------------------------------------------ */
{
  const parent = path.join(root, 'nested-hmr-context')
  const dir = await makePlugin(parent, '0.15.0')
  const stateDir = path.join(parent, 'state')
  const zip = makeZip(releaseFiles('0.16.0'))
  const { fetchImpl } = makeFetch(releasePayload('0.16.0', zip), zip)
  const context = new AsyncLocalStorage()
  let reconcileCalls = 0
  const hmr = {
    executing: context,
    runExclusive(operation) {
      if (context.getStore()) {
        return Promise.reject(new Error('HMR transactions cannot be nested'))
      }
      return Promise.resolve().then(() => context.run(true, operation))
    },
    async reconcileProfile() {
      reconcileCalls += 1
      return { warnings: [], pending: [] }
    },
  }
  const manager = makeManager(dir, stateDir, { fetchImpl, service: () => hmr })
  // This mirrors a check timer created while HMR is applying a profile
  // recomposition: timers retain that transaction's AsyncLocalStorage store.
  const result = await context.run(true, () => manager.check({ install: true, reason: 'test' }))
  assert.equal(result.outcome, 'updated')
  assert.equal(result.status.restartRequired, false)
  assert.equal(result.status.reloadError, null)
  assert.equal(reconcileCalls, 1)
  manager.dispose()
}

/* ------------------------------------------------------------------ */
/* no HMR: installed, restart-required, no repeated download/swap      */
/* ------------------------------------------------------------------ */
{
  const parent = path.join(root, 'restart')
  const dir = await makePlugin(parent, '0.15.0')
  const stateDir = path.join(parent, 'state')
  const zip = makeZip(releaseFiles('0.16.0'))
  const { calls, fetchImpl } = makeFetch(releasePayload('0.16.0', zip), zip)
  const manager = makeManager(dir, stateDir, { fetchImpl, service: () => undefined })
  const first = await manager.check({ install: true, reason: 'test' })
  assert.equal(first.outcome, 'installed')
  assert.equal(first.status.restartRequired, true)
  assert.equal(first.status.installedVersion, '0.16.0')
  assert.match(first.status.reloadError, /热重载/u)
  const assetCalls = () => calls.filter(url => url.endsWith('0.16.0.zip')).length
  assert.equal(assetCalls(), 1)

  const again = await manager.check({ install: true, reason: 'test' })
  assert.equal(again.outcome, 'installed')
  assert.equal(again.alreadyInstalled, true)
  assert.equal(assetCalls(), 1)

  // Launching the new version clears the restart flag because the installed
  // version is now the code that is running.
  const relaunched = makeManager(dir, stateDir, {
    fetchImpl,
    service: () => undefined,
  })
  relaunched.currentVersion = '0.16.0'
  const state = await relaunched.status()
  assert.equal(state.restartRequired, false)
  assert.equal(state.installedVersion, '0.16.0')
  const updated = await relaunched.check({ install: false, reason: 'test' })
  assert.equal(updated.outcome, 'up-to-date')
  manager.dispose()
  relaunched.dispose()
}

/* ------------------------------------------------------------------ */
/* failed HMR reload and failed verification leave consistent state    */
/* ------------------------------------------------------------------ */
{
  const parent = path.join(root, 'hmr-failed')
  const dir = await makePlugin(parent, '0.15.0')
  const stateDir = path.join(parent, 'state')
  const zip = makeZip(releaseFiles('0.16.0'))
  const { fetchImpl } = makeFetch(releasePayload('0.16.0', zip), zip)
  let attempts = 0
  const hmr = {
    runExclusive(operation) { return operation() },
    async reconcileProfile() {
      attempts += 1
      if (attempts === 1) throw new Error('boom')
      return { warnings: ['session-sync entry failed to activate'], pending: [] }
    },
  }
  const manager = makeManager(dir, stateDir, { fetchImpl, service: () => hmr })
  const failedReload = await manager.check({ install: true, reason: 'test' })
  assert.equal(failedReload.outcome, 'installed')
  assert.equal(failedReload.status.restartRequired, true)
  assert.match(failedReload.status.reloadError, /boom/u)
  const warned = await manager.check({ install: true, reason: 'test' })
  assert.equal(warned.alreadyInstalled, true)
  assert.equal(warned.status.restartRequired, true)
  manager.dispose()
}

{
  const parent = path.join(root, 'digest')
  const dir = await makePlugin(parent, '0.15.0')
  const stateDir = path.join(parent, 'state')
  const zip = makeZip(releaseFiles('0.16.0'))
  const bad = releasePayload('0.16.0', zip)
  bad.assets[0].digest = `sha256:${'0'.repeat(64)}`
  const { fetchImpl } = makeFetch(bad, zip)
  const manager = makeManager(dir, stateDir, { fetchImpl, service: () => undefined })
  const result = await manager.check({ install: true, reason: 'test' })
  assert.equal(result.ok, false)
  assert.equal(result.outcome, 'error')
  assert.match(result.error, /SHA-256/u)
  assert.match(result.status.lastError, /SHA-256/u)
  assert.equal(result.status.updateAvailable, true)
  assert.equal(result.status.restartRequired, false)
  assert.equal(JSON.parse(await fsp.readFile(path.join(dir, 'package.json'), 'utf8')).version, '0.15.0')
  assert.equal(await fsp.readFile(path.join(dir, 'index.js'), 'utf8'), "export const version = '0.15.0'\n")
  assert.deepEqual(await leftoverStaging(parent), [])
  manager.dispose()
}

/* ------------------------------------------------------------------ */
/* HTTP errors are reported without touching the installation          */
/* ------------------------------------------------------------------ */
{
  const dir = await makePlugin(path.join(root, 'http-error'), '0.15.0')
  const stateDir = path.join(root, 'http-error', 'state')
  const manager = makeManager(dir, stateDir, {
    fetchImpl: async () => jsonResponse({ message: 'API rate limit exceeded' }, 403),
  })
  const result = await manager.check({ install: true, reason: 'test' })
  assert.equal(result.ok, false)
  assert.equal(result.outcome, 'error')
  assert.match(result.error, /HTTP 403/u)
  assert.match(result.error, /API rate limit exceeded/u)
  assert.equal(JSON.parse(await fsp.readFile(path.join(dir, 'package.json'), 'utf8')).version, '0.15.0')
  manager.dispose()
}

/* ------------------------------------------------------------------ */
/* the automatic timer checks and re-arms only when enabled            */
/* ------------------------------------------------------------------ */
{
  const parent = path.join(root, 'timer')
  const dir = await makePlugin(parent, '0.15.0')
  const stateDir = path.join(parent, 'state')
  const zip = makeZip(releaseFiles('0.16.0'))
  const { calls, fetchImpl } = makeFetch(releasePayload('0.16.0', zip), zip)
  const manager = makeManager(dir, stateDir, {
    fetchImpl,
    config: { autoUpdate: true, updateCheckMs: 40 },
    service: () => undefined,
  })
  await manager.start()
  const deadline = Date.now() + 3000
  while (Date.now() < deadline) {
    if (calls.includes(UPDATE_URL)) break
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(calls.includes(UPDATE_URL), true, 'automatic check should run')
  while (Date.now() < deadline) {
    const now = JSON.parse(await fsp.readFile(path.join(dir, 'package.json'), 'utf8')).version
    if (now === '0.16.0') break
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(JSON.parse(await fsp.readFile(path.join(dir, 'package.json'), 'utf8')).version, '0.16.0')
  const afterFirst = calls.length
  manager.dispose()
  await new Promise(resolve => setTimeout(resolve, 160))
  assert.equal(calls.length, afterFirst, 'dispose must stop the automatic timer')
}

await fsp.rm(root, { recursive: true, force: true })
assert.ok(DEFAULT_UPDATE_URL.startsWith('https://api.github.com/'))
console.log('updater OK')
