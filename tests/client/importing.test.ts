import test from 'node:test'
import assert from 'node:assert/strict'
import { READER_LIMITS, type BookSummary, type ReaderSnapshot } from '../../src/shared/contracts'
import {
  arrayBufferToBase64,
  collectImportableFiles,
  importErrorText,
  importPdfFile,
  importRejectKey,
  isPdfFilename,
  pdfImportErrorCopy,
} from '../../src/client/importing'
import { RPCError } from '../../src/client/api'
import { zh, type ReaderKey } from '../../src/client/locales'

test('importRejectKey accepts EPUB, Markdown and PDF files', () => {
  assert.equal(READER_LIMITS.maxImportBytes, 64 * 1024 * 1024)
  for (const name of ['book.epub', 'BOOK.EPUB', 'notes.md', 'README.markdown', '  spaced.Md  ', '中文书名.epub', 'paper.pdf', 'PAPER.PDF', '  spaced.Pdf  ', '中文书名.pdf']) {
    assert.equal(importRejectKey(name, 1024), null, name)
  }
  assert.equal(importRejectKey('exact.epub', READER_LIMITS.maxImportBytes), null)
  assert.equal(importRejectKey('empty.md', 0), null)
  // PDFs stream to the Host without a client-side size limit.
  assert.equal(importRejectKey('huge.pdf', READER_LIMITS.maxImportBytes + 1), null)
  assert.equal(importRejectKey('huge.pdf', 50 * 1024 * 1024 * 1024), null)
  assert.equal(importRejectKey('empty.pdf', 0), null)
})

test('importRejectKey rejects unsupported types and oversized files with localizable keys', () => {
  assert.equal(importRejectKey('cover.jpg', 10), 'error.importType')
  assert.equal(importRejectKey('epub', 10), 'error.importType')
  assert.equal(importRejectKey('book.txt', 10), 'error.importType')
  assert.equal(importRejectKey('huge.epub', READER_LIMITS.maxImportBytes + 1), 'error.importTooLarge')
  assert.equal(importRejectKey('huge.md', READER_LIMITS.maxImportBytes + 1), 'error.importTooLarge')
  assert.equal(importRejectKey('nan.md', Number.NaN), 'error.importTooLarge')
  assert.equal(importRejectKey('small.epub', 101, 100), 'error.importTooLarge')
  assert.equal(importRejectKey('small.epub', 100, 100), null)
  // The legacy limit parameter applies to EPUB/Markdown only, never to PDF.
  assert.equal(importRejectKey('small.pdf', 101, 100), null)
})

test('isPdfFilename recognizes only the .pdf extension', () => {
  for (const name of ['a.pdf', 'A.PDF', '  paper.Pdf  ', '中文.pdf']) assert.equal(isPdfFilename(name), true, name)
  for (const name of ['a.pdf.epub', 'pdf', 'apdf', 'a.md', 'a.pdf.txt', '']) assert.equal(isPdfFilename(name), false, name)
})

test('arrayBufferToBase64 round-trips small buffers', () => {
  const bytes = new Uint8Array([0x68, 0x69, 0x21, 0x00, 0xff, 0x80, 0x7f])
  const encoded = arrayBufferToBase64(bytes.buffer)
  assert.equal(encoded, Buffer.from(bytes).toString('base64'))
  assert.equal(encoded, 'aGkhAP+Afw==')
  assert.deepEqual([...Buffer.from(encoded, 'base64')], [...bytes])
  assert.equal(arrayBufferToBase64(new ArrayBuffer(0)), '')
})

test('arrayBufferToBase64 handles multi-chunk binary data without call-stack overflow', () => {
  const length = 100_003
  const bytes = new Uint8Array(length)
  for (let i = 0; i < length; i += 1) bytes[i] = (i * 31 + (i >> 8) * 17) & 0xff
  const encoded = arrayBufferToBase64(bytes.buffer)
  assert.equal(encoded, Buffer.from(bytes).toString('base64'))
  const decoded = Buffer.from(encoded, 'base64')
  assert.equal(decoded.length, length)
  assert.equal(decoded[0], bytes[0])
  assert.equal(decoded[32767], bytes[32767])
  assert.equal(decoded[32768], bytes[32768])
  assert.equal(decoded[length - 1], bytes[length - 1])
})

test('arrayBufferToBase64 respects byteOffset/length of typed-array views', () => {
  const backing = new Uint8Array([1, 2, 3, 4, 5, 6])
  const view = backing.subarray(1, 5)
  assert.equal(arrayBufferToBase64(view), Buffer.from([2, 3, 4, 5]).toString('base64'))
  const dataView = new DataView(backing.buffer, 2, 3)
  assert.equal(arrayBufferToBase64(dataView), Buffer.from([3, 4, 5]).toString('base64'))
})

test('collectImportableFiles keeps only entries with a string file name', () => {
  const files = [{ name: 'a.epub' }, null, { name: 'b.md' }, undefined, { name: 42 }, { name: 'c.markdown' }]
  const collected = collectImportableFiles(files as unknown as ArrayLike<File>)
  assert.deepEqual(collected.map(file => file.name), ['a.epub', 'b.md', 'c.markdown'])
  assert.deepEqual(collectImportableFiles(null), [])
  assert.deepEqual(collectImportableFiles(undefined), [])
  assert.deepEqual(collectImportableFiles([]), [])
})

