import test from 'node:test'
import assert from 'node:assert/strict'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ReaderSnapshot } from '../../src/shared/contracts'
import { zh, type ReaderKey, type Translate } from '../../src/client/locales'
import { ChatSidebar } from '../../src/client/ChatSidebar'
import { PdfReadError, renderPdfPageImage, resolvePdfImagePageIndex, type PdfPageImageResult } from '../../src/client/pdf'
import {
  PDF_PAGE_IMAGE_MAX_LONG_EDGE,
  PDF_PAGE_IMAGE_MEDIA_TYPE,
  PDF_PAGE_IMAGE_NAME_MAX_CHARS,
  PDF_PAGE_IMAGE_QUALITY,
  activeBookTitleOfSnapshot,
  activeFormatOfSnapshot,
  buildPdfQuestionRequest,
  buildPdfSyncPageRequest,
  pageImageAttachmentName,
  pdfImageErrorText,
  pdfPageImageRenderRequest,
  shouldRenderPdfSyncPageImage,
  toPdfPageImagePayload,
} from '../../src/client/pdf-sharing'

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

function result(overrides: Partial<PdfPageImageResult> = {}): PdfPageImageResult {
  return {
    base64: 'aGVsbG8=',
    dataUrl: 'data:image/jpeg;base64,aGVsbG8=',
    mediaType: 'image/jpeg',
    width: 1414,
    height: 2000,
    pageIndex: 1,
    pageCount: 5,
    ...overrides,
  }
}

test('page-image render requests use the fixed 2000px / JPEG 0.88 defaults and an optional target page', () => {
  assert.equal(PDF_PAGE_IMAGE_MAX_LONG_EDGE, 2000)
  assert.equal(PDF_PAGE_IMAGE_QUALITY, 0.88)
  assert.equal(PDF_PAGE_IMAGE_MEDIA_TYPE, 'image/jpeg')
  assert.deepEqual(pdfPageImageRenderRequest(), { maxLongEdge: 2000, mediaType: 'image/jpeg', quality: 0.88 })
  assert.deepEqual(pdfPageImageRenderRequest(3), { pageIndex: 3, maxLongEdge: 2000, mediaType: 'image/jpeg', quality: 0.88 })
})

test('active book format/title come from the snapshot summaries and null when unbound', () => {
  assert.equal(activeFormatOfSnapshot(snapshot()), 'pdf')
  assert.equal(activeFormatOfSnapshot(snapshot({ activeBookId: 'md-1' })), 'markdown')
  assert.equal(activeFormatOfSnapshot(snapshot({ activeBookId: null, pageCount: 0 })), null)
  assert.equal(activeFormatOfSnapshot(null), null)
  assert.equal(activeBookTitleOfSnapshot(snapshot()), '固定版式论文')
  assert.equal(activeBookTitleOfSnapshot(snapshot({ activeBookId: null })), 'PDF')
})

