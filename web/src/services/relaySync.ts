import {
  relayFetch,
  findServer,
  relayFor,
  syncServer,
  fetchRelayInfo,
  useRelay,
  type RelayServer,
} from './relay.js'
import { applyRemoteIndex, applyRemoteSessions, useChatStore } from './chat/store.js'
import { usePendingDelete } from './chat/pendingDelete.js'
import {
  fetchRemoteIndex,
  markSeeded,
  readRevs,
  relayCursor,
  reportSessionDelete,
  writeCursor,
  writeRevs,
} from './syncStore.js'
import * as db from './chat/db.js'
import { log, logError } from './log.js'
import type { Session, SessionSummary } from './chat/types.js'

/**
 * 中继同步：会话级 LWW（最后写入者胜），删除优先。
 *
 * 只对「同步服务器」这一台中继同步（设置里可切换，默认第一台）。
 * 若该中继声明了抄写能力（capabilities.chatMirror）且聊天接口也走它，
 * 会话由服务端在代理聊天时自动抄写，客户端首次对齐后不再手动上传。
 */

export { relayCursor }

export type SyncResult = { pulled: number; pushed: number; removed: number; cursor: number }

type ChangesResponse = {
  cursor: number
  changes: { seq: number; id: string; rev: number; updatedAt: number; deleted: boolean }[]
}

/** 服务端自 since 之后有哪些变更；用于「启动时判断要不要提示同步」 */
export const fetchChanges = async (server: RelayServer, since = relayCursor(server.id)) => {
  const response = await relayFetch(server, `/api/v1/sync/changes?since=${since}`)
  if (!response.ok) {
    throw new Error(`同步接口 HTTP ${response.status}`)
  }
  return (await response.json()) as ChangesResponse
}

const loadLocal = async (id: string): Promise<Session | undefined> => {
  const cached = useChatStore.getState().sessionCache[id]
  return cached ?? (await db.loadSession(id))
}

/** 服务端是否声明了聊天抄写能力（结果按服务端缓存，失败不缓存） */
const mirrorCache = new Map<string, boolean>()
const hasChatMirror = async (server: RelayServer): Promise<boolean> => {
  const cached = mirrorCache.get(server.id)
  if (cached !== undefined) {
    return cached
  }
  try {
    const info = await fetchRelayInfo(server.url)
    const supported = info.capabilities?.chatMirror === true
    mirrorCache.set(server.id, supported)
    return supported
  } catch {
    return false
  }
}

/**
 * 与同步服务器做一次同步。
 * 1. 先把离线期间的删除补报；
 * 2. 拉变更：远端删除优先，不看本地是否更新；
 * 3. 推本地更新（服务端会抄写且已对齐时跳过）；
 * 4. 保存新游标。
 */
export const syncWithRelay = async (serverId?: string): Promise<SyncResult> => {
  const store = useChatStore.getState()
  if (!store.ready) {
    return { pulled: 0, pushed: 0, removed: 0, cursor: 0 }
  }
  const server = serverId ? findServer(serverId) : syncServer()
  if (!server) {
    return { pulled: 0, pushed: 0, removed: 0, cursor: 0 }
  }

  const since = relayCursor(server.id)
  const revs = readRevs(server.id)

  // 1. 补报离线删除：成功就从标记里移除，交给下面的 removed 一起删本地
  const confirmedRemoved: string[] = []
  for (const id of [...usePendingDelete.getState().ids]) {
    const result = await reportSessionDelete(id)
    if (result.ok) {
      usePendingDelete.getState().clear(id)
      confirmedRemoved.push(id)
    }
  }

  // 服务器优先模式：只拉索引，正文按需拉
  if (useRelay.getState().serverMode) {
    return syncByIndex(server, confirmedRemoved)
  }

  const remote = await fetchChanges(server, since)

  const incoming: Session[] = []
  const removed: string[] = [...confirmedRemoved]
  let pulled = confirmedRemoved.length

  for (const change of remote.changes) {
    const local = await loadLocal(change.id)
    if (change.deleted) {
      // 删除优先：本地就算更新也删，避免把删掉的会话又推回去
      if (local) {
        removed.push(change.id)
        Reflect.deleteProperty(revs, change.id)
        pulled += 1
      }
      continue
    }
    if (!local || local.updatedAt < change.updatedAt) {
      const response = await relayFetch(server, `/api/v1/sync/sessions/${encodeURIComponent(change.id)}`)
      if (!response.ok) {
        continue
      }
      const body = (await response.json()) as { payload: Session | null; rev: number; updatedAt: number }
      if (body.payload) {
        incoming.push({ ...body.payload, updatedAt: body.updatedAt })
        revs[change.id] = { rev: body.rev, updatedAt: body.updatedAt }
        pulled += 1
      }
    } else {
      revs[change.id] = { rev: change.rev, updatedAt: change.updatedAt }
    }
  }

  if (incoming.length > 0 || removed.length > 0) {
    await applyRemoteSessions(incoming, removed)
    // 远端确认删除后，本地待删除标记也该清掉，避免列表残留删除线
    for (const id of removed) {
      usePendingDelete.getState().clear(id)
    }
  }

  // 2. 推本地更新（本地有正文且比服务器新的才上传）
  const mirrored = (await hasChatMirror(server)) && relayFor('chat')?.id === server.id
  const pushed = await pushLocalSessions(server, revs, mirrored)

  writeCursor(server.id, remote.cursor)
  writeRevs(server.id, revs)
  const result = { pulled, pushed, removed: removed.length, cursor: remote.cursor }
  log.info('sync', '同步完成', { serverId: server.id, mirrored, ...result })
  return result
}

