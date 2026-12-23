import { relayFetch, syncServer } from './relay.js'
import type { Session } from './chat/types.js'
import { coerceRemoteSession } from './chat/coerceRemote.js'
import { log } from './log.js'

/** 同步用的本地 rev 记录：只保留单会话正文兜底所需的最小状态。 */

type RevEntry = { rev: number; updatedAt: number }
type RevMap = Record<string, RevEntry>

const revsKey = (id: string) => `chat-demo:relay-revs:${id}`

const readJson = <T,>(key: string, fallback: T): T => {
  try {
    const raw = localStorage.getItem(key)
    return raw ? (JSON.parse(raw) as T) : fallback
  } catch {
    return fallback
  }
}

const writeJson = (key: string, value: unknown) => {
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch {
    // 配额满时忽略
  }
}

const readRevs = (serverId: string): RevMap => readJson<RevMap>(revsKey(serverId), {})
const writeRevs = (serverId: string, revs: RevMap) => writeJson(revsKey(serverId), revs)

/** 拉取单个会话正文（本地正文缺失或损坏时兜底），并更新 rev 基线。 */
export const fetchRemoteSession = async (id: string): Promise<Session | null> => {
  const server = syncServer()
  if (!server) {
    return null
  }
  const controller = new AbortController()
  const timer = window.setTimeout(() => controller.abort(), 15_000)
  try {
    const response = await relayFetch(server, `/api/v1/sync/sessions/${encodeURIComponent(id)}`, {
      signal: controller.signal,
    })
    if (!response.ok) {
      return null
    }
    const body = (await response.json()) as {
      payload?: Session | null
      rev?: number
      updatedAt?: number
      deleted?: boolean
    }
    if (body.deleted || !body.payload) {
      return null
    }
    const session = coerceRemoteSession(body.payload, id)
    if (!session) {
      return null
    }
    const updatedAt = body.updatedAt ?? session.updatedAt
    const revs = readRevs(server.id)
    revs[id] = { rev: body.rev ?? 1, updatedAt }
    writeRevs(server.id, revs)
    return { ...session, updatedAt }
  } catch (error) {
    log.warn('sync', '拉取会话正文失败', { id, error: String(error) })
    return null
  } finally {
    window.clearTimeout(timer)
  }
}
