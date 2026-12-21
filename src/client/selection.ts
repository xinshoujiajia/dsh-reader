/**
 * Pure text-position logic for the reading pane:
 * - map a DOM selection (expressed as local UTF-16 offsets in the rendered page) to
 *   absolute chapter offsets;
 * - split segment text into highlight/quote slices without losing or reordering a character;
 * - place the floating selection toolbar inside the reader root.
 */
import type {
  Page,
  PageSegment,
  ReadingReference,
  TextRange,
} from '../shared/contracts'

export interface PageLocalSelection {
  chapterIndex: number
  /** Inclusive UTF-16 offset in chapter.text. */
  start: number
  /** Exclusive UTF-16 offset in chapter.text. */
  end: number
}

/** Length of the text the page renders for one segment (negative/invalid ranges count as 0). */
export function segmentLength(segment: Pick<PageSegment, 'start' | 'end'>): number {
  return Math.max(0, segment.end - segment.start)
}

/** Total length of the rendered page text, in UTF-16 code units. */
export function pageRenderedLength(page: Pick<Page, 'segments'>): number {
  let total = 0
  for (const segment of page.segments) total += segmentLength(segment)
  return total
}

/**
 * Translate local offsets in the rendered page text (segments concatenated in order)
 * into an absolute chapter range. Offsets are clamped to the page; a collapsed or
 * out-of-range selection returns null.
 */
export function mapSelectionToRange(page: Page, localStart: number, localEnd: number): PageLocalSelection | null {
  if (!Number.isFinite(localStart) || !Number.isFinite(localEnd)) return null
  const total = pageRenderedLength(page)
  if (total <= 0) return null
  const a = Math.max(0, Math.min(Math.min(localStart, localEnd), total))
  const b = Math.max(0, Math.min(Math.max(localStart, localEnd), total))
  if (a >= b) return null

  let cursor = 0
  let start: number | null = null
  let end: number | null = null
  for (const segment of page.segments) {
    const length = segmentLength(segment)
    const segStart = cursor
    const segEnd = cursor + length
    cursor = segEnd
    if (length === 0) continue
    // Overlap of the selection [a, b) with this segment [segStart, segEnd).
    if (b <= segStart || a >= segEnd) continue
    const from = Math.max(a, segStart) - segStart
    const to = Math.min(b, segEnd) - segStart
    if (start === null) start = segment.chapterOffset + from
    end = segment.chapterOffset + to
  }
  if (start === null || end === null || end <= start) return null
  return { chapterIndex: page.chapterIndex, start, end }
}

export type MarkKind = 'highlight' | 'quote'

export interface MarkRange {
  start: number
  end: number
  kind: MarkKind
}

/** A contiguous, styled piece of one rendered block segment. */
export interface TextSlice {
  /** UTF-16 offsets relative to the owning block text. */
  start: number
  end: number
  text: string
  highlight: boolean
  quote: boolean
}

/**
 * Collect the chapter-local ranges that should be drawn for a page. Highlights come
 * only from `snapshot.highlights` (kind highlight); quotes only from pending references
 * (kind quote). Ranges from other chapters or with invalid bounds are ignored.
 */
export function collectMarkRanges(
  chapterIndex: number,
  highlights: readonly Pick<ReadingReference, 'chapterIndex' | 'start' | 'end' | 'kind'>[],
  quotes: readonly Pick<ReadingReference, 'chapterIndex' | 'start' | 'end' | 'kind'>[],
): MarkRange[] {
  const marks: MarkRange[] = []
  for (const item of highlights) {
    if (item.kind !== 'highlight' || item.chapterIndex !== chapterIndex) continue
    const start = Math.max(0, item.start)
    const end = item.end
    if (end > start) marks.push({ start, end, kind: 'highlight' })
  }
  for (const item of quotes) {
    if (item.kind !== 'quote' || item.chapterIndex !== chapterIndex) continue
    const start = Math.max(0, item.start)
    const end = item.end
    if (end > start) marks.push({ start, end, kind: 'quote' })
  }
  return marks
}

function sameFlags(a: TextSlice, b: boolean, c: boolean): boolean {
  return a.highlight === b && a.quote === c
}

/**
 * Split `blockText.slice(segStart, segEnd)` at every highlight/quote boundary that
 * overlaps the segment. The returned slices are contiguous, cover the whole segment
 * exactly once, and `slices.map(s => s.text).join('') === blockText.slice(segStart, segEnd)`.
 * Overlapping and adjacent ranges are supported (a slice can be both highlighted and quoted).
 */
