import { clientFetch, clientServer } from './client/api.js'
import { normalizeUrl } from './relay.js'
import { downloadDsWebUrl } from './client/dsChat.js'

/**
 * 取远端附件原件。
 *
 * 中继自家的文件接口要 `x-relay-token`（普通 fetch / <img src> 会 401），
 * DS 官方附件受跨域限制，所以分三段：自身中继 → 普通 fetch → 隐藏 WebView。
 */
export const fetchRemoteBlob = async (url: string): Promise<Blob> => {
  const server = clientServer()
  const base = server ? normalizeUrl(server.url) : ''
  if (base && url.startsWith(base)) {
    try {
      const response = await clientFetch(url.slice(base.length) || '/', {
        headers: { Accept: '*/*' },
      })
      if (response.ok) {
        return await response.blob()
      }
    } catch {
      // 没有中继密钥等情况：继续走普通 fetch / WebView 兜底
    }
  }
  try {
    const response = await fetch(url)
    if (response.ok) {
      return await response.blob()
    }
  } catch {
    // 继续走原生兜底
  }
  return downloadDsWebUrl(url)
}
