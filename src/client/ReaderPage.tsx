/**
 * The rendered page: only the current page's block segments, optionally split into
 * highlight (<mark class="dshr-hl">) and pending-quote (<span class="dshr-quote-mark">)
 * slices. No chrome lives inside `.dshr-page`, so DOM text offsets equal page text offsets.
 */
import * as React from 'react'
import type { Chapter, ChapterBlock, Page, PageSegment, ReadingReference } from '../shared/contracts'
import { collectMarkRanges, slicesForSegmentFromChapter, type TextSlice } from './selection'

const h = React.createElement
const Fragment = React.Fragment

export interface ReaderPageProps {
  page: Page
  chapter: Chapter
  highlights: readonly ReadingReference[]
  quotes: readonly ReadingReference[]
  pageRef: React.RefObject<HTMLDivElement | null>
  onMouseUp: () => void
}

interface PreparedSegment {
  key: number
  segment: PageSegment
  block: ChapterBlock
  slices: TextSlice[]
}

function renderSliceText(slices: readonly TextSlice[]): React.ReactNode[] {
  return slices.map((slice, index) => {
    let node: React.ReactNode = slice.text
    if (slice.quote) {
      node = <span key={slice.highlight ? undefined : `q${index}`} className="dshr-quote-mark" data-quote="true">{node}</span>
    }
    if (slice.highlight) {
      node = <mark key={`h${index}`} className="dshr-hl" data-highlight="true">{node}</mark>
    }
    return node
  })
}

function renderSegment(item: PreparedSegment): React.ReactElement {
  const { key, segment, block, slices } = item
  const children = renderSliceText(slices)
  const meta = {
    key,
    'data-seg-index': key,
    'data-block-index': segment.blockIndex,
    'data-chapter-offset': segment.chapterOffset,
  }
  switch (block.type) {
    case 'heading': {
      const level = Math.min(6, Math.max(1, Math.round(block.level ?? 2)))
      return h(`h${level}`, { ...meta, className: `dshr-seg dshr-block dshr-block--heading dshr-h${level}` }, children)
    }
    case 'quote':
      return h('blockquote', { ...meta, className: 'dshr-seg dshr-block dshr-block--quote' }, children)
    case 'list-item':
      return h('div', { ...meta, className: 'dshr-seg dshr-block dshr-block--list-item' }, children)
    case 'code':
      return h('pre', { ...meta, className: 'dshr-seg dshr-block dshr-block--code' }, h('code', null, children))
    case 'paragraph':
    default:
      return h('p', { ...meta, className: 'dshr-seg dshr-block dshr-block--paragraph' }, children)
  }
}

function ReaderPageImpl({ page, chapter, highlights, quotes, pageRef, onMouseUp }: ReaderPageProps): React.ReactElement {
  const marks = React.useMemo(
    () => collectMarkRanges(page.chapterIndex, highlights, quotes),
    [page.chapterIndex, highlights, quotes],
  )
  const items = React.useMemo<Array<PreparedSegment | null>>(() => page.segments.map((segment, key) => {
    const block = chapter.blocks[segment.blockIndex]
    if (!block) return null
    return {
      key,
      segment,
      block,
      // `marks` are chapter-absolute; convert them to block-relative coordinates per segment.
      slices: slicesForSegmentFromChapter(block.text, segment, marks),
    }
  }), [page, chapter, marks])

  return (
    <div
      className="dshr-page"
      ref={pageRef}
      onMouseUp={onMouseUp}
      data-chapter-index={page.chapterIndex}
      data-page-index={page.index}
      data-chapter-page-index={page.chapterPageIndex}
    >
      {items.map(item => (item ? renderSegment(item) : null))}
    </div>
  )
}

/** Memoized so unrelated UI state changes (typing, toasts, polling ticks) never touch page DOM. */
export const ReaderPage = React.memo(ReaderPageImpl) as unknown as (props: ReaderPageProps) => React.ReactElement
