import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  PDF_LIMITS,
  READER_IMPORT_PDF_PATH,
  READER_LIMITS,
  READER_PDF_PATH,
  READER_PDFJS_PATH,
} from '../../src/shared/contracts.ts'
import type { ReaderSnapshot } from '../../src/shared/contracts.ts'
import { handlePdfjsRequest, isAllowedPdfjsPath, resolvePdfjsAssetsDir } from '../../src/host/pdfjs-assets.ts'
import { parseByteRange } from '../../src/host/pdf-range.ts'
import {
  createImportPdfRoute,
  createPdfjsRoute,
  createPdfRoute,
  handleImportPdfRequest,
  handlePdfRequest,
  registerReaderRoutes,
  type ReaderFetchRoute,
} from '../../src/host/routes.ts'
import { ReaderService } from '../../src/host/service.ts'
import type { SessionBridge } from '../../src/host/session-bridge.ts'
import { FakeSessionBridge, createTestService, makeTempDir, markdownFixture, toBase64 } from './helpers.ts'
import {
  PDF_ENCRYPTED_OWNER_BASE64,
  PDF_ENCRYPTED_USER_BASE64,
  flatOutline,
  makePdfBytes,
  outlineChain,
  type PdfOutlineFixture,
} from './pdf-helpers.ts'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

function pdfUrl(filename: string | null): string {
  const base = `http://localhost${READER_IMPORT_PDF_PATH}`
  return filename === null ? base : `${base}?filename=${encodeURIComponent(filename)}`
}

function uploadRequest(
  filename: string | null,
  bytes: Uint8Array,
  options: { chunkSize?: number; headers?: Record<string, string> } = {},
): Request {
  const chunkSize = options.chunkSize ?? 0
  const chunks: Uint8Array[] = []
  if (chunkSize > 0) {
    for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
      chunks.push(bytes.subarray(offset, Math.min(offset + chunkSize, bytes.byteLength)))
    }
  } else {
    chunks.push(bytes)
  }
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk)
      controller.close()
    },
  })
  return new Request(pdfUrl(filename), {
    method: 'POST',
    headers: options.headers ?? {},
    body: stream,
    duplex: 'half',
  } as RequestInit)
}

async function expectImportError(
  service: ReaderService,
  request: Request,
  code: string,
): Promise<{ code: string; message: string }> {
  const response = await handleImportPdfRequest(request, service)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
  const body = await response.json() as any
  assert.equal(body.ok, false, JSON.stringify(body))
  assert.equal(body.error.code, code, JSON.stringify(body.error))
  assert.equal(typeof body.error.message, 'string')
  assert.ok(body.error.message.length > 0)
  return body.error
}

async function pdfFileNames(dataDir: string): Promise<string[]> {
  return readdir(path.join(dataDir, 'books')).catch(() => [] as string[])
}

const PROBE_OUTLINE: PdfOutlineFixture[] = [
  {
    title: 'Chapter 1',
    pageIndex: 0,
    children: [
      {
        title: 'Section 1.1',
        pageIndex: 1,
        children: [{ title: 'Deep subsection', pageIndex: 2 }],
      },
      { title: 'External link', url: 'https://example.com/never-follow' },
    ],
  },
  { title: 'Named Chapter', named: true, pageIndex: 3 },
]

