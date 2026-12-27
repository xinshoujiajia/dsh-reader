/**
 * Prompt construction shared by user messages and next-page sync. Book/page/quote
 * text is always data. Messages carry reading *metadata* plus the exact
 * reader_read_page call for the page in question; agents fetch page bodies on
 * demand through their tools, so page text is never duplicated into the chat
 * history. The reader does not contribute a system-prompt section.
 */
import type { Book, ReaderSnapshot, ResolvedRange } from '../shared/contracts.ts'
import { TITLE_PREFIX_CHAT, TITLE_PREFIX_SYNC } from '../shared/contracts.ts'
import type { ReaderPageDetail } from './types.ts'

/** Resolved quote plus the title of the book it came from (for multi-book pending selections). */
export type PromptReference = ResolvedRange & { bookTitle?: string }

function percent(progress: number): string {
  const clamped = Number.isFinite(progress) ? Math.min(1, Math.max(0, progress)) : 0
  return `${(clamped * 100).toFixed(1)}%`
}

function pageRangeText(page: ReaderPageDetail): string {
  return `第 ${page.pageIndex + 1} / ${page.pageCount} 页`
}

/**
 * Build the prompt for a user-authored reading question (`sendMessage`).
 *
 * The user's own text comes FIRST and verbatim, so DSH's automatic session
 * title is derived from the question itself and the model reads the question
 * before its supporting context. A blank line then separates the reading
 * context block, which starts with TITLE_PREFIX_CHAT (the client displays only
 * the text before that marker). The block carries book id, page index, chapter,
 * progress and offsets, but never the current page body. No `【用户】` marker
 * is written.
 */
export function buildChatPrompt(input: {
  snapshot: ReaderSnapshot
  book: Book | null
  page: ReaderPageDetail | null
  references: readonly PromptReference[]
  userText: string
}): string {
  const { snapshot, book, page, references, userText } = input
  const sections: string[] = []

  if (book !== null && page !== null) {
    const lines: string[] = []
    lines.push(TITLE_PREFIX_CHAT)
    lines.push(`书名：《${book.title}》 · bookId：${book.id}`)
    lines.push(`位置：${pageRangeText(page)}（pageIndex ${page.pageIndex}） · 章节：${page.chapterTitle || `第 ${page.chapterIndex + 1} 章`} · 进度：${percent(page.progress)}`)
    lines.push(`当前页字符范围：${page.startOffset}–${page.endOffset}。正文未随消息附带；如需阅读本页，请调用 reader_read_page({ bookId: ${JSON.stringify(book.id)}, pageIndex: ${page.pageIndex} })。`)
    sections.push(lines.join('\n'))
  } else if (references.length > 0) {
    sections.push(`${TITLE_PREFIX_CHAT}\n阅读器当前没有打开的书；以下为用户选中的引用。`)
  } else {
    sections.push('（补充说明：阅读器当前没有打开的书，本条消息没有附带的书籍上下文。）')
  }

  if (references.length > 0) {
    const refLines: string[] = []
    refLines.push(`选中的引用（由阅读器按位置解析，共 ${references.length} 条）：`)
    references.forEach((ref, index) => {
      const bookLabel = ref.bookTitle !== undefined && ref.bookTitle !== book?.title ? `书名：《${ref.bookTitle}》 · ` : ''
      refLines.push(`[引用 ${index + 1}] ${bookLabel}章节：${ref.chapterTitle || `第 ${ref.chapterIndex + 1} 章`} · 第 ${ref.pageIndex + 1} 页 · 字符 ${ref.start}–${ref.end}`)
      refLines.push('原文：')
      refLines.push(ref.quote)
      refLines.push(`前文：${ref.before.length > 0 ? ref.before : '（无）'}`)
      refLines.push(`后文：${ref.after.length > 0 ? ref.after : '（无）'}`)
    })
    sections.push(refLines.join('\n'))
  }

  // User text first; then one blank line; then the reading-context block(s).
  return `${userText}\n\n${sections.join('\n\n')}`
}

