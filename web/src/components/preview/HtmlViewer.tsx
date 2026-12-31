import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { useTheme } from '../../app/theme.js'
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

type DocMetrics = {
  baseW: number
  baseH: number
  innerW: number
  innerH: number
  contentW: number
  mode: 'doc' | 'sheet'
}

type SlideMetrics = {
  slides: HTMLElement[]
  sections: (HTMLElement | null)[]
  sw: number
  sh: number
}

const emptyDocMetrics = (): DocMetrics => ({
  baseW: 0,
  baseH: 0,
  innerW: 0,
  innerH: 0,
  contentW: 0,
  mode: 'doc',
})

const DARK_BG = '#1b1b1c'
const DARK_TEXT = '#e8e8ea'

/** 预览文档内部禁用浏览器 pinch-zoom，双指缩放只交给预览层自己的手势处理 */
const ensurePreviewTouchStyle = (doc: Document) => {
  if (doc.getElementById('ds-preview-touch-style')) {
    return
  }
  const style = doc.createElement('style')
  style.id = 'ds-preview-touch-style'
  style.textContent =
    'html,body{touch-action:pan-x pan-y!important;overscroll-behavior:contain!important;}' +
    '*{touch-action:pan-x pan-y!important;}'
  ;(doc.head || doc.documentElement).appendChild(style)
}

const ensurePreviewThemeStyle = (doc: Document): HTMLStyleElement => {
  let style = doc.getElementById('ds-preview-theme-style') as HTMLStyleElement | null
  if (!style) {
    style = doc.createElement('style')
    style.id = 'ds-preview-theme-style'
    ;(doc.head || doc.documentElement).appendChild(style)
  }
  return style
}

/** 深色模式：PPT 只把幻灯片之外的画布变深，电子书连正文背景文字一起切换；表格保持白底。 */
const applyIframeTheme = (doc: Document, layout: string, dark: boolean) => {
  const style = ensurePreviewThemeStyle(doc)
  if (layout === 'slides') {
    const bg = dark ? DARK_BG : '#ffffff'
    doc.documentElement.style.background = bg
    doc.body.style.background = bg
    style.textContent = dark ? `.slide{background:#fff !important}` : ''
    return
  }
  if (layout === 'epub' || layout === 'doc') {
    const bg = dark ? DARK_BG : '#ffffff'
    doc.documentElement.style.background = bg
    doc.body.style.background = bg
    style.textContent = dark
      ? `html,body{background:${DARK_BG} !important;color:${DARK_TEXT} !important;}
#ds-zoom-root,#ds-zoom-root *{color:${DARK_TEXT} !important;}
#ds-zoom-root a,#ds-zoom-root a *{color:#8ab4ff !important;}
#ds-zoom-root .ds-doc-part,#ds-zoom-root section,#ds-zoom-root article,#ds-zoom-root div,#ds-zoom-root p,#ds-zoom-root span,#ds-zoom-root li,#ds-zoom-root blockquote,#ds-zoom-root table,#ds-zoom-root td,#ds-zoom-root th,#ds-zoom-root pre,#ds-zoom-root code{background-color:transparent !important;}`
      : ''
  }
}

