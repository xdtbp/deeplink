import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { useDeveloper } from '../../services/developer.js'
import { nativeKeyLabel, subscribeNativeKeyEvents } from '../../services/nativeKeyMonitor.js'
import { getLayoutViewportSize, getRootZoom } from '../../utils/layoutViewport.js'
import styles from './FloatingWindows.module.css'

const visibleBounds = () => {
  const zoom = getRootZoom()
  const scale = zoom > 0 ? zoom : 1
  const vv = window.visualViewport
  if (vv) {
    const left = vv.offsetLeft / scale
    const top = vv.offsetTop / scale
    return { left, top, width: vv.width / scale, height: vv.height / scale }
  }
  const viewport = getLayoutViewportSize()
  return { left: 0, top: 0, width: viewport.width, height: viewport.height }
}

const clampPosition = (left: number, top: number, width: number, height: number) => {
  const bounds = visibleBounds()
  const margin = 4
  const minLeft = bounds.left + margin
  const minTop = bounds.top + margin
  const maxLeft = Math.max(minLeft, bounds.left + bounds.width - width - margin)
  const maxTop = Math.max(minTop, bounds.top + bounds.height - height - margin)
  return {
    left: Math.min(maxLeft, Math.max(minLeft, left)),
    top: Math.min(maxTop, Math.max(minTop, top)),
  }
}

const initialPosition = (width: number, top: number, rightGap = 16) => {
  const bounds = visibleBounds()
  return {
    left: Math.max(bounds.left + 8, bounds.left + bounds.width - width - rightGap),
    top: Math.max(bounds.top + 8, top),
  }
}

const useDraggable = (
  initial: { left: number; top: number },
  fallbackSize: { width: number; height: number }
) => {
  const [pos, setPos] = useState(() =>
    clampPosition(initial.left, initial.top, fallbackSize.width, fallbackSize.height)
  )
  const elementRef = useRef<HTMLElement | null>(null)
  const posRef = useRef(pos)
  posRef.current = pos
  const fallbackRef = useRef(fallbackSize)
  fallbackRef.current = fallbackSize
  const dragRef = useRef<{ id: number; dx: number; dy: number; moved: boolean } | null>(null)
  const didMoveRef = useRef(false)

  const setSafePos = (next: { left: number; top: number }) => {
    setPos((prev) =>
      Math.abs(prev.left - next.left) < 0.5 && Math.abs(prev.top - next.top) < 0.5 ? prev : next
    )
  }

  const measure = () => {
    const el = elementRef.current
    return {
      width: el?.offsetWidth || fallbackRef.current.width,
      height: el?.offsetHeight || fallbackRef.current.height,
    }
  }

  const reclamp = () => {
    const size = measure()
    setSafePos(clampPosition(posRef.current.left, posRef.current.top, size.width, size.height))
  }

  useLayoutEffect(() => {
    reclamp()
  })

  useEffect(() => {
    const el = elementRef.current
    const onResize = () => reclamp()
    window.addEventListener('resize', onResize)
    window.addEventListener('orientationchange', onResize)
    const observer =
      typeof ResizeObserver !== 'undefined' && el ? new ResizeObserver(onResize) : null
    if (el && observer) {
      observer.observe(el)
    }
    return () => {
      window.removeEventListener('resize', onResize)
      window.removeEventListener('orientationchange', onResize)
      observer?.disconnect()
    }
  }, [fallbackSize.width, fallbackSize.height])

  const toLayoutPoint = (clientX: number, clientY: number) => {
    const zoom = getRootZoom()
    const scale = zoom > 0 ? zoom : 1
    return { x: clientX / scale, y: clientY / scale }
  }

  const startDrag = (event: React.PointerEvent<HTMLElement>) => {
    if (event.button !== 0) {return}
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    didMoveRef.current = false
    const point = toLayoutPoint(event.clientX, event.clientY)
    dragRef.current = {
      id: event.pointerId,
      dx: point.x - posRef.current.left,
      dy: point.y - posRef.current.top,
      moved: false,
    }
  }

  const moveDrag = (event: React.PointerEvent<HTMLElement>) => {
    const drag = dragRef.current
    if (!drag || drag.id !== event.pointerId) {return}
    const point = toLayoutPoint(event.clientX, event.clientY)
    const nextLeft = point.x - drag.dx
    const nextTop = point.y - drag.dy
    if (Math.abs(nextLeft - posRef.current.left) + Math.abs(nextTop - posRef.current.top) > 3) {
      drag.moved = true
      didMoveRef.current = true
    }
    const size = measure()
    setSafePos(clampPosition(nextLeft, nextTop, size.width, size.height))
  }

  const endDrag = (event: React.PointerEvent<HTMLElement>) => {
    const drag = dragRef.current
    if (!drag || drag.id !== event.pointerId) {return}
    dragRef.current = null
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId)
      }
    } catch {
      // 忽略
    }
  }

  return { pos, setPos, elementRef, startDrag, moveDrag, endDrag, didMoveRef }
}