test('importPdfFile POSTs the raw File body to the exact import route and unwraps the envelope', async () => {
  const file = new File([new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d])], '我的 论文.pdf', { type: 'application/pdf' })
  const calls: Array<{ url: string; init: RequestInit | undefined }> = []
  const snapshot: ReaderSnapshot = { revision: 3, activeBookId: 'b1', books: [], pageIndex: 0, pageCount: 2, chapterIndex: null, chapterTitle: 't', progress: 0, mode: 'silent', sessionId: null, pendingReferences: [], highlights: [], lastSync: null }
  const book: BookSummary = { id: 'b1', title: '论文', format: 'pdf', sourceName: '我的 论文.pdf', addedAt: 1, chapterCount: 0, pageCount: 2, totalChars: 0 }
  const fakeFetch = (async (url: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    calls.push({ url: String(url), init })
    return new Response(JSON.stringify({ ok: true, value: { book, snapshot } }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }) as typeof fetch
  const controller = new AbortController()
  const result = await importPdfFile(file, { signal: controller.signal, fetchImpl: fakeFetch })
  assert.deepEqual(result, { book, snapshot })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, `/api/reader.import-pdf?filename=${encodeURIComponent('我的 论文.pdf')}`)
  assert.equal(calls[0].init?.method, 'POST')
  assert.equal(calls[0].init?.body, file, 'the raw File must be sent as the request body')
  assert.deepEqual(calls[0].init?.headers, { 'Content-Type': 'application/pdf' })
  assert.equal(calls[0].init?.credentials, 'same-origin')
  assert.equal(calls[0].init?.signal, controller.signal)
})

test('importPdfFile surfaces Host error envelopes as RPCError and rejects malformed responses', async () => {
  const file = new File([new Uint8Array([1, 2, 3])], 'bad.pdf', { type: 'application/pdf' })
  const reply = (body: string, status = 200): typeof fetch => (async () => new Response(body, { status })) as typeof fetch
  await assert.rejects(
    importPdfFile(file, { fetchImpl: reply(JSON.stringify({ ok: false, error: { code: 'pdf-encrypted', message: 'encrypted' } })) }),
    (error: unknown) => error instanceof RPCError && error.code === 'pdf-encrypted' && error.message === 'encrypted',
  )
  await assert.rejects(
    importPdfFile(file, { fetchImpl: reply(JSON.stringify({ ok: false, error: { code: 'pdf-invalid', message: 'broken' } })) }),
    (error: unknown) => error instanceof RPCError && error.code === 'pdf-invalid',
  )
  await assert.rejects(
    importPdfFile(file, { fetchImpl: reply(JSON.stringify({ ok: true, value: { book: {} } })) }),
    (error: unknown) => error instanceof RPCError && error.code === 'BAD_RESPONSE',
  )
  await assert.rejects(
    importPdfFile(file, { fetchImpl: reply('not json', 502) }),
    (error: unknown) => error instanceof RPCError && error.code === 'HTTP_502',
  )
  await assert.rejects(
    importPdfFile(file, { fetchImpl: reply(JSON.stringify({ ok: false, error: { code: 'method-not-allowed', message: 'nope' } }), 405) }),
    (error: unknown) => error instanceof RPCError && error.code === 'method-not-allowed',
  )
  const aborted = new Error('aborted')
  aborted.name = 'AbortError'
  await assert.rejects(
    importPdfFile(file, { fetchImpl: (async () => { throw aborted }) as typeof fetch }),
    (error: unknown) => error === aborted,
  )
})

test('PDF import error codes map to localized copy', () => {
  const t = (key: ReaderKey, params?: Record<string, unknown>): string => (
    params ? zh[key].replace(/\{(\w+)\}/g, (match, name: string) => (name in params ? String(params[name]) : match)) : zh[key]
  )
  const cases: Array<[string, ReaderKey]> = [
    ['pdf-encrypted', 'error.pdfEncrypted'],
    ['pdf-invalid', 'error.pdfInvalid'],
    ['import-empty', 'error.importEmpty'],
    ['invalid-filename', 'error.invalidFilename'],
    ['unsupported-format', 'error.importType'],
  ]
  for (const [code, key] of cases) {
    const error = new RPCError(code, 'host message')
    assert.deepEqual(pdfImportErrorCopy(error), { key }, code)
    assert.equal(importErrorText(error, t, 'paper.pdf'), t(key, { name: 'paper.pdf' }), code)
  }
  assert.equal(pdfImportErrorCopy(new Error('x')), null)
  assert.equal(pdfImportErrorCopy(new RPCError('import-failed', 'boom')), null)
  // Unknown codes keep the Host's message through the generic RPC mapper.
  assert.equal(importErrorText(new RPCError('import-failed', 'boom'), t), 'boom')
  assert.equal(importErrorText(new RPCError('NETWORK', 'x'), t), zh['error.network'])
})
