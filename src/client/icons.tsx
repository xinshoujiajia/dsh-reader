/**
 * Hand-drawn SVG icon set for DSH Reader. Everything paints with `currentColor`
 * (theme tokens flow through the surrounding text color); no icon library is used.
 */
import * as React from 'react'

const h = React.createElement
const Fragment = React.Fragment

export interface IconProps {
  size?: number
  className?: string
  strokeWidth?: number
}

interface GlyphProps extends IconProps {
  children: React.ReactNode
  fill?: string
}

function Glyph({ size = 18, className, strokeWidth = 1.75, children, fill = 'none' }: GlyphProps): React.ReactElement {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={fill}
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  )
}

/** Book + conversation spark: the project's own glyph, also used as the sidebar panel icon. */
export function BrandGlyph({ size = 22, className, strokeWidth = 1.75 }: IconProps): React.ReactElement {
  return (
    <Glyph size={size} className={className} strokeWidth={strokeWidth}>
      <path d="M10 8.7A3 3 0 0 0 7.1 6.2H2.8v11.3h4.3A3 3 0 0 1 10 19.7z" />
      <path d="M10 8.7a3 3 0 0 1 2.9-2.5h4.3v11.3h-4.3A3 3 0 0 0 10 19.7z" />
      <path d="M20 1.9l.72 1.82 1.82.72-1.82.72L20 6.98l-.72-1.82-1.82-.72 1.82-.72z" fill="currentColor" stroke="none" />
    </Glyph>
  )
}

/** Props supplied by DSH's sidebar.panellist slot. */
export function ReaderPanelIcon({ size = 18, active }: { size?: number; active?: boolean }): React.ReactElement {
  return <BrandGlyph size={size} className={active ? 'dshr-panel-icon is-active' : 'dshr-panel-icon'} strokeWidth={active ? 2 : 1.75} />
}

export function IconBookOpen(props: IconProps): React.ReactElement {
  return (
    <Glyph {...props}>
      <path d="M2.5 5h5A4.5 4.5 0 0 1 12 9.5V20a4 4 0 0 0-4-3.2H2.5z" />
      <path d="M21.5 5h-5A4.5 4.5 0 0 0 12 9.5V20a4 4 0 0 1 4-3.2h5.5z" />
    </Glyph>
  )
}

export function IconList(props: IconProps): React.ReactElement {
  return (
    <Glyph {...props}>
      <path d="M8.5 6.5H21M8.5 12H21M8.5 17.5H21" />
      <path d="M3.5 6.5h.01M3.5 12h.01M3.5 17.5h.01" strokeWidth={2.4} />
    </Glyph>
  )
}

export function IconPanelLeftClose(props: IconProps): React.ReactElement {
  return (
    <Glyph {...props}>
      <rect x="3" y="4" width="18" height="16" rx="2.6" />
      <path d="M9.5 4v16" />
      <path d="M16.8 9.6 14.4 12l2.4 2.4" />
    </Glyph>
  )
}

export function IconLibrary(props: IconProps): React.ReactElement {
  return (
    <Glyph {...props}>
      <rect x="3" y="4.5" width="3.4" height="15" rx="0.8" />
      <rect x="8.3" y="4.5" width="3.4" height="15" rx="0.8" />
      <path d="M14.3 6.4l3.3-.9 3.6 13.5-3.3.9z" />
    </Glyph>
  )
}

export function IconUpload(props: IconProps): React.ReactElement {
  return (
    <Glyph {...props}>
      <path d="M12 15.5V4" />
      <path d="M7.5 8.5 12 4l4.5 4.5" />
      <path d="M4 15.5v3A2.5 2.5 0 0 0 6.5 21h11a2.5 2.5 0 0 0 2.5-2.5v-3" />
    </Glyph>
  )
}

export function IconArrowLeft(props: IconProps): React.ReactElement {
  return (
    <Glyph {...props}>
      <path d="M19 12H5" />
      <path d="m11 6-6 6 6 6" />
    </Glyph>
  )
}

