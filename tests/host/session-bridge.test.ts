import assert from 'node:assert/strict'
import { rm, stat } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import {
  DshSessionBridge,
  mapSessionSummary,
  parseSessionRecords,
  type SessionControllerLike,
} from '../../src/host/session-bridge.ts'
import { makeTempDir } from './helpers.ts'

test('mapSessionSummary reads real DSH SessionSummary shapes and uses 新的阅读会话 whenever the title is missing', () => {
  assert.deepEqual(
    mapSessionSummary({
      sessionId: 'abcd1234-0000-4000-8000-000000000001',
      updatedAt: 500,
      running: true,
      blank: false,
      agentAvailable: true,
      cwd: 'C:\\work\\my-project',
      projections: { kind: 'sequenced', asOfSeq: 12, values: { title: 'Reading notes', other: 1 } },
    }),
    { id: 'abcd1234-0000-4000-8000-000000000001', title: 'Reading notes', running: true, updatedAt: 500, blank: false },
  )
  // Null projection title falls back to projections.title, then item.title.
  assert.equal(mapSessionSummary({
    sessionId: 'abcd1234-0000-4000-8000-000000000002', updatedAt: 10, running: false, blank: true,
    projections: { kind: 'cached', asOfSeq: 1, title: 'Legacy projection title', values: { title: null } },
  })?.title, 'Legacy projection title')
  assert.equal(mapSessionSummary({
    sessionId: 'abcd1234-0000-4000-8000-000000000003', updatedAt: 11, title: 'Plain title', blank: false,
  })?.title, 'Plain title')
  // Missing/null/blank titles use the blank-session placeholder instead of cwd + session id fragments.
  assert.equal(mapSessionSummary({ sessionId: 'abcd1234-0000-4000-8000-000000000004', updatedAt: 12, cwd: '/home/user/books' })?.title, '新的阅读会话')
  assert.equal(mapSessionSummary({ sessionId: 'abcd1234-0000-4000-8000-000000000005', updatedAt: 13 })?.title, '新的阅读会话')
  assert.equal(mapSessionSummary({ sessionId: 'abcd1234-0000-4000-8000-000000000006', cwd: 'C:\\Users\\me\\workspace', blank: true, projections: { kind: 'sequenced', asOfSeq: 0, values: { title: null } } })?.title, '新的阅读会话')
  assert.equal(mapSessionSummary({ sessionId: 'abcd1234-0000-4000-8000-000000000007', cwd: 'C:\\Users\\me\\Documents\\', projections: { values: { title: '   ' } } })?.title, '新的阅读会话')
  // A generated/real title always wins, including for a formerly blank session.
  assert.equal(mapSessionSummary({ sessionId: 'abcd1234-0000-4000-8000-000000000008', blank: false, cwd: '/work/workspace', projections: { kind: 'sequenced', asOfSeq: 4, values: { title: '注意力残留是什么意思' } } })?.title, '注意力残留是什么意思')
  // Never use the whole session id (or a workspace + session id fragment) as the title.
  const longId = 'zzzz9999-aaaa-bbbb-cccc-dddddddddddd'
  const fallbackTitle = mapSessionSummary({ sessionId: longId, cwd: '/work/workspace' })!.title
  assert.equal(fallbackTitle, '新的阅读会话')
  assert.ok(!fallbackTitle.includes(longId) && !fallbackTitle.includes('workspace') && !fallbackTitle.includes('session'))
  // Non-boolean flags and bad timestamps are normalized.
  assert.deepEqual(mapSessionSummary({ sessionId: 'plain-id', updatedAt: 'bad', running: 1, blank: 'yes' }), {
    id: 'plain-id', title: '新的阅读会话', running: false, updatedAt: 0, blank: false,
  })
  // Malformed rows are dropped.
  assert.equal(mapSessionSummary(null), undefined)
  assert.equal(mapSessionSummary({}), undefined)
  assert.equal(mapSessionSummary({ sessionId: '   ' }), undefined)
  assert.equal(mapSessionSummary({ sessionId: 42 }), undefined)
})

