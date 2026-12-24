/**
 * ReaderApp: the complete in-panel reader. It owns all Host state (bootstrap + 1s
 * polling + local RPC results), book loading/caching, page turns, selection actions,
 * file import and the chat/session commands, and lays out the three-column workspace.
 */
import * as React from 'react'
import { READER_LIMITS } from '../shared/contracts'
import type {
  Book,
  ChatSessionSummary,
  ChatSnapshot,
  HighlightColor,
  PageTurnReason,
  RpcMethods,
  ReaderSnapshot,
  ReadingMode,
} from '../shared/contracts'
import css from './styles.css'
import { isAbortError, rpc, rpcErrorText } from './api'
import { copyTextToClipboard } from './clipboard'
import { dragHasFiles, isActivatableTarget, isTypingTarget } from './dom'
import { arrayBufferToBase64, collectImportableFiles, importErrorText, importPdfFile, importRejectKey, isPdfFilename } from './importing'
import type { Translate } from './locales'
import { nextChat, nextSessions, nextSnapshot } from './state'
import { formatChapterEyebrow } from './messages'
import { mapSelectionToRange, positionFloatingToolbar, type ToolbarPosition } from './selection'
import { mapDomSelectionToChapterRange } from './dom-selection'
import { ReaderPage } from './ReaderPage'
import { PdfReader, type PdfReaderHandle } from './PdfReader'
import {
  activeFormatOfSnapshot,
  buildPdfQuestionRequest,
  buildPdfSyncPageRequest,
  pdfImageErrorText,
} from './pdf-sharing'
import { SelectionToolbar, TOOLBAR_HEIGHT, TOOLBAR_WIDTH, type ActiveSelection } from './SelectionToolbar'
import { HighlightToolbar, HIGHLIGHT_TOOLBAR_HEIGHT, HIGHLIGHT_TOOLBAR_WIDTH } from './HighlightToolbar'
import { LibraryDialog, LibraryHome } from './Library'
import { Toc } from './Toc'
import { ChatSidebar } from './ChatSidebar'
import {
  BrandGlyph,
  IconAlertCircle,
  IconArrowLeft,
  IconArrowRight,
  IconCheck,
  IconInfo,
  IconLibrary,
  IconList,
  IconRefresh,
  IconSparkles,
  IconX,
  Spinner,
} from './icons'

const h = React.createElement
const Fragment = React.Fragment

/** Everything the DSH slot injects into ReaderApp. */
export interface ReaderInjected {
  t: Translate
  localeSubscribe: (listener: () => void) => () => void
  getLocaleId: () => string
  openInDsh: (sessionId: string) => boolean
}

export type ReaderAppProps = ReaderInjected

type ToastKind = 'success' | 'error' | 'info'

interface ToastItem {
  id: number
  kind: ToastKind
  text: string
}

interface ImportState {
  current: number
  total: number
  name: string
}

type AddRangeRequest = RpcMethods['addHighlight']['req']

function ProgressBar({ t, pageIndex, pageCount, disabled, onJump }: {
  t: Translate
  pageIndex: number
  pageCount: number
  disabled: boolean
  onJump: (pageIndex: number) => void
}): React.ReactElement {
  const [dragPage, setDragPage] = React.useState<number | null>(null)
  const draggingRef = React.useRef(false)
  const max = Math.max(0, pageCount - 1)
  const value = Math.max(0, Math.min(dragPage ?? pageIndex, max))
  const percent = max <= 0 ? (pageCount > 0 ? 100 : 0) : (value / max) * 100
  const pageFromClientX = (clientX: number, el: HTMLElement): number => {
    const rect = el.getBoundingClientRect()
    if (rect.width <= 0 || max <= 0) return 0
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width))
    return Math.round(ratio * max)
  }
  return (
    <div
      className={disabled ? 'dshr-progress is-disabled' : 'dshr-progress'}
      role="slider"
      tabIndex={disabled ? -1 : 0}
      aria-label={t('reader.progress')}
      aria-valuemin={0}
      aria-valuemax={max}
      aria-valuenow={value}
      aria-valuetext={t('reader.progressValue', { current: value + 1, total: Math.max(1, pageCount) })}
      aria-disabled={disabled || max <= 0}
      onPointerDown={(event) => {
        if (disabled || max <= 0 || event.button !== 0) return
        event.preventDefault()
        try { event.currentTarget.setPointerCapture(event.pointerId) } catch { /* older engines */ }
        draggingRef.current = true
        setDragPage(pageFromClientX(event.clientX, event.currentTarget))
      }}
      onPointerMove={(event) => {
        if (!draggingRef.current) return
        setDragPage(pageFromClientX(event.clientX, event.currentTarget))
      }}
      onPointerUp={(event) => {
        if (!draggingRef.current) return
        draggingRef.current = false
        const target = pageFromClientX(event.clientX, event.currentTarget)
        setDragPage(null)
        if (target !== pageIndex) onJump(target)
      }}
      onPointerCancel={() => { draggingRef.current = false; setDragPage(null) }}
      onLostPointerCapture={() => { draggingRef.current = false; setDragPage(null) }}
    >
      <span className="dshr-progress-track" aria-hidden="true">
        <span className="dshr-progress-fill" style={{ width: `${percent}%` }} />
      </span>
      <span className="dshr-progress-thumb" style={{ left: `${percent}%` }} aria-hidden="true" />
    </div>
  )
}

const SKELETON_LINES = ['96%', '100%', '92%', '100%', '78%', '', '94%', '100%', '88%', '64%', '', '97%', '90%', '54%']

function ReaderSkeleton({ t }: { t: Translate }): React.ReactElement {
  return (
    <div className="dshr-reader-loading" role="status" aria-live="polite">
      <div className="dshr-paper dshr-paper--skeleton" aria-hidden="true">
        <span className="dshr-skel dshr-skel--eyebrow" />
        {SKELETON_LINES.map((width, index) => (width === ''
          ? <span key={index} className="dshr-skel-gap" />
          : <span key={index} className="dshr-skel dshr-skel--line" style={{ width }} />))}
      </div>
      <p className="dshr-reader-loading-text"><Spinner size={14} /><span>{t('reader.loadingBook')}</span></p>
    </div>
  )
}

