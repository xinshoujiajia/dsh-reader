import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import JSZip from 'jszip'
import {
  ReaderError,
  createEpubBook,
  createEpubBookWithAssets,
  getPage,
  resolveLocation,
  summarizeBook,
} from '../../src/core/index.ts'
import type { EpubBookInput } from '../../src/core/index.ts'
import { READER_LIMITS } from '../../src/shared/contracts.ts'
import { assertBookInvariants, sumChapterChars } from './helpers/invariants.ts'
import { buildSimpleEpub, navXhtml, ncxXml, wrapXhtml, zipEpub } from './helpers/epub.ts'
import type { NavNode } from './helpers/epub.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const fixtureEpub = path.resolve(here, '../../fixtures/sample.epub')
const fixtureBytes = new Uint8Array(fs.readFileSync(fixtureEpub))
const fixtureView = new DataView(fixtureBytes.buffer, fixtureBytes.byteOffset, fixtureBytes.byteLength)

function makeBytes(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(bytes)
}

async function load(bytes: Uint8Array, extra: Partial<EpubBookInput> = {}, options?: { charsPerPage?: number }) {
  return createEpubBook({ id: 'test-epub', sourceName: 'test.epub', data: makeBytes(bytes), addedAt: 1700000000000, ...extra }, options)
}

async function expectParseError(promise: Promise<unknown>, label: string): Promise<ReaderError> {
  let caught: unknown
  await assert.rejects(promise, (error: unknown) => {
    caught = error
    return error instanceof ReaderError
  })
  assert.ok(caught instanceof ReaderError, `${label}: expected a ReaderError`)
  assert.ok(caught instanceof Error)
  assert.equal(caught.name, 'ReaderError', label)
  assert.equal(caught.code, 'parse-error', label)
  assert.ok(typeof caught.message === 'string' && caught.message.length > 0)
  return caught
}

const CONTAINER_NS = 'xmlns="urn:oasis:names:tc:opendocument:xmlns:container"'
function containerFor(fullPath: string): string {
  return `<?xml version="1.0"?><container version="1.0" ${CONTAINER_NS}><rootfiles><rootfile full-path="${fullPath}" media-type="application/oebps-package+xml"/></rootfiles></container>`
}

describe('createEpubBook — fixtures/sample.epub', () => {
  const bookPromise = load(fixtureBytes, { id: 'sample-epub', sourceName: 'sample.epub' })

  it('is a real EPUB 3 archive: mimetype is the first entry and stored uncompressed', async () => {
    assert.equal(fixtureView.getUint32(0, true), 0x04034b50, 'starts with a ZIP local file header')
    assert.equal(fixtureView.getUint16(8, true), 0, 'first entry is stored (no compression)')
    const nameLength = fixtureView.getUint16(26, true)
    const extraLength = fixtureView.getUint16(28, true)
    const firstName = Buffer.from(fixtureBytes.subarray(30, 30 + nameLength)).toString('utf8')
    assert.equal(firstName, 'mimetype')
    const mimetype = Buffer.from(fixtureBytes.subarray(30 + nameLength + extraLength, 30 + nameLength + extraLength + 20)).toString('utf8')
    assert.equal(mimetype, 'application/epub+zip')

    const zip = await JSZip.loadAsync(fixtureBytes)
    assert.equal(Object.keys(zip.files)[0], 'mimetype')
    const storedEntry = zip.files.mimetype
    assert.ok(storedEntry)
    assert.equal(await storedEntry.async('string'), 'application/epub+zip')
    for (const required of [
      'META-INF/container.xml',
      'OEBPS/content.opf',
      'OEBPS/nav.xhtml',
      'OEBPS/text/preface.xhtml',
      'OEBPS/text/chapter-1.xhtml',
      'OEBPS/text/chapter-2.xhtml',
      'OEBPS/text/chapter-3.xhtml',
      'OEBPS/text/afterword.xhtml',
    ]) {
      assert.ok(zip.files[required], `archive contains ${required}`)
    }
  })

  it('reads dc:title / dc:creator and preserves the caller identity', async () => {
    const book = await bookPromise
    assert.equal(book.schemaVersion, 1)
    assert.equal(book.id, 'sample-epub')
    assert.equal(book.sourceName, 'sample.epub')
    assert.equal(book.addedAt, 1700000000000)
    assert.equal(book.format, 'epub')
    assert.equal(book.title, '共读的边界')
    assert.equal(book.author, '沈知微')
    assert.equal(book.totalChars, sumChapterChars(book))
    assert.ok(book.totalChars > 6000, `sample EPUB plain text should exceed 6000 chars, got ${book.totalChars}`)
    assert.deepEqual(
      book.chapters.map((chapter) => chapter.title),
      ['前言 · 为什么还要一起读', '第一章 · 书页之间的第三条路', '第二章 · 让机器学会等待', '第三章 · 页边的回声', '后记 · 慢下来的读者'],
    )
    assert.deepEqual(
      book.chapters.map((chapter) => chapter.href),
      ['text/preface.xhtml', 'text/chapter-1.xhtml', 'text/chapter-2.xhtml', 'text/chapter-3.xhtml', 'text/afterword.xhtml'],
    )
    // The colophon is linear="no" (and not in the TOC): it must not become a chapter.
    assert.equal(book.chapters.some((chapter) => chapter.text.includes('虚构示例文档')), false)
    assert.equal(book.chapters.some((chapter) => chapter.title.includes('版权页')), false)
    // The nav document itself is never body text.
    assert.equal(book.chapters.some((chapter) => chapter.text.includes('阅读导航')), false)
    const book2 = await load(fixtureBytes, { title: '自定义书名' })
    assert.equal(book2.title, '自定义书名')
    assert.equal(book2.author, '沈知微')
  })

  it('maps XHTML elements to the right block types and keeps text clean', async () => {
    const book = await bookPromise
    const allBlocks = book.chapters.flatMap((chapter) => chapter.blocks)
    const types = new Set(allBlocks.map((block) => block.type))
    for (const type of ['heading', 'paragraph', 'quote', 'list-item', 'code']) assert.ok(types.has(type as never), `block type ${type} occurs`)

    const ch1 = book.chapters[1]
    assert.equal(ch1.blocks[0].type, 'heading')
    assert.equal(ch1.blocks[0].level, 1)
    assert.equal(ch1.blocks[0].text, '第一章 · 书页之间的第三条路')
    const h2 = ch1.blocks.find((block) => block.type === 'heading' && block.text === '一、把问题留在页边')
    assert.ok(h2)
    assert.equal(h2.level, 2)
    const quote = ch1.blocks.find((block) => block.type === 'quote')
    assert.ok(quote)
    assert.equal(quote.text, '页边不是正文的注脚，而是读者自己的第一稿。它不必正确，但必须诚实；不必完整，但要留下追问的痕迹。')
    const bullets = ch1.blocks.filter((block) => block.type === 'list-item')
    assert.equal(bullets.length, 3)
    assert.ok(bullets[0].text.startsWith('先读原文，再看解读。'))
    assert.ok(bullets[2].text.startsWith('允许沉默。'))

    const ch2 = book.chapters[2]
    const h3 = ch2.blocks.find((block) => block.type === 'heading' && block.text === '事实、解释与判断')
    assert.ok(h3)
    assert.equal(h3.level, 3)
    const code = ch2.blocks.find((block) => block.type === 'code')
    assert.ok(code)
    assert.equal(
      code.text,
      ['共读约定', '一、先写下自己的理解，再请对方发言。', '二、引用原文时，标明章节与位置。', '三、区分事实、解释与判断，不把它们混在一起。', '四、允许说“我不知道”，也允许改变主意。'].join('\n'),
    )
    assert.ok(ch2.text.includes(code.text))
    // Inline markup is flattened into plain text; no tags or entities leak through.
    for (const chapter of book.chapters) {
      assert.equal(/<\/?[a-z][^>]*>/i.test(chapter.text), false, 'no raw XHTML tags in plain text')
      assert.equal(/&[a-z]+;/.test(chapter.text), false, 'no un-decoded entities in plain text')
      assert.equal(chapter.text.includes('\r'), false)
    }
    assert.ok(ch1.text.includes('把阅读看作一次共同在场'))
    assertBookInvariants(book, { charsPerPage: 1100 })
  })

  it('builds a nested TOC from the EPUB3 nav document and resolves fragment anchors', async () => {
    const book = await bookPromise
    assert.deepEqual(
      book.toc.map((entry) => [entry.title, entry.level, entry.chapterIndex]),
      [
        ['前言 · 为什么还要一起读', 1, 0],
        ['第一章 · 书页之间的第三条路', 1, 1],
        ['一、把问题留在页边', 2, 1],
        ['二、慢下来的一方', 2, 1],
        ['第二章 · 让机器学会等待', 1, 2],
        ['一、停顿的价值', 2, 2],
        ['二、追问的层次', 2, 2],
        ['事实、解释与判断', 3, 2],
        ['第三章 · 页边的回声', 1, 3],
        ['一、从摘录到对话', 2, 3],
        ['二、不确定性的诚实', 2, 3],
        ['后记 · 慢下来的读者', 1, 4],
        ['重读是一种方法', 2, 4],
      ],
    )
    assert.deepEqual(
      book.toc.map((entry) => entry.anchor),
      [undefined, undefined, 'margin', 'slow', undefined, 'pause', 'layers', 'layers-detail', undefined, 'echo', 'limits', 'afterword-top', 'reread'],
    )
    // The landmarks nav (with the same ol structure) must not shadow the toc nav.
    assert.equal(book.toc.some((entry) => entry.title === '正文开始' || entry.title === '目录'), false)
    for (const entry of book.toc) {
      const chapter = book.chapters[entry.chapterIndex]
      assert.equal(chapter.text.slice(entry.offset, entry.offset + entry.title.length), entry.title, `offset of "${entry.title}" lands on its heading`)
      if (!entry.anchor) {
        assert.equal(entry.offset, 0, 'chapter-start entries point at offset 0')
      } else {
        assert.ok(entry.offset > 0 || entry.anchor === 'afterword-top')
      }
      const page = getPage(book, entry.pageIndex)
      assert.equal(page.chapterIndex, entry.chapterIndex)
      assert.ok(entry.offset >= page.startOffset && entry.offset < page.endOffset)
      assert.deepEqual(resolveLocation(book, { tocId: entry.id }), { pageIndex: entry.pageIndex, chapterIndex: entry.chapterIndex, offset: entry.offset })
    }
    // Nested level-3 target sits inside the section opened by its level-2 parent.
    const parent = book.toc.find((entry) => entry.anchor === 'layers')
    const child = book.toc.find((entry) => entry.anchor === 'layers-detail')
    assert.ok(parent && child)
    assert.equal(child.chapterIndex, parent.chapterIndex)
    assert.ok(child.offset > parent.offset)
    assert.equal(child.pageIndex, getPageViewPage(book, child.offset, child.chapterIndex))
  })

  it('paginates the fixture at several budgets and survives re-pagination', async () => {
    const book = await bookPromise
    assert.equal(book.pages.length, 8, 'default 1100-char budget yields 8 pages for the fixture')
    for (const charsPerPage of [50, 120, 300, 600, 1100, 5000]) {
      const paginated = await load(fixtureBytes, { id: `sample-${charsPerPage}` }, { charsPerPage })
      assertBookInvariants(paginated, { charsPerPage })
      assert.equal(paginated.totalChars, book.totalChars)
      assert.equal(paginated.chapters.length, book.chapters.length)
      assert.equal(paginated.toc.length, book.toc.length)
      assert.equal(paginated.toc[3].offset, book.toc[3].offset)
      const page = paginated.pages[paginated.toc[3].pageIndex]
      assert.ok(paginated.toc[3].offset >= page.startOffset && paginated.toc[3].offset < page.endOffset)
      if (charsPerPage <= 300) assert.ok(paginated.pages.length > book.pages.length)
    }
  })
})

