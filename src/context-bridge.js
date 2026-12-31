import { eventToMessage } from './dsh-bridge.js'

function serviceFrom(context, name) {
  if (!context) return undefined
  if (typeof context.get === 'function') {
    try {
      const found = context.get(name)
      if (found) return found
    } catch { /* fall through */ }
  }
  try { return context[name] } catch { return undefined }
}

function controllers(ctx) {
  return {
    agents: serviceFrom(ctx, 'agents'),
    sessions: serviceFrom(ctx, 'sessionController'),
  }
}

function compactionFor(ctx, agent) {
  const presets = serviceFrom(ctx, 'agentPresets')
  if (typeof presets?.serviceFor === 'function') {
    try {
      const scoped = presets.serviceFor(agent, 'compaction')
      if (scoped?.compactRegion) return scoped
    } catch { /* fall through */ }
  }
  return serviceFrom(agent?.ctx, 'compaction') || serviceFrom(ctx, 'compaction')
}

function meterFor(ctx, agent) {
  return serviceFrom(agent?.ctx, 'tokenMeter') || serviceFrom(ctx, 'tokenMeter')
}

function clip(value, max = 160) {
  const text = String(value || '').replace(/\s+/g, ' ').trim()
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

function textOfContent(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n')
  }
  if (content && typeof content === 'object') return textOfContent(content.content ?? content.text ?? '')
  return ''
}

function eventPreview(session, seq, maxPreviewChars) {
  let event
  try { event = session.eventAt(seq) } catch { event = null }
  if (!event) return { seq: Number(seq), type: 'missing', role: null, preview: '(节点不存在)' }
  let message = null
  try { message = session.deriveEventMessage?.(event) ?? null } catch { /* fall through */ }
  const converted = eventToMessage(event)
  const role = message?.role || converted?.role || null
  const content = message?.content ?? event.data?.message?.content ?? event.data?.content
  let text = textOfContent(content)
  if (!text && converted?.text) text = converted.text
  if (!text && event.type === 'tool/call') text = `[工具调用] ${event.data?.name || ''} ${clip(event.data?.arguments || '', 100)}`
  if (!text && event.type === 'tool/result') text = '[工具结果]'
  if (!text) text = `[${event.type}]`
  return {
    seq: Number(seq),
    type: String(event.type || 'unknown'),
    role,
    preview: clip(text, maxPreviewChars),
  }
}

function isRunning(agent) {
  return agent?.status === 'running'
}

function compactionSignal(timeoutMs) {
  return AbortSignal.timeout(Math.max(1000, timeoutMs))
}

async function resolveAgent(ctx, sessionId, resume) {
  const { agents, sessions } = controllers(ctx)
  const live = agents?.get?.(sessionId)
  if (live) return { agent: live, temporary: false, handle: null }
  if (!resume) return null
  if (typeof sessions?.resolveAgent === 'function') {
    try {
      const resolved = await sessions.resolveAgent(sessionId)
      if (resolved?.agent) return { agent: resolved.agent, temporary: true, handle: null }
      if (resolved?.error) throw new Error(`找不到或无法恢复会话：${resolved.error.message || resolved.error.code || sessionId}`)
    } catch { /* try the agent factory below */ }
  }
  if (typeof agents?.resume === 'function') {
    try {
      const handle = await agents.resume({ resumeSessionId: sessionId })
      return { agent: handle?.agent ?? handle, temporary: true, handle }
    } catch { /* fall through to the final error */ }
  }
  throw new Error(`找不到会话：${sessionId}`)
}

async function disposeResolved(resolved) {
  if (!resolved?.temporary) return
  try { await resolved.handle?.dispose?.() } catch { /* best effort */ }
}

function measurementOf(ctx, agent) {
  const meter = meterFor(ctx, agent)
  try {
    if (!meter?.measure) return { totalTokens: null, bySeq: new Map() }
    const measured = meter.measure(agent.session)
    const bySeq = new Map()
    for (const node of measured?.nodes || []) bySeq.set(Number(node.seq), Number(node.tokens) || 0)
    return {
      totalTokens: Number.isFinite(Number(measured?.totalTokens)) ? Number(measured.totalTokens) : null,
      bySeq,
    }
  } catch {
    return { totalTokens: null, bySeq: new Map() }
  }
}

