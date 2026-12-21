/**
 * Pure display parsing for chat messages written by the Host.
 * Sync prompts and context-carrying user prompts are real session messages; the
 * sidebar presents them as compact cards and keeps the full raw text in <details>.
 */
import {
  TITLE_PREFIX_CHAT,
  TITLE_PREFIX_SYNC,
  TITLE_PREFIX_USER,
  type ChatMessage,
  type ChatSessionSummary,
  type SyncRecord,
} from '../shared/contracts'
import type { ReaderKey, Translate } from './locales'

interface ParsedBase {
  id: string
  seq: number
  time: number
  raw: string
}

export interface ParsedSyncMessage extends ParsedBase {
  kind: 'sync'
  page: number | null
  total: number | null
}

export interface ParsedChatUserMessage extends ParsedBase {
  kind: 'chat-user'
  /** User-authored body without the context envelope. */
  text: string
}

export interface ParsedUserMessage extends ParsedBase {
  kind: 'user'
  text: string
}

export interface ParsedAssistantMessage extends ParsedBase {
  kind: 'assistant'
  text: string
  pending: boolean
}

export interface ParsedToolMessage extends ParsedBase {
  kind: 'tool'
  toolName: string
  text: string
  isError: boolean
}

export interface ParsedSystemMessage extends ParsedBase {
  kind: 'system'
  text: string
}

export type ParsedMessage =
  | ParsedSyncMessage
  | ParsedChatUserMessage
  | ParsedUserMessage
  | ParsedAssistantMessage
  | ParsedToolMessage
  | ParsedSystemMessage

export interface SyncPages {
  page: number | null
  total: number | null
}

/** Extract "第 N / M 页" from a Host sync prompt; either number is null when absent. */
export function extractSyncPages(text: string): SyncPages {
  const match = /第\s*(\d+)\s*\/\s*(\d+)\s*页/.exec(text)
  if (!match) return { page: null, total: null }
  const page = Number(match[1])
  const total = Number(match[2])
  return {
    page: Number.isFinite(page) ? page : null,
    total: Number.isFinite(total) ? total : null,
  }
}

/** Parse one raw session message into its sidebar presentation shape. */
export function parseMessage(message: ChatMessage): ParsedMessage {
  const base: ParsedBase = { id: message.id, seq: message.seq, time: message.time, raw: message.text }
  if (message.role === 'user') {
    // Sync prompts may open with a natural-language line; the marker can be on a later line.
    if (message.text.includes(TITLE_PREFIX_SYNC)) {
      const { page, total } = extractSyncPages(message.text)
      return { ...base, kind: 'sync', page, total }
    }
    // Context-carrying prompts. Current Host format puts the user's body first, followed
    // by a blank line and the 【阅读上下文】 block. Legacy logs start with the context
    // block and wrap the body after 【用户】; keep showing those correctly too.
    if (message.text.includes(TITLE_PREFIX_CHAT)) {
      const marker = message.text.indexOf(TITLE_PREFIX_USER)
      const chatAt = message.text.indexOf(TITLE_PREFIX_CHAT)
      let body: string
      if (marker >= 0) body = message.text.slice(marker + TITLE_PREFIX_USER.length).trim()
      else if (chatAt === 0) body = message.text.slice(TITLE_PREFIX_CHAT.length).trim()
      else body = message.text.slice(0, chatAt).trim()
      if (!body) body = message.text.trim()
      return { ...base, kind: 'chat-user', text: body }
    }
    return { ...base, kind: 'user', text: message.text }
  }
  if (message.role === 'assistant') {
    return { ...base, kind: 'assistant', text: message.text, pending: message.pending === true }
  }
  if (message.role === 'tool') {
    const toolName = (message.toolName ?? '').trim() || 'tool'
    return { ...base, kind: 'tool', toolName, text: message.text, isError: message.isError === true }
  }
  return { ...base, kind: 'system', text: message.text }
}

/**
 * Parse a whole transcript for display. Empty assistant placeholders (live streaming
 * before any token arrives) are dropped because the animated thinking indicator already
 * represents them; every other message is kept so no content silently disappears.
 */
export function parseMessages(messages: readonly ChatMessage[]): ParsedMessage[] {
  const result: ParsedMessage[] = []
  for (const message of messages) {
    const parsed = parseMessage(message)
    if (parsed.kind === 'assistant' && parsed.text.trim() === '') continue
    if (parsed.kind === 'system' && parsed.text.trim() === '') continue
    result.push(parsed)
  }
  return result
}

/** Collapse whitespace for a one-line tool summary. */
export function compactWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/** Collapse whitespace for a two-line quote preview. */
export function summarizeQuote(quote: string): string {
  return compactWhitespace(quote)
}

/** A non-empty, single-line session title. */
export function sessionDisplayTitle(title: string | null | undefined, fallback: string): string {
  const clean = compactWhitespace(title ?? '')
  return clean || fallback
}

/**
 * Titles that already announce their own position (Chinese chapter markers, front/back
 * matter, or English chapter words) are shown as-is. Only plain titles get "第 N 章 ·".
 * This avoids eyebrows like "第 1 章 · 前言 · 为什么还要一起读".
 */
const SELF_NUMBERED_TITLE = /^(?:第[\s0-9０-９零〇一二三四五六七八九十百千万两]+[章节回卷部篇集]|序(?:章|言)?|前言|后记|附录|尾声|楔子|引言|导言|结语|Chapter\b|Prologue\b|Epilogue\b|Introduction\b|Preface\b|Appendix\b)/i

/** Build the chapter eyebrow above the reading page without duplicating chapter numbering. */
export function formatChapterEyebrow(chapterNumber: number, title: string | null | undefined, t: Translate): string {
  const clean = compactWhitespace(title ?? '')
  if (!clean) return t('reader.chapter', { n: chapterNumber })
  if (SELF_NUMBERED_TITLE.test(clean)) return clean
  return t('reader.chapterEyebrow', { n: chapterNumber, title: clean })
}

/** Option label for the session dropdown: title plus an optional " · running" suffix. */
export function sessionOptionLabel(
  session: Pick<ChatSessionSummary, 'title' | 'running'>,
  runningSuffix: string,
  fallbackTitle: string,
): string {
  return `${sessionDisplayTitle(session.title, fallbackTitle)}${session.running ? runningSuffix : ''}`
}

/** Short, monospace-friendly session id (full id stays available in the title attribute). */
export function shortSessionId(id: string): string {
  const clean = id.trim()
  if (clean.length <= 10) return clean
  return `${clean.slice(0, 8)}…`
}

/** Locale keys for the two-mode segmented control. */
export function modeCopyKeys(mode: 'silent' | 'sync'): { labelKey: ReaderKey; descriptionKey: ReaderKey } {
  return mode === 'sync'
    ? { labelKey: 'chat.modeSync', descriptionKey: 'chat.modeSyncDesc' }
    : { labelKey: 'chat.modeSilent', descriptionKey: 'chat.modeSilentDesc' }
}

export interface SyncStatusCopy {
  key: ReaderKey
  params: Record<string, string | number>
}

/** Locale key + params for the tiny last-sync status line. */
export function syncStatusCopy(lastSync: SyncRecord | null): SyncStatusCopy | null {
  if (!lastSync) return null
  const page = lastSync.pageIndex + 1
  if (lastSync.status === 'sent') return { key: 'chat.lastSyncSent', params: { page } }
  const message = compactWhitespace(lastSync.message ?? '')
  if (message) return { key: 'chat.lastSyncFailedDetail', params: { page, message } }
  return { key: 'chat.lastSyncFailed', params: { page } }
}
