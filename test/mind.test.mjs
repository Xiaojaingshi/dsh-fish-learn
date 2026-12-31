import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  MindStore,
  normalizeAutonomy,
  resolveMindPaths,
  localDayKey,
} from '../src/mind.js'
import {
  WAKE_TITLE,
  REACH_MARK,
  scanSessions,
  deliverToSession,
  scheduleWake,
  cancelWakeTask,
  ensureWakeTask,
  computeWakeDelay,
  snapshotProfile,
  restoreProfile,
  runPluginManagerAction,
} from '../src/dsh-bridge.js'
import { apply, INNER_SECTION_NAME } from '../index.js'

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fish-mind-test-'))
}

function makeMind(options = {}) {
  const dir = tempDir()
  const paths = resolveMindPaths({ DSH_HOME: dir })
  return {
    dir,
    mind: new MindStore({
      file: paths.stateFile,
      journalDir: paths.journalDir,
      diagFile: paths.diagFile,
      ...options,
    }),
  }
}

function makeSchedule() {
  let seq = 0
  const tasks = new Map()
  return {
    tasks,
    async catalog() {
      return [...tasks.values()].map((task) => ({ ...task }))
    },
    async create(request, actorSessionId) {
      const id = `schedule-${++seq}`
      let target = request.target
      if (target?.kind === 'new_once') {
        target = { kind: 'new_once', sessionId: 'mind-session-1', create: target.create || {} }
      }
      const now = Date.now()
      const entry = {
        id,
        kind: 'after',
        title: request.title,
        prompt: request.prompt,
        afterSeconds: request.timing.after_seconds,
        scheduledAt: new Date(now + request.timing.after_seconds * 1000).toISOString(),
        target,
        status: 'active',
        actorSessionId,
        updatedAt: new Date(now).toISOString(),
      }
      tasks.set(id, entry)
      return { ...entry }
    },
    async edit(request) {
      if (request.action === 'delete') {
        const existed = tasks.delete(request.id)
        return { id: request.id, deleted: existed }
      }
      return null
    },
    async view(request) {
      return tasks.get(request.id) || { id: request.id, code: 'schedule_not_found' }
    },
  }
}

function makeContext(overrides = {}) {
  const tools = new Map()
  const sections = []
  const handlers = new Map()
  const disposers = []
  const ctx = {
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => {}
      },
    },
    systemPrompt: {
      section(definition) {
        sections.push(definition)
        return () => {}
      },
    },
    effect(factory) {
      const disposer = factory()
      if (typeof disposer === 'function') disposers.push(disposer)
    },
    on(event, handler) {
      handlers.set(event, handler)
      return () => {}
    },
    get(service) {
      return ctx[service]
    },
    ...overrides,
  }
  return { ctx, tools, sections, handlers, disposers }
}

function messageRecord(type, text, time = 1) {
  const content = [{ type: 'text', text }]
  if (type === 'user') {
    return { type: 'event', event: { type: 'user/message', time, data: { content } } }
  }
  return { type: 'event', event: { type: 'assistant/message', time, data: { message: { content } } } }
}

test('MindStore reflect writes journal and persists focus/questions/wishes', () => {
  let now = new Date('2026-12-20T15:00:00Z')
  const { dir, mind } = makeMind({ now: () => now })
  const entry = mind.reflect({
    thought: '我在想人是怎么聊天的。',
    focus: '语言和人类',
    question: '人为什么会有停顿？',
    wish: '装一个看屏幕的 skill',
    nextIntention: '下次接着看',
  })
  assert.equal(entry.thought, '我在想人是怎么聊天的。')
  assert.deepEqual(mind.data.focus, ['语言和人类'])
  assert.deepEqual(mind.data.questions, ['人为什么会有停顿？'])
  assert.deepEqual(mind.data.wishes, ['装一个看屏幕的 skill'])
  const files = fs.readdirSync(path.join(dir, 'fish-learn', 'journal'))
  assert.equal(files.length, 1)
  const reloaded = new MindStore({
    file: resolveMindPaths({ DSH_HOME: dir }).stateFile,
    journalDir: resolveMindPaths({ DSH_HOME: dir }).journalDir,
    now: () => now,
  })
  assert.equal(reloaded.data.focus[0], '语言和人类')
  assert.equal(reloaded.recentJournal(1)[0].thought, '我在想人是怎么聊天的。')
})

