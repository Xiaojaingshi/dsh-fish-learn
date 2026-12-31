import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  ContextStore,
  normalizeContextConfig,
  resolveContextDir,
} from '../src/context.js'
import {
  scanContext,
  compactContext,
  drainPendingContext,
} from '../src/context-bridge.js'
import { buildWakePrompt } from '../src/dsh-bridge.js'
import { apply, CONTEXT_SECTION_NAME } from '../index.js'

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fish-context-test-'))
}

function makeStore(settings = {}) {
  const dir = tempDir()
  const store = new ContextStore({ dir, settings: normalizeContextConfig(settings) })
  return { dir, store, config: normalizeContextConfig(settings) }
}

function userEvent(text) {
  return { type: 'user/message', time: 1, data: { content: [{ type: 'text', text }] } }
}

function assistantEvent(text) {
  return { type: 'assistant/message', time: 2, data: { message: { content: [{ type: 'text', text }] } } }
}

function makeFakeAgent(id = 's1', { status = 'idle', count = 3 } = {}) {
  const events = new Map()
  for (let i = 1; i <= count; i += 1) events.set(i, i % 2 ? userEvent(`问题 ${i}`) : assistantEvent(`回答 ${i}`))
  const nodes = [...events.keys()]
  const session = {
    id,
    surface: { nodes },
    eventAt: (seq) => events.get(Number(seq)),
    requestHeader: () => ({}),
  }
  const agent = {
    id,
    status,
    session,
    maintenanceCalls: 0,
    async runMaintenance(task) {
      agent.maintenanceCalls += 1
      return await task(new AbortController().signal)
    },
  }
  return agent
}

function makeServices(overrides = {}) {
  const calls = []
  const compaction = {
    async compactNow(agent, signal) {
      calls.push({ agentId: agent.id, aborted: signal?.aborted === true })
      return {
        summarySeq: 900,
        shadowedSeqs: [1, 2],
        shadowedRange: { start: 1, end: 2 },
        shadowedTokenCount: 42,
        summary: [{ type: 'text', text: '压缩后的摘要' }],
      }
    },
  }
  const ctx = {
    agents: { get: () => undefined, resume: async () => null },
    sessionController: { list: async () => ({ items: [] }) },
    compaction,
    tokenMeter: { measure: () => ({ totalTokens: 100, nodes: [{ seq: 1, tokens: 30 }] }) },
    ...overrides,
  }
  return { ctx, calls }
}

test('ContextStore keep add/replace/remove, cap and persistence', () => {
  const { dir, store } = makeStore({ keepMaxChars: 200 })
  store.keep('s1', { add: '记住主人不喜欢被叫主任\n记住主人是贵州高三生' })
  assert.equal(store.get('s1').keep.length, 2)
  assert.match(store.keepText('s1'), /这个会话里我选择记住的要点/)
  store.keep('s1', { add: '记住主人是贵州高三生' })
  assert.equal(store.get('s1').keep.length, 2)
  store.keep('s1', { remove: '主任' })
  assert.deepEqual(store.get('s1').keep, ['记住主人是贵州高三生'])
  store.keep('s1', { replace: '第一行\n第二行' })
  assert.deepEqual(store.get('s1').keep, ['第一行', '第二行'])
  const reloaded = new ContextStore({ dir, settings: normalizeContextConfig({}) })
  assert.deepEqual(reloaded.get('s1').keep, ['第一行', '第二行'])
  assert.equal(store.keepText('other'), '')
  const size = store.list().length
  assert.equal(size, 1)
})

test('normalizeContextConfig clamps values', () => {
  const config = normalizeContextConfig({ keepMaxChars: 1, maxPreviewChars: 9999, maxScanNodes: 1, pendingTtlMinutes: 0, compactionTimeoutSeconds: 1000 })
  assert.equal(config.keepMaxChars, 200)
  assert.equal(config.maxPreviewChars, 1000)
  assert.equal(config.maxScanNodes, 10)
  assert.equal(config.pendingTtlMinutes, 1)
  assert.equal(config.compactionTimeoutSeconds, 600)
})

test('scanContext lists all visible sessions and skips subagents', async () => {
  const { store, config } = makeStore()
  const live = makeFakeAgent('live-1')
  const { ctx } = makeServices({
    agents: { get: (id) => id === 'live-1' ? live : undefined },
    sessionController: {
      list: async () => ({ items: [
        { sessionId: 'live-1', updatedAt: 10, cwd: 'F:\\A', origin: undefined },
        { sessionId: 'cold-1', updatedAt: 20, cwd: 'F:\\B', origin: undefined },
        { sessionId: 'sub', updatedAt: 99, origin: 'subagent' },
      ] }),
    },
  })
  const result = await scanContext(ctx, store, config, {})
  assert.equal(result.ok, true)
  assert.equal(result.sessions.length, 2)
  assert.equal(result.sessions[0].sessionId, 'cold-1')
  assert.equal(result.sessions[0].live, false)
  assert.equal(result.sessions[1].live, true)
  assert.equal(result.sessions[1].nodeCount, 3)
  assert.equal(result.sessions[1].tokens, 100)
})

