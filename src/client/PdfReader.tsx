/**
 * Single-page fixed-layout PDF viewer.
 *
 * The PDF is rendered page-by-page onto one <canvas> (no continuous scrolling,
 * no text layer, no reflow, no selection/highlighting). The surrounding zoom and
 * rotation toolbar follows the DSH theme; the page itself is drawn on white by
 * PDF.js just like the original document. The current page can also be rendered
 * off-screen as a base64 image through the imperative handle for the AI
 * page-image workflow (step 3).
 */
import * as React from 'react'
import type { PDFDocumentLoadingTask, PDFDocumentProxy, PDFPageProxy, RenderTask } from 'pdfjs-dist'
import type { Translate } from './locales'
import {
  PDF_MAX_SCALE,
  PDF_MIN_SCALE,
  PdfReadError,
  classifyPdfError,
  clampPdfScale,
  computePdfCanvasMetrics,
  computePdfFitScale,
  isPdfCancellation,
  normalizePdfRotation,
  openPdfDocument,
  pdfErrorKeys,
  pdfRenderPixelRatio,
  renderPdfPageImage,
  resolvePdfImagePageIndex,
  rotatePdfRotation,
  zoomPdfScale,
  type PdfPageImageOptions,
  type PdfPageImageResult,
} from './pdf'
import {
  IconAlertCircle,
  IconFitWidth,
  IconMinus,
  IconPlus,
  IconRefresh,
  IconRotate,
  Spinner,
} from './icons'

const h = React.createElement

export interface PdfReaderProps {
  t: Translate
  bookId: string
  /** Zero-based physical page index from the shared ReaderSnapshot. */
  pageIndex: number
  /** Total pages from the shared ReaderSnapshot. */
  pageCount: number
}

/**
 * Imperative surface exposed by <PdfReader>. Step 3 can call
 * `pdfViewerRef.current.renderPageImage(...)` to obtain an off-screen render
 * of the current PDF page without depending on the on-screen canvas size.
 */
export interface PdfReaderHandle {
  /**
   * Render one logical page off-screen at `maxLongEdge` and return base64 image
   * data. Without `pageIndex` this is the currently displayed page; sync passes
   * the next page explicitly before the page turn so that image is sent.
   */
  renderPageImage(options?: PdfPageImageRequestOptions): Promise<PdfPageImageResult>
  /** Currently displayed zero-based page index. */
  readonly pageIndex: number
  /** Re-load the document and re-render the current page (used by error retry). */
  reload(): void
}

/** Off-screen page-image request accepted by the viewer handle. */
export interface PdfPageImageRequestOptions extends PdfPageImageOptions {
  /** Zero-based physical page to render; defaults to the current logical page. */
  pageIndex?: number
}

interface PageGeometry {
  /** `${bookId}:${pageIndex}:${rotation}` the geometry belongs to. */
  key: string
  width: number
  height: number
}

interface PanState {
  pointerId: number
  startX: number
  startY: number
  startLeft: number
  startTop: number
}

function PdfPageSkeleton({ t, label }: { t: Translate; label?: string }): React.ReactElement {
  return (
    <div className="dshr-pdf-skeleton" role="status" aria-live="polite">
      <div className="dshr-pdf-skeleton-sheet" aria-hidden="true">
        <span className="dshr-pdf-skeleton-line" style={{ width: '46%' }} />
        <span className="dshr-pdf-skeleton-line" style={{ width: '92%' }} />
        <span className="dshr-pdf-skeleton-line" style={{ width: '100%' }} />
        <span className="dshr-pdf-skeleton-line" style={{ width: '84%' }} />
        <span className="dshr-pdf-skeleton-gap" />
        <span className="dshr-pdf-skeleton-line" style={{ width: '96%' }} />
        <span className="dshr-pdf-skeleton-line" style={{ width: '76%' }} />
      </div>
      <p className="dshr-pdf-loading-text">
        <Spinner size={14} />
        <span>{label ?? t('pdf.loading')}</span>
      </p>
    </div>
  )
}

