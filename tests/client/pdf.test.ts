import test from 'node:test'
import assert from 'node:assert/strict'
import {
  PDFJS_CMAP_URL,
  PDFJS_STANDARD_FONT_URL,
  PDFJS_WASM_URL,
  PDFJS_WORKER_URL,
  PDF_DEFAULT_IMAGE_MAX_LONG_EDGE,
  PDF_DEFAULT_IMAGE_QUALITY,
  PDF_MAX_DEVICE_PIXEL_RATIO,
  PDF_MAX_IMAGE_LONG_EDGE,
  PDF_MAX_IMAGE_PIXELS,
  PDF_MAX_SCALE,
  PDF_MIN_SCALE,
  PdfReadError,
  classifyPdfError,
  clampPdfScale,
  computePdfCanvasMetrics,
  computePdfFitScale,
  computePdfImageScale,
  isPdfCancellation,
  normalizePdfImageMaxLongEdge,
  normalizePdfImageQuality,
  normalizePdfRotation,
  pdfDocumentUrl,
  pdfErrorKeys,
  pdfRenderPixelRatio,
  rotatePdfRotation,
  zoomPdfScale,
} from '../../src/client/pdf'

test('PDF.js asset URLs use the single exact route with query parameters', () => {
  assert.equal(PDFJS_WORKER_URL, '/api/reader.pdfjs?path=worker.mjs')
  assert.equal(PDFJS_CMAP_URL, '/api/reader.pdfjs?path=cmaps/')
  assert.equal(PDFJS_STANDARD_FONT_URL, '/api/reader.pdfjs?path=standard_fonts/')
  assert.equal(PDFJS_WASM_URL, '/api/reader.pdfjs?path=wasm/')
  for (const url of [PDFJS_WORKER_URL, PDFJS_CMAP_URL, PDFJS_STANDARD_FONT_URL, PDFJS_WASM_URL]) {
    assert.equal(url.startsWith('/api/reader.pdfjs?path='), true, url)
    assert.equal(url.includes('/api/reader.pdfjs/'), false, 'must not build sub-paths under the exact route')
  }
  // Asset base URLs PDF.js appends file names to must end with a slash.
  for (const url of [PDFJS_CMAP_URL, PDFJS_STANDARD_FONT_URL, PDFJS_WASM_URL]) assert.equal(url.endsWith('/'), true, url)
  assert.equal(pdfDocumentUrl('book-1'), '/api/reader.pdf?bookId=book-1')
  assert.equal(pdfDocumentUrl('a/b c'), '/api/reader.pdf?bookId=a%2Fb%20c')
})

test('computePdfFitScale fills the available width and handles degenerate inputs', () => {
  assert.ok(Math.abs(computePdfFitScale(800, 600) - 800 / 600) < 1e-9)
  assert.ok(Math.abs(computePdfFitScale(390, 612) - 390 / 612) < 1e-9)
  assert.equal(computePdfFitScale(0, 600), 1)
  assert.equal(computePdfFitScale(800, 0), 1)
  assert.equal(computePdfFitScale(Number.NaN, 600), 1)
  assert.equal(computePdfFitScale(800, Number.POSITIVE_INFINITY), 1)
  // Very wide pages still fit (no 0.25 floor leaking into fit-width).
  assert.ok(Math.abs(computePdfFitScale(300, 4000) - 0.075) < 1e-9)
  // Tiny widths are floored rather than dividing toward zero.
  assert.ok(computePdfFitScale(1, 100000) > 0)
  // Very wide panes are capped at the manual maximum zoom.
  assert.equal(computePdfFitScale(20000, 600), PDF_MAX_SCALE)
})

test('clampPdfScale and zoomPdfScale stay within the zoom bounds', () => {
  assert.equal(clampPdfScale(0.001), PDF_MIN_SCALE)
  assert.equal(clampPdfScale(99), PDF_MAX_SCALE)
  assert.equal(clampPdfScale(Number.NaN), 1)
  assert.equal(clampPdfScale(0), 1)
  assert.equal(clampPdfScale(1.5), 1.5)

  assert.equal(zoomPdfScale(1, 'in'), 1.25)
  assert.equal(zoomPdfScale(1.25, 'out'), 1)
  assert.equal(zoomPdfScale(PDF_MAX_SCALE, 'in'), PDF_MAX_SCALE)
  assert.equal(zoomPdfScale(PDF_MIN_SCALE, 'out'), PDF_MIN_SCALE)
  assert.equal(zoomPdfScale(0.3, 'out'), PDF_MIN_SCALE)
  // A scale below the manual minimum (e.g. ultra-wide fit-width) can still zoom in and out.
  assert.ok(zoomPdfScale(0.02, 'in') > 0.02)
  assert.ok(zoomPdfScale(0.02, 'in') < 0.1)
  assert.equal(zoomPdfScale(0.02, 'out'), 0.02)
  assert.equal(zoomPdfScale(Number.NaN, 'in'), 1)
  assert.equal(zoomPdfScale(-1, 'out'), 1)
  // Repeated zoom-in ends exactly at the maximum.
  let scale = 1
  for (let i = 0; i < 40; i += 1) scale = zoomPdfScale(scale, 'in')
  assert.equal(scale, PDF_MAX_SCALE)
  for (let i = 0; i < 40; i += 1) scale = zoomPdfScale(scale, 'out')
  assert.equal(scale, PDF_MIN_SCALE)
})