test('scanContext detail returns balanced seq previews and omits middle nodes', async () => {
  const { store, config } = makeStore({ maxScanNodes: 10 })
  const agent = makeFakeAgent('s1', { count: 12 })
  const { ctx } = makeServices({ agents: { get: () => agent } })
  const result = await scanContext(ctx, store, config, { session_id: 's1', max_nodes: 10 })
  assert.equal(result.ok, true)
  assert.equal(result.nodeCount, 12)
  assert.equal(result.nodes.length, 10)
  assert.equal(result.nodes[0].seq, 1)
  assert.equal(result.nodes.at(-1).seq, 12)
  assert.equal(result.omitted, 2)
  assert.equal(result.nodes[0].role, 'user')
  assert.match(result.nodes[1].preview, /回答 2/)
})

test('compactContext uses compactNow and records keep', async () => {
  const { store, config } = makeStore()
  const agent = makeFakeAgent('s1')
  const { ctx, calls } = makeServices({ agents: { get: () => agent } })
  const result = await compactContext(ctx, store, config, {
    session_id: 's1', keep: '记住这句', forget_note: '旧聊天',
  })
  assert.equal(result.ok, true)
  assert.equal(result.status, 'compacted')
  assert.equal(agent.maintenanceCalls, 0)
  assert.equal(calls.length, 1)
  assert.deepEqual(store.get('s1').keep, ['记住这句'])
  assert.equal(store.get('s1').pending, null)
  assert.equal(store.get('s1').compactions.length, 1)
  assert.equal(store.get('s1').compactions[0].summarySeq, 900)
})

test('compactContext queues a busy session and drains on idle', async () => {
  const { store, config } = makeStore()
  const agent = makeFakeAgent('s1', { status: 'running' })
  const { ctx, calls } = makeServices({ agents: { get: () => agent } })
  const queued = await compactContext(ctx, store, config, {
    session_id: 's1',
  })
  assert.equal(queued.status, 'queued')
  assert.equal(calls.length, 0)
  assert.ok(store.get('s1').pending)
  agent.status = 'idle'
  const drained = await drainPendingContext(ctx, store, config, agent)
  assert.equal(drained.ok, true)
  assert.equal(calls.length, 1)
  assert.equal(store.get('s1').pending, null)
  assert.equal(store.get('s1').compactions.length, 1)
})

test('cold session compaction only resumes when requested, then disposes', async () => {
  const { store, config } = makeStore()
  const agent = makeFakeAgent('cold-1')
  let disposed = 0
  let live = false
  const { ctx } = makeServices({
    agents: {
      get: () => live ? agent : undefined,
      resume: async ({ resumeSessionId }) => {
        assert.equal(resumeSessionId, 'cold-1')
        live = true
        return { agent, dispose: async () => { disposed += 1; live = false } }
      },
    },
  })
  const cold = await compactContext(ctx, store, config, {
    session_id: 'cold-1', keep: '先留个卡',
  })
  assert.equal(cold.status, 'cold')
  assert.equal(cold.compacted, false)
  assert.equal(disposed, 0)
  const resumed = await compactContext(ctx, store, config, {
    session_id: 'cold-1', resume_cold: true,
  })
  assert.equal(resumed.status, 'compacted')
  assert.equal(disposed, 1)
})

test('context tools and keep-card injection register only for the matching session', async () => {
  const home = tempDir()
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const tools = new Map()
    const sections = []
    const handlers = new Map()
    const ctx = {
      tools: { register(def) { tools.set(def.name, def); return () => {} } },
      systemPrompt: { section(def) { sections.push(def); return () => {} } },
      effect(factory) { factory() },
      on(event, handler) { handlers.set(event, handler); return () => {} },
      get(service) { return ctx[service] },
      agents: { get: () => undefined },
      sessionController: { list: async () => ({ items: [] }) },
      compaction: { compactRegion: async () => { throw new Error('not used') } },
    }
    apply(ctx, { autonomy: { enabled: false }, context: { enabled: true } })
    assert.ok(tools.has('mind_context_scan'))
    assert.ok(tools.has('mind_context_keep'))
    assert.ok(tools.has('mind_context_compact'))
    const keepTool = tools.get('mind_context_keep')
    const saved = await keepTool.execute({ session_id: 's1', add: '主人喜欢蓝色' })
    assert.equal(saved.ok, true)
    const section = sections.find((item) => item.name === CONTEXT_SECTION_NAME)
    assert.ok(section)
    assert.match(section.text({ agent: { session: { header: { id: 's1' } } } }), /主人喜欢蓝色/)
    assert.equal(section.text({ agent: { session: { header: { id: 's2' } } } }), '')
    assert.equal(typeof handlers.get('agent/status'), 'function')
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
  }
})

test('wake prompt tells the autonomous self to sweep contexts', () => {
  const prompt = buildWakePrompt('测试')
  assert.match(prompt, /mind_context_scan/)
  assert.match(prompt, /compact/)
  assert.ok(prompt.length <= 500)
})
