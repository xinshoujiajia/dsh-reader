/**
 * Pure text-position logic for the reading pane:
 * - map a DOM selection (expressed as local UTF-16 offsets in the rendered page) to
 *   absolute chapter offsets;
 * - split segment text into highlight/quote slices without losing or reordering a character;
 * - place the floating selection toolbar inside the reader root.
 */
import type {
  HighlightColor,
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

/** One rendered text leaf or atomic node, described by its absolute chapter offsets. */
export interface ChapterOffsetLeaf {
  /** Absolute UTF-16 offset in chapter.text of the leaf's first character. */
  start: number
  /** Exclusive absolute UTF-16 offset of the leaf's end. */
  end: number
  /** Atomics (inline math/image) behave as a single unit when a selection touches them. */
  atomic?: boolean
}

/**
 * Pure core of the DOM selection mapping: translate an offset local to one
 * rendered leaf into an absolute chapter UTF-16 offset.
 *
 * - Text leaves (`atomic !== true`) clamp the local offset into the leaf and add it
 *   to the leaf start. A non-finite local offset falls back to the leaf's start
 *   for `'start'` boundaries and its end for `'end'` boundaries.
 * - Atomic leaves are never split: a start boundary inside one moves to the atom
 *   start, while an end boundary includes the atom only when it actually lies
 *   inside or after its beginning.
 */
export function mapLeafPointToChapterOffset(
  leaf: ChapterOffsetLeaf,
  localOffset: number,
  edge: 'start' | 'end' = 'start',
): number {
  const rawStart = Number.isFinite(leaf.start) ? leaf.start : 0
  const rawEnd = Number.isFinite(leaf.end) ? leaf.end : rawStart
  const low = Math.min(rawStart, rawEnd)
  const high = Math.max(rawStart, rawEnd)
  const length = high - low
  if (leaf.atomic === true) {
    if (edge === 'start') return low
    return Number.isFinite(localOffset) && localOffset > 0 ? high : low
  }
  if (!Number.isFinite(localOffset)) return edge === 'end' ? high : low
  return low + Math.max(0, Math.min(localOffset, length))
}

/**
 * Validate and clamp absolute chapter offsets gathered from the rendered leaves
 * into a selection inside `page`. Reversed endpoints are normalized; collapsed,
 * non-finite or out-of-page ranges return null. When `chapterLength` is given the
 * upper bound is additionally capped to the chapter's canonical text length.
 */
export function mapChapterOffsetsToRange(
  page: Pick<Page, 'chapterIndex' | 'startOffset' | 'endOffset'>,
  start: number,
  end: number,
  chapterLength?: number,
): PageLocalSelection | null {
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null
  let low = Math.min(page.startOffset, page.endOffset)
  let high = Math.max(page.startOffset, page.endOffset)
  if (chapterLength !== undefined && Number.isFinite(chapterLength)) {
    high = Math.max(low, Math.min(high, chapterLength))
  }
  if (high <= low) return null
  const a = Math.max(low, Math.min(Math.min(start, end), high))
  const b = Math.max(low, Math.min(Math.max(start, end), high))
  if (a >= b) return null
  return { chapterIndex: page.chapterIndex, start: a, end: b }
}

export type MarkKind = 'highlight' | 'quote'

export interface MarkRange {
  start: number
  end: number
  kind: MarkKind
  /** Owning highlight id (absent for quotes and for bare range tests). */
  id?: string
  /** Preset highlight color (absent for quotes; defaults to yellow for highlights). */
  color?: HighlightColor
}

/** A contiguous, styled piece of one rendered block segment. */
export interface TextSlice {
  /** UTF-16 offsets relative to the owning block text. */
  start: number
  end: number
  text: string
  highlight: boolean
  quote: boolean
  /** Present when `highlight` is true so the mark can be clicked and colored. */
  highlightId?: string
  highlightColor?: HighlightColor
}

/**
 * Collect the chapter-local ranges that should be drawn for a page. Highlights come
 * only from `snapshot.highlights` (kind highlight); quotes only from pending references
 * (kind quote). Ranges from other chapters or with invalid bounds are ignored.
 */
export function collectMarkRanges(
  chapterIndex: number,
  highlights: readonly (Pick<ReadingReference, 'chapterIndex' | 'start' | 'end' | 'kind'> & Partial<Pick<ReadingReference, 'id' | 'color'>>)[],
  quotes: readonly Pick<ReadingReference, 'chapterIndex' | 'start' | 'end' | 'kind'>[],
): MarkRange[] {
  const marks: MarkRange[] = []
  for (const item of highlights) {
    if (item.kind !== 'highlight' || item.chapterIndex !== chapterIndex) continue
    const start = Math.max(0, item.start)
    const end = item.end
    if (end > start) marks.push({ start, end, kind: 'highlight', ...(item.id === undefined ? {} : { id: item.id }), color: item.color ?? 'yellow' })
  }
  for (const item of quotes) {
    if (item.kind !== 'quote' || item.chapterIndex !== chapterIndex) continue
    const start = Math.max(0, item.start)
    const end = item.end
    if (end > start) marks.push({ start, end, kind: 'quote' })
  }
  return marks
}

function sameStyle(
  a: TextSlice,
  highlight: boolean,
  quote: boolean,
  highlightId: string | undefined,
  highlightColor: HighlightColor | undefined,
): boolean {
  return a.highlight === highlight && a.quote === quote
    && a.highlightId === highlightId && a.highlightColor === highlightColor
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
    clipped.push({ ...range, start: from, end: to })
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
    let highlightId: string | undefined
    let highlightColor: HighlightColor | undefined
    for (const range of clipped) {
      if (range.kind === 'highlight' && range.start <= from && range.end >= to) {
        // Ranges are passed in state order (oldest first); the newest covering highlight
        // owns this elementary slice, so overlapping highlights never duplicate text.
        highlight = true
        highlightId = range.id
        highlightColor = range.color ?? 'yellow'
      }
      if (range.kind === 'quote' && range.start <= from && range.end >= to) quote = true
    }
    const previous = slices[slices.length - 1]
    if (previous !== undefined && sameStyle(previous, highlight, quote, highlightId, highlightColor)) {
      previous.end = to
      previous.text += blockText.slice(from, to)
    } else {
      const slice: TextSlice = { start: from, end: to, text: blockText.slice(from, to), highlight, quote }
      if (highlight) {
        slice.highlightColor = highlightColor
        if (highlightId !== undefined) slice.highlightId = highlightId
      }
      slices.push(slice)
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
    ...(mark.id === undefined ? {} : { id: mark.id }),
    ...(mark.color === undefined ? {} : { color: mark.color }),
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
