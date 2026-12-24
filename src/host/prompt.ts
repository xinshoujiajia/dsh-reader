/**
 * Prompt construction shared by user messages and next-page sync. Book/page/quote
 * text is always data. The reader does not contribute a system-prompt section.
 */
import type { Book, ReaderSnapshot, ResolvedRange } from '../shared/contracts.ts'
import { TITLE_PREFIX_CHAT, TITLE_PREFIX_SYNC } from '../shared/contracts.ts'
import type { ReaderPageDetail } from './types.ts'

export const CHAT_PAGE_TEXT_MAX_CHARS = 4000

/** Resolved quote plus the title of the book it came from (for multi-book pending selections). */
export type PromptReference = ResolvedRange & { bookTitle?: string }

function clip(text: string, max: number): string {
  if (max <= 0) return ''
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`
}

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
 * the text before that marker). No `【用户】` marker is written.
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
    lines.push(`书名：《${book.title}》`)
    lines.push(`位置：${pageRangeText(page)} · 章节：${page.chapterTitle || `第 ${page.chapterIndex + 1} 章`} · 进度：${percent(page.progress)}`)
    lines.push(`当前页（字符 ${page.startOffset}–${page.endOffset}）：`)
    if (page.text.length > CHAT_PAGE_TEXT_MAX_CHARS) {
      lines.push(clip(page.text, CHAT_PAGE_TEXT_MAX_CHARS))
      lines.push(`（当前页文本过长已截断，仅显示前 ${CHAT_PAGE_TEXT_MAX_CHARS} 个字符；完整页面共 ${page.text.length} 个字符，可用 reader_read_page 或 reader_read_chapter 继续读取。）`)
    } else {
      lines.push(page.text)
    }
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
 * the client detects. The page body and a short closing note follow.
 */
export function buildSyncPrompt(input: { book: Book; page: ReaderPageDetail }): string {
  const { book, page } = input
  const opening = `DSH Reader 自动同步 · 第 ${page.pageIndex + 1} / ${page.pageCount} 页`
  const marker = `${TITLE_PREFIX_SYNC} 第 ${page.pageIndex + 1} / ${page.pageCount} 页 · 书名：《${book.title}》 · 章节：${page.chapterTitle || `第 ${page.chapterIndex + 1} 章`} · 进度：${percent(page.progress)}`
  const footer = '（本消息由 DSH Reader 在用户正常翻到下一页时自动发送，并非用户手写提问。请结合本页内容自然回应或提出一个值得思考的问题；不要复述整页。）'
  return `${opening}\n${marker}\n\n${page.text}\n\n${footer}`
}

/** Short note replacing the page text in PDF prompts; PDFs are never text-extracted. */
export const PDF_PROMPT_PAGE_NOTE =
  '（本消息附带当前页的页面图片，由阅读器直接渲染 PDF 页面；PDF 为固定版式，不发送页面正文文本。）'

function pdfPageText(pageIndex: number, pageCount: number): { page: number; total: number } {
  const total = Math.max(1, pageCount)
  const clamped = Math.min(Math.max(pageIndex, 0), total - 1)
  return { page: clamped + 1, total }
}

/**
 * Build a PDF manual-question prompt. Like text books, the user's own words come
 * first, followed by a blank line and the TITLE_PREFIX_CHAT context block; the
 * context only names the PDF and page (plus the attached-image note), never page text.
 */
export function buildPdfChatPrompt(input: {
  bookTitle: string
  pageIndex: number
  pageCount: number
  userText: string
}): string {
  const { page, total } = pdfPageText(input.pageIndex, input.pageCount)
  const context = [
    TITLE_PREFIX_CHAT,
    `PDF：《${input.bookTitle}》 · 第 ${page} / ${total} 页`,
    PDF_PROMPT_PAGE_NOTE,
  ]
  return `${input.userText}\n\n${context.join('\n')}`
}

/**
 * Build the automatic PDF next-page sync prompt. It keeps the two-line sync
 * header the client recognizes (`DSH Reader 自动同步 …` + `[DSH Reader Sync] …`),
 * labels the book as PDF instead of a chapter, and carries no page text.
 */
export function buildPdfSyncPrompt(input: { bookTitle: string; pageIndex: number; pageCount: number }): string {
  const { page, total } = pdfPageText(input.pageIndex, input.pageCount)
  const opening = `DSH Reader 自动同步 · 第 ${page} / ${total} 页`
  const marker = `${TITLE_PREFIX_SYNC} 第 ${page} / ${total} 页 · 书名：《${input.bookTitle}》 · PDF`
  const footer = '（本消息由 DSH Reader 在用户正常翻到下一页时自动发送，并非用户手写提问；请结合所附的当前页图片自然回应或提出一个值得思考的问题。）'
  return `${opening}\n${marker}\n\n${PDF_PROMPT_PAGE_NOTE}\n\n${footer}`
}
