import test from 'node:test'
import assert from 'node:assert/strict'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { MarkdownText } from '../../src/client/MarkdownText'
import {
  markdownPlainText,
  parseInline,
  parseMarkdown,
  type MarkdownBlock,
  type MarkdownInline,
} from '../../src/client/markdown'

function inlineTypes(nodes: readonly MarkdownInline[]): unknown[] {
  return nodes.map((node) => {
    if (node.type === 'strong' || node.type === 'emphasis' || node.type === 'link') {
      return { type: node.type, children: inlineTypes(node.children) }
    }
    if (node.type === 'text' || node.type === 'code') return { type: node.type, text: node.text }
    return { type: node.type }
  })
}

function collectNodeTypes(value: unknown, found: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) collectNodeTypes(item, found)
    return
  }
  if (typeof value !== 'object' || value === null) return
  const record = value as Record<string, unknown>
  if (typeof record.type === 'string') found.add(record.type)
  for (const child of Object.values(record)) collectNodeTypes(child, found)
}

test('paragraphs keep soft line breaks and are separated by blank lines', () => {
  const blocks = parseMarkdown('第一行\n第二行\n\n新的段落')
  assert.equal(blocks.length, 2)
  assert.deepEqual(blocks[0], {
    type: 'paragraph',
    children: [{ type: 'text', text: '第一行' }, { type: 'break' }, { type: 'text', text: '第二行' }],
  })
  assert.deepEqual(blocks[1], { type: 'paragraph', children: [{ type: 'text', text: '新的段落' }] })
  assert.equal(markdownPlainText(blocks), '第一行\n第二行\n新的段落')
})

test('empty input, blank lines, CRLF and NUL bytes are normalized safely', () => {
  assert.deepEqual(parseMarkdown(''), [])
  assert.deepEqual(parseMarkdown('\n\n   \n\t\n'), [])
  const blocks = parseMarkdown('第一段\r\n\r\n第二段\u0000')
  assert.equal(blocks.length, 2)
  assert.deepEqual(blocks[1], { type: 'paragraph', children: [{ type: 'text', text: '第二段' }] })
  assert.deepEqual(parseMarkdown('\r\n'), [])
})

test('ATX headings # through ###### become heading blocks with inline content', () => {
  const blocks = parseMarkdown('# 一级 **标题**\n## 二级\n### 三级\n#### 四级\n##### 五级\n###### 六级')
  assert.deepEqual(blocks.map(block => block.type === 'heading' ? block.level : null), [1, 2, 3, 4, 5, 6])
  assert.deepEqual(inlineTypes((blocks[0] as Extract<MarkdownBlock, { type: 'heading' }>).children), [
    { type: 'text', text: '一级 ' },
    { type: 'strong', children: [{ type: 'text', text: '标题' }] },
  ])
})

test('heading closing hashes are stripped only when they are a closing sequence, and spaces are required after #', () => {
  const blocks = parseMarkdown('## 带井号 C# ##\n#没有空格\n# 普通标题')
  assert.equal(blocks.length, 3)
  assert.equal(blocks[0].type, 'heading')
  if (blocks[0].type === 'heading') assert.deepEqual(blocks[0].children, [{ type: 'text', text: '带井号 C#' }])
  assert.equal(blocks[1].type, 'paragraph')
  assert.equal(blocks[2].type, 'heading')
  if (blocks[2].type === 'heading') assert.deepEqual(blocks[2].children, [{ type: 'text', text: '普通标题' }])
})

