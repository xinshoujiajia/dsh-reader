/**
 * On-demand PDF page text extraction for the `reader_read_page` agent tool.
 *
 * PDFs are still never reflowed, OCR'd, or automatically attached to messages.
 * When the agent explicitly asks for one page, PDF.js reads that page's text
 * layer from the stored source file and returns a bounded plain-text view.
 * Pages without a text layer (scans / image-only pages) return an empty string
 * with `hasTextLayer: false`; nothing is fabricated.
 */
import { open, type FileHandle } from 'node:fs/promises'
import type { PDFDocumentLoadingTask, PDFDocumentProxy } from 'pdfjs-dist/legacy/build/pdf.mjs'
import { READER_LIMITS } from '../shared/contracts.ts'
import { ReaderServiceError } from './errors.ts'

type PdfjsModule = typeof import('pdfjs-dist/legacy/build/pdf.mjs')
type RangeTransport = InstanceType<PdfjsModule['PDFDataRangeTransport']>

let pdfjsPromise: Promise<PdfjsModule> | undefined

function loadPdfjs(): Promise<PdfjsModule> {
  if (pdfjsPromise === undefined) {
    pdfjsPromise = import('pdfjs-dist/legacy/build/pdf.mjs')
    void pdfjsPromise.catch(() => {
      pdfjsPromise = undefined
    })
  }
  return pdfjsPromise
}

function mapPdfError(error: unknown): ReaderServiceError {
  if (error instanceof ReaderServiceError) return error
  const name = (error as { name?: unknown } | null)?.name
  const message = error instanceof Error && error.message.length > 0 ? error.message : String(error)
  if (name === 'PasswordException') {
    return new ReaderServiceError('pdf-encrypted', '该 PDF 已加密或需要密码，阅读器不支持加密 PDF')
  }
  return new ReaderServiceError('pdf-invalid', `无法解析 PDF 文件：${message}`)
}

export interface ExtractedPdfPageText {
  text: string
  totalChars: number
  truncated: boolean
  hasTextLayer: boolean
}

interface PdfTextItemLike {
  str?: unknown
  hasEOL?: unknown
}

/** Join PDF.js text items into readable plain text without merging separate lines. */
function joinPdfTextItems(items: readonly unknown[]): string {
  let out = ''
  let pendingLineBreak = false
  for (const raw of items) {
    if (typeof raw !== 'object' || raw === null) continue
    const item = raw as PdfTextItemLike
    if (typeof item.str !== 'string') continue
    if (pendingLineBreak) {
      out += '\n'
      pendingLineBreak = false
    }
    const text = item.str
    if (text.length > 0) {
      if (out.length > 0 && !/[\s\n]$/.test(out) && !/^\s/.test(text)) {
        const previous = out[out.length - 1]!
        const next = text[0]!
        if (!/[.,;:!?%)\]}]/.test(next) && !/[(\[{/\-]$/.test(previous)) out += ' '
      }
      out += text
    }
    if (item.hasEOL === true) pendingLineBreak = true
  }
  return out
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * Extract one page's text layer from a PDF file. Read-only; no rendering/OCR.
 * Throws ReaderServiceError with `pdf-encrypted`, `pdf-invalid`, `page-invalid`, or `storage-error`.
 */
export async function extractPdfPageText(
  filePath: string,
  pageIndex: number,
  maxChars: number = READER_LIMITS.maxReadChars,
): Promise<ExtractedPdfPageText> {
  if (!Number.isSafeInteger(pageIndex) || pageIndex < 0) {
    throw new ReaderServiceError('page-invalid', `无效的 PDF 页码：${String(pageIndex)}`)
  }
  let handle: FileHandle
  try {
    handle = await open(filePath, 'r')
  } catch (error) {
    throw new ReaderServiceError('storage-error', `无法读取 PDF 源文件：${error instanceof Error ? error.message : String(error)}`)
  }
  let transport: RangeTransport | undefined
  let settled: Promise<void> = Promise.resolve()
  let task: PDFDocumentLoadingTask | undefined
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size === 0) {
      throw new ReaderServiceError('pdf-invalid', 'PDF 文件为空或不可读')
    }
    const pdfjs = await loadPdfjs()
    class FileRangeTransport extends pdfjs.PDFDataRangeTransport {
      private closed = false
      private readonly pending = new Set<Promise<void>>()
      private readonly source: FileHandle

      constructor(source: FileHandle, fileSize: number) {
        super(fileSize, null, false, undefined)
        this.source = source
      }

      override requestDataRange(begin: number, end: number): void {
        const start = Math.max(0, Math.floor(begin))
        const stop = Math.min(this.length, Math.floor(end))
        if (this.closed) return
        if (stop <= start) {
          this.onDataRange(begin, new Uint8Array(0))
          return
        }
        const buffer = Buffer.allocUnsafe(stop - start)
        const read = this.source.read(buffer, 0, stop - start, start).then(({ bytesRead }) => {
          if (this.closed) return
          this.onDataRange(begin, new Uint8Array(buffer.buffer, buffer.byteOffset, bytesRead))
        }).catch(() => {
          if (this.closed) return
          this.onDataRange(begin, new Uint8Array(0))
        }).finally(() => {
          this.pending.delete(read)
        })
        this.pending.add(read)
      }

      override abort(): void {
        this.closed = true
      }

      async whenIdle(): Promise<void> {
        while (this.pending.size > 0) await Promise.allSettled([...this.pending])
      }
    }
    const fileTransport = new FileRangeTransport(handle, stat.size)
    transport = fileTransport
    settled = fileTransport.whenIdle()
    task = pdfjs.getDocument({
      range: fileTransport,
      disableAutoFetch: true,
      disableStream: true,
      disableRange: false,
      enableXfa: false,
      useSystemFonts: false,
      useWorkerFetch: false,
      verbosity: 0,
    })
    task.onPassword = (updatePassword: (password: string | Error) => void) => {
      updatePassword(new Error('encrypted PDF is not supported'))
    }
    let pdf: PDFDocumentProxy
    try {
      pdf = await task.promise
    } catch (error) {
      throw mapPdfError(error)
    }
    try {
      if (pageIndex >= pdf.numPages) {
        throw new ReaderServiceError('page-invalid', `页码 ${pageIndex} 超出范围：有效页码为 0–${pdf.numPages - 1}`)
      }
      const permissions = await pdf.getPermissions()
      if (permissions !== null) {
        throw new ReaderServiceError('pdf-encrypted', '该 PDF 已加密，阅读器不支持加密 PDF')
      }
      const page = await pdf.getPage(pageIndex + 1)
      const content = await page.getTextContent()
      const full = joinPdfTextItems(content.items)
      const totalChars = full.length
      const truncated = totalChars > maxChars
      return {
        text: truncated ? full.slice(0, maxChars) : full,
        totalChars,
        truncated,
        hasTextLayer: totalChars > 0,
      }
    } catch (error) {
      throw mapPdfError(error)
    }
  } finally {
    if (task !== undefined) {
      try {
        await task.destroy()
      } catch {
        // Cleanup must not hide the original extraction error.
      }
    }
    if (transport !== undefined) {
      try {
        transport.abort()
      } catch {
        // Ignore transport shutdown failures.
      }
      await settled.catch(() => undefined)
    }
    await handle.close().catch(() => undefined)
  }
}
