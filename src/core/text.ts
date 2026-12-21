/**
 * Small, allocation-conscious text helpers shared by the Markdown and EPUB
 * readers. Everything here is pure (no DOM, no Node built-ins).
 */

/** Normalise CRLF / CR line endings to LF. */
export function normalizeNewlines(input: string): string {
  if (!input) return ''
  return input.indexOf('\r') === -1 ? input : input.replace(/\r\n?/g, '\n')
}

/** Zero-width / formatting characters that should never leak into plain text. */
const INVISIBLE_RE = /[\u00ad\u200b-\u200d\u2060\ufeff]/g
/** Any run of (Unicode) whitespace. */
const WHITESPACE_RUN_RE = /[\s\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/g

/**
 * Canonical plain text for paragraph-like blocks: invisible formatting
 * characters removed, every whitespace run folded to one ASCII space and the
 * result trimmed. Character offsets of a chapter always refer to this form.
 */
export function collapseWhitespace(input: string): string {
  if (!input) return ''
  let out = input.indexOf('\n') === -1 && input.indexOf('\r') === -1 ? input : input.replace(/\r\n?/g, '\n')
  out = out.replace(INVISIBLE_RE, '').replace(WHITESPACE_RUN_RE, ' ')
  return out.trim()
}

/**
 * Canonical plain text for code blocks: line endings unified to LF, trailing
 * horizontal whitespace removed per line, leading/trailing blank lines
 * dropped. Internal newlines and indentation are preserved.
 */
export function normalizeCodeText(input: string): string {
  if (!input) return ''
  const lines = normalizeNewlines(input).replace(/\u00a0/g, ' ').split('\n')
  for (let i = 0; i < lines.length; i++) lines[i] = lines[i].replace(/[ \t\u3000]+$/g, '')
  let start = 0
  let end = lines.length
  while (start < end && lines[start].trim() === '') start++
  while (end > start && lines[end - 1].trim() === '') end--
  return lines.slice(start, end).join('\n')
}

/** Clamp a finite number into [min, max]. */
export function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value
}

export function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

export function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

/**
 * Case folding that never changes the UTF-16 length of the string, so match
 * offsets found in the folded text are valid offsets in the original text.
 */
export function foldCasePreserveLength(input: string): string {
  const lower = input.toLowerCase()
  if (lower.length === input.length) return lower
  const parts: string[] = []
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    const folded = ch.toLowerCase()
    parts.push(folded.length === 1 ? folded : ch)
  }
  return parts.join('')
}

/** Stable, URL-friendly heading anchor derived from heading text. */
export function slugifyHeading(text: string): string {
  const base = text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{Letter}\p{Number}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
  return base || 'section'
}

