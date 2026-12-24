/**
 * Floating editor shown when a highlighted passage is clicked: five preset color
 * swatches and one delete action. It uses the same in-root absolute positioning and
 * arrow geometry as SelectionToolbar; there is no full color picker.
 */
import * as React from 'react'
import { HIGHLIGHT_COLORS, type HighlightColor, type ReadingReference } from '../shared/contracts'
import type { ToolbarPosition } from './selection'
import type { Translate } from './locales'
import { IconCheck, IconTrash, Spinner } from './icons'

const h = React.createElement
const Fragment = React.Fragment

export const HIGHLIGHT_TOOLBAR_WIDTH = 268
export const HIGHLIGHT_TOOLBAR_HEIGHT = 42

const COLOR_LABEL_KEYS = {
  yellow: 'hl.colorYellow',
  green: 'hl.colorGreen',
  blue: 'hl.colorBlue',
  pink: 'hl.colorPink',
  purple: 'hl.colorPurple',
} as const

export interface HighlightToolbarProps {
  highlight: Pick<ReadingReference, 'id' | 'color'>
  position: ToolbarPosition
  busy: boolean
  t: Translate
  toolbarRef: React.RefObject<HTMLDivElement | null>
  onColor: (color: HighlightColor) => void
  onDelete: () => void
}

export function HighlightToolbar({
  highlight,
  position,
  busy,
  t,
  toolbarRef,
  onColor,
  onDelete,
}: HighlightToolbarProps): React.ReactElement {
  const current = highlight.color ?? 'yellow'
  const style = {
    left: `${position.left}px`,
    top: `${position.top}px`,
    width: `${HIGHLIGHT_TOOLBAR_WIDTH}px`,
    '--dshr-arrow-x': `${position.arrowX}px`,
  } as React.CSSProperties
  const classes = `dshr-sel-toolbar dshr-hl-toolbar${position.placement === 'bottom' ? ' is-bottom' : ''}`
  const stop = (event: React.MouseEvent): void => { event.preventDefault() }
  return (
    <div
      ref={toolbarRef}
      className={classes}
      style={style}
      role="toolbar"
      aria-label={t('hl.toolbarLabel')}
      aria-orientation="horizontal"
      data-hl-toolbar="true"
    >
      <div className="dshr-hl-swatches" role="radiogroup" aria-label={t('hl.colorLabel')}>
        {HIGHLIGHT_COLORS.map((color) => {
          const active = current === color
          const label = t(COLOR_LABEL_KEYS[color])
          return (
            <button
              key={color}
              type="button"
              role="radio"
              aria-checked={active}
              aria-label={label}
              title={label}
              className={`dshr-hl-swatch dshr-hl-swatch--${color}${active ? ' is-active' : ''}`}
              data-hl-color={color}
              onMouseDown={stop}
              onClick={() => onColor(color)}
              disabled={busy}
            >
              {active ? <IconCheck size={13} /> : null}
            </button>
          )
        })}
      </div>
      <span className="dshr-sel-divider" aria-hidden="true" />
      <button
        type="button"
        className="dshr-sel-btn dshr-hl-delete"
        title={t('hl.deleteTitle')}
        aria-label={t('hl.deleteTitle')}
        onMouseDown={stop}
        onClick={onDelete}
        disabled={busy}
      >
        {busy ? <Spinner size={14} /> : <IconTrash size={15} />}
        <span>{t('hl.delete')}</span>
      </button>
    </div>
  )
}
