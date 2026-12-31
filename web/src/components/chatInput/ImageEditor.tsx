import { useCallback, useEffect, useRef, useState } from 'react'
import { clsx } from '../../utils/clsx.js'
import { createPortal } from 'react-dom'
import { useTranslate } from '../../i18n/index.js'
import { pushBackHandler } from '../../services/backStack.js'
import {
  IconCheckOutline20,
  IconCloseOutline20,
  IconCropOutline20,
  IconRedoOutline20,
  IconRetakeOutline20,
  IconUndoOutline20,
} from '../base/icons-extra.js'
import { getRootZoom, hasStandardZoom } from '../../utils/layoutViewport.js'
import styles from './ImageEditor.module.css'

type Props = {
  file: File
  onDone: (file: File) => void
  onCancel: () => void
  onRetake?: () => void
}

type Point = { x: number; y: number }
type Stroke = { color: string; width: number; points: Point[] }
type Rect = { x: number; y: number; w: number; h: number }
/** 裁切前的完整状态：底图 + 笔画，撤销裁切时整体恢复 */
type Snapshot = { base: HTMLCanvasElement; strokes: Stroke[] }

/** 固定蓝色画笔；粗细取滑块的约 25% 位置 */
const PEN_COLOR = '#0a84ff'
const WIDTHS = { min: 2, max: 40 }
const PEN_WIDTH = Math.round(WIDTHS.min + (WIDTHS.max - WIDTHS.min) * 0.25)
/** base 图最长边，控制内存 */
const MAX_SIDE = 1600
/** 裁切快照各保存一份不可变底图画布，限制步数避免多张整图常驻内存 */
const CROP_HISTORY_LIMIT = 6

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))

/** 两点之间的最小距离，避免单次移动堆积大量重复点 */
const farEnough = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y) > 1.2

/**
 * 图片标注：自由涂画 + 缩放平移 + 裁切 + 撤销/重做。
 *
 * 笔画用矢量保存（颜色/粗细/点序列），撤销重做只需重绘，不吃内存；
 * 裁切会把当前笔画并进底图再裁剪。多指按下时立刻结束当前笔画，
 * 避免两指之间连出一条直线，也让缩放不被误判成画笔。
 */