/**
 * Build the automatic next-page sync prompt. The first line clearly labels the
 * automatic origin and page (it also gives a fresh session a readable auto title);
 * the second line carries the `[DSH Reader Sync] 第 N / M 页 · …` marker that
 * the client detects. The footer tells the agent to read the exact page via
 * reader_read_page instead of embedding the page body in the message.
 */
export function buildSyncPrompt(input: { book: Book; page: ReaderPageDetail }): string {
  const { book, page } = input
  const opening = `DSH Reader 自动同步 · 第 ${page.pageIndex + 1} / ${page.pageCount} 页`
  const marker = `${TITLE_PREFIX_SYNC} 第 ${page.pageIndex + 1} / ${page.pageCount} 页 · 书名：《${book.title}》 · 章节：${page.chapterTitle || `第 ${page.chapterIndex + 1} 章`} · 进度：${percent(page.progress)}`
  const footer = `（本消息由 DSH Reader 在用户正常翻到下一页时自动发送，并非用户手写提问。当前页正文未随消息附带；请先调用 reader_read_page({ bookId: ${JSON.stringify(book.id)}, pageIndex: ${page.pageIndex} }) 读取第 ${page.pageIndex + 1} 页正文，再结合本页内容自然回应或提出一个值得思考的问题；不要复述整页。）`
  return `${opening}\n${marker}\n\n${footer}`
}

/** Shared note replacing both page text and page images in PDF prompts. */
function pdfPromptMetadataNote(bookId: string, pageIndex: number): string {
  return `本消息只发送 PDF 的页码等阅读元数据，未附带页面图片或正文；如需阅读本页文本，请调用 reader_read_page({ bookId: ${JSON.stringify(bookId)}, pageIndex: ${pageIndex} })。PDF 不做 OCR，扫描页可能没有可提取的文本层，请根据实际可获得的信息回应，不要虚构页面内容。`
}

function pdfPageText(pageIndex: number, pageCount: number): { index: number; page: number; total: number } {
  const total = Math.max(1, pageCount)
  const index = Math.min(Math.max(pageIndex, 0), total - 1)
  return { index, page: index + 1, total }
}

/**
 * Build a PDF manual-question prompt. Like text books, the user's own words come
 * first, followed by a blank line and the TITLE_PREFIX_CHAT context block; the
 * context only names the PDF and its page metadata, never a page image or body.
 */
export function buildPdfChatPrompt(input: {
  bookId: string
  bookTitle: string
  pageIndex: number
  pageCount: number
  userText: string
}): string {
  const { index, page, total } = pdfPageText(input.pageIndex, input.pageCount)
  const context = [
    TITLE_PREFIX_CHAT,
    `PDF：《${input.bookTitle}》 · bookId：${input.bookId}`,
    `位置：第 ${page} / ${total} 页（pageIndex ${index}） · 进度：${percent(page / total)}`,
    `（${pdfPromptMetadataNote(input.bookId, index)}）`,
  ]
  return `${input.userText}\n\n${context.join('\n')}`
}

/**
 * Build the automatic PDF next-page sync prompt. It keeps the two-line sync
 * header the client recognizes (`DSH Reader 自动同步 …` + `[DSH Reader Sync] …`),
 * labels the book as PDF instead of a chapter, and carries page metadata only.
 */
export function buildPdfSyncPrompt(input: { bookId: string; bookTitle: string; pageIndex: number; pageCount: number }): string {
  const { index, page, total } = pdfPageText(input.pageIndex, input.pageCount)
  const opening = `DSH Reader 自动同步 · 第 ${page} / ${total} 页`
  const marker = `${TITLE_PREFIX_SYNC} 第 ${page} / ${total} 页 · 书名：《${input.bookTitle}》 · PDF · bookId：${input.bookId} · pageIndex ${index}`
  const footer = `（本消息由 DSH Reader 在用户正常翻到下一页时自动发送，并非用户手写提问。${pdfPromptMetadataNote(input.bookId, index)}）`
  return `${opening}\n${marker}\n\n${footer}`
}
