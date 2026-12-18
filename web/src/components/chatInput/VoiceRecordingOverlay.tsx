import { useEffect, useRef } from 'react'
import { useTranslate } from '../../i18n/index.js'
import styles from './VoiceRecordingOverlay.module.css'

const BAR_COUNT = 45

/**
 * 手机模式「按住说话」的全屏底部浮层：
 * 蓝色渐变升起 + 流体光晕 + 白色提示文案 + 实时波形，支持上滑取消反馈。
 */
export const VoiceRecordingOverlay = ({
  cancelArmed,
  getAnalyser,
}: {
  cancelArmed: boolean
  getAnalyser: () => AnalyserNode | null
}) => {
  const t = useTranslate()
  const barsRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const root = barsRef.current
    if (!root) {
      return
    }
    const bars = Array.from(root.children) as HTMLElement[]
    let frame = 0
    let data = new Float32Array(0)
    const levels = new Float32Array(BAR_COUNT)
    const ranges: { from: number; to: number }[] = []
    let rangeKey = ''
    const buildRanges = (binCount: number, binWidth: number) => {
      ranges.length = 0
      const low = 100
      const high = 4000
      const ratio = high / low
      for (let i = 0; i < BAR_COUNT; i += 1) {
        const f0 = low * ratio ** (i / BAR_COUNT)
        const f1 = low * ratio ** ((i + 1) / BAR_COUNT)
        const from = Math.min(binCount - 1, Math.floor(f0 / binWidth))
        const to = Math.min(binCount, Math.max(from + 1, Math.ceil(f1 / binWidth)))
        ranges.push({ from, to })
      }
    }
    const draw = () => {
      frame = requestAnimationFrame(draw)
      const analyser = getAnalyser()
      if (analyser) {
        const key = `${analyser.context.sampleRate}:${analyser.fftSize}`
        if (key !== rangeKey) {
          rangeKey = key
          buildRanges(analyser.frequencyBinCount, analyser.context.sampleRate / analyser.fftSize)
        }
        if (data.length !== analyser.frequencyBinCount) {
          data = new Float32Array(analyser.frequencyBinCount)
        }
        analyser.getFloatFrequencyData(data)
      }
      const now = performance.now()
      for (let i = 0; i < BAR_COUNT; i += 1) {
        const wave = Math.abs(Math.sin(now / 640 + i * 0.35))
        let target = 0.12 + wave * 0.25
        if (analyser && ranges[i]) {
          let peak = -Infinity
          const { from, to } = ranges[i]
          for (let bin = from; bin < to; bin += 1) {
            peak = Math.max(peak, data[bin] ?? -120)
          }
          target = Math.max(0.05, Math.min(1, (peak + 80) / 55))
          target = target * 0.75 + wave * 0.25
        }
        levels[i] += (target - levels[i]) * (target > levels[i] ? 0.7 : 0.25)
        const height = 6.2 + levels[i] * 47.8
        bars[i].style.transform = `scaleY(${height / 6.2})`
      }
    }
    frame = requestAnimationFrame(draw)
    return () => cancelAnimationFrame(frame)
  }, [getAnalyser])

  return (
    <div
      className={`${styles.overlay} ${cancelArmed ? styles.cancel : ''}`}
      role="status"
      aria-live="polite"
    >
      <div className={styles.fluid} aria-hidden>
        <span className={styles.blobA} />
        <span className={styles.blobB} />
        <span className={styles.blobC} />
      </div>
      <div className={styles.inner}>
        <div className={styles.labelWrap}>
          <span className={styles.label}>{t('voiceRecordingSendHint')}</span>
          <span className={styles.cancelLabel}>{t('voiceRecordingCancelHint')}</span>
        </div>
        <div ref={barsRef} className={styles.waveform} aria-hidden>
          {Array.from({ length: BAR_COUNT }, (_, index) => (
            <span key={index} className={styles.bar} />
          ))}
        </div>
      </div>
    </div>
  )
}
