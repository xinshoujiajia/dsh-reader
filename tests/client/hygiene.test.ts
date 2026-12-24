import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const clientDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/client')
const css = readFileSync(path.join(clientDir, 'styles.css'), 'utf8')
const stripComments = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, '')
const cssCode = stripComments(css)

const ALLOWED_DSW_TOKENS = new Set([
  '--dsw-alias-bg-base',
  '--dsw-alias-bg-layer-1',
  '--dsw-alias-bg-layer-2',
  '--dsw-alias-bg-overlay',
  '--dsw-alias-border-l1',
  '--dsw-alias-border-l2',
  '--dsw-alias-brand-primary',
  '--dsw-alias-label-primary',
  '--dsw-alias-label-secondary',
  '--dsw-alias-state-error-primary',
  '--dsw-alias-state-idle-primary',
  '--dsw-alias-state-success-primary',
  '--dsw-alias-state-warn-primary',
  '--dsw-specific-sidebar-fill',
  '--dsw-font-ui',
])

const OWN_TOKENS = new Set([
  '--dshr-ui', '--dshr-serif', '--dshr-mono', '--dshr-ease',
  '--dshr-shadow-1', '--dshr-shadow-2', '--dshr-shadow-3', '--dshr-arrow-x',
  '--dshr-hl-yellow', '--dshr-hl-green', '--dshr-hl-blue', '--dshr-hl-pink', '--dshr-hl-purple',
  '--dshr-hl-swatch-ink',
])

