import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { MATH_PLACEHOLDER_RE, protectMarkdownMath } from '../../src/core/math.ts'
import { inlinePlainText, markList, normalizeInlineNodes, textNode } from '../../src/core/rich.ts'
import {
  ASSET_ID_PATTERN,
  assetFileExtension,
  assetMetaOf,
  decodeImageDataUri,
  imageDimensions,
  normalizeImageMediaType,
} from '../../src/core/assets.ts'
import type { InlineNode } from '../../src/shared/contracts.ts'

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='

/** Replace every private-use math placeholder with a readable marker. */
function projectProtectedText(text: string): string {
  return text.replace(MATH_PLACEHOLDER_RE, '<MATH>')
}

function asciiBytes(text: string): number[] {
  return Array.from(text, (ch) => ch.charCodeAt(0))
}

describe('protectMarkdownMath', () => {
  it('replaces inline math with placeholders and keeps the TeX source', () => {
    const result = protectMarkdownMath('前 $a^2 + b_1 * c$ 后与 $x$。')
    assert.deepEqual(result.math, [
      { source: 'a^2 + b_1 * c', display: false },
      { source: 'x', display: false },
    ])
    assert.equal(projectProtectedText(result.text), '前 <MATH> 后与 <MATH>。')
  })

  it('extracts single-line and multi-line display math with only the body as source', () => {
    const single = protectMarkdownMath('$$x$$')
    assert.deepEqual(single.math, [{ source: 'x', display: true }])
    assert.equal(projectProtectedText(single.text), '\n<MATH>\n')

    const spaced = protectMarkdownMath('$$ x + y $$')
    assert.deepEqual(spaced.math, [{ source: 'x + y', display: true }])

    const multi = protectMarkdownMath('前文\n$$\nx+y\n$$\n后文')
    assert.deepEqual(multi.math, [{ source: 'x+y', display: true }])
    assert.equal(projectProtectedText(multi.text), '前文\n\n<MATH>\n\n后文')

    const innerNewlines = protectMarkdownMath('$$\na\n+b\n$$')
    assert.deepEqual(innerNewlines.math, [{ source: 'a\n+b', display: true }])

    // Opening and closing fences may share a line with the body in either direction.
    assert.deepEqual(protectMarkdownMath('$$x\n$$').math, [{ source: 'x', display: true }])
    assert.deepEqual(protectMarkdownMath('$$\nx$$').math, [{ source: 'x', display: true }])

    const inlineDisplay = protectMarkdownMath('a $$x$$ b')
    assert.deepEqual(inlineDisplay.math, [{ source: 'x', display: true }])
    assert.equal(projectProtectedText(inlineDisplay.text), 'a \n\n<MATH>\n\n b')
  })

  it('leaves dollars in backtick/tilde fences, code spans and indented code untouched', () => {
    const fenced = '```\n$$x$$\n```'
    assert.deepEqual(protectMarkdownMath(fenced), { text: fenced, math: [] })

    const tildeFence = '~~~\n$$\nx\n$$\n~~~'
    assert.deepEqual(protectMarkdownMath(tildeFence), { text: tildeFence, math: [] })

    const codeSpan = '代码 `$x$` 和 ``$$y$$``'
    assert.deepEqual(protectMarkdownMath(codeSpan), { text: codeSpan, math: [] })

    const indented = '    $x$'
    assert.deepEqual(protectMarkdownMath(indented), { text: indented, math: [] })

    const mixed = protectMarkdownMath('`$x$` 和 $y$')
    assert.deepEqual(mixed.math, [{ source: 'y', display: false }])
    assert.equal(projectProtectedText(mixed.text), '`$x$` 和 <MATH>')
  })

  it('skips escaped dollars and non-math dollar pairs', () => {
    assert.deepEqual(protectMarkdownMath('\\$x\\$'), { text: '\\$x\\$', math: [] })

    const escaped = protectMarkdownMath('\\$5 和 $x$')
    assert.deepEqual(escaped.math, [{ source: 'x', display: false }])
    assert.equal(projectProtectedText(escaped.text), '\\$5 和 <MATH>')

    // A dollar escaped inside a formula does not close it.
    const escapedInside = protectMarkdownMath('$\\$a$')
    assert.deepEqual(escapedInside.math, [{ source: '\\$a', display: false }])

    const currency = protectMarkdownMath('价格 $5 和 $6')
    assert.deepEqual(currency, { text: '价格 $5 和 $6', math: [] })

    // Padded bodies are not inline math.
    assert.deepEqual(protectMarkdownMath('a $ x $ b'), { text: 'a $ x $ b', math: [] })
    assert.deepEqual(protectMarkdownMath('$$'), { text: '$$', math: [] })
    assert.deepEqual(protectMarkdownMath('$$x'), { text: '$$x', math: [] })

    const trailing = protectMarkdownMath('$a$b$')
    assert.deepEqual(trailing.math, [{ source: 'a', display: false }])
    assert.equal(projectProtectedText(trailing.text), '<MATH>b$')
  })
})

