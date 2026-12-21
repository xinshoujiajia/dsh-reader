/**
 * Small, dependency-free, HTML-free Markdown parser for assistant replies.
 *
 * Supported: fenced code blocks (``` / ~~~), ATX headings (# … ######), unordered and
 * ordered lists, blockquotes, horizontal rules, paragraphs with line breaks, and inline
 * **strong**, __strong__, *emphasis*, _emphasis_, ***both***, `code` and [links](url).
 * Nothing is ever emitted as raw HTML: every character of the source ends up in a text
 * node of a known AST node, which the React renderer places as text children.
 */

export type MarkdownInline =
  | { type: 'text'; text: string }
  | { type: 'strong'; children: MarkdownInline[] }
  | { type: 'emphasis'; children: MarkdownInline[] }
  | { type: 'code'; text: string }
  | { type: 'link'; href: string; children: MarkdownInline[] }
  | { type: 'break' }

export interface MarkdownListItem {
  children: MarkdownInline[]
}

export type MarkdownHeadingLevel = 1 | 2 | 3 | 4 | 5 | 6

export type MarkdownBlock =
  | { type: 'paragraph'; children: MarkdownInline[] }
  | { type: 'heading'; level: MarkdownHeadingLevel; children: MarkdownInline[] }
  | { type: 'code'; language: string; text: string }
  | { type: 'list'; ordered: boolean; start: number; items: MarkdownListItem[] }
  | { type: 'quote'; children: MarkdownBlock[] }
  | { type: 'rule' }

const MAX_INLINE_DEPTH = 12
const MAX_BLOCK_DEPTH = 6
const ESCAPABLE = '\\`*_{}[]()#+-.!>~|'

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9]/.test(ch)
}

function isSpaceChar(ch: string | undefined): boolean {
  return ch === undefined || /\s/.test(ch)
}

function pushText(nodes: MarkdownInline[], text: string): void {
  if (!text) return
  const last = nodes[nodes.length - 1]
  if (last !== undefined && last.type === 'text') last.text += text
  else nodes.push({ type: 'text', text })
}

/** Parse `[label](url)` starting at the `[` at index `open`. Returns null when malformed. */
function matchLink(source: string, open: number): { label: string; href: string; end: number } | null {
  let depth = 0
  let close = -1
  for (let i = open; i < source.length; i += 1) {
    const ch = source[i]
    if (ch === '\\') { i += 1; continue }
    if (ch === '[') depth += 1
    else if (ch === ']') {
      depth -= 1
      if (depth === 0) { close = i; break }
    }
  }
  if (close === -1 || source[close + 1] !== '(') return null

  let parens = 0
  let endParen = -1
  for (let i = close + 1; i < source.length; i += 1) {
    const ch = source[i]
    if (ch === '\\') { i += 1; continue }
    if (ch === '\n') return null
    if (ch === '(') parens += 1
    else if (ch === ')') {
      parens -= 1
      if (parens === 0) { endParen = i; break }
    }
  }
  if (endParen === -1) return null

  const label = source.slice(open + 1, close)
  let target = source.slice(close + 2, endParen).trim()
  if (target.startsWith('<')) {
    const gt = target.indexOf('>')
    if (gt > 0) target = target.slice(1, gt)
  } else {
    const ws = target.search(/\s/)
    if (ws >= 0) target = target.slice(0, ws)
  }
  // Links are rendered as styled text only, never navigated; still strip control characters.
  const href = target.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 2048)
  return { label, href, end: endParen + 1 }
}

/** Whether a delimiter run of exactly `run` characters at `i` may open emphasis/strong. */
function canOpenDelimiter(source: string, i: number, ch: string, run: number): boolean {
  const next = source[i + run]
  if (isSpaceChar(next) || next === ch) return false
  if (ch === '_' && isWordChar(source[i - 1])) return false
  return true
}

/**
 * Find the closing delimiter run for an opener. Closing runs must be their own exact
 * run (not part of a longer asterisk run) and must follow a non-space character.
 * A run of three trailing asterisks closes `**text *em***` at its last two characters.
 */
function findClosingDelimiter(source: string, ch: string, run: number, from: number): number {
  const delim = ch.repeat(run)
  let idx = source.indexOf(delim, from)
  while (idx !== -1) {
    const before = source[idx - 1]
    const after = source[idx + run]
    const beforeOk = idx > from && before !== undefined && !/\s/.test(before)
    if (beforeOk) {
      if (run === 2 && ch === '*' && after === ch && source[idx + 2] === ch && source[idx + 3] !== ch && before !== ch) {
        // "... *em***" — the last two stars close the strong span opened before the emphasis.
        return idx + 1
      }
      if (before !== ch && after !== ch) {
        if (!(ch === '_' && isWordChar(after))) return idx
      }
    }
    idx = source.indexOf(delim, idx + 1)
  }
  return -1
}

