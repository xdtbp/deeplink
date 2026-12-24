import { translate } from '../i18n/index.js'
import { useRelay } from './relay.js'

/** 本地 ASR 可选模型（与原生 LocalAsr.kt 的 id 一一对应） */
export const LOCAL_ASR_MODELS = [
  { id: 'paraformer-zh-small', labelKey: 'localAsrModelParaformer' },
  { id: 'zipformer-small', labelKey: 'localAsrModelZipformer' },
  { id: 'sensevoice-int8', labelKey: 'localAsrModelSensevoice' },
] as const

export const LOCAL_DEFAULT_MODEL = 'paraformer-zh-small'

export const LOCAL_SPEECH_VALUE = 'local:local'

export type LocalAsrStatusPayload = {
  modelId: string
  state: string
  progress?: number
  error?: string
}

type Bridge = {
  localAsrStatus?: (modelId: string) => string
  localAsrDownload?: (modelId: string) => void
  localAsrTranscribe?: (base64: string, modelId: string, requestId: string) => void
  localAsrRelease?: () => void
  localAsrClear?: () => number | string
}

type ResultPayload = {
  requestId: string
  ok: boolean
  text?: string
  error?: string
}

const bridge = (): Bridge | undefined =>
  (window as unknown as { AndroidVoice?: Bridge }).AndroidVoice

export const localAsrSupported = (): boolean =>
  typeof bridge()?.localAsrTranscribe === 'function'

export const selectedLocalAsrModel = (): string => useRelay.getState().localAsrModel

export const localAsrStatus = (
  modelId: string
): {
  ready: boolean
  downloading: boolean
  progress: number
  path?: string
  error?: string
} => {
  try {
    const raw = bridge()?.localAsrStatus?.(modelId)
    if (!raw) {
      return { ready: false, downloading: false, progress: 0 }
    }
    const parsed = JSON.parse(raw) as {
      ok?: boolean
      ready?: boolean
      downloading?: boolean
      progress?: number
      path?: string
      error?: string
    }
    return {
      ready: parsed.ready === true,
      downloading: parsed.downloading === true,
      progress: typeof parsed.progress === 'number' ? parsed.progress : 0,
      path: parsed.path,
      error: parsed.error,
    }
  } catch {
    return { ready: false, downloading: false, progress: 0 }
  }
}

export const downloadLocalAsrModel = (modelId: string) => {
  bridge()?.localAsrDownload?.(modelId)
}

export const clearLocalAsrModels = (): number => {
  try {
    const freed = Number(bridge()?.localAsrClear?.())
    return Number.isFinite(freed) ? freed : 0
  } catch {
    return 0
  }
}

const statusListeners = new Set<(payload: LocalAsrStatusPayload) => void>()

export const subscribeLocalAsrStatus = (
  listener: (payload: LocalAsrStatusPayload) => void
): (() => void) => {
  statusListeners.add(listener)
  return () => {
    statusListeners.delete(listener)
  }
}

const waiters = new Map<string, (payload: ResultPayload) => void>()
let seq = 0

const installSink = () => {
  const w = window as unknown as {
    __dsLocalAsrResult?: (payload: ResultPayload) => void
    __dsLocalAsrStatus?: (payload: LocalAsrStatusPayload) => void
  }
  w.__dsLocalAsrResult = (payload) => {
    const waiter = payload?.requestId ? waiters.get(payload.requestId) : undefined
    if (waiter) {
      waiters.delete(payload.requestId)
      waiter(payload)
      if (waiters.size === 0 && document.visibilityState === 'hidden') {
        releaseLocalAsrEngine()
      }
    }
  }
  w.__dsLocalAsrStatus = (payload) => {
    if (!payload || typeof payload.modelId !== 'string') {
      return
    }
    for (const listener of statusListeners) {
      try {
        listener(payload)
      } catch {
        // 单个监听器异常不影响其他监听器
      }
    }
  }
}
installSink()

const releaseLocalAsrEngine = () => {
  if (waiters.size > 0) {
    return
  }
  try {
    bridge()?.localAsrRelease?.()
  } catch {
    // ignore
  }
}

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      releaseLocalAsrEngine()
    }
  })
  window.addEventListener('pagehide', releaseLocalAsrEngine)
  const memoryHolder = window as unknown as { __dsMemoryTrim?: () => void }
  const previousTrim = memoryHolder.__dsMemoryTrim
  memoryHolder.__dsMemoryTrim = () => {
    previousTrim?.()
    releaseLocalAsrEngine()
  }
}

/** 用户首次主动使用语音识别且当前出口为本地模型时，才启动模型下载 */
export const prepareLocalAsrOnUse = (): void => {
  if (!localAsrSupported()) {
    return
  }
  const modelId = selectedLocalAsrModel() || LOCAL_DEFAULT_MODEL
  const status = localAsrStatus(modelId)
  if (!status.ready && !status.downloading) {
    downloadLocalAsrModel(modelId)
  }
}

const blobToBase64 = (blob: Blob): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const dataUrl = String(reader.result ?? '')
      const comma = dataUrl.indexOf(',')
      resolve(comma >= 0 ? dataUrl.slice(comma + 1) : '')
    }
    reader.onerror = () => reject(reader.error ?? new Error(translate('localAsrRecordReadFailed')))
    reader.readAsDataURL(blob)
  })

/** 用 sherpa-onnx 在设备本地识别 WAV */
export const transcribeLocalAsr = async (
  audio: Blob,
  modelId: string,
  signal?: AbortSignal
): Promise<string> => {
  const api = bridge()
  if (!api?.localAsrTranscribe) {
    throw new Error(translate('localAsrPackageUnsupported'))
  }
  const base64 = await blobToBase64(audio)
  const requestId = `local-asr:${++seq}`
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => {
      waiters.delete(requestId)
      reject(new Error(translate('localAsrTimeout')))
    }, 120_000)
    const finish = (payload: ResultPayload) => {
      window.clearTimeout(timer)
      if (payload.ok) {
        resolve(payload.text ?? '')
      } else {
        reject(new Error(payload.error || translate('localAsrFailed')))
      }
    }
    waiters.set(requestId, finish)
    const onAbort = () => {
      waiters.delete(requestId)
      window.clearTimeout(timer)
      api.localAsrRelease?.()
      reject(new DOMException('Aborted', 'AbortError'))
    }
    if (signal?.aborted) {
      onAbort()
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    api.localAsrTranscribe?.(base64, modelId, requestId)
  })
}
