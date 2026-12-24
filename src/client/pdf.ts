/**
 * PDF.js client runtime facade for DSH Reader.
 *
 * The browser build of PDF.js is loaded lazily (dynamic import) the first time a
 * PDF is opened, so EPUB/Markdown sessions never pay for the parser bundle and
 * DSH's non-browser package verification can evaluate the client module safely.
 * The worker and support assets are never bundled: they are fetched from the
 * Host's exact `/api/reader.pdfjs?path=...` route. The PDF source itself is read
 * from `/api/reader.pdf?bookId=...` (Range/206 capable) one page at a time.
 */
import {
  READER_PDFJS_PATH,
  READER_PDF_PATH,
} from '../shared/contracts'
import type {
  PDFDocumentLoadingTask,
  PDFDocumentProxy,
  RenderTask,
} from 'pdfjs-dist'
import type * as PdfjsTypes from 'pdfjs-dist'
import type { ReaderKey } from './locales'

type PdfjsModule = typeof PdfjsTypes

/** Exact-route URLs for the PDF.js worker and its runtime support assets. */
export const PDFJS_WORKER_URL = `${READER_PDFJS_PATH}?path=worker.mjs`
export const PDFJS_CMAP_URL = `${READER_PDFJS_PATH}?path=cmaps/`
export const PDFJS_STANDARD_FONT_URL = `${READER_PDFJS_PATH}?path=standard_fonts/`
export const PDFJS_WASM_URL = `${READER_PDFJS_PATH}?path=wasm/`

/** Zoom bounds for manual zooming; fit-width may go lower for unusually wide pages. */
export const PDF_MIN_SCALE = 0.25
export const PDF_MAX_SCALE = 8
export const PDF_MIN_FIT_SCALE = 0.01
export const PDF_ZOOM_FACTOR = 1.25
export const PDF_MAX_DEVICE_PIXEL_RATIO = 3

/** Defaults for off-screen page images reserved for the AI page-image workflow. */
export const PDF_DEFAULT_IMAGE_MAX_LONG_EDGE = 1600
export const PDF_MAX_IMAGE_LONG_EDGE = 8192
export const PDF_DEFAULT_IMAGE_QUALITY = 0.86
/** Canvas pixel budget (~128 MB RGBA) protecting the tab from extreme maxLongEdge values. */
export const PDF_MAX_IMAGE_PIXELS = 32_000_000

export type PdfRotation = 0 | 90 | 180 | 270
export type PdfMediaType = 'image/jpeg' | 'image/png'

export type PdfErrorCode =
  | 'pdf-encrypted'
  | 'pdf-invalid'
  | 'pdf-not-found'
  | 'pdf-unavailable'
  | 'pdf-network'
  | 'pdf-render'
  | 'pdf-empty'
  | 'pdf-cancelled'

/** Structured client-side PDF failure with an optional diagnostic detail line. */
export class PdfReadError extends Error {
  readonly code: PdfErrorCode
  readonly detail?: string

  constructor(code: PdfErrorCode, message?: string, detail?: string) {
    super(message ?? code)
    this.name = 'PdfReadError'
    this.code = code
    this.detail = detail
  }
}

/** Origin-relative URL of a stored PDF's original bytes. */
export function pdfDocumentUrl(bookId: string): string {
  return `${READER_PDF_PATH}?bookId=${encodeURIComponent(bookId)}`
}

let pdfjsPromise: Promise<PdfjsModule> | null = null

/**
 * Lazily import the bundled PDF.js browser build and point its worker at the
 * Host's allowlisted asset route. A failed import is not cached so a later
 * retry can succeed.
 */
export function loadPdfjs(): Promise<PdfjsModule> {
  if (pdfjsPromise === null) {
    pdfjsPromise = import('pdfjs-dist/build/pdf.mjs').then((loaded) => {
      const pdfjs = loaded as unknown as PdfjsModule
      pdfjs.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_URL
      return pdfjs
    })
    void pdfjsPromise.catch(() => {
      pdfjsPromise = null
    })
  }
  return pdfjsPromise
}

/** Name-based cancellation (PDF.js uses two different exception classes). */
export function isPdfCancellation(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const name = (error as { name?: unknown }).name
  return name === 'RenderingCancelledException' || name === 'AbortException'
}

function rawErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message.trim()
  if (typeof error === 'string') return error.trim()
  return ''
}

/**
 * Map any PDF.js / fetch failure onto the reader's stable error codes. Known
 * error classes get localized copy in the UI; unknown failures keep their raw
 * message as an optional diagnostic detail.
 */
