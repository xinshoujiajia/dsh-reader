import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ReaderError,
  createMarkdownBook,
  createMarkdownBookWithAssets,
  getPage,
  paginateChapters,
  resolveLocation,
  summarizeBook,
} from '../../src/core/index.ts'
import type { MarkdownBookInput } from '../../src/core/index.ts'
import { assertBookInvariants, sumChapterChars } from './helpers/invariants.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const sampleMarkdown = fs.readFileSync(path.resolve(here, '../../fixtures/sample.md'), 'utf8')
const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='

function make(
  markdown: string,
  extra: Partial<MarkdownBookInput> = {},
  options?: { charsPerPage?: number },
) {
  return createMarkdownBook(
    { id: 'test-md', sourceName: 'notes.md', markdown, addedAt: 1700000000000, ...extra },
    options,
  )
}

describe('createMarkdownBook — fixtures/sample.md', () => {
  const book = make(sampleMarkdown, { id: 'sample-md', sourceName: 'sample.md' })

  it('keeps the supplied identity and derives book metadata', () => {
    assert.equal(book.schemaVersion, 1)
    assert.equal(book.id, 'sample-md')
    assert.equal(book.sourceName, 'sample.md')
    assert.equal(book.addedAt, 1700000000000)
    assert.equal(book.format, 'markdown')
    assert.equal(book.title, '在页边思考', 'the first H1 becomes the title when input.title is absent')
    assert.equal('author' in book, false)
    assert.equal(book.totalChars, sumChapterChars(book))
    assert.ok(book.totalChars > 8000, `sample plain text should exceed 8000 chars, got ${book.totalChars}`)
    assert.ok(sampleMarkdown.length > 8000)
    const summary = summarizeBook(book)
    assert.deepEqual(summary, {
      id: 'sample-md',
      title: '在页边思考',
      format: 'markdown',
      sourceName: 'sample.md',
      addedAt: 1700000000000,
      chapterCount: 9,
      pageCount: book.pages.length,
      totalChars: book.totalChars,
    })
    assert.equal('author' in summary, false)
  })

  it('opens a chapter for the H1 and each of the eight H2 sections', () => {
    assert.equal(book.chapters.length, 9)
    assert.deepEqual(
      book.chapters.map((chapter) => chapter.title),
      [
        '在页边思考',
        '一、页边不是空白',
        '二、慢读的技艺',
        '三、疑问比摘要更重要',
        '四、与 AI 共读的三种姿势',
        '五、把想法钉在原文上',
        '六、重读与遗忘',
        '七、一次共读的实践',
        '八、结语：把书读成自己的',
      ],
    )
    for (const chapter of book.chapters) {
      assert.equal(chapter.href, 'sample.md', 'markdown chapters point at their source name')
      assert.equal(chapter.blocks[0].type, 'heading', 'each chapter starts with the heading that opened it')
      assert.equal(chapter.blocks[0].text, chapter.title)
      assert.equal(chapter.id, `sec-${chapter.index}`)
    }
    assert.equal(book.chapters[0].blocks[0].level, 1)
    for (const chapter of book.chapters.slice(1)) assert.equal(chapter.blocks[0].level, 2)
  })

  it('exposes H1/H2/H3 headings as a nested TOC in reading order', () => {
    assert.deepEqual(
      book.toc.map((entry) => entry.title),
      [
        '在页边思考',
        '一、页边不是空白',
        '页边的三种写法',
        '二、慢读的技艺',
        '三、疑问比摘要更重要',
        '好问题的三个特征',
        '四、与 AI 共读的三种姿势',
        '姿势一：让它做书记员',
        '姿势二：让它做陪练',
        '姿势三：让它做反对者',
        '五、把想法钉在原文上',
        '六、重读与遗忘',
        '重读的路线',
        '七、一次共读的实践',
        '八、结语：把书读成自己的',
        '今晚就可以开始的三件小事',
      ],
    )
    assert.deepEqual(
      book.toc.map((entry) => entry.level),
      [1, 2, 3, 2, 2, 3, 2, 3, 3, 3, 2, 2, 3, 2, 2, 3],
    )
    assert.deepEqual(
      book.toc.map((entry) => entry.chapterIndex),
      [0, 1, 1, 2, 3, 3, 4, 4, 4, 4, 5, 6, 6, 7, 8, 8],
    )
    for (const entry of book.toc) {
      const chapter = book.chapters[entry.chapterIndex]
      assert.equal(chapter.text.slice(entry.offset, entry.offset + entry.title.length), entry.title, 'offset points at the heading text')
      assert.equal(entry.pageIndex, resolveLocation(book, { tocId: entry.id }).pageIndex)
      const page = getPage(book, entry.pageIndex)
      assert.equal(page.chapterIndex, entry.chapterIndex)
    }
    const headingIds = book.toc.map((entry) => entry.anchor)
    for (const id of headingIds) assert.ok(typeof id === 'string' && id.length > 0)
    assert.equal(new Set(headingIds).size, headingIds.length, 'generated heading anchors are unique')
    // Chapter openings sit at offset 0; sub-headings sit later in the chapter.
    for (const entry of book.toc) {
      if (entry.chapterIndex === 0 || entry.title === book.chapters[entry.chapterIndex].title) assert.equal(entry.offset, 0)
    }
    const sub = book.toc.find((entry) => entry.title === '页边的三种写法')
    assert.ok(sub)
    assert.ok(sub.offset > 0)
    assert.equal(book.chapters[1].text.slice(sub.offset).startsWith('页边的三种写法'), true)
  })

  it('maps block types and keeps plain text free of Markdown syntax', () => {
    const chapter1 = book.chapters[1]
    assert.equal(chapter1.blocks[0].type, 'heading')
    assert.equal(chapter1.blocks[0].level, 2)
    assert.equal(chapter1.blocks[1].type, 'paragraph')
    const types = new Set(chapter1.blocks.map((block) => block.type))
    assert.deepEqual([...types].sort(), ['heading', 'list-item', 'paragraph', 'quote'])

    const quote = chapter1.blocks.find((block) => block.type === 'quote')
    assert.ok(quote)
    assert.equal(quote.text, '读书而不加批注，犹如旅行而不带相机：并非毫无收获，只是多年以后，你很难向自己证明，那些风景真的从你眼前经过。')
    const bullets = chapter1.blocks.filter((block) => block.type === 'list-item')
    assert.deepEqual(bullets.slice(0, 3).map((block) => block.text.slice(0, 4)), ['复述：合', '质疑：找', '联结：写'])
    assert.equal(bullets[0].text.includes('**'), false)

    const chapter0 = book.chapters[0]
    assert.ok(chapter0.text.includes('把阅读与思考重新缝合起来'), 'bold markers are stripped but text is kept')

    for (const chapter of book.chapters) {
      for (const block of chapter.blocks) {
        if (block.type === 'code') continue
        assert.equal(block.text.includes('**'), false, `bold marker leaked in ch${chapter.index}`)
        assert.equal(block.text.includes('```'), false)
        assert.equal(block.text.includes(']('), false)
        assert.equal(/^#{1,6}\s/.test(block.text), false)
        assert.equal(block.text.includes('\n'), false)
      }
    }

    // H3 headings stay inside their H2 chapter.
    assert.equal(chapter1.blocks.some((block) => block.type === 'heading' && block.level === 3 && block.text === '页边的三种写法'), true)
    assert.equal(book.chapters[1].blocks.filter((block) => block.type === 'heading' && block.level === 2).length, 1)

    // Nested list items each get their own block; parent text does not absorb children.
    const chapter8 = book.chapters[8]
    const steps = chapter8.blocks.filter((block) => block.type === 'list-item')
    assert.equal(steps.length, 3)
    assert.equal(steps[0].text, '选一本薄薄的书，只读第一章，在页边留下至少三处笔迹。')
    assert.equal(steps[1].text, '从今天的阅读里挑出一句原文，完整地摘录下来，并写下你的第一反应。')
    assert.equal(steps[2].text, '带着一个还没有答案的问题入睡，明天醒来时，看看它是否还在。')
  })

  it('preserves fenced code blocks with internal newlines and strips only the fence', () => {
    const chapter5 = book.chapters[5]
    const code = chapter5.blocks.filter((block) => block.type === 'code')
    assert.equal(code.length, 1)
    assert.equal(
      code[0].text,
      [
        '【原文】',
        '“页边最重要的品质不是深刻，而是真实。”',
        '',
        '【出处】',
        '第二章 · 慢读的技艺（约第 3 页）',
        '',
        '【我的回应】',
        '真实意味着允许自己写下不成熟的疑问。',
        '下周重读时，看看这个问号有没有变成别的形状。',
      ].join('\n'),
    )
    assert.equal(code[0].text.includes('```'), false)
    assert.equal(chapter5.text.includes(code[0].text), true)
  })

  it('satisfies every structural invariant at several page budgets', () => {
    assertBookInvariants(book, { charsPerPage: 1100 })
    for (const charsPerPage of [60, 120, 240, 500, 1100, 2000]) {
      const paginated = make(sampleMarkdown, { id: `sample-${charsPerPage}`, sourceName: 'sample.md' }, { charsPerPage })
      assertBookInvariants(paginated, { charsPerPage })
      assert.equal(paginated.chapters.length, book.chapters.length)
      assert.equal(paginated.totalChars, book.totalChars)
      assert.equal(paginated.toc.length, book.toc.length)
      assert.ok(paginated.pages.length >= book.chapters.length)
      if (charsPerPage <= 500) assert.ok(paginated.pages.length > book.pages.length, 'smaller budgets produce more pages')
      // TOC targets survive re-pagination.
      for (let i = 0; i < paginated.toc.length; i++) {
        assert.equal(paginated.toc[i].offset, book.toc[i].offset)
        const page = paginated.pages[paginated.toc[i].pageIndex]
        assert.equal(page.chapterIndex, paginated.toc[i].chapterIndex)
        assert.ok(paginated.toc[i].offset >= page.startOffset && paginated.toc[i].offset < page.endOffset)
      }
    }
  })

  it('turns raw markdown headings into working navigation targets', () => {
    for (const entry of book.toc) {
      const location = resolveLocation(book, { tocId: entry.id })
      assert.equal(location.chapterIndex, entry.chapterIndex)
      assert.equal(location.offset, entry.offset)
      const page = getPage(book, location.pageIndex)
      const local = entry.offset - page.startOffset
      if (entry.offset < page.endOffset) {
        assert.equal(page.text.slice(local, local + entry.title.length), entry.title)
        const segment = page.segments.find((s) => s.chapterOffset <= entry.offset && entry.offset < s.chapterOffset + (s.end - s.start))
        assert.ok(segment, 'the heading starts inside a page segment')
        assert.equal(segment.chapterOffset, entry.offset, 'a heading starts its own segment')
      }
    }
  })
})

describe('createMarkdownBook — headings, chapters and title rules', () => {
  it('lets input.title override the H1 book title without renaming the chapter', () => {
    const book = make(sampleMarkdown, { title: '  我的阅读笔记  ' })
    assert.equal(book.title, '我的阅读笔记')
    assert.equal(book.chapters[0].title, '在页边思考')
    assert.ok(book.toc.some((entry) => entry.title === '在页边思考' && entry.chapterIndex === 0))
  })

  it('uses the first H1 as book title and a flat top-level TOC for H2-only books', () => {
    const book = make('# not a heading\n\n## 第一章 出发\n\n正文。\n\n## 第二章 抵达\n\n更多正文。\n')
    assert.equal(book.title, 'not a heading')
    assert.deepEqual(book.chapters.map((chapter) => chapter.title), ['not a heading', '第一章 出发', '第二章 抵达'])
    assert.deepEqual(book.toc.map((entry) => entry.level), [1, 2, 2])
    const book2 = make('## 第一章 出发\n\n正文。\n\n## 第二章 抵达\n\n更多正文。\n')
    assert.equal(book2.title, '第一章 出发', 'without any H1 the first chapter title names the book')
    assert.deepEqual(book2.chapters.map((chapter) => chapter.title), ['第一章 出发', '第二章 抵达'])
    assert.deepEqual(book2.toc.map((entry) => entry.level), [1, 1], 'H2-only documents get a flat top-level TOC')
    assert.equal(book2.toc[0].offset, 0)
    assert.equal(book2.toc[0].pageIndex, 0)
  })

  it('creates a 引子 preface chapter for content before the first H1/H2', () => {
    const book = make('卷首的一段话，**加粗** 的序言。\n\n第二段序言。\n\n# 正式标题\n\n开篇正文。\n\n## 小节一\n\n小节正文。\n\n### 小节一的子目\n\n子目正文。\n\n## 小节二\n\n最后的正文。\n')
    assert.equal(book.title, '正式标题')
    assert.deepEqual(book.chapters.map((chapter) => chapter.title), ['引子', '正式标题', '小节一', '小节二'])
    assert.deepEqual(book.chapters[0].blocks.map((b) => b.type), ['paragraph', 'paragraph'])
    assert.equal(book.chapters[0].text, '卷首的一段话，加粗 的序言。\n\n第二段序言。')
    assert.equal(book.toc[0].title, '引子')
    assert.equal(book.toc[0].chapterIndex, 0)
    assert.equal(book.toc[0].offset, 0)
    assert.equal(book.toc[0].level, 1)
    assert.equal(book.toc[0].pageIndex, 0)
    const sub = book.toc.find((entry) => entry.title === '小节一的子目')
    assert.ok(sub)
    assert.equal(sub.chapterIndex, 2)
    assert.equal(sub.level, 3, 'shallowest heading (H1) is level 1, so H2 is 2 and H3 is 3')
    assert.equal(book.chapters[2].text.slice(sub.offset).startsWith('小节一的子目'), true)
    assertBookInvariants(book)
  })

  it('uses one 正文 chapter when the document has no H1/H2 at all', () => {
    const book = make('开头一段正文。\n\n### 只有三级标题\n\n下面的内容。\n\n#### 四级标题\n\n更多内容。\n\n##### 五级标题\n\n内容甲。\n\n###### 六级标题\n\n内容乙。\n')
    assert.equal(book.title, '正文')
    assert.equal(book.chapters.length, 1)
    assert.equal(book.chapters[0].title, '正文')
    assert.deepEqual(
      book.chapters[0].blocks.map((b) => [b.type, b.level ?? null]),
      [['paragraph', null], ['heading', 3], ['paragraph', null], ['heading', 4], ['paragraph', null], ['heading', 5], ['paragraph', null], ['heading', 6], ['paragraph', null]],
    )
    assert.deepEqual(
      book.toc.map((entry) => [entry.title, entry.level]),
      [['只有三级标题', 1], ['四级标题', 2], ['五级标题', 3], ['六级标题', 4]],
    )
    for (const entry of book.toc) {
      assert.equal(entry.chapterIndex, 0)
      assert.equal(book.chapters[0].text.slice(entry.offset, entry.offset + entry.title.length), entry.title)
      assert.equal(entry.pageIndex, 0)
    }
    assertBookInvariants(book)
  })

  it('gives heading-less single-chapter books a synthetic TOC entry', () => {
    const book = make('只是一段普通的正文，没有任何标题。\n\n还有第二段。\n')
    assert.equal(book.title, '正文')
    assert.equal(book.chapters.length, 1)
    assert.equal(book.toc.length, 1)
    assert.equal(book.toc[0].title, '正文')
    assert.equal(book.toc[0].level, 1)
    assert.equal(book.toc[0].chapterIndex, 0)
    assert.equal(book.toc[0].offset, 0)
    assert.equal(book.toc[0].pageIndex, 0)
    assertBookInvariants(book)
  })

  it('keeps heading-only chapters and gives each chapter at least one TOC entry', () => {
    const book = make('# 书名\n\n## 第一章 开始\n\n正文一。\n\n## 第二章 继续\n\n正文二。\n')
    assert.equal(book.title, '书名')
    assert.deepEqual(book.chapters.map((chapter) => chapter.title), ['书名', '第一章 开始', '第二章 继续'])
    assert.deepEqual(book.chapters[0].blocks.map((b) => b.text), ['书名'])
    assert.deepEqual(book.toc.map((entry) => [entry.title, entry.level, entry.chapterIndex, entry.offset]), [
      ['书名', 1, 0, 0],
      ['第一章 开始', 2, 1, 0],
      ['第二章 继续', 2, 2, 0],
    ])
    for (let ci = 0; ci < book.chapters.length; ci++) {
      assert.ok(book.toc.some((entry) => entry.chapterIndex === ci))
    }
    const pageOfChapter1 = resolveLocation(book, { chapterIndex: 1 })
    assert.equal(book.pages[pageOfChapter1.pageIndex].chapterIndex, 1)
    assertBookInvariants(book)
  })

  it('turns an empty or whitespace-only document into a readable placeholder book', () => {
    for (const source of ['', '   \n\n\t  \n']) {
      const book = make(source)
      assert.equal(book.title, '正文')
      assert.equal(book.chapters.length, 1)
      assert.equal(book.chapters[0].title, '正文')
      assert.equal(book.chapters[0].blocks.length, 1)
      assert.equal(book.chapters[0].blocks[0].type, 'paragraph')
      assert.ok(book.chapters[0].blocks[0].text.length > 0)
      assert.equal(book.pages.length, 1)
      assert.equal(book.pages[0].text, book.chapters[0].text)
      assert.equal(book.toc.length, 1)
      assert.equal(book.toc[0].title, '正文')
      assert.equal(book.toc[0].pageIndex, 0)
      assertBookInvariants(book)
      const titled = make(source, { title: '空白之书' })
      assert.equal(titled.title, '空白之书')
    }
  })

  it('assigns stable, unique ids and anchors across repeated parses', () => {
    const a = make(sampleMarkdown)
    const b = make(sampleMarkdown)
    assert.deepEqual(a, b)
    const repeated = make('# 书名\n\n## 重复\n\n甲。\n\n## 重复\n\n乙。\n\n## 重复\n\n丙。\n')
    const anchors = repeated.toc.map((entry) => entry.anchor)
    assert.deepEqual(anchors, ['书名', '重复', '重复-2', '重复-3'])
    assert.equal(new Set(repeated.toc.map((entry) => entry.id)).size, 4)
  })
})

describe('createMarkdownBook — inline text and block mapping', () => {
  it('strips inline markup, keeps code/link/alt/escaped text and joins soft breaks', () => {
    const source = [
      '# 标题 **加粗** 与 `代码`',
      '',
      '段落有 **粗体**、*斜体*、~~删除线~~、`行内代码`、[链接文字](https://example.com/a_b) 和 ![图片说明](pic.png)。',
      '同一段的第二行 &amp; 实体和 \\*转义星号\\*。',
      '',
      '> 引用第一段',
      '>',
      '> 引用第二段',
      '',
      '- 父项 **甲**',
      '  - 子项 乙',
      '    - 孙项 丙',
      '- 父项 丁',
      '',
      '1. 第一步',
      '2. 第二步',
      '',
      '```js',
      'const a = 1  ',
      '// 保留 # 与 ** 与 <标签>',
      '',
      'console.log(a)',
      '```',
      '',
      '    indented line 1',
      '    indented line 2',
      '',
      '| 列一 | 列二 |',
      '| --- | --- |',
      '| 甲 | 乙 |',
      '',
      '---',
      '',
      '结尾段落。',
    ].join('\n')
    const book = make(source)
    assert.equal(book.title, '标题 加粗 与 代码')
    assert.equal(book.chapters.length, 1)
    assert.deepEqual(book.chapters[0].blocks.map((block) => [block.type, block.level ?? 0, block.text]), [
      ['heading', 1, '标题 加粗 与 代码'],
      ['paragraph', 0, '段落有 粗体、斜体、删除线、行内代码、链接文字 和 图片说明。 同一段的第二行 & 实体和 *转义星号*。'],
      ['quote', 0, '引用第一段'],
      ['quote', 0, '引用第二段'],
      ['list-item', 0, '父项 甲'],
      ['list-item', 0, '子项 乙'],
      ['list-item', 0, '孙项 丙'],
      ['list-item', 0, '父项 丁'],
      ['list-item', 0, '第一步'],
      ['list-item', 0, '第二步'],
      ['code', 0, 'const a = 1\n// 保留 # 与 ** 与 <标签>\n\nconsole.log(a)'],
      ['code', 0, 'indented line 1\nindented line 2'],
      ['table', 0, '列一 列二 甲 乙'],
      ['paragraph', 0, '结尾段落。'],
    ])
    const table = book.chapters[0].blocks.find((block) => block.type === 'table')
    assert.ok(table)
    assert.deepEqual(table.table, { rows: [['列一', '列二'], ['甲', '乙']], headerRows: 1 })
    assert.equal(table.inline, undefined)
    assert.deepEqual(book.toc.map((entry) => [entry.title, entry.level, entry.offset]), [['标题 加粗 与 代码', 1, 0]])
    assertBookInvariants(book)
  })

  it('emits one list-item per <li>, keeps nested items separate and handles loose lists', () => {
    const source = [
      '- 第一段文字',
      '',
      '  第二段文字',
      '',
      '  > 引用在列表内',
      '',
      '  ```text',
      '  code in list',
      '  ```',
      '',
      '  - 内层甲',
      '- 另一项',
      '',
      '> 外层引用',
      '>',
      '> > 嵌套引用',
      '>',
      '> - 引用中的列表项',
      '',
      '### 只有 H3 的标题',
      '',
      '#### H4 子标题',
    ].join('\n')
    const book = make(source)
    assert.equal(book.title, '正文')
    assert.deepEqual(book.chapters[0].blocks.map((block) => [block.type, block.level ?? 0, block.text]), [
      ['list-item', 0, '第一段文字 第二段文字'],
      ['quote', 0, '引用在列表内'],
      ['code', 0, 'code in list'],
      ['list-item', 0, '内层甲'],
      ['list-item', 0, '另一项'],
      ['quote', 0, '外层引用'],
      ['quote', 0, '嵌套引用'],
      ['quote', 0, '引用中的列表项'],
      ['heading', 3, '只有 H3 的标题'],
      ['heading', 4, 'H4 子标题'],
    ])
    const chapter = book.chapters[0]
    assert.equal(chapter.text.split('内层甲').length - 1, 1, 'nested item text is not duplicated in its parent')
    assert.equal(chapter.text.split('第二段文字').length - 1, 1)
    assert.deepEqual(book.toc.map((entry) => [entry.title, entry.level]), [['只有 H3 的标题', 1], ['H4 子标题', 2]])
    assert.equal(book.toc[0].offset, chapter.text.indexOf('只有 H3 的标题'))
    assert.ok(book.toc[1].offset > book.toc[0].offset)
    assertBookInvariants(book)
  })

  it('normalises line endings in code and prose', () => {
    const book = make('## 章\r\n\r\n正文一\r\n续行。\r\n\r\n```\r\nline one  \r\nline two\t\r\n```\r\n')
    const chapter = book.chapters[0]
    assert.equal(chapter.blocks[1].text, '正文一 续行。')
    assert.equal(chapter.blocks[2].text, 'line one\nline two')
    assert.equal(chapter.text.includes('\r'), false)
    assertBookInvariants(book)
  })

  it('turns raw HTML into plain text: inline tags vanish, block text is kept, scripts/styles never leak', () => {
    const source = [
      '## 原始 HTML',
      '',
      '段落里的 <span style="color:red">红色文字</span> 和 <b>加粗</b> 与 <br> 换行，以及 <!-- 隐藏注释 --> 后的文字。',
      '',
      '<div class="note">',
      '  <p>HTML 块第一段 &amp; 实体&nbsp;空格。</p>',
      '  <p>HTML 块第二段。</p>',
      '  <script>var leak = "SECRET_HTML_SCRIPT"</script>',
      '  <style>.x { color: red; }</style>',
      '</div>',
      '',
      '<table><tr><td>单元格甲</td><td>单元格乙</td></tr></table>',
      '',
      '普通 *斜体* 继续。',
    ].join('\n')
    const book = make(source)
    assert.deepEqual(book.chapters[0].blocks.map((block) => [block.type, block.text]), [
      ['heading', '原始 HTML'],
      ['paragraph', '段落里的 红色文字 和 加粗 与 换行，以及 后的文字。'],
      ['paragraph', 'HTML 块第一段 & 实体 空格。 HTML 块第二段。'],
      ['paragraph', '单元格甲 单元格乙'],
      ['paragraph', '普通 斜体 继续。'],
    ])
    assert.equal(book.chapters[0].text.includes('SECRET_HTML_SCRIPT'), false)
    assert.equal(book.chapters[0].text.includes('color: red'), false)
    assert.equal(/<\/?[a-z][^>]*>/i.test(book.chapters[0].text), false)
    assert.equal(book.chapters[0].text.includes('<!--'), false)
    assertBookInvariants(book)
  })
})

describe('createMarkdownBook — inline marks and rich nodes', () => {
  it('keeps strong/emphasis/code/del/link runs and link destinations as typed inline nodes', () => {
    const source = [
      '# 标题 **粗** 与 `码`',
      '',
      '段落 **粗体**、*斜体*、~~删除~~、`代码`、[链接](https://example.com/a_b) 与 ![说明](pic.png)。',
      '第二行 &amp; 实体和 \\*星\\*。',
      '',
      '***两者*** 以及 **粗 *斜* 体**。',
    ].join('\n')
    const book = make(source)
    assert.equal(book.title, '标题 粗 与 码')
    assert.equal(book.chapters.length, 1)
    const [heading, paragraph, mixed] = book.chapters[0].blocks
    assert.equal(heading.type, 'heading')
    assert.deepEqual(heading.inline, [
      { type: 'text', text: '标题' },
      { type: 'text', text: ' 粗', marks: ['strong'] },
      { type: 'text', text: ' 与' },
      { type: 'text', text: ' 码', marks: ['code'] },
    ])
    assert.equal(paragraph.text, '段落 粗体、斜体、删除、代码、链接 与 说明。 第二行 & 实体和 *星*。')
    assert.deepEqual(paragraph.inline, [
      { type: 'text', text: '段落' },
      { type: 'text', text: ' 粗体', marks: ['strong'] },
      { type: 'text', text: '、' },
      { type: 'text', text: '斜体', marks: ['emphasis'] },
      { type: 'text', text: '、' },
      { type: 'text', text: '删除', marks: ['del'] },
      { type: 'text', text: '、' },
      { type: 'text', text: '代码', marks: ['code'] },
      { type: 'text', text: '、' },
      { type: 'text', text: '链接', marks: ['link'], href: 'https://example.com/a_b' },
      { type: 'text', text: ' 与' },
      { type: 'text', text: ' 说明', marks: ['link'], href: 'pic.png' },
      { type: 'text', text: '。 第二行 & 实体和 *星*。' },
    ])
    assert.equal(mixed.text, '两者 以及 粗 斜 体。')
    assert.deepEqual(mixed.inline, [
      { type: 'text', text: '两者', marks: ['emphasis', 'strong'] },
      { type: 'text', text: ' 以及' },
      { type: 'text', text: ' 粗', marks: ['strong'] },
      { type: 'text', text: ' 斜', marks: ['strong', 'emphasis'] },
      { type: 'text', text: ' 体', marks: ['strong'] },
      { type: 'text', text: '。' },
    ])
    for (const block of book.chapters[0].blocks) {
      assert.ok(block.inline)
      assert.equal(block.inline.map((node) => node.text).join(''), block.text, 'inline text concatenation equals block.text')
    }
    assertBookInvariants(book)
  })

  it('carries link href together with nested strong/emphasis marks', () => {
    const book = make('[**粗链接**](https://example.com) 和 [*斜链接*](https://example.com/b)')
    const block = book.chapters[0].blocks[0]
    assert.equal(block.type, 'paragraph')
    assert.equal(block.text, '粗链接 和 斜链接')
    assert.deepEqual(block.inline, [
      { type: 'text', text: '粗链接', marks: ['link', 'strong'], href: 'https://example.com' },
      { type: 'text', text: ' 和' },
      { type: 'text', text: ' 斜链接', marks: ['link', 'emphasis'], href: 'https://example.com/b' },
    ])
    assertBookInvariants(book)
  })
})

describe('createMarkdownBook — math formulas', () => {
  it('projects inline $...$ with exactly one surrounding dollar on each side', () => {
    const book = make('行内 $a^2 + b_1 * c$ 与 $x$ 结束。')
    const paragraph = book.chapters[0].blocks[0]
    assert.equal(paragraph.type, 'paragraph')
    assert.equal(paragraph.text, '行内 $a^2 + b_1 * c$ 与 $x$ 结束。')
    assert.equal(paragraph.text.includes('$$'), false, 'no doubled dollar around inline math')
    assert.deepEqual(paragraph.inline, [
      { type: 'text', text: '行内 ' },
      { type: 'math', math: { format: 'tex', source: 'a^2 + b_1 * c', display: false }, text: '$a^2 + b_1 * c$' },
      { type: 'text', text: ' 与 ' },
      { type: 'math', math: { format: 'tex', source: 'x', display: false }, text: '$x$' },
      { type: 'text', text: ' 结束。' },
    ])
    assertBookInvariants(book)
  })

  it('extracts single-line $$x$$ and multi-line display formulas with only their body as source', () => {
    const book = make([
      '# 展示公式',
      '',
      '$$E=mc^2$$',
      '',
      '$$',
      'x+y',
      '$$',
      '',
      '$$',
      'a',
      '+b',
      '$$',
    ].join('\n'))
    const blocks = book.chapters[0].blocks
    assert.deepEqual(blocks.map((block) => block.type), ['heading', 'math', 'math', 'math'])
    const [single, multi, innerNewline] = blocks.slice(1)
    assert.deepEqual(single.math, { format: 'tex', source: 'E=mc^2', display: true })
    assert.equal(single.text, 'E=mc^2')
    assert.equal(single.inline, undefined)
    assert.deepEqual(multi.math, { format: 'tex', source: 'x+y', display: true })
    assert.equal(multi.text, 'x+y')
    assert.equal(multi.inline, undefined)
    assert.deepEqual(innerNewline.math, { format: 'tex', source: 'a\n+b', display: true })
    assert.equal(innerNewline.text, 'a +b', 'display projection collapses inner newlines')
    for (const block of blocks.slice(1)) {
      assert.equal(block.math?.source.includes('$$'), false, 'source never contains the closing delimiter')
      assert.equal(block.math?.source.startsWith('$$'), false)
    }
    assertBookInvariants(book)
  })

  it('does not parse dollars inside code spans, fenced/indented code and escaped \\$', () => {
    const source = [
      '# 不解析的美元符号',
      '',
      '代码 `$not math$` 和 ``$$not$$`` 不解析。',
      '',
      '```tex',
      '$$',
      'x^2 $y$',
      '$$',
      '```',
      '',
      '    indented $not math$',
      '',
      '价格 \\$5 和 \\$x\\$ 与 $x$ 对比，未闭合的 $ 以及 $5 和 $6 也不是公式。',
    ].join('\n')
    const book = make(source)
    const blocks = book.chapters[0].blocks
    assert.deepEqual(blocks.map((block) => block.type), ['heading', 'paragraph', 'code', 'code', 'paragraph'])
    const inlineCodeParagraph = blocks[1]
    assert.equal(inlineCodeParagraph.text, '代码 $not math$ 和 $$not$$ 不解析。')
    assert.deepEqual(inlineCodeParagraph.inline, [
      { type: 'text', text: '代码' },
      { type: 'text', text: ' $not math$', marks: ['code'] },
      { type: 'text', text: ' 和' },
      { type: 'text', text: ' $$not$$', marks: ['code'] },
      { type: 'text', text: ' 不解析。' },
    ])
    assert.equal(inlineCodeParagraph.inline?.some((node) => node.type === 'math'), false)
    assert.equal(blocks[2].type, 'code')
    assert.equal(blocks[2].text, '$$\nx^2 $y$\n$$')
    assert.equal(blocks[3].type, 'code')
    assert.equal(blocks[3].text, 'indented $not math$')
    const escaped = blocks[4]
    assert.equal(escaped.type, 'paragraph')
    assert.equal(escaped.text, '价格 $5 和 $x$ 与 $x$ 对比，未闭合的 $ 以及 $5 和 $6 也不是公式。')
    assert.deepEqual(escaped.inline, [
      { type: 'text', text: '价格 $5 和 $x$ 与 ' },
      { type: 'math', math: { format: 'tex', source: 'x', display: false }, text: '$x$' },
      { type: 'text', text: ' 对比，未闭合的 $ 以及 $5 和 $6 也不是公式。' },
    ])
    assert.deepEqual(
      escaped.inline?.filter((node) => node.type === 'math').map((node) => (node.type === 'math' ? node.math.source : undefined)),
      ['x'],
      'only the unescaped $x$ parses as math',
    )
    assertBookInvariants(book)
  })
})

describe('createMarkdownBook — data URI images and fallbacks', () => {
  const dataUri = `data:image/png;base64,${TINY_PNG_BASE64}`

  it('extracts data URI images into image blocks, inline image nodes and book.assets', () => {
    const source = [
      '# 图',
      '',
      `![小点](${dataUri})`,
      '',
      `前文 ![行内点](${dataUri}) 后文。`,
      '',
      `![重复](${dataUri})`,
      '',
      `![带标题](${dataUri} "标题文字")`,
    ].join('\n')
    const { book, assets } = createMarkdownBookWithAssets(
      { id: 'image-md', sourceName: 'pictures.md', markdown: source, addedAt: 1700000000000 },
    )
    const pngBytes = new Uint8Array(Buffer.from(TINY_PNG_BASE64, 'base64'))
    assert.equal(assets.length, 1, 'identical data URIs share one asset')
    assert.equal(assets[0].id, 'asset-1')
    assert.equal(assets[0].mediaType, 'image/png')
    assert.equal(assets[0].width, 1)
    assert.equal(assets[0].height, 1)
    assert.deepEqual(assets[0].data, pngBytes)
    assert.deepEqual(book.assets, [
      { id: 'asset-1', mediaType: 'image/png', bytes: pngBytes.byteLength, width: 1, height: 1 },
    ])
    assert.equal(JSON.stringify(book).includes('data:image/png;base64'), false, 'data URIs are not kept in Book JSON')

    const blocks = book.chapters[0].blocks
    assert.deepEqual(blocks.map((block) => [block.type, block.text]), [
      ['heading', '图'],
      ['image', '小点'],
      ['paragraph', '前文 行内点 后文。'],
      ['image', '重复'],
      ['image', '带标题'],
    ])
    assert.deepEqual(blocks[1].image, { assetId: 'asset-1', alt: '小点', width: 1, height: 1 })
    assert.equal(blocks[1].inline, undefined)
    assert.deepEqual(blocks[2].inline, [
      { type: 'text', text: '前文 ' },
      { type: 'image', image: { assetId: 'asset-1', alt: '行内点', width: 1, height: 1 }, text: '行内点' },
      { type: 'text', text: ' 后文。' },
    ])
    assert.deepEqual(blocks[3].image, { assetId: 'asset-1', alt: '重复', width: 1, height: 1 })
    assert.deepEqual(blocks[4].image, { assetId: 'asset-1', alt: '带标题', title: '标题文字', width: 1, height: 1 })
    assert.equal(blocks[4].text, '带标题')
    assertBookInvariants(book)
  })

  it('degrades external, relative and invalid data URI images to text without extracting assets', () => {
    const source = [
      '# 降级',
      '',
      '![外链图](https://example.com/a.png)',
      '',
      '![相对图](images/a.png)',
      '',
      '![坏数据图](data:image/png;base64,not-base64!!)',
    ].join('\n')
    const { book, assets } = createMarkdownBookWithAssets(
      { id: 'fallback-md', sourceName: 'fallback.md', markdown: source, addedAt: 1 },
    )
    assert.deepEqual(assets, [])
    assert.equal('assets' in book, false, 'a book without extracted images has no assets field')
    const blocks = book.chapters[0].blocks
    assert.deepEqual(blocks.map((block) => [block.type, block.text]), [
      ['heading', '降级'],
      ['paragraph', '外链图'],
      ['paragraph', '相对图'],
      ['paragraph', '坏数据图'],
    ])
    for (const block of blocks.slice(1)) {
      assert.equal(block.image, undefined)
      assert.equal(block.inline?.length, 1)
      const node = block.inline?.[0]
      assert.ok(node && node.type === 'text')
      assert.deepEqual(node.marks, ['link'])
    }
    const hrefOf = (block: (typeof blocks)[number]): string | undefined => {
      const node = block.inline?.[0]
      return node && node.type === 'text' ? node.href : undefined
    }
    assert.equal(hrefOf(blocks[1]), 'https://example.com/a.png')
    assert.equal(hrefOf(blocks[2]), 'images/a.png')
    assert.equal(hrefOf(blocks[3]), 'data:image/png;base64,not-base64!!')
    assertBookInvariants(book)
  })
})

describe('createMarkdownBook — tables', () => {
  it('emits one table block with rows, headerRows and a space-joined text projection', () => {
    const source = [
      '# 表',
      '',
      '| 左 | 中 | 右 |',
      '| :-- | :-: | --: |',
      '| **甲** | `乙` | [丙](https://e.com) |',
      '| 丁 | | 己 |',
      '',
      '| 单列 |',
      '| --- |',
      '| 值 |',
    ].join('\n')
    const book = make(source)
    const blocks = book.chapters[0].blocks
    assert.deepEqual(blocks.map((block) => block.type), ['heading', 'table', 'table'])
    const first = blocks[1]
    assert.equal(first.text, '左 中 右 甲 乙 丙 丁 己')
    assert.deepEqual(first.table, {
      rows: [
        ['左', '中', '右'],
        ['甲', '乙', '丙'],
        ['丁', '', '己'],
      ],
      headerRows: 1,
    })
    assert.equal(first.inline, undefined)
    const second = blocks[2]
    assert.equal(second.text, '单列 值')
    assert.deepEqual(second.table, { rows: [['单列'], ['值']], headerRows: 1 })
    assert.equal(second.inline, undefined)
    assertBookInvariants(book)
  })
})

describe('createMarkdownBook — list metadata', () => {
  it('keeps ordered/unordered markers and one-based nesting depth per list item', () => {
    const source = [
      '# 列表',
      '',
      '3. 第三',
      '4. 第四',
      '   - 子甲',
      '     1. 孙一',
      '   - 子乙',
      '5. 第五',
      '',
      '- 甲',
      '  - 乙',
      '    - 丙',
    ].join('\n')
    const book = make(source)
    const items = book.chapters[0].blocks.filter((block) => block.type === 'list-item')
    assert.deepEqual(
      items.map((block) => [block.text, block.list]),
      [
        ['第三', { ordered: true, depth: 1, marker: '3.' }],
        ['第四', { ordered: true, depth: 1, marker: '4.' }],
        ['子甲', { ordered: false, depth: 2, marker: '•' }],
        ['孙一', { ordered: true, depth: 3, marker: '1.' }],
        ['子乙', { ordered: false, depth: 2, marker: '•' }],
        ['第五', { ordered: true, depth: 1, marker: '5.' }],
        ['甲', { ordered: false, depth: 1, marker: '•' }],
        ['乙', { ordered: false, depth: 2, marker: '•' }],
        ['丙', { ordered: false, depth: 3, marker: '•' }],
      ],
    )
    assertBookInvariants(book)
  })
})

describe('paginateChapters — standalone behaviour', () => {
  it('returns pages with contiguous global indexes and tolerates an empty chapter with a placeholder page', () => {
    const { pages } = paginateChapters([
      {
        index: 0,
        id: 'a',
        title: '甲',
        href: 'a.xhtml',
        text: '第一段。\n\n第二段。',
        blocks: [
          { index: 0, type: 'paragraph', text: '第一段。' },
          { index: 1, type: 'paragraph', text: '第二段。' },
        ],
      },
      { index: 1, id: 'b', title: '空章', href: 'b.xhtml', text: '', blocks: [] },
    ])
    assert.equal(pages.length, 2)
    assert.equal(pages[0].index, 0)
    assert.equal(pages[0].chapterIndex, 0)
    assert.equal(pages[0].chapterPageIndex, 0)
    assert.equal(pages[0].text, '第一段。\n\n第二段。')
    assert.deepEqual(pages[0].segments, [
      { blockIndex: 0, start: 0, end: 4, chapterOffset: 0 },
      { blockIndex: 1, start: 0, end: 4, chapterOffset: 6 },
    ])
    assert.equal(pages[1].index, 1)
    assert.equal(pages[1].chapterIndex, 1)
    assert.equal(pages[1].chapterPageIndex, 0)
    assert.deepEqual(pages[1].segments, [])
    assert.equal(pages[1].text, '')
    assert.equal(pages[1].startOffset, 0)
    assert.equal(pages[1].endOffset, 0)
    assert.equal('toc' in paginateChapters([]), false)
  })

  it('supports a surrogate-pair-safe split even at tiny budgets', () => {
    const text = '开头😀表情。'.repeat(12)
    const book = make('## 表情\n\n' + text + '\n')
    const chapter = book.chapters[0]
    for (const budget of [1, 2, 3, 5, 17]) {
      const { pages } = paginateChapters([chapter], { charsPerPage: budget })
      assert.ok(pages.length > 1)
      for (const page of pages) {
        assert.equal(page.text, chapter.text.slice(page.startOffset, page.endOffset))
        assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(page.text), false, `budget ${budget}: no lone surrogate in a page`)
      }
    }
  })
})

describe('ReaderError', () => {
  it('is a proper Error subclass carrying a stable code', () => {
    const error = new ReaderError('page-invalid', 'bad page')
    assert.ok(error instanceof Error)
    assert.ok(error instanceof ReaderError)
    assert.equal(error.name, 'ReaderError')
    assert.equal(error.code, 'page-invalid')
    assert.equal(error.message, 'bad page')
    assert.equal(new ReaderError('not-found').code, 'not-found')
    for (const code of ['not-found', 'range-invalid', 'chapter-invalid', 'page-invalid', 'location-invalid', 'parse-error', 'unsupported-format'] as const) {
      assert.equal(new ReaderError(code, 'x').code, code)
    }
  })
})
