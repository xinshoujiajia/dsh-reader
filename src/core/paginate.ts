/**
 * Deterministic pagination of chapters into reading pages.
 *
 * A page is always an exact slice of one chapter's canonical text. Pages are
 * packed greedily at block (paragraph) boundaries; only blocks longer than the
 * page budget are split, preferring sentence punctuation, line breaks and
 * whitespace near the budget. Surrogate pairs are never cut in half.
 */
import type { Chapter, Page, PageSegment, TocEntry } from '../shared/contracts.ts'
import { isHighSurrogate, isLowSurrogate } from './text.ts'

export const DEFAULT_CHARS_PER_PAGE = 1100

/** Coerce a user supplied budget to a positive integer (default 1100). */
export function normalizeCharsPerPage(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 1) return Math.max(1, Math.floor(value))
  return DEFAULT_CHARS_PER_PAGE
}

const SENTENCE_END = new Set(['。', '！', '？', '；', '…', '!', '?', ';', '｡', '．', '؟'])
const CLOSING_MARKS = new Set(['”', '’', '」', '』', '）', ')', '》', '〉', '】', ']', '"', "'", '］', '｝', '}'])
const CLAUSE_MARKS = new Set(['，', '、', '：', '—', '–', '·'])

function isWhitespaceCode(code: number): boolean {
  return (
    code === 0x20 ||
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0d ||
    code === 0x3000 ||
    code === 0x00a0 ||
    code === 0x2028 ||
    code === 0x2029 ||
    (code >= 0x2000 && code <= 0x200b) ||
    code === 0x202f ||
    code === 0x205f
  )
}

/** Move a cut index left if it falls between a high and a low surrogate. */
export function safeCutIndex(text: string, index: number): number {
  if (index > 0 && index < text.length) {
    const prev = text.charCodeAt(index - 1)
    const next = text.charCodeAt(index)
    if (isHighSurrogate(prev) && isLowSurrogate(next)) return index - 1
  }
  return index
}

function isValidBoundary(text: string, index: number): boolean {
  if (index <= 0 || index >= text.length) return true
  return !(isHighSurrogate(text.charCodeAt(index - 1)) && isLowSurrogate(text.charCodeAt(index)))
}

function findBackward(
  text: string,
  from: number,
  min: number,
  predicate: (boundary: number) => boolean,
): number {
  for (let b = from; b >= min; b--) {
    if (predicate(b)) return b
  }
  return -1
}

/** Is `b` a good place to end a chunk: right after a sentence terminator? */
function isSentenceBoundary(text: string, b: number, minPos: number): boolean {
  // Never start the next chunk with closing punctuation.
  if (b < text.length && CLOSING_MARKS.has(text[b])) return false
  let i = b - 1
  let skipped = 0
  while (i >= minPos && skipped < 3 && CLOSING_MARKS.has(text[i])) {
    i--
    skipped++
  }
  if (i < minPos) return false
  const ch = text[i]
  if (ch === '.') {
    // Avoid breaking decimals, abbreviations glued to words and URLs.
    if (i > 0 && text.charCodeAt(i - 1) >= 0x30 && text.charCodeAt(i - 1) <= 0x39) return false
    if (b < text.length) {
      const next = text[b]
      if (/[A-Za-z0-9]/.test(next)) return false
    }
    return true
  }
  return SENTENCE_END.has(ch)
}

/** Softer prose boundaries: clause punctuation and any whitespace. */
function isSoftProseBoundary(text: string, b: number, minPos: number): boolean {
  let i = b - 1
  if (i > minPos && CLOSING_MARKS.has(text[i])) i--
  const ch = text[i]
  if (CLAUSE_MARKS.has(ch)) return true
  if (ch === ',' || ch === ':' || ch === ';') {
    return b >= text.length || isWhitespaceCode(text.charCodeAt(b))
  }
  return isWhitespaceCode(text.charCodeAt(i))
}

