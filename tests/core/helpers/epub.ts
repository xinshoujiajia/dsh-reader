/**
 * Test helpers for building small synthetic EPUB archives in memory.
 * Nothing here is imported by src/core; it only exists to exercise the parser.
 */
import JSZip from 'jszip'

export interface NavNode {
  title: string
  href: string
  children?: NavNode[]
}

export interface SimpleChapter {
  id: string
  /** href relative to the OPF directory (may be percent-encoded). */
  href: string
  /** Inner XHTML of <body>. */
  body: string
  title?: string
  linear?: 'yes' | 'no'
  mediaType?: string
  properties?: string
}

export interface SimpleNcx {
  href?: string
  id?: string
  /** Full NCX XML; takes precedence over entries. */
  xml?: string
  entries?: NavNode[]
  /** Include the NCX in the manifest (default true). */
  manifest?: boolean
  /** Omit the spine toc="..." attribute (default false). */
  omitSpineToc?: boolean
}

export interface SimpleEpubSpec {
  title?: string
  creators?: string[]
  language?: string
  opfDir?: string
  version?: string
  chapters: SimpleChapter[]
  spineOrder?: string[]
  includeNav?: boolean
  navHref?: string
  navProperties?: string
  /** Full nav XHTML; takes precedence over navEntries. */
  navXml?: string
  navEntries?: NavNode[]
  ncx?: SimpleNcx
  extraManifest?: Array<{ id: string; href: string; mediaType: string; properties?: string }>
  extraFiles?: Record<string, string | Uint8Array>
  omitContainer?: boolean
  containerXml?: string
  containerFullPath?: string
  /** Full OPF XML; takes precedence over generated markup. */
  opfXml?: string
  omitOpf?: boolean
  metadataXml?: string
  manifestXml?: string
  spineXml?: string
  includeMimetype?: boolean
}

export function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

export function wrapXhtml(body: string, title = 'Test'): string {
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<!DOCTYPE html>',
    '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="zh-CN" lang="zh-CN">',
    `<head><title>${escapeXml(title)}</title></head>`,
    `<body>${body}</body>`,
    '</html>',
  ].join('\n')
}

export function navXhtml(entries: NavNode[], extra = ''): string {
  const list = (nodes: NavNode[]): string =>
    `<ol>${nodes
      .map((node) => `<li><a href="${escapeXml(node.href)}">${escapeXml(node.title)}</a>${node.children && node.children.length > 0 ? list(node.children) : ''}</li>`)
      .join('')}</ol>`
  return wrapXhtml(`<nav epub:type="toc" id="toc"><h1>目录</h1>${list(entries)}</nav>${extra}`, '目录')
}

export function ncxXml(entries: NavNode[]): string {
  let order = 0
  const points = (nodes: NavNode[]): string =>
    nodes
      .map((node) => {
        order++
        const id = `np-${order}`
        const playOrder = order
        return `<navPoint id="${id}" playOrder="${playOrder}"><navLabel><text>${escapeXml(node.title)}</text></navLabel><content src="${escapeXml(node.href)}"/>${node.children && node.children.length > 0 ? points(node.children) : ''}</navPoint>`
      })
      .join('')
  return `<?xml version="1.0" encoding="utf-8"?>\n<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1"><head/><docTitle><text>目录</text></docTitle><navMap>${points(entries)}</navMap></ncx>`
}

