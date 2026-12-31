import { translate } from '../i18n/index.js'
import { clientFetch, clientServer } from './client/api.js'
import { normalizeUrl } from './relay.js'
import { downloadDsWebUrl, hasDsDownloadBridge } from './client/dsChat.js'

const withTimeoutSignal = <T>(ms: number, fn: (signal: AbortSignal) => Promise<T>): Promise<T> => {
  const controller = new AbortController()
  const timer = window.setTimeout(() => controller.abort(), ms)
  return fn(controller.signal).finally(() => window.clearTimeout(timer))
}

const inflightRemote = new Map<string, Promise<Blob>>()

/**
 * 取远端附件原件。
 *
 * 中继自家的文件接口要 `x-relay-token`（普通 fetch / <img src> 会 401），
 * DS 官方附件受跨域限制，所以分三段：自身中继 → 普通 fetch → 原生下载。
 * 同一地址的并发请求合并成一次，避免重复下载；每段都带超时，避免一直卡住。
 */
export const fetchRemoteBlob = (rawUrl: string): Promise<Blob> => {
  const url = rawUrl.trim()
  const existing = inflightRemote.get(url)
  if (existing) {
    return existing
  }
  const task = fetchRemoteBlobInner(url).finally(() => {
    inflightRemote.delete(url)
  })
  inflightRemote.set(url, task)
  return task
}

const fetchRemoteBlobInner = async (url: string): Promise<Blob> => {
  const server = clientServer()
  const base = server ? normalizeUrl(server.url) : ''
  if (base && url.startsWith(base)) {
    try {
      const response = await withTimeoutSignal(20_000, (signal) =>
        clientFetch(url.slice(base.length) || '/', {
          headers: { Accept: '*/*' },
          signal,
        })
      )
      if (response.ok) {
        return await response.blob()
      }
    } catch {
      // 没有中继密钥等情况：继续走普通 fetch / 原生兜底
    }
  }
  const preferNative = /^https?:/i.test(url) && hasDsDownloadBridge() && !(base && url.startsWith(base))
  if (preferNative) {
    try {
      return await downloadDsWebUrl(url)
    } catch {
      // 原生下载失败时再尝试 WebView fetch
    }
  }
  try {
    const response = await withTimeoutSignal(15_000, (signal) => fetch(url, { signal }))
    if (response.ok) {
      return await response.blob()
    }
  } catch {
    // 继续走原生兜底
  }
  if (preferNative) {
    throw new Error(translate('dsChatDownloadFailed'))
  }
  return downloadDsWebUrl(url)
}
