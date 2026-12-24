/**
 * Pure helpers for the PDF page-image sharing workflow (manual questions and
 * automatic next-page sync). Kept free of React/DOM so the send/sync rules can
 * be unit-tested without PDF.js; ReaderApp owns the actual viewer handle/RPC.
 */
import type {
  BookFormat,
  PdfPageImage,
  ReaderSnapshot,
  PageTurnReason,
  RpcMethods,
} from '../shared/contracts'
import type { Translate } from './locales'
import { PdfReadError, pdfErrorKeys, type PdfMediaType, type PdfPageImageResult } from './pdf'

/**
 * Page images shared with the AI are re-rendered off-screen at a long edge of
 * 2000 px and JPEG quality 0.88: legible body text and figures for vision models
 * while staying well under DSH's attachment byte/pixel limits (typical pages are
 * a few hundred KB). These constants are the single source for both manual
 * questions and automatic sync.
 */
export const PDF_PAGE_IMAGE_MAX_LONG_EDGE = 2000
export const PDF_PAGE_IMAGE_QUALITY = 0.88
export const PDF_PAGE_IMAGE_MEDIA_TYPE = 'image/jpeg' as const
export const PDF_PAGE_IMAGE_NAME_MAX_CHARS = 120

export interface PdfPageImageRenderRequest {
  pageIndex?: number
  maxLongEdge: number
  mediaType: 'image/jpeg'
  quality: number
}

/** Viewer-handle options for one page image (current page unless `pageIndex` is given). */
export function pdfPageImageRenderRequest(pageIndex?: number): PdfPageImageRenderRequest {
  return {
    ...(pageIndex === undefined ? {} : { pageIndex }),
    maxLongEdge: PDF_PAGE_IMAGE_MAX_LONG_EDGE,
    mediaType: PDF_PAGE_IMAGE_MEDIA_TYPE,
    quality: PDF_PAGE_IMAGE_QUALITY,
  }
}

/** Format of the book currently open in the reader, from the snapshot's book summaries. */
export function activeFormatOfSnapshot(
  snapshot: Pick<ReaderSnapshot, 'activeBookId' | 'books'> | null | undefined,
): BookFormat | null {
  if (!snapshot || snapshot.activeBookId === null) return null
  return snapshot.books.find(book => book.id === snapshot.activeBookId)?.format ?? null
}

/** Title of the active book for attachment naming; falls back to "PDF". */
export function activeBookTitleOfSnapshot(
  snapshot: Pick<ReaderSnapshot, 'activeBookId' | 'books'> | null | undefined,
): string {
  if (!snapshot || snapshot.activeBookId === null) return 'PDF'
  const title = snapshot.books.find(book => book.id === snapshot.activeBookId)?.title ?? ''
  return title.trim() || 'PDF'
}

/**
 * Safe attachment file name for one page image: no path separators, control
 * characters or reserved Windows characters, bounded to the Host's 120-char cap.
 */
export function pageImageAttachmentName(
  bookTitle: string,
  pageIndex: number,
  mediaType: PdfMediaType,
): string {
  const extension = mediaType === 'image/png' ? '.png' : '.jpg'
  const prefix = 'DSH Reader - '
  const suffix = ` - 第 ${Math.max(0, Math.trunc(pageIndex)) + 1} 页${extension}`
  const cleanTitle = bookTitle
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const budget = Math.max(1, PDF_PAGE_IMAGE_NAME_MAX_CHARS - prefix.length - suffix.length)
  const title = (cleanTitle || 'PDF').slice(0, budget).trim() || 'PDF'
  return `${prefix}${title}${suffix}`
}

/** Build the RPC payload from one rendered page image (raw base64, no data: prefix). */
export function toPdfPageImagePayload(result: PdfPageImageResult, bookTitle: string): PdfPageImage {
  if (typeof result.base64 !== 'string' || result.base64.length === 0) {
    throw new PdfReadError('pdf-render', 'The PDF page image is empty')
  }
  return {
    mediaType: result.mediaType,
    data: result.base64,
    name: pageImageAttachmentName(bookTitle, result.pageIndex, result.mediaType),
    ...(Number.isSafeInteger(result.width) && result.width > 0 ? { width: result.width } : {}),
    ...(Number.isSafeInteger(result.height) && result.height > 0 ? { height: result.height } : {}),
  }
}

/**
 * Whether a page turn should render and attach the target page image for
 * automatic sync: PDF book + sync mode + bound session + a real `next` move to
 * the immediately following legal page. Jumps, previous pages, opens and
 * EPUB/Markdown turns never qualify.
 */
