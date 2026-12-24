import test from 'node:test'
import assert from 'node:assert/strict'
import type { ChapterBlock, Page, PageSegment, ReadingReference } from '../../src/shared/contracts'
import {
  collectMarkRanges,
  mapChapterOffsetsToRange,
  mapLeafPointToChapterOffset,
  mapSelectionToRange,
  pageRenderedLength,
  positionFloatingToolbar,
  segmentLength,
  sliceSegmentText,
  slicesForSegment,
  slicesForSegmentFromChapter,
  toBlockRanges,
  toTextRange,
  type MarkRange,
} from '../../src/client/selection'

function makePage(): { page: Page; offsets: number[]; lengths: number[] } {
  const blocks: ChapterBlock[] = [
    { index: 0, type: 'heading', text: '第一章 起点', level: 1 },
    { index: 1, type: 'paragraph', text: 'Alpha beta gamma.' },
    { index: 2, type: 'paragraph', text: 'Delta epsilon.' },
  ]
  const offsets: number[] = []
  let chapterText = ''
  for (const block of blocks) {
    offsets.push(chapterText.length)
    chapterText += block.text + '\n\n'
  }
  chapterText = chapterText.slice(0, -2)
  const segments: PageSegment[] = [
    { blockIndex: 0, start: 0, end: blocks[0].text.length, chapterOffset: offsets[0] },
    { blockIndex: 1, start: 0, end: 6, chapterOffset: offsets[1] },
    { blockIndex: 2, start: 0, end: 5, chapterOffset: offsets[2] },
  ]
  const lengths = segments.map(segmentLength)
  const page: Page = {
    index: 3,
    chapterIndex: 0,
    chapterPageIndex: 0,
    segments,
    startOffset: 0,
    endOffset: chapterText.length,
    text: segments.map(segment => blocks[segment.blockIndex].text.slice(segment.start, segment.end)).join(''),
  }
  return { page, offsets, lengths }
}

test('page length and segment length helpers ignore empty/invalid ranges', () => {
  assert.equal(segmentLength({ start: 2, end: 7 }), 5)
  assert.equal(segmentLength({ start: 7, end: 2 }), 0)
  assert.equal(pageRenderedLength({ segments: [{ start: 0, end: 3 }, { start: 0, end: 4 }, { start: 1, end: 1 }] as PageSegment[] }), 7)
  assert.equal(pageRenderedLength({ segments: [] }), 0)
})

test('mapSelectionToRange maps a selection inside one segment', () => {
  const { page, offsets, lengths } = makePage()
  const l0 = lengths[0]
  // Inside the second segment: local 7..10 is "lph" of "Alpha ".
  const mapped = mapSelectionToRange(page, l0 + 2, l0 + 6)
  assert.deepEqual(mapped, { chapterIndex: 0, start: offsets[1] + 2, end: offsets[1] + 6 })
})

test('mapSelectionToRange maps selections at page start, page end and whole page', () => {
  const { page, offsets } = makePage()
  const total = pageRenderedLength(page)
  const last = page.segments[2]

  const atStart = mapSelectionToRange(page, 0, 3)
  assert.deepEqual(atStart, { chapterIndex: 0, start: 0, end: 3 })

  const atEnd = mapSelectionToRange(page, total - 4, total)
  assert.deepEqual(atEnd, { chapterIndex: 0, start: last.chapterOffset + 1, end: last.chapterOffset + 5 })

  const whole = mapSelectionToRange(page, 0, total)
  assert.deepEqual(whole, { chapterIndex: 0, start: 0, end: last.chapterOffset + 5 })
  assert.equal(offsets.length, 3)
})

