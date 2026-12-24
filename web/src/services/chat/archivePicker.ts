/**
 * 历史归档选择：走原生文件选择器 + 轮询原生准备状态。
 *
 * 为什么不用 `<input type="file">`：Android WebView 拿到的 content:// 大文件
 * 在部分机型上读不完整（size 为 0 或中途截断），导入必然失败。
 * 也不依赖原生主动回调 JS：页面重载、后台回收都会让一次性回调丢掉。
 * 这里改成：原生选择 → 复制到应用目录 → 前端轮询状态 → 用 fetch 读回普通 Blob。
 */

import { translate } from '../../i18n/index.js'

type AndroidFileBridge = {
  pickArchive?: () => void
  archiveState?: () => string
  resetArchiveState?: () => void
  releaseArchive?: () => void
}

export type ArchiveHandlers = {
  onReady: (file: File) => void
  onError: (message: string) => void
  onBusy: (busy: boolean) => void
}

/** 原生复制好的归档由 Go 桥接层在 bridge.localhost 提供 */
const ARCHIVE_URL = 'https://bridge.localhost/import.zip'
const POLL_INTERVAL = 300
const POLL_TIMEOUT = 8 * 60 * 1000

let handlers: ArchiveHandlers | null = null
let handlersGen = 0
let pickRun = 0
let activePick: Promise<void> | null = null

const bridge = (): AndroidFileBridge | undefined =>
  (window as unknown as { AndroidFile?: AndroidFileBridge }).AndroidFile

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** 原生是否提供归档选择能力 */
export const hasNativeArchivePicker = () => typeof bridge()?.pickArchive === 'function'

/** 设置面板打开时注册，关闭时传 null 注销；注销会中止旧轮询 */
export const registerArchiveHandlers = (next: ArchiveHandlers | null) => {
  handlers = next
  handlersGen += 1
  if (!next) {
    pickRun += 1
    activePick = null
  }
}

const readArchive = async (name: string): Promise<File> => {
  // 带时间戳：即使 WebView 缓存了同名 URL，也不会拿到上一次的文件
  const response = await fetch(`${ARCHIVE_URL}?v=${Date.now()}`, { cache: 'no-store' })
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`)
  }
  const blob = await response.blob()
  return new File([blob], name || 'deepseek_data.zip', { type: 'application/zip' })
}

/** 唤起原生选择器，并轮询等待它把文件复制好 */
export const pickArchiveNative = (): Promise<void> => {
  const native = bridge()
  if (!native?.pickArchive) {
    return Promise.resolve()
  }
  if (activePick) {
    return activePick
  }
  const gen = handlersGen
  const run = ++pickRun
  const current = () => run === pickRun && gen === handlersGen
  const promise = (async () => {
    try {
      native.resetArchiveState?.()
      native.pickArchive?.()
      const deadline = Date.now() + POLL_TIMEOUT
      while (Date.now() < deadline) {
        await sleep(POLL_INTERVAL)
        if (!current()) {
          return
        }
        const raw = native.archiveState?.()
        if (!raw) {
          continue
        }
        let state: { state?: string; name?: string; message?: string } = {}
        try {
          state = JSON.parse(raw) as typeof state
        } catch {
          continue
        }
        if (state.state === 'ready') {
          let file: File | null = null
          let readError: unknown = null
          try {
            file = await readArchive(state.name ?? 'deepseek_data.zip')
          } catch (error) {
            readError = error
          } finally {
            // 删除原生私有目录里的导入包副本（可能上百 MB）
            native.releaseArchive?.()
          }
          if (!current()) {
            return
          }
          if (readError) {
            handlers?.onError(readError instanceof Error ? readError.message : String(readError))
          } else if (file) {
            handlers?.onReady(file)
          }
          return
        }
        if (state.state === 'error') {
          handlers?.onError(state.message ?? translate('fileReadFailed'))
          native.releaseArchive?.()
          return
        }
        if (state.state === 'cancelled') {
          handlers?.onBusy(false)
          return
        }
      }
      if (current()) {
        handlers?.onError(translate('fileReadTimeout'))
      }
    } catch (error) {
      if (current()) {
        handlers?.onError(error instanceof Error ? error.message : String(error))
      }
    }
  })()
  activePick = promise
  void promise.finally(() => {
    if (activePick === promise) {
      activePick = null
    }
  })
  return promise
}
