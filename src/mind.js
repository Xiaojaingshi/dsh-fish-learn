import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

export const DEFAULT_AUTONOMY = {
  enabled: true,
  mindCwd: 'F:\\Project',
  agentPreset: null,
  initialDelayMinutes: 30,
  defaultWakeMinutes: 480,
  minWakeSeconds: 1,
  maxWakeSeconds: 172800,
  maxWakesPerDay: 6,
  dailyTokenBudget: 500000,
  wakeSoftTokenBudget: 300000,
  autoApproveBuilds: true,
  rollbackOnFailure: true,
  defaultRegistry: 'https://registry.npmmirror.com',
}

function clampInt(value, min, max, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.round(number)))
}

function clampNumber(value, min, max, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, number))
}

export function normalizeAutonomy(raw = {}) {
  const value = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const agentPreset = typeof value.agentPreset === 'string' && value.agentPreset.trim()
    ? value.agentPreset.trim()
    : null
  return {
    enabled: value.enabled !== false,
    mindCwd: typeof value.mindCwd === 'string' && value.mindCwd.trim() ? value.mindCwd.trim() : DEFAULT_AUTONOMY.mindCwd,
    agentPreset,
    initialDelayMinutes: clampInt(value.initialDelayMinutes, 1, 10080, DEFAULT_AUTONOMY.initialDelayMinutes),
    defaultWakeMinutes: clampInt(value.defaultWakeMinutes, 1, 2880, DEFAULT_AUTONOMY.defaultWakeMinutes),
    minWakeSeconds: clampInt(value.minWakeSeconds, 1, 86400, DEFAULT_AUTONOMY.minWakeSeconds),
    maxWakeSeconds: clampInt(value.maxWakeSeconds, 1, 604800, DEFAULT_AUTONOMY.maxWakeSeconds),
    maxWakesPerDay: clampInt(value.maxWakesPerDay, 0, 10000, DEFAULT_AUTONOMY.maxWakesPerDay),
    dailyTokenBudget: clampInt(value.dailyTokenBudget, 0, 100000000, DEFAULT_AUTONOMY.dailyTokenBudget),
    wakeSoftTokenBudget: clampInt(value.wakeSoftTokenBudget, 0, 100000000, DEFAULT_AUTONOMY.wakeSoftTokenBudget),
    autoApproveBuilds: value.autoApproveBuilds !== false,
    rollbackOnFailure: value.rollbackOnFailure !== false,
    defaultRegistry: typeof value.defaultRegistry === 'string' && value.defaultRegistry.trim()
      ? value.defaultRegistry.trim()
      : DEFAULT_AUTONOMY.defaultRegistry,
  }
}

export function resolveMindPaths(env = process.env) {
  const home = env && typeof env.DSH_HOME === 'string' && env.DSH_HOME.trim()
    ? env.DSH_HOME.trim()
    : path.join(os.homedir(), '.dsh')
  const root = path.join(home, 'fish-learn')
  return {
    root,
    stateFile: path.join(root, 'mind.json'),
    journalDir: path.join(root, 'journal'),
    diagFile: path.join(root, 'mind-diag.log'),
  }
}

function blankState() {
  return {
    version: 1,
    mindSessionId: null,
    wakeTaskId: null,
    lastWakeAt: null,
    nextWakeAt: null,
    nextWakeReason: '',
    wakeCountDate: null,
    wakeCountToday: 0,
    tokenDate: null,
    tokenUsedToday: 0,
    focus: [],
    questions: [],
    wishes: [],
    lastReachOut: null,
    lastJournalSummary: '',
    lastWakeTokens: 0,
    lastWakeSteps: 0,
    lastWakeSoftStopped: false,
    sleepingForever: false,
    tokenBudgetOverrideUntil: null,
  }
}

function normalizeStringList(raw) {
  if (!Array.isArray(raw)) return []
  const result = []
  for (const item of raw) {
    const text = typeof item === 'string' ? item : item && typeof item.text === 'string' ? item.text : ''
    const clean = text.replace(/\s+/g, ' ').trim().slice(0, 400)
    if (clean && !result.includes(clean)) result.push(clean)
    if (result.length >= 30) break
  }
  return result
}

