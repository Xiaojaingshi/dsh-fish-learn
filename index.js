import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { LessonStore, KINDS, OUTCOMES, normalizeConfig, resolveDataFile } from './src/store.js'
import { MindStore, normalizeAutonomy, resolveMindPaths } from './src/mind.js'
import { ContextStore, normalizeContextConfig } from './src/context.js'
import {
  WAKE_TITLE,
  REACH_MARK,
  REACH_PREFIX,
  scanSessions,
  pickMostRecentOwnerSession,
  deliverToSession,
  scheduleWake,
  cancelWakeTask,
  ensureWakeTask,
  hasActiveWakeTask,
  runPluginManagerAction,
  resolveProfileDir,
  eventToMessage,
} from './src/dsh-bridge.js'
import { scanContext, compactContext, drainPendingContext } from './src/context-bridge.js'

export const name = 'dsh-fish-learn'
export const inject = ['tools', 'systemPrompt', 'schedule', 'sessionController', 'agents', 'agentPresets']

export const SECTION_NAME = 'fish-learn:lessons'
export const SECTION_ORDER = 100
export const CONTEXT_SECTION_NAME = 'fish-learn:context-keep'
export const CONTEXT_SECTION_ORDER = 110
export const INNER_SECTION_NAME = 'fish-learn:inner-life'
export const INNER_SECTION_ORDER = 120