test('mapSelectionToRange maps selections spanning multiple segments and blocks', () => {
  const { page, offsets, lengths } = makePage()
  const l0 = lengths[0]
  const l1 = lengths[1]
  // Last two characters of the heading through the first four of the paragraph.
  const mapped = mapSelectionToRange(page, l0 - 2, l0 + 4)
  assert.deepEqual(mapped, { chapterIndex: 0, start: offsets[0] + l0 - 2, end: offsets[1] + 4 })

  // Middle of the paragraph segment to the middle of the next block's segment.
  const across = mapSelectionToRange(page, l0 + 2, l0 + l1 + 3)
  assert.deepEqual(across, { chapterIndex: 0, start: offsets[1] + 2, end: offsets[2] + 3 })
})

test('mapSelectionToRange handles a whole segment and a segment split across the page', () => {
  const { page, offsets, lengths } = makePage()
  const l0 = lengths[0]
  const l1 = lengths[1]
  const wholeSegment = mapSelectionToRange(page, l0, l0 + l1)
  assert.deepEqual(wholeSegment, { chapterIndex: 0, start: offsets[1], end: offsets[1] + l1 })

  // Two non-contiguous slices of the same block appear as two segments: offsets follow chapterOffset.
  const split: Page = {
    index: 1,
    chapterIndex: 5,
    chapterPageIndex: 0,
    segments: [
      { blockIndex: 0, start: 0, end: 3, chapterOffset: 10 },
      { blockIndex: 0, start: 8, end: 11, chapterOffset: 18 },
    ],
    startOffset: 10,
    endOffset: 21,
    text: 'abcdef',
  }
  assert.deepEqual(mapSelectionToRange(split, 0, 6), { chapterIndex: 5, start: 10, end: 21 })
  assert.deepEqual(mapSelectionToRange(split, 2, 4), { chapterIndex: 5, start: 12, end: 19 })
  assert.deepEqual(mapSelectionToRange(split, 3, 3), null)
})

test('mapSelectionToRange normalizes reversed ranges and clamps to the page', () => {
  const { page } = makePage()
  const total = pageRenderedLength(page)
  assert.deepEqual(mapSelectionToRange(page, 10, 4), mapSelectionToRange(page, 4, 10))
  assert.deepEqual(mapSelectionToRange(page, -20, 3), { chapterIndex: 0, start: 0, end: 3 })
  assert.deepEqual(mapSelectionToRange(page, total + 5, total + 50), null)
  assert.deepEqual(mapSelectionToRange(page, -5, total + 50), mapSelectionToRange(page, 0, total))
})

test('mapSelectionToRange rejects collapsed, non-finite and empty-page selections', () => {
  const { page } = makePage()
  assert.equal(mapSelectionToRange(page, 5, 5), null)
  assert.equal(mapSelectionToRange(page, 0, 0), null)
  assert.equal(mapSelectionToRange(page, Number.NaN, 4), null)
  assert.equal(mapSelectionToRange(page, 1, Number.POSITIVE_INFINITY), null)
  const empty: Page = { index: 0, chapterIndex: 0, chapterPageIndex: 0, segments: [], startOffset: 0, endOffset: 0, text: '' }
  assert.equal(mapSelectionToRange(empty, 0, 1), null)
})

test('mapSelectionToRange skips zero-length segments', () => {
  const page: Page = {
    index: 0,
    chapterIndex: 2,
    chapterPageIndex: 0,
    segments: [
      { blockIndex: 0, start: 0, end: 4, chapterOffset: 100 },
      { blockIndex: 1, start: 3, end: 3, chapterOffset: 50 },
      { blockIndex: 2, start: 0, end: 3, chapterOffset: 130 },
    ],
    startOffset: 100,
    endOffset: 87,
    text: 'abcdefg',
  }
  assert.deepEqual(mapSelectionToRange(page, 3, 5), { chapterIndex: 2, start: 103, end: 131 })
  assert.equal(pageRenderedLength(page), 7)
})

