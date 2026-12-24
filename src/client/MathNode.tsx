/**
 * Rich math rendering for TeX and sanitized MathML.
 *
 * TeX is converted by Temml's internal MathML-tree builder and every node is
 * re-created as a React element: no HTML string is ever parsed or injected.
 * Only whitelisted MathML tags, attributes and style properties are forwarded.
 * Any parse or conversion failure falls back to the readable source text.
 */
import * as React from 'react'
import Temml from 'temml'
import type { MathSpec } from '../shared/contracts'

const h = React.createElement

/** Structural view of Temml's MathML tree nodes and the shared MathTreeNode shape. */
interface RawMathNode {
  type?: string
  text?: string
  attributes?: Record<string, string | number>
  attrs?: Record<string, string | number>
  classes?: string[]
  className?: string
  style?: Record<string, string | number>
  label?: string
  children?: Array<RawMathNode | string>
}

type SafeStyle = Record<string, string | number>

interface SafeMathElement {
  tag: string
  props: Record<string, unknown>
  children: Array<SafeMathElement | string>
}

type SafeMathNode = SafeMathElement | string

/** Runtime-only internal API; validated before use so a Temml change can never crash the page. */
interface TemmlRuntime {
  __renderToMathMLTree?: (tex: string, options: {
    displayMode: boolean
    throwOnError: boolean
    trust: boolean
    strict: 'ignore'
  }) => unknown
}

/** Standard MathML elements Temml emits. `annotation-xml`, `mglyph` and `maction` stay out on purpose. */
const MATHML_TAGS = new Set([
  'math', 'mrow', 'mi', 'mn', 'mo', 'ms', 'mtext', 'mspace',
  'mfrac', 'msqrt', 'mroot', 'mstyle', 'merror', 'mpadded', 'mphantom', 'mfenced', 'menclose',
  'msub', 'msup', 'msubsup', 'munder', 'mover', 'munderover', 'mmultiscripts', 'mprescripts', 'none',
  'mtable', 'mtr', 'mtd', 'mlabeledtr', 'semantics', 'annotation',
])

/** MathML presentation attributes that are inert (no URLs, event handlers, ids or raw style). */
const MATHML_ATTRS = new Set([
  'display', 'displaystyle', 'dir', 'scriptlevel', 'scriptminsize', 'scriptsizemultiplier',
  'mathvariant', 'mathsize', 'mathcolor', 'mathbackground', 'mathdepth',
  'stretchy', 'symmetric', 'largeop', 'movablelimits', 'accent', 'accentunder', 'fence', 'separator',
  'lspace', 'rspace', 'minsize', 'maxsize', 'maxwidth', 'linethickness', 'numalign', 'denomalign',
  'bevelled', 'columnalign', 'rowalign', 'columnspacing', 'rowspacing', 'columnlines', 'rowlines',
  'frame', 'framespacing', 'equalrows', 'equalcolumns', 'side', 'minlabelspacing', 'rowspan',
  'columnspan', 'depth', 'height', 'width', 'voffset', 'notation', 'open', 'close', 'separators',
  'form', 'encoding', 'title', 'alttext',
])

/** Inline style properties that cannot load external resources or reposition the whole page. */
const MATHML_STYLE_KEYS = new Set([
  'color', 'background', 'backgroundColor', 'border', 'borderTop', 'borderBottom', 'borderLeft', 'borderRight',
  'borderColor', 'borderStyle', 'borderWidth', 'borderRadius',
  'padding', 'paddingTop', 'paddingBottom', 'paddingLeft', 'paddingRight',
  'margin', 'marginTop', 'marginBottom', 'marginLeft', 'marginRight',
  'width', 'height', 'minWidth', 'maxWidth', 'minHeight', 'maxHeight',
  'verticalAlign', 'fontWeight', 'fontStyle', 'fontSize', 'fontFamily', 'lineHeight',
  'textAlign', 'textDecoration', 'letterSpacing', 'overflow', 'whiteSpace',
  'position', 'left', 'right', 'top', 'bottom', 'transform', 'justifyContent',
  'mathDepth', 'mathStyle',
])