function getPageViewPage(book: Awaited<ReturnType<typeof load>>, offset: number, chapterIndex: number): number {
  const index = book.pages.findIndex((page) => page.chapterIndex === chapterIndex && offset >= page.startOffset && offset < page.endOffset)
  assert.ok(index >= 0, 'offset lies inside some page')
  return index
}

describe('createEpubBook — EPUB2 NCX, spine order and path normalisation', () => {
  const intro = { id: 'intro', href: 'text/intro.xhtml', title: '前言', body: '<h1 id="intro">前言</h1><p>前言正文，交代这本书的缘起。</p>' }
  const one = {
    id: 'one',
    href: 'text/ch%201.xhtml', // percent-encoded space in the manifest href
    title: '第一章 起点',
    body: `<h1 id="one-title">第一章 起点</h1>
      <p>开篇段落，讲清楚这一章要讨论的问题。</p>
      <h2 id="sec-a">第一节 甲</h2>
      <p>甲节的正文内容，位于二级标题之后。</p>
      <h3 id="子节一">子节一</h3>
      <p>子节的正文内容，位于三级标题之后。</p>
      <p><a name="legacy"></a>旧式锚点段落，用 name 而不是 id 标记位置。</p>
      <h2 id="real2">第二节 乙</h2>
      <p>乙节正文。</p>`,
  }
  const two = { id: 'two', href: 'text/ch2.xhtml', title: '第二章 终点', body: '<h1>第二章 终点</h1><p>终章正文，为全书收尾。</p>' }

  const nodes: NavNode[] = [
    { title: '前言', href: 'text/intro.xhtml' },
    { title: '第二章 终点', href: 'text/ch2.xhtml' },
    {
      title: '第一章 起点',
      href: 'text/ch%201.xhtml',
      children: [
        {
          title: '第一节 甲',
          href: 'text/ch%201.xhtml#sec-a',
          children: [{ title: '子节一', href: 'text/ch%201.xhtml#%E5%AD%90%E8%8A%82%E4%B8%80' }],
        },
        { title: '旧式锚点', href: 'text/ch%201.xhtml#legacy' },
        { title: '第二节 乙', href: 'text/ch%201.xhtml#real2' },
      ],
    },
  ]

  it('reads an EPUB2 book from NCX only, follows spine order and decodes URI paths/fragments', async () => {
    const bytes = await buildSimpleEpub({
      title: 'NCX 之书',
      creators: ['旧式作者'],
      version: '2.0',
      chapters: [intro, one, two],
      spineOrder: ['intro', 'two', 'one'], // deliberately not manifest order
      includeNav: false,
      ncx: { entries: nodes },
    })
    const book = await load(bytes)
    assert.equal(book.title, 'NCX 之书')
    assert.equal(book.author, '旧式作者')
    assert.deepEqual(book.chapters.map((chapter) => chapter.title), ['前言', '第二章 终点', '第一章 起点'], 'chapters follow spine order')
    assert.deepEqual(book.chapters.map((chapter) => chapter.href), ['text/intro.xhtml', 'text/ch2.xhtml', 'text/ch%201.xhtml'], 'href keeps the original manifest spelling')

    // NCX titles win because there is no nav document.
    assert.deepEqual(
      book.toc.map((entry) => [entry.title, entry.level, entry.chapterIndex]),
      [
        ['前言', 1, 0],
        ['第二章 终点', 1, 1],
        ['第一章 起点', 1, 2],
        ['第一节 甲', 2, 2],
        ['子节一', 3, 2],
        ['旧式锚点', 2, 2],
        ['第二节 乙', 2, 2],
      ],
    )
    assert.deepEqual(
      book.toc.map((entry) => entry.anchor),
      [undefined, undefined, undefined, 'sec-a', '子节一', 'legacy', 'real2'],
    )
    const ch2 = book.chapters[2]
    const expectedOffsets = {
      '第一章 起点': 0,
      '第一节 甲': ch2.text.indexOf('第一节 甲'),
      '子节一': ch2.text.indexOf('子节一'),
      '旧式锚点': ch2.text.indexOf('旧式锚点段落'),
      '第二节 乙': ch2.text.indexOf('第二节 乙'),
    }
    for (const entry of book.toc) {
      const key = entry.title as keyof typeof expectedOffsets
      if (key in expectedOffsets) assert.equal(entry.offset, expectedOffsets[key], `offset for ${entry.title}`)
      const page = book.pages[entry.pageIndex]
      assert.equal(page.chapterIndex, entry.chapterIndex)
      assert.ok(entry.offset >= page.startOffset && entry.offset < page.endOffset)
      const location = resolveLocation(book, { tocId: entry.id })
      assert.deepEqual(location, { pageIndex: entry.pageIndex, chapterIndex: entry.chapterIndex, offset: entry.offset })
    }
    assert.ok(expectedOffsets['旧式锚点'] > expectedOffsets['子节一'])
    assert.ok(expectedOffsets['第二节 乙'] > expectedOffsets['旧式锚点'])
    assertBookInvariants(book, { charsPerPage: 1100 })
  })

  it('prefers the EPUB3 nav document over NCX when both exist', async () => {
    const navNodes: NavNode[] = [
      { title: '导航·前言', href: 'text/intro.xhtml' },
      { title: '导航·第一章', href: 'text/ch%201.xhtml', children: [{ title: '导航·甲节', href: 'text/ch%201.xhtml#sec-a' }] },
      { title: '导航·第二章', href: 'text/ch2.xhtml' },
    ]
    const bytes = await buildSimpleEpub({
      title: '混合目录',
      chapters: [intro, one, two],
      spineOrder: ['intro', 'two', 'one'],
      version: '3.0',
      navEntries: navNodes,
      ncx: { entries: [{ title: 'NCX 前言', href: 'text/intro.xhtml' }] },
    })
    const book = await load(bytes)
    assert.deepEqual(book.toc.map((entry) => entry.title), ['导航·前言', '导航·第二章', '导航·第一章', '导航·甲节'])
    assert.deepEqual(book.toc.map((entry) => entry.level), [1, 1, 1, 2])
    assert.equal(book.toc.some((entry) => entry.title.startsWith('NCX')), false)
    assertBookInvariants(book)
  })

  it('falls back to NCX when the nav document yields no usable entries', async () => {
    const bytes = await buildSimpleEpub({
      title: '空导航回退',
      chapters: [intro, one, two],
      version: '3.0',
      navEntries: [],
      ncx: { entries: [{ title: '来自 NCX', href: 'text/ch2.xhtml' }] },
    })
    const book = await load(bytes)
    assert.deepEqual(book.toc.map((entry) => entry.title), ['前言', '第一章 起点', '来自 NCX'])
    assert.deepEqual(book.toc.map((entry) => entry.chapterIndex), [0, 1, 2])
    assert.equal(book.toc[2].offset, 0)
    assert.equal(book.toc[2].anchor, undefined)
    assertBookInvariants(book)
  })

  it('generates a fallback TOC (one entry per chapter) when no TOC exists at all', async () => {
    const bytes = await buildSimpleEpub({
      title: '无目录之书',
      chapters: [intro, one, two],
      includeNav: false,
    })
    const book = await load(bytes)
    assert.deepEqual(book.chapters.map((chapter) => chapter.title), ['前言', '第一章 起点', '第二章 终点'])
    assert.deepEqual(
      book.toc.map((entry) => [entry.title, entry.level, entry.chapterIndex, entry.offset, entry.anchor]),
      [
        ['前言', 1, 0, 0, undefined],
        ['第一章 起点', 1, 1, 0, undefined],
        ['第二章 终点', 1, 2, 0, undefined],
      ],
    )
    for (const entry of book.toc) {
      const firstPage = book.pages.find((page) => page.chapterIndex === entry.chapterIndex)
      assert.ok(firstPage)
      assert.equal(entry.pageIndex, firstPage.index)
      assert.equal(book.pages[entry.pageIndex].startOffset, 0)
    }
    assertBookInvariants(book)
  })

  it('normalises relative manifest paths, follows redirects of "..", and tolerates a missing mimetype entry', async () => {
    const bytes = await buildSimpleEpub({
      title: '路径测试',
      opfDir: 'OPS/package',
      chapters: [
        { id: 'c1', href: '../text/ch1.xhtml', title: '第一章 折返', body: '<h1>第一章 折返</h1><p>用 ../ 回到上层目录。</p>' },
        { id: 'c2', href: './sub/../text/ch2.xhtml', title: '第二章 归一', body: '<h1>第二章 归一</h1><p>用 ./ 与 ../ 抵消。</p>' },
      ],
      navHref: '../nav/toc.xhtml',
      navEntries: [
        { title: '第一章 折返', href: '../text/ch1.xhtml' },
        { title: '第二章 归一', href: '../package/text/ch2.xhtml#missing-fragment' },
      ],
      includeMimetype: false,
    })
    const book = await load(bytes)
    assert.deepEqual(book.chapters.map((chapter) => chapter.title), ['第一章 折返', '第二章 归一'])
    assert.deepEqual(book.chapters.map((chapter) => chapter.href), ['../text/ch1.xhtml', './sub/../text/ch2.xhtml'])
    assert.equal(book.toc[0].offset, 0)
    assert.equal(book.toc[1].offset, 0, 'a fragment missing from an existing chapter falls back to its start')
    assert.equal(book.toc[1].anchor, 'missing-fragment')
    assertBookInvariants(book)
  })
})

