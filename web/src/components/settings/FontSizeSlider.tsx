import { useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { FONT_SCALE_STEPS } from '../../services/settings.js'
import { getLayoutRect, getRootZoom } from '../../utils/layoutViewport.js'
import styles from './Settings.module.css'

const LAST = FONT_SCALE_STEPS.length - 1
/** 轨道两端各内缩 6px：把比例换算成只用 % 与 px 的 calc，兼容老 WebView */
const trackPercent = (ratio: number) =>
  `calc(${(ratio * 100).toFixed(4)}% + ${(6 * (1 - ratio * 2)).toFixed(2)}px)`

const layoutClientX = (clientX: number): number => {
  const zoom = getRootZoom()
  return zoom !== 1 ? clientX / zoom : clientX
}

/**
 * 字体大小滑块（复刻参考项目）：
 * 细轨道 + 刻度 + 白色圆形拇指，按下拇指轻微放大；点击 / 拖动 / 键盘都可以切换档位。
 */
export const FontSizeSlider = ({
  step,
  onChange,
}: {
  step: number
  onChange: (step: number) => void
}) => {
  const t = useTranslate()
  const trackRef = useRef<HTMLDivElement>(null)
  const draggingRef = useRef(false)
  const [pressed, setPressed] = useState(false)
  const current = Math.max(0, Math.min(LAST, step))

  const updateFromClientX = (clientX: number) => {
    const track = trackRef.current
    if (!track) {
      return
    }
    const rect = getLayoutRect(track)
    if (rect.width <= 0) {
      return
    }
    const x = layoutClientX(clientX)
    const ratio = Math.max(0, Math.min(1, (x - rect.left - 6) / Math.max(1, rect.width - 12)))
    const next = Math.round(ratio * LAST)
    if (next !== current) {
      onChange(next)
    }
  }

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'mouse' && event.button !== 0) {
      return
    }
    event.preventDefault()
    draggingRef.current = true
    setPressed(true)
    try {
      event.currentTarget.setPointerCapture(event.pointerId)
    } catch {
      // 不支持 pointer capture 时退化为普通事件
    }
    updateFromClientX(event.clientX)
  }
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) {
      return
    }
    updateFromClientX(event.clientX)
  }
  const endDrag = (event: PointerEvent<HTMLDivElement>) => {
    draggingRef.current = false
    setPressed(false)
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId)
      }
    } catch {
      // 忽略释放失败
    }
  }
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    let next = current
    if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') {
      next = Math.max(0, current - 1)
    } else if (event.key === 'ArrowRight' || event.key === 'ArrowUp') {
      next = Math.min(LAST, current + 1)
    } else if (event.key === 'Home') {
      next = 0
    } else if (event.key === 'End') {
      next = LAST
    } else {
      return
    }
    event.preventDefault()
    if (next !== current) {
      onChange(next)
    }
  }

  return (
    <div className={styles.fontSlider}>
      <div className={styles.fontSliderLabels}>
        <span className={styles.fontSliderSmallA}>A</span>
        <span
          className={styles.fontSliderStandard}
          style={{ left: trackPercent(2 / LAST) }}
        >
          {t('fontSizeStandard')}
        </span>
        <span className={styles.fontSliderLargeA}>A</span>
      </div>
      <div
        ref={trackRef}
        className={styles.fontSliderTrack}
        role="slider"
        tabIndex={0}
        aria-label={t('settingsFontSize')}
        aria-valuemin={0}
        aria-valuemax={LAST}
        aria-valuenow={current}
        aria-valuetext={String(FONT_SCALE_STEPS[current])}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onKeyDown={onKeyDown}
      >
        {Array.from({ length: FONT_SCALE_STEPS.length }, (_, index) => (
          <span
            key={index}
            className={styles.fontSliderTick}
            style={{ left: trackPercent(index / LAST) }}
          />
        ))}
        <span
          className={styles.fontSliderThumb}
          style={{
            left: trackPercent(current / LAST),
            transform: `translate(-50%, -50%) scale(${pressed ? 1.2 : 1})`,
          }}
        />
      </div>
    </div>
  )
}
