import { useEffect, useRef, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import styles from './FilePreview.module.css'

type Props = {
  text: string
}

const MIN_SCALE = 0.1
const MAX_SCALE = 3

const clamp = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, value))

export const TextViewer = ({ text }: Props) => {
  const t = useTranslate()
  const viewportRef = useRef<HTMLDivElement>(null)
  const [scale, setScale] = useState(1)
  const scaleRef = useRef(1)
  const pinchRef = useRef<{ distance: number; scale: number } | null>(null)

  const applyScale = (next: number) => {
    const clamped = clamp(next, MIN_SCALE, MAX_SCALE)
    if (Math.abs(clamped - scaleRef.current) < 0.001) {
      return
    }
    scaleRef.current = clamped
    setScale(clamped)
  }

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
        applyScale(pinch.scale * (distanceOf(event.touches) / pinch.distance))
      }
    }
    const onEnd = (event: TouchEvent) => {
      if (event.touches.length < 2) {
        pinchRef.current = null
      }
    }
    element.addEventListener('touchstart', onStart, { passive: false })
    element.addEventListener('touchmove', onMove, { passive: false })
    element.addEventListener('touchend', onEnd)
    element.addEventListener('touchcancel', onEnd)
    return () => {
      element.removeEventListener('touchstart', onStart)
      element.removeEventListener('touchmove', onMove)
      element.removeEventListener('touchend', onEnd)
      element.removeEventListener('touchcancel', onEnd)
    }
  }, [])

  return (
    <div className={styles.textRoot}>
      <div ref={viewportRef} className={styles.textViewport}>
        <pre
          className={styles.textContent}
          data-ds-selectable=""
          style={{ fontSize: `${Math.round(14 * scale * 10) / 10}px` }}
        >
          {text}
        </pre>
      </div>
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
