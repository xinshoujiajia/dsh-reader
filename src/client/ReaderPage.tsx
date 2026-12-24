/**
 * The rendered page: only the current page's block segments, rendered as rich
 * blocks (paragraphs, headings, quotes, lists, code, images, MathML and tables).
 * Highlight (<mark class="dshr-hl">) and pending-quote (<span class="dshr-quote-mark">)
 * slices stay inside RichText, which tags every text leaf and atom with
 * `data-chapter-start/end` for the DOM selection mapping.
 */
import * as React from 'react'
import type { BookAsset, Chapter, ChapterBlock, Page, PageSegment, ReadingReference } from '../shared/contracts'
import { collectMarkRanges, sliceSegmentText, slicesForSegmentFromChapter, type MarkRange, type TextSlice } from './selection'
import { MathNode } from './MathNode'
import { AssetImage, MarkedText, RichText, tableCellChapterRanges } from './RichText'

const h = React.createElement

export interface ReaderPageProps {
  page: Page
  chapter: Chapter
  highlights: readonly ReadingReference[]
  quotes: readonly ReadingReference[]
  pageRef: React.RefObject<HTMLDivElement | null>
  onMouseUp: () => void
  bookId: string
  assets?: readonly BookAsset[]
  /** Called when a highlighted passage is clicked or activated from the keyboard. */
  onHighlightClick?: (id: string, element: HTMLElement) => void
  /** Localized accessible label for an interactive highlight. */
  highlightAriaLabel?: string
}

interface PreparedSegment {
  key: number
  segment: PageSegment
  block: ChapterBlock
  blockStart: number
  slices: TextSlice[]
}

interface RenderContext {
  bookId: string
  assets: readonly BookAsset[]
  onHighlightClick?: ReaderPageProps['onHighlightClick']
  highlightAriaLabel?: string
}

function richContent(item: PreparedSegment, ctx: RenderContext): React.ReactElement {
  return h(RichText, {
    key: 'content',
    block: item.block,
    slices: item.slices,
    blockStart: item.blockStart,
    bookId: ctx.bookId,
    assets: ctx.assets,
    onHighlightClick: ctx.onHighlightClick,
    highlightAriaLabel: ctx.highlightAriaLabel,
  })
}

function renderRows(
  rows: readonly (readonly string[])[],
  startRow: number,
  isHeader: boolean,
  cellRanges: Array<Array<{ start: number; end: number }>> | null,
  marks: readonly MarkRange[],
  ctx: RenderContext,
): React.ReactElement[] {
  return rows.map((row, offset) => {
    const rowIndex = startRow + offset
    const cells = row.map((cell, columnIndex) => {
      const range = cellRanges !== null && cellRanges[rowIndex] !== undefined ? cellRanges[rowIndex][columnIndex] : undefined
      let content: React.ReactNode = null
      if (cell.length > 0) {
        if (range !== undefined && range.end > range.start) {
          // `marks` are chapter-absolute; move them next to the cell start, then clip
          // them to the cell's own text so every marked piece carries exact offsets.
          const cellMarks = marks.map(mark => ({
            ...mark,
            start: mark.start - range.start,
            end: mark.end - range.start,
          }))
          const slices = sliceSegmentText(cell, 0, cell.length, cellMarks)
          const marked = slices.some(slice => slice.highlight || slice.quote)
          content = marked
            ? h(MarkedText, {
                slices,
                chapterStart: range.start,
                onHighlightClick: ctx.onHighlightClick,
                highlightAriaLabel: ctx.highlightAriaLabel,
              })
            : h(
                'span',
                {
                  'data-chapter-start': range.start,
                  'data-chapter-end': range.end,
                },
                cell,
              )
        } else {
          content = cell
        }
      }
      return h(
        isHeader ? 'th' : 'td',
        { key: `c${columnIndex}`, scope: isHeader ? 'col' : undefined },
        content,
      )
    })
    return h('tr', { key: `r${rowIndex}` }, ...cells)
  })
}