test('parseSessionRecords maps user/assistant/tool rows, skips system/developer/reasoning/injected context, and bounds output', () => {
  const records = [
    { type: 'event', event: { type: 'user/message', seq: 0, time: 100, data: { id: 'm1', role: 'user', source: { kind: 'user', rpcId: 'r1' }, content: [{ type: 'text', text: 'Hello ' }, { type: 'text', text: 'world' }, { type: 'image', attachment: {} }] } } },
    { type: 'event', event: { type: 'system/message', seq: 1, time: 101, data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'SECRET SYSTEM PROMPT' }] } } } },
    { type: 'event', event: { type: 'user/message', seq: 2, time: 102, data: { role: 'user', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'INJECTED RUNTIME CONTEXT' }] } } },
    { type: 'event', event: { type: 'developer/message', seq: 3, time: 103, data: { message: { content: [{ type: 'text', text: 'DEVELOPER NOTE' }] } } } },
    { type: 'event', event: { type: 'assistant/message', seq: 4, time: 104, data: { message: { id: 'a1', role: 'assistant', content: [{ type: 'reasoning', text: 'HIDDEN THINKING' }, { type: 'text', text: 'Answer part 1' }, { type: 'text', text: 'part 2' }] } } } },
    { type: 'event', event: { type: 'assistant/message', seq: 5, time: 105, data: { message: { content: [{ type: 'tool-call', id: 'c1', name: 'reader_get_state', arguments: '{}' }, { type: 'reasoning', text: 'only thinking' }] } } } },
    { type: 'event', event: { type: 'tool/call', seq: 6, time: 106, data: { turn: 1, step: 1, callId: 'call-1', name: 'reader_search', arguments: '{"query":"alpha"}' } } },
    { type: 'event', event: { type: 'tool/result', seq: 7, time: 107, data: { message: { role: 'tool', toolCallId: 'call-1', content: [{ type: 'text', text: 'RESULT_TEXT' }] } } } },
    { type: 'event', event: { type: 'tool/call', seq: 8, time: 108, data: { callId: 'call-2', name: 'bash', arguments: '{"command":"ls"}' } } },
    { type: 'event', event: { type: 'tool/result', seq: 9, time: 109, data: { message: { role: 'tool', toolCallId: 'call-2', isError: true, content: [{ type: 'text', text: 'permission denied' }] }, error: { name: 'ToolError', code: 'EACCES', reason: 'nope' } } } },
    { type: 'event', event: { type: 'tool/result', seq: 10, time: 110, data: { message: { role: 'tool', toolCallId: 'call-unknown', content: [{ type: 'text', text: 'orphan result' }] } } } },
    { type: 'event', event: { type: 'assistant/message', seq: 11, time: 111, data: { message: { content: [] } } } },
    { type: 'event', event: { type: 'assistant/message', seq: 12, time: 112, data: { message: { content: [{ type: 'text', text: '   ' }] } } } },
    { type: 'event', event: { type: 'turn/end', seq: 13, time: 113, data: { turn: 1, reason: { kind: 'completed' } } } },
  ]
  const messages = parseSessionRecords(records)
  assert.deepEqual(messages.map(m => [m.seq, m.role, m.text]), [
    [0, 'user', 'Hello \nworld'],
    [4, 'assistant', 'Answer part 1\npart 2'],
    [6, 'tool', '{"query":"alpha"}'],
    [7, 'tool', 'RESULT_TEXT'],
    [8, 'tool', '{"command":"ls"}'],
    [9, 'tool', 'permission denied'],
    [10, 'tool', 'orphan result'],
  ])
  assert.equal(messages[0]!.id, '0')
  assert.equal(messages[0]!.time, 100)
  assert.equal(messages[2]!.toolName, 'reader_search')
  assert.equal(messages[2]!.isError, false)
  assert.equal(messages[3]!.toolName, 'reader_search')
  assert.equal(messages[3]!.isError, false)
  assert.equal(messages[4]!.toolName, 'bash')
  assert.equal(messages[5]!.toolName, 'bash')
  assert.equal(messages[5]!.isError, true)
  assert.equal(messages[6]!.toolName, 'tool')
  const serialized = JSON.stringify(messages)
  for (const forbidden of ['SECRET SYSTEM PROMPT', 'INJECTED RUNTIME CONTEXT', 'DEVELOPER NOTE', 'HIDDEN THINKING', 'only thinking']) {
    assert.ok(!serialized.includes(forbidden), `${forbidden} must not leak into chat rows`)
  }
  assert.ok(messages.every(m => m.role === 'user' || m.role === 'assistant' || m.role === 'tool'))

  // Latest N are kept, order stays ascending.
  const tail = parseSessionRecords(records, 2)
  assert.deepEqual(tail.map(m => m.seq), [9, 10])

  // Long bodies are clipped with a visible ellipsis marker.
  const longRecords = [
    { type: 'event', event: { type: 'user/message', seq: 0, time: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'u'.repeat(40000) }] } } },
    { type: 'event', event: { type: 'tool/call', seq: 1, time: 2, data: { callId: 'x', name: 'big', arguments: 'a'.repeat(5000) } } },
    { type: 'event', event: { type: 'tool/result', seq: 2, time: 3, data: { message: { toolCallId: 'x', content: [{ type: 'text', text: 'b'.repeat(5000) }] } } } },
  ]
  const clipped = parseSessionRecords(longRecords)
  assert.equal(clipped[0]!.text.length, 32000)
  assert.ok(clipped[0]!.text.endsWith('…'))
  assert.equal(clipped[1]!.text.length, 800)
  assert.ok(clipped[1]!.text.endsWith('…'))
  assert.equal(clipped[2]!.text.length, 800)
  assert.ok(clipped[2]!.text.endsWith('…'))

  // Tolerates malformed inputs and direct (non-enveloped) events.
  assert.deepEqual(parseSessionRecords(null), [])
  assert.deepEqual(parseSessionRecords({}), [])
  assert.deepEqual(parseSessionRecords([null, 42, { type: 'event' }, { type: 'event', event: { type: 'user/message' } }]), [])
  const direct = parseSessionRecords([{ type: 'assistant/message', seq: 9, time: 99, data: { message: { content: [{ type: 'text', text: 'direct' }] } } }])
  assert.deepEqual(direct.map(m => [m.seq, m.role, m.text]), [[9, 'assistant', 'direct']])
})

