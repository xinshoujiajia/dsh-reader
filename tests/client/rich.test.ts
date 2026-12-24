import test from 'node:test'
import assert from 'node:assert/strict'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type {
  BookAsset,
  Chapter,
  ChapterBlock,
  HighlightColor,
  InlineNode,
  MathTreeNode,
  Page,
  PageSegment,
  ReadingReference,
} from '../../src/shared/contracts'
import { MathNode } from '../../src/client/MathNode'
import { AssetImage, RichText, readerAssetUrl, tableCellChapterRanges } from '../../src/client/RichText'
import { ReaderPage } from '../../src/client/ReaderPage'
import { mapLeafPointToChapterOffset, sliceSegmentText } from '../../src/client/selection'

const render = (element: React.ReactElement): string => renderToStaticMarkup(element)

function decodeMarkupText(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, '&')
}

function stripTags(markup: string): string {
  return decodeMarkupText(markup.replace(/<[^>]+>/g, ''))
}

function inlineText(nodes: readonly InlineNode[]): string {
  return nodes.map(node => node.text).join('')
}

test('MathNode renders TeX formulas as React MathML for inline and display modes', () => {
  const inline = render(React.createElement(MathNode, {
    math: { format: 'tex', source: 'x^2 + \\frac{1}{2}', display: false },
  }))
  assert.match(inline, /^<span class="dshr-math-inline" data-math-format="tex" data-math-display="inline"><math/)
  assert.ok(inline.includes('<msup>'))
  assert.ok(inline.includes('<mfrac>'))
  assert.ok(inline.includes('data-math-display="inline"'))
  assert.equal(inline.includes('dshr-math-fallback'), false)

  const block = render(React.createElement(MathNode, {
    math: { format: 'tex', source: '\\sum_{i=1}^{n} i^2', display: true },
    className: 'dshr-extra-math',
  }))
  assert.match(block, /^<div class="dshr-math-block dshr-extra-math" data-math-format="tex" data-math-display="block"><math/)
  assert.ok(block.includes('display="block"'))
  assert.ok(block.includes('<munderover>') || block.includes('<msubsup>'))
  assert.equal(block.includes('dshr-math-fallback'), false)
})

test('MathNode renders sanitized MathML trees and filters unsafe tags, attributes and styles', () => {
  const tree = {
    type: 'math',
    attrs: { display: 'inline', onclick: 'alert(1)' },
    className: 'tml-display dshr-tree',
    children: [
      {
        type: 'mi',
        attrs: { mathvariant: 'bold', href: 'javascript:alert(1)', onmouseover: 'alert(1)' },
        className: 'dshr-mi',
        style: { color: '#123456', backgroundImage: 'url(javascript:alert(1))', paddingLeft: '2pt' },
        children: ['x'],
      },
      { type: 'mo', children: ['+'] },
      { type: 'script', children: ['alert("xss")'] },
      'y',
    ],
  } as unknown as MathTreeNode
  let html = render(React.createElement(MathNode, {
    math: { format: 'mathml', source: 'x + y', display: false, tree },
  }))
  assert.match(html, /^<span class="dshr-math-inline" data-math-format="mathml" data-math-display="inline"><math/)
  assert.ok(html.includes('class="tml-display dshr-tree"'))
  assert.ok(html.includes('mathvariant="bold"'))
  assert.ok(html.includes('class="dshr-mi"'))
  assert.ok(html.includes('style="color:#123456;padding-left:2pt"'))
  assert.equal(html.includes('onclick'), false)
  assert.equal(html.includes('onmouseover'), false)
  assert.equal(html.includes('javascript:'), false)
  assert.equal(html.includes('url('), false)
  assert.equal(html.includes('background-image'), false)
  assert.equal(html.includes('<script'), false)
  assert.equal(html.includes('alert'), false)

  // Temml-shaped nodes use `attributes`/`classes`/`style` and may carry a `label`.
  const temmlShaped = {
    type: 'math',
    attributes: { display: 'block' },
    classes: ['tml-display'],
    style: { display: 'block math', mathDepth: 0 },
    label: 'formula',
    children: [
      { type: 'mi', attributes: { mathvariant: 'italic' }, classes: ['dshr-mi'], style: {}, label: '', children: [{ text: 'a' }] },
      { type: 'mo', children: [{ text: '+' }] },
      { type: 'mi', children: [{ text: 'b' }] },
    ],
  } as unknown as MathTreeNode
  html = render(React.createElement(MathNode, {
    math: { format: 'mathml', source: 'a + b', display: true, tree: temmlShaped },
  }))
  assert.match(html, /^<div class="dshr-math-block" data-math-format="mathml" data-math-display="block"><math/)
  assert.ok(html.includes('class="tml-display"'))
  assert.ok(html.includes('aria-label="formula"'))
  assert.ok(html.includes('style="math-depth:0"'))
  assert.ok(html.includes('<mi mathvariant="italic" class="dshr-mi">a</mi>'))
  // `display` is owned by the page wrapper, never forwarded from untrusted content.
  assert.equal(html.includes('display:block math'), false)
})

