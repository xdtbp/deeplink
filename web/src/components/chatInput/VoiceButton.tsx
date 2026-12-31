import { clsx } from '../../utils/clsx.js'
import { useRef, useState, type MouseEvent, type PointerEvent } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { IconMicFill16, IconMicOutline16 } from '../base/icons.js'
import { Tooltip } from '../base/Tooltip.js'
import type { VoiceInputStatus } from './useVoiceInput.js'
import styles from './VoiceButton.module.css'

/**
 * 语音输入按钮（按住说话）。
 * 按住开始录音、松手结束并转写；按住时上滑一段距离取消本次输入。
 * 录音中为两层圆：外层半透明光圈 + 内层实心品牌色；
 * 外层先展开、内层随后放大，之后外层按固定节奏呼吸，与音量无关。
 * 按钮左侧显示「录音中 Ns」，窄屏不展示读秒。
 */
export const VoiceButton = ({
  status,
  disabled = false,
  seconds,
  onStart,
  onFinish,
  onCancel,
  onCancelArmedChange,
  variant = 'icon',
}: {
  status: VoiceInputStatus
  /** 非安全上下文中按钮置灰，tooltip 提示录音需要 HTTPS */
  disabled?: boolean
  /** 本次录音已录秒数，录音中显示在按钮左侧 */
  seconds: number
  onStart: () => void
  onFinish: () => void
  onCancel: () => void
  onCancelArmedChange?: (armed: boolean) => void
  variant?: 'icon' | 'panel'
}) => {
  const t = useTranslate()
  const recording = status === 'recording'
  const startYRef = useRef<number | null>(null)
  const cancelArmedRef = useRef(false)
  const [cancelArmed, setCancelArmedState] = useState(false)
  const setCancelArmed = (armed: boolean) => {
    if (cancelArmedRef.current === armed) {
      return
    }
    cancelArmedRef.current = armed
    setCancelArmedState(armed)
    onCancelArmedChange?.(armed)
  }

  const label = disabled
    ? t('voiceInputRequiresHttps')
    : recording
      ? t('voiceReleaseToFinish')
      : status === 'transcribing'
        ? t('voiceInputCancel')
        : t('voiceHoldToRecord')

  const pointerHandlers = {
    onMouseDown: (event: MouseEvent<HTMLButtonElement>) => {
      event.preventDefault()
    },
    onContextMenu: (event: MouseEvent<HTMLButtonElement>) => {
      event.preventDefault()
    },
    onPointerDown: (event: PointerEvent<HTMLButtonElement>) => {
      if (disabled || event.button !== 0) {
        return
      }
      event.preventDefault()
      if (status === 'transcribing') {
        onCancel()
        return
      }
      try {
        event.currentTarget.setPointerCapture(event.pointerId)
      } catch {
        // 不支持 pointer capture 时退化为普通事件
      }
      startYRef.current = event.clientY
      setCancelArmed(false)
      onStart()
    },
    onPointerMove: (event: PointerEvent<HTMLButtonElement>) => {
      const startY = startYRef.current
      if (startY === null) {
        return
      }
      setCancelArmed(startY - event.clientY > 48)
    },
    onPointerUp: (event: PointerEvent<HTMLButtonElement>) => {
      try {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId)
        }
      } catch {
        // 忽略释放失败
      }
      const wasActive = startYRef.current !== null
      const wasCancel = cancelArmedRef.current
      startYRef.current = null
      setCancelArmed(false)
      // 录音到时限自动结束并进入转写后，松手不应再触发结束/取消
      if (wasActive && status === 'recording') {
        if (wasCancel) {
          onCancel()
        } else {
          onFinish()
        }
      }
    },
    onPointerCancel: (event: PointerEvent<HTMLButtonElement>) => {
      try {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId)
        }
      } catch {
        // 忽略释放失败
      }
      startYRef.current = null
      setCancelArmed(false)
      onCancel()
    },
  }

  if (variant === 'panel') {
    const panelLabel = disabled
      ? t('voiceInputRequiresHttps')
      : status === 'recording'
        ? t('voiceReleaseToFinish')
        : status === 'transcribing'
          ? t('voiceInputCancel')
          : t('voiceModeHold')
    return (
      <button
        type="button"
        className={clsx(styles.panelButton, recording && styles.panelRecording, disabled && styles.disabled)}
        aria-label={panelLabel}
        aria-pressed={recording}
        aria-disabled={disabled}
        data-tour="voice"
        draggable={false}
        {...pointerHandlers}
      >
        {status === 'transcribing' ? <span className={styles.loading} /> : null}
        <span>{panelLabel}</span>
      </button>
    )
  }

  return (
    <>
      {recording ? (
        <span className={styles.timer}>
          <span className={styles.timerText}>{t('voiceInputTimer', { seconds })}</span>
          <span
            className={clsx(styles.cancelFlip, cancelArmed && styles.cancelFlipArmed)}
            aria-live="polite"
          >
            <span className={clsx(styles.cancelFace, styles.cancelFaceFront)}>
              {t('voiceSlideToCancel')}
            </span>
            <span className={clsx(styles.cancelFace, styles.cancelFaceBack)}>
              {t('cancel')}
            </span>
          </span>
        </span>
      ) : null}
      <Tooltip content={label}>
        <button
          type="button"
          className={clsx(
            styles.button,
            recording && styles.recording,
            disabled && styles.disabled
          )}
          aria-label={label}
          aria-pressed={recording}
          aria-disabled={disabled}
          data-tour="voice"
          draggable={false}
          {...pointerHandlers}
        >
          {recording ? (
            <span className={styles.active}>
              <span className={styles.halo} />
              <span className={styles.core} />
              <span className={styles.outline}>
                <IconMicOutline16 />
              </span>
              <span className={styles.glyph}>
                <IconMicFill16 />
              </span>
            </span>
          ) : status === 'transcribing' ? (
            <span className={styles.loading} />
          ) : (
            <IconMicOutline16 />
          )}
        </button>
      </Tooltip>
    </>
  )
}