describe('createEpubBook — TOC robustness and skipped spine items', () => {
  const ch1 = {
    id: 'c1',
    href: 'text/ch1.xhtml',
    title: '第一章 真章',
    body: `<h1 id="title1">第一章 真章</h1><p>第一章开篇。</p>
      <h2 id="real">真正的小节</h2><p>真正小节的正文。</p>
      <h2 id="real2">另一个小节</h2><p>另一个小节的正文。</p>`,
  }
  const ch2 = { id: 'c2', href: 'text/ch2.xhtml', title: '第二章 续章', body: '<h1>第二章 续章</h1><p>第二章正文。</p>' }
  const notes = { id: 'notes', href: 'text/notes.xhtml', mediaType: 'application/xhtml+xml' }

  it('skips TOC entries that point at nonexistent spine items or non-spine documents', async () => {
    const nodes: NavNode[] = [
      {
        title: '第一章 真章',
        href: 'text/ch1.xhtml',
        children: [
          { title: '幻影章节', href: 'text/ghost.xhtml#x' },
          { title: '失落的锚点', href: 'text/ch1.xhtml#no-such-id' },
          { title: '附录（不在正文中）', href: 'text/notes.xhtml' },
          { title: '真正的小节', href: 'text/ch1.xhtml#real' },
        ],
      },
      {
        title: '幻影父项',
        href: 'text/ghost2.xhtml',
        children: [{ title: '另一个小节', href: 'text/ch1.xhtml#real2' }],
      },
      { title: '第二章 续章', href: 'text/ch2.xhtml' },
    ]
    const bytes = await buildSimpleEpub({
      title: '目录容错',
      chapters: [ch1, ch2],
      extraManifest: [{ id: 'notes', href: 'text/notes.xhtml', mediaType: 'application/xhtml+xml' }],
      extraFiles: { 'OEBPS/text/notes.xhtml': wrapXhtml('<h1>附录</h1><p>这是不属于 spine 的文档。</p>') },
      navEntries: nodes,
    })
    const book = await load(bytes)
    assert.deepEqual(book.chapters.map((chapter) => chapter.title), ['第一章 真章', '第二章 续章'], 'non-spine documents are not chapters')
    assert.deepEqual(book.toc.map((entry) => entry.title), ['第一章 真章', '失落的锚点', '真正的小节', '另一个小节', '第二章 续章'])
    assert.deepEqual(book.toc.map((entry) => entry.level), [1, 2, 2, 2, 1])
    assert.deepEqual(book.toc.map((entry) => entry.chapterIndex), [0, 0, 0, 0, 1])
    const text = book.chapters[0].text
    assert.equal(book.toc[0].offset, 0)
    assert.equal(book.toc[1].offset, 0, 'a missing fragment in an existing chapter resolves to its start')
    assert.equal(book.toc[1].anchor, 'no-such-id')
    assert.equal(book.toc[2].offset, text.indexOf('真正的小节'))
    assert.equal(book.toc[3].offset, text.indexOf('另一个小节'))
    assert.equal(book.toc[4].offset, 0)
    assert.equal(book.toc.some((entry) => entry.title.includes('幻影') || entry.title.includes('附录')), false)
    assert.equal(book.toc.some((entry) => entry.anchor === 'x'), false)
    assertBookInvariants(book)
  })

  it('normalises TOC levels when the skipped entries were the top-level ones', async () => {
    const nodes: NavNode[] = [
      { title: '幻影父项', href: 'text/ghost.xhtml', children: [{ title: '幸存子项', href: 'text/ch1.xhtml' }] },
    ]
    const bytes = await buildSimpleEpub({ title: '层级归一', chapters: [ch1, ch2], navEntries: nodes })
    const book = await load(bytes)
    assert.deepEqual(book.toc.map((entry) => [entry.title, entry.level, entry.chapterIndex, entry.offset]), [
      ['幸存子项', 1, 0, 0],
      ['第二章 续章', 1, 1, 0],
    ])
    assertBookInvariants(book)
  })

  it('skips linear="no" spine items and TOC entries pointing at them', async () => {
    const bytes = await buildSimpleEpub({
      title: '线性测试',
      chapters: [
        ch1,
        { id: 'secret', href: 'text/secret.xhtml', title: '旁支', linear: 'no', body: '<h1>旁支章节</h1><p>SECRET_LINEAR_TEXT 不应出现在正文里。</p>' },
        ch2,
      ],
      navEntries: [
        { title: '第一章 真章', href: 'text/ch1.xhtml' },
        { title: '旁支章节', href: 'text/secret.xhtml' },
        { title: '第二章 续章', href: 'text/ch2.xhtml' },
      ],
    })
    const book = await load(bytes)
    assert.deepEqual(book.chapters.map((chapter) => chapter.title), ['第一章 真章', '第二章 续章'])
    assert.equal(book.chapters.some((chapter) => chapter.text.includes('SECRET_LINEAR_TEXT')), false)
    assert.deepEqual(book.toc.map((entry) => [entry.title, entry.chapterIndex]), [['第一章 真章', 0], ['第二章 续章', 1]])
    assert.equal(book.toc[1].pageIndex, book.pages.find((page) => page.chapterIndex === 1)?.index)
    assertBookInvariants(book)
  })

  it('drops empty spine documents, renumbers chapters and keeps TOC/page indexes consistent', async () => {
    const bytes = await buildSimpleEpub({
      title: '空文档测试',
      chapters: [
        { id: 'blank', href: 'text/blank.xhtml', title: '空白扉页', body: '  <div>   </div><script>document.write("EMPTY_DOC_SCRIPT")</script><nav><ol><li><a href="x">EMPTY_DOC_NAV</a></li></ol></nav>' },
        ch1,
        { id: 'blank2', href: 'text/blank2.xhtml', title: '仅有图片', body: '<div><img src="cover.png"/></div>' },
        ch2,
      ],
      navEntries: [
        { title: '空白扉页', href: 'text/blank.xhtml' },
        { title: '第一章 真章', href: 'text/ch1.xhtml', children: [{ title: '空白之二', href: 'text/blank2.xhtml' }] },
        { title: '第二章 续章', href: 'text/ch2.xhtml' },
      ],
    })
    const book = await load(bytes)
    assert.deepEqual(book.chapters.map((chapter) => chapter.title), ['第一章 真章', '第二章 续章'])
    assert.deepEqual(book.chapters.map((chapter) => chapter.index), [0, 1])
    assert.deepEqual(book.toc.map((entry) => [entry.title, entry.chapterIndex, entry.level]), [['第一章 真章', 0, 1], ['第二章 续章', 1, 1]])
    assert.equal(book.chapters.some((chapter) => /EMPTY_DOC/.test(chapter.text)), false)
    for (const entry of book.toc) {
      const page = book.pages[entry.pageIndex]
      assert.equal(page.chapterIndex, entry.chapterIndex)
    }
    assertBookInvariants(book)
  })

  it('accepts a nav document without epub:type and with span-only group labels', async () => {
    const customNav = wrapXhtml(`<nav id="toc"><h1>目录</h1><ol>
      <li><span>第一部分</span><ol>
        <li><a href="text/ch1.xhtml"><span>第一章</span> <em>真章</em></a></li>
      </ol></li>
      <li><a href="text/ch2.xhtml">第二章 续章</a></li>
    </ol></nav>`)
    const bytes = await buildSimpleEpub({
      title: '无类型导航',
      chapters: [ch1, ch2],
      navXml: customNav,
    })
    const book = await load(bytes)
    assert.deepEqual(book.toc.map((entry) => [entry.title, entry.level, entry.chapterIndex]), [
      ['第一部分', 1, 0],
      ['第一章 真章', 2, 0],
      ['第二章 续章', 1, 1],
    ])
    assert.equal(book.toc[0].offset, 0)
    assert.equal(book.toc[1].offset, 0)
    assertBookInvariants(book)
  })

  it('joins multiple dc:creator values and falls back to the first chapter title when dc:title is missing', async () => {
    const bytes = await buildSimpleEpub({
      creators: ['甲作者', '乙作者'],
      chapters: [ch1, ch2],
      navEntries: [{ title: '第一章 真章', href: 'text/ch1.xhtml' }, { title: '第二章 续章', href: 'text/ch2.xhtml' }],
    })
    const book = await load(bytes)
    assert.equal(book.title, '第一章 真章')
    assert.equal(book.author, '甲作者, 乙作者')
    const bytesNoAuthor = await buildSimpleEpub({ title: '无作者', chapters: [ch1] })
    const noAuthor = await load(bytesNoAuthor)
    assert.equal('author' in noAuthor, false)
    assert.equal('author' in summarizeBook(noAuthor), false)
    assertBookInvariants(book)
  })
})