export function ReaderApp(props: ReaderAppProps): React.ReactElement {
  const { t, localeSubscribe, getLocaleId, openInDsh } = props
  const subscribeLocale = React.useCallback((onChange: () => void) => localeSubscribe(onChange), [localeSubscribe])
  const activeLocale = React.useSyncExternalStore(subscribeLocale, getLocaleId, getLocaleId)

  // ---------------------------------------------------------------- connection + data
  const [bootAttempt, setBootAttempt] = React.useState(0)
  const [booting, setBooting] = React.useState(true)
  const [bootError, setBootError] = React.useState<string | null>(null)
  const [ready, setReady] = React.useState(false)
  const [snapshot, setSnapshot] = React.useState<ReaderSnapshot | null>(null)
  const [chat, setChat] = React.useState<ChatSnapshot | null>(null)
  const [sessions, setSessions] = React.useState<readonly ChatSessionSummary[]>([])
  const [pollError, setPollError] = React.useState<string | null>(null)

  // book content cache keyed by bookId
  const [book, setBook] = React.useState<Book | null>(null)
  const [bookLoading, setBookLoading] = React.useState(false)
  const [bookError, setBookError] = React.useState<string | null>(null)
  const [bookAttempt, setBookAttempt] = React.useState(0)

  // per-operation busy flags
  const [turning, setTurning] = React.useState(false)
  const [modeBusy, setModeBusy] = React.useState(false)
  const [bindBusy, setBindBusy] = React.useState(false)
  const [creating, setCreating] = React.useState(false)
  const [sessionsLoading, setSessionsLoading] = React.useState(false)
  const [sending, setSending] = React.useState(false)
  const [cancelling, setCancelling] = React.useState(false)
  const [refsBusy, setRefsBusy] = React.useState(false)
  const [openingId, setOpeningId] = React.useState<string | null>(null)
  const [deletingId, setDeletingId] = React.useState<string | null>(null)
  const [importState, setImportState] = React.useState<ImportState | null>(null)

  // overlays + selection + notifications
  const [libraryOpen, setLibraryOpen] = React.useState(false)
  const [tocOpen, setTocOpen] = React.useState(false)
  const [chatOpen, setChatOpen] = React.useState(false)
  const [tocCollapsed, setTocCollapsed] = React.useState(false)
  const [selection, setSelection] = React.useState<ActiveSelection | null>(null)
  const [selectionBusy, setSelectionBusy] = React.useState<'mark' | 'quote' | null>(null)
  const [highlightEditor, setHighlightEditor] = React.useState<{ highlightId: string; position: ToolbarPosition } | null>(null)
  const [highlightBusy, setHighlightBusy] = React.useState(false)
  const [editingPage, setEditingPage] = React.useState(false)
  const [pageDraft, setPageDraft] = React.useState('')
  const [toasts, setToasts] = React.useState<ToastItem[]>([])

  // Layout breakpoints follow the width the DSH main panel actually gives us.
  const [appWidth, setAppWidth] = React.useState<number>(() => (typeof window !== 'undefined' ? window.innerWidth : 1440))

  // DOM refs
  const rootRef = React.useRef<HTMLDivElement | null>(null)
  const pageRef = React.useRef<HTMLDivElement | null>(null)
  const toolbarRef = React.useRef<HTMLDivElement | null>(null)
  const highlightToolbarRef = React.useRef<HTMLDivElement | null>(null)
  const readerScrollRef = React.useRef<HTMLDivElement | null>(null)
  /** Reserved for the AI page-image workflow (step 3): renders the current PDF page off-screen. */
  const pdfViewerRef = React.useRef<PdfReaderHandle | null>(null)
  const importAbortRef = React.useRef<AbortController | null>(null)
  const fileInputRef = React.useRef<HTMLInputElement | null>(null)
  const pageInputRef = React.useRef<HTMLInputElement | null>(null)

  React.useLayoutEffect(() => {
    const el = rootRef.current
    if (!el) return
    const update = (): void => {
      const width = el.getBoundingClientRect().width
      if (width > 0) setAppWidth(prev => (Math.abs(prev - width) < 0.5 ? prev : width))
    }
    update()
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(() => { update() })
      observer.observe(el)
      return () => { observer.disconnect() }
    }
    window.addEventListener('resize', update)
    return () => { window.removeEventListener('resize', update) }
  }, [])

  const narrow = appWidth < 1100
  const compact = appWidth < 860

  // mutable bookkeeping
  const mountedRef = React.useRef(true)
  const stateEpochRef = React.useRef(0)
  const pollInFlightRef = React.useRef(false)
  const pollNowRef = React.useRef<(() => Promise<void>) | null>(null)
  const bookCacheRef = React.useRef<Map<string, Book>>(new Map())
  const inflightRef = React.useRef<Set<AbortController>>(new Set())
  const turningRef = React.useRef(false)
  const selectionBusyRef = React.useRef(false)
  const highlightBusyRef = React.useRef(false)
  const modeBusyRef = React.useRef(false)
  const sessionMutRef = React.useRef(false)
  const sendingRef = React.useRef(false)
  const cancellingRef = React.useRef(false)
  const refsBusyRef = React.useRef(false)
  const openingRef = React.useRef(false)
  const deletingRef = React.useRef(false)
  const importingRef = React.useRef(false)
  const sessionsInFlightRef = React.useRef(false)
  const sessionsLastRef = React.useRef(0)
  const toastSeqRef = React.useRef(0)
  const toastTimersRef = React.useRef<Map<number, number>>(new Map())

  // derived render values
  const activeBookId = snapshot?.activeBookId ?? null
  const activeBook = activeBookId !== null && book !== null && book.id === activeBookId ? book : null
  const activeFormat = activeFormatOfSnapshot(snapshot)
  const page = activeBook && snapshot ? activeBook.pages[snapshot.pageIndex] : undefined
  const chapter = page && activeBook ? activeBook.chapters[page.chapterIndex] : undefined
  const pageIndex = snapshot?.pageIndex ?? 0
  const pageCount = snapshot?.pageCount ?? 0

  // latest-value refs (used by stable listeners and async callbacks)
  const snapshotRef = React.useRef<ReaderSnapshot | null>(null)
  snapshotRef.current = snapshot
  const bookRef = React.useRef<Book | null>(null)
  bookRef.current = activeBook
  const selectionRef = React.useRef<ActiveSelection | null>(null)
  selectionRef.current = selection
  const highlightEditorRef = React.useRef<{ highlightId: string; position: ToolbarPosition } | null>(null)
  highlightEditorRef.current = highlightEditor
  const uiRef = React.useRef({ narrow, compact, tocOpen, chatOpen, libraryOpen })
  uiRef.current = { narrow, compact, tocOpen, chatOpen, libraryOpen }

  // ---------------------------------------------------------------- toasts
  const dismissToast = React.useCallback((id: number) => {
    const timer = toastTimersRef.current.get(id)
    if (timer !== undefined) { window.clearTimeout(timer); toastTimersRef.current.delete(id) }
    setToasts(prev => prev.filter(toast => toast.id !== id))
  }, [])

  const pushToast = React.useCallback((kind: ToastKind, text: string) => {
    toastSeqRef.current += 1
    const id = toastSeqRef.current
    setToasts(prev => [...prev.slice(-3), { id, kind, text }])
    const timer = window.setTimeout(() => {
      toastTimersRef.current.delete(id)
      setToasts(prev => prev.filter(toast => toast.id !== id))
    }, kind === 'error' ? 5600 : 3200)
    toastTimersRef.current.set(id, timer)
  }, [])

  React.useEffect(() => () => {
    for (const timer of toastTimersRef.current.values()) window.clearTimeout(timer)
    toastTimersRef.current.clear()
  }, [])

  // ---------------------------------------------------------------- request helpers
  const newRequest = React.useCallback(() => {
    const controller = new AbortController()
    inflightRef.current.add(controller)
    return {
      signal: controller.signal,
      abort: () => {
        try { controller.abort() } catch { /* already aborted */ }
        inflightRef.current.delete(controller)
      },
      done: () => { inflightRef.current.delete(controller) },
    }
  }, [])

  React.useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      const importController = importAbortRef.current
      importAbortRef.current = null
      if (importController) { try { importController.abort() } catch { /* already aborted */ } }
      for (const controller of inflightRef.current) {
        try { controller.abort() } catch { /* already aborted */ }
      }
      inflightRef.current.clear()
    }
  }, [])

  const applyLocalSnapshot = React.useCallback((incoming: ReaderSnapshot) => {
    stateEpochRef.current += 1
    setSnapshot(prev => nextSnapshot(prev, incoming, 'local'))
  }, [])

  // DSH may auto-title a fresh Session after its first prompt. Keep the bound option's
  // label and running state in step with the live chat snapshot without refetching.
  const liveSessionTitle = chat?.sessionId ? (chat.title ?? '').trim() : ''
  const liveSessionRunning = chat?.running === true
  React.useEffect(() => {
    if (!chat?.sessionId || !liveSessionTitle) return
    const sessionId = chat.sessionId
    setSessions(prev => {
      let changed = false
      const next = prev.map(item => {
        if (item.id !== sessionId) return item
        if (item.title === liveSessionTitle && item.running === liveSessionRunning) return item
        changed = true
        return { ...item, title: liveSessionTitle, running: liveSessionRunning }
      })
      return changed ? next : prev
    })
  }, [chat?.sessionId, liveSessionTitle, liveSessionRunning])

  // ---------------------------------------------------------------- bootstrap
  React.useEffect(() => {
    let disposed = false
    const controller = new AbortController()
    setBooting(true)
    setBootError(null)
    ;(async () => {
      try {
        const res = await rpc('bootstrap', {}, { signal: controller.signal })
        if (disposed || !mountedRef.current) return
        stateEpochRef.current += 1
        setSnapshot(res.snapshot)
        setSessions(res.sessions)
        setChat(res.chat)
        setPollError(null)
        setReady(true)
        setBootError(null)
      } catch (error) {
        if (disposed || isAbortError(error)) return
        setBootError(rpcErrorText(error, t))
      } finally {
        if (!disposed) setBooting(false)
      }
    })()
    return () => { disposed = true; controller.abort() }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one bootstrap per attempt; t is a stable bound translator
  }, [bootAttempt])

  // ---------------------------------------------------------------- polling (~1s, visible only)
  React.useEffect(() => {
    if (!ready) return
    let stopped = false

    const pollNow = async (): Promise<void> => {
      if (stopped || !mountedRef.current || pollInFlightRef.current) return
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
      pollInFlightRef.current = true
      const epoch = stateEpochRef.current
      const controller = new AbortController()
      const timeout = window.setTimeout(() => { try { controller.abort() } catch { /* ignore */ } }, 9000)
      try {
        const res = await rpc('getState', { withChat: true }, { signal: controller.signal })
        if (stopped || !mountedRef.current || stateEpochRef.current !== epoch) return
        setSnapshot(prev => nextSnapshot(prev, res.snapshot, 'poll'))
        if (res.chat) {
          const incomingChat = res.chat
          setChat(prev => nextChat(prev, incomingChat))
        }
        setPollError(current => (current === null ? current : null))
      } catch (error) {
        if (stopped || !mountedRef.current || stateEpochRef.current !== epoch) return
        if (isAbortError(error)) setPollError(t('error.timeout'))
        else setPollError(rpcErrorText(error, t))
      } finally {
        window.clearTimeout(timeout)
        pollInFlightRef.current = false
      }
    }

    pollNowRef.current = pollNow
    const timer = window.setInterval(() => { void pollNow() }, 1000)
    const onVisibility = (): void => { if (document.visibilityState === 'visible') void pollNow() }
    document.addEventListener('visibilitychange', onVisibility)
    void pollNow()
    return () => {
      stopped = true
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibility)
      if (pollNowRef.current === pollNow) pollNowRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- t is a stable bound translator
  }, [ready])

  const retryPoll = React.useCallback(() => {
    const pollNow = pollNowRef.current
    if (pollNow) void pollNow()
  }, [])

  // ---------------------------------------------------------------- active book loading + cache
  React.useEffect(() => {
    const id = activeBookId
    if (!id) {
      setBook(null)
      setBookLoading(false)
      setBookError(null)
      return
    }
    let cancelled = false
    const request = newRequest()
    const cached = bookCacheRef.current.get(id) ?? null
    setBook(cached)
    setBookLoading(cached === null)
    setBookError(null)
    ;(async () => {
      try {
        const res = await rpc('getBook', { bookId: id }, { signal: request.signal })
        if (cancelled || !mountedRef.current) return
        bookCacheRef.current.set(id, res.book)
        setBook(res.book)
        setBookLoading(false)
      } catch (error) {
        if (cancelled || isAbortError(error)) return
        setBookLoading(false)
        if (!cached) setBookError(rpcErrorText(error, t))
      } finally {
        request.done()
      }
    })()
    return () => { cancelled = true; request.abort() }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- t is a stable bound translator
  }, [activeBookId, bookAttempt, newRequest])

  // ---------------------------------------------------------------- selection helpers
  const hideSelection = React.useCallback(() => {
    selectionRef.current = null
    setSelection(null)
  }, [])

  const hideHighlightEditor = React.useCallback(() => {
    highlightEditorRef.current = null
    setHighlightEditor(null)
  }, [])

  const clearNativeSelection = React.useCallback(() => {
    try { window.getSelection()?.removeAllRanges() } catch { /* ignore */ }
  }, [])

  const captureSelection = React.useCallback(() => {
    const pageEl = pageRef.current
    const snap = snapshotRef.current
    const bk = bookRef.current
    // PDFs are fixed-layout canvases: no text selection, highlight or quote capture.
    const activeSummary = snap && snap.activeBookId !== null ? snap.books.find(item => item.id === snap.activeBookId) : undefined
    if (bk?.format === 'pdf' || activeSummary?.format === 'pdf') { hideSelection(); return }
    if (!pageEl || !snap || !bk) { hideSelection(); return }
    const pageObj = bk.pages[snap.pageIndex]
    if (!pageObj) { hideSelection(); return }
    const sel = window.getSelection()
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) { hideSelection(); return }
    const range = sel.getRangeAt(0)
    if (!pageEl.contains(range.startContainer) || !pageEl.contains(range.endContainer)) { hideSelection(); return }
    const selectedText = range.toString()
    if (!selectedText || selectedText.trim().length === 0) { hideSelection(); return }
    // Rich leaves/atoms carry absolute chapter offsets, so map each endpoint inside its
    // own leaf rather than measuring the whole page's rendered text (which omits image
    // alt text and differs from math plain-text projections). Older DOM without those
    // data attributes keeps the page-local fallback below.
    let mapped = mapDomSelectionToChapterRange(pageEl, range, pageObj, bk.chapters[pageObj.chapterIndex])
    if (mapped === null) {
      const startProbe = document.createRange()
      startProbe.selectNodeContents(pageEl)
      startProbe.setEnd(range.startContainer, range.startOffset)
      const localStart = startProbe.toString().length
      const endProbe = document.createRange()
      endProbe.selectNodeContents(pageEl)
      endProbe.setEnd(range.endContainer, range.endOffset)
      const localEnd = endProbe.toString().length
      mapped = mapSelectionToRange(pageObj, localStart, localEnd)
    }
    const root = rootRef.current
    if (!mapped || !root) { hideSelection(); return }
    const rect = range.getBoundingClientRect()
    const rootRect = root.getBoundingClientRect()
    if (rootRect.width <= 0 || rootRect.height <= 0) { hideSelection(); return }
    const anchor = {
      left: rect.left - rootRect.left,
      top: rect.top - rootRect.top,
      width: rect.width,
      height: rect.height,
    }
    const position = positionFloatingToolbar(
      anchor,
      { width: rootRect.width, height: rootRect.height },
      { width: TOOLBAR_WIDTH, height: TOOLBAR_HEIGHT },
    )
    const next: ActiveSelection = {
      chapterIndex: mapped.chapterIndex,
      start: mapped.start,
      end: mapped.end,
      text: selectedText,
      position,
    }
    hideHighlightEditor()
    selectionRef.current = next
    setSelection(next)
  }, [hideHighlightEditor, hideSelection])

  // Hide the floating toolbars on page/book change, overlay open, scroll or resize.
  React.useEffect(() => { hideSelection() }, [activeBookId, pageIndex, hideSelection])
  React.useEffect(() => {
    if (activeBook?.format === 'pdf') { hideSelection(); hideHighlightEditor() }
  }, [activeBook?.format, hideSelection, hideHighlightEditor])
  React.useEffect(() => { if (libraryOpen) hideSelection() }, [libraryOpen, hideSelection])
  React.useEffect(() => {
    if ((narrow && tocOpen) || (compact && chatOpen)) hideSelection()
  }, [narrow, compact, tocOpen, chatOpen, hideSelection])
  React.useEffect(() => { hideHighlightEditor() }, [activeBookId, pageIndex, hideHighlightEditor])
  React.useEffect(() => { if (libraryOpen) hideHighlightEditor() }, [libraryOpen, hideHighlightEditor])
  React.useEffect(() => {
    if ((narrow && tocOpen) || (compact && chatOpen)) hideHighlightEditor()
  }, [narrow, compact, tocOpen, chatOpen, hideHighlightEditor])

  React.useEffect(() => {
    const onDocMouseDown = (event: MouseEvent): void => {
      const target = event.target as Node | null
      if (selectionRef.current) {
        const keepSelection = Boolean(target && (toolbarRef.current?.contains(target) || pageRef.current?.contains(target)))
        if (!keepSelection) hideSelection()
      }
      if (highlightEditorRef.current) {
        const inEditor = Boolean(target && highlightToolbarRef.current?.contains(target))
        const onHighlight = target instanceof Element && Boolean(target.closest('.dshr-page .dshr-hl'))
        if (!inEditor && !onHighlight) hideHighlightEditor()
      }
    }
    const onResize = (): void => {
      if (selectionRef.current) hideSelection()
      if (highlightEditorRef.current) hideHighlightEditor()
    }
    document.addEventListener('mousedown', onDocMouseDown, true)
    window.addEventListener('resize', onResize)
    return () => {
      document.removeEventListener('mousedown', onDocMouseDown, true)
      window.removeEventListener('resize', onResize)
    }
  }, [hideSelection, hideHighlightEditor])

  // A file dropped outside a drop zone must never navigate the app away.
  React.useEffect(() => {
    const guard = (event: DragEvent): void => { if (event.dataTransfer && dragHasFiles(event)) event.preventDefault() }
    window.addEventListener('dragover', guard)
    window.addEventListener('drop', guard)
    return () => { window.removeEventListener('dragover', guard); window.removeEventListener('drop', guard) }
  }, [])

  // Scroll the reading pane back to the top (and left for zoomed PDF pages) whenever the page or book changes.
  React.useEffect(() => {
    const el = readerScrollRef.current
    if (el) {
      el.scrollTop = 0
      el.scrollLeft = 0
    }
  }, [activeBookId, pageIndex, activeBook?.id])

  const handleReaderScroll = React.useCallback(() => {
    if (selectionRef.current) hideSelection()
    if (highlightEditorRef.current) hideHighlightEditor()
  }, [hideHighlightEditor, hideSelection])

  // ---------------------------------------------------------------- page turns (locked, reason-true)
  const requestPage = React.useCallback(async (target: number, reason: PageTurnReason): Promise<boolean> => {
    const snap = snapshotRef.current
    if (!snap || !snap.activeBookId || snap.pageCount <= 0) return false
    if (turningRef.current) return false
    if (!Number.isFinite(target)) return false
    let index = Math.max(0, Math.min(Math.trunc(target), snap.pageCount - 1))
    if (reason === 'next') {
      if (snap.pageIndex + 1 >= snap.pageCount) return false
      index = snap.pageIndex + 1
    } else if (reason === 'prev') {
      if (snap.pageIndex <= 0) return false
      index = snap.pageIndex - 1
    }
    turningRef.current = true
    stateEpochRef.current += 1
    setTurning(true)
    try {
      // PDF sync renders the TARGET page first; only PDF + sync + bound + next
      // qualifies. A render failure still turns the page without an image (the
      // Host records a failed lastSync; it never sends text-only PDF prompts).
      const pageTurn = await buildPdfSyncPageRequest({
        snapshot: snap,
        reason,
        targetPageIndex: index,
        viewer: pdfViewerRef.current,
      })
      if (pageTurn.imageError !== undefined && mountedRef.current && !isAbortError(pageTurn.imageError)) {
        pushToast('error', t('chat.pdfSyncImageFailed', { page: index + 1 }))
      }
      const res = await rpc('page', pageTurn.request)
      if (!mountedRef.current) return false
      applyLocalSnapshot(res.snapshot)
      return true
    } catch (error) {
      if (mountedRef.current && !isAbortError(error)) pushToast('error', rpcErrorText(error, t))
      return false
    } finally {
      turningRef.current = false
      if (mountedRef.current) setTurning(false)
    }
  }, [applyLocalSnapshot, pushToast, t])

  const goNext = React.useCallback(() => {
    const snap = snapshotRef.current
    if (!snap) return
    void requestPage(snap.pageIndex + 1, 'next')
  }, [requestPage])

  const goPrev = React.useCallback(() => {
    const snap = snapshotRef.current
    if (!snap) return
    void requestPage(snap.pageIndex - 1, 'prev')
  }, [requestPage])

  const jumpToPage = React.useCallback((target: number) => {
    void requestPage(target, 'jump')
  }, [requestPage])

  const handleTocJump = React.useCallback((target: number) => {
    if (uiRef.current.narrow) setTocOpen(false)
    void requestPage(target, 'jump')
  }, [requestPage])

  const handleTocCollapse = React.useCallback(() => {
    if (uiRef.current.narrow) setTocOpen(false)
    else setTocCollapsed(true)
  }, [])

  const handleCloseDrawer = React.useCallback(() => { setChatOpen(false) }, [])

  // ---------------------------------------------------------------- page number input
  React.useEffect(() => {
    if (!editingPage) return
    const input = pageInputRef.current
    if (!input) return
    input.focus()
    input.select()
  }, [editingPage])

  const startEditingPage = (): void => {
    const snap = snapshotRef.current
    if (!snap || turning || snap.pageCount <= 0) return
    setPageDraft(String(snap.pageIndex + 1))
    setEditingPage(true)
  }

  const commitPageJump = (): void => {
    const snap = snapshotRef.current
    if (!snap) { setEditingPage(false); return }
    const total = snap.pageCount
    const raw = pageDraft.trim()
    const parsed = /^\d+$/.test(raw) ? Number(raw) : Number.NaN
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > total) {
      pushToast('info', t('reader.jumpInvalid', { total }))
      setPageDraft(String(snap.pageIndex + 1))
      setEditingPage(false)
      return
    }
    setEditingPage(false)
    void requestPage(parsed - 1, 'jump')
  }

  const handlePageInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Enter') {
      event.preventDefault()
      event.stopPropagation()
      commitPageJump()
    } else if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      setEditingPage(false)
    }
  }

  // ---------------------------------------------------------------- selection toolbar actions
  const handleCopySelection = React.useCallback(() => {
    const current = selectionRef.current
    if (!current) return
    // Keep the floating toolbar and native selection in place so further actions stay one click away.
    void copyTextToClipboard(current.text, rootRef.current).then((ok) => {
      if (!ok && mountedRef.current) pushToast('error', t('sel.copyFailed'))
    })
  }, [pushToast, t])

  const applySelectionMark = React.useCallback((kind: 'mark' | 'quote') => {
    const current = selectionRef.current
    if (!current || selectionBusyRef.current) return
    // Do not dismiss the toolbar or clear the selection after a successful action.
    selectionBusyRef.current = true
    setSelectionBusy(kind)
    stateEpochRef.current += 1
    const snap = snapshotRef.current
    const request: AddRangeRequest = {
      chapterIndex: current.chapterIndex,
      start: current.start,
      end: current.end,
      ...(snap?.activeBookId ? { bookId: snap.activeBookId } : {}),
    }
    ;(async () => {
      try {
        if (kind === 'mark') {
          const res = await rpc('addHighlight', request)
          if (!mountedRef.current) return
          applyLocalSnapshot(res.snapshot)
        } else {
          const res = await rpc('addReference', request)
          if (!mountedRef.current) return
          applyLocalSnapshot(res.snapshot)
        }
      } catch (error) {
        if (mountedRef.current && !isAbortError(error)) pushToast('error', rpcErrorText(error, t))
      } finally {
        selectionBusyRef.current = false
        if (mountedRef.current) setSelectionBusy(null)
      }
    })()
  }, [applyLocalSnapshot, pushToast, t])

  const handleMarkSelection = React.useCallback(() => { applySelectionMark('mark') }, [applySelectionMark])
  const handleQuoteSelection = React.useCallback(() => { applySelectionMark('quote') }, [applySelectionMark])

  // ---------------------------------------------------------------- highlight editor actions
  const handleHighlightClick = React.useCallback((id: string, element: HTMLElement) => {
    const snap = snapshotRef.current
    const root = rootRef.current
    if (!snap || !root || !snap.highlights.some(item => item.id === id && item.kind === 'highlight')) return
    // A drag-select ending inside a highlight opens the selection toolbar, never this editor.
    const sel = window.getSelection()
    if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) return
    const rootRect = root.getBoundingClientRect()
    const rect = element.getBoundingClientRect()
    if (rootRect.width <= 0 || rootRect.height <= 0) return
    hideSelection()
    clearNativeSelection()
    const anchor = {
      left: rect.left - rootRect.left,
      top: rect.top - rootRect.top,
      width: rect.width,
      height: rect.height,
    }
    const position = positionFloatingToolbar(
      anchor,
      { width: rootRect.width, height: rootRect.height },
      { width: HIGHLIGHT_TOOLBAR_WIDTH, height: HIGHLIGHT_TOOLBAR_HEIGHT },
    )
    const next = { highlightId: id, position }
    highlightEditorRef.current = next
    setHighlightEditor(next)
  }, [clearNativeSelection, hideSelection])

  const handleHighlightColor = React.useCallback((color: HighlightColor) => {
    const current = highlightEditorRef.current
    if (!current || highlightBusyRef.current) return
    const existing = snapshotRef.current?.highlights.find(item => item.id === current.highlightId)
    if (!existing) { hideHighlightEditor(); return }
    // Selecting the already-active color is a no-op; the editor stays open.
    if ((existing.color ?? 'yellow') === color) return
    highlightBusyRef.current = true
    setHighlightBusy(true)
    stateEpochRef.current += 1
    ;(async () => {
      try {
        const res = await rpc('setHighlightColor', { id: current.highlightId, color })
        if (!mountedRef.current) return
        applyLocalSnapshot(res.snapshot)
      } catch (error) {
        if (mountedRef.current && !isAbortError(error)) pushToast('error', rpcErrorText(error, t))
      } finally {
        highlightBusyRef.current = false
        if (mountedRef.current) setHighlightBusy(false)
      }
    })()
  }, [applyLocalSnapshot, hideHighlightEditor, pushToast, t])

  const handleHighlightDelete = React.useCallback(() => {
    const current = highlightEditorRef.current
    if (!current || highlightBusyRef.current) return
    highlightBusyRef.current = true
    setHighlightBusy(true)
    stateEpochRef.current += 1
    ;(async () => {
      try {
        const res = await rpc('removeHighlight', { id: current.highlightId })
        if (!mountedRef.current) return
        applyLocalSnapshot(res.snapshot)
        hideHighlightEditor()
      } catch (error) {
        if (mountedRef.current && !isAbortError(error)) pushToast('error', rpcErrorText(error, t))
      } finally {
        highlightBusyRef.current = false
        if (mountedRef.current) setHighlightBusy(false)
      }
    })()
  }, [applyLocalSnapshot, hideHighlightEditor, pushToast, t])

  // ---------------------------------------------------------------- pending reference actions
  const runReferenceOp = React.useCallback(async (op: 'remove' | 'clear', id?: string): Promise<void> => {
    if (refsBusyRef.current) return
    refsBusyRef.current = true
    setRefsBusy(true)
    stateEpochRef.current += 1
    try {
      const res = op === 'remove'
        ? await rpc('removeReference', { id: id ?? '' })
        : await rpc('clearReferences', {})
      if (!mountedRef.current) return
      applyLocalSnapshot(res.snapshot)
    } catch (error) {
      if (mountedRef.current && !isAbortError(error)) {
        pushToast('error', t(op === 'remove' ? 'chat.refRemoveFailed' : 'chat.refClearFailed', { reason: rpcErrorText(error, t) }))
      }
    } finally {
      refsBusyRef.current = false
      if (mountedRef.current) setRefsBusy(false)
    }
  }, [applyLocalSnapshot, pushToast, t])

  const handleRemoveReference = React.useCallback((id: string) => { void runReferenceOp('remove', id) }, [runReferenceOp])
  const handleClearReferences = React.useCallback(() => { void runReferenceOp('clear') }, [runReferenceOp])

  // ---------------------------------------------------------------- chat + sessions
  const refreshSessions = React.useCallback(async (manual: boolean): Promise<void> => {
    if (sessionsInFlightRef.current) return
    const now = Date.now()
    if (!manual && now - sessionsLastRef.current < 700) return
    sessionsInFlightRef.current = true
    sessionsLastRef.current = now
    setSessionsLoading(true)
    const request = newRequest()
    try {
      const res = await rpc('listSessions', {}, { signal: request.signal })
      if (!mountedRef.current) return
      sessionsLastRef.current = Date.now()
      setSessions(prev => nextSessions(prev, res.sessions))
    } catch (error) {
      if (mountedRef.current && !isAbortError(error) && manual) {
        pushToast('error', t('chat.refreshFailed', { reason: rpcErrorText(error, t) }))
      }
    } finally {
      request.done()
      sessionsInFlightRef.current = false
      if (mountedRef.current) setSessionsLoading(false)
    }
  }, [newRequest, pushToast, t])

  const handleBindSession = React.useCallback((sessionId: string | null) => {
    if (sessionMutRef.current) return
    sessionMutRef.current = true
    setBindBusy(true)
    stateEpochRef.current += 1
    const request = newRequest()
    ;(async () => {
      try {
        const res = await rpc('bindSession', { sessionId }, { signal: request.signal })
        if (!mountedRef.current) return
        stateEpochRef.current += 1
        setSnapshot(prev => nextSnapshot(prev, res.snapshot, 'local'))
        setChat(prev => nextChat(prev, res.chat))
        void refreshSessions(true)
      } catch (error) {
        if (mountedRef.current && !isAbortError(error)) {
          pushToast('error', t('chat.bindFailed', { reason: rpcErrorText(error, t) }))
        }
      } finally {
        request.done()
        sessionMutRef.current = false
        if (mountedRef.current) setBindBusy(false)
      }
    })()
  }, [newRequest, pushToast, refreshSessions, t])

  const handleCreateSession = React.useCallback(() => {
    if (sessionMutRef.current) return
    sessionMutRef.current = true
    setCreating(true)
    stateEpochRef.current += 1
    const request = newRequest()
    ;(async () => {
      try {
        const res = await rpc('createSession', {}, { signal: request.signal })
        if (!mountedRef.current) return
        stateEpochRef.current += 1
        setSnapshot(prev => nextSnapshot(prev, res.snapshot, 'local'))
        setChat(prev => nextChat(prev, res.chat))
        setSessions(prev => nextSessions(prev, res.sessions))
        void refreshSessions(true)
      } catch (error) {
        if (mountedRef.current && !isAbortError(error)) {
          pushToast('error', t('chat.newSessionFailed', { reason: rpcErrorText(error, t) }))
        }
      } finally {
        request.done()
        sessionMutRef.current = false
        if (mountedRef.current) setCreating(false)
      }
    })()
  }, [newRequest, pushToast, refreshSessions, t])

  const handleSetMode = React.useCallback((mode: ReadingMode) => {
    const snap = snapshotRef.current
    if (!snap || modeBusyRef.current || snap.mode === mode) return
    modeBusyRef.current = true
    setModeBusy(true)
    stateEpochRef.current += 1
    ;(async () => {
      try {
        const res = await rpc('setMode', { mode })
        if (!mountedRef.current) return
        applyLocalSnapshot(res.snapshot)
      } catch (error) {
        if (mountedRef.current && !isAbortError(error)) {
          pushToast('error', t('chat.modeFailed', { reason: rpcErrorText(error, t) }))
        }
      } finally {
        modeBusyRef.current = false
        if (mountedRef.current) setModeBusy(false)
      }
    })()
  }, [applyLocalSnapshot, pushToast, t])

  const handleSend = React.useCallback(async (text: string): Promise<boolean> => {
    if (sendingRef.current) return false
    sendingRef.current = true
    setSending(true)
    stateEpochRef.current += 1
    try {
      const snap = snapshotRef.current
      let res: RpcMethods['sendMessage']['res']
      if (snap && activeFormatOfSnapshot(snap) === 'pdf') {
        // PDF: every question carries an off-screen render of the current page and
        // never sends pending quotes or page text. Failure returns false so the
        // composer restores the typed text; no text-only fallback is ever sent.
        let request: RpcMethods['sendMessage']['req']
        try {
          request = await buildPdfQuestionRequest({
            snapshot: snap,
            viewer: pdfViewerRef.current,
            text,
            latestSnapshot: () => snapshotRef.current,
          })
        } catch (error) {
          if (mountedRef.current && !isAbortError(error)) {
            pushToast('error', t('chat.pdfImageFailed', { reason: pdfImageErrorText(error, t) }))
          }
          return false
        }
        res = await rpc('sendMessage', request)
      } else {
        // Explicit IDs: [] means "send without quotes"; omitted would default to every pending quote.
        const referenceIds = snap ? snap.pendingReferences.map(ref => ref.id) : []
        res = await rpc('sendMessage', { text, referenceIds })
      }
      if (!mountedRef.current) return res.sent
      stateEpochRef.current += 1
      setSnapshot(prev => nextSnapshot(prev, res.snapshot, 'local'))
      setChat(prev => nextChat(prev, res.chat))
      if (!res.sent) {
        pushToast('error', t('chat.notSent'))
        return false
      }
      return true
    } catch (error) {
      if (mountedRef.current && !isAbortError(error)) {
        pushToast('error', t('chat.sendFailed', { reason: rpcErrorText(error, t) }))
      }
      return false
    } finally {
      sendingRef.current = false
      if (mountedRef.current) setSending(false)
    }
  }, [pushToast, t])

  const handleCancel = React.useCallback(() => {
    if (cancellingRef.current) return
    cancellingRef.current = true
    setCancelling(true)
    stateEpochRef.current += 1
    ;(async () => {
      try {
        const res = await rpc('cancelTurn', {})
        if (!mountedRef.current) return
        applyLocalSnapshot(res.snapshot)
        pushToast('info', res.cancelled ? t('chat.stopped') : t('chat.stopNotRunning'))
      } catch (error) {
        if (mountedRef.current && !isAbortError(error)) {
          pushToast('error', t('chat.cancelFailed', { reason: rpcErrorText(error, t) }))
        }
      } finally {
        cancellingRef.current = false
        if (mountedRef.current) setCancelling(false)
      }
    })()
  }, [applyLocalSnapshot, pushToast, t])

  const handleOpenInDsh = React.useCallback((sessionId: string) => {
    if (!sessionId) return
    try {
      const opened = openInDsh(sessionId)
      if (!opened) pushToast('error', t('chat.openInDshUnavailable'))
    } catch {
      pushToast('error', t('chat.openInDshFailed'))
    }
  }, [openInDsh, pushToast, t])

  // ---------------------------------------------------------------- library actions
  const handleOpenBook = React.useCallback((bookId: string) => {
    if (openingRef.current || deletingRef.current || importingRef.current) return
    openingRef.current = true
    setOpeningId(bookId)
    stateEpochRef.current += 1
    ;(async () => {
      try {
        const res = await rpc('openBook', { bookId })
        if (!mountedRef.current) return
        applyLocalSnapshot(res.snapshot)
        setLibraryOpen(false)
        if (uiRef.current.narrow) setTocOpen(false)
      } catch (error) {
        if (mountedRef.current && !isAbortError(error)) pushToast('error', rpcErrorText(error, t))
      } finally {
        openingRef.current = false
        if (mountedRef.current) setOpeningId(null)
      }
    })()
  }, [applyLocalSnapshot, pushToast, t])

  const handleDeleteBook = React.useCallback(async (bookId: string): Promise<boolean> => {
    if (deletingRef.current || importingRef.current) return false
    deletingRef.current = true
    setDeletingId(bookId)
    stateEpochRef.current += 1
    try {
      const res = await rpc('deleteBook', { bookId })
      if (!mountedRef.current) return false
      applyLocalSnapshot(res.snapshot)
      bookCacheRef.current.delete(bookId)
      return true
    } catch (error) {
      if (mountedRef.current && !isAbortError(error)) pushToast('error', rpcErrorText(error, t))
      return false
    } finally {
      deletingRef.current = false
      if (mountedRef.current) setDeletingId(null)
    }
  }, [applyLocalSnapshot, pushToast, t])

  const handleImportClick = React.useCallback(() => {
    if (importingRef.current) {
      pushToast('info', t('library.importBusy'))
      return
    }
    const input = fileInputRef.current
    if (!input) return
    input.value = ''
    input.click()
  }, [pushToast, t])

  const importFiles = React.useCallback(async (files: File[]): Promise<void> => {
    const list = files.filter(file => file && typeof file.name === 'string')
    if (list.length === 0) return
    if (importingRef.current) {
      pushToast('info', t('library.importBusy'))
      return
    }
    importingRef.current = true
    const controller = new AbortController()
    importAbortRef.current = controller
    setImportState({ current: 0, total: list.length, name: list[0].name })
    let imported = 0
    let lastImportedId: string | null = null
    const limitLabel = `${Math.round(READER_LIMITS.maxImportBytes / (1024 * 1024))} MB`
    try {
      for (let i = 0; i < list.length; i += 1) {
        if (!mountedRef.current) return
        if (controller.signal.aborted) return
        const file = list[i]
        setImportState({ current: i + 1, total: list.length, name: file.name })
        const reject = importRejectKey(file.name, file.size)
        if (reject) {
          pushToast('error', t(reject, { name: file.name, limit: limitLabel }))
          continue
        }
        try {
          let res: RpcMethods['importBook']['res']
          if (isPdfFilename(file.name)) {
            // PDFs stream to the Host as the raw request body: no base64 and no client-side size cap.
            res = await importPdfFile(file, { signal: controller.signal })
          } else {
            const buffer = await file.arrayBuffer()
            if (!mountedRef.current || controller.signal.aborted) return
            const dataBase64 = arrayBufferToBase64(buffer)
            stateEpochRef.current += 1
            res = await rpc('importBook', { filename: file.name, dataBase64 }, { signal: controller.signal })
          }
          if (!mountedRef.current) return
          if (controller.signal.aborted) return
          stateEpochRef.current += 1
          setSnapshot(prev => nextSnapshot(prev, res.snapshot, 'local'))
          imported += 1
          lastImportedId = res.book.id
        } catch (error) {
          if (isAbortError(error) || controller.signal.aborted) return
          if (mountedRef.current) {
            pushToast('error', t('library.importFailed', { name: file.name, reason: importErrorText(error, t, file.name) }))
          }
        }
        // Give React a chance to paint the progress indicator between large files.
        await new Promise<void>(resolve => { window.setTimeout(resolve, 0) })
      }

      if (!mountedRef.current || controller.signal.aborted) return
      const targetId = lastImportedId
      try {
        stateEpochRef.current += 1
        const fresh = await rpc('getState', { withChat: true })
        if (!mountedRef.current) return
        stateEpochRef.current += 1
        setSnapshot(prev => nextSnapshot(prev, fresh.snapshot, 'local'))
        if (fresh.chat) {
          const freshChat = fresh.chat
          setChat(prev => nextChat(prev, freshChat))
        }
        if (targetId) {
          let active = fresh.snapshot.activeBookId
          if (active === null) {
            stateEpochRef.current += 1
            try {
              const opened = await rpc('openBook', { bookId: targetId })
              if (!mountedRef.current) return
              stateEpochRef.current += 1
              setSnapshot(prev => nextSnapshot(prev, opened.snapshot, 'local'))
              active = opened.snapshot.activeBookId
            } catch (error) {
              if (mountedRef.current && !isAbortError(error)) pushToast('error', rpcErrorText(error, t))
            }
          }
          if (active !== null && imported > 0) {
            setLibraryOpen(false)
            setTocOpen(false)
          }
        }
      } catch (error) {
        // The imports themselves succeeded; the poller will reconcile shortly.
        if (mountedRef.current && !isAbortError(error)) pushToast('error', rpcErrorText(error, t))
      }
    } finally {
      if (importAbortRef.current === controller) importAbortRef.current = null
      importingRef.current = false
      if (mountedRef.current) setImportState(null)
    }
  }, [pushToast, t])

  const handleCancelImport = React.useCallback(() => {
    const controller = importAbortRef.current
    if (!controller || controller.signal.aborted) return
    controller.abort()
    pushToast('info', t('library.importCancelled'))
  }, [pushToast, t])

  const handleFileInputChange = (event: React.ChangeEvent<HTMLInputElement>): void => {
    const files = collectImportableFiles(event.target.files)
    event.target.value = ''
    if (files.length > 0) void importFiles(files)
  }

  // ---------------------------------------------------------------- keyboard shortcuts (installed once)
  const actionsRef = React.useRef({ goNext, goPrev, jumpToPage, captureSelection, hideSelection, clearNativeSelection, hideHighlightEditor })
  actionsRef.current = { goNext, goPrev, jumpToPage, captureSelection, hideSelection, clearNativeSelection, hideHighlightEditor }

  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented) return
      if (event.isComposing || event.keyCode === 229) return
      if (event.ctrlKey || event.metaKey || event.altKey) return
      const actions = actionsRef.current
      const ui = uiRef.current

      if (event.key === 'Escape') {
        if (ui.libraryOpen) { event.preventDefault(); setLibraryOpen(false); return }
        if (ui.narrow && ui.tocOpen) { event.preventDefault(); setTocOpen(false); return }
        if (ui.compact && ui.chatOpen) { event.preventDefault(); setChatOpen(false); return }
        if (highlightEditorRef.current) {
          event.preventDefault()
          actions.hideHighlightEditor()
          return
        }
        if (selectionRef.current) {
          actions.hideSelection()
          actions.clearNativeSelection()
        }
        return
      }

      const snap = snapshotRef.current
      if (!snap || !snap.activeBookId) return
      if (ui.libraryOpen) return
      if (ui.narrow && ui.tocOpen) return
      if (ui.compact && ui.chatOpen) return
      if (isTypingTarget(event.target)) return
      // Shift+Arrow is a text-selection gesture and never a page turn.
      if (event.shiftKey) return

      const key = event.key
      if (key === 'ArrowLeft' || key === 'PageUp') {
        event.preventDefault()
        actions.goPrev()
      } else if (key === 'ArrowRight' || key === 'PageDown') {
        event.preventDefault()
        actions.goNext()
      } else if (key === ' ' || key === 'Spacebar') {
        if (isActivatableTarget(event.target)) return
        event.preventDefault()
        actions.goNext()
      } else if (key === 'Home') {
        event.preventDefault()
        actions.jumpToPage(0)
      } else if (key === 'End') {
        event.preventDefault()
        actions.jumpToPage(snap.pageCount - 1)
      }
    }

    const onKeyUp = (event: KeyboardEvent): void => {
      const key = event.key
      if (key !== 'ArrowLeft' && key !== 'ArrowRight' && key !== 'ArrowUp' && key !== 'ArrowDown') return
      if (isTypingTarget(event.target)) return
      actionsRef.current.captureSelection()
    }

    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
    }
  }, [])

  // ---------------------------------------------------------------- render data
  const topSummary = activeBookId !== null && snapshot !== null
    ? snapshot.books.find(item => item.id === activeBookId)
    : undefined
  const topTitle = topSummary?.title ?? activeBook?.title ?? activeBook?.sourceName ?? ''
  const topAuthor = ((topSummary?.author ?? activeBook?.author) ?? '').trim()
  const topTitleFull = [topTitle, topAuthor].filter(Boolean).join(' · ')
  const chapterNumber = (page?.chapterIndex ?? snapshot?.chapterIndex ?? 0) + 1
  const chapterTitle = (chapter?.title ?? snapshot?.chapterTitle ?? '').trim()
  // Show the chapter title as-is when it already carries its own numbering (前言 / 第一章 / Chapter 1 …).
  const eyebrow = formatChapterEyebrow(chapterNumber, chapterTitle, t)
  const missingBookTitle = snapshot?.books.find(item => item.id === activeBookId)?.title ?? ''
  const tocVisible = activeBookId !== null && snapshot !== null && (narrow ? tocOpen : !tocCollapsed)
  const tocToggleLabel = tocVisible ? t('top.tocHide') : t('top.tocShow')
  const chapterIndexForToc = snapshot?.chapterIndex ?? page?.chapterIndex ?? null
  const scrimVisible = snapshot !== null && ((narrow && tocOpen) || (compact && chatOpen))
  const bodyClass = `dshr-body${!narrow && tocCollapsed ? ' is-toc-collapsed' : ''}`
  const tocClass = `dshr-toc${narrow && tocOpen ? ' is-open' : ''}`
  const currentPageNumber = Math.min(pageCount, pageIndex + 1)
  const editingHighlight = highlightEditor !== null && snapshot !== null
    ? snapshot.highlights.find(item => item.id === highlightEditor.highlightId)
    : undefined

  const toggleToc = (): void => {
    if (uiRef.current.narrow) setTocOpen(open => !open)
    else setTocCollapsed(collapsed => !collapsed)
  }

  const openLibrary = (): void => { setLibraryOpen(true) }

  return (
    <div
      className="dshr-app"
      ref={rootRef}
      lang={activeLocale === 'zh' ? 'zh-CN' : activeLocale}
      data-locale={activeLocale}
    >
      <style>{css}</style>
      <input
        ref={fileInputRef}
        className="dshr-file-input"
        type="file"
        accept=".epub,.md,.markdown,.pdf"
        multiple
        tabIndex={-1}
        aria-hidden="true"
        onChange={handleFileInputChange}
      />

      <header className="dshr-topbar">
        <div className="dshr-brand" title={`${t('appName')} · ${t('appNameEn')}`}>
          <span className="dshr-brand-mark" aria-hidden="true"><BrandGlyph size={19} /></span>
          <span className="dshr-brand-name">{t('appName')}</span>
          <span className="dshr-brand-sub">{t('appNameEn')}</span>
        </div>
        {activeBookId !== null && snapshot !== null ? (
          <div className="dshr-topbook" title={topTitleFull}>
            <span className="dshr-topbook-divider" aria-hidden="true" />
            <span className="dshr-topbook-title">{topTitle || '…'}</span>
            {topAuthor ? <span className="dshr-topbook-author">{topAuthor}</span> : null}
          </div>
        ) : null}
        <div className="dshr-top-spacer" />
            {snapshot?.mode === 'sync' && snapshot.sessionId !== null ? (
          <span className="dshr-top-sync" title={t('top.syncOnTitle')}>
            <span className="dshr-status-dot is-on is-pulse" aria-hidden="true" />
            <span>{t('top.syncOn')}</span>
          </span>
        ) : null}
        <div className="dshr-top-actions">
          <button
            type="button"
            className={tocVisible ? 'dshr-top-btn is-active' : 'dshr-top-btn'}
            onClick={toggleToc}
            disabled={snapshot === null || activeBookId === null}
            aria-label={tocToggleLabel}
            title={tocToggleLabel}
            aria-expanded={narrow ? tocOpen : !tocCollapsed}
            aria-controls="dshr-toc-panel"
          >
            <IconList size={17} />
            <span className="dshr-top-btn-label">{t('toc.title')}</span>
          </button>
          <button
            type="button"
            className={libraryOpen ? 'dshr-top-btn is-active' : 'dshr-top-btn'}
            onClick={() => setLibraryOpen(open => !open)}
            disabled={snapshot === null}
            aria-label={t('top.libraryTitle')}
            title={t('top.libraryTitle')}
            aria-haspopup="dialog"
            aria-expanded={libraryOpen}
          >
            <IconLibrary size={17} />
            <span className="dshr-top-btn-label">{t('top.library')}</span>
            {snapshot ? <span className="dshr-top-count">{snapshot.books.length}</span> : null}
          </button>
          <button
            type="button"
            className={chatOpen ? 'dshr-top-btn dshr-top-chat-toggle is-active' : 'dshr-top-btn dshr-top-chat-toggle'}
            onClick={() => setChatOpen(open => !open)}
            disabled={snapshot === null}
            aria-label={chatOpen ? t('top.chatHide') : t('top.chatShow')}
            title={chatOpen ? t('top.chatHide') : t('top.chatShow')}
            aria-expanded={chatOpen}
            aria-controls="dshr-chat-panel"
          >
            <IconSparkles size={17} />
            <span className="dshr-top-btn-label">{t('chat.title')}</span>
            {snapshot && snapshot.pendingReferences.length > 0 ? (
              <span className="dshr-top-count" title={t('refs.title')}>{snapshot.pendingReferences.length}</span>
            ) : null}
            {chat?.running ? <span className="dshr-running-dot" aria-hidden="true" /> : null}
          </button>
        </div>
      </header>

      {ready && snapshot !== null && pollError !== null ? (
        <div className="dshr-banner" role="status">
          <span className="dshr-banner-icon" aria-hidden="true"><IconAlertCircle size={15} /></span>
          <span className="dshr-banner-text">
            <span className="dshr-banner-strong">{t('poll.offline')}</span>
            <span className="dshr-banner-detail">{pollError}</span>
          </span>
          <button type="button" className="dshr-btn dshr-btn--ghost dshr-btn--sm" onClick={retryPoll}>
            <IconRefresh size={13} />
            <span>{t('poll.retryNow')}</span>
          </button>
        </div>
      ) : null}

      <div className={bodyClass}>
        {snapshot === null ? (
          <div className="dshr-boot">
            {bootError !== null && !booting ? (
              <div className="dshr-boot-card" role="alert">
                <span className="dshr-empty-glyph is-error" aria-hidden="true"><IconAlertCircle size={24} /></span>
                <h2 className="dshr-state-title">{t('boot.errorTitle')}</h2>
                <p className="dshr-state-detail">{bootError}</p>
                <p className="dshr-state-hint">{t('boot.errorHint')}</p>
                <button type="button" className="dshr-btn dshr-btn--primary" onClick={() => setBootAttempt(n => n + 1)}>
                  <IconRefresh size={15} />
                  <span>{t('common.retry')}</span>
                </button>
              </div>
            ) : (
              <>
                <div className="dshr-boot-loading" role="status" aria-live="polite">
                  <Spinner size={18} />
                  <span>{t('boot.loading')}</span>
                </div>
                <div className="dshr-boot-skeleton" aria-hidden="true">
                  <span className="dshr-skel dshr-skel--eyebrow" />
                  <span className="dshr-skel dshr-skel--line" style={{ width: '92%' }} />
                  <span className="dshr-skel dshr-skel--line" style={{ width: '100%' }} />
                  <span className="dshr-skel dshr-skel--line" style={{ width: '86%' }} />
                  <span className="dshr-skel-gap" />
                  <span className="dshr-skel dshr-skel--line" style={{ width: '96%' }} />
                  <span className="dshr-skel dshr-skel--line" style={{ width: '74%' }} />
                </div>
              </>
            )}
          </div>
        ) : (
          <>
            <aside id="dshr-toc-panel" className={tocClass} aria-label={t('toc.title')}>
              <Toc
                t={t}
                book={activeBook}
                bookLoading={activeBookId !== null && activeBook === null && bookError === null}
                pageIndex={pageIndex}
                chapterIndex={chapterIndexForToc}
                onJump={handleTocJump}
                onCollapse={handleTocCollapse}
                onOpenLibrary={openLibrary}
              />
            </aside>

            <main className="dshr-reader" aria-label={t('reader.mainLabel')}>
              {activeBookId === null ? (
                <LibraryHome
                  t={t}
                  books={snapshot.books}
                  importing={importState !== null}
                  openingId={openingId}
                  deletingId={deletingId}
                  onImportClick={handleImportClick}
                  onImportFiles={importFiles}
                  onOpenBook={handleOpenBook}
                  onDeleteBook={handleDeleteBook}
                />
              ) : (
                <>
                  <div
                    className={activeBook?.format === 'pdf' ? 'dshr-reader-scroll is-pdf' : 'dshr-reader-scroll'}
                    ref={readerScrollRef}
                    onScroll={handleReaderScroll}
                    tabIndex={-1}
                  >
                    {activeBook && activeBook.format === 'pdf' ? (
                      <PdfReader
                        ref={pdfViewerRef}
                        t={t}
                        bookId={activeBook.id}
                        pageIndex={pageIndex}
                        pageCount={pageCount}
                      />
                    ) : activeBook && page && chapter ? (
                      <article className="dshr-paper" key={`${activeBook.id}:${page.index}`}>
                        <div className="dshr-paper-head">
                          <p className="dshr-eyebrow" title={chapterTitle || eyebrow}>{eyebrow}</p>
                          <span className="dshr-paper-chars">{t('reader.pageChars', { n: page.text.length })}</span>
                        </div>
                        <ReaderPage
                          page={page}
                          chapter={chapter}
                          highlights={snapshot.highlights}
                          quotes={snapshot.pendingReferences}
                          pageRef={pageRef}
                          onMouseUp={captureSelection}
                          onHighlightClick={handleHighlightClick}
                          highlightAriaLabel={t('hl.editLabel')}
                          bookId={activeBook.id}
                          assets={activeBook.assets ?? []}
                        />
                        <div className="dshr-page-end" aria-hidden="true">
                          <span /><span /><span />
                        </div>
                      </article>
                    ) : activeBook && (!page || !chapter) ? (
                      <div className="dshr-reader-empty">
                        <span className="dshr-empty-glyph" aria-hidden="true"><IconBookOpenFallback /></span>
                        <h2 className="dshr-state-title">{t('reader.emptyPage')}</h2>
                        <p className="dshr-state-hint">{t('reader.emptyPageHint')}</p>
                      </div>
                    ) : bookError !== null ? (
                      <div className="dshr-reader-error" role="alert">
                        <span className="dshr-empty-glyph is-error" aria-hidden="true"><IconAlertCircle size={24} /></span>
                        <h2 className="dshr-state-title">{t('reader.bookErrorTitle')}</h2>
                        <p className="dshr-state-hint">{t('reader.bookErrorDesc', { title: missingBookTitle || '—' })}</p>
                        <p className="dshr-state-detail">{bookError}</p>
                        <button type="button" className="dshr-btn dshr-btn--primary" onClick={() => setBookAttempt(n => n + 1)}>
                          <IconRefresh size={15} />
                          <span>{t('common.retry')}</span>
                        </button>
                      </div>
                    ) : (
                      <ReaderSkeleton t={t} />
                    )}
                  </div>

                  <div className="dshr-controls" role="group" aria-label={t('reader.mainLabel')}>
                    <button
                      type="button"
                      className="dshr-page-btn"
                      onClick={goPrev}
                      disabled={turning || pageIndex <= 0 || pageCount <= 0}
                      title={t('reader.prevTitle')}
                      aria-label={t('reader.prev')}
                    >
                      <IconArrowLeft size={18} />
                    </button>
                    <div className="dshr-page-indicator">
                      {editingPage ? (
                        <input
                          ref={pageInputRef}
                          className="dshr-page-input"
                          type="text"
                          inputMode="numeric"
                          autoComplete="off"
                          value={pageDraft}
                          onChange={(event) => setPageDraft(event.target.value.replace(/[^\d]/g, '').slice(0, 7))}
                          onKeyDown={handlePageInputKeyDown}
                          onBlur={() => setEditingPage(false)}
                          aria-label={t('reader.jumpInputLabel')}
                        />
                      ) : (
                        <button
                          type="button"
                          className="dshr-page-label"
                          onClick={startEditingPage}
                          disabled={turning || pageCount <= 0}
                          title={t('reader.jumpTitle')}
                          aria-label={`${t('reader.pageIndicator', { current: currentPageNumber, total: Math.max(1, pageCount) })} · ${t('reader.jumpTitle')}`}
                        >
                          {t('reader.pageIndicator', { current: currentPageNumber, total: Math.max(1, pageCount) })}
                        </button>
                      )}
                    </div>
                    <ProgressBar
                      t={t}
                      pageIndex={pageIndex}
                      pageCount={pageCount}
                      disabled={turning || pageCount <= 1}
                      onJump={jumpToPage}
                    />
                    <button
                      type="button"
                      className="dshr-page-btn is-next"
                      onClick={goNext}
                      disabled={turning || pageCount <= 0 || pageIndex + 1 >= pageCount}
                      title={t('reader.nextTitle')}
                      aria-label={t('reader.next')}
                    >
                      <IconArrowRight size={18} />
                    </button>
                    <span className="dshr-sr-only" role="status" aria-live="polite">
              {turning ? t('reader.turning') : `${t('reader.pageIndicator', { current: currentPageNumber, total: Math.max(1, pageCount) })}${snapshot.mode === 'sync' && snapshot.sessionId !== null ? ` · ${t('top.syncOn')}` : ''}`}
                    </span>
                  </div>
                </>
              )}
            </main>

            <ChatSidebar
              t={t}
              open={compact && chatOpen}
              snapshot={snapshot}
              chat={chat}
              sessions={sessions}
              sessionsLoading={sessionsLoading}
              hasBook={activeBookId !== null}
              pdf={activeFormat === 'pdf'}
              modeBusy={modeBusy}
              bindBusy={bindBusy}
              creating={creating}
              sending={sending}
              cancelling={cancelling}
              refsBusy={refsBusy}
              onRefreshSessions={(manual) => { void refreshSessions(manual) }}
              onBind={handleBindSession}
              onCreateSession={handleCreateSession}
              onOpenInDsh={handleOpenInDsh}
              onSetMode={handleSetMode}
              onSend={handleSend}
              onCancel={handleCancel}
              onRemoveReference={handleRemoveReference}
              onClearReferences={handleClearReferences}
              onCloseDrawer={handleCloseDrawer}
            />

            {scrimVisible ? (
              <div
                className="dshr-scrim"
                aria-hidden="true"
                onMouseDown={() => { setTocOpen(false); setChatOpen(false) }}
              />
            ) : null}

            {libraryOpen ? (
              <LibraryDialog
                t={t}
                books={snapshot.books}
                importing={importState !== null}
                openingId={openingId}
                deletingId={deletingId}
                onClose={() => setLibraryOpen(false)}
                onImportClick={handleImportClick}
                onImportFiles={importFiles}
                onOpenBook={handleOpenBook}
                onDeleteBook={handleDeleteBook}
              />
            ) : null}
          </>
        )}
      </div>

      {selection !== null && snapshot !== null && activeBook !== null && activeBook.format !== 'pdf' ? (
        <SelectionToolbar
          selection={selection}
          busy={selectionBusy}
          t={t}
          toolbarRef={toolbarRef}
          onCopy={handleCopySelection}
          onMark={handleMarkSelection}
          onQuote={handleQuoteSelection}
        />
      ) : null}

      {highlightEditor !== null && editingHighlight !== undefined && activeBook?.format !== 'pdf' ? (
        <HighlightToolbar
          highlight={editingHighlight}
          position={highlightEditor.position}
          busy={highlightBusy}
          t={t}
          toolbarRef={highlightToolbarRef}
          onColor={handleHighlightColor}
          onDelete={handleHighlightDelete}
        />
      ) : null}

      {importState !== null ? (
        <div className="dshr-import-banner" role="status" aria-live="polite">
          <Spinner size={16} />
          <div className="dshr-import-body">
            <p className="dshr-import-text">
              {importState.current > 0
                ? t('library.importingName', { current: importState.current, total: importState.total, name: importState.name })
                : t('library.importing', { current: importState.current, total: importState.total })}
            </p>
            <div className="dshr-import-track" aria-hidden="true">
              <span style={{ width: `${Math.max(5, (importState.current / Math.max(1, importState.total)) * 100)}%` }} />
            </div>
          </div>
          <button type="button" className="dshr-btn dshr-btn--ghost dshr-btn--sm dshr-import-cancel" onClick={handleCancelImport}>
            {t('library.importCancel')}
          </button>
        </div>
      ) : null}

      {toasts.length > 0 ? (
        <div className="dshr-toasts" aria-live="polite">
          {toasts.map(toast => (
            <div key={toast.id} className={`dshr-toast is-${toast.kind}`} role={toast.kind === 'error' ? 'alert' : 'status'}>
              <span className="dshr-toast-icon" aria-hidden="true">
                {toast.kind === 'success' ? <IconCheck size={14} /> : toast.kind === 'error' ? <IconAlertCircle size={14} /> : <IconInfo size={14} />}
              </span>
              <span className="dshr-toast-text">{toast.text}</span>
              <button
                type="button"
                className="dshr-toast-close"
                onClick={() => dismissToast(toast.id)}
                aria-label={t('common.dismiss')}
                title={t('common.dismiss')}
              >
                <IconX size={13} />
              </button>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  )
}

/** Small fallback glyph for an empty page (kept local to avoid another icon export). */
function IconBookOpenFallback(): React.ReactElement {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2.5 5h5A4.5 4.5 0 0 1 12 9.5V20a4 4 0 0 0-4-3.2H2.5z" />
      <path d="M21.5 5h-5A4.5 4.5 0 0 0 12 9.5V20a4 4 0 0 1 4-3.2h5.5z" />
    </svg>
  )
}
