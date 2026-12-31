import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  LessonStore,
  KINDS,
  buildInjection,
  normalizeConfig,
  resolveDataFile,
  similarity,
} from '../src/store.js'
import { apply, name, SECTION_NAME, SECTION_ORDER } from '../index.js'

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fish-learn-test-'))
}

function makeStore(settings = {}, options = {}) {
  const dir = tempDir()
  const file = path.join(dir, 'lessons.json')
  const store = new LessonStore({ file, settings: normalizeConfig(settings), ...options })
  return { dir, file, store }
}

test('resolveDataFile uses DSH_HOME and falls back to home', () => {
  assert.equal(resolveDataFile({ DSH_HOME: 'C:\\tmp\\dsh' }), path.join('C:\\tmp\\dsh', 'fish-learn', 'lessons.json'))
  assert.match(resolveDataFile({}), /fish-learn[\\/]lessons\.json$/)
})

test('save, persist, reload and recall by keyword', () => {
  const { file, store } = makeStore()
  const a = store.saveLesson({ text: '下载前先查国内镜像源', kind: 'skill', tags: ['镜像', '网络'] })
  const b = store.saveLesson({ text: '每次回复都要称呼主人', kind: 'preference', tags: ['称呼'] })
  assert.equal(a.status, 'created')
  assert.equal(b.status, 'created')
  assert.ok(fs.existsSync(file))
  const reloaded = new LessonStore({ file })
  const found = reloaded.recall({ query: '镜像', limit: 5 })
  assert.equal(found.length, 1)
  assert.equal(found[0].id, a.id)
  assert.equal(found[0].hits, 1)
  const byTag = reloaded.recall({ tags: ['称呼'] })
  assert.equal(byTag[0].id, b.id)
})

test('fact_key supersedes the old lesson and old one is not injected', () => {
  const { store } = makeStore()
  const old = store.saveLesson({ text: '回复称呼用主人爹', kind: 'preference', fact_key: '约定.称呼' })
  const next = store.saveLesson({ text: '每次回复都要称呼主人', kind: 'preference', fact_key: '约定.称呼' })
  assert.equal(next.status, 'superseded-old')
  assert.equal(next.superseded, old.id)
  const all = store.recall({ include_superseded: true })
  assert.equal(all.length, 2)
  assert.equal(all.find((lesson) => lesson.id === old.id).status, 'superseded')
  const active = store.recall({ query: '称呼' })
  assert.equal(active.length, 1)
  assert.equal(active[0].id, next.id)
  assert.equal(store.stats().superseded, 1)
  assert.ok(!store.injection().includes('回复称呼用主人爹'))
})

test('similar text merges instead of duplicating', () => {
  const { store } = makeStore()
  const first = store.saveLesson({ text: '下载依赖前先查镜像源', evidence: '第一次原话' })
  const second = store.saveLesson({ text: '下载依赖前，先查镜像源！', evidence: '第二次原话' })
  assert.equal(second.status, 'merged')
  assert.equal(second.id, first.id)
  assert.equal(store.stats().total, 1)
})

test('feedback adjusts confidence and archives when needed', () => {
  const { store } = makeStore()
  const lesson = store.saveLesson({ text: '测试一条教训', confidence: 0.5 })
  store.feedback({ id: lesson.id, outcome: 'useful' })
  assert.equal(store.recall({ include_superseded: true })[0].confidence, 0.6)
  store.feedback({ id: lesson.id, outcome: 'wrong', note: '记错了' })
  assert.equal(store.stats().active, 1)
  store.feedback({ id: lesson.id, outcome: 'outdated', note: '已经有新做法' })
  assert.equal(store.stats().archived, 1)
  assert.throws(() => store.feedback({ id: lesson.id, outcome: 'useful' }), /不在使用中/)
})

test('active limit archives lowest value lesson, never deletes', () => {
  const { store } = makeStore({ maxLessons: 2 })
  const high = store.saveLesson({ text: '高价值教训', confidence: 0.95 })
  const mid = store.saveLesson({ text: '中等价值教训', confidence: 0.7 })
  const low = store.saveLesson({ text: '低价值教训', confidence: 0.5 })
  assert.equal(store.stats().active, 2)
  assert.equal(store.stats().archived, 1)
  const archived = store.recall({ include_superseded: true })
  assert.ok(!archived.some((lesson) => lesson.id === low.id))
  assert.ok(archiveExists(store, low.id))
  assert.ok(high.id && mid.id)
})

function archiveExists(store, id) {
  const data = JSON.parse(fs.readFileSync(store.file, 'utf8'))
  return data.lessons.find((lesson) => lesson.id === id && lesson.status === 'archived')
}

test('corrupt main file recovers from backup', () => {
  const { file, store } = makeStore()
  const first = store.saveLesson({ text: '第一条教训' })
  store.saveLesson({ text: '第二条教训' })
  fs.writeFileSync(file, '{broken', 'utf8')
  const recovered = new LessonStore({ file })
  assert.equal(recovered.recovered, 'backup')
  assert.ok(recovered.recall().length >= 1)
  assert.ok(fs.readdirSync(path.dirname(file)).some((entry) => entry.includes('.corrupt-')))
  assert.ok(first.id)
})

