import assert from 'node:assert/strict'
import { readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { READER_ASSET_PATH } from '../../src/shared/contracts.ts'
import { createAssetRoute, handleRpcRequest } from '../../src/host/routes.ts'
import { ReaderService } from '../../src/host/service.ts'
import { FakeSessionBridge, createTestService, markdownFixture, toBase64 } from './helpers.ts'

/** 1x1 transparent PNG (valid signature/IHDR dimensions, 67 bytes). */
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='
const PNG_BYTES = Buffer.from(PNG_BASE64, 'base64')

const ASSET_URL = 'http://localhost/api/reader.asset'

function imageMarkdown(): string {
  return [
    '# Picture Book',
    '',
    'Before the picture.',
    '',
    `![tiny dot](data:image/png;base64,${PNG_BASE64})`,
    '',
    'After the picture.',
    '',
  ].join('\n')
}

function assetRequest(query: string, method = 'GET'): Request {
  return new Request(`${ASSET_URL}${query}`, { method })
}

async function importViaRpc(service: ReaderService, filename: string, markdown: string): Promise<string> {
  const response = await handleRpcRequest(new Request('http://localhost/api/reader.rpc', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ op: 'importBook', filename, dataBase64: toBase64(markdown) }),
  }), service)
  const body = await response.json()
  assert.equal(body.ok, true, JSON.stringify(body))
  return body.value.book.id
}

test('importBook extracts data-URI images into book.assets and stores the bytes beside the book JSON', async () => {
  const t = await createTestService()
  try {
    const bookId = await importViaRpc(t.service, 'pictures.md', imageMarkdown())
    const book = await t.service.getBook(bookId)

    // Metadata lives on the Book; the base64 payload does not stay in the book JSON.
    assert.equal(book.assets?.length, 1)
    assert.deepEqual(
      { id: book.assets![0]!.id, mediaType: book.assets![0]!.mediaType, bytes: book.assets![0]!.bytes, width: book.assets![0]!.width, height: book.assets![0]!.height },
      { id: 'asset-1', mediaType: 'image/png', bytes: PNG_BYTES.byteLength, width: 1, height: 1 },
    )
    const blocks = book.chapters.flatMap(chapter => chapter.blocks)
    const imageBlock = blocks.find(block => block.type === 'image')
    assert.equal(imageBlock?.image?.assetId, 'asset-1')
    assert.equal(imageBlock?.image?.alt, 'tiny dot')
    const storedBookJson = await readFile(path.join(t.dataDir, 'books', `${bookId}.json`), 'utf8')
    assert.ok(!storedBookJson.includes(PNG_BASE64), 'asset bytes are not embedded in the persisted Book JSON')
    assert.ok(!storedBookJson.includes('data:image/png;base64'), 'data URI is not kept in the persisted Book JSON')

    // Binary bytes live under books/<bookId>.assets/<assetId>, written without leftover temp files.
    const assetDir = path.join(t.dataDir, 'books', `${bookId}.assets`)
    assert.deepEqual(await readdir(assetDir), ['asset-1'])
    assert.deepEqual(await readFile(path.join(assetDir, 'asset-1')), PNG_BYTES)

    const found = await t.service.getAsset(bookId, 'asset-1')
    assert.ok(found)
    assert.equal(found.asset.mediaType, 'image/png')
    assert.equal(found.asset.bytes, PNG_BYTES.byteLength)
    assert.deepEqual(Buffer.from(found.bytes), PNG_BYTES)

    // Unknown/malformed ids resolve to undefined at the service boundary.
    assert.equal(await t.service.getAsset(bookId, 'asset-2'), undefined)
    assert.equal(await t.service.getAsset(bookId, '../asset-1'), undefined)
    assert.equal(await t.service.getAsset('../' + bookId, 'asset-1'), undefined)
    assert.equal(await t.service.getAsset('no-such-book', 'asset-1'), undefined)
    assert.equal(await t.service.getAsset(bookId, 'asset-1/../asset-1'), undefined)
  } finally {
    await t.cleanup()
  }
})

