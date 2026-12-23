import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import styles from './FilePreview.module.css'

type Props = {
  sessionId: string
  layout: string
  sheets?: string[]
}

const MIN_SCALE = 0.1
const MAX_SCALE = 4
const SHEET_WINDOW = 3

const clamp = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, value))

const bridgeBase = () =>
  location.protocol === 'https:' ? 'https://bridge.localhost' : 'http://bridge.localhost'

type SheetAnim = '' | 'out-left' | 'out-right' | 'in-left' | 'in-right'

export const HtmlViewer = ({ sessionId, layout, sheets }: Props) => {
  const t = useTranslate()
  const rootRef = useRef<HTMLDivElement>(null)
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const [viewportWidth, setViewportWidth] = useState(() => Math.max(240, window.innerWidth))
  const [html, setHtml] = useState('')
  const [blobUrl, setBlobUrl] = useState('')
  const [scale, setScale] = useState(1)
  const [sheetIndex, setSheetIndex] = useState(0)
  const [sheetStart, setSheetStart] = useState(0)
  const [sheetAnim, setSheetAnim] = useState<SheetAnim>('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const scaleRef = useRef(1)
  const loadedUrlRef = useRef('')
  const cleanupDocRef = useRef<(() => void) | null>(null)
  const sheetSwitchTimer = useRef(0)
  const sheetLoadTimer = useRef(0)
  const sheetBusyRef = useRef(false)
  const swipeRef = useRef<{ x: number; y: number } | null>(null)

  const sheetNames = sheets && sheets.length > 0 ? sheets : []
  const maxSheetStart = Math.max(0, sheetNames.length - SHEET_WINDOW)
  const visibleSheetStart = clamp(sheetStart, 0, maxSheetStart)
  const layoutWidth = Math.max(240, Math.min(viewportWidth - 16, layout === 'slides' ? 1200 : 900))

  useEffect(() => {
    const element = rootRef.current
    if (!element) {
      return
    }
    const measure = () => setViewportWidth(element.clientWidth || window.innerWidth)
    measure()
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure)
      return () => window.removeEventListener('resize', measure)
    }
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    setSheetIndex(0)
    setSheetStart(0)
    setSheetAnim('')
    sheetBusyRef.current = false
  }, [sessionId, layout])

  useEffect(() => {
    const controller = new AbortController()
    let cancelled = false
    setLoading(true)
    setError('')
    setHtml('')
    setBlobUrl('')
    loadedUrlRef.current = ''
    if (layout !== 'sheet') {
      setScale(1)
      scaleRef.current = 1
    }
    const sheetParam = layout === 'sheet' ? `&sheet=${sheetIndex}` : ''
    fetch(
      `${bridgeBase()}/preview/doc?id=${encodeURIComponent(sessionId)}&w=${layoutWidth}${sheetParam}`,
      { signal: controller.signal, cache: 'no-store' }
    )
      .then(async (response) => {
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`)
        }
        const text = await response.text()
        if (cancelled) {
          return
        }
        setHtml(text)
      })
      .catch(() => {
        if (cancelled || controller.signal.aborted) {
          return
        }
        setError(t('filePreviewFailed'))
        setLoading(false)
        sheetBusyRef.current = false
        setSheetAnim('')
      })
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [sessionId, layoutWidth, sheetIndex, layout, t])

  useEffect(() => {
    if (!html) {
      return
    }
    const url = URL.createObjectURL(new Blob([html], { type: 'text/html;charset=utf-8' }))
    setBlobUrl(url)
    return () => {
      URL.revokeObjectURL(url)
    }
  }, [html])

  useEffect(
    () => () => {
      window.clearTimeout(sheetSwitchTimer.current)
      window.clearTimeout(sheetLoadTimer.current)
      cleanupDocRef.current?.()
      cleanupDocRef.current = null
    },
    []
  )

  const applyDocFrame = (iframe: HTMLIFrameElement, doc: Document, nextScale: number) => {
    const win = doc.defaultView
    const innerW = win?.innerWidth || iframe.clientWidth
    try {
      doc.body.style.maxWidth = 'none'
      doc.body.style.boxSizing = 'border-box'
      doc.body.style.zoom = String(nextScale)
      doc.body.style.marginTop = '0px'
      doc.body.style.marginBottom = '0px'
      doc.body.style.paddingBottom = '64px'
      if (layout === 'sheet') {
        doc.body.style.width = `${innerW}px`
        doc.body.style.marginLeft = '0px'
        doc.body.style.marginRight = '0px'
      } else {
        const contentWidth = Math.max(240, Math.min(innerW - 16, 900))
        doc.body.style.width = `${contentWidth}px`
        const layoutViewportWidth = innerW / nextScale
        const side = Math.max(0, (layoutViewportWidth - contentWidth) / 2)
        doc.body.style.marginLeft = `${side}px`
        doc.body.style.marginRight = `${side}px`
      }
      doc.documentElement.style.overscrollBehavior = 'contain'
      doc.body.style.overscrollBehavior = 'contain'
    } catch {
      // ignore
    }
  }

  const applySlidesFrame = (iframe: HTMLIFrameElement, doc: Document, zoom: number) => {
    const win = doc.defaultView
    const slides = Array.from(doc.querySelectorAll<HTMLElement>('.slide'))
    if (!win || slides.length === 0) {
      return
    }
    const innerW = win.innerWidth || iframe.clientWidth
    const innerH = win.innerHeight || iframe.clientHeight
    const first = slides[0]
    const sw = first.offsetWidth || 1280
    const sh = first.offsetHeight || 720
    if (sw <= 0 || sh <= 0) {
      return
    }
    const fitBase = Math.min((innerW - 16) / sw, (innerH - 16) / sh)
    const slideScale = Math.max(0.01, fitBase * zoom)
    const visualW = sw * slideScale
    const visualH = sh * slideScale
    const bodyW = Math.max(innerW, visualW)
    try {
      doc.body.style.width = `${bodyW}px`
      doc.body.style.maxWidth = 'none'
      doc.body.style.margin = '0'
      doc.body.style.paddingBottom = '0px'
      doc.body.style.boxSizing = 'border-box'
      doc.body.style.zoom = '1'
      doc.body.style.overscrollBehavior = 'contain'
      doc.documentElement.style.overscrollBehavior = 'contain'
      for (const slide of slides) {
        const section = slide.closest<HTMLElement>('.ds-doc-part')
        if (section) {
          section.style.position = 'relative'
          section.style.height = `${visualH}px`
          section.style.width = '100%'
          section.style.margin = '0 0 14px'
          section.style.padding = '0'
          section.style.overflow = 'hidden'
        }
        slide.style.position = 'absolute'
        slide.style.left = '50%'
        slide.style.top = '0'
        slide.style.margin = '0'
        slide.style.transformOrigin = 'top center'
        slide.style.transform = `translateX(-50%) scale(${slideScale})`
      }
    } catch {
      // ignore
    }
  }

  const applyFrame = (iframe: HTMLIFrameElement, doc: Document, nextScale: number) => {
    if (layout === 'slides') {
      applySlidesFrame(iframe, doc, nextScale)
    } else {
      applyDocFrame(iframe, doc, nextScale)
    }
  }

  const applyScale = (next: number, focusX?: number, focusY?: number) => {
    const clamped = clamp(next, MIN_SCALE, MAX_SCALE)
    if (Math.abs(clamped - scaleRef.current) < 0.001) {
      return
    }
    const iframe = iframeRef.current
    const doc = iframe?.contentDocument
    const win = iframe?.contentWindow
    const previous = scaleRef.current
    if (iframe && win && doc?.body) {
      const innerW = win.innerWidth || iframe.clientWidth
      const innerH = win.innerHeight || iframe.clientHeight
      const fx = focusX === undefined ? innerW / 2 : focusX
      const fy = focusY === undefined ? innerH / 2 : focusY
      const oldX = win.scrollX
      const oldY = win.scrollY
      const ratio = clamped / previous
      applyFrame(iframe, doc, clamped)
      const nextX = Math.max(0, (oldX + fx) * ratio - fx)
      const nextY = Math.max(0, (oldY + fy) * ratio - fy)
      requestAnimationFrame(() => {
        try {
          win.scrollTo(nextX, nextY)
        } catch {
          // ignore
        }
      })
    }
    scaleRef.current = clamped
    setScale(clamped)
  }

  const handleFrameLoad = () => {
    const iframe = iframeRef.current
    const doc = iframe?.contentDocument
    const win = iframe?.contentWindow
    if (!iframe || !doc || !win) {
      return
    }
    if (loadedUrlRef.current === blobUrl) {
      return
    }
    loadedUrlRef.current = blobUrl

    cleanupDocRef.current?.()
    applyFrame(iframe, doc, scaleRef.current)
    try {
      win.scrollTo(0, 0)
    } catch {
      // ignore
    }
    setLoading(false)

    if (sheetBusyRef.current) {
      window.clearTimeout(sheetLoadTimer.current)
      sheetLoadTimer.current = window.setTimeout(() => {
        sheetBusyRef.current = false
        setSheetAnim('')
      }, 240)
    }

    const cleanups: (() => void)[] = []
    const onResize = () => applyFrame(iframe, doc, scaleRef.current)
    win.addEventListener('resize', onResize)
    cleanups.push(() => win.removeEventListener('resize', onResize))

    const distanceOf = (touches: TouchList) => {
      const [a, b] = [touches[0], touches[1]]
      return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) || 1
    }
    let pinch: { distance: number; scale: number } | null = null
    const onTouchStart = (event: TouchEvent) => {
      if (event.touches.length === 2) {
        event.preventDefault()
        pinch = { distance: distanceOf(event.touches), scale: scaleRef.current }
      }
    }
    const onTouchMove = (event: TouchEvent) => {
      if (event.touches.length === 2 && pinch) {
        event.preventDefault()
        const [a, b] = [event.touches[0], event.touches[1]]
        const midX = (a.clientX + b.clientX) / 2
        const midY = (a.clientY + b.clientY) / 2
        const next = clamp(pinch.scale * (distanceOf(event.touches) / pinch.distance), MIN_SCALE, MAX_SCALE)
        applyScale(next, midX, midY)
      }
    }
    const onTouchEnd = (event: TouchEvent) => {
      if (event.touches.length < 2) {
        pinch = null
      }
    }
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) {
        return
      }
      event.preventDefault()
      const factor = Math.exp(-event.deltaY * 0.002)
      applyScale(scaleRef.current * factor, event.clientX, event.clientY)
    }
    doc.addEventListener('touchstart', onTouchStart, { passive: false })
    doc.addEventListener('touchmove', onTouchMove, { passive: false })
    doc.addEventListener('touchend', onTouchEnd)
    doc.addEventListener('touchcancel', onTouchEnd)
    doc.addEventListener('wheel', onWheel, { passive: false })
    cleanups.push(() => {
      doc.removeEventListener('touchstart', onTouchStart)
      doc.removeEventListener('touchmove', onTouchMove)
      doc.removeEventListener('touchend', onTouchEnd)
      doc.removeEventListener('touchcancel', onTouchEnd)
      doc.removeEventListener('wheel', onWheel)
    })
    cleanupDocRef.current = () => {
      for (const fn of cleanups) {
        fn()
      }
    }
  }

  useLayoutEffect(() => {
    const iframe = iframeRef.current
    const doc = iframe?.contentDocument
    if (!iframe || !doc?.body) {
      return
    }
    applyFrame(iframe, doc, scaleRef.current)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layoutWidth, blobUrl])

  useEffect(
    () => () => {
      cleanupDocRef.current?.()
      cleanupDocRef.current = null
    },
    [sessionId, layoutWidth]
  )

  const shiftSheetWindow = (delta: number) => {
    setSheetStart((prev) => clamp(prev + delta, 0, maxSheetStart))
  }

  const selectSheet = (index: number) => {
    if (index === sheetIndex || sheetBusyRef.current) {
      return
    }
    const direction = index > sheetIndex ? 1 : -1
    setSheetStart((prev) => {
      let next = prev
      if (index < prev) {
        next = index
      } else if (index >= prev + SHEET_WINDOW) {
        next = index - SHEET_WINDOW + 1
      }
      return clamp(next, 0, maxSheetStart)
    })
    sheetBusyRef.current = true
    setSheetAnim(direction > 0 ? 'out-left' : 'out-right')
    window.clearTimeout(sheetSwitchTimer.current)
    window.clearTimeout(sheetLoadTimer.current)
    sheetSwitchTimer.current = window.setTimeout(() => {
      setSheetIndex(index)
      setSheetAnim(direction > 0 ? 'in-right' : 'in-left')
    }, 150)
  }

  const onTabSwipeStart = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'mouse' && event.button !== 0) {
      return
    }
    swipeRef.current = { x: event.clientX, y: event.clientY }
  }

  const onTabSwipeEnd = (event: React.PointerEvent<HTMLDivElement>) => {
    const start = swipeRef.current
    swipeRef.current = null
    if (!start) {
      return
    }
    const dx = event.clientX - start.x
    const dy = event.clientY - start.y
    if (Math.abs(dx) > 30 && Math.abs(dx) > Math.abs(dy) * 1.4) {
      shiftSheetWindow(dx < 0 ? 1 : -1)
    }
  }

  const animClass =
    sheetAnim === 'out-left'
      ? styles.sheetOutLeft
      : sheetAnim === 'out-right'
        ? styles.sheetOutRight
        : sheetAnim === 'in-left'
          ? styles.sheetInLeft
          : sheetAnim === 'in-right'
            ? styles.sheetInRight
            : ''

  return (
    <div ref={rootRef} className={styles.htmlRoot}>
      {blobUrl ? (
        <iframe
          ref={iframeRef}
          className={`${styles.htmlFrame} ${animClass}`}
          title={t('filePreviewPage')}
          sandbox="allow-same-origin"
          src={blobUrl}
          data-layout={layout}
          onLoad={handleFrameLoad}
        />
      ) : null}
      {loading && !error ? (
        <div className={styles.htmlOverlay}>
          <span className={styles.spinner} />
        </div>
      ) : null}
      {error ? (
        <div className={styles.htmlOverlay}>
          <span>{error}</span>
        </div>
      ) : null}
      {layout === 'sheet' && sheetNames.length > 0 ? (
        <div
          className={styles.sheetTabs}
          role="tablist"
          onPointerDown={onTabSwipeStart}
          onPointerUp={onTabSwipeEnd}
          onPointerCancel={() => {
            swipeRef.current = null
          }}
          onWheel={(event) => {
            if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
              event.preventDefault()
              shiftSheetWindow(event.deltaX > 0 ? 1 : -1)
            }
          }}
        >
          <div
            className={styles.sheetTrack}
            style={{ transform: `translateX(-${(visibleSheetStart * 100) / SHEET_WINDOW}%)` }}
          >
            {sheetNames.map((name, index) => (
              <button
                key={`${name}-${index}`}
                type="button"
                role="tab"
                aria-selected={index === sheetIndex}
                className={
                  index === sheetIndex
                    ? `${styles.sheetTab} ${styles.sheetTabActive}`
                    : styles.sheetTab
                }
                title={name}
                onClick={() => selectSheet(index)}
              >
                {name}
              </button>
            ))}
          </div>
        </div>
      ) : null}
      <div className={styles.zoomBar}>
        <button
          type="button"
          aria-label={t('filePreviewZoomOut')}
          disabled={scale <= MIN_SCALE + 0.001}
          onClick={() => applyScale(scaleRef.current - 0.25)}
        >
          −
        </button>
        <button
          type="button"
          className={styles.zoomValue}
          aria-label={t('filePreviewResetZoom')}
          onClick={() => applyScale(1)}
        >
          {Math.round(scale * 100)}%
        </button>
        <button
          type="button"
          aria-label={t('filePreviewZoomIn')}
          disabled={scale >= MAX_SCALE - 0.001}
          onClick={() => applyScale(scaleRef.current + 0.25)}
        >
          +
        </button>
      </div>
    </div>
  )
}
