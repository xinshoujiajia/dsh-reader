import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import {
  createMarkdownBook,
  getChapterView,
  getPage,
  getPageView,
  resolveLocation,
  searchBook,
  summarizeBook,
} from '../../src/core/index.ts'
import { assertBookInvariants } from './helpers/invariants.ts'

const SENTENCES = [
  '阅读是一场漫长的练习，它要求我们在文字面前保持耐心，也要求我们对自己的无知保持诚实。',
  '当机器能够在几秒钟内读完一本书时，读者的价值就不再是记住多少结论，而是能否提出属于自己的问题。',
  '页边的批注不需要完整，也不需要体面，它只需要真实地记录下那一刻的迟疑、惊叹或者反对。',
  '我们常常以为快就是效率，却忘了有些理解只能在缓慢的停留中发生，就像种子只能在土壤里慢慢发芽。',
  '共读的边界不在于机器能做什么，而在于我们愿意把哪些事情留给自己：判断、感受，以及承担。',
]

/** Build a deterministic Markdown document of at least `minChars` characters in O(n) time. */
function buildLargeMarkdown(minChars: number): { markdown: string; expectedChars: number; chapters: number } {
  const parts: string[] = []
  let total = 0
  let chapter = 0
  while (total < minChars) {
    chapter++
    const heading = `## 第 ${chapter} 章 大规模文本性能测试`
    parts.push(heading)
    total += heading.length + 2
    for (let p = 0; p < 24; p++) {
      if (p === 7 || p === 16) {
        const sub = `### 第 ${chapter} 章的第 ${p} 小节`
        parts.push(sub)
        total += sub.length + 2
      }
      let paragraph = ''
      const count = 6 + (p % 5)
      for (let s = 0; s < count; s++) paragraph += SENTENCES[(s + p + chapter) % SENTENCES.length]
      parts.push(paragraph)
      total += paragraph.length + 2
      if (p === 11) {
        const list = `- 列表项甲：${SENTENCES[0]}\n- 列表项乙：${SENTENCES[1]}\n- 列表项丙：${SENTENCES[2]}`
        parts.push(list)
        total += list.length + 2
      }
      if (p === 19) {
        const lines = Array.from({ length: 8 }, (_, i) => `const note${i} = "页边笔记 ${chapter}-${i}"`)
        const code = '```text\n' + lines.join('\n') + '\n```'
        parts.push(code)
        total += code.length + 2
      }
    }
  }
  return { markdown: parts.join('\n\n'), expectedChars: total, chapters: chapter }
}

