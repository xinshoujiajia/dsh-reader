import assert from 'node:assert/strict'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  READER_ASSET_PATH,
  READER_IMPORT_PDF_PATH,
  READER_PDF_PATH,
  READER_PDFJS_PATH,
  READER_RPC_PATH,
  TITLE_PREFIX_CHAT,
  TITLE_PREFIX_SYNC,
} from '../../src/shared/contracts.ts'
import {
  apply,
  inject,
  name,
  resolveDataDir,
  type HostContextLike,
} from '../../src/host/index.ts'
import type { ReaderFetchRoute } from '../../src/host/routes.ts'
import type { SessionControllerLike } from '../../src/host/session-bridge.ts'
import type { ToolDefinitionLike } from '../../src/host/tools.ts'
import { markdownFixture, toBase64 } from './helpers.ts'

function createFakeHost() {
  const routes = new Map<string, ReaderFetchRoute>()
  const routeDisposers: string[] = []
  const tools = new Map<string, ToolDefinitionLike>()
  const toolDisposers: string[] = []
  const effects: Array<() => unknown> = []
  const calls: Array<{ method: string; args: unknown[] }> = []
  const workspaceSeen: string[] = []
  let seq = 0
  let promptCount = 0
  const records: any[] = [
    { type: 'event', event: { type: 'system/message', seq: seq++, time: 1, data: { message: { content: [{ type: 'text', text: 'SYSTEM NOT SHOWN' }] } } } },
    { type: 'event', event: { type: 'assistant/message', seq: seq++, time: 2, data: { message: { content: [{ type: 'reasoning', text: 'hidden reasoning' }, { type: 'text', text: 'Welcome back' }] } } } },
  ]
  const items: any[] = [
    {
      sessionId: 'real-session-1', updatedAt: 100, running: false, blank: false, agentAvailable: true, cwd: '/home/user/real',
      projections: { kind: 'sequenced', asOfSeq: 1, values: { title: 'Existing real chat' } },
    },
  ]
  const controller: SessionControllerLike = {
    async list(request, signal) {
      calls.push({ method: 'list', args: [request, signal] })
      return { items: items.map(item => ({ ...item })) }
    },
    async create(request) {
      calls.push({ method: 'create', args: [request] })
      const cwd = (request as { cwd?: string }).cwd
      if (cwd !== undefined) workspaceSeen.push(cwd)
      items.push({ sessionId: 'real-created-1', updatedAt: 500, running: false, blank: true, agentAvailable: true, cwd, projections: { kind: 'sequenced', asOfSeq: 0, values: { title: null } } })
      return { sessionId: 'real-created-1' }
    },
    async prompt(request, signal) {
      calls.push({ method: 'prompt', args: [request, signal] })
      promptCount += 1
      const req = request as { sessionId: string; requestId: string; content: Array<{ type: string; text?: string }> }
      records.push({
        type: 'event',
        event: {
          type: 'user/message', seq: seq++, time: 1000 + promptCount,
          data: { id: `u-${promptCount}`, role: 'user', source: { kind: 'user', rpcId: req.requestId }, content: req.content },
        },
      })
      return { accepted: true }
    },
    cancel(request) {
      calls.push({ method: 'cancel', args: [request] })
      return { accepted: true }
    },
    async events(request, signal) {
      calls.push({ method: 'events', args: [request, signal] })
      const sessionId = (request as { address?: { sessionId?: string } }).address?.sessionId
      if (sessionId !== 'real-session-1') return { records: [], cursor: -1, hasMore: false }
      return { records: records.map(record => structuredClone(record)), cursor: seq - 1, hasMore: false }
    },
    async state(request, signal) {
      calls.push({ method: 'state', args: [request, signal] })
      const sessionId = (request as { sessionId?: string }).sessionId
      if (sessionId !== 'real-session-1' && sessionId !== 'real-created-1') {
        throw Object.assign(new Error(`session "${String(sessionId)}" not found`), { code: 'session/not-found' })
      }
      return { cursor: seq - 1, active: true, running: false, queue: null, pendingInput: [] }
    },
  }

  const ctx: HostContextLike = {
    connection: {
      fetch: {
        register(route) {
          assert.ok(!routes.has(route.path), 'route path is unique')
          routes.set(route.path, route)
          return async () => {
            routeDisposers.push(route.path)
            routes.delete(route.path)
          }
        },
      },
    },
    sessionController: controller,
    tools: {
      register(tool) {
        assert.ok(!tools.has(tool.name), `duplicate tool ${tool.name}`)
        tools.set(tool.name, tool)
        return () => {
          toolDisposers.push(tool.name)
          tools.delete(tool.name)
        }
      },
    },
    effect(callback) {
      const disposer = callback()
      if (typeof disposer === 'function') effects.push(disposer as () => unknown)
      return disposer
    },
  }
  return { ctx, controller, routes, routeDisposers, tools, toolDisposers, effects, calls, records, items, workspaceSeen }
}

