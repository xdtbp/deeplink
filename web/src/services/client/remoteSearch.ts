import { translate } from '../../i18n/index.js'
import { clientRequest, withQuery } from './api.js'
import { searchDsWebSessions, type DsSearchItem } from './dsWeb.js'
import { fetchClientSession } from './remoteSession.js'
import { makeSnippet, matchMessage, type SearchMatch } from '../chat/search.js'
import type { SourceId, SessionListItem } from './types.js'

/** 页面一次最多 200 条；只处理有完整正文的会话，避免出现“前 100 条有标记、后面静默消失” */
const PAGE_SIZE = 200
const MAX_SESSIONS = 100
const MAX_MATCHES = 400
/** 正文并发度：DS 账号一次搜索要拉几十个会话，串行会明显卡住 */
const DETAIL_CONCURRENCY = 6
/** 官方全文搜索最多翻 3 页，避免刷搜索词时把上游打满 */
const DS_SEARCH_PAGES = 3

const loadSessions = async (
  source: SourceId,
  keyword: string,
  signal?: AbortSignal
): Promise<SessionListItem[]> => {
  const sessions: SessionListItem[] = []
  const seen = new Set<string>()
  let offset = 0
  let total = Infinity
  while (offset < MAX_SESSIONS && sessions.length < total) {
    const data = await clientRequest<{ sessions?: SessionListItem[]; total?: number }>(
      withQuery('/api/v1/client/sessions', {
        source,
        refresh: 'never',
        limit: Math.min(PAGE_SIZE, MAX_SESSIONS - offset),
        offset,
        q: keyword,
      }),
      { timeoutMs: 30000, signal }
    )
    const page = Array.isArray(data.sessions) ? data.sessions : []
    total = Number(data.total) || 0
    if (page.length === 0) {
      break
    }
    for (const item of page) {
      if (!seen.has(item.id)) {
        seen.add(item.id)
        sessions.push(item)
      }
    }
    offset += page.length
    if (page.length < PAGE_SIZE || sessions.length >= MAX_SESSIONS) {
      break
    }
  }
  return sessions.slice(0, MAX_SESSIONS)
}

const itemTime = (value: unknown): number => {
  const at = Number(value)
  if (!Number.isFinite(at) || at <= 0) {
    return Date.now()
  }
  return at < 1e12 ? at * 1000 : at
}

/** 官方搜索项 → SearchMatch；与本机/中继共用同一匹配口径 */
const toDsMatch = (item: DsSearchItem, keyword: string, fallbackTitle: string): SearchMatch => {
  const content = (item.content || '').replace(/\s+/g, ' ').trim()
  const index = content.toLowerCase().indexOf(keyword.toLowerCase())
  return {
    sessionId: item.sessionId,
    sessionTitle: item.sessionTitle || content.slice(0, 50) || fallbackTitle,
    updatedAt: itemTime(item.timestamp),
    kind: item.type === 'sessionTitle' ? 'title' : item.role === 'USER' ? 'user' : 'assistant',
    snippet: makeSnippet(content, Math.max(0, index), keyword.length),
    messageId: item.messageId || undefined,
  }
}

/** 本地 DS 网页账号的官方全文搜索：与服务器搜索共用 SearchMatch 结构与匹配口径 */
export const searchNativeDsHistory = async (
  source: SourceId,
  query: string,
  fallbackTitle = translate('metaDialogUntitled'),
  signal?: AbortSignal
): Promise<SearchMatch[]> => {
  const keyword = query.trim()
  if (!keyword) {
    return []
  }
  const matches: SearchMatch[] = []
  const seen = new Set<string>()
  let cursor = ''
  for (let page = 0; page < DS_SEARCH_PAGES; page += 1) {
    if (signal?.aborted) {
      break
    }
    const { items, nextCursor } = await searchDsWebSessions(source, keyword, cursor)
    for (const item of items) {
      if (!item.messageId && !item.sessionTitle) {
        continue
      }
      const key = `${item.sessionId}:${item.messageId || item.type}`
      if (seen.has(key)) {
        continue
      }
      seen.add(key)
      matches.push(toDsMatch(item, keyword, fallbackTitle))
      if (matches.length >= MAX_SESSIONS) {
        break
      }
    }
    if (!nextCursor || matches.length >= MAX_SESSIONS) {
      break
    }
    cursor = nextCursor
  }
  return matches.sort((a, b) => b.updatedAt - a.updatedAt)
}

/**
 * 中继账号的搜索面板：服务端先用 `q` 过滤出候选会话，
 * 再按同一套 matchMessage 展开成「消息级」结果（带用户/AI 标记）。
 */
export const searchRemoteHistory = async (
  source: SourceId,
  query: string,
  signal?: AbortSignal
): Promise<SearchMatch[]> => {
  const keyword = query.trim().toLowerCase()
  if (!keyword) {
    return []
  }
  const sessions = await loadSessions(source, keyword, signal)
  const matches: SearchMatch[] = []
  for (let offset = 0; offset < sessions.length; offset += DETAIL_CONCURRENCY) {
    if (signal?.aborted || matches.length >= MAX_MATCHES) {
      break
    }
    const batch = sessions.slice(offset, offset + DETAIL_CONCURRENCY)
    const details = await Promise.all(
      batch.map(async (item) => {
        try {
          return { item, session: await fetchClientSession(source, item.id) }
        } catch {
          return { item, session: null }
        }
      })
    )
    for (const { item, session } of details) {
      if (!session) {
        continue
      }
      for (const message of session.messages) {
        if (signal?.aborted || matches.length >= MAX_MATCHES) {
          break
        }
        const hit = matchMessage(keyword, item, message)
        if (hit) {
          hit.updatedAt = message.createdAt || item.updatedAt
          matches.push(hit)
        }
      }
    }
  }
  return matches.sort((a, b) => b.updatedAt - a.updatedAt)
}
