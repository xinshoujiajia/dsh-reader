/**
 * Chat transcript: parsed message cards, tool rows, thinking indicator, empty state with
 * book-grounded suggestion chips, and "stay at the bottom unless the reader scrolled up"
 * auto-scroll behaviour.
 */
import * as React from 'react'
import type { ChatSnapshot } from '../shared/contracts'
import type { Translate } from './locales'
import { compactWhitespace, parseMessages, type ParsedMessage } from './messages'
import { MarkdownText } from './MarkdownText'
import { BrandGlyph, IconBookOpen, IconBolt, IconSparkles, IconWrench } from './icons'

const h = React.createElement
const Fragment = React.Fragment

export interface MessageListProps {
  t: Translate
  chat: ChatSnapshot | null
  hasBook: boolean
  sending: boolean
  /** Incremented by the composer / chips whenever the reader just sent something. */
  scrollSignal: number
  onSuggestion: (text: string) => void
}

function MessageItem({ msg, t }: { msg: ParsedMessage; t: Translate }): React.ReactElement {
  switch (msg.kind) {
    case 'sync': {
      const label = msg.page !== null && msg.total !== null
        ? t('chat.syncTitle', { page: msg.page, total: msg.total })
        : t('chat.syncTitleSimple')
      return (
        <div className="dshr-msg dshr-msg--sync">
          <div className="dshr-sync-card">
            <div className="dshr-sync-head">
              <span className="dshr-sync-icon" aria-hidden="true"><IconBolt size={13} /></span>
              <span className="dshr-sync-title">{label}</span>
            </div>
            <details className="dshr-details">
              <summary>{t('chat.syncDetails')}</summary>
              <pre className="dshr-details-pre">{msg.raw}</pre>
            </details>
          </div>
        </div>
      )
    }
    case 'user':
      return (
        <div className="dshr-msg dshr-msg--user">
          <div className="dshr-bubble dshr-bubble--user">{msg.text}</div>
        </div>
      )
    case 'chat-user':
      return (
        <div className="dshr-msg dshr-msg--user">
          <div className="dshr-bubble dshr-bubble--user">{msg.text}</div>
          <div className="dshr-msg-meta">
            <span className="dshr-msg-tag"><IconBookOpen size={12} />{t('chat.chatTag')}</span>
          </div>
          <details className="dshr-details dshr-details--end">
            <summary>{t('chat.chatDetails')}</summary>
            <pre className="dshr-details-pre">{msg.raw}</pre>
          </details>
        </div>
      )
    case 'assistant':
      return (
        <div className={msg.pending ? 'dshr-msg dshr-msg--assistant is-pending' : 'dshr-msg dshr-msg--assistant'}>
          <span className="dshr-avatar" aria-hidden="true"><IconSparkles size={13} /></span>
          <div className="dshr-bubble dshr-bubble--assistant"><MarkdownText text={msg.text} /></div>
        </div>
      )
    case 'tool': {
      const summary = compactWhitespace(msg.text) || t('chat.toolEmpty')
      return (
        <div className={msg.isError ? 'dshr-tool is-error' : 'dshr-tool'} title={`${msg.toolName}\n${msg.text}`}>
          <span className="dshr-tool-icon" aria-hidden="true"><IconWrench size={13} /></span>
          <span className="dshr-tool-name">{msg.toolName}</span>
          <span className="dshr-tool-text">{summary}</span>
        </div>
      )
    }
    case 'system':
    default:
      return (
        <div className="dshr-msg dshr-msg--system">
          <span className="dshr-system-text">{msg.text}</span>
        </div>
      )
  }
}

function ThinkingIndicator({ t }: { t: Translate }): React.ReactElement {
  return (
    <div className="dshr-thinking" role="status" aria-live="polite">
      <span className="dshr-avatar dshr-avatar--pulse" aria-hidden="true"><IconSparkles size={13} /></span>
      <span className="dshr-thinking-text">{t('chat.thinking')}</span>
      <span className="dshr-dots" aria-hidden="true"><i /><i /><i /></span>
    </div>
  )
}