test('sliceSegmentText returns the whole segment with no marks and never loses text', () => {
  const text = 'The quick brown fox jumps over the lazy dog.'
  const slices = sliceSegmentText(text, 4, 19, [])
  assert.equal(slices.length, 1)
  assert.equal(slices[0].text, 'quick brown fox')
  assert.equal(slices[0].highlight, false)
  assert.equal(slices[0].quote, false)
  assert.equal(slices[0].start, 4)
  assert.equal(slices[0].end, 19)
  assert.equal(slices.map(s => s.text).join(''), text.slice(4, 19))
})

test('sliceSegmentText splits a highlight inside a segment', () => {
  const text = 'The quick brown fox jumps over the lazy dog.'
  const slices = sliceSegmentText(text, 4, 19, [{ start: 10, end: 15, kind: 'highlight' }])
  assert.deepEqual(slices.map(s => s.text), ['quick ', 'brown', ' fox'])
  assert.deepEqual(slices.map(s => [s.highlight, s.quote]), [[false, false], [true, false], [false, false]])
  assert.deepEqual(slices.map(s => [s.start, s.end]), [[4, 10], [10, 15], [15, 19]])
  assert.equal(slices.map(s => s.text).join(''), text.slice(4, 19))
})

test('sliceSegmentText splits overlapping highlight and quote ranges into both-kind slices', () => {
  const text = 'The quick brown fox jumps over the lazy dog.'
  const ranges: MarkRange[] = [
    { start: 7, end: 14, kind: 'highlight' }, // "ck brow"
    { start: 11, end: 18, kind: 'quote' },     // "rown fo" (overlaps)
  ]
  // Segment 4..19 => "quick brown fox"; boundaries: 4 | 7 | 11 | 14 | 18 | 19
  const slices = sliceSegmentText(text, 4, 19, ranges)
  assert.deepEqual(slices.map(s => s.text), ['qui', 'ck b', 'row', 'n fo', 'x'])
  assert.deepEqual(slices.map(s => [s.highlight, s.quote]), [[false, false], [true, false], [true, true], [false, true], [false, false]])
  assert.equal(slices.map(s => s.text).join(''), 'quick brown fox')
  assert.deepEqual(slices.map(s => [s.start, s.end]), [[4, 7], [7, 11], [11, 14], [14, 18], [18, 19]])
})

test('sliceSegmentText merges adjacent and overlapping ranges of the same kind without gaps', () => {
  const text = '0123456789abcdefghij'
  const adjacent = sliceSegmentText(text, 0, 20, [
    { start: 2, end: 6, kind: 'highlight' },
    { start: 6, end: 9, kind: 'highlight' },
    { start: 12, end: 15, kind: 'quote' },
  ])
  assert.deepEqual(adjacent.map(s => s.text), ['01', '2345678', '9ab', 'cde', 'fghij'])
  assert.deepEqual(adjacent.map(s => [s.highlight, s.quote]), [[false, false], [true, false], [false, false], [false, true], [false, false]])

  const overlapping = sliceSegmentText(text, 0, 20, [
    { start: 3, end: 10, kind: 'highlight' },
    { start: 7, end: 14, kind: 'highlight' },
  ])
  assert.deepEqual(overlapping.map(s => s.text), ['012', '3456789abcd', 'efghij'])
  assert.deepEqual(overlapping.map(s => s.highlight), [false, true, false])
  assert.equal(overlapping.map(s => s.text).join(''), text)
  assert.deepEqual([overlapping[1].start, overlapping[1].end], [3, 14])
})

test('sliceSegmentText clips ranges that extend beyond the segment and ignores invalid ones', () => {
  const text = 'abcdefghij'
  const slices = sliceSegmentText(text, 3, 7, [
    { start: 0, end: 5, kind: 'highlight' },   // clips to 3..5
    { start: 6, end: 20, kind: 'quote' },      // clips to 6..7
    { start: 8, end: 9, kind: 'highlight' },   // outside
    { start: 5, end: 5, kind: 'highlight' },   // empty
    { start: 6, end: 2, kind: 'quote' },       // reversed
  ])
  assert.deepEqual(slices.map(s => s.text), ['de', 'f', 'g'])
  assert.deepEqual(slices.map(s => [s.highlight, s.quote]), [[true, false], [false, false], [false, true]])
  assert.equal(slices.map(s => s.text).join(''), text.slice(3, 7))
})