test('PDF import streams to source.pdf, stores small book metadata, commits state and opens the first PDF', async () => {
  const t = await createTestService()
  try {
    const bytes = makePdfBytes({
      pages: 4,
      title: '  Probe   PDF Title \n',
      author: 'Probe Author',
      outline: PROBE_OUTLINE,
    })
    const response = await handleImportPdfRequest(uploadRequest('My Book.PDF', bytes), t.service)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
    assert.match(response.headers.get('content-type') ?? '', /application\/json/)
    const body = await response.json() as any
    assert.equal(body.ok, true, JSON.stringify(body))
    const { book, snapshot } = body.value
    assert.match(book.id, /^test-\d+$/)
    assert.equal(book.format, 'pdf')
    assert.equal(book.title, 'Probe PDF Title')
    assert.equal(book.author, 'Probe Author')
    assert.equal(book.sourceName, 'My Book.PDF')
    assert.equal(book.chapterCount, 0)
    assert.equal(book.pageCount, 4)
    assert.equal(book.totalChars, 0)
    assert.equal(book.addedAt, t.now())
    assert.equal(snapshot.activeBookId, book.id)
    assert.equal(snapshot.pageIndex, 0)
    assert.equal(snapshot.pageCount, 4)
    assert.equal(snapshot.chapterIndex, null)
    assert.equal(snapshot.chapterTitle, 'Probe PDF Title')
    assert.equal(snapshot.progress, 0.25)
    assert.equal(snapshot.revision, 1)
    assert.equal(snapshot.books.length, 1)
    assert.deepEqual(snapshot.books[0], book)

    const booksDir = path.join(t.dataDir, 'books')
    const files = await pdfFileNames(t.dataDir)
    assert.ok(files.includes(`${book.id}.json`))
    assert.ok(files.includes(`${book.id}.source.pdf`))
    assert.ok(!files.some(name => name.endsWith('.tmp')), `leftover temp files: ${files.join(', ')}`)
    const storedSource = await readFile(path.join(booksDir, `${book.id}.source.pdf`))
    assert.ok(storedSource.equals(Buffer.from(bytes)), 'source.pdf contains the exact uploaded bytes')

    const bookJson = await readFile(path.join(booksDir, `${book.id}.json`), 'utf8')
    assert.ok(bookJson.length < 4096, 'Book JSON stays small; PDF bytes are not embedded')
    assert.equal(bookJson.includes('%PDF-'), false)
    assert.equal(bookJson.includes('example.com'), false, 'external outline URLs are never stored')
    const stored = JSON.parse(bookJson)
    assert.equal(stored.format, 'pdf')
    assert.deepEqual(stored.chapters, [])
    assert.deepEqual(stored.pages, [])
    assert.deepEqual(stored.toc, [])
    assert.equal(stored.totalChars, 0)
    assert.equal(stored.pdf.pageCount, 4)
    assert.deepEqual(stored.pdf.outline, [
      { title: 'Chapter 1', level: 1, pageIndex: 0 },
      { title: 'Section 1.1', level: 2, pageIndex: 1 },
      { title: 'Deep subsection', level: 3, pageIndex: 2 },
      { title: 'External link', level: 2, pageIndex: -1 },
      { title: 'Named Chapter', level: 1, pageIndex: 3 },
    ])

    const state = JSON.parse(await readFile(path.join(t.dataDir, 'state.json'), 'utf8'))
    assert.equal(state.schemaVersion, 1)
    assert.equal(state.activeBookId, book.id)
    assert.equal(state.pageIndex, 0)
    assert.equal(state.revision, 1)
    assert.equal(state.books.length, 1)
    assert.equal(state.books[0].format, 'pdf')
    assert.equal(state.books[0].pageCount, 4)
    assert.equal(state.books[0].chapterCount, 0)
    assert.equal(state.books[0].totalChars, 0)

    const full = await t.service.getBook(book.id)
    assert.equal(full.format, 'pdf')
    assert.equal(full.title, 'Probe PDF Title')
    assert.equal(full.author, 'Probe Author')
    assert.equal(full.pdf?.pageCount, 4)
    assert.equal(full.pdf?.outline.length, 5)
    assert.deepEqual(full.pdf?.outline, stored.pdf.outline)

    const meta = await t.service.getPdfMeta()
    assert.equal(meta.bookId, book.id)
    assert.equal(meta.title, 'Probe PDF Title')
    assert.equal(meta.pageCount, 4)
    assert.equal(meta.outline.length, 5)
    assert.equal(meta.outline[4]!.pageIndex, 3)
    assert.equal(meta.outlineTruncated, undefined)

    // A second PDF keeps the first book's reading position, and a missing Title falls back to the filename stem.
    const moved = await t.service.page({ pageIndex: 2, reason: 'jump' })
    assert.equal(moved.snapshot.pageIndex, 2)
    const second = await t.service.importPdf({ filename: 'plain.pdf', body: makePdfBytes({ pages: 2 }) })
    assert.equal(second.book.title, 'plain')
    assert.equal(second.book.author, undefined)
    assert.equal('author' in second.book, false)
    assert.equal(second.snapshot.activeBookId, book.id, 'a later PDF import must not steal active reading')
    assert.equal(second.snapshot.pageIndex, 2)
    assert.equal(second.snapshot.books.length, 2)

    const opened = await t.service.openBook(second.book.id)
    assert.equal(opened.activeBookId, second.book.id)
    assert.equal(opened.pageIndex, 0)
    assert.equal(opened.pageCount, 2)
    assert.equal(opened.chapterIndex, null)
    assert.equal(opened.chapterTitle, 'plain')
    assert.equal(opened.progress, 0.5)

    const textPage = await t.service.readPage({ bookId: second.book.id })
    if (!('hasTextLayer' in textPage.page)) throw new Error('expected a PDF text-layer page detail')
    assert.equal(textPage.page.format, 'pdf')
    assert.equal(textPage.page.text, '')
    assert.equal(textPage.page.hasTextLayer, false, 'a blank PDF page has no text layer')
    assert.match(textPage.page.note ?? '', /没有可提取的文本层/)
    const md = await t.service.importBook({ filename: 'text.md', dataBase64: toBase64(markdownFixture()) })
    await assert.rejects(
      () => t.service.getPdfMeta(md.book.id),
      (error: any) => error.code === 'not-pdf-book',
    )
  } finally {
    await t.cleanup()
  }
})

test('PDF import accepts chunked streaming bodies and does not apply the 64 MB base64 RPC body limit', async () => {
  const t = await createTestService()
  try {
    const bytes = makePdfBytes({ pages: 2, title: 'Chunked PDF' })
    const chunked = await handleImportPdfRequest(uploadRequest('chunked.pdf', bytes, { chunkSize: 7 }), t.service)
    assert.equal(chunked.status, 200)
    const chunkedBody = await chunked.json() as any
    assert.equal(chunkedBody.ok, true, JSON.stringify(chunkedBody))
    const firstId = chunkedBody.value.book.id
    const stored = await readFile(path.join(t.dataDir, 'books', `${firstId}.source.pdf`))
    assert.ok(stored.equals(Buffer.from(bytes)), 'tiny chunks are reassembled byte-for-byte')

    assert.equal(createImportPdfRoute(t.service).requestBody, 'streaming')
    // A declared Content-Length above the old 64 MB base64 RPC cap must not be rejected:
    // the PDF import route has no product file-size cap and does not inspect content-length.
    const hugeDeclaredLength = String(READER_LIMITS.maxImportBytes + 5 * 1024 * 1024)
    const uncapped = await handleImportPdfRequest(
      uploadRequest('not-64mb-capped.pdf', bytes, { headers: { 'content-length': hugeDeclaredLength } }),
      t.service,
    )
    assert.equal(uncapped.status, 200)
    const uncappedBody = await uncapped.json() as any
    assert.equal(uncappedBody.ok, true, JSON.stringify(uncappedBody))
    assert.equal(uncappedBody.value.book.pageCount, 2)
    assert.equal((await t.service.listBooks()).books.length, 2)
  } finally {
    await t.cleanup()
  }
})

