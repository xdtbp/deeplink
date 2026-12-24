/**
 * 原生存储统计：Android 应用数据目录可能远大于 IndexedDB 里的聊天/附件，
 * 差额主要来自 WebView 缓存与代码缓存。这里只做只读统计与缓存清理。
 */

type Bridge = {
  storageInfo?: (requestId: string) => void
  clearWebCache?: (requestId: string) => void
  clearTempCache?: (requestId: string) => void
}

type Payload = {
  requestId: string
  ok: boolean
  total?: number
  webview?: number
  cache?: number
  tempCache?: number
  asr?: number
  software?: number
  webviewData?: number
  webviewCache?: number
  other?: number
  appSize?: number
  userData?: number
  systemData?: number
  systemCache?: number
  error?: string
}

export type NativeStorage = {
  total: number
  webview: number
  cache: number
  tempCache: number
  asr: number
  software: number
  webviewData: number
  webviewCache: number
  other: number
  appSize: number
  userData: number
  systemData: number
  systemCache: number
}

const bridge = (): Bridge | undefined =>
  (window as unknown as { AndroidFile?: Bridge }).AndroidFile

const waiters = new Map<string, (payload: Payload) => void>()
export type ClearWebCacheResult = { freed: number; cache: number }
export type ClearTempCacheResult = { freed: number; tempCache: number }
const clearWaiters = new Map<string, (payload: ClearWebCacheResult | null) => void>()
const tempClearWaiters = new Map<string, (payload: ClearTempCacheResult | null) => void>()
let seq = 0

const installSink = () => {
  const holder = window as unknown as {
    __dsStorageInfo?: (payload: Payload) => void
    __dsWebCacheCleared?: (payload: {
      requestId?: string
      ok?: boolean
      freed?: number
      cache?: number
    }) => void
    __dsTempCacheCleared?: (payload: {
      requestId?: string
      ok?: boolean
      freed?: number
      tempCache?: number
    }) => void
  }
  holder.__dsStorageInfo = (payload) => {
    const waiter = payload?.requestId ? waiters.get(payload.requestId) : undefined
    if (waiter) {
      waiters.delete(payload.requestId)
      waiter(payload)
    }
  }
  holder.__dsWebCacheCleared = (payload) => {
    const requestId = payload?.requestId
    const waiter = requestId ? clearWaiters.get(requestId) : undefined
    if (waiter && requestId) {
      clearWaiters.delete(requestId)
      waiter(
        payload && payload.ok !== false
          ? { freed: Number(payload.freed) || 0, cache: Number(payload.cache) || 0 }
          : null
      )
    }
  }
  holder.__dsTempCacheCleared = (payload) => {
    const requestId = payload?.requestId
    const waiter = requestId ? tempClearWaiters.get(requestId) : undefined
    if (waiter && requestId) {
      tempClearWaiters.delete(requestId)
      waiter(
        payload && payload.ok !== false
          ? { freed: Number(payload.freed) || 0, tempCache: Number(payload.tempCache) || 0 }
          : null
      )
    }
  }
}
installSink()

export const nativeStorageSupported = (): boolean =>
  typeof bridge()?.storageInfo === 'function'

export const readNativeStorage = (): Promise<NativeStorage | null> =>
  new Promise((resolve) => {
    const api = bridge()
    if (!api?.storageInfo) {
      resolve(null)
      return
    }
    const requestId = `storage:${++seq}`
    const timer = window.setTimeout(() => {
      waiters.delete(requestId)
      resolve(null)
    }, 8000)
    waiters.set(requestId, (payload) => {
      window.clearTimeout(timer)
      if (!payload.ok) {
        resolve(null)
        return
      }
      resolve({
        total: Number(payload.total) || 0,
        webview: Number(payload.webview) || 0,
        cache: Number(payload.cache) || 0,
        tempCache: Number(payload.tempCache) || 0,
        asr: Number(payload.asr) || 0,
        software: Number(payload.software) || 0,
        webviewData: Number(payload.webviewData) || 0,
        webviewCache: Number(payload.webviewCache) || 0,
        other: Number(payload.other) || 0,
        appSize: Number(payload.appSize) || 0,
        userData: Number(payload.userData) || 0,
        systemData: typeof payload.systemData === 'number' ? payload.systemData : -1,
        systemCache: typeof payload.systemCache === 'number' ? payload.systemCache : -1,
      })
    })
    api.storageInfo?.(requestId)
  })

/** 清理 WebView HTTP/GPU/代码缓存；等待原生删完磁盘缓存后再返回，避免界面数字没刷新 */
export const clearNativeWebCache = (): Promise<ClearWebCacheResult | null> =>
  new Promise((resolve) => {
    const api = bridge()
    if (!api?.clearWebCache) {
      resolve(null)
      return
    }
    const requestId = `webcache:${++seq}`
    const timer = window.setTimeout(() => {
      clearWaiters.delete(requestId)
      resolve(null)
    }, 8000)
    clearWaiters.set(requestId, (payload) => {
      window.clearTimeout(timer)
      resolve(payload)
    })
    api.clearWebCache?.(requestId)
  })

/** 清理临时缓存（相册缩略图、更新包、临时打开文件等），多轮重试后返回实际剩余 */
export const clearNativeTempCache = (): Promise<ClearTempCacheResult | null> =>
  new Promise((resolve) => {
    const api = bridge()
    if (!api?.clearTempCache) {
      resolve(null)
      return
    }
    const requestId = `tempcache:${++seq}`
    const timer = window.setTimeout(() => {
      tempClearWaiters.delete(requestId)
      resolve(null)
    }, 8000)
    tempClearWaiters.set(requestId, (payload) => {
      window.clearTimeout(timer)
      resolve(payload)
    })
    api.clearTempCache?.(requestId)
  })
