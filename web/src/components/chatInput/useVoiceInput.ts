import { useCallback, useEffect, useRef, useState } from 'react'
import type { TranslationMessage } from '../../i18n/index.js'
import { transcribe } from '../../services/api/speech.js'
import { startRecording, type Recording } from '../../services/speech/recorder.js'
import { hasNativeVoice, startNativeRecording } from '../../services/speech/nativeVoice.js'
import { useSettings } from '../../services/settings.js'
import { showToast } from '../base/toastState.js'

export type VoiceInputStatus = 'idle' | 'recording' | 'transcribing'

/**
 * 录音依赖 getUserMedia，只在安全上下文可用（HTTPS、localhost、file://）。
 * 普通 HTTP 页面上直接禁用入口，避免点击后必然失败。
 */
const AVAILABLE = typeof window === 'undefined' || window.isSecureContext !== false

const describeRecordingError = (error: unknown): TranslationMessage => {
  if (error instanceof DOMException) {
    if (error.name === 'NotAllowedError' || error.name === 'SecurityError') {
      return { key: 'voiceInputPermissionDenied' }
    }
    if (error.name === 'NotFoundError') {
      return { key: 'voiceInputNoDevice' }
    }
    if (error.name === 'NotReadableError' || error.name === 'AbortError') {
      return { key: 'voiceInputDeviceBusy' }
    }
  }
  return { key: 'voiceInputFailed' }
}

/**
 * 语音输入（oneshot）：点击开始录音，再次点击结束并转写，结果交给 onText 填入输入框。
 * 转写中再次点击取消。录满 120 秒自动结束。
 */
export const useVoiceInput = (onText: (text: string) => void) => {
  const [status, setStatus] = useState<VoiceInputStatus>('idle')
  /** 本次录音已录秒数，只在录音中递增 */
  const [seconds, setSeconds] = useState(0)
  const recordingRef = useRef<Recording | null>(null)
  const controllerRef = useRef<AbortController | null>(null)
  const operationRef = useRef(0)
  const finishingRef = useRef<number | null>(null)
  const onTextRef = useRef(onText)
  onTextRef.current = onText

  const cancelOperation = useCallback(() => {
    operationRef.current++
    finishingRef.current = null
    recordingRef.current?.cancel()
    recordingRef.current = null
    controllerRef.current?.abort()
    controllerRef.current = null
  }, [])

  const cancel = useCallback(() => {
    cancelOperation()
    setStatus('idle')
  }, [cancelOperation])

  const finish = useCallback(async () => {
    const operation = operationRef.current
    const recording = recordingRef.current
    if (!recording) {
      // 录音到时限自动结束后松手会再次触发 finish；此时转写已在收尾，不能当取消处理。
      if (finishingRef.current !== operation) {
        // 仍在等待麦克风授权时也允许取消；迟到的录音对象会立即释放。
        cancel()
      }
      return
    }
    if (finishingRef.current === operation) {
      return
    }
    finishingRef.current = operation
    recordingRef.current = null
    let controller: AbortController | null = null
    try {
      let audio: Blob | null
      try {
        audio = await recording.stop()
      } finally {
        recording.cancel()
      }
      if (operationRef.current !== operation) {
        return
      }
      if (!audio || audio.size === 0) {
        showToast({ key: 'voiceInputEmpty' })
        return
      }
      controller = new AbortController()
      controllerRef.current = controller
      setStatus('transcribing')
      const text = await transcribe(useSettings.getState().apiKey ?? '', audio, controller.signal)
      if (controller.signal.aborted || operationRef.current !== operation) {
        return
      }
      if (text.trim()) {
        onTextRef.current(text.trim())
      } else {
        showToast({ key: 'voiceInputEmpty' })
      }
    } catch (error) {
      if (operationRef.current === operation && !controller?.signal.aborted) {
        const detail = error instanceof Error ? error.message : ''
        showToast(detail.includes('本地语音') || /local speech/i.test(detail) ? detail : { key: 'voiceInputFailed' })
      }
    } finally {
      if (finishingRef.current === operation) {
        finishingRef.current = null
      }
      if (operationRef.current === operation) {
        controllerRef.current = null
        setStatus('idle')
      }
    }
  }, [cancel])

  /** 长按开始录音：仅在空闲态触发一次 */
  const start = useCallback(async () => {
    if (!AVAILABLE || status !== 'idle') {
      return
    }
    const operation = ++operationRef.current
    finishingRef.current = null
    setStatus('recording')
    const onLimit = () => {
      if (operationRef.current === operation) {
        showToast({ key: 'voiceInputLimitReached' })
        void finish()
      }
    }
    try {
      // 优先用原生 AudioRecord（WebView 的 getUserMedia 在部分机型/模拟器上采不到音频）；
      // 只有“没有输入设备 / 打不开麦克风”时才回退到网页录音。
      let recording: Recording | null = null
      if (hasNativeVoice()) {
        try {
          recording = await startNativeRecording(onLimit)
        } catch (error) {
          const name = error instanceof DOMException ? error.name : ''
          if (name !== 'NotFoundError' && name !== 'NotReadableError') {
            throw error
          }
          recording = await startRecording(onLimit)
        }
      } else {
        recording = await startRecording(onLimit)
      }
      if (operationRef.current !== operation) {
        recording.cancel()
        return
      }
      recordingRef.current = recording
    } catch (error) {
      if (operationRef.current === operation) {
        setStatus('idle')
        showToast(describeRecordingError(error))
      }
    }
  }, [status, finish])

  useEffect(() => {
    if (status !== 'recording') {
      return
    }
    const startedAt = Date.now()
    setSeconds(0)
    // 半秒刷新一次，让显示的秒数与实际录音时长保持一致
    const timer = setInterval(() => {
      setSeconds(Math.floor((Date.now() - startedAt) / 1000))
    }, 500)
    return () => clearInterval(timer)
  }, [status])

  useEffect(() => cancelOperation, [cancelOperation])

  /** 当前录音的频谱分析节点，未录音时为 null */
  const getAnalyser = useCallback(() => recordingRef.current?.analyser ?? null, [])

  return { status, seconds, getAnalyser, start, finish, cancel, available: AVAILABLE }
}
