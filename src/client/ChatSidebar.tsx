/**
 * Right-hand AI reading sidebar: real DSH session binding, mode switch, live transcript,
 * pending position-addressed quotes and the composer. It owns only ephemeral composer
 * text; everything else comes from Host snapshots and is updated by ReaderApp.
 */
import * as React from 'react'
import type {
  ChatSessionSummary,
  ChatSnapshot,
  ReaderSnapshot,
  ReadingMode,
} from '../shared/contracts'
import type { Translate } from './locales'
import {
  modeCopyKeys,
  sessionDisplayTitle,
  sessionOptionLabel,
  shortSessionId,
  summarizeQuote,
  syncStatusCopy,
} from './messages'
import { MessageList } from './MessageList'
import {
  IconBolt,
  IconChevronDown,
  IconExternalLink,
  IconMoon,
  IconPlus,
  IconQuote,
  IconRefresh,
  IconSend,
  IconSparkles,
  IconStop,
  IconX,
  Spinner,
} from './icons'

const h = React.createElement
const Fragment = React.Fragment

const TEXTAREA_MAX_HEIGHT = 116

export interface ChatSidebarProps {
  t: Translate
  /** True while the sidebar is shown as an overlay drawer on narrow screens. */
  open: boolean
  snapshot: ReaderSnapshot | null
  chat: ChatSnapshot | null
  sessions: readonly ChatSessionSummary[]
  sessionsLoading: boolean
  hasBook: boolean
  modeBusy: boolean
  bindBusy: boolean
  creating: boolean
  sending: boolean
  cancelling: boolean
  refsBusy: boolean
  /** Incremented by the reader after a quote succeeds, so the composer takes focus and the drawer opens. */
  focusSignal: number
  onRefreshSessions: (manual: boolean) => void
  onBind: (sessionId: string | null) => void
  onCreateSession: () => void
  onOpenInDsh: (sessionId: string) => void
  onSetMode: (mode: ReadingMode) => void
  onSend: (text: string) => Promise<boolean>
  onCancel: () => void
  onRemoveReference: (id: string) => void
  onClearReferences: () => void
  onCloseDrawer: () => void
}

