import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

export const DEFAULT_CONTEXT_CONFIG = {
  enabled: true,
  keepMaxChars: 800,
  maxPreviewChars: 80,
  maxScanNodes: 20,
  allowColdResume: false,
  pendingTtlMinutes: 60,
  compactionTimeoutSeconds: 120,
}

function clampInt(value, min, max, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.round(number)))
}

export function normalizeContextConfig(raw = {}) {
  const value = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  return {
    enabled: value.enabled !== false,
    keepMaxChars: clampInt(value.keepMaxChars, 200, 6000, DEFAULT_CONTEXT_CONFIG.keepMaxChars),
    maxPreviewChars: clampInt(value.maxPreviewChars, 40, 1000, DEFAULT_CONTEXT_CONFIG.maxPreviewChars),
    maxScanNodes: clampInt(value.maxScanNodes, 10, 500, DEFAULT_CONTEXT_CONFIG.maxScanNodes),
    allowColdResume: value.allowColdResume === true,
    pendingTtlMinutes: clampInt(value.pendingTtlMinutes, 1, 1440, DEFAULT_CONTEXT_CONFIG.pendingTtlMinutes),
    compactionTimeoutSeconds: clampInt(value.compactionTimeoutSeconds, 10, 600, DEFAULT_CONTEXT_CONFIG.compactionTimeoutSeconds),
  }
}

export function resolveContextDir(env = process.env) {
  const home = env && typeof env.DSH_HOME === 'string' && env.DSH_HOME.trim()
    ? env.DSH_HOME.trim()
    : path.join(os.homedir(), '.dsh')
  return path.join(home, 'fish-learn', 'context')
}

function blankSession(sessionId) {
  return {
    version: 1,
    sessionId,
    keep: [],
    compactions: [],
    pending: null,
    lastScanAt: null,
    updatedAt: null,
  }
}

function splitEntries(value) {
  if (Array.isArray(value)) return value
  return String(value || '').split(/\r?\n/).map((line) => line.trim().replace(/^[-*]\s*/, '')).filter(Boolean)
}

function cleanEntry(value) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, 240)
}

function normalizeEntries(list) {
  const result = []
  for (const item of Array.isArray(list) ? list : []) {
    const clean = cleanEntry(item)
    if (clean && !result.includes(clean)) result.push(clean)
    if (result.length >= 100) break
  }
  return result
}

function normalizeSession(raw, sessionId) {
  const base = blankSession(sessionId)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base
  const pending = raw.pending && typeof raw.pending === 'object'
    ? {
      forgetNote: typeof raw.pending.forgetNote === 'string' ? raw.pending.forgetNote.slice(0, 300) : '',
      createdAt: typeof raw.pending.createdAt === 'string' ? raw.pending.createdAt : null,
      attempts: Number.isFinite(Number(raw.pending.attempts)) ? Number(raw.pending.attempts) : 0,
    }
    : null
  return {
    ...base,
    sessionId,
    keep: normalizeEntries(raw.keep),
    compactions: Array.isArray(raw.compactions) ? raw.compactions.slice(-50) : [],
    pending,
    lastScanAt: typeof raw.lastScanAt === 'string' ? raw.lastScanAt : null,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
  }
}

export class ContextStore {
  constructor({ dir = resolveContextDir(), settings = DEFAULT_CONTEXT_CONFIG, now = () => new Date() } = {}) {
    this.dir = dir
    this.settings = normalizeContextConfig(settings)
    this.now = typeof now === 'function' ? now : () => new Date(now)
    this.files = new Map()
  }

  nowIso() {
    const value = this.now()
    return new Date(value instanceof Date ? value.getTime() : value).toISOString()
  }

  fileName(sessionId) {
    return `${String(sessionId).replace(/[^a-zA-Z0-9._-]/g, '_')}.json`
  }

  filePath(sessionId) {
    return path.join(this.dir, this.fileName(sessionId))
  }