test('unordered lists support -, *, + markers, multi-line items and inline formatting', () => {
  const md = [
    '- 第一项',
    '- 第二项 **加粗**',
    '  续行内容',
    '* 星号项',
    '+ 加号项',
    '',
    '列表后的段落',
  ].join('\n')
  const blocks = parseMarkdown(md)
  assert.equal(blocks.length, 2)
  const list = blocks[0]
  assert.equal(list.type, 'list')
  if (list.type !== 'list') return
  assert.equal(list.ordered, false)
  assert.equal(list.items.length, 4)
  assert.deepEqual(inlineTypes(list.items[0].children), [{ type: 'text', text: '第一项' }])
  assert.deepEqual(inlineTypes(list.items[1].children), [
    { type: 'text', text: '第二项 ' },
    { type: 'strong', children: [{ type: 'text', text: '加粗' }] },
    { type: 'break' },
    { type: 'text', text: '续行内容' },
  ])
  assert.deepEqual(inlineTypes(list.items[2].children), [{ type: 'text', text: '星号项' }])
  assert.deepEqual(inlineTypes(list.items[3].children), [{ type: 'text', text: '加号项' }])
  assert.deepEqual(blocks[1], { type: 'paragraph', children: [{ type: 'text', text: '列表后的段落' }] })
})

test('ordered lists honour their start number and dot/paren markers', () => {
  const blocks = parseMarkdown('3. 第三\n4. 第四\n5) 第五\n\n结尾段落')
  assert.equal(blocks.length, 2)
  const list = blocks[0]
  assert.equal(list.type, 'list')
  if (list.type !== 'list') return
  assert.equal(list.ordered, true)
  assert.equal(list.start, 3)
  assert.deepEqual(list.items.map(item => markdownPlainText([{ type: 'paragraph', children: item.children }])), ['第三', '第四', '第五'])
  assert.equal(blocks[1].type, 'paragraph')
})

test('loose ordered lists continue across blank lines and a different list type starts a new list', () => {
  const loose = parseMarkdown('1. 一\n\n2. 二\n\n10. 十\n\n段落')
  assert.equal(loose.length, 2)
  const list = loose[0]
  assert.equal(list.type, 'list')
  if (list.type === 'list') {
    assert.equal(list.ordered, true)
    assert.equal(list.start, 1)
    assert.deepEqual(list.items.map(item => markdownPlainText([{ type: 'paragraph', children: item.children }])), ['一', '二', '十'])
  }

  const mixed = parseMarkdown('- 无序\n1. 有序\n# 标题\n- 新列表')
  assert.deepEqual(mixed.map(block => block.type), ['list', 'list', 'heading', 'list'])
  assert.equal(mixed[0].type === 'list' && mixed[0].ordered, false)
  assert.equal(mixed[1].type === 'list' && mixed[1].ordered, true)
})

test('a list ends at an unindented paragraph after a blank line and at headings or fences', () => {
  const endedByParagraph = parseMarkdown('- 一项\n- 二项\n\n普通段落\n\n1. 另一个列表')
  assert.deepEqual(endedByParagraph.map(block => block.type), ['list', 'paragraph', 'list'])
  const endedByHeading = parseMarkdown('- 一项\n## 紧跟的标题')
  assert.deepEqual(endedByHeading.map(block => block.type), ['list', 'heading'])
  const endedByFence = parseMarkdown('1. 一项\n```\ncode\n```')
  assert.deepEqual(endedByFence.map(block => block.type), ['list', 'code'])
  assert.equal(endedByFence[0].type === 'list' && endedByFence[0].items[0].children.length, 1)
})

test('blockquotes contain parsed blocks: paragraphs, line breaks, nested formatting and nested quotes', () => {
  const blocks = parseMarkdown('> 第一行\n> 第二行 **重点**\n>\n> 第二段\n\n正文')
  assert.equal(blocks.length, 2)
  const quote = blocks[0]
  assert.equal(quote.type, 'quote')
  if (quote.type !== 'quote') return
  assert.deepEqual(quote.children.map(block => block.type), ['paragraph', 'paragraph'])
  const first = quote.children[0]
  assert.equal(first.type, 'paragraph')
  if (first.type === 'paragraph') {
    assert.deepEqual(inlineTypes(first.children), [
      { type: 'text', text: '第一行' },
      { type: 'break' },
      { type: 'text', text: '第二行 ' },
      { type: 'strong', children: [{ type: 'text', text: '重点' }] },
    ])
  }
  assert.equal(blocks[1].type, 'paragraph')

  const nested = parseMarkdown('> > 内层引用\n> 外层结尾')
  assert.equal(nested.length, 1)
  const outer = nested[0]
  assert.equal(outer.type, 'quote')
  if (outer.type !== 'quote') return
  assert.equal(outer.children[0].type, 'quote')
  assert.deepEqual(markdownPlainText(nested), '内层引用\n外层结尾')
})

