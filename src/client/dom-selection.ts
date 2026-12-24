/**
 * DOM selection mapping for the rendered reading page (browser-only).
 *
 * ReaderPage tags every text leaf and atomic node with `data-chapter-start/end`
 * (absolute UTF-16 offsets in chapter.text). A selection boundary is resolved
 * to its nearest leaf; the leaf-local UTF-16 offset is measured only inside that
 * leaf and added to the leaf start. Selections made from element positions
 * (triple click, cross-block drags, atomic math/image nodes) resolve to the
 * nearest leaf start/end in document order. When an endpoint has no leaf at all
 * (a legacy DOM without these attributes) this returns null so the caller can
 * keep using the old page-local fallback.
 */
import type { Chapter, Page } from '../shared/contracts'
import {
  mapChapterOffsetsToRange,
  mapLeafPointToChapterOffset,
  type ChapterOffsetLeaf,
  type PageLocalSelection,
} from './selection'

const ELEMENT_NODE = 1
const LEAF_SELECTOR = '[data-chapter-start][data-chapter-end]'

function parseOffset(value: string | null): number | null {
  if (value === null || !/^\d+$/.test(value)) return null
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) ? parsed : null
}

function leafInfo(el: Element): ChapterOffsetLeaf | null {
  const start = parseOffset(el.getAttribute('data-chapter-start'))
  const end = parseOffset(el.getAttribute('data-chapter-end'))
  if (start === null || end === null || end < start) return null
  return { start, end, atomic: el.getAttribute('data-atomic') === 'true' }
}

function isLeafElement(el: Element): boolean {
  return el.hasAttribute('data-chapter-start') && el.hasAttribute('data-chapter-end')
}

/** Nearest data leaf at or above `node`, constrained to the reading page. */
function closestLeaf(node: Node | null, pageEl: HTMLElement): Element | null {
  if (node === null) return null
  let el: Element | null = node.nodeType === ELEMENT_NODE ? node as Element : node.parentElement
  while (el !== null) {
    if (isLeafElement(el)) return pageEl.contains(el) ? el : null
    if (el === pageEl) return null
    el = el.parentElement
  }
  return null
}

/** First data leaf inside `node` (itself included), if any. */
function firstLeafIn(node: Node | null | undefined, pageEl: HTMLElement): Element | null {
  if (node === null || node === undefined) return null
  if (node.nodeType !== ELEMENT_NODE) return null
  const el = node as Element
  if (isLeafElement(el)) return pageEl.contains(el) ? el : null
  const found = el.querySelector(LEAF_SELECTOR)
  return found !== null && pageEl.contains(found) ? found : null
}

/** Last data leaf inside `node`, if any. */
function lastLeafIn(node: Node | null | undefined, pageEl: HTMLElement): Element | null {
  if (node === null || node === undefined) return null
  if (node.nodeType !== ELEMENT_NODE) return null
  const el = node as Element
  const found = el.querySelectorAll(LEAF_SELECTOR)
  if (found.length > 0) {
    const last = found[found.length - 1]
    if (pageEl.contains(last)) return last
  }
  return isLeafElement(el) && pageEl.contains(el) ? el : null
}

/** Next data leaf after `start` in document order, without leaving the page. */
function nextLeafAfter(start: Node, pageEl: HTMLElement): Element | null {
  let current: Node | null = start
  while (current !== null && current !== pageEl) {
    let sibling: Node | null = current.nextSibling
    while (sibling !== null) {
      const found = firstLeafIn(sibling, pageEl)
      if (found !== null) return found
      sibling = sibling.nextSibling
    }
    current = current.parentNode
  }
  return null
}

/** Previous data leaf before `start` in document order, without leaving the page. */
function prevLeafBefore(start: Node, pageEl: HTMLElement): Element | null {
  let current: Node | null = start
  while (current !== null && current !== pageEl) {
    let sibling: Node | null = current.previousSibling
    while (sibling !== null) {
      const found = lastLeafIn(sibling, pageEl)
      if (found !== null) return found
      sibling = sibling.previousSibling
    }
    current = current.parentNode
  }
  return null
}

/** UTF-16 length of the leaf text preceding `(container, offset)` inside this one leaf. */
function localOffsetInLeaf(leaf: Element, container: Node, offset: number): number | null {
  try {
    const probe = leaf.ownerDocument.createRange()
    probe.selectNodeContents(leaf)
    probe.setEnd(container, offset)
    return probe.toString().length
  } catch {
    return null
  }
}