const normalizeKey = (key: string) => {
  if (key === ' ') {return 'Space'}
  if (key === 'Control') {return 'Ctrl'}
  if (key === 'Meta') {return 'Meta'}
  if (key === 'Alt') {return 'Alt'}
  if (key === 'Shift') {return 'Shift'}
  if (key === 'Escape') {return 'Esc'}
  if (key.length === 1) {return key.toUpperCase()}
  return key
}

/** 实时按键悬浮窗（开发者选项） */
export const KeyFloatWindow = () => {
  const t = useTranslate()
  const enabled = useDeveloper((state) => state.keyFloatEnabled)
  const setEnabled = useDeveloper((state) => state.setKeyFloatEnabled)
  const [pressed, setPressed] = useState<string[]>([])
  const drag = useDraggable(initialPosition(220, 96), { width: 220, height: 200 })

  useEffect(() => {
    if (!enabled) {return}
    const domDown = new Map<string, string>()
    const nativeDown = new Map<number, string>()
    const refresh = () => {
      const labels = [...domDown.values(), ...nativeDown.values()]
      setPressed(Array.from(new Set(labels)))
    }
    const onDown = (event: KeyboardEvent) => {
      const code = event.code || event.key
      const label = normalizeKey(event.key)
      if (!code) {return}
      const existing = domDown.get(code)
      if (existing && existing !== label) {
        domDown.set(code, label)
        refresh()
      } else if (!existing) {
        domDown.set(code, label)
        refresh()
      }
    }
    const onUp = (event: KeyboardEvent) => {
      const code = event.code || event.key
      if (domDown.delete(code)) {refresh()}
    }
    const clear = () => {
      domDown.clear()
      nativeDown.clear()
      refresh()
    }
    const unsubscribeNative = subscribeNativeKeyEvents((payload) => {
      if (payload.action === 0) {
        nativeDown.set(payload.keyCode, nativeKeyLabel(payload))
      } else {
        nativeDown.delete(payload.keyCode)
      }
      refresh()
    })
    const bridge = (
      window as unknown as { AndroidApp?: { setKeyFloatActive?: (active: boolean) => void } }
    ).AndroidApp
    bridge?.setKeyFloatActive?.(true)
    window.addEventListener('keydown', onDown, true)
    window.addEventListener('keyup', onUp, true)
    window.addEventListener('blur', clear)
    return () => {
      unsubscribeNative()
      bridge?.setKeyFloatActive?.(false)
      window.removeEventListener('keydown', onDown, true)
      window.removeEventListener('keyup', onUp, true)
      window.removeEventListener('blur', clear)
    }
  }, [enabled])

  if (!enabled) {return null}
  return (
    <div
      ref={(node) => {
        drag.elementRef.current = node
      }}
      className={styles.keyFloat}
      data-ds-no-swipe=""
      style={{ left: drag.pos.left, top: drag.pos.top }}
      role="status"
    >
      <div
        className={styles.floatHeader}
        onPointerDown={drag.startDrag}
        onPointerMove={drag.moveDrag}
        onPointerUp={drag.endDrag}
        onPointerCancel={drag.endDrag}
      >
        <span className={styles.floatTitle}>{t('keyFloatTitle')}</span>
        <button type="button" className={styles.floatClose} onClick={() => setEnabled(false)} aria-label={t('close')}>
          ×
        </button>
      </div>
      <div className={styles.keyFloatBody}>
        {pressed.length === 0 ? (
          <span className={styles.keyFloatIdle}>{t('keyFloatWaiting')}</span>
        ) : (
          pressed.map((key, index) => (
            <span key={`${key}-${index}`} className={styles.keyChip}>
              {key}
            </span>
          ))
        )}
      </div>
    </div>
  )
}
