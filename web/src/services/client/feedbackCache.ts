import type { Session } from '../chat/types.js'

/** DS 账号的赞/踩在官方回源缺失时用本地缓存兜底，避免重进会话就消失 */
const PREFIX = 'ds-feedback:'

const keyOf = (source: string, sessionId: string, remoteId: string) =>
  `${PREFIX}${source}:${sessionId}:${remoteId}`

export const readFeedback = (
  source: string,
  sessionId: string,
  remoteId: string
): 'like' | 'dislike' | undefined => {
  try {
    const value = localStorage.getItem(keyOf(source, sessionId, remoteId))
    return value === 'like' || value === 'dislike' ? value : undefined
  } catch {
    return undefined
  }
}

export const writeFeedback = (
  source: string,
  sessionId: string,
  remoteId: string,
  feedback: 'like' | 'dislike' | undefined
) => {
  try {
    const key = keyOf(source, sessionId, remoteId)
    if (feedback) {
      localStorage.setItem(key, feedback)
    } else {
      localStorage.removeItem(key)
    }
  } catch {
    // 存不下不影响当前会话
  }
}

/** 官方没给反馈时补本地缓存；官方已有值以官方为准 */
export const applyCachedFeedback = (
  source: string,
  sessionId: string,
  session: Session
): Session => ({
  ...session,
  messages: session.messages.map((message) =>
    message.role === 'assistant' && message.remoteMessageId && !message.feedback
      ? {
          ...message,
          ...(readFeedback(source, sessionId, message.remoteMessageId)
            ? { feedback: readFeedback(source, sessionId, message.remoteMessageId) }
            : {}),
        }
      : message
  ),
})
