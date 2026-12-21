import test from 'node:test'
import assert from 'node:assert/strict'
import { READER_RPC_PATH } from '../../src/shared/contracts'
import type { Translate } from '../../src/client/locales'
import { RPCError, isAbortError, rpc, rpcErrorText } from '../../src/client/api'

interface RecordedCall {
  url: string
  init: RequestInit
}

const fakeT = ((key: string, params?: Record<string, unknown>) => (params ? `${key}:${JSON.stringify(params)}` : key)) as Translate

type FetchHandler = (url: string, init: RequestInit) => Promise<Response> | Response

async function withFetch<T>(handler: FetchHandler, run: (calls: RecordedCall[]) => Promise<T>): Promise<T> {
  const original = globalThis.fetch
  const calls: RecordedCall[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const requestInit = init ?? {}
    calls.push({ url, init: requestInit })
    return handler(url, requestInit)
  }) as typeof fetch
  try {
    return await run(calls)
  } finally {
    globalThis.fetch = original
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

async function captureError(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
  } catch (error) {
    return error
  }
  assert.fail('expected the promise to reject')
}

test('rpc posts a contract-shaped JSON request to /api/reader.rpc and unwraps ok:true values', async () => {
  const value = { snapshot: { revision: 9 }, chat: { sessionId: 's1' } }
  await withFetch(
    () => jsonResponse({ ok: true, value }),
    async (calls) => {
      const controller = new AbortController()
      const result = await rpc('getState', { withChat: true }, { signal: controller.signal })
      assert.deepEqual(result, value)
      assert.equal(calls.length, 1)
      assert.equal(calls[0].url, READER_RPC_PATH)
      assert.equal(calls[0].url, '/api/reader.rpc')
      assert.equal(calls[0].init.method, 'POST')
      assert.equal((calls[0].init.headers as Record<string, string>)['Content-Type'], 'application/json')
      assert.equal(calls[0].init.signal, controller.signal)
      assert.deepEqual(JSON.parse(String(calls[0].init.body)), { op: 'getState', withChat: true })
    },
  )
})

test('rpc serializes each mutation request exactly as the contract expects', async () => {
  const cases: Array<{ run: () => Promise<unknown>; expected: Record<string, unknown> }> = [
    { run: () => rpc('bootstrap', {}), expected: { op: 'bootstrap' } },
    { run: () => rpc('page', { pageIndex: 12, reason: 'jump' }), expected: { op: 'page', pageIndex: 12, reason: 'jump' } },
    { run: () => rpc('page', { pageIndex: 13, reason: 'next' }), expected: { op: 'page', pageIndex: 13, reason: 'next' } },
    { run: () => rpc('page', { pageIndex: 11, reason: 'prev' }), expected: { op: 'page', pageIndex: 11, reason: 'prev' } },
    { run: () => rpc('setMode', { mode: 'sync' }), expected: { op: 'setMode', mode: 'sync' } },
    { run: () => rpc('bindSession', { sessionId: null }), expected: { op: 'bindSession', sessionId: null } },
    { run: () => rpc('bindSession', { sessionId: 's2' }), expected: { op: 'bindSession', sessionId: 's2' } },
    { run: () => rpc('addHighlight', { bookId: 'b1', chapterIndex: 1, start: 4, end: 9 }), expected: { op: 'addHighlight', bookId: 'b1', chapterIndex: 1, start: 4, end: 9 } },
    { run: () => rpc('addReference', { chapterIndex: 1, start: 4, end: 9 }), expected: { op: 'addReference', chapterIndex: 1, start: 4, end: 9 } },
    { run: () => rpc('sendMessage', { text: '你好', referenceIds: ['r1', 'r2'] }), expected: { op: 'sendMessage', text: '你好', referenceIds: ['r1', 'r2'] } },
    { run: () => rpc('sendMessage', { text: '无引用', referenceIds: [] }), expected: { op: 'sendMessage', text: '无引用', referenceIds: [] } },
    { run: () => rpc('removeReference', { id: 'r1' }), expected: { op: 'removeReference', id: 'r1' } },
    { run: () => rpc('clearReferences', {}), expected: { op: 'clearReferences' } },
    { run: () => rpc('cancelTurn', {}), expected: { op: 'cancelTurn' } },
    { run: () => rpc('importBook', { filename: 'book.epub', dataBase64: 'aGk=' }), expected: { op: 'importBook', filename: 'book.epub', dataBase64: 'aGk=' } },
    { run: () => rpc('deleteBook', { bookId: 'b1' }), expected: { op: 'deleteBook', bookId: 'b1' } },
    { run: () => rpc('openBook', { bookId: 'b1' }), expected: { op: 'openBook', bookId: 'b1' } },
    { run: () => rpc('createSession', {}), expected: { op: 'createSession' } },
    { run: () => rpc('listSessions', {}), expected: { op: 'listSessions' } },
    { run: () => rpc('getBook', { bookId: 'b1' }), expected: { op: 'getBook', bookId: 'b1' } },
  ]
  await withFetch(
    () => jsonResponse({ ok: true, value: {} }),
    async (calls) => {
      for (const item of cases) await item.run()
      assert.equal(calls.length, cases.length)
      cases.forEach((item, index) => {
        assert.deepEqual(JSON.parse(String(calls[index].init.body)), item.expected)
      })
    },
  )
})