export const ImageEditor = ({ file, onDone, onCancel, onRetake }: Props) => {
  const t = useTranslate()
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const wrapRef = useRef<HTMLDivElement>(null)
  const baseRef = useRef<HTMLCanvasElement | null>(null)

  const [ready, setReady] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)
  const [strokes, setStrokes] = useState<Stroke[]>([])
  const [redoStack, setRedoStack] = useState<Stroke[]>([])
  /** 裁切历史：每项含裁切前/后两份快照，笔画的撤销栈单独存在，两者共用撤销按钮 */
  const [cropHistory, setCropHistory] = useState<{ before: Snapshot; after: Snapshot }[]>([])
  const [cropRedo, setCropRedo] = useState<{ before: Snapshot; after: Snapshot }[]>([])
  const [view, setView] = useState({ scale: 1, x: 0, y: 0 })
  const [crop, setCrop] = useState<Rect | null>(null)
  const [version, setVersion] = useState(0)
  /** 画布可用区域（像素）：图片按它做等比缩放，尽量铺满屏幕 */
  const [box, setBox] = useState({ w: 0, h: 0 })
  const cancelledRef = useRef(false)
  const donePendingRef = useRef(false)

  useEffect(
    () => () => {
      cancelledRef.current = true
      baseRef.current = null
      const visible = canvasRef.current
      if (visible) {
        visible.width = 0
        visible.height = 0
      }
    },
    []
  )

  const cancel = useCallback(() => {
    cancelledRef.current = true
    onCancel()
  }, [onCancel])

  // 返回键 / 侧滑返回：裁切中先退出裁切，否则关闭编辑器
  useEffect(
    () =>
      pushBackHandler(() => {
        if (crop) {
          setCrop(null)
          return
        }
        cancel()
      }),
    [crop, cancel]
  )

  const drawing = useRef<{ id: number; points: Point[] } | null>(null)
  const pointers = useRef(new Map<number, Point>())
  const pinch = useRef<{
    distance: number
    scale: number
    mid: Point
    x: number
    y: number
  } | null>(null)
  const cropDrag = useRef<
    { mode: 'move' | 'nw' | 'ne' | 'sw' | 'se'; start: Point; rect: Rect } | null
  >(null)

  /** 把 base 图 + 所有笔画画到可见 canvas 上 */
  const redraw = useCallback(() => {
    const canvas = canvasRef.current
    const base = baseRef.current
    if (!canvas || !base) {
      return
    }
    const ctx = canvas.getContext('2d')
    if (!ctx) {
      return
    }
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    ctx.drawImage(base, 0, 0)
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    const paint = (stroke: Stroke) => {
      if (stroke.points.length === 0) {
        return
      }
      ctx.strokeStyle = stroke.color
      ctx.lineWidth = stroke.width
      ctx.beginPath()
      const [first, ...rest] = stroke.points
      ctx.moveTo(first.x, first.y)
      if (rest.length === 0) {
        // 单点也要留下一个圆点
        ctx.lineTo(first.x + 0.01, first.y + 0.01)
      } else {
        for (const point of rest) {
          ctx.lineTo(point.x, point.y)
        }
      }
      ctx.stroke()
    }
    for (const stroke of strokes) {
      paint(stroke)
    }
    // 正在画的这一笔也要实时显示；单点不画，避免手指刚落下就留下墨点
    const active = drawing.current
    if (active && active.points.length > 1) {
      paint({ color: PEN_COLOR, width: PEN_WIDTH, points: active.points })
    }
  }, [strokes])

  useEffect(() => {
    redraw()
  }, [redraw, version])

  /** 载入图片：等比缩放到 MAX_SIDE 以内 */
  const loadImage = useCallback((source: CanvasImageSource, width: number, height: number) => {
    const scale = Math.min(1, MAX_SIDE / Math.max(width, height))
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(width * scale))
    canvas.height = Math.max(1, Math.round(height * scale))
    canvas.getContext('2d')?.drawImage(source, 0, 0, canvas.width, canvas.height)
    baseRef.current = canvas
    const visible = canvasRef.current
    if (visible) {
      visible.width = canvas.width
      visible.height = canvas.height
    }
    setStrokes([])
    setRedoStack([])
    setView({ scale: 1, x: 0, y: 0 })
    setCrop(null)
    setVersion((value) => value + 1)
    setReady(true)
  }, [])

  useEffect(() => {
    let url = ''
    let cancelled = false
    const image = new Image()
    setReady(false)
    setLoadFailed(false)
    setCropHistory([])
    setCropRedo([])
    baseRef.current = null
    image.onload = () => {
      if (!cancelled) {
        loadImage(image, image.naturalWidth, image.naturalHeight)
      }
    }
    image.onerror = () => {
      if (!cancelled) {
        setLoadFailed(true)
      }
    }
    url = URL.createObjectURL(file)
    image.src = url
    return () => {
      cancelled = true
      image.onload = null
      image.onerror = null
      URL.revokeObjectURL(url)
    }
  }, [file, loadImage])

  /** 量出可用区域，图片据此铺满（不用百分比设上限，避免 flex 高度解析不到） */
  useEffect(() => {
    const element = wrapRef.current
    if (!element) {
      return
    }
    const measure = () => setBox({ w: element.clientWidth, h: element.clientHeight })
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  /** 屏幕上 1px 对应多少图片像素（考虑根元素 zoom 与当前缩放） */
  const imagePixelsPerCss = useCallback((): { x: number; y: number } => {
    const canvas = canvasRef.current
    if (!canvas) {
      return { x: 1, y: 1 }
    }
    const rect = canvas.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) {
      return { x: 1, y: 1 }
    }
    const zoom = getRootZoom()
    const clientScale = zoom !== 1 && !hasStandardZoom() ? zoom : 1
    return {
      x: canvas.width / (rect.width * clientScale),
      y: canvas.height / (rect.height * clientScale),
    }
  }, [])

  /** 屏幕坐标 → 图片像素坐标（平板模式下根元素带 CSS zoom，需要按内核版本换算坐标） */
  const toImagePoint = useCallback((clientX: number, clientY: number): Point => {
    const canvas = canvasRef.current
    if (!canvas) {
      return { x: 0, y: 0 }
    }
    const rect = canvas.getBoundingClientRect()
    const zoom = getRootZoom()
    // 旧内核 getBoundingClientRect 返回未缩放的布局坐标，先把手势的视觉坐标也还原成布局坐标
    const clientScale = zoom !== 1 && !hasStandardZoom() ? zoom : 1
    const x = clientX / clientScale
    const y = clientY / clientScale
    return {
      x: ((x - rect.left) / rect.width) * canvas.width,
      y: ((y - rect.top) / rect.height) * canvas.height,
    }
  }, [])

  const endStroke = useCallback(() => {
    const active = drawing.current
    drawing.current = null
    if (!active || active.points.length === 0) {
      return
    }
    setStrokes((current) => [
      ...current,
      { color: PEN_COLOR, width: PEN_WIDTH, points: active.points },
    ])
    setRedoStack([])
  }, [])

  const onPointerDown = (event: React.PointerEvent<HTMLElement>) => {
    if (!ready) {
      return
    }
    // 主指针按下说明是一轮新的触摸：清掉可能残留的旧指针，
    // 避免个别机型漏发 pointerup 后把单指绘制误判成双指缩放
    if (event.isPrimary) {
      pointers.current.clear()
      pinch.current = null
    }
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY })
    // 第二根手指落下 → 结束当前笔画，转入缩放，绝不在两指之间连线。
    // 只有「已经拖动过」的笔画才保留，刚落下就被第二指打断的不留墨点。
    if (pointers.current.size > 1) {
      const active = drawing.current
      drawing.current = null
      if (active && active.points.length > 1) {
        setStrokes((current) => [
          ...current,
          { color: PEN_COLOR, width: PEN_WIDTH, points: active.points },
        ])
        setRedoStack([])
      } else {
        // 丢掉被打断的单点，同时清掉可能已经画上去的预览
        setVersion((value) => value + 1)
      }
      const [a, b] = [...pointers.current.values()]
      pinch.current = {
        distance: Math.hypot(a.x - b.x, a.y - b.y),
        scale: view.scale,
        mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
        x: view.x,
        y: view.y,
      }
      return
    }
    const point = toImagePoint(event.clientX, event.clientY)
    if (crop) {
      const px = imagePixelsPerCss()
      const handle = hitHandle(crop, point, {
        x: HANDLE_HIT_CSS * px.x,
        y: HANDLE_HIT_CSS * px.y,
      })
      cropDrag.current = {
        mode: handle ?? (inside(crop, point) ? 'move' : 'nw'),
        start: point,
        rect: crop,
      }
      if (!handle && !inside(crop, point)) {
        cropDrag.current = null
      }
      return
    }
    // 落笔就是新操作：之前撤销掉的内容不能再重做（含被撤销的裁切）
    setRedoStack([])
    setCropRedo([])
    drawing.current = { id: event.pointerId, points: [point] }
    setVersion((value) => value + 1)
  }

  const onPointerMove = (event: React.PointerEvent<HTMLElement>) => {
    if (!pointers.current.has(event.pointerId)) {
      return
    }
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY })

    if (pinch.current && pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()]
      const distance = Math.hypot(a.x - b.x, a.y - b.y)
      const start = pinch.current
      const scale = clamp((distance / start.distance) * start.scale, 1, 5)
      // 双指同时平移：按两指中点位移移动画面，放大后能拖到图片边缘
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
      const canvas = canvasRef.current
      const maxX = canvas ? (canvas.offsetWidth * (scale - 1)) / 2 : Infinity
      const maxY = canvas ? (canvas.offsetHeight * (scale - 1)) / 2 : Infinity
      const zoom = getRootZoom()
      const panScale = zoom > 0 ? 1 / zoom : 1
      setView({
        scale,
        x: clamp(start.x + (mid.x - start.mid.x) * panScale, -maxX, maxX),
        y: clamp(start.y + (mid.y - start.mid.y) * panScale, -maxY, maxY),
      })
      return
    }

    const point = toImagePoint(event.clientX, event.clientY)

    if (cropDrag.current) {
      const { mode, start, rect } = cropDrag.current
      const dx = point.x - start.x
      const dy = point.y - start.y
      if (mode === 'move') {
        setCrop({
          ...rect,
          x: clamp(rect.x + dx, 0, (baseRef.current?.width ?? 0) - rect.w),
          y: clamp(rect.y + dy, 0, (baseRef.current?.height ?? 0) - rect.h),
        })
      } else {
        const base = baseRef.current
        const px = imagePixelsPerCss()
        setCrop(
          resizeRect(
            rect,
            mode,
            dx,
            dy,
            { w: base?.width ?? 0, h: base?.height ?? 0 },
            { w: HANDLE_HIT_CSS * px.x, h: HANDLE_HIT_CSS * px.y }
          )
        )
      }
      return
    }

    const active = drawing.current
    if (!active || active.id !== event.pointerId) {
      return
    }
    const last = active.points.at(-1)
    if (!last || farEnough(last, point)) {
      active.points.push(point)
      setVersion((value) => value + 1)
    }
  }

  const onPointerUp = (event: React.PointerEvent<HTMLElement>) => {
    pointers.current.delete(event.pointerId)
    if (pointers.current.size < 2) {
      pinch.current = null
    }
    if (drawing.current?.id === event.pointerId) {
      endStroke()
    }
    if (pointers.current.size === 0) {
      cropDrag.current = null
    }
  }

  /** 当前状态快照：底图画布从未被修改，直接引用即可，无需整图克隆 */
  const snapshotNow = (): Snapshot | null => {
    const base = baseRef.current
    if (!base) {
      return null
    }
    return { base, strokes: [...strokes] }
  }

  /** 整体恢复到某个快照：底图、笔画、画布尺寸一起换掉 */
  const restoreSnapshot = (snap: Snapshot) => {
    baseRef.current = snap.base
    const visible = canvasRef.current
    if (visible) {
      visible.width = snap.base.width
      visible.height = snap.base.height
    }
    setStrokes(snap.strokes)
    setRedoStack([])
    setCrop(null)
    setView({ scale: 1, x: 0, y: 0 })
    setVersion((value) => value + 1)
  }

  const undo = () => {
    // 先撤笔画；笔画撤完了再撤裁切
    const lastStroke = strokes.at(-1)
    if (lastStroke) {
      setStrokes(strokes.slice(0, -1))
      setRedoStack((stack) => [...stack, lastStroke])
      return
    }
    const entry = cropHistory.at(-1)
    const now = snapshotNow()
    if (!entry || !now) {
      return
    }
    setCropRedo((stack) => [...stack, { before: entry.before, after: now }])
    setCropHistory((stack) => stack.slice(0, -1))
    restoreSnapshot(entry.before)
  }

  const redo = () => {
    if (redoStack.length > 0) {
      const last = redoStack.at(-1) as Stroke
      setStrokes((current) => [...current, last])
      setRedoStack((stack) => stack.slice(0, -1))
      return
    }
    const entry = cropRedo.at(-1)
    const now = snapshotNow()
    if (!entry || !now) {
      return
    }
    setCropHistory((stack) => [...stack, { before: now, after: entry.after }])
    setCropRedo((stack) => stack.slice(0, -1))
    restoreSnapshot(entry.after)
  }

  /** 裁切：把当前笔画并进底图，再按选框裁剪（记入历史，可撤销） */
  const applyCrop = () => {
    const base = baseRef.current
    if (!base || !crop) {
      return
    }
    const before: Snapshot = { base, strokes: [...strokes] }
    const merged = document.createElement('canvas')
    merged.width = base.width
    merged.height = base.height
    const mergedCtx = merged.getContext('2d')
    if (!mergedCtx) {
      return
    }
    mergedCtx.drawImage(base, 0, 0)
    mergedCtx.lineCap = 'round'
    mergedCtx.lineJoin = 'round'
    for (const stroke of strokes) {
      mergedCtx.strokeStyle = stroke.color
      mergedCtx.lineWidth = stroke.width
      mergedCtx.beginPath()
      const [first, ...rest] = stroke.points
      mergedCtx.moveTo(first.x, first.y)
      for (const point of rest) {
        mergedCtx.lineTo(point.x, point.y)
      }
      mergedCtx.stroke()
    }
    const x = Math.round(clamp(crop.x, 0, merged.width - 1))
    const y = Math.round(clamp(crop.y, 0, merged.height - 1))
    const w = Math.round(clamp(crop.w, 1, merged.width - x))
    const h = Math.round(clamp(crop.h, 1, merged.height - y))
    const out = document.createElement('canvas')
    out.width = w
    out.height = h
    out.getContext('2d')?.drawImage(merged, x, y, w, h, 0, 0, w, h)
    loadImage(out, w, h)
    // loadImage 同步替换了 baseRef，用裁剪后的底图记 after；裁切会把笔画并进底图，所以 after 没有笔画
    const afterBase = baseRef.current
    if (afterBase) {
      setCropHistory((stack) =>
        [...stack, { before, after: { base: afterBase, strokes: [] } }].slice(-CROP_HISTORY_LIMIT)
      )
      setCropRedo([])
    }
  }

  const handleDone = () => {
    if (donePendingRef.current) {
      return
    }
    redraw()
    const canvas = canvasRef.current
    if (!canvas) {
      return
    }
    donePendingRef.current = true
    canvas.toBlob((blob) => {
      donePendingRef.current = false
      if (!blob || cancelledRef.current) {
        return
      }
      const base = file.name.replace(/\.[^.]+$/, '')
      onDone(new File([blob], `${base}_marked.png`, { type: 'image/png' }))
    }, 'image/png')
  }

  return createPortal(
    <div className={styles.overlay} data-ds-no-swipe="">
      <div className={styles.panel}>
        {/* 顶部：左关闭 · 中间撤销/重做 · 右裁切 */}
        <div className={styles.topBar}>
          <button
            type="button"
            className={styles.iconButton}
            aria-label={t('cancel')}
            onClick={cancel}
          >
            <IconCloseOutline20 />
          </button>

          <div className={styles.centerActions}>
            <button
              type="button"
              className={styles.iconButton}
              aria-label={t('editorUndo')}
              disabled={strokes.length === 0 && cropHistory.length === 0}
              onClick={undo}
            >
              <IconUndoOutline20 />
            </button>
            <button
              type="button"
              className={styles.iconButton}
              aria-label={t('editorRedo')}
              disabled={redoStack.length === 0 && cropRedo.length === 0}
              onClick={redo}
            >
              <IconRedoOutline20 />
            </button>
          </div>

          <button
            type="button"
            className={`${styles.iconButton} ${crop ? styles.iconButtonActive : ''}`}
            aria-label={t('editorCrop')}
            disabled={!ready}
            onClick={() => {
              if (crop) {
                setCrop(null)
                setView({ scale: 1, x: 0, y: 0 })
                return
              }
              // 进入裁切先把图像缩一点，四角的把手才不会贴屏幕边缘、难点也易误触侧滑
              setView({ scale: 0.86, x: 0, y: 0 })
              setCrop({
                x: 0,
                y: 0,
                w: baseRef.current?.width ?? 0,
                h: baseRef.current?.height ?? 0,
              })
            }}
          >
            <IconCropOutline20 />
          </button>
        </div>

        {/* 图像展示：占据剩余全部高度 */}
        <div ref={wrapRef} className={styles.canvasWrap}>
          <div
            className={styles.stage}
            style={{
              transform: `translate3d(${view.x}px, ${view.y}px, 0) scale(${view.scale})`,
            }}
          >
            <canvas
              ref={canvasRef}
              className={styles.canvas}
              data-strokes={strokes.length}
              data-scale={view.scale}
              style={{
                maxWidth: box.w > 0 ? `${box.w}px` : undefined,
                maxHeight: box.h > 0 ? `${box.h}px` : undefined,
              }}
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
              onPointerCancel={onPointerUp}
              onPointerLeave={onPointerUp}
            />
            {crop ? (
              <CropOverlay
                crop={crop}
                imageWidth={baseRef.current?.width ?? 0}
                imageHeight={baseRef.current?.height ?? 0}
              />
            ) : null}
          </div>
          {loadFailed ? (
            <div className={styles.loading}>{t('editorLoadFailed')}</div>
          ) : !ready ? (
            <div className={styles.loading}>…</div>
          ) : null}
        </div>

        {/* 底部：裁切模式给取消/应用，普通模式右下角确认 */}
        <div className={styles.footer}>
          {crop ? (
            <>
              <span className={styles.cropHint}>{t('editorCropHint')}</span>
              <button
                type="button"
                className={styles.textButton}
                onClick={() => {
                  setCrop(null)
                  setView({ scale: 1, x: 0, y: 0 })
                }}
              >
                {t('cancel')}
              </button>
              <button type="button" className={styles.applyButton} onClick={applyCrop}>
                {t('editorCropApply')}
              </button>
            </>
          ) : (
            <>
              {onRetake ? (
                <button
                  type="button"
                  className={clsx(styles.iconButton, styles.retakeButton)}
                  aria-label={t('editorRetake')}
                  title={t('editorRetake')}
                  disabled={!ready}
                  onClick={onRetake}
                >
                  <IconRetakeOutline20 />
                </button>
              ) : null}
              <button
                type="button"
                className={clsx(styles.iconButton, styles.confirmButton)}
                aria-label={t('editorConfirm')}
                title={t('editorConfirm')}
                disabled={!ready}
                onClick={handleDone}
              >
                <IconCheckOutline20 />
              </button>
            </>
          )}
        </div>
      </div>
    </div>,
    document.body
  )
}

