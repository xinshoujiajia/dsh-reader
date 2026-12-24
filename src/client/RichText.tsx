/**
 * Rich in-page content: inline marks, inline math/images, highlight/quote slicing
 * and asset image elements that fall back to their alt text when loading fails.
 *
 * Every rendered text run and atomic node carries `data-chapter-start/end`
 * attributes (absolute UTF-16 offsets in chapter.text) so DOM selections can be
 * mapped back without relying on the page-wide text length of the rendered DOM.
 */
import * as React from 'react'
import {
  HIGHLIGHT_COLORS,
  READER_ASSET_PATH,
  type BookAsset,
  type ChapterBlock,
  type HighlightColor,
  type ImageSpec,
  type InlineImage,
  type InlineMark,
  type InlineMath,
  type InlineNode,
  type InlineText,
} from '../shared/contracts'
import { MathNode } from './MathNode'
import type { TextSlice } from './selection'

const h = React.createElement
const Fragment = React.Fragment

export interface RichTextProps {
  block: ChapterBlock
  /** Highlight/quote slices for the rendered portion of the block, block-relative. */
  slices: readonly TextSlice[]
  /** Chapter offset of block.text[0] (segment.chapterOffset - segment.start). */
  blockStart: number
  bookId: string
  assets?: readonly BookAsset[]
  onHighlightClick?: (id: string, element: HTMLElement) => void
  highlightAriaLabel?: string
}

interface RichContext {
  blockStart: number
  bookId: string
  assets?: readonly BookAsset[]
  onHighlightClick?: (id: string, element: HTMLElement) => void
  highlightAriaLabel?: string
}

function highlightColorClass(color: HighlightColor | undefined): string {
  const safe = color !== undefined && (HIGHLIGHT_COLORS as readonly string[]).includes(color) ? color : 'yellow'
  return `dshr-hl--${safe}`
}

/** URL for one stored book asset, with both query values percent-encoded. */
export function readerAssetUrl(bookId: string, assetId: string): string {
  return `${READER_ASSET_PATH}?bookId=${encodeURIComponent(bookId)}&assetId=${encodeURIComponent(assetId)}`
}

function positiveDimension(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined
  return Math.min(100000, Math.max(1, Math.round(value)))
}

export interface ResolvedImageSize {
  width?: number
  height?: number
}

/** Prefer dimensions recorded on the image spec, then fall back to the asset index. */
export function resolveImageSize(image: ImageSpec, assets?: readonly BookAsset[]): ResolvedImageSize {
  const asset = assets?.find(item => item.id === image.assetId)
  const width = positiveDimension(image.width) ?? positiveDimension(asset?.width)
  const height = positiveDimension(image.height) ?? positiveDimension(asset?.height)
  return {
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
  }
}

export interface AssetImageProps {
  bookId: string
  image: ImageSpec
  assets?: readonly BookAsset[]
  className?: string
}

/**
 * Lazy image for one stored asset. A failed request swaps in a readable alt
 * fallback instead of leaving a broken-image icon inside the reading flow.
 */
export function AssetImage({ bookId, image, assets, className }: AssetImageProps): React.ReactElement {
  const [failedSrc, setFailedSrc] = React.useState<string | null>(null)
  const src = readerAssetUrl(bookId, image.assetId)
  const alt = typeof image.alt === 'string' ? image.alt : ''
  if (failedSrc === src) {
    const classes = className ? `dshr-image-fallback ${className}` : 'dshr-image-fallback'
    return h('span', { className: classes, role: 'img', 'aria-label': alt || undefined }, alt)
  }
  const size = resolveImageSize(image, assets)
  return h('img', {
    className,
    src,
    alt,
    title: image.title,
    width: size.width,
    height: size.height,
    loading: 'lazy',
    decoding: 'async',
    draggable: false,
    onError: () => { setFailedSrc(src) },
  })
}

/** Wrap one text run or atom with its highlight and/or quote marks, preserving click-to-edit behavior. */
function decorateMarks(
  element: React.ReactElement,
  slice: Pick<TextSlice, 'highlight' | 'quote' | 'highlightId' | 'highlightColor'> | undefined,
  key: string,
  ctx: RichContext,
): React.ReactElement {
  let node = element
  if (slice?.quote === true) {
    node = h('span', { key: slice.highlight ? undefined : key, className: 'dshr-quote-mark', 'data-quote': 'true' }, node)
  }
  if (slice?.highlight === true) {
    const highlightId = slice.highlightId
    const interactive = highlightId !== undefined && ctx.onHighlightClick !== undefined
    const activate = interactive
      ? (event: React.MouseEvent<HTMLElement> | React.KeyboardEvent<HTMLElement>): void => {
          if ('key' in event) {
            if (event.key !== 'Enter' && event.key !== ' ') return
            event.preventDefault()
          }
          event.stopPropagation()
          ctx.onHighlightClick!(highlightId!, event.currentTarget as HTMLElement)
        }
      : undefined
    node = h(
      'mark',
      {
        key,
        className: `dshr-hl ${highlightColorClass(slice.highlightColor)}`,
        'data-highlight': 'true',
        'data-highlight-id': highlightId,
        'data-hl-action': interactive ? 'edit' : undefined,
        role: interactive ? 'button' : undefined,
        tabIndex: interactive ? 0 : undefined,
        'aria-label': interactive ? ctx.highlightAriaLabel : undefined,
        title: interactive ? ctx.highlightAriaLabel : undefined,
        onClick: interactive ? activate : undefined,
        onKeyDown: interactive ? activate : undefined,
      },
      node,
    )
  }
  if (slice?.highlight !== true && slice?.quote !== true) {
    node = React.cloneElement(node, { key })
  }
  return node
}

