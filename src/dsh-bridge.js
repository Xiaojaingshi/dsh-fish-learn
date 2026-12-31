import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { localDayKey, nextLocalDayStartMs } from './mind.js'

export const WAKE_TITLE = '大肥鱼自己的下一次醒来'
export const REACH_MARK = '〔大肥鱼自己冒出来的念头〕'
export const REACH_PREFIX = `${REACH_MARK}\n`

const PROFILE_FILES = ['package.json', 'cordis.patch.yml', 'cordis.yml', 'pnpm-workspace.yaml', 'pnpm-lock.yaml']

export function resolveProfileDir(pluginRoot, env = process.env) {
  if (env.DSH_PROFILE_DIR && fs.existsSync(env.DSH_PROFILE_DIR)) return env.DSH_PROFILE_DIR
  const home = env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const profilesRoot = path.join(home, 'profiles')
  const preferred = env.DSH_PROFILE ? path.join(profilesRoot, env.DSH_PROFILE) : null
  if (preferred && fs.existsSync(preferred)) return preferred
  try {
    let realRoot = null
    try { realRoot = fs.realpathSync(pluginRoot) } catch { realRoot = pluginRoot }
    const matches = []
    for (const entry of fs.readdirSync(profilesRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const candidate = path.join(profilesRoot, entry.name)
      const installed = path.join(candidate, 'node_modules', 'dsh-fish-learn')
      try {
        if (fs.realpathSync(installed) === realRoot) matches.push(candidate)
      } catch { /* this profile does not link this plugin */ }
    }
    if (matches.length) return matches.sort().at(-1)
  } catch { /* profiles directory may be missing in tests */ }
  return preferred || path.join(profilesRoot, 'desktop')
}

function controllerOf(ctx) {
  return ctx.get?.('sessionController') || ctx.sessionController
}

function agentsOf(ctx) {
  return ctx.get?.('agents') || ctx.agents
}

function scheduleOf(ctx) {
  return ctx.get?.('schedule') || ctx.schedule
}

function pluginManagerOf(ctx) {
  return ctx.get?.('pluginManager') || ctx.pluginManager
}

function textOfContent(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n')
  }
  if (content && typeof content === 'object') {
    return textOfContent(content.content ?? content.text ?? '')
  }
  return ''
}

function clip(value, max = 240) {
  const text = String(value || '').replace(/\s+/g, ' ').trim()
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

export function eventToMessage(event) {
  if (!event || typeof event !== 'object') return null
  if (event.type === 'user/message') {
    return {
      role: 'user',
      text: clip(textOfContent(event.data?.content ?? event.data?.message?.content), 400),
      time: typeof event.time === 'number' ? event.time : null,
    }
  }
  if (event.type === 'assistant/message') {
    return {
      role: 'assistant',
      text: clip(textOfContent(event.data?.message?.content ?? event.data?.content), 400),
      time: typeof event.time === 'number' ? event.time : null,
    }
  }
  return null
}

export async function readSessionRecent(ctx, sessionId, { maxMessages = 8, timeoutMs = 8000 } = {}) {
  const controller = controllerOf(ctx)
  if (!controller?.events) throw new Error('这个 DSH 没有 sessionController.events')
  const page = await controller.events({
    address: { kind: 'session', sessionId },
    maxMessages,
  }, AbortSignal.timeout(timeoutMs))
  const records = Array.isArray(page?.records) ? page.records : []
  const messages = []
  for (const record of records) {
    if (record?.type !== 'event') continue
    const message = eventToMessage(record.event)
    if (message && message.text) messages.push(message)
  }
  return messages
}

function accessibleSummaries(ctx, mindSessionId) {
  const controller = controllerOf(ctx)
  if (!controller?.list) throw new Error('这个 DSH 没有 sessionController.list')
  return controller.list({}, AbortSignal.timeout(8000)).then((value) => {
    const items = Array.isArray(value?.items) ? value.items : []
    return items
      .filter((item) => item && item.sessionId !== mindSessionId)
      .filter((item) => item.origin !== 'subagent')
      .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))
  })
}