export function sliceSegmentText(
  blockText: string,
  segStart: number,
  segEnd: number,
  ranges: readonly MarkRange[],
): TextSlice[] {
  const length = blockText.length
  const start = Math.max(0, Math.min(segStart, length))
  const end = Math.max(start, Math.min(segEnd, length))
  if (start >= end) return []

  const clipped: MarkRange[] = []
  const boundaries = new Set<number>([start, end])
  for (const range of ranges) {
    const from = Math.max(start, Math.max(0, range.start))
    const to = Math.min(end, range.end)
    if (to <= from) continue
    clipped.push({ start: from, end: to, kind: range.kind })
    boundaries.add(from)
    boundaries.add(to)
  }
  const points = [...boundaries].sort((a, b) => a - b)
  const slices: TextSlice[] = []
  for (let i = 0; i < points.length - 1; i += 1) {
    const from = points[i]
    const to = points[i + 1]
    if (to <= from) continue
    let highlight = false
    let quote = false
    for (const range of clipped) {
      if (range.kind === 'highlight' && range.start <= from && range.end >= to) highlight = true
      if (range.kind === 'quote' && range.start <= from && range.end >= to) quote = true
    }
    const previous = slices[slices.length - 1]
    if (previous !== undefined && sameFlags(previous, highlight, quote)) {
      previous.end = to
      previous.text += blockText.slice(from, to)
    } else {
      slices.push({ start: from, end: to, text: blockText.slice(from, to), highlight, quote })
    }
  }
  return slices
}

/** Convenience wrapper: slice the text of one page segment against collected chapter marks. */
export function slicesForSegment(blockText: string, segment: PageSegment, marks: readonly MarkRange[]): TextSlice[] {
  return sliceSegmentText(blockText, segment.start, segment.end, marks)
}

/**
 * Convert chapter-absolute mark ranges into offsets relative to the owning block's text.
 * `segment.chapterOffset - segment.start` is where the block begins in chapter.text, so
 * subtracting it from a chapter mark turns the mark into block-text coordinates that
 * `sliceSegmentText` can compare with the segment's `start`/`end`.
 */
export function toBlockRanges(
  segment: Pick<PageSegment, 'chapterOffset' | 'start'>,
  chapterMarks: readonly MarkRange[],
): MarkRange[] {
  const blockStart = segment.chapterOffset - segment.start
  return chapterMarks.map(mark => ({
    start: mark.start - blockStart,
    end: mark.end - blockStart,
    kind: mark.kind,
  }))
}

/**
 * Slice one page segment using ranges expressed in chapter.text offsets (the output of
 * `collectMarkRanges`). Always use this for real pages: comparing chapter offsets directly
 * with block-relative segment bounds would falsely mark every block whose text is long
 * enough to reach the chapter offset.
 */
export function slicesForSegmentFromChapter(
  blockText: string,
  segment: PageSegment,
  chapterMarks: readonly MarkRange[],
): TextSlice[] {
  return sliceSegmentText(blockText, segment.start, segment.end, toBlockRanges(segment, chapterMarks))
}

/** Convert a page-local selection into the range shape accepted by addHighlight/addReference. */
export function toTextRange(bookId: string, selection: PageLocalSelection): TextRange {
  return { bookId, chapterIndex: selection.chapterIndex, start: selection.start, end: selection.end }
}

export interface ToolbarPosition {
  left: number
  top: number
  placement: 'top' | 'bottom'
  /** Horizontal center of the selection, relative to the toolbar's left edge. */
  arrowX: number
}

export interface AnchorRect {
  left: number
  top: number
  width: number
  height: number
}

/**
 * Place a floating toolbar inside a container, centered over the selection rect
 * (both already relative to the container). Prefers above the selection; flips below
 * when there is not enough room; always clamps to the container padding.
 */
export function positionFloatingToolbar(
  anchor: AnchorRect,
  container: { width: number; height: number },
  toolbar: { width: number; height: number },
  gap = 8,
  padding = 8,
): ToolbarPosition {
  const safeWidth = Math.max(0, container.width)
  const safeHeight = Math.max(0, container.height)
  const maxLeft = Math.max(padding, safeWidth - toolbar.width - padding)
  const center = anchor.left + anchor.width / 2
  const left = Math.max(padding, Math.min(center - toolbar.width / 2, maxLeft))

  const spaceAbove = anchor.top - padding
  const spaceBelow = safeHeight - (anchor.top + anchor.height) - padding
  const fitsAbove = spaceAbove >= toolbar.height + gap
  const fitsBelow = spaceBelow >= toolbar.height + gap
  const placement: 'top' | 'bottom' = fitsAbove || (!fitsBelow && spaceAbove >= spaceBelow) ? 'top' : 'bottom'
  const maxTop = Math.max(padding, safeHeight - toolbar.height - padding)
  const rawTop = placement === 'top'
    ? anchor.top - gap - toolbar.height
    : anchor.top + anchor.height + gap
  const top = Math.max(padding, Math.min(rawTop, maxTop))
  const arrowX = Math.max(16, Math.min(center - left, toolbar.width - 16))
  return { left, top, placement, arrowX }
}