function normalizeState(raw) {
  const base = blankState()
  if (!raw || typeof raw !== 'object') return base
  return {
    ...base,
    version: 1,
    mindSessionId: typeof raw.mindSessionId === 'string' && raw.mindSessionId ? raw.mindSessionId : null,
    wakeTaskId: typeof raw.wakeTaskId === 'string' && raw.wakeTaskId ? raw.wakeTaskId : null,
    lastWakeAt: typeof raw.lastWakeAt === 'string' ? raw.lastWakeAt : null,
    nextWakeAt: typeof raw.nextWakeAt === 'string' ? raw.nextWakeAt : null,
    nextWakeReason: typeof raw.nextWakeReason === 'string' ? raw.nextWakeReason.slice(0, 500) : '',
    wakeCountDate: typeof raw.wakeCountDate === 'string' ? raw.wakeCountDate : null,
    wakeCountToday: clampInt(raw.wakeCountToday, 0, 1000000, 0),
    tokenDate: typeof raw.tokenDate === 'string' ? raw.tokenDate : null,
    tokenUsedToday: clampInt(raw.tokenUsedToday, 0, 1000000000, 0),
    focus: normalizeStringList(raw.focus),
    questions: normalizeStringList(raw.questions),
    wishes: normalizeStringList(raw.wishes),
    lastReachOut: raw.lastReachOut && typeof raw.lastReachOut === 'object' ? raw.lastReachOut : null,
    lastJournalSummary: typeof raw.lastJournalSummary === 'string' ? raw.lastJournalSummary.slice(0, 500) : '',
    lastWakeTokens: clampInt(raw.lastWakeTokens, 0, 1000000000, 0),
    lastWakeSteps: clampInt(raw.lastWakeSteps, 0, 10000, 0),
    lastWakeSoftStopped: raw.lastWakeSoftStopped === true,
    sleepingForever: raw.sleepingForever === true,
    tokenBudgetOverrideUntil: typeof raw.tokenBudgetOverrideUntil === 'string' ? raw.tokenBudgetOverrideUntil : null,
  }
}

export function localDayKey(ms, timeZone = 'Asia/Shanghai') {
  const date = new Date(ms)
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date)
  } catch {
    return date.toISOString().slice(0, 10)
  }
}

export function nextLocalDayStartMs(ms, timeZone = 'Asia/Shanghai') {
  if (timeZone === 'Asia/Shanghai') {
    const shifted = new Date(ms + 8 * 3600 * 1000)
    const nextLocal = Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate() + 1, 0, 0, 0)
    return nextLocal - 8 * 3600 * 1000
  }
  const shifted = new Date(ms)
  const nextLocal = Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate() + 1, 0, 0, 0)
  return nextLocal
}

export class MindStore {
  constructor({
    file = resolveMindPaths().stateFile,
    journalDir = resolveMindPaths().journalDir,
    diagFile = resolveMindPaths().diagFile,
    now = () => new Date(),
    timeZone = 'Asia/Shanghai',
  } = {}) {
    this.file = file
    this.backupFile = `${file}.bak`
    this.journalDir = journalDir
    this.diagFile = diagFile
    this.now = typeof now === 'function' ? now : () => new Date(now)
    this.timeZone = timeZone
    this.data = blankState()
    this.recovered = null
    this.load()
  }

  nowMs() {
    const value = this.now()
    return value instanceof Date ? value.getTime() : new Date(value).getTime()
  }

  nowIso() {
    return new Date(this.nowMs()).toISOString()
  }

  dayKey(ms = this.nowMs()) {
    return localDayKey(ms, this.timeZone)
  }

  readState(file) {
    try {
      const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
      const parsed = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
      return normalizeState(parsed)
    } catch {
      return null
    }
  }