function decodeSafe(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function resolveInsideZip(baseDir: string, href: string): string {
  let path = href.replace(/\\/g, '/')
  const hash = path.indexOf('#')
  if (hash !== -1) path = path.slice(0, hash)
  const query = path.indexOf('?')
  if (query !== -1) path = path.slice(0, query)
  path = decodeSafe(path)
  const parts: string[] = []
  for (const segment of `${path.startsWith('/') ? '' : `${baseDir}/`}${path}`.split('/')) {
    if (!segment || segment === '.') continue
    if (segment === '..') parts.pop()
    else parts.push(segment)
  }
  return parts.join('/')
}

/** Low-level: build a ZIP with `mimetype` first, then the given files. */
export async function zipEpub(
  files: Record<string, string | Uint8Array>,
  options?: { mimetype?: 'stored' | 'deflated' | 'omit' },
): Promise<Uint8Array> {
  const zip = new JSZip()
  const mode = options?.mimetype ?? 'stored'
  if (mode !== 'omit') zip.file('mimetype', 'application/epub+zip', { compression: mode === 'stored' ? 'STORE' : 'DEFLATE' })
  for (const [name, content] of Object.entries(files)) zip.file(name, content, { compression: 'DEFLATE' })
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
}

const PLACEHOLDER_UUID = '11111111-2222-4333-8444-555555555555'

/** High-level: generate container.xml + OPF (+ nav / NCX) around chapter bodies. */
export async function buildSimpleEpub(spec: SimpleEpubSpec): Promise<Uint8Array> {
  const opfDir = spec.opfDir ?? 'OEBPS'
  const opfPath = `${opfDir}/content.opf`
  const includeNav = spec.includeNav ?? true
  const navHref = spec.navHref ?? 'nav.xhtml'
  const navProperties = spec.navProperties ?? 'nav'
  const chapters = spec.chapters
  const version = spec.version ?? '3.0'
  const files: Record<string, string | Uint8Array> = {}

  for (const chapter of chapters) {
    const zipPath = resolveInsideZip(opfDir, chapter.href)
    files[zipPath] = wrapXhtml(chapter.body, chapter.title ?? chapter.id)
  }

  if (includeNav) {
    const xml = spec.navXml ?? navXhtml(spec.navEntries ?? chapters.map((c) => ({ title: c.title ?? c.id, href: c.href })))
    files[resolveInsideZip(opfDir, navHref)] = xml
  }

  const ncx = spec.ncx
  const ncxId = ncx?.id ?? 'ncx'
  const ncxHref = ncx?.href ?? 'toc.ncx'
  const includeNcx = !!ncx
  const ncxInManifest = includeNcx && ncx.manifest !== false
  if (includeNcx) {
    const xml = ncx.xml ?? ncxXml(ncx.entries ?? chapters.map((c) => ({ title: c.title ?? c.id, href: c.href })))
    files[resolveInsideZip(opfDir, ncxHref)] = xml
  }

  const metadataXml =
    spec.metadataXml ??
    [
      `<dc:identifier id="book-id">urn:uuid:${PLACEHOLDER_UUID}</dc:identifier>`,
      ...(spec.title !== undefined ? [`<dc:title>${escapeXml(spec.title)}</dc:title>`] : []),
      ...(spec.creators ?? []).map((creator) => `<dc:creator>${escapeXml(creator)}</dc:creator>`),
      `<dc:language>${spec.language ?? 'zh-CN'}</dc:language>`,
    ].join('')

  const manifestXml =
    spec.manifestXml ??
    [
      ...chapters.map(
        (c) =>
          `<item id="${c.id}" href="${escapeXml(c.href)}" media-type="${c.mediaType ?? 'application/xhtml+xml'}"${c.properties ? ` properties="${escapeXml(c.properties)}"` : ''}/>`,
      ),
      ...(includeNav ? [`<item id="nav" href="${escapeXml(navHref)}" media-type="application/xhtml+xml" properties="${escapeXml(navProperties)}"/>`] : []),
      ...(ncxInManifest ? [`<item id="${ncxId}" href="${escapeXml(ncxHref)}" media-type="application/x-dtbncx+xml"/>`] : []),
      ...(spec.extraManifest ?? []).map(
        (item) =>
          `<item id="${item.id}" href="${escapeXml(item.href)}" media-type="${escapeXml(item.mediaType)}"${item.properties ? ` properties="${escapeXml(item.properties)}"` : ''}/>`,
      ),
    ].join('')

  const order = spec.spineOrder ?? chapters.map((c) => c.id)
  const spineToc = includeNcx && ncxInManifest && !ncx?.omitSpineToc ? ` toc="${ncxId}"` : ''
  const spineXml =
    spec.spineXml ??
    order
      .map((idref) => {
        const chapter = chapters.find((c) => c.id === idref)
        return `<itemref idref="${idref}"${chapter?.linear === 'no' ? ' linear="no"' : ''}/>`
      })
      .join('')

  const opfXml =
    spec.opfXml ??
    `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="${version}" unique-identifier="book-id">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">${metadataXml}</metadata>
  <manifest>${manifestXml}</manifest>
  <spine${spineToc}>${spineXml}</spine>
</package>`

  if (!spec.omitOpf) files[opfPath] = opfXml

  const containerXml =
    spec.containerXml ??
    `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="${escapeXml(spec.containerFullPath ?? opfPath)}" media-type="application/oebps-package+xml"/></rootfiles></container>`
  if (!spec.omitContainer) files['META-INF/container.xml'] = containerXml
  if (spec.extraFiles) Object.assign(files, spec.extraFiles)

  return zipEpub(files, { mimetype: spec.includeMimetype === false ? 'omit' : 'stored' })
}