test('rotation helpers normalize to 0/90/180/270 and rotate clockwise', () => {
  assert.equal(normalizePdfRotation(0), 0)
  assert.equal(normalizePdfRotation(90), 90)
  assert.equal(normalizePdfRotation(450), 90)
  assert.equal(normalizePdfRotation(-90), 270)
  assert.equal(normalizePdfRotation(720), 0)
  assert.equal(normalizePdfRotation(Number.NaN), 0)
  assert.equal(rotatePdfRotation(0), 90)
  assert.equal(rotatePdfRotation(90), 180)
  assert.equal(rotatePdfRotation(180), 270)
  assert.equal(rotatePdfRotation(270), 0)
  assert.equal(rotatePdfRotation(360), 90)
})

test('pdfRenderPixelRatio caps high-DPI backing stores', () => {
  assert.equal(PDF_MAX_DEVICE_PIXEL_RATIO, 3)
  assert.equal(pdfRenderPixelRatio(1), 1)
  assert.equal(pdfRenderPixelRatio(1.5), 1.5)
  assert.equal(pdfRenderPixelRatio(2), 2)
  assert.equal(pdfRenderPixelRatio(4), 3)
  assert.equal(pdfRenderPixelRatio(0), 1)
  assert.equal(pdfRenderPixelRatio(-2), 1)
  assert.equal(pdfRenderPixelRatio(Number.NaN), 1)
  // No window in Node -> ratio 1.
  assert.equal(pdfRenderPixelRatio(), 1)
})

test('computePdfCanvasMetrics scales CSS and backing-store pixels independently', () => {
  const metrics = computePdfCanvasMetrics(600, 800, 1.5, 2)
  assert.deepEqual(metrics, { cssWidth: 900, cssHeight: 1200, pixelWidth: 1800, pixelHeight: 2400, pixelRatio: 2 })
  const capped = computePdfCanvasMetrics(612, 792, 1, 4)
  assert.equal(capped.pixelRatio, 3)
  assert.equal(capped.cssWidth, 612)
  assert.equal(capped.cssHeight, 792)
  assert.equal(capped.pixelWidth, 1836)
  assert.equal(capped.pixelHeight, 2376)
  // Garbage inputs degrade to a 1×1 CSS page instead of NaN/zero canvas dimensions.
  const degenerate = computePdfCanvasMetrics(0, Number.NaN, 0, 0)
  assert.deepEqual(degenerate, { cssWidth: 1, cssHeight: 1, pixelWidth: 1, pixelHeight: 1, pixelRatio: 1 })
})

test('off-screen page-image sizing honors maxLongEdge with a pixel budget', () => {
  assert.equal(PDF_DEFAULT_IMAGE_MAX_LONG_EDGE, 1600)
  assert.equal(normalizePdfImageMaxLongEdge(undefined), 1600)
  assert.equal(normalizePdfImageMaxLongEdge(Number.NaN), 1600)
  assert.equal(normalizePdfImageMaxLongEdge(10), 64)
  assert.equal(normalizePdfImageMaxLongEdge(1_000_000), PDF_MAX_IMAGE_LONG_EDGE)
  assert.equal(normalizePdfImageMaxLongEdge(1234.6), 1235)

  const portrait = 612
  const portraitHeight = 792
  const landscapeScale = computePdfImageScale(portraitHeight, portrait, 1600)
  assert.ok(Math.abs(landscapeScale - 1600 / 792) < 1e-9)
  assert.equal(Math.round(portraitHeight * landscapeScale), 1600)
  assert.equal(Math.round(portrait * landscapeScale), 1236)
  // Default long edge is 1600.
  assert.equal(computePdfImageScale(612, 792, PDF_DEFAULT_IMAGE_MAX_LONG_EDGE), computePdfImageScale(612, 792, 1600))
  // Smaller requests downscale.
  assert.ok(Math.abs(computePdfImageScale(612, 792, 400) - 400 / 792) < 1e-9)
  // Huge square pages are bounded by the pixel budget instead of the long-edge cap.
  const huge = computePdfImageScale(1000, 1000, PDF_MAX_IMAGE_LONG_EDGE)
  assert.ok(Math.abs(huge - Math.sqrt(PDF_MAX_IMAGE_PIXELS / 1_000_000)) < 1e-9)
  assert.ok(huge * 1000 < PDF_MAX_IMAGE_LONG_EDGE)

  assert.equal(normalizePdfImageQuality(undefined), PDF_DEFAULT_IMAGE_QUALITY)
  assert.equal(normalizePdfImageQuality(Number.NaN), PDF_DEFAULT_IMAGE_QUALITY)
  assert.equal(normalizePdfImageQuality(0.5), 0.5)
  assert.equal(normalizePdfImageQuality(2), 1)
  assert.equal(normalizePdfImageQuality(-1), 0.05)
})