describe('performance on 1MB-class Markdown', () => {
  it('parses and paginates a ~500k-char book within a generous budget', () => {
    const { markdown, chapters } = buildLargeMarkdown(520_000)
    assert.ok(markdown.length >= 520_000)
    const started = performance.now()
    const book = createMarkdownBook({ id: 'perf-500k', sourceName: 'large.md', markdown, addedAt: 1 })
    const elapsed = performance.now() - started
    assert.ok(book.totalChars >= 500_000, `expected at least 500k chars, got ${book.totalChars}`)
    assert.equal(book.chapters.length, chapters)
    assert.ok(book.pages.length >= 450)
    assert.ok(elapsed < 8000, `parse+pagination of ~500k chars took ${elapsed.toFixed(1)} ms (budget 8000 ms)`)
    assertBookInvariants(book, { charsPerPage: 1100 })
    console.log(`[perf] ~500k chars: ${markdown.length} markdown chars -> ${book.totalChars} plain chars, ${book.chapters.length} chapters, ${book.pages.length} pages in ${elapsed.toFixed(1)} ms`)
  })

  it('parses and paginates a 1MB+ Markdown book in near-linear time', () => {
    const { markdown, chapters } = buildLargeMarkdown(1_050_000)
    assert.ok(markdown.length >= 1_000_000, `test input is at least 1MB of characters (${markdown.length})`)
    const started = performance.now()
    const book = createMarkdownBook({ id: 'perf-1m', sourceName: 'large.md', markdown, addedAt: 1 })
    const elapsed = performance.now() - started
    assert.ok(book.totalChars >= 1_000_000, `expected at least 1,000,000 plain chars, got ${book.totalChars}`)
    assert.equal(book.chapters.length, chapters)
    assert.ok(book.pages.length >= 900)
    assert.equal(book.toc.length, chapters + chapters * 2, 'every H2 and every H3 becomes a TOC entry')
    assert.ok(elapsed < 12000, `parse+pagination of 1MB+ markdown took ${elapsed.toFixed(1)} ms (budget 12000 ms)`)
    assertBookInvariants(book, { charsPerPage: 1100 })

    // Query paths stay fast as well.
    const queryStarted = performance.now()
    const hits = searchBook(book, '属于自己的问题', { limit: 30 })
    assert.equal(hits.length, 30)
    for (const hit of hits) {
      assert.equal(book.chapters[hit.chapterIndex].text.slice(hit.start, hit.end), '属于自己的问题')
      assert.equal(book.pages[hit.pageIndex].chapterIndex, hit.chapterIndex)
    }
    const summary = summarizeBook(book)
    assert.equal(summary.totalChars, book.totalChars)
    assert.equal(summary.pageCount, book.pages.length)
    const lastPage = book.pages.length - 1
    const view = getPageView(book, lastPage)
    assert.equal(view.progress, 1)
    assert.equal(view.chapterLastPage, lastPage)
    const first = getPage(book, 0)
    const loc = resolveLocation(book, { pageIndex: 0 })
    assert.equal(loc.offset, first.startOffset)
    const midChapter = Math.floor(book.chapters.length / 2)
    const mid = book.chapters[midChapter]
    const middle = getChapterView(book, midChapter, { offset: Math.floor(mid.text.length / 2), limit: 6000 })
    assert.ok(middle.text.length > 0 && middle.end <= mid.text.length)
    const queryElapsed = performance.now() - queryStarted
    assert.ok(queryElapsed < 3000, `search + queries took ${queryElapsed.toFixed(1)} ms (budget 3000 ms)`)
    console.log(`[perf] 1MB+ markdown: ${markdown.length} markdown chars -> ${book.totalChars} plain chars, ${book.chapters.length} chapters, ${book.toc.length} TOC entries, ${book.pages.length} pages in ${elapsed.toFixed(1)} ms; search+queries ${queryElapsed.toFixed(1)} ms`)
  })

  it('scales roughly linearly when the input doubles (no quadratic string building)', () => {
    const inputA = buildLargeMarkdown(260_000)
    const inputB = buildLargeMarkdown(520_000)
    // Warm up once so JIT compilation does not skew the small run.
    createMarkdownBook({ id: 'warm', sourceName: 'warm.md', markdown: '## 预热\n\n这是一段用于预热的文字。'.repeat(200), addedAt: 1 })
    const t0 = performance.now()
    const small = createMarkdownBook({ id: 'a', sourceName: 'a.md', markdown: inputA.markdown, addedAt: 1 })
    const elapsedA = performance.now() - t0
    const t1 = performance.now()
    const large = createMarkdownBook({ id: 'b', sourceName: 'b.md', markdown: inputB.markdown, addedAt: 1 })
    const elapsedB = performance.now() - t1
    assert.ok(small.totalChars > 250_000 && large.totalChars > 500_000)
    // Allow for scheduling noise: doubling must not blow up by more than 4x.
    const slack = 40
    assert.ok((elapsedB + slack) / (elapsedA + slack) < 4, `doubling input took ${elapsedA.toFixed(1)} ms -> ${elapsedB.toFixed(1)} ms`)
    console.log(`[perf] scaling: ~${small.totalChars} chars ${elapsedA.toFixed(1)} ms, ~${large.totalChars} chars ${elapsedB.toFixed(1)} ms`)
  })
})