function mapBoundaryPoint(pageEl: HTMLElement, container: Node, offset: number, edge: 'start' | 'end'): number | null {
  if (container.nodeType !== ELEMENT_NODE) {
    // Text endpoint (the common drag/Shift+Arrow case).
    const leaf = closestLeaf(container, pageEl)
    if (leaf === null) return null
    const info = leafInfo(leaf)
    if (info === null) return null
    if (info.atomic === true) return mapLeafPointToChapterOffset(info, offset, edge)
    const local = localOffsetInLeaf(leaf, container, offset)
    if (local === null) return null
    return mapLeafPointToChapterOffset(info, local, edge)
  }

  const el = container as Element
  if (!pageEl.contains(el)) return null

  if (isLeafElement(el)) {
    const info = leafInfo(el)
    if (info === null) return null
    if (info.atomic === true) {
      // A child index of the atomic element itself: before all children => atom start, after => atom end.
      const childCount = el.childNodes.length
      const local = childCount > 0 && offset >= childCount ? 1 : 0
      return mapLeafPointToChapterOffset(info, local, edge)
    }
    const local = localOffsetInLeaf(el, el, offset)
    return local === null ? null : mapLeafPointToChapterOffset(info, local, edge)
  }

  const firstInside = firstLeafIn(el, pageEl)
  if (firstInside !== null) {
    const children = el.childNodes
    if (offset <= 0) {
      const info = leafInfo(firstInside)
      return info === null ? null : mapLeafPointToChapterOffset(info, 0, 'start')
    }
    if (offset >= children.length) {
      const lastInside = lastLeafIn(el, pageEl) ?? firstInside
      const info = leafInfo(lastInside)
      return info === null ? null : mapLeafPointToChapterOffset(info, Number.POSITIVE_INFINITY, 'end')
    }
    const after = firstLeafIn(children[offset], pageEl)
    if (after !== null) {
      const info = leafInfo(after)
      if (info !== null) return mapLeafPointToChapterOffset(info, 0, 'start')
    }
    const before = lastLeafIn(children[offset - 1], pageEl)
    if (before !== null) {
      const info = leafInfo(before)
      if (info !== null) return mapLeafPointToChapterOffset(info, Number.POSITIVE_INFINITY, 'end')
    }
    const next = nextLeafAfter(el, pageEl)
    if (next !== null) {
      const info = leafInfo(next)
      if (info !== null) return mapLeafPointToChapterOffset(info, 0, 'start')
    }
    const prev = prevLeafBefore(el, pageEl)
    if (prev !== null) {
      const info = leafInfo(prev)
      if (info !== null) return mapLeafPointToChapterOffset(info, Number.POSITIVE_INFINITY, 'end')
    }
    const firstInfo = leafInfo(firstInside)
    return firstInfo === null ? null : mapLeafPointToChapterOffset(firstInfo, edge === 'end' ? Number.POSITIVE_INFINITY : 0, edge)
  }

  // No leaf below this element: it is markup inside an atomic wrapper (e.g. MathML internals).
  const ancestor = closestLeaf(el.parentElement, pageEl)
  if (ancestor !== null) {
    const info = leafInfo(ancestor)
    if (info !== null) {
      const local = info.atomic === true ? 1 : (edge === 'end' ? Number.POSITIVE_INFINITY : 0)
      return mapLeafPointToChapterOffset(info, local, edge)
    }
  }

  // Empty structural element: snap to the closest leaf on either side in document order.
  const next = nextLeafAfter(el, pageEl)
  if (next !== null) {
    const info = leafInfo(next)
    if (info !== null) return mapLeafPointToChapterOffset(info, 0, 'start')
  }
  const prev = prevLeafBefore(el, pageEl)
  if (prev !== null) {
    const info = leafInfo(prev)
    if (info !== null) return mapLeafPointToChapterOffset(info, Number.POSITIVE_INFINITY, 'end')
  }
  return null
}

/**
 * Map the current DOM selection range endpoints (inside `.dshr-page`) to an
 * absolute chapter selection. Returns null when the range is outside the page,
 * has no mapped leaf endpoints, or collapses after mapping; callers then fall
 * back to the page-local `mapSelectionToRange` path.
 */
export function mapDomSelectionToChapterRange(
  pageEl: HTMLElement | null | undefined,
  range: Range | null | undefined,
  page: Page,
  chapter?: Pick<Chapter, 'text'>,
): PageLocalSelection | null {
  if (!pageEl || !range) return null
  if (!pageEl.contains(range.startContainer) || !pageEl.contains(range.endContainer)) return null
  const start = mapBoundaryPoint(pageEl, range.startContainer, range.startOffset, 'start')
  const end = mapBoundaryPoint(pageEl, range.endContainer, range.endOffset, 'end')
  if (start === null || end === null) return null
  return mapChapterOffsetsToRange(page, start, end, chapter?.text.length)
}
