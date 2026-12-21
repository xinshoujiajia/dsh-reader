/** Pure table-of-contents helpers. */
import type { TocEntry } from '../shared/contracts'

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