export function ChatSidebar(props: ChatSidebarProps): React.ReactElement {
  const {
    t, open, snapshot, chat, sessions, sessionsLoading, hasBook,
    modeBusy, bindBusy, creating, sending, cancelling, refsBusy, focusSignal,
    onRefreshSessions, onBind, onCreateSession, onOpenInDsh, onSetMode,
    onSend, onCancel, onRemoveReference, onClearReferences, onCloseDrawer,
  } = props

  const [text, setText] = React.useState('')
  const [scrollSignal, setScrollSignal] = React.useState(0)
  const taRef = React.useRef<HTMLTextAreaElement | null>(null)
  const composingRef = React.useRef(false)
  const submittingRef = React.useRef(false)
  const textValueRef = React.useRef(text)
  textValueRef.current = text

  // After "Quote", move keyboard focus to the composer: Space/PageDown then type instead of turning the page.
  React.useEffect(() => {
    if (focusSignal <= 0) return
    const el = taRef.current
    if (!el) return
    try { el.focus({ preventScroll: false }) } catch { el.focus() }
  }, [focusSignal])

  // Auto-grow the composer between one and five lines.
  React.useLayoutEffect(() => {
    const el = taRef.current
    if (!el) return
    el.style.height = 'auto'
    const next = Math.min(el.scrollHeight, TEXTAREA_MAX_HEIGHT)
    el.style.height = `${Math.max(next, 22)}px`
    el.style.overflowY = el.scrollHeight > TEXTAREA_MAX_HEIGHT ? 'auto' : 'hidden'
  }, [text])

  const submitText = async (value: string, fromComposer: boolean): Promise<boolean> => {
    if (!value.trim() || submittingRef.current) return false
    submittingRef.current = true
    if (fromComposer) setText('')
    setScrollSignal(n => n + 1)
    let ok = false
    try {
      ok = await onSend(value)
    } finally {
      submittingRef.current = false
    }
    // Failed send: put the text back unless the reader already started typing something new.
    if (!ok && fromComposer) setText(previous => (previous.length > 0 ? previous : value))
    return ok
  }

  const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key !== 'Enter' || event.shiftKey) return
    if (composingRef.current || event.nativeEvent.isComposing || event.keyCode === 229) return
    event.preventDefault()
    if (sending) return
    void submitText(textValueRef.current, true)
  }

  const currentId = snapshot?.sessionId ?? ''
  const mode: ReadingMode = snapshot?.mode ?? 'silent'
  const bound = currentId.length > 0
  // Sync has no recipient while unbound. Showing it as active would promise sends that cannot happen.
  const effectiveMode: ReadingMode = bound ? mode : 'silent'
  const modeCopy = modeCopyKeys(effectiveMode)
  const pending = snapshot?.pendingReferences ?? []
  const syncCopy = syncStatusCopy(snapshot?.lastSync ?? null)
  const syncText = syncCopy ? t(syncCopy.key, syncCopy.params) : null
  const running = chat?.running === true
  const binding = bindBusy || creating || snapshot === null
  const boundTitle = sessionDisplayTitle(chat?.title, currentId ? t('chat.sessionFallback') : t('chat.sessionUnboundTitle'))
  const titleAttr = currentId ? `${boundTitle} · ${currentId}` : boundTitle

  const options = React.useMemo<ChatSessionSummary[]>(() => {
    const result: ChatSessionSummary[] = []
    const seen = new Set<string>()
    for (const session of sessions) {
      if (!session.id || seen.has(session.id)) continue
      seen.add(session.id)
      result.push(session)
    }
    if (currentId && !seen.has(currentId)) {
      result.unshift({
        id: currentId,
        title: chat?.title ?? '',
        running: chat?.running ?? false,
        updatedAt: 0,
        blank: false,
      })
    }
    return result
  }, [sessions, currentId, chat?.title, chat?.running])

  const handleSelect = (event: React.ChangeEvent<HTMLSelectElement>): void => {
    const value = event.target.value
    if (value === currentId) return
    onBind(value === '' ? null : value)
  }

  return (
    <aside className={`dshr-chat${open ? ' is-open' : ''}`} aria-label={t('chat.title')}>
      <header className="dshr-chat-head">
        <div className="dshr-chat-title-row">
          <span className="dshr-chat-mark" aria-hidden="true"><IconSparkles size={16} /></span>
          <h2 className="dshr-chat-title">{t('chat.title')}</h2>
          <span className="dshr-chat-session" title={titleAttr}>{boundTitle}</span>
          <button
            type="button"
            className="dshr-icon-btn dshr-chat-close"
            onClick={onCloseDrawer}
            aria-label={t('common.close')}
            title={t('common.close')}
          >
            <IconX size={17} />
          </button>
        </div>

        <div className="dshr-bind-row">
          <div className="dshr-select-wrap">
            <select
              className="dshr-select"
              value={currentId}
              onChange={handleSelect}
              onFocus={() => onRefreshSessions(false)}
              onMouseDown={() => onRefreshSessions(false)}
              disabled={binding}
              aria-label={t('chat.selectLabel')}
            >
              <option value="">{t('chat.unbindOption')}</option>
              {options.map(session => {
                const title = session.id === currentId && !session.title
                  ? shortSessionId(session.id)
                  : t('chat.sessionFallback')
                return (
                  <option key={session.id} value={session.id}>
                    {sessionOptionLabel(session, t('chat.optionRunning'), title)}
                  </option>
                )
              })}
            </select>
            <span className="dshr-select-chevron" aria-hidden="true"><IconChevronDown size={15} /></span>
          </div>
          <button
            type="button"
            className="dshr-icon-btn dshr-icon-btn--boxed"
            onClick={() => onRefreshSessions(true)}
            disabled={sessionsLoading}
            aria-label={t('chat.refresh')}
            title={t('chat.refresh')}
          >
            {sessionsLoading ? <Spinner size={15} /> : <IconRefresh size={16} />}
          </button>
        </div>

        <div className="dshr-bind-actions">
          <button type="button" className="dshr-ghost-btn" onClick={onCreateSession} disabled={binding}>
            <IconPlus size={14} />
            <span>{creating ? t('chat.newSessionBusy') : t('chat.newSession')}</span>
          </button>
          <button
            type="button"
            className="dshr-ghost-btn"
            onClick={() => { if (currentId) onOpenInDsh(currentId) }}
            disabled={!currentId || binding}
            title={t('chat.openInDshTitle')}
          >
            <IconExternalLink size={14} />
            <span>{t('chat.openInDsh')}</span>
          </button>
        </div>

        <div className="dshr-bind-hint">
          <span className={currentId ? 'dshr-status-dot is-on' : 'dshr-status-dot'} aria-hidden="true" />
          <span className="dshr-bind-hint-text" title={currentId ? t('chat.boundHint') : t('chat.unboundHint')}>
            {currentId ? t('chat.boundHint') : t('chat.unboundHint')}
          </span>
        </div>

        <div className="dshr-mode-block">
          <div className="dshr-mode" role="radiogroup" aria-label={t('chat.modeLabel')}>
            <button
              type="button"
              role="radio"
              aria-checked={effectiveMode === 'silent'}
              className={effectiveMode === 'silent' ? 'dshr-mode-btn is-active' : 'dshr-mode-btn'}
              onClick={() => onSetMode('silent')}
              disabled={modeBusy || snapshot === null}
            >
              <IconMoon size={14} />
              <span>{t('chat.modeSilent')}</span>
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={effectiveMode === 'sync'}
              aria-disabled={!bound}
              className={effectiveMode === 'sync' ? 'dshr-mode-btn is-active is-sync' : 'dshr-mode-btn'}
              onClick={() => onSetMode('sync')}
              disabled={modeBusy || snapshot === null || !bound}
              title={bound ? undefined : t('chat.modeNeedsBinding')}
            >
              <IconBolt size={14} />
              <span>{t('chat.modeSync')}</span>
              {effectiveMode === 'sync' ? <span className="dshr-mode-dot" aria-hidden="true" /> : null}
            </button>
          </div>
          <p className={bound ? 'dshr-mode-desc' : 'dshr-mode-desc is-needs-binding'} aria-live="polite">
            {bound ? t(modeCopy.descriptionKey) : t('chat.modeNeedsBinding')}
          </p>
          {syncText ? (
            <p
              className={snapshot?.lastSync?.status === 'failed' ? 'dshr-lastsync is-failed' : 'dshr-lastsync'}
              title={syncText}
            >
              <IconBolt size={12} />
              <span>{syncText}</span>
            </p>
          ) : null}
        </div>
      </header>

      <MessageList
        t={t}
        chat={chat}
        hasBook={hasBook}
        sending={sending}
        scrollSignal={scrollSignal}
        onSuggestion={(suggestion) => { void submitText(suggestion, false) }}
      />

      <footer className="dshr-composer">
        {pending.length > 0 ? (
          <section className="dshr-refs" aria-label={t('refs.title')}>
            <div className="dshr-refs-head">
              <span className="dshr-refs-title">
                <IconQuote size={13} />
                <span>{t('refs.title')}</span>
                <span className="dshr-refs-count">{t('refs.count', { n: pending.length })}</span>
              </span>
              {pending.length > 1 ? (
                <button type="button" className="dshr-linkbtn" onClick={onClearReferences} disabled={refsBusy}>
                  {t('refs.clear')}
                </button>
              ) : null}
            </div>
            <div className="dshr-refs-list">
              {pending.map(ref => (
                <article key={ref.id} className="dshr-ref" title={ref.quote}>
                  <span className="dshr-ref-bar" aria-hidden="true" />
                  <div className="dshr-ref-body">
                    <p className="dshr-ref-quote">{summarizeQuote(ref.quote) || '…'}</p>
                    <p className="dshr-ref-meta">
                      {t('refs.meta', {
                        page: ref.pageIndex + 1,
                        chapter: ref.chapterTitle || '—',
                        start: ref.start,
                        end: ref.end,
                      })}
                    </p>
                  </div>
                  <button
                    type="button"
                    className="dshr-icon-btn dshr-ref-remove"
                    aria-label={t('refs.remove')}
                    title={t('refs.remove')}
                    onClick={() => onRemoveReference(ref.id)}
                    disabled={refsBusy}
                  >
                    <IconX size={14} />
                  </button>
                </article>
              ))}
            </div>
          </section>
        ) : null}

        <div className="dshr-composer-box">
          <textarea
            ref={taRef}
            className="dshr-textarea"
            rows={1}
            value={text}
            placeholder={t('composer.placeholder')}
            aria-label={t('composer.label')}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={handleKeyDown}
            onCompositionStart={() => { composingRef.current = true }}
            onCompositionEnd={() => { composingRef.current = false }}
            spellCheck={false}
          />
          <div className="dshr-composer-row">
            <span className="dshr-composer-bound" title={currentId || undefined}>
              {currentId ? t('chat.boundShort') : t('chat.unboundHint')}
            </span>
            <div className="dshr-composer-btns">
              {running ? (
                <button
                  type="button"
                  className="dshr-stop-btn"
                  onClick={onCancel}
                  disabled={cancelling}
                  title={t('chat.stopTitle')}
                >
                  {cancelling ? <Spinner size={13} /> : <IconStop size={13} />}
                  <span>{cancelling ? t('chat.stopping') : t('chat.stop')}</span>
                </button>
              ) : null}
              <button
                type="button"
                className="dshr-send-btn"
                onClick={() => { void submitText(textValueRef.current, true) }}
                disabled={!text.trim() || sending}
                aria-label={t('composer.send')}
                title={t('composer.send')}
              >
                {sending ? <Spinner size={15} /> : <IconSend size={16} />}
              </button>
            </div>
          </div>
        </div>
        <p className="dshr-composer-hint">{t('composer.hint')}</p>
      </footer>
    </aside>
  )
}
