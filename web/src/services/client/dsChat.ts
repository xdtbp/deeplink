import { translate } from '../../i18n/index.js'
import { nativeDsAccountId } from './dsWeb.js'

/** 本地 DS 网页聊天：隐藏 WebView 引擎执行 PoW + SSE，这里配对事件。 */

type Bridge = {
  start?: (
    accountId: string,
    sessionId: string,
    prompt: string,
    thinking: boolean,
    search: boolean,
    refFileIds: string,
    requestId: string
  ) => void
  regenerate?: (
    accountId: string,
    sessionId: string,
    chatMessageId: string,
    parentMessageId: string,
    thinking: boolean,
    search: boolean,
    requestId: string
  ) => void
  edit?: (
    accountId: string,
    sessionId: string,
    messageId: string,
    prompt: string,
    thinking: boolean,
    search: boolean,
    requestId: string
  ) => void
  stop?: (requestId: string) => void
  upload?: (
    accountId: string,
    base64: string,
    name: string,
    mime: string,
    requestId: string
  ) => void
  download?: (url: string, requestId: string) => void
}

type Handlers = {
  onMeta?: (sessionId: string) => void
  onDelta?: (text: string) => void
  onThinking?: (text: string) => void
  onSearch?: (fragment: Record<string, unknown>) => void
}

type Waiters = {
  handlers: Handlers
  resolve: () => void
  reject: (error: Error) => void
  timer: number
}

const bridge = (): Bridge | undefined =>
  (window as unknown as { AndroidDsChat?: Bridge }).AndroidDsChat

const waiters = new Map<string, Waiters>()
type UploadWaiter = { resolve: (id: string) => void; reject: (error: Error) => void; timer: number }
type DownloadWaiter = {
  resolve: (value: { base64: string; mime: string }) => void
  reject: (error: Error) => void
  timer: number
}
const uploadWaiters = new Map<string, UploadWaiter>()
const downloadWaiters = new Map<string, DownloadWaiter>()
let seq = 0

const finish = (requestId: string) => {
  const waiter = waiters.get(requestId)
  if (!waiter) return
  waiters.delete(requestId)
  window.clearTimeout(waiter.timer)
  waiter.resolve()
}

const fail = (requestId: string, message: string) => {
  const waiter = waiters.get(requestId)
  if (!waiter) return
  waiters.delete(requestId)
  window.clearTimeout(waiter.timer)
  waiter.reject(new Error(message))
}