test('sliceSegmentText covers a whole segment with one range and handles degenerate segments', () => {
  const text = 'abcdef'
  const all = sliceSegmentText(text, 1, 5, [{ start: 0, end: 100, kind: 'quote' }])
  assert.equal(all.length, 1)
  assert.deepEqual(all[0], { start: 1, end: 5, text: 'bcde', highlight: false, quote: true })

  assert.deepEqual(sliceSegmentText(text, 3, 3, [{ start: 0, end: 6, kind: 'highlight' }]), [])
  assert.deepEqual(sliceSegmentText('', 0, 0, []), [])
  assert.deepEqual(sliceSegmentText(text, 10, 20, []), [])

  const clamped = sliceSegmentText('abc', -3, 99, [])
  assert.deepEqual(clamped.map(s => s.text), ['abc'])
})

test('sliceSegmentText is stable for randomized overlapping ranges', () => {
  const text = '阅读是一段很长很长的文字，with some ASCII 12345 mixed in。'
  let seed = 20261221
  const random = (max: number): number => {
    seed = (seed * 1664525 + 1013904223) >>> 0
    return seed % max
  }
  for (let round = 0; round < 200; round += 1) {
    const ranges: MarkRange[] = []
    for (let i = 0; i < 6; i += 1) {
      const a = random(text.length + 4)
      const b = random(text.length + 4)
      ranges.push({ start: Math.min(a, b), end: Math.max(a, b), kind: i % 2 === 0 ? 'highlight' : 'quote' })
    }
    const segStart = random(text.length)
    const segEnd = segStart + random(text.length - segStart + 1)
    const slices = sliceSegmentText(text, segStart, segEnd, ranges)
    assert.equal(slices.map(s => s.text).join(''), text.slice(segStart, segEnd))
    for (let i = 0; i < slices.length; i += 1) {
      assert.ok(slices[i].text.length > 0)
      if (i > 0) assert.equal(slices[i].start, slices[i - 1].end)
      const slice = slices[i]
      // Slices never cross a mark boundary, so a slice is marked when a range of that
      // kind covers its first character (adjacent ranges merge into one continuous mark).
      const highlight = ranges.some(r => r.kind === 'highlight' && r.start < r.end && r.start <= slice.start && r.end > slice.start)
      const quote = ranges.some(r => r.kind === 'quote' && r.start < r.end && r.start <= slice.start && r.end > slice.start)
      assert.equal(slice.highlight, highlight)
      assert.equal(slice.quote, quote)
      if (i > 0) {
        assert.ok(slices[i - 1].highlight !== slice.highlight || slices[i - 1].quote !== slice.quote, 'adjacent equal slices must be merged')
      }
    }
  }
})

test('slicesForSegment uses segment bounds and matches sliceSegmentText', () => {
  const segment: PageSegment = { blockIndex: 1, start: 2, end: 8, chapterOffset: 40 }
  const marks: MarkRange[] = [{ start: 5, end: 7, kind: 'quote' }]
  assert.deepEqual(slicesForSegment('abcdefghij', segment, marks), sliceSegmentText('abcdefghij', 2, 8, marks))
})

