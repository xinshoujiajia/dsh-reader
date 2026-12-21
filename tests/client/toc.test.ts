import test from 'node:test'
import assert from 'node:assert/strict'
import type { TocEntry } from '../../src/shared/contracts'
import { findActiveTocIndex } from '../../src/client/toc-model'

function entry(chapterIndex: number, pageIndex: number, level = 1, title = `c${chapterIndex}-p${pageIndex}`): TocEntry {
  return { id: `${chapterIndex}-${pageIndex}`, title, level, chapterIndex, offset: 0, pageIndex }
}

const toc: TocEntry[] = [
  entry(0, 0),
  entry(0, 2, 2),
  entry(0, 2, 2),
  entry(1, 5),
  entry(1, 7, 2),
  entry(2, 10),
]

test('findActiveTocIndex prefers the last entry of the current chapter at or before the page', () => {
  assert.equal(findActiveTocIndex(toc, 0, 0), 0)
  assert.equal(findActiveTocIndex(toc, 1, 0), 0)
  assert.equal(findActiveTocIndex(toc, 2, 0), 2)
  assert.equal(findActiveTocIndex(toc, 3, 0), 2)
  assert.equal(findActiveTocIndex(toc, 5, 1), 3)
  assert.equal(findActiveTocIndex(toc, 7, 1), 4)
  assert.equal(findActiveTocIndex(toc, 9, 1), 4)
  assert.equal(findActiveTocIndex(toc, 10, 2), 5)
  assert.equal(findActiveTocIndex(toc, 11, 2), 5)
})

test('findActiveTocIndex falls back to the last entry before the page when the chapter has none yet', () => {
  assert.equal(findActiveTocIndex(toc, 4, 1), 2)
  assert.equal(findActiveTocIndex(toc, 9, 99), 4)
  assert.equal(findActiveTocIndex(toc, 1, null), 0)
  assert.equal(findActiveTocIndex(toc, 8, null), 4)
})

test('findActiveTocIndex returns -1 for an empty or not-yet-reached TOC', () => {
  assert.equal(findActiveTocIndex([], 0, 0), -1)
  assert.equal(findActiveTocIndex([entry(0, 3)], 2, 0), -1)
  assert.equal(findActiveTocIndex([entry(0, 3), entry(1, 5)], 0, 1), -1)
})

test('findActiveTocIndex ignores TOC ordering surprises by using the last qualifying entry', () => {
  const odd = [entry(0, 0), entry(0, 4), entry(0, 4), entry(0, 3)]
  assert.equal(findActiveTocIndex(odd, 4, 0), 3)
})
