import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

export const KINDS = ['fact', 'preference', 'skill', 'mistake', 'principle']
export const STATUSES = ['active', 'superseded', 'archived']
export const OUTCOMES = ['useful', 'wrong', 'outdated']

export const DEFAULTS = {
  enabled: true,
  maxInjected: 4,
  maxChars: 300,
  minConfidence: 0.4,
  maxLessons: 200,
}

const MAX_TEXT = 400
const MAX_TAGS = 6
const MAX_TAG_CHARS = 24
const MAX_FACT_KEY = 80
const MAX_EVIDENCE = 240
const MAX_NOTE = 200
const SIMILARITY_MERGE = 0.85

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

export function normalizeConfig(raw = {}) {
  const value = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  return {
    enabled: value.enabled !== false,
    maxInjected: clampInt(value.maxInjected, 1, 10, DEFAULTS.maxInjected),
    maxChars: clampInt(value.maxChars, 80, 4000, DEFAULTS.maxChars),
    minConfidence: clampNumber(value.minConfidence, 0, 1, DEFAULTS.minConfidence),
    maxLessons: clampInt(value.maxLessons, 1, 2000, DEFAULTS.maxLessons),
  }
}

export function resolveDataFile(env = process.env) {
  const home = env && typeof env.DSH_HOME === 'string' && env.DSH_HOME.trim()
    ? env.DSH_HOME.trim()
    : path.join(os.homedir(), '.dsh')
  return path.join(home, 'fish-learn', 'lessons.json')
}

function isoNow() {
  return new Date().toISOString()
}

