/**
 * Floating selection toolbar. Rendered inside `.dshr-app` (absolutely positioned from
 * pure coordinates) and never portaled. Buttons keep the native selection alive on mousedown.
 */
import * as React from 'react'
import type { ToolbarPosition } from './selection'
import type { Translate } from './locales'
import { IconCopy, IconHighlighter, IconQuote, Spinner } from './icons'

const h = React.createElement
const Fragment = React.Fragment

export const TOOLBAR_WIDTH = 252
export const TOOLBAR_HEIGHT = 42

export interface ActiveSelection {
  chapterIndex: number
  start: number
  end: number
  /** Plain selected text captured from the DOM selection (used for Copy). */
  text: string
  position: ToolbarPosition
}

export interface SelectionToolbarProps {
  selection: ActiveSelection
  busy: 'mark' | 'quote' | null
  t: Translate
  toolbarRef: React.RefObject<HTMLDivElement | null>
  onCopy: () => void
  onMark: () => void
  onQuote: () => void
}

export function SelectionToolbar({ selection, busy, t, toolbarRef, onCopy, onMark, onQuote }: SelectionToolbarProps): React.ReactElement {
  const { position } = selection
  const style = {
    left: `${position.left}px`,
    top: `${position.top}px`,
    width: `${TOOLBAR_WIDTH}px`,
    '--dshr-arrow-x': `${position.arrowX}px`,
  } as React.CSSProperties
  const classes = `dshr-sel-toolbar${position.placement === 'bottom' ? ' is-bottom' : ''}`
  const stop = (event: React.MouseEvent): void => { event.preventDefault() }
  return (
    <div
      ref={toolbarRef}
      className={classes}
      style={style}
      role="toolbar"
      aria-label={t('sel.toolbarLabel')}
      aria-orientation="horizontal"
    >
      <button
        type="button"
        className="dshr-sel-btn"
        title={t('sel.copyTitle')}
        aria-label={t('sel.copyTitle')}
        onMouseDown={stop}
        onClick={onCopy}
        disabled={busy !== null}
      >
        <IconCopy size={15} />
        <span>{t('sel.copy')}</span>
      </button>
      <span className="dshr-sel-divider" aria-hidden="true" />
      <button
        type="button"
        className="dshr-sel-btn"
        title={t('sel.markTitle')}
        aria-label={t('sel.markTitle')}
        onMouseDown={stop}
        onClick={onMark}
        disabled={busy !== null}
      >
        {busy === 'mark' ? <Spinner size={14} /> : <IconHighlighter size={15} />}
        <span>{t('sel.mark')}</span>
      </button>
      <span className="dshr-sel-divider" aria-hidden="true" />
      <button
        type="button"
        className="dshr-sel-btn"
        title={t('sel.quoteTitle')}
        aria-label={t('sel.quoteTitle')}
        onMouseDown={stop}
        onClick={onQuote}
        disabled={busy !== null}
      >
        {busy === 'quote' ? <Spinner size={14} /> : <IconQuote size={15} />}
        <span>{t('sel.quote')}</span>
      </button>
    </div>
  )
}
