/**
 * Shared contracts between the pure reader core, the DSH Host half and the browser UI.
 * These types contain no runtime dependencies so every layer can import them.
 */

export type BookFormat = 'epub' | 'markdown'
export type BlockType = 'heading' | 'paragraph' | 'quote' | 'list-item' | 'code'

export interface ChapterBlock {
  /** Zero-based index inside the owning chapter. */
  index: number
  type: BlockType
  text: string
  /** Heading level (1-6) when `type === 'heading'`. */
  level?: number
}

export interface Chapter {
  index: number
  id: string
  title: string
  /** Original EPUB href or markdown source name. */
  href: string
  /** Canonical plain text: block texts joined with "\n\n". Character offsets refer to this string (UTF-16 code units). */
  text: string
  blocks: ChapterBlock[]
}

export interface TocEntry {
  id: string
  title: string
  /** One-based nesting depth. */
  level: number
  chapterIndex: number
  /** Character offset in the chapter's canonical text. */
  offset: number
  /** Global page index containing the target location. */
  pageIndex: number
  /** Optional fragment / heading anchor from the source document. */
  anchor?: string
}

export interface PageSegment {
  blockIndex: number
  /** Start offset relative to the owning block's text. */
  start: number
  /** End offset relative to the owning block's text (exclusive). */
  end: number
  /** Absolute UTF-16 offset in chapter.text where this segment starts. */
  chapterOffset: number
}

export interface Page {
  /** Global, zero-based page index across the whole book. */
  index: number
  chapterIndex: number
  /** Zero-based page index inside the owning chapter. */
  chapterPageIndex: number
  segments: PageSegment[]
  /** UTF-16 offsets into chapter.text. */
  startOffset: number
  endOffset: number
  /** Exactly chapter.text.slice(startOffset, endOffset). */
  text: string
}

export interface Book {
  schemaVersion: 1
  id: string
  title: string
  author?: string
  format: BookFormat
  sourceName: string
  addedAt: number
  chapters: Chapter[]
  toc: TocEntry[]
  pages: Page[]
  /** Total UTF-16 length of all chapter plain texts. */
  totalChars: number
}

export interface BookSummary {
  id: string
  title: string
  author?: string
  format: BookFormat
  sourceName: string
  addedAt: number
  chapterCount: number
  pageCount: number
  totalChars: number
}

export interface TextRange {
  bookId: string
  chapterIndex: number
  /** Inclusive UTF-16 offset in chapter.text. */
  start: number
  /** Exclusive UTF-16 offset in chapter.text. */
  end: number
}

/** Information derived from a validated range inside a stored book. */
export interface ResolvedRange extends TextRange {
  chapterTitle: string
  pageIndex: number
  quote: string
  before: string
  after: string
}

export type ReferenceKind = 'quote' | 'highlight'

/** A durable, position-addressed excerpt. Quotes are pending sidebar references; highlights live in the book. */
export interface ReadingReference extends ResolvedRange {
  id: string
  kind: ReferenceKind
  createdAt: number
}

export type ReadingMode = 'silent' | 'sync'

export interface SyncRecord {
  pageIndex: number
  at: number
  status: 'sent' | 'failed'
  message?: string
}

export interface ReaderSnapshot {
  revision: number
  activeBookId: string | null
  books: BookSummary[]
  pageIndex: number
  pageCount: number
  chapterIndex: number | null
  chapterTitle: string
  /** Whole-book fraction in [0, 1]; 0 while no book is open. */
  progress: number
  mode: ReadingMode
  sessionId: string | null
  pendingReferences: ReadingReference[]
  highlights: ReadingReference[]
  lastSync: SyncRecord | null
}

export interface ChatMessage {
  id: string
  seq: number
  role: 'user' | 'assistant' | 'tool' | 'system'
  text: string
  time: number
  toolName?: string
  isError?: boolean
  /** True for a live/in-flight assistant placeholder, never persisted in the session log. */
  pending?: boolean
}

