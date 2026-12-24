/**
 * Static PDF.js resources served from `dist/pdfjs/`.
 *
 * DSH Connection Fetch routes match an exact pathname, so the single exact
 * route `/api/reader.pdfjs` receives the asset as `?path=<relative path>`.
 * Only the worker and allowlisted runtime files under cmaps/, standard_fonts/
 * and wasm/ may be read; the relative path never escapes the asset root.
 */
import { existsSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const PREFIX_RULES: ReadonlyArray<{ prefix: string; extensions: readonly string[] }> = [
  { prefix: 'cmaps/', extensions: ['.bcmap'] },
  { prefix: 'standard_fonts/', extensions: ['.pfb', '.ttf', '.otf', '.ttc'] },
  { prefix: 'wasm/', extensions: ['.wasm', '.js'] },
]

const SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const MISSING_CODES: ReadonlySet<string | undefined> = new Set(['ENOENT', 'ENOTDIR', 'EISDIR'])

/** True only for the worker file or a runtime file directly inside an allowlisted asset directory. */
export function isAllowedPdfjsPath(relativePath: string): boolean {
  if (relativePath === 'worker.mjs') return true
  for (const rule of PREFIX_RULES) {
    if (!relativePath.startsWith(rule.prefix)) continue
    const rest = relativePath.slice(rule.prefix.length)
    const segments = rest.split('/')
    if (segments.length !== 1) return false
    const segment = segments[0]!
    if (!SEGMENT_PATTERN.test(segment)) return false
    const lower = segment.toLowerCase()
    return rule.extensions.some(extension => lower.endsWith(extension) && lower.length > extension.length)
  }
  return false
}

function contentTypeFor(relativePath: string): string {
  const lower = relativePath.toLowerCase()
  if (lower.endsWith('.mjs') || lower.endsWith('.js')) return 'text/javascript; charset=utf-8'
  if (lower.endsWith('.wasm')) return 'application/wasm'
  if (lower.endsWith('.ttf')) return 'font/ttf'
  if (lower.endsWith('.otf')) return 'font/otf'
  if (lower.endsWith('.ttc')) return 'font/collection'
  // .bcmap CMaps and .pfb standard fonts are opaque binary data.
  return 'application/octet-stream'
}

/** Locate the copied PDF.js assets: bundled host `dist/pdfjs`, or source tree `../../dist/pdfjs`. */
export function resolvePdfjsAssetsDir(): string {
  const override = process.env.DSH_READER_PDFJS_DIR
  if (typeof override === 'string' && override.trim().length > 0) return path.resolve(override)
  const here = path.dirname(fileURLToPath(import.meta.url))
  const candidates = [
    path.join(here, 'pdfjs'),
    path.join(here, '..', 'dist', 'pdfjs'),
    path.join(here, '..', '..', 'dist', 'pdfjs'),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return candidates[0]!
}

function pdfjsError(
  status: number,
  code: string,
  message: string,
  head: boolean,
  extraHeaders: Readonly<Record<string, string>> = {},
): Response {
  const body = JSON.stringify({ ok: false, error: { code, message } })
  return new Response(head ? null : body, {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders,
    },
  })
}

function failureCode(error: unknown): string | undefined {
  return (error as { code?: string } | null)?.code
}

/** Fetch handler for the PDF.js static resource route. */
export async function handlePdfjsRequest(request: Request, root: string = resolvePdfjsAssetsDir()): Promise<Response> {
  const method = request.method.toUpperCase()
  const head = method === 'HEAD'
  if (method !== 'GET' && !head) {
    return pdfjsError(405, 'method-not-allowed', '仅支持 GET/HEAD 请求', false, { Allow: 'GET, HEAD' })
  }
  let relativePath: string | null
  try {
    relativePath = new URL(request.url, 'http://localhost').searchParams.get('path')
  } catch {
    relativePath = null
  }
  if (relativePath === null || !isAllowedPdfjsPath(relativePath)) {
    return pdfjsError(404, 'pdfjs-asset-not-found', 'PDF.js 资源不存在', head)
  }
  const base = path.resolve(root)
  const target = path.resolve(base, ...relativePath.split('/'))
  // Defense in depth: the allowlist already excludes separators and dot segments.
  if (target === base || !target.startsWith(base + path.sep)) {
    return pdfjsError(404, 'pdfjs-asset-not-found', 'PDF.js 资源不存在', head)
  }
  // The asset URL is stable across plugin upgrades (`?path=worker.mjs`), so it must not be
  // cached as immutable: a stale cached worker would not match a newly bundled PDF.js API.
  const headers: Record<string, string> = {
    'Content-Type': contentTypeFor(relativePath),
    'Cache-Control': 'private, no-cache',
    'X-Content-Type-Options': 'nosniff',
  }
  if (head) {
    try {
      const info = await stat(target)
      if (!info.isFile()) return pdfjsError(404, 'pdfjs-asset-not-found', 'PDF.js 资源不存在', true)
      return new Response(null, { status: 200, headers: { ...headers, 'Content-Length': String(info.size) } })
    } catch (error) {
      if (MISSING_CODES.has(failureCode(error))) {
        return pdfjsError(404, 'pdfjs-asset-not-found', 'PDF.js 资源不存在', true)
      }
      return pdfjsError(500, 'pdfjs-asset-unavailable', 'PDF.js 资源暂时不可用', true)
    }
  }
  try {
    const bytes = await readFile(target)
    return new Response(bytes as unknown as BodyInit, {
      status: 200,
      headers: { ...headers, 'Content-Length': String(bytes.byteLength) },
    })
  } catch (error) {
    if (MISSING_CODES.has(failureCode(error))) {
      return pdfjsError(404, 'pdfjs-asset-not-found', 'PDF.js 资源不存在', false)
    }
    return pdfjsError(500, 'pdfjs-asset-unavailable', 'PDF.js 资源暂时不可用', false)
  }
}