test('PDF import rejects bad names, empty/non-PDF/corrupt/encrypted files and leaves no files or state', async () => {
  const t = await createTestService()
  try {
    const valid = makePdfBytes({ pages: 2, title: 'Valid' })
    await expectImportError(t.service, uploadRequest(null, valid), 'invalid-filename')
    await expectImportError(t.service, uploadRequest('', valid), 'invalid-filename')
    await expectImportError(t.service, uploadRequest('notes.txt', valid), 'unsupported-format')
    await expectImportError(t.service, uploadRequest('book.epub', valid), 'unsupported-format')
    await expectImportError(t.service, uploadRequest('empty.pdf', new Uint8Array(0)), 'import-empty')
    await expectImportError(
      t.service,
      uploadRequest('text.pdf', new TextEncoder().encode('this is not a pdf at all')),
      'pdf-invalid',
    )
    await expectImportError(
      t.service,
      uploadRequest('corrupt.pdf', new TextEncoder().encode('%PDF-1.7\nthis is not a valid pdf body\n')),
      'pdf-invalid',
    )
    await expectImportError(
      t.service,
      uploadRequest('user-password.pdf', new Uint8Array(Buffer.from(PDF_ENCRYPTED_USER_BASE64, 'base64'))),
      'pdf-encrypted',
    )
    await expectImportError(
      t.service,
      uploadRequest('owner-password.pdf', new Uint8Array(Buffer.from(PDF_ENCRYPTED_OWNER_BASE64, 'base64'))),
      'pdf-encrypted',
    )
    // A body-less POST is empty, not a crash.
    const noBody = new Request(pdfUrl('nobody.pdf'), { method: 'POST' })
    await expectImportError(t.service, noBody, 'import-empty')

    const snapshot = await t.service.getSnapshot()
    assert.equal(snapshot.revision, 0)
    assert.equal(snapshot.activeBookId, null)
    assert.deepEqual(snapshot.books, [])
    assert.deepEqual(await pdfFileNames(t.dataDir), [], 'no book JSON, source, or temp file may remain')
    await assert.rejects(() => readFile(path.join(t.dataDir, 'state.json'), 'utf8'), /ENOENT/)
  } finally {
    await t.cleanup()
  }
})

test('PDF import cleans temporary files when the upload stream errors or the request aborts', async () => {
  const t = await createTestService()
  try {
    const bytes = makePdfBytes({ pages: 2, title: 'Upload' })
    const errorStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.subarray(0, Math.min(2048, bytes.byteLength)))
        controller.enqueue(new Uint8Array(2048))
        controller.error(new Error('network drop'))
      },
    })
    const errorRequest = new Request(pdfUrl('dropped.pdf'), {
      method: 'POST',
      body: errorStream,
      duplex: 'half',
    } as RequestInit)
    await expectImportError(t.service, errorRequest, 'import-failed')
    assert.deepEqual(await pdfFileNames(t.dataDir), [])

    // The stream stalls after the first chunk; aborting the request must settle the import promptly.
    const abortController = new AbortController()
    const stalledStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.subarray(0, Math.min(2048, bytes.byteLength)))
      },
    })
    const stalledRequest = new Request(pdfUrl('stalled.pdf'), {
      method: 'POST',
      body: stalledStream,
      signal: abortController.signal,
      duplex: 'half',
    } as RequestInit)
    const pending = handleImportPdfRequest(stalledRequest, t.service)
    setTimeout(() => abortController.abort(), 25)
    const response = await pending
    const body = await response.json() as any
    assert.equal(body.ok, false)
    assert.equal(body.error.code, 'import-aborted')
    assert.deepEqual(await pdfFileNames(t.dataDir), [])

    // A pre-aborted signal is rejected even when the first chunk is already available.
    const preAborted = new AbortController()
    preAborted.abort()
    const preAbortedRequest = uploadRequest('pre-aborted.pdf', bytes)
    const withSignal = new Request(preAbortedRequest.url, {
      method: 'POST',
      body: preAbortedRequest.body,
      signal: preAborted.signal,
      duplex: 'half',
    } as RequestInit)
    await expectImportError(t.service, withSignal, 'import-aborted')

    const snapshot = await t.service.getSnapshot()
    assert.equal(snapshot.revision, 0)
    assert.deepEqual(snapshot.books, [])
    assert.deepEqual(await pdfFileNames(t.dataDir), [])
  } finally {
    await t.cleanup()
  }
})