test('asset route contract: GET/HEAD serve whitelisted image bytes with cache and security headers', async () => {
  const t = await createTestService()
  try {
    const bookId = await importViaRpc(t.service, 'pictures.md', imageMarkdown())
    const route = createAssetRoute(t.service)
    assert.equal(route.path, READER_ASSET_PATH)
    assert.equal(route.path, '/api/reader.asset')
    assert.deepEqual([...route.methods].sort(), ['GET', 'HEAD'])
    assert.equal(route.requestBody, 'buffered')

    const query = `?bookId=${encodeURIComponent(bookId)}&assetId=asset-1&v=any-version`
    const get = await route.fetch(assetRequest(query, 'GET'))
    assert.equal(get.status, 200)
    assert.equal(get.headers.get('content-type'), 'image/png')
    assert.equal(get.headers.get('content-length'), String(PNG_BYTES.byteLength))
    assert.equal(get.headers.get('cache-control'), 'private, max-age=31536000, immutable')
    assert.equal(get.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(get.headers.get('content-security-policy'), "sandbox; default-src 'none'")
    assert.equal(get.headers.get('content-disposition'), null, 'inline image rendering is not forced to download')
    assert.deepEqual(Buffer.from(await get.arrayBuffer()), PNG_BYTES)

    const head = await route.fetch(assetRequest(query, 'HEAD'))
    assert.equal(head.status, 200)
    assert.equal(head.headers.get('content-type'), 'image/png')
    assert.equal(head.headers.get('content-length'), String(PNG_BYTES.byteLength))
    assert.equal(head.headers.get('cache-control'), 'private, max-age=31536000, immutable')
    assert.equal(head.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(head.headers.get('content-security-policy'), "sandbox; default-src 'none'")
    assert.equal((await head.arrayBuffer()).byteLength, 0, 'HEAD responses never carry a body')

    // The handler is exported directly for tests and behaves identically without a route object.
    const direct = await createAssetRoute(t.service).fetch(assetRequest(query, 'GET'))
    assert.equal(direct.status, 200)
  } finally {
    await t.cleanup()
  }
})

test('asset route answers 404 for unknown ids, malformed/traversal ids, missing files, and non-image books', async () => {
  const t = await createTestService()
  try {
    const bookId = await importViaRpc(t.service, 'pictures.md', imageMarkdown())
    const plainId = await importViaRpc(t.service, 'plain.md', markdownFixture())
    const route = createAssetRoute(t.service)

    // A book without any image never gets an asset directory.
    const bookEntries = await readdir(path.join(t.dataDir, 'books'))
    assert.ok(!bookEntries.includes(`${plainId}.assets`), 'no asset directory is created for an asset-less import')
    assert.equal(await t.service.getAsset(plainId, 'asset-1'), undefined)

    const badQueries = [
      '',
      '?bookId=' + bookId,
      '?assetId=asset-1',
      `?bookId=&assetId=asset-1`,
      `?bookId=${bookId}&assetId=`,
      '?bookId=no-such-book&assetId=asset-1',
      `?bookId=${bookId}&assetId=asset-2`,
      `?bookId=${plainId}&assetId=asset-1`,
      `?bookId=${encodeURIComponent('../state')}&assetId=asset-1`,
      `?bookId=${bookId}&assetId=${encodeURIComponent('../state.json')}`,
      `?bookId=${bookId}&assetId=${encodeURIComponent('asset-1/../../state.json')}`,
      `?bookId=${bookId}&assetId=${encodeURIComponent('asset-1\\..\\state.json')}`,
      `?bookId=${encodeURIComponent(`${bookId}/..`)}&assetId=asset-1`,
      `?bookId=${bookId}&assetId=${encodeURIComponent('asset-1\u0000')}`,
      `?bookId=${bookId}&assetId=${'a'.repeat(81)}`,
      `?bookId=${bookId}&assetId=${encodeURIComponent('..')}`,
      `?bookId=${encodeURIComponent('..')}&assetId=asset-1`,
      `?bookId=${bookId}&assetId=${encodeURIComponent(path.join(t.dataDir, 'state.json'))}`,
    ]
    for (const query of badQueries) {
      const response = await route.fetch(assetRequest(query, 'GET'))
      assert.equal(response.status, 404, `GET ${query}`)
      assert.match(response.headers.get('content-type') ?? '', /^application\/json/, `no image is served for ${query}`)
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
      assert.equal(response.headers.get('content-security-policy'), "sandbox; default-src 'none'")
      assert.equal(response.headers.get('cache-control'), 'no-store', '404 answers must never be cached as immutable')
      assert.equal(response.headers.get('content-length'), null)
      const body = await response.json()
      assert.equal(body.ok, false)
      assert.equal(body.error.code, 'asset-not-found')
      assert.ok(!JSON.stringify(body).includes(PNG_BASE64))
      assert.ok(!('chapters' in body), 'a traversal attempt never leaks book JSON')
    }

    // HEAD on a missing asset is also body-less.
    const missingHead = await route.fetch(assetRequest(`?bookId=${bookId}&assetId=asset-2`, 'HEAD'))
    assert.equal(missingHead.status, 404)
    assert.equal((await missingHead.arrayBuffer()).byteLength, 0)

    // Other methods are rejected with Allow.
    const post = await route.fetch(assetRequest(`?bookId=${bookId}&assetId=asset-1`, 'POST'))
    assert.equal(post.status, 405)
    assert.equal(post.headers.get('allow'), 'GET, HEAD')
    assert.equal((await post.json()).error.code, 'method-not-allowed')

    // A listed asset whose file went missing degrades to 404 instead of a 500.
    await rm(path.join(t.dataDir, 'books', `${bookId}.assets`, 'asset-1'))
    assert.equal(await t.service.getAsset(bookId, 'asset-1'), undefined)
    assert.equal((await route.fetch(assetRequest(`?bookId=${bookId}&assetId=asset-1`))).status, 404)
  } finally {
    await t.cleanup()
  }
})

test('deleteBook removes the asset directory and makes the asset route answer 404', async () => {
  const t = await createTestService()
  try {
    const bookId = await importViaRpc(t.service, 'pictures.md', imageMarkdown())
    const route = createAssetRoute(t.service)
    const assetDir = path.join(t.dataDir, 'books', `${bookId}.assets`)
    assert.ok((await stat(path.join(assetDir, 'asset-1'))).isFile())
    assert.equal((await route.fetch(assetRequest(`?bookId=${bookId}&assetId=asset-1`))).status, 200)

    await t.service.deleteBook(bookId)
    await assert.rejects(() => stat(assetDir), (error: NodeJS.ErrnoException) => error.code === 'ENOENT')
    const entries = await readdir(path.join(t.dataDir, 'books')).catch(() => [] as string[])
    assert.ok(!entries.some(name => name.startsWith(bookId)), 'no book JSON, source, or asset directory remains')
    assert.equal(await t.service.getAsset(bookId, 'asset-1'), undefined)
    const gone = await route.fetch(assetRequest(`?bookId=${bookId}&assetId=asset-1`))
    assert.equal(gone.status, 404)
    assert.equal((await gone.json()).error.code, 'asset-not-found')
  } finally {
    await t.cleanup()
  }
})

test('assets survive service reconstruction; old books without assets still load', async () => {
  const t = await createTestService()
  try {
    const bookId = await importViaRpc(t.service, 'pictures.md', imageMarkdown())
    const before = await t.service.getAsset(bookId, 'asset-1')
    assert.ok(before)

    // Fresh bridge + fresh service over the same directory.
    const service2 = new ReaderService({
      dataDir: t.dataDir,
      bridge: new FakeSessionBridge(() => 1_800_000_000_000),
      clock: () => 1_800_000_000_000,
      randomId: () => 'other-id',
    })
    await service2.init()
    const book2 = await service2.getBook(bookId)
    assert.equal(book2.assets?.length, 1)
    assert.deepEqual(book2.assets?.[0], before.asset)
    const after = await service2.getAsset(bookId, 'asset-1')
    assert.ok(after)
    assert.deepEqual(after.asset, before.asset)
    assert.deepEqual(Buffer.from(after.bytes), PNG_BYTES)
    const response = await createAssetRoute(service2).fetch(assetRequest(`?bookId=${bookId}&assetId=asset-1`))
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), 'image/png')
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), PNG_BYTES)

    // Simulate a book persisted before image assets existed: drop the `assets` field from its JSON.
    const bookPath = path.join(t.dataDir, 'books', `${bookId}.json`)
    const persisted = JSON.parse(await readFile(bookPath, 'utf8'))
    delete persisted.assets
    await writeFile(bookPath, JSON.stringify(persisted), 'utf8')
    const service3 = new ReaderService({
      dataDir: t.dataDir,
      bridge: new FakeSessionBridge(() => 1),
      clock: () => 1,
      randomId: () => 'other-id-2',
    })
    await service3.init()
    const legacy = await service3.getBook(bookId)
    assert.equal(legacy.id, bookId)
    assert.equal(legacy.assets, undefined)
    assert.equal(legacy.chapters.length, persisted.chapters.length)
    assert.equal((await service3.getSnapshot()).activeBookId, bookId)
    assert.equal(await service3.getAsset(bookId, 'asset-1'), undefined)
    assert.equal((await createAssetRoute(service3).fetch(assetRequest(`?bookId=${bookId}&assetId=asset-1`))).status, 404)
  } finally {
    await t.cleanup()
  }
})