test('toBlockRanges converts chapter-absolute marks to block-text offsets using segment.chapterOffset - segment.start', () => {
  const segment: PageSegment = { blockIndex: 2, start: 5, end: 15, chapterOffset: 120 }
  assert.deepEqual(toBlockRanges(segment, [{ start: 125, end: 132, kind: 'highlight' }, { start: 140, end: 144, kind: 'quote' }]), [
    { start: 10, end: 17, kind: 'highlight' },
    { start: 25, end: 29, kind: 'quote' },
  ])
  // Two segments of the same block derive the same block start and therefore the same local ranges.
  const firstHalf: PageSegment = { blockIndex: 2, start: 0, end: 9, chapterOffset: 115 }
  const secondHalf: PageSegment = { blockIndex: 2, start: 12, end: 20, chapterOffset: 127 }
  assert.deepEqual(toBlockRanges(firstHalf, [{ start: 120, end: 128, kind: 'quote' }]), [{ start: 5, end: 13, kind: 'quote' }])
  assert.deepEqual(toBlockRanges(secondHalf, [{ start: 120, end: 128, kind: 'quote' }]), [{ start: 5, end: 13, kind: 'quote' }])
})

test('regression: a chapter-absolute quote/highlight only marks its own range inside the right block and segment', () => {
  const blocks: ChapterBlock[] = [
    { index: 0, type: 'paragraph', text: '第一段是引言，用来把读者带进这一章的主题，内容足够长以避免任何巧合。' },
    { index: 1, type: 'paragraph', text: '第二段里有一句值得引用的话：共读让阅读从独处变成对话。后面还有补充说明。' },
    { index: 2, type: 'paragraph', text: '第三段完全无关，它只是继续讲述另一个话题，但这一段故意写得比较长比较长，以便在错误地使用章节绝对偏移作为块内偏移时也会被误标记，这种情况绝不应该发生。'.repeat(2) },
    { index: 3, type: 'paragraph', text: '第四段是结尾，同样不该出现任何标记。' },
  ]
  const offsets: number[] = []
  let cursor = 0
  for (const block of blocks) {
    offsets.push(cursor)
    cursor += block.text.length + 2
  }
  const phrase = '共读让阅读从独处变成对话'
  const localStart = blocks[1].text.indexOf(phrase)
  assert.ok(localStart > 3)
  const absStart = offsets[1] + localStart
  const absEnd = absStart + phrase.length
  // Highlights: [0,4) "共读让阅" and [6,12) "独处变成对话". Quote: [2,8) "让阅读从独处".
  const highlights = [
    ref(0, absStart, absStart + 4, 'highlight'),
    ref(0, absStart + 6, absStart + 12, 'highlight'),
  ]
  const quotes = [ref(0, absStart + 2, absStart + 8, 'quote')]
  const marks = collectMarkRanges(0, highlights, quotes)
  assert.equal(marks.length, 3)

  // A realistic page: the whole first and third blocks plus a middle slice of the second block.
  const segments: PageSegment[] = [
    { blockIndex: 0, start: 0, end: blocks[0].text.length, chapterOffset: offsets[0] },
    { blockIndex: 1, start: 3, end: blocks[1].text.length - 4, chapterOffset: offsets[1] + 3 },
    { blockIndex: 2, start: 0, end: blocks[2].text.length, chapterOffset: offsets[2] },
    { blockIndex: 3, start: 0, end: 3, chapterOffset: offsets[3] },
  ]
  const perSegment = segments.map(segment => slicesForSegmentFromChapter(blocks[segment.blockIndex].text, segment, marks))

  // Blocks that do not contain the marked chapter range stay completely unmarked.
  for (const index of [0, 2, 3]) {
    assert.equal(perSegment[index].length, 1, `block ${index} should not be split`)
    assert.equal(perSegment[index][0].highlight, false, `block ${index} must not be highlighted`)
    assert.equal(perSegment[index][0].quote, false, `block ${index} must not be quoted`)
  }

  // Every segment still renders exactly its own text, in order.
  segments.forEach((segment, index) => {
    const expected = blocks[segment.blockIndex].text.slice(segment.start, segment.end)
    assert.equal(perSegment[index].map(slice => slice.text).join(''), expected)
  })

  const marked = perSegment[1]
  assert.ok(marked.some(slice => slice.highlight || slice.quote))
  assert.equal(marked.filter(slice => slice.highlight).map(slice => slice.text).join(''), '共读让阅' + '独处变成对话')
  assert.equal(marked.filter(slice => slice.quote).map(slice => slice.text).join(''), '让阅读从独处')
  assert.equal(marked.filter(slice => slice.highlight && slice.quote).map(slice => slice.text).join(''), '让阅独处')
  // The marked slices are confined to the phrase inside the second block's displayed slice.
  const markedText = marked.filter(slice => slice.highlight || slice.quote).map(slice => slice.text).join('')
  assert.equal(markedText, '共读让阅读从独处变成对话')
  assert.ok(blocks[1].text.slice(segments[1].start, segments[1].end).includes(markedText))
  // Passing raw chapter marks would have falsely marked other blocks; the helper must never do that.
  assert.equal(sliceSegmentText(blocks[2].text, 0, blocks[2].text.length, marks).some(slice => slice.highlight || slice.quote), true)
  assert.equal(slicesForSegmentFromChapter(blocks[2].text, segments[2], marks).some(slice => slice.highlight || slice.quote), false)
  assert.equal(absEnd, absStart + 12)
})