const inside = (rect: Rect, point: Point) =>
  point.x >= rect.x && point.x <= rect.x + rect.w && point.y >= rect.y && point.y <= rect.y + rect.h

/** 裁切把手命中容差（按屏幕 CSS 像素计，换算成图片像素后再判断） */
const HANDLE_HIT_CSS = 24

/** 命中裁切框角上的把手 */
const hitHandle = (
  rect: Rect,
  point: Point,
  tolerance: { x: number; y: number }
): 'nw' | 'ne' | 'sw' | 'se' | null => {
  const corners: [string, Point][] = [
    ['nw', { x: rect.x, y: rect.y }],
    ['ne', { x: rect.x + rect.w, y: rect.y }],
    ['sw', { x: rect.x, y: rect.y + rect.h }],
    ['se', { x: rect.x + rect.w, y: rect.y + rect.h }],
  ]
  for (const [name, corner] of corners) {
    if (
      Math.abs(point.x - corner.x) <= tolerance.x &&
      Math.abs(point.y - corner.y) <= tolerance.y
    ) {
      return name as 'nw' | 'ne' | 'sw' | 'se'
    }
  }
  return null
}

/** 裁切框缩放：四角都可拖，结果必须落在图片范围内，最小尺寸按屏幕像素换算 */
const resizeRect = (
  rect: Rect,
  mode: 'nw' | 'ne' | 'sw' | 'se',
  dx: number,
  dy: number,
  bounds: { w: number; h: number },
  minSize: { w: number; h: number }
): Rect => {
  const minW = Math.max(1, Math.min(minSize.w, bounds.w))
  const minH = Math.max(1, Math.min(minSize.h, bounds.h))
  let { x, y, w, h } = rect
  const right = x + w
  const bottom = y + h
  if (mode === 'nw' || mode === 'sw') {
    // 左边跟着手指走，但不能越过「右边界 - 最小宽度」
    x = clamp(x + dx, 0, Math.max(0, right - minW))
    w = right - x
  } else {
    // 右边不能超出图片右边缘
    const maxW = Math.max(0, bounds.w - x)
    w = clamp(w + dx, Math.min(minW, maxW), maxW)
  }
  if (mode === 'nw' || mode === 'ne') {
    y = clamp(y + dy, 0, Math.max(0, bottom - minH))
    h = bottom - y
  } else {
    const maxH = Math.max(0, bounds.h - y)
    h = clamp(h + dy, Math.min(minH, maxH), maxH)
  }
  return { x, y, w, h }
}

/** 裁切选框（绝对定位在 stage 内，随缩放一起变换） */
const CropOverlay = ({
  crop,
  imageWidth,
  imageHeight,
}: {
  crop: Rect
  imageWidth: number
  imageHeight: number
}) => (
  <div className={styles.cropOverlay} aria-hidden>
    <div
      className={styles.cropRect}
      style={{
        left: `${(crop.x / imageWidth) * 100}%`,
        top: `${(crop.y / imageHeight) * 100}%`,
        width: `${(crop.w / imageWidth) * 100}%`,
        height: `${(crop.h / imageHeight) * 100}%`,
      }}
    >
      <span className={`${styles.handle} ${styles.handleNw}`} />
      <span className={`${styles.handle} ${styles.handleNe}`} />
      <span className={`${styles.handle} ${styles.handleSw}`} />
      <span className={`${styles.handle} ${styles.handleSe}`} />
    </div>
  </div>
)
