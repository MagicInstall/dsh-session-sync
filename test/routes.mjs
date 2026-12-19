/**
 * Route-level test for the session-sync web endpoints.
 *
 * Verifies the token gate, the workspace list returned with the partials, and
 * the exclude/include action that the workspace cloud-icon menu calls.
 */
import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { apply } from '../index.js'
import { PROTOCOL_VERSION } from '../lib/engine.js'

const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'session-sync-routes-'))
const pluginVersion = JSON.parse(
  await fsp.readFile(new URL('../package.json', import.meta.url), 'utf8'),
).version
const workspaceDir = path.join(root, 'ws-a')
await fsp.mkdir(workspaceDir, { recursive: true })

const workspace = {
  id: 'ws-local-1',
  path: workspaceDir,
  title: 'Routes workspace',
  sessionIds: [],
  async attachSession() {},
  async setTitle() {},
}
const registry = {
  list: () => [workspace],
  async create() { return workspace },
  async delete() { return true },
}
const persistence = {
  async list() { return [] },
  async stat() { return undefined },
  async open() { throw new Error('no sessions') },
  async create() { throw new Error('no sessions') },
}

const routes = new Map()
const commands = []
const tools = []
const injectionListeners = []
const webServer = {
  getOrigin: () => 'http://127.0.0.1:0',
  register(options) {
    routes.set(options.path, options)
    return () => { routes.delete(options.path) }
  },
}

const disposers = []
const services = {
  sessionPersistence: persistence,
  workspaceRegistry: registry,
  webServer,
  agents: { get: () => undefined },
  sessions: { get: () => undefined },
  commands: {
    register(definition) {
      commands.push(definition)
      return () => {}
    },
  },
  tools: {
    register(definition) {
      tools.push(definition)
      return () => {}
    },
  },
}
const ctx = {
  logger: () => ({ info() {}, warn() {}, error() {} }),
  on(name, listener) {
    if (name !== 'webserver/index-inject') return () => {}
    injectionListeners.push(listener)
    return () => {
      const at = injectionListeners.indexOf(listener)
      if (at !== -1) injectionListeners.splice(at, 1)
    }
  },
  effect(fn) {
    const disposer = fn()
    if (typeof disposer === 'function') disposers.push(disposer)
  },
  get(name) { return services[name] },
  emit(name, ...args) {
    if (name !== 'webserver/index-inject') return
    for (const listener of [...injectionListeners]) listener(...args)
  },
}

apply(ctx, {
  defaultWorkspaceClosed: false,
  syncDir: path.join(root, 'shared'),
  incrementsDir: path.join(root, 'out'),
  stateDir: path.join(root, 'state'),
  autoSyncMs: 0,
  autoUpdate: false,
  // Deliberately unreachable so the update route is exercised without a network.
  updateUrl: 'http://127.0.0.1:1/releases/latest',
})
await new Promise(resolve => setTimeout(resolve, 80))

// The Desktop shell renders its own static index, so the token must arrive as
// a structured boot row instead of a raw tap. A served page receives the same
// row plus the meta fragment the client can rediscover.
const table = []
ctx.emit('webserver/index-inject', table, {})
const globalRow = table.find(row => row.kind === 'global' && row.name === '__DSH_SESSION_SYNC__')
assert.ok(globalRow !== undefined)
assert.equal(globalRow.value.route, '/plugins/session-sync/partials')
assert.equal(globalRow.value.action, '/plugins/session-sync/workspaces')
assert.equal(globalRow.value.ops, '/plugins/session-sync/ops')
const token = globalRow.value.token
assert.ok(typeof token === 'string' && token !== '')
const metaRow = table.find(row => row.kind === 'html')
assert.ok(metaRow !== undefined && metaRow.html.includes(token))
assert.equal((metaRow.html.match(/dsh-session-sync-token/gu) ?? []).length, 1)
assert.ok(metaRow.html.includes('dsh-session-sync-ops'))

