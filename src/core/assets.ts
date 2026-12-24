/** Image asset helpers shared by EPUB/Markdown import and the Host store. */
import type { BookAsset } from '../shared/contracts.ts'
import { READER_LIMITS } from '../shared/contracts.ts'

export interface ExtractedAsset {
  id: string
  mediaType: string
  data: Uint8Array
  width?: number
  height?: number
  sha256?: string
}

const MEDIA_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
}

export function normalizeImageMediaType(value: string | undefined | null): string | undefined {
  if (typeof value !== 'string') return undefined
  const clean = value.split(';')[0]!.trim().toLowerCase()
  return MEDIA_EXT[clean] ? clean : undefined
}

export function assetFileExtension(mediaType: string): string {
  return MEDIA_EXT[normalizeImageMediaType(mediaType) ?? ''] ?? 'bin'
}

/** Validate an opaque asset id used as a single store filename segment. */
export const ASSET_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/

export function assetMetaOf(asset: ExtractedAsset): BookAsset {
  return {
    id: asset.id,
    mediaType: normalizeImageMediaType(asset.mediaType) ?? 'application/octet-stream',
    bytes: asset.data.byteLength,
    ...(asset.width !== undefined ? { width: asset.width } : {}),
    ...(asset.height !== undefined ? { height: asset.height } : {}),
    ...(asset.sha256 !== undefined ? { sha256: asset.sha256 } : {}),
  }
}

function readU16BE(bytes: Uint8Array, at: number): number {
  return ((bytes[at] ?? 0) << 8) | (bytes[at + 1] ?? 0)
}
function readU16LE(bytes: Uint8Array, at: number): number {
  return (bytes[at] ?? 0) | ((bytes[at + 1] ?? 0) << 8)
}
function readU32BE(bytes: Uint8Array, at: number): number {
  return ((bytes[at] ?? 0) * 0x1000000) + (((bytes[at + 1] ?? 0) << 16) | ((bytes[at + 2] ?? 0) << 8) | (bytes[at + 3] ?? 0))
}
function readU32LE(bytes: Uint8Array, at: number): number {
  return (bytes[at] ?? 0) + ((bytes[at + 1] ?? 0) << 8) + ((bytes[at + 2] ?? 0) << 16) + ((bytes[at + 3] ?? 0) * 0x1000000)
}

/** Best-effort intrinsic dimensions from common image headers (undefined when unknown). */
export function imageDimensions(
  data: Uint8Array,
  mediaType: string,
): { width?: number; height?: number } {
  const mime = normalizeImageMediaType(mediaType)
  const ascii = (start: number, end: number): string =>
    Array.from(data.subarray(start, Math.min(end, data.length)), b => String.fromCharCode(b)).join('')
  try {
    if (mime === 'image/png' && data.length >= 24 && data[0] === 0x89 && ascii(1, 4) === 'PNG') {
      const width = readU32BE(data, 16)
      const height = readU32BE(data, 20)
      if (width > 0 && height > 0) return { width, height }
    }
    if (mime === 'image/gif' && data.length >= 10 && /^GIF8[79]a$/.test(ascii(0, 6))) {
      const width = readU16LE(data, 6)
      const height = readU16LE(data, 8)
      if (width > 0 && height > 0) return { width, height }
    }
    if (mime === 'image/jpeg' && data.length >= 4 && data[0] === 0xff && data[1] === 0xd8) {
      let i = 2
      while (i + 9 < data.length) {
        if (data[i] !== 0xff) { i++; continue }
        const marker = data[i + 1]!
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue }
        const length = readU16BE(data, i + 2)
        if (length < 2) break
        const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
        if (isSof && i + 8 < data.length) {
          const height = readU16BE(data, i + 5)
          const width = readU16BE(data, i + 7)
          if (width > 0 && height > 0) return { width, height }
        }
        i += 2 + length
      }
    }
    if (mime === 'image/webp' && data.length >= 30 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') {
      const kind = ascii(12, 16)
      if (kind === 'VP8X') {
        const width = 1 + (data[24] ?? 0) + ((data[25] ?? 0) << 8) + ((data[26] ?? 0) << 16)
        const height = 1 + (data[27] ?? 0) + ((data[28] ?? 0) << 8) + ((data[29] ?? 0) << 16)
        if (width > 0 && height > 0) return { width, height }
      } else if (kind === 'VP8 ' && data.length >= 30) {
        const width = readU16LE(data, 26) & 0x3fff
        const height = readU16LE(data, 28) & 0x3fff
        if (width > 0 && height > 0) return { width, height }
      } else if (kind === 'VP8L' && data.length >= 25 && data[20] === 0x2f) {
        const bits = readU32LE(data, 21)
        const width = (bits & 0x3fff) + 1
        const height = ((bits >>> 14) & 0x3fff) + 1
        if (width > 0 && height > 0) return { width, height }
      }
    }
    if (mime === 'image/svg+xml') {
      const text = new TextDecoder('utf-8').decode(data)
      const tag = /<svg\b[^>]*>/i.exec(text)?.[0]
      if (tag) {
        const attr = (name: string): string | undefined => new RegExp(`${name}\\s*=\\s*["']([^"']+)["']`, 'i').exec(tag)?.[1]
        const w = parseFloat(attr('width') ?? '')
        const h = parseFloat(attr('height') ?? '')
        if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) return { width: w, height: h }
        const viewBox = attr('viewBox')?.trim().split(/[,\s]+/).map(Number)
        if (viewBox && viewBox.length === 4 && viewBox[2]! > 0 && viewBox[3]! > 0) return { width: viewBox[2], height: viewBox[3] }
      }
    }
  } catch {
    // Unknown/corrupt dimensions are non-fatal; rendering still lets the browser size the image.
  }
  return {}
}

/** Decode a data:image/... URI with a bounded byte payload. */
export function decodeImageDataUri(src: string): ExtractedAsset | undefined {
  const match = /^data:([^;,]+)((?:;[^,]*)?),([\s\S]*)$/i.exec(src.trim())
  if (!match) return undefined
  const mediaType = normalizeImageMediaType(match[1])
  if (!mediaType) return undefined
  const isBase64 = /;base64/i.test(match[2] ?? '')
  let data: Uint8Array
  try {
    if (isBase64) {
      const compact = match[3]!.replace(/\s+/g, '')
      if (Math.floor((compact.length * 3) / 4) > READER_LIMITS.maxAssetBytes) return undefined
      const binary = atob(compact)
      data = new Uint8Array(binary.length)
      for (let i = 0; i < binary.length; i++) data[i] = binary.charCodeAt(i)
    } else {
      const decoded = decodeURIComponent(match[3]!)
      if (decoded.length > READER_LIMITS.maxAssetBytes) return undefined
      data = new TextEncoder().encode(decoded)
    }
  } catch {
    return undefined
  }
  if (data.byteLength === 0 || data.byteLength > READER_LIMITS.maxAssetBytes) return undefined
  return { id: '', mediaType, data, ...imageDimensions(data, mediaType) }
}