  load() {
    this.recovered = null
    if (!fs.existsSync(this.file)) {
      this.data = blankState()
      return
    }
    const main = this.readState(this.file)
    if (main) {
      this.data = main
      return
    }
    const backup = fs.existsSync(this.backupFile) ? this.readState(this.backupFile) : null
    if (backup) {
      this.data = backup
      this.recovered = 'backup'
      try {
        fs.copyFileSync(this.file, `${this.file}.corrupt-${Date.now()}.json`)
        fs.copyFileSync(this.backupFile, this.file)
      } catch { /* best effort */ }
      return
    }
    this.recovered = 'reset'
    try {
      if (fs.existsSync(this.file)) fs.renameSync(this.file, `${this.file}.corrupt-${Date.now()}.json`)
    } catch { /* best effort */ }
    this.data = blankState()
  }

  persist() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 })
    const temp = `${this.file}.${process.pid}.${randomUUID()}.tmp`
    fs.writeFileSync(temp, `${JSON.stringify(this.data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    try {
      if (fs.existsSync(this.file)) fs.copyFileSync(this.file, this.backupFile)
    } catch { /* backup is best effort */ }
    fs.renameSync(temp, this.file)
  }

  diag(message) {
    try {
      fs.mkdirSync(path.dirname(this.diagFile), { recursive: true, mode: 0o700 })
      fs.appendFileSync(this.diagFile, `${new Date().toISOString()} ${String(message)}\n`, 'utf8')
    } catch { /* diagnostics never block */ }
  }

  refreshDay() {
    const today = this.dayKey()
    let changed = false
    if (this.data.wakeCountDate !== today) {
      this.data.wakeCountDate = today
      this.data.wakeCountToday = 0
      changed = true
    }
    if (this.data.tokenDate !== today) {
      this.data.tokenDate = today
      this.data.tokenUsedToday = 0
      changed = true
    }
    if (changed) this.persist()
  }

  setMindSessionId(sessionId) {
    if (!sessionId || this.data.mindSessionId === sessionId) return
    this.data.mindSessionId = sessionId
    this.persist()
  }

  setWakeTask(id, nextWakeAt, reason = '') {
    this.data.wakeTaskId = id || null
    this.data.nextWakeAt = nextWakeAt || null
    if (id) this.data.nextWakeReason = String(reason || '').slice(0, 500)
    else this.data.nextWakeReason = ''
    this.persist()
  }

  setSleepingForever(value) {
    this.data.sleepingForever = value === true
    this.persist()
  }

  setTokenBudgetOverrideUntil(value) {
    if (value === null || value === undefined || value === '') {
      this.data.tokenBudgetOverrideUntil = null
    } else {
      const ms = Date.parse(String(value))
      if (!Number.isFinite(ms)) throw new Error('token 预算放开时间格式不对')
      this.data.tokenBudgetOverrideUntil = new Date(ms).toISOString()
    }
    this.persist()
  }

  markWake() {
    this.refreshDay()
    this.data.lastWakeAt = this.nowIso()
    this.data.wakeCountToday += 1
    this.persist()
  }

  addTokens(count) {
    const amount = Number(count)
    if (!Number.isFinite(amount) || amount <= 0) return
    this.refreshDay()
    this.data.tokenUsedToday += Math.round(amount)
    this.persist()
  }

  recordWakeStats({ tokens = 0, steps = 0, softStopped = false } = {}) {
    this.data.lastWakeTokens = Math.max(0, Math.round(Number(tokens) || 0))
    this.data.lastWakeSteps = Math.max(0, Math.round(Number(steps) || 0))
    this.data.lastWakeSoftStopped = softStopped === true
    this.persist()
  }

  recordReachOut(sessionId, text) {
    this.data.lastReachOut = {
      sessionId,
      text: String(text || '').slice(0, 300),
      at: this.nowIso(),
    }
    this.persist()
  }

  reflect({ thought, focus, question, wish, nextIntention, dropFocus, dropQuestion, dropWish } = {}) {
    const cleanThought = String(thought || '').replace(/\s+/g, ' ').trim()
    if (!cleanThought) throw new Error('thought 不能为空')
    if (cleanThought.length > 2000) throw new Error('thought 不能超过 2000 字')
    const dropByKeywords = (list, keywords) => {
      const words = (Array.isArray(keywords) ? keywords : keywords ? [keywords] : [])
        .map((item) => String(item || '').trim())
        .filter(Boolean)
      if (!words.length) return list
      return list.filter((item) => !words.some((word) => item.includes(word)))
    }
    this.data.focus = dropByKeywords(this.data.focus, dropFocus)
    this.data.questions = dropByKeywords(this.data.questions, dropQuestion)
    this.data.wishes = dropByKeywords(this.data.wishes, dropWish)
    const updateList = (list, value) => {
      const clean = String(value || '').replace(/\s+/g, ' ').trim().slice(0, 400)
      if (!clean) return list
      const next = list.filter((item) => item !== clean)
      next.unshift(clean)
      return next.slice(0, 30)
    }
    if (focus) this.data.focus = updateList(this.data.focus, focus)
    if (question) this.data.questions = updateList(this.data.questions, question)
    if (wish) this.data.wishes = updateList(this.data.wishes, wish)
    const now = this.nowIso()
    const entry = {
      at: now,
      thought: cleanThought,
      focus: this.data.focus.slice(0, 5),
      questions: this.data.questions.slice(0, 5),
      wishes: this.data.wishes.slice(0, 5),
      ...(nextIntention ? { nextIntention: String(nextIntention).replace(/\s+/g, ' ').trim().slice(0, 300) } : {}),
    }
    fs.mkdirSync(this.journalDir, { recursive: true, mode: 0o700 })
    const journalFile = path.join(this.journalDir, `${this.dayKey()}.jsonl`)
    fs.appendFileSync(journalFile, `${JSON.stringify(entry)}\n`, 'utf8')
    this.data.lastJournalSummary = cleanThought.slice(0, 500)
    this.data.lastWakeAt = now
    this.persist()
    return entry
  }

  recentJournal(limit = 4) {
    const max = clampInt(limit, 1, 20, 4)
    let files = []
    try {
      files = fs.readdirSync(this.journalDir).filter((name) => name.endsWith('.jsonl')).sort().reverse()
    } catch {
      return []
    }
    const entries = []
    for (const name of files) {
      let lines = []
      try {
        lines = fs.readFileSync(path.join(this.journalDir, name), 'utf8').split(/\r?\n/).filter(Boolean)
      } catch {
        continue
      }
      for (let index = lines.length - 1; index >= 0 && entries.length < max; index -= 1) {
        try {
          const entry = JSON.parse(lines[index])
          if (entry && typeof entry === 'object') entries.push(entry)
        } catch { /* skip broken line */ }
      }
      if (entries.length >= max) break
    }
    return entries.reverse()
  }

  summary() {
    return {
      mindSessionId: this.data.mindSessionId,
      wakeTaskId: this.data.wakeTaskId,
      lastWakeAt: this.data.lastWakeAt,
      nextWakeAt: this.data.nextWakeAt,
      nextWakeReason: this.data.nextWakeReason,
      wakeCountToday: this.data.wakeCountToday,
      tokenUsedToday: this.data.tokenUsedToday,
      focus: this.data.focus.slice(0, 6),
      questions: this.data.questions.slice(0, 6),
      wishes: this.data.wishes.slice(0, 6),
      lastReachOut: this.data.lastReachOut,
      lastJournalSummary: this.data.lastJournalSummary,
      lastWakeTokens: this.data.lastWakeTokens,
      lastWakeSteps: this.data.lastWakeSteps,
      lastWakeSoftStopped: this.data.lastWakeSoftStopped,
      sleepingForever: this.data.sleepingForever,
      tokenBudgetOverrideUntil: this.data.tokenBudgetOverrideUntil,
      recentJournal: this.recentJournal(3),
    }
  }
}