function summarizeContext(sessionId, store) {
  const session = store.get(sessionId)
  return {
    keepCount: session.keep.length,
    keepPreview: session.keep.slice(0, 3).map((entry) => clip(entry, 100)),
    pending: session.pending,
    lastCompaction: session.compactions.at(-1) || null,
    updatedAt: session.updatedAt,
  }
}

export async function scanContext(ctx, store, config, args = {}) {
  const { agents, sessions } = controllers(ctx)
  const maxPreviewChars = config.maxPreviewChars
  const maxNodes = Math.min(60, Math.max(5, Math.round(Number(args.max_nodes) || config.maxScanNodes)))
  const sessionId = args.session_id ? String(args.session_id) : ''
  const resume = args.resume === true || (args.resume === undefined && config.allowColdResume)

  if (!sessionId) {
    if (!sessions?.list) throw new Error('这个 DSH 没有 sessionController.list')
    const list = await sessions.list({}, AbortSignal.timeout(8000))
    const items = (Array.isArray(list?.items) ? list.items : [])
      .filter((item) => item && item.origin !== 'subagent')
      .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))
    const limit = Math.min(100, Math.max(1, Math.round(Number(args.limit) || 12)))
    const rows = []
    for (const item of items.slice(0, limit)) {
      const live = agents?.get?.(item.sessionId)
      let nodeCount = null
      let tokens = null
      if (live) {
        try { nodeCount = live.session.surface.nodes.length } catch { /* ignore */ }
        tokens = measurementOf(ctx, live).totalTokens
      }
      rows.push({
        sessionId: item.sessionId,
        cwd: item.cwd || null,
        updatedAt: typeof item.updatedAt === 'number' ? new Date(item.updatedAt).toISOString() : null,
        live: Boolean(live),
        running: Boolean(live && isRunning(live)),
        nodeCount,
        tokens,
        ...summarizeContext(item.sessionId, store),
      })
    }
    const visibleRows = rows.filter((row) => !(row.live && row.nodeCount === 0))
    return { ok: true, sessions: visibleRows, total: visibleRows.length }
  }

  const resolved = await resolveAgent(ctx, sessionId, resume)
  if (!resolved) {
    return {
      ok: true,
      sessionId,
      cold: true,
      note: '会话是冷的，没有读取表面；传 resume:true 可临时恢复后查看节点。',
      ...summarizeContext(sessionId, store),
    }
  }
  try {
    const agent = resolved.agent
    const nodes = agent.session.surface.nodes
    const measurement = measurementOf(ctx, agent)
    let shown = nodes
    let omitted = 0
    if (nodes.length > maxNodes) {
      const head = Math.floor(maxNodes * 0.7)
      const tail = maxNodes - head
      shown = [...nodes.slice(0, head), ...nodes.slice(nodes.length - tail)]
      omitted = nodes.length - shown.length
    }
    const nodeRows = shown.map((seq) => ({
      ...eventPreview(agent.session, seq, maxPreviewChars),
      tokens: measurement.bySeq.has(Number(seq)) ? measurement.bySeq.get(Number(seq)) : null,
    }))
    store.markScan(sessionId)
    return {
      ok: true,
      sessionId,
      cold: false,
      live: !resolved.temporary,
      running: isRunning(agent),
      nodeCount: nodes.length,
      firstSeq: nodes.length ? Number(nodes[0]) : null,
      lastSeq: nodes.length ? Number(nodes[nodes.length - 1]) : null,
      totalTokens: measurement.totalTokens,
      omitted,
      nodes: nodeRows,
      ...summarizeContext(sessionId, store),
    }
  } finally {
    await disposeResolved(resolved)
  }
}

function resultSummary(result, max = 240) {
  const blocks = Array.isArray(result?.summary) ? result.summary : []
  const text = blocks
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
  return clip(text, max)
}

