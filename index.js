/**
 * Cross-machine session and workspace sync.
 *
 * Host half only: the shared folder carries session increments and workspace
 * path mappings; this machine's project files never leave their local paths.
 */
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { SyncEngine } from './lib/engine.js'
import { UpdateManager } from './lib/updater.js'
import { createResumeDetector, createSyncWatcher } from './lib/watcher.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PACKAGE_META = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))

export const inject = ['sessionPersistence']

/**
 * One token per Host process, shared by every mount of this plugin. A plugin
 * reload therefore keeps the token a page already holds valid; only a Host
 * restart changes it (and a restart also reloads the page).
 */
const TOKEN_SYMBOL = Symbol.for('@local/session-sync/token')
function processToken() {
  const existing = globalThis[TOKEN_SYMBOL]
  if (typeof existing === 'string' && existing !== '') return existing
  const created = randomUUID()
  globalThis[TOKEN_SYMBOL] = created
  return created
}

const SYNC_GLOBAL = '__DSH_SESSION_SYNC__'

/**
 * One row shape feeds both page renderers: the served index renders the row,
 * and the Desktop shell ships the same rows over its boot payload. A raw
 * `tapIndex` transform reaches only the served index, so the Desktop window —
 * which loads its own static shell — would never learn the token.
 */
function syncInjectionRows(token, routePath, actionPath, opsPath) {
  return [
    { kind: 'global', name: SYNC_GLOBAL, value: { token, route: routePath, action: actionPath, ops: opsPath } },
    {
      kind: 'html',
      placement: 'head',
      html: `<meta name="dsh-session-sync-token" content="${token}">`
        + `<meta name="dsh-session-sync-route" content="${routePath}">`
        + `<meta name="dsh-session-sync-action" content="${actionPath}">`
        + `<meta name="dsh-session-sync-ops" content="${opsPath}">`,
    },
  ]
}