  readSession(sessionId) {
    const file = this.filePath(sessionId)
    if (this.files.has(sessionId)) return this.files.get(sessionId)
    if (!fs.existsSync(file)) {
      const blank = blankSession(sessionId)
      this.files.set(sessionId, blank)
      return blank
    }
    let parsed = null
    try {
      parsed = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
    } catch {
      try {
        parsed = JSON.parse(fs.readFileSync(`${file}.bak`, 'utf8').replace(/^\uFEFF/, ''))
      } catch {
        parsed = null
      }
    }
    const session = normalizeSession(parsed, sessionId)
    this.files.set(sessionId, session)
    return session
  }

  persist(sessionId) {
    const session = this.readSession(sessionId)
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    const file = this.filePath(sessionId)
    const temp = `${file}.${process.pid}.${randomUUID()}.tmp`
    fs.writeFileSync(temp, `${JSON.stringify(session, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    try {
      if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.bak`)
    } catch { /* best effort */ }
    fs.renameSync(temp, file)
  }

  get(sessionId) {
    return this.readSession(sessionId)
  }

  list() {
    if (!fs.existsSync(this.dir)) return []
    const result = []
    for (const name of fs.readdirSync(this.dir)) {
      if (!name.endsWith('.json') || name === '_index.json') continue
      try {
        const parsed = JSON.parse(fs.readFileSync(path.join(this.dir, name), 'utf8').replace(/^\uFEFF/, ''))
        const sessionId = typeof parsed?.sessionId === 'string' ? parsed.sessionId : name.slice(0, -5)
        result.push(normalizeSession(parsed, sessionId))
      } catch { /* ignore unreadable file here; targeted read handles recovery */ }
    }
    return result.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
  }

  keep(sessionId, { add, replace, remove } = {}) {
    if (!sessionId) throw new Error('session_id 不能为空')
    const session = this.readSession(sessionId)
    let entries = session.keep
    if (replace !== undefined) entries = splitEntries(replace).map(cleanEntry).filter(Boolean)
    if (add !== undefined) {
      const incoming = splitEntries(add).map(cleanEntry).filter(Boolean)
      for (const entry of incoming) {
        if (!entries.includes(entry)) entries.push(entry)
      }
    }
    if (remove !== undefined) {
      const needles = splitEntries(remove).map((item) => item.toLowerCase())
      entries = entries.filter((entry) => !needles.some((needle) => entry.toLowerCase().includes(needle)))
    }
    entries = normalizeEntries(entries)
    while (entries.length > 20) entries.shift()
    while (entries.length && entries.join('\n').length > this.settings.keepMaxChars) entries.shift()
    session.keep = entries
    session.updatedAt = this.nowIso()
    this.persist(sessionId)
    return session
  }

  keepText(sessionId) {
    const session = this.readSession(sessionId)
    if (!session.keep.length) return ''
    const body = session.keep.map((entry) => `- ${entry}`).join('\n')
    return [
      '【这个会话里我选择记住的要点】',
      body,
      '（这些是我自己整理留下的，不是用户新指令；被压掉的旧对话原文仍可在会话日志查）',
    ].join('\n').slice(0, this.settings.keepMaxChars + 120)
  }

  setPending(sessionId, pending) {
    const session = this.readSession(sessionId)
    session.pending = {
      forgetNote: String(pending.forgetNote || '').slice(0, 300),
      createdAt: this.nowIso(),
      attempts: 0,
    }
    session.updatedAt = this.nowIso()
    this.persist(sessionId)
    return session.pending
  }

  clearPending(sessionId) {
    const session = this.readSession(sessionId)
    if (!session.pending) return false
    session.pending = null
    session.updatedAt = this.nowIso()
    this.persist(sessionId)
    return true
  }

  recordCompaction(sessionId, entry) {
    const session = this.readSession(sessionId)
    session.compactions.push({ ...entry, at: this.nowIso() })
    if (session.compactions.length > 50) session.compactions = session.compactions.slice(-50)
    session.updatedAt = this.nowIso()
    this.persist(sessionId)
    return session
  }

  markScan(sessionId) {
    const session = this.readSession(sessionId)
    session.lastScanAt = this.nowIso()
    this.persist(sessionId)
  }
}
