import assert from 'node:assert/strict'
import test from 'node:test'
import {
  TITLE_PREFIX_CHAT,
  TITLE_PREFIX_SYNC,
  type PdfPageImage,
} from '../../src/shared/contracts.ts'
import { createReaderTools, type ToolDefinitionLike } from '../../src/host/tools.ts'
import {
  DshSessionBridge,
  IMAGE_UNSUPPORTED_MESSAGE,
  SessionPromptError,
  describeError,
  extractTextBlocks,
  isImageUnsupportedPromptError,
  mapPromptError,
  type SessionControllerLike,
} from '../../src/host/session-bridge.ts'
import { buildPdfChatPrompt, buildPdfSyncPrompt } from '../../src/host/prompt.ts'
import { handleRpcRequest } from '../../src/host/routes.ts'
import { createTestService, markdownFixture, toBase64 } from './helpers.ts'
import { makePdfBytes, type PdfOutlineFixture } from './pdf-helpers.ts'

const LEGACY_IMAGE_BASE64 = Buffer.from('legacy-jpeg-page-bytes').toString('base64')

/** A legacy client payload; current reader flows never construct one and the Host ignores it. */
function legacyPageImage(overrides: Partial<PdfPageImage> = {}): PdfPageImage {
  return { mediaType: 'image/jpeg', data: LEGACY_IMAGE_BASE64, name: 'page.jpg', ...overrides }
}

const OUTLINE: PdfOutlineFixture[] = [
  { title: 'Opening', pageIndex: 0 },
  { title: 'Methods', pageIndex: 2 },
  { title: 'External', url: 'https://example.com/never-follow' },
]

async function pdfSetup(options: { pages?: number; title?: string; texts?: string[] } = {}) {
  const t = await createTestService()
  const imported = await t.service.importPdf({
    filename: 'paper.pdf',
    body: makePdfBytes({
      pages: options.pages ?? 4,
      title: options.title ?? 'Layout Paper',
      outline: OUTLINE,
      ...(options.texts === undefined ? {} : { texts: options.texts }),
    }),
  })
  return { ...t, bookId: imported.book.id, book: imported.book }
}

async function rpc(service: any, payload: Record<string, unknown>): Promise<{ status: number; body: any }> {
  const response = await handleRpcRequest(new Request('http://localhost/api/reader.rpc', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  }), service)
  return { status: response.status, body: await response.json() }
}

test('PDF prompt builders send page metadata only and keep the user question first / sync header intact', () => {
  const chat = buildPdfChatPrompt({
    bookId: 'pdf-book-1',
    bookTitle: '固定版式论文',
    pageIndex: 2,
    pageCount: 5,
    userText: '这一页讲了什么？',
  })
  assert.ok(chat.startsWith(`这一页讲了什么？\n\n${TITLE_PREFIX_CHAT}`))
  assert.ok(chat.includes('PDF：《固定版式论文》 · bookId：pdf-book-1'))
  assert.ok(chat.includes('位置：第 3 / 5 页（pageIndex 2） · 进度：60.0%'))
  assert.ok(chat.includes('只发送 PDF 的页码等阅读元数据'))
  assert.ok(chat.includes('未附带页面图片或正文'))
  assert.ok(chat.includes('reader_read_page({ bookId: "pdf-book-1", pageIndex: 2 })'), 'the message points at the on-demand page reader')
  assert.ok(chat.includes('PDF 不做 OCR'))
  assert.ok(!chat.includes('本消息附带'))
  assert.ok(!chat.includes('【用户】'))
  assert.equal(chat.split('这一页讲了什么？').length - 1, 1)

  const sync = buildPdfSyncPrompt({ bookId: 'pdf-book-1', bookTitle: '固定版式论文', pageIndex: 2, pageCount: 5 })
  const lines = sync.split('\n')
  assert.equal(lines[0], 'DSH Reader 自动同步 · 第 3 / 5 页')
  assert.ok(lines[0]!.startsWith('DSH Reader 自动同步'))
  assert.ok(!lines[0]!.includes(TITLE_PREFIX_SYNC))
  assert.equal(lines[1], `${TITLE_PREFIX_SYNC} 第 3 / 5 页 · 书名：《固定版式论文》 · PDF · bookId：pdf-book-1 · pageIndex 2`)
  assert.equal(lines[2], '')
  assert.ok(sync.includes('自动发送'))
  assert.ok(sync.includes('只发送 PDF 的页码等阅读元数据'))
  assert.ok(sync.includes('未附带页面图片或正文'))
  assert.ok(sync.includes('reader_read_page({ bookId: "pdf-book-1", pageIndex: 2 })'))
  assert.ok(!sync.includes('所附的当前页图片'))
  assert.ok(!sync.includes('章节：'))
  assert.ok(!sync.includes('原文：'))
  assert.ok(!sync.includes('当前页（字符'))
})

