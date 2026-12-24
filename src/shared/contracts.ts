/**
 * Shared contracts between the pure reader core, the DSH Host half and the browser UI.
 * These types contain no runtime dependencies so every layer can import them.
 */

export type BookFormat = 'epub' | 'markdown' | 'pdf'
export type BlockType = 'heading' | 'paragraph' | 'quote' | 'list-item' | 'code' | 'image' | 'math' | 'table'

export type InlineMark = 'strong' | 'emphasis' | 'code' | 'del' | 'sup' | 'sub' | 'link'

/** Serializable MathML tree rendered directly as React elements on the client. */
export interface MathTreeNode {
  type: string
  attrs?: Record<string, string>
  style?: Record<string, string>
  className?: string
  children?: MathTreeChild[]
}
export type MathTreeChild = MathTreeNode | string

export interface MathSpec {
  /** TeX is converted to MathML on the client; stored MathML is already sanitized. */
  format: 'tex' | 'mathml'
  source: string
  display: boolean
  tree?: MathTreeNode
}

export interface ImageSpec {
  assetId: string
  alt: string
  title?: string
  width?: number
  height?: number
}

export interface InlineText {
  type: 'text'
  text: string
  /** Inline styles applied to this text run. */
  marks?: InlineMark[]
  /** Destination shown as a title for non-navigating links. */
  href?: string
}

export interface InlineMath {
  type: 'math'
  math: MathSpec
  /** Plain-text projection included in Chapter.text for search/tools. */
  text: string
}

export interface InlineImage {
  type: 'image'
  image: ImageSpec
  /** Plain-text projection included in Chapter.text for search/tools. */
  text: string
}

export type InlineNode = InlineText | InlineMath | InlineImage

export interface TableSpec {
  rows: string[][]
  /** Leading rows rendered as header cells (0 when no header was identified). */
  headerRows: number
}

export interface ListSpec {
  ordered: boolean
  /** One-based nesting depth. */
  depth: number
  /** Display marker supplied by the parser (e.g. "1." or "•"). */
  marker?: string
}

export interface BookAsset {
  id: string
  mediaType: string
  bytes: number
  width?: number
  height?: number
  sha256?: string
}

export interface ChapterBlock {
  /** Zero-based index inside the owning chapter. */
  index: number
  type: BlockType
  text: string
  /** Heading level (1-6) when `type === 'heading'`. */
  level?: number
  /** Rich text runs for textual blocks; their text concatenation equals `text`. */
  inline?: InlineNode[]
  /** Display formula metadata when `type === 'math'`. */
  math?: MathSpec
  /** Image metadata when `type === 'image'`. */
  image?: ImageSpec
  /** Structured table metadata when `type === 'table'`. */
  table?: TableSpec
  /** List item presentation metadata when `type === 'list-item'`. */
  list?: ListSpec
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

/** One bookmark entry extracted from a PDF outline. The reader never stores link URLs or actions. */
export interface PdfOutlineEntry {
  /** Whitespace-normalized, length-capped bookmark title. */
  title: string
  /** One-based nesting depth (top-level bookmarks are level 1). */
  level: number
  /** Zero-based target page index, or -1 when the destination cannot be resolved to a page. */
  pageIndex: number
}

/** Fixed-layout PDF metadata persisted on a Book; raw PDF bytes live beside the JSON in the store. */
export interface PdfMetadata {
  pageCount: number
  outline: PdfOutlineEntry[]
  /** True when outline extraction stopped at the configured entry/depth limit. */
  outlineTruncated?: boolean
}

export type PdfPageImageMediaType = 'image/jpeg' | 'image/png'

/**
 * One rendered PDF page image attached to a PDF chat or sync prompt.
 * `data` is raw base64 (no `data:` prefix); the reader renders the page itself
 * from the PDF document rather than capturing the UI.
 */
export interface PdfPageImage {
  mediaType: PdfPageImageMediaType
  data: string
  /** Optional safe attachment file name (no path separators). */
  name?: string
  width?: number
  height?: number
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
  /** Image assets extracted from the imported source (binary bytes live in the store). */
  assets?: BookAsset[]
  /** Present on `format === 'pdf'` books; such books have no text chapters or text pages. */
  pdf?: PdfMetadata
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

/** The five preset highlight colors. Stored on highlights; quotes never carry a color. */
export const HIGHLIGHT_COLORS = ['yellow', 'green', 'blue', 'pink', 'purple'] as const
export type HighlightColor = (typeof HIGHLIGHT_COLORS)[number]
export const DEFAULT_HIGHLIGHT_COLOR: HighlightColor = 'yellow'

/** A durable, position-addressed excerpt. Quotes are pending sidebar references; highlights live in the book. */
export interface ReadingReference extends ResolvedRange {
  id: string
  kind: ReferenceKind
  createdAt: number
  /** Present on highlights; older saved highlights are normalized to the default yellow. */
  color?: HighlightColor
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
export const READER_ASSET_PATH = '/api/reader.asset'
/** Exact GET/HEAD route serving a stored PDF source with byte-range support (`?bookId=`). */
export const READER_PDF_PATH = '/api/reader.pdf'
/** Exact GET/HEAD route serving PDF.js static resources (`?path=<allowlisted relative path>`). */
export const READER_PDFJS_PATH = '/api/reader.pdfjs'
/** Exact POST route streaming one PDF upload (`?filename=...`). */
export const READER_IMPORT_PDF_PATH = '/api/reader.import-pdf'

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
    req: { pageIndex: number; reason: PageTurnReason; pageImage?: PdfPageImage }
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
    req: { bookId?: string; chapterIndex: number; start: number; end: number; color?: HighlightColor }
    res: { highlight: ReadingReference; snapshot: ReaderSnapshot }
  }
  setHighlightColor: {
    req: { id: string; color: HighlightColor }
    res: { highlight: ReadingReference; snapshot: ReaderSnapshot }
  }
  removeHighlight: {
    req: { id: string }
    res: { snapshot: ReaderSnapshot }
  }
  sendMessage: {
    req: { text: string; referenceIds?: string[]; pageImage?: PdfPageImage }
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
  maxAssetBytes: 16 * 1024 * 1024,
  maxBookAssetBytes: 64 * 1024 * 1024,
  maxMathChars: 4000,
  /** Decoded byte cap for one rendered PDF page image sent as a chat attachment. */
  maxPageImageBytes: 16 * 1024 * 1024,
  maxPageImageNameChars: 120,
} as const

/** Bounded PDF metadata extraction. These are metadata quality limits, never a file-size cap. */
export const PDF_LIMITS = {
  maxOutlineEntries: 2000,
  maxOutlineDepth: 10,
  maxOutlineTitleChars: 300,
  maxTitleChars: 500,
  maxAuthorChars: 300,
} as const
