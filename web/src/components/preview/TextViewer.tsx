import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import styles from './FilePreview.module.css'

type Props = {
  text: string
}

const MIN_SCALE = 0.1
const MAX_SCALE = 3
const LARGE_TEXT_THRESHOLD = 80_000
const CHUNK_CHARS = 60_000
const MAX_DISPLAY_LINE = 240

const clamp = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, value))

const splitChunks = (text: string): string[] => {
  if (text.length <= LARGE_TEXT_THRESHOLD) {
    return [text]
  }
  const chunks: string[] = []
  let start = 0
  while (start < text.length) {
    let end = Math.min(text.length, start + CHUNK_CHARS)
    if (end < text.length) {
      const newline = text.lastIndexOf('\n', end)
      if (newline > start + CHUNK_CHARS / 2) {
        end = newline + 1
      }
    }
    chunks.push(text.slice(start, end))
    start = end
  }
  return chunks
}

/** 超长单行（如压缩后的 HTML）按固定宽度断行展示，避免浏览器逐字符换行卡死 */
const formatLongLines = (chunk: string): string => {
  if (!chunk.includes('\n') && chunk.length <= MAX_DISPLAY_LINE) {
    return chunk
  }
  const lines = chunk.split('\n')
  let changed = false
  const out: string[] = []
  for (const line of lines) {
    if (line.length <= MAX_DISPLAY_LINE) {
      out.push(line)
      continue
    }
    changed = true
    for (let offset = 0; offset < line.length; offset += MAX_DISPLAY_LINE) {
      out.push(line.slice(offset, offset + MAX_DISPLAY_LINE))
    }
  }
  return changed ? out.join('\n') : chunk
}

export const TextViewer = ({ text }: Props) => {
  const t = useTranslate()
  const viewportRef = useRef<HTMLDivElement>(null)
  const sentinelRef = useRef<HTMLDivElement>(null)
  const [scale, setScale] = useState(1)
  const scaleRef = useRef(1)
  const pinchRef = useRef<{ distance: number; scale: number } | null>(null)
  const chunks = useMemo(() => splitChunks(text), [text])
  const [visibleChunks, setVisibleChunks] = useState(1)

  useEffect(() => {
    setVisibleChunks(1)
  }, [text])

  const displayedChunks = useMemo(
    () => chunks.slice(0, visibleChunks).map(formatLongLines),
    [chunks, visibleChunks]
  )

  useEffect(() => {
    if (visibleChunks >= chunks.length) {
      return
    }
    const sentinel = sentinelRef.current
    const root = viewportRef.current
    if (!sentinel || !root) {
      return
    }
    if (typeof IntersectionObserver === 'undefined') {
      setVisibleChunks(chunks.length)
      return
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisibleChunks((count) => Math.min(chunks.length, count + 1))
        }
      },
      { root, rootMargin: '800px 0px' }
    )
    observer.observe(sentinel)
    return () => observer.disconnect()
  }, [visibleChunks, chunks.length])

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
        const next = pinch.scale * (distanceOf(event.touches) / pinch.distance)
        const clamped = clamp(next, MIN_SCALE, MAX_SCALE)
        if (Math.abs(clamped - scaleRef.current) >= 0.001) {
          scaleRef.current = clamped
          setScale(clamped)
        }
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
          {displayedChunks.map((chunk, index) => (
            <span key={index}>{chunk}</span>
          ))}
        </pre>
        {visibleChunks < chunks.length ? (
          <div ref={sentinelRef} className={styles.textSentinel} aria-hidden />
        ) : null}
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