test('PDF page turns persist pageIndex and snapshot metadata; sync sends target-page metadata without an image', async () => {
  const t = await createTestService()
  try {
    const imported = await t.service.importPdf({
      filename: 'pages.pdf',
      body: makePdfBytes({ pages: 4, title: 'Paged PDF' }),
    })
    const id = imported.book.id
    const initial = await t.service.getSnapshot()
    assert.equal(initial.pageCount, 4)
    assert.equal(initial.pageIndex, 0)
    assert.equal(initial.chapterIndex, null)
    assert.equal(initial.chapterTitle, 'Paged PDF')
    assert.equal(initial.progress, 0.25)
    assert.equal(initial.lastSync, null)

    t.bridge.addSession({ id: 'session-pdf-0001', title: 'PDF chat', updatedAt: 10 })
    await t.service.bindSession('session-pdf-0001')
    await t.service.setMode('sync')
    const revisionBefore = (await t.service.getSnapshot()).revision
    const moved = await t.service.page({ pageIndex: 1, reason: 'next' })
    assert.equal(moved.snapshot.pageIndex, 1)
    assert.equal(moved.snapshot.pageCount, 4)
    assert.equal(moved.snapshot.chapterIndex, null)
    assert.equal(moved.snapshot.chapterTitle, 'Paged PDF')
    assert.equal(moved.snapshot.progress, 0.5)
    // A bound sync-mode PDF turn sends metadata only; no page image is needed or attached.
    assert.equal(moved.snapshot.lastSync?.pageIndex, 1)
    assert.equal(moved.snapshot.lastSync?.status, 'sent')
    assert.equal(t.bridge.promptCalls.length, 1)
    assert.equal(t.bridge.promptCalls[0]!.image, undefined, 'PDF sync never attaches an image')
    assert.ok(t.bridge.promptCalls[0]!.text.includes('位置：第 2 / 4 页') || t.bridge.promptCalls[0]!.text.includes('第 2 / 4 页 · 书名'))
    assert.ok(t.bridge.promptCalls[0]!.text.includes('未附带页面图片或正文'))
    assert.ok(moved.snapshot.revision > revisionBefore)
    const state = JSON.parse(await readFile(path.join(t.dataDir, 'state.json'), 'utf8'))
    assert.equal(state.pageIndex, 1)
    assert.equal(state.activeBookId, id)

    const same = await t.service.page({ pageIndex: 1, reason: 'jump' })
    assert.equal(same.snapshot.revision, moved.snapshot.revision, 'same-page turn is a no-op')
    assert.deepEqual(same.snapshot.lastSync, moved.snapshot.lastSync, 'same-page no-op keeps lastSync')
    await assert.rejects(() => t.service.page({ pageIndex: 4, reason: 'jump' }), (error: any) => error.code === 'page-invalid')
    await assert.rejects(() => t.service.page({ pageIndex: -1, reason: 'jump' }), (error: any) => error.code === 'page-invalid')
    assert.equal((await t.service.getSnapshot()).pageIndex, 1)
    assert.equal(t.bridge.promptCalls.length, 1)

    // A non-consecutive next is not a sync and keeps the previous lastSync record.
    const jumped = await t.service.page({ pageIndex: 3, reason: 'next' })
    assert.equal(jumped.snapshot.pageIndex, 3)
    assert.equal(jumped.snapshot.lastSync?.pageIndex, 1, 'non-consecutive next keeps the previous record')
    assert.equal(t.bridge.promptCalls.length, 1)
  } finally {
    await t.cleanup()
  }
})

test('PDF metadata respects outline depth/entry/title limits and title/author caps', async () => {
  const t = await createTestService()
  try {
    const deep = await t.service.importPdf({
      filename: 'deep.pdf',
      body: makePdfBytes({ pages: 12, title: 'x'.repeat(PDF_LIMITS.maxTitleChars + 50), author: 'a'.repeat(PDF_LIMITS.maxAuthorChars + 20), outline: outlineChain(PDF_LIMITS.maxOutlineDepth + 3, 12) }),
    })
    const meta = await t.service.getPdfMeta(deep.book.id)
    assert.equal(meta.outline.length, PDF_LIMITS.maxOutlineDepth)
    assert.equal(meta.outline[0]!.level, 1)
    assert.equal(meta.outline.at(-1)!.level, PDF_LIMITS.maxOutlineDepth)
    assert.equal(meta.outlineTruncated, true)
    assert.equal(deep.book.title.length, PDF_LIMITS.maxTitleChars)
    assert.equal(deep.book.author?.length, PDF_LIMITS.maxAuthorChars)

    const longTitle = 'T'.repeat(PDF_LIMITS.maxOutlineTitleChars + 100)
    const titled = await t.service.importPdf({
      filename: 'titles.pdf',
      body: makePdfBytes({
        pages: 1,
        outline: [{ title: `  ${longTitle}\n  second   line  `, pageIndex: 0 }, { title: '   ', pageIndex: 0 }],
      }),
    })
    const titledMeta = await t.service.getPdfMeta(titled.book.id)
    assert.equal(titledMeta.outline[0]!.title.length, PDF_LIMITS.maxOutlineTitleChars)
    assert.equal(titledMeta.outline[0]!.title, longTitle.slice(0, PDF_LIMITS.maxOutlineTitleChars))
    assert.equal(titledMeta.outline[1]!.title, '')

    const many = await t.service.importPdf({
      filename: 'many.pdf',
      body: makePdfBytes({ pages: 2, outline: flatOutline(PDF_LIMITS.maxOutlineEntries + 25, 2) }),
    })
    const manyMeta = await t.service.getPdfMeta(many.book.id)
    assert.equal(manyMeta.outline.length, PDF_LIMITS.maxOutlineEntries)
    assert.equal(manyMeta.outlineTruncated, true)
    assert.equal(manyMeta.outline[0]!.title, 'Entry 1')
    assert.equal(manyMeta.outline.at(-1)!.title, `Entry ${PDF_LIMITS.maxOutlineEntries}`)
    assert.equal(manyMeta.outline.at(-1)!.pageIndex, (PDF_LIMITS.maxOutlineEntries - 1) % 2)

    // Metadata is tiny even for a long outline; the PDF bytes stay in source.pdf only.
    const bookJson = await readFile(path.join(t.dataDir, 'books', `${many.book.id}.json`), 'utf8')
    assert.ok(bookJson.length < 200_000)
    assert.equal(bookJson.includes('%PDF-'), false)
  } finally {
    await t.cleanup()
  }
})