test('asset route only serves media types accepted by the core image whitelist', async () => {
  const t = await createTestService()
  try {
    const bookId = await importViaRpc(t.service, 'pictures.md', imageMarkdown())
    // Tamper with the stored metadata (as a corrupt/hostile book JSON would) to ask for HTML.
    const bookPath = path.join(t.dataDir, 'books', `${bookId}.json`)
    const persisted = JSON.parse(await readFile(bookPath, 'utf8'))
    persisted.assets[0].mediaType = 'text/html; charset=utf-8'
    await writeFile(bookPath, JSON.stringify(persisted), 'utf8')
    await writeFile(path.join(t.dataDir, 'books', `${bookId}.assets`, 'asset-1'), '<script>alert(1)</script>', 'utf8')

    const service2 = new ReaderService({
      dataDir: t.dataDir,
      bridge: new FakeSessionBridge(() => 1),
      clock: () => 1,
      randomId: () => 'other-id',
    })
    await service2.init()
    const response = await createAssetRoute(service2).fetch(assetRequest(`?bookId=${bookId}&assetId=asset-1`))
    assert.equal(response.status, 404, 'non-whitelisted media types are never served inline')
    assert.match(response.headers.get('content-type') ?? '', /^application\/json/)
    assert.notEqual(response.headers.get('content-type'), 'text/html')
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
  } finally {
    await t.cleanup()
  }
})