// Two emits into one table (or a stale listener) must leave a single pair.
const twice = []
ctx.emit('webserver/index-inject', twice, {})
ctx.emit('webserver/index-inject', twice, {})
assert.equal(twice.filter(row => row.kind === 'global' && row.name === '__DSH_SESSION_SYNC__').length, 1)
assert.equal(twice.filter(row => row.kind === 'html' && row.html.includes('dsh-session-sync-token')).length, 1)
const actionPath = globalRow.value.action

const partialsRoute = routes.get('/plugins/session-sync/partials')
const actionRoute = routes.get(actionPath)
const opsRoute = routes.get('/plugins/session-sync/ops')
assert.equal(typeof partialsRoute?.resource, 'function')
assert.equal(typeof actionRoute?.handler, 'function')
assert.equal(typeof opsRoute?.handler, 'function')

const getPartials = () => partialsRoute.resource(new Request('http://test/plugins/session-sync/partials', {
  headers: { 'x-session-sync-token': token },
}))

const post = async (route, { method = 'POST', token: supplied = token, body, raw } = {}) => {
  const payload = raw ?? (body === undefined ? '' : JSON.stringify(body))
  const req = Readable.from(payload === '' ? [] : [Buffer.from(payload)])
  req.method = method
  req.headers = {}
  if (supplied !== undefined) req.headers['x-session-sync-token'] = supplied
  const res = {
    writableEnded: false,
    statusCode: 0,
    headers: {},
    text: '',
    writeHead(status, headers) {
      this.statusCode = status
      this.headers = headers
    },
    end(chunk) {
      if (chunk !== undefined) this.text += chunk
      this.writableEnded = true
    },
  }
  await route.handler(req, res)
  return {
    status: res.statusCode,
    json: res.text === '' ? undefined : JSON.parse(res.text),
  }
}
const postAction = options => post(actionRoute, options)
const postOps = options => post(opsRoute, options)

const forbidden = await partialsRoute.resource(new Request('http://test/plugins/session-sync/partials'))
assert.equal(forbidden.status, 403)

const first = await getPartials()
assert.equal(first.status, 200)
const firstBody = await first.json()
assert.ok(Array.isArray(firstBody.partials))
assert.ok(Array.isArray(firstBody.branchGroups))
assert.equal(firstBody.enabled, true)
assert.equal(firstBody.lastError, null)
assert.equal(typeof firstBody.update?.currentVersion, 'string')
assert.equal(firstBody.update.autoUpdate, false)
assert.equal(firstBody.compatibility.ok, true)
assert.equal(firstBody.compatibility.localVersion, pluginVersion)
assert.equal(firstBody.compatibility.localProtocolVersion, PROTOCOL_VERSION)
assert.equal(firstBody.pluginVersion, pluginVersion)
assert.equal(firstBody.protocolVersion, PROTOCOL_VERSION)
assert.ok(firstBody.lastSyncAt === null || typeof firstBody.lastSyncAt === 'string')
const initial = firstBody.workspaces.find(item => item.workspaceId === 'ws-local-1')
assert.ok(initial !== undefined)
assert.equal(initial.excluded, false)

const initialOwner = initial.owner
assert.ok(typeof initialOwner === 'string' && initialOwner !== '')
assert.equal(initial.isOwner, true)
assert.equal(initial.closed, false)
assert.equal(initial.closing, false)