describe('createEpubBook — XHTML to blocks mapping', () => {
  const body = `<h1 id="top">第一章 <em>标题</em></h1>
<p id="p1">段落一 <strong>加粗</strong> 与 <code>行内代码</code> 文本。</p>
<blockquote id="bq"><p>引用一</p><p>引用二</p></blockquote>
<ul id="list"><li id="li1">项目甲<ul><li>子项乙</li></ul></li><li>项目丙</li></ul>
<ol><li>编号一</li><li>编号二</li></ol>
<h2 id="sec">小节</h2>
<pre id="pre"><code>code line 1
  code line 2 &lt;tag&gt;</code></pre>
<div>散落文本 <span id="span-inline">带行内元素</span><br/>换行后</div>
<section><h3>无编号标题</h3><p>段落二</p></section>
<p>尾部 <a name="named-anchor"></a>段落</p>
<div><code>standalone_code()</code></div>
<div>Use <code>inline()</code> here</div>
<p>实体&nbsp;测试 &mdash; 结束 &amp; 完成</p>
<p>引用块文字 <span>行内补充</span></p>
<script>var secret = 'SCRIPT_TEXT'</script><style>.x{color:red}</style><nav><ol><li><a href="x">NAV_TEXT</a></li></ol></nav>
<div id="empty-anchor"></div>
<p>最后一段。</p>`

  it('maps headings, paragraphs, quotes, list items, code and loose text without duplicates', async () => {
    const bytes = await buildSimpleEpub({
      title: '映射测试',
      chapters: [{ id: 'c1', href: 'text/ch1.xhtml', body }],
      navEntries: [
        {
          title: '第一章 标题',
          href: 'text/ch1.xhtml',
          children: [
            { title: '小节', href: 'text/ch1.xhtml#sec' },
            { title: '无编号标题', href: 'text/ch1.xhtml#no-such-anchor' },
          ],
        },
      ],
    })
    const book = await load(bytes, {}, { charsPerPage: 70 })
    assert.equal(book.chapters.length, 1)
    const chapter = book.chapters[0]
    assert.deepEqual(chapter.blocks.map((block) => [block.type, block.level ?? 0, block.text]), [
      ['heading', 1, '第一章 标题'],
      ['paragraph', 0, '段落一 加粗 与 行内代码 文本。'],
      ['quote', 0, '引用一'],
      ['quote', 0, '引用二'],
      ['list-item', 0, '项目甲'],
      ['list-item', 0, '子项乙'],
      ['list-item', 0, '项目丙'],
      ['list-item', 0, '编号一'],
      ['list-item', 0, '编号二'],
      ['heading', 2, '小节'],
      ['code', 0, 'code line 1\n  code line 2 <tag>'],
      ['paragraph', 0, '散落文本 带行内元素 换行后'],
      ['heading', 3, '无编号标题'],
      ['paragraph', 0, '段落二'],
      ['paragraph', 0, '尾部 段落'],
      ['code', 0, 'standalone_code()'],
      ['paragraph', 0, 'Use inline() here'],
      ['paragraph', 0, '实体 测试 — 结束 & 完成'],
      ['paragraph', 0, '引用块文字 行内补充'],
      ['paragraph', 0, '最后一段。'],
    ])
    // No nested block text is collected twice.
    for (const needle of ['子项乙', '引用一', '引用二', '行内代码', '段落二', 'standalone_code()']) {
      assert.equal(chapter.text.split(needle).length - 1, 1, `"${needle}" occurs exactly once`)
    }
    for (const forbidden of ['SCRIPT_TEXT', 'NAV_TEXT', 'color:red', 'var secret', '目录']) {
      assert.equal(chapter.text.includes(forbidden), false, `skipped content ${forbidden} must not leak`)
    }
    assert.deepEqual(book.toc.map((entry) => [entry.title, entry.level, entry.offset, entry.anchor]), [
      ['第一章 标题', 1, 0, undefined],
      ['无编号标题', 2, 0, 'no-such-anchor'],
      ['小节', 2, chapter.text.indexOf('小节\n\ncode line 1'), 'sec'],
    ])
    assert.equal(book.toc[1].pageIndex, 0, 'an unresolved fragment falls back to the chapter start page')
    assertBookInvariants(book, { charsPerPage: 70 })
  })

  it('resolves id, xml:id and a[name] anchors to the start offset of their block', async () => {
    const anchorBody = `<section id="part"><h1 id="heading">标题</h1>
      <p id="para-1">第一段。</p>
      <div id="wrapper"><p id="para-2">第二段 <span id="inline-span">含行内锚点</span>。</p></div>
      <blockquote id="quote"><p id="quote-p">引用文字。</p></blockquote>
      <ul id="the-list"><li id="item-1">列表项甲</li><li><span id="item-2-span">列表项乙</span></li></ul>
      <pre id="code-block"><code id="code-inner">const x = 1</code></pre>
      <div id="empty-before"></div>
      <p><a id="a-id"></a><a name="a-name"></a>带锚点的段落。</p>
      <p xml:id="xml-anchor">XML 命名空间锚点段落。</p>
      </section>`
    const nodes: NavNode[] = [
      { title: '标题', href: 'text/a.xhtml' },
      { title: '第一段', href: 'text/a.xhtml#para-1' },
      { title: '第二段', href: 'text/a.xhtml#para-2' },
      { title: '行内', href: 'text/a.xhtml#inline-span' },
      { title: '包装层', href: 'text/a.xhtml#wrapper' },
      { title: '引用', href: 'text/a.xhtml#quote' },
      { title: '引用段落', href: 'text/a.xhtml#quote-p' },
      { title: '列表', href: 'text/a.xhtml#the-list' },
      { title: '列表项甲', href: 'text/a.xhtml#item-1' },
      { title: '列表项乙', href: 'text/a.xhtml#item-2-span' },
      { title: '代码', href: 'text/a.xhtml#code-block' },
      { title: '代码内部', href: 'text/a.xhtml#code-inner' },
      { title: '空锚点', href: 'text/a.xhtml#empty-before' },
      { title: 'id 锚点', href: 'text/a.xhtml#a-id' },
      { title: 'name 锚点', href: 'text/a.xhtml#a-name' },
      { title: 'xml:id 锚点', href: 'text/a.xhtml#xml-anchor' },
    ]
    const bytes = await buildSimpleEpub({
      title: '锚点测试',
      chapters: [{ id: 'c1', href: 'text/a.xhtml', body: anchorBody }],
      navEntries: nodes,
    })
    const book = await load(bytes)
    const chapter = book.chapters[0]
    assert.equal(chapter.title, '标题')
    const blocks = chapter.blocks
    assert.deepEqual(blocks.map((block) => [block.type, block.text]), [
      ['heading', '标题'],
      ['paragraph', '第一段。'],
      ['paragraph', '第二段 含行内锚点。'],
      ['quote', '引用文字。'],
      ['list-item', '列表项甲'],
      ['list-item', '列表项乙'],
      ['code', 'const x = 1'],
      ['paragraph', '带锚点的段落。'],
      ['paragraph', 'XML 命名空间锚点段落。'],
    ])
    // Expected block index for each anchor.
    const expected: Record<string, number> = {
      标题: 0,
      'para-1': 1,
      'para-2': 2,
      'inline-span': 2,
      wrapper: 2,
      quote: 3,
      'quote-p': 3,
      'the-list': 4,
      'item-1': 4,
      'item-2-span': 5,
      'code-block': 6,
      'code-inner': 6,
      'empty-before': 7,
      'a-id': 7,
      'a-name': 7,
      'xml-anchor': 8,
    }
    const startOffsets: number[] = []
    let offset = 0
    for (const block of blocks) {
      startOffsets.push(offset)
      offset += block.text.length + 2
    }
    for (const entry of book.toc) {
      // The first nav entry has no fragment, so it has no anchor and resolves to offset 0.
      const key = entry.anchor ?? '标题'
      assert.ok(key in expected, `unexpected anchor ${key}`)
      assert.equal(entry.offset, startOffsets[expected[key]], `anchor ${key} points at its block start`)
      assert.equal(chapter.text.slice(entry.offset, entry.offset + blocks[expected[key]].text.length), blocks[expected[key]].text)
    }
    // TOC is sorted by reading position, keeping the nav order for equal offsets.
    assert.deepEqual(book.toc.slice(0, 5).map((entry) => entry.anchor), [undefined, 'para-1', 'para-2', 'inline-span', 'wrapper'])
    assert.deepEqual(book.toc.slice(-5).map((entry) => entry.anchor), ['code-inner', 'empty-before', 'a-id', 'a-name', 'xml-anchor'])
    assertBookInvariants(book)
  })

  it('reads CDATA sections as literal text and detects a role/id based toc nav', async () => {
    const cdataBody = `<h1 id="t">CDATA 测试</h1>
      <p>前文 <![CDATA[<b>不是标签</b> & 原样]]> 后文。</p>
      <pre><code><![CDATA[if (a < b && c > d) { return "x & y" }]]></code></pre>`
    const customNav = wrapXhtml(`<nav id="toc" role="doc-toc"><h1>目录</h1><ol><li><a href="text/c1.xhtml">CDATA 一节</a></li></ol></nav>`)
    const bytes = await buildSimpleEpub({
      title: 'CDATA 之书',
      chapters: [{ id: 'c1', href: 'text/c1.xhtml', body: cdataBody }],
      navXml: customNav,
    })
    const book = await load(bytes)
    assert.deepEqual(book.chapters[0].blocks.map((block) => [block.type, block.text]), [
      ['heading', 'CDATA 测试'],
      ['paragraph', '前文 <b>不是标签</b> & 原样 后文。'],
      ['code', 'if (a < b && c > d) { return "x & y" }'],
    ])
    assert.deepEqual(book.toc.map((entry) => [entry.title, entry.chapterIndex, entry.offset]), [['CDATA 一节', 0, 0]])
    assert.equal(book.chapters[0].title, 'CDATA 测试')
    assertBookInvariants(book)
  })
})