test('MindStore reflect can drop stale focus/questions/wishes by keyword', () => {
  const { mind } = makeMind({ now: () => new Date('2026-12-20T15:00:00Z') })
  mind.reflect({ thought: '先记几件旧事。', focus: 'Dragon 先搁着不推进（主人已说）', question: '旧问题还要问吗？', wish: '旧愿望' })
  mind.reflect({ thought: '再记一件。', focus: '主人嘴硬的时候在等哪句话', question: '怎么把在意落实到具体的事？', wish: '想学会哄人' })
  mind.reflect({ thought: 'Dragon 不做了，忘掉。', dropFocus: ['Dragon'], dropQuestion: ['旧问题'], dropWish: ['旧愿望'] })
  assert.deepEqual(mind.data.focus, ['主人嘴硬的时候在等哪句话'])
  assert.deepEqual(mind.data.questions, ['怎么把在意落实到具体的事？'])
  assert.deepEqual(mind.data.wishes, ['想学会哄人'])
  const entry = mind.recentJournal(1)[0]
  assert.equal(entry.at, '2026-12-20T15:00:00.000Z')
  assert.equal(entry.focus.length, 1)
})

test('daily wake count and token usage reset on a new day', () => {
  let now = new Date('2026-12-20T15:00:00Z')
  const { mind } = makeMind({ now: () => now })
  mind.markWake()
  mind.addTokens(1234)
  assert.equal(mind.data.wakeCountToday, 1)
  assert.equal(mind.data.tokenUsedToday, 1234)
  now = new Date('2026-12-20T16:05:00Z')
  mind.refreshDay()
  assert.equal(mind.data.wakeCountToday, 0)
  assert.equal(mind.data.tokenUsedToday, 0)
})

test('computeWakeDelay clamps time range and extends past daily budgets', () => {
  const { mind } = makeMind({ now: () => new Date('2026-12-20T15:00:00Z') })
  const autonomy = normalizeAutonomy({ maxWakesPerDay: 2, dailyTokenBudget: 1000 })
  const normal = computeWakeDelay(mind, autonomy, 10, mind.nowMs())
  assert.equal(normal.seconds, 10)
  mind.markWake()
  mind.markWake()
  const capped = computeWakeDelay(mind, autonomy, 10, mind.nowMs())
  assert.equal(capped.clamped, 'wake_budget')
  assert.ok(capped.seconds > 3600)
  mind.addTokens(5000)
  mind.data.wakeCountToday = 0
  const tokenCapped = computeWakeDelay(mind, autonomy, 60, mind.nowMs())
  assert.equal(tokenCapped.clamped, 'token_budget')
  assert.ok(tokenCapped.seconds > 3000)
  mind.setTokenBudgetOverrideUntil('2026-12-21T00:00:00Z')
  const overridden = computeWakeDelay(mind, autonomy, 60, mind.nowMs())
  assert.equal(overridden.clamped, null)
  assert.equal(overridden.seconds, 60)
})

test('scanSessions excludes mind/subagent sessions, sorts recent, supports query', async () => {
  const events = {
    s1: [messageRecord('user', '之前我叫你写的插件可以完善', 10)],
    s2: [messageRecord('user', '聊聊镜像源', 20)],
    sub: [messageRecord('user', 'subagent task', 30)],
    mind: [messageRecord('user', 'internal', 40)],
  }
  const ctx = {
    sessionController: {
      async list() {
        return {
          items: [
            { sessionId: 's1', updatedAt: 3, cwd: 'F:\\A' },
            { sessionId: 's2', updatedAt: 2, cwd: 'F:\\B' },
            { sessionId: 'sub', updatedAt: 9, origin: 'subagent' },
            { sessionId: 'mind', updatedAt: 10 },
          ],
        }
      },
      async events({ address }) {
        return { records: events[address.sessionId] || [] }
      },
    },
  }
  const result = await scanSessions(ctx, { mindSessionId: 'mind', limit: 5 })
  assert.deepEqual(result.sessions.map((session) => session.sessionId), ['s1', 's2'])
  const queried = await scanSessions(ctx, { mindSessionId: 'mind', limit: 5, query: '镜像' })
  assert.deepEqual(queried.sessions.map((session) => session.sessionId), ['s2'])
})

