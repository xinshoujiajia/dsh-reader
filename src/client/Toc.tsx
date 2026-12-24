/** Left table-of-contents column / overlay. Clicking an entry always jumps by page index. */
import * as React from 'react'
import type { Book } from '../shared/contracts'
import type { Translate } from './locales'
import { findActivePdfOutlineIndex, findActiveTocIndex } from './toc-model'
import { IconBookOpen, IconList, IconPanelLeftClose } from './icons'

const h = React.createElement
const Fragment = React.Fragment

export interface TocProps {
  t: Translate
  book: Book | null
  bookLoading: boolean
  pageIndex: number
  chapterIndex: number | null
  onJump: (pageIndex: number) => void
  onCollapse: () => void
  onOpenLibrary: () => void
}

export function Toc({ t, book, bookLoading, pageIndex, chapterIndex, onJump, onCollapse, onOpenLibrary }: TocProps): React.ReactElement {
  const entries = book?.toc ?? []
  const isPdf = book?.format === 'pdf'
  const pdf = isPdf ? book?.pdf : undefined
  const outline = pdf?.outline ?? []
  const activeIndex = book
    ? (isPdf ? findActivePdfOutlineIndex(outline, pageIndex) : findActiveTocIndex(entries, pageIndex, chapterIndex))
    : -1
  const itemCount = isPdf ? outline.length : entries.length
  const listRef = React.useRef<HTMLDivElement | null>(null)

  React.useEffect(() => {
    if (activeIndex < 0) return
    const list = listRef.current
    if (!list) return
    const active = list.querySelector<HTMLElement>('[data-active="true"]')
    if (!active) return
    // Scroll only the TOC list (never the page): compute a contained target scrollTop.
    const top = active.offsetTop
    const bottom = top + active.offsetHeight
    if (top < list.scrollTop + 28) list.scrollTop = Math.max(0, top - 36)
    else if (bottom > list.scrollTop + list.clientHeight - 28) list.scrollTop = bottom - list.clientHeight + 36
  }, [activeIndex, itemCount, book?.id])

  let body: React.ReactNode
  if (book && isPdf) {
    if (outline.length > 0) {
      body = (
        <>
          <nav className="dshr-toc-list dshr-toc-list--pdf" ref={listRef} aria-label={t('toc.title')}>
            {outline.map((entry, index) => {
              const active = index === activeIndex
              const unresolved = !Number.isFinite(entry.pageIndex) || entry.pageIndex < 0
              const depth = Math.min(6, Math.max(0, Math.round(entry.level) - 1))
              const title = entry.title || t('toc.pdfUntitled')
              return (
                <button
                  key={`pdf:${index}`}
                  type="button"
                  className={`dshr-toc-item dshr-toc-item--pdf${active ? ' is-active' : ''}${unresolved ? ' is-disabled' : ''}`}
                  style={{ paddingLeft: `${14 + depth * 14}px` }}
                  title={unresolved ? t('toc.pdfUnresolved') : t('toc.entryTitle', { page: entry.pageIndex + 1 })}
                  aria-current={active ? 'location' : undefined}
                  data-active={active ? 'true' : 'false'}
                  data-level={depth + 1}
                  disabled={unresolved}
                  onClick={() => { if (!unresolved) onJump(entry.pageIndex) }}
                >
                  <span className="dshr-toc-item-title">{title}</span>
                  <span className="dshr-toc-item-page" aria-hidden="true">{unresolved ? '—' : entry.pageIndex + 1}</span>
                </button>
              )
            })}
          </nav>
          {pdf?.outlineTruncated === true ? (
            <p className="dshr-toc-note">{t('toc.pdfTruncated', { n: outline.length })}</p>
          ) : null}
        </>
      )
    } else {
      body = (
        <div className="dshr-toc-empty">
          <span className="dshr-empty-glyph"><IconBookOpen size={22} /></span>
          <p className="dshr-empty-title">{t('toc.pdfEmptyTitle')}</p>
          <p className="dshr-empty-desc">{t('toc.pdfEmptyDesc', { pages: pdf?.pageCount ?? 0 })}</p>
        </div>
      )
    }
  } else if (book && entries.length > 0) {
    body = (
      <nav className="dshr-toc-list" ref={listRef} aria-label={t('toc.title')}>
        {entries.map((entry, index) => {
          const active = index === activeIndex
          const depth = Math.min(4, Math.max(0, Math.round(entry.level) - 1))
          return (
            <button
              key={`${entry.id}:${index}`}
              type="button"
              className={active ? 'dshr-toc-item is-active' : 'dshr-toc-item'}
              style={{ paddingLeft: `${14 + depth * 14}px` }}
              title={t('toc.entryTitle', { page: entry.pageIndex + 1 })}
              aria-current={active ? 'location' : undefined}
              data-active={active ? 'true' : 'false'}
              data-level={depth + 1}
              onClick={() => onJump(entry.pageIndex)}
            >
              <span className="dshr-toc-item-title">{entry.title || t('chat.sessionFallback')}</span>
              <span className="dshr-toc-item-page" aria-hidden="true">{entry.pageIndex + 1}</span>
            </button>
          )
        })}
      </nav>
    )
  } else if (bookLoading && !book) {
    body = (
      <div className="dshr-toc-skeleton" aria-hidden="true">
        <span style={{ width: '72%' }} /><span style={{ width: '56%' }} /><span style={{ width: '80%' }} />
        <span style={{ width: '48%' }} /><span style={{ width: '66%' }} /><span style={{ width: '58%' }} />
      </div>
    )
  } else if (!book) {
    body = (
      <div className="dshr-toc-empty">
        <span className="dshr-empty-glyph"><IconList size={22} /></span>
        <p className="dshr-empty-title">{t('toc.noBook')}</p>
        <button type="button" className="dshr-linkbtn" onClick={onOpenLibrary}>{t('toc.openBook')}</button>
      </div>
    )
  } else {
    body = (
      <div className="dshr-toc-empty">
        <span className="dshr-empty-glyph"><IconBookOpen size={22} /></span>
        <p className="dshr-empty-title">{t('toc.emptyTitle')}</p>
        <p className="dshr-empty-desc">{t('toc.emptyDesc')}</p>
      </div>
    )
  }

  return (
    <div className="dshr-toc-inner">
      <div className="dshr-toc-head">
        <div className="dshr-toc-heading">
          <span className="dshr-eyebrow-icon"><IconList size={15} /></span>
          <h2 className="dshr-pane-title">{t('toc.title')}</h2>
          <span className="dshr-pane-count">
            {isPdf ? t('toc.pdfCount', { n: outline.length }) : t('toc.count', { n: entries.length })}
          </span>
        </div>
        <button
          type="button"
          className="dshr-icon-btn"
          onClick={onCollapse}
          title={t('toc.collapse')}
          aria-label={t('toc.collapse')}
        >
          <IconPanelLeftClose size={17} />
        </button>
      </div>
      {body}
    </div>
  )
}