describe('normalizeInlineNodes', () => {
  it('returns an empty result for empty input', () => {
    assert.deepEqual(normalizeInlineNodes([]), { text: '', inline: [] })
  })

  it('collapses whitespace across runs and merges adjacent text with the same marks and href', () => {
    const result = normalizeInlineNodes([
      textNode('  Hello   '),
      textNode('world', ['strong']),
      textNode('  again  '),
    ])
    assert.equal(result.text, 'Hello world again')
    assert.deepEqual(result.inline, [
      { type: 'text', text: 'Hello' },
      { type: 'text', text: ' world', marks: ['strong'] },
      { type: 'text', text: ' again' },
    ])
    assert.equal(inlinePlainText(result.inline), result.text)
  })

  it('folds whitespace inside a marked run into the merged run', () => {
    const result = normalizeInlineNodes([
      textNode('粗', ['strong']),
      textNode(' '),
      textNode('粗继续', ['strong']),
    ])
    assert.equal(result.text, '粗 粗继续')
    assert.deepEqual(result.inline, [{ type: 'text', text: '粗 粗继续', marks: ['strong'] }])
  })

  it('keeps href boundaries and merges only identical mark lists', () => {
    const result = normalizeInlineNodes([
      textNode('甲', ['link'], 'https://a.example'),
      textNode('乙', ['link'], 'https://a.example'),
      textNode('丙', ['link'], 'https://b.example'),
      textNode('丁', ['strong']),
      textNode('戊'),
    ])
    assert.equal(result.text, '甲乙丙丁戊')
    assert.deepEqual(result.inline, [
      { type: 'text', text: '甲乙', marks: ['link'], href: 'https://a.example' },
      { type: 'text', text: '丙', marks: ['link'], href: 'https://b.example' },
      { type: 'text', text: '丁', marks: ['strong'] },
      { type: 'text', text: '戊' },
    ])
  })

  it('strips invisible characters and treats unicode spaces as collapsible spaces', () => {
    const result = normalizeInlineNodes([textNode('a\u00adb\u200bc\ufeffd\u3000e\u00a0f')])
    assert.equal(result.text, 'abcd e f')
    assert.deepEqual(result.inline, [{ type: 'text', text: 'abcd e f' }])
  })

  it('keeps atomic math and image nodes, collapsing whitespace inside their text and around them', () => {
    const math: InlineNode = {
      type: 'math',
      math: { format: 'tex', source: 'a  +  b', display: false },
      text: '  $a  +  b$  ',
    }
    const image: InlineNode = {
      type: 'image',
      image: { assetId: 'asset-1', alt: '图  片' },
      text: '图  片',
    }
    const result = normalizeInlineNodes([
      textNode('  前  '),
      math,
      textNode('  中  '),
      image,
      textNode('  后  '),
    ])
    assert.equal(result.text, '前 $a + b$ 中 图 片 后')
    assert.deepEqual(result.inline, [
      { type: 'text', text: '前 ' },
      { type: 'math', math: { format: 'tex', source: 'a  +  b', display: false }, text: '$a + b$' },
      { type: 'text', text: ' 中 ' },
      { type: 'image', image: { assetId: 'asset-1', alt: '图  片' }, text: '图 片' },
      { type: 'text', text: ' 后' },
    ])
  })

  it('drops empty atoms and leading/trailing whitespace', () => {
    const result = normalizeInlineNodes([
      textNode('   '),
      { type: 'math', math: { format: 'tex', source: '', display: false }, text: '   ' },
      textNode('  只在  '),
    ])
    assert.equal(result.text, '只在')
    assert.deepEqual(result.inline, [{ type: 'text', text: '只在' }])
  })
})

describe('inlinePlainText and markList', () => {
  it('concatenates node.text for every node type', () => {
    const nodes: InlineNode[] = [
      textNode('甲'),
      { type: 'math', math: { format: 'tex', source: 'x', display: false }, text: '$x$' },
      { type: 'image', image: { assetId: 'a', alt: '图' }, text: '图' },
    ]
    assert.equal(inlinePlainText(nodes), '甲$x$图')
  })

  it('markList returns a fresh list and filters one mark without mutating the base', () => {
    const base = ['strong', 'link'] as const
    const copy = markList(undefined, base)
    assert.deepEqual(copy, ['strong', 'link'])
    assert.notEqual(copy, base)
    copy.push('code')
    assert.deepEqual(base, ['strong', 'link'])

    const without = markList('strong', base)
    assert.deepEqual(without, ['link'])
    assert.deepEqual(markList('del', base), ['strong', 'link'])
    assert.deepEqual(base, ['strong', 'link'])
  })
})