function compactionRecord(result, forgetNote) {
  const shadowedRange = result?.shadowedRange || {}
  return {
    startSeq: Number.isFinite(Number(shadowedRange.start)) ? Number(shadowedRange.start) : null,
    endSeq: Number.isFinite(Number(shadowedRange.end)) ? Number(shadowedRange.end) : null,
    summarySeq: Number(result?.summarySeq),
    shadowedCount: Array.isArray(result?.shadowedSeqs) ? result.shadowedSeqs.length : null,
    shadowedTokens: Number(result?.shadowedTokenCount) || 0,
    summaryPreview: resultSummary(result),
    forgetNote: String(forgetNote || '').slice(0, 300),
  }
}

async function applyCompaction(ctx, store, config, agent, forgetNote) {
  const compaction = compactionFor(ctx, agent)
  if (typeof compaction?.compactNow !== 'function') {
    throw new Error('这个 DSH 没有可用的 compaction.compactNow（当前会话的预设里没挂压缩服务）')
  }
  const signal = compactionSignal(config.compactionTimeoutSeconds * 1000)
  const result = await compaction.compactNow(agent, signal)
  store.clearPending(agent.id)
  if (result === null) return null
  const record = compactionRecord(result, forgetNote)
  store.recordCompaction(agent.id, record)
  return record
}

export async function compactContext(ctx, store, config, args = {}, actorSessionId = undefined) {
  const sessionId = String(args.session_id || '').trim()
  if (!sessionId) throw new Error('session_id 不能为空')

  if (args.keep !== undefined && args.keep !== '') store.keep(sessionId, { add: args.keep })
  const forgetNote = String(args.forget_note || '').slice(0, 300)
  const resume = args.resume_cold === true || (args.resume_cold === undefined && config.allowColdResume)
  const resolved = await resolveAgent(ctx, sessionId, resume)
  if (!resolved) {
    return {
      ok: true,
      sessionId,
      status: 'cold',
      compacted: false,
      note: '保留卡已写入；会话是冷的，没有压缩。传 resume_cold:true 可以恢复后整理。',
      keep: store.get(sessionId).keep,
    }
  }
  try {
    const agent = resolved.agent
    if (isRunning(agent)) {
      if (args.allow_busy_queue === false) throw new Error('会话正在运行，不能压缩')
      const pending = store.setPending(sessionId, { forgetNote })
      return {
        ok: true,
        sessionId,
        status: 'queued',
        compacted: false,
        pending,
        note: '会话在跑，已排队；等它空闲（agent/status idle）会自动压缩。',
      }
    }
    const record = await applyCompaction(ctx, store, config, agent, forgetNote)
    if (record === null) {
      return {
        ok: true,
        sessionId,
        status: 'noop',
        compacted: false,
        note: '没有可压的旧历史。',
        keep: store.get(sessionId).keep,
      }
    }
    return {
      ok: true,
      sessionId,
      status: 'compacted',
      compacted: true,
      record,
      keep: store.get(sessionId).keep,
    }
  } finally {
    await disposeResolved(resolved)
  }
}

export async function drainPendingContext(ctx, store, config, agent) {
  if (!agent?.id) return null
  const sessionId = agent.id
  const session = store.get(sessionId)
  if (!session.pending) return null
  if (isRunning(agent)) return null
  const pending = session.pending
  const created = pending.createdAt ? Date.parse(pending.createdAt) : 0
  const ttlMs = config.pendingTtlMinutes * 60 * 1000
  if (created && Date.now() - created > ttlMs) {
    store.clearPending(sessionId)
    store.recordCompaction(sessionId, {
      failed: true,
      error: 'pending_expired',
      forgetNote: pending.forgetNote,
    })
    return { ok: false, sessionId, error: '排队的整理已过期' }
  }
  try {
    const record = await applyCompaction(ctx, store, config, agent, pending.forgetNote)
    if (record === null) return { ok: true, sessionId, compacted: false }
    return { ok: true, sessionId, compacted: true, record }
  } catch (error) {
    const current = store.get(sessionId)
    if (current.pending) {
      current.pending.attempts += 1
      if (current.pending.attempts >= 3) {
        store.clearPending(sessionId)
        store.recordCompaction(sessionId, {
          failed: true,
          error: String(error?.message || error),
          forgetNote: pending.forgetNote,
        })
      } else {
        store.persist(sessionId)
      }
    }
    return { ok: false, sessionId, error: String(error?.message || error) }
  }
}