// A participant that never seals keeps close in the `closing` state; the
// creator can then force-seal via the same route.
await fsp.mkdir(path.join(root, 'shared', 'meta', 'workspaces'), { recursive: true })
await fsp.mkdir(path.join(root, 'shared', 'meta', 'devices'), { recursive: true })
await fsp.writeFile(path.join(root, 'shared', 'meta', 'devices', 'peer-1.json'), JSON.stringify({
  id: 'peer-1', name: 'Peer One', lastSeenAt: new Date().toISOString(),
  pluginVersion, protocolVersion: PROTOCOL_VERSION,
}))
await fsp.writeFile(
  path.join(root, 'shared', 'meta', 'workspaces', 'peer-1.json'),
  JSON.stringify({
    v: 1,
    pluginVersion, protocolVersion: PROTOCOL_VERSION,
    deviceId: 'peer-1',
    workspaces: [{ key: initial.key, title: 'Routes workspace', path: '/nonexistent' }],
  }),
)
const closing = await postAction({ body: { workspaceId: 'ws-local-1', action: 'close' } })
assert.equal(closing.status, 200)
assert.equal(closing.json.ok, true)
assert.equal(closing.json.closing, true)
assert.equal(closing.json.closed, false)
const closingState = closing.json.workspaces.find(item => item.workspaceId === 'ws-local-1')
assert.equal(closingState?.closing, true)
assert.equal(closingState?.closed, false)
const forceClosed = await postAction({
  body: { workspaceId: 'ws-local-1', action: 'close', force: true },
})
assert.equal(forceClosed.status, 200)
assert.equal(forceClosed.json.ok, true)
assert.equal(forceClosed.json.closed, true)
assert.equal(forceClosed.json.workspaces.find(item => item.workspaceId === 'ws-local-1')?.closed, true)
assert.equal(forceClosed.json.workspaces.find(item => item.workspaceId === 'ws-local-1')?.excluded, true)
const reopened = await postAction({ body: { workspaceId: 'ws-local-1', action: 'reopen' } })
assert.equal(reopened.status, 200)
assert.equal(reopened.json.ok, true)
assert.equal(reopened.json.closed, false)
assert.equal(reopened.json.workspaces.find(item => item.workspaceId === 'ws-local-1')?.closed, false)
assert.equal(reopened.json.workspaces.find(item => item.workspaceId === 'ws-local-1')?.excluded, false)

// The cloud-menu "become creator" action is routed to the same-named engine
// operation. Here this machine is already the creator, so it is a no-op.
const becomeCreator = await postAction({ body: { workspaceId: 'ws-local-1', action: 'become-creator' } })
assert.equal(becomeCreator.status, 200)
assert.equal(becomeCreator.json.ok, true)
assert.equal(becomeCreator.json.alreadyOwner, true)

const excluded = await postAction({ body: { workspaceId: 'ws-local-1', excluded: true } })
assert.equal(excluded.status, 200)
assert.equal(excluded.json.ok, true)
assert.equal(excluded.json.workspaces.find(item => item.workspaceId === 'ws-local-1')?.excluded, true)
const afterExclude = await (await getPartials()).json()
assert.equal(afterExclude.workspaces.find(item => item.workspaceId === 'ws-local-1')?.excluded, true)

const included = await postAction({ body: { workspaceId: 'ws-local-1', excluded: false } })
assert.equal(included.status, 200)
assert.equal(included.json.workspaces.find(item => item.workspaceId === 'ws-local-1')?.excluded, false)

assert.equal((await postAction({ token: 'wrong-token', body: { workspaceId: 'ws-local-1' } })).status, 403)
assert.equal((await postAction({ method: 'GET' })).status, 405)
assert.equal((await postAction({ raw: 'not json' })).status, 400)
assert.equal((await postAction({ body: {} })).status, 400)
assert.equal((await postAction({ body: { workspaceId: 'ws-local-1', action: 'launch' } })).status, 400)

// The plugin page's action menu uses the ops route for whole-plugin actions.
const statusResult = await postOps({ body: { action: 'status' } })
assert.equal(statusResult.status, 200)
assert.equal(statusResult.json.ok, true)
assert.equal(statusResult.json.status.enabled, true)
assert.match(statusResult.json.status.syncDir, /shared/u)
assert.ok(Array.isArray(statusResult.json.status.peers))
assert.ok(Array.isArray(statusResult.json.status.workspaces))
assert.equal(typeof statusResult.json.status.lastSyncAt, 'string')
assert.equal(typeof statusResult.json.status.outbox.files, 'number')

const verifyResult = await postOps({ body: { action: 'verify' } })
assert.equal(verifyResult.status, 200)
assert.equal(verifyResult.json.ok, true)
assert.deepEqual(verifyResult.json.reports, [])
assert.ok(Array.isArray(verifyResult.json.status.peers))