export function IconArrowRight(props: IconProps): React.ReactElement {
  return (
    <Glyph {...props}>
      <path d="M5 12h14" />
      <path d="m13 6 6 6-6 6" />
    </Glyph>
  )
}

export function IconCopy(props: IconProps): React.ReactElement {
  return (
    <Glyph {...props}>
      <rect x="9" y="9" width="11" height="11" rx="2.2" />
      <path d="M5.2 15H4.6A2.1 2.1 0 0 1 2.5 12.9V5.6a2.1 2.1 0 0 1 2.1-2.1h7.3a2.1 2.1 0 0 1 2.1 2.1v.6" />
    </Glyph>
  )
}

export function IconHighlighter(props: IconProps): React.ReactElement {
  return (
    <Glyph {...props}>
      <path d="m9 11-6 6v3h9l3-3" />
      <path d="m22 12-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4z" />
    </Glyph>
  )
}

export function IconQuote(props: IconProps): React.ReactElement {
  return (
    <Glyph {...props}>
      <path d="M9.5 11.2H6.2a1.2 1.2 0 0 1-1.2-1.2V8.2A1.2 1.2 0 0 1 6.2 7h2.1a1.2 1.2 0 0 1 1.2 1.2v3.1c0 2.9-1.4 4.8-4.2 5.8" />
      <path d="M19.5 11.2h-3.3a1.2 1.2 0 0 1-1.2-1.2V8.2A1.2 1.2 0 0 1 16.2 7h2.1a1.2 1.2 0 0 1 1.2 1.2v3.1c0 2.9-1.4 4.8-4.2 5.8" />
    </Glyph>
  )
}

export function IconSend(props: IconProps): React.ReactElement {
  return (
    <Glyph {...props}>
      <path d="M21.5 2.5 10.8 13.2" />
      <path d="M21.5 2.5 14.6 21.5l-3.8-8.3-8.3-3.8z" />
    </Glyph>
  )
}

export function IconStop(props: IconProps): React.ReactElement {
  return (
    <Glyph {...props}>
      <rect x="6" y="6" width="12" height="12" rx="2.6" fill="currentColor" stroke="none" />
    </Glyph>
  )
}

export function IconRefresh(props: IconProps): React.ReactElement {
  return (
    <Glyph {...props}>
      <path d="M21 12a9 9 0 0 0-15.5-6.2L3 8.3" />
      <path d="M3 3.5v4.8h4.8" />
      <path d="M3 12a9 9 0 0 0 15.5 6.2L21 15.7" />
      <path d="M21 20.5v-4.8h-4.8" />
    </Glyph>
  )
}

export function IconPlus(props: IconProps): React.ReactElement {
  return (
    <Glyph {...props}>
      <path d="M12 5v14M5 12h14" />
    </Glyph>
  )
}

export function IconMinus(props: IconProps): React.ReactElement {
  return (
    <Glyph {...props}>
      <path d="M5 12h14" />
    </Glyph>
  )
}

/** Fit page to width: arrows pointing outward between two vertical edges. */
export function IconFitWidth(props: IconProps): React.ReactElement {
  return (
    <Glyph {...props}>
      <path d="M4 5v14M20 5v14" />
      <path d="M8 12h8" />
      <path d="m11 9-3 3 3 3M13 9l3 3-3 3" />
    </Glyph>
  )
}

/** Clockwise 90° rotation arrow for the PDF page. */
export function IconRotate(props: IconProps): React.ReactElement {
  return (
    <Glyph {...props}>
      <path d="M20 11a8 8 0 1 0-2.3 6.4" />
      <path d="M20 4.5V11h-6.2" />
    </Glyph>
  )
}

export function IconX(props: IconProps): React.ReactElement {
  return (
    <Glyph {...props}>
      <path d="M6 6l12 12M18 6 6 18" />
    </Glyph>
  )
}