export function shouldRenderPdfSyncPageImage(
  snapshot: Pick<ReaderSnapshot, 'activeBookId' | 'books' | 'mode' | 'pageIndex' | 'pageCount' | 'sessionId'> | null | undefined,
  reason: PageTurnReason,
  targetPageIndex: number,
): boolean {
  if (!snapshot || snapshot.activeBookId === null) return false
  if (activeFormatOfSnapshot(snapshot) !== 'pdf') return false
  if (snapshot.mode !== 'sync' || reason !== 'next') return false
  if (snapshot.sessionId === null || snapshot.sessionId.trim().length === 0) return false
  if (!Number.isSafeInteger(targetPageIndex) || targetPageIndex !== snapshot.pageIndex + 1) return false
  return targetPageIndex >= 0 && targetPageIndex < snapshot.pageCount
}

/** Minimal viewer surface needed by the sharing helpers (satisfied by PdfReaderHandle). */
export interface PdfPageImageView {
  renderPageImage(options?: PdfPageImageRenderRequest): Promise<PdfPageImageResult>
}

export type PdfSnapshotLike = Pick<ReaderSnapshot, 'activeBookId' | 'books' | 'pageIndex' | 'pageCount'>
export type PdfSyncSnapshotLike = PdfSnapshotLike & Pick<ReaderSnapshot, 'mode' | 'sessionId'>

/**
 * Build the `sendMessage` request for one PDF question: render the current page
 * off-screen and attach it as `pageImage`. Deliberately returns only
 * `{text, pageImage}` (no `referenceIds`, no page text). Throws a PdfReadError
 * (or the renderer's error) when the image cannot be produced, so the caller
 * can show the error and never send a text-only fallback.
 */
export async function buildPdfQuestionRequest(input: {
  snapshot: Pick<ReaderSnapshot, 'activeBookId' | 'books' | 'pageIndex' | 'pageCount'>
  viewer: PdfPageImageView | null
  text: string
  /** Latest snapshot at render completion; guards against the page/book changing mid-render. */
  latestSnapshot?: () => Pick<ReaderSnapshot, 'activeBookId' | 'books' | 'pageIndex' | 'pageCount'> | null
}): Promise<RpcMethods['sendMessage']['req']> {
  const { snapshot, viewer, text } = input
  if (viewer === null) throw new PdfReadError('pdf-unavailable', 'PDF page image is unavailable')
  const rendered = await viewer.renderPageImage(pdfPageImageRenderRequest())
  const latest = input.latestSnapshot === undefined ? snapshot : input.latestSnapshot()
  if (rendered.pageIndex !== snapshot.pageIndex
    || latest?.activeBookId !== snapshot.activeBookId
    || latest?.pageIndex !== snapshot.pageIndex) {
    throw new PdfReadError('pdf-render', 'PDF page changed while its image was being rendered')
  }
  const pageImage = toPdfPageImagePayload(rendered, activeBookTitleOfSnapshot(snapshot))
  return { text, pageImage }
}

export interface PdfSyncPageRequestResult {
  request: RpcMethods['page']['req']
  /** Present when sync qualified but the target page image could not be rendered. */
  imageError?: unknown
}

/**
 * Build the `page` request for one page turn. Only PDF + sync + bound + `next`
 * + a legal consecutive target renders and attaches the TARGET page image;
 * every other turn returns a plain `{pageIndex, reason}` request. A render
 * failure still returns the plain request (imageError is set) so the page turn
 * succeeds and the Host records a failed `lastSync` — never a text-only send.
 */
export async function buildPdfSyncPageRequest(input: {
  snapshot: PdfSyncSnapshotLike
  reason: PageTurnReason
  targetPageIndex: number
  viewer: PdfPageImageView | null
}): Promise<PdfSyncPageRequestResult> {
  const { snapshot, reason, targetPageIndex, viewer } = input
  const base: RpcMethods['page']['req'] = { pageIndex: targetPageIndex, reason }
  if (!shouldRenderPdfSyncPageImage(snapshot, reason, targetPageIndex)) return { request: base }
  try {
    if (viewer === null) throw new PdfReadError('pdf-unavailable', 'PDF page image is unavailable')
    const rendered = await viewer.renderPageImage(pdfPageImageRenderRequest(targetPageIndex))
    if (rendered.pageIndex !== targetPageIndex) {
      throw new PdfReadError('pdf-render', `PDF page image mismatch: expected ${targetPageIndex + 1}, got ${rendered.pageIndex + 1}`)
    }
    const pageImage = toPdfPageImagePayload(rendered, activeBookTitleOfSnapshot(snapshot))
    return { request: { ...base, pageImage } }
  } catch (error) {
    return { request: base, imageError: error }
  }
}

/** Localized, user-readable reason for a failed page-image render. */
export function pdfImageErrorText(error: unknown, t: Translate): string {
  if (error instanceof PdfReadError) {
    if (error.code === 'pdf-unavailable') return t('chat.pdfImageNotReady')
    return t(pdfErrorKeys(error).messageKey)
  }
  if (error instanceof Error && error.message.trim().length > 0) return error.message.trim()
  return t('pdf.errorRender')
}