function ChatEmpty({ t, hasBook, unbound, sending, onSuggestion }: {
  t: Translate
  hasBook: boolean
  unbound: boolean
  sending: boolean
  onSuggestion: (text: string) => void
}): React.ReactElement {
  const suggestions = [
    t('chat.suggest.summarizePage'),
    t('chat.suggest.explainPage'),
    t('chat.suggest.summarizeChapter'),
  ]
  return (
    <div className="dshr-chat-empty">
      <div className="dshr-chat-empty-art" aria-hidden="true">
        <span className="dshr-chat-empty-ring" />
        <span className="dshr-chat-empty-book"><BrandGlyph size={34} strokeWidth={1.5} /></span>
        <span className="dshr-chat-empty-spark"><IconSparkles size={16} /></span>
      </div>
      <h3 className="dshr-chat-empty-title">{t('chat.emptyTitle')}</h3>
      <p className="dshr-chat-empty-desc">{hasBook ? (unbound ? t('chat.emptyDescUnbound') : t('chat.emptyDesc')) : t('chat.emptyNoBook')}</p>
      {hasBook ? (
        <div className="dshr-chips" role="group" aria-label={t('chat.emptyTitle')}>
          {suggestions.map(label => (
            <button
              key={label}
              type="button"
              className="dshr-chip"
              onClick={() => onSuggestion(label)}
              disabled={sending}
            >
              <IconSparkles size={13} />
              <span>{label}</span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  )
}

export function MessageList({ t, chat, hasBook, sending, scrollSignal, onSuggestion }: MessageListProps): React.ReactElement {
  const listRef = React.useRef<HTMLDivElement | null>(null)
  const stickRef = React.useRef(true)
  const signalRef = React.useRef(scrollSignal)
  const lastRawIdRef = React.useRef<string | undefined>(undefined)
  const autoScrollRef = React.useRef(false)
  const autoScrollTimerRef = React.useRef<number | undefined>(undefined)

  const rawMessages = chat?.messages
  const parsed = React.useMemo(() => parseMessages(rawMessages ?? []), [rawMessages])
  const running = chat?.running === true
  const sessionId = chat?.sessionId ?? ''
  const lastRaw = rawMessages && rawMessages.length > 0 ? rawMessages[rawMessages.length - 1] : undefined
  const lastDisplay = parsed.length > 0 ? parsed[parsed.length - 1] : undefined
  const lastLength = lastRaw ? lastRaw.text.length : 0

  const scrollToBottom = React.useCallback((): void => {
    const el = listRef.current
    if (!el) return
    // Programmatic scrolling fires onScroll too; do not let an intermediate frame
    // mistake it for the reader scrolling away and turn off auto-follow.
    autoScrollRef.current = true
    try {
      el.scrollTo({ top: el.scrollHeight, behavior: 'auto' })
    } catch {
      el.scrollTop = el.scrollHeight
    }
    if (autoScrollTimerRef.current !== undefined) window.clearTimeout(autoScrollTimerRef.current)
    autoScrollTimerRef.current = window.setTimeout(() => { autoScrollRef.current = false }, 180)
  }, [])

  React.useEffect(() => () => {
    if (autoScrollTimerRef.current !== undefined) window.clearTimeout(autoScrollTimerRef.current)
  }, [])

  // A different session (or first mount) always starts at the newest message.
  React.useLayoutEffect(() => {
    stickRef.current = true
    scrollToBottom()
  }, [sessionId, scrollToBottom])

  // The reader just sent something / tapped a suggestion: follow the conversation again.
  React.useEffect(() => {
    if (signalRef.current === scrollSignal) return
    signalRef.current = scrollSignal
    stickRef.current = true
    scrollToBottom()
  }, [scrollSignal, scrollToBottom])

  // New or updated messages, the thinking indicator and errors: only follow when stuck to bottom.
  React.useEffect(() => {
    // A newly arrived user/sync message is an explicit new turn (often sent automatically
    // because the reader turned a page), so bring it into view even if earlier history
    // was being read. Assistant replies and status ticks still respect a scrolled-up reader.
    const newestId = lastRaw?.id
    const isNewest = newestId !== lastRawIdRef.current
    lastRawIdRef.current = newestId
    const force = isNewest && lastRaw?.role === 'user'
    if (force) stickRef.current = true
    if (!stickRef.current) return
    const raf = window.requestAnimationFrame(() => { scrollToBottom() })
    return () => { window.cancelAnimationFrame(raf) }
  }, [parsed.length, lastRaw?.id, lastRaw?.role, lastLength, lastRaw?.pending, lastDisplay?.kind, running, chat?.error, sending, scrollToBottom])

  const handleScroll = (): void => {
    const el = listRef.current
    if (!el) return
    if (autoScrollRef.current) return
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight
    stickRef.current = distance < 96
  }

  if (chat === null) {
    return (
      <div className="dshr-chat-scroll" ref={listRef}>
        <div className="dshr-skeleton-msgs" aria-hidden="true">
          <span className="dshr-skel dshr-skel--bubble is-left" /><span className="dshr-skel dshr-skel--bubble is-right" />
          <span className="dshr-skel dshr-skel--bubble is-left is-tall" />
        </div>
      </div>
    )
  }

  const empty = parsed.length === 0 && !running
  return (
    <div
      className="dshr-chat-scroll"
      ref={listRef}
      onScroll={handleScroll}
      role="log"
      aria-label={t('chat.title')}
      aria-live="polite"
      aria-relevant="additions text"
      tabIndex={0}
    >
      {chat.error ? (
        <div className="dshr-chat-error" role="alert">{chat.error}</div>
      ) : null}
      {empty ? (
        <ChatEmpty t={t} hasBook={hasBook} unbound={chat.sessionId === null} sending={sending} onSuggestion={onSuggestion} />
      ) : (
        <div className="dshr-msgs">
          {parsed.map(msg => <MessageItem key={msg.id} msg={msg} t={t} />)}
          {running ? <ThinkingIndicator t={t} /> : null}
        </div>
      )}
    </div>
  )
}