test('manual PDF sendMessage sends text metadata only, never attaches an image, and ignores pending text quotes', async () => {
  const t = await pdfSetup({ pages: 3 })
  try {
    // Leave a pending text quote from another book: a PDF question must neither attach nor consume it.
    const md = await t.service.importBook({ filename: 'notes.md', dataBase64: toBase64(markdownFixture()) })
    const ref = (await t.service.addReference({ bookId: md.book.id, chapterIndex: 0, start: 3, end: 20 })).reference
    await t.service.openBook(t.bookId)

    // A legacy client may still put pageImage on the wire; the service ignores it.
    const legacy = {
      text: '这一页的核心论点是什么？',
      referenceIds: [ref.id, 'ignored-id'],
      pageImage: legacyPageImage(),
    } as any
    const sent = await t.service.sendMessage(legacy)
    assert.equal(sent.sent, true)
    assert.equal(t.bridge.createCalls, 1)
    assert.equal(t.bridge.promptCalls.length, 1)
    const call = t.bridge.promptCalls[0]!
    assert.equal(call.image, undefined, 'PDF questions never attach an image')
    assert.ok(call.text.startsWith(`这一页的核心论点是什么？\n\n${TITLE_PREFIX_CHAT}`))
    assert.ok(call.text.includes(`PDF：《Layout Paper》 · bookId：${t.bookId}`))
    assert.ok(call.text.includes('位置：第 1 / 3 页（pageIndex 0）'))
    assert.ok(call.text.includes('只发送 PDF 的页码等阅读元数据'))
    assert.ok(call.text.includes('未附带页面图片或正文'))
    assert.ok(!call.text.includes(ref.quote), 'pending text quotes never leak into PDF prompts')
    assert.ok(!call.text.includes('[引用'))
    assert.ok(!call.text.includes('原文：'))
    assert.equal(sent.snapshot.pendingReferences.map(item => item.id).join(','), ref.id, 'PDF sends do not consume text quotes')
    assert.equal(sent.chat.sessionId, 'session-fake-0001')
    assert.equal(sent.chat.messages.at(-1)?.text, call.text)

    // A second question in silent mode still carries only the current page metadata.
    await t.service.page({ pageIndex: 1, reason: 'jump' })
    const second = await t.service.sendMessage({ text: '第二页的图表怎么看？' })
    assert.equal(second.sent, true)
    assert.equal(t.bridge.createCalls, 1, 'already bound: no second session')
    const secondCall = t.bridge.promptCalls[1]!
    assert.ok(secondCall.text.includes('位置：第 2 / 3 页（pageIndex 1）'))
    assert.equal(secondCall.image, undefined)
  } finally {
    await t.cleanup()
  }
})

test('manual PDF send failures keep the input unsent and map bridge failures to send-failed', async () => {
  const t = await pdfSetup()
  try {
    t.bridge.addSession({ id: 'session-pdf-send', title: 'PDF chat', updatedAt: 10 })
    await t.service.bindSession('session-pdf-send')
    const before = await t.service.getSnapshot()

    t.bridge.failNextPrompt = new Error('connection reset')
    await assert.rejects(
      () => t.service.sendMessage({ text: '请解释这一页' }),
      (error: any) => error.code === 'send-failed' && /connection reset/.test(error.message),
    )
    assert.equal(t.bridge.promptCalls.length, 1)
    assert.equal(t.bridge.promptCalls[0]!.image, undefined)
    assert.equal((await t.service.getSnapshot()).revision, before.revision, 'failed send changes no state')
    assert.equal((await t.service.getChat()).messages.length, 0)

    // A later attempt succeeds with a text-only metadata prompt.
    const ok = await t.service.sendMessage({ text: '再试一次' })
    assert.equal(ok.sent, true)
    assert.equal(t.bridge.promptCalls.length, 2)
    assert.equal(t.bridge.promptCalls[1]!.image, undefined)
  } finally {
    await t.cleanup()
  }
})