function ref(chapterIndex: number, start: number, end: number, kind: ReadingReference['kind']): ReadingReference {
  return {
    id: `${kind}-${chapterIndex}-${start}-${end}`,
    bookId: 'book',
    chapterIndex,
    start,
    end,
    chapterTitle: 'Chapter',
    pageIndex: 0,
    quote: 'quote',
    before: '',
    after: '',
    kind,
    createdAt: 1,
  }
}

test('collectMarkRanges keeps only matching chapter/kind ranges and clamps negative starts', () => {
  const highlights = [
    ref(0, 5, 9, 'highlight'),
    ref(1, 0, 4, 'highlight'),  // other chapter
    ref(0, 2, 2, 'highlight'),  // empty
    ref(0, 9, 3, 'highlight'),  // reversed
    ref(0, 1, 4, 'quote'),      // wrong kind in highlights array
    ref(0, -3, 2, 'highlight'), // clamped to 0
  ]
  const quotes = [
    ref(0, 7, 12, 'quote'),
    ref(0, 8, 9, 'highlight'),  // wrong kind in pending quotes: must NOT become a quote mark
    ref(2, 0, 3, 'quote'),      // other chapter
  ]
  const marks = collectMarkRanges(0, highlights, quotes)
  assert.deepEqual(marks, [
    { start: 5, end: 9, kind: 'highlight', id: 'highlight-0-5-9', color: 'yellow' },
    { start: 0, end: 2, kind: 'highlight', id: 'highlight-0--3-2', color: 'yellow' },
    { start: 7, end: 12, kind: 'quote' },
  ])
})

test('collectMarkRanges + sliceSegmentText: a highlighter never leaks into another chapter', () => {
  const text = '0123456789'
  const marksForCh0 = collectMarkRanges(0, [ref(1, 0, 10, 'highlight')], [])
  assert.deepEqual(sliceSegmentText(text, 0, 10, marksForCh0).map(s => s.highlight), [false])
  const marksForCh1 = collectMarkRanges(1, [ref(1, 2, 6, 'highlight')], [ref(1, 4, 8, 'quote')])
  const slices = sliceSegmentText(text, 0, 10, marksForCh1)
  assert.deepEqual(slices.map(s => [s.text, s.highlight, s.quote]), [
    ['01', false, false],
    ['23', true, false],
    ['45', true, true],
    ['67', false, true],
    ['89', false, false],
  ])
})

test('collectMarkRanges preserves highlight ids and colors; slices carry them for click-to-edit', () => {
  const green = { ...ref(0, 10, 15, 'highlight'), id: 'hl-green', color: 'green' as const }
  const marks = collectMarkRanges(0, [green], [])
  assert.deepEqual(marks, [{ start: 10, end: 15, kind: 'highlight', id: 'hl-green', color: 'green' }])
  const slices = sliceSegmentText('The quick brown fox jumps over the lazy dog.', 4, 19, marks)
  assert.deepEqual(slices.map(s => s.text), ['quick ', 'brown', ' fox'])
  const hit = slices.find(s => s.highlight)
  assert.equal(hit?.highlightId, 'hl-green')
  assert.equal(hit?.highlightColor, 'green')
  assert.equal(slices.filter(s => !s.highlight).every(s => s.highlightId === undefined && s.highlightColor === undefined), true)
})