const COLOR_STYLE_KEYS = new Set(['color', 'background', 'backgroundColor', 'borderColor', 'borderTopColor', 'borderBottomColor', 'borderLeftColor', 'borderRightColor'])
const SAFE_COLOR_VALUE = /^(?:#[0-9a-fA-F]{3,8}|[a-zA-Z]{3,24}|rgba?\(\s*[\d.,%\s]+\s*\)|hsla?\(\s*[\d.,%\s]+(?:deg|rad|grad|turn)?\s*\)|currentColor|transparent|inherit|none)$/
const SAFE_STYLE_VALUE = /^[#(),.%\w\s+\-*/]+$/
const UNSAFE_VALUE = /[<>\\]|url\s*\(|expression\s*\(|javascript\s*:|vbscript\s*:|@import|var\s*\(/i

const TEX_CACHE_LIMIT = 256
const texCache = new Map<string, SafeMathNode | null>()
const mathmlCache = new WeakMap<object, SafeMathNode | null>()

function normalizeTag(type: unknown): string | null {
  if (typeof type !== 'string') return null
  const tag = type.toLowerCase().replace(/^.*:/, '')
  return MATHML_TAGS.has(tag) ? tag : null
}

function cleanAttributeValue(value: unknown): string | null {
  if (typeof value !== 'string') return null
  if (value.length > 240) return null
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) return null
  if (/javascript\s*:|vbscript\s*:|data\s*:\s*text/i.test(value)) return null
  return value
}

function safeClassName(raw: RawMathNode): string | undefined {
  const tokens: string[] = []
  if (Array.isArray(raw.classes)) {
    for (const token of raw.classes) {
      if (typeof token === 'string' && /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(token)) tokens.push(token)
    }
  }
  if (typeof raw.className === 'string') {
    for (const token of raw.className.split(/\s+/)) {
      if (/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(token)) tokens.push(token)
    }
  }
  if (tokens.length === 0) return undefined
  return [...new Set(tokens)].join(' ')
}

function reactStyleKey(key: string): string | null {
  if (!/^[a-zA-Z][a-zA-Z0-9-]*$/.test(key)) return null
  const camel = key.replace(/-([a-z])/g, (_match, letter: string) => letter.toUpperCase())
  return MATHML_STYLE_KEYS.has(camel) ? camel : null
}

function safeStyleValue(key: string, value: unknown): string | number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > 80) return null
  if (UNSAFE_VALUE.test(trimmed) || /[;{}]/.test(trimmed)) return null
  if (COLOR_STYLE_KEYS.has(key)) return SAFE_COLOR_VALUE.test(trimmed) ? trimmed : null
  return SAFE_STYLE_VALUE.test(trimmed) ? trimmed : null
}

function sanitizeStyle(style: unknown): SafeStyle | undefined {
  if (style === null || typeof style !== 'object') return undefined
  const out: SafeStyle = {}
  for (const [rawKey, rawValue] of Object.entries(style as Record<string, unknown>)) {
    const key = reactStyleKey(rawKey)
    if (key === null) continue
    const value = safeStyleValue(key, rawValue)
    if (value === null) continue
    out[key] = value
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/** Recursively turn a raw Temml or sanitized MathML tree node into a safe element description. */
function convertRawNode(input: unknown): SafeMathNode | null {
  if (typeof input === 'string') return input
  if (input === null || typeof input !== 'object') return null
  const raw = input as RawMathNode
  // Temml text leaves are `{ text: '...' }`; sanitized trees use plain string leaves.
  if (typeof raw.text === 'string') return raw.text
  const tag = normalizeTag(raw.type)
  if (tag === null) return null

  const props: Record<string, unknown> = {}
  for (const source of [raw.attributes, raw.attrs]) {
    if (source === null || typeof source !== 'object') continue
    for (const [name, value] of Object.entries(source)) {
      const lower = name.toLowerCase().replace(/^.*:/, '')
      if (!MATHML_ATTRS.has(lower)) continue
      const clean = cleanAttributeValue(value)
      if (clean !== null) props[lower] = clean
    }
  }
  const className = safeClassName(raw)
  if (className !== undefined) props.className = className
  const style = sanitizeStyle(raw.style)
  if (style !== undefined) props.style = style
  if (typeof raw.label === 'string' && raw.label.trim().length > 0 && raw.label.length <= 240) {
    props['aria-label'] = raw.label
  }

  const children = Array.isArray(raw.children) ? convertChildren(raw.children) : []
  return { tag, props, children }
}

/**
 * Convert a child list. Temml sometimes wraps an expression in an anonymous
 * DocumentFragment (no `type`, only `children`/`classes`/`style`); such wrappers
 * are transparent and their children are inlined. Typeless non-containers (for
 * example TeX link/image nodes) are dropped, so they can never smuggle URLs in.
 */
function convertChildren(input: readonly unknown[]): SafeMathNode[] {
  const out: SafeMathNode[] = []
  for (const child of input) {
    if (child !== null && typeof child === 'object') {
      const candidate = child as RawMathNode
      if (typeof candidate.type !== 'string' && typeof candidate.text !== 'string' && Array.isArray(candidate.children)) {
        out.push(...convertChildren(candidate.children))
        continue
      }
    }
    const converted = convertRawNode(child)
    if (converted !== null) out.push(converted)
  }
  return out
}

function rememberTex(key: string, value: SafeMathNode | null): SafeMathNode | null {
  if (texCache.size >= TEX_CACHE_LIMIT && !texCache.has(key)) {
    const oldest = texCache.keys().next().value
    if (oldest !== undefined) texCache.delete(oldest)
  }
  texCache.set(key, value)
  return value
}

function texToSafeTree(math: MathSpec): SafeMathNode | null {
  if (typeof math.source !== 'string') return null
  const cacheKey = `${math.display ? 'D' : 'I'}\u0000${math.source}`
  if (texCache.has(cacheKey)) return texCache.get(cacheKey) ?? null
  let result: SafeMathNode | null = null
  try {
    const runtime = Temml as unknown as TemmlRuntime
    if (typeof runtime.__renderToMathMLTree === 'function') {
      const tree = runtime.__renderToMathMLTree(math.source, {
        displayMode: math.display,
        throwOnError: true,
        trust: false,
        strict: 'ignore',
      })
      result = convertRawNode(tree)
    }
  } catch {
    // Invalid or unsupported TeX: the caller renders the readable source fallback.
    result = null
  }
  return rememberTex(cacheKey, result)
}

function mathmlToSafeTree(math: MathSpec): SafeMathNode | null {
  const tree = math.tree
  if (tree === null || typeof tree !== 'object') return null
  const cached = mathmlCache.get(tree)
  if (cached !== undefined) return cached
  const converted = convertRawNode(tree)
  mathmlCache.set(tree, converted)
  return converted
}

function safeTreeFor(math: MathSpec): SafeMathNode | null {
  if (math === null || typeof math !== 'object') return null
  return math.format === 'mathml' ? mathmlToSafeTree(math) : texToSafeTree(math)
}

function renderSafeNode(node: SafeMathNode, key: string): React.ReactNode {
  if (typeof node === 'string') return node
  const props = { ...node.props, key }
  const children = node.children.map((child, index) => renderSafeNode(child, String(index)))
  return h(node.tag, props, ...children)
}

export interface MathNodeProps {
  math: MathSpec
  className?: string
}

function MathNodeImpl({ math, className }: MathNodeProps): React.ReactElement {
  const tree = React.useMemo<SafeMathNode | null>(() => safeTreeFor(math), [math])
  const display = math.display === true
  const wrapperClass = `${display ? 'dshr-math-block' : 'dshr-math-inline'}${className ? ` ${className}` : ''}`
  const content = tree !== null
    ? renderSafeNode(tree, 'math')
    : h('code', { className: 'dshr-math-fallback' }, typeof math.source === 'string' ? math.source : '')
  return h(
    display ? 'div' : 'span',
    {
      className: wrapperClass,
      'data-math-format': math.format === 'mathml' ? 'mathml' : 'tex',
      'data-math-display': display ? 'block' : 'inline',
    },
    content,
  )
}

/** Memoized: the same MathSpec object never re-converts or re-builds its React subtree needlessly. */
export const MathNode = React.memo(MathNodeImpl) as unknown as (props: MathNodeProps) => React.ReactElement