/** Common HTML named entities that XML parsers (correctly) leave undecoded. */
const NAMED_ENTITIES: Record<string, string> = {
  nbsp: '\u00a0', ensp: '\u2002', emsp: '\u2003', thinsp: '\u2009', zwnj: '\u200c', zwj: '\u200d',
  lrm: '\u200e', rlm: '\u200f', shy: '\u00ad',
  mdash: '\u2014', ndash: '\u2013', hellip: '\u2026', bull: '\u2022', middot: '\u00b7',
  laquo: '\u00ab', raquo: '\u00bb', ldquo: '\u201c', rdquo: '\u201d', lsquo: '\u2018', rsquo: '\u2019',
  sbquo: '\u201a', bdquo: '\u201e', lsaquo: '\u2039', rsaquo: '\u203a',
  copy: '\u00a9', reg: '\u00ae', trade: '\u2122', times: '\u00d7', divide: '\u00f7', plusmn: '\u00b1',
  deg: '\u00b0', micro: '\u00b5', para: '\u00b6', sect: '\u00a7', cent: '\u00a2', pound: '\u00a3',
  yen: '\u00a5', euro: '\u20ac', curren: '\u00a4', brvbar: '\u00a6', not: '\u00ac', macr: '\u00af',
  acute: '\u00b4', cedil: '\u00b8', ordf: '\u00aa', ordm: '\u00ba',
  sup1: '\u00b9', sup2: '\u00b2', sup3: '\u00b3', frac14: '\u00bc', frac12: '\u00bd', frac34: '\u00be',
  larr: '\u2190', uarr: '\u2191', rarr: '\u2192', darr: '\u2193', harr: '\u2194', crarr: '\u21b5',
  lArr: '\u21d0', uArr: '\u21d1', rArr: '\u21d2', dArr: '\u21d3', hArr: '\u21d4',
  alpha: '\u03b1', beta: '\u03b2', gamma: '\u03b3', delta: '\u03b4', epsilon: '\u03b5', zeta: '\u03b6',
  eta: '\u03b7', theta: '\u03b8', iota: '\u03b9', kappa: '\u03ba', lambda: '\u03bb', mu: '\u03bc',
  nu: '\u03bd', xi: '\u03be', omicron: '\u03bf', pi: '\u03c0', rho: '\u03c1', sigma: '\u03c3',
  tau: '\u03c4', upsilon: '\u03c5', phi: '\u03c6', chi: '\u03c7', psi: '\u03c8', omega: '\u03c9',
  Alpha: '\u0391', Beta: '\u0392', Gamma: '\u0393', Delta: '\u0394', Theta: '\u0398', Lambda: '\u039b',
  Pi: '\u03a0', Sigma: '\u03a3', Phi: '\u03a6', Psi: '\u03a8', Omega: '\u03a9',
  apos: "'", quot: '"', amp: '&', lt: '<', gt: '>',
  Agrave: '\u00c0', Aacute: '\u00c1', Acirc: '\u00c2', Atilde: '\u00c3', Auml: '\u00c4', Aring: '\u00c5',
  AElig: '\u00c6', Ccedil: '\u00c7', Egrave: '\u00c8', Eacute: '\u00c9', Ecirc: '\u00ca', Euml: '\u00cb',
  Igrave: '\u00cc', Iacute: '\u00cd', Icirc: '\u00ce', Iuml: '\u00cf', ETH: '\u00d0', Ntilde: '\u00d1',
  Ograve: '\u00d2', Oacute: '\u00d3', Ocirc: '\u00d4', Otilde: '\u00d5', Ouml: '\u00d6', Oslash: '\u00d8',
  Ugrave: '\u00d9', Uacute: '\u00da', Ucirc: '\u00db', Uuml: '\u00dc', Yacute: '\u00dd', THORN: '\u00de',
  szlig: '\u00df', agrave: '\u00e0', aacute: '\u00e1', acirc: '\u00e2', atilde: '\u00e3', auml: '\u00e4',
  aring: '\u00e5', aelig: '\u00e6', ccedil: '\u00e7', egrave: '\u00e8', eacute: '\u00e9', ecirc: '\u00ea',
  euml: '\u00eb', igrave: '\u00ec', iacute: '\u00ed', icirc: '\u00ee', iuml: '\u00ef', eth: '\u00f0',
  ntilde: '\u00f1', ograve: '\u00f2', oacute: '\u00f3', ocirc: '\u00f4', otilde: '\u00f5', ouml: '\u00f6',
  oslash: '\u00f8', ugrave: '\u00f9', uacute: '\u00fa', ucirc: '\u00fb', uuml: '\u00fc', yacute: '\u00fd',
  thorn: '\u00fe', yuml: '\u00ff', OElig: '\u0152', oelig: '\u0153', Scaron: '\u0160', scaron: '\u0161',
  Yuml: '\u0178', fnof: '\u0192', circ: '\u02c6', tilde: '\u02dc',
  le: '\u2264', ge: '\u2265', ne: '\u2260', asymp: '\u2248', equiv: '\u2261', infin: '\u221e', sum: '\u2211',
  prod: '\u220f', minus: '\u2212', lowast: '\u2217', radic: '\u221a', prop: '\u221d', ang: '\u2220',
  and: '\u2227', or: '\u2228', cap: '\u2229', cup: '\u222a', int: '\u222b', there4: '\u2234', sim: '\u223c',
  cong: '\u2245', sub: '\u2282', sup: '\u2283', nsub: '\u2284', sube: '\u2286', supe: '\u2287',
  oplus: '\u2295', otimes: '\u2297', perp: '\u22a5', sdot: '\u22c5',
  spades: '\u2660', clubs: '\u2663', hearts: '\u2665', diams: '\u2666', loz: '\u25ca',
  dagger: '\u2020', Dagger: '\u2021', permil: '\u2030', prime: '\u2032', Prime: '\u2033',
  oline: '\u203e', frasl: '\u2044', weierp: '\u2118', image: '\u2111', real: '\u211c', alefsym: '\u2135',
}

/**
 * Decode HTML named entities that a strict XML parser leaves untouched
 * (`&nbsp;`, `&mdash;`, ...). Unknown entities are left as literal text.
 */
export function decodeNamedEntities(input: string): string {
  if (!input || input.indexOf('&') === -1) return input
  return input.replace(/&([a-zA-Z][a-zA-Z0-9]{1,31});/g, (match, name: string) => {
    const decoded = NAMED_ENTITIES[name]
    return decoded === undefined ? match : decoded
  })
}