test('DshSessionBridge sends text then image content part, keeps queue envelope/requestId, and maps image errors', async () => {
  // The low-level bridge still supports an optional image part; no Reader chat/sync flow calls it with one.
  const prompts: Array<{ request: any; signal: unknown }> = []
  let promptError: unknown = null
  const controller: SessionControllerLike = {
    async prompt(request, signal) {
      prompts.push({ request, signal })
      if (promptError !== null) throw promptError
      return { accepted: true }
    },
  }
  const bridge = new DshSessionBridge(controller, { workspaceDir: 'x', randomUUID: () => 'fixed-1' })
  const image = legacyPageImage({ name: 'page 2.jpg' })
  await bridge.sendPrompt('session-1', '页面文字', image)
  assert.equal(prompts.length, 1)
  assert.deepEqual(prompts[0]!.request, {
    requestId: 'reader-fixed-1',
    sessionId: 'session-1',
    mode: 'queue',
    content: [
      { type: 'text', text: '页面文字' },
      { type: 'image', mediaType: 'image/jpeg', data: LEGACY_IMAGE_BASE64, name: 'page 2.jpg' },
    ],
  })
  assert.ok(prompts[0]!.signal instanceof AbortSignal)
  assert.equal(extractTextBlocks(prompts[0]!.request.content), '页面文字', 'image parts do not add text blocks')

  // Without a name/without an image the older envelopes stay unchanged.
  await bridge.sendPrompt('session-1', '纯文本')
  assert.deepEqual(prompts[1]!.request.content, [{ type: 'text', text: '纯文本' }])
  await bridge.sendPrompt('session-1', '无名称图片', legacyPageImage({ name: undefined }))
  assert.deepEqual(prompts[2]!.request.content[1], { type: 'image', mediaType: 'image/jpeg', data: LEGACY_IMAGE_BASE64 })

  // DSH session/attachment-invalid + reason MODEL_DOES_NOT_SUPPORT_IMAGES (nested in data or message).
  promptError = Object.assign(new Error('attachments validation failed: MODEL_DOES_NOT_SUPPORT_IMAGES'), {
    code: 'session/attachment-invalid',
    data: { reason: 'MODEL_DOES_NOT_SUPPORT_IMAGES' },
  })
  await assert.rejects(
    () => bridge.sendPrompt('session-1', 'text', image),
    (error: any) => error.code === 'image-unsupported' && error.message === IMAGE_UNSUPPORTED_MESSAGE,
  )
  promptError = { code: 'session/attachment-invalid', message: 'The selected model does not support images.' }
  await assert.rejects(
    () => bridge.sendPrompt('session-1', 'text', image),
    (error: any) => error.code === 'image-unsupported' && error.message === IMAGE_UNSUPPORTED_MESSAGE,
  )
  promptError = { code: 'session/attachment-invalid', reason: 'MODEL_DOES_NOT_SUPPORT_IMAGES', message: 'rejected' }
  await assert.rejects(
    () => bridge.sendPrompt('session-1', 'text', image),
    (error: any) => error.code === 'image-unsupported',
  )
  // Other attachment validation failures keep readable details and a distinct code.
  promptError = Object.assign(new Error('image exceeds 4096px'), { code: 'session/attachment-invalid', reason: 'IMAGE_TOO_LARGE' })
  await assert.rejects(
    () => bridge.sendPrompt('session-1', 'text', image),
    (error: any) => error.code === 'attachment-invalid' && /页面图片附件被 DSH 拒绝/.test(error.message) && /session\/attachment-invalid/.test(error.message) && /image exceeds 4096px/.test(error.message),
  )
  // Non-image prompts keep the existing error description.
  await assert.rejects(
    () => bridge.sendPrompt('session-1', 'text'),
    (error: any) => error.message === 'session/attachment-invalid: image exceeds 4096px',
  )
  // Other DSH failures remain unchanged and are readable.
  promptError = Object.assign(new Error('session "missing" not found'), { code: 'session/not-found' })
  await assert.rejects(
    () => bridge.sendPrompt('session-1', 'text', image),
    (error: any) => /session\/not-found: session "missing" not found/.test(error.message),
  )
})

