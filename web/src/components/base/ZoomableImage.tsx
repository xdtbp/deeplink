import { useCallback, useEffect, useRef, useState } from 'react'
import styles from './ZoomableImage.module.css'

type Props = {
  src: string
  alt: string
  className?: string
  /** 单击图片（未拖动/未缩放）时触发，用于点击图片关闭预览 */
  onTap?: () => void
}

type Point = { x: number; y: number }
type Gesture = {
  pointers: Map<number, Point>
  startDistance: number
  startScale: number
  startX: number
  startY: number
  startMid: Point
}

const MIN_SCALE = 0.1
const MAX_SCALE = 5

const clamp = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, value))

/**
 * 图片预览专用缩放容器：缩放/拖动只作用于图片自身，
 * 不触发浏览器整页缩放，退出预览后页面保持原尺寸。
 */
export const ZoomableImage = ({ src, alt, className, onTap }: Props) => {
  const wrapRef = useRef<HTMLDivElement>(null)
  const imgRef = useRef<HTMLImageElement>(null)
  const [scale, setScale] = useState(1)
  const [offset, setOffset] = useState<Point>({ x: 0, y: 0 })
  const scaleRef = useRef(1)
  const offsetRef = useRef<Point>({ x: 0, y: 0 })
  const gestureRef = useRef<Gesture | null>(null)
  const lastTapRef = useRef({ time: 0, x: 0, y: 0 })
  const tapRef = useRef<{ id: number; x: number; y: number; moved: boolean } | null>(null)
  const onTapRef = useRef(onTap)
  onTapRef.current = onTap

  useEffect(() => {
    scaleRef.current = scale
    offsetRef.current = offset
  }, [scale, offset])

  useEffect(() => {
    setScale(1)
    setOffset({ x: 0, y: 0 })
    scaleRef.current = 1
    offsetRef.current = { x: 0, y: 0 }
    gestureRef.current = null
  }, [src])

  const clampOffset = useCallback((next: Point, nextScale: number): Point => {
    const wrap = wrapRef.current
    const img = imgRef.current
    if (!wrap || !img) {
      return next
    }
    const wrapRect = wrap.getBoundingClientRect()
    const imgRect = img.getBoundingClientRect()
    const baseW = imgRect.width / scaleRef.current
    const baseH = imgRect.height / scaleRef.current
    const maxX = Math.max(0, (baseW * nextScale - wrapRect.width) / 2)
    const maxY = Math.max(0, (baseH * nextScale - wrapRect.height) / 2)
    // 单指拖动时允许少量边界外回弹，但松开后保持在图片范围内
    return { x: clamp(next.x, -maxX, maxX), y: clamp(next.y, -maxY, maxY) }
  }, [])

  const zoomAt = useCallback(
    (nextScale: number, focalX: number, focalY: number) => {
      const prevScale = scaleRef.current
      const clamped = clamp(nextScale, MIN_SCALE, MAX_SCALE)
      if (clamped === prevScale) {
        return
      }
      const wrap = wrapRef.current
      if (!wrap) {
        setScale(clamped)
        return
      }
      const rect = wrap.getBoundingClientRect()
      const cx = focalX - (rect.left + rect.width / 2)
      const cy = focalY - (rect.top + rect.height / 2)
      const ratio = clamped / prevScale
      const prev = offsetRef.current
      const next = clampOffset(
        {
          x: cx - (cx - prev.x) * ratio,
          y: cy - (cy - prev.y) * ratio,
        },
        clamped
      )
      scaleRef.current = clamped
      offsetRef.current = next
      setScale(clamped)
      setOffset(next)
    },
    [clampOffset]
  )

  const reset = useCallback(() => {
    scaleRef.current = 1
    offsetRef.current = { x: 0, y: 0 }
    setScale(1)
    setOffset({ x: 0, y: 0 })
  }, [])

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'mouse' && event.button !== 0) {
      return
    }
    event.currentTarget.setPointerCapture(event.pointerId)
    const map = gestureRef.current?.pointers ?? new Map<number, Point>()
    if (map.size === 0) {
      tapRef.current = { id: event.pointerId, x: event.clientX, y: event.clientY, moved: false }
    } else {
      tapRef.current = null
    }
    map.set(event.pointerId, { x: event.clientX, y: event.clientY })
    const points = [...map.values()]
    if (points.length === 1) {
      gestureRef.current = {
        pointers: map,
        startDistance: 0,
        startScale: scaleRef.current,
        startX: offsetRef.current.x,
        startY: offsetRef.current.y,
        startMid: points[0],
      }
    } else if (points.length === 2) {
      const [a, b] = points
      gestureRef.current = {
        pointers: map,
        startDistance: Math.hypot(a.x - b.x, a.y - b.y) || 1,
        startScale: scaleRef.current,
        startX: offsetRef.current.x,
        startY: offsetRef.current.y,
        startMid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
      }
    }
    if (event.pointerType === 'touch') {
      event.preventDefault()
    }
  }

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const gesture = gestureRef.current
    if (!gesture || !gesture.pointers.has(event.pointerId)) {
      return
    }
    gesture.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY })
    const points = [...gesture.pointers.values()]
    if (points.length === 1) {
      const point = points[0]
      const dx = point.x - gesture.startMid.x
      const dy = point.y - gesture.startMid.y
      if (tapRef.current && tapRef.current.id === event.pointerId) {
        if (Math.hypot(point.x - tapRef.current.x, point.y - tapRef.current.y) > 8) {
          tapRef.current.moved = true
        }
      }
      const next = clampOffset({ x: gesture.startX + dx, y: gesture.startY + dy }, scaleRef.current)
      offsetRef.current = next
      setOffset(next)
      return
    }
    if (points.length >= 2) {
      const [a, b] = points
      const distance = Math.hypot(a.x - b.x, a.y - b.y)
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
      const nextScale = clamp(
        gesture.startScale * (distance / gesture.startDistance),
        MIN_SCALE,
        MAX_SCALE
      )
      const wrap = wrapRef.current
      if (wrap) {
        const rect = wrap.getBoundingClientRect()
        const ratio = nextScale / gesture.startScale
        const cx = gesture.startMid.x - (rect.left + rect.width / 2)
        const cy = gesture.startMid.y - (rect.top + rect.height / 2)
        const next = clampOffset(
          {
            x: mid.x - (rect.left + rect.width / 2) - (cx - gesture.startX) * ratio,
            y: mid.y - (rect.top + rect.height / 2) - (cy - gesture.startY) * ratio,
          },
          nextScale
        )
        scaleRef.current = nextScale
        offsetRef.current = next
        setScale(nextScale)
        setOffset(next)
      }
    }
    event.preventDefault()
  }

  const onPointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    const gesture = gestureRef.current
    if (!gesture) {
      return
    }
    gesture.pointers.delete(event.pointerId)
    if (gesture.pointers.size === 0) {
      gestureRef.current = null
      const tap = tapRef.current
      tapRef.current = null
      if (tap && tap.id === event.pointerId && !tap.moved && onTapRef.current) {
        onTapRef.current()
        return
      }
      if (scaleRef.current <= 1.02) {
        reset()
        return
      }
      const clamped = clampOffset(offsetRef.current, scaleRef.current)
      offsetRef.current = clamped
      setOffset(clamped)
      if (event.pointerType === 'touch') {
        const now = Date.now()
        const last = lastTapRef.current
        if (now - last.time < 280 && Math.hypot(event.clientX - last.x, event.clientY - last.y) < 30) {
          reset()
          lastTapRef.current = { time: 0, x: 0, y: 0 }
        } else {
          lastTapRef.current = { time: now, x: event.clientX, y: event.clientY }
        }
      }
    } else if (gesture.pointers.size === 1) {
      const point = [...gesture.pointers.values()][0]
      gestureRef.current = {
        pointers: gesture.pointers,
        startDistance: 0,
        startScale: scaleRef.current,
        startX: offsetRef.current.x,
        startY: offsetRef.current.y,
        startMid: point,
      }
    }
  }

  const onWheel = (event: React.WheelEvent<HTMLDivElement>) => {
    if (!event.ctrlKey && !event.metaKey) {
      return
    }
    event.preventDefault()
    const factor = Math.exp(-event.deltaY * 0.002)
    zoomAt(scaleRef.current * factor, event.clientX, event.clientY)
  }

  return (
    <div
      ref={wrapRef}
      className={`${styles.wrap} ${className ?? ''}`}
      data-ds-no-swipe=""
      data-ds-image-zoom=""
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onWheel={onWheel}
      onDoubleClick={(event) => {
        event.stopPropagation()
        if (scaleRef.current > 1.02) {
          reset()
        } else {
          zoomAt(2.5, event.clientX, event.clientY)
        }
      }}
      onClick={(event) => event.stopPropagation()}
    >
      <img
        ref={imgRef}
        src={src}
        alt={alt}
        draggable={false}
        onDragStart={(event) => event.preventDefault()}
        style={{
          transform: `translate3d(${offset.x}px, ${offset.y}px, 0) scale(${scale})`,
          transition: gestureRef.current ? 'none' : 'transform 0.16s ease-out',
        }}
      />
    </div>
  )
}
