/**
 * Parsing for a single HTTP `Range: bytes=...` request on a stored PDF source.
 * Multi-range, non-byte, malformed, or unsatisfiable headers are rejected so
 * the caller can answer 416 with `Content-Range: bytes * /size`.
 */

export type ByteRange =
  | { ok: true; start: number; end: number; partial: boolean }
  | { ok: false }

const INVALID: ByteRange = { ok: false }

/**
 * Resolve a Range header against a file of `size` bytes. `end` is inclusive.
 * With no header the result is the complete file with `partial: false`.
 */
export function parseByteRange(header: string | null, size: number): ByteRange {
  if (!Number.isSafeInteger(size) || size <= 0) return INVALID
  if (header === null) return { ok: true, start: 0, end: size - 1, partial: false }
  if (header.length === 0 || header.length > 256) return INVALID
  const unit = /^\s*bytes\s*=\s*(.*)$/i.exec(header)
  if (unit === null) return INVALID
  const spec = unit[1]!.trim()
  // Multiple ranges and whitespace inside the range set are not supported.
  if (spec.length === 0 || spec.includes(',') || /\s/.test(spec)) return INVALID
  if (spec.startsWith('-')) {
    const digits = spec.slice(1)
    if (!/^\d+$/.test(digits)) return INVALID
    const suffix = Number(digits)
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return INVALID
    const start = Math.max(0, size - suffix)
    return { ok: true, start, end: size - 1, partial: true }
  }
  const match = /^(\d+)-(\d*)$/.exec(spec)
  if (match === null) return INVALID
  const start = Number(match[1])
  if (!Number.isSafeInteger(start) || start < 0 || start >= size) return INVALID
  if (match[2] === '') {
    return { ok: true, start, end: size - 1, partial: true }
  }
  const requestedEnd = Number(match[2])
  if (!Number.isSafeInteger(requestedEnd) || requestedEnd < start) return INVALID
  return { ok: true, start, end: Math.min(requestedEnd, size - 1), partial: true }
}
