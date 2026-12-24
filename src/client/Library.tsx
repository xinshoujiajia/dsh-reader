/**
 * Welcome page, bookshelf grid, library dialog and the shared drag-and-drop import zone.
 * All actions are delegated to ReaderApp; this file holds only presentation + local
 * drag/confirm state.
 */
import * as React from 'react'
import type { BookFormat, BookSummary } from '../shared/contracts'
import type { Translate } from './locales'
import { collectImportableFiles } from './importing'
import { dragHasFiles } from './dom'
import {
  BrandGlyph,
  IconBookOpen,
  IconFileText,
  IconHighlighter,
  IconLibrary,
  IconSparkles,
  IconTrash,
  IconUpload,
  IconX,
  Spinner,
} from './icons'

const h = React.createElement
const Fragment = React.Fragment

export type DeleteBookHandler = (bookId: string) => Promise<boolean>

interface DropZoneBindings {
  onDragEnter: (event: React.DragEvent<HTMLElement>) => void
  onDragOver: (event: React.DragEvent<HTMLElement>) => void
  onDragLeave: (event: React.DragEvent<HTMLElement>) => void
  onDrop: (event: React.DragEvent<HTMLElement>) => void
}

/** Depth-counted file drop zone state. Only reacts to drags that carry files. */
function useFileDrop(onFiles: (files: File[]) => void): { active: boolean; bind: DropZoneBindings } {
  const [active, setActive] = React.useState(false)
  const depthRef = React.useRef(0)
  const onFilesRef = React.useRef(onFiles)
  onFilesRef.current = onFiles

  const bind = React.useMemo<DropZoneBindings>(() => ({
    onDragEnter: (event) => {
      if (!dragHasFiles(event)) return
      event.preventDefault()
      depthRef.current += 1
      setActive(true)
    },
    onDragOver: (event) => {
      if (!dragHasFiles(event)) return
      event.preventDefault()
      event.stopPropagation()
      try {
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
      } catch {
        // Some engines expose a read-only dropEffect during dragover; ignoring is safe.
      }
    },
    onDragLeave: () => {
      if (depthRef.current <= 0) return
      depthRef.current -= 1
      if (depthRef.current === 0) setActive(false)
    },
    onDrop: (event) => {
      if (!dragHasFiles(event)) return
      event.preventDefault()
      event.stopPropagation()
      depthRef.current = 0
      setActive(false)
      const files = collectImportableFiles(event.dataTransfer?.files)
      if (files.length > 0) onFilesRef.current(files)
    },
  }), [])

  return { active, bind }
}

function formatLabel(format: BookFormat): string {
  if (format === 'epub') return 'EPUB'
  if (format === 'pdf') return 'PDF'
  return 'MD'
}

function DropVeil({ t }: { t: Translate }): React.ReactElement {
  return (
    <div className="dshr-dropveil" aria-hidden="true">
      <span className="dshr-dropveil-icon"><IconUpload size={28} /></span>
      <span className="dshr-dropveil-text">{t('library.dropActive')}</span>
    </div>
  )
}

export interface BookGridProps {
  t: Translate
  books: readonly BookSummary[]
  openingId: string | null
  deletingId: string | null
  importing: boolean
  onOpenBook: (bookId: string) => void
  onDeleteBook: DeleteBookHandler
}