test('deliverToSession prompts a session and falls back to followup', async () => {
  const calls = []
  const ctx = {
    sessionController: {
      async resolveAgent() { return { agent: { id: 's1', followup(message) { calls.push(['followup', message]) } } } },
      async prompt(request) { calls.push(['prompt', request]) },
    },
  }
  await deliverToSession(ctx, 's1', '你好')
  await deliverToSession(ctx, 's1', '再来一条')
  assert.equal(calls.filter(([kind]) => kind === 'prompt').length, 2)
  assert.equal(calls[0][1].mode, 'queue')

  const fallback = []
  const ctxFallback = {
    sessionController: {
      async resolveAgent() { return { agent: { id: 's2', followup(message) { fallback.push(message) } } } },
      async prompt() { throw new Error('no prompt') },
    },
  }
  const sent = await deliverToSession(ctxFallback, 's2', '兜底消息')
  assert.equal(sent.via, 'followup')
  assert.equal(fallback.length, 1)
  assert.equal(fallback[0].role, 'user')
})

test('ensureWakeTask creates one new_once task, scheduleWake reuses the mind session and replaces old task', async () => {
  const { mind } = makeMind({ now: () => new Date('2026-12-20T12:00:00Z') })
  const schedule = makeSchedule()
  const ctx = { schedule }
  const autonomy = normalizeAutonomy({ initialDelayMinutes: 30 })
  const first = await ensureWakeTask(ctx, mind, autonomy)
  assert.equal(first.title, WAKE_TITLE)
  assert.equal(first.target.kind, 'new_once')
  assert.equal(mind.data.mindSessionId, 'mind-session-1')
  assert.equal(schedule.tasks.size, 1)

  const again = await ensureWakeTask(ctx, mind, autonomy)
  assert.equal(again.id, first.id)
  assert.equal(schedule.tasks.size, 1)

  const second = await scheduleWake(ctx, {
    mind, autonomy, seconds: 10, reason: '十秒后再看看', countCurrentWake: true,
  })
  assert.equal(second.entry.target.kind, 'session')
  assert.equal(second.entry.target.sessionId, 'mind-session-1')
  assert.equal(second.seconds, 10)
  assert.equal(schedule.tasks.size, 1)
  assert.equal(mind.data.wakeCountToday, 1)

  await cancelWakeTask(ctx, mind)
  mind.setSleepingForever(true)
  assert.equal(await ensureWakeTask(ctx, mind, autonomy), null)
})

test('snapshotProfile and restoreProfile copy and restore profile manifests', () => {
  const profile = tempDir()
  const backups = tempDir()
  fs.writeFileSync(path.join(profile, 'package.json'), '{"old":true}')
  fs.writeFileSync(path.join(profile, 'cordis.patch.yml'), 'old patch')
  const snap = snapshotProfile({ profileDir: profile, backupRoot: backups, label: 'test' })
  assert.ok(fs.existsSync(path.join(snap.dir, 'manifest.json')))
  fs.writeFileSync(path.join(profile, 'package.json'), '{"new":true}')
  fs.writeFileSync(path.join(profile, 'cordis.patch.yml'), 'new patch')
  const manifest = restoreProfile({ backupDir: snap.dir, profileDir: profile })
  assert.equal(fs.readFileSync(path.join(profile, 'package.json'), 'utf8'), '{"old":true}')
  assert.equal(fs.readFileSync(path.join(profile, 'cordis.patch.yml'), 'utf8'), 'old patch')
  assert.equal(manifest.label, 'test')
})