async function rpcCall(route: ReaderFetchRoute, payload: unknown): Promise<{ status: number; body: any }> {
  const response = await route.fetch(new Request('http://localhost/api/reader.rpc', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
  }))
  return { status: response.status, body: await response.json() }
}

test('plugin entry exports the expected Cordis shape and resolveDataDir honors override, env, and defaults', async () => {
  assert.equal(name, 'dsh-reader')
  assert.deepEqual(inject, ['connection', 'sessionController', 'tools'])
  assert.equal(typeof apply, 'function')

  assert.equal(resolveDataDir('/tmp/custom-reader'), path.resolve('/tmp/custom-reader'))
  const savedReader = process.env.DSH_READER_DATA_DIR
  const savedHome = process.env.DSH_HOME
  try {
    process.env.DSH_READER_DATA_DIR = path.join(os.tmpdir(), 'reader-env-dir')
    process.env.DSH_HOME = path.join(os.tmpdir(), 'dsh-home-dir')
    assert.equal(resolveDataDir(), path.resolve(path.join(os.tmpdir(), 'reader-env-dir')), 'DSH_READER_DATA_DIR wins')
    assert.equal(resolveDataDir('/tmp/explicit'), path.resolve('/tmp/explicit'), 'explicit config wins over env')
    delete process.env.DSH_READER_DATA_DIR
    assert.equal(resolveDataDir(), path.resolve(path.join(os.tmpdir(), 'dsh-home-dir', 'reader')), 'DSH_HOME/reader')
    delete process.env.DSH_HOME
    assert.equal(resolveDataDir(), path.resolve(path.join(os.homedir(), '.dsh', 'reader')), '~/.dsh/reader')
    process.env.DSH_READER_DATA_DIR = '   '
    assert.equal(resolveDataDir(), path.resolve(path.join(os.homedir(), '.dsh', 'reader')), 'blank env values are ignored')
  } finally {
    if (savedReader === undefined) delete process.env.DSH_READER_DATA_DIR
    else process.env.DSH_READER_DATA_DIR = savedReader
    if (savedHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = savedHome
  }
})

test('apply wires routes, tools, and effect cleanup; RPCs flow through the real bridge shape', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-reader-index-'))
  try {
    const host = createFakeHost()
    await apply(host.ctx, { dataDir })

    // Registrations.
    assert.equal(host.routes.size, 5, 'RPC, asset, PDF.js, PDF import and PDF source routes')
    const route = host.routes.get(READER_RPC_PATH)!
    assert.equal(route.path, '/api/reader.rpc')
    assert.deepEqual(route.methods, ['POST'])
    assert.equal(route.requestBody, 'buffered')
    const assetRoute = host.routes.get(READER_ASSET_PATH)!
    assert.ok(assetRoute, 'asset route is registered on the exact asset path')
    assert.equal(assetRoute.path, '/api/reader.asset')
    assert.deepEqual([...assetRoute.methods].sort(), ['GET', 'HEAD'])
    assert.equal(assetRoute.requestBody, 'buffered')
    const missingAsset = await assetRoute.fetch(new Request('http://localhost/api/reader.asset?bookId=nope&assetId=asset-1'))
    assert.equal(missingAsset.status, 404, 'asset route is live and answers unknown ids with 404')
    const pdfjsRoute = host.routes.get(READER_PDFJS_PATH)!
    assert.ok(pdfjsRoute, 'PDF.js static route is registered')
    assert.equal(pdfjsRoute.path, '/api/reader.pdfjs')
    assert.deepEqual([...pdfjsRoute.methods].sort(), ['GET', 'HEAD'])
    assert.equal(pdfjsRoute.requestBody, 'buffered')
    const importPdfRoute = host.routes.get(READER_IMPORT_PDF_PATH)!
    assert.ok(importPdfRoute, 'streaming PDF import route is registered')
    assert.equal(importPdfRoute.path, '/api/reader.import-pdf')
    assert.deepEqual(importPdfRoute.methods, ['POST'])
    assert.equal(importPdfRoute.requestBody, 'streaming')
    const pdfRoute = host.routes.get(READER_PDF_PATH)!
    assert.ok(pdfRoute, 'PDF source range route is registered')
    assert.equal(pdfRoute.path, '/api/reader.pdf')
    assert.deepEqual([...pdfRoute.methods].sort(), ['GET', 'HEAD'])
    assert.equal(pdfRoute.requestBody, 'buffered')
    assert.equal(host.tools.size, 10)
    assert.deepEqual([...host.tools.keys()].sort(), [
      'reader_get_context', 'reader_get_state', 'reader_get_toc', 'reader_list_annotations', 'reader_list_books',
      'reader_read_chapter', 'reader_read_page', 'reader_search', 'reader_turn_page', 'reader_goto',
    ].sort())
    assert.equal(host.effects.length, 1, 'one ownership effect holds every disposer')

    // bootstrap over the route uses the real controller list shape.
    const boot = await rpcCall(route, { op: 'bootstrap' })
    assert.equal(boot.status, 200)
    assert.equal(boot.body.ok, true)
    assert.equal(boot.body.value.snapshot.activeBookId, null)
    assert.deepEqual(boot.body.value.chat, { sessionId: null, title: '', running: false, messages: [] })
    assert.deepEqual(boot.body.value.sessions.map((s: any) => [s.id, s.title]), [['real-session-1', 'Existing real chat']])
    assert.ok(host.calls.some(call => call.method === 'list' && call.args[1] instanceof AbortSignal))

    // Import a Markdown book through the route.
    const imported = await rpcCall(route, { op: 'importBook', filename: 'wired.md', dataBase64: toBase64(markdownFixture()) })
    assert.equal(imported.body.ok, true, JSON.stringify(imported.body))
    const bookId = imported.body.value.book.id
    const pageCount = imported.body.value.book.pageCount

    const ref = await rpcCall(route, { op: 'addReference', chapterIndex: 0, start: 3, end: 33 })
    assert.equal(ref.body.ok, true)
    assert.equal(ref.body.value.snapshot.pendingReferences.length, 1)

    // createSession goes through sessionController.create with the reader workspace cwd.
    const created = await rpcCall(route, { op: 'createSession' })
    assert.equal(created.body.ok, true, JSON.stringify(created.body))
    const expectedWorkspace = path.join(dataDir, 'workspace')
    assert.equal(path.resolve(host.workspaceSeen[0]!), path.resolve(expectedWorkspace))
    assert.ok((await stat(expectedWorkspace)).isDirectory(), 'workspace directory is created for new sessions')
    assert.equal(created.body.value.snapshot.sessionId, 'real-created-1')
    assert.equal(created.body.value.chat.sessionId, 'real-created-1')
    assert.deepEqual(created.body.value.chat.messages, [])
    assert.equal(created.body.value.chat.title, '新的阅读会话', 'blank session title placeholder')
    assert.ok(created.body.value.sessions.some((s: any) => s.id === 'real-created-1'))
    const createdRow = created.body.value.sessions.find((s: any) => s.id === 'real-created-1')
    assert.equal(createdRow.title, '新的阅读会话', 'never "workspace · session-…" for a blank session')
    assert.equal(createdRow.blank, true)
    assert.equal(created.body.value.sessions.find((s: any) => s.id === 'real-session-1').title, 'Existing real chat')
    assert.equal(host.calls.filter(call => call.method === 'prompt').length, 0, 'creating a session never prompts')

    // Binding to a pre-existing session reads its real history through events().
    const bound = await rpcCall(route, { op: 'bindSession', sessionId: 'real-session-1' })
    assert.equal(bound.body.ok, true)
    assert.equal(bound.body.value.snapshot.sessionId, 'real-session-1')
    assert.equal(bound.body.value.chat.title, 'Existing real chat')
    assert.deepEqual(bound.body.value.chat.messages.map((m: any) => [m.role, m.text]), [['assistant', 'Welcome back']])
    assert.equal(host.calls.filter(call => call.method === 'prompt').length, 0, 'binding never prompts')
    const eventsCall = host.calls.find(call => call.method === 'events'
      && (call.args[0] as { address?: { sessionId?: string } }).address?.sessionId === 'real-session-1')!
    assert.deepEqual(eventsCall.args[0], {
      address: { kind: 'session', sessionId: 'real-session-1' },
      maxMessages: 120,
      turnWindow: { minMessages: 40, minTurns: 8 },
    })
    const badBind = await rpcCall(route, { op: 'bindSession', sessionId: 'real-does-not-exist' })
    assert.equal(badBind.body.ok, false)
    assert.equal(badBind.body.error.code, 'session-not-found')

    // sendMessage calls sessionController.prompt exactly once with the real envelope.
    const sent = await rpcCall(route, { op: 'sendMessage', text: '这段话是什么意思？' })
    assert.equal(sent.body.ok, true, JSON.stringify(sent.body))
    assert.equal(sent.body.value.sent, true)
    const promptCalls = host.calls.filter(call => call.method === 'prompt')
    assert.equal(promptCalls.length, 1)
    const promptRequest = promptCalls[0]!.args[0] as any
    assert.match(promptRequest.requestId, /^reader-[A-Za-z0-9-]+$/)
    assert.equal(promptRequest.sessionId, 'real-session-1')
    assert.equal(promptRequest.mode, 'queue')
    assert.equal(promptRequest.content.length, 1)
    assert.equal(promptRequest.content[0].type, 'text')
    const sentText: string = promptRequest.content[0].text
    assert.ok(sentText.startsWith(`这段话是什么意思？\n\n${TITLE_PREFIX_CHAT}`), 'user text first, then the reading context block')
    assert.equal(sentText.split('这段话是什么意思？').length - 1, 1)
    assert.ok(sentText.includes('《Alpha Chapter》'))
    assert.ok(sentText.includes(ref.body.value.reference.quote))
    assert.ok(sentText.indexOf(ref.body.value.reference.quote) > sentText.indexOf(TITLE_PREFIX_CHAT))
    assert.ok(sentText.includes('前文：') && sentText.includes('后文：'))
    assert.ok(sentText.includes(`字符 ${ref.body.value.reference.start}–${ref.body.value.reference.end}`))
    assert.ok(!sentText.includes('【用户】'), 'no user marker in front of the question')
    assert.ok(promptCalls[0]!.args[1] instanceof AbortSignal)
    assert.deepEqual(sent.body.value.snapshot.pendingReferences, [])
    assert.equal(sent.body.value.chat.sessionId, 'real-session-1')
    assert.equal(sent.body.value.chat.messages.at(-1).role, 'user')
    assert.equal(sent.body.value.chat.messages.at(-1).text, sentText)

    // Sync-mode next page sends one sync prompt through the same binding.
    const syncMode = await rpcCall(route, { op: 'setMode', mode: 'sync' })
    assert.equal(syncMode.body.ok, true)
    const paged = await rpcCall(route, { op: 'page', pageIndex: 1, reason: 'next' })
    assert.equal(paged.body.ok, true)
    assert.equal(paged.body.value.snapshot.pageIndex, 1)
    assert.equal(paged.body.value.snapshot.lastSync.status, 'sent')
    const allPrompts = host.calls.filter(call => call.method === 'prompt')
    assert.equal(allPrompts.length, 2)
    assert.equal((allPrompts[1]!.args[0] as any).sessionId, 'real-session-1')
    const syncText: string = (allPrompts[1]!.args[0] as any).content[0].text
    const syncLines = syncText.split('\n')
    assert.equal(syncLines[0], `DSH Reader 自动同步 · 第 2 / ${pageCount} 页`)
    assert.ok(!syncLines[0]!.includes('[DSH Reader Sync]'))
    assert.ok(syncLines[1]!.startsWith(`${TITLE_PREFIX_SYNC} 第 2 / ${pageCount} 页`))
    assert.ok(syncText.includes('自动发送') && syncText.includes('不要复述整页'))

    // An agent tool executes against the same service state without prompting.
    const toolResult: any = await host.tools.get('reader_get_state')!.execute({}, {})
    assert.equal(toolResult.snapshot.pageIndex, 1)
    assert.equal(toolResult.currentPage.pageIndex, 1)
    assert.equal(host.calls.filter(call => call.method === 'prompt').length, 2)

    // Unload: every registration is removed. Disposers are idempotent.
    for (const dispose of host.effects) await dispose()
    for (const dispose of host.effects) await dispose()
    assert.equal(host.routes.size, 0)
    assert.equal(host.tools.size, 0)
    assert.deepEqual(
      [...host.routeDisposers].sort(),
      [READER_ASSET_PATH, READER_IMPORT_PDF_PATH, READER_PDF_PATH, READER_PDFJS_PATH, READER_RPC_PATH].sort(),
    )
    assert.equal(host.tools.size, 0)
    assert.equal(host.toolDisposers.length, 10)
  } finally {
    await rm(dataDir, { recursive: true, force: true })
  }
})

