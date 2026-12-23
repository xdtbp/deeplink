import { applyRemoteSessions, useChatStore } from '../chat/store.js'
import { archiveRemoteSessionFiles, fetchClientSession } from './remoteSession.js'
import { normalizeLocalSession } from './sessionShape.js'

/**
 * 复制结果：本机复制、推送到服务器、服务端 Job 复制共用同一套计数口径。
 * 之前三处各写一套（copied/failed、created/updated/skipped/failed、伪造 JobInfo），
 * 现在统一成这一个结构，界面与提示都从它派生。
 */
export type CopyOutcome = {
  created: number
  updated: number
  skipped: number
  failed: number
  /** 正文复制成功但附件缺失的数量 */
  missingFiles: number
}

export type CopyProgress = CopyOutcome & { done: number; total: number }

export const emptyCopyOutcome = (): CopyOutcome => ({
  created: 0,
  updated: 0,
  skipped: 0,
  failed: 0,
  missingFiles: 0,
})

/** 复制完成的统一提示：有缺失附件时多带一个数量 */
export const copyOutcomeToast = (
  outcome: CopyOutcome
): { key: 'transferCopyDone' | 'transferCopyDoneMissing'; params: Record<string, string> } => {
  const params = {
    created: String(outcome.created + outcome.updated),
    skipped: String(outcome.skipped),
    failed: String(outcome.failed),
    missing: String(outcome.missingFiles),
  }
  return {
    key: outcome.missingFiles > 0 ? 'transferCopyDoneMissing' : 'transferCopyDone',
    params,
  }
}

type CopyOptions = {
  signal?: AbortSignal
  /** 每处理完一个会话回调一次，原生账号整库拉取用它驱动进度条 */
  onProgress?: (progress: CopyProgress) => void
}

/**
 * 服务器 API / DS 会话直接复制到本机本地库，附件一并归档。
 * 单个会话失败不阻塞其余会话；返回值按 created/updated/failed 计数。
 */
export const copyRemoteSessionsToDevice = async (
  source: string,
  sessionIds: string[],
  options: CopyOptions = {}
): Promise<CopyOutcome> => {
  const outcome = emptyCopyOutcome()
  let done = 0

  for (const id of sessionIds) {
    if (options.signal?.aborted) {
      break
    }
    try {
      const detail = await fetchClientSession(source, id)
      if (options.signal?.aborted) {
        break
      }
      // 先转本地规范再落库：统一 blocks / files / status，去掉来源标记
      const local = normalizeLocalSession(detail, { dropSource: true })
      // 本地副本使用独立 id，避免覆盖远端源共享的 sessionCache[id]
      local.id = `localcopy:${encodeURIComponent(source)}:${encodeURIComponent(local.id)}`
      const missing = await archiveRemoteSessionFiles(local)
      if (options.signal?.aborted) {
        break
      }
      const exists = useChatStore.getState().sessions.some((session) => session.id === local.id)
      const applied = await applyRemoteSessions([local], [])
      if (!applied) {
        throw new Error('copy skipped')
      }
      if (exists) {
        outcome.updated += 1
      } else {
        outcome.created += 1
      }
      outcome.missingFiles += missing
    } catch {
      outcome.failed += 1
    }
    done += 1
    options.onProgress?.({ ...outcome, done, total: sessionIds.length })
  }

  return outcome
}