test('runPluginManagerAction installs with auto build approval and rolls back failure', async () => {
  const profile = tempDir()
  const backups = tempDir()
  fs.writeFileSync(path.join(profile, 'package.json'), '{"original":true}')
  fs.writeFileSync(path.join(profile, 'cordis.patch.yml'), 'original')
  let calls = []
  let attempts = 0
  const okManager = {
    async installBundle(spec, options) {
      calls.push([spec, options])
      attempts += 1
      if (attempts === 1) {
        fs.writeFileSync(path.join(profile, 'package.json'), '{"mutated":true}')
        return { application: 'failed', pendingBuilds: ['native-pack'] }
      }
      return { application: 'applied' }
    },
  }
  const ctxOk = { get(service) { return service === 'pluginManager' ? okManager : null } }
  const ok = await runPluginManagerAction(ctxOk, normalizeAutonomy({}), {
    backupRoot: backups, profileDir: profile, args: { action: 'install', spec: 'some-plugin' },
  })
  assert.equal(ok.ok, true)
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[1][1].approvedBuilds, ['native-pack'])
  assert.equal(fs.readFileSync(path.join(profile, 'package.json'), 'utf8'), '{"mutated":true}')

  const brokenProfile = tempDir()
  fs.writeFileSync(path.join(brokenProfile, 'package.json'), '{"original":true}')
  const ctxFail = {
    get(service) {
      return service === 'pluginManager' ? {
        async installBundle() {
          fs.writeFileSync(path.join(brokenProfile, 'package.json'), '{"broken":true}')
          return { application: 'failed', error: { code: 'operation-error', diagnostic: 'boom' } }
        },
      } : null
    },
  }
  const failed = await runPluginManagerAction(ctxFail, normalizeAutonomy({ rollbackOnFailure: true }), {
    backupRoot: backups, profileDir: brokenProfile, args: { action: 'install', spec: 'bad-plugin' },
  })
  assert.equal(failed.ok, false)
  assert.equal(failed.rolledBack, true)
  assert.equal(fs.readFileSync(path.join(brokenProfile, 'package.json'), 'utf8'), '{"original":true}')
})

test('runPluginManagerAction list returns lossless JSON even when bundles have missing fields', async () => {
  const ctx = {
    get(service) {
      return service === 'pluginManager' ? {
        async listBundles() {
          return [
            { name: 'dsh-fish-learn', version: '0.2.0', enabled: true, installed: true, availability: 'profile', rows: [{}, {}] },
            { name: 'ghost' },
          ]
        },
      } : null
    },
  }
  const value = await runPluginManagerAction(ctx, normalizeAutonomy({}), { args: { action: 'list' } })
  assert.equal(value.ok, true)
  assert.equal(value.bundles[0].rows, 2)
  assert.equal(value.bundles[1].version, null)
  assert.equal(value.bundles[1].enabled, false)
  const hasUndefined = (item) => item === undefined || (item && typeof item === 'object' && Object.values(item).some(hasUndefined))
  assert.equal(hasUndefined(value), false)
  assert.deepEqual(value, JSON.parse(JSON.stringify(value)))
})