test('a failure while registering the second route releases the first route and registers no tools', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-reader-index-route-fail-'))
  try {
    const host = createFakeHost()
    const failingCtx: HostContextLike = {
      ...host.ctx,
      connection: {
        fetch: {
          register(route) {
            if (route.path === '/api/reader.asset') throw new Error('asset route registration failed')
            return host.ctx.connection!.fetch!.register!(route)
          },
        },
      },
    }
    await assert.rejects(() => apply(failingCtx, { dataDir }), /asset route registration failed/)
    assert.equal(host.routes.size, 0, 'the already registered RPC route is removed on failure')
    assert.deepEqual(host.routeDisposers, ['/api/reader.rpc'])
    assert.equal(host.tools.size, 0, 'tools are never registered after a route failure')
    assert.equal(host.effects.length, 0)
  } finally {
    await rm(dataDir, { recursive: true, force: true })
  }
})

test('a failure while registering the PDF route releases every earlier route and registers no tools', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-reader-index-pdf-route-fail-'))
  try {
    const host = createFakeHost()
    const failingCtx: HostContextLike = {
      ...host.ctx,
      connection: {
        fetch: {
          register(route) {
            if (route.path === READER_PDF_PATH) throw new Error('pdf route registration failed')
            return host.ctx.connection!.fetch!.register!(route)
          },
        },
      },
    }
    await assert.rejects(() => apply(failingCtx, { dataDir }), /pdf route registration failed/)
    assert.equal(host.routes.size, 0, 'all earlier routes are removed on failure')
    assert.deepEqual(
      [...host.routeDisposers].sort(),
      [READER_ASSET_PATH, READER_IMPORT_PDF_PATH, READER_PDFJS_PATH, READER_RPC_PATH].sort(),
    )
    assert.equal(host.tools.size, 0, 'tools are never registered after a route failure')
    assert.equal(host.effects.length, 0)
  } finally {
    await rm(dataDir, { recursive: true, force: true })
  }
})

