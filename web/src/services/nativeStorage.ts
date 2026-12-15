/**
 * 原生存储统计：Android 应用数据目录可能远大于 IndexedDB 里的聊天/附件，
 * 差额主要来自 WebView 缓存与代码缓存。这里只做只读统计与缓存清理。
 */

type Bridge = {
  storageInfo?: (requestId: string) => void
  clearWebCache?: () => void
}

type Payload = {
  requestId: string
  ok: boolean
  total?: number
  webview?: number
  cache?: number
  asr?: number
  error?: string
}

export type NativeStorage = {
  total: number
  webview: number
  cache: number
  asr: number
}

const bridge = (): Bridge | undefined =>
  (window as unknown as { AndroidFile?: Bridge }).AndroidFile

const waiters = new Map<string, (payload: Payload) => void>()
let seq = 0

const installSink = () => {
  ;(window as unknown as { __dsStorageInfo?: (payload: Payload) => void }).__dsStorageInfo = (
    payload
  ) => {
    const waiter = payload?.requestId ? waiters.get(payload.requestId) : undefined
    if (waiter) {
      waiters.delete(payload.requestId)
      waiter(payload)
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
        asr: Number(payload.asr) || 0,
      })
    })
    api.storageInfo?.(requestId)
  })

export const clearNativeWebCache = () => {
  bridge()?.clearWebCache?.()
}