test('overlapping highlights: the newest range owns the overlap and different colors never merge', () => {
  const marks: MarkRange[] = [
    { start: 2, end: 8, kind: 'highlight', id: 'old', color: 'yellow' },
    { start: 5, end: 11, kind: 'highlight', id: 'new', color: 'purple' },
  ]
  const slices = sliceSegmentText('0123456789abcd', 0, 14, marks)
  assert.deepEqual(slices.map(s => s.text), ['01', '234', '56789a', 'bcd'])
  assert.deepEqual(slices.map(s => [s.highlight, s.highlightId ?? null, s.highlightColor ?? null]), [
    [false, null, null],
    [true, 'old', 'yellow'],
    [true, 'new', 'purple'],
    [false, null, null],
  ])
  assert.equal(slices.map(s => s.text).join(''), '0123456789abcd')
})

test('chapter marks keep id and color through block-coordinate conversion', () => {
  const marks: MarkRange[] = [
    { start: 125, end: 132, kind: 'highlight', id: 'hl-1', color: 'pink' },
    { start: 140, end: 144, kind: 'quote' },
  ]
  const segment: PageSegment = { blockIndex: 2, start: 5, end: 15, chapterOffset: 120 }
  assert.deepEqual(toBlockRanges(segment, marks), [
    { start: 10, end: 17, kind: 'highlight', id: 'hl-1', color: 'pink' },
    { start: 25, end: 29, kind: 'quote' },
  ])
  const slices = slicesForSegmentFromChapter('0123456789abcdefghij', segment, marks)
  assert.deepEqual(slices.filter(s => s.highlight).map(s => [s.text, s.highlightId, s.highlightColor]), [['abcde', 'hl-1', 'pink']])
})

test('toTextRange converts the mapped selection into the RPC range shape', () => {
  assert.deepEqual(toTextRange('book-9', { chapterIndex: 3, start: 12, end: 20 }), {
    bookId: 'book-9', chapterIndex: 3, start: 12, end: 20,
  })
})

test('positionFloatingToolbar centers above the selection when there is room', () => {
  const pos = positionFloatingToolbar({ left: 300, top: 200, width: 80, height: 20 }, { width: 800, height: 600 }, { width: 252, height: 42 })
  assert.equal(pos.placement, 'top')
  assert.equal(pos.left, 214)
  assert.equal(pos.top, 150)
  assert.equal(pos.arrowX, 126)
})

test('positionFloatingToolbar flips below when the selection is near the top edge', () => {
  const pos = positionFloatingToolbar({ left: 300, top: 4, width: 80, height: 20 }, { width: 800, height: 600 }, { width: 252, height: 42 })
  assert.equal(pos.placement, 'bottom')
  assert.equal(pos.top, 32)
  assert.equal(pos.left, 214)
  assert.equal(pos.arrowX, 126)
})

test('positionFloatingToolbar clamps horizontally and keeps the arrow attached', () => {
  const left = positionFloatingToolbar({ left: 0, top: 200, width: 10, height: 20 }, { width: 800, height: 600 }, { width: 252, height: 42 })
  assert.equal(left.left, 8)
  assert.equal(left.arrowX, 16)

  const right = positionFloatingToolbar({ left: 795, top: 200, width: 10, height: 20 }, { width: 800, height: 600 }, { width: 252, height: 42 })
  assert.equal(right.left, 540)
  assert.equal(right.arrowX, 236)
})