test('MathNode falls back to readable code for invalid TeX and missing or invalid MathML trees', () => {
  const invalidTex = render(React.createElement(MathNode, {
    math: { format: 'tex', source: '\\badcommand{x}', display: false },
  }))
  assert.ok(invalidTex.includes('<code class="dshr-math-fallback">\\badcommand{x}</code>'))
  assert.equal(invalidTex.includes('<math'), false)

  const missingTree = render(React.createElement(MathNode, {
    math: { format: 'mathml', source: 'x^2 & <y>', display: true },
  }))
  assert.ok(missingTree.includes('<code class="dshr-math-fallback">x^2 &amp; &lt;y&gt;</code>'))
  assert.equal(missingTree.includes('<math'), false)

  const unsafeRoot = render(React.createElement(MathNode, {
    math: {
      format: 'mathml',
      source: 'unsafe root',
      display: false,
      tree: { type: 'script', children: ['alert(1)'] } as unknown as MathTreeNode,
    },
  }))
  assert.ok(unsafeRoot.includes('<code class="dshr-math-fallback">unsafe root</code>'))
  assert.equal(unsafeRoot.includes('<script'), false)

  // A broken Temml tree and an empty TeX source never throw during render.
  assert.doesNotThrow(() => render(React.createElement(MathNode, {
    math: { format: 'tex', source: '', display: false },
  })))
})

test('readerAssetUrl and AssetImage encode ids and use image dimensions before asset dimensions', () => {
  assert.equal(readerAssetUrl('book 1', 'asset/2?x=1&y=2'), '/api/reader.asset?bookId=book%201&assetId=asset%2F2%3Fx%3D1%26y%3D2')
  const assets: BookAsset[] = [{ id: 'a&b', mediaType: 'image/png', bytes: 10, width: 100, height: 50 }]
  const fromSpec = render(React.createElement(AssetImage, {
    bookId: 'b', image: { assetId: 'a&b', alt: 'Alt <x>', title: 'Cover', width: 640, height: 360 }, assets,
  }))
  assert.ok(fromSpec.includes('src="/api/reader.asset?bookId=b&amp;assetId=a%26b"'))
  assert.ok(fromSpec.includes('alt="Alt &lt;x&gt;"'))
  assert.ok(fromSpec.includes('title="Cover"'))
  assert.ok(fromSpec.includes('width="640"'))
  assert.ok(fromSpec.includes('height="360"'))
  assert.ok(fromSpec.includes('loading="lazy"'))
  assert.ok(fromSpec.includes('decoding="async"'))
  assert.ok(fromSpec.includes('onerror') === false) // event handlers are not serialized to markup
  const fromAsset = render(React.createElement(AssetImage, {
    bookId: 'b', image: { assetId: 'a&b', alt: 'Alt' }, assets, className: 'dshr-inline-img',
  }))
  assert.ok(fromAsset.includes('width="100"'))
  assert.ok(fromAsset.includes('height="50"'))
  assert.ok(fromAsset.includes('class="dshr-inline-img"'))
})