function renderSegment(item: PreparedSegment, ctx: RenderContext, marks: readonly MarkRange[]): React.ReactElement {
  const { key, segment, block, blockStart } = item
  const meta = {
    key,
    'data-seg-index': key,
    'data-block-index': segment.blockIndex,
    'data-chapter-offset': segment.chapterOffset,
  }
  const blockEnd = blockStart + block.text.length
  const fallbackParagraph = (): React.ReactElement =>
    h('p', { ...meta, className: 'dshr-seg dshr-block dshr-block--paragraph' }, richContent(item, ctx))

  switch (block.type) {
    case 'heading': {
      const level = Math.min(6, Math.max(1, Math.round(block.level ?? 2)))
      return h(`h${level}`, { ...meta, className: `dshr-seg dshr-block dshr-block--heading dshr-h${level}` }, richContent(item, ctx))
    }
    case 'quote':
      return h('blockquote', { ...meta, className: 'dshr-seg dshr-block dshr-block--quote' }, richContent(item, ctx))
    case 'list-item': {
      const list = block.list
      const marker = typeof list?.marker === 'string' && list.marker.trim().length > 0 ? list.marker : undefined
      const depth = Math.max(1, Math.min(8, Math.round(list?.depth ?? 1)))
      const indent = (depth - 1) * 1.35
      const hasMarker = marker !== undefined
      const classes = ['dshr-seg', 'dshr-block', 'dshr-block--list-item']
      if (hasMarker) classes.push('dshr-list-item--marked')
      if (depth > 1) classes.push(`dshr-list-depth-${depth}`)
      const style = hasMarker || indent > 0
        ? { paddingLeft: `${((hasMarker ? 1.95 : 1.45) + indent).toFixed(2)}em` }
        : undefined
      const markerNode = hasMarker
        ? h(
            'span',
            {
              key: 'marker',
              className: 'dshr-list-marker',
              'aria-hidden': 'true',
              style: indent > 0 ? { left: `${indent.toFixed(2)}em` } : undefined,
            },
            marker,
          )
        : null
      return h(
        'div',
        { ...meta, className: classes.join(' '), style },
        markerNode,
        richContent(item, ctx),
      )
    }
    case 'code':
      return h('pre', { ...meta, className: 'dshr-seg dshr-block dshr-block--code' }, h('code', null, richContent(item, ctx)))
    case 'image': {
      if (block.image === undefined || block.image === null) return fallbackParagraph()
      const image = block.image
      const children: React.ReactNode[] = [
        h(AssetImage, {
          key: 'img',
          bookId: ctx.bookId,
          image,
          assets: ctx.assets,
          className: 'dshr-figure-img',
        }),
      ]
      if (block.text.length > 0) {
        children.push(
          h(
            'figcaption',
            { key: 'caption', className: 'dshr-figcaption' },
            h(
              'span',
              {
                'data-chapter-start': blockStart,
                'data-chapter-end': blockEnd,
              },
              block.text,
            ),
          ),
        )
      }
      return h(
        'figure',
        {
          ...meta,
          className: 'dshr-seg dshr-block dshr-block--image dshr-figure',
          'data-atomic': 'true',
          'data-chapter-start': blockStart,
          'data-chapter-end': blockEnd,
        },
        ...children,
      )
    }
    case 'math': {
      if (block.math === undefined || block.math === null) return fallbackParagraph()
      return h(
        'div',
        {
          ...meta,
          className: 'dshr-seg dshr-block dshr-block--math',
          'data-atomic': 'true',
          'data-chapter-start': blockStart,
          'data-chapter-end': blockEnd,
        },
        h(MathNode, { math: block.math }),
      )
    }
    case 'table': {
      const table = block.table
      if (table === undefined || table === null || !Array.isArray(table.rows)) return fallbackParagraph()
      const rows = table.rows.filter((row): row is string[] => Array.isArray(row)).map(row => row.map(cell => String(cell ?? '')))
      const headerCount = Math.max(0, Math.min(rows.length, Math.round(Number(table.headerRows) || 0)))
      const ranges = tableCellChapterRanges(rows, blockStart, block.text)
      const tableChildren: React.ReactNode[] = []
      if (headerCount > 0) {
        tableChildren.push(h('thead', { key: 'head' }, ...renderRows(rows.slice(0, headerCount), 0, true, ranges, marks, ctx)))
      }
      if (headerCount < rows.length) {
        tableChildren.push(h('tbody', { key: 'body' }, ...renderRows(rows.slice(headerCount), headerCount, false, ranges, marks, ctx)))
      }
      return h(
        'div',
        { ...meta, className: 'dshr-seg dshr-block dshr-block--table' },
        h('div', { className: 'dshr-table-wrap' }, h('table', { className: 'dshr-table' }, ...tableChildren)),
      )
    }
    case 'paragraph':
    default:
      return fallbackParagraph()
  }
}

function ReaderPageImpl({
  page,
  chapter,
  highlights,
  quotes,
  pageRef,
  onMouseUp,
  bookId,
  assets = [],
  onHighlightClick,
  highlightAriaLabel,
}: ReaderPageProps): React.ReactElement {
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
      // `segment.chapterOffset` is the chapter offset of the segment start; subtracting
      // the block-relative segment start gives the chapter offset of block.text[0].
      blockStart: segment.chapterOffset - segment.start,
      // `marks` are chapter-absolute; convert them to block-relative coordinates per segment.
      slices: slicesForSegmentFromChapter(block.text, segment, marks),
    }
  }), [page, chapter, marks])
  const ctx: RenderContext = { bookId, assets, onHighlightClick, highlightAriaLabel }

  return (
    <div
      className="dshr-page"
      ref={pageRef}
      onMouseUp={onMouseUp}
      data-chapter-index={page.chapterIndex}
      data-page-index={page.index}
      data-chapter-page-index={page.chapterPageIndex}
    >
      {items.map(item => (item ? renderSegment(item, ctx, marks) : null))}
    </div>
  )
}

/** Memoized so unrelated UI state changes (typing, toasts, polling ticks) never touch page DOM. */
export const ReaderPage = React.memo(ReaderPageImpl) as unknown as (props: ReaderPageProps) => React.ReactElement
