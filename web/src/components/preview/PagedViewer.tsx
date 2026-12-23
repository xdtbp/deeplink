import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import styles from './FilePreview.module.css'

type Props = {
  sessionId: string
  pages: number
  aspect: number
}

const MIN_SCALE = 0.1
const MAX_SCALE = 4

const clamp = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, value))

const bridgeBase = () =>
  location.protocol === 'https:' ? 'https://bridge.localhost' : 'http://bridge.localhost'

const PreviewPage = memo(function PreviewPage({
  id,
  index,
  aspect,
  renderWidth,
  root,
}: {
  id: string
  index: number
  aspect: number
  renderWidth: number
  root: HTMLDivElement | null
}) {
  const t = useTranslate()
  const holderRef = useRef<HTMLDivElement>(null)
  const [visible, setVisible] = useState(index < 2)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    if (visible) {
      return
    }
    const holder = holderRef.current
    if (!holder) {
      return
    }
    if (typeof IntersectionObserver === 'undefined') {
      setVisible(true)
      return
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true)
          observer.disconnect()
        }
      },
      { root, rootMargin: '700px 0px' }
    )
    observer.observe(holder)
    return () => observer.disconnect()
  }, [root, visible])

  useEffect(() => {
    setFailed(false)
  }, [id, index, renderWidth])

  const src = `${bridgeBase()}/preview/page?id=${encodeURIComponent(id)}&page=${index}&w=${renderWidth}`
  return (
    <div
      ref={holderRef}
      className={styles.page}
      style={aspect > 0 ? { aspectRatio: String(aspect), minHeight: 0 } : undefined}
    >
      {visible && !failed ? (
        <img
          src={src}
          alt={`${t('filePreviewPage')} ${index + 1}`}
          draggable={false}
          decoding="async"
          onError={() => setFailed(true)}
        />
      ) : null}
      {!visible ? <span className={styles.pageLoading} /> : null}
      {failed ? (
        <div className={styles.pageFailed}>
          <span>{t('filePreviewPageFailed')}</span>
        </div>
      ) : null}
    </div>
  )
})

export const PagedViewer = ({ sessionId, pages, aspect }: Props) => {
  const t = useTranslate()
  const viewportRef = useRef<HTMLDivElement>(null)
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null)
  const [viewportWidth, setViewportWidth] = useState(() =>
    Math.max(240, window.innerWidth)
  )
  const [scale, setScale] = useState(1)
  const scaleRef = useRef(1)
  const pinchRef = useRef<{ distance: number; scale: number } | null>(null)
  const pendingScrollRef = useRef<{ x: number; y: number } | null>(null)

  useLayoutEffect(() => {
    const element = viewportRef.current
    if (!element) {
      return
    }
    setViewport(element)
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

  const applyScale = (next: number, focusX?: number, focusY?: number) => {
    const element = viewportRef.current
    const previous = scaleRef.current
    const clamped = clamp(next, MIN_SCALE, MAX_SCALE)
    if (Math.abs(clamped - previous) < 0.001) {
      return
    }
    if (element) {
      const rect = element.getBoundingClientRect()
      const fx = focusX === undefined ? rect.width / 2 : focusX
      const fy = focusY === undefined ? rect.height / 2 : focusY
      const ratio = clamped / previous
      pendingScrollRef.current = {
        x: (element.scrollLeft + fx) * ratio - fx,
        y: (element.scrollTop + fy) * ratio - fy,
      }
    }
    scaleRef.current = clamped
    setScale(clamped)
  }

  useLayoutEffect(() => {
    const element = viewportRef.current
    const pending = pendingScrollRef.current
    if (!element || !pending) {
      return
    }
    pendingScrollRef.current = null
    element.scrollLeft = Math.max(0, pending.x)
    element.scrollTop = Math.max(0, pending.y)
  }, [scale])

  useEffect(() => {
    const element = viewportRef.current
    if (!element) {
      return
    }
    const distanceOf = (touches: TouchList) => {
      const [a, b] = [touches[0], touches[1]]
      return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) || 1
    }
    const onStart = (event: TouchEvent) => {
      if (event.touches.length === 2) {
        event.preventDefault()
        pinchRef.current = { distance: distanceOf(event.touches), scale: scaleRef.current }
      }
    }
    const onMove = (event: TouchEvent) => {
      const pinch = pinchRef.current
      if (event.touches.length === 2 && pinch) {
        event.preventDefault()
        const [a, b] = [event.touches[0], event.touches[1]]
        const rect = element.getBoundingClientRect()
        const next = clamp(pinch.scale * (distanceOf(event.touches) / pinch.distance), MIN_SCALE, MAX_SCALE)
        applyScale(next, (a.clientX + b.clientX) / 2 - rect.left, (a.clientY + b.clientY) / 2 - rect.top)
      }
    }
    const onEnd = (event: TouchEvent) => {
      if (event.touches.length < 2) {
        pinchRef.current = null
      }
    }
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) {
        return
      }
      event.preventDefault()
      const rect = element.getBoundingClientRect()
      const factor = Math.exp(-event.deltaY * 0.002)
      applyScale(scaleRef.current * factor, event.clientX - rect.left, event.clientY - rect.top)
    }
    element.addEventListener('touchstart', onStart, { passive: false })
    element.addEventListener('touchmove', onMove, { passive: false })
    element.addEventListener('touchend', onEnd)
    element.addEventListener('touchcancel', onEnd)
    element.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      element.removeEventListener('touchstart', onStart)
      element.removeEventListener('touchmove', onMove)
      element.removeEventListener('touchend', onEnd)
      element.removeEventListener('touchcancel', onEnd)
      element.removeEventListener('wheel', onWheel)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, pages])

  const baseWidth = Math.max(220, Math.min(viewportWidth - 16, 900))
  const dpr = Math.min(window.devicePixelRatio || 1, 3)
  const renderWidth = clamp(Math.round(baseWidth * dpr * 1.5), 720, 1800)
  const stageWidth = Math.round(baseWidth * scale)

  return (
    <div className={styles.pagesRoot}>
      <div ref={viewportRef} className={styles.pagesViewport}>
        <div className={styles.pagesStage} style={{ width: `${stageWidth}px` }}>
          {Array.from({ length: pages }, (_, index) => (
            <PreviewPage
              key={index}
              id={sessionId}
              index={index}
              aspect={aspect}
              renderWidth={renderWidth}
              root={viewport}
            />
          ))}
        </div>
      </div>
      <div className={styles.zoomBar} onPointerDown={(event) => event.stopPropagation()}>
        <button
          type="button"
          aria-label={t('filePreviewZoomOut')}
          disabled={scale <= MIN_SCALE + 0.001}
          onClick={() => applyScale(scaleRef.current - 0.5)}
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
          onClick={() => applyScale(scaleRef.current + 0.5)}
        >
          +
        </button>
      </div>
    </div>
  )
}