/** Wrap a text leaf with the inline styles recorded on its node (native, non-navigating elements). */
function applyInlineMarks(leaf: React.ReactElement, node: InlineText): React.ReactElement {
  const marks: readonly InlineMark[] = Array.isArray(node.marks) ? node.marks : []
  if (marks.length === 0) return leaf
  let out = leaf
  const seen = new Set<InlineMark>()
  // Reverse iteration so the first listed mark ends up outermost.
  for (let i = marks.length - 1; i >= 0; i -= 1) {
    const mark = marks[i]
    if (seen.has(mark)) continue
    seen.add(mark)
    switch (mark) {
      case 'strong':
        out = h('strong', { className: 'dshr-inline-mark dshr-inline-strong' }, out)
        break
      case 'emphasis':
        out = h('em', { className: 'dshr-inline-mark dshr-inline-em' }, out)
        break
      case 'code':
        out = h('code', { className: 'dshr-inline-mark dshr-inline-code' }, out)
        break
      case 'del':
        out = h('del', { className: 'dshr-inline-mark dshr-inline-del' }, out)
        break
      case 'sup':
        out = h('sup', { className: 'dshr-inline-mark dshr-inline-sup' }, out)
        break
      case 'sub':
        out = h('sub', { className: 'dshr-inline-mark dshr-inline-sub' }, out)
        break
      case 'link':
        out = h(
          'span',
          {
            className: 'dshr-inline-mark dshr-inline-link',
            title: node.href,
            'data-href': node.href,
          },
          out,
        )
        break
      default:
        break
    }
  }
  return out
}

function sliceCovering(slices: readonly TextSlice[], start: number, end: number): TextSlice | undefined {
  return slices.find(slice => slice.start <= start && slice.end >= end)
}

function visibleBounds(slices: readonly TextSlice[]): { start: number; end: number } | null {
  if (slices.length === 0) return null
  let start = Number.POSITIVE_INFINITY
  let end = Number.NEGATIVE_INFINITY
  for (const slice of slices) {
    if (slice.end <= slice.start) continue
    if (slice.start < start) start = slice.start
    if (slice.end > end) end = slice.end
  }
  return Number.isFinite(start) && Number.isFinite(end) && end > start ? { start, end } : null
}

function renderTextNode(
  node: InlineText,
  nodeStart: number,
  nodeEnd: number,
  slices: readonly TextSlice[],
  bounds: { start: number; end: number },
  ctx: RichContext,
  nodeIndex: number,
): React.ReactNode[] {
  const from = Math.max(nodeStart, bounds.start)
  const to = Math.min(nodeEnd, bounds.end)
  if (from >= to) return []

  // Split at every slice boundary that falls inside this text node. Boundaries cover the
  // whole visible range, so concatenating pieces reproduces the node's text exactly once.
  const points = new Set<number>([from, to])
  for (const slice of slices) {
    if (slice.start > from && slice.start < to) points.add(slice.start)
    if (slice.end > from && slice.end < to) points.add(slice.end)
  }
  const ordered = [...points].sort((a, b) => a - b)
  const out: React.ReactNode[] = []
  for (let i = 0; i < ordered.length - 1; i += 1) {
    const start = ordered[i]
    const end = ordered[i + 1]
    if (end <= start) continue
    const text = node.text.slice(start - nodeStart, end - nodeStart)
    if (text.length === 0) continue
    const leaf = h(
      'span',
      {
        'data-chapter-start': ctx.blockStart + start,
        'data-chapter-end': ctx.blockStart + end,
      },
      text,
    )
    const marked = applyInlineMarks(leaf, node)
    const slice = sliceCovering(slices, start, end)
    out.push(decorateMarks(marked, slice, `t${nodeIndex}-${start}`, ctx))
  }
  return out
}

function renderAtom(
  node: InlineMath | InlineImage,
  nodeStart: number,
  nodeEnd: number,
  slices: readonly TextSlice[],
  bounds: { start: number; end: number },
  ctx: RichContext,
  nodeIndex: number,
): React.ReactNode | null {
  if (nodeEnd <= nodeStart) return null
  // An atom cut by a page boundary is rendered exactly once: on the page where its
  // projection starts. Skipping later fragments avoids showing the same formula twice.
  if (nodeStart < bounds.start || nodeStart >= bounds.end) return null
  const slice = sliceCovering(slices, nodeStart, nodeEnd) ?? slices.find(item => item.start <= nodeStart && item.end > nodeStart)
  const atomicProps = {
    className: `dshr-inline-atom ${node.type === 'math' ? 'dshr-inline-math' : 'dshr-inline-image'}`,
    'data-atomic': 'true',
    'data-atomic-kind': node.type,
    'data-chapter-start': ctx.blockStart + nodeStart,
    'data-chapter-end': ctx.blockStart + nodeEnd,
  }
  const content: React.ReactElement = node.type === 'math'
    ? h(
        'span',
        atomicProps,
        h(MathNode, { math: node.math.display ? { ...node.math, display: false } : node.math }),
      )
    : h(
        'span',
        atomicProps,
        h(AssetImage, { bookId: ctx.bookId, image: node.image, assets: ctx.assets, className: 'dshr-inline-img' }),
      )
  return decorateMarks(content, slice, `a${nodeIndex}`, ctx)
}