export interface ChatSessionSummary {
  id: string
  title: string
  running: boolean
  updatedAt: number
  blank: boolean
}

export interface ChatSnapshot {
  sessionId: string | null
  title: string
  running: boolean
  messages: ChatMessage[]
  error?: string
}

export const TITLE_PREFIX_CHAT = '【阅读上下文】'
export const TITLE_PREFIX_SYNC = '[DSH Reader Sync]'
export const TITLE_PREFIX_USER = '【用户】'

/** DSH's shared authenticated fetch channel. The Host half registers this exact path. */
export const READER_RPC_PATH = '/api/reader.rpc'

export type PageTurnReason = 'next' | 'prev' | 'jump'

export interface RpcMethods {
  bootstrap: {
    req: Record<string, never>
    res: { snapshot: ReaderSnapshot; chat: ChatSnapshot; sessions: ChatSessionSummary[] }
  }
  getState: {
    req: { withChat?: boolean }
    res: { snapshot: ReaderSnapshot; chat?: ChatSnapshot }
  }
  listSessions: {
    req: Record<string, never>
    res: { sessions: ChatSessionSummary[] }
  }
  bindSession: {
    req: { sessionId: string | null }
    res: { snapshot: ReaderSnapshot; chat: ChatSnapshot }
  }
  createSession: {
    req: Record<string, never>
    res: { snapshot: ReaderSnapshot; chat: ChatSnapshot; sessions: ChatSessionSummary[] }
  }
  importBook: {
    req: { filename: string; dataBase64: string }
    res: { book: BookSummary; snapshot: ReaderSnapshot }
  }
  deleteBook: {
    req: { bookId: string }
    res: { snapshot: ReaderSnapshot }
  }
  getBook: {
    req: { bookId?: string }
    res: { book: Book }
  }
  openBook: {
    req: { bookId: string }
    res: { snapshot: ReaderSnapshot }
  }
  page: {
    req: { pageIndex: number; reason: PageTurnReason }
    res: { snapshot: ReaderSnapshot }
  }
  setMode: {
    req: { mode: ReadingMode }
    res: { snapshot: ReaderSnapshot }
  }
  addReference: {
    req: { bookId?: string; chapterIndex: number; start: number; end: number }
    res: { reference: ReadingReference; snapshot: ReaderSnapshot }
  }
  removeReference: {
    req: { id: string }
    res: { snapshot: ReaderSnapshot }
  }
  clearReferences: {
    req: Record<string, never>
    res: { snapshot: ReaderSnapshot }
  }
  addHighlight: {
    req: { bookId?: string; chapterIndex: number; start: number; end: number }
    res: { highlight: ReadingReference; snapshot: ReaderSnapshot }
  }
  removeHighlight: {
    req: { id: string }
    res: { snapshot: ReaderSnapshot }
  }
  sendMessage: {
    req: { text: string; referenceIds?: string[] }
    res: { snapshot: ReaderSnapshot; chat: ChatSnapshot; sent: boolean }
  }
  cancelTurn: {
    req: Record<string, never>
    res: { snapshot: ReaderSnapshot; cancelled: boolean }
  }
}

export type RpcOp = keyof RpcMethods

export type RpcRequest = {
  [K in RpcOp]: { op: K } & RpcMethods[K]['req']
}[RpcOp]

export interface RpcErrorShape {
  code: string
  message: string
}

export type RpcResponse<T = unknown> =
  | { ok: true; value: T }
  | { ok: false; error: RpcErrorShape }

/** Bounded calls shared by host RPCs and agent tools. */
export const READER_LIMITS = {
  maxImportBytes: 64 * 1024 * 1024,
  maxMessageChars: 16000,
  defaultReadChars: 6000,
  maxReadChars: 20000,
  defaultContextChars: 220,
  maxContextChars: 1200,
  maxSearchResults: 30,
  maxReferenceChars: 6000,
} as const