test('CSS has no hard-coded hex, hsl, named or non-black rgb colors', () => {
  // The five preset highlighter colors (plus their dark swatch checkmark) are the only
  // literals allowed: they must stay recognizably yellow/green/blue/pink/purple in both
  // DSH themes. Every UI color still comes from the theme tokens below.
  const paletteDeclaration = /--dshr-hl-(?:yellow|green|blue|pink|purple|swatch-ink):\s*#[0-9a-fA-F]{6};/g
  const paletteMatches = cssCode.match(paletteDeclaration) ?? []
  assert.equal(paletteMatches.length, 6, 'expected exactly the six highlighter palette literals')
  const themeCss = cssCode.replace(paletteDeclaration, '')
  assert.deepEqual(themeCss.match(/#[0-9a-fA-F]{3,8}\b/g) ?? [], [], 'hex colors outside the highlighter palette are forbidden')
  const rgbMatches = [...themeCss.matchAll(/rgba?\(([^)]*)\)/g)]
  assert.ok(rgbMatches.length > 0, 'expected the few allowed black shadows')
  for (const match of rgbMatches) {
    assert.match(match[1].trim(), /^0\s*,\s*0\s*,\s*0\s*,\s*(?:0?\.\d+|0|1)$/, `only rgba(0,0,0,…) shadows are allowed, found ${match[0]}`)
  }
  assert.equal(/\bhsla?\(/.test(themeCss), false, 'hsl colors are forbidden')
  assert.equal(/\b(?:oklch|oklab|lab|lch)\(/.test(themeCss), false)
  assert.equal(/(?<![-\w])color\(/.test(themeCss), false, 'raw color() functions are forbidden')
  // Exclude hyphens on both sides so CSS keywords (`white-space`) and our own class/modifier
  // names (`.dshr-hl--yellow`, `.dshr-hl-swatch--blue`) are not mistaken for literal colors.
  const named = themeCss.match(/(?<![-\w])(?:white|black|red|blue|green|gray|grey|orange|yellow|purple|pink|silver|navy|teal|maroon|olive|lime|aqua|fuchsia|crimson|gold|brown)(?![-\w])/g) ?? []
  assert.deepEqual(named, [], `named colors are forbidden: ${named.join(', ')}`)
})

test('CSS variable references are limited to confirmed DSH tokens, --dsw-font-ui and our own custom properties', () => {
  for (const match of cssCode.matchAll(/--dsw-[a-z0-9-]+/g)) {
    assert.ok(ALLOWED_DSW_TOKENS.has(match[0]), `unconfirmed DSH token: ${match[0]}`)
  }
  for (const match of cssCode.matchAll(/var\(\s*(--[a-zA-Z0-9-]+)/g)) {
    assert.ok(ALLOWED_DSW_TOKENS.has(match[1]) || OWN_TOKENS.has(match[1]), `unexpected CSS variable: ${match[1]}`)
  }
  // Any color-mix must derive from tokens / transparency / currentColor.
  for (const match of cssCode.matchAll(/color-mix\(([^;{}]*)\)/g)) {
    const inner = match[1]
    assert.match(inner, /^in srgb,/, `color-mix must use srgb: ${match[0]}`)
    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(inner), false)
  }
})

test('root styles, serif reading stack and container breakpoints are present', () => {
  const root = /\.dshr-app\s*\{([^}]*)\}/.exec(cssCode)
  assert.ok(root, 'missing .dshr-app rule')
  const body = root[1]
  for (const declaration of [
    'height: 100%;', 'width: 100%;', 'min-height: 560px;', 'display: flex;', 'flex-direction: column;',
    'overflow: hidden;', 'background: var(--dsw-alias-bg-base);', 'color: var(--dsw-alias-label-primary);',
    'container: dshr-app / inline-size;',
  ]) {
    assert.ok(body.includes(declaration), `.dshr-app is missing "${declaration}"`)
  }
  assert.match(cssCode, /--dshr-serif:\s*"Noto Serif SC", "Source Han Serif SC", "Songti SC", "STSong", "SimSun", Georgia, serif/)
  assert.match(cssCode, /--dshr-ui:\s*var\(--dsw-font-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif\)/)
  assert.ok(cssCode.includes('@container dshr-app (max-width: 1099.98px)'))
  assert.ok(cssCode.includes('@container dshr-app (max-width: 859.98px)'))
  assert.ok(cssCode.includes('prefers-reduced-motion: reduce'))
  assert.ok(cssCode.includes('grid-template-columns: 264px minmax(0, 1fr) clamp(330px, 30cqw, 420px);'))
  assert.match(cssCode, /\.dshr-page \.dshr-hl\s*\{/)
  assert.match(cssCode, /\.dshr-page \.dshr-quote-mark\s*\{/)
})

test('CSS never styles host elements or other plugins: every class selector is dshr-prefixed', () => {
  // Hyphens are word boundaries, so exclude `.dshr-body`-style class names explicitly.
  assert.equal(/(?<![\w-])(?:html|body|:root)(?![\w-])/.test(cssCode), false, 'global element selectors are forbidden')
  const classNames = new Set([...cssCode.matchAll(/\.([a-zA-Z_][\w-]*)/g)].map(match => match[1]))
  // State modifiers (is-open, has-books, …) are only ever allowed in compound selectors
  // that also carry one of our own .dshr-* classes (checked in the selector loop below).
  const modifier = /^(?:is|has)-[a-z0-9-]+$/
  const foreign = [...classNames].filter(name => !name.startsWith('dshr-') && !modifier.test(name))
  assert.deepEqual(foreign, [], `unprefixed class selectors: ${foreign.join(', ')}`)
  // All selectors are scoped under .dshr-app or one of our own classes (keyframes excluded by checking rule preludes).
  for (const match of cssCode.matchAll(/([^{}]+)\{/g)) {
    const prelude = match[1].trim()
    if (prelude.startsWith('@') || /^(?:from|to|\d+%)$/.test(prelude) || prelude.endsWith('%')) continue
    // Split selector lists on top-level commas only (:where(input, textarea, select) stays one selector).
    const selectors: string[] = []
    let depth = 0
    let current = ''
    for (const ch of prelude) {
      if (ch === '(' || ch === '[') depth += 1
      else if (ch === ')' || ch === ']') depth -= 1
      if (ch === ',' && depth === 0) { selectors.push(current.trim()); current = '' } else current += ch
    }
    selectors.push(current.trim())
    for (const selector of selectors) {
      if (!selector) continue
      if (selector.includes('%')) continue
      assert.ok(selector.includes('.dshr-'), `selector is not scoped to a dshr-* class: ${selector}`)
    }
  }
})

test('client source uses only React and relative imports, no DSH runtime modules or global loader assumptions', () => {
  const files = readdirSync(clientDir).filter(name => /\.(tsx?|ts)$/.test(name) && !name.endsWith('.d.ts'))
  assert.ok(files.length >= 15)
  for (const file of files) {
    const source = stripComments(readFileSync(path.join(clientDir, file), 'utf8'))
    for (const match of source.matchAll(/(?:^|\n)\s*import\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g)) {
      const specifier = match[1]
      // `temml` (MIT) and `pdfjs-dist` (Apache-2.0, browser build + types only) are the
      // bundled third-party dependencies allowed in client code; esbuild inlines them into
      // dist/client.js (the PDF.js worker/assets come from the Host's exact asset route)
      // instead of resolving them from the DSH host at runtime.
      const allowed = specifier === 'react'
        || specifier === 'temml'
        || specifier === 'pdfjs-dist'
        || specifier.startsWith('pdfjs-dist/')
        || specifier.startsWith('./')
        || specifier.startsWith('../shared/')
        || specifier.endsWith('.css')
      assert.ok(allowed, `${file} has a disallowed import: ${specifier}`)
    }
    for (const match of source.matchAll(/import\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      const specifier = match[1]
      const allowed = specifier === 'react'
        || specifier === 'pdfjs-dist/build/pdf.mjs'
        || specifier.startsWith('./')
      assert.ok(allowed, `${file} has a disallowed dynamic import: ${specifier}`)
    }
    assert.equal(source.includes('window.__ModuleLoader__'), false, `${file} must not wrap itself in the DSH loader`)
    assert.equal(/dangerouslySetInnerHTML/.test(source.replace(/\/\*[\s\S]*?\*\//g, '')), false, `${file} must render text safely`)
    assert.equal(/\.innerHTML\s*=/.test(source.replace(/\/\*[\s\S]*?\*\//g, '')), false, `${file} must not assign innerHTML`)
  }
})

test('plugin code never appends UI to <body> and the entry only default-exports the plugin', () => {
  const files = readdirSync(clientDir).filter(name => /\.(tsx?|ts)$/.test(name) && !name.endsWith('.d.ts'))
  for (const file of files) {
    const code = stripComments(readFileSync(path.join(clientDir, file), 'utf8'))
    assert.equal(/document\.body\b/.test(code), false, `${file} references document.body`)
    assert.equal(/appendChild\s*\(\s*document\./.test(code), false, `${file} appends to a global document target`)
  }
  const entry = readFileSync(path.join(clientDir, 'index.tsx'), 'utf8')
  assert.match(entry, /export default plugin\b/)
  assert.deepEqual(entry.match(/export\s+(?:const|let|var|function|class|async)\b/g) ?? [], [], 'index.tsx must have no runtime named exports')
  assert.match(entry, /inject:\s*\['slots',\s*'locale'\]/)
  assert.match(entry, /ctx\.slots\.inject\('main'/)
  assert.match(entry, /name:\s*'main'/)
  assert.match(entry, /key:\s*PANEL_ID/)
  assert.match(entry, /ctx\.slots\.inject\('sidebar\.panellist'/)
  const constants = /const NS = '([^']+)'/.exec(entry)
  const panel = /const PANEL_ID = '([^']+)'/.exec(entry)
  assert.equal(constants?.[1], 'reader')
  assert.equal(panel?.[1], 'reader')
})
