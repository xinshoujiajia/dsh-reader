/**
 * Shared host-test helpers: a real temp data directory, an in-memory
 * FakeSessionBridge, deterministic ids/clock, and Markdown/EPUB fixtures.
 * No DSH service is started; no LLM API is ever called.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import JSZip from 'jszip'
import type { ChatMessage, ChatSessionSummary, ChatSnapshot, PdfPageImage } from '../../src/shared/contracts.ts'
import { ReaderService } from '../../src/host/service.ts'
import type { SessionBridge } from '../../src/host/session-bridge.ts'
import { NEW_SESSION_TITLE } from '../../src/host/session-bridge.ts'

export interface FakeStoredMessage {
  role: 'user' | 'assistant' | 'tool'
  text: string
  time: number
  toolName?: string
  isError?: boolean
}

export interface FakeSession {
  id: string
  title: string
  running: boolean
  updatedAt: number
  blank: boolean
  cwd?: string
  messages: FakeStoredMessage[]
}

export interface PromptCall {
  sessionId: string
  text: string
  image?: PdfPageImage
}

/** In-memory implementation of the SessionBridge contract used by host tests. */
export class FakeSessionBridge implements SessionBridge {
  readonly sessions = new Map<string, FakeSession>()
  readonly promptCalls: PromptCall[] = []
  readonly cancelCalls: string[] = []
  listCalls = 0
  createCalls = 0
  readChatCalls: string[] = []
  failNextPrompt: Error | null = null
  failNextCreate: Error | null = null
  failNextCancel: Error | null = null
  private created = 0
  private clock: () => number

  constructor(clock: () => number = () => Date.now()) {
    this.clock = clock
  }

  addSession(input: Partial<FakeSession> & { id: string }): FakeSession {
    const session: FakeSession = {
      id: input.id,
      title: input.title ?? '',
      running: input.running ?? false,
      updatedAt: input.updatedAt ?? 0,
      blank: input.blank ?? false,
      ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
      messages: input.messages ?? [],
    }
    this.sessions.set(session.id, session)
    return session
  }

  pushMessage(sessionId: string, message: FakeStoredMessage): void {
    const session = this.sessions.get(sessionId)
    if (session === undefined) throw new Error(`fake session not found: ${sessionId}`)
    session.messages.push(message)
    session.blank = false
    session.updatedAt = this.clock()
  }

  setRunning(sessionId: string, running: boolean): void {
    const session = this.sessions.get(sessionId)
    if (session !== undefined) session.running = running
  }

  /** Mutate stored fake fields so listSessions mapping can be exercised (fake already returns entity values). */
  async listSessions(): Promise<ChatSessionSummary[]> {
    this.listCalls += 1
    const rows: ChatSessionSummary[] = []
    for (const session of this.sessions.values()) {
      rows.push({
        id: session.id,
        title: session.title || NEW_SESSION_TITLE,
        running: session.running,
        updatedAt: session.updatedAt,
        blank: session.blank,
      })
    }
    return rows.sort((a, b) => b.updatedAt - a.updatedAt)
  }

  async createSession(): Promise<string> {
    this.createCalls += 1
    if (this.failNextCreate !== null) {
      const error = this.failNextCreate
      this.failNextCreate = null
      throw error
    }
    this.created += 1
    const id = `session-fake-${String(this.created).padStart(4, '0')}`
    this.addSession({ id, title: '', running: false, updatedAt: this.clock(), blank: true })
    return id
  }

  async hasSession(sessionId: string): Promise<boolean> {
    return this.sessions.has(sessionId)
  }

  async readChat(sessionId: string): Promise<ChatSnapshot> {
    this.readChatCalls.push(sessionId)
    const session = this.sessions.get(sessionId)
    if (session === undefined) {
      return { sessionId, title: '', running: false, messages: [], error: `session "${sessionId}" not found` }
    }
    const messages: ChatMessage[] = session.messages.map((message, index) => ({
      id: String(index + 1),
      seq: index + 1,
      role: message.role,
      text: message.text,
      time: message.time,
      ...(message.toolName === undefined ? {} : { toolName: message.toolName }),
      ...(message.isError === undefined ? {} : { isError: message.isError }),
    }))
    return {
      sessionId,
      title: session.title || NEW_SESSION_TITLE,
      running: session.running,
      messages,
    }
  }

  async sendPrompt(sessionId: string, text: string, image?: PdfPageImage): Promise<void> {
    this.promptCalls.push({ sessionId, text, ...(image === undefined ? {} : { image: { ...image } }) })
    if (this.failNextPrompt !== null) {
      const error = this.failNextPrompt
      this.failNextPrompt = null
      throw error
    }
    const session = this.sessions.get(sessionId)
    if (session === undefined) throw new Error(`session "${sessionId}" not found`)
    this.pushMessage(sessionId, { role: 'user', text, time: this.clock() })
  }

