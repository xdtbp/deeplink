import { clientRequest } from './api.js'
import { fetchClientSession, uploadClientAttachment } from './remoteSession.js'
import { emptyCopyOutcome, type CopyOutcome } from './deviceCopy.js'
import { normalizeLocalSession, toWireSession } from './sessionShape.js'
import { loadFile, loadSession } from '../chat/db.js'
import { useChatStore } from '../chat/store.js'
import type { Session, UserMessage } from '../chat/types.js'
import { fetchRemoteBlob } from '../remoteFiles.js'

/** 推送结果：计数口径与本机复制一致，额外带回服务端会话 id */
type PushResult = CopyOutcome & { ids: string[] }

const readSession = async (source: string, id: string): Promise<Session | null> => {
  if (source === 'local') {
    return useChatStore.getState().sessionCache[id] ?? (await loadSession(id)) ?? null
  }
  return fetchClientSession(source, id)
}

const fileBlob = async (file: UserMessage['files'][number]): Promise<Blob | null> => {
  try {
    const local = await loadFile(file.id)
    if (local) {
      return local
    }
  } catch {
    // 本地没有原件时继续尝试远端地址
  }
  if (!file.remoteUrl) {
    return null
  }
  try {
    return await fetchRemoteBlob(file.remoteUrl)
  } catch {
    return null
  }
}

/**
 * 附件先上传换服务端 id，再写回会话副本。
 *
 * 规范层（sessionShape.toWireSession）只认 `serverId`，所以任何来源的会话都必须先过这一步，
 * 否则本机 / DS 复制到服务器时会丢附件。缺失的附件只计数，不阻塞正文。
 */
const attachUploadedFiles = async (
  session: Session,
  missing: { count: number },
  signal?: AbortSignal
): Promise<Session> => {
  const uploaded = new Map<string, { id: string; name?: string; mime?: string; size?: number }>()
  const messages = []
  for (const message of session.messages) {
    signal?.throwIfAborted()
    if (message.role !== 'user') {
      messages.push(message)
      continue
    }
    const files = []
    for (const file of message.files) {
      signal?.throwIfAborted()
      const cached = uploaded.get(file.id)
      if (cached) {
        files.push({
          ...file,
          serverId: cached.id,
          name: cached.name || file.name,
          mimeType: cached.mime || file.mimeType,
          size: cached.size || file.size,
        })
        continue
      }
      const blob = await fileBlob(file)
      if (!blob) {
        missing.count += 1
        files.push(file)
        continue
      }
      try {
        const result = await uploadClientAttachment(
          new File([blob], file.name || 'file', {
            type: file.mimeType || blob.type || 'application/octet-stream',
          }),
          { signal }
        )
        uploaded.set(file.id, result)
        files.push({
          ...file,
          serverId: result.id,
          name: result.name || file.name,
          mimeType: result.mime || file.mimeType,
          size: result.size || file.size,
        })
      } catch {
        missing.count += 1
        files.push(file)
      }
    }
    messages.push({ ...message, files })
  }
  return { ...session, messages }
}

/**
 * 把会话推送到服务器 API 账号（2.20.6 的 /client/sessions/import）。
 *
 * 三种来源（本机 / 本地 DS / 中继）走同一条流程：
 * 读取 → 转本地规范 → 上传附件换 serverId → 转 wire 规范（含 versions）→ 提交。
 */
export const pushLocalSessionsToRelay = async (
  source: string,
  sessionIds: string[],
  options: { signal?: AbortSignal } = {}
): Promise<PushResult> => {
  const { signal } = options
  const missing = { count: 0 }
  const sessions = []

  for (const id of sessionIds) {
    signal?.throwIfAborted()
    let session: Session | null = null
    try {
      session = await readSession(source, id)
    } catch {
      session = null
    }
    if (!session) {
      continue
    }
    // 先转本地规范：统一 blocks / files / status，丢掉来源标记和临时字段
    const normalized = normalizeLocalSession(session, { dropSource: true })
    signal?.throwIfAborted()
    const withFiles = await attachUploadedFiles(normalized, missing, signal)
    const wire = toWireSession(withFiles)
    if (wire.messages.length === 0) {
      continue
    }
    sessions.push(wire)
  }

  if (sessions.length === 0) {
    return {
      ...emptyCopyOutcome(),
      failed: sessionIds.length,
      missingFiles: missing.count,
      ids: [],
    }
  }

  signal?.throwIfAborted()
  const result = await clientRequest<{
    created: number
    updated: number
    skipped: number
    failed: number
    results?: { id: string; missingFiles?: number }[]
  }>('/api/v1/client/sessions/import', {
    method: 'POST',
    body: JSON.stringify({ source: 'relay', onConflict: 'overwrite', sessions }),
    timeoutMs: 120000,
    signal,
  })

  const missingFiles =
    missing.count +
    (result.results ?? []).reduce((sum, item) => sum + (Number(item.missingFiles) || 0), 0)
  return {
    created: Number(result.created) || 0,
    updated: Number(result.updated) || 0,
    skipped: Number(result.skipped) || 0,
    failed: Number(result.failed) || 0,
    missingFiles,
    ids: (result.results ?? []).map((item) => item.id).filter(Boolean),
  }
}