test('prompt error helpers recognize unsupported-image variants and preserve other DSH details', () => {
  assert.equal(isImageUnsupportedPromptError('MODEL_DOES_NOT_SUPPORT_IMAGES'), true)
  assert.equal(isImageUnsupportedPromptError({ code: 'session/attachment-invalid', data: { reason: 'MODEL_DOES_NOT_SUPPORT_IMAGES' } }), true)
  assert.equal(isImageUnsupportedPromptError({ cause: { message: '当前模型不支持图片输入' } }), true)
  assert.equal(isImageUnsupportedPromptError({ code: 'session/model-does-not-support-images', message: 'rejected' }), true)
  assert.equal(isImageUnsupportedPromptError({ code: 'session/attachment-invalid', message: 'image attachments are not supported by this model' }), true)
  const withNonEnumerableCause = new Error('attachment rejected')
  Object.defineProperty(withNonEnumerableCause, 'cause', { value: { reason: 'MODEL_DOES_NOT_SUPPORT_IMAGES' }, enumerable: false })
  assert.equal(isImageUnsupportedPromptError(withNonEnumerableCause), true)
  assert.equal(isImageUnsupportedPromptError({ code: 'session/attachment-invalid', reason: 'IMAGE_TOO_LARGE' }), false)
  assert.equal(describeError({ code: 'x', message: 'y' }), 'x: y')
  const mapped = mapPromptError({ code: 'session/not-found', message: 'nope' }, true)
  assert.equal(mapped.message, 'session/not-found: nope')
  assert.ok(!(mapped instanceof SessionPromptError))
})

test('PDF sync sends target-page metadata only for sync+bound+next and persists failures without rollback', async () => {
  const t = await pdfSetup({ pages: 4 })
  try {
    t.bridge.addSession({ id: 'session-pdf-sync', title: 'PDF sync', updatedAt: 10 })
    await t.service.bindSession('session-pdf-sync')
    await t.service.setMode('sync')

    // A normal next-page turn succeeds with metadata only; no image is rendered or required.
    const at = 1_800_000_777_000
    t.setNow(at)
    const sent = await t.service.page({ pageIndex: 1, reason: 'next', pageImage: legacyPageImage() } as any)
    assert.equal(sent.snapshot.pageIndex, 1)
    assert.deepEqual(sent.snapshot.lastSync, { pageIndex: 1, at, status: 'sent' })
    assert.equal(t.bridge.promptCalls.length, 1)
    const call = t.bridge.promptCalls[0]!
    assert.equal(call.sessionId, 'session-pdf-sync')
    assert.equal(call.image, undefined, 'PDF sync never attaches an image, even if a legacy client sent one')
    const lines = call.text.split('\n')
    assert.equal(lines[0], 'DSH Reader 自动同步 · 第 2 / 4 页')
    assert.equal(lines[1], `${TITLE_PREFIX_SYNC} 第 2 / 4 页 · 书名：《Layout Paper》 · PDF · bookId：${t.bookId} · pageIndex 1`)
    assert.equal(lines[2], '')
    assert.ok(call.text.includes('只发送 PDF 的页码等阅读元数据'))
    assert.ok(call.text.includes('未附带页面图片或正文'))
    assert.ok(!call.text.includes('所附的当前页图片'))
    assert.ok(!call.text.includes('章节：'))
    assert.ok(!call.text.includes('原文：'))

    // A bridge failure is recorded without rolling back the page; no image-specific retry happens.
    t.bridge.failNextPrompt = new Error('bridge down')
    t.setNow(at + 1000)
    const failed = await t.service.page({ pageIndex: 2, reason: 'next' })
    assert.equal(failed.snapshot.pageIndex, 2, 'failed sync never rolls back the page')
    assert.deepEqual(failed.snapshot.lastSync, {
      pageIndex: 2,
      at: at + 1000,
      status: 'failed',
      message: 'bridge down',
    })
    assert.equal(t.bridge.promptCalls.length, 2, 'exactly one failed attempt')
    assert.ok(t.bridge.promptCalls.every(entry => entry.image === undefined))

    // A later next succeeds; the previous failure does not block it.
    t.bridge.failNextPrompt = null
    t.setNow(at + 2000)
    const recovered = await t.service.page({ pageIndex: 3, reason: 'next' })
    assert.equal(recovered.snapshot.pageIndex, 3)
    assert.deepEqual(recovered.snapshot.lastSync, { pageIndex: 3, at: at + 2000, status: 'sent' })
    assert.equal(t.bridge.promptCalls.length, 3)

    // Next at the last page is a no-op (no prompt, lastSync untouched).
    const rev = recovered.snapshot.revision
    const atEnd = await t.service.page({ pageIndex: 3, reason: 'next' })
    assert.equal(atEnd.snapshot.pageIndex, 3)
    assert.equal(atEnd.snapshot.revision, rev)
    assert.deepEqual(atEnd.snapshot.lastSync, recovered.snapshot.lastSync)
    assert.equal(t.bridge.promptCalls.length, 3)
  } finally {
    await t.cleanup()
  }
})

