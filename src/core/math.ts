/** Safe MathML normalization and Markdown LaTeX protection helpers. */
import type { MathSpec, MathTreeChild, MathTreeNode } from '../shared/contracts.ts'
import { collapseWhitespace } from './text.ts'

const MATH_TAGS = new Set([
  'math', 'mrow', 'mi', 'mn', 'mo', 'ms', 'mtext', 'mspace', 'mfrac', 'msqrt', 'mroot',
  'mstyle', 'merror', 'mpadded', 'mphantom', 'mfenced', 'menclose', 'mmultiscripts',
  'msub', 'msup', 'msubsup', 'munder', 'mover', 'munderover', 'mtable', 'mtr', 'mtd',
])

const MATH_ATTRS = new Set([
  'display', 'mathvariant', 'mathsize', 'stretchy', 'symmetric', 'movablelimits',
  'accent', 'accentunder', 'fence', 'separator', 'lspace', 'rspace', 'minsize', 'maxsize',
  'linethickness', 'numalign', 'denomalign', 'bevelled', 'columnalign', 'rowalign',
  'columnspacing', 'rowspacing', 'columnlines', 'rowlines', 'frame', 'framespacing',
  'equalrows', 'equalcolumns', 'side', 'minlabelspacing', 'rowspan', 'columnspan',
  'depth', 'height', 'width', 'voffset', 'scriptlevel', 'displaystyle', 'dir', 'notation',
  'open', 'close', 'separators',
])

/** Convert a DOM-like MathML node tree (cheerio) into a bounded, whitelisted JSON tree. */
export function sanitizeMathDom(input: {
  name?: string
  attribs?: Record<string, string>
  children?: unknown[]
  data?: string
}): MathTreeNode | undefined {
  const tag = (input.name ?? '').toLowerCase().replace(/^.*:/, '')
  if (tag === 'annotation' || tag === 'annotation-xml') return undefined
  if (tag === 'semantics') {
    for (const child of input.children ?? []) {
      const item = child as { name?: string; children?: unknown[]; data?: string }
      if (typeof item?.name === 'string' || typeof item?.data === 'string') {
        const converted = sanitizeMathDom(item)
        if (converted) return converted
      }
    }
    return undefined
  }
  if (!MATH_TAGS.has(tag)) return undefined
  const attrs: Record<string, string> = {}
  for (const [key, value] of Object.entries(input.attribs ?? {})) {
    const lower = key.toLowerCase().replace(/^.*:/, '')
    if (MATH_ATTRS.has(lower) && typeof value === 'string') attrs[lower] = value.slice(0, 200)
  }
  const children: MathTreeChild[] = []
  for (const child of input.children ?? []) {
    const item = child as { type?: string; name?: string; children?: unknown[]; data?: string }
    if (item?.type === 'text' || item?.type === 'cdata') {
      const text = String(item.data ?? '')
      if (text) children.push(text)
    } else if (typeof item?.name === 'string') {
      const nested = sanitizeMathDom(item)
      if (nested) children.push(nested)
    }
  }
  return { type: tag, ...(Object.keys(attrs).length > 0 ? { attrs } : {}), children }
}

/** Build an EPUB MathSpec from a DOM math element and its extracted text. */
export function mathSpecFromMathDom(node: {
  attribs?: Record<string, string>
  children?: unknown[]
}, fallback: string, display: boolean, tree: MathTreeNode | undefined): MathSpec {
  return {
    format: 'mathml',
    source: collapseWhitespace(fallback).slice(0, 4000),
    display,
    ...(tree ? { tree } : {}),
  }
}

export interface ProtectedMath {
  source: string
  display: boolean
}

const MARK_OPEN = '\uE000DSHRMATH'
const MARK_CLOSE = '\uE001'
export const MATH_PLACEHOLDER_RE = /\uE000DSHRMATH(\d+)\uE001/g