test('positionFloatingToolbar chooses below near the bottom and still stays inside tiny containers', () => {
  const bottom = positionFloatingToolbar({ left: 300, top: 570, width: 80, height: 20 }, { width: 800, height: 600 }, { width: 252, height: 42 })
  assert.equal(bottom.placement, 'top')
  assert.equal(bottom.top, 520)

  const tiny = positionFloatingToolbar({ left: 20, top: 10, width: 10, height: 10 }, { width: 200, height: 100 }, { width: 252, height: 42 })
  assert.equal(tiny.left, 8)
  assert.equal(tiny.placement, 'bottom')
  assert.equal(tiny.top, 28)

  const shorter = positionFloatingToolbar({ left: 0, top: 0, width: 0, height: 0 }, { width: 120, height: 30 }, { width: 252, height: 42 })
  assert.equal(shorter.left, 8)
  assert.equal(shorter.top, 8)
  assert.ok(shorter.arrowX >= 16 && shorter.arrowX <= 236)
})

test('mapLeafPointToChapterOffset maps leaf-local UTF-16 offsets into chapter coordinates', () => {
  const leaf = { start: 100, end: 106, atomic: false }
  assert.equal(mapLeafPointToChapterOffset(leaf, 0), 100)
  assert.equal(mapLeafPointToChapterOffset(leaf, 3), 103)
  assert.equal(mapLeafPointToChapterOffset(leaf, 6), 106)
  // Out-of-leaf offsets clamp to the leaf bounds instead of leaking into neighbouring text.
  assert.equal(mapLeafPointToChapterOffset(leaf, 99), 106)
  assert.equal(mapLeafPointToChapterOffset(leaf, -5), 100)
  // Non-finite offsets fall back to the boundary edge.
  assert.equal(mapLeafPointToChapterOffset(leaf, Number.NaN, 'start'), 100)
  assert.equal(mapLeafPointToChapterOffset(leaf, Number.POSITIVE_INFINITY, 'end'), 106)
  // Astral characters count as two UTF-16 code units, like Range.toString().length.
  const astral = { start: 10, end: 12, atomic: false }
  assert.equal(mapLeafPointToChapterOffset(astral, '😀'.length), 12)
})

test('mapLeafPointToChapterOffset treats atomic leaves as unsplittable units', () => {
  const atom = { start: 40, end: 47, atomic: true }
  assert.equal(mapLeafPointToChapterOffset(atom, 0, 'start'), 40)
  assert.equal(mapLeafPointToChapterOffset(atom, 3, 'start'), 40)
  assert.equal(mapLeafPointToChapterOffset(atom, 0, 'end'), 40)
  assert.equal(mapLeafPointToChapterOffset(atom, 1, 'end'), 47)
  assert.equal(mapLeafPointToChapterOffset(atom, 99, 'end'), 47)
})

test('mapChapterOffsetsToRange validates, orders and clamps mapped chapter offsets to the page', () => {
  const page = { chapterIndex: 2, startOffset: 100, endOffset: 140 }
  assert.deepEqual(mapChapterOffsetsToRange(page, 103, 122), { chapterIndex: 2, start: 103, end: 122 })
  assert.deepEqual(mapChapterOffsetsToRange(page, 122, 103), { chapterIndex: 2, start: 103, end: 122 })
  assert.deepEqual(mapChapterOffsetsToRange(page, 12, 999), { chapterIndex: 2, start: 100, end: 140 })
  assert.deepEqual(mapChapterOffsetsToRange(page, 120, 130, 125), { chapterIndex: 2, start: 120, end: 125 })
  assert.equal(mapChapterOffsetsToRange(page, 200, 300), null)
  assert.equal(mapChapterOffsetsToRange(page, 120, 120), null)
  assert.equal(mapChapterOffsetsToRange(page, Number.NaN, 110), null)
  assert.equal(mapChapterOffsetsToRange(page, 110, Number.POSITIVE_INFINITY), null)
  assert.equal(mapChapterOffsetsToRange({ chapterIndex: 0, startOffset: 0, endOffset: 0 }, 0, 0), null)
})