test('PDF sync does not send when silent/unbound; non-consecutive jumps do not send; EPUB/Markdown sync stays metadata-only', async () => {
  const t = await pdfSetup({ pages: 3 })
  try {
    // Unbound + sync: page moves, no session is auto-created, no lastSync.
    await t.service.setMode('sync')
    const unbound = await t.service.page({ pageIndex: 1, reason: 'next' })
    assert.equal(unbound.snapshot.pageIndex, 1)
    assert.equal(unbound.snapshot.lastSync, null)
    assert.equal(t.bridge.createCalls, 0)
    assert.equal(t.bridge.promptCalls.length, 0)

    // Silent + bound: no prompt.
    t.bridge.addSession({ id: 'session-pdf-silent', title: 'Silent', updatedAt: 10 })
    await t.service.bindSession('session-pdf-silent')
    await t.service.setMode('silent')
    const silent = await t.service.page({ pageIndex: 2, reason: 'next' })
    assert.equal(silent.snapshot.pageIndex, 2)
    assert.equal(silent.snapshot.lastSync, null)
    assert.equal(t.bridge.promptCalls.length, 0)

    // Text book: sync sends its metadata-only prompt with no image part.
    const md = await t.service.importBook({ filename: 'sync.md', dataBase64: toBase64(markdownFixture()) })
    await t.service.openBook(md.book.id)
    await t.service.setMode('sync')
    const moved = await t.service.page({ pageIndex: 1, reason: 'next' })
    assert.equal(moved.snapshot.pageIndex, 1)
    assert.equal(moved.snapshot.lastSync?.status, 'sent')
    assert.equal(t.bridge.promptCalls.length, 1)
    const call = t.bridge.promptCalls[0]!
    assert.equal(call.image, undefined, 'text sync never attaches a PDF page image')
    assert.ok(call.text.includes('章节：'))
    assert.ok(call.text.includes('自动同步'))
    assert.ok(call.text.includes('reader_read_page'))

    // A PDF jump is not a sync trigger even though the session remains bound.
    await t.service.openBook(t.bookId)
    const beforeJumpCalls = t.bridge.promptCalls.length
    await t.service.goto({ pageIndex: 0 })
    await t.service.page({ pageIndex: 2, reason: 'jump' })
    assert.equal(t.bridge.promptCalls.length, beforeJumpCalls, 'jumps never send sync prompts')
  } finally {
    await t.cleanup()
  }
})

