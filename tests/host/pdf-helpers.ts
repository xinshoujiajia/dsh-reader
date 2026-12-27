/**
 * Minimal PDF fixtures for Host tests. `makePdfBytes` writes a structurally
 * valid PDF 1.7 file with a classic xref table, blank pages, optional Info
 * metadata and a nested outline. No external PDF generation tool is needed.
 */

export interface PdfOutlineFixture {
  title: string
  /** Zero-based target page for an explicit `/Dest [page /Fit]` destination. */
  pageIndex?: number
  /** Store the destination by name in the Catalog `/Dests` dictionary. */
  named?: boolean
  /** External URI action instead of a destination; must never be stored by the reader. */
  url?: string
  children?: PdfOutlineFixture[]
}

export interface MakePdfOptions {
  pages?: number
  title?: string
  author?: string
  outline?: PdfOutlineFixture[]
  /** Optional ASCII text per page, written as a simple Helvetica text layer for extraction tests. */
  texts?: string[]
}

function escapePdfText(value: string): string {
  if (/^[\x20-\x7E]*$/.test(value)) {
    return `(${value.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')})`
  }
  // Non-ASCII titles use a UTF-16BE hex string so byte offsets stay ASCII-only.
  const bytes = Buffer.from(`\uFEFF${value}`, 'utf16le')
  bytes.swap16()
  return `<${bytes.toString('hex')}>`
}

interface OutlineNode {
  spec: PdfOutlineFixture
  objNo: number
  parentObjNo: number
  children: OutlineNode[]
  prev?: OutlineNode
  next?: OutlineNode
  name?: string
  descendants: number
}