test('fenced code blocks keep every character literal, including Markdown syntax and blank lines', () => {
  const md = [
    '```ts',
    'const x = 1',
    '',
    'const bold = "**not bold**"',
    '# not a heading',
    '```',
    '后文 **是粗体**',
  ].join('\n')
  const blocks = parseMarkdown(md)
  assert.equal(blocks.length, 2)
  assert.deepEqual(blocks[0], {
    type: 'code',
    language: 'ts',
    text: 'const x = 1\n\nconst bold = "**not bold**"\n# not a heading',
  })
  assert.equal(blocks[1].type, 'paragraph')
})

test('tilde fences, longer fences and unclosed fences parse safely (streaming replies)', () => {
  const tilde = parseMarkdown('~~~md\n```\ninside\n```\n~~~\n完成')
  assert.deepEqual(tilde[0], { type: 'code', language: 'md', text: '```\ninside\n```' })
  assert.equal(tilde[1].type, 'paragraph')

  const longer = parseMarkdown('````\n```\ninner fence\n```\n````')
  assert.deepEqual(longer, [{ type: 'code', language: '', text: '```\ninner fence\n```' }])

  const unclosed = parseMarkdown('```js\nlet a = 1\n**still code**')
  assert.deepEqual(unclosed, [{ type: 'code', language: 'js', text: 'let a = 1\n**still code**' }])
  const unclosedTilde = parseMarkdown('~~~\nplain')
  assert.deepEqual(unclosedTilde, [{ type: 'code', language: '', text: 'plain' }])
})

test('horizontal rules are recognized and do not swallow list items', () => {
  const blocks = parseMarkdown('上文\n\n---\n\n- 列表项\n\n***\n\n___\n\n* * *')
  assert.deepEqual(blocks.map(block => block.type), ['paragraph', 'rule', 'list', 'rule', 'rule', 'rule'])
})

test('inline strong supports ** and __ and nests emphasis, code and text', () => {
  assert.deepEqual(inlineTypes(parseInline('这是**重点**内容')), [
    { type: 'text', text: '这是' },
    { type: 'strong', children: [{ type: 'text', text: '重点' }] },
    { type: 'text', text: '内容' },
  ])
  assert.deepEqual(inlineTypes(parseInline('__重点__')), [{ type: 'strong', children: [{ type: 'text', text: '重点' }] }])
  assert.deepEqual(inlineTypes(parseInline('**粗体里有 *斜体* 和 `代码` 结束**')), [{
    type: 'strong',
    children: [
      { type: 'text', text: '粗体里有 ' },
      { type: 'emphasis', children: [{ type: 'text', text: '斜体' }] },
      { type: 'text', text: ' 和 ' },
      { type: 'code', text: '代码' },
      { type: 'text', text: ' 结束' },
    ],
  }])
  // A trailing run of three asterisks closes the inner emphasis and then the outer strong.
  assert.deepEqual(inlineTypes(parseInline('**粗体延伸到 *结尾***')), [{
    type: 'strong',
    children: [
      { type: 'text', text: '粗体延伸到 ' },
      { type: 'emphasis', children: [{ type: 'text', text: '结尾' }] },
    ],
  }])
})