describe('createEpubBook — malformed input', () => {
  it('rejects data that is not a usable EPUB ZIP', async () => {
    await expectParseError(load(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])), 'random bytes')
    await expectParseError(load(new TextEncoder().encode('<html>not a zip</html>')), 'html text')
    await expectParseError(load(new Uint8Array(0)), 'empty bytes')
    await expectParseError(
      createEpubBook({ id: 'x', sourceName: 'bad.epub', data: 'not bytes' as unknown as Uint8Array, addedAt: 1 }),
      'string instead of Uint8Array',
    )
    await expectParseError(
      createEpubBook({ id: 'x', sourceName: 'bad.epub', data: undefined as unknown as Uint8Array, addedAt: 1 }),
      'undefined data',
    )
  })

  it('rejects a ZIP without container.xml, with a broken container or a missing OPF', async () => {
    await expectParseError(load(await zipEpub({ 'hello.txt': 'not an epub' })), 'no container.xml')
    await expectParseError(
      load(await zipEpub({ 'META-INF/container.xml': '<?xml version="1.0"?><container><rootfiles></rootfiles></container>' })),
      'container without rootfile',
    )
    await expectParseError(
      load(
        await zipEpub({
          'META-INF/container.xml': containerFor('OEBPS/does-not-exist.opf'),
          'OEBPS/other.opf': '<package/>',
        }),
      ),
      'rootfile points at a missing OPF',
    )
    await expectParseError(
      load(await buildSimpleEpub({ title: '缺 OPF', chapters: [{ id: 'c1', href: 'text/ch1.xhtml', body: '<h1>标题</h1><p>正文。</p>' }], omitOpf: true })),
      'OPF missing from archive',
    )
    await expectParseError(
      load(
        await zipEpub({
          'META-INF/container.xml': containerFor('OEBPS/content.opf'),
          'OEBPS/content.opf': '<?xml version="1.0"?><not-a-package><metadata/></not-a-package>',
        }),
      ),
      'OPF is not a package document',
    )
  })

  it('rejects OPF documents without a manifest, spine or usable spine items', async () => {
    const chapter = { id: 'c1', href: 'text/ch1.xhtml', body: '<h1>标题</h1><p>正文。</p>' }
    await expectParseError(
      load(
        await buildSimpleEpub({
          chapters: [chapter],
          opfXml: `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>无清单</dc:title></metadata><spine><itemref idref="c1"/></spine></package>`,
        }),
      ),
      'OPF without manifest',
    )
    await expectParseError(load(await buildSimpleEpub({ chapters: [chapter], manifestXml: '' })), 'empty manifest')
    await expectParseError(
      load(
        await buildSimpleEpub({
          chapters: [chapter],
          opfXml: `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>无书脊</dc:title></metadata><manifest><item id="c1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/></manifest></package>`,
        }),
      ),
      'OPF without spine',
    )
    await expectParseError(load(await buildSimpleEpub({ chapters: [chapter], spineXml: '' })), 'empty spine')
    await expectParseError(load(await buildSimpleEpub({ chapters: [chapter], spineOrder: ['missing-id'] })), 'spine references only unknown ids')
    // The spine item exists in the manifest but its file is absent from the ZIP.
    const withoutChapterFile = await JSZip.loadAsync(await buildSimpleEpub({ chapters: [chapter] }))
    withoutChapterFile.remove('OEBPS/text/ch1.xhtml')
    await expectParseError(load(await withoutChapterFile.generateAsync({ type: 'uint8array' })), 'spine document missing from archive')
  })

  it('rejects books whose spine documents contain no readable text', async () => {
    const empty = { id: 'c1', href: 'text/empty.xhtml', body: ' <script>var a = 1</script><style>p{color:red}</style><nav><ol><li><a href="x">导航</a></li></ol></nav><img src="a.png"/> ' }
    await expectParseError(load(await buildSimpleEpub({ chapters: [empty] })), 'only skipped elements')
    const noBody = { id: 'c1', href: 'text/nobody.xhtml', body: '' }
    await expectParseError(load(await buildSimpleEpub({ chapters: [noBody] })), 'empty body')
    await expectParseError(
      load(await buildSimpleEpub({ chapters: [{ id: 'c1', href: 'text/img.xhtml', body: '<figure><img src="cover.png"/></figure>' }] })),
      'image-only chapter',
    )
  })
})