// A peer catalog that names a session this machine lacks is a negative
// comparison, not a failed request: the route must pass `ok: false` through
// with per-peer reports so the client can render the dialog.
const sharedMeta = path.join(root, 'shared', 'meta')
await fsp.mkdir(path.join(sharedMeta, 'devices'), { recursive: true })
await fsp.mkdir(path.join(sharedMeta, 'catalog'), { recursive: true })
await fsp.writeFile(path.join(sharedMeta, 'devices', 'peer-1.json'), JSON.stringify({
  id: 'peer-1', name: 'Peer One', lastSeenAt: new Date().toISOString(),
  pluginVersion, protocolVersion: PROTOCOL_VERSION,
}))
await fsp.writeFile(path.join(sharedMeta, 'catalog', 'peer-1.json'), JSON.stringify({
  v: 1, pluginVersion, protocolVersion: PROTOCOL_VERSION, deviceId: 'peer-1', sessions: { 'sess-missing': { seq: 3 } },
}))
const mismatch = await postOps({ body: { action: 'verify' } })
assert.equal(mismatch.status, 200)
assert.equal(mismatch.json.ok, false)
assert.equal(mismatch.json.reports.length, 1)
assert.equal(mismatch.json.reports[0].peer, 'Peer One')
assert.equal(mismatch.json.reports[0].missing, 1)
assert.deepEqual(mismatch.json.reports[0].samples, [{ kind: 'missing', sessionId: 'sess-missing' }])

const syncResult = await postOps({ body: { action: 'sync' } })
assert.equal(syncResult.status, 200)
assert.equal(syncResult.json.ok, true)
assert.equal(syncResult.json.skipped, null)
assert.ok(syncResult.json.status !== undefined)

// The update action reports an unreachable update source as an ordinary
// failed operation and records it in the update section of the status.
const updateResult = await postOps({ body: { action: 'update' } })
assert.equal(updateResult.status, 200)
assert.equal(updateResult.json.ok, false)
assert.equal(updateResult.json.outcome, 'error')
assert.equal(typeof updateResult.json.update.lastError, 'string')
const afterUpdate = await getPartials()
assert.equal((await afterUpdate.json()).update.lastError, updateResult.json.update.lastError)

assert.equal((await postOps({ token: 'wrong-token', body: { action: 'status' } })).status, 403)
assert.equal((await postOps({ method: 'GET' })).status, 405)
assert.equal((await postOps({ raw: 'not json' })).status, 400)
assert.equal((await postOps({ body: { action: 'launch' } })).status, 400)

// The slash command and the tool use the same engine action.
const syncCommand = commands.find(item => item.name === 'sync')
assert.ok(syncCommand !== undefined)
const excludedByCommand = await syncCommand.handler({ rawInput: 'exclude Routes workspace' })
assert.equal(excludedByCommand.kind, 'success')
assert.match(excludedByCommand.text, /已排除工作区/)

const syncTool = tools.find(item => item.name === 'session_sync')
assert.ok(syncTool !== undefined)
const includedByTool = await syncTool.execute({ action: 'include', workspace: 'ws-local-1' })
assert.equal(includedByTool.ok, true)
assert.equal(includedByTool.excluded, false)
assert.equal(includedByTool.status.workspaces.find(item => item.workspaceId === 'ws-local-1')?.excluded, false)

// The same engine actions are exposed through the tool for agent use.
const closedByTool = await syncTool.execute({ action: 'close', workspace: 'ws-local-1' })
assert.equal(closedByTool.ok, true)
assert.equal(closedByTool.closing, true)
const forceByTool = await syncTool.execute({ action: 'close', workspace: 'ws-local-1', force: true })
assert.equal(forceByTool.ok, true)
assert.equal(forceByTool.closed, true)
const reopenedByTool = await syncTool.execute({ action: 'reopen', workspace: 'ws-local-1' })
assert.equal(reopenedByTool.ok, true)
assert.equal(reopenedByTool.closed, false)
const promotedByTool = await syncTool.execute({ action: 'become_creator', workspace: 'ws-local-1' })
assert.equal(promotedByTool.ok, true)
assert.equal(promotedByTool.alreadyOwner, true)

while (disposers.length > 0) disposers.pop()()
assert.equal(routes.size, 0)
// The Host init started by `apply` may still be finishing its first state
// write, so a best-effort cleanup avoids racing it.
await fsp.rm(root, { recursive: true, force: true }).catch(() => {})
console.log('routes OK')