export function makePdfBytes(options: MakePdfOptions = {}): Uint8Array {
  const pageCount = options.pages ?? 3
  if (!Number.isSafeInteger(pageCount) || pageCount < 1) throw new Error('makePdfBytes requires at least one page')
  const outlineSpecs = options.outline ?? []
  const pageObjectNos = Array.from({ length: pageCount }, (_, index) => 4 + index)
  let nextObj = 4 + pageCount
  const outlineRootObjNo = outlineSpecs.length > 0 ? nextObj++ : null
  const namedDests: Array<{ name: string; pageObjNo: number }> = []
  let namedCounter = 0

  const pageRef = (index: number | undefined): number | undefined => {
    if (index === undefined) return undefined
    if (!Number.isSafeInteger(index) || index < 0 || index >= pageCount) {
      throw new Error(`outline pageIndex ${String(index)} is out of range`)
    }
    return pageObjectNos[index]!
  }

  const allocate = (spec: PdfOutlineFixture, parentObjNo: number): OutlineNode => {
    const node: OutlineNode = { spec, objNo: nextObj++, parentObjNo, children: [], descendants: 0 }
    if (spec.named) {
      if (spec.pageIndex === undefined) throw new Error('named outline destination needs a pageIndex')
      node.name = `named-dest-${namedCounter++}`
      namedDests.push({ name: node.name, pageObjNo: pageRef(spec.pageIndex)! })
    }
    node.children = (spec.children ?? []).map(child => allocate(child, node.objNo))
    let descendants = 0
    node.children.forEach((child, index) => {
      child.prev = node.children[index - 1]
      child.next = node.children[index + 1]
      descendants += 1 + child.descendants
    })
    node.descendants = descendants
    return node
  }

  const roots = outlineSpecs.map(spec => allocate(spec, outlineRootObjNo!))
  roots.forEach((node, index) => {
    node.prev = index > 0 ? roots[index - 1] : undefined
    node.next = index + 1 < roots.length ? roots[index + 1] : undefined
  })
  const totalOutlineEntries = roots.reduce((sum, node) => sum + 1 + node.descendants, 0)

  const objects: string[] = []
  const namedDestText = namedDests.length > 0
    ? ` /Dests << ${namedDests.map(dest => `/${dest.name} [${dest.pageObjNo} 0 R /Fit]`).join(' ')} >>`
    : ''
  objects[1] = `<< /Type /Catalog /Pages 2 0 R`
    + `${outlineRootObjNo === null ? '' : ` /Outlines ${outlineRootObjNo} 0 R`}${namedDestText} >>`
  objects[2] = `<< /Type /Pages /Count ${pageCount} /Kids [${pageObjectNos.map(no => `${no} 0 R`).join(' ')}] >>`
  objects[3] = `<< /Title ${options.title === undefined ? '()' : escapePdfText(options.title)} /Author ${options.author === undefined ? '()' : escapePdfText(options.author)} >>`
  for (let index = 0; index < pageCount; index++) {
    objects[4 + index] = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 300] >>'
  }
  if (outlineRootObjNo !== null) {
    objects[outlineRootObjNo] = `<< /Type /Outlines /First ${roots[0]!.objNo} 0 R /Last ${roots[roots.length - 1]!.objNo} 0 R /Count ${totalOutlineEntries} >>`
  }
  const emit = (node: OutlineNode): void => {
    let body = `<< /Title ${escapePdfText(node.spec.title)} /Parent ${node.parentObjNo} 0 R`
    if (node.prev !== undefined) body += ` /Prev ${node.prev.objNo} 0 R`
    if (node.next !== undefined) body += ` /Next ${node.next.objNo} 0 R`
    if (node.children.length > 0) {
      body += ` /First ${node.children[0]!.objNo} 0 R /Last ${node.children[node.children.length - 1]!.objNo} 0 R /Count ${node.descendants}`
    }
    if (node.name !== undefined) {
      body += ` /Dest (${node.name})`
    } else if (node.spec.pageIndex !== undefined) {
      body += ` /Dest [${pageRef(node.spec.pageIndex)!} 0 R /Fit]`
    } else if (node.spec.url !== undefined) {
      body += ` /A << /S /URI /URI ${escapePdfText(node.spec.url)} >>`
    }
    objects[node.objNo] = `${body} >>`
    for (const child of node.children) emit(child)
  }
  for (const root of roots) emit(root)

  const hasText = Array.isArray(options.texts) && options.texts.some(text => typeof text === 'string' && text.length > 0)
  const fontObjNo = hasText ? nextObj++ : undefined
  if (fontObjNo !== undefined) {
    objects[fontObjNo] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'
  }
  for (let index = 0; index < pageCount; index++) {
    const text = options.texts?.[index]
    if (typeof text !== 'string' || text.length === 0) continue
    const contentObjNo = nextObj++
    const lines = text.split(/\r?\n/)
    const stream = [
      'BT',
      '/F1 12 Tf',
      '20 260 Td',
      ...lines.flatMap((line, lineIndex) => [
        ...(lineIndex === 0 ? [] : ['0 -16 Td']),
        `${escapePdfText(line)} Tj`,
      ]),
      'ET',
    ].join('\n')
    objects[contentObjNo] = `<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`
    objects[4 + index] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 300] /Resources << /Font << /F1 ${fontObjNo!} 0 R >> >> /Contents ${contentObjNo} 0 R >>`
  }

  const maxObj = nextObj - 1
  for (let index = 1; index <= maxObj; index++) {
    if (typeof objects[index] !== 'string') throw new Error(`internal fixture error: object ${index} was not built`)
  }
  const chunks: Buffer[] = []
  let length = 0
  const push = (data: string): void => {
    const buffer = Buffer.from(data, 'latin1')
    chunks.push(buffer)
    length += buffer.byteLength
  }
  push('%PDF-1.7\n%\xE2\xE3\xCF\xD3\n')
  const offsets: number[] = []
  for (let index = 1; index <= maxObj; index++) {
    offsets[index] = length
    push(`${index} 0 obj\n${objects[index]}\nendobj\n`)
  }
  const xrefOffset = length
  push(`xref\n0 ${maxObj + 1}\n0000000000 65535 f \n`)
  for (let index = 1; index <= maxObj; index++) {
    push(`${String(offsets[index]).padStart(10, '0')} 00000 n \n`)
  }
  push(`trailer\n<< /Size ${maxObj + 1} /Root 1 0 R /Info 3 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`)
  return new Uint8Array(Buffer.concat(chunks))
}

/** Return a deep outline chain: level 1 → level `depth`, each targeting page `min(level-1, pages-1)`. */
export function outlineChain(depth: number, pages: number): PdfOutlineFixture[] {
  const root: PdfOutlineFixture = { title: 'Level 1', pageIndex: 0, children: [] }
  let cursor = root
  for (let level = 2; level <= depth; level++) {
    const child: PdfOutlineFixture = { title: `Level ${level}`, pageIndex: Math.min(level - 1, pages - 1), children: [] }
    cursor.children = [child]
    cursor = child
  }
  return [root]
}

/** Build a flat outline with `count` entries for entry-limit tests. */
export function flatOutline(count: number, pages: number): PdfOutlineFixture[] {
  return Array.from({ length: count }, (_, index) => ({
    title: `Entry ${index + 1}`,
    pageIndex: index % pages,
  }))
}

/** Base64 PDF encrypted with RC4-128 using user password `secret` (PDF.js raises PasswordException). */
export const PDF_ENCRYPTED_USER_BASE64 = 'JVBERi0xLjMKJeLjz9MKMSAwIG9iago8PAovUHJvZHVjZXIgPDk3YTJlNTUzM2M+Ci9UaXRsZSA8YTJiNWY2NDUyMzA5YjBmNDlhYWNjOTQzYWY+Ci9BdXRob3IgPGE0YjJlNTVmM2YwYmU0ZDA4YmY4ZjE2ODliPgo+PgplbmRvYmoKMiAwIG9iago8PAovVHlwZSAvUGFnZXMKL0NvdW50IDIKL0tpZHMgWyA0IDAgUiA1IDAgUiBdCj4+CmVuZG9iagozIDAgb2JqCjw8Ci9UeXBlIC9DYXRhbG9nCi9QYWdlcyAyIDAgUgo+PgplbmRvYmoKNCAwIG9iago8PAovVHlwZSAvUGFnZQovUmVzb3VyY2VzIDw8Cj4+Ci9NZWRpYUJveCBbIDAuMCAwLjAgMjAwIDMwMCBdCi9QYXJlbnQgMiAwIFIKPj4KZW5kb2JqCjUgMCBvYmoKPDwKL1R5cGUgL1BhZ2UKL1Jlc291cmNlcyA8PAo+PgovTWVkaWFCb3ggWyAwLjAgMC4wIDIwMCAzMDAgXQovUGFyZW50IDIgMCBSCj4+CmVuZG9iago2IDAgb2JqCjw8Ci9WIDIKL1IgMwovTGVuZ3RoIDEyOAovUCA0Mjk0OTY3MjkyCi9GaWx0ZXIgL1N0YW5kYXJkCi9PIDxjYWUxMmExMzcwNjQzN2IyYTEzM2EyMDIxYzJjN2YxZjFiMDY5MmQ4NzA2NmVmZGJlZjdiMWIwMGU2YzYwNzU4PgovVSA8Yzk1NmI3YmU4Yzk5Y2RiMmFjYTk3ZGExYTc2ZjRjN2EyOGJmNGU1ZTRlNzU4YTQxNjQwMDRlNTZmZmZhMDEwOD4KPj4KZW5kb2JqCnhyZWYKMCA3CjAwMDAwMDAwMDAgNjU1MzUgZiAKMDAwMDAwMDAxNSAwMDAwMCBuIAowMDAwMDAwMTMyIDAwMDAwIG4gCjAwMDAwMDAxOTcgMDAwMDAgbiAKMDAwMDAwMDI0NiAwMDAwMCBuIAowMDAwMDAwMzQwIDAwMDAwIG4gCjAwMDAwMDA0MzQgMDAwMDAgbiAKdHJhaWxlcgo8PAovU2l6ZSA3Ci9Sb290IDMgMCBSCi9JbmZvIDEgMCBSCi9JRCBbIDwzNjM5MzM2MjMyNjQ2NTM1MzYzMjMwMzYzMzMyMzg2NjM3MzIzMTYxMzAzNjM1MzEzMzM4MzY2NTMwMzMzODM1PiA8MzYzOTMzNjIzMjY0NjUzNTM2MzIzMDM2MzMzMjM4NjYzNzMyMzE2MTMwMzYzNTMxMzMzODM2NjUzMDMzMzgzNT4gXQovRW5jcnlwdCA2IDAgUgo+PgpzdGFydHhyZWYKNjQ5CiUlRU9GCg=='

/** Base64 PDF encrypted with RC4-128 with an empty user password and owner password `owner-secret`. */
export const PDF_ENCRYPTED_OWNER_BASE64 = 'JVBERi0xLjMKJeLjz9MKMSAwIG9iago8PAovUHJvZHVjZXIgPGU3M2YxZDVhNTU+Ci9UaXRsZSA8ZDgzMTAzNWI0MWE1ZmE4NTVhMWIzOTVlZmVhYz4KL0F1dGhvciA8ZDQyZjFkNTY1NmY3OTVhYTQzMTY3MTYxYzg+Cj4+CmVuZG9iagoyIDAgb2JqCjw8Ci9UeXBlIC9QYWdlcwovQ291bnQgMgovS2lkcyBbIDQgMCBSIDUgMCBSIF0KPj4KZW5kb2JqCjMgMCBvYmoKPDwKL1R5cGUgL0NhdGFsb2cKL1BhZ2VzIDIgMCBSCj4+CmVuZG9iago0IDAgb2JqCjw8Ci9UeXBlIC9QYWdlCi9SZXNvdXJjZXMgPDwKPj4KL01lZGlhQm94IFsgMC4wIDAuMCAyMDAgMzAwIF0KL1BhcmVudCAyIDAgUgo+PgplbmRvYmoKNSAwIG9iago8PAovVHlwZSAvUGFnZQovUmVzb3VyY2VzIDw8Cj4+Ci9NZWRpYUJveCBbIDAuMCAwLjAgMjAwIDMwMCBdCi9QYXJlbnQgMiAwIFIKPj4KZW5kb2JqCjYgMCBvYmoKPDwKL1YgMgovUiAzCi9MZW5ndGggMTI4Ci9QIDQyOTQ5NjcyOTIKL0ZpbHRlciAvU3RhbmRhcmQKL08gPDkxM2IwNzNmNWI2NTk1NGM4YjZkYTIyMTY5OTcxYTE3N2I3ZTZkOTRhMTA2ZmY3NWMwYzE2Mjk2YmMxNTQxMmU+Ci9VIDxhMThhODI5NTc5OGYwMzk5MDMyMWU4ZTY2OTY4N2JmMTI4YmY0ZTVlNGU3NThhNDE2NDAwNGU1NmZmZmEwMTA4Pgo+PgplbmRvYmoKeHJlZgowIDcKMDAwMDAwMDAwMCA2NTUzNSBmIAowMDAwMDAwMDE1IDAwMDAwIG4gCjAwMDAwMDAxMzQgMDAwMDAgbiAKMDAwMDAwMDE5OSAwMDAwMCBuIAowMDAwMDAwMjQ4IDAwMDAwIG4gCjAwMDAwMDAzNDIgMDAwMDAgbiAKMDAwMDAwMDQzNiAwMDAwMCBuIAp0cmFpbGVyCjw8Ci9TaXplIDcKL1Jvb3QgMyAwIFIKL0luZm8gMSAwIFIKL0lEIFsgPDMxNjE2NDM3MzAzMTMyMzAzNjM0NjQzMDM1MzUzNDYzMzc2MjY0NjM2NTMwNjEzODM2MzIzMzM0NjU2MTMxMzc+IDwzMTYxNjQzNzMwMzEzMjMwMzYzNDY0MzAzNTM1MzQ2MzM3NjI2NDYzNjUzMDYxMzgzNjMyMzMzNDY1NjEzMTM3PiBdCi9FbmNyeXB0IDYgMCBSCj4+CnN0YXJ0eHJlZgo2NTEKJSVFT0YK'