function pngBytes(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(33)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  const view = new DataView(bytes.buffer)
  view.setUint32(8, 13)
  bytes.set([0x49, 0x48, 0x44, 0x52], 12)
  view.setUint32(16, width)
  view.setUint32(20, height)
  bytes.set([8, 6, 0, 0, 0], 24)
  return bytes
}

function jpegBytes(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(24)
  bytes.set([0xff, 0xd8, 0xff, 0xc0], 0)
  const view = new DataView(bytes.buffer)
  view.setUint16(4, 17)
  bytes[6] = 8
  view.setUint16(7, height)
  view.setUint16(9, width)
  return bytes
}

function gifBytes(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(13)
  bytes.set(Buffer.from('GIF89a', 'ascii'), 0)
  const view = new DataView(bytes.buffer)
  view.setUint16(6, width, true)
  view.setUint16(8, height, true)
  return bytes
}

function webpBytes(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(30)
  bytes.set(Buffer.from('RIFF', 'ascii'), 0)
  bytes.set(Buffer.from('WEBP', 'ascii'), 8)
  bytes.set(Buffer.from('VP8X', 'ascii'), 12)
  const w = width - 1
  const h = height - 1
  bytes[24] = w & 0xff
  bytes[25] = (w >> 8) & 0xff
  bytes[26] = (w >> 16) & 0xff
  bytes[27] = h & 0xff
  bytes[28] = (h >> 8) & 0xff
  bytes[29] = (h >> 16) & 0xff
  return bytes
}