test('importBook cleans up book, asset, and source files when any write step fails before commit', async () => {
  const t = await createTestService()
  try {
    const booksDir = path.join(t.dataDir, 'books')
    const md = imageMarkdown()

    // putBook succeeds, putAssets succeeds, putSource fails.
    const originalPutSource = t.service.store.putSource.bind(t.service.store)
    t.service.store.putSource = async () => { throw new Error('simulated source write failure') }
    try {
      await assert.rejects(
        () => t.service.importBook({ filename: 'fail-source.md', dataBase64: toBase64(md) }),
        (error: any) => error.code === 'storage-error',
      )
    } finally {
      t.service.store.putSource = originalPutSource
    }
    assert.deepEqual(await readdir(booksDir).catch(() => [] as string[]), [], 'book JSON, assets, and source are removed')
    assert.equal((await t.service.listBooks()).books.length, 0)
    assert.equal((await t.service.getSnapshot()).revision, 0)

    // putBook, putAssets, putSource succeed; the final state commit fails.
    const originalCommit = t.service.store.commit.bind(t.service.store)
    t.service.store.commit = async () => { throw new Error('simulated commit failure') }
    try {
      await assert.rejects(
        () => t.service.importBook({ filename: 'fail-commit.md', dataBase64: toBase64(md) }),
        (error: any) => error.code === 'storage-error',
      )
    } finally {
      t.service.store.commit = originalCommit
    }
    assert.deepEqual(await readdir(booksDir).catch(() => [] as string[]), [], 'everything written before the failed commit is removed')
    assert.equal((await t.service.listBooks()).books.length, 0)
    assert.equal((await t.service.getSnapshot()).revision, 0)

    // putAssets fails after putBook succeeded: the book JSON is cleaned up too.
    const originalPutAssets = t.service.store.putAssets.bind(t.service.store)
    t.service.store.putAssets = async () => { throw new Error('simulated asset write failure') }
    try {
      await assert.rejects(
        () => t.service.importBook({ filename: 'fail-assets.md', dataBase64: toBase64(md) }),
        (error: any) => error.code === 'storage-error',
      )
    } finally {
      t.service.store.putAssets = originalPutAssets
    }
    assert.deepEqual(await readdir(booksDir).catch(() => [] as string[]), [], 'failed asset persist leaves no book files')
    assert.equal((await t.service.listBooks()).books.length, 0)

    // The service is still usable after the simulated failures.
    const imported = await t.service.importBook({ filename: 'ok.md', dataBase64: toBase64(md) })
    assert.equal(imported.snapshot.books.length, 1)
    assert.equal((await t.service.getAsset(imported.book.id, 'asset-1'))?.asset.bytes, PNG_BYTES.byteLength)
  } finally {
    await t.cleanup()
  }
})