export function apply(ctx, config) {
  let logger
  try {
    logger = typeof ctx.logger === 'function' ? ctx.logger('session-sync') : undefined
  } catch {
    logger = undefined
  }
  const log = (level, ...args) => {
    const method = logger !== undefined && typeof logger[level] === 'function'
      ? logger[level].bind(logger)
      : (typeof console[level] === 'function' ? console[level].bind(console) : console.log)
    method('[session-sync]', ...args)
  }

  const engine = new SyncEngine({ ctx, config, log, pluginVersion: PACKAGE_META.version })
  let stopWatcher = () => {}
  let stopResumeDetector = () => {}
  let disposed = false
  ctx.effect(() => () => {
    disposed = true
    stopWatcher()
    stopWatcher = () => {}
    stopResumeDetector()
    stopResumeDetector = () => {}
    engine.dispose()
  })

  const updater = new UpdateManager({
    packageDir: HERE,
    stateDir: engine.stateDir,
    currentVersion: PACKAGE_META.version,
    packageName: PACKAGE_META.name,
    config: engine.config,
    log: (level, ...args) => log(level, '[update]', ...args),
    service: name => engine.service(name),
  })
  engine.updater = updater
  ctx.effect(() => () => updater.dispose())

  const autoSyncMs = Number.isFinite(engine.config.autoSyncMs) && engine.config.autoSyncMs > 0
    ? engine.config.autoSyncMs
    : 86_400_000

  const runFallbackSync = () => {
    void engine.sync('interval').catch((error) => {
      engine.lastError = error?.message ?? String(error)
      log('warn', `interval sync failed: ${engine.lastError}`)
    })
  }
  let fallbackTimer = null
  let fallbackIntervalMs = 0
  const armFallbackTimer = (ms) => {
    if (fallbackTimer !== null) clearInterval(fallbackTimer)
    fallbackIntervalMs = ms
    fallbackTimer = setInterval(runFallbackSync, ms)
    if (typeof fallbackTimer.unref === 'function') fallbackTimer.unref()
  }
  armFallbackTimer(autoSyncMs)
  ctx.effect(() => () => {
    if (fallbackTimer !== null) clearInterval(fallbackTimer)
    fallbackTimer = null
  })

  // If the watcher cannot run (EMFILE, filesystem error), fall back to the
  // old short interval automatically instead of waiting a whole day.
  const WATCH_FAILURE_FALLBACK_MS = 5 * 60_000
  const onWatchError = () => {
    if (fallbackIntervalMs > WATCH_FAILURE_FALLBACK_MS) {
      armFallbackTimer(WATCH_FAILURE_FALLBACK_MS)
    }
  }

  // Opening a cold session flushes it even when nothing was appended. Let the
  // engine compare the durable event count with what it already exported, so
  // merely viewing a conversation does not start another sync exchange.
  ctx.effect(() => ctx.on('session/flush', (session) => {
    const sessionId = session?.id
    if (typeof sessionId !== 'string' || sessionId === '') return
    void engine.sessionFlushed(sessionId).catch((error) => {
      log('warn', `could not inspect flushed session ${sessionId}: ${error?.message ?? String(error)}`)
    })
  }))

  // The title service appends `session/title` as a standalone log-only event.
  // No turn flush follows it, so without this trigger a new title would wait
  // for an unrelated session event (or the daily fallback sync) to travel.
  ctx.effect(() => ctx.on('session/event', (_session, event) => {
    if (event?.type !== 'session/title') return
    void engine.noteTitleChange().catch((error) => {
      log('warn', `could not sync a title change: ${error?.message ?? String(error)}`)
    })
  }))

  // Archiving and unarchiving are written to the workspace domain, not to a
  // session log, so session/flush never fires for them. Nudge a sync when the
  // domain's archivedSessionIds set changes so the state reaches peers soon.
  ctx.effect(() => ctx.on('domain/changed', (change) => {
    if (change?.domain !== 'workspace' || change.table !== '' || change.operation !== 'put') return
    if (!Array.isArray(change.value?.archivedSessionIds)) return
    engine.noteArchiveChange()
    engine.scheduleFlushSync()
  }))

  const commands = engine.service('commands')
  if (commands !== undefined && typeof commands.register === 'function') {
    try {
      ctx.effect(() => commands.register({
        name: 'sync',
        description: '跨终端同步：查看状态、立即同步、映射或重指向工作区、排除/关闭工作区同步、检查更新、忘记设备',
        input: {
          hint: '[status|now|update [check]|map <key> <path>|relink <key> <path>|exclude <工作区>|include <工作区>|close <工作区>|reopen <工作区>|forget <device>]',
        },
        handler: invocation => engine.executeCommand(invocation.rawInput),
      }))
    } catch (error) {
      log('warn', `could not register /sync: ${error?.message ?? String(error)}`)
    }
  }

  const tools = engine.service('tools')
  if (tools !== undefined && typeof tools.register === 'function') {
    try {
      ctx.effect(() => tools.register({
        name: 'session_sync',
        description: 'Sync DSH sessions and workspace path mappings between machines through the configured shared folder.',
        parameters: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: ['status', 'sync', 'verify', 'update', 'map', 'relink', 'exclude', 'include', 'close', 'reopen', 'become_creator', 'forget'],
              description: 'status: report; sync: run now; verify: compare event counts with peers; update: check GitHub Releases and install a newer version of this plugin now (it reloads in place when HMR is available, otherwise restart DSH); map: bind a workspace key to a local directory; relink: move a workspace mapping and re-point existing sessions; exclude/include: exclude a workspace on this machine and include it again later. A participant exclude removes its local workspace copy immediately (like a creator close, but only on this machine) and publishes the exclusion so peers stop waiting for its ACK; on the creator it only stops syncing here and keeps the local copy. Include revives a removed participant workspace and re-imports its full history; close: creator-only, start a graceful close that drains peer pending increments before they delete their local copies (pass force:true to skip the drain); reopen: creator-only, re-open the set after a full upload; forget: drop a stale peer.',
            },
            key: { type: 'string', description: 'Workspace key for map/relink.' },
            path: { type: 'string', description: 'Local directory for map/relink.' },
            workspace: { type: 'string', description: 'Workspace key, title, path, or local workspace id for exclude/include/close/reopen/become_creator.' },
            force: { type: 'boolean', description: 'For close: skip waiting for peers to return their pending increments (they will be lost). Default false.' },
            device: { type: 'string', description: 'Device id or name for forget.' },
          },
          required: ['action'],
          additionalProperties: false,
        },
        output: {
          schema: { type: 'object', properties: {}, additionalProperties: true },
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
        },
        async execute(args) {
          const action = args?.action
          if (action === 'status') return await engine.status()
          if (action === 'verify') {
            const result = await engine.verify()
            return result
          }
          if (action === 'update') {
            if (engine.updater === undefined) return { ok: false, text: '自动更新不可用' }
            return await engine.updater.check({ install: true, reason: 'tool' })
          }
          if (action === 'sync') {
            const report = await engine.sync('tool')
            return { report, status: await engine.status() }
          }
          if (action === 'map') {
            if (typeof args?.key !== 'string' || typeof args?.path !== 'string') {
              return { ok: false, text: 'map 需要 key 和 path' }
            }
            return await engine.mapWorkspace(args.key, args.path)
          }
          if (action === 'relink') {
            if (typeof args?.key !== 'string' || typeof args?.path !== 'string') {
              return { ok: false, text: 'relink 需要 key 和 path' }
            }
            return await engine.relinkWorkspace(args.key, args.path)
          }
          if (action === 'exclude' || action === 'include'
            || action === 'close' || action === 'reopen' || action === 'become_creator') {
            const workspaceRef = typeof args?.workspace === 'string' ? args.workspace : args?.key
            if (typeof workspaceRef !== 'string' || workspaceRef.trim() === '') {
              return { ok: false, text: `${action} 需要 workspace（工作区键、名称、路径或本机工作区 id）` }
            }
            const result = action === 'close'
              ? await engine.closeWorkspace(workspaceRef, { force: args?.force === true })
              : action === 'reopen'
                ? await engine.reopenWorkspace(workspaceRef)
                : action === 'become_creator'
                  ? await engine.becomeCreator(workspaceRef)
                  : await engine.setWorkspaceExcluded(workspaceRef, action === 'exclude')
            if (!result.ok) return result
            void engine.sync('tool').catch((error) => {
              engine.lastError = error?.message ?? String(error)
            })
            return { ...result, status: await engine.status() }
          }
          if (action === 'forget') {
            if (typeof args?.device !== 'string') return { ok: false, text: 'forget 需要 device' }
            return await engine.forgetDevice(args.device)
          }
          return { ok: false, text: `未知 action：${String(action)}` }
        },
      }))
    } catch (error) {
      log('warn', `could not register session_sync: ${error?.message ?? String(error)}`)
    }
  }

  const installStatusRoute = (webCtx) => {
    const webServer = webCtx.webServer
    if (webServer === undefined
      || typeof webServer.register !== 'function') return
    const token = processToken()
    const routePath = '/plugins/session-sync/partials'
    const actionPath = '/plugins/session-sync/workspaces'
    const opsPath = '/plugins/session-sync/ops'
    const json = (value, status = 200) => new Response(JSON.stringify(value), {
      status,
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    })
    const authorized = request => request.headers.get('x-session-sync-token') === token
    const reply = (res, status, value) => {
      if (res.writableEnded) return
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      })
      res.end(JSON.stringify(value))
    }
    const tokenMatches = (req) => {
      const supplied = req.headers['x-session-sync-token']
      return (Array.isArray(supplied) ? supplied[0] : supplied) === token
    }
    /**
     * Read one bounded JSON body. The result is either `{ value }` or
     * `{ status, text }` for a reply the caller sends unchanged.
     */
    const readJsonBody = async (req) => {
      const chunks = []
      let size = 0
      try {
        for await (const chunk of req) {
          size += chunk.length
          if (size > 64 * 1024) {
            req.resume()
            return { status: 413, text: '请求体过大' }
          }
          chunks.push(chunk)
        }
      } catch {
        return { status: 400, text: '无法读取请求体' }
      }
      try {
        return { value: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') }
      } catch {
        return { status: 400, text: '请求体不是有效的 JSON' }
      }
    }
    try {
      if (typeof webCtx.on === 'function') {
        webCtx.effect(() => webCtx.on('webserver/index-inject', (table) => {
          // A listener from an earlier mount (before its disposer ran) must
          // not leave a second, stale token in the table.
          for (let index = table.length - 1; index >= 0; index -= 1) {
            const row = table[index]
            if ((row?.kind === 'global' && row.name === SYNC_GLOBAL)
              || (row?.kind === 'html' && typeof row.html === 'string'
                && row.html.includes('dsh-session-sync-token'))) {
              table.splice(index, 1)
            }
          }
          table.push(...syncInjectionRows(token, routePath, actionPath, opsPath))
        }), 'session-sync: index injection')
      }
      webCtx.effect(() => webServer.register({
        kind: 'exact',
        path: routePath,
        resource: async (request) => {
          if (!authorized(request)) return json({ error: 'forbidden' }, 403)
          try {
            // Sequential: both calls prepare engine state, and the first one
            // establishes the state file for the second.
            const partials = await engine.computePartialSessions()
            const workspaces = await engine.workspaceSyncStates()
            const branchGroups = await engine.branchGroups()
            const update = await updater.status()
            const compatibility = await engine.compatibilityReport()
            // The sidebar footer entry needs a health summary from the same
            // poll: whether sync is on, the last error, and the last pass.
            return json({
              v: 1,
              updatedAt: Date.now(),
              enabled: engine.config.enabled !== false,
              pluginVersion: engine.pluginVersion,
              protocolVersion: engine.protocolVersion,
              lastError: engine.lastError ?? null,
              lastSyncAt: Number.isFinite(engine.lastSyncAt) && engine.lastSyncAt > 0
                ? new Date(engine.lastSyncAt).toISOString()
                : null,
              partials,
              workspaces,
              branchGroups,
              update,
              compatibility,
            })
          } catch (error) {
            return json({ error: error?.message ?? String(error) }, 500)
          }
        },
      }), 'session-sync: status route')
      webCtx.effect(() => webServer.register({
        kind: 'exact',
        path: actionPath,
        // Resource routes answer GET/HEAD only; the toggle needs a raw handler
        // so it can read a POST body and write its own response.
        handler: async (req, res) => {
          if (!tokenMatches(req)) {
            reply(res, 403, { error: 'forbidden' })
            return
          }
          if (req.method !== 'POST') {
            reply(res, 405, { error: 'method not allowed' })
            return
          }
          const body = await readJsonBody(req)
          if (body.status !== undefined) {
            reply(res, body.status, { ok: false, text: body.text })
            return
          }
          const payload = body.value
          const workspaceRef = typeof payload?.workspaceId === 'string'
            ? payload.workspaceId
            : payload?.workspace
          if (typeof workspaceRef !== 'string' || workspaceRef.trim() === '') {
            reply(res, 400, { ok: false, text: '缺少 workspaceId' })
            return
          }
          const action = typeof payload?.action === 'string' && payload.action !== ''
            ? payload.action
            : (payload?.excluded === true ? 'exclude' : 'include')
          if (!['exclude', 'include', 'close', 'reopen', 'become-creator'].includes(action)) {
            reply(res, 400, { ok: false, text: `未知操作：${action}` })
            return
          }
          try {
            const result = action === 'close'
              ? await engine.closeWorkspace(workspaceRef, { force: payload?.force === true })
              : action === 'reopen'
                ? await engine.reopenWorkspace(workspaceRef)
                : action === 'become-creator'
                  ? await engine.becomeCreator(workspaceRef)
                  : await engine.setWorkspaceExcluded(workspaceRef, action === 'exclude')
            if (result.ok) {
              // The action answers first; the follow-up sync runs in the background.
              void engine.sync('workspace-toggle').catch((error) => {
                engine.lastError = error?.message ?? String(error)
                log('warn', `workspace toggle sync failed: ${engine.lastError}`)
              })
            }
            reply(res, 200, { ...result, workspaces: await engine.workspaceSyncStates() })
          } catch (error) {
            reply(res, 500, { ok: false, text: error?.message ?? String(error) })
          }
        },
      }), 'session-sync: workspace action route')
      webCtx.effect(() => webServer.register({
        kind: 'exact',
        path: opsPath,
        // The plugin page's action menu runs whole-plugin operations: read the
        // current status, sync now, or compare session counts with every peer.
        handler: async (req, res) => {
          if (!tokenMatches(req)) {
            reply(res, 403, { error: 'forbidden' })
            return
          }
          if (req.method !== 'POST') {
            reply(res, 405, { error: 'method not allowed' })
            return
          }
          const body = await readJsonBody(req)
          if (body.status !== undefined) {
            reply(res, body.status, { ok: false, text: body.text })
            return
          }
          const action = body.value?.action
          try {
            if (action === 'status') {
              reply(res, 200, { ok: true, status: await engine.status() })
              return
            }
            if (action === 'verify') {
              const verified = await engine.verify()
              reply(res, 200, { ...verified, status: await engine.status() })
              return
            }
            if (action === 'sync') {
              const report = await engine.sync('ui')
              reply(res, 200, {
                ok: true,
                skipped: report?.skipped ?? null,
                report,
                status: await engine.status(),
              })
              return
            }
            if (action === 'update') {
              const result = await updater.check({ install: true, reason: 'ui' })
              reply(res, 200, {
                ok: result.ok !== false,
                outcome: result.outcome,
                fromVersion: result.fromVersion ?? null,
                toVersion: result.toVersion ?? null,
                error: result.error ?? null,
                text: result.error ?? null,
                update: result.status ?? await updater.status(),
              })
              return
            }
            reply(res, 400, { ok: false, text: `未知操作：${String(action)}` })
          } catch (error) {
            reply(res, 500, { ok: false, text: error?.message ?? String(error) })
          }
        },
      }), 'session-sync: plugin operations route')
      engine.lastError = null
    } catch (error) {
      log('warn', `could not register the status route: ${error?.message ?? String(error)}`)
    }
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (webCtx) => {
      installStatusRoute(webCtx)
    })
  } else {
    installStatusRoute({
      webServer: engine.service('webServer'),
      effect: ctx.effect.bind(ctx),
      on: ctx.on.bind(ctx),
    })
  }

  /**
   * A tiny, ephemeral runtime context for synced conversations. It is not a
   * chat message (nothing lands in the transcript), and it is empty unless the
   * current session was actually imported from another device.
   */
  const registerSyncContext = (systemPrompt) => {
    if (systemPrompt === undefined || typeof systemPrompt.context !== 'function') return
    const order = typeof systemPrompt.getContextOrder === 'function'
      ? systemPrompt.getContextOrder('WORKING_DIRECTORY') + 1
      : 101
    try {
      systemPrompt.context({
        name: 'session-sync:cross-device',
        order,
        interpolate: false,
        required: true,
        text: (assembly) => {
          const sessionId = assembly?.session?.id
            ?? assembly?.agent?.session?.id
            ?? assembly?.agent?.id
          return engine.sessionSyncContext(sessionId)
        },
      })
    } catch (error) {
      log('warn', `could not register the sync runtime context: ${error?.message ?? String(error)}`)
    }
  }
  if (typeof ctx.inject === 'function') {
    ctx.inject(['systemPrompt'], (promptCtx) => {
      registerSyncContext(promptCtx.systemPrompt)
    })
  } else {
    registerSyncContext(engine.service('systemPrompt'))
  }

  // `agent/pre-step` is a waterfall: a listener must return its decision or the
  // result of `next()`. Returning undefined ends the chain with no decision and
  // makes the agent loop read `.kind` from undefined, failing every turn.
  ctx.effect(() => ctx.on('agent/pre-step', async (payload, next) => {
    if (engine.config.enabled === false) return next()
    const sessionId = payload?.agent?.session?.id ?? payload?.agent?.id
    if (await engine.isSessionClosingHold(sessionId)) {
      log('warn', `blocked a step on ${sessionId}: its workspace is closing sync`)
      return { kind: 'reject' }
    }
    if (!engine.isPartial(sessionId)) return next()
    log('warn', `blocked a step on ${sessionId}: its remaining events have not synced yet`)
    return Promise.resolve({ kind: 'reject' })
  }))

  const startWatchers = () => {
    if (disposed) return
    if (engine.config.watch !== false) {
      const watchDebounceMs = Number.isFinite(engine.config.watchDebounceMs) && engine.config.watchDebounceMs > 0
        ? engine.config.watchDebounceMs
        : 1_000
      const watcher = createSyncWatcher({
        syncDir: engine.syncDir,
        incrementsDir: engine.incrementsDir,
        getDeviceId: () => engine.me,
        run: () => engine.sync('watch'),
        debounceMs: watchDebounceMs,
        log,
        onError: (error) => {
          engine.lastError = error?.message ?? String(error)
          log('warn', `watch sync failed: ${engine.lastError}`)
        },
        onWatchError,
      })
      const active = watcher.start()
      stopWatcher = () => watcher.dispose()
      if (active > 0) log('info', `watching shared folder for changes: ${engine.syncDir}`)
      else log('warn', 'no shared folder watcher is active; using the fallback interval')
    }
    stopResumeDetector = createResumeDetector({
      onResume: () => {
        log('info', 'system resume detected; syncing')
        void engine.sync('resume').catch((error) => {
          engine.lastError = error?.message ?? String(error)
          log('warn', `resume sync failed: ${engine.lastError}`)
        })
      },
    })
  }

  void engine.init().then(() => {
    log('info', `ready: ${engine.syncDir}`)
    if (disposed) return undefined
    // Install the watcher before the startup pass so a change that arrives
    // while that pass is scanning is queued rather than missed.
    startWatchers()
    return engine.sync('startup')
  }).catch((error) => {
    engine.lastError = error?.message ?? String(error)
    log('warn', `startup failed: ${engine.lastError}`)
  })
  void updater.start().catch((error) => {
    log('warn', `could not start the update scheduler: ${error?.message ?? String(error)}`)
  })
}
