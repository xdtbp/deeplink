import { getReplyText } from './reply.js'
import { loadSession, loadSessionSummaries } from './db.js'
import type { Message } from './types.js'

/** 一条搜索命中：标题、用户消息或 AI 回答 */
export type SearchMatch = {
  sessionId: string
  sessionTitle: string
  updatedAt: number
  kind: 'title' | 'user' | 'assistant'
  /** 命中处的上下文片段 */
  snippet: string
  /** 远端搜索结果：打开会话后定位到这条消息 */
  messageId?: string
}

/** 截取命中词前后一小段上下文，压缩空白 */
export const makeSnippet = (text: string, index: number, length: number): string => {
  const start = Math.max(0, index - 18)
  const end = Math.min(text.length, index + length + 40)
  const body = text.slice(start, end).replace(/\s+/g, ' ').trim()
  return `${start > 0 ? '…' : ''}${body}${end < text.length ? '…' : ''}`
}

/**
 * 一条消息用于搜索的完整正文。
 * 本机库与远端详情共用同一口径，避免跨块关键词在两条路径命中结果不同。
 */
export const messageSearchText = (message: Message): string =>
  message.role === 'user' ? message.content : getReplyText(message)

/** 标题命中；未命中返回 null */
export const matchTitle = (
  keyword: string,
  session: { id: string; title: string; updatedAt: number }
): SearchMatch | null => {
  const title = session.title || ''
  if (!title || !title.toLowerCase().includes(keyword)) {
    return null
  }
  return {
    sessionId: session.id,
    sessionTitle: session.title,
    updatedAt: session.updatedAt,
    kind: 'title',
    snippet: title,
  }
}

/** 正文命中；未命中返回 null。keyword 必须已 trim + 小写 */
export const matchMessage = (
  keyword: string,
  session: { id: string; title: string; updatedAt: number },
  message: Message
): SearchMatch | null => {
  const text = messageSearchText(message)
  const index = text.toLowerCase().indexOf(keyword)
  if (index < 0) {
    return null
  }
  return {
    sessionId: session.id,
    sessionTitle: session.title,
    updatedAt: session.updatedAt,
    kind: message.role,
    snippet: makeSnippet(text, index, keyword.length),
    messageId: message.id,
  }
}

/**
 * 搜索历史：遍历所有会话，匹配标题与消息正文（用户原文 / AI 回答文本），
 * 结果按会话更新时间倒序。不做分词，纯大小写不敏感的子串匹配。
 */
export const searchHistory = async (
  query: string,
  signal?: AbortSignal
): Promise<SearchMatch[]> => {
  const keyword = query.trim().toLowerCase()
  if (!keyword) {
    return []
  }

  const summaries = await loadSessionSummaries()
  const matches: SearchMatch[] = []

  for (const summary of summaries) {
    if (signal?.aborted) {
      break
    }
    const titleHit = matchTitle(keyword, summary)
    if (titleHit) {
      matches.push(titleHit)
    }

    const session = await loadSession(summary.id)
    if (!session) {
      continue
    }
    for (const message of session.messages) {
      if (signal?.aborted) {
        break
      }
      const hit = matchMessage(keyword, summary, message)
      if (hit) {
        matches.push(hit)
      }
    }
  }

  return matches.sort((a, b) => b.updatedAt - a.updatedAt)
}
