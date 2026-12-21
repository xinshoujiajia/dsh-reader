/**
 * React renderer for the safe Markdown AST. Every node is created as a React element
 * from text children only — no HTML strings, no dangerouslySetInnerHTML, no links that
 * navigate away. Links are shown as styled label text with the destination in `title`.
 */
import * as React from 'react'
import {
  parseMarkdown,
  type MarkdownBlock,
  type MarkdownInline,
} from './markdown'

const h = React.createElement
const Fragment = React.Fragment

function renderInlines(nodes: readonly MarkdownInline[], keyPrefix: string): React.ReactNode[] {
  return nodes.map((node, index) => {
    const key = `${keyPrefix}:${index}`
    switch (node.type) {
      case 'text':
        return node.text
      case 'strong':
        return <strong key={key} className="dshr-md-strong">{renderInlines(node.children, key)}</strong>
      case 'emphasis':
        return <em key={key} className="dshr-md-em">{renderInlines(node.children, key)}</em>
      case 'code':
        return <code key={key} className="dshr-md-code">{node.text}</code>
      case 'link':
        return <span key={key} className="dshr-md-link" title={node.href || undefined}>{renderInlines(node.children, key)}</span>
      case 'break':
        return <br key={key} />
      default:
        return null
    }
  })
}

function renderBlocks(blocks: readonly MarkdownBlock[], keyPrefix: string): React.ReactNode[] {
  return blocks.map((block, index) => {
    const key = `${keyPrefix}:${index}`
    switch (block.type) {
      case 'paragraph':
        return <p key={key} className="dshr-md-p">{renderInlines(block.children, key)}</p>
      case 'heading':
        return h(
          `h${block.level}`,
          { key, className: `dshr-md-heading dshr-md-h${block.level}` },
          renderInlines(block.children, key),
        )
      case 'code':
        return (
          <div key={key} className="dshr-md-codeblock">
            {block.language ? <span className="dshr-md-lang" aria-hidden="true">{block.language}</span> : null}
            <pre className="dshr-md-pre" tabIndex={0}><code>{block.text}</code></pre>
          </div>
        )
      case 'quote':
        return <blockquote key={key} className="dshr-md-quote">{renderBlocks(block.children, key)}</blockquote>
      case 'list': {
        const items = block.items.map((item, itemIndex) => {
          const itemKey = `${key}:i${itemIndex}`
          return <li key={itemKey} className="dshr-md-li">{renderInlines(item.children, itemKey)}</li>
        })
        return block.ordered
          ? <ol key={key} className="dshr-md-list dshr-md-ol" start={block.start !== 1 ? block.start : undefined}>{items}</ol>
          : <ul key={key} className="dshr-md-list dshr-md-ul">{items}</ul>
      }
      case 'rule':
        return <hr key={key} className="dshr-md-rule" />
      default:
        return null
    }
  })
}

export interface MarkdownTextProps {
  text: string
  className?: string
}

function MarkdownTextImpl({ text, className }: MarkdownTextProps): React.ReactElement {
  const blocks = React.useMemo(() => parseMarkdown(text), [text])
  return (
    <div className={className ? `dshr-md ${className}` : 'dshr-md'}>
      {renderBlocks(blocks, 'md')}
    </div>
  )
}

/** Memoized safe Markdown view for one assistant reply. */
export const MarkdownText = React.memo(MarkdownTextImpl) as unknown as (props: MarkdownTextProps) => React.ReactElement