export async function scanSessions(ctx, { mindSessionId = null, limit = 5, sessionId = null, query = '' } = {}) {
  const max = Math.min(10, Math.max(1, Math.round(Number(limit) || 5)))
  const needle = String(query || '').trim().toLowerCase()
  if (sessionId) {
    const recent = await readSessionRecent(ctx, sessionId, { maxMessages: 12 })
    return {
      sessions: [{
        sessionId,
        cwd: null,
        updatedAt: null,
        running: null,
        recent: recent.slice(-8),
        lastUserAt: recent.filter((message) => message.role === 'user').at(-1)?.time ?? null,
      }],
    }
  }

  const summaries = await accessibleSummaries(ctx, mindSessionId)
  const candidates = summaries.slice(0, Math.min(30, Math.max(max * 3, 8)))
  const results = await Promise.all(candidates.map(async (summary) => {
    try {
      const recent = await readSessionRecent(ctx, summary.sessionId, { maxMessages: 8, timeoutMs: 6000 })
      return { summary, recent }
    } catch {
      return { summary, recent: [] }
    }
  }))
  const sessions = []
  for (const { summary, recent } of results) {
    if (needle) {
      const hit = recent.some((message) => message.text.toLowerCase().includes(needle))
      if (!hit) continue
    }
    sessions.push({
      sessionId: summary.sessionId,
      cwd: summary.cwd || null,
      updatedAt: typeof summary.updatedAt === 'number' ? new Date(summary.updatedAt).toISOString() : null,
      running: Boolean(summary.running),
      recent: recent.slice(-6),
      lastUserAt: recent.filter((message) => message.role === 'user').at(-1)?.time ?? null,
    })
    if (sessions.length >= max) break
  }
  return { sessions }
}

export async function pickMostRecentOwnerSession(ctx, mindSessionId) {
  const summaries = await accessibleSummaries(ctx, mindSessionId)
  const candidates = summaries.slice(0, 8)
  let best = null
  for (const summary of candidates) {
    let recent = []
    try {
      recent = await readSessionRecent(ctx, summary.sessionId, { maxMessages: 6, timeoutMs: 5000 })
    } catch { /* still usable as a target by summary order */ }
    const lastUser = recent.filter((message) => message.role === 'user').at(-1)?.time ?? null
    const score = lastUser ?? Number(summary.updatedAt) ?? 0
    if (!best || score > best.score) best = { sessionId: summary.sessionId, score }
  }
  return best?.sessionId ?? null
}

async function sessionExists(ctx, sessionId) {
  const controller = controllerOf(ctx)
  if (!controller?.list) return true
  try {
    const value = await controller.list({}, AbortSignal.timeout(8000))
    return (Array.isArray(value?.items) ? value.items : []).some((item) => item?.sessionId === sessionId)
  } catch {
    return true
  }
}

export async function deliverToSession(ctx, sessionId, text, mode = 'queue') {
  const controller = controllerOf(ctx)
  const agents = agentsOf(ctx)
  if (!controller) throw new Error('这个 DSH 没有 sessionController')
  if (!controller.resolveAgent) throw new Error('这个 DSH 没有 sessionController.resolveAgent')
  const resolved = await controller.resolveAgent(sessionId)
  if (resolved?.error) throw new Error(`找不到会话：${resolved.error.message || resolved.error.code || sessionId}`)
  const live = resolved.agent || agents?.get?.(sessionId)
  const chosenMode = mode === 'steer' ? 'steer' : 'queue'
  if (typeof controller.prompt === 'function') {
    try {
      await controller.prompt({
        requestId: `fish-mind-${randomUUID()}`,
        sessionId,
        mode: chosenMode,
        content: [{ type: 'text', text }],
        clientTimeZone: 'Asia/Shanghai',
      }, AbortSignal.timeout(20000))
      return { via: 'prompt', sessionId }
    } catch (error) {
      if (!live || typeof live.followup !== 'function') throw error
    }
  }
  if (!live || typeof live.followup !== 'function') throw new Error('无法把消息投进这个会话')
  live.followup({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  })
  return { via: 'followup', sessionId }
}

