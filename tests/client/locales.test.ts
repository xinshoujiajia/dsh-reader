import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { dictionaries, en, zh } from '../../src/client/locales'
import { importRejectKey } from '../../src/client/importing'
import { modeCopyKeys, syncStatusCopy } from '../../src/client/messages'

const clientDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/client')

function placeholders(template: string): string[] {
  return [...template.matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort()
}

test('zh and en dictionaries carry exactly the same keys, all non-empty', () => {
  const zhKeys = Object.keys(zh).sort()
  const enKeys = Object.keys(en).sort()
  assert.deepEqual(enKeys, zhKeys)
  assert.ok(zhKeys.length > 100, `expected a complete dictionary, got ${zhKeys.length} keys`)
  for (const key of zhKeys) {
    assert.equal(typeof zh[key as keyof typeof zh], 'string', `zh.${key}`)
    assert.ok(zh[key as keyof typeof zh].trim().length > 0, `zh.${key} is empty`)
    assert.ok(en[key as keyof typeof en].trim().length > 0, `en.${key} is empty`)
  }
  assert.deepEqual(dictionaries, { zh, en })
})

test('every placeholder in zh exists in en and vice versa', () => {
  for (const key of Object.keys(zh) as Array<keyof typeof zh>) {
    assert.deepEqual(placeholders(en[key]), placeholders(zh[key]), `placeholder mismatch for ${key}`)
  }
})

test('dictionary values are single-block strings (no stray newlines or control characters)', () => {
  for (const key of Object.keys(zh) as Array<keyof typeof zh>) {
    assert.equal(/[\r\n\t]/.test(zh[key]), false, `zh.${key} contains a line break or tab`)
    assert.equal(/[\r\n\t]/.test(en[key]), false, `en.${key} contains a line break or tab`)
  }
})

test('panel entry and core UI copy match the agreed Chinese-first wording', () => {
  assert.equal(zh.panel, '阅读')
  assert.equal(en.panel, 'Reader')
  assert.equal(zh['welcome.title'], '页间 · 与 AI 共读')
  assert.equal(zh['welcome.import'], '导入 EPUB / Markdown / PDF')
  assert.equal(zh['composer.placeholder'], '就这一页，问点什么…')
  assert.equal(zh['chat.emptyTitle'], '和这本书一起思考')
  assert.equal(zh['toc.title'], '目录')
  assert.equal(zh['chat.title'], 'AI 共读')
  assert.equal(zh['chat.modeSilent'], '静默')
  assert.equal(zh['chat.modeSync'], '同步')
  assert.equal(zh['sel.copy'], '复制')
  assert.equal(zh['sel.mark'], '标记')
  assert.equal(zh['sel.quote'], '引用')
  assert.equal(zh['library.deleteConfirm'], '删除这本书？')
  assert.equal(en['chat.modeSilent'], 'Quiet')
  assert.equal(en['chat.modeSync'], 'Sync')
  assert.equal(en['sel.copy'], 'Copy')
  assert.equal(en['sel.mark'], 'Highlight')
  assert.equal(en['sel.quote'], 'Quote')
})

test('every literal translation key used in client components exists in the dictionary', () => {
  const files = readdirSync(clientDir).filter(name => /\.(tsx?|ts)$/.test(name) && !name.endsWith('.d.ts') && name !== 'locales.ts')
  assert.ok(files.length >= 12, `expected client modules, found ${files.length}`)
  const used = new Set<string>()
  for (const file of files) {
    const source = readFileSync(path.join(clientDir, file), 'utf8')
    for (const match of source.matchAll(/\bt\(\s*'([^']+)'/g)) used.add(match[1])
  }
  assert.ok(used.size > 80, `expected many referenced keys, found ${used.size}`)
  const missing = [...used].filter(key => !(key in zh))
  assert.deepEqual(missing, [], `translation keys missing from locales.ts: ${missing.join(', ')}`)
})

test('dynamically selected keys (modes, sync status, import rejection) exist in both locales', () => {
  const dynamicKeys = new Set<string>()
  for (const mode of ['silent', 'sync'] as const) {
    const copy = modeCopyKeys(mode)
    dynamicKeys.add(copy.labelKey)
    dynamicKeys.add(copy.descriptionKey)
  }
  for (const record of [
    { pageIndex: 0, at: 1, status: 'sent' as const },
    { pageIndex: 0, at: 1, status: 'failed' as const },
    { pageIndex: 0, at: 1, status: 'failed' as const, message: 'x' },
  ]) {
    const copy = syncStatusCopy(record)
    if (copy) dynamicKeys.add(copy.key)
  }
  for (const [name, size] of [['a.txt', 1], ['a.epub', 1], ['a.md', 1]] as const) {
    const key = importRejectKey(name, size)
    if (key) dynamicKeys.add(key)
  }
  dynamicKeys.add('error.importTooLarge')
  for (const key of dynamicKeys) {
    assert.ok(key in zh, `missing zh key ${key}`)
    assert.ok(key in en, `missing en key ${key}`)
  }
})

test('translation templates interpolate the same way the DSH locale runtime does', () => {
  const translate = (template: string, params: Record<string, unknown>): string => template.replace(/\{(\w+)\}/g, (match, name: string) => (name in params ? String(params[name]) : match))
  assert.equal(translate(zh['reader.pageIndicator'], { current: 12, total: 340 }), '第 12 / 340 页')
  assert.equal(translate(en['reader.pageIndicator'], { current: 12, total: 340 }), 'Page 12 of 340')
  assert.equal(translate(zh['refs.meta'], { page: 3, chapter: '前言', start: 0, end: 1080 }), '第 3 页 · 前言 · 字符 0–1080')
  assert.equal(translate(zh['chat.thinking'], {}), 'AI 正在阅读与思考')
  assert.equal(translate(zh['library.meta'], { chapters: 4, pages: 40 }), '4 章 · 40 页')
  assert.equal(translate(zh['library.metaPdf'], { pages: 40 }), '40 页')
  assert.equal(translate(zh['toc.pdfCount'], { n: 12 }), '12 个目录项')
})