function namedError(name: string, message = ''): Error {
  const error = new Error(message)
  error.name = name
  return error
}

test('classifyPdfError maps PDF.js failures to stable client error codes', () => {
  const encrypted = classifyPdfError(namedError('PasswordException', 'No password given'))
  assert.equal(encrypted.code, 'pdf-encrypted')
  assert.equal(classifyPdfError(new Error('Document requires a password')).code, 'pdf-encrypted')
  assert.equal(classifyPdfError(namedError('InvalidPDFException', 'Invalid PDF structure')).code, 'pdf-invalid')
  assert.equal(classifyPdfError(namedError('MissingPDFException')).code, 'pdf-not-found')
  assert.equal(classifyPdfError(namedError('UnexpectedResponseException')).code, 'pdf-unavailable')
  assert.equal(classifyPdfError(namedError('UnexpectedResponseException', 'Unexpected server response (404) while retrieving PDF')).code, 'pdf-not-found')
  assert.equal(classifyPdfError(namedError('UnexpectedResponseException', 'Unexpected server response (503) while retrieving PDF')).code, 'pdf-unavailable')
  // PDF.js 6 uses ResponseException with explicit status/missing flags.
  const response404 = Object.assign(new Error('Unexpected server response (404) while retrieving PDF'), { name: 'ResponseException', status: 404, missing: true })
  assert.equal(classifyPdfError(response404).code, 'pdf-not-found')
  const response503 = Object.assign(new Error('Unexpected server response (503) while retrieving PDF'), { name: 'ResponseException', status: 503, missing: false })
  const unavailable = classifyPdfError(response503)
  assert.equal(unavailable.code, 'pdf-unavailable')
  assert.match(unavailable.detail ?? '', /503/)
  assert.equal(classifyPdfError(namedError('FormatError', 'bad xref')).code, 'pdf-invalid')
  assert.equal(classifyPdfError(namedError('RenderingCancelledException')).code, 'pdf-cancelled')
  assert.equal(isPdfCancellation(namedError('RenderingCancelledException')), true)
  assert.equal(isPdfCancellation(namedError('AbortException')), true)
  assert.equal(isPdfCancellation(namedError('Error')), false)
  assert.equal(isPdfCancellation(null), false)

  const network = classifyPdfError(new TypeError('Failed to fetch'), 'load')
  assert.equal(network.code, 'pdf-network')
  assert.equal(network.detail, 'Failed to fetch')

  const unknownLoad = classifyPdfError(new Error('boom'), 'load')
  assert.equal(unknownLoad.code, 'pdf-unavailable')
  assert.equal(unknownLoad.detail, 'boom')

  const render = classifyPdfError(new Error('bad operator list'), 'render')
  assert.equal(render.code, 'pdf-render')
  assert.equal(render.detail, 'bad operator list')

  // An already classified error passes through untouched.
  const own = new PdfReadError('pdf-encrypted')
  assert.equal(classifyPdfError(own), own)
  assert.equal(classifyPdfError(undefined).code, 'pdf-unavailable')
})

test('pdfErrorKeys resolves localized copy keys for every code', () => {
  assert.deepEqual(pdfErrorKeys(new PdfReadError('pdf-encrypted')), { titleKey: 'pdf.errorEncryptedTitle', messageKey: 'pdf.errorEncrypted' })
  assert.deepEqual(pdfErrorKeys(new PdfReadError('pdf-invalid')), { titleKey: 'pdf.errorInvalidTitle', messageKey: 'pdf.errorInvalid' })
  assert.deepEqual(pdfErrorKeys(new PdfReadError('pdf-empty')), { titleKey: 'pdf.errorInvalidTitle', messageKey: 'pdf.errorEmpty' })
  assert.deepEqual(pdfErrorKeys(new PdfReadError('pdf-not-found')), { titleKey: 'pdf.errorMissingTitle', messageKey: 'pdf.errorMissing' })
  assert.deepEqual(pdfErrorKeys(new PdfReadError('pdf-network')), { titleKey: 'pdf.errorUnavailableTitle', messageKey: 'pdf.errorNetwork' })
  assert.deepEqual(pdfErrorKeys(new PdfReadError('pdf-render')), { titleKey: 'pdf.errorRenderTitle', messageKey: 'pdf.errorRender' })
  assert.deepEqual(pdfErrorKeys(new PdfReadError('pdf-unavailable')), { titleKey: 'pdf.errorUnavailableTitle', messageKey: 'pdf.errorUnavailable' })
  assert.deepEqual(pdfErrorKeys(new Error('raw')), { titleKey: 'pdf.errorUnavailableTitle', messageKey: 'pdf.errorUnavailable' })
})