test('a registration failure during apply rolls back already registered routes/tools', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-reader-index-fail-'))
  try {
    const host = createFakeHost()
    let count = 0
    const failingCtx: HostContextLike = {
      ...host.ctx,
      tools: {
        register(tool) {
          count += 1
          if (count === 3) throw new Error('registration failed')
          return host.ctx.tools!.register(tool)
        },
      },
    }
    await assert.rejects(() => apply(failingCtx, { dataDir }), /registration failed/)
    assert.equal(host.routes.size, 0, 'partially registered route is removed on failure')
    assert.equal(host.tools.size, 0, 'partially registered tools are removed on failure')
    assert.equal(host.effects.length, 0)
  } finally {
    await rm(dataDir, { recursive: true, force: true })
  }
})

test('apply reports missing DSH services clearly and does not require systemPrompt', async () => {
  await assert.rejects(() => apply({}, {}), /connection\.fetch/)
  await assert.rejects(() => apply({ connection: { fetch: { register: () => async () => undefined } } }, {}), /sessionController/)
  const withController: HostContextLike = { connection: { fetch: { register: () => async () => undefined } }, sessionController: {} }
  await assert.rejects(() => apply(withController, {}), /tools/)

  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-reader-index-no-prompt-'))
  try {
    const withTools: HostContextLike = { ...withController, tools: { register: () => () => undefined } }
    await apply(withTools, { dataDir })
  } finally {
    await rm(dataDir, { recursive: true, force: true })
  }
})