export const HtmlViewer = ({ sessionId, layout, sheets }: Props) => {
  const t = useTranslate()
  const theme = useTheme()
  const dark = theme === 'dark'
  const rootRef = useRef<HTMLDivElement>(null)
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const [viewportWidth, setViewportWidth] = useState(() => Math.max(240, window.innerWidth))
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
  const zoomRootRef = useRef<HTMLElement | null>(null)
  const zoomStageRef = useRef<HTMLElement | null>(null)
  const sheetZoomRootRef = useRef<HTMLElement | null>(null)
  const sheetZoomStageRef = useRef<HTMLElement | null>(null)
  const docMetricsRef = useRef<DocMetrics>(emptyDocMetrics())
  const slideMetricsRef = useRef<SlideMetrics | null>(null)
  const frameObserverRef = useRef<ResizeObserver | null>(null)
  const sheetMetricsRef = useRef({ baseW: 0, baseH: 0, innerW: 0 })
  const docMeasureRafRef = useRef(0)

  const sheetNames = sheets && sheets.length > 0 ? sheets : []
  const maxSheetStart = Math.max(0, sheetNames.length - SHEET_WINDOW)
  const visibleSheetStart = clamp(sheetStart, 0, maxSheetStart)
  const layoutWidth = Math.max(240, Math.min(viewportWidth - 16, layout === 'slides' ? 1200 : 900))

  const cleanupFrame = useCallback(() => {
    cleanupDocRef.current?.()
    cleanupDocRef.current = null
    frameObserverRef.current?.disconnect()
    frameObserverRef.current = null
    if (docMeasureRafRef.current) {
      cancelAnimationFrame(docMeasureRafRef.current)
      docMeasureRafRef.current = 0
    }
    zoomRootRef.current = null
    zoomStageRef.current = null
    sheetZoomRootRef.current = null
    sheetZoomStageRef.current = null
    slideMetricsRef.current = null
    sheetMetricsRef.current = { baseW: 0, baseH: 0, innerW: 0 }
    docMetricsRef.current = emptyDocMetrics()
  }, [])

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
    let createdUrl = ''
    setLoading(true)
    setError('')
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
        createdUrl = URL.createObjectURL(new Blob([text], { type: 'text/html;charset=utf-8' }))
        setBlobUrl(createdUrl)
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
      if (createdUrl) {
        URL.revokeObjectURL(createdUrl)
      }
    }
  }, [sessionId, layoutWidth, sheetIndex, layout, t])

  useEffect(
    () => () => {
      window.clearTimeout(sheetSwitchTimer.current)
      window.clearTimeout(sheetLoadTimer.current)
      cleanupFrame()
    },
    [cleanupFrame]
  )

  useEffect(() => {
    const doc = iframeRef.current?.contentDocument
    if (!doc?.body) {
      return
    }
    applyIframeTheme(doc, layout, dark)
  }, [dark, layout, blobUrl])

  const applyDocTransform = useCallback((nextScale: number) => {
    const root = zoomRootRef.current
    const stage = zoomStageRef.current
    const metrics = docMetricsRef.current
    if (!root || !stage || metrics.baseW <= 0) {
      return
    }
    root.style.transform = `scale(${nextScale})`
    stage.style.width = `${Math.ceil(metrics.baseW * nextScale)}px`
    stage.style.height = `${Math.ceil(metrics.baseH * nextScale) + 64}px`
  }, [])

  const measureDocFrame = useCallback(() => {
    const root = zoomRootRef.current
    const stage = zoomStageRef.current
    const win = iframeRef.current?.contentWindow
    const iframe = iframeRef.current
    if (!root || !stage || !win || !iframe) {
      return
    }
    const innerW = win.innerWidth || iframe.clientWidth || Math.max(240, window.innerWidth)
    const innerH = win.innerHeight || iframe.clientHeight || window.innerHeight
    const mode: DocMetrics['mode'] = layout === 'sheet' ? 'sheet' : 'doc'
    const contentW = Math.max(240, Math.min(innerW - 16, 900))
    if (mode === 'sheet') {
      root.style.width = `${innerW}px`
      stage.style.margin = '0'
    } else {
      root.style.width = `${contentW}px`
      stage.style.margin = '0 auto'
    }
    const baseW = mode === 'sheet' ? Math.max(innerW, root.scrollWidth) : contentW
    const baseH = Math.max(1, root.scrollHeight || root.offsetHeight)
    docMetricsRef.current = { baseW, baseH, innerW, innerH, contentW, mode }
    applyDocTransform(scaleRef.current)
  }, [applyDocTransform, layout])

  const scheduleMeasureDoc = useCallback(() => {
    if (docMeasureRafRef.current) {
      return
    }
    docMeasureRafRef.current = requestAnimationFrame(() => {
      docMeasureRafRef.current = 0
      measureDocFrame()
    })
  }, [measureDocFrame])

  const applySlidesFrame = useCallback((nextScale: number) => {
    const metrics = slideMetricsRef.current
    const iframe = iframeRef.current
    const doc = iframe?.contentDocument
    const win = iframe?.contentWindow
    if (!metrics || !doc?.body || !win || !iframe || metrics.slides.length === 0) {
      return
    }
    const innerW = win.innerWidth || iframe.clientWidth
    const innerH = win.innerHeight || iframe.clientHeight
    const { slides, sections, sw, sh } = metrics
    if (sw <= 0 || sh <= 0) {
      return
    }
    const fitBase = Math.min((innerW - 16) / sw, (innerH - 16) / sh)
    const slideScale = Math.max(0.01, fitBase * nextScale)
    const visualW = sw * slideScale
    const visualH = sh * slideScale
    const bodyW = Math.max(innerW, visualW)
    const body = doc.body
    body.style.width = `${bodyW}px`
    body.style.maxWidth = 'none'
    body.style.margin = '0'
    body.style.paddingBottom = '0px'
    body.style.boxSizing = 'border-box'
    body.style.zoom = '1'
    body.style.overscrollBehavior = 'contain'
    for (let i = 0; i < slides.length; i += 1) {
      const slide = slides[i]
      const section = sections[i]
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
  }, [])

  const applySheetFrame = useCallback((nextScale: number) => {
    const iframe = iframeRef.current
    const doc = iframe?.contentDocument
    const win = iframe?.contentWindow
    const root = sheetZoomRootRef.current
    const stage = sheetZoomStageRef.current
    if (!iframe || !doc?.body || !win || !root || !stage) {
      return
    }
    const innerW = win.innerWidth || iframe.clientWidth || Math.max(240, window.innerWidth)
    doc.documentElement.style.overflow = 'auto'
    doc.documentElement.style.overscrollBehavior = 'contain'
    const body = doc.body
    body.style.maxWidth = 'none'
    body.style.boxSizing = 'border-box'
    body.style.width = 'auto'
    body.style.margin = '0'
    body.style.padding = '0'
    body.style.zoom = '1'
    body.style.overscrollBehavior = 'contain'
    root.style.width = `${innerW}px`
    const metrics = sheetMetricsRef.current
    if (metrics.baseW <= 0 || metrics.baseH <= 0 || metrics.innerW !== innerW) {
      metrics.innerW = innerW
      metrics.baseW = Math.max(innerW, root.scrollWidth)
      metrics.baseH = Math.max(1, root.scrollHeight || root.offsetHeight)
    }
    // 用 GPU 合成 transform 代替 body.zoom 的全量重排；缩放时不再重复读取布局尺寸
    root.style.transform = `scale(${nextScale})`
    stage.style.width = `${Math.ceil(metrics.baseW * nextScale)}px`
    stage.style.height = `${Math.ceil(metrics.baseH * nextScale) + 64}px`
    // 通知虚拟滚动表格重算表头位置与可见区域
    try {
      ;(win as unknown as { __dsSheetScale?: (s: number) => void }).__dsSheetScale?.(nextScale)
    } catch {
      // ignore
    }
  }, [])

  const applyFrame = useCallback(
    (nextScale: number) => {
      if (layout === 'slides') {
        applySlidesFrame(nextScale)
      } else if (layout === 'sheet') {
        applySheetFrame(nextScale)
      } else {
        applyDocTransform(nextScale)
      }
    },
    [applyDocTransform, applySheetFrame, applySlidesFrame, layout]
  )

  const applyScale = useCallback(
    (next: number, focusX?: number, focusY?: number) => {
      const clamped = clamp(next, MIN_SCALE, MAX_SCALE)
      if (Math.abs(clamped - scaleRef.current) < 0.001) {
        return
      }
      const iframe = iframeRef.current
      const win = iframe?.contentWindow
      const previous = scaleRef.current
      let nextX = 0
      let nextY = 0
      let shouldScroll = false
      if (win) {
        const innerW = win.innerWidth || iframe?.clientWidth || 0
        const innerH = win.innerHeight || iframe?.clientHeight || 0
        const fx = focusX === undefined ? innerW / 2 : focusX
        const fy = focusY === undefined ? innerH / 2 : focusY
        const oldX = win.scrollX
        const oldY = win.scrollY
        const ratio = clamped / previous
        nextX = Math.max(0, (oldX + fx) * ratio - fx)
        nextY = Math.max(0, (oldY + fy) * ratio - fy)
        shouldScroll = true
      }
      applyFrame(clamped)
      if (shouldScroll && win) {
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
    },
    [applyFrame]
  )

  const setupSlides = (doc: Document) => {
    doc.documentElement.style.overflow = 'auto'
    doc.documentElement.style.overscrollBehavior = 'contain'
    doc.body.style.margin = '0'
    doc.body.style.padding = '0'
    doc.body.style.overflow = 'visible'
    doc.body.style.maxWidth = 'none'
    doc.body.style.width = 'auto'
    doc.body.style.boxSizing = 'border-box'
    doc.body.style.zoom = '1'
    doc.body.style.overscrollBehavior = 'contain'
    applyIframeTheme(doc, 'slides', dark)
    const slides = Array.from(doc.querySelectorAll<HTMLElement>('.slide'))
    if (slides.length === 0) {
      return
    }
    const first = slides[0]
    const sw = first.offsetWidth || 1280
    const sh = first.offsetHeight || 720
    const sections = slides.map((slide) => slide.closest<HTMLElement>('.ds-doc-part'))
    slideMetricsRef.current = { slides, sections, sw, sh }
  }

  const setupSheetFrame = (doc: Document, win: Window, iframe: HTMLIFrameElement) => {
    void win
    void iframe
    const body = doc.body
    doc.documentElement.style.overflow = 'auto'
    doc.documentElement.style.overscrollBehavior = 'contain'
    body.style.margin = '0'
    body.style.padding = '0'
    body.style.maxWidth = 'none'
    body.style.boxSizing = 'border-box'
    body.style.background = '#fff'
    body.style.overscrollBehavior = 'contain'
    body.style.zoom = '1'
    let root = doc.getElementById('ds-sheet-zoom-root')
    let stage = doc.getElementById('ds-sheet-zoom-stage')
    if (!root || !stage) {
      root = doc.createElement('div')
      root.id = 'ds-sheet-zoom-root'
      stage = doc.createElement('div')
      stage.id = 'ds-sheet-zoom-stage'
      const grid = doc.getElementById('sheet-grid')
      if (grid && grid.parentNode) {
        // 只缩放表格内容，表头 HUD 保持在 iframe 视口固定位置，缩放/滚动时始终贴边
        const parent = grid.parentNode
        parent.insertBefore(stage, grid)
        parent.removeChild(grid)
        root.appendChild(grid)
        stage.appendChild(root)
      } else {
        while (body.firstChild) {
          root.appendChild(body.firstChild)
        }
        stage.appendChild(root)
        body.appendChild(stage)
      }
    }
    sheetMetricsRef.current = { baseW: 0, baseH: 0, innerW: 0 }
    const rootEl = root as HTMLElement
    const stageEl = stage as HTMLElement
    rootEl.style.transformOrigin = 'top left'
    rootEl.style.willChange = 'transform'
    rootEl.style.margin = '0'
    rootEl.style.padding = '0'
    rootEl.style.zoom = '1'
    stageEl.style.position = 'relative'
    stageEl.style.margin = '0'
    stageEl.style.padding = '0'
    sheetZoomRootRef.current = rootEl
    sheetZoomStageRef.current = stageEl
    applySheetFrame(scaleRef.current)
  }

  const setupDocZoom = (doc: Document, win: Window, iframe: HTMLIFrameElement) => {
    let root = doc.getElementById('ds-zoom-root')
    let stage = doc.getElementById('ds-zoom-stage')
    if (!root || !stage) {
      root = doc.createElement('div')
      root.id = 'ds-zoom-root'
      stage = doc.createElement('div')
      stage.id = 'ds-zoom-stage'
      const body = doc.body
      while (body.firstChild) {
        root.appendChild(body.firstChild)
      }
      stage.appendChild(root)
      body.appendChild(stage)
    }
    const rootEl = root as HTMLElement
    const stageEl = stage as HTMLElement
    doc.documentElement.style.overflow = 'auto'
    doc.documentElement.style.overscrollBehavior = 'contain'
    doc.documentElement.style.width = '100%'
    doc.body.style.margin = '0'
    doc.body.style.padding = '0'
    doc.body.style.width = 'auto'
    doc.body.style.minWidth = '100%'
    doc.body.style.maxWidth = 'none'
    doc.body.style.boxSizing = 'border-box'
    doc.body.style.zoom = '1'
    doc.body.style.overflow = 'visible'
    doc.body.style.overscrollBehavior = 'contain'
    applyIframeTheme(doc, layout, dark)
    rootEl.style.position = 'absolute'
    rootEl.style.top = '0'
    rootEl.style.left = '0'
    rootEl.style.margin = '0'
    rootEl.style.maxWidth = 'none'
    rootEl.style.boxSizing = 'border-box'
    rootEl.style.transformOrigin = 'top left'
    rootEl.style.overflow = 'visible'
    rootEl.style.zoom = '1'
    stageEl.style.position = 'relative'
    stageEl.style.boxSizing = 'border-box'
    stageEl.style.margin = '0 auto'
    zoomRootRef.current = rootEl
    zoomStageRef.current = stageEl
    docMetricsRef.current = {
      ...emptyDocMetrics(),
      mode: layout === 'sheet' ? 'sheet' : 'doc',
      innerW: win.innerWidth || iframe.clientWidth,
      innerH: win.innerHeight || iframe.clientHeight,
    }
    measureDocFrame()
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(() => scheduleMeasureDoc())
      observer.observe(rootEl)
      frameObserverRef.current = observer
    }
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
    cleanupFrame()
    ensurePreviewTouchStyle(doc)
    if (layout === 'slides') {
      setupSlides(doc)
      applySlidesFrame(scaleRef.current)
    } else if (layout === 'sheet') {
      setupSheetFrame(doc, win, iframe)
    } else {
      setupDocZoom(doc, win, iframe)
    }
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
    const onResize = () => {
      if (layout === 'slides') {
        applySlidesFrame(scaleRef.current)
      } else if (layout === 'sheet') {
        applySheetFrame(scaleRef.current)
      } else {
        scheduleMeasureDoc()
      }
    }
    win.addEventListener('resize', onResize)
    cleanups.push(() => win.removeEventListener('resize', onResize))

    const distanceOf = (touches: TouchList) => {
      const [a, b] = [touches[0], touches[1]]
      return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) || 1
    }
    let pinch: { distance: number; scale: number; left: number; top: number } | null = null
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
    const onTouchStart = (event: TouchEvent) => {
      if (event.touches.length === 2) {
        event.preventDefault()
        const rect = iframe.getBoundingClientRect()
        pinch = {
          distance: distanceOf(event.touches),
          scale: scaleRef.current,
          left: rect.left,
          top: rect.top,
        }
      }
    }
    const onTouchMove = (event: TouchEvent) => {
      if (event.touches.length === 2 && pinch) {
        event.preventDefault()
        const [a, b] = [event.touches[0], event.touches[1]]
        const midX = (a.clientX + b.clientX) / 2 - pinch.left
        const midY = (a.clientY + b.clientY) / 2 - pinch.top
        const next = clamp(pinch.scale * (distanceOf(event.touches) / pinch.distance), MIN_SCALE, MAX_SCALE)
        pendingPinch = { scale: next, fx: midX, fy: midY }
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
    const onTouchEnd = (event: TouchEvent) => {
      if (event.touches.length < 2) {
        flushPinch()
        pinch = null
      }
    }
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) {
        return
      }
      event.preventDefault()
      const rect = iframe.getBoundingClientRect()
      const factor = Math.exp(-event.deltaY * 0.002)
      applyScale(scaleRef.current * factor, event.clientX - rect.left, event.clientY - rect.top)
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
      if (pinchRaf) {
        cancelAnimationFrame(pinchRaf)
      }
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
    if (layout === 'slides') {
      applySlidesFrame(scaleRef.current)
    } else if (layout === 'sheet') {
      applySheetFrame(scaleRef.current)
    } else {
      applyDocTransform(scaleRef.current)
    }
  }, [layoutWidth, blobUrl, layout, applyDocTransform, applySheetFrame, applySlidesFrame])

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
          sandbox={layout === 'sheet' ? 'allow-same-origin allow-scripts' : 'allow-same-origin'}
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
      <div className={styles.htmlBottomDock}>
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
        ) : (
          <span className={styles.bottomSpacer} />
        )}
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
    </div>
  )
}