test('tableCellChapterRanges maps cells to canonical table text and rejects mismatches', () => {
  const rows = [['H1', 'H2'], ['a', ''], ['', 'b']]
  const blockText = 'H1 H2 a b'
  const ranges = tableCellChapterRanges(rows, 100, blockText)
  assert.ok(ranges !== null)
  const cells = ranges!.flat()
  assert.equal(cells[0].start, 100)
  assert.equal(blockText.slice(cells[0].start - 100, cells[0].end - 100), 'H1')
  assert.equal(blockText.slice(cells[1].start - 100, cells[1].end - 100), 'H2')
  assert.equal(blockText.slice(cells[2].start - 100, cells[2].end - 100), 'a')
  assert.equal(cells[3].start, cells[3].end) // empty cell has a zero-width range
  assert.equal(cells[4].start, cells[4].end) // leading empty cell in the third row
  assert.equal(blockText.slice(cells[5].start - 100, cells[5].end - 100), 'b')
  assert.equal(tableCellChapterRanges(rows, 100, 'different text'), null)
})

function makeReference(
  id: string,
  start: number,
  end: number,
  kind: ReadingReference['kind'],
  color?: HighlightColor,
): ReadingReference {
  return {
    id,
    bookId: 'book 1',
    chapterIndex: 0,
    start,
    end,
    chapterTitle: 'Chapter',
    pageIndex: 0,
    quote: '',
    before: '',
    after: '',
    kind,
    ...(color !== undefined ? { color } : {}),
    createdAt: 1,
  }
}

