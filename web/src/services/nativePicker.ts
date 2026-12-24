/**
 * 原生相机 / 文件选择器桥接。
 * 旧版 WebView 在 onShowFileChooser 里自行构造 ACTION_IMAGE_CAPTURE 与 ACTION_OPEN_DOCUMENT；
 * MyGo 默认的文件选择行为与旧版不一致，这里通过插件提供同等能力。
 */

type NativePickerItem = {
  name?: string
  mime?: string
  size?: number
  url?: string
}

type PickerState = {
  state?: string
  error?: string
  files?: NativePickerItem[]
  skipped?: number
}

type PickerBridge = {
  capturePhoto?: () => boolean
  pickFiles?: (accepts: string, multiple?: boolean) => boolean
  pickImages?: (multiple?: boolean) => boolean
  state?: () => string
  reset?: () => void
}

const pickerBridge = (): PickerBridge | undefined =>
  (window as unknown as { AndroidPicker?: PickerBridge }).AndroidPicker

export const hasNativeCamera = () => Boolean(pickerBridge()?.capturePhoto)
export const hasNativeFilePicker = () => Boolean(pickerBridge()?.pickFiles)
export const hasNativeGalleryPicker = () => Boolean(pickerBridge()?.pickImages)

const sleep = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms))

let pickerActive = false
let lastSkipped = 0

/** 取出上一次原生选择器因超过大小上限而跳过的文件数 */
export const consumeNativePickerSkipped = (): number => {
  const count = lastSkipped
  lastSkipped = 0
  return count
}

const waitForResult = async (bridge: PickerBridge, timeoutMs: number): Promise<PickerState> => {
  const deadline = Date.now() + timeoutMs
  let idleSince = 0
  for (;;) {
    let info: PickerState = {}
    try {
      info = JSON.parse(bridge.state?.() || '{}') as PickerState
    } catch {
      info = {}
    }
    const state = info.state || 'idle'
    if (state === 'ready' || state === 'cancelled' || state === 'error') {
      return info
    }
    if (state === 'idle') {
      // 原生还没切到 picking（权限弹窗/主线程调度）时给一点缓冲，避免误判
      if (idleSince === 0) {
        idleSince = Date.now()
      } else if (Date.now() - idleSince > 1500) {
        return { state: 'cancelled' }
      }
    } else {
      idleSince = 0
    }
    if (Date.now() > deadline) {
      return { state: 'error', error: 'timeout' }
    }
    await sleep(120)
  }
}

const fetchFiles = async (items: NativePickerItem[]): Promise<File[]> => {
  const files: File[] = []
  for (const item of items) {
    if (!item.url) {
      continue
    }
    try {
      const res = await fetch(`${item.url}?v=${Date.now()}`, { cache: 'no-store' })
      if (!res.ok) {
        continue
      }
      const blob = await res.blob()
      const name = item.name || `file-${files.length + 1}`
      const type = item.mime || blob.type || ''
      files.push(new File([blob], name, { type }))
    } catch {
      // 单个文件读取失败不影响其余文件
    }
  }
  return files
}

const runNativePicker = async (
  start: (bridge: PickerBridge) => boolean,
  timeoutMs: number
): Promise<File[] | null> => {
  const bridge = pickerBridge()
  if (!bridge) {
    return null
  }
  if (pickerActive) {
    return []
  }
  pickerActive = true
  lastSkipped = 0
  try {
    try {
      bridge.reset?.()
    } catch {
      // 清理旧临时文件失败不阻塞本次选择
    }
    const started = start(bridge)
    if (!started) {
      throw new Error('picker start failed')
    }
    const info = await waitForResult(bridge, timeoutMs)
    if (info.state === 'cancelled' || info.state === 'idle') {
      return []
    }
    if (info.state !== 'ready') {
      throw new Error(info.error || 'picker failed')
    }
    lastSkipped = Math.max(0, Math.floor(Number(info.skipped) || 0))
    const files = await fetchFiles(Array.isArray(info.files) ? info.files : [])
    if (files.length === 0) {
      throw new Error('picker empty')
    }
    return files
  } finally {
    pickerActive = false
    try {
      bridge.reset?.()
    } catch {
      // 忽略清理失败
    }
  }
}

export const capturePhotoNative = (): Promise<File[] | null> => {
  const bridge = pickerBridge()
  if (!bridge?.capturePhoto) {
    return Promise.resolve(null)
  }
  return runNativePicker((api) => api.capturePhoto?.() !== false, 5 * 60 * 1000)
}

export const pickFilesNative = (
  accepts: readonly string[],
  multiple = true
): Promise<File[] | null> => {
  const bridge = pickerBridge()
  if (!bridge?.pickFiles) {
    return Promise.resolve(null)
  }
  const payload = JSON.stringify(accepts)
  return runNativePicker((api) => api.pickFiles?.(payload, multiple) !== false, 5 * 60 * 1000)
}

export const pickImagesNative = (multiple = true): Promise<File[] | null> => {
  const bridge = pickerBridge()
  if (!bridge?.pickImages) {
    return Promise.resolve(null)
  }
  return runNativePicker((api) => api.pickImages?.(multiple) !== false, 5 * 60 * 1000)
}