/**
 * Split a text longer than `limit` into contiguous [start, end) pieces, each
 * at most `limit` UTF-16 code units long (except when a single surrogate pair
 * alone exceeds a pathological limit of 1). Concatenating all pieces yields
 * the original text.
 */
export function splitLongText(
  text: string,
  limit: number,
  mode: 'prose' | 'code' = 'prose',
): Array<{ start: number; end: number }> {
  const pieces: Array<{ start: number; end: number }> = []
  const len = text.length
  if (len === 0) return pieces
  const budget = limit >= 1 ? Math.floor(limit) : 1
  let pos = 0
  while (pos < len) {
    if (len - pos <= budget) {
      pieces.push({ start: pos, end: len })
      break
    }
    let maxEnd = safeCutIndex(text, pos + budget)
    if (maxEnd <= pos) maxEnd = Math.min(len, pos + 2)
    const minEnd = Math.min(maxEnd, Math.max(pos + 1, pos + Math.floor(budget * 0.5)))
    let cut = -1
    if (mode === 'code') {
      cut = findBackward(text, maxEnd, minEnd, (b) => isValidBoundary(text, b) && text[b - 1] === '\n')
      if (cut < 0) {
        cut = findBackward(
          text,
          maxEnd,
          minEnd,
          (b) => isValidBoundary(text, b) && text[b - 1] !== '\n' && isWhitespaceCode(text.charCodeAt(b - 1)),
        )
      }
    } else {
      cut = findBackward(text, maxEnd, minEnd, (b) => isValidBoundary(text, b) && isSentenceBoundary(text, b, pos))
      if (cut < 0) {
        cut = findBackward(text, maxEnd, minEnd, (b) => isValidBoundary(text, b) && text[b - 1] === '\n')
      }
      if (cut < 0) {
        cut = findBackward(text, maxEnd, minEnd, (b) => isValidBoundary(text, b) && isSoftProseBoundary(text, b, pos))
      }
    }
    if (cut <= pos) cut = maxEnd
    pieces.push({ start: pos, end: cut })
    pos = cut
  }
  return pieces
}

interface Piece {
  blockIndex: number
  start: number
  end: number
  heading: boolean
  /** A heading that is short enough to be kept together with the next block. */
  shortHeading: boolean
  /** Visual budget cost; equals text length for ordinary text and reserves space for rich blocks. */
  cost: number
}

function richLayoutCost(block: Chapter['blocks'][number], limit: number): number {
  const textLength = block.text.length
  if (block.type === 'image') {
    const ratio = block.image?.width && block.image?.height ? block.image.height / block.image.width : 0.65
    const factor = ratio >= 0.85 ? 0.9 : ratio >= 0.5 ? 0.7 : 0.5
    return Math.max(textLength, Math.min(limit, Math.max(160, Math.round(limit * factor))))
  }
  if (block.type === 'math') {
    const sourceLength = block.math?.source.length ?? textLength
    return Math.max(textLength, Math.min(limit, Math.max(140, Math.min(Math.round(limit * 0.45), sourceLength * 4))))
  }
  if (block.type === 'table') {
    const rows = block.table?.rows.length ?? 1
    return Math.max(textLength, Math.min(limit, Math.max(Math.round(limit * 0.5), rows * 80)))
  }
  return textLength
}

function collectChapterPieces(chapter: Chapter, limit: number): { pieces: Piece[]; offsets: number[] } {
  const blocks = Array.isArray(chapter.blocks) ? chapter.blocks : []
  const offsets: number[] = new Array(blocks.length)
  const pieces: Piece[] = []
  let offset = 0
  for (let bi = 0; bi < blocks.length; bi++) {
    const block = blocks[bi]
    offsets[bi] = offset
    const text = typeof block.text === 'string' ? block.text : ''
    offset += text.length + 2
    if (text.length === 0) continue
    if (block.type === 'image' || block.type === 'math' || block.type === 'table') {
      pieces.push({
        blockIndex: bi,
        start: 0,
        end: text.length,
        heading: false,
        shortHeading: false,
        cost: richLayoutCost(block, limit),
      })
      continue
    }
    if (text.length <= limit) {
      const heading = block.type === 'heading'
      pieces.push({
        blockIndex: bi,
        start: 0,
        end: text.length,
        heading,
        shortHeading: heading && text.length <= Math.floor(limit * 0.3),
        cost: text.length,
      })
    } else {
      const mode = block.type === 'code' ? 'code' : 'prose'
      for (const part of splitLongText(text, limit, mode)) {
        pieces.push({ blockIndex: bi, start: part.start, end: part.end, heading: false, shortHeading: false, cost: part.end - part.start })
      }
    }
  }
  return { pieces, offsets }
}