test('PDF books survive service reconstruction and deletion removes source.pdf, book JSON and state entries', async () => {
  const dataDir = await makeTempDir()
  try {
    const clock = (): number => 1_800_000_000_000
    const first = new ReaderService({ dataDir, bridge: new FakeSessionBridge(clock), clock, randomId: () => 'pdf-persist-1' })
    await first.init()
    const bytes = makePdfBytes({ pages: 4, title: 'Persistent PDF', author: 'PDF Author', outline: PROBE_OUTLINE })
    const imported = await first.importPdf({ filename: 'persist.pdf', body: bytes })
    assert.equal(imported.book.id, 'pdf-persist-1')
    await first.page({ pageIndex: 1, reason: 'next' })
    const snapshotBefore = await first.getSnapshot()
    const bookBefore = await first.getBook()
    const metaBefore = await first.getPdfMeta()
    assert.equal(snapshotBefore.pageIndex, 1)
    assert.equal(snapshotBefore.pageCount, 4)

    const second = new ReaderService({ dataDir, bridge: new FakeSessionBridge(clock), clock, randomId: () => 'unused-id' })
    await second.init()
    const snapshotAfter = await second.getSnapshot()
    assert.deepEqual(snapshotAfter, snapshotBefore)
    assert.deepEqual(await second.getBook(), bookBefore)
    assert.deepEqual(await second.getPdfMeta(), metaBefore)
    const sourceInfo = await second.getPdfSourceInfo('pdf-persist-1')
    assert.equal(sourceInfo?.size, bytes.byteLength)
    const stream = await second.getPdfRange('pdf-persist-1', 0, bytes.byteLength - 1)
    const roundTrip = Buffer.from(await new Response(stream).arrayBuffer())
    assert.ok(roundTrip.equals(Buffer.from(bytes)))

    const deleted = await second.deleteBook('pdf-persist-1')
    assert.equal(deleted.activeBookId, null)
    assert.equal(deleted.pageIndex, 0)
    assert.equal(deleted.pageCount, 0)
    assert.equal(deleted.revision, snapshotBefore.revision + 1)
    assert.deepEqual(deleted.books, [])
    assert.deepEqual(await pdfFileNames(dataDir), [], 'source.pdf, book JSON and temp files are all removed')
    assert.equal(await second.getPdfSourceInfo('pdf-persist-1'), undefined)
    await assert.rejects(() => second.getPdfRange('pdf-persist-1', 0, 10), (error: any) => error.code === 'pdf-not-found')
    const state = JSON.parse(await readFile(path.join(dataDir, 'state.json'), 'utf8'))
    assert.equal(state.activeBookId, null)
    assert.deepEqual(state.books, [])
  } finally {
    await rm(dataDir, { recursive: true, force: true })
  }
})