/**
 * 把本地有正文、且比服务器新的会话推上去；本地已删、服务器还留着的推墓碑。
 * 返回上传成功的条数。
 */
const pushLocalSessions = async (
  server: RelayServer,
  revs: Record<string, { rev: number; updatedAt: number }>,
  mirrored: boolean
): Promise<number> => {
  let pushed = 0
  const pendingIds = new Set(usePendingDelete.getState().ids)
  const localSessions = useChatStore.getState().sessions
  for (const summary of localSessions) {
    // 已标记删除的会话不参与上传，只等 DELETE 成功
    if (pendingIds.has(summary.id)) {
      continue
    }
    const known = revs[summary.id]
    if (known && summary.updatedAt <= known.updatedAt) {
      continue
    }
    // 服务器优先模式下，没打开过的会话本地没有正文，跳过（服务器本来就有）
    const session = await loadLocal(summary.id)
    if (!session) {
      continue
    }
    const body = JSON.stringify({
      baseRev: known?.rev ?? 0,
      updatedAt: session.updatedAt,
      deleted: false,
      payload: session,
    })
    let response = await relayFetch(server, `/api/v1/sync/sessions/${encodeURIComponent(session.id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body,
    })
    if (response.status === 409) {
      const conflict = (await response.json()) as {
        current?: { rev: number; updatedAt: number; payload: Session | null; deleted?: boolean }
      }
      const current = conflict.current
      // 远端已删除：删除优先，本地让位
      if (current?.deleted) {
        await applyRemoteSessions([], [session.id])
        continue
      }
      if (current && current.updatedAt > session.updatedAt && current.payload) {
        await applyRemoteSessions([{ ...current.payload, updatedAt: current.updatedAt }], [])
        revs[session.id] = { rev: current.rev, updatedAt: current.updatedAt }
        continue
      }
      response = await relayFetch(server, `/api/v1/sync/sessions/${encodeURIComponent(session.id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          baseRev: current?.rev ?? 0,
          updatedAt: session.updatedAt,
          deleted: false,
          payload: session,
        }),
      })
    }
    if (response.ok) {
      const result = (await response.json()) as { rev: number }
      revs[session.id] = { rev: result.rev, updatedAt: session.updatedAt }
      pushed += 1
    }
  }

  // 本地删掉、服务端还留着的：推墓碑
  const localIds = new Set(useChatStore.getState().sessions.map((item) => item.id))
  for (const [id, entry] of Object.entries(revs)) {
    if (localIds.has(id)) {
      continue
    }
    const response = await relayFetch(server, `/api/v1/sync/sessions/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseRev: entry.rev }),
    })
    if (response.ok) {
      Reflect.deleteProperty(revs, id)
      pushed += 1
    }
  }

  if (mirrored) {
    markSeeded(server.id)
  }
  return pushed
}

/** 服务器优先模式：只拉索引（标题），正文本地点开时再拉 */
const syncByIndex = async (
  server: RelayServer,
  confirmedRemoved: string[]
): Promise<SyncResult> => {
  const revs = readRevs(server.id)
  const index = await fetchRemoteIndex(server)
  if (!index) {
    const cursor = relayCursor(server.id)
    return { pulled: 0, pushed: 0, removed: confirmedRemoved.length, cursor }
  }

  const summaries: SessionSummary[] = []
  const removed = [...confirmedRemoved]
  for (const entry of index.sessions) {
    if (entry.deleted) {
      removed.push(entry.id)
      Reflect.deleteProperty(revs, entry.id)
      continue
    }
    summaries.push({
      id: entry.id,
      title: entry.title || '',
      createdAt: entry.updatedAt,
      updatedAt: entry.updatedAt,
      // 旧版服务端不返回 pinned：保持 undefined，合并时沿用本地值
      pinned: typeof entry.pinned === 'boolean' ? entry.pinned : undefined,
    })
    revs[entry.id] = { rev: entry.rev, updatedAt: entry.updatedAt }
  }

  await applyRemoteIndex(summaries, removed)
  for (const id of removed) {
    usePendingDelete.getState().clear(id)
  }

  const mirrored = (await hasChatMirror(server)) && relayFor('chat')?.id === server.id
  const pushed = await pushLocalSessions(server, revs, mirrored)

  writeCursor(server.id, index.cursor)
  writeRevs(server.id, revs)
  const result = {
    pulled: summaries.length,
    pushed,
    removed: removed.length,
    cursor: index.cursor,
  }
  log.info('sync', '索引同步完成', { serverId: server.id, ...result })
  return result
}

/** 只同步「同步服务器」（设置里选的那台，默认第一台） */
export const syncAllRelays = async (): Promise<SyncResult[]> => {
  const store = useChatStore.getState()
  if (!store.ready) {
    return []
  }
  const server = syncServer()
  if (!server) {
    return []
  }
  try {
    return [await syncWithRelay(server.id)]
  } catch (error) {
    logError('sync', '中继同步失败', error, { serverId: server.id })
    return []
  }
}

/** 启动检查：同步服务器上有没有比本地更新的变更 */
export const hasRemoteChanges = async (server = syncServer()): Promise<boolean> => {
  if (!server) {
    return false
  }
  try {
    const remote = await fetchChanges(server)
    return remote.changes.some((change) => change.updatedAt > 0)
  } catch {
    return false
  }
}