export function IconSparkles(props: IconProps): React.ReactElement {
  return (
    <Glyph {...props}>
      <path d="M11 3.6l1.75 4.9a2.3 2.3 0 0 0 1.35 1.35l4.9 1.75-4.9 1.75a2.3 2.3 0 0 0-1.35 1.35L11 19.6l-1.75-4.9a2.3 2.3 0 0 0-1.35-1.35L3 11.6l4.9-1.75A2.3 2.3 0 0 0 9.25 8.5z" />
      <path d="M19 2.8v3.4M17.3 4.5h3.4" strokeWidth={1.6} />
    </Glyph>
  )
}

export function IconExternalLink(props: IconProps): React.ReactElement {
  return (
    <Glyph {...props}>
      <path d="M14 4h6v6" />
      <path d="M20 4 11 13" />
      <path d="M18 14v4.5a2.5 2.5 0 0 1-2.5 2.5h-9A2.5 2.5 0 0 1 4 18.5v-9A2.5 2.5 0 0 1 6.5 7H11" />
    </Glyph>
  )
}

export function IconTrash(props: IconProps): React.ReactElement {
  return (
    <Glyph {...props}>
      <path d="M4 7h16" />
      <path d="M9.5 7V4.6h5V7" />
      <path d="m6.5 7 .8 12a2 2 0 0 0 2 1.8h5.4a2 2 0 0 0 2-1.8l.8-12" />
      <path d="M10 11v6M14 11v6" />
    </Glyph>
  )
}

export function IconMoon(props: IconProps): React.ReactElement {
  return (
    <Glyph {...props}>
      <path d="M20.5 14.6A8.6 8.6 0 0 1 9.4 3.5a8.6 8.6 0 1 0 11.1 11.1z" />
    </Glyph>
  )
}

export function IconBolt(props: IconProps): React.ReactElement {
  return (
    <Glyph {...props}>
      <path d="M13.2 2.6 4.6 13.7h6.3l-1 7.7 8.5-11.1h-6.2z" />
    </Glyph>
  )
}

export function IconWrench(props: IconProps): React.ReactElement {
  return (
    <Glyph {...props}>
      <path d="M14.8 6.4a1 1 0 0 0 0 1.4l1.5 1.5a1 1 0 0 0 1.4 0l3-3a6 6 0 0 1-7.9 7.9l-7 7a2.1 2.1 0 0 1-3-3l7-7a6 6 0 0 1 7.9-7.9z" />
    </Glyph>
  )
}

export function IconCheck(props: IconProps): React.ReactElement {
  return (
    <Glyph {...props}>
      <path d="m5 12.6 4.4 4.4L19 7.4" />
    </Glyph>
  )
}

export function IconAlertCircle(props: IconProps): React.ReactElement {
  return (
    <Glyph {...props}>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7.5v5.2" />
      <path d="M12 16.2h.01" strokeWidth={2.3} />
    </Glyph>
  )
}

export function IconChevronDown(props: IconProps): React.ReactElement {
  return (
    <Glyph {...props}>
      <path d="m6 9.2 6 6 6-6" />
    </Glyph>
  )
}

export function IconFileText(props: IconProps): React.ReactElement {
  return (
    <Glyph {...props}>
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
      <path d="M14 3v5h5" />
      <path d="M9 13h6M9 17h4" />
    </Glyph>
  )
}

export function IconInfo(props: IconProps): React.ReactElement {
  return (
    <Glyph {...props}>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 11v5.2" />
      <path d="M12 7.8h.01" strokeWidth={2.3} />
    </Glyph>
  )
}

/** CSS-animated ring spinner that inherits the current text color. */
export function Spinner({ size = 16, className }: { size?: number; className?: string }): React.ReactElement {
  return (
    <span
      className={className ? `dshr-spinner ${className}` : 'dshr-spinner'}
      style={{ width: size, height: size }}
      role="presentation"
      aria-hidden="true"
    />
  )
}
