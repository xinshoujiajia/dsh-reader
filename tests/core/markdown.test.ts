import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ReaderError,
  createMarkdownBook,
  getPage,
  paginateChapters,
  resolveLocation,
  summarizeBook,
} from '../../src/core/index.ts'
import type { MarkdownBookInput } from '../../src/core/index.ts'
import { assertBookInvariants, sumChapterChars } from './helpers/invariants.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const sampleMarkdown = fs.readFileSync(path.resolve(here, '../../fixtures/sample.md'), 'utf8')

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
      ['paragraph', 0, '列一 列二'],
      ['paragraph', 0, '甲 乙'],
      ['paragraph', 0, '结尾段落。'],
    ])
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