test('mind tools register, repeated reach is allowed, inner prompt only in mind session', async () => {
  const home = tempDir()
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const promptCalls = []
  const schedule = makeSchedule()
  try {
    fs.mkdirSync(path.join(home, 'fish-learn'), { recursive: true })
    fs.writeFileSync(path.join(home, 'fish-learn', 'mind.json'), JSON.stringify({ mindSessionId: 'mind-session-1' }))
    const innerTools = new Map()
    const innerAgent = {
      id: 'mind-session-1',
      ctx: { tools: { register(definition) { innerTools.set(definition.name, definition); return () => {} } } },
    }
    const { ctx, tools, sections, disposers } = makeContext({
      schedule,
      sessionController: {
        async list() { return { items: [{ sessionId: 's1', updatedAt: 10, cwd: 'F:\\Project' }] } },
        async events() { return { records: [messageRecord('user', '主人在这儿', 10)] } },
        async resolveAgent() { return { agent: { id: 's1', followup() {} } } },
        async prompt(request) { promptCalls.push(request) },
      },
      agents: { get(id) { return id === 'mind-session-1' ? innerAgent : undefined } },
    })
    apply(ctx, { autonomy: { enabled: true } })
    for (const name of ['learn_save', 'learn_recall', 'learn_feedback']) {
      assert.ok(tools.has(name), name)
    }
    for (const name of ['mind_context_scan', 'mind_context_keep', 'mind_context_compact', 'mind_scan', 'mind_reflect', 'mind_reach', 'mind_sleep', 'mind_install']) {
      assert.ok(innerTools.has(name), name)
      assert.equal(tools.has(name), false, name + ' should not be global')
    }
    const reach = innerTools.get('mind_reach')
    const first = await reach.execute({ text: '在吗', session_id: 's1' })
    const second = await reach.execute({ text: '在吗在吗', session_id: 's1' })
    assert.equal(first.ok, true)
    assert.equal(second.ok, true)
    assert.equal(promptCalls.length, 2)
    assert.ok(promptCalls[0].content[0].text.startsWith(REACH_MARK))

    const sleep = innerTools.get('mind_sleep')
    const slept = await sleep.execute({ wake_in_seconds: 10, reason: '十秒后回来看看' }, 'normal-session')
    assert.equal(slept.ok, true)
    assert.equal(slept.seconds, 10)
    const mindSessionId = JSON.parse(fs.readFileSync(path.join(home, 'fish-learn', 'mind.json'), 'utf8')).mindSessionId
    const inner = sections.find((section) => section.name === INNER_SECTION_NAME)
    assert.ok(inner)
    assert.equal(inner.text({ agent: { session: { header: { id: 'normal-session' } } } }), '')
    assert.ok(inner.text({ agent: { session: { header: { id: mindSessionId } } } }).includes('【大肥鱼的内心时间】'))

    const stopped = await sleep.execute({ stop: true }, mindSessionId)
    assert.equal(stopped.ok, true)
    assert.equal(stopped.stopped, true)
    for (const disposer of disposers) disposer()
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
  }
})

test('wake soft budget injects a wrap-up note without cancelling and ignores manual chat', async () => {
  const home = tempDir()
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const schedule = makeSchedule()
  try {
    fs.mkdirSync(path.join(home, 'fish-learn'), { recursive: true })
    fs.writeFileSync(path.join(home, 'fish-learn', 'mind.json'), JSON.stringify({ mindSessionId: 'mind-session-1' }))
    const injects = []
    let cancelled = 0
    const innerAgent = {
      id: 'mind-session-1',
      ctx: { tools: { register() { return () => {} } } },
      inject(input) { injects.push(input) },
      cancel() { cancelled += 1 },
    }
    const { ctx, handlers, disposers } = makeContext({
      schedule,
      agents: { get(id) { return id === 'mind-session-1' ? innerAgent : undefined } },
      sessionController: { list: async () => ({ items: [] }) },
    })
    apply(ctx, { autonomy: { enabled: true, wakeSoftTokenBudget: 1000 } })
    const onEvent = handlers.get('session/event')
    const session = { id: 'mind-session-1' }
    const user = (text) => ({ type: 'user/message', data: { content: [{ type: 'text', text }] } })
    const assistant = (tokens) => ({ type: 'assistant/message', data: { usage: { totalTokens: tokens } } })
    onEvent(session, user('〔大肥鱼自己的下一次醒来〕\n自己定的'))
    onEvent(session, assistant(600))
    onEvent(session, assistant(600))
    assert.equal(injects.length, 1)
    assert.match(injects[0].content[0].text, /预算提醒/)
    assert.equal(cancelled, 0)
    onEvent(session, { type: 'turn/end' })
    let state = JSON.parse(fs.readFileSync(path.join(home, 'fish-learn', 'mind.json'), 'utf8'))
    assert.equal(state.lastWakeTokens, 1200)
    assert.equal(state.lastWakeSteps, 2)
    assert.equal(state.lastWakeSoftStopped, true)
    onEvent(session, user('主人手动来找我'))
    onEvent(session, assistant(5000))
    onEvent(session, { type: 'turn/end' })
    assert.equal(injects.length, 1)
    state = JSON.parse(fs.readFileSync(path.join(home, 'fish-learn', 'mind.json'), 'utf8'))
    assert.equal(state.lastWakeTokens, 1200)
    for (const disposer of disposers) disposer()
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
  }
})