test('ReaderPage renders rich inline content, marks, math, images, tables, lists and legacy blocks with exact chapter offsets', () => {
  const headingInline: InlineNode[] = [
    { type: 'text', text: 'Hello ', marks: ['strong'] },
    { type: 'text', text: 'world', marks: ['emphasis', 'link', 'code'], href: 'https://example.com/a?b=1&c=2' },
  ]
  const mathInlineNode: InlineNode = {
    type: 'math',
    math: { format: 'tex', source: 'E=mc^2', display: false },
    text: '$E=mc^2$',
  }
  const mathmlInlineNode: InlineNode = {
    type: 'math',
    math: {
      format: 'mathml',
      source: 'E=mc^2',
      display: false,
      tree: {
        type: 'math',
        attrs: { display: 'inline' },
        children: [
          { type: 'mi', children: ['E'] },
          { type: 'mo', children: ['='] },
          { type: 'mi', children: ['m'] },
          { type: 'msup', children: [{ type: 'mi', children: ['c'] }, { type: 'mn', children: ['2'] }] },
        ],
      },
    },
    text: 'E=mc^2',
  }
  const imageInlineNode: InlineNode = {
    type: 'image',
    image: { assetId: 'asset 1', alt: 'A <pic>', title: 'Diagram' },
    text: 'A <pic>',
  }
  const paragraphInline: InlineNode[] = [
    { type: 'text', text: 'Energy ' },
    mathInlineNode,
    { type: 'text', text: ' is ' },
    { type: 'text', text: 'mass', marks: ['strong'] },
    { type: 'text', text: ', ' },
    mathmlInlineNode,
    { type: 'text', text: '!' },
    { type: 'text', text: ' ' },
    imageInlineNode,
  ]
  const paragraphText = inlineText(paragraphInline)
  const tableRows = [['H1', 'H2'], ['<script>alert(1)</script>', 'b'], ['c', 'd']]
  const tableText = tableRows.map(row => row.join(' ')).join(' ')

  const blocks: ChapterBlock[] = [
    { index: 0, type: 'heading', level: 2, text: inlineText(headingInline), inline: headingInline },
    { index: 1, type: 'paragraph', text: paragraphText, inline: paragraphInline },
    {
      index: 2,
      type: 'math',
      text: '\\int_0^1 x^2 dx',
      math: { format: 'tex', source: '\\int_0^1 x^2 dx', display: true },
    },
    {
      index: 3,
      type: 'image',
      text: 'Alt <text>',
      image: { assetId: 'img/2?x=1', alt: 'Alt <text>', title: 'A figure', width: 640, height: 360 },
    },
    { index: 4, type: 'table', text: tableText, table: { rows: tableRows, headerRows: 1 } },
    {
      index: 5,
      type: 'list-item',
      text: 'First item',
      inline: [{ type: 'text', text: 'First item' }],
      list: { ordered: true, depth: 1, marker: '1.' },
    },
    {
      index: 6,
      type: 'list-item',
      text: 'Second item',
      inline: [{ type: 'text', text: 'Second item' }],
      list: { ordered: false, depth: 2 },
    },
    { index: 7, type: 'paragraph', text: 'Plain legacy block' },
    { index: 8, type: 'code', text: 'const x = 1\nconst y = 2' },
  ]
  const offsets: number[] = []
  let chapterText = ''
  for (const block of blocks) {
    offsets.push(chapterText.length)
    chapterText += block.text + '\n\n'
  }
  chapterText = chapterText.slice(0, -2)
  const chapter: Chapter = { index: 0, id: 'ch-0', title: 'Chapter', href: 'ch.md', text: chapterText, blocks }
  const segments: PageSegment[] = blocks.map((block, blockIndex) => ({
    blockIndex,
    start: 0,
    end: block.text.length,
    chapterOffset: offsets[blockIndex],
  }))
  const page: Page = {
    index: 0,
    chapterIndex: 0,
    chapterPageIndex: 0,
    segments,
    startOffset: 0,
    endOffset: chapterText.length,
    text: chapterText,
  }
  const headingHighlight = makeReference('hl-heading', offsets[0] + 2, offsets[0] + 8, 'highlight', 'green')
  const paragraphQuote = makeReference(
    'quote-paragraph',
    offsets[1] + paragraphText.indexOf('mass'),
    offsets[1] + paragraphText.indexOf('!') + 1,
    'quote',
  )
  const legacyHighlight = makeReference('hl-legacy', offsets[7] + 6, offsets[7] + 12, 'highlight', 'blue')
  const assets: BookAsset[] = [
    { id: 'asset 1', mediaType: 'image/png', bytes: 10, width: 320, height: 200 },
    { id: 'img/2?x=1', mediaType: 'image/jpeg', bytes: 20, width: 100, height: 50 },
  ]

  const html = render(React.createElement(ReaderPage, {
    page,
    chapter,
    highlights: [headingHighlight, legacyHighlight],
    quotes: [paragraphQuote],
    pageRef: React.createRef<HTMLDivElement>(),
    onMouseUp: () => {},
    bookId: 'book 1',
    assets,
    onHighlightClick: () => {},
    highlightAriaLabel: '编辑高亮',
  }))

  // ---------------------------------------------------------------- selection data contract
  // Every text leaf span in the DOM equals the chapter.text slice named by its offsets.
  const leafPattern = /<span data-chapter-start="(\d+)" data-chapter-end="(\d+)">([^<]*)<\/span>/g
  const leaves: Array<{ start: number; end: number; text: string }> = []
  for (const match of html.matchAll(leafPattern)) {
    const start = Number(match[1])
    const end = Number(match[2])
    const text = decodeMarkupText(match[3])
    assert.equal(chapter.text.slice(start, end), text, `leaf ${JSON.stringify(text)} must come from chapter.text[${start},${end})`)
    leaves.push({ start, end, text })
  }
  assert.equal(leaves.length, 23, 'expected every text run of all blocks to be tagged as a data leaf')
  // The pure leaf mapping with a leaf-local offset agrees with the absolute offsets.
  const legacyLeaf = leaves.find(leaf => leaf.text === 'legacy')
  assert.ok(legacyLeaf !== undefined)
  const mappedLeaf = { start: legacyLeaf!.start, end: legacyLeaf!.end, atomic: false }
  assert.equal(chapter.text.slice(
    mapLeafPointToChapterOffset(mappedLeaf, 0),
    mapLeafPointToChapterOffset(mappedLeaf, legacyLeaf!.text.length),
  ), 'legacy')

  // Atomic inline math/image carry data-atomic + exact chapter offsets.
  const atomPattern = /<span class="dshr-inline-atom ([^"]+)" data-atomic="true" data-atomic-kind="(math|image)" data-chapter-start="(\d+)" data-chapter-end="(\d+)">/g
  const atoms = [...html.matchAll(atomPattern)].map(match => ({
    className: match[1],
    kind: match[2],
    start: Number(match[3]),
    end: Number(match[4]),
  }))
  assert.deepEqual(atoms, [
    {
      className: 'dshr-inline-math',
      kind: 'math',
      start: offsets[1] + paragraphText.indexOf('$E=mc^2$'),
      end: offsets[1] + paragraphText.indexOf('$E=mc^2$') + '$E=mc^2$'.length,
    },
    {
      className: 'dshr-inline-math',
      kind: 'math',
      start: offsets[1] + paragraphText.lastIndexOf('E=mc^2'),
      end: offsets[1] + paragraphText.lastIndexOf('E=mc^2') + 'E=mc^2'.length,
    },
    {
      className: 'dshr-inline-image',
      kind: 'image',
      start: offsets[1] + paragraphText.indexOf('A <pic>'),
      end: offsets[1] + paragraphText.indexOf('A <pic>') + 'A <pic>'.length,
    },
  ])

  // ---------------------------------------------------------------- inline marks
  assert.ok(html.includes('<strong class="dshr-inline-mark dshr-inline-strong">'))
  assert.ok(html.includes('<em class="dshr-inline-mark dshr-inline-em">'))
  assert.ok(html.includes('<code class="dshr-inline-mark dshr-inline-code">'))
  assert.ok(html.includes('class="dshr-inline-mark dshr-inline-link" title="https://example.com/a?b=1&amp;c=2" data-href="https://example.com/a?b=1&amp;c=2"'))
  assert.equal(/<a\s/.test(html), false, 'links must render as non-navigating spans')

  // ---------------------------------------------------------------- highlights + interactivity
  const markContents = (highlightId: string): string[] => {
    const pattern = new RegExp(`<mark[^>]*data-highlight-id="${highlightId}"[^>]*>([\\s\\S]*?)</mark>`, 'g')
    return [...html.matchAll(pattern)].map(match => stripTags(match[1]))
  }
  assert.equal(markContents('hl-heading').join(''), 'llo wo')
  assert.deepEqual(markContents('hl-heading'), ['llo ', 'wo'], 'a highlight spanning strong/link runs keeps every text piece')
  assert.equal(markContents('hl-legacy').join(''), 'legacy')
  assert.ok(html.includes('class="dshr-hl dshr-hl--green"'))
  assert.ok(html.includes('class="dshr-hl dshr-hl--blue"'))
  assert.ok(html.includes('data-highlight="true"'))
  assert.ok(html.includes('data-highlight-id="hl-heading"'))
  assert.ok(html.includes('data-hl-action="edit"'))
  assert.ok(html.includes('role="button"'))
  assert.ok(html.includes('tabindex="0"'))
  assert.ok(html.includes('aria-label="编辑高亮"'))
  assert.ok(html.includes('title="编辑高亮"'))
  // Paragraph quote spans "mass", ", ", the second inline atom and "!" (4 pieces).
  assert.equal((html.match(/class="dshr-quote-mark" data-quote="true"/g) ?? []).length, 4)
  assert.ok(html.includes('<strong class="dshr-inline-mark dshr-inline-strong"><span data-chapter-start='))

  // ---------------------------------------------------------------- inline math + images
  assert.ok(html.includes('<span class="dshr-math-inline" data-math-format="tex" data-math-display="inline"><math'))
  assert.ok(html.includes('<mi>E</mi><mo>=</mo><mi>m</mi>'))
  assert.equal(html.includes('dshr-math-fallback'), false)
  const inlineImgPattern = /<img class="dshr-inline-img"[^>]*src="[^"]*asset%201"[^>]*>/
  const inlineImg = inlineImgPattern.exec(html)
  assert.ok(inlineImg !== null, 'inline image must point at the encoded asset URL')
  assert.ok(inlineImg![0].includes('src="/api/reader.asset?bookId=book%201&amp;assetId=asset%201"'))
  assert.ok(inlineImg![0].includes('alt="A &lt;pic&gt;"'))
  assert.ok(inlineImg![0].includes('title="Diagram"'))
  assert.ok(inlineImg![0].includes('width="320"'))
  assert.ok(inlineImg![0].includes('height="200"'))
  assert.ok(inlineImg![0].includes('loading="lazy"'))
  assert.ok(inlineImg![0].includes('decoding="async"'))

  // ---------------------------------------------------------------- block math
  assert.ok(html.includes(`data-seg-index="2" data-block-index="2" data-chapter-offset="${offsets[2]}" class="dshr-seg dshr-block dshr-block--math" data-atomic="true" data-chapter-start="${offsets[2]}" data-chapter-end="${offsets[2] + blocks[2].text.length}"`))
  assert.ok(html.includes('<div class="dshr-math-block" data-math-format="tex" data-math-display="block"><math'))

  // ---------------------------------------------------------------- figure + caption
  assert.ok(html.includes('class="dshr-seg dshr-block dshr-block--image dshr-figure"'))
  const figureImg = /<img class="dshr-figure-img"[^>]*>/.exec(html)
  assert.ok(figureImg !== null)
  assert.ok(figureImg![0].includes('src="/api/reader.asset?bookId=book%201&amp;assetId=img%2F2%3Fx%3D1"'))
  assert.ok(figureImg![0].includes('alt="Alt &lt;text&gt;"'))
  assert.ok(figureImg![0].includes('title="A figure"'))
  assert.ok(figureImg![0].includes('width="640"'))
  assert.ok(figureImg![0].includes('height="360"'), 'image spec dimensions take priority over asset dimensions')
  assert.ok(html.includes('<figcaption class="dshr-figcaption"><span data-chapter-start='))
  assert.ok(html.includes('>Alt &lt;text&gt;</span></figcaption>'))

  // ---------------------------------------------------------------- table
  assert.ok(html.includes('class="dshr-table-wrap"><table class="dshr-table"><thead><tr><th scope="col">'))
  assert.ok(html.includes('<tbody><tr><td>'))
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'))
  assert.equal(html.includes('<script>'), false, 'cell HTML must be escaped, never interpreted')
  const tableLeaves = leaves.filter(leaf => leaf.start >= offsets[4] && leaf.end <= offsets[4] + blocks[4].text.length)
  assert.deepEqual(tableLeaves.map(leaf => leaf.text), ['H1', 'H2', '<script>alert(1)</script>', 'b', 'c', 'd'])

  // ---------------------------------------------------------------- lists
  assert.ok(html.includes('<span class="dshr-list-marker" aria-hidden="true">1.</span>'))
  assert.equal((html.match(/class="dshr-list-marker"/g) ?? []).length, 1, 'a list item without a marker keeps the legacy dot')
  assert.equal((html.match(/dshr-list-item--marked/g) ?? []).length, 1)
  assert.ok(html.includes('class="dshr-seg dshr-block dshr-block--list-item dshr-list-depth-2" style="padding-left:2.80em"'))

  // ---------------------------------------------------------------- legacy plain block
  assert.ok(html.includes(`data-seg-index="7" data-block-index="7" data-chapter-offset="${offsets[7]}" class="dshr-seg dshr-block dshr-block--paragraph"`))
  const legacyMark = /<mark[^>]*data-highlight-id="hl-legacy"[^>]*>[\s\S]*?<\/mark>/.exec(html)
  assert.ok(legacyMark !== null)
  assert.ok(legacyMark![0].includes('<span data-chapter-start="'))
  assert.equal(stripTags(legacyMark![0]), 'legacy')
  assert.equal((html.match(/<span data-chapter-start=/g) ?? []).length, 23)
})