function BookCard({ book, t, openingId, deletingId, importing, onOpenBook, onDeleteBook }: {
  book: BookSummary
  t: Translate
  openingId: string | null
  deletingId: string | null
  importing: boolean
  onOpenBook: (bookId: string) => void
  onDeleteBook: DeleteBookHandler
}): React.ReactElement {
  const [confirming, setConfirming] = React.useState(false)
  const opening = openingId === book.id
  const deleting = deletingId === book.id
  const title = book.title.trim() || book.sourceName
  const author = (book.author ?? '').trim() || t('library.authorUnknown')
  const epub = book.format === 'epub'
  const pdf = book.format === 'pdf'
  const formatClass = pdf ? 'pdf' : epub ? 'epub' : 'md'
  const busyOtherDelete = deletingId !== null && deletingId !== book.id

  const confirmDelete = async (): Promise<void> => {
    try {
      await onDeleteBook(book.id)
    } finally {
      setConfirming(false)
    }
  }

  return (
    <article className={`dshr-book-card is-${formatClass}${opening ? ' is-opening' : ''}`}>
      <button
        type="button"
        className="dshr-book-main"
        onClick={() => { if (!opening && !deleting && !confirming) onOpenBook(book.id) }}
        disabled={opening || deleting || importing}
        aria-label={t('library.open', { title })}
        title={t('library.open', { title })}
      >
        <span className="dshr-book-cover" aria-hidden="true">
          <span className="dshr-book-format">{formatLabel(book.format)}</span>
          <span className="dshr-book-cover-glyph">
            {opening ? <Spinner size={24} /> : epub ? <IconBookOpen size={34} strokeWidth={1.5} /> : <IconFileText size={32} strokeWidth={1.5} />}
          </span>
          <span className="dshr-book-spine" />
        </span>
        <span className="dshr-book-info">
          <span className="dshr-book-title">{title}</span>
          <span className="dshr-book-author">{author}</span>
          <span className="dshr-book-meta">
            {pdf ? t('library.metaPdf', { pages: book.pageCount }) : t('library.meta', { chapters: book.chapterCount, pages: book.pageCount })}
          </span>
        </span>
      </button>
      {!confirming && (
        <button
          type="button"
          className="dshr-icon-btn dshr-book-delete"
          aria-label={t('library.delete', { title })}
          title={t('library.delete', { title })}
          onClick={() => setConfirming(true)}
          disabled={deleting || opening || importing || busyOtherDelete}
        >
          <IconTrash size={15} />
        </button>
      )}
      {confirming && (
        <div className="dshr-book-confirm" role="group" aria-label={t('library.deleteConfirm')}>
          <span className="dshr-book-confirm-text">{t('library.deleteConfirm')}</span>
          <span className="dshr-book-confirm-actions">
            <button
              type="button"
              className="dshr-btn dshr-btn--ghost dshr-btn--sm"
              onClick={() => setConfirming(false)}
              disabled={deleting}
              autoFocus
            >
              {t('library.deleteNo')}
            </button>
            <button
              type="button"
              className="dshr-btn dshr-btn--danger dshr-btn--sm"
              onClick={() => { void confirmDelete() }}
              disabled={deleting}
            >
              {deleting ? <Spinner size={13} /> : <IconTrash size={13} />}
              <span>{deleting ? t('library.deleting') : t('library.deleteYes')}</span>
            </button>
          </span>
        </div>
      )}
    </article>
  )
}

export function BookGrid({ t, books, openingId, deletingId, importing, onOpenBook, onDeleteBook }: BookGridProps): React.ReactElement {
  return (
    <div className="dshr-book-grid">
      {books.map(book => (
        <BookCard
          key={book.id}
          book={book}
          t={t}
          openingId={openingId}
          deletingId={deletingId}
          importing={importing}
          onOpenBook={onOpenBook}
          onDeleteBook={onDeleteBook}
        />
      ))}
    </div>
  )
}

export interface LibraryHomeProps {
  t: Translate
  books: readonly BookSummary[]
  importing: boolean
  openingId: string | null
  deletingId: string | null
  onImportClick: () => void
  onImportFiles: (files: File[]) => void
  onOpenBook: (bookId: string) => void
  onDeleteBook: DeleteBookHandler
}

/** Central content shown while no book is open: welcome hero + (when present) the bookshelf. */
export function LibraryHome(props: LibraryHomeProps): React.ReactElement {
  const { t, books, importing, openingId, deletingId, onImportClick, onImportFiles, onOpenBook, onDeleteBook } = props
  const { active, bind } = useFileDrop(onImportFiles)
  const hasBooks = books.length > 0
  return (
    <div className={`dshr-library-view${active ? ' is-dragging' : ''}${hasBooks ? ' has-books' : ''}`} {...bind}>
      <div className="dshr-hero">
        <div className="dshr-hero-mark" aria-hidden="true"><BrandGlyph size={32} /></div>
        <p className="dshr-hero-eyebrow">{t('welcome.eyebrow')}</p>
        <h1 className="dshr-hero-title">{t('welcome.title')}</h1>
        <p className="dshr-hero-desc">{t('welcome.desc')}</p>
        <div className="dshr-hero-actions">
          <button type="button" className="dshr-btn dshr-btn--primary dshr-btn--lg" onClick={onImportClick} disabled={importing}>
            {importing ? <Spinner size={16} /> : <IconUpload size={17} />}
            <span>{t('welcome.import')}</span>
          </button>
        </div>
        <p className="dshr-hero-hint">{active ? t('welcome.dropActive') : t('welcome.dropHint')}</p>
      </div>

      {!hasBooks && (
        <div className="dshr-features">
          <div className="dshr-feature">
            <span className="dshr-feature-icon"><IconBookOpen size={18} /></span>
            <div>
              <p className="dshr-feature-title">{t('welcome.f1.title')}</p>
              <p className="dshr-feature-desc">{t('welcome.f1.desc')}</p>
            </div>
          </div>
          <div className="dshr-feature">
            <span className="dshr-feature-icon"><IconHighlighter size={18} /></span>
            <div>
              <p className="dshr-feature-title">{t('welcome.f2.title')}</p>
              <p className="dshr-feature-desc">{t('welcome.f2.desc')}</p>
            </div>
          </div>
          <div className="dshr-feature">
            <span className="dshr-feature-icon"><IconSparkles size={18} /></span>
            <div>
              <p className="dshr-feature-title">{t('welcome.f3.title')}</p>
              <p className="dshr-feature-desc">{t('welcome.f3.desc')}</p>
            </div>
          </div>
        </div>
      )}

      {hasBooks && (
        <section className="dshr-shelf" aria-label={t('shelf.title')}>
          <div className="dshr-shelf-head">
            <div className="dshr-shelf-heading">
              <h2 className="dshr-shelf-title">{t('shelf.title')}</h2>
              <span className="dshr-pane-count">{t('shelf.count', { n: books.length })}</span>
            </div>
            <p className="dshr-shelf-sub">{t('shelf.subtitle')}</p>
          </div>
          <BookGrid
            t={t}
            books={books}
            openingId={openingId}
            deletingId={deletingId}
            importing={importing}
            onOpenBook={onOpenBook}
            onDeleteBook={onDeleteBook}
          />
        </section>
      )}

      {active && <DropVeil t={t} />}
    </div>
  )
}