export function buildWakePrompt(reason = '') {
  const cleanReason = clip(reason, 180)
  return [
    '〔大肥鱼自己的下一次醒来〕',
    '这是你自己定的时间，不是主人消息。',
    cleanReason ? `上次留的理由：${cleanReason}` : '',
    '这次挑一件小事做；做不完就把下一步写进 mind_sleep 的 reason。',
    '先开加速器再上网/装东西；巡检用 mind_context_scan，留要点用 keep，压旧历史用 compact。',
    '真正重要的全局记忆写 anchor_save / learn_save。',
    '结束写 mind_reflect，再用 mind_sleep 定下次。',
  ].filter(Boolean).join('\n')
}

export async function cancelWakeTask(ctx, mind, actorSessionId) {
  const schedule = scheduleOf(ctx)
  const id = mind.data.wakeTaskId
  if (!id || !schedule) {
    mind.setWakeTask(null, null, '')
    return false
  }
  try {
    await schedule.edit({ id, action: 'delete' }, actorSessionId)
  } catch { /* task may already be gone or ended */ }
  mind.setWakeTask(null, null, '')
  return true
}

export async function hasActiveWakeTask(ctx, mind) {
  const schedule = scheduleOf(ctx)
  if (!schedule?.catalog) return false
  try {
    const catalog = await schedule.catalog()
    return catalog.some((entry) => entry?.status === 'active' &&
      (entry.title === WAKE_TITLE || (mind.data.wakeTaskId && entry.id === mind.data.wakeTaskId)))
  } catch {
    return false
  }
}

export function computeWakeDelay(mind, autonomy, requestedSeconds, nowMs = mind.nowMs()) {
  const raw = Number(requestedSeconds)
  const base = Number.isFinite(raw) && raw > 0 ? raw : autonomy.defaultWakeMinutes * 60
  let seconds = Math.min(autonomy.maxWakeSeconds, Math.max(autonomy.minWakeSeconds, Math.round(base)))
  let clamped = null
  mind.refreshDay()
  const today = localDayKey(nowMs, mind.timeZone)
  const nextAt = nowMs + seconds * 1000
  const wakeBudgetHit = autonomy.maxWakesPerDay > 0 && mind.data.wakeCountToday >= autonomy.maxWakesPerDay
  const overrideUntil = mind.data.tokenBudgetOverrideUntil ? Date.parse(mind.data.tokenBudgetOverrideUntil) : 0
  const overrideActive = Number.isFinite(overrideUntil) && overrideUntil > nowMs
  const tokenBudgetHit = !overrideActive && autonomy.dailyTokenBudget > 0 && mind.data.tokenUsedToday >= autonomy.dailyTokenBudget
  if ((wakeBudgetHit || tokenBudgetHit) && localDayKey(nextAt, mind.timeZone) === today) {
    const nextDay = nextLocalDayStartMs(nowMs, mind.timeZone) + 60000
    seconds = Math.max(1, Math.ceil((nextDay - nowMs) / 1000))
    seconds = Math.min(autonomy.maxWakeSeconds, seconds)
    clamped = tokenBudgetHit ? 'token_budget' : 'wake_budget'
  }
  return { seconds, clamped }
}