test('an ok:false envelope raises RPCError with the Host code and message (even on non-2xx)', async () => {
  for (const status of [200, 400, 500]) {
    await withFetch(
      () => jsonResponse({ ok: false, error: { code: 'book/not-found', message: '找不到这本书' } }, status),
      async () => {
        const error = await captureError(rpc('getBook', { bookId: 'missing' }))
        assert.ok(error instanceof RPCError)
        assert.equal(error.code, 'book/not-found')
        assert.equal(error.message, '找不到这本书')
        assert.equal(error.name, 'RPCError')
        assert.equal(rpcErrorText(error, fakeT), '找不到这本书')
      },
    )
  }
})

test('HTTP failures without a contract envelope become HTTP_<status> RPC errors', async () => {
  await withFetch(
    () => new Response('Bad Gateway', { status: 502 }),
    async () => {
      const error = await captureError(rpc('getState', { withChat: true }))
      assert.ok(error instanceof RPCError)
      assert.equal(error.code, 'HTTP_502')
      assert.equal(rpcErrorText(error, fakeT), 'error.http:{"status":"502"}')
    },
  )
  await withFetch(
    () => new Response('', { status: 503 }),
    async () => {
      const error = await captureError(rpc('bootstrap', {}))
      assert.ok(error instanceof RPCError)
      assert.equal(error.code, 'HTTP_503')
    },
  )
})

test('a non-2xx response claiming ok:true is rejected as an HTTP error', async () => {
  await withFetch(
    () => jsonResponse({ ok: true, value: { snapshot: {} } }, 500),
    async () => {
      const error = await captureError(rpc('getState', { withChat: true }))
      assert.ok(error instanceof RPCError)
      assert.equal(error.code, 'HTTP_500')
    },
  )
})

test('malformed or unexpected 2xx bodies become BAD_RESPONSE instead of crashing', async () => {
  const bodies: Array<() => Response> = [
    () => new Response('<html>not json</html>', { status: 200 }),
    () => new Response('', { status: 200 }),
    () => jsonResponse({ ok: true }),
    () => jsonResponse({ ok: 'yes', value: 1 }),
    () => jsonResponse({ ok: false, error: 'boom' }),
    () => jsonResponse({ ok: false, error: { code: 3, message: 'x' } }),
    () => jsonResponse(null),
    () => jsonResponse([1, 2, 3]),
  ]
  for (const make of bodies) {
    await withFetch(make, async () => {
      const error = await captureError(rpc('getState', { withChat: true }))
      assert.ok(error instanceof RPCError)
      assert.equal(error.code, 'BAD_RESPONSE')
      assert.equal(rpcErrorText(error, fakeT), 'error.badResponse')
    })
  }
})

test('transport failures become NETWORK errors and aborts stay AbortErrors', async () => {
  await withFetch(
    () => { throw new TypeError('fetch failed') },
    async () => {
      const error = await captureError(rpc('bootstrap', {}))
      assert.ok(error instanceof RPCError)
      assert.equal(error.code, 'NETWORK')
      assert.equal(rpcErrorText(error, fakeT), 'error.network')
    },
  )
  await withFetch(
    () => { throw new DOMException('The operation was aborted.', 'AbortError') },
    async () => {
      const error = await captureError(rpc('bootstrap', {}))
      assert.equal(error instanceof RPCError, false)
      assert.equal(isAbortError(error), true)
      const plain = new Error('nope')
      assert.equal(isAbortError(plain), false)
      assert.equal(isAbortError(null), false)
      assert.equal(isAbortError('AbortError'), false)
    },
  )
})

test('rpcErrorText handles every local error category and unknown errors', () => {
  assert.equal(rpcErrorText(new RPCError('NETWORK', 'fetch failed'), fakeT), 'error.network')
  assert.equal(rpcErrorText(new RPCError('BAD_RESPONSE', 'oops'), fakeT), 'error.badResponse')
  assert.equal(rpcErrorText(new RPCError('HTTP_404', 'HTTP 404'), fakeT), 'error.http:{"status":"404"}')
  assert.equal(rpcErrorText(new RPCError('host/code', '宿主错误'), fakeT), '宿主错误')
  assert.equal(rpcErrorText(new RPCError('host/code', '   '), fakeT), 'common.unknownError')
  assert.equal(rpcErrorText(new RPCError('host/code', 'host/code'), fakeT), 'common.unknownError')
  assert.equal(rpcErrorText(new Error('普通错误'), fakeT), '普通错误')
  assert.equal(rpcErrorText(new Error(''), fakeT), 'common.unknownError')
  assert.equal(rpcErrorText(undefined, fakeT), 'common.unknownError')
  assert.equal(rpcErrorText('weird', fakeT), 'common.unknownError')
})