test('PDF source route supports whole-file 200, byte ranges 206, HEAD, 416 errors and 404s', async () => {
  const t = await createTestService()
  try {
    const bytes = makePdfBytes({ pages: 4, title: 'Range PDF', outline: PROBE_OUTLINE })
    const source = Buffer.from(bytes)
    const imported = await t.service.importPdf({ filename: 'range.pdf', body: bytes })
    const id = imported.book.id
    const route = createPdfRoute(t.service)
    assert.equal(route.path, READER_PDF_PATH)
    assert.deepEqual(route.methods, ['GET', 'HEAD'])
    assert.equal(route.requestBody, 'buffered')
    const url = `http://localhost${READER_PDF_PATH}?bookId=${id}`

    const whole = await route.fetch(new Request(url))
    assert.equal(whole.status, 200)
    assert.equal(whole.headers.get('content-type'), 'application/pdf')
    assert.equal(whole.headers.get('accept-ranges'), 'bytes')
    assert.equal(whole.headers.get('content-length'), String(source.byteLength))
    assert.equal(whole.headers.get('content-range'), null)
    assert.equal(whole.headers.get('x-content-type-options'), 'nosniff')
    assert.ok(Buffer.from(await whole.arrayBuffer()).equals(source))

    const firstTen = await route.fetch(new Request(url, { headers: { Range: 'bytes=0-9' } }))
    assert.equal(firstTen.status, 206)
    assert.equal(firstTen.headers.get('content-range'), `bytes 0-9/${source.byteLength}`)
    assert.equal(firstTen.headers.get('content-length'), '10')
    assert.equal(firstTen.headers.get('accept-ranges'), 'bytes')
    assert.equal(firstTen.headers.get('content-type'), 'application/pdf')
    assert.equal(firstTen.headers.get('x-content-type-options'), 'nosniff')
    assert.ok(Buffer.from(await firstTen.arrayBuffer()).equals(source.subarray(0, 10)))

    const start = Math.floor(source.byteLength / 2)
    const tail = await route.fetch(new Request(url, { headers: { Range: `bytes=${start}-` } }))
    assert.equal(tail.status, 206)
    assert.equal(tail.headers.get('content-range'), `bytes ${start}-${source.byteLength - 1}/${source.byteLength}`)
    assert.equal(tail.headers.get('content-length'), String(source.byteLength - start))
    assert.ok(Buffer.from(await tail.arrayBuffer()).equals(source.subarray(start)))

    const suffix = await route.fetch(new Request(url, { headers: { Range: 'bytes=-16' } }))
    assert.equal(suffix.status, 206)
    assert.equal(suffix.headers.get('content-range'), `bytes ${source.byteLength - 16}-${source.byteLength - 1}/${source.byteLength}`)
    assert.ok(Buffer.from(await suffix.arrayBuffer()).equals(source.subarray(source.byteLength - 16)))

    const clamped = await route.fetch(new Request(url, { headers: { Range: 'bytes=10-99999999' } }))
    assert.equal(clamped.status, 206)
    assert.equal(clamped.headers.get('content-range'), `bytes 10-${source.byteLength - 1}/${source.byteLength}`)
    assert.equal(clamped.headers.get('content-length'), String(source.byteLength - 10))
    assert.ok(Buffer.from(await clamped.arrayBuffer()).equals(source.subarray(10)))

    const singleByte = await route.fetch(new Request(url, { headers: { Range: 'bytes=4-4' } }))
    assert.equal(singleByte.status, 206)
    assert.equal(singleByte.headers.get('content-range'), `bytes 4-4/${source.byteLength}`)
    assert.ok(Buffer.from(await singleByte.arrayBuffer()).equals(source.subarray(4, 5)))

    const head = await route.fetch(new Request(url, { method: 'HEAD' }))
    assert.equal(head.status, 200)
    assert.equal(head.body, null)
    assert.equal(head.headers.get('content-type'), 'application/pdf')
    assert.equal(head.headers.get('content-length'), String(source.byteLength))
    assert.equal(head.headers.get('accept-ranges'), 'bytes')
    assert.equal(head.headers.get('x-content-type-options'), 'nosniff')

    const headRange = await route.fetch(new Request(url, { method: 'HEAD', headers: { Range: 'bytes=0-99' } }))
    assert.equal(headRange.status, 206)
    assert.equal(headRange.body, null)
    assert.equal(headRange.headers.get('content-range'), `bytes 0-99/${source.byteLength}`)
    assert.equal(headRange.headers.get('content-length'), '100')

    for (const header of ['bytes=99999999-', 'bytes=20-10', 'bytes=abc', 'bytes=0-1,4-5', 'items=0-1', 'bytes=-0']) {
      const invalid = await route.fetch(new Request(url, { headers: { Range: header } }))
      assert.equal(invalid.status, 416, header)
      assert.equal(invalid.headers.get('content-range'), `bytes */${source.byteLength}`, header)
      assert.equal(invalid.headers.get('accept-ranges'), 'bytes')
      assert.equal(invalid.headers.get('x-content-type-options'), 'nosniff')
      const error = await invalid.json() as any
      assert.equal(error.ok, false)
      assert.equal(error.error.code, 'range-not-satisfiable')
    }
    const headInvalid = await route.fetch(new Request(url, { method: 'HEAD', headers: { Range: 'bytes=99999999-' } }))
    assert.equal(headInvalid.status, 416)
    assert.equal(headInvalid.body, null)
    assert.equal(headInvalid.headers.get('content-range'), `bytes */${source.byteLength}`)

    // Missing / malformed / non-PDF ids answer 404 JSON (body-less for HEAD).
    const md = await t.service.importBook({ filename: 'not-pdf.md', dataBase64: toBase64(markdownFixture()) })
    for (const badUrl of [
      `http://localhost${READER_PDF_PATH}`,
      `http://localhost${READER_PDF_PATH}?bookId=`,
      `http://localhost${READER_PDF_PATH}?bookId=${encodeURIComponent('../escape')}`,
      `http://localhost${READER_PDF_PATH}?bookId=missing-id`,
      `http://localhost${READER_PDF_PATH}?bookId=${md.book.id}`,
    ]) {
      const missing = await route.fetch(new Request(badUrl))
      assert.equal(missing.status, 404, badUrl)
      assert.equal(missing.headers.get('x-content-type-options'), 'nosniff')
      const error = await missing.json() as any
      assert.equal(error.ok, false)
      assert.equal(error.error.code, 'pdf-not-found')
    }
    const missingHead = await route.fetch(new Request(`http://localhost${READER_PDF_PATH}?bookId=missing-id`, { method: 'HEAD' }))
    assert.equal(missingHead.status, 404)
    assert.equal(missingHead.body, null)

    const method = await route.fetch(new Request(url, { method: 'POST' }))
    assert.equal(method.status, 405)
    assert.equal(method.headers.get('allow'), 'GET, HEAD')
    assert.equal((await method.json() as any).error.code, 'method-not-allowed')

    // A PDF whose source file disappeared is a 404, not a 500.
    await rm(path.join(t.dataDir, 'books', `${id}.source.pdf`), { force: true })
    const goneSource = await route.fetch(new Request(url))
    assert.equal(goneSource.status, 404)
    assert.equal((await goneSource.json() as any).error.code, 'pdf-not-found')

    // parseByteRange edge cases not expressible through fetch headers.
    assert.deepEqual(parseByteRange(null, 100), { ok: true, start: 0, end: 99, partial: false })
    assert.deepEqual(parseByteRange('bytes=0-0', 100), { ok: true, start: 0, end: 0, partial: true })
    assert.deepEqual(parseByteRange('bytes=90-200', 100), { ok: true, start: 90, end: 99, partial: true })
    assert.deepEqual(parseByteRange('bytes=-500', 100), { ok: true, start: 0, end: 99, partial: true })
    assert.deepEqual(parseByteRange('', 100), { ok: false })
    assert.deepEqual(parseByteRange('bytes=', 100), { ok: false })
    assert.deepEqual(parseByteRange('bytes=0-1,2-3', 100), { ok: false })
    assert.deepEqual(parseByteRange('bytes=100-', 100), { ok: false })
    assert.deepEqual(parseByteRange('bytes=1-0', 100), { ok: false })
    assert.deepEqual(parseByteRange('bytes=0-1', 0), { ok: false })
  } finally {
    await t.cleanup()
  }
})