/** Parse inline Markdown into a safe AST. Unclosed markers stay literal text. */
export function parseInline(source: string, depth = 0): MarkdownInline[] {
  if (!source) return []
  if (depth > MAX_INLINE_DEPTH) return [{ type: 'text', text: source }]
  const nodes: MarkdownInline[] = []
  const length = source.length
  let i = 0

  while (i < length) {
    const ch = source[i]

    if (ch === '\n') {
      nodes.push({ type: 'break' })
      i += 1
      continue
    }

    if (ch === '\\' && i + 1 < length && ESCAPABLE.includes(source[i + 1])) {
      pushText(nodes, source[i + 1])
      i += 2
      continue
    }

    if (ch === '`') {
      let run = 1
      while (i + run < length && source[i + run] === '`') run += 1
      const fence = '`'.repeat(run)
      let search = i + run
      let close = -1
      while (search < length) {
        const candidate = source.indexOf(fence, search)
        if (candidate === -1) break
        const exactBefore = source[candidate - 1] !== '`'
        const exactAfter = source[candidate + run] !== '`'
        if (exactBefore && exactAfter) { close = candidate; break }
        search = candidate + 1
      }
      if (close !== -1) {
        let code = source.slice(i + run, close)
        if (code.length >= 2 && code.startsWith(' ') && code.endsWith(' ') && code.trim().length > 0) {
          code = code.slice(1, -1)
        }
        nodes.push({ type: 'code', text: code.replace(/\n/g, ' ') })
        i = close + run
        continue
      }
      pushText(nodes, fence)
      i += run
      continue
    }

    if (ch === '!' && source[i + 1] === '[') {
      const image = matchLink(source, i + 1)
      if (image !== null) {
        // Images are never fetched; their alt text is shown as plain styled text.
        const children = image.label ? parseInline(image.label, depth + 1) : [{ type: 'text' as const, text: image.href }]
        nodes.push({ type: 'link', href: image.href, children })
        i = image.end
        continue
      }
    }

    if (ch === '[') {
      const link = matchLink(source, i)
      if (link !== null) {
        const children = link.label ? parseInline(link.label, depth + 1) : [{ type: 'text' as const, text: link.href }]
        if (children.length > 0) {
          nodes.push({ type: 'link', href: link.href, children })
          i = link.end
          continue
        }
      }
    }

    if (ch === '*' || ch === '_') {
      if (source.startsWith(ch.repeat(3), i) && canOpenDelimiter(source, i, ch, 3)) {
        const close = findClosingDelimiter(source, ch, 3, i + 3)
        if (close !== -1) {
          nodes.push({
            type: 'strong',
            children: [{ type: 'emphasis', children: parseInline(source.slice(i + 3, close), depth + 1) }],
          })
          i = close + 3
          continue
        }
      }
      if (source.startsWith(ch.repeat(2), i) && canOpenDelimiter(source, i, ch, 2)) {
        const close = findClosingDelimiter(source, ch, 2, i + 2)
        if (close !== -1) {
          nodes.push({ type: 'strong', children: parseInline(source.slice(i + 2, close), depth + 1) })
          i = close + 2
          continue
        }
      }
      if (canOpenDelimiter(source, i, ch, 1)) {
        const close = findClosingDelimiter(source, ch, 1, i + 1)
        if (close !== -1) {
          nodes.push({ type: 'emphasis', children: parseInline(source.slice(i + 1, close), depth + 1) })
          i = close + 1
          continue
        }
      }
      pushText(nodes, ch)
      i += 1
      continue
    }

    pushText(nodes, ch)
    i += 1
  }

  return nodes
}

const HEADING_RE = /^\s{0,3}(#{1,6})[ \t]+(.*)$/
const FENCE_OPEN_RE = /^\s{0,3}(`{3,}|~{3,})[ \t]*([^\s`]*)[^`]*$/
const FENCE_CLOSE_RE = /^\s{0,3}(`{3,}|~{3,})[ \t]*$/
const RULE_RE = /^\s{0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/
const QUOTE_RE = /^\s{0,3}>[ \t]?(.*)$/
const UL_RE = /^ {0,3}([-*+])[ \t]+(.*)$/
const OL_RE = /^ {0,3}(\d{1,9})[.)][ \t]+(.*)$/

function isBlockStart(line: string): boolean {
  return HEADING_RE.test(line) || FENCE_OPEN_RE.test(line) || RULE_RE.test(line) || QUOTE_RE.test(line)
    || UL_RE.test(line) || OL_RE.test(line)
}