function paginateChapter(chapter: Chapter, chapterIndex: number, limit: number): Page[] {
  const pages: Page[] = []
  const { pieces, offsets } = collectChapterPieces(chapter, limit)
  const blocks = chapter.blocks
  let segments: PageSegment[] = []
  let count = 0
  let pageStart = 0
  let pageEnd = 0

  const flush = (): void => {
    if (segments.length === 0) return
    const localIndex = pages.length
    pages.push({
      index: localIndex,
      chapterIndex,
      chapterPageIndex: localIndex,
      segments,
      startOffset: pageStart,
      endOffset: pageEnd,
      text: chapter.text.slice(pageStart, pageEnd),
    })
    segments = []
    count = 0
  }

  for (let pi = 0; pi < pieces.length; pi++) {
    let piece = pieces[pi]
    let pieceLen = piece.end - piece.start
    let pieceCost = piece.cost
    // A page holding only headings should not be left almost empty when the
    // next block is a long paragraph: trim that block's first piece so its
    // opening lines can share the page with the heading. The remainder keeps
    // being split at the normal budget and is queued right after this piece.
    if (segments.length > 0 && segments.every((segment) => blocks[segment.blockIndex]?.type === 'heading')) {
      const gap = segments[segments.length - 1].blockIndex === piece.blockIndex ? 0 : 2
      const remainingBudget = limit - count - gap
      const block = blocks[piece.blockIndex]
      const blockType = block?.type ?? 'paragraph'
      const minUseful = Math.max(24, Math.floor(limit * 0.3))
      const specialBlock = blockType === 'image' || blockType === 'math' || blockType === 'table'
      if (!specialBlock && count + gap + pieceCost > limit && block && blockType !== 'heading' && remainingBudget >= minUseful && pieceLen > remainingBudget) {
        const mode = blockType === 'code' ? 'code' : 'prose'
        const subText = block.text.slice(piece.start, piece.end)
        const probe = splitLongText(subText, remainingBudget, mode)
        const headEnd = probe.length > 0 ? probe[0].end : 0
        if (headEnd > 0 && headEnd < subText.length) {
          const absoluteEnd = piece.start + headEnd
          // Repartition everything that is left of this block (including the
          // pieces that were precomputed after the current one) so the tiny
          // remainder of the trimmed piece does not become a page of its own.
          let lastIndexOfBlock = pi
          while (lastIndexOfBlock + 1 < pieces.length && pieces[lastIndexOfBlock + 1].blockIndex === piece.blockIndex) lastIndexOfBlock++
          const restText = block.text.slice(absoluteEnd)
          const tails: Piece[] = splitLongText(restText, limit, mode).map((part) => ({
            blockIndex: piece.blockIndex,
            start: absoluteEnd + part.start,
            end: absoluteEnd + part.end,
            heading: false,
            shortHeading: false,
            cost: part.end - part.start,
          }))
          pieces.splice(pi + 1, lastIndexOfBlock - pi, ...tails)
          piece = { ...piece, end: absoluteEnd, heading: false, shortHeading: false, cost: absoluteEnd - piece.start }
          pieceLen = piece.end - piece.start
          pieceCost = piece.cost
        }
      }
    }
    if (segments.length > 0) {
      const gap = segments[segments.length - 1].blockIndex === piece.blockIndex ? 0 : 2
      let shouldBreak = count + gap + pieceCost > limit
      if (!shouldBreak && piece.shortHeading && count > limit * 0.5) {
        // Avoid a lonely heading at the bottom of a page when the following
        // block would start on the next page anyway.
        const next = pieces[pi + 1]
        if (next && next.blockIndex !== piece.blockIndex && !next.heading && count + gap + pieceCost + 2 + next.cost > limit) {
          shouldBreak = true
        }
      }
      if (shouldBreak) flush()
    }
    const chapterOffset = offsets[piece.blockIndex] + piece.start
    const previous = segments.length > 0 ? segments[segments.length - 1] : undefined
    if (!previous) {
      pageStart = chapterOffset
      count = pieceCost
    } else {
      const gap = previous.blockIndex === piece.blockIndex ? 0 : 2
      count += gap + pieceCost
    }
    if (previous && previous.blockIndex === piece.blockIndex && previous.chapterOffset + (previous.end - previous.start) === chapterOffset) {
      // Two contiguous pieces of the same block landed on one page (possible
      // after trimming a long block to sit next to a heading): present them as
      // one uninterrupted segment.
      previous.end = piece.end
    } else {
      segments.push({ blockIndex: piece.blockIndex, start: piece.start, end: piece.end, chapterOffset })
    }
    pageEnd = chapterOffset + pieceLen
  }
  flush()

  if (pages.length === 0) {
    // Completely empty chapter: keep one readable placeholder page. If the
    // caller passed inconsistent data (text without blocks) still expose it.
    const end = chapter.text.length
    pages.push({
      index: 0,
      chapterIndex,
      chapterPageIndex: 0,
      segments: [],
      startOffset: 0,
      endOffset: end,
      text: chapter.text.slice(0, end),
    })
  }
  return pages
}