const installSinks = () => {
  const holder = window as unknown as {
    __dsChatMeta?: (payload: { requestId: string; sessionId: string }) => void
    __dsChatDelta?: (payload: { requestId: string; kind: string; text: string }) => void
    __dsChatSearch?: (payload: { requestId: string; fragment: unknown }) => void
    __dsChatDone?: (payload: { requestId: string; usage: number }) => void
    __dsChatError?: (payload: { requestId: string; message: string }) => void
  }
  holder.__dsChatMeta = (payload) => {
    waiters.get(payload.requestId)?.handlers.onMeta?.(payload.sessionId)
  }
  holder.__dsChatDelta = (payload) => {
    const waiter = waiters.get(payload.requestId)
    if (!waiter) return
    if (payload.kind === 'THINK') waiter.handlers.onThinking?.(payload.text)
    else waiter.handlers.onDelta?.(payload.text)
  }
  holder.__dsChatSearch = (payload) => {
    const raw = payload.fragment
    const fragment =
      typeof raw === 'string'
        ? (() => {
            try {
              return JSON.parse(raw) as Record<string, unknown>
            } catch {
              return null
            }
          })()
        : (raw as Record<string, unknown> | null)
    if (fragment) {
      waiters.get(payload.requestId)?.handlers.onSearch?.(fragment)
    }
  }
  holder.__dsChatDone = (payload) => {
    // 用量由官方回包带出，但界面暂不展示；这里只负责结束这一轮
    finish(payload.requestId)
  }
  holder.__dsChatError = (payload) => {
    fail(payload.requestId, payload.message || translate('dsChatSendFailed'))
  }
  const uploadHolder = window as unknown as {
    __dsChatUploaded?: (payload: { requestId: string; fileId: string }) => void
    __dsChatUploadError?: (payload: { requestId: string; message: string }) => void
  }
  uploadHolder.__dsChatUploaded = (payload) => {
    const waiter = uploadWaiters.get(payload.requestId)
    if (waiter) {
      uploadWaiters.delete(payload.requestId)
      window.clearTimeout(waiter.timer)
      waiter.resolve(payload.fileId)
    }
  }
  uploadHolder.__dsChatUploadError = (payload) => {
    const waiter = uploadWaiters.get(payload.requestId)
    if (waiter) {
      uploadWaiters.delete(payload.requestId)
      window.clearTimeout(waiter.timer)
      waiter.reject(new Error(payload.message || translate('dsChatUploadFailed')))
    }
  }
  const downloadHolder = window as unknown as {
    __dsChatDownloaded?: (payload: {
      requestId: string
      base64: string
      mime: string
    }) => void
    __dsChatDownloadError?: (payload: { requestId: string; message: string }) => void
  }
  downloadHolder.__dsChatDownloaded = (payload) => {
    const waiter = downloadWaiters.get(payload.requestId)
    if (waiter) {
      downloadWaiters.delete(payload.requestId)
      window.clearTimeout(waiter.timer)
      waiter.resolve({ base64: payload.base64, mime: payload.mime })
    }
  }
  downloadHolder.__dsChatDownloadError = (payload) => {
    const waiter = downloadWaiters.get(payload.requestId)
    if (waiter) {
      downloadWaiters.delete(payload.requestId)
      window.clearTimeout(waiter.timer)
      waiter.reject(new Error(payload.message || translate('dsChatDownloadFailed')))
    }
  }
}
installSinks()

/**
 * 发送一轮 DS 网页消息。sessionId 为空表示新建会话，原生会通过 onMeta 返回官方 id。
 */
export const streamDsWebChat = ({
  source,
  sessionId,
  text,
  thinking,
  search,
  refFileIds = [],
  signal,
  handlers,
}: {
  source: string
  sessionId: string
  text: string
  thinking: boolean
  search: boolean
  refFileIds?: string[]
  signal: AbortSignal
  handlers: Handlers
}): Promise<void> => {
  const api = bridge()
  if (!api?.start) {
    return Promise.reject(new Error(translate('dsChatNativeSendRequired')))
  }
  const requestId = `ds-chat:${++seq}`
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => fail(requestId, translate('dsChatSendTimeout')), 5 * 60_000)
    waiters.set(requestId, { handlers, resolve, reject, timer })
    const onAbort = () => {
      api.stop?.(requestId)
      fail(requestId, translate('dsChatStopped'))
    }
    if (signal.aborted) {
      onAbort()
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })
    api.start?.(
      nativeDsAccountId(source),
      sessionId,
      text,
      thinking,
      search,
      JSON.stringify(refFileIds),
      requestId
    )
  })
}

const blobToBase64 = (blob: Blob): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const text = String(reader.result || '')
      resolve(text.slice(text.indexOf(',') + 1))
    }
    reader.onerror = () => reject(new Error(translate('dsChatReadAttachmentFailed')))
    reader.readAsDataURL(blob)
  })

/** 通过隐藏 DS 网页 WebView 下载附件（绕开 WebView 的跨域限制） */
export const downloadDsWebUrl = async (url: string): Promise<Blob> => {
  const api = bridge()
  if (!api?.download) {
    throw new Error(translate('dsChatNativeDownloadRequired'))
  }
  const requestId = `ds-download:${++seq}`
  const { base64, mime } = await new Promise<{ base64: string; mime: string }>(
    (resolve, reject) => {
      const timer = window.setTimeout(() => {
        downloadWaiters.delete(requestId)
        reject(new Error(translate('dsChatDownloadTimeout')))
      }, 90_000)
      downloadWaiters.set(requestId, { resolve, reject, timer })
      api.download?.(url, requestId)
    }
  )
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i)
  }
  return new Blob([bytes], { type: mime || 'application/octet-stream' })
}

