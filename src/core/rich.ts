/** Inline rich-text normalization shared by the Markdown/EPUB parsers. */
import type { InlineMark, InlineNode, InlineText } from '../shared/contracts.ts'
import { collapseWhitespace } from './text.ts'

const INVISIBLE_RE = /[\u00ad\u200b-\u200d\u2060\ufeff]/g
const SPACE_RE = /[\s\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]/

export function textNode(text: string, marks?: InlineMark[], href?: string): InlineText {
  return {
    type: 'text',
    text,
    ...(marks && marks.length > 0 ? { marks: [...marks] } : {}),
    ...(href !== undefined ? { href } : {}),
  }
}

export function inlinePlainText(nodes: readonly InlineNode[]): string {
  let out = ''
  for (const node of nodes) out += node.text
  return out
}

function atomText(text: string): string {
  return collapseWhitespace(text)
}

/**
 * Fold whitespace across rich runs exactly like collapseWhitespace while keeping
 * style runs and atomic math/image nodes. Concatenating node.text yields `text`.
 */
export function normalizeInlineNodes(input: readonly InlineNode[]): { text: string; inline: InlineNode[] } {
  const out: InlineNode[] = []
  let pendingSpace = false
  let emitted = false
  const appendText = (chunk: string, marks?: InlineMark[], href?: string): void => {
    if (!chunk) return
    const last = out[out.length - 1]
    if (last?.type === 'text' && (last.marks ?? []).join('|') === (marks ?? []).join('|') && last.href === href) {
      last.text += chunk
    } else {
      out.push(textNode(chunk, marks, href))
    }
    emitted = true
  }
  const flushPending = (marks?: InlineMark[], href?: string): void => {
    if (!pendingSpace || !emitted) return
    appendText(' ', marks, href)
    pendingSpace = false
  }
  for (const node of input) {
    if (node.type === 'text') {
      const marks = node.marks ?? []
      for (const ch of node.text.replace(INVISIBLE_RE, '')) {
        if (SPACE_RE.test(ch)) {
          if (emitted) pendingSpace = true
          continue
        }
        flushPending(marks, node.href)
        appendText(ch, marks, node.href)
      }
      continue
    }
    const text = atomText(node.text)
    if (!text) continue
    flushPending()
    out.push({ ...node, text })
    emitted = true
  }
  const text = inlinePlainText(out)
  return { text, inline: out }
}

export function markList(remove: InlineMark | undefined, base: readonly InlineMark[]): InlineMark[] {
  if (remove === undefined) return [...base]
  return base.filter(m => m !== remove)
}