/**
 * Replace TeX math with private-use placeholders before markdown-it parses so
 * `_`/`*`/`\\` inside formulas cannot be interpreted as Markdown syntax.
 */
export function protectMarkdownMath(input: string): { text: string; math: ProtectedMath[] } {
  const math: ProtectedMath[] = []
  const lines = input.split('\n')
  const out: string[] = []
  let fence: string | null = null
  let i = 0
  const pushMath = (source: string, display: boolean): string => {
    const idx = math.length
    math.push({ source: source.trim(), display })
    return `${MARK_OPEN}${idx}${MARK_CLOSE}`
  }
  while (i < lines.length) {
    const line = lines[i]!
    const fenceMatch = /^\s{0,3}(`{3,}|~{3,})/.exec(line)
    if (fence !== null) {
      out.push(line)
      if (fenceMatch && fenceMatch[1]![0] === fence[0] && fenceMatch[1]!.length >= fence.length) fence = null
      i++
      continue
    }
    if (fenceMatch) {
      fence = fenceMatch[1]!
      out.push(line)
      i++
      continue
    }
    if (/^(?: {4}|\t)/.test(line)) { out.push(line); i++; continue }
    // Multiline display math $$ ... $$ starting on its own line.
    const open = /^\s{0,3}\$\$/.exec(line)
    if (open) {
      const startCol = line.indexOf('$$') + 2
      let endLine = i
      let endCol = -1
      for (; endLine < lines.length; endLine++) {
        const from = endLine === i ? startCol : 0
        const close = lines[endLine]!.indexOf('$$', from)
        if (close !== -1) { endCol = close; break }
      }
      if (endCol !== -1) {
        const bodyParts: string[] = []
        if (endLine === i) {
          // Single-line display math: take only the body between the two "$$".
          bodyParts.push(lines[i]!.slice(startCol, endCol))
        } else {
          bodyParts.push(lines[i]!.slice(startCol))
          for (let k = i + 1; k < endLine; k++) bodyParts.push(lines[k]!)
          bodyParts.push(lines[endLine]!.slice(0, endCol))
        }
        const source = bodyParts.join('\n')
        const tail = lines[endLine]!.slice(endCol + 2)
        if (tail.trim() === '') {
          out.push('', pushMath(source, true), '')
          i = endLine + 1
          continue
        }
      }
    }
    // Inline math within one line, skipping code spans and escaped dollars.
    let result = ''
    let changed = false
    let j = 0
    while (j < line.length) {
      const ch = line[j]!
      if (ch === '\\') {
        result += line.slice(j, Math.min(j + 2, line.length))
        j += 2
        continue
      }
      if (ch === '`') {
        let run = 1
        while (line[j + run] === '`') run++
        const mark = '`'.repeat(run)
        const close = line.indexOf(mark, j + run)
        if (close !== -1) {
          result += line.slice(j, close + run)
          j = close + run
          continue
        }
        result += mark
        j += run
        continue
      }
      if (ch === '$') {
        if (line[j + 1] === '$') {
          const close = line.indexOf('$$', j + 2)
          if (close !== -1) {
            result += `\n\n${pushMath(line.slice(j + 2, close), true)}\n\n`
            changed = true
            j = close + 2
            continue
          }
        } else {
          const close = findInlineDollarClose(line, j + 1)
          if (close !== -1) {
            const body = line.slice(j + 1, close)
            if (body.trim().length > 0 && !/^\s|\s$/.test(body)) {
              result += pushMath(body, false)
              changed = true
              j = close + 1
              continue
            }
          }
        }
      }
      result += ch
      j++
    }
    if (changed) {
      out.push(...result.split('\n'))
    } else out.push(line)
    i++
  }
  return { text: out.join('\n'), math }
}

function findInlineDollarClose(line: string, from: number): number {
  for (let i = from; i < line.length; i++) {
    if (line[i] === '\\') { i++; continue }
    if (line[i] === '$') return i
  }
  return -1
}