test('inline emphasis supports * and _ including nested strong, and leaves spaced or intraword underscores alone', () => {
  assert.deepEqual(inlineTypes(parseInline('*斜体* 和 _也是斜体_')), [
    { type: 'emphasis', children: [{ type: 'text', text: '斜体' }] },
    { type: 'text', text: ' 和 ' },
    { type: 'emphasis', children: [{ type: 'text', text: '也是斜体' }] },
  ])
  assert.deepEqual(inlineTypes(parseInline('*外层 **内层粗体** 结束*')), [{
    type: 'emphasis',
    children: [
      { type: 'text', text: '外层 ' },
      { type: 'strong', children: [{ type: 'text', text: '内层粗体' }] },
      { type: 'text', text: ' 结束' },
    ],
  }])
  assert.deepEqual(inlineTypes(parseInline('***又粗又斜***')), [{
    type: 'strong',
    children: [{ type: 'emphasis', children: [{ type: 'text', text: '又粗又斜' }] }],
  }])
  for (const literal of ['snake_case_name', 'foo_bar_baz', '2 * 3 * 4', 'a * b', '** 不是粗体 **']) {
    assert.deepEqual(inlineTypes(parseInline(literal)), [{ type: 'text', text: literal }], literal)
  }
})

test('inline code spans support single and multiple backticks and never parse their contents', () => {
  assert.deepEqual(inlineTypes(parseInline('运行 `npm test` 即可')), [
    { type: 'text', text: '运行 ' },
    { type: 'code', text: 'npm test' },
    { type: 'text', text: ' 即可' },
  ])
  assert.deepEqual(inlineTypes(parseInline('``a ` b **c**``')), [{ type: 'code', text: 'a ` b **c**' }])
  assert.deepEqual(inlineTypes(parseInline('` **不是粗体** `')), [{ type: 'code', text: '**不是粗体**' }])
  assert.deepEqual(inlineTypes(parseInline('未闭合的 `代码')), [{ type: 'text', text: '未闭合的 `代码' }])
  assert.deepEqual(inlineTypes(parseInline('`a` 与 `b`')), [
    { type: 'code', text: 'a' }, { type: 'text', text: ' 与 ' }, { type: 'code', text: 'b' },
  ])
})

test('links and images render label text with a cleaned destination, never navigation markup', () => {
  assert.deepEqual(parseInline('[页间](https://example.com/docs "标题")'), [
    { type: 'link', href: 'https://example.com/docs', children: [{ type: 'text', text: '页间' }] },
  ])
  assert.deepEqual(inlineTypes(parseInline('见 [**粗体**文档](<https://example.com/a(b)>)。')), [
    { type: 'text', text: '见 ' },
    { type: 'link', children: [{ type: 'strong', children: [{ type: 'text', text: '粗体' }] }, { type: 'text', text: '文档' }] },
    { type: 'text', text: '。' },
  ])
  const cleaned = parseInline('[x](https://example.com/\u0007path)')
  assert.equal(cleaned[0].type === 'link' && cleaned[0].href, 'https://example.com/path')
  assert.deepEqual(inlineTypes(parseInline('![封面 **图**](cover.png)')), [
    { type: 'link', children: [{ type: 'text', text: '封面 ' }, { type: 'strong', children: [{ type: 'text', text: '图' }] }] },
  ])
  // Bare URLs stay plain text; broken links stay literal.
  assert.deepEqual(inlineTypes(parseInline('访问 https://example.com 即可')), [{ type: 'text', text: '访问 https://example.com 即可' }])
  assert.deepEqual(inlineTypes(parseInline('[文字](未闭合')), [{ type: 'text', text: '[文字](未闭合' }])
  assert.deepEqual(inlineTypes(parseInline('[文字] (url)')), [{ type: 'text', text: '[文字] (url)' }])
})

test('backslash escapes and unclosed markers remain literal', () => {
  assert.deepEqual(inlineTypes(parseInline('\\*不是斜体\\* 和 \\`不是代码\\`')), [{ type: 'text', text: '*不是斜体* 和 `不是代码`' }])
  assert.deepEqual(inlineTypes(parseInline('C:\\\\books\\\\a')), [{ type: 'text', text: 'C:\\books\\a' }])
  for (const literal of ['**未闭合粗体', '*未闭合斜体', '***未闭合', '[文字](未闭合', '`未闭合']) {
    assert.deepEqual(inlineTypes(parseInline(literal)), [{ type: 'text', text: literal }], literal)
  }
})