test('RPC routes ignore legacy pageImage on sendMessage/page and PDF sends work without images', async () => {
  const t = await pdfSetup({ pages: 3 })
  try {
    t.bridge.addSession({ id: 'session-pdf-route', title: 'Route', updatedAt: 10 })
    await t.service.bindSession('session-pdf-route')
    await t.service.setMode('sync')

    // Legacy fields are ignored (not validated, not forwarded): malformed image data cannot block a send.
    const legacyBad = { mediaType: 'image/gif', data: 'not base64!', name: '../escape.jpg' }
    const sent = await rpc(t.service, { op: 'sendMessage', text: '这一页讲什么？', pageImage: legacyBad })
    assert.equal(sent.body.ok, true, JSON.stringify(sent.body))
    assert.equal(sent.body.value.sent, true)
    assert.equal(t.bridge.promptCalls.length, 1)
    assert.equal(t.bridge.promptCalls[0]!.image, undefined)
    assert.ok(t.bridge.promptCalls[0]!.text.includes(`PDF：《Layout Paper》 · bookId：${t.bookId}`))
    assert.ok(t.bridge.promptCalls[0]!.text.includes('位置：第 1 / 3 页（pageIndex 0）'))

    const paged = await rpc(t.service, { op: 'page', pageIndex: 1, reason: 'next', pageImage: legacyBad })
    assert.equal(paged.body.ok, true, JSON.stringify(paged.body))
    assert.equal(paged.body.value.snapshot.pageIndex, 1)
    assert.equal(paged.body.value.snapshot.lastSync.status, 'sent')
    assert.equal(t.bridge.promptCalls.length, 2)
    assert.equal(t.bridge.promptCalls[1]!.image, undefined)
    assert.ok(t.bridge.promptCalls[1]!.text.includes('第 2 / 3 页 · 书名'))
    assert.ok(t.bridge.promptCalls[1]!.text.includes('pageIndex 1'))
  } finally {
    await t.cleanup()
  }
})

test('reader_read_page extracts a PDF page text layer on demand without moving the reading position or sending a message', async () => {
  const t = await pdfSetup({ pages: 4, texts: ['', 'Second page PDF text'] })
  try {
    // Reading page 2 (zero-based 1) returns its text layer; page 1 has no text layer.
    const blank = await t.service.readPage({ pageIndex: 0 })
    if (!('hasTextLayer' in blank.page)) throw new Error('expected a PDF text-layer page detail')
    assert.equal(blank.page.format, 'pdf')
    assert.equal(blank.page.text, '')
    assert.equal(blank.page.hasTextLayer, false)
    assert.equal(blank.snapshot.pageIndex, 0)

    const second = await t.service.readPage({ pageIndex: 1 })
    if (!('hasTextLayer' in second.page)) throw new Error('expected a PDF text-layer page detail')
    assert.equal(second.page.format, 'pdf')
    assert.equal(second.page.text, 'Second page PDF text')
    assert.equal(second.page.totalChars, 'Second page PDF text'.length)
    assert.equal(second.page.truncated, false)
    assert.equal(second.page.hasTextLayer, true)
    assert.equal(second.snapshot.pageIndex, 0, 'reading a page does not move the shared reading position')
    assert.equal(t.bridge.promptCalls.length, 0, 'reading a page never sends a session message')

    // The agent-facing tool exposes the same on-demand read with an explicit bookId/pageIndex.
    const tools = new Map<string, ToolDefinitionLike>()
    for (const tool of createReaderTools(t.service)) tools.set(tool.name, tool)
    const readPage = tools.get('reader_read_page')!
    const value = await readPage.execute({ bookId: t.bookId, pageIndex: 1 }, { callId: 'c', name: 'reader_read_page', arguments: {} }) as any
    assert.equal(value.page.format, 'pdf')
    assert.equal(value.page.text, 'Second page PDF text')
    assert.equal(value.page.pageIndex, 1)
    assert.equal(value.snapshot.pageIndex, 0)
    await assert.rejects(
      () => readPage.execute({ bookId: t.bookId, pageIndex: 4 }, { callId: 'c', name: 'reader_read_page', arguments: {} }),
      (error: any) => error.code === 'page-invalid',
    )
  } finally {
    await t.cleanup()
  }
})