/**
 * Paginate every chapter in order and assign contiguous global page indexes.
 * Every chapter yields at least one page.
 */
export function paginateChapters(
  chapters: Chapter[],
  options?: { charsPerPage?: number },
): { pages: Page[]; toc?: never } {
  const limit = normalizeCharsPerPage(options?.charsPerPage)
  const pages: Page[] = []
  if (Array.isArray(chapters)) {
    for (let ci = 0; ci < chapters.length; ci++) {
      const local = paginateChapter(chapters[ci], ci, limit)
      for (const page of local) {
        page.index = pages.length
        pages.push(page)
      }
    }
  }
  return { pages }
}

/** First and last global page index belonging to a chapter (-1 when absent). */
export function findChapterPageRange(pages: Page[], chapterIndex: number): { first: number; last: number } {
  let first = -1
  let last = -1
  for (let i = 0; i < pages.length; i++) {
    if (pages[i].chapterIndex !== chapterIndex) continue
    if (first === -1) first = i
    last = i
  }
  return { first, last }
}

/** Pick the page containing `offset` from pages already filtered to a chapter. */
function pickPageForOffset(chapterPages: Page[], offset: number): Page | undefined {
  if (chapterPages.length === 0) return undefined
  for (const page of chapterPages) {
    // endOffset is exclusive. Offsets falling into the "\n\n" gap between two
    // pages belong to the following page (where the next block begins).
    if (offset < page.endOffset) return page
  }
  return chapterPages[chapterPages.length - 1]
}

/**
 * Return copies of the TOC entries with `pageIndex` set to the global page
 * that contains each target offset.
 */
export function assignPageIndexesToToc(toc: TocEntry[], pages: Page[]): TocEntry[] {
  const byChapter = new Map<number, Page[]>()
  for (const page of pages) {
    let list = byChapter.get(page.chapterIndex)
    if (!list) {
      list = []
      byChapter.set(page.chapterIndex, list)
    }
    list.push(page)
  }
  return toc.map((entry) => {
    const list = byChapter.get(entry.chapterIndex) ?? []
    const page = pickPageForOffset(list, entry.offset)
    const fallback = list.length > 0 ? list[list.length - 1].index : 0
    return { ...entry, pageIndex: page ? page.index : fallback }
  })
}
