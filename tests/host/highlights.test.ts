import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { HIGHLIGHT_COLORS } from '../../src/shared/contracts.ts'
import type { HighlightColor } from '../../src/shared/contracts.ts'
import { handleRpcRequest } from '../../src/host/routes.ts'
import { ReaderService } from '../../src/host/service.ts'
import { FakeSessionBridge, createTestService, markdownFixture, toBase64 } from './helpers.ts'

async function rpc(service: ReaderService, payload: unknown): Promise<{ status: number; body: any }> {
  const response = await handleRpcRequest(new Request('http://localhost/api/reader.rpc', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  }), service)
  return { status: response.status, body: await response.json() }
}

test('highlight color: default yellow, five presets, recolor/delete via RPC, and persistence', async () => {
  const t = await createTestService()
  try {
    const imported = await t.service.importBook({ filename: 'colors.md', dataBase64: toBase64(markdownFixture()) })
    assert.ok(imported.book.pageCount > 1)

    const defaultHl = (await t.service.addHighlight({ chapterIndex: 0, start: 3, end: 33 })).highlight
    assert.equal(defaultHl.color, 'yellow')
    const blueHl = (await t.service.addHighlight({ chapterIndex: 1, start: 60, end: 90, color: 'blue' })).highlight
    assert.equal(blueHl.color, 'blue')

    // Re-adding the same range is idempotent and does not silently recolor it.
    const beforeDup = await t.service.getSnapshot()
    const duplicate = await t.service.addHighlight({ chapterIndex: 0, start: 3, end: 33, color: 'green' })
    assert.equal(duplicate.highlight.id, defaultHl.id)
    assert.equal(duplicate.highlight.color, 'yellow')
    assert.equal(duplicate.snapshot.revision, beforeDup.revision)

    // Every preset is accepted through the same RPC and returned in the snapshot.
    let previousRevision = duplicate.snapshot.revision
    for (const color of HIGHLIGHT_COLORS) {
      const res = await rpc(t.service, { op: 'setHighlightColor', id: defaultHl.id, color })
      assert.equal(res.status, 200)
      assert.equal(res.body.ok, true, JSON.stringify(res.body))
      assert.equal(res.body.value.highlight.color, color)
      assert.equal(res.body.value.snapshot.highlights.find((h: any) => h.id === defaultHl.id).color, color)
      if (color !== 'yellow') {
        assert.ok(res.body.value.snapshot.revision > previousRevision)
        previousRevision = res.body.value.snapshot.revision
      }
    }
    // The loop ends on purple; that is what the rebuilt service must read back.
    const expectedFinal = HIGHLIGHT_COLORS[HIGHLIGHT_COLORS.length - 1]!

    // Same-color selection is a no-op; invalid colors and unknown IDs leave state untouched.
    const stable = await t.service.getSnapshot()
    const same = await t.service.setHighlightColor({ id: blueHl.id, color: 'blue' })
    assert.equal(same.highlight.color, 'blue')
    assert.equal(same.snapshot.revision, stable.revision)
    for (const bad of ['red', 'orange', 'black', '', 42, null]) {
      await assert.rejects(
        () => t.service.setHighlightColor({ id: defaultHl.id, color: bad as HighlightColor }),
        (error: any) => error.code === 'highlight-color-invalid',
      )
    }
    await assert.rejects(
      () => t.service.addHighlight({ chapterIndex: 2, start: 5, end: 12, color: 'teal' as HighlightColor }),
      (error: any) => error.code === 'highlight-color-invalid',
    )
    const badRpc = await rpc(t.service, { op: 'addHighlight', chapterIndex: 2, start: 5, end: 12, color: 'teal' })
    assert.equal(badRpc.status, 200)
    assert.equal(badRpc.body.ok, false)
    assert.equal(badRpc.body.error.code, 'highlight-color-invalid')
    const badRpcRecolor = await rpc(t.service, { op: 'setHighlightColor', id: defaultHl.id, color: 'rainbow' })
    assert.equal(badRpcRecolor.body.ok, false)
    assert.equal(badRpcRecolor.body.error.code, 'highlight-color-invalid')
    await assert.rejects(
      () => t.service.setHighlightColor({ id: 'missing-id', color: 'green' }),
      (error: any) => error.code === 'highlight-not-found',
    )
    await assert.rejects(
      () => t.service.setHighlightColor({ id: '', color: 'green' }),
      (error: any) => error.code === 'highlight-not-found',
    )
    assert.deepEqual((await t.service.getSnapshot()).highlights, stable.highlights)

    // Existing RPC deletion removes the highlight and is idempotent at the error-code level.
    const removed = await rpc(t.service, { op: 'removeHighlight', id: blueHl.id })
    assert.equal(removed.body.ok, true)
    assert.equal(removed.body.value.snapshot.highlights.some((h: any) => h.id === blueHl.id), false)
    const removedAgain = await rpc(t.service, { op: 'removeHighlight', id: blueHl.id })
    assert.equal(removedAgain.body.ok, false)
    assert.equal(removedAgain.body.error.code, 'highlight-not-found')

    // A fresh service reads the chosen color and the deletion from disk.
    const restoredService = new ReaderService({
      dataDir: t.dataDir,
      bridge: new FakeSessionBridge(),
      clock: () => 1,
      randomId: () => 'restored-id',
    })
    await restoredService.init()
    const restored = await restoredService.getSnapshot()
    assert.equal(restored.highlights.find(h => h.id === defaultHl.id)?.color, expectedFinal)
    assert.equal(restored.highlights.some(h => h.id === blueHl.id), false)

    // Recoloring a highlight is also visible through reader_list_annotations.
    const annotations = await restoredService.listAnnotations()
    assert.equal(annotations.highlights.find(h => h.id === defaultHl.id)?.color, expectedFinal)
  } finally {
    await t.cleanup()
  }
})

test('legacy highlights without color and corrupt stored colors load as yellow', async () => {
  const t = await createTestService()
  try {
    await t.service.importBook({ filename: 'legacy.md', dataBase64: toBase64(markdownFixture()) })
    await t.service.addHighlight({ chapterIndex: 0, start: 3, end: 30 })
    await t.service.addHighlight({ chapterIndex: 0, start: 40, end: 70 })
    const statePath = path.join(t.dataDir, 'state.json')
    const state = JSON.parse(await readFile(statePath, 'utf8'))
    delete state.highlights[0].color
    state.highlights[1].color = 'chartreuse'
    await writeFile(statePath, JSON.stringify(state, null, 2), 'utf8')

    const restoredService = new ReaderService({
      dataDir: t.dataDir,
      bridge: new FakeSessionBridge(),
      clock: () => 1,
      randomId: () => 'ids',
    })
    await restoredService.init()
    const restored = await restoredService.getSnapshot()
    assert.equal(restored.highlights.length, 2)
    assert.deepEqual(restored.highlights.map(h => h.color), ['yellow', 'yellow'])
    // Quotes never acquire a highlight color.
    const quote = (await restoredService.addReference({ chapterIndex: 0, start: 3, end: 30 })).reference
    assert.equal('color' in quote, false)
  } finally {
    await t.cleanup()
  }
})
