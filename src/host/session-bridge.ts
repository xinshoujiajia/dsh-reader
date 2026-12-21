/**
 * DSH session bridge.
 *
 * The rest of the Host half talks to real DSH sessions exclusively through the
 * `SessionBridge` interface. `DshSessionBridge` is the production adapter over
 * `ctx.sessionController` (DSH 0.3.0-rc.2); unit tests substitute a fake.
 *
 * Nothing here imports a `@deepseek-ai/*` runtime package: every capability is
 * reached through the Context service injected by the plugin entry.
 */
import { mkdir } from 'node:fs/promises'
import { randomUUID as nodeRandomUUID } from 'node:crypto'
import type { ChatMessage, ChatSessionSummary, ChatSnapshot } from '../shared/contracts.ts'

/** Minimal structural view of DSH's `SessionController` used by this bridge. */
export interface SessionControllerLike {
  list?: (request: Record<string, never>, signal?: AbortSignal) => Promise<unknown>
  create?: (request: Record<string, unknown>) => Promise<unknown>
  prompt?: (request: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>
  cancel?: (request: Record<string, unknown>) => unknown
  events?: (request: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>
  state?: (request: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>
}

/** Session operations the reader needs. All of them are cold-safe reads or explicit user actions. */
export interface SessionBridge {
  /** Visible DSH sessions, newest activity first. */
  listSessions(): Promise<ChatSessionSummary[]>
  /** Create a real DSH session and return its id. It is not bound or prompted here. */
  createSession(): Promise<string>
  /** Whether a real session with this id exists (used before persisting a binding). */
  hasSession(sessionId: string): Promise<boolean>
  /** Passive read of one session log; never starts a turn for a cold session. */
  readChat(sessionId: string): Promise<ChatSnapshot>
  /** Submit a user prompt (`mode: 'queue'`) to a real session and resolve once accepted. */
  sendPrompt(sessionId: string, text: string): Promise<void>
  /** Cancel the active turn of a live running session. */
  cancel(sessionId: string): Promise<boolean>
  isRunning(sessionId: string): Promise<boolean>
  getTitle(sessionId: string): Promise<string>
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A short single-line description of an unknown thrown value. */
export function describeError(error: unknown): string {
  if (error instanceof Error) {
    const message = error.message || error.name
    const rawCode = (error as unknown as { code?: unknown }).code
    if (typeof rawCode === 'string' && rawCode.length > 0 && !message.includes(rawCode)) {
      return `${rawCode}: ${message}`
    }
    return message
  }
  if (isRecord(error)) {
    const code = typeof error.code === 'string' ? error.code : undefined
    const message = typeof error.message === 'string' ? error.message : undefined
    if (code && message) return `${code}: ${message}`
    if (message) return message
    if (code) return code
  }
  const text = String(error)
  return text.length > 0 ? text : '未知错误'
}

export function clipText(text: string, max: number): string {
  if (max <= 0) return ''
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`
}

function finiteNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

/** Join the `type: 'text'` blocks of a DSH message content array. Reasoning and tool-call blocks are skipped. */
export function extractTextBlocks(content: unknown, separator = '\n'): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (!isRecord(block)) continue
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join(separator)
}

/** Longest message body kept in a ChatSnapshot; avoids multi-megabyte RPC payloads. */
const MAX_CHAT_MESSAGE_CHARS = 32_000
const MAX_TOOL_MESSAGE_CHARS = 800
const MAX_CHAT_MESSAGES = 100

/**
 * Convert the wire records returned by `sessionController.events()` into chat rows.
 * Only user/assistant/tool rows are produced; system and developer events never appear.
 * Records must be in ascending `seq` order (DSH pages are chronological).
 */
export function parseSessionRecords(records: unknown, maxMessages = MAX_CHAT_MESSAGES): ChatMessage[] {
  if (!Array.isArray(records)) return []
  const messages: ChatMessage[] = []
  const toolNames = new Map<string, string>()
  for (const record of records) {
    if (!isRecord(record)) continue
    let event: Record<string, unknown> | undefined
    if (record.type === 'event' && isRecord(record.event)) event = record.event
    else if (typeof record.type === 'string' && typeof record.seq === 'number') event = record
    if (event === undefined) continue
    const type = typeof event.type === 'string' ? event.type : ''
    const seq = finiteNumber(event.seq, Number.NaN)
    if (!Number.isFinite(seq)) continue
    const id = String(seq)
    const time = finiteNumber(event.time, 0)
    const data = isRecord(event.data) ? event.data : {}

    if (type === 'user/message') {
      // Synthetic model-visible context (agent.inject, goal continuations) uses other source kinds.
      const source = isRecord(data.source) ? data.source : undefined
      const kind = source !== undefined && typeof source.kind === 'string' ? source.kind : 'user'
      if (kind !== 'user' && kind !== 'retry') continue
      const text = extractTextBlocks(data.content, '\n')
      if (text.trim().length === 0) continue
      messages.push({ id, seq, role: 'user', text: clipText(text, MAX_CHAT_MESSAGE_CHARS), time })
      continue
    }
    if (type === 'assistant/message') {
      const message = isRecord(data.message) ? data.message : undefined
      const text = extractTextBlocks(message?.content, '\n')
      if (text.trim().length === 0) continue
      messages.push({ id, seq, role: 'assistant', text: clipText(text, MAX_CHAT_MESSAGE_CHARS), time })
      continue
    }
    if (type === 'tool/call') {
      const callId = typeof data.callId === 'string' ? data.callId : ''
      const name = typeof data.name === 'string' && data.name.length > 0 ? data.name : 'tool'
      if (callId.length > 0) toolNames.set(callId, name)
      const rawArgs = typeof data.arguments === 'string'
        ? data.arguments
        : data.arguments === undefined ? '' : JSON.stringify(data.arguments)
      messages.push({
        id,
        seq,
        role: 'tool',
        text: clipText(rawArgs.trim(), MAX_TOOL_MESSAGE_CHARS) || '（无参数）',
        time,
        toolName: name,
        isError: false,
      })
      continue
    }
    if (type === 'tool/result') {
      const message = isRecord(data.message) ? data.message : {}
      const callId = typeof message.toolCallId === 'string'
        ? message.toolCallId
        : typeof data.callId === 'string' ? data.callId : ''
      const name = toolNames.get(callId) ?? 'tool'
      const text = extractTextBlocks(message.content, '\n')
      const isError = message.isError === true || data.error !== undefined
      messages.push({
        id,
        seq,
        role: 'tool',
        text: clipText(text.trim(), MAX_TOOL_MESSAGE_CHARS) || (isError ? '（工具执行失败）' : '（无输出）'),
        time,
        toolName: name,
        isError,
      })
    }
  }
  return messages.length > maxMessages ? messages.slice(-maxMessages) : messages
}

/** Placeholder title for a session that has no generated/user title yet (new or blank conversations). */
export const NEW_SESSION_TITLE = '新的阅读会话'

/**
 * Map a real DSH `SessionSummary` into the reader's compact session list row.
 * Real summary shape (0.3.0-rc.2):
 * `{ sessionId, updatedAt, running, blank, agentAvailable, cwd?, projections?: { kind, asOfSeq, values: { title?: string | null } } }`.
 * Returns undefined for malformed rows and subagent rows (those require a durable
 * parent address and cannot be bound/prompted as a reader's ordinary session).
 * A missing/blank title becomes NEW_SESSION_TITLE.
 */
export function mapSessionSummary(item: unknown): ChatSessionSummary | undefined {
  if (!isRecord(item)) return undefined
  // sessionController.list can include subagent Sessions; their prompt path needs a
  // parent address, so they are never valid targets for the reader's session picker.
  if (item.origin === 'subagent') return undefined
  const rawId = typeof item.sessionId === 'string' ? item.sessionId : typeof item.id === 'string' ? item.id : ''
  const id = rawId.trim()
  if (id.length === 0) return undefined
  const projections = isRecord(item.projections) ? item.projections : undefined
  const values = projections !== undefined && isRecord(projections.values) ? projections.values : undefined
  const candidates: unknown[] = [
    values?.title,
    projections?.title,
    item.title,
  ]
  let title = ''
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      title = candidate.trim()
      break
    }
  }
  const finalTitle = title.length > 0 ? title : NEW_SESSION_TITLE
  return {
    id,
    title: finalTitle,
    running: item.running === true,
    updatedAt: finiteNumber(item.updatedAt, 0),
    blank: item.blank === true,
  }
}

export function sortSessions(sessions: readonly ChatSessionSummary[]): ChatSessionSummary[] {
  return [...sessions].sort((a, b) => b.updatedAt - a.updatedAt)
}

export interface DshSessionBridgeOptions {
  /** Absolute directory used as `cwd` for reader-created sessions. Created lazily. */
  workspaceDir: string
  randomUUID?: () => string
  timeoutMs?: number
  promptTimeoutMs?: number
}

/**
 * Production bridge over `ctx.sessionController`.
 *
 * All reads are passive: `list`, `events`, and `state` never activate a cold session.
 * `create` is called only when the user explicitly creates a session or sends a
 * message without a binding; `prompt` is called only for sendMessage / next-page sync.
 */
export class DshSessionBridge implements SessionBridge {
  private readonly controller: SessionControllerLike
  private readonly workspaceDir: string
  private readonly uuid: () => string
  private readonly timeoutMs: number
  private readonly promptTimeoutMs: number

  constructor(controller: SessionControllerLike, options: DshSessionBridgeOptions) {
    this.controller = controller
    this.workspaceDir = options.workspaceDir
    this.uuid = options.randomUUID ?? nodeRandomUUID
    this.timeoutMs = options.timeoutMs ?? 8_000
    this.promptTimeoutMs = options.promptTimeoutMs ?? 20_000
  }

  private timeout(ms: number): AbortSignal {
    return AbortSignal.timeout(ms)
  }

  async listSessions(): Promise<ChatSessionSummary[]> {
    if (typeof this.controller.list !== 'function') return []
    const result = await this.controller.list({}, this.timeout(this.timeoutMs))
    const items = isRecord(result) && Array.isArray(result.items) ? result.items : []
    const mapped: ChatSessionSummary[] = []
    for (const item of items) {
      const summary = mapSessionSummary(item)
      if (summary !== undefined) mapped.push(summary)
    }
    return sortSessions(mapped)
  }

  async hasSession(sessionId: string): Promise<boolean> {
    if (typeof sessionId !== 'string' || sessionId.trim().length === 0) return false
    try {
      const sessions = await this.listSessions()
      if (sessions.some(session => session.id === sessionId)) return true
    } catch {
      // fall through to the passive state probe
    }
    if (typeof this.controller.state !== 'function') return false
    try {
      const state = await this.controller.state({ sessionId }, this.timeout(this.timeoutMs))
      return isRecord(state) && (typeof state.active === 'boolean' || typeof state.running === 'boolean' || typeof state.cursor === 'number')
    } catch {
      return false
    }
  }

  async createSession(): Promise<string> {
    if (typeof this.controller.create !== 'function') {
      throw new Error('当前 DSH 版本不提供 sessionController.create')
    }
    await mkdir(this.workspaceDir, { recursive: true })
    const result = await this.controller.create({ cwd: this.workspaceDir })
    const sessionId = isRecord(result) && typeof result.sessionId === 'string' ? result.sessionId : ''
    if (sessionId.length === 0) throw new Error('DSH 未返回有效的会话 ID')
    return sessionId
  }

  async getTitle(sessionId: string): Promise<string> {
    try {
      const sessions = await this.listSessions()
      return sessions.find(session => session.id === sessionId)?.title ?? ''
    } catch {
      return ''
    }
  }

  async isRunning(sessionId: string): Promise<boolean> {
    if (typeof this.controller.state === 'function') {
      try {
        const state = await this.controller.state({ sessionId }, this.timeout(this.timeoutMs))
        if (isRecord(state)) return state.running === true
      } catch {
        // fall through to the list, which is also passive
      }
    }
    try {
      const sessions = await this.listSessions()
      return sessions.find(session => session.id === sessionId)?.running === true
    } catch {
      return false
    }
  }

  async readChat(sessionId: string): Promise<ChatSnapshot> {
    let messages: ChatMessage[] = []
    let error: string | undefined
    if (typeof this.controller.events !== 'function') {
      error = '当前 DSH 版本不提供 sessionController.events'
    } else {
      try {
        const page = await this.controller.events({
          address: { kind: 'session', sessionId },
          maxMessages: 120,
          turnWindow: { minMessages: 40, minTurns: 8 },
        }, this.timeout(this.timeoutMs))
        const records = isRecord(page) && Array.isArray(page.records) ? page.records : []
        messages = parseSessionRecords(records)
      } catch (cause) {
        error = clipText(describeError(cause), 300)
      }
    }

    let running = false
    if (typeof this.controller.state === 'function') {
      try {
        const state = await this.controller.state({ sessionId }, this.timeout(Math.min(this.timeoutMs, 5_000)))
        if (isRecord(state)) running = state.running === true
      } catch {
        // running falls back to the list below
      }
    }

    let title = ''
    try {
      const sessions = await this.listSessions()
      const item = sessions.find(session => session.id === sessionId)
      if (item !== undefined) {
        title = item.title
        running = running || item.running
      }
    } catch {
      // title/running are best-effort decoration on top of the history read
    }

    return {
      sessionId,
      title,
      running,
      messages,
      ...(error === undefined ? {} : { error }),
    }
  }

  async sendPrompt(sessionId: string, text: string): Promise<void> {
    if (typeof this.controller.prompt !== 'function') {
      throw new Error('当前 DSH 版本不提供 sessionController.prompt')
    }
    const requestId = `reader-${this.uuid()}`
    let result: unknown
    try {
      result = await this.controller.prompt({
        requestId,
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text }],
      }, this.timeout(this.promptTimeoutMs))
    } catch (cause) {
      throw new Error(describeError(cause))
    }
    if (!isRecord(result) || result.accepted !== true) {
      throw new Error('会话未接受该消息')
    }
  }

  async cancel(sessionId: string): Promise<boolean> {
    if (typeof this.controller.cancel !== 'function') {
      throw new Error('当前 DSH 版本不提供 sessionController.cancel')
    }
    let result: unknown
    try {
      result = await this.controller.cancel({ sessionId })
    } catch (cause) {
      throw new Error(describeError(cause))
    }
    if (isRecord(result) && typeof result.accepted === 'boolean') return result.accepted
    return true
  }
}