export function classifyPdfError(error: unknown, phase: 'load' | 'page' | 'render' | 'image' = 'load'): PdfReadError {
  if (error instanceof PdfReadError) return error
  const name = typeof error === 'object' && error !== null ? String((error as { name?: unknown }).name ?? '') : ''
  const message = rawErrorMessage(error)
  if (name === 'RenderingCancelledException' || name === 'AbortException') return new PdfReadError('pdf-cancelled', message)
  if (name === 'PasswordException' || /password/i.test(message)) return new PdfReadError('pdf-encrypted')
  if (name === 'InvalidPDFException' || name === 'FormatError') return new PdfReadError('pdf-invalid')
  if (name === 'MissingPDFException') return new PdfReadError('pdf-not-found')
  if (name === 'ResponseException' || name === 'UnexpectedResponseException') {
    // PDF.js v6 exposes `status`/`missing` on ResponseException; older names/messages
    // only embed the HTTP status. 404 means the stored PDF source is gone.
    const status = typeof error === 'object' && error !== null ? (error as { status?: unknown }).status : undefined
    const missing = typeof error === 'object' && error !== null ? (error as { missing?: unknown }).missing : undefined
    if (status === 404 || missing === true || /\(404\)/.test(message)) return new PdfReadError('pdf-not-found')
    return new PdfReadError('pdf-unavailable', undefined, message || undefined)
  }
  const isNetwork = name === 'TypeError' || name === 'NetworkError' || /network|failed to fetch|load failed/i.test(message)
  if (phase === 'load') {
    if (isNetwork) return new PdfReadError('pdf-network', undefined, message || undefined)
    return new PdfReadError('pdf-unavailable', undefined, message || undefined)
  }
  return new PdfReadError('pdf-render', undefined, message || undefined)
}

/**
 * Open one stored PDF through PDF.js. Range/stream auto-fetch is disabled so the
 * browser only requests the byte ranges needed for the page being viewed, and
 * XFA (scripted forms) stays disabled. Password-protected documents and
 * owner-password-only documents (non-null permissions) are both rejected before
 * any page is rendered.
 */
export interface OpenPdfDocumentOptions {
  /** Receives the loading task synchronously so the caller can destroy it on cancel. */
  onLoadingTask?: (task: PDFDocumentLoadingTask) => void
}

export interface OpenedPdfDocument {
  document: PDFDocumentProxy
  loadingTask: PDFDocumentLoadingTask
}

export async function openPdfDocument(bookId: string, options: OpenPdfDocumentOptions = {}): Promise<OpenedPdfDocument> {
  const pdfjs = await loadPdfjs()
  const loadingTask = pdfjs.getDocument({
    url: pdfDocumentUrl(bookId),
    withCredentials: true,
    cMapUrl: PDFJS_CMAP_URL,
    cMapPacked: true,
    standardFontDataUrl: PDFJS_STANDARD_FONT_URL,
    wasmUrl: PDFJS_WASM_URL,
    enableXfa: false,
    disableAutoFetch: true,
    disableStream: true,
    verbosity: 0,
  })
  options.onLoadingTask?.(loadingTask)
  try {
    const document = await loadingTask.promise
    const permissions = await document.getPermissions()
    if (permissions !== null) throw new PdfReadError('pdf-encrypted')
    return { document, loadingTask }
  } catch (error) {
    void Promise.resolve(loadingTask.destroy()).catch(() => undefined)
    throw classifyPdfError(error, 'load')
  }
}

// ---------------------------------------------------------------- pure view math

/** Clamp a manual zoom scale into the supported range. */
export function clampPdfScale(scale: number): number {
  if (!Number.isFinite(scale) || scale <= 0) return 1
  return Math.min(PDF_MAX_SCALE, Math.max(PDF_MIN_SCALE, scale))
}

/**
 * Scale that makes a page of `pageWidth` CSS px (at 100%) exactly fill
 * `availableWidth` CSS px. Fit-width never overflows horizontally; a tiny floor
 * only guards against degenerate zero-sized panes / infinitely wide pages.
 */
export function computePdfFitScale(availableWidth: number, pageWidth: number): number {
  if (!Number.isFinite(availableWidth) || !Number.isFinite(pageWidth) || availableWidth <= 0 || pageWidth <= 0) return 1
  return Math.min(PDF_MAX_SCALE, Math.max(PDF_MIN_FIT_SCALE, availableWidth / pageWidth))
}

