import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import styles from './FilePreview.module.css'

type Props = {
  sessionId: string
  pages: number
  aspect: number
  vector?: boolean
}

const MIN_SCALE = 0.1
const MAX_SCALE = 4
const RENDER_MAX_WIDTH = 2400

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
  vector,
}: {
  id: string
  index: number
  aspect: number
  renderWidth: number
  root: HTMLDivElement | null
  vector: boolean
}) {
  const t = useTranslate()
  const holderRef = useRef<HTMLDivElement>(null)
  const [visible, setVisible] = useState(index < 2)
  const [failed, setFailed] = useState(false)
  const [svg, setSvg] = useState('')

  useEffect(() => {
    const holder = holderRef.current
    if (!holder) {
      return
    }
    if (typeof IntersectionObserver === 'undefined') {
      setVisible(true)
      return
    }
    // 远离视口的页面卸载 img，释放已解码的大图位图；滚回时再重新挂载（命中浏览器缓存）
    const observer = new IntersectionObserver(
      (entries) => {
        const on = entries.some((entry) => entry.isIntersecting)
        if (on) {
          setFailed(false)
        }
        setVisible(on)
      },
      { root, rootMargin: '1000px 0px' }
    )
    observer.observe(holder)
    return () => observer.disconnect()
  }, [root])

  useEffect(() => {
    setFailed(false)
    setSvg('')
  }, [id, index])

  useEffect(() => {
    setFailed(false)
  }, [renderWidth])

  const baseSrc = `${bridgeBase()}/preview/page?id=${encodeURIComponent(id)}&page=${index}`
  const src = `${baseSrc}&w=${renderWidth}`

  useEffect(() => {
    if (!visible) {
      setSvg('')
    }
  }, [visible])

  useEffect(() => {
    if (!vector || !visible) {
      return
    }
    let cancelled = false
    const controller = new AbortController()
    fetch(baseSrc, { signal: controller.signal, cache: 'force-cache' })
      .then((response) => {
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`)
        }
        return response.text()
      })
      .then((text) => {
        if (!cancelled) {
          setSvg(text)
        }
      })
      .catch(() => {
        if (!cancelled && !controller.signal.aborted) {
          setFailed(true)
        }
      })
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [vector, visible, baseSrc])

  return (
    <div
      ref={holderRef}
      className={styles.page}
      style={aspect > 0 ? { aspectRatio: String(aspect), minHeight: 0 } : undefined}
    >
      {visible && !failed ? (
        vector ? (
          svg ? (
            <div className={styles.pageSvg} dangerouslySetInnerHTML={{ __html: svg }} />
          ) : (
            <span className={styles.pageLoading} />
          )
        ) : (
          <img
            src={src}
            alt={`${t('filePreviewPage')} ${index + 1}`}
            draggable={false}
            decoding="async"
            onError={() => setFailed(true)}
          />
        )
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

export const PagedViewer = ({ sessionId, pages, aspect, vector = false }: Props) => {
  const t = useTranslate()
  const viewportRef = useRef<HTMLDivElement>(null)
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null)
  const [viewportWidth, setViewportWidth] = useState(() =>
    Math.max(240, window.innerWidth)
  )
  const [scale, setScale] = useState(1)
  const scaleRef = useRef(1)
  const pinchRef = useRef<{ distance: number; scale: number; left: number; top: number } | null>(null)
  const pendingScrollRef = useRef<{ x: number; y: number } | null>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const [baseHeight, setBaseHeight] = useState(0)
  const baseWidth = Math.max(220, Math.min(viewportWidth - 16, 900))
  const dpr = Math.min(window.devicePixelRatio || 1, 3)
  const renderWidth = clamp(Math.round(baseWidth * dpr), 720, RENDER_MAX_WIDTH)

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

  useLayoutEffect(() => {
    const element = stageRef.current
    if (!element) {
      return
    }
    const measure = () => {
      const next = element.offsetHeight
      setBaseHeight((prev) => (Math.abs(prev - next) > 0.5 ? next : prev))
    }
    measure()
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure)
      return () => window.removeEventListener('resize', measure)
    }
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [sessionId, pages, aspect, baseWidth])

  const applyScale = (next: number, focusX?: number, focusY?: number) => {
    const element = viewportRef.current
    const previous = scaleRef.current
    const clamped = clamp(next, MIN_SCALE, MAX_SCALE)
    if (Math.abs(clamped - previous) < 0.001) {
      return
    }
    if (element) {
      let fx = focusX
      let fy = focusY
      if (fx === undefined || fy === undefined) {
        const rect = element.getBoundingClientRect()
        fx = fx === undefined ? rect.width / 2 : fx
        fy = fy === undefined ? rect.height / 2 : fy
      }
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
    let pinchRaf = 0
    let pendingPinch: { scale: number; fx: number; fy: number } | null = null
    const flushPinch = () => {
      if (pinchRaf) {
        cancelAnimationFrame(pinchRaf)
        pinchRaf = 0
      }
      const pending = pendingPinch
      pendingPinch = null
      if (pending) {
        applyScale(pending.scale, pending.fx, pending.fy)
      }
    }
    const distanceOf = (touches: TouchList) => {
      const [a, b] = [touches[0], touches[1]]
      return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) || 1
    }
    const onStart = (event: TouchEvent) => {
      if (event.touches.length === 2) {
        event.preventDefault()
        const rect = element.getBoundingClientRect()
        pinchRef.current = {
          distance: distanceOf(event.touches),
          scale: scaleRef.current,
          left: rect.left,
          top: rect.top,
        }
      }
    }
    const onMove = (event: TouchEvent) => {
      const pinch = pinchRef.current
      if (event.touches.length === 2 && pinch) {
        event.preventDefault()
        const [a, b] = [event.touches[0], event.touches[1]]
        const next = clamp(pinch.scale * (distanceOf(event.touches) / pinch.distance), MIN_SCALE, MAX_SCALE)
        pendingPinch = {
          scale: next,
          fx: (a.clientX + b.clientX) / 2 - pinch.left,
          fy: (a.clientY + b.clientY) / 2 - pinch.top,
        }
        if (!pinchRaf) {
          pinchRaf = requestAnimationFrame(() => {
            pinchRaf = 0
            const pending = pendingPinch
            pendingPinch = null
            if (pending) {
              applyScale(pending.scale, pending.fx, pending.fy)
            }
          })
        }
      }
    }
    const onEnd = (event: TouchEvent) => {
      if (event.touches.length < 2) {
        flushPinch()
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
      if (pinchRaf) {
        cancelAnimationFrame(pinchRaf)
      }
      element.removeEventListener('touchstart', onStart)
      element.removeEventListener('touchmove', onMove)
      element.removeEventListener('touchend', onEnd)
      element.removeEventListener('touchcancel', onEnd)
      element.removeEventListener('wheel', onWheel)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, pages])

  const estimatedHeight =
    aspect > 0
      ? pages * (baseWidth / aspect) + Math.max(0, pages - 1) * 12
      : baseHeight
  const unscaledHeight = baseHeight > 0 ? baseHeight : estimatedHeight
  const stageWidth = Math.ceil(baseWidth * scale)
  const stageHeight = Math.ceil(unscaledHeight * scale)

  return (
    <div className={styles.pagesRoot}>
      <div ref={viewportRef} className={styles.pagesViewport}>
        <div
          className={styles.pagesStage}
          style={{ width: `${stageWidth}px`, height: stageHeight > 0 ? `${stageHeight}px` : undefined }}
        >
          <div
            ref={stageRef}
            className={styles.pagesTrack}
            style={{ width: `${baseWidth}px`, transform: `scale(${scale})` }}
          >
            {Array.from({ length: pages }, (_, index) => (
              <PreviewPage
                key={index}
                id={sessionId}
                index={index}
                aspect={aspect}
                renderWidth={renderWidth}
                root={viewport}
                vector={vector}
              />
            ))}
          </div>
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