function PdfReaderImpl(props: PdfReaderProps, ref: React.ForwardedRef<PdfReaderHandle>): React.ReactElement {
  const { t, bookId, pageIndex, pageCount } = props

  // ---------------------------------------------------------------- document state
  const [doc, setDoc] = React.useState<PDFDocumentProxy | null>(null)
  const [docLoading, setDocLoading] = React.useState(true)
  const [docError, setDocError] = React.useState<PdfReadError | null>(null)
  const [attempt, setAttempt] = React.useState(0)

  // ---------------------------------------------------------------- page + render state
  const [pageInfo, setPageInfo] = React.useState<PageGeometry | null>(null)
  const [renderError, setRenderError] = React.useState<PdfReadError | null>(null)
  const [rendering, setRendering] = React.useState(false)

  // ---------------------------------------------------------------- view state
  const [zoomMode, setZoomMode] = React.useState<'fit-width' | 'custom'>('fit-width')
  const [customScale, setCustomScale] = React.useState(1)
  const [rotation, setRotation] = React.useState(0)
  const [availableWidth, setAvailableWidth] = React.useState(0)
  const [dpr, setDpr] = React.useState(() => pdfRenderPixelRatio())
  const [panning, setPanning] = React.useState(false)

  // ---------------------------------------------------------------- refs
  const viewerRef = React.useRef<HTMLDivElement | null>(null)
  const canvasRef = React.useRef<HTMLCanvasElement | null>(null)
  const loadingTaskRef = React.useRef<PDFDocumentLoadingTask | null>(null)
  const renderTaskRef = React.useRef<RenderTask | null>(null)
  const renderGenRef = React.useRef(0)
  const pageProxyRef = React.useRef<{ key: string; page: PDFPageProxy } | null>(null)
  const docRef = React.useRef<PDFDocumentProxy | null>(null)
  const zoomAnchorRef = React.useRef<{ x: number; y: number } | null>(null)
  const panRef = React.useRef<PanState | null>(null)
  const pageIndexRef = React.useRef(pageIndex)
  const rotationRef = React.useRef(rotation)
  const scaleRef = React.useRef(1)

  docRef.current = doc
  pageIndexRef.current = pageIndex
  rotationRef.current = rotation

  // The fixed-layout scroll container is owned by ReaderApp; find it lazily so the
  // fit-width measurement and pan/zoom anchoring use its real content width.
  const getScroller = React.useCallback((): HTMLDivElement | null => {
    const viewer = viewerRef.current
    if (!viewer) return null
    return viewer.closest<HTMLDivElement>('.dshr-reader-scroll')
  }, [])

  const totalPages = pageCount > 0 ? pageCount : (doc?.numPages ?? 0)
  const currentPage = totalPages > 0 ? Math.max(0, Math.min(pageIndex, totalPages - 1)) : 0
  const pageKey = `${bookId}:${currentPage}:${rotation}`

  // ---------------------------------------------------------------- reset local view on book change
  React.useEffect(() => {
    setZoomMode('fit-width')
    setCustomScale(1)
    setRotation(0)
    zoomAnchorRef.current = null
  }, [bookId])

  // ---------------------------------------------------------------- open / destroy the PDF document
  React.useEffect(() => {
    let cancelled = false
    // Tear down anything still rendering for the previous document first.
    renderGenRef.current += 1
    const pendingRender = renderTaskRef.current
    renderTaskRef.current = null
    if (pendingRender) { try { pendingRender.cancel() } catch { /* already finished */ } }
    pageProxyRef.current = null
    const previousTask = loadingTaskRef.current
    loadingTaskRef.current = null
    if (previousTask) void Promise.resolve(previousTask.destroy()).catch(() => undefined)

    docRef.current = null
    setDoc(null)
    setPageInfo(null)
    setDocError(null)
    setRenderError(null)
    setRendering(false)
    setDocLoading(true)

    ;(async () => {
      try {
        const opened = await openPdfDocument(bookId, {
          onLoadingTask: (task) => {
            if (cancelled) {
              void Promise.resolve(task.destroy()).catch(() => undefined)
              return
            }
            loadingTaskRef.current = task
          },
        })
        if (cancelled) {
          void Promise.resolve(opened.loadingTask.destroy()).catch(() => undefined)
          return
        }
        docRef.current = opened.document
        setDoc(opened.document)
        setDocLoading(false)
      } catch (error) {
        if (cancelled || isPdfCancellation(error)) return
        setDocLoading(false)
        setDocError(classifyPdfError(error, 'load'))
      }
    })()

    return () => {
      cancelled = true
      renderGenRef.current += 1
      const activeRender = renderTaskRef.current
      renderTaskRef.current = null
      if (activeRender) { try { activeRender.cancel() } catch { /* already finished */ } }
      pageProxyRef.current = null
      const currentTask = loadingTaskRef.current
      loadingTaskRef.current = null
      docRef.current = null
      if (currentTask) void Promise.resolve(currentTask.destroy()).catch(() => undefined)
    }
  }, [bookId, attempt])

  // ---------------------------------------------------------------- measure the reading pane (fit width + DPR)
  React.useLayoutEffect(() => {
    const measure = (): void => {
      const scroller = getScroller()
      if (!scroller) return
      const style = window.getComputedStyle(scroller)
      const padLeft = Number.parseFloat(style.paddingLeft) || 0
      const padRight = Number.parseFloat(style.paddingRight) || 0
      // Leave a tiny slack so sub-pixel rounding never creates a horizontal scrollbar in fit-width.
      const width = Math.max(0, scroller.clientWidth - padLeft - padRight - 1)
      setAvailableWidth(prev => (Math.abs(prev - width) < 0.5 ? prev : width))
      const nextDpr = pdfRenderPixelRatio()
      setDpr(prev => (Math.abs(prev - nextDpr) < 0.01 ? prev : nextDpr))
    }
    measure()
    let observer: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(measure)
      const scroller = getScroller()
      if (scroller) observer.observe(scroller)
    }
    window.addEventListener('resize', measure)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [getScroller, bookId])

  // ---------------------------------------------------------------- load the current page's geometry
  React.useEffect(() => {
    if (!doc) return
    let cancelled = false
    pageProxyRef.current = null
    setPageInfo(null)
    setRenderError(null)
    if (totalPages <= 0) {
      setRenderError(new PdfReadError('pdf-empty'))
      return
    }
    if (currentPage >= doc.numPages) {
      setRenderError(new PdfReadError('pdf-invalid', `Page ${currentPage + 1} is outside this document (${doc.numPages} pages)`))
      return
    }
    ;(async () => {
      try {
        const page = await doc.getPage(currentPage + 1)
        if (cancelled) return
        const baseViewport = page.getViewport({ scale: 1, rotation })
        pageProxyRef.current = { key: pageKey, page }
        setPageInfo({ key: pageKey, width: baseViewport.width, height: baseViewport.height })
      } catch (error) {
        if (cancelled || isPdfCancellation(error)) return
        setRenderError(classifyPdfError(error, 'page'))
      }
    })()
    return () => { cancelled = true }
  }, [doc, bookId, currentPage, rotation, pageKey, totalPages])

  // ---------------------------------------------------------------- derived geometry
  const currentInfo = pageInfo !== null && pageInfo.key === pageKey ? pageInfo : null
  const fitScale = currentInfo ? computePdfFitScale(availableWidth, currentInfo.width) : 1
  const effectiveScale = currentInfo && zoomMode === 'fit-width' ? fitScale : customScale
  scaleRef.current = currentInfo ? effectiveScale : customScale
  const metrics = currentInfo ? computePdfCanvasMetrics(currentInfo.width, currentInfo.height, effectiveScale, dpr) : null

  // ---------------------------------------------------------------- render the current page onto the canvas
  React.useEffect(() => {
    if (!doc || !currentInfo) return
    const entry = pageProxyRef.current
    const canvas = canvasRef.current
    if (!entry || entry.key !== pageKey || !canvas) return
    const previous = renderTaskRef.current
    if (previous) { try { previous.cancel() } catch { /* already finished */ } }
    const generation = ++renderGenRef.current
    setRenderError(null)
    setRendering(true)
    const ratio = pdfRenderPixelRatio(dpr)
    const scale = zoomMode === 'fit-width' ? computePdfFitScale(availableWidth, currentInfo.width) : customScale
    let task: RenderTask
    try {
      const viewport = entry.page.getViewport({ scale: scale * ratio, rotation })
      canvas.width = Math.max(1, Math.round(viewport.width))
      canvas.height = Math.max(1, Math.round(viewport.height))
      // Paint the PDF on white just like the original page; the CSS around it stays dark-theme aware.
      canvas.style.backgroundColor = '#ffffff'
      task = entry.page.render({ canvas, viewport, background: '#ffffff' })
    } catch (error) {
      if (generation === renderGenRef.current) {
        setRendering(false)
        setRenderError(classifyPdfError(error, 'render'))
      }
      return
    }
    renderTaskRef.current = task
    task.promise.then(() => {
      if (generation !== renderGenRef.current) return
      renderTaskRef.current = null
      setRendering(false)
    }).catch((error: unknown) => {
      if (generation !== renderGenRef.current || isPdfCancellation(error)) return
      renderTaskRef.current = null
      setRendering(false)
      setRenderError(classifyPdfError(error, 'render'))
    })
    return () => {
      // Invalidate this render before cancelling so its rejection is ignored.
      if (generation === renderGenRef.current) renderGenRef.current += 1
      try { task.cancel() } catch { /* already finished */ }
      if (renderTaskRef.current === task) renderTaskRef.current = null
    }
  }, [doc, pageKey, currentInfo, zoomMode, customScale, availableWidth, dpr, rotation, bookId])

  // ---------------------------------------------------------------- zoom / rotate actions
  const captureZoomAnchor = React.useCallback(() => {
    const scroller = getScroller()
    if (!scroller) return
    zoomAnchorRef.current = {
      x: (scroller.scrollLeft + scroller.clientWidth / 2) / Math.max(1, scroller.scrollWidth),
      y: (scroller.scrollTop + scroller.clientHeight / 2) / Math.max(1, scroller.scrollHeight),
    }
  }, [getScroller])

  // Restore the reading position after a zoom change so the visible page area stays put.
  React.useLayoutEffect(() => {
    const anchor = zoomAnchorRef.current
    if (!anchor) return
    zoomAnchorRef.current = null
    const scroller = getScroller()
    if (!scroller) return
    scroller.scrollLeft = Math.max(0, anchor.x * scroller.scrollWidth - scroller.clientWidth / 2)
    scroller.scrollTop = Math.max(0, anchor.y * scroller.scrollHeight - scroller.clientHeight / 2)
  }, [metrics?.cssWidth, metrics?.cssHeight, zoomMode, customScale, rotation, getScroller])

  const applyCustomZoom = React.useCallback((scale: number, keepCenter: boolean) => {
    const clamped = clampPdfScale(scale)
    if (zoomMode === 'custom' && Math.abs(clamped - customScale) < 0.0005) return
    if (keepCenter) captureZoomAnchor()
    else zoomAnchorRef.current = null
    setZoomMode('custom')
    setCustomScale(clamped)
  }, [captureZoomAnchor, customScale, zoomMode])

  const zoomIn = React.useCallback(() => {
    applyCustomZoom(zoomPdfScale(scaleRef.current, 'in'), true)
  }, [applyCustomZoom])

  const zoomOut = React.useCallback(() => {
    applyCustomZoom(zoomPdfScale(scaleRef.current, 'out'), true)
  }, [applyCustomZoom])

  const resetZoom = React.useCallback(() => {
    applyCustomZoom(1, true)
  }, [applyCustomZoom])

  const fitWidth = React.useCallback(() => {
    zoomAnchorRef.current = null
    setZoomMode('fit-width')
  }, [])

  const rotate = React.useCallback(() => {
    zoomAnchorRef.current = null
    const scroller = getScroller()
    if (scroller) {
      scroller.scrollLeft = 0
      scroller.scrollTop = 0
    }
    setRotation(prev => rotatePdfRotation(prev))
  }, [getScroller])

  const retry = React.useCallback(() => {
    zoomAnchorRef.current = null
    setAttempt(n => n + 1)
  }, [])

  // ---------------------------------------------------------------- drag-to-pan when the page overflows the pane
  const handlePointerDown = React.useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== 'mouse' || event.button !== 0) return
    const scroller = getScroller()
    if (!scroller) return
    if (scroller.scrollWidth <= scroller.clientWidth + 1 && scroller.scrollHeight <= scroller.clientHeight + 1) return
    panRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startLeft: scroller.scrollLeft,
      startTop: scroller.scrollTop,
    }
    try { event.currentTarget.setPointerCapture(event.pointerId) } catch { /* older engines */ }
    setPanning(true)
    event.preventDefault()
  }, [getScroller])

  const handlePointerMove = React.useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    const pan = panRef.current
    if (!pan || pan.pointerId !== event.pointerId) return
    const scroller = getScroller()
    if (!scroller) return
    scroller.scrollLeft = pan.startLeft - (event.clientX - pan.startX)
    scroller.scrollTop = pan.startTop - (event.clientY - pan.startY)
  }, [getScroller])

  const endPan = React.useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    const pan = panRef.current
    if (!pan || pan.pointerId !== event.pointerId) return
    panRef.current = null
    try { event.currentTarget.releasePointerCapture(event.pointerId) } catch { /* already released */ }
    setPanning(false)
  }, [])

  React.useEffect(() => () => {
    // A component unmounting mid-drag must not leave the page responding to a stale pan.
    panRef.current = null
  }, [])

  // ---------------------------------------------------------------- imperative page-image export (step 3 bridge)
  React.useImperativeHandle(ref, () => ({
    get pageIndex() { return pageIndexRef.current },
    reload() { retry() },
    async renderPageImage(options?: PdfPageImageRequestOptions): Promise<PdfPageImageResult> {
      const activeDoc = docRef.current
      if (!activeDoc) throw new PdfReadError('pdf-unavailable', 'PDF 页面尚未就绪，请等待页面加载完成后重试。')
      const targetDoc = activeDoc
      const targetPageIndex = resolvePdfImagePageIndex(options?.pageIndex, pageIndexRef.current, targetDoc.numPages)
      const { pageIndex: _pageIndex, ...renderOptions } = options ?? {}
      const result = await renderPdfPageImage(targetDoc, targetPageIndex, {
        ...renderOptions,
        rotation: rotationRef.current,
      })
      if (docRef.current !== targetDoc) {
        throw new PdfReadError('pdf-unavailable', 'PDF 在生成页面图片期间发生了切换，请重试。')
      }
      return result
    },
  }), [retry])

  // ---------------------------------------------------------------- view helpers
  const ready = Boolean(doc && currentInfo && !docError && !renderError)
  const zoomPercent = Math.max(1, Math.round((currentInfo ? effectiveScale : customScale) * 100))
  const zoomInDisabled = !ready || (currentInfo !== null && effectiveScale >= PDF_MAX_SCALE - 0.0005)
  const zoomOutDisabled = !ready || (currentInfo !== null && effectiveScale <= PDF_MIN_SCALE + 0.0005)
  const error = docError ?? renderError
  const errorCopy = error ? pdfErrorKeys(error) : null
  const pageAlt = t('pdf.pageAlt', { current: currentPage + 1, total: Math.max(1, totalPages) })

  let body: React.ReactNode
  if (error && errorCopy) {
    body = (
      <div className="dshr-pdf-error" role="alert">
        <span className="dshr-pdf-error-glyph" aria-hidden="true"><IconAlertCircle size={26} /></span>
        <h2 className="dshr-state-title">{t(errorCopy.titleKey)}</h2>
        <p className="dshr-pdf-error-message">{t(errorCopy.messageKey)}</p>
        {error.detail ? <p className="dshr-pdf-error-detail">{error.detail}</p> : null}
        <p className="dshr-state-hint">{t('pdf.errorHint')}</p>
        <button type="button" className="dshr-btn dshr-btn--primary" onClick={retry}>
          <IconRefresh size={15} />
          <span>{t('common.retry')}</span>
        </button>
      </div>
    )
  } else if (docLoading || !doc || !currentInfo || !metrics) {
    body = <PdfPageSkeleton t={t} label={doc ? t('pdf.rendering') : t('pdf.loading')} />
  } else {
    body = (
      <div
        className={panning ? 'dshr-pdf-stage is-panning' : 'dshr-pdf-stage'}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={endPan}
        onPointerCancel={endPan}
        onLostPointerCapture={endPan}
      >
        <div
          className="dshr-pdf-page-card"
          data-page-index={currentPage}
          data-rotation={rotation}
          style={{ width: `${metrics.cssWidth}px`, height: `${metrics.cssHeight}px` }}
        >
          <canvas
            ref={canvasRef}
            className="dshr-pdf-canvas"
            role="img"
            aria-label={pageAlt}
            data-page-index={currentPage}
            draggable={false}
          />
          {rendering ? (
            <div className="dshr-pdf-busy" role="status" aria-live="polite">
              <Spinner size={16} />
              <span>{t('pdf.rendering')}</span>
            </div>
          ) : null}
        </div>
      </div>
    )
  }

  return (
    <div
      className="dshr-pdf-viewer"
      ref={viewerRef}
      data-pdf-book={bookId}
      data-page-index={currentPage}
      data-zoom-mode={zoomMode}
      data-rotation={rotation}
      data-zoom-percent={zoomPercent}
    >
      <div className="dshr-pdf-toolbar" role="toolbar" aria-label={t('pdf.toolbarLabel')}>
        <div className="dshr-pdf-toolbar-info">
          <span className="dshr-pdf-badge">PDF</span>
          <span className="dshr-pdf-toolbar-title">{t('pdf.viewerInfo', { current: totalPages > 0 ? currentPage + 1 : 0, total: Math.max(1, totalPages) })}</span>
        </div>
        <div className="dshr-pdf-toolbar-actions">
          <button
            type="button"
            className="dshr-pdf-tool"
            onClick={zoomOut}
            disabled={zoomOutDisabled}
            title={t('pdf.zoomOut')}
            aria-label={t('pdf.zoomOut')}
          >
            <IconMinus size={16} />
          </button>
          <button
            type="button"
            className="dshr-pdf-zoom-value"
            onClick={resetZoom}
            disabled={!ready}
            title={t('pdf.zoomResetTitle')}
            aria-label={`${t('pdf.zoomPercent', { percent: zoomPercent })} 路 ${t('pdf.zoomResetTitle')}`}
          >
            {t('pdf.zoomPercent', { percent: zoomPercent })}
          </button>
          <button
            type="button"
            className="dshr-pdf-tool"
            onClick={zoomIn}
            disabled={zoomInDisabled}
            title={t('pdf.zoomIn')}
            aria-label={t('pdf.zoomIn')}
          >
            <IconPlus size={16} />
          </button>
          <span className="dshr-pdf-toolbar-sep" aria-hidden="true" />
          <button
            type="button"
            className={zoomMode === 'fit-width' ? 'dshr-pdf-tool is-text is-active' : 'dshr-pdf-tool is-text'}
            onClick={fitWidth}
            disabled={!ready}
            aria-pressed={zoomMode === 'fit-width'}
            title={t('pdf.fitWidthTitle')}
          >
            <IconFitWidth size={15} />
            <span>{t('pdf.fitWidth')}</span>
          </button>
          <button
            type="button"
            className="dshr-pdf-tool is-text"
            onClick={rotate}
            disabled={!ready}
            title={t('pdf.rotateTitle')}
            aria-label={t('pdf.rotateTitle')}
          >
            <IconRotate size={15} />
            <span className="dshr-pdf-tool-label">{t('pdf.rotate')}</span>
          </button>
        </div>
      </div>
      {body}
    </div>
  )
}

/** Memoized single-page PDF viewer with an imperative `renderPageImage` handle. */
export const PdfReader = React.memo(React.forwardRef(PdfReaderImpl)) as unknown as
  (props: PdfReaderProps & { ref?: React.Ref<PdfReaderHandle> }) => React.ReactElement

/** Legacy-friendly alias for callers that prefer naming the viewer handle explicitly. */
export type PdfViewerHandle = PdfReaderHandle

export { computePdfCanvasMetrics, computePdfFitScale, normalizePdfRotation, zoomPdfScale }