/** Next scale for the zoom-in / zoom-out buttons (1.25× steps). */
export function zoomPdfScale(current: number, direction: 'in' | 'out'): number {
  if (!Number.isFinite(current) || current <= 0) return 1
  const floor = Math.min(PDF_MIN_SCALE, current)
  const next = direction === 'in' ? current * PDF_ZOOM_FACTOR : current / PDF_ZOOM_FACTOR
  return Math.round(Math.min(PDF_MAX_SCALE, Math.max(floor, next)) * 1000) / 1000
}

/** Normalize any numeric rotation to one of 0/90/180/270 degrees. */
export function normalizePdfRotation(rotation: number): PdfRotation {
  if (!Number.isFinite(rotation)) return 0
  const normalized = ((Math.round(rotation / 90) * 90) % 360 + 360) % 360
  return normalized as PdfRotation
}

/** Rotate 90° clockwise (PDF.js viewport rotation is clockwise in CSS coordinates). */
export function rotatePdfRotation(rotation: number): PdfRotation {
  return normalizePdfRotation(normalizePdfRotation(rotation) + 90)
}

/** Effective device-pixel ratio for canvas backing stores, capped for memory safety. */
export function pdfRenderPixelRatio(raw: number = typeof window !== 'undefined' ? window.devicePixelRatio : 1): number {
  if (!Number.isFinite(raw) || raw <= 0) return 1
  return Math.min(PDF_MAX_DEVICE_PIXEL_RATIO, Math.max(1, raw))
}

export interface PdfCanvasMetrics {
  /** CSS size of the canvas / page card. */
  cssWidth: number
  cssHeight: number
  /** Backing-store size in device pixels. */
  pixelWidth: number
  pixelHeight: number
  pixelRatio: number
}

/** Compute CSS and backing-store sizes for a page rendered at `scale` × `pixelRatio`. */
export function computePdfCanvasMetrics(
  pageWidth: number,
  pageHeight: number,
  scale: number,
  pixelRatio: number,
): PdfCanvasMetrics {
  const safeWidth = Number.isFinite(pageWidth) && pageWidth > 0 ? pageWidth : 1
  const safeHeight = Number.isFinite(pageHeight) && pageHeight > 0 ? pageHeight : 1
  const safeScale = Number.isFinite(scale) && scale > 0 ? scale : 1
  const ratio = pdfRenderPixelRatio(pixelRatio)
  const cssWidth = Math.max(1, safeWidth * safeScale)
  const cssHeight = Math.max(1, safeHeight * safeScale)
  return {
    cssWidth,
    cssHeight,
    pixelWidth: Math.max(1, Math.round(cssWidth * ratio)),
    pixelHeight: Math.max(1, Math.round(cssHeight * ratio)),
    pixelRatio: ratio,
  }
}

// ---------------------------------------------------------------- page image export

export interface PdfPageImageOptions {
  /** Longest edge of the output image in device pixels (default 1600, clamped to 64..8192). */
  maxLongEdge?: number
  /** Output encoding; JPEG by default for small vision payloads. */
  mediaType?: PdfMediaType
  /** JPEG quality in (0, 1]; ignored for PNG. */
  quality?: number
}

export interface RenderPdfPageImageOptions extends PdfPageImageOptions {
  /** View rotation to bake into the image (default 0). */
  rotation?: number
}

export interface PdfPageImageResult {
  /** Raw base64 payload (no `data:` prefix), ready for an image content part. */
  base64: string
  /** Convenience data URL: `data:<mediaType>;base64,<base64>`. */
  dataUrl: string
  mediaType: PdfMediaType
  width: number
  height: number
  /** Zero-based physical page that was rendered. */
  pageIndex: number
  pageCount: number
}

export function normalizePdfImageMaxLongEdge(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return PDF_DEFAULT_IMAGE_MAX_LONG_EDGE
  return Math.min(PDF_MAX_IMAGE_LONG_EDGE, Math.max(64, Math.round(value)))
}

export function normalizePdfImageQuality(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return PDF_DEFAULT_IMAGE_QUALITY
  return Math.min(1, Math.max(0.05, value))
}

/**
 * Scale for an exported page image: the longest edge lands on `maxLongEdge`
 * unless the total pixel budget would be exceeded.
 */
export function computePdfImageScale(pageWidth: number, pageHeight: number, maxLongEdge: number): number {
  const width = Number.isFinite(pageWidth) && pageWidth > 0 ? pageWidth : 1
  const height = Number.isFinite(pageHeight) && pageHeight > 0 ? pageHeight : 1
  const edge = normalizePdfImageMaxLongEdge(maxLongEdge)
  const edgeScale = Math.min(edge / width, edge / height)
  const pixelScale = Math.sqrt(PDF_MAX_IMAGE_PIXELS / (width * height))
  return Math.min(edgeScale, pixelScale)
}