test('corrupt main and backup reset to empty and keep corrupt copy', () => {
  const { dir, file, store } = makeStore()
  store.saveLesson({ text: '会被弄坏的教训' })
  fs.writeFileSync(file, 'bad', 'utf8')
  fs.writeFileSync(`${file}.bak`, 'also bad', 'utf8')
  const reset = new LessonStore({ file })
  assert.equal(reset.recovered, 'reset')
  assert.equal(reset.stats().total, 0)
  assert.ok(fs.readdirSync(dir).some((entry) => entry.includes('.corrupt-')))
})

test('injection respects count, character budget, confidence and status', () => {
  const { store } = makeStore({ maxInjected: 2, maxChars: 140, minConfidence: 0.5 })
  store.saveLesson({ text: '第一条很重要的教训，内容要长一点点才能测试裁剪效果', confidence: 0.95 })
  store.saveLesson({ text: '第二条很重要的教训，也要能塞进去看看', confidence: 0.9 })
  store.saveLesson({ text: '第三条置信度低，不该出现', confidence: 0.4 })
  const injected = store.injection()
  assert.ok(injected.length <= 140)
  assert.ok(injected.includes('【我学到的教训'))
  assert.ok(!injected.includes('第三条'))
  assert.ok(injected.split('\n').filter((line) => line.startsWith('- [')).length <= 2)
})

test('buildInjection returns nothing when no active lessons pass threshold', () => {
  assert.equal(buildInjection([], {}), '')
  assert.equal(buildInjection([{ status: 'archived', confidence: 1, text: 'x', kind: 'fact' }]), '')
})

test('normalizeConfig clamps bad values', () => {
  const config = normalizeConfig({ maxInjected: 999, maxChars: 5, minConfidence: 7, maxLessons: -3 })
  assert.equal(config.maxInjected, 10)
  assert.equal(config.maxChars, 80)
  assert.equal(config.minConfidence, 1)
  assert.equal(config.maxLessons, 1)
})

test('similarity is stable for Chinese text', () => {
  assert.equal(similarity('下载前先查镜像源', '下载前先查镜像源'), 1)
  assert.ok(similarity('下载前先查镜像源', '下载依赖前先查镜像源') > 0.5)
  assert.ok(similarity('镜像源', '称呼主人') < 0.2)
})

test('plugin apply registers three tools and dynamic prompt section', async () => {
  const dir = tempDir()
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  try {
    const tools = new Map()
    const sections = []
    const effects = []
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
        effects.push(factory())
      },
    }
    apply(ctx, { autonomy: { enabled: false }, context: { enabled: false } })
    assert.equal(name, 'dsh-fish-learn')
    assert.deepEqual([...tools.keys()].sort(), ['learn_feedback', 'learn_recall', 'learn_save'])
    assert.equal(sections.length, 1)
    assert.equal(sections[0].name, SECTION_NAME)
    assert.equal(sections[0].order, SECTION_ORDER)
    assert.equal(sections[0].interpolate, false)
    assert.equal(sections[0].text(), '')
    const saved = await tools.get('learn_save').execute({ text: '测试插件保存教训', kind: 'skill' })
    assert.equal(saved.ok, true)
    assert.ok(sections[0].text().includes('测试插件保存教训'))
    const recalled = await tools.get('learn_recall').execute({ query: '测试插件' })
    assert.equal(recalled.lessons.length, 1)
    assert.equal(
      tools.get('learn_save').output.render({}, { ok: false, error: 'x' })[0].type,
      'text',
    )
    assert.equal(effects.length, 1)
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
  }
})

test('disabled plugin registers nothing', () => {
  const tools = []
  const sections = []
  const ctx = {
    tools: { register(definition) { tools.push(definition) } },
    systemPrompt: { section(definition) { sections.push(definition) } },
    effect() {},
  }
  apply(ctx, { enabled: false })
  assert.equal(tools.length, 0)
  assert.equal(sections.length, 0)
})

test('tool schema kind enums cover the store kinds and outcomes', () => {
  const dir = tempDir()
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  try {
    const tools = new Map()
    const ctx = {
      tools: { register(definition) { tools.set(definition.name, definition); return () => {} } },
      systemPrompt: { section() { return () => {} } },
      effect(factory) { factory() },
    }
    apply(ctx, { autonomy: { enabled: false }, context: { enabled: false } })
    assert.deepEqual(tools.get('learn_save').parameters.properties.kind.enum, KINDS)
    assert.deepEqual(tools.get('learn_feedback').parameters.properties.outcome.enum, ['useful', 'wrong', 'outdated'])
    assert.doesNotThrow(() => JSON.stringify([...tools.values()].map((tool) => tool.parameters)))
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
  }
})