describe('normalizeImageMediaType and assetFileExtension', () => {
  it('normalises supported image MIME types and rejects others', () => {
    assert.equal(normalizeImageMediaType('image/png'), 'image/png')
    assert.equal(normalizeImageMediaType('IMAGE/JPEG; charset=utf-8'), 'image/jpeg')
    assert.equal(normalizeImageMediaType(' image/webp '), 'image/webp')
    assert.equal(normalizeImageMediaType('image/svg+xml'), 'image/svg+xml')
    assert.equal(normalizeImageMediaType('image/jpg'), 'image/jpg')
    assert.equal(normalizeImageMediaType('text/html'), undefined)
    assert.equal(normalizeImageMediaType('image/bmp'), undefined)
    assert.equal(normalizeImageMediaType(''), undefined)
    assert.equal(normalizeImageMediaType(undefined), undefined)
    assert.equal(normalizeImageMediaType(null), undefined)
  })

  it('maps media types to file extensions with a binary fallback', () => {
    assert.equal(assetFileExtension('image/png'), 'png')
    assert.equal(assetFileExtension('image/jpeg'), 'jpg')
    assert.equal(assetFileExtension('image/jpg'), 'jpg')
    assert.equal(assetFileExtension('image/gif'), 'gif')
    assert.equal(assetFileExtension('image/webp'), 'webp')
    assert.equal(assetFileExtension('image/svg+xml'), 'svg')
    assert.equal(assetFileExtension('application/octet-stream'), 'bin')
    assert.equal(assetFileExtension(''), 'bin')
  })
})

describe('imageDimensions', () => {
  it('reads PNG dimensions from the IHDR header', () => {
    const bytes = new Uint8Array(24)
    bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
    bytes.set([0x00, 0x00, 0x01, 0x40], 16) // width 320
    bytes.set([0x00, 0x00, 0x00, 0xc8], 20) // height 200
    assert.deepEqual(imageDimensions(bytes, 'image/png'), { width: 320, height: 200 })
    assert.deepEqual(imageDimensions(new Uint8Array(10), 'image/png'), {})
  })

  it('reads GIF dimensions from the logical screen descriptor', () => {
    const bytes = new Uint8Array(13)
    bytes.set(asciiBytes('GIF89a'), 0)
    bytes.set([0x03, 0x00], 6) // width 3
    bytes.set([0x02, 0x00], 8) // height 2
    assert.deepEqual(imageDimensions(bytes, 'image/gif'), { width: 3, height: 2 })
  })

  it('walks JPEG markers to the SOF segment', () => {
    const bytes = new Uint8Array([
      0xff, 0xd8, // SOI
      0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, // APP0 segment, skipped
      0xff, 0xc0, 0x00, 0x11, 0x08, // SOF0, length 17, precision 8
      0x00, 0x02, // height 2
      0x00, 0x03, // width 3
      0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, // components
    ])
    assert.deepEqual(imageDimensions(bytes, 'image/jpeg'), { width: 3, height: 2 })
  })

  it('reads WebP VP8X, VP8 and VP8L dimensions', () => {
    const vp8x = new Uint8Array(30)
    vp8x.set(asciiBytes('RIFF'), 0)
    vp8x.set(asciiBytes('WEBP'), 8)
    vp8x.set(asciiBytes('VP8X'), 12)
    vp8x.set([0x63, 0x00, 0x00], 24) // width - 1 = 99
    vp8x.set([0x31, 0x00, 0x00], 27) // height - 1 = 49
    assert.deepEqual(imageDimensions(vp8x, 'image/webp'), { width: 100, height: 50 })

    const vp8 = new Uint8Array(30)
    vp8.set(asciiBytes('RIFF'), 0)
    vp8.set(asciiBytes('WEBP'), 8)
    vp8.set(asciiBytes('VP8 '), 12)
    vp8.set([0x40, 0x01], 26) // width 320
    vp8.set([0xc8, 0x00], 28) // height 200
    assert.deepEqual(imageDimensions(vp8, 'image/webp'), { width: 320, height: 200 })

    const vp8l = new Uint8Array(30)
    vp8l.set(asciiBytes('RIFF'), 0)
    vp8l.set(asciiBytes('WEBP'), 8)
    vp8l.set(asciiBytes('VP8L'), 12)
    vp8l[20] = 0x2f
    const bits = 99 | (49 << 14) // width - 1 = 99, height - 1 = 49
    vp8l.set([bits & 0xff, (bits >>> 8) & 0xff, (bits >>> 16) & 0xff, (bits >>> 24) & 0xff], 21)
    assert.deepEqual(imageDimensions(vp8l, 'image/webp'), { width: 100, height: 50 })
  })

  it('reads SVG width/height attributes or falls back to the viewBox', () => {
    const encoder = new TextEncoder()
    assert.deepEqual(
      imageDimensions(encoder.encode('<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"></svg>'), 'image/svg+xml'),
      { width: 120, height: 80 },
    )
    assert.deepEqual(
      imageDimensions(encoder.encode("<svg viewBox='0 0 40 20'></svg>"), 'image/svg+xml'),
      { width: 40, height: 20 },
    )
    assert.deepEqual(imageDimensions(encoder.encode('<svg></svg>'), 'image/svg+xml'), {})
    assert.deepEqual(imageDimensions(encoder.encode('not svg'), 'image/svg+xml'), {})
  })

  it('returns an empty result for corrupt or unknown inputs', () => {
    assert.deepEqual(imageDimensions(new Uint8Array(0), 'image/png'), {})
    assert.deepEqual(imageDimensions(new Uint8Array([1, 2, 3]), 'image/unknown'), {})
    assert.deepEqual(imageDimensions(new Uint8Array([0xff, 0xd8, 0xff]), 'image/jpeg'), {})
  })
})

