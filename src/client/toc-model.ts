/** Pure table-of-contents helpers. */
import type { PdfOutlineEntry, TocEntry } from '../shared/contracts'

/**
 * Index of the TOC entry that represents the current page.
 * Prefer the last entry of the current chapter at or before this page; when the chapter
 * has no such entry, fall back to the last entry at or before the page in document order.
 * Returns -1 when nothing matches.
 */
export function findActiveTocIndex(
  toc: readonly TocEntry[],
  pageIndex: number,
  chapterIndex: number | null,
): number {
  let chapterMatch = -1
  let globalMatch = -1
  for (let i = 0; i < toc.length; i += 1) {
    const entry = toc[i]
    if (entry.pageIndex > pageIndex) continue
    globalMatch = i
    if (chapterIndex !== null && entry.chapterIndex === chapterIndex) chapterMatch = i
  }
  return chapterMatch >= 0 ? chapterMatch : globalMatch
}

/**
 * Index of the PDF outline entry representing the current physical page.
 * Outline entries without a resolvable page (`pageIndex < 0`) are skipped. Among the
 * entries at or before the current page, prefer the one pointing at the latest page
 * (and, on ties, the last one in outline order). Returns -1 when nothing matches.
 */
export function findActivePdfOutlineIndex(outline: readonly PdfOutlineEntry[], pageIndex: number): number {
  if (!Number.isFinite(pageIndex) || pageIndex < 0) return -1
  let active = -1
  let activePage = -1
  for (let i = 0; i < outline.length; i += 1) {
    const entry = outline[i]
    if (!entry || !Number.isFinite(entry.pageIndex)) continue
    if (entry.pageIndex < 0 || entry.pageIndex > pageIndex) continue
    if (entry.pageIndex >= activePage) {
      active = i
      activePage = entry.pageIndex
    }
  }
  return active
}
