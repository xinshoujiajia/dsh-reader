import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createMarkdownBook, paginateChapters } from '../../src/core/index.ts'
import { assertBookInvariants } from './helpers/invariants.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const sampleMarkdown = fs.readFileSync(path.resolve(here, '../../fixtures/sample.md'), 'utf8')

function make(markdown: string, charsPerPage?: number) {
  return createMarkdownBook({ id: `page-${String(charsPerPage)}`, sourceName: 'page.md', markdown, addedAt: 1 }, { charsPerPage })
}

describe('pagination quality', () => {
  it('splits long Chinese paragraphs at sentence punctuation near the budget', () => {
    // Every sentence is 20 chars long (19 chars + "。"), so boundaries exist at 100 and 120 for a 120 budget.
    const sentence = '这是一句用来测试分页的中文句子并且它足够长。'
    assert.equal(sentence.length, 22)
    const paragraph = sentence.repeat(30) // 660 chars
    const book = make(`## 长段落\n\n${paragraph}\n`, 120)
    const chapter = book.chapters[0]
    assert.equal(chapter.blocks.length, 2)
    const paragraphPages = book.pages.filter((page) => page.chapterIndex === 0)
    assert.ok(paragraphPages.length >= 5)
    assertBookInvariants(book, { charsPerPage: 120 })
    let paragraphChars = 0
    for (const page of paragraphPages) {
      for (const segment of page.segments) {
        if (segment.blockIndex !== 1) continue
        paragraphChars += segment.end - segment.start
        // Every piece of this paragraph ends right after a sentence terminator (or at the paragraph end).
        const lastChar = chapter.blocks[1].text[segment.end - 1]
        assert.ok(lastChar === '。' || segment.end === paragraph.length, `piece ends at a sentence boundary, got "${lastChar}" at ${segment.end}`)
        const pieceLength = segment.end - segment.start
        assert.ok(pieceLength <= 120)
        if (segment.end < paragraph.length) assert.ok(pieceLength >= 60, `piece ${pieceLength} should not be too short`)
      }
    }
    assert.equal(paragraphChars, paragraph.length, 'the long paragraph is covered without loss or duplication')
    // Pieces are as full as the sentence grid allows.
    const fullPieces = paragraphPages.flatMap((page) => page.segments.filter((segment) => segment.blockIndex === 1 && segment.end < paragraph.length))
    assert.ok(fullPieces.length >= 4)
    for (const segment of fullPieces) assert.equal(segment.end - segment.start, 110, '22-char sentences fill 5 sentences = 110 chars within the 120 budget')
  })

  it('breaks long punctuation-free text without losing characters and respects ASCII word spaces', () => {
    const plain = '字'.repeat(1000)
    const book = make(`## 无标点\n\n${plain}\n`, 120)
    const chapter = book.chapters[0]
    const codeBlock = chapter.blocks[1]
    const pieces = book.pages.flatMap((page) => page.segments.filter((segment) => segment.blockIndex === 1))
    assert.equal(pieces.map((segment) => codeBlock.text.slice(segment.start, segment.end)).join(''), plain)
    for (const segment of pieces) assert.ok(segment.end - segment.start <= 120)
    assert.equal(pieces.length, 9)
    assert.equal(pieces[0].start, 0)
    assert.equal(pieces[0].end, 115, 'the first piece shares its page with the 3-char heading and the 2-char separator')
    for (const segment of pieces.slice(1, -1)) assert.equal(segment.end - segment.start, 120, 'hard cuts use the full budget')
    for (let i = 1; i < pieces.length; i++) assert.equal(pieces[i].start, pieces[i - 1].end, 'pieces are contiguous')
    assert.equal(pieces[pieces.length - 1].end, plain.length)
    assertBookInvariants(book, { charsPerPage: 120 })

    const english = ('alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron ').repeat(16)
    const englishBook = make(`## English\n\n${english.trim()}\n`, 120)
    const englishChapter = englishBook.chapters[0]
    for (const page of englishBook.pages) {
      for (const segment of page.segments) {
        if (segment.blockIndex !== 1) continue
        const piece = englishChapter.blocks[1].text.slice(segment.start, segment.end)
        assert.ok(piece.length <= 120)
        if (segment.end < englishChapter.blocks[1].text.length) {
          assert.equal(piece.endsWith(' '), true, 'English prose breaks after a space')
          assert.equal(piece.startsWith(' '), false)
        }
      }
    }
    assert.equal(
      englishBook.pages.flatMap((page) => page.segments.filter((segment) => segment.blockIndex === 1)).map((segment) => englishChapter.blocks[1].text.slice(segment.start, segment.end)).join(''),
      englishChapter.blocks[1].text,
    )
    assertBookInvariants(englishBook, { charsPerPage: 120 })
  })

  it('splits long code blocks at line breaks and keeps every newline intact', () => {
    const lines = Array.from({ length: 40 }, (_, i) => `const value${String(i).padStart(2, '0')} = ${String(i).padStart(4, '0')}`) // 20 chars each
    for (const line of lines) assert.equal(line.length, 20)
    const code = lines.join('\n')
    const chapter = {
      index: 0,
      id: 'sec-0',
      title: 'Code',
      href: 'code.md',
      text: code,
      blocks: [{ index: 0, type: 'code' as const, text: code }],
    }
    const { pages } = paginateChapters([chapter], { charsPerPage: 120 })
    assert.ok(pages.length >= 5)
    assert.equal(pages.map((page) => page.text).join(''), code, 'pages concatenate back to the original code')
    for (const page of pages) {
      assert.ok(page.text.length <= 120)
      assert.equal(page.text, chapter.text.slice(page.startOffset, page.endOffset))
      if (page.index < pages.length - 1) {
        assert.equal(page.text.endsWith('\n'), true, 'code pieces break right after a newline')
        assert.equal(page.text.length, 105, 'five 20-char lines plus their newlines fill 105 of the 120 chars')
      }
    }
    for (let i = 1; i < pages.length; i++) {
      assert.equal(pages[i].startOffset, pages[i - 1].endOffset, 'same-block code pieces are contiguous')
    }
    // The next page always starts at the beginning of a line.
    const lineStarts = new Set([0])
    for (let i = 1; i < lines.length; i++) lineStarts.add(i * 21)
    for (const page of pages) assert.ok(lineStarts.has(page.startOffset), `page ${page.index} starts at a line boundary`)
  })

  it('keeps a short heading together with the paragraph that follows it', () => {
    const markdown = `## 第一节\n\n${'甲'.repeat(90)}\n\n### 小标题\n\n${'乙'.repeat(95)}\n`
    const book = make(markdown, 120)
    const chapter = book.chapters[0]
    assert.deepEqual(chapter.blocks.map((block) => [block.type, block.text.length]), [['heading', 3], ['paragraph', 90], ['heading', 3], ['paragraph', 95]])
    assert.equal(book.pages.length, 2)
    assert.equal(book.pages[0].text, `第一节\n\n${'甲'.repeat(90)}`)
    assert.equal(book.pages[1].text, `小标题\n\n${'乙'.repeat(95)}`)
    assert.deepEqual(book.pages[0].segments.map((segment) => [segment.blockIndex, segment.start, segment.end]), [[0, 0, 3], [1, 0, 90]])
    assert.deepEqual(book.pages[1].segments.map((segment) => [segment.blockIndex, segment.start, segment.end]), [[2, 0, 3], [3, 0, 95]])
    assertBookInvariants(book, { charsPerPage: 120 })
  })

  it('packs whole paragraphs greedily at block boundaries at the default 1100-char budget', () => {
    const small = Array.from({ length: 9 }, (_, i) => `${i + 1}.` + '段落内容'.repeat(12 + i * 2)) // 50..114 chars each
    const smallMarkdown = `## 多段\n\n${small.join('\n\n')}\n`
    const book = make(smallMarkdown)
    const chapter = book.chapters[0]
    assert.equal(book.pages.length, 1, 'all nine paragraphs fit into one 1100-char page')
    assert.equal(book.pages[0].text, chapter.text)
    assert.equal(book.pages[0].segments.length, 10)
    // Force several pages: no paragraph is split when it fits in the budget.
    const paragraphs = Array.from({ length: 9 }, (_, i) => `${i + 1}.` + '段落内容'.repeat(20 + i * 3)) // 82..178 chars each
    const markdown = `## 多段\n\n${paragraphs.join('\n\n')}\n`
    const paged = make(markdown, 250)
    assertBookInvariants(paged, { charsPerPage: 250 })
    for (const page of paged.pages) {
      for (const segment of page.segments) {
        const block = paged.chapters[0].blocks[segment.blockIndex]
        assert.deepEqual([segment.start, segment.end], [0, block.text.length], 'small blocks are never split')
      }
    }
    assert.ok(paged.pages.length >= 5)
  })

  it('uses the full budget on fixture pages and never exceeds it', () => {
    const book = make(sampleMarkdown)
    assert.ok(book.totalChars > 8000)
    assert.equal(book.pages.length, 12)
    assertBookInvariants(book, { charsPerPage: 1100 })
    for (const page of book.pages) assert.ok(page.text.length <= 1100)
    for (const page of book.pages) {
      for (const segment of page.segments) {
        if (segment.end < book.chapters[page.chapterIndex].blocks[segment.blockIndex].text.length) {
          assert.equal(segment.start, 0, 'split pieces are full blocks or follow the previous piece of the same block')
        }
      }
    }
    const nonFinalPages = book.pages.filter((page, index) => index < book.pages.length - 1 && book.pages[index + 1].chapterIndex === page.chapterIndex)
    for (const page of nonFinalPages) assert.ok(page.text.length >= 550, `page ${page.index} is reasonably full (${page.text.length} chars)`)
  })

  it('normalises odd charsPerPage values (fractional floors, non-positive/non-finite fall back to 1100)', () => {
    const long = '测试预算。'.repeat(500) // 2500 chars
    const markdown = `## 预算\n\n${long}\n`
    const fractional = make(markdown, 120.9)
    assertBookInvariants(fractional, { charsPerPage: 120 })
    for (const fallback of [0, -1, -100, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const book = make(markdown, fallback)
      assertBookInvariants(book, { charsPerPage: 1100 })
      assert.ok(book.pages.length <= 3, `charsPerPage=${String(fallback)} should fall back to 1100 (got ${book.pages.length} pages)`)
      assert.equal(book.pages.length, make(markdown).pages.length)
    }
    const undefinedOptions = createMarkdownBook({ id: 'u', sourceName: 'u.md', markdown, addedAt: 1 })
    assert.equal(undefinedOptions.pages.length, make(markdown).pages.length)
    const tiny = make(markdown, 1)
    assert.ok(tiny.pages.length > 100)
    const abbreviated = createMarkdownBook({ id: 'a', sourceName: 'a.md', markdown, addedAt: 1 }, { charsPerPage: 5 })
    for (const page of abbreviated.pages) assert.equal(page.text, abbreviated.chapters[page.chapterIndex].text.slice(page.startOffset, page.endOffset))
  })
})
