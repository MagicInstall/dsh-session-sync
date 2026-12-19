/**
 * Regression test for the ephemeral cross-device runtime context.
 *
 * The context provider must be registered with systemPrompt.context (not as a
 * chat message) and must return text only for a session whose local state has
 * an import-origin record.
 */
import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../index.js'

const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'session-sync-context-'))
const stateDir = path.join(root, 'state')
const syncDir = path.join(root, 'shared')
const incrementsDir = path.join(root, 'out')
await fsp.mkdir(stateDir, { recursive: true })
await fsp.writeFile(path.join(stateDir, 'state.json'), JSON.stringify({
  v: 2,
  deviceId: 'dev_test_local',
  deviceName: 'Test B',
  workspaces: {},
  export: {},
  knownPeers: [],
  gcRemoved: 0,
  joinedAt: new Date().toISOString(),
  syncDir,
  incrementsDir,
  sessionOrigins: {
    's1': { deviceId: 'dev_source', deviceName: 'Source Mac', at: new Date().toISOString() },
  },
}))

const persistence = {
  async list() { return [] },
  async stat() { return undefined },
  async open() { throw new Error('no sessions') },
  async create() { throw new Error('no sessions') },
}

let capturedContext
const fakeSystemPrompt = {
  getContextOrder(name) {
    assert.equal(name, 'WORKING_DIRECTORY')
    return 100
  },
  context(definition) {
    capturedContext = definition
    return () => {}
  },
}

function makeCtx() {
  const listeners = new Map()
  const disposers = []
  const ctx = {
    logger: () => ({ info() {}, warn() {}, error() {} }),
    on(name, listener) {
      listeners.set(name, listener)
      return () => listeners.delete(name)
    },
    effect(fn) {
      const disposer = fn()
      if (typeof disposer === 'function') disposers.push(disposer)
    },
    get(name) {
      if (name === 'sessionPersistence') return persistence
      if (name === 'agents' || name === 'sessions') return { get: () => undefined }
      return undefined
    },
    emit() {},
    inject(names, callback) {
      if (names.includes('systemPrompt')) {
        callback({ ...ctx, systemPrompt: fakeSystemPrompt })
      }
    },
  }
  return {
    ctx,
    dispose() {
      while (disposers.length > 0) disposers.pop()()
    },
  }
}

const fake = makeCtx()
apply(fake.ctx, {
  syncDir,
  incrementsDir,
  stateDir,
  autoSyncMs: 0,
  autoUpdate: false,
  watch: false,
  deviceName: 'Test B',
})
await new Promise(resolve => setTimeout(resolve, 30))

assert.ok(capturedContext, 'systemPrompt.context must be registered')
assert.equal(capturedContext.name, 'session-sync:cross-device')
assert.equal(capturedContext.order, 101)
assert.equal(capturedContext.interpolate, false)
assert.equal(capturedContext.required, true)

const text = capturedContext.text({ session: { id: 's1' } })
assert.match(text, /Cross-device sync: this conversation was synced from "Source Mac" and is now on "Test B"/)
assert.match(text, /Absolute paths in earlier messages or tool output may belong to another machine/)
assert.equal(capturedContext.text({ session: { id: 'unknown-session' } }), '')
assert.equal(capturedContext.text({}), '')

fake.dispose()
await fsp.rm(root, { recursive: true, force: true })
console.log('system context OK')
