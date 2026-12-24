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
import { validatePdfPageImage } from '../../src/host/pdf-image.ts'
import { handleRpcRequest } from '../../src/host/routes.ts'
import { createTestService, markdownFixture, toBase64 } from './helpers.ts'
import { makePdfBytes, type PdfOutlineFixture } from './pdf-helpers.ts'

const PAGE_IMAGE_BASE64 = Buffer.from('fake-jpeg-page-bytes').toString('base64')

function pageImage(overrides: Partial<PdfPageImage> = {}): PdfPageImage {
  return { mediaType: 'image/jpeg', data: PAGE_IMAGE_BASE64, name: 'page.jpg', ...overrides }
}

const OUTLINE: PdfOutlineFixture[] = [
  { title: 'Opening', pageIndex: 0 },
  { title: 'Methods', pageIndex: 2 },
  { title: 'External', url: 'https://example.com/never-follow' },
]

async function pdfSetup(options: { pages?: number; title?: string } = {}) {
  const t = await createTestService()
  const imported = await t.service.importPdf({
    filename: 'paper.pdf',
    body: makePdfBytes({ pages: options.pages ?? 4, title: options.title ?? 'Layout Paper', outline: OUTLINE }),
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

test('PDF prompt builders keep the user question first / sync header intact and never carry page text', () => {
  const chat = buildPdfChatPrompt({ bookTitle: '固定版式论文', pageIndex: 2, pageCount: 5, userText: '这张图说明了什么？' })
  assert.ok(chat.startsWith(`这张图说明了什么？\n\n${TITLE_PREFIX_CHAT}`))
  assert.ok(chat.includes('PDF：《固定版式论文》 · 第 3 / 5 页'))
  assert.ok(chat.includes('页面图片'))
  assert.ok(!chat.includes('【用户】'))
  assert.equal(chat.split('这张图说明了什么？').length - 1, 1)

  const sync = buildPdfSyncPrompt({ bookTitle: '固定版式论文', pageIndex: 2, pageCount: 5 })
  const lines = sync.split('\n')
  assert.equal(lines[0], 'DSH Reader 自动同步 · 第 3 / 5 页')
  assert.ok(lines[0]!.startsWith('DSH Reader 自动同步'))
  assert.ok(!lines[0]!.includes(TITLE_PREFIX_SYNC))
  assert.equal(lines[1], `${TITLE_PREFIX_SYNC} 第 3 / 5 页 · 书名：《固定版式论文》 · PDF`)
  assert.equal(lines[2], '')
  assert.ok(sync.includes('页面图片'))
  assert.ok(!sync.includes('章节：'))
  assert.ok(!sync.includes('原文：'))
  assert.ok(!sync.includes('当前页（字符'))
})

test('validatePdfPageImage accepts only bounded JPEG/PNG base64 with optional safe metadata', () => {
  assert.deepEqual(validatePdfPageImage({ mediaType: 'image/png', data: ` ${PAGE_IMAGE_BASE64} `, name: ' page 1.png ', width: 1200, height: 1600 }), {
    mediaType: 'image/png',
    data: PAGE_IMAGE_BASE64,
    name: 'page 1.png',
    width: 1200,
    height: 1600,
  })
  assert.deepEqual(validatePdfPageImage({ mediaType: 'image/jpeg', data: PAGE_IMAGE_BASE64 }), {
    mediaType: 'image/jpeg',
    data: PAGE_IMAGE_BASE64,
  })
  const invalid: unknown[] = [
    null,
    'image',
    [],
    {},
    { mediaType: 'image/webp', data: PAGE_IMAGE_BASE64 },
    { mediaType: 'image/gif', data: PAGE_IMAGE_BASE64 },
    { mediaType: 'image/jpeg', data: '' },
    { mediaType: 'image/jpeg', data: 'not base64!' },
    { mediaType: 'image/jpeg', data: 'abc' },
    { mediaType: 'image/png', data: 42 },
    { mediaType: 'image/jpeg', data: PAGE_IMAGE_BASE64, name: '../page.jpg' },
    { mediaType: 'image/jpeg', data: PAGE_IMAGE_BASE64, name: 'dir/page.jpg' },
    { mediaType: 'image/jpeg', data: PAGE_IMAGE_BASE64, name: 'C:page.jpg' },
    { mediaType: 'image/jpeg', data: PAGE_IMAGE_BASE64, name: '..' },
    { mediaType: 'image/jpeg', data: PAGE_IMAGE_BASE64, name: '' },
    { mediaType: 'image/jpeg', data: PAGE_IMAGE_BASE64, name: 'x'.repeat(121) },
    { mediaType: 'image/jpeg', data: PAGE_IMAGE_BASE64, name: 7 },
    { mediaType: 'image/jpeg', data: PAGE_IMAGE_BASE64, width: 0 },
    { mediaType: 'image/jpeg', data: PAGE_IMAGE_BASE64, height: 1.5 },
    { mediaType: 'image/jpeg', data: PAGE_IMAGE_BASE64, width: '100' },
  ]
  for (const value of invalid) {
    assert.throws(() => validatePdfPageImage(value), (error: any) => error.code === 'invalid-image' && /pageImage|页面图片/.test(error.message), JSON.stringify(value)?.slice(0, 80))
  }
  // Above the 16 MB decoded cap (and still within the RPC body limit).
  const huge = 'A'.repeat(Math.ceil(16 * 1024 * 1024 / 3) * 4 + 8)
  assert.throws(() => validatePdfPageImage({ mediaType: 'image/jpeg', data: huge }), (error: any) => error.code === 'invalid-image' && /页面图片过大/.test(error.message))
})

test('manual PDF sendMessage requires a page image, ignores pending quotes, and attaches the image as the second part', async () => {
  const t = await pdfSetup({ pages: 3 })
  try {
    // Leave a pending text quote from another book: a PDF question must neither attach nor consume it.
    const md = await t.service.importBook({ filename: 'notes.md', dataBase64: toBase64(markdownFixture()) })
    const ref = (await t.service.addReference({ bookId: md.book.id, chapterIndex: 0, start: 3, end: 20 })).reference
    await t.service.openBook(t.bookId)

    // Missing image: rejected before any session creation or prompt.
    await assert.rejects(
      () => t.service.sendMessage({ text: '解释这一页' }),
      (error: any) => error.code === 'pdf-image-required' && /必须附带当前页图片/.test(error.message),
    )
    assert.equal(t.bridge.createCalls, 0)
    assert.equal(t.bridge.promptCalls.length, 0)

    // Malformed image: rejected with invalid-image before any session creation.
    await assert.rejects(
      () => t.service.sendMessage({ text: '解释这一页', pageImage: pageImage({ mediaType: 'image/gif' as any }) }),
      (error: any) => error.code === 'invalid-image',
    )
    assert.equal(t.bridge.createCalls, 0)

    // Unbound success auto-creates and binds a session and sends text + image.
    const image = pageImage({ name: 'DSH Reader - Layout Paper - 第 1 页.jpg', width: 1414, height: 2000 })
    const sent = await t.service.sendMessage({ text: '这一页的核心论点是什么？', referenceIds: [ref.id, 'ignored-id'], pageImage: image })
    assert.equal(sent.sent, true)
    assert.equal(t.bridge.createCalls, 1)
    assert.equal(t.bridge.promptCalls.length, 1)
    const call = t.bridge.promptCalls[0]!
    assert.deepEqual(call.image, image)
    assert.ok(call.text.startsWith(`这一页的核心论点是什么？\n\n${TITLE_PREFIX_CHAT}`))
    assert.ok(call.text.includes(`PDF：《Layout Paper》 · 第 1 / 3 页`))
    assert.ok(call.text.includes('页面图片'))
    assert.ok(!call.text.includes(ref.quote), 'pending text quotes never leak into PDF prompts')
    assert.ok(!call.text.includes('[引用'))
    assert.ok(!call.text.includes('原文：'))
    assert.equal(sent.snapshot.pendingReferences.map(item => item.id).join(','), ref.id, 'PDF sends do not consume text quotes')
    assert.equal(sent.chat.sessionId, 'session-fake-0001')
    assert.equal(sent.chat.messages.at(-1)?.text, call.text)

    // A second question in silent mode still carries the current page image.
    await t.service.page({ pageIndex: 1, reason: 'jump' })
    const second = await t.service.sendMessage({ text: '第二页的图表怎么看？', pageImage: image })
    assert.equal(second.sent, true)
    assert.equal(t.bridge.createCalls, 1, 'already bound: no second session')
    const secondCall = t.bridge.promptCalls[1]!
    assert.ok(secondCall.text.includes('PDF：《Layout Paper》 · 第 2 / 3 页'))
    assert.deepEqual(secondCall.image, image)
  } finally {
    await t.cleanup()
  }
})

test('PDF manual send maps model/image errors clearly, keeps the input unsent, and never sends a text-only prompt', async () => {
  const t = await pdfSetup()
  try {
    t.bridge.addSession({ id: 'session-pdf-img', title: 'Image chat', updatedAt: 10 })
    await t.service.bindSession('session-pdf-img')
    const before = await t.service.getSnapshot()

    // The bridge's mapped error (what DshSessionBridge throws for MODEL_DOES_NOT_SUPPORT_IMAGES).
    t.bridge.failNextPrompt = new SessionPromptError('image-unsupported', IMAGE_UNSUPPORTED_MESSAGE)
    await assert.rejects(
      () => t.service.sendMessage({ text: '请描述这一页', pageImage: pageImage() }),
      (error: any) => error.code === 'image-unsupported' && error.message === IMAGE_UNSUPPORTED_MESSAGE,
    )
    assert.equal(t.bridge.promptCalls.length, 1)
    assert.ok(t.bridge.promptCalls[0]!.image !== undefined, 'the failed attempt still carried the image')
    assert.equal((await t.service.getSnapshot()).revision, before.revision, 'failed send changes no state')
    assert.equal((await t.service.getChat()).messages.length, 0)

    // Other bridge failures keep readable details under send-failed.
    t.bridge.failNextPrompt = new Error('connection reset')
    await assert.rejects(
      () => t.service.sendMessage({ text: '再试一次', pageImage: pageImage() }),
      (error: any) => error.code === 'send-failed' && /connection reset/.test(error.message),
    )
    // A later attempt succeeds and sends image + text (never text alone).
    const ok = await t.service.sendMessage({ text: '再试一次', pageImage: pageImage() })
    assert.equal(ok.sent, true)
    assert.equal(t.bridge.promptCalls.length, 3)
    assert.ok(t.bridge.promptCalls.every(call => call.image !== undefined), 'every PDF attempt carries an image')
  } finally {
    await t.cleanup()
  }
})

test('DshSessionBridge sends text then image content part, keeps queue envelope/requestId, and maps image errors', async () => {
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
  const image = pageImage({ name: 'page 2.jpg' })
  await bridge.sendPrompt('session-1', '页面文字', image)
  assert.equal(prompts.length, 1)
  assert.deepEqual(prompts[0]!.request, {
    requestId: 'reader-fixed-1',
    sessionId: 'session-1',
    mode: 'queue',
    content: [
      { type: 'text', text: '页面文字' },
      { type: 'image', mediaType: 'image/jpeg', data: PAGE_IMAGE_BASE64, name: 'page 2.jpg' },
    ],
  })
  assert.ok(prompts[0]!.signal instanceof AbortSignal)
  assert.equal(extractTextBlocks(prompts[0]!.request.content), '页面文字', 'image parts do not add text blocks')

  // Without a name/without an image the older envelopes stay unchanged.
  await bridge.sendPrompt('session-1', '纯文本')
  assert.deepEqual(prompts[1]!.request.content, [{ type: 'text', text: '纯文本' }])
  await bridge.sendPrompt('session-1', '无名称图片', pageImage({ name: undefined }))
  assert.deepEqual(prompts[2]!.request.content[1], { type: 'image', mediaType: 'image/jpeg', data: PAGE_IMAGE_BASE64 })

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

test('PDF sync sends the target page image only for sync+bound+next, persists failures without rollback, and never sends text', async () => {
  const t = await pdfSetup({ pages: 4 })
  try {
    t.bridge.addSession({ id: 'session-pdf-sync', title: 'PDF sync', updatedAt: 10 })
    await t.service.bindSession('session-pdf-sync')
    await t.service.setMode('sync')

    // Missing image: page persists, lastSync records failure, zero prompts.
    const missing = await t.service.page({ pageIndex: 1, reason: 'next' })
    assert.equal(missing.snapshot.pageIndex, 1)
    assert.equal(missing.snapshot.lastSync?.pageIndex, 1)
    assert.equal(missing.snapshot.lastSync?.status, 'failed')
    assert.match(missing.snapshot.lastSync?.message ?? '', /缺少当前页图片/)
    assert.equal(t.bridge.promptCalls.length, 0)

    // Invalid image: same — page persists, failure recorded, nothing sent.
    const badImage = await t.service.page({ pageIndex: 2, reason: 'next', pageImage: pageImage({ data: '!!!' }) })
    assert.equal(badImage.snapshot.pageIndex, 2)
    assert.equal(badImage.snapshot.lastSync?.status, 'failed')
    assert.match(badImage.snapshot.lastSync?.message ?? '', /Base64/)
    assert.equal(t.bridge.promptCalls.length, 0)

    // Jump/prev/silent/unbound/consecutive-only rules: no prompt and no pageImage needed.
    assert.equal((await t.service.page({ pageIndex: 0, reason: 'prev' })).snapshot.lastSync?.status, 'failed', 'prev keeps previous lastSync')
    assert.equal((await t.service.page({ pageIndex: 3, reason: 'jump' })).snapshot.lastSync?.status, 'failed', 'jump keeps previous lastSync')
    assert.equal((await t.service.page({ pageIndex: 2, reason: 'prev' })).snapshot.lastSync?.status, 'failed')
    assert.equal((await t.service.page({ pageIndex: 0, reason: 'jump' })).snapshot.pageIndex, 0)
    const silent = await t.service.page({ pageIndex: 1, reason: 'next' })
    assert.equal(t.bridge.promptCalls.length, 0)
    assert.equal(silent.snapshot.lastSync?.status, 'failed')

    // Succesful next sync with image at index 1 (page 2).
    await t.service.setMode('sync')
    const at = 1_800_000_777_000
    t.setNow(at)
    const image = pageImage({ name: 'page-2.jpg' })
    const sent = await t.service.page({ pageIndex: 2, reason: 'next', pageImage: image })
    assert.equal(sent.snapshot.pageIndex, 2)
    assert.deepEqual(sent.snapshot.lastSync, { pageIndex: 2, at, status: 'sent' })
    assert.equal(t.bridge.promptCalls.length, 1)
    const call = t.bridge.promptCalls[0]!
    assert.equal(call.sessionId, 'session-pdf-sync')
    assert.deepEqual(call.image, image)
    const lines = call.text.split('\n')
    assert.equal(lines[0], 'DSH Reader 自动同步 · 第 3 / 4 页')
    assert.equal(lines[1], `${TITLE_PREFIX_SYNC} 第 3 / 4 页 · 书名：《Layout Paper》 · PDF`)
    assert.equal(lines[2], '')
    assert.ok(call.text.includes('页面图片'))
    assert.ok(!call.text.includes('章节：'))
    assert.ok(!call.text.includes('原文：'))

    // Model does not support images: failure recorded with the clear message; page stays; no text retried.
    t.bridge.failNextPrompt = new SessionPromptError('image-unsupported', IMAGE_UNSUPPORTED_MESSAGE)
    t.setNow(at + 1000)
    const unsupported = await t.service.page({ pageIndex: 3, reason: 'next', pageImage: image })
    assert.equal(unsupported.snapshot.pageIndex, 3, 'failed sync never rolls back the page')
    assert.deepEqual(unsupported.snapshot.lastSync, {
      pageIndex: 3,
      at: at + 1000,
      status: 'failed',
      message: IMAGE_UNSUPPORTED_MESSAGE,
    })
    assert.equal(t.bridge.promptCalls.length, 2, 'exactly one failed attempt; never a text-only retry')
    assert.ok(t.bridge.promptCalls.every(entry => entry.image !== undefined))

    // Next at the last page is a no-op (no prompt, lastSync untouched).
    const rev = unsupported.snapshot.revision
    const atEnd = await t.service.page({ pageIndex: 3, reason: 'next', pageImage: image })
    assert.equal(atEnd.snapshot.pageIndex, 3)
    assert.equal(atEnd.snapshot.revision, rev)
    assert.deepEqual(atEnd.snapshot.lastSync, unsupported.snapshot.lastSync)
    assert.equal(t.bridge.promptCalls.length, 2)
  } finally {
    await t.cleanup()
  }
})

test('PDF sync does not send when silent or unbound; EPUB/Markdown ignore an accidental pageImage', async () => {
  const t = await pdfSetup({ pages: 3 })
  try {
    // Unbound + sync: page moves, no session is auto-created, no lastSync.
    await t.service.setMode('sync')
    const unbound = await t.service.page({ pageIndex: 1, reason: 'next', pageImage: pageImage() })
    assert.equal(unbound.snapshot.pageIndex, 1)
    assert.equal(unbound.snapshot.lastSync, null)
    assert.equal(t.bridge.createCalls, 0)
    assert.equal(t.bridge.promptCalls.length, 0)

    // Silent + bound: no image is sent or needed.
    t.bridge.addSession({ id: 'session-pdf-silent', title: 'Silent', updatedAt: 10 })
    await t.service.bindSession('session-pdf-silent')
    await t.service.setMode('silent')
    const silent = await t.service.page({ pageIndex: 2, reason: 'next' })
    assert.equal(silent.snapshot.pageIndex, 2)
    assert.equal(silent.snapshot.lastSync, null)
    assert.equal(t.bridge.promptCalls.length, 0)

    // Text book: pageImage is ignored; sync sends the normal text prompt with no image part.
    const md = await t.service.importBook({ filename: 'sync.md', dataBase64: toBase64(markdownFixture()) })
    await t.service.openBook(md.book.id)
    await t.service.setMode('sync')
    const moved = await t.service.page({ pageIndex: 1, reason: 'next', pageImage: pageImage() })
    assert.equal(moved.snapshot.pageIndex, 1)
    assert.equal(moved.snapshot.lastSync?.status, 'sent')
    assert.equal(t.bridge.promptCalls.length, 1)
    const call = t.bridge.promptCalls[0]!
    assert.equal(call.image, undefined, 'text sync never attaches a PDF page image')
    assert.ok(call.text.includes('章节：'))
    assert.ok(call.text.includes('自动同步'))
  } finally {
    await t.cleanup()
  }
})

test('RPC routes validate pageImage on sendMessage and page and pass valid images through to PDF sends', async () => {
  const t = await pdfSetup({ pages: 3 })
  try {
    t.bridge.addSession({ id: 'session-pdf-route', title: 'Route', updatedAt: 10 })
    await t.service.bindSession('session-pdf-route')
    await t.service.setMode('sync')

    for (const bad of [
      'string',
      null,
      { mediaType: 'image/gif', data: PAGE_IMAGE_BASE64 },
      { mediaType: 'image/jpeg', data: '' },
      { mediaType: 'image/jpeg', data: 'not base64' },
      { mediaType: 'image/jpeg', data: PAGE_IMAGE_BASE64, name: '../escape.jpg' },
      { mediaType: 'image/jpeg', data: PAGE_IMAGE_BASE64, width: -1 },
    ]) {
      const sent = await rpc(t.service, { op: 'sendMessage', text: 'hi', pageImage: bad })
      assert.equal(sent.body.ok, false, JSON.stringify(bad))
      assert.equal(sent.body.error.code, 'invalid-image', JSON.stringify(sent.body))
      const paged = await rpc(t.service, { op: 'page', pageIndex: 1, reason: 'next', pageImage: bad })
      assert.equal(paged.body.ok, false)
      assert.equal(paged.body.error.code, 'invalid-image')
    }
    const missing = await rpc(t.service, { op: 'sendMessage', text: 'hi' })
    assert.equal(missing.body.ok, false)
    assert.equal(missing.body.error.code, 'pdf-image-required')
    assert.equal(t.bridge.promptCalls.length, 0)
    assert.equal((await t.service.getSnapshot()).pageIndex, 0)

    const payload = pageImage({ width: 1414, height: 2000 })
    const sent = await rpc(t.service, { op: 'sendMessage', text: '这一页讲什么？', pageImage: payload })
    assert.equal(sent.body.ok, true, JSON.stringify(sent.body))
    assert.equal(sent.body.value.sent, true)
    assert.deepEqual(t.bridge.promptCalls[0]!.image, payload)

    const paged = await rpc(t.service, { op: 'page', pageIndex: 1, reason: 'next', pageImage: payload })
    assert.equal(paged.body.ok, true, JSON.stringify(paged.body))
    assert.equal(paged.body.value.snapshot.pageIndex, 1)
    assert.equal(paged.body.value.snapshot.lastSync.status, 'sent')
    assert.equal(t.bridge.promptCalls.length, 2)
    assert.deepEqual(t.bridge.promptCalls[1]!.image, payload)
  } finally {
    await t.cleanup()
  }
})

test('agent tools handle PDF state/TOC/navigation/turn/annotations and restrict text-only tools with pdf-no-text', async () => {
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
    await assert.rejects(() => call('reader_goto', { chapterIndex: 0 }), (error: any) => error.code === 'pdf-no-text' && /页面图片共读/.test(error.message))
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

    // Text-only tools reject PDFs with a clear, actionable error.
    const rejectsPdfNoText = (error: any): boolean => error.code === 'pdf-no-text' && /固定版式页面/.test(error.message) && /页面图片共读/.test(error.message)
    await assert.rejects(() => call('reader_read_page', { pageIndex: 0 }), rejectsPdfNoText)
    await assert.rejects(() => call('reader_read_page'), rejectsPdfNoText)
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