/** 上传一个附件到 DS 网页，返回官方 file id */
export const uploadDsWebFile = async (
  source: string,
  blob: Blob,
  name: string,
  mime: string,
  signal?: AbortSignal
): Promise<string> => {
  const api = bridge()
  if (!api?.upload) {
    throw new Error(translate('dsChatNativeUploadRequired'))
  }
  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError')
  }
  const base64 = await blobToBase64(blob)
  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError')
  }
  const requestId = `ds-upload:${++seq}`
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      window.clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    const timer = window.setTimeout(() => {
      cleanup()
      uploadWaiters.delete(requestId)
      reject(new Error(translate('dsChatUploadTimeout')))
    }, 120_000)
    const onAbort = () => {
      cleanup()
      uploadWaiters.delete(requestId)
      try {
        api.stop?.(requestId)
      } catch {
        // ignore
      }
      reject(new DOMException('Aborted', 'AbortError'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    uploadWaiters.set(requestId, {
      resolve: (id) => {
        cleanup()
        resolve(id)
      },
      reject: (error) => {
        cleanup()
        reject(error)
      },
      timer,
    })
    api.upload?.(nativeDsAccountId(source), base64, name, mime || blob.type, requestId)
  })
}

/**
 * 本地 DS 账号的重新生成：由原生层直接调官方 `/api/v0/chat/regenerate`，
 * 不经过中继服务器（中继拿不到本机令牌）。事件与发送共用同一套 waiters。
 */
export const editDsWebChat = ({
  source,
  sessionId,
  messageId,
  prompt,
  thinking,
  search,
  signal,
  handlers,
}: {
  source: string
  sessionId: string
  messageId: string
  prompt: string
  thinking: boolean
  search: boolean
  signal: AbortSignal
  handlers: Handlers
}): Promise<void> => {
  const api = bridge()
  if (!api?.edit) {
    return Promise.reject(new Error(translate('dsChatNativeEditRequired')))
  }
  const requestId = `ds-edit:${++seq}`
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => fail(requestId, translate('dsChatEditTimeout')), 5 * 60_000)
    waiters.set(requestId, { handlers, resolve, reject, timer })
    const onAbort = () => {
      api.stop?.(requestId)
      fail(requestId, translate('dsChatStopped'))
    }
    if (signal.aborted) {
      onAbort()
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })
    api.edit?.(
      nativeDsAccountId(source),
      sessionId,
      messageId,
      prompt,
      thinking,
      search,
      requestId
    )
  })
}

export const regenerateDsWebChat = ({
  source,
  sessionId,
  chatMessageId,
  parentMessageId,
  thinking,
  search,
  signal,
  handlers,
}: {
  source: string
  sessionId: string
  chatMessageId: string
  parentMessageId: string
  thinking: boolean
  search: boolean
  signal: AbortSignal
  handlers: Handlers
}): Promise<void> => {
  const api = bridge()
  if (!api?.regenerate) {
    return Promise.reject(new Error(translate('dsChatNativeRegenerateRequired')))
  }
  const requestId = `ds-regen:${++seq}`
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => fail(requestId, translate('dsChatRegenerateTimeout')), 5 * 60_000)
    waiters.set(requestId, { handlers, resolve, reject, timer })
    const onAbort = () => {
      api.stop?.(requestId)
      fail(requestId, translate('dsChatStopped'))
    }
    if (signal.aborted) {
      onAbort()
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })
    api.regenerate?.(
      nativeDsAccountId(source),
      sessionId,
      chatMessageId,
      parentMessageId,
      thinking,
      search,
      requestId
    )
  })
}