test('PDF.js static route serves allowlisted assets with correct MIME/cache headers and blocks traversal', async () => {
  const t = await createTestService()
  const pdfjsRoot = await makeTempDir('dsh-reader-pdfjs-')
  try {
    await mkdir(path.join(pdfjsRoot, 'pdfjs', 'cmaps'), { recursive: true })
    await mkdir(path.join(pdfjsRoot, 'pdfjs', 'standard_fonts'), { recursive: true })
    await mkdir(path.join(pdfjsRoot, 'pdfjs', 'wasm'), { recursive: true })
    const root = path.join(pdfjsRoot, 'pdfjs')
    await writeFile(path.join(root, 'worker.mjs'), 'console.log("worker")\n', 'utf8')
    await writeFile(path.join(root, 'cmaps', 'Adobe-Japan1-UCS2.bcmap'), Buffer.from([0, 1, 2, 3, 255]))
    await writeFile(path.join(root, 'standard_fonts', 'FoxitSans.pfb'), Buffer.from([1, 2, 3]))
    await writeFile(path.join(root, 'standard_fonts', 'LiberationSans.ttf'), Buffer.from([4, 5, 6]))
    await writeFile(path.join(root, 'wasm', 'openjpeg.wasm'), Buffer.from([0, 97, 115, 109]))
    await writeFile(path.join(root, 'wasm', 'openjpeg_nowasm_fallback.js'), 'export default 1\n', 'utf8')
    // Existing but non-allowlisted files must stay unreachable.
    await writeFile(path.join(root, 'index.html'), '<h1>secret</h1>', 'utf8')
    await writeFile(path.join(root, 'cmaps', 'notes.txt'), 'secret', 'utf8')
    await writeFile(path.join(pdfjsRoot, 'secret.txt'), 'outside root', 'utf8')

    const route = createPdfjsRoute({ root })
    assert.equal(route.path, READER_PDFJS_PATH)
    assert.deepEqual([...route.methods].sort(), ['GET', 'HEAD'])
    assert.equal(route.requestBody, 'buffered')
    const assetUrl = (relativePath: string): string => `http://localhost${READER_PDFJS_PATH}?path=${encodeURIComponent(relativePath)}`

    const worker = await route.fetch(new Request(assetUrl('worker.mjs')))
    assert.equal(worker.status, 200)
    assert.equal(worker.headers.get('content-type'), 'text/javascript; charset=utf-8')
    assert.equal(worker.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(worker.headers.get('cache-control'), 'private, no-cache')
    assert.equal(worker.headers.get('content-length'), String(Buffer.byteLength('console.log("worker")\n')))
    assert.equal(await worker.text(), 'console.log("worker")\n')

    const expectations: Array<[string, string, Buffer]> = [
      ['cmaps/Adobe-Japan1-UCS2.bcmap', 'application/octet-stream', Buffer.from([0, 1, 2, 3, 255])],
      ['standard_fonts/FoxitSans.pfb', 'application/octet-stream', Buffer.from([1, 2, 3])],
      ['standard_fonts/LiberationSans.ttf', 'font/ttf', Buffer.from([4, 5, 6])],
      ['wasm/openjpeg.wasm', 'application/wasm', Buffer.from([0, 97, 115, 109])],
      ['wasm/openjpeg_nowasm_fallback.js', 'text/javascript; charset=utf-8', Buffer.from('export default 1\n')],
    ]
    for (const [file, mime, expected] of expectations) {
      const response = await route.fetch(new Request(assetUrl(file)))
      assert.equal(response.status, 200, file)
      assert.equal(response.headers.get('content-type'), mime, file)
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff', file)
      assert.equal(response.headers.get('cache-control'), 'private, no-cache', file)
      assert.ok(Buffer.from(await response.arrayBuffer()).equals(expected), file)
    }

    const head = await route.fetch(new Request(assetUrl('worker.mjs'), { method: 'HEAD' }))
    assert.equal(head.status, 200)
    assert.equal(head.body, null)
    assert.equal(head.headers.get('content-type'), 'text/javascript; charset=utf-8')
    assert.equal(head.headers.get('content-length'), String(Buffer.byteLength('console.log("worker")\n')))

    const traversal = [
      '../secret.txt',
      'cmaps/../../secret.txt',
      'cmaps/../index.html',
      '/etc/passwd',
      'worker.mjs/extra',
      'cmaps/..',
      'cmaps/',
      'cmaps/notes.txt',
      'index.html',
      'worker.mjs.map',
      'cmaps/..%2fsecret.txt',
      'cmaps/%2e%2e%2fsecret.txt',
      'cmaps\\..\\secret.txt',
      'C:/Windows/win.ini',
    ]
    for (const file of traversal) {
      assert.equal(isAllowedPdfjsPath(file), false, file)
      const response = await route.fetch(new Request(assetUrl(file)))
      assert.equal(response.status, 404, file)
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff', file)
      assert.equal(response.headers.get('cache-control'), 'no-store', file)
      const error = await response.json() as any
      assert.equal(error.ok, false)
      assert.equal(error.error.code, 'pdfjs-asset-not-found')
    }
    const headMissing = await route.fetch(new Request(assetUrl('cmaps/nope.bcmap'), { method: 'HEAD' }))
    assert.equal(headMissing.status, 404)
    assert.equal(headMissing.body, null)
    const missing = await route.fetch(new Request(assetUrl('cmaps/nope.bcmap')))
    assert.equal(missing.status, 404)
    const noPath = await route.fetch(new Request(`http://localhost${READER_PDFJS_PATH}`))
    assert.equal(noPath.status, 404)
    const method = await route.fetch(new Request(assetUrl('worker.mjs'), { method: 'POST' }))
    assert.equal(method.status, 405)
    assert.equal(method.headers.get('allow'), 'GET, HEAD')
    assert.equal(isAllowedPdfjsPath('worker.mjs'), true)
    assert.equal(isAllowedPdfjsPath('cmaps/Adobe-Japan1-UCS2.bcmap'), true)
    assert.equal(isAllowedPdfjsPath('wasm/openjpeg.wasm'), true)
    assert.equal(isAllowedPdfjsPath('wasm/openjpeg_nowasm_fallback.js'), true)
    assert.equal(isAllowedPdfjsPath('standard_fonts/FoxitSans.pfb'), true)
  } finally {
    await t.cleanup()
    await rm(pdfjsRoot, { recursive: true, force: true })
  }
})

test('registerReaderRoutes registers five exact routes, rolls back failures and returns an idempotent disposer', async () => {
  const t = await createTestService()
  try {
    const expectedRoutes: Array<{ path: string; methods: string[]; requestBody: string }> = [
      { path: '/api/reader.rpc', methods: ['POST'], requestBody: 'buffered' },
      { path: '/api/reader.asset', methods: ['GET', 'HEAD'], requestBody: 'buffered' },
      { path: READER_PDFJS_PATH, methods: ['GET', 'HEAD'], requestBody: 'buffered' },
      { path: READER_IMPORT_PDF_PATH, methods: ['POST'], requestBody: 'streaming' },
      { path: READER_PDF_PATH, methods: ['GET', 'HEAD'], requestBody: 'buffered' },
    ]
    for (let failAt = 0; failAt < expectedRoutes.length; failAt++) {
      const registered: ReaderFetchRoute[] = []
      const disposed: string[] = []
      const connection = {
        fetch: {
          register(route: ReaderFetchRoute) {
            if (registered.length === failAt) throw new Error(`registration failed at ${failAt}`)
            registered.push(route)
            return async () => {
              disposed.push(route.path)
            }
          },
        },
      }
      if (failAt === 0) {
        assert.throws(() => registerReaderRoutes(connection, t.service), /registration failed/)
        assert.deepEqual(registered, [])
        continue
      }
      assert.throws(() => registerReaderRoutes(connection, t.service), /registration failed/)
      assert.deepEqual(registered.map(route => route.path), expectedRoutes.slice(0, failAt).map(route => route.path))
      await Promise.resolve()
      assert.deepEqual([...disposed].sort(), [...registered.map(route => route.path)].sort(), `rollback at ${failAt}`)
    }

    const registered: ReaderFetchRoute[] = []
    const disposed: string[] = []
    let disposeCalls = 0
    const connection = {
      fetch: {
        register(route: ReaderFetchRoute) {
          registered.push(route)
          return async () => {
            disposeCalls += 1
            disposed.push(route.path)
          }
        },
      },
    }
    const dispose = registerReaderRoutes(connection, t.service)
    assert.deepEqual(
      registered.map(route => ({ path: route.path, methods: [...route.methods], requestBody: route.requestBody })),
      expectedRoutes,
    )
    // Registered routes are live handlers.
    const importRoute = registered.find(route => route.path === READER_IMPORT_PDF_PATH)!
    const bytes = makePdfBytes({ pages: 2, title: 'Via route' })
    const imported = await importRoute.fetch(uploadRequest('via-route.pdf', bytes))
    const importedBody = await imported.json() as any
    assert.equal(importedBody.ok, true, JSON.stringify(importedBody))
    const pdfRoute = registered.find(route => route.path === READER_PDF_PATH)!
    const pdfResponse = await pdfRoute.fetch(new Request(`http://localhost${READER_PDF_PATH}?bookId=${importedBody.value.book.id}`, { headers: { Range: 'bytes=0-3' } }))
    assert.equal(pdfResponse.status, 206)
    assert.equal(Buffer.from(await pdfResponse.arrayBuffer()).toString('latin1'), '%PDF')

    await dispose()
    await dispose()
    assert.equal(disposeCalls, expectedRoutes.length, 'disposer releases each route exactly once')
    assert.deepEqual([...disposed].sort(), expectedRoutes.map(route => route.path).sort())
  } finally {
    await t.cleanup()
  }
})

test('built dist/pdfjs assets are served by the default static route', async (context) => {
  const root = resolvePdfjsAssetsDir()
  if (!existsSync(path.join(root, 'worker.mjs'))) {
    context.skip('dist/pdfjs has not been built yet')
    return
  }
  assert.equal(path.resolve(root), path.join(ROOT, 'dist', 'pdfjs'))
  const worker = await handlePdfjsRequest(new Request(`http://localhost${READER_PDFJS_PATH}?path=worker.mjs`), root)
  assert.equal(worker.status, 200)
  assert.equal(worker.headers.get('content-type'), 'text/javascript; charset=utf-8')
  assert.ok(Number(worker.headers.get('content-length')) > 100_000)
  const workerBytes = await worker.arrayBuffer()
  assert.ok(workerBytes.byteLength > 100_000)
  const cmaps = await readdir(path.join(root, 'cmaps'))
  const cmap = cmaps.find(name => name.endsWith('.bcmap'))!
  assert.ok(cmap)
  const cmapResponse = await handlePdfjsRequest(new Request(`http://localhost${READER_PDFJS_PATH}?path=${encodeURIComponent(`cmaps/${cmap}`)}`), root)
  assert.equal(cmapResponse.status, 200)
  assert.equal(cmapResponse.headers.get('content-type'), 'application/octet-stream')
  const wasm = (await readdir(path.join(root, 'wasm'))).find(name => name.endsWith('.wasm'))!
  assert.ok(wasm)
  const wasmResponse = await handlePdfjsRequest(new Request(`http://localhost${READER_PDFJS_PATH}?path=${encodeURIComponent(`wasm/${wasm}`)}`), root)
  assert.equal(wasmResponse.status, 200)
  assert.equal(wasmResponse.headers.get('content-type'), 'application/wasm')
})