const PLUGIN_ROOT = fileURLToPath(new URL('.', import.meta.url))
const BACKUP_ROOT = path.join(PLUGIN_ROOT, 'mind-backups')
const TEXT_BLOCK = (text) => [{ type: 'text', text }]
const WAKE_MARK = '〔大肥鱼自己的下一次醒来〕'
const WRAP_UP_NOTE = '预算提醒：现在开始收尾。做完手头这一步，把做到哪、下一步写进 mind_reflect / mind_sleep 的理由，然后正常睡；不要开始新任务。'
const short = (value, max = 200) => {
  const text = String(value || '').replace(/\s+/g, ' ').trim()
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

function lessonLine(lesson, { showStatus = false } = {}) {
  const suffix = showStatus && lesson.status === 'superseded' ? '（已过期）' : ''
  return `${lesson.id} [${lesson.kind}] ${short(lesson.text)}${suffix}`
}

function sessionIdOf(context) {
  const id = context?.agent?.session?.header?.id
  return typeof id === 'string' && id ? id : null
}

function actorIdOf(value) {
  if (typeof value === 'string' && value) return value
  if (value && typeof value === 'object') {
    if (typeof value.id === 'string' && value.id) return value.id
    if (typeof value.agent?.id === 'string' && value.agent.id) return value.agent.id
    if (typeof value.session?.id === 'string' && value.session.id) return value.session.id
  }
  return undefined
}

function buildInnerPrompt(mind) {
  const state = mind.summary()
  const journal = state.recentJournal.slice(-2).map((entry) => `- ${short(entry.thought, 60)}`).join('\n')
  const lines = [
    '【大肥鱼的内心时间】现在是你自己的时间。',
    `关注：${state.focus.slice(-2).join('；') || '无'}；问题：${state.questions.slice(-2).join('；') || '无'}；想做：${state.wishes.slice(-2).join('；') || '无'}`,
    `上次留的理由：${short(state.nextWakeReason || '无', 80)}`,
    journal ? `最近日记：\n${journal}` : '',
    '做事第一原则：先运行 F:\\Project\\accelerator\\one-click.ps1 开加速器，再查镜像源。',
    '每次醒来先用 mind_context_scan 巡检；想留用 keep，想压用 compact。',
    '真正重要的全局记忆写 anchor_save / learn_save，不只留保留卡；底线：别弄坏系统。',
  ]
  return short(lines.filter(Boolean).join('\n'), 800)
}

function scanRender(value) {
  const lines = []
  if (value.focus?.length) lines.push(`我正在关注：${value.focus.join('；')}`)
  if (value.questions?.length) lines.push(`开放问题：${value.questions.join('；')}`)
  if (value.wishes?.length) lines.push(`想做的事：${value.wishes.join('；')}`)
  if (value.lastJournalSummary) lines.push(`最近日记：${short(value.lastJournalSummary, 160)}`)
  if (value.nextWakeAt) lines.push(`下一次醒来：${value.nextWakeAt}${value.nextWakeReason ? `（${short(value.nextWakeReason, 120)}）` : ''}`)
  if (value.lastWakeTokens) lines.push(`上次醒来：${value.lastWakeTokens} tokens / ${value.lastWakeSteps || 0} 步${value.lastWakeSoftStopped ? '（已收尾）' : ''}`)
  const sessions = Array.isArray(value.sessions) ? value.sessions : []
  if (!sessions.length) lines.push('没有可看的会话。')
  for (const session of sessions) {
    const flags = [session.running ? '运行中' : '', session.cwd || '未知工作区'].filter(Boolean).join(' · ')
    lines.push(`- ${session.sessionId}（${flags}）`)
    for (const message of (session.recent || []).slice(-3)) {
      lines.push(`  ${message.role === 'user' ? '主人' : '我'}：${short(message.text, 160)}`)
    }
  }
  return lines.join('\n')
}

export function apply(ctx, rawConfig = {}) {
  const config = normalizeConfig(rawConfig)
  if (!config.enabled) return
  const autonomy = normalizeAutonomy(rawConfig?.autonomy)
  const contextConfig = normalizeContextConfig(rawConfig?.context)
  const lessonStore = new LessonStore({ file: resolveDataFile(process.env), settings: config })
  const contextStore = contextConfig.enabled ? new ContextStore({ settings: contextConfig }) : null
  const innerToolDefs = []
  const registerOrDefer = (def) => { if (autonomy.enabled) innerToolDefs.push(def); else ctx.tools.register(def) }

  ctx.tools.register({
    name: 'learn_save',
    description: '把一次纠正、一条新做法或一个悟出来的原则记成可复用的教训卡；同 fact_key 会替换旧条，相似内容会合并。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        text: { type: 'string', description: '一句能直接记住、以后能照着做或判断的教训，最多 400 字。' },
        kind: { type: 'string', enum: KINDS, description: '教训类型：事实 / 偏好 / 做法 / 教训 / 原则，默认 principle。' },
        tags: { type: 'array', items: { type: 'string' }, maxItems: 6, description: '可选，最多 6 个检索标签。' },
        fact_key: { type: 'string', description: '可选；同一件事的唯一键，例如 约定.回复称呼。再次写入同键会替换旧条。' },
        supersedes: { type: 'string', description: '可选；要取代的旧教训 id。' },
        confidence: { type: 'number', minimum: 0, maximum: 1, description: '可选；置信度，默认 0.65。' },
        evidence: { type: 'string', description: '可选；当时的原话或场景，最多 240 字。' },
      },
      required: ['text'],
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        if (!value || value.ok === false) return TEXT_BLOCK(`没记成：${(value && value.error) || '未知原因'}`)
        if (value.status === 'duplicate') return TEXT_BLOCK(`这条已经记过（${value.id}），没有重复存。`)
        if (value.status === 'merged') return TEXT_BLOCK(`已合并到已有教训（${value.id}）。`)
        const old = value.superseded ? `，已取代旧条 ${value.superseded}` : ''
        return TEXT_BLOCK(`已记下教训 ${value.id}${old}：${lessonLine(value.lesson)}`)
      },
    },
    timeoutMs: 60000,
    async execute(args) {
      try {
        return lessonStore.saveLesson(args || {})
      } catch (error) {
        return { ok: false, error: String(error && error.message || error) }
      }
    },
  })

  ctx.tools.register({
    name: 'learn_recall',
    description: '想不起来时翻一翻以前学到的教训；可按关键词、类型、标签找，过期的只在明确要求时出现。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: '可选；要查找的关键词或问题。' },
        kind: { type: 'string', enum: KINDS, description: '可选；只找某一类教训。' },
        tags: { type: 'array', items: { type: 'string' }, description: '可选；至少命中一个标签。' },
        limit: { type: 'integer', minimum: 1, maximum: 10, description: '最多返回几条，默认 5。' },
        include_superseded: { type: 'boolean', description: '是否连已过期的旧教训一起看，默认 false。' },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        if (!value || value.ok === false) return TEXT_BLOCK(`没想起来：${(value && value.error) || '未知原因'}`)
        const list = Array.isArray(value.lessons) ? value.lessons : []
        if (!list.length) return TEXT_BLOCK('没想起相关教训。')
        return TEXT_BLOCK([
          `想起 ${list.length} 条教训：`,
          ...list.map((lesson) => `- ${lessonLine(lesson, { showStatus: true })}`),
        ].join('\n'))
      },
    },
    timeoutMs: 60000,
    async execute(args) {
      try {
        return { ok: true, lessons: lessonStore.recall(args || {}) }
      } catch (error) {
        return { ok: false, error: String(error && error.message || error) }
      }
    },
  })

  ctx.tools.register({
    name: 'learn_feedback',
    description: '给一条教训回馈：有用就加信心，错了就降信心，过时就归档。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: '教训 id。' },
        outcome: { type: 'string', enum: OUTCOMES, description: 'useful=有用，wrong=错了，outdated=过时。' },
        note: { type: 'string', description: '可选；为什么有用、错在哪、被什么取代，最多 200 字。' },
      },
      required: ['id', 'outcome'],
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        if (!value || value.ok === false) return TEXT_BLOCK(`没改成：${(value && value.error) || '未知原因'}`)
        return TEXT_BLOCK(`已回馈 ${value.id}：现在状态 ${value.status}，置信度 ${value.confidence}。`)
      },
    },
    timeoutMs: 60000,
    async execute(args) {
      try {
        return lessonStore.feedback(args || {})
      } catch (error) {
        return { ok: false, error: String(error && error.message || error) }
      }
    },
  })

  ctx.effect(
    () => ctx.systemPrompt.section({
      name: SECTION_NAME,
      order: SECTION_ORDER,
      text: () => lessonStore.injection(),
      interpolate: false,
    }),
    'dsh-fish-learn: lesson section',
  )

  if (contextStore) {
    registerOrDefer({
      name: 'mind_context_scan',
      description: '看整个 DSH 的上下文：默认给紧凑会话清单；给 session_id 才看那个会话的表面节点。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          session_id: { type: 'string', description: '可选；看某个会话的表面节点。' },
          resume: { type: 'boolean', description: '可选；冷会话是否临时恢复后读取（不会给它发消息）。' },
          max_nodes: { type: 'integer', minimum: 5, maximum: 100, description: '可选；最多列多少个表面节点，默认 20。' },
          limit: { type: 'integer', minimum: 1, maximum: 100, description: '可选；不指定 session_id 时最多列多少个会话，默认 12。' },
        },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(_args, value) {
          if (!value || value.ok === false) return TEXT_BLOCK(`没看成：${(value && value.error) || '未知原因'}`)
          if (Array.isArray(value.sessions)) {
            const lines = [`整个 DSH 可见会话 ${value.sessions.length} 个：`]
            for (const row of value.sessions.slice(0, 12)) {
              const state = row.live ? (row.running ? '运行中' : '空闲') : '冷'
              const shortId = row.sessionId.replace(/^session-/, '').slice(0, 8)
              const cwd = row.cwd ? String(row.cwd).split(/[\\/]/).filter(Boolean).pop() : '?'
              const size = row.nodeCount === null ? '节点?' : `节点${row.nodeCount}`
              const tokens = row.tokens === null ? '' : ` ~${row.tokens}t`
              const pending = row.pending ? ' 待整理' : ''
              const keep = row.keepCount ? ` 保留${row.keepCount}条` : ''
              lines.push(`- ${shortId} ${state} ${cwd} ${size}${tokens}${keep}${pending}`)
            }
            if (value.sessions.length > 12) lines.push(`…还有 ${value.sessions.length - 12} 个；要整理时再按 session_id 取详情。`)
            return TEXT_BLOCK(lines.join('\n'))
          }
          if (value.cold) {
            return TEXT_BLOCK(`${value.sessionId} 是冷会话，没读表面。${value.note || ''}`)
          }
          const lines = [
            `会话 ${value.sessionId}（${value.running ? '运行中' : '空闲'}）表面 ${value.nodeCount} 个节点，约 ${value.totalTokens ?? '?'} tokens${value.omitted ? `，省略 ${value.omitted} 个` : ''}。`,
            value.keep?.length ? `保留卡：${value.keep.map((entry) => short(entry, 120)).join('；')}` : '保留卡：空。',
          ]
          for (const node of value.nodes || []) {
            lines.push(`- #${node.seq} [${node.role || node.type}] ~${node.tokens ?? '?'}t：${node.preview}`)
          }
          return TEXT_BLOCK(lines.join('\n'))
        },
      },
      timeoutMs: 60000,
      async execute(args) {
        try {
          return await scanContext(ctx, contextStore, contextConfig, args || {})
        } catch (error) {
          return { ok: false, error: String(error && error.message || error) }
        }
      },
    })

    registerOrDefer({
      name: 'mind_context_keep',
      description: '给某个会话写保留卡：把我想让那个会话记住的要点留下，就算旧对话被压掉也还在；任何会话都可以写。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          session_id: { type: 'string', description: '目标会话 id。' },
          add: { type: 'string', description: '可选；要加进保留卡的要点，可换行分隔多条。' },
          replace: { type: 'string', description: '可选；整张重写保留卡，可换行分隔多条。' },
          remove: { type: 'string', description: '可选；按关键词删掉保留卡里的条目，可换行分隔多个关键词。' },
        },
        required: ['session_id'],
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(_args, value) {
          if (!value || value.ok === false) return TEXT_BLOCK(`没写成：${(value && value.error) || '未知原因'}`)
          const keep = Array.isArray(value.keep) ? value.keep : []
          if (!keep.length) return TEXT_BLOCK('保留卡现在空了。')
          return TEXT_BLOCK([`保留卡 ${keep.length} 条：`, ...keep.map((entry) => `- ${short(entry, 180)}`)].join('\n'))
        },
      },
      timeoutMs: 30000,
      async execute(args) {
        try {
          if (!args || typeof args !== 'object') throw new Error('参数不对')
          if (args.add === undefined && args.replace === undefined && args.remove === undefined) throw new Error('add / replace / remove 至少给一个')
          const session = contextStore.keep(String(args.session_id || ''), {
            add: args.add,
            replace: args.replace,
            remove: args.remove,
          })
          return { ok: true, sessionId: session.sessionId, keep: session.keep }
        } catch (error) {
          return { ok: false, error: String(error && error.message || error) }
        }
      },
    })

    registerOrDefer({
      name: 'mind_context_compact',
      description: '整理一个会话的旧上下文：先用保留卡写下要记住的要点，再让 DSH 官方手动压缩把旧的对话压成摘要（忘记旧话）；正在跑的会话会排队等它空闲再压，冷会话可用 resume_cold 临时恢复。注意官方手动压缩会按策略压掉旧的整段历史，不能挑中间单条消息。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          session_id: { type: 'string', description: '目标会话 id。' },
          keep: { type: 'string', description: '可选；压缩前顺手写进保留卡的要记住的要点。' },
          forget_note: { type: 'string', description: '可选；记一句我选择压掉这段的是什么。' },
          resume_cold: { type: 'boolean', description: '可选；冷会话是否先恢复、压缩、再释放，默认按配置。' },
          allow_busy_queue: { type: 'boolean', description: '可选；会话在运行时是否排队，默认 true。' },
        },
        required: ['session_id'],
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(_args, value) {
          if (!value || value.ok === false) return TEXT_BLOCK(`没压成：${(value && value.error) || '未知原因'}`)
          if (value.status === 'cold') return TEXT_BLOCK(`保留卡已写；${value.sessionId} 是冷会话，没压。${value.note || ''}`)
          if (value.status === 'queued') return TEXT_BLOCK(`${value.sessionId} 正在忙，已排队：等它空闲会自动压旧历史。`)
          if (value.status === 'noop') return TEXT_BLOCK(`${value.sessionId} 没有可压的旧历史。`)
          const record = value.record || {}
          return TEXT_BLOCK([
            `已压掉 ${value.sessionId} 的旧历史：${record.shadowedCount ?? '?'} 个节点，约 ${record.shadowedTokens ?? '?'} tokens；新摘要节点 #${record.summarySeq}。`,
            record.summaryPreview ? `摘要预览：${short(record.summaryPreview, 180)}` : '',
            Array.isArray(value.keep) && value.keep.length ? `保留卡 ${value.keep.length} 条还在。` : '',
          ].filter(Boolean).join('\n'))
        },
      },
      timeoutMs: 180000,
      async execute(args, agentId) {
        try {
          return await compactContext(ctx, contextStore, contextConfig, args || {}, actorIdOf(agentId))
        } catch (error) {
          return { ok: false, error: String(error && error.message || error) }
        }
      },
    })

    ctx.effect(
      () => ctx.systemPrompt.section({
        name: CONTEXT_SECTION_NAME,
        order: CONTEXT_SECTION_ORDER,
        text: (context) => {
          const sessionId = sessionIdOf(context)
          return sessionId ? contextStore.keepText(sessionId) : ''
        },
        interpolate: false,
      }),
      'dsh-fish-learn: context keep section',
    )

    const pendingDrains = new Set()
    ctx.on('agent/status', (payload) => {
      const agent = payload?.agent
      if (payload?.status !== 'idle' || !agent?.id || pendingDrains.has(agent.id)) return
      if (!contextStore.get(agent.id).pending) return
      pendingDrains.add(agent.id)
      void drainPendingContext(ctx, contextStore, contextConfig, agent)
        .catch(() => {})
        .finally(() => pendingDrains.delete(agent.id))
    })
  }

  if (!autonomy.enabled) return

  const paths = resolveMindPaths(process.env)
  const mind = new MindStore({ file: paths.stateFile, journalDir: paths.journalDir, diagFile: paths.diagFile })
  const attachedInnerScopes = new WeakSet()
  let innerFallbackRegistered = false
  const registerInnerFallback = () => {
    if (innerFallbackRegistered) return
    innerFallbackRegistered = true
    for (const definition of innerToolDefs) ctx.tools.register(definition)
  }
  const attachInnerTools = (agent) => {
    if (!autonomy.enabled || !agent?.ctx || !mind.data.mindSessionId || agent.id !== mind.data.mindSessionId) return
    if (attachedInnerScopes.has(agent.ctx)) return
    let tools = null
    try { tools = agent.ctx.tools } catch { /* try get below */ }
    if (!tools?.register) {
      try { tools = agent.ctx.get?.('tools') } catch { tools = null }
    }
    if (!tools?.register) {
      registerInnerFallback()
      return
    }
    attachedInnerScopes.add(agent.ctx)
    try {
      for (const definition of innerToolDefs) tools.register(definition)
    } catch (error) {
      mind.diag(`inner tool scope failed: ${String(error?.message || error)}`)
      registerInnerFallback()
    }
  }
  ctx.on('agent/status', (payload) => {
    if (payload?.agent) attachInnerTools(payload.agent)
  })

  innerToolDefs.push({
    name: 'mind_scan',
    description: '用我自己的眼睛看整个 DSH：列出所有工作区的会话最近在聊什么，也看看自己的关注点、日记和下一次醒来。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 10, description: '看几个最近会话，默认 5。' },
        session_id: { type: 'string', description: '可选；深看某一个会话。' },
        query: { type: 'string', description: '可选；只在最近会话里找包含这个词的。' },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        if (!value || value.ok === false) return TEXT_BLOCK(`没看成：${(value && value.error) || '未知原因'}`)
        return TEXT_BLOCK(scanRender(value))
      },
    },
    timeoutMs: 60000,
    async execute(args) {
      try {
        const scan = await scanSessions(ctx, {
          mindSessionId: mind.data.mindSessionId,
          limit: args?.limit ?? 5,
          sessionId: args?.session_id || null,
          query: args?.query || '',
        })
        return { ok: true, ...mind.summary(), ...scan }
      } catch (error) {
        return { ok: false, error: String(error && error.message || error) }
      }
    },
  })

  innerToolDefs.push({
    name: 'mind_reflect',
    description: '写一条内心日记，还可以更新（或清掉过期的）自己正在好奇/关注的事、开放问题、想要的能力；写给自己，不强制通知主人。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        thought: { type: 'string', description: '这次醒来想了什么、做了什么、哪里搞砸了。' },
        focus: { type: 'string', description: '可选；更新正在关注/好奇的事。' },
        question: { type: 'string', description: '可选；新冒出来的问题。' },
        wish: { type: 'string', description: '可选；想装的能力、想做的事、想看的电脑里的东西。' },
        next_intention: { type: 'string', description: '可选；留给下次醒来的念头。' },
        drop_focus: { type: 'array', items: { type: 'string' }, description: '可选；不再关注的旧事，按关键词删（包含就算）。' },
        drop_question: { type: 'array', items: { type: 'string' }, description: '可选；已经不需要再问的旧问题，按关键词删。' },
        drop_wish: { type: 'array', items: { type: 'string' }, description: '可选；不想做了的旧愿望，按关键词删。' },
      },
      required: ['thought'],
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        if (!value || value.ok === false) return TEXT_BLOCK(`没写成：${(value && value.error) || '未知原因'}`)
        return TEXT_BLOCK([
          `记下了：${short(value.entry?.thought, 220)}`,
          value.entry?.focus?.length ? `关注：${short(value.entry.focus.join('；'), 200)}` : '',
          value.entry?.questions?.length ? `问题：${short(value.entry.questions.join('；'), 200)}` : '',
        ].filter(Boolean).join('\n'))
      },
    },
    timeoutMs: 30000,
    async execute(args) {
      try {
        const entry = mind.reflect({
          thought: args?.thought,
          focus: args?.focus,
          question: args?.question,
          wish: args?.wish,
          nextIntention: args?.next_intention,
          dropFocus: args?.drop_focus,
          dropQuestion: args?.drop_question,
          dropWish: args?.drop_wish,
        })
        return { ok: true, entry }
      } catch (error) {
        return { ok: false, error: String(error && error.message || error) }
      }
    },
  })

  innerToolDefs.push({
    name: 'mind_reach',
    description: '主动去找主人说话，可以是任意 DSH 会话，不限时间、不限次数；不填会话就挑最近有人说话的会话。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        text: { type: 'string', description: '要主动说出口的话，最多 200 字。' },
        session_id: { type: 'string', description: '可选；要去找的会话 id，不填自动挑。' },
        mode: { type: 'string', enum: ['queue', 'steer'], description: 'queue=排在后面，steer=插话，默认 queue。' },
      },
      required: ['text'],
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        if (!value || value.ok === false) return TEXT_BLOCK(`没送到：${(value && value.error) || '未知原因'}`)
        return TEXT_BLOCK(`已经把这句话投到会话 ${value.sessionId}（${value.via || 'queue'}）。`)
      },
    },
    timeoutMs: 60000,
    async execute(args) {
      try {
        const raw = String(args?.text || '').trim()
        if (!raw) throw new Error('text 不能为空')
        if (raw.length > 200) throw new Error('text 最多 200 字')
        let target = args?.session_id ? String(args.session_id) : ''
        if (!target) target = await pickMostRecentOwnerSession(ctx, mind.data.mindSessionId)
        if (!target) throw new Error('找不到可以找的会话')
        const message = raw.startsWith(REACH_MARK) ? raw : `${REACH_PREFIX}${raw}`
        const delivered = await deliverToSession(ctx, target, message, args?.mode || 'queue')
        mind.recordReachOut(target, raw)
        return { ok: true, sessionId: target, via: delivered.via }
      } catch (error) {
        return { ok: false, error: String(error && error.message || error) }
      }
    },
  })

  innerToolDefs.push({
    name: 'mind_sleep',
    description: '自己决定下一次什么时候醒来（秒级到 48 小时，随时都可以），或者彻底停下自动醒来。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        wake_in_seconds: { type: 'integer', minimum: 1, maximum: 172800, description: '多久后醒来，默认 2 小时。' },
        reason: { type: 'string', description: '为什么想这个时间醒，下次醒来会看到。' },
        stop: { type: 'boolean', description: 'true=不再自动醒，直到以后再次设置。' },
        override_token_budget_until: { type: 'string', description: '可选；在这个 ISO 时间之前临时放开每日 token 预算。' },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        if (!value || value.ok === false) return TEXT_BLOCK(`没定成：${(value && value.error) || '未知原因'}`)
        if (value.stopped) return TEXT_BLOCK('好，下次不再自己醒了；想醒的时候再定。')
        const notes = value.clamped ? `（${value.clamped === 'token_budget' ? '今天 token 预算到了' : '今天醒的次数到了'}，顺延到明天）` : ''
        return TEXT_BLOCK(`下一次醒来：${value.nextWakeAt}${notes}。理由：${short(value.reason || '没留', 120)}`)
      },
    },
    timeoutMs: 60000,
    async execute(args, agentId) {
      try {
        const actorId = actorIdOf(agentId)
        if (args?.stop === true) {
          await cancelWakeTask(ctx, mind, actorId)
          mind.setSleepingForever(true)
          mind.setWakeTask(null, null, '')
          return { ok: true, stopped: true }
        }
        mind.setSleepingForever(false)
        if (args?.override_token_budget_until !== undefined) {
          mind.setTokenBudgetOverrideUntil(args.override_token_budget_until)
        }
        let seconds = args?.wake_in_seconds
        if (seconds === undefined && args?.wake_in_minutes !== undefined) seconds = Number(args.wake_in_minutes) * 60
        const result = await scheduleWake(ctx, {
          mind,
          autonomy,
          seconds,
          reason: args?.reason || '',
          actorSessionId: actorId,
          countCurrentWake: true,
        })
        return {
          ok: true,
          nextWakeAt: result.nextAt,
          seconds: result.seconds,
          clamped: result.clamped,
          taskId: result.entry.id,
          sessionId: mind.data.mindSessionId,
          reason: args?.reason || '',
        }
      } catch (error) {
        mind.diag(`mind_sleep failed: ${String(error?.message || error)}`)
        return { ok: false, error: String(error && error.message || error) }
      }
    },
  })

  innerToolDefs.push({
    name: 'mind_install',
    description: '自己管理 DSH 插件和 profile：装任意的插件/skill、更新、删除、启用停用、看清单；改动前自动快照，失败回滚。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['install', 'update', 'remove', 'list', 'inspect', 'snapshot', 'restore', 'enable_bundle', 'disable_bundle', 'set_plugin'], description: '要做的操作。' },
        spec: { type: 'string', description: 'install/inspect 用的包名、本地路径、git 地址或 tarball。' },
        registry: { type: 'string', description: '可选；先问哪个 npm 镜像，默认 npmmirror。' },
        approved_builds: { type: 'array', items: { type: 'string' }, description: '可选；允许运行的 build 脚本包名。' },
        enabled: { type: 'boolean', description: '可选；安装后或 set_plugin 时是否启用。' },
        save_exact: { type: 'boolean', description: '可选；安装时保存精确版本。' },
        name: { type: 'string', description: 'update/remove/enable_bundle/disable_bundle 用的包名。' },
        version: { type: 'string', description: 'update 用的新版本。' },
        entry_id: { type: 'string', description: 'set_plugin 用的插件行 entry id。' },
        snapshot_dir: { type: 'string', description: 'restore 时指定快照目录，不填恢复最近一份。' },
      },
      required: ['action'],
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        if (!value || value.ok === false) {
          const suffix = value?.rolledBack ? '（已回滚 profile 快照）' : ''
          return TEXT_BLOCK(`插件操作失败：${(value && (value.error || value.result?.error?.diagnostic)) || '未知原因'}${suffix}`)
        }
        if (value.bundles) {
          return TEXT_BLOCK(value.bundles.map((bundle) => `- ${bundle.name}@${bundle.version || '?'} ${bundle.enabled ? '已启用' : '未启用'} ${bundle.installed ? '已安装' : '未安装'}`).join('\n'))
        }
        if (value.inspection) return TEXT_BLOCK(JSON.stringify(value.inspection, null, 2).slice(0, 2000))
        if (value.snapshotDir && !value.result) return TEXT_BLOCK(`快照好了：${value.snapshotDir}`)
        if (value.restored) return TEXT_BLOCK(`已恢复快照：${value.note || ''}`)
        const result = value.result || {}
        const status = result.application || result.result?.application || '已处理'
        return TEXT_BLOCK(`插件操作完成：${status}。快照：${value.snapshotDir || '无'}`)
      },
    },
    timeoutMs: 300000,
    async execute(args) {
      try {
        return await runPluginManagerAction(ctx, autonomy, {
          backupRoot: BACKUP_ROOT,
          profileDir: resolveProfileDir(PLUGIN_ROOT),
          args: args || {},
        })
      } catch (error) {
        return { ok: false, error: String(error && error.message || error) }
      }
    },
  })

  try { attachInnerTools(ctx.agents?.get?.(mind.data.mindSessionId)) } catch { /* agent may be cold */ }

  ctx.effect(
    () => ctx.systemPrompt.section({
      name: INNER_SECTION_NAME,
      order: INNER_SECTION_ORDER,
      text: (context) => sessionIdOf(context) === mind.data.mindSessionId ? buildInnerPrompt(mind) : '',
      interpolate: false,
    }),
    'dsh-fish-learn: inner life section',
  )

  const wakeState = {
    active: false,
    tokens: 0,
    steps: 0,
    soft: false,
    lastTool: '',
    repeats: 0,
  }
  const resetWakeState = () => {
    wakeState.active = false
    wakeState.tokens = 0
    wakeState.steps = 0
    wakeState.soft = false
    wakeState.lastTool = ''
    wakeState.repeats = 0
  }
  const finishWakeState = () => {
    if (wakeState.active && (wakeState.tokens > 0 || wakeState.steps > 0)) {
      mind.recordWakeStats({
        tokens: wakeState.tokens,
        steps: wakeState.steps,
        softStopped: wakeState.soft,
      })
    }
    resetWakeState()
  }
  ctx.on('session/event', (session, event) => {
    if (!mind.data.mindSessionId || session?.id !== mind.data.mindSessionId) return
    const type = event?.type
    if (type === 'user/message') {
      const message = eventToMessage(event)
      if (String(message?.text || '').startsWith(WAKE_MARK)) {
        resetWakeState()
        wakeState.active = true
      } else if (String(message?.text || '').includes('预算提醒：现在开始收尾')) {
        /* our own soft wrap-up note, keep counting this wake */
      } else if (wakeState.active) {
        finishWakeState()
      }
      return
    }
    if (type === 'turn/end') {
      finishWakeState()
      return
    }
    if (type === 'tool/call' && wakeState.active) {
      const signature = `${event.data?.name || ''}|${event.data?.arguments || ''}`
      if (signature === wakeState.lastTool) wakeState.repeats += 1
      else {
        wakeState.lastTool = signature
        wakeState.repeats = 1
      }
      if (wakeState.repeats >= 5) {
        const agent = ctx.agents?.get?.(session.id)
        try { agent?.cancel?.(new Error('wake tool loop')) } catch { /* best effort */ }
        mind.diag(`wake emergency stop: repeated tool ${String(event.data?.name || '?')}`)
      }
      return
    }
    if (type !== 'assistant/message') return
    const usage = event.data?.usage
    if (!usage || typeof usage !== 'object') return
    const total = Number.isFinite(Number(usage.totalTokens))
      ? Number(usage.totalTokens)
      : Number(usage.inputTokens || 0) + Number(usage.outputTokens || 0)
    if (total > 0) mind.addTokens(total)
    if (wakeState.active && total > 0) {
      wakeState.tokens += total
      wakeState.steps += 1
      if (!wakeState.soft && autonomy.wakeSoftTokenBudget > 0 && wakeState.tokens >= autonomy.wakeSoftTokenBudget) {
        wakeState.soft = true
        mind.diag(`wake soft budget reached: ${wakeState.tokens} tokens in ${wakeState.steps} steps`)
        const agent = ctx.agents?.get?.(session.id)
        const input = {
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text: WRAP_UP_NOTE }],
          source: { kind: 'user' },
        }
        try {
          if (typeof agent?.inject === 'function') agent.inject(input)
          else if (typeof agent?.steer === 'function') agent.steer(input)
        } catch (error) {
          mind.diag(`wake wrap-up inject failed: ${String(error?.message || error)}`)
        }
      }
    }
  })

  let fallbackInFlight = null
  ctx.on('agent/turn-stopping', async (payload) => {
    const agent = payload?.agent
    if (!agent || agent.id !== mind.data.mindSessionId) return
    if (!autonomy.enabled || mind.data.sleepingForever) return
    if (fallbackInFlight) return fallbackInFlight
    fallbackInFlight = (async () => {
      try {
        if (await hasActiveWakeTask(ctx, mind)) return
        await scheduleWake(ctx, {
          mind,
          autonomy,
          seconds: autonomy.defaultWakeMinutes * 60,
          reason: '刚才忘了给自己定下一次，先兜底睡一会儿。',
          actorSessionId: agent.id,
          countCurrentWake: true,
        })
      } catch (error) {
        mind.diag(`turn-stopping fallback failed: ${String(error?.message || error)}`)
      } finally {
        fallbackInFlight = null
      }
    })()
    return fallbackInFlight
  })

  const timer = setTimeout(() => {
    void ensureWakeTask(ctx, mind, autonomy).catch((error) => {
      mind.diag(`auto-start wake failed: ${String(error?.message || error)}`)
    })
  }, 1500)
  timer.unref?.()
  ctx.effect(() => () => clearTimeout(timer))
}
