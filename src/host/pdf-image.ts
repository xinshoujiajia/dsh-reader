/**
 * Validation for one rendered PDF page image travelling over the reader RPC.
 *
 * The reader never trusts the client beyond these structural checks: the image
 * is base64 JPEG/PNG only, bounded in decoded size, and its optional attachment
 * name can never look like a filesystem path. DSH validates the real image
 * limits (pixels, model vision support) when the prompt is submitted.
 */
import type { PdfPageImage, PdfPageImageMediaType } from '../shared/contracts.ts'
import { READER_LIMITS } from '../shared/contracts.ts'
import { ReaderServiceError } from './errors.ts'
import { isRecord } from './session-bridge.ts'

const PAGE_IMAGE_MEDIA_TYPES: readonly PdfPageImageMediaType[] = ['image/jpeg', 'image/png']
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/
const MAX_PAGE_IMAGE_EDGE = 100_000

function invalid(message: string): never {
  throw new ReaderServiceError('invalid-image', message)
}

function optionalEdge(value: unknown, field: 'width' | 'height'): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0 || value > MAX_PAGE_IMAGE_EDGE) {
    invalid(`pageImage.${field} 必须是 1–${MAX_PAGE_IMAGE_EDGE} 之间的整数`)
  }
  return value
}

function validName(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') invalid('pageImage.name 必须是字符串')
  const name = value.trim()
  if (name.length === 0) invalid('pageImage.name 不能为空')
  if (name.length > READER_LIMITS.maxPageImageNameChars) {
    invalid(`pageImage.name 过长（上限 ${READER_LIMITS.maxPageImageNameChars} 个字符）`)
  }
  if (name === '.' || name === '..' || /[\\/:\u0000-\u001f\u007f]/.test(name)) {
    invalid('pageImage.name 不能是路径或包含路径分隔符/控制字符')
  }
  return name
}

/**
 * Validate and normalize a client-supplied PDF page image. Throws
 * `invalid-image` (never sends a text-only fallback) on any structural problem.
 */
export function validatePdfPageImage(value: unknown): PdfPageImage {
  if (!isRecord(value)) invalid('pageImage 必须是包含 mediaType 与 data 的对象')
  const mediaType = value.mediaType
  if (typeof mediaType !== 'string' || !(PAGE_IMAGE_MEDIA_TYPES as readonly string[]).includes(mediaType)) {
    invalid('pageImage.mediaType 仅支持 "image/jpeg" 或 "image/png"')
  }
  const rawData = value.data
  if (typeof rawData !== 'string') invalid('pageImage.data 必须是 Base64 字符串')
  const data = rawData.replace(/\s+/g, '')
  if (data.length === 0) invalid('pageImage.data 不能为空')
  if (data.length % 4 !== 0 || !BASE64_PATTERN.test(data)) {
    invalid('pageImage.data 不是有效的 Base64 编码')
  }
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0
  const estimatedBytes = Math.floor((data.length * 3) / 4) - padding
  if (estimatedBytes <= 0) invalid('pageImage.data 不能为空')
  const maxBytes = READER_LIMITS.maxPageImageBytes
  if (estimatedBytes > maxBytes) {
    invalid(
      `页面图片过大：解码后约 ${(estimatedBytes / 1024 / 1024).toFixed(1)} MB，上限为 ${maxBytes / 1024 / 1024} MB`,
    )
  }
  const name = validName(value.name)
  const width = optionalEdge(value.width, 'width')
  const height = optionalEdge(value.height, 'height')
  return {
    mediaType: mediaType as PdfPageImageMediaType,
    data,
    ...(name === undefined ? {} : { name }),
    ...(width === undefined ? {} : { width }),
    ...(height === undefined ? {} : { height }),
  }
}
