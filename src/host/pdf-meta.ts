/**
 * PDF metadata extraction through pdfjs-dist's Node ("legacy") entry.
 *
 * The uploaded PDF is never passed as an in-memory byte array. A small
 * `PDFDataRangeTransport` lets PDF.js request byte ranges from the temporary
 * source file on demand; after metadata parsing the loading task is destroyed
 * so no full copy is retained by the Reader. (PDF.js itself may request the
 * whole range of a non-linearized file while rebuilding its cross-reference
 * table; that memory belongs to PDF.js and is released on destroy.)
 *
 * Only metadata APIs are called: no page is rendered, no XFA/forms are loaded,
 * no scripting is enabled, and passwords are never supplied. Encrypted PDFs
 * that need a password fail with PasswordException; encrypted PDFs that open
 * with an empty user password (owner-password-only) are detected through
 * PDF.js's public `getPermissions()` result (null only when no /Encrypt dict
 * exists). Both cases are rejected with `pdf-encrypted`.
 */
import { open, type FileHandle } from 'node:fs/promises'
import type { PDFDocumentLoadingTask, PDFDocumentProxy } from 'pdfjs-dist/legacy/build/pdf.mjs'
import type { PdfMetadata, PdfOutlineEntry } from '../shared/contracts.ts'
import { PDF_LIMITS } from '../shared/contracts.ts'
import { ReaderServiceError } from './errors.ts'

export interface ExtractedPdfMetadata extends PdfMetadata {
  title?: string
  author?: string
}

type PdfjsModule = typeof import('pdfjs-dist/legacy/build/pdf.mjs')
type RangeTransport = InstanceType<PdfjsModule['PDFDataRangeTransport']>

let pdfjsPromise: Promise<PdfjsModule> | undefined

function loadPdfjs(): Promise<PdfjsModule> {
  if (pdfjsPromise === undefined) {
    pdfjsPromise = import('pdfjs-dist/legacy/build/pdf.mjs')
    // Let a failed load be retried on the next import instead of caching the rejection forever.
    void pdfjsPromise.catch(() => {
      pdfjsPromise = undefined
    })
  }
  return pdfjsPromise
}

/** Remove control characters and collapse whitespace in metadata strings. */
function cleanMetadataText(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const cleaned = value
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (cleaned.length === 0) return undefined
  return cleaned.length <= maxChars ? cleaned : cleaned.slice(0, maxChars)
}