test('RichText keeps every character across overlapping marks, slices and inline runs; old blocks use plain slices', () => {
  const inline: InlineNode[] = [
    { type: 'text', text: 'ab', marks: ['strong'] },
    { type: 'text', text: 'cd' },
    { type: 'math', math: { format: 'tex', source: 'x', display: false }, text: '$x$' },
    { type: 'text', text: 'ef', marks: ['sup'] },
  ]
  const text = inlineText(inline)
  const block: ChapterBlock = { index: 0, type: 'paragraph', text, inline }
  const slices = sliceSegmentText(text, 0, text.length, [
    { start: 1, end: 7, kind: 'highlight', id: 'hl-1', color: 'yellow' },
    { start: 3, end: 10, kind: 'quote' },
  ])
  const html = render(React.createElement(RichText, {
    block,
    slices,
    blockStart: 50,
    bookId: 'b',
    assets: [],
  }))
  // Text leaves (not the atom wrapper) in DOM order reproduce the inline text runs with exact offsets.
  const leaves = [...html.matchAll(/<span data-chapter-start="(\d+)" data-chapter-end="(\d+)">([^<]*)<\/span>/g)]
    .map(match => ({ start: Number(match[1]), end: Number(match[2]), text: decodeMarkupText(match[3]) }))
  assert.equal(leaves.map(leaf => leaf.text).join(''), 'abcdef')
  assert.equal(leaves[0].start, 50)
  assert.equal(leaves[leaves.length - 1].end, 50 + text.length)
  assert.ok(html.includes('<span class="dshr-inline-atom dshr-inline-math" data-atomic="true" data-atomic-kind="math" data-chapter-start="54" data-chapter-end="57">'))
  assert.equal((html.match(/class="dshr-quote-mark" data-quote="true"/g) ?? []).length, 3)
  // Highlight covers 'b', 'c', 'd' and the inline atom (4 marks; 'b' is inside <strong>).
  assert.equal((html.match(/class="dshr-hl dshr-hl--yellow"/g) ?? []).length, 4)

  // Legacy block without `inline` renders the slices directly, still with chapter data attributes.
  const legacy: ChapterBlock = { index: 1, type: 'paragraph', text: 'legacy' }
  const legacySlices = sliceSegmentText('legacy', 0, 6, [])
  const legacyHtml = render(React.createElement(RichText, {
    block: legacy,
    slices: legacySlices,
    blockStart: 0,
    bookId: 'b',
    assets: [],
  }))
  assert.equal(legacyHtml, '<span data-chapter-start="0" data-chapter-end="6">legacy</span>')
})