/**
 * Resolve which physical page one off-screen image request targets. `requested`
 * names a page explicitly (sync renders the target page before the turn);
 * otherwise the current logical page is used. Out-of-range or non-integer
 * requests fail with a `PdfReadError` the caller can map or report.
 */
export function resolvePdfImagePageIndex(
  requested: number | undefined,
  currentPage: number,
  pageCount: number,
): number {
  if (!Number.isSafeInteger(pageCount) || pageCount <= 0) throw new PdfReadError('pdf-empty')
  const target = requested === undefined ? currentPage : requested
  if (typeof target !== 'number' || !Number.isFinite(target) || !Number.isInteger(target)) {
    throw new PdfReadError('pdf-render', `Invalid PDF page index: ${String(target)}`)
  }
  if (target < 0 || target >= pageCount) {
    throw new PdfReadError('pdf-render', `Page ${target + 1} is outside this document (${pageCount} pages)`)
  }
  return target
}

/**
 * Render one PDF page to an off-screen canvas and encode it as base64. This is
 * deliberately independent of any on-screen canvas: the page is re-rendered at
 * the requested long edge from the PDF document itself, so resizing the reader
 * window or using a low zoom level never reduces the exported image quality.
 */
export async function renderPdfPageImage(
  pdfDocument: PDFDocumentProxy,
  pageIndex: number,
  options: RenderPdfPageImageOptions = {},
): Promise<PdfPageImageResult> {
  if (typeof globalThis.document === 'undefined' || typeof globalThis.document.createElement !== 'function') {
    throw new PdfReadError('pdf-render', 'Canvas is unavailable')
  }
  const total = pdfDocument.numPages
  const index = resolvePdfImagePageIndex(pageIndex, 0, total)
  const page = await pdfDocument.getPage(index + 1)
  const rotation = normalizePdfRotation(options.rotation ?? 0)
  const baseViewport = page.getViewport({ scale: 1, rotation })
  const scale = computePdfImageScale(baseViewport.width, baseViewport.height, options.maxLongEdge ?? PDF_DEFAULT_IMAGE_MAX_LONG_EDGE)
  const viewport = page.getViewport({ scale, rotation })
  const width = Math.max(1, Math.round(viewport.width))
  const height = Math.max(1, Math.round(viewport.height))
  const canvas = globalThis.document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const mediaType: PdfMediaType = options.mediaType === 'image/png' ? 'image/png' : 'image/jpeg'
  const task = page.render({ canvas, viewport, background: '#ffffff' })
  let dataUrl: string
  try {
    await task.promise
    const quality = normalizePdfImageQuality(options.quality)
    dataUrl = mediaType === 'image/jpeg' ? canvas.toDataURL(mediaType, quality) : canvas.toDataURL(mediaType)
  } catch (error) {
    try { task.cancel() } catch { /* already finished */ }
    throw classifyPdfError(error, 'image')
  }
  const comma = dataUrl.indexOf(',')
  if (comma < 0) throw new PdfReadError('pdf-render', 'The canvas did not produce image data')
  return {
    base64: dataUrl.slice(comma + 1),
    dataUrl,
    mediaType,
    width,
    height,
    pageIndex: index,
    pageCount: total,
  }
}

// ---------------------------------------------------------------- error copy

export interface PdfErrorCopy {
  titleKey: ReaderKey
  messageKey: ReaderKey
}

/** Localized title/message keys for a PDF failure shown in the reading pane. */
export function pdfErrorKeys(error: unknown): PdfErrorCopy {
  const code = error instanceof PdfReadError ? error.code : 'pdf-unavailable'
  switch (code) {
    case 'pdf-encrypted':
      return { titleKey: 'pdf.errorEncryptedTitle', messageKey: 'pdf.errorEncrypted' }
    case 'pdf-invalid':
      return { titleKey: 'pdf.errorInvalidTitle', messageKey: 'pdf.errorInvalid' }
    case 'pdf-empty':
      return { titleKey: 'pdf.errorInvalidTitle', messageKey: 'pdf.errorEmpty' }
    case 'pdf-not-found':
      return { titleKey: 'pdf.errorMissingTitle', messageKey: 'pdf.errorMissing' }
    case 'pdf-network':
      return { titleKey: 'pdf.errorUnavailableTitle', messageKey: 'pdf.errorNetwork' }
    case 'pdf-render':
      return { titleKey: 'pdf.errorRenderTitle', messageKey: 'pdf.errorRender' }
    default:
      return { titleKey: 'pdf.errorUnavailableTitle', messageKey: 'pdf.errorUnavailable' }
  }
}