describe('decodeImageDataUri', () => {
  it('decodes base64 image payloads and reads their dimensions', () => {
    const asset = decodeImageDataUri(`data:image/png;base64,${TINY_PNG_BASE64}`)
    assert.ok(asset)
    assert.equal(asset.id, '')
    assert.equal(asset.mediaType, 'image/png')
    assert.equal(asset.width, 1)
    assert.equal(asset.height, 1)
    assert.deepEqual(asset.data, new Uint8Array(Buffer.from(TINY_PNG_BASE64, 'base64')))
    assert.equal(Buffer.from(asset.data).toString('base64'), TINY_PNG_BASE64)
  })

  it('accepts surrounding whitespace, base64 line breaks, media type parameters and case', () => {
    const wrapped = `${TINY_PNG_BASE64.slice(0, 20)}\n${TINY_PNG_BASE64.slice(20)}`
    const asset = decodeImageDataUri(`  DATA:IMAGE/PNG;charset=utf-8;base64,${wrapped}  `)
    assert.ok(asset)
    assert.equal(asset.mediaType, 'image/png')
    assert.equal(asset.data.byteLength, 68)
    assert.equal(asset.width, 1)
    assert.equal(asset.height, 1)
  })

  it('decodes percent-encoded non-base64 SVG payloads', () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="10"><rect width="20" height="10"/></svg>'
    const asset = decodeImageDataUri(`data:image/svg+xml;utf8,${encodeURIComponent(svg)}`)
    assert.ok(asset)
    assert.equal(asset.mediaType, 'image/svg+xml')
    assert.equal(new TextDecoder().decode(asset.data), svg)
    assert.equal(asset.width, 20)
    assert.equal(asset.height, 10)
  })

  it('rejects non-image, empty, malformed and unsupported payloads', () => {
    assert.equal(decodeImageDataUri('data:text/plain;base64,aGVsbG8='), undefined)
    assert.equal(decodeImageDataUri('data:image/png;base64,'), undefined)
    assert.equal(decodeImageDataUri('data:image/png;base64,not-base64!!'), undefined)
    assert.equal(decodeImageDataUri('data:image/bmp;base64,Qk0='), undefined)
    assert.equal(decodeImageDataUri('https://example.com/a.png'), undefined)
    assert.equal(decodeImageDataUri(''), undefined)
    assert.equal(decodeImageDataUri('data:image/svg+xml;utf8,%E0%A4%A'), undefined, 'invalid percent-encoding is rejected')
  })
})

describe('assetMetaOf and ASSET_ID_PATTERN', () => {
  it('projects metadata without leaking the payload bytes', () => {
    const meta = assetMetaOf({
      id: 'asset-1',
      mediaType: 'image/png',
      data: new Uint8Array([1, 2, 3, 4]),
      width: 12,
      height: 34,
      sha256: 'deadbeef',
    })
    assert.deepEqual(meta, {
      id: 'asset-1',
      mediaType: 'image/png',
      bytes: 4,
      width: 12,
      height: 34,
      sha256: 'deadbeef',
    })
    assert.equal('data' in meta, false)

    assert.deepEqual(
      assetMetaOf({ id: 'asset-2', mediaType: 'application/x-custom', data: new Uint8Array(2) }),
      { id: 'asset-2', mediaType: 'application/octet-stream', bytes: 2 },
    )
  })

  it('accepts only bounded single-segment asset ids', () => {
    for (const id of ['a', 'asset-1', 'A_b-9', 'a'.repeat(80)]) {
      assert.equal(ASSET_ID_PATTERN.test(id), true, id)
    }
    for (const id of ['', '-asset', '_asset', '../asset', 'asset/1', 'asset 1', 'a'.repeat(81), '资产']) {
      assert.equal(ASSET_ID_PATTERN.test(id), false, id)
    }
  })
})