function isEmptyValue(value: unknown): boolean {
  return value === undefined || value === null || value === ''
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

async function resolveDestPage(
  pdf: PDFDocumentProxy,
  dest: unknown,
  namedCache: Map<string, number>,
  refCache: Map<object, number>,
): Promise<number> {
  try {
    let explicit: unknown = dest
    if (typeof dest === 'string') {
      const cached = namedCache.get(dest)
      if (cached !== undefined) return cached
      explicit = await pdf.getDestination(dest)
    }
    if (!Array.isArray(explicit) || explicit.length === 0) {
      if (typeof dest === 'string') namedCache.set(dest, -1)
      return -1
    }
    const target = explicit[0]
    let pageIndex = -1
    if (typeof target === 'number') {
      // Defensive: explicit destinations normally start with a page ref, but tolerate a raw index.
      if (Number.isSafeInteger(target) && target >= 0 && target < pdf.numPages) pageIndex = target
    } else if (typeof target === 'object' && target !== null) {
      const cached = refCache.get(target)
      if (cached !== undefined) {
        pageIndex = cached
      } else {
        try {
          const resolved = await pdf.getPageIndex(target as { num: number; gen: number })
          pageIndex = Number.isSafeInteger(resolved) && resolved >= 0 && resolved < pdf.numPages ? resolved : -1
        } catch {
          pageIndex = -1
        }
        refCache.set(target, pageIndex)
      }
    }
    if (typeof dest === 'string') namedCache.set(dest, pageIndex)
    return pageIndex
  } catch {
    if (typeof dest === 'string') namedCache.set(dest, -1)
    return -1
  }
}

interface RawOutlineItem {
  title?: unknown
  dest?: unknown
  items?: unknown
}

async function extractOutline(pdf: PDFDocumentProxy): Promise<{ outline: PdfOutlineEntry[]; truncated: boolean }> {
  let raw: unknown
  try {
    raw = await pdf.getOutline()
  } catch {
    // A damaged bookmark tree must not prevent reading an otherwise valid PDF.
    return { outline: [], truncated: false }
  }
  if (!Array.isArray(raw) || raw.length === 0) return { outline: [], truncated: false }
  const outline: PdfOutlineEntry[] = []
  let truncated = false
  const namedCache = new Map<string, number>()
  const refCache = new Map<object, number>()
  const stack: Array<{ item: unknown; level: number }> = []
  for (let index = raw.length - 1; index >= 0; index--) stack.push({ item: raw[index], level: 1 })
  while (stack.length > 0) {
    const frame = stack.pop()!
    const item = frame.item
    if (item === null || typeof item !== 'object') continue
    const entry = item as RawOutlineItem
    if (frame.level > PDF_LIMITS.maxOutlineDepth) {
      truncated = true
      continue
    }
    if (outline.length >= PDF_LIMITS.maxOutlineEntries) {
      truncated = true
      break
    }
    const title = cleanMetadataText(entry.title, PDF_LIMITS.maxOutlineTitleChars) ?? ''
    const pageIndex = await resolveDestPage(pdf, entry.dest, namedCache, refCache)
    outline.push({ title, level: frame.level, pageIndex })
    const children = Array.isArray(entry.items) ? entry.items : []
    if (children.length > 0) {
      if (frame.level >= PDF_LIMITS.maxOutlineDepth) {
        truncated = true
        continue
      }
      for (let index = children.length - 1; index >= 0; index--) {
        stack.push({ item: children[index], level: frame.level + 1 })
      }
    }
  }
  return { outline, truncated }
}

/**
 * Read page count, title/author and the bounded outline from a PDF file on disk.
 * Throws ReaderServiceError with `pdf-encrypted`, `pdf-invalid`, or `storage-error`.
 */
export async function extractPdfMetadata(filePath: string): Promise<ExtractedPdfMetadata> {
  let handle: FileHandle
  try {
    handle = await open(filePath, 'r')
  } catch (error) {
    throw new ReaderServiceError('storage-error', `无法读取 PDF 临时文件：${error instanceof Error ? error.message : String(error)}`)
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
          // Let PDF.js observe a truncated/empty range and fail the load cleanly.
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
    // Never wait for or accept a password. PDF.js asks for one for every encrypted document,
    // including documents that only carry an owner password.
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
      const pageCount = pdf.numPages
      if (!Number.isSafeInteger(pageCount) || pageCount <= 0) {
        throw new ReaderServiceError('pdf-invalid', 'PDF 文件没有任何页面')
      }
      // getPermissions() returns null only when the trailer has no /Encrypt entry;
      // an owner-password-only PDF opens without a prompt but still reports a Set here.
      const permissions = await pdf.getPermissions()
      if (permissions !== null) {
        throw new ReaderServiceError('pdf-encrypted', '该 PDF 已加密，阅读器不支持加密 PDF')
      }
      let info: Record<string, unknown> = {}
      try {
        const metadata = await pdf.getMetadata()
        if (metadata?.info !== null && typeof metadata?.info === 'object') {
          info = metadata.info as Record<string, unknown>
        }
      } catch {
        // Missing or damaged Info dictionary: fall back to the filename title.
      }
      const title = cleanMetadataText(info.Title, PDF_LIMITS.maxTitleChars)
      const author = cleanMetadataText(info.Author, PDF_LIMITS.maxAuthorChars)
      const { outline, truncated } = await extractOutline(pdf)
      return {
        pageCount,
        outline,
        ...(truncated ? { outlineTruncated: true } : {}),
        ...(isEmptyValue(title) ? {} : { title }),
        ...(isEmptyValue(author) ? {} : { author }),
      }
    } catch (error) {
      throw mapPdfError(error)
    }
  } finally {
    if (task !== undefined) {
      try {
        await task.destroy()
      } catch {
        // Cleanup must not hide the original parse error.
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
