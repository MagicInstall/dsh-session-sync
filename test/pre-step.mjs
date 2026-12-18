/**
 * Regression test for the Host `agent/pre-step` listener.
 *
 * The event is a waterfall: returning undefined (instead of calling `next()`)
 * leaves the agent loop with no decision, and it crashes reading `.kind` from
 * undefined. This reproduces the dispatch semantics with a fake context and
 * asserts both the pass-through and the partial-session rejection paths.
 */
import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../index.js'
import { SyncEngine } from '../lib/engine.js'

const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'session-sync-pre-step-'))

function makePersistence() {
  return {
    async list() { return [] },
    async stat() { return undefined },
    async open() { throw new Error('no sessions') },
    async create() { throw new Error('no sessions') },
  }
}

function makeCtx(services) {
  const listeners = new Map()
  const disposers = []
  return {
    listeners,
    ctx: {
      logger: () => ({ info() {}, warn() {}, error() {} }),
      on(name, listener) {
        listeners.set(name, listener)
        return () => listeners.delete(name)
      },
      effect(fn) {
        const disposer = fn()
        if (typeof disposer === 'function') disposers.push(disposer)
      },
      get(name) { return services[name] },
      emit() {},
    },
    dispose() {
      while (disposers.length > 0) disposers.pop()()
    },
  }
}

/** Mirrors cordis' waterfall: the listener owns the chain and must return a decision. */
async function dispatch(listener, payload) {
  let nextCalls = 0
  const next = async () => {
    nextCalls += 1
    return { kind: 'enter', messages: payload.messages }
  }
  const decision = await listener(payload, next)
  assert.notEqual(decision, undefined, 'agent/pre-step listener returned no decision')
  return { decision, nextCalls }
}

// Normal session: the listener must pass the chain to `next()` and return its decision.
{
  const fake = makeCtx({ sessionPersistence: makePersistence() })
  apply(fake.ctx, {
    defaultWorkspaceClosed: false,
    syncDir: path.join(root, 'shared-a'),
    incrementsDir: path.join(root, 'out-a'),
    stateDir: path.join(root, 'state-a'),
    autoSyncMs: 0,
    autoUpdate: false,
  })
  await new Promise(resolve => setTimeout(resolve, 20))
  const listener = fake.listeners.get('agent/pre-step')
  assert.equal(typeof listener, 'function')
  const { decision, nextCalls } = await dispatch(listener, {
    agent: { session: { id: 'session-normal' } },
    messages: [],
  })
  assert.equal(decision.kind, 'enter')
  assert.equal(nextCalls, 1)
  fake.dispose()
}

// Partial session: the listener owns the rejection and must not call `next()`.
{
  const original = SyncEngine.prototype.isPartial
  SyncEngine.prototype.isPartial = () => true
  try {
    const fake = makeCtx({ sessionPersistence: makePersistence() })
    apply(fake.ctx, {
      defaultWorkspaceClosed: false,
      syncDir: path.join(root, 'shared-b'),
      incrementsDir: path.join(root, 'out-b'),
      stateDir: path.join(root, 'state-b'),
      autoSyncMs: 0,
      autoUpdate: false,
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    const listener = fake.listeners.get('agent/pre-step')
    const { decision, nextCalls } = await dispatch(listener, {
      agent: { session: { id: 'session-partial' } },
      messages: [],
    })
    assert.equal(decision.kind, 'reject')
    assert.equal(nextCalls, 0)
    fake.dispose()
  } finally {
    SyncEngine.prototype.isPartial = original
  }
}

// Disabled plugin: the guard stays out of the way and still advances the chain.
{
  const fake = makeCtx({ sessionPersistence: makePersistence() })
  apply(fake.ctx, {
    defaultWorkspaceClosed: false,
    enabled: false,
    syncDir: path.join(root, 'shared-c'),
    incrementsDir: path.join(root, 'out-c'),
    stateDir: path.join(root, 'state-c'),
    autoSyncMs: 0,
    autoUpdate: false,
  })
  const listener = fake.listeners.get('agent/pre-step')
  const { decision, nextCalls } = await dispatch(listener, {
    agent: { session: { id: 'session-disabled' } },
    messages: [],
  })
  assert.equal(decision.kind, 'enter')
  assert.equal(nextCalls, 1)
  fake.dispose()
}

await fsp.rm(root, { recursive: true, force: true })
console.log('pre-step OK')