function normalizedText(value) {
  return String(value || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
}

function bigrams(text) {
  if (text.length < 2) return text ? [text] : []
  const result = []
  for (let index = 0; index < text.length - 1; index += 1) result.push(text.slice(index, index + 2))
  return result
}

export function similarity(left, right) {
  const a = normalizedText(left)
  const b = normalizedText(right)
  if (a === b) return a ? 1 : 0
  if (!a || !b) return 0
  const setA = new Set(bigrams(a))
  const setB = new Set(bigrams(b))
  let intersection = 0
  for (const item of setA) if (setB.has(item)) intersection += 1
  const union = setA.size + setB.size - intersection
  return union === 0 ? 0 : intersection / union
}

function normalizeTags(raw) {
  let list
  if (Array.isArray(raw)) list = raw
  else if (typeof raw === 'string') list = raw.split(',')
  else list = []
  const result = []
  for (const item of list) {
    const tag = String(item || '').trim().replace(/^#+/, '').slice(0, MAX_TAG_CHARS)
    if (tag && !result.includes(tag)) result.push(tag)
    if (result.length >= MAX_TAGS) break
  }
  return result
}

function normalizeEvidence(raw, fallbackAt) {
  if (!raw) return null
  const quote = typeof raw === 'string'
    ? raw
    : raw && typeof raw === 'object'
      ? raw.quote
      : ''
  const text = String(quote || '').replace(/\s+/g, ' ').trim().slice(0, MAX_EVIDENCE)
  if (!text) return null
  const at = raw && typeof raw === 'object' && typeof raw.at === 'string' ? raw.at : fallbackAt
  return { quote: text, at }
}

function normalizeLesson(raw, now) {
  if (!raw || typeof raw !== 'object' || typeof raw.text !== 'string' || !raw.text.trim()) return null
  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id : `lsn_${randomUUID().slice(0, 12)}`,
    kind: KINDS.includes(raw.kind) ? raw.kind : 'principle',
    text: raw.text.trim().slice(0, MAX_TEXT),
    tags: normalizeTags(raw.tags),
    fact_key: raw.fact_key ? String(raw.fact_key).trim().slice(0, MAX_FACT_KEY) : null,
    scope: 'global',
    confidence: clampNumber(raw.confidence, 0, 1, 0.65),
    status: STATUSES.includes(raw.status) ? raw.status : 'active',
    supersedes: typeof raw.supersedes === 'string' && raw.supersedes ? raw.supersedes : null,
    hits: Number.isFinite(Number(raw.hits)) ? Math.max(0, Math.floor(Number(raw.hits))) : 0,
    evidence: normalizeEvidence(raw.evidence, raw.createdAt || now),
    lastFeedback: raw.lastFeedback && typeof raw.lastFeedback === 'object' ? raw.lastFeedback : null,
    createdAt: typeof raw.createdAt === 'string' && raw.createdAt ? raw.createdAt : now,
    updatedAt: typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : now,
    lastUsedAt: typeof raw.lastUsedAt === 'string' ? raw.lastUsedAt : null,
  }
}

function rankLessons(lessons) {
  return [...lessons].sort((a, b) =>
    (b.confidence - a.confidence) ||
    (b.hits - a.hits) ||
    String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
}

function queryScore(lesson, query) {
  const q = normalizedText(query)
  if (!q) return 1
  const haystack = normalizedText(`${lesson.text} ${(lesson.tags || []).join(' ')} ${lesson.fact_key || ''}`)
  if (haystack.includes(q)) return 1
  const tokens = String(query).split(/\s+/).map(normalizedText).filter(Boolean)
  if (tokens.length > 1) {
    const matched = tokens.filter((token) => haystack.includes(token)).length
    if (matched > 0) return 0.6 * (matched / tokens.length)
  }
  return similarity(query, `${lesson.text} ${(lesson.tags || []).join(' ')}`)
}

export function buildInjection(lessons = [], options = {}) {
  const settings = normalizeConfig(options)
  const budget = settings.maxChars
  const header = '【我学到的教训（可能不完全适用于眼前，自己判断）】'
  const footer = '（被纠正、学会新做法、或主人说“记住”时用 learn_save 记下；别记流水账。）'
  if (budget <= header.length) return header.slice(0, budget)

  const chosen = rankLessons((Array.isArray(lessons) ? lessons : [])
    .filter((lesson) => lesson && lesson.status === 'active' && lesson.confidence >= settings.minConfidence)
    .filter((lesson) => typeof lesson.text === 'string' && lesson.text.trim()))
    .slice(0, settings.maxInjected)
  if (!chosen.length) return ''

  const footerBlock = `\n${footer}`
  const meta = header.length + 1 + footerBlock.length <= budget ? footerBlock : ''
  const contentBudget = budget - header.length - meta.length
  let body = ''
  for (const lesson of chosen) {
    const rawLine = `- [${lesson.kind}] ${String(lesson.text).replace(/\s+/g, ' ').trim()}`
    const remaining = contentBudget - body.length - 1
    if (remaining < 8) break
    let line = rawLine
    if (line.length > remaining) line = `${line.slice(0, Math.max(1, remaining - 1))}…`
    if (line.length > remaining) line = line.slice(0, remaining)
    body += `\n${line}`
    if (line.length < rawLine.length) break
  }
  if (!body) return ''
  const result = header + body + meta
  return result.length <= budget ? result : result.slice(0, budget)
}

export class LessonStore {
  constructor({ file = resolveDataFile(), settings = DEFAULTS, now = isoNow } = {}) {
    this.file = file
    this.backupFile = `${file}.bak`
    this.settings = normalizeConfig(settings)
    this.now = typeof now === 'function' ? now : isoNow
    this.data = { version: 1, lessons: [] }
    this.recovered = null
    this.load()
  }

  readData(file) {
    try {
      const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
      const parsed = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.lessons)) return null
      const now = this.now()
      return {
        version: 1,
        lessons: parsed.lessons.map((item) => normalizeLesson(item, now)).filter(Boolean),
      }
    } catch {
      return null
    }
  }

  load() {
    this.recovered = null
    if (!fs.existsSync(this.file)) {
      this.data = { version: 1, lessons: [] }
      return
    }
    const main = this.readData(this.file)
    if (main) {
      this.data = main
      return
    }
    const backup = fs.existsSync(this.backupFile) ? this.readData(this.backupFile) : null
    if (backup) {
      this.data = backup
      this.recovered = 'backup'
      try {
        fs.copyFileSync(this.file, `${this.file}.corrupt-${Date.now()}.json`)
        fs.copyFileSync(this.backupFile, this.file)
      } catch { /* best effort: the in-memory backup is still usable */ }
      return
    }
    this.recovered = 'reset'
    try {
      if (fs.existsSync(this.file)) fs.renameSync(this.file, `${this.file}.corrupt-${Date.now()}.json`)
    } catch { /* best effort */ }
    this.data = { version: 1, lessons: [] }
  }

  persist() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 })
    const temp = `${this.file}.${process.pid}.${randomUUID()}.tmp`
    fs.writeFileSync(temp, `${JSON.stringify(this.data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    try {
      if (fs.existsSync(this.file)) fs.copyFileSync(this.file, this.backupFile)
    } catch { /* a missing backup must not block a new lesson */ }
    fs.renameSync(temp, this.file)
  }

  newId() {
    const ids = new Set(this.data.lessons.map((lesson) => lesson.id))
    let id
    do id = `lsn_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    while (ids.has(id))
    return id
  }

  enforceActiveLimit() {
    const active = this.data.lessons.filter((lesson) => lesson.status === 'active')
    if (active.length <= this.settings.maxLessons) return
    const oldestFirst = [...active].sort((a, b) =>
      (a.confidence - b.confidence) ||
      (a.hits - b.hits) ||
      String(a.updatedAt || '').localeCompare(String(b.updatedAt || '')))
    const overflow = active.length - this.settings.maxLessons
    for (let index = 0; index < overflow; index += 1) {
      oldestFirst[index].status = 'archived'
      oldestFirst[index].updatedAt = this.now()
    }
  }

  saveLesson(input = {}) {
    const text = String(input.text || '').trim()
    if (!text) throw new Error('教训内容不能为空')
    if (text.length > MAX_TEXT) throw new Error(`教训内容不能超过 ${MAX_TEXT} 字`)
    const kind = input.kind === undefined ? 'principle' : String(input.kind)
    if (!KINDS.includes(kind)) throw new Error(`kind 只能是 ${KINDS.join(' / ')}`)
    const tags = normalizeTags(input.tags)
    const confidence = input.confidence === undefined ? 0.65 : Number(input.confidence)
    if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) throw new Error('confidence 必须在 0 到 1 之间')
    const factKey = input.fact_key ? String(input.fact_key).trim().slice(0, MAX_FACT_KEY) : null
    const now = this.now()
    const evidence = normalizeEvidence(input.evidence, now)
    let superseded = null

    if (input.supersedes) {
      const old = this.data.lessons.find((lesson) => lesson.id === String(input.supersedes))
      if (!old) throw new Error('找不到要取代的教训')
      old.status = 'superseded'
      old.updatedAt = now
      superseded = old.id
    }

    if (!superseded && factKey) {
      const same = this.data.lessons.find((lesson) => lesson.status === 'active' && lesson.fact_key === factKey)
      if (same) {
        if (normalizedText(same.text) === normalizedText(text)) {
          same.confidence = Math.min(1, Math.round((Math.max(same.confidence, confidence) + 0.05) * 100) / 100)
          same.updatedAt = now
          if (!same.evidence && evidence) same.evidence = evidence
          this.persist()
          return { ok: true, status: 'duplicate', id: same.id, lesson: same, superseded: null }
        }
        same.status = 'superseded'
        same.updatedAt = now
        superseded = same.id
      }
    }

    if (!superseded && !factKey) {
      let best = null
      let bestScore = 0
      for (const lesson of this.data.lessons) {
        if (lesson.status !== 'active') continue
        const score = similarity(text, lesson.text)
        if (score > bestScore) {
          best = lesson
          bestScore = score
        }
      }
      if (best && bestScore >= SIMILARITY_MERGE) {
        best.confidence = Math.min(1, Math.round((Math.max(best.confidence, confidence) + 0.05) * 100) / 100)
        best.updatedAt = now
        if (!best.evidence && evidence) best.evidence = evidence
        this.persist()
        return { ok: true, status: 'merged', id: best.id, lesson: best, superseded: null }
      }
    }

    const lesson = {
      id: this.newId(),
      kind,
      text,
      tags,
      fact_key: factKey,
      scope: 'global',
      confidence,
      status: 'active',
      supersedes: superseded,
      hits: 0,
      evidence,
      lastFeedback: null,
      createdAt: now,
      updatedAt: now,
      lastUsedAt: null,
    }
    this.data.lessons.push(lesson)
    this.enforceActiveLimit()
    this.persist()
    return { ok: true, status: superseded ? 'superseded-old' : 'created', id: lesson.id, lesson, superseded }
  }

  recall(input = {}) {
    const query = typeof input.query === 'string' ? input.query.trim() : ''
    const kind = input.kind ? String(input.kind) : null
    if (kind && !KINDS.includes(kind)) throw new Error(`kind 只能是 ${KINDS.join(' / ')}`)
    const tags = normalizeTags(input.tags)
    const limit = clampInt(input.limit, 1, 10, 5)
    const includeSuperseded = input.include_superseded === true
    const allowedStatus = includeSuperseded ? new Set(['active', 'superseded']) : new Set(['active'])
    const now = this.now()

    const scored = []
    for (const lesson of this.data.lessons) {
      if (!allowedStatus.has(lesson.status)) continue
      if (kind && lesson.kind !== kind) continue
      if (tags.length && !tags.some((tag) => lesson.tags.includes(tag))) continue
      const matched = queryScore(lesson, query)
      if (query && matched <= 0.01) continue
      const score = matched * 0.6 + lesson.confidence * 0.3 + Math.min(1, lesson.hits / 10) * 0.1
      scored.push({ lesson, score })
    }
    scored.sort((a, b) => (b.score - a.score) ||
      (b.lesson.confidence - a.lesson.confidence) ||
      String(b.lesson.updatedAt || '').localeCompare(String(a.lesson.updatedAt || '')))
    const selected = scored.slice(0, limit).map((item) => item.lesson)
    if (selected.length) {
      for (const lesson of selected) {
        lesson.hits += 1
        lesson.lastUsedAt = now
      }
      this.persist()
    }
    return selected
  }

  feedback(input = {}) {
    const id = String(input.id || '').trim()
    const outcome = String(input.outcome || '')
    if (!id) throw new Error('id 不能为空')
    if (!OUTCOMES.includes(outcome)) throw new Error(`outcome 只能是 ${OUTCOMES.join(' / ')}`)
    const lesson = this.data.lessons.find((item) => item.id === id)
    if (!lesson) throw new Error('找不到这条教训')
    if (lesson.status !== 'active') throw new Error('这条教训已经不在使用中')
    const now = this.now()
    if (outcome === 'useful') {
      lesson.hits += 1
      lesson.confidence = Math.min(1, Math.round((lesson.confidence + 0.1) * 100) / 100)
    } else if (outcome === 'wrong') {
      lesson.confidence = Math.max(0, Math.round((lesson.confidence - 0.25) * 100) / 100)
      if (lesson.confidence < 0.3) lesson.status = 'archived'
    } else {
      lesson.status = 'archived'
    }
    lesson.lastFeedback = {
      outcome,
      note: String(input.note || '').replace(/\s+/g, ' ').trim().slice(0, MAX_NOTE),
      at: now,
    }
    lesson.updatedAt = now
    this.persist()
    return { ok: true, id: lesson.id, status: lesson.status, confidence: lesson.confidence, lesson }
  }

  injection() {
    return buildInjection(this.data.lessons, this.settings)
  }

  stats() {
    return {
      file: this.file,
      total: this.data.lessons.length,
      active: this.data.lessons.filter((lesson) => lesson.status === 'active').length,
      superseded: this.data.lessons.filter((lesson) => lesson.status === 'superseded').length,
      archived: this.data.lessons.filter((lesson) => lesson.status === 'archived').length,
      recovered: this.recovered,
    }
  }
}