describe('createEpubBook — rich content: image assets, MathML, tables and inline runs', () => {
  it('extracts referenced PNG/JPEG/GIF/WebP/SVG assets, dedupes them and backfills dimensions', async () => {
    const png = pngBytes(320, 200)
    const jpeg = jpegBytes(640, 480)
    const gif = gifBytes(3, 2)
    const webp = webpBytes(100, 50)
    const svg = new TextEncoder().encode(
      '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80" viewBox="0 0 120 80"><rect width="120" height="80" fill="#c33"/></svg>',
    )
    const body = `<h1>图片资产</h1>
      <p><img src="../images/picture.png" alt="一张图" title="风景"/></p>
      <p>前文 <img src="../images/photo.jpg" alt="照片"/> 后文</p>
      <figure><img src="inline.png" alt="内嵌图"/></figure>
      <p><img src="../images/picture.png" alt="再次出现"/></p>
      <p><img src="data:image/gif;base64,${Buffer.from(gif).toString('base64')}" alt="数据图"/></p>
      <p><svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 10 10"><image xlink:href="../images/vector.svg" alt="向量图" width="10" height="10"/></svg></p>
      <p><img src="../images/extension-only.webp" alt="扩展名图"/></p>
      <p>缺失图片前 <img src="../images/missing.png" alt="缺失说明"/> 缺失图片后</p>
      <p><img src="https://example.com/remote.png" alt="远端图片"/></p>`
    const bytes = await buildSimpleEpub({
      title: '富媒体之书',
      chapters: [{ id: 'c1', href: 'text/ch1.xhtml', title: '图片资产', body }],
      navEntries: [{ title: '图片资产', href: 'text/ch1.xhtml' }],
      extraManifest: [
        { id: 'img-png', href: 'images/picture.png', mediaType: 'image/png' },
        { id: 'img-jpeg', href: 'images/photo.jpg', mediaType: 'image/jpeg' },
        // Unsupported manifest media type: the extension decides.
        { id: 'img-inline', href: 'text/inline.png', mediaType: 'application/octet-stream' },
        { id: 'img-svg', href: 'images/vector.svg', mediaType: 'image/svg+xml' },
        // Declared but never referenced: must not be extracted.
        { id: 'img-unused', href: 'images/unused.png', mediaType: 'image/png' },
      ],
      extraFiles: {
        'OEBPS/images/picture.png': png,
        'OEBPS/images/photo.jpg': jpeg,
        'OEBPS/text/inline.png': png,
        'OEBPS/images/vector.svg': svg,
        // Not in the manifest: the .webp extension decides.
        'OEBPS/images/extension-only.webp': webp,
        'OEBPS/images/unused.png': png,
      },
    })
    const input: EpubBookInput = { id: 'rich-epub', sourceName: 'rich.epub', data: makeBytes(bytes), addedAt: 1700000000000 }
    const { book, assets } = await createEpubBookWithAssets(input)
    assert.equal(book.chapters.length, 1)
    const chapter = book.chapters[0]
    const expectedMeta = [
      { id: 'asset-1', mediaType: 'image/png', bytes: png.byteLength, width: 320, height: 200 },
      { id: 'asset-2', mediaType: 'image/jpeg', bytes: jpeg.byteLength, width: 640, height: 480 },
      { id: 'asset-3', mediaType: 'image/png', bytes: png.byteLength, width: 320, height: 200 },
      { id: 'asset-4', mediaType: 'image/gif', bytes: gif.byteLength, width: 3, height: 2 },
      { id: 'asset-5', mediaType: 'image/svg+xml', bytes: svg.byteLength, width: 120, height: 80 },
      { id: 'asset-6', mediaType: 'image/webp', bytes: webp.byteLength, width: 100, height: 50 },
    ]
    assert.deepEqual(
      assets.map((asset) => [asset.id, asset.mediaType, asset.width, asset.height, asset.data.byteLength]),
      [
        ['asset-1', 'image/png', 320, 200, png.byteLength],
        ['asset-2', 'image/jpeg', 640, 480, jpeg.byteLength],
        ['asset-3', 'image/png', 320, 200, png.byteLength],
        ['asset-4', 'image/gif', 3, 2, gif.byteLength],
        ['asset-5', 'image/svg+xml', 120, 80, svg.byteLength],
        ['asset-6', 'image/webp', 100, 50, webp.byteLength],
      ],
      'only referenced images become assets, deduped and renumbered in first-reference order',
    )
    assert.deepEqual(assets[0].data, png)
    assert.deepEqual(assets[1].data, jpeg)
    assert.deepEqual(assets[2].data, png)
    assert.deepEqual(assets[3].data, gif)
    assert.deepEqual(assets[4].data, svg)
    assert.deepEqual(assets[5].data, webp)
    assert.deepEqual(book.assets, expectedMeta, 'Book.assets holds metadata only (no bytes)')
    assert.equal(book.assets?.some((asset) => 'data' in asset), false)

    assert.deepEqual(chapter.blocks.map((block) => [block.type, block.text]), [
      ['heading', '图片资产'],
      ['image', '一张图'],
      ['paragraph', '前文 照片 后文'],
      ['image', '内嵌图'],
      ['image', '再次出现'],
      ['image', '数据图'],
      ['image', '向量图'],
      ['image', '扩展名图'],
      ['paragraph', '缺失图片前 缺失说明 缺失图片后'],
      ['paragraph', '远端图片'],
    ])
    // Block-level images carry the resolved asset id, title and intrinsic size.
    assert.deepEqual(chapter.blocks[1].image, {
      assetId: 'asset-1',
      alt: '一张图',
      title: '风景',
      width: 320,
      height: 200,
    })
    assert.deepEqual(chapter.blocks[3].image, { assetId: 'asset-3', alt: '内嵌图', width: 320, height: 200 })
    assert.deepEqual(chapter.blocks[4].image, { assetId: 'asset-1', alt: '再次出现', width: 320, height: 200 })
    assert.deepEqual(chapter.blocks[5].image, { assetId: 'asset-4', alt: '数据图', width: 3, height: 2 })
    assert.deepEqual(chapter.blocks[6].image, { assetId: 'asset-5', alt: '向量图', width: 120, height: 80 })
    assert.deepEqual(chapter.blocks[7].image, { assetId: 'asset-6', alt: '扩展名图', width: 100, height: 50 })
    // Inline image nodes are backfilled as well.
    const mixed = chapter.blocks[2]
    assert.deepEqual(mixed.inline?.map((node) => node.type), ['text', 'image', 'text'])
    const inlineImage = mixed.inline?.[1]
    assert.ok(inlineImage && inlineImage.type === 'image')
    assert.deepEqual(inlineImage.image, { assetId: 'asset-2', alt: '照片', width: 640, height: 480 })
    assert.equal(inlineImage.text, '照片')
    assert.deepEqual(mixed.inline?.map((node) => node.text).join(''), mixed.text)
    // A missing or external image without a usable asset degrades to its alt text.
    assert.equal(chapter.blocks[8].image, undefined)
    assert.equal(chapter.blocks[9].image, undefined)
    assert.equal(chapter.blocks[9].inline?.[0]?.type, 'text')
    assert.equal(chapter.title, '图片资产')
    assertBookInvariants(book)

    // The compatibility wrapper returns the exact same Book without assets bytes.
    const compat = await createEpubBook(input)
    assert.deepEqual(compat, book)
  })

  it('skips an over-limit image file, keeps its alt text and renumbers the surviving assets', async () => {
    const ok = pngBytes(20, 10)
    const huge = new Uint8Array(READER_LIMITS.maxAssetBytes + 1)
    huge.set(pngBytes(10, 10), 0)
    const body = `<h1>超限图</h1>
      <p><img src="../images/huge.png" alt="超限图片说明"/></p>
      <p>正常段落。</p>
      <p><img src="../images/ok.png" alt="正常图片"/></p>`
    const bytes = await buildSimpleEpub({
      title: '超限图测试',
      chapters: [{ id: 'c1', href: 'text/ch1.xhtml', title: '超限图', body }],
      navEntries: [{ title: '超限图', href: 'text/ch1.xhtml' }],
      extraManifest: [
        { id: 'img-huge', href: 'images/huge.png', mediaType: 'image/png' },
        { id: 'img-ok', href: 'images/ok.png', mediaType: 'image/png' },
      ],
      extraFiles: { 'OEBPS/images/huge.png': huge, 'OEBPS/images/ok.png': ok },
    })
    const { book, assets } = await createEpubBookWithAssets({
      id: 'limit-epub',
      sourceName: 'limit.epub',
      data: makeBytes(bytes),
      addedAt: 1700000000000,
    })
    assert.equal(assets.length, 1)
    assert.deepEqual(assets.map((asset) => [asset.id, asset.mediaType, asset.width, asset.height]), [['asset-1', 'image/png', 20, 10]])
    assert.deepEqual(book.assets, [{ id: 'asset-1', mediaType: 'image/png', bytes: ok.byteLength, width: 20, height: 10 }])
    const chapter = book.chapters[0]
    assert.deepEqual(chapter.blocks.map((block) => [block.type, block.text]), [
      ['heading', '超限图'],
      ['paragraph', '超限图片说明'],
      ['paragraph', '正常段落。'],
      ['image', '正常图片'],
    ])
    assert.equal(chapter.blocks[1].image, undefined)
    assert.deepEqual(chapter.blocks[3].image, { assetId: 'asset-1', alt: '正常图片', width: 20, height: 10 })
    assertBookInvariants(book)
  })

  it('maps MathML to inline math nodes and display math blocks with a sanitized tree', async () => {
    const body = `<h1>公式章</h1>
      <p>行内公式 <math xmlns="http://www.w3.org/1998/Math/MathML"><semantics><mfrac><mi>a</mi><mi>b</mi></mfrac><annotation encoding="application/x-tex">\\frac{a}{b}</annotation></semantics></math> 结束。</p>
      <math xmlns="http://www.w3.org/1998/Math/MathML" display="block"><mrow><mi>E</mi><mo>=</mo><mi>m</mi><msup><mi>c</mi><mn>2</mn></msup></mrow><annotation encoding="application/x-tex">E=mc^2</annotation></math>
      <p><math xmlns="http://www.w3.org/1998/Math/MathML" display="block"><mi>x</mi><mo>+</mo><mi>y</mi></math></p>
      <p>纯文字段落。</p>`
    const bytes = await buildSimpleEpub({
      title: '公式之书',
      chapters: [{ id: 'c1', href: 'text/ch1.xhtml', title: '公式章', body }],
      navEntries: [{ title: '公式章', href: 'text/ch1.xhtml' }],
    })
    const book = await load(bytes)
    const chapter = book.chapters[0]
    assert.deepEqual(chapter.blocks.map((block) => block.type), ['heading', 'paragraph', 'math', 'math', 'paragraph'])

    const inlineBlock = chapter.blocks[1]
    assert.equal(inlineBlock.text, '行内公式 \\frac{a}{b} 结束。')
    const inlineMath = inlineBlock.inline?.find((node) => node.type === 'math')
    assert.ok(inlineMath && inlineMath.type === 'math')
    assert.equal(inlineMath.text, '\\frac{a}{b}')
    assert.equal(inlineMath.math.format, 'mathml')
    assert.equal(inlineMath.math.display, false)
    assert.equal(inlineMath.math.source, '\\frac{a}{b}')
    assert.equal(inlineMath.math.tree?.type, 'math')
    assert.equal(inlineMath.math.tree?.children?.[0] && typeof inlineMath.math.tree.children[0] === 'object' && inlineMath.math.tree.children[0].type, 'mfrac')
    assert.equal(JSON.stringify(inlineMath.math.tree).includes('annotation'), false, 'annotation (TeX source) is not part of the rendered tree')
    assert.deepEqual(inlineBlock.inline?.map((node) => node.text).join(''), inlineBlock.text)

    const display = chapter.blocks[2]
    assert.equal(display.text, 'E=mc^2')
    assert.equal(display.inline, undefined)
    assert.equal(display.math?.format, 'mathml')
    assert.equal(display.math?.display, true)
    assert.equal(display.math?.source, 'E=mc^2')
    assert.equal(display.math?.tree?.type, 'math')
    const row = display.math?.tree?.children?.[0]
    assert.ok(row && typeof row === 'object' && row.type === 'mrow')
    assert.ok((row.children ?? []).length > 0)

    const paragraphDisplay = chapter.blocks[3]
    assert.equal(paragraphDisplay.text, 'x+y')
    assert.equal(paragraphDisplay.math?.display, true)
    assert.equal(paragraphDisplay.math?.format, 'mathml')
    assert.equal(paragraphDisplay.math?.tree?.type, 'math')
    assert.equal(paragraphDisplay.inline, undefined, 'a display-only paragraph is promoted to a math block')
    assert.ok(chapter.text.includes('E=mc^2'))
    assert.ok(chapter.text.includes('x+y'))
    assertBookInvariants(book)
  })

  it('emits table blocks, typed inline runs and nested list markers', async () => {
    const body = `<h1>排版测试</h1>
      <table>
        <thead><tr><th>列一</th><th>列二</th></tr></thead>
        <tbody>
          <tr><td>甲</td><td><strong>乙</strong></td></tr>
          <tr><td colspan="2">合并单元格文字</td></tr>
        </tbody>
      </table>
      <table><tr><td>无表头甲</td><td>无表头乙</td></tr></table>
      <table><thead><tr><th>表头一</th></tr><tr><th>表头二</th></tr></thead><tbody><tr><td>数据</td></tr></tbody></table>
      <p>排版：<strong>粗体</strong>、<em>斜体</em>、<code>代码</code>、<del>删除</del>、<sup>上标</sup>、<sub>下标</sub>、<a href="https://example.com/x">链接文字</a>。</p>
      <p>外部链接后文字</p>
      <ul><li>项目甲<ul><li>子项乙<ol start="3"><li>孙项丙</li></ol></li></ul></li><li>项目丁</li></ul>
      <ol start="2"><li>编号二</li><li>编号三</li></ol>`
    const bytes = await buildSimpleEpub({
      title: '排版之书',
      chapters: [{ id: 'c1', href: 'text/ch1.xhtml', title: '排版测试', body }],
      navEntries: [{ title: '排版测试', href: 'text/ch1.xhtml' }],
    })
    const book = await load(bytes)
    const chapter = book.chapters[0]
    assert.deepEqual(chapter.blocks.map((block) => [block.type, block.text]), [
      ['heading', '排版测试'],
      ['table', '列一 列二 甲 乙 合并单元格文字'],
      ['table', '无表头甲 无表头乙'],
      ['table', '表头一 表头二 数据'],
      ['paragraph', '排版：粗体、斜体、代码、删除、上标、下标、链接文字。'],
      ['paragraph', '外部链接后文字'],
      ['list-item', '项目甲'],
      ['list-item', '子项乙'],
      ['list-item', '孙项丙'],
      ['list-item', '项目丁'],
      ['list-item', '编号二'],
      ['list-item', '编号三'],
    ])
    const [tableA, tableB, tableC] = [chapter.blocks[1], chapter.blocks[2], chapter.blocks[3]]
    assert.deepEqual(tableA.table, {
      rows: [['列一', '列二'], ['甲', '乙'], ['合并单元格文字']],
      headerRows: 1,
    })
    assert.equal(tableA.inline, undefined)
    assert.deepEqual(tableB.table, { rows: [['无表头甲', '无表头乙']], headerRows: 1 })
    assert.deepEqual(tableC.table, { rows: [['表头一'], ['表头二'], ['数据']], headerRows: 2 })

    const inlineBlock = chapter.blocks[4]
    assert.deepEqual(inlineBlock.inline?.map((node) => node.text).join(''), inlineBlock.text)
    const findRun = (text: string) => {
      const run = inlineBlock.inline?.find((node) => node.type === 'text' && node.text === text)
      if (!run || run.type !== 'text') throw new Error(`missing text run: ${text}`)
      return run
    }
    assert.deepEqual(findRun('粗体').marks, ['strong'])
    assert.deepEqual(findRun('斜体').marks, ['emphasis'])
    assert.deepEqual(findRun('代码').marks, ['code'])
    assert.deepEqual(findRun('删除').marks, ['del'])
    assert.deepEqual(findRun('上标').marks, ['sup'])
    assert.deepEqual(findRun('下标').marks, ['sub'])
    const linkRun = findRun('链接文字')
    assert.deepEqual(linkRun.marks, ['link'])
    assert.equal(linkRun.href, 'https://example.com/x')
    assert.deepEqual(findRun('排版：').marks, undefined)
    assert.equal(chapter.blocks[5].inline?.[0]?.type, 'text')

    assert.deepEqual(
      chapter.blocks.slice(6).map((block) => [block.text, block.list]),
      [
        ['项目甲', { ordered: false, depth: 1, marker: '•' }],
        ['子项乙', { ordered: false, depth: 2, marker: '•' }],
        ['孙项丙', { ordered: true, depth: 3, marker: '3.' }],
        ['项目丁', { ordered: false, depth: 1, marker: '•' }],
        ['编号二', { ordered: true, depth: 1, marker: '2.' }],
        ['编号三', { ordered: true, depth: 1, marker: '3.' }],
      ],
    )
    assertBookInvariants(book)
  })
})