export interface LibraryDialogProps {
  t: Translate
  books: readonly BookSummary[]
  importing: boolean
  openingId: string | null
  deletingId: string | null
  onClose: () => void
  onImportClick: () => void
  onImportFiles: (files: File[]) => void
  onOpenBook: (bookId: string) => void
  onDeleteBook: DeleteBookHandler
}

/** The library overlay: opened from the top toolbar, closable from X, backdrop or Escape. */
export function LibraryDialog(props: LibraryDialogProps): React.ReactElement {
  const { t, books, importing, openingId, deletingId, onClose, onImportClick, onImportFiles, onOpenBook, onDeleteBook } = props
  const { active, bind } = useFileDrop(onImportFiles)
  const panelRef = React.useRef<HTMLElement | null>(null)

  // Modal focus handoff: focus the first action on open, trap Tab inside the panel,
  // and return focus to the trigger (the top-bar Library button) when it closes.
  React.useEffect(() => {
    const previous = typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null
    const first = panelRef.current?.querySelector<HTMLElement>('button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled])')
    if (first) {
      try { first.focus() } catch { /* focus is an enhancement */ }
    }
    return () => {
      if (previous && previous.isConnected) {
        try { previous.focus() } catch { /* trigger may have been replaced by a rerender */ }
      }
    }
  }, [])

  const handlePanelKeyDown = (event: React.KeyboardEvent<HTMLElement>): void => {
    if (event.key !== 'Tab') return
    const panel = panelRef.current
    if (!panel) return
    const focusable = Array.from(panel.querySelectorAll<HTMLElement>(
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    )).filter(element => element.getClientRects().length > 0)
    if (focusable.length === 0) return
    const first = focusable[0]
    const last = focusable[focusable.length - 1]
    const current = document.activeElement
    if (event.shiftKey) {
      if (current === first || !panel.contains(current)) {
        event.preventDefault()
        last.focus()
      }
    } else if (current === last || !panel.contains(current)) {
      event.preventDefault()
      first.focus()
    }
  }
  return (
    <div
      className="dshr-library-overlay"
      onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}
    >
      <section
        ref={panelRef}
        className={`dshr-library-panel${active ? ' is-dragging' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label={t('library.title')}
        onKeyDown={handlePanelKeyDown}
        {...bind}
      >
        <header className="dshr-library-head">
          <div className="dshr-library-heading">
            <span className="dshr-library-head-icon" aria-hidden="true"><IconLibrary size={18} /></span>
            <h2 className="dshr-library-title">{t('library.title')}</h2>
            <span className="dshr-pane-count">{t('library.count', { n: books.length })}</span>
          </div>
          <div className="dshr-library-actions">
            <button type="button" className="dshr-btn dshr-btn--primary dshr-btn--sm" onClick={onImportClick} disabled={importing}>
              {importing ? <Spinner size={14} /> : <IconUpload size={15} />}
              <span>{t('library.import')}</span>
            </button>
            <button type="button" className="dshr-icon-btn" onClick={onClose} aria-label={t('library.close')} title={t('library.close')}>
              <IconX size={18} />
            </button>
          </div>
        </header>
        <div className="dshr-library-body">
          {books.length > 0 ? (
            <BookGrid
              t={t}
              books={books}
              openingId={openingId}
              deletingId={deletingId}
              importing={importing}
              onOpenBook={onOpenBook}
              onDeleteBook={onDeleteBook}
            />
          ) : (
            <div className="dshr-library-empty">
              <span className="dshr-library-empty-glyph" aria-hidden="true"><IconUpload size={26} /></span>
              <p className="dshr-library-empty-title">{t('library.emptyTitle')}</p>
              <p className="dshr-library-empty-desc">{t('library.emptyDesc')}</p>
              <button type="button" className="dshr-btn dshr-btn--primary" onClick={onImportClick} disabled={importing} autoFocus>
                {importing ? <Spinner size={15} /> : <IconUpload size={16} />}
                <span>{t('library.import')}</span>
              </button>
            </div>
          )}
        </div>
        <footer className="dshr-library-foot">
          <IconUpload size={14} />
          <span>{active ? t('library.dropActive') : t('library.dropHint')}</span>
        </footer>
        {active && <DropVeil t={t} />}
      </section>
    </div>
  )
}