test('raw HTML is always plain text and the AST only contains safe node types', () => {
  const source = '<img src=x onerror=alert(1)> <script>alert("x")</script> <b>不是粗体</b>\n\n<div onclick="evil()">块</div>'
  const blocks = parseMarkdown(source)
  assert.equal(blocks.length, 2)
  for (const block of blocks) {
    assert.equal(block.type, 'paragraph')
    if (block.type === 'paragraph') {
      for (const node of block.children) assert.ok(node.type === 'text' || node.type === 'break', `unexpected inline node ${node.type}`)
    }
  }
  assert.equal(markdownPlainText(blocks), source.replace('\n\n', '\n'))
  const found = new Set<string>()
  collectNodeTypes(parseMarkdown('# 标题\n\n- **粗** *斜* `码` [链](u)\n> 引用\n\n```\ncode\n```\n\n---\n\n![图](x)'), found)
  const allowed = new Set(['paragraph', 'heading', 'code', 'list', 'quote', 'rule', 'text', 'strong', 'emphasis', 'link', 'break'])
  for (const type of found) assert.ok(allowed.has(type), `unexpected AST node type ${type}`)
  assert.equal(found.has('html'), false)
})

test('MarkdownText renders assistant Markdown as React elements without executing HTML', () => {
  const md = [
    '### 这一页的要点',
    '',
    '这段有 **粗体**、*斜体*、`行内代码` 和 [参考链接](https://example.com/ref)。',
    '',
    '- 第一点',
    '- 第二点',
    '',
    '> 共读让阅读从独处变成对话。',
    '',
    '```js',
    'const safe = "<script>"',
    '```',
  ].join('\n')
  const html = renderToStaticMarkup(React.createElement(MarkdownText, { text: md }))
  assert.ok(html.includes('class="dshr-md"'))
  assert.ok(html.includes('dshr-md-heading dshr-md-h3'))
  assert.ok(html.includes('<strong class="dshr-md-strong">粗体</strong>'))
  assert.ok(html.includes('<em class="dshr-md-em">斜体</em>'))
  assert.ok(html.includes('<code class="dshr-md-code">行内代码</code>'))
  assert.ok(html.includes('class="dshr-md-link" title="https://example.com/ref"'))
  assert.ok(html.includes('<ul class="dshr-md-list dshr-md-ul">'))
  assert.ok(html.includes('<blockquote class="dshr-md-quote">'))
  assert.ok(html.includes('<pre class="dshr-md-pre" tabindex="0"><code>const safe = &quot;&lt;script&gt;&quot;</code></pre>'))
  assert.equal(html.includes('<a '), false, 'links must not become navigation anchors')
  assert.equal(html.includes('<script>'), false)

  const ordered = renderToStaticMarkup(React.createElement(MarkdownText, { text: '3. 第三\n4. 第四' }))
  assert.ok(ordered.includes('<ol class="dshr-md-list dshr-md-ol" start="3">'))

  const attack = renderToStaticMarkup(React.createElement(MarkdownText, {
    text: '<img src=x onerror=alert(1)> **<script>alert(2)</script>**\n\n[危险](javascript:alert(3))',
  }))
  assert.ok(attack.includes('&lt;img src=x onerror=alert(1)&gt;'))
  assert.equal(attack.includes('<img'), false)
  assert.equal(attack.includes('<script'), false)
  assert.equal(attack.includes('href='), false)
  assert.equal(attack.includes('onerror="'), false)
  // The javascript: destination is inert text in a title attribute only; it is never a link target.
  assert.ok(attack.includes('title="javascript:alert(3)"'))
  assert.ok(attack.includes('class="dshr-md-link"'))
})
