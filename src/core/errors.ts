/**
 * Error type shared by every pure reader-core entry point.
 * The host maps `ReaderError.code` straight into the RPC error shape.
 */

export type ReaderErrorCode =
  | 'not-found'
  | 'range-invalid'
  | 'chapter-invalid'
  | 'page-invalid'
  | 'location-invalid'
  | 'parse-error'
  | 'unsupported-format'

export class ReaderError extends Error {
  /** Machine readable error code, e.g. `page-invalid` or `parse-error`. */
  code: string

  constructor(code: string, message?: string, options?: { cause?: unknown }) {
    super(message ?? code, options && options.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'ReaderError'
    this.code = code
    Object.setPrototypeOf(this, new.target.prototype)
  }
}
