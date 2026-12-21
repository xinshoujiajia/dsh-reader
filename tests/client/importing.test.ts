import test from 'node:test'
import assert from 'node:assert/strict'
import { READER_LIMITS } from '../../src/shared/contracts'
import { arrayBufferToBase64, collectImportableFiles, importRejectKey } from '../../src/client/importing'

test('importRejectKey accepts EPUB and Markdown files within the 64 MB limit', () => {
  assert.equal(READER_LIMITS.maxImportBytes, 64 * 1024 * 1024)
  for (const name of ['book.epub', 'BOOK.EPUB', 'notes.md', 'README.markdown', '  spaced.Md  ', '中文书名.epub']) {
    assert.equal(importRejectKey(name, 1024), null, name)
  }
  assert.equal(importRejectKey('exact.epub', READER_LIMITS.maxImportBytes), null)
  assert.equal(importRejectKey('empty.md', 0), null)
})

test('importRejectKey rejects unsupported types and oversized files with localizable keys', () => {
  assert.equal(importRejectKey('cover.jpg', 10), 'error.importType')
  assert.equal(importRejectKey('book.pdf', 10), 'error.importType')
  assert.equal(importRejectKey('epub', 10), 'error.importType')
  assert.equal(importRejectKey('book.txt', 10), 'error.importType')
  assert.equal(importRejectKey('huge.epub', READER_LIMITS.maxImportBytes + 1), 'error.importTooLarge')
  assert.equal(importRejectKey('huge.md', READER_LIMITS.maxImportBytes + 1), 'error.importTooLarge')
  assert.equal(importRejectKey('huge.pdf', READER_LIMITS.maxImportBytes + 1), 'error.importType')
  assert.equal(importRejectKey('nan.md', Number.NaN), 'error.importTooLarge')
  assert.equal(importRejectKey('small.epub', 101, 100), 'error.importTooLarge')
  assert.equal(importRejectKey('small.epub', 100, 100), null)
})

test('arrayBufferToBase64 round-trips small buffers', () => {
  const bytes = new Uint8Array([0x68, 0x69, 0x21, 0x00, 0xff, 0x80, 0x7f])
  const encoded = arrayBufferToBase64(bytes.buffer)
  assert.equal(encoded, Buffer.from(bytes).toString('base64'))
  assert.equal(encoded, 'aGkhAP+Afw==')
  assert.deepEqual([...Buffer.from(encoded, 'base64')], [...bytes])
  assert.equal(arrayBufferToBase64(new ArrayBuffer(0)), '')
})

test('arrayBufferToBase64 handles multi-chunk binary data without call-stack overflow', () => {
  const length = 100_003
  const bytes = new Uint8Array(length)
  for (let i = 0; i < length; i += 1) bytes[i] = (i * 31 + (i >> 8) * 17) & 0xff
  const encoded = arrayBufferToBase64(bytes.buffer)
  assert.equal(encoded, Buffer.from(bytes).toString('base64'))
  const decoded = Buffer.from(encoded, 'base64')
  assert.equal(decoded.length, length)
  assert.equal(decoded[0], bytes[0])
  assert.equal(decoded[32767], bytes[32767])
  assert.equal(decoded[32768], bytes[32768])
  assert.equal(decoded[length - 1], bytes[length - 1])
})

test('arrayBufferToBase64 respects byteOffset/length of typed-array views', () => {
  const backing = new Uint8Array([1, 2, 3, 4, 5, 6])
  const view = backing.subarray(1, 5)
  assert.equal(arrayBufferToBase64(view), Buffer.from([2, 3, 4, 5]).toString('base64'))
  const dataView = new DataView(backing.buffer, 2, 3)
  assert.equal(arrayBufferToBase64(dataView), Buffer.from([3, 4, 5]).toString('base64'))
})

test('collectImportableFiles keeps only entries with a string file name', () => {
  const files = [{ name: 'a.epub' }, null, { name: 'b.md' }, undefined, { name: 42 }, { name: 'c.markdown' }]
  const collected = collectImportableFiles(files as unknown as ArrayLike<File>)
  assert.deepEqual(collected.map(file => file.name), ['a.epub', 'b.md', 'c.markdown'])
  assert.deepEqual(collectImportableFiles(null), [])
  assert.deepEqual(collectImportableFiles(undefined), [])
  assert.deepEqual(collectImportableFiles([]), [])
})