test('DshSessionBridge list/hasSession/create use real controller method signatures and never prompt', async () => {
  const root = await makeTempDir()
  try {
    const workspace = path.join(root, 'nested', 'workspace')
    const calls: Array<{ method: string; args: unknown[] }> = []
    const controller: SessionControllerLike = {
      async list(...args) {
        calls.push({ method: 'list', args })
        return {
          items: [
            { sessionId: 'abcd1234-0000-4000-8000-000000000001', updatedAt: 100, running: false, blank: false, cwd: '/work/old', projections: { kind: 'cached', asOfSeq: 1, values: { title: null } } },
            { sessionId: 'abcd1234-0000-4000-8000-000000000002', updatedAt: 300, running: true, blank: false, cwd: '/work/new', projections: { kind: 'sequenced', asOfSeq: 2, values: { title: 'Newer' } } },
            { sessionId: 'abcd1234-0000-4000-8000-000000000099', updatedAt: 999, running: false, blank: true, origin: 'subagent', cwd: '/work/new', projections: { kind: 'sequenced', asOfSeq: 3, values: { title: 'A subagent run' } } },
          ],
        }
      },
      async state(...args) {
        calls.push({ method: 'state', args })
        const request = args[0] as { sessionId: string }
        if (request.sessionId === 'cold-session') return { cursor: 4, active: false, running: false, queue: null, pendingInput: [] }
        throw Object.assign(new Error(`session "${request.sessionId}" not found`), { code: 'session/not-found' })
      },
      async create(...args) {
        calls.push({ method: 'create', args })
        return { sessionId: 'created-session-0001' }
      },
      async prompt(...args) {
        calls.push({ method: 'prompt', args })
        return { accepted: true }
      },
    }
    const bridge = new DshSessionBridge(controller, { workspaceDir: workspace })

    const sessions = await bridge.listSessions()
    assert.deepEqual(sessions.map(s => [s.id, s.title, s.running, s.updatedAt]), [
      ['abcd1234-0000-4000-8000-000000000002', 'Newer', true, 300],
      ['abcd1234-0000-4000-8000-000000000001', '新的阅读会话', false, 100],
    ])
    assert.equal(await bridge.hasSession('abcd1234-0000-4000-8000-000000000099'), false, 'subagent Sessions are not bindable')
    const listCall = calls.find(c => c.method === 'list')!
    assert.deepEqual(listCall.args[0], {})
    assert.ok(listCall.args[1] instanceof AbortSignal)

    assert.equal(await bridge.hasSession('abcd1234-0000-4000-8000-000000000002'), true, 'found in list')
    assert.equal(await bridge.hasSession('cold-session'), true, 'cold session found through passive state')
    assert.equal(await bridge.hasSession('does-not-exist'), false)
    assert.equal(await bridge.hasSession(''), false)

    const created = await bridge.createSession()
    assert.equal(created, 'created-session-0001')
    assert.ok((await stat(workspace)).isDirectory(), 'workspace directory is created before sessionController.create')
    const createCall = calls.find(c => c.method === 'create')!
    assert.deepEqual(createCall.args, [{ cwd: path.resolve(workspace) }])

    // Listing/creating never sends a prompt.
    assert.equal(calls.filter(c => c.method === 'prompt').length, 0)
    assert.equal(await bridge.getTitle('abcd1234-0000-4000-8000-000000000002'), 'Newer')
    assert.equal(await bridge.getTitle('abcd1234-0000-4000-8000-000000000001'), '新的阅读会话')
    assert.equal(await bridge.getTitle('missing'), '')
    assert.equal(await bridge.getTitle('cold-session'), '')
    assert.equal(await bridge.isRunning('abcd1234-0000-4000-8000-000000000002'), true)
    // cold-session state says running false
    assert.equal(await bridge.isRunning('cold-session'), false)

    // create failure and malformed response surface as errors.
    const badCreate = new DshSessionBridge({ create: async () => ({}) }, { workspaceDir: workspace })
    await assert.rejects(() => badCreate.createSession(), /会话 ID/)
    const failingCreate = new DshSessionBridge({ create: async () => { throw new Error('default model missing') } }, { workspaceDir: workspace })
    await assert.rejects(() => failingCreate.createSession(), /default model missing/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('DshSessionBridge sendPrompt and cancel use the real queue-mode prompt envelope and unique reader request ids', async () => {
  const prompts: Array<{ request: any; signal: unknown }> = []
  const cancels: Array<{ request: any }> = []
  let promptResult: unknown = { accepted: true }
  let promptError: unknown = null
  let cancelResult: unknown = { accepted: true }
  const controller: SessionControllerLike = {
    async prompt(request, signal) {
      prompts.push({ request, signal })
      if (promptError !== null) throw promptError
      return promptResult
    },
    cancel(request) {
      cancels.push({ request })
      return cancelResult
    },
  }
  let counter = 0
  const bridge = new DshSessionBridge(controller, {
    workspaceDir: path.join(makeTempDirPlaceholder(), 'ws'),
    randomUUID: () => `uuid-${++counter}`,
  })
  await bridge.sendPrompt('session-1', 'first text')
  await bridge.sendPrompt('session-1', 'second text')
  assert.equal(prompts.length, 2)
  assert.deepEqual(prompts[0]!.request, {
    requestId: 'reader-uuid-1',
    sessionId: 'session-1',
    mode: 'queue',
    content: [{ type: 'text', text: 'first text' }],
  })
  assert.deepEqual(prompts[1]!.request, {
    requestId: 'reader-uuid-2',
    sessionId: 'session-1',
    mode: 'queue',
    content: [{ type: 'text', text: 'second text' }],
  })
  assert.ok(prompts[0]!.signal instanceof AbortSignal)
  assert.notEqual(prompts[0]!.request.requestId, prompts[1]!.request.requestId)

  promptResult = { accepted: false }
  await assert.rejects(() => bridge.sendPrompt('session-1', 'refused'), /未接受/)
  promptResult = undefined
  await assert.rejects(() => bridge.sendPrompt('session-1', 'refused again'), /未接受/)
  promptResult = { accepted: true }
  promptError = Object.assign(new Error('session "missing" not found'), { code: 'session/not-found' })
  await assert.rejects(() => bridge.sendPrompt('missing', 'text'), /session\/not-found: session "missing" not found/)
  promptError = null

  assert.equal(await bridge.cancel('session-1'), true)
  assert.deepEqual(cancels[0]!.request, { sessionId: 'session-1' })
  cancelResult = { accepted: false }
  assert.equal(await bridge.cancel('session-1'), false)
  cancelResult = { accepted: true }
  const failingCancel = new DshSessionBridge({ cancel: () => { throw new Error('not attached') } }, { workspaceDir: 'x' })
  await assert.rejects(() => failingCancel.cancel('s'), /not attached/)

  const noMethods = new DshSessionBridge({}, { workspaceDir: 'x' })
  await assert.rejects(() => noMethods.sendPrompt('s', 't'), /sessionController\.prompt/)
  await assert.rejects(() => noMethods.cancel('s'), /sessionController\.cancel/)
  await assert.rejects(() => noMethods.createSession(), /sessionController\.create/)
  assert.deepEqual(await noMethods.listSessions(), [])
})

function makeTempDirPlaceholder(): string {
  // randomUUID is injected, so this path is never touched by the test.
  return path.join(process.cwd(), 'tests', '.bridge-unused')
}

test('DshSessionBridge readChat performs passive events/state/list reads and degrades to an error snapshot', async () => {
  const calls: Array<{ method: string; args: unknown[] }> = []
  let eventsResult: unknown = {
    cursor: 2,
    hasMore: false,
    records: [
      { type: 'event', event: { type: 'user/message', seq: 0, time: 10, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Question' }] } } },
      { type: 'event', event: { type: 'assistant/message', seq: 1, time: 20, data: { message: { content: [{ type: 'text', text: 'Answer' }] } } } },
    ],
  }
  let eventsError: unknown = null
  let listError: unknown = null
  const controller: SessionControllerLike = {
    async events(request, signal) {
      calls.push({ method: 'events', args: [request, signal] })
      if (eventsError !== null) throw eventsError
      return eventsResult
    },
    async state(request, signal) {
      calls.push({ method: 'state', args: [request, signal] })
      return { cursor: 1, active: false, running: true, queue: null, pendingInput: [] }
    },
    async list(request, signal) {
      calls.push({ method: 'list', args: [request, signal] })
      if (listError !== null) throw listError
      return { items: [{ sessionId: 'cold-sess', updatedAt: 50, running: false, blank: false, projections: { kind: 'cached', asOfSeq: 1, values: { title: 'Cold chat' } } }] }
    },
    async prompt() {
      calls.push({ method: 'prompt', args: [] })
      return { accepted: true }
    },
    async create() {
      calls.push({ method: 'create', args: [] })
      return { sessionId: 'should-not-create' }
    },
  }
  const bridge = new DshSessionBridge(controller, { workspaceDir: 'unused' })

  const chat = await bridge.readChat('cold-sess')
  assert.deepEqual(chat, {
    sessionId: 'cold-sess',
    title: 'Cold chat',
    running: true,
    messages: [
      { id: '0', seq: 0, role: 'user', text: 'Question', time: 10 },
      { id: '1', seq: 1, role: 'assistant', text: 'Answer', time: 20 },
    ],
  })
  const eventsCall = calls.find(c => c.method === 'events')!
  assert.deepEqual(eventsCall.args[0], {
    address: { kind: 'session', sessionId: 'cold-sess' },
    maxMessages: 120,
    turnWindow: { minMessages: 40, minTurns: 8 },
  })
  assert.ok(eventsCall.args[1] instanceof AbortSignal)
  const stateCall = calls.find(c => c.method === 'state')!
  assert.deepEqual(stateCall.args[0], { sessionId: 'cold-sess' })
  assert.ok(stateCall.args[1] instanceof AbortSignal)
  const listCall = calls.find(c => c.method === 'list')!
  assert.deepEqual(listCall.args[0], {})
  assert.ok(listCall.args[1] instanceof AbortSignal)
  assert.equal(calls.filter(c => c.method === 'prompt').length, 0, 'cold history reads never prompt')
  assert.equal(calls.filter(c => c.method === 'create').length, 0, 'cold history reads never create agents')

  // History failure: returns an error snapshot with empty messages, still never prompts.
  eventsError = new Error('history unavailable')
  const failed = await bridge.readChat('cold-sess')
  assert.equal(failed.sessionId, 'cold-sess')
  assert.equal(failed.title, 'Cold chat')
  assert.equal(failed.running, true)
  assert.deepEqual(failed.messages, [])
  assert.match(failed.error ?? '', /history unavailable/)
  assert.equal(calls.filter(c => c.method === 'prompt').length, 0)

  // Even when both events and list fail, readChat resolves with an error field.
  listError = new Error('list unavailable')
  const bothFailed = await bridge.readChat('cold-sess')
  assert.equal(bothFailed.sessionId, 'cold-sess')
  assert.equal(bothFailed.title, '')
  assert.deepEqual(bothFailed.messages, [])
  assert.match(bothFailed.error ?? '', /history unavailable/)
  assert.equal(calls.filter(c => c.method === 'prompt').length, 0)

  const noEvents = new DshSessionBridge({}, { workspaceDir: 'unused' })
  const noEventsChat = await noEvents.readChat('any')
  assert.equal(noEventsChat.sessionId, 'any')
  assert.deepEqual(noEventsChat.messages, [])
  assert.match(noEventsChat.error ?? '', /sessionController\.events/)
})