test('attachment names are safe single-segment file names bounded to 120 chars', () => {
  const name = pageImageAttachmentName('A/B:C*D?E"F<G>H|I\\J', 2, 'image/jpeg')
  assert.ok(name.endsWith(' - 第 3 页.jpg'))
  assert.equal(/[\\/:*?"<>|]/.test(name), false, name)
  assert.ok(name.length <= PDF_PAGE_IMAGE_NAME_MAX_CHARS)
  assert.ok(name.startsWith('DSH Reader - '))
  const long = pageImageAttachmentName('长'.repeat(300), 0, 'image/png')
  assert.ok(long.length <= PDF_PAGE_IMAGE_NAME_MAX_CHARS)
  assert.ok(long.endsWith(' - 第 1 页.png'))
  assert.equal(pageImageAttachmentName('   ', 0, 'image/jpeg'), 'DSH Reader - PDF - 第 1 页.jpg')
  assert.equal(pageImageAttachmentName('ctrl\u0000\u001fname', 11, 'image/jpeg'), 'DSH Reader - ctrl name - 第 12 页.jpg')
  // Every generated name passes the Host's pageImage.name rules.
  assert.equal(/[\\/:\u0000-\u001f\u007f]/.test(long), false)
})

test('toPdfPageImagePayload sends raw base64 with media type, name and integer dimensions only', () => {
  const payload = toPdfPageImagePayload(result(), '固定版式论文')
  assert.deepEqual(payload, {
    mediaType: 'image/jpeg',
    data: 'aGVsbG8=',
    name: 'DSH Reader - 固定版式论文 - 第 2 页.jpg',
    width: 1414,
    height: 2000,
  })
  assert.equal(payload.data.startsWith('data:'), false)
  const png = toPdfPageImagePayload(result({ mediaType: 'image/png', width: 0, height: 1.5 }), 'Book')
  assert.equal(png.mediaType, 'image/png')
  assert.equal(png.name?.endsWith('.png'), true)
  assert.equal('width' in png, false)
  assert.equal('height' in png, false)
  assert.throws(() => toPdfPageImagePayload(result({ base64: '' }), 'Book'), (error: any) => error instanceof PdfReadError && error.code === 'pdf-render')
})

test('sync image detection is true only for PDF + sync + bound + next + legal consecutive target', () => {
  const base = snapshot()
  assert.equal(shouldRenderPdfSyncPageImage(base, 'next', 2), true)
  assert.equal(shouldRenderPdfSyncPageImage({ ...base, mode: 'silent' }, 'next', 2), false)
  assert.equal(shouldRenderPdfSyncPageImage({ ...base, sessionId: null }, 'next', 2), false)
  assert.equal(shouldRenderPdfSyncPageImage({ ...base, sessionId: '   ' }, 'next', 2), false)
  assert.equal(shouldRenderPdfSyncPageImage({ ...base, activeBookId: 'md-1' }, 'next', 2), false)
  assert.equal(shouldRenderPdfSyncPageImage({ ...base, activeBookId: null }, 'next', 2), false)
  assert.equal(shouldRenderPdfSyncPageImage(null, 'next', 2), false)
  for (const reason of ['prev', 'jump'] as const) {
    assert.equal(shouldRenderPdfSyncPageImage(base, reason, 2), false, `${reason} never syncs`)
  }
  assert.equal(shouldRenderPdfSyncPageImage(base, 'next', 3), false, 'non-consecutive next never syncs')
  assert.equal(shouldRenderPdfSyncPageImage(base, 'next', 1), false, 'same page never syncs')
  assert.equal(shouldRenderPdfSyncPageImage({ ...base, pageIndex: 4 }, 'next', 5), false, 'past-last target never syncs')
  assert.equal(shouldRenderPdfSyncPageImage({ ...base, pageIndex: 0 }, 'next', 1), true, '0 -> 1 is a legal next')
})

test('pdfImageErrorText maps not-ready/render failures to localized copy and keeps other messages', () => {
  assert.equal(pdfImageErrorText(new PdfReadError('pdf-unavailable'), t), zh['chat.pdfImageNotReady'])
  assert.equal(pdfImageErrorText(new PdfReadError('pdf-render'), t), zh['pdf.errorRender'])
  assert.equal(pdfImageErrorText(new PdfReadError('pdf-empty'), t), zh['pdf.errorEmpty'])
  assert.equal(pdfImageErrorText(new Error('canvas lost'), t), 'canvas lost')
  assert.equal(pdfImageErrorText('odd', t), zh['pdf.errorRender'])
})

test('buildPdfQuestionRequest renders the current page and sends only {text, pageImage} with no referenceIds', async () => {
  const snap = snapshot({ pageIndex: 2 })
  const calls: Array<Record<string, unknown>> = []
  const request = await buildPdfQuestionRequest({
    snapshot: snap,
    text: '这一页的公式怎么理解？',
    viewer: {
      async renderPageImage(options) {
        calls.push({ ...(options ?? {}) })
        return result({ pageIndex: 2, pageCount: 5 })
      },
    },
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.pageIndex, undefined, 'manual questions render the current page')
  assert.equal(calls[0]!.maxLongEdge, PDF_PAGE_IMAGE_MAX_LONG_EDGE)
  assert.equal(calls[0]!.quality, PDF_PAGE_IMAGE_QUALITY)
  assert.equal(calls[0]!.mediaType, PDF_PAGE_IMAGE_MEDIA_TYPE)
  assert.deepEqual(Object.keys(request).sort(), ['pageImage', 'text'])
  assert.equal(request.text, '这一页的公式怎么理解？')
  assert.equal('referenceIds' in request, false, 'PDF questions never attach text quotes')
  assert.deepEqual(request.pageImage, {
    mediaType: 'image/jpeg',
    data: 'aGVsbG8=',
    name: 'DSH Reader - 固定版式论文 - 第 3 页.jpg',
    width: 1414,
    height: 2000,
  })
})

test('buildPdfQuestionRequest failures keep text unsent and never yield a text-only request', async () => {
  const snap = snapshot({ pageIndex: 1 })
  const sent: unknown[] = []
  const attempt = async (
    viewer: { renderPageImage: (options?: any) => Promise<PdfPageImageResult> } | null,
    latestSnapshot?: () => ReaderSnapshot | null,
  ): Promise<unknown> => {
    try {
      const request = await buildPdfQuestionRequest({
        snapshot: snap,
        text: '会失败的问题',
        viewer,
        ...(latestSnapshot === undefined ? {} : { latestSnapshot }),
      })
      sent.push(request)
      return null
    } catch (error) {
      return error
    }
  }

  // Render failure: PdfReadError, nothing sent.
  const renderFailed = await attempt({ async renderPageImage() { throw new PdfReadError('pdf-render', 'canvas exploded') } })
  assert.ok(renderFailed instanceof PdfReadError)
  assert.equal(renderFailed.code, 'pdf-render')
  assert.equal(pdfImageErrorText(renderFailed, t), zh['pdf.errorRender'])
  // Viewer not ready yet.
  const notReady = await attempt(null)
  assert.ok(notReady instanceof PdfReadError)
  assert.equal(notReady.code, 'pdf-unavailable')
  assert.equal(pdfImageErrorText(notReady, t), zh['chat.pdfImageNotReady'])
  // Empty canvas data.
  const empty = await attempt({ async renderPageImage() { return result({ base64: '' }) } })
  assert.ok(empty instanceof PdfReadError)
  assert.equal(empty.code, 'pdf-render')
  // The viewer returned a different page than requested.
  const wrongPage = await attempt({ async renderPageImage() { return result({ pageIndex: 3 }) } })
  assert.ok(wrongPage instanceof PdfReadError)
  assert.equal(wrongPage.code, 'pdf-render')
  // The reader moved to another page (or book) while the image was rendering.
  const movedPage = await attempt(
    { async renderPageImage() { return result({ pageIndex: 1 }) } },
    () => snapshot({ pageIndex: 2 }),
  )
  assert.ok(movedPage instanceof PdfReadError)
  assert.equal(movedPage.code, 'pdf-render')
  const movedBook = await attempt(
    { async renderPageImage() { return result({ pageIndex: 1 }) } },
    () => snapshot({ activeBookId: 'md-1', pageIndex: 1 }),
  )
  assert.ok(movedBook instanceof PdfReadError)
  assert.equal(movedBook.code, 'pdf-render')
  assert.deepEqual(sent, [], 'no request (and in particular no text-only sendMessage) was produced by any failure')
})

test('buildPdfSyncPageRequest renders and attaches the TARGET page only for PDF + sync + bound + next', async () => {
  const base = snapshot({ pageIndex: 1 }) // PDF + sync + bound session
  const calls: Array<Record<string, unknown>> = []
  const viewer = {
    async renderPageImage(options?: any) {
      calls.push({ ...(options ?? {}) })
      return result({ pageIndex: options?.pageIndex ?? 0, pageCount: 5 })
    },
  }
  const next = await buildPdfSyncPageRequest({ snapshot: base, reason: 'next', targetPageIndex: 2, viewer })
  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.pageIndex, 2, 'sync renders the target page before the turn')
  assert.equal(calls[0]!.maxLongEdge, PDF_PAGE_IMAGE_MAX_LONG_EDGE)
  assert.equal(calls[0]!.quality, PDF_PAGE_IMAGE_QUALITY)
  assert.equal(calls[0]!.mediaType, 'image/jpeg')
  assert.equal(next.imageError, undefined)
  assert.equal(next.request.pageIndex, 2)
  assert.equal(next.request.reason, 'next')
  assert.deepEqual(next.request.pageImage, {
    mediaType: 'image/jpeg',
    data: 'aGVsbG8=',
    name: 'DSH Reader - 固定版式论文 - 第 3 页.jpg',
    width: 1414,
    height: 2000,
  })

  // Non-qualifying turns never call the viewer and never attach an image.
  const nonQualifying: Array<{ snap: ReaderSnapshot; reason: 'next' | 'prev' | 'jump'; target: number }> = [
    { snap: base, reason: 'prev', target: 0 },
    { snap: base, reason: 'jump', target: 2 },
    { snap: { ...base, mode: 'silent' }, reason: 'next', target: 2 },
    { snap: { ...base, sessionId: null }, reason: 'next', target: 2 },
    { snap: { ...base, activeBookId: 'md-1' }, reason: 'next', target: 2 },
    { snap: { ...base, activeBookId: null, pageCount: 0 }, reason: 'next', target: 2 },
    { snap: base, reason: 'next', target: 4 },
  ]
  for (const item of nonQualifying) {
    const built = await buildPdfSyncPageRequest({ snapshot: item.snap, reason: item.reason, targetPageIndex: item.target, viewer })
    assert.deepEqual(built, { request: { pageIndex: item.target, reason: item.reason } })
  }
  assert.equal(calls.length, 1, 'no non-qualifying turn rendered a page image')
})

test('buildPdfSyncPageRequest keeps the page turn (without pageImage) and reports imageError when rendering fails', async () => {
  const base = snapshot({ pageIndex: 1 })
  const failingViewer = { async renderPageImage(): Promise<PdfPageImageResult> { throw new PdfReadError('pdf-render', 'boom') } }
  const failed = await buildPdfSyncPageRequest({ snapshot: base, reason: 'next', targetPageIndex: 2, viewer: failingViewer })
  assert.deepEqual(failed.request, { pageIndex: 2, reason: 'next' }, 'turn is preserved without an image, never with text')
  assert.equal('pageImage' in failed.request, false)
  assert.ok(failed.imageError instanceof PdfReadError)
  assert.equal((failed.imageError as PdfReadError).code, 'pdf-render')

  const wrongPage = await buildPdfSyncPageRequest({
    snapshot: base,
    reason: 'next',
    targetPageIndex: 2,
    viewer: { async renderPageImage() { return result({ pageIndex: 0 }) } },
  })
  assert.deepEqual(wrongPage.request, { pageIndex: 2, reason: 'next' })
  assert.ok(wrongPage.imageError instanceof PdfReadError)
  assert.equal((wrongPage.imageError as PdfReadError).code, 'pdf-render')

  const missingViewer = await buildPdfSyncPageRequest({ snapshot: base, reason: 'next', targetPageIndex: 2, viewer: null })
  assert.deepEqual(missingViewer.request, { pageIndex: 2, reason: 'next' })
  assert.ok(missingViewer.imageError instanceof PdfReadError)
  assert.equal((missingViewer.imageError as PdfReadError).code, 'pdf-unavailable')
})

test('resolvePdfImagePageIndex defaults to the current page, accepts a target page and rejects bad indices', () => {
  assert.equal(resolvePdfImagePageIndex(undefined, 2, 5), 2)
  assert.equal(resolvePdfImagePageIndex(3, 2, 5), 3, 'sync renders the target page explicitly')
  assert.throws(() => resolvePdfImagePageIndex(-1, 0, 5), (error: any) => error instanceof PdfReadError && error.code === 'pdf-render')
  assert.throws(() => resolvePdfImagePageIndex(5, 0, 5), (error: any) => error instanceof PdfReadError && error.code === 'pdf-render')
  assert.throws(() => resolvePdfImagePageIndex(1.5, 0, 5), (error: any) => error instanceof PdfReadError && error.code === 'pdf-render')
  assert.throws(() => resolvePdfImagePageIndex(0, 0, 0), (error: any) => error instanceof PdfReadError && error.code === 'pdf-empty')
})

test('renderPdfPageImage fetches and encodes the requested physical page, not the current page', async () => {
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

test('ChatSidebar shows the PDF page-image hint only for an active PDF book', () => {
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
  const textHtml = renderToStaticMarkup(h(ChatSidebar, { ...baseProps, pdf: false }))
  assert.equal(textHtml.includes(zh['composer.pdfHint']), false)
  const noBookHtml = renderToStaticMarkup(h(ChatSidebar, { ...baseProps, pdf: true, hasBook: false, snapshot: null }))
  assert.equal(noBookHtml.includes(zh['composer.pdfHint']), false)
})