test('ReaderPage decorates highlighted and quoted table cells while keeping exact chapter offsets', () => {
  const tableRows = [['A1', 'B1', 'E'], ['C1', 'D1', 'F']]
  const tableText = tableRows.map(row => row.join(' ')).join(' ')
  // Cell ranges in tableText: A1[0,2) B1[3,5) E[6,7) C1[8,10) D1[11,13) F[14,15)
  const block: ChapterBlock = {
    index: 0,
    type: 'table',
    text: tableText,
    table: { rows: tableRows, headerRows: 1 },
  }
  const chapter: Chapter = { index: 0, id: 'ch-0', title: 'Chapter', href: 'ch.md', text: tableText, blocks: [block] }
  const page: Page = {
    index: 0,
    chapterIndex: 0,
    chapterPageIndex: 0,
    segments: [{ blockIndex: 0, start: 0, end: tableText.length, chapterOffset: 0 }],
    startOffset: 0,
    endOffset: tableText.length,
    text: tableText,
  }
  const html = render(React.createElement(ReaderPage, {
    page,
    chapter,
    // hl-a spans two cells; hl-c/hl-d overlap the quote in C1/D1.
    highlights: [
      makeReference('hl-a', 1, 4, 'highlight', 'green'),
      makeReference('hl-c', 8, 10, 'highlight', 'blue'),
      makeReference('hl-d', 11, 13, 'highlight', 'yellow'),
    ],
    quotes: [makeReference('quote-cells', 9, 12, 'quote')],
    pageRef: React.createRef<HTMLDivElement>(),
    onMouseUp: () => {},
    bookId: 'book 1',
    onHighlightClick: () => {},
    highlightAriaLabel: '编辑高亮',
  }))

  // Every text leaf still matches the chapter slice named by its offsets, with no gaps or repeats.
  const leaves = [...html.matchAll(/<span data-chapter-start="(\d+)" data-chapter-end="(\d+)">([^<]*)<\/span>/g)]
    .map(match => ({ start: Number(match[1]), end: Number(match[2]), text: decodeMarkupText(match[3]) }))
  assert.deepEqual(leaves.map(leaf => leaf.text), ['A', '1', 'B', '1', 'E', 'C', '1', 'D', '1', 'F'])
  for (const leaf of leaves) {
    assert.equal(tableText.slice(leaf.start, leaf.end), leaf.text, `leaf ${JSON.stringify(leaf.text)} must come from tableText[${leaf.start},${leaf.end})`)
  }

  // Highlighted cells get the same decorated marks as rich paragraphs, split at slice boundaries.
  const markContents = (highlightId: string): string[] => {
    const pattern = new RegExp(`<mark[^>]*data-highlight-id="${highlightId}"[^>]*>([\\s\\S]*?)</mark>`, 'g')
    return [...html.matchAll(pattern)].map(match => stripTags(match[1]))
  }
  assert.deepEqual(markContents('hl-a'), ['1', 'B'], 'a highlight crossing a cell boundary is clipped into each cell')
  assert.deepEqual(markContents('hl-c'), ['C', '1'])
  assert.deepEqual(markContents('hl-d'), ['D', '1'])
  assert.ok(html.includes('class="dshr-hl dshr-hl--green"'))
  assert.ok(html.includes('class="dshr-hl dshr-hl--blue"'))
  assert.ok(html.includes('class="dshr-hl dshr-hl--yellow"'))
  const marks = html.match(/<mark[^>]*>/g) ?? []
  assert.ok(marks.length > 0)
  for (const tag of marks) {
    assert.ok(tag.includes('data-highlight="true"'), tag)
    assert.ok(tag.includes('data-hl-action="edit"'), tag)
    assert.ok(tag.includes('role="button"'), tag)
    assert.ok(tag.includes('tabindex="0"'), tag)
    assert.ok(tag.includes('aria-label="编辑高亮"'), tag)
    assert.ok(tag.includes('title="编辑高亮"'), tag)
  }

  // Quotes are wrapped inside the owning highlight and clipped to each cell.
  assert.equal((html.match(/class="dshr-quote-mark" data-quote="true"/g) ?? []).length, 2)
  assert.ok(html.includes('<span class="dshr-quote-mark" data-quote="true"><span data-chapter-start="9" data-chapter-end="10">1</span></span>'))
  assert.ok(html.includes('<span class="dshr-quote-mark" data-quote="true"><span data-chapter-start="11" data-chapter-end="12">D</span></span>'))

  // Unmarked cells keep the pre-existing bare span markup.
  assert.ok(html.includes('<th scope="col"><span data-chapter-start="6" data-chapter-end="7">E</span></th>'))
  assert.ok(html.includes('<td><span data-chapter-start="14" data-chapter-end="15">F</span></td>'))
})