function renderInlineNodes(inline: readonly InlineNode[], slices: readonly TextSlice[], ctx: RichContext): React.ReactNode[] {
  const bounds = visibleBounds(slices)
  if (bounds === null) return []
  const out: React.ReactNode[] = []
  let cursor = 0
  for (let index = 0; index < inline.length; index += 1) {
    const node = inline[index]
    const text = typeof node.text === 'string' ? node.text : ''
    const nodeStart = cursor
    const nodeEnd = cursor + text.length
    cursor = nodeEnd
    if (nodeEnd <= nodeStart) continue
    if (node.type === 'text') {
      out.push(...renderTextNode(node, nodeStart, nodeEnd, slices, bounds, ctx, index))
    } else if (node.type === 'math' || node.type === 'image') {
      const atom = renderAtom(node, nodeStart, nodeEnd, slices, bounds, ctx, index)
      if (atom !== null) out.push(atom)
    }
  }
  return out
}

function renderPlainSlices(slices: readonly TextSlice[], ctx: RichContext): React.ReactNode[] {
  return slices.map((slice, index) => {
    const leaf = h(
      'span',
      {
        'data-chapter-start': ctx.blockStart + slice.start,
        'data-chapter-end': ctx.blockStart + slice.end,
      },
      slice.text,
    )
    return decorateMarks(leaf, slice, `s${index}`, ctx)
  })
}

export interface MarkedTextProps {
  /** Already sliced and clipped mark pieces, relative to this text's start. */
  slices: readonly TextSlice[]
  /** Chapter offset of the first character of the text these slices were cut from. */
  chapterStart: number
  onHighlightClick?: (id: string, element: HTMLElement) => void
  highlightAriaLabel?: string
}

/**
 * Renders pre-sliced plain text with the same highlight/quote decoration as
 * `RichText`, for places that hold their own text runs (such as table cells).
 */
export function MarkedText({
  slices,
  chapterStart,
  onHighlightClick,
  highlightAriaLabel,
}: MarkedTextProps): React.ReactElement {
  const ctx: RichContext = { blockStart: chapterStart, bookId: '', onHighlightClick, highlightAriaLabel }
  return h(Fragment, null, ...renderPlainSlices(slices, ctx))
}

/**
 * Renders the inline content of one textual block segment. Blocks without an
 * `inline` array (older stored books, code) fall back to the pre-sliced plain text.
 */
export function RichText({
  block,
  slices,
  blockStart,
  bookId,
  assets,
  onHighlightClick,
  highlightAriaLabel,
}: RichTextProps): React.ReactElement {
  const ctx: RichContext = { blockStart, bookId, assets, onHighlightClick, highlightAriaLabel }
  const inline = Array.isArray(block.inline) ? block.inline : undefined
  const children = inline !== undefined && inline.length > 0
    ? renderInlineNodes(inline, slices, ctx)
    : renderPlainSlices(slices, ctx)
  return h(Fragment, null, ...children)
}

export interface TableCellRange {
  start: number
  end: number
}

/**
 * Map table cell text back to chapter offsets. The canonical table text is the
 * cells joined with single spaces (after whitespace collapse), so the mapping is
 * verified against `blockText` and abandoned when it does not line up exactly.
 */
export function tableCellChapterRanges(
  rows: readonly (readonly string[])[],
  blockStart: number,
  blockText?: string,
): TableCellRange[][] | null {
  const out: TableCellRange[][] = []
  let cursor = 0
  let emitted = false
  for (const row of rows) {
    const rowOut: TableCellRange[] = []
    for (const raw of row) {
      const cell = typeof raw === 'string' ? raw : ''
      if (cell.length === 0) {
        rowOut.push({ start: blockStart + cursor, end: blockStart + cursor })
        continue
      }
      if (emitted) cursor += 1
      const start = cursor
      const end = start + cell.length
      cursor = end
      emitted = true
      rowOut.push({ start: blockStart + start, end: blockStart + end })
    }
    out.push(rowOut)
  }
  if (blockText !== undefined) {
    if (blockText.length !== cursor) return null
    for (let r = 0; r < rows.length; r += 1) {
      for (let c = 0; c < rows[r].length; c += 1) {
        const cell = rows[r][c]
        const range = out[r][c]
        if (cell.length === 0) continue
        if (blockText.slice(range.start - blockStart, range.end - blockStart) !== cell) return null
      }
    }
  }
  return out
}