  async cancel(sessionId: string): Promise<boolean> {
    this.cancelCalls.push(sessionId)
    if (this.failNextCancel !== null) {
      const error = this.failNextCancel
      this.failNextCancel = null
      throw error
    }
    const session = this.sessions.get(sessionId)
    if (session === undefined) return false
    if (!session.running) return false
    session.running = false
    return true
  }

  async isRunning(sessionId: string): Promise<boolean> {
    return this.sessions.get(sessionId)?.running ?? false
  }

  async getTitle(sessionId: string): Promise<string> {
    return this.sessions.get(sessionId)?.title ?? ''
  }
}

export async function makeTempDir(prefix = 'dsh-reader-host-'): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), prefix))
}

export interface TestService {
  service: ReaderService
  bridge: FakeSessionBridge
  dataDir: string
  cleanup: () => Promise<void>
  setNow: (value: number) => void
  now: () => number
  nextId: () => string
}

/** Create a ReaderService over a unique temp dir with deterministic ids and a controllable clock. */
export async function createTestService(options: { dataDir?: string; bridge?: FakeSessionBridge } = {}): Promise<TestService> {
  const dataDir = options.dataDir ?? await makeTempDir()
  let nowValue = 1_800_000_000_000
  const clock = (): number => nowValue
  const bridge = options.bridge ?? new FakeSessionBridge(clock)
  let idCounter = 0
  const nextId = (): string => `test-${String(++idCounter).padStart(4, '0')}`
  const service = new ReaderService({ dataDir, bridge, clock, randomId: nextId })
  await service.init()
  const ownsDir = options.dataDir === undefined
  return {
    service,
    bridge,
    dataDir,
    cleanup: async () => {
      if (ownsDir) await rm(dataDir, { recursive: true, force: true })
    },
    setNow: (value: number) => { nowValue = value },
    now: clock,
    nextId,
  }
}

/** A Markdown fixture with two chapters and plenty of text for multiple pages. */
export function markdownFixture(): string {
  return [
    '# Alpha Chapter',
    '',
    'alpha beta gamma delta. '.repeat(150),
    '',
    '## Beta Chapter',
    '',
    'delta epsilon zeta theta. '.repeat(220),
    '',
  ].join('\n')
}

export function toBase64(data: string | Uint8Array): string {
  return Buffer.from(typeof data === 'string' ? Buffer.from(data, 'utf8') : data).toString('base64')
}

/** Build a tiny but structurally valid EPUB 3 archive in memory. */
export async function makeEpubBytes(): Promise<Uint8Array> {
  const zip = new JSZip()
  zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' })
  zip.file('META-INF/container.xml', [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">',
    '  <rootfiles>',
    '    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>',
    '  </rootfiles>',
    '</container>',
  ].join('\n'))
  zip.file('OEBPS/content.opf', [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">',
    '  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">',
    '    <dc:identifier id="uid">urn:uuid:dsh-reader-test-epub</dc:identifier>',
    '    <dc:title>Epub Test Book</dc:title>',
    '    <dc:language>en</dc:language>',
    '    <dc:creator>Test Author</dc:creator>',
    '  </metadata>',
    '  <manifest>',
    '    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>',
    '    <item id="c1" href="chapter1.xhtml" media-type="application/xhtml+xml"/>',
    '    <item id="c2" href="chapter2.xhtml" media-type="application/xhtml+xml"/>',
    '  </manifest>',
    '  <spine>',
    '    <itemref idref="c1"/>',
    '    <itemref idref="c2"/>',
    '  </spine>',
    '</package>',
  ].join('\n'))
  zip.file('OEBPS/nav.xhtml', [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">',
    '  <head><title>Contents</title></head>',
    '  <body>',
    '    <nav epub:type="toc">',
    '      <ol>',
    '        <li><a href="chapter1.xhtml">First Chapter</a></li>',
    '        <li><a href="chapter2.xhtml">Second Chapter</a></li>',
    '      </ol>',
    '    </nav>',
    '  </body>',
    '</html>',
  ].join('\n'))
  zip.file('OEBPS/chapter1.xhtml', [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<html xmlns="http://www.w3.org/1999/xhtml">',
    '  <head><title>First Chapter</title></head>',
    '  <body>',
    '    <h1>First Chapter</h1>',
    `    <p>${'The first EPUB chapter talks about alpha beta and gamma. '.repeat(40)}</p>`,
    '  </body>',
    '</html>',
  ].join('\n'))
  zip.file('OEBPS/chapter2.xhtml', [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<html xmlns="http://www.w3.org/1999/xhtml">',
    '  <head><title>Second Chapter</title></head>',
    '  <body>',
    '    <h1>Second Chapter</h1>',
    `    <p>${'The second EPUB chapter mentions delta epsilon and zeta. '.repeat(40)}</p>`,
    '  </body>',
    '</html>',
  ].join('\n'))
  return zip.generateAsync({ type: 'uint8array' })
}
