/** Error type carrying a stable RPC / tool error code. */
export class ReaderServiceError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'ReaderServiceError'
    this.code = code
  }
}

export function isReaderServiceError(error: unknown): error is ReaderServiceError {
  return error instanceof ReaderServiceError
}

/** Convert any thrown value into the wire error shape. */
export function errorShape(error: unknown, fallbackCode = 'internal-error'): { code: string; message: string } {
  if (error instanceof ReaderServiceError) return { code: error.code, message: error.message }
  if (error instanceof Error) {
    const rawCode = (error as unknown as { code?: unknown }).code
    const code = typeof rawCode === 'string' ? rawCode : fallbackCode
    return { code, message: error.message || error.name }
  }
  if (typeof error === 'object' && error !== null) {
    const record = error as { code?: unknown; message?: unknown }
    return {
      code: typeof record.code === 'string' && record.code.length > 0 ? record.code : fallbackCode,
      message: typeof record.message === 'string' && record.message.length > 0 ? record.message : String(error),
    }
  }
  return { code: fallbackCode, message: String(error) }
}