test('agent tools handle PDF state/TOC/navigation/turn/annotations and on-demand page text; unsupported text operations use pdf-no-text', async () => {
  const t = await pdfSetup({ pages: 4 })
  try {
    // A text book with annotations, then activate the PDF: annotations must not leak into PDF tool results.
    const md = await t.service.importBook({ filename: 'notes.md', dataBase64: toBase64(markdownFixture()) })
    await t.service.addReference({ bookId: md.book.id, chapterIndex: 0, start: 3, end: 20 })
    await t.service.addHighlight({ bookId: md.book.id, chapterIndex: 0, start: 30, end: 50 })
    await t.service.openBook(t.bookId)
    // Bind + sync: agent navigation/turn tools must never send sync prompts.
    t.bridge.addSession({ id: 'session-pdf-tools', title: 'Tools', updatedAt: 10 })
    await t.service.bindSession('session-pdf-tools')
    await t.service.setMode('sync')

    const tools = new Map<string, ToolDefinitionLike>()
    for (const tool of createReaderTools(t.service)) tools.set(tool.name, tool)
    const call = async (name: string, args: unknown = {}): Promise<any> => {
      const tool = tools.get(name)
      assert.ok(tool, `tool ${name}`)
      const value = await tool.execute(args, { callId: 'c', name, arguments: args })
      const rendered = tool.output.render(args, value)
      assert.deepEqual(JSON.parse(rendered[0]!.text), value)
      return value
    }

    const state = await call('reader_get_state')
    assert.equal(state.snapshot.activeBookId, t.bookId)
    assert.equal(state.snapshot.pageIndex, 0)
    assert.equal(state.snapshot.pageCount, 4)
    assert.equal(state.snapshot.chapterIndex, null)
    assert.equal('currentPage' in state, false, 'PDF state never includes page text')

    const books = await call('reader_list_books')
    assert.equal(books.activeBookId, t.bookId)
    assert.ok(books.books.some((book: any) => book.id === t.bookId && book.format === 'pdf' && book.pageCount === 4))

    const toc = await call('reader_get_toc')
    assert.equal(toc.bookId, t.bookId)
    assert.equal(toc.title, 'Layout Paper')
    assert.deepEqual(toc.toc, [
      { id: 'pdf-toc-1', title: 'Opening', level: 1, chapterIndex: -1, offset: 0, pageIndex: 0 },
      { id: 'pdf-toc-2', title: 'Methods', level: 1, chapterIndex: -1, offset: 0, pageIndex: 2 },
      { id: 'pdf-toc-3', title: 'External', level: 1, chapterIndex: -1, offset: 0, pageIndex: -1 },
    ])

    // goto by pageIndex: returns PDF metadata (no text), moves position, no sync.
    const byPage = await call('reader_goto', { pageIndex: 1 })
    assert.deepEqual(byPage.page, { format: 'pdf', bookId: t.bookId, bookTitle: 'Layout Paper', pageIndex: 1, pageCount: 4, progress: 0.5 })
    assert.equal(byPage.snapshot.pageIndex, 1)
    assert.equal('text' in byPage.page, false)
    assert.equal(t.bridge.promptCalls.length, 0)
    // goto by PDF outline tocId.
    const byToc = await call('reader_goto', { tocId: 'pdf-toc-2' })
    assert.equal(byToc.snapshot.pageIndex, 2)
    assert.equal(byToc.page.pageIndex, 2)
    assert.equal(byToc.page.chapterIndex, undefined)
    // Invalid/unresolved TOC ids and chapter positioning are clear errors.
    await assert.rejects(() => call('reader_goto', { tocId: 'pdf-toc-99' }), (error: any) => error.code === 'location-invalid' && /PDF 目录项不存在/.test(error.message))
    await assert.rejects(() => call('reader_goto', { tocId: 'pdf-toc-3' }), (error: any) => error.code === 'location-invalid' && /没有可定位的页码/.test(error.message))
    await assert.rejects(() => call('reader_goto', { tocId: 'nope' }), (error: any) => error.code === 'location-invalid')
    await assert.rejects(() => call('reader_goto', { chapterIndex: 0 }), (error: any) => error.code === 'pdf-no-text' && /不支持此文本操作/.test(error.message))
    await assert.rejects(() => call('reader_goto', { pageIndex: 99 }), (error: any) => error.code === 'page-invalid')
    assert.equal((await t.service.getSnapshot()).pageIndex, 2, 'failed locations do not move the reader')

    // turn_page supports PDF and never sends sync prompts (even in sync mode).
    const next = await call('reader_turn_page', { direction: 'next' })
    assert.equal(next.moved, true)
    assert.equal(next.snapshot.pageIndex, 3)
    assert.equal(next.page.format, 'pdf')
    assert.equal(next.page.pageIndex, 3)
    assert.equal(next.page.pageCount, 4)
    const boundary = await call('reader_turn_page', { direction: 'next' })
    assert.equal(boundary.moved, false)
    assert.equal(boundary.snapshot.pageIndex, 3)
    assert.match(boundary.message, /已经是最后一页/)
    await call('reader_goto', { pageIndex: 0 })
    const prevBoundary = await call('reader_turn_page', { direction: 'prev' })
    assert.equal(prevBoundary.moved, false)
    assert.match(prevBoundary.message, /已经是第一页/)
    const prev = await call('reader_goto', { pageIndex: 1 })
    assert.equal(prev.snapshot.pageIndex, 1)
    const back = await call('reader_turn_page', { direction: 'prev' })
    assert.equal(back.moved, true)
    assert.equal(back.snapshot.pageIndex, 0)
    assert.equal(t.bridge.promptCalls.length, 0, 'agent navigation never triggers sync')
    assert.equal((await t.service.getSnapshot()).lastSync, null)

    // Page text is available on demand; these fixture pages have no text layer, so the result is explicit and empty.
    const pdfPage = await call('reader_read_page', { pageIndex: 0 })
    assert.equal(pdfPage.page.format, 'pdf')
    assert.equal(pdfPage.page.bookId, t.bookId)
    assert.equal(pdfPage.page.pageIndex, 0)
    assert.equal(pdfPage.page.pageCount, 4)
    assert.equal(pdfPage.page.text, '')
    assert.equal(pdfPage.page.totalChars, 0)
    assert.equal(pdfPage.page.truncated, false)
    assert.equal(pdfPage.page.hasTextLayer, false)
    assert.match(pdfPage.page.note, /没有可提取的文本层/)
    assert.equal(pdfPage.snapshot.pageIndex, 0, 'read_page never moves the reading position')
    const currentPdfPage = await call('reader_read_page')
    assert.equal(currentPdfPage.page.pageIndex, 0)

    // Chapter/search/context tools still reject PDFs with a clear, actionable error.
    const rejectsPdfNoText = (error: any): boolean => error.code === 'pdf-no-text' && /固定版式页面/.test(error.message) && /不支持此文本操作/.test(error.message) && /reader_read_page/.test(error.message)
    await assert.rejects(() => call('reader_read_chapter', { chapterIndex: 0 }), rejectsPdfNoText)
    await assert.rejects(() => call('reader_search', { query: 'Method' }), rejectsPdfNoText)
    await assert.rejects(() => call('reader_get_context', { chapterIndex: 0, start: 0, end: 5 }), rejectsPdfNoText)

    // Annotations are empty for the active PDF, but a text book's own filter still works.
    const annotations = await call('reader_list_annotations')
    assert.equal(annotations.activeBookId, t.bookId)
    assert.deepEqual(annotations.pendingReferences, [])
    assert.deepEqual(annotations.highlights, [])
    const pdfFiltered = await call('reader_list_annotations', { bookId: t.bookId })
    assert.deepEqual(pdfFiltered.pendingReferences, [])
    assert.deepEqual(pdfFiltered.highlights, [])
    const textFiltered = await call('reader_list_annotations', { bookId: md.book.id })
    assert.equal(textFiltered.pendingReferences.length, 1)
    assert.equal(textFiltered.highlights.length, 1)

    // Reading a text book still returns normal text page details and annotations.
    const backToText = await call('reader_goto', { bookId: md.book.id, pageIndex: 0 })
    assert.equal(backToText.page.bookId, md.book.id)
    assert.equal(typeof backToText.page.text, 'string')
    const textState = await call('reader_get_state')
    assert.equal(typeof textState.currentPage.text, 'string')
    assert.equal((await call('reader_list_annotations')).pendingReferences.length, 1)
  } finally {
    await t.cleanup()
  }
})
