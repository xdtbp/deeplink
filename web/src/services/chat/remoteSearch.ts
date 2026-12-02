import { relayFetch, syncServer } from '../relay.js'
import type { SearchMatch } from './search.js'

/**
 * 服务端搜索：服务器优先模式下，把关键词交给同步服务器，
 * 由它解压 payload 匹配标题和正文，客户端只拿命中片段。
 * 失败（没中继 / 网络 / 非 2xx）返回 null，调用方回退本地搜索。
 */
export const searchRemote = async (
  query: string,
  signal?: AbortSignal
): Promise<SearchMatch[] | null> => {
  const server = syncServer()
  if (!server) {
    return null
  }
  try {
    const path = `/api/v1/search?q=${encodeURIComponent(query)}&scope=all&limit=50`
    const response = await relayFetch(server, path, { signal })
    if (!response.ok) {
      return null
    }
    const body = (await response.json()) as {
      hits?: {
        id: string
        title?: string
        updatedAt?: number
        matchIn?: string
        snippet?: string
      }[]
    }
    return (body.hits ?? []).map((hit) => ({
      sessionId: hit.id,
      sessionTitle: hit.title || '',
      updatedAt: hit.updatedAt ?? 0,
      // 服务端不区分消息角色，正文命中统称 AI，避免把用户的话标成「我」
      kind: hit.matchIn === 'title' ? 'title' : 'assistant',
      snippet: hit.snippet || '',
    }))
  } catch {
    return null
  }
}