function matchFenceOpen(line: string): { marker: string; language: string } | null {
  const match = FENCE_OPEN_RE.exec(line)
  if (!match) return null
  return { marker: match[1], language: match[2].replace(/[^\w+#.-]/g, '').slice(0, 24) }
}

function parseBlocks(lines: readonly string[], depth: number): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]

    if (line.trim() === '') {
      i += 1
      continue
    }

    // Fenced code block: everything is literal until the matching closing fence.
    const fence = matchFenceOpen(line)
    if (fence !== null) {
      const markerChar = fence.marker[0]
      const markerLength = fence.marker.length
      const codeLines: string[] = []
      i += 1
      while (i < lines.length) {
        const closeMatch = FENCE_CLOSE_RE.exec(lines[i])
        if (closeMatch && closeMatch[1][0] === markerChar && closeMatch[1].length >= markerLength) {
          i += 1
          break
        }
        codeLines.push(lines[i])
        i += 1
      }
      blocks.push({ type: 'code', language: fence.language, text: codeLines.join('\n') })
      continue
    }

    const heading = HEADING_RE.exec(line)
    if (heading) {
      const level = Math.min(6, heading[1].length) as MarkdownHeadingLevel
      const content = heading[2].replace(/[ \t]+#+[ \t]*$/, '').trim()
      blocks.push({ type: 'heading', level, children: parseInline(content) })
      i += 1
      continue
    }

    if (RULE_RE.test(line)) {
      blocks.push({ type: 'rule' })
      i += 1
      continue
    }

    if (QUOTE_RE.test(line)) {
      const quoteLines: string[] = []
      while (i < lines.length) {
        const quoted = QUOTE_RE.exec(lines[i])
        if (!quoted) break
        quoteLines.push(quoted[1])
        i += 1
      }
      const children: MarkdownBlock[] = depth >= MAX_BLOCK_DEPTH
        ? [{ type: 'paragraph', children: parseInline(quoteLines.join('\n').trim()) }]
        : parseBlocks(quoteLines, depth + 1)
      blocks.push({ type: 'quote', children })
      continue
    }

    const unordered = UL_RE.exec(line)
    const orderedMatch = unordered ? null : OL_RE.exec(line)
    if (unordered || orderedMatch) {
      const ordered = orderedMatch !== null
      const items: MarkdownListItem[] = []
      let start = 1
      let consumed = false
      while (i < lines.length) {
        const marker = ordered ? OL_RE.exec(lines[i]) : UL_RE.exec(lines[i])
        if (!marker) break
        if (!consumed) {
          start = ordered ? Number(marker[1]) : 1
          consumed = true
        }
        const parts: string[] = [marker[2].trim()]
        i += 1
        while (i < lines.length) {
          const next = lines[i]
          if (next.trim() === '') {
            let j = i + 1
            while (j < lines.length && lines[j].trim() === '') j += 1
            if (j >= lines.length) { i = j; break }
            const after = lines[j]
            const afterMarker = ordered ? OL_RE.test(after) : UL_RE.test(after)
            if (afterMarker) { i = j; break }
            if (/^[ \t]{2,}\S/.test(after) && !isBlockStart(after)) {
              parts.push(after.trim())
              i = j + 1
              continue
            }
            // A blank line followed by unindented non-item content ends the list.
            break
          }
          if (ordered ? OL_RE.test(next) : UL_RE.test(next)) break
          if (isBlockStart(next)) break
          parts.push(next.trim())
          i += 1
        }
        items.push({ children: parseInline(parts.join('\n')) })
        if (i < lines.length) {
          const nextIsSameMarker = ordered ? OL_RE.test(lines[i]) : UL_RE.test(lines[i])
          if (!nextIsSameMarker) break
        }
      }
      blocks.push({ type: 'list', ordered, start, items })
      continue
    }

    // Paragraph: consecutive plain lines; soft breaks are preserved as <br> in the renderer.
    const paragraphLines: string[] = []
    while (i < lines.length) {
      const current = lines[i]
      if (current.trim() === '') break
      if (paragraphLines.length > 0 && isBlockStart(current)) break
      paragraphLines.push(current.trim())
      i += 1
    }
    blocks.push({ type: 'paragraph', children: parseInline(paragraphLines.join('\n')) })
  }

  return blocks
}

/** Parse a Markdown document into a safe block AST. Never throws on malformed input. */
export function parseMarkdown(source: string): MarkdownBlock[] {
  if (!source) return []
  const normalized = source.replace(/\r\n?/g, '\n').replace(/\u0000/g, '')
  return parseBlocks(normalized.split('\n'), 0)
}

/** Plain-text projection of the AST (used by tests to prove no source characters are dropped or turned into HTML). */
export function markdownPlainText(blocks: readonly MarkdownBlock[]): string {
  const inlineText = (nodes: readonly MarkdownInline[]): string => nodes.map((node) => {
    switch (node.type) {
      case 'text': return node.text
      case 'code': return node.text
      case 'break': return '\n'
      case 'link': return inlineText(node.children)
      case 'strong':
      case 'emphasis':
        return inlineText(node.children)
    }
  }).join('')
  return blocks.map((block) => {
    switch (block.type) {
      case 'paragraph':
      case 'heading':
        return inlineText(block.children)
      case 'code': return block.text
      case 'quote': return markdownPlainText(block.children)
      case 'list': return block.items.map(item => inlineText(item.children)).join('\n')
      case 'rule': return ''
    }
  }).join('\n')
}