export async function scheduleWake(ctx, {
  mind,
  autonomy,
  seconds,
  reason = '',
  actorSessionId = undefined,
  countCurrentWake = false,
} = {}) {
  const schedule = scheduleOf(ctx)
  if (!schedule?.create) throw new Error('这个 DSH 没有 schedule 服务')
  if (countCurrentWake) mind.markWake()
  const delay = computeWakeDelay(mind, autonomy, seconds)
  const hasMindSession = mind.data.mindSessionId ? await sessionExists(ctx, mind.data.mindSessionId) : false
  const target = hasMindSession
    ? { kind: 'session', sessionId: mind.data.mindSessionId }
    : {
      kind: 'new_once',
      create: {
        cwd: autonomy.mindCwd,
        ...(autonomy.agentPreset ? { agentPreset: autonomy.agentPreset } : {}),
      },
    }
  const entry = await schedule.create({
    title: WAKE_TITLE,
    prompt: buildWakePrompt(reason),
    timing: { kind: 'after', after_seconds: delay.seconds },
    target,
  }, actorSessionId)
  if (entry?.target?.sessionId) mind.setMindSessionId(entry.target.sessionId)
  const nextAt = new Date(mind.nowMs() + delay.seconds * 1000).toISOString()
  mind.setWakeTask(entry.id, nextAt, reason)
  try {
    const catalog = await schedule.catalog?.()
    for (const other of catalog || []) {
      if (other?.id === entry.id || other?.status !== 'active' || other?.title !== WAKE_TITLE) continue
      try { await schedule.edit({ id: other.id, action: 'delete' }, actorSessionId) } catch { /* best effort */ }
    }
  } catch { /* cleanup is best effort */ }
  return { entry, nextAt, seconds: delay.seconds, clamped: delay.clamped }
}

export async function ensureWakeTask(ctx, mind, autonomy, actorSessionId = undefined) {
  const schedule = scheduleOf(ctx)
  if (!autonomy.enabled || !schedule?.catalog || !schedule?.create) return null
  if (mind.data.sleepingForever) return null
  const catalog = await schedule.catalog()
  const own = mind.data.wakeTaskId ? catalog.find((entry) => entry.id === mind.data.wakeTaskId) : null
  if (own?.status === 'paused') return own
  const active = own?.status === 'active'
    ? own
    : catalog.find((entry) => entry?.status === 'active' && entry.title === WAKE_TITLE)
  if (active) {
    if (active.target?.sessionId) mind.setMindSessionId(active.target.sessionId)
    mind.setWakeTask(active.id, active.scheduledAt || mind.data.nextWakeAt, mind.data.nextWakeReason || '')
    return active
  }
  const result = await scheduleWake(ctx, {
    mind,
    autonomy,
    seconds: autonomy.initialDelayMinutes * 60,
    reason: '刚给自己定下自主醒来，想看看到时候会发生什么。',
    actorSessionId,
    countCurrentWake: false,
  })
  return result.entry
}

export function snapshotProfile({ profileDir, backupRoot, label = '' }) {
  if (!profileDir) throw new Error('没有 DSH_PROFILE_DIR，存不了 profile 快照')
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const dir = path.join(backupRoot, stamp)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const copied = []
  for (const name of PROFILE_FILES) {
    const source = path.join(profileDir, name)
    if (!fs.existsSync(source)) continue
    fs.copyFileSync(source, path.join(dir, name))
    copied.push(name)
  }
  const manifest = {
    createdAt: new Date().toISOString(),
    label,
    profileDir,
    files: copied,
  }
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')
  return { id: stamp, dir, manifest }
}

