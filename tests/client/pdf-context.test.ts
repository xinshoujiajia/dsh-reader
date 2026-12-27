import test from 'node:test'
import assert from 'node:assert/strict'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ReaderSnapshot } from '../../src/shared/contracts'
import { zh, type ReaderKey, type Translate } from '../../src/client/locales'
import { ChatSidebar } from '../../src/client/ChatSidebar'
import { PdfReadError, renderPdfPageImage, resolvePdfImagePageIndex } from '../../src/client/pdf'
import { activeFormatOfSnapshot } from '../../src/client/state'

const h = React.createElement

const t: Translate = (key: ReaderKey, params?: Record<string, unknown>): string => (
  params ? zh[key].replace(/\{(\w+)\}/g, (match, name: string) => (name in params ? String(params[name]) : match)) : zh[key]
)

function snapshot(overrides: Partial<ReaderSnapshot> = {}): ReaderSnapshot {
  return {
    revision: 1,
    activeBookId: 'pdf-1',
    books: [
      { id: 'pdf-1', title: '固定版式论文', format: 'pdf', sourceName: 'paper.pdf', addedAt: 1, chapterCount: 0, pageCount: 5, totalChars: 0 },
      { id: 'md-1', title: 'Markdown Notes', format: 'markdown', sourceName: 'notes.md', addedAt: 2, chapterCount: 1, pageCount: 9, totalChars: 1000 },
    ],
    pageIndex: 1,
    pageCount: 5,
    chapterIndex: null,
    chapterTitle: '固定版式论文',
    progress: 0.4,
    mode: 'sync',
    sessionId: 'session-1',
    pendingReferences: [],
    highlights: [],
    lastSync: null,
    ...overrides,
  }
}

test('activeFormatOfSnapshot reads the active book format from summaries and handles no active book', () => {
  assert.equal(activeFormatOfSnapshot(snapshot()), 'pdf')
  assert.equal(activeFormatOfSnapshot(snapshot({ activeBookId: 'md-1' })), 'markdown')
  assert.equal(activeFormatOfSnapshot(snapshot({ activeBookId: null, pageCount: 0 })), null)
  assert.equal(activeFormatOfSnapshot(snapshot({ activeBookId: 'missing' })), null)
  assert.equal(activeFormatOfSnapshot(null), null)
  assert.equal(activeFormatOfSnapshot(undefined), null)
})

test('resolvePdfImagePageIndex defaults to the current page, accepts a target page and rejects bad indices', () => {
  assert.equal(resolvePdfImagePageIndex(undefined, 2, 5), 2)
  assert.equal(resolvePdfImagePageIndex(3, 2, 5), 3)
  assert.throws(() => resolvePdfImagePageIndex(-1, 0, 5), (error: any) => error instanceof PdfReadError && error.code === 'pdf-render')
  assert.throws(() => resolvePdfImagePageIndex(5, 0, 5), (error: any) => error instanceof PdfReadError && error.code === 'pdf-render')
  assert.throws(() => resolvePdfImagePageIndex(1.5, 0, 5), (error: any) => error instanceof PdfReadError && error.code === 'pdf-render')
  assert.throws(() => resolvePdfImagePageIndex(0, 0, 0), (error: any) => error instanceof PdfReadError && error.code === 'pdf-empty')
})

test('renderPdfPageImage fetches and encodes the requested physical page, not the current page', async () => {
  // The low-level off-screen renderer remains exported for PDF tooling/tests; Reader message flows do not call it.
  const originalDocument = (globalThis as any).document
  const calls: number[] = []
  const canvas = {
    width: 0,
    height: 0,
    toDataURL: (mediaType: string) => `data:${mediaType};base64,Y2FudmFz`,
  }
  const fakePdf = {
    numPages: 4,
    async getPage(pageNumber: number) {
      calls.push(pageNumber)
      return {
        getViewport({ scale }: { scale: number }) {
          return { width: 600 * scale, height: 800 * scale }
        },
        render() {
          return { promise: Promise.resolve(), cancel() {} }
        },
      }
    },
  }
  ;(globalThis as any).document = { createElement: (tag: string) => {
    assert.equal(tag, 'canvas')
    return canvas
  } }
  try {
    const rendered = await renderPdfPageImage(fakePdf as any, 2, { maxLongEdge: 800 })
    assert.deepEqual(calls, [3], 'page index 2 is physical page 3')
    assert.equal(rendered.pageIndex, 2)
    assert.equal(rendered.pageCount, 4)
    assert.equal(rendered.mediaType, 'image/jpeg')
    assert.equal(rendered.base64, 'Y2FudmFz')
    assert.equal(rendered.width, 600)
    assert.equal(rendered.height, 800)
    assert.equal(canvas.width, 600)
    assert.equal(canvas.height, 800)

    await assert.rejects(() => renderPdfPageImage(fakePdf as any, 4, { maxLongEdge: 800 }), (error: any) => error instanceof PdfReadError && error.code === 'pdf-render')
    await assert.rejects(() => renderPdfPageImage(fakePdf as any, -1, { maxLongEdge: 800 }), (error: any) => error instanceof PdfReadError && error.code === 'pdf-render')
    assert.deepEqual(calls, [3], 'out-of-range requests never fetch a page')
  } finally {
    ;(globalThis as any).document = originalDocument
  }
})

test('ChatSidebar shows the metadata-only PDF hint only for an active PDF book', () => {
  const baseProps = {
    t,
    open: false,
    snapshot: snapshot(),
    chat: { sessionId: null, title: '', running: false, messages: [] },
    sessions: [],
    sessionsLoading: false,
    hasBook: true,
    modeBusy: false,
    bindBusy: false,
    creating: false,
    sending: false,
    cancelling: false,
    refsBusy: false,
    onRefreshSessions: () => {},
    onBind: () => {},
    onCreateSession: () => {},
    onOpenInDsh: () => {},
    onSetMode: () => {},
    onSend: async () => true,
    onCancel: () => {},
    onRemoveReference: () => {},
    onClearReferences: () => {},
    onCloseDrawer: () => {},
  }
  const pdfHtml = renderToStaticMarkup(h(ChatSidebar, { ...baseProps, pdf: true }))
  assert.ok(pdfHtml.includes(zh['composer.pdfHint']))
  assert.ok(zh['composer.pdfHint'].includes('只发送当前页码等阅读元数据'))
  assert.ok(!zh['composer.pdfHint'].includes('附带当前页图片'))
  const textHtml = renderToStaticMarkup(h(ChatSidebar, { ...baseProps, pdf: false }))
  assert.equal(textHtml.includes(zh['composer.pdfHint']), false)
  const noBookHtml = renderToStaticMarkup(h(ChatSidebar, { ...baseProps, pdf: true, hasBook: false, snapshot: null }))
  assert.equal(noBookHtml.includes(zh['composer.pdfHint']), false)
})