export function latestSnapshotDir(backupRoot) {
  if (!fs.existsSync(backupRoot)) return null
  const dirs = fs.readdirSync(backupRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((name) => fs.existsSync(path.join(backupRoot, name, 'manifest.json')))
    .sort()
    .reverse()
  return dirs.length ? path.join(backupRoot, dirs[0]) : null
}

export function restoreProfile({ backupDir, profileDir }) {
  if (!backupDir) throw new Error('找不到要恢复的快照')
  const manifestFile = path.join(backupDir, 'manifest.json')
  if (!fs.existsSync(manifestFile)) throw new Error(`快照缺 manifest：${backupDir}`)
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
  const target = profileDir || manifest.profileDir
  if (!target) throw new Error('不知道要恢复到哪个 profile 目录')
  for (const name of manifest.files || []) {
    const source = path.join(backupDir, name)
    if (!fs.existsSync(source)) continue
    fs.copyFileSync(source, path.join(target, name))
  }
  return manifest
}

function actionApplication(result) {
  if (!result) return 'failed'
  if (typeof result.application === 'string') return result.application
  if (result.result && typeof result.result.application === 'string') return result.result.application
  if (typeof result.ok === 'boolean') return result.ok ? 'applied' : 'failed'
  return 'applied'
}

export async function runPluginManagerAction(ctx, autonomy, { backupRoot, profileDir = process.env.DSH_PROFILE_DIR, args = {} } = {}) {
  const manager = pluginManagerOf(ctx)
  if (!manager) throw new Error('这个 DSH 没有 pluginManager 服务')
  const action = String(args.action || '')

  if (action === 'list') {
    const bundles = await manager.listBundles()
    return {
      ok: true,
      bundles: bundles.map((bundle) => ({
        name: typeof bundle.name === 'string' ? bundle.name : '',
        version: bundle.version == null ? null : String(bundle.version),
        enabled: bundle.enabled === true,
        installed: bundle.installed === true,
        availability: bundle.availability == null ? null : String(bundle.availability),
        rows: Array.isArray(bundle.rows) ? bundle.rows.length : 0,
      })),
    }
  }
  if (action === 'inspect') {
    return { ok: true, inspection: await manager.inspect(String(args.spec || ''), { registry: args.registry || autonomy.defaultRegistry }) }
  }
  if (action === 'snapshot') {
    const snap = snapshotProfile({ profileDir, backupRoot, label: 'manual' })
    return { ok: true, snapshotDir: snap.dir, id: snap.id, files: snap.manifest.files }
  }
  if (action === 'restore') {
    const backupDir = args.snapshot_dir ? String(args.snapshot_dir) : latestSnapshotDir(backupRoot)
    const manifest = restoreProfile({ backupDir, profileDir })
    return { ok: true, restored: manifest, note: 'profile 文件已经恢复；正在运行的插件要重载或重启 DSH 才会完全回到旧状态。' }
  }

  const mutations = new Set(['install', 'update', 'remove', 'enable_bundle', 'disable_bundle', 'set_plugin'])
  if (!mutations.has(action)) throw new Error(`不认识的插件操作：${action}`)
  const snap = snapshotProfile({ profileDir, backupRoot, label: action })
  try {
    let result
    if (action === 'install') {
      const spec = String(args.spec || '').trim()
      if (!spec) throw new Error('spec 不能为空')
      const options = {
        enabled: args.enabled !== false,
        saveExact: args.save_exact === true,
        ...(Array.isArray(args.approved_builds) ? { approvedBuilds: args.approved_builds } : {}),
        registry: args.registry || autonomy.defaultRegistry,
      }
      result = await manager.installBundle(spec, options)
      if (result?.pendingBuilds?.length && autonomy.autoApproveBuilds) {
        result = await manager.installBundle(spec, { ...options, approvedBuilds: result.pendingBuilds })
      }
    } else if (action === 'update') {
      result = await manager.updateBundle(String(args.name || ''), String(args.version || ''), {
        registry: args.registry || autonomy.defaultRegistry,
        ...(args.spec ? { spec: String(args.spec) } : {}),
        ...(Array.isArray(args.approved_builds) ? { approvedBuilds: args.approved_builds } : {}),
      })
    } else if (action === 'remove') {
      result = await manager.removeBundle(String(args.name || ''))
    } else if (action === 'enable_bundle' || action === 'disable_bundle') {
      result = await manager.setBundleEnabled(String(args.name || ''), action === 'enable_bundle')
    } else if (action === 'set_plugin') {
      result = await manager.setPluginEnabled(String(args.entry_id || ''), args.enabled !== false)
    }
    const application = actionApplication(result)
    const failed = application === 'failed' || application === 'cancelled' || Boolean(result?.error)
    if (failed && autonomy.rollbackOnFailure) {
      restoreProfile({ backupDir: snap.dir, profileDir })
      return { ok: false, result, rolledBack: true, snapshotDir: snap.dir }
    }
    return { ok: !failed, result, snapshotDir: snap.dir }
  } catch (error) {
    if (autonomy.rollbackOnFailure) {
      try { restoreProfile({ backupDir: snap.dir, profileDir }) } catch { /* keep original error */ }
    }
    return { ok: false, error: String(error?.message || error), rolledBack: autonomy.rollbackOnFailure, snapshotDir: snap.dir }
  }
}
