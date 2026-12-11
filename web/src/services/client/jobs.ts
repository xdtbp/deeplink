import { clientRequest, jobDownloadUrl } from './api.js'
import type {
  JobDetailResponse,
  JobInfo,
  JobInputAnswer,
  JobPrompt,
  JobResponse,
  TransferRequest,
} from './types.js'

/**
 * 统一任务（迁移 / 导入 / 导出 / 拉取 / 压缩）的请求层。
 *
 * 任务生命周期：POST 创建 → 轮询 GET /jobs/:id（增量 events）→
 * `awaiting_input` 时读 `prompts` 并 POST /jobs/:id/inputs → 直到 done/error/cancelled。
 */

const JOB_PATH = (id: string) => `/api/v1/client/jobs/${encodeURIComponent(id)}`

/** 创建迁移/复制任务 */
export const createTransferJob = async (
  request: Omit<TransferRequest, 'kind'>
): Promise<JobResponse> =>
  clientRequest<JobResponse>('/api/v1/client/jobs', {
    method: 'POST',
    body: JSON.stringify({ kind: 'transfer', ...request }),
    timeoutMs: 30000,
  })

export const getJob = async (id: string, afterSeq = 0): Promise<JobDetailResponse> =>
  clientRequest<JobDetailResponse>(
    `${JOB_PATH(id)}${afterSeq > 0 ? `?afterSeq=${afterSeq}` : ''}`,
    { timeoutMs: 20000 }
  )

export const answerJobInputs = async (
  id: string,
  inputs: JobInputAnswer[],
  applyToAll = false
): Promise<JobResponse> =>
  clientRequest<JobResponse>(`${JOB_PATH(id)}/inputs`, {
    method: 'POST',
    body: JSON.stringify({ inputs, applyToAll }),
    timeoutMs: 20000,
  })

export const cancelJob = async (id: string): Promise<JobResponse> =>
  clientRequest<JobResponse>(`${JOB_PATH(id)}/cancel`, { method: 'POST', body: '{}' })

export const jobDownload = (id: string): string => jobDownloadUrl(id)

/** 回答后给服务端的宽限：这段时间内同一个 prompt 再出现算作「还没消费完」，不当作循环 */
export const PROMPT_LOOP_GRACE_MS = 2500

/**
 * 服务端 2.19.0 的 prompt 循环兜底。
 *
 * 缺陷：`awaiting_input` 提交 inputs 后服务端会重新规划并再次下发**同一个** prompt
 * （`result.decisions` 已记录也不消费）。所有入口必须用同一套签名与宽限判断，
 * 否则同一个 prompt 在不同入口会被判成不同结果（一个继续循环、一个取消任务）。
 */
export type PromptGuard = {
  /** 已答过且超过宽限期 = 服务端没消费，必须停掉任务 */
  isLoop: (prompt: JobPrompt) => boolean
  /** 是否已经提交过（忽略宽限期），用于拦截重复点击 */
  hasAnswered: (prompt: JobPrompt) => boolean
  markAnswered: (prompt: JobPrompt) => void
  /** 提交失败时回滚，允许用户重新选 */
  unmark: (prompt: JobPrompt) => void
  reset: () => void
}

/** 签名只取稳定字段（code / id / 目标会话），不含 title：改文案后不应被判成新 prompt */
const promptSignature = (prompt: JobPrompt): string => {
  const target =
    prompt.data && typeof prompt.data.targetSessionId === 'string'
      ? prompt.data.targetSessionId
      : ''
  return `${prompt.code}|${prompt.id}|${target}`
}

export const createPromptGuard = (graceMs = PROMPT_LOOP_GRACE_MS): PromptGuard => {
  const answered = new Map<string, number>()
  return {
    isLoop: (prompt) => {
      const at = answered.get(promptSignature(prompt))
      return at !== undefined && Date.now() - at >= graceMs
    },
    hasAnswered: (prompt) => answered.has(promptSignature(prompt)),
    markAnswered: (prompt) => {
      answered.set(promptSignature(prompt), Date.now())
    },
    unmark: (prompt) => {
      answered.delete(promptSignature(prompt))
    },
    reset: () => answered.clear(),
  }
}

export type JobWatchOptions = {
  intervalMs?: number
  onUpdate: (job: JobInfo, events: JobDetailResponse['events']) => void
  onDone?: (job: JobInfo) => void
  onError?: (error: unknown) => void
}

const TERMINAL: JobInfo['status'][] = ['done', 'cancelled', 'error']

/**
 * 轮询任务直到结束；返回取消函数。
 * 首次立即拉一次，之后按 intervalMs 增量拉（afterSeq）。
 */
export const watchJob = (id: string, options: JobWatchOptions): (() => void) => {
  let stopped = false
  let timer: number | undefined
  let lastSeq = 0
  const interval = options.intervalMs ?? 800

  const tick = async () => {
    if (stopped) {
      return
    }
    try {
      const detail = await getJob(id, lastSeq)
      if (stopped) {
        return
      }
      if (typeof detail.lastSeq === 'number') {
        lastSeq = detail.lastSeq
      }
      options.onUpdate(detail.job, detail.events)
      if (TERMINAL.includes(detail.job.status)) {
        options.onDone?.(detail.job)
        return
      }
      timer = window.setTimeout(() => void tick(), interval)
    } catch (error) {
      if (!stopped) {
        options.onError?.(error)
        timer = window.setTimeout(() => void tick(), Math.max(interval, 2000))
      }
    }
  }

  void tick()
  return () => {
    stopped = true
    if (timer !== undefined) {
      window.clearTimeout(timer)
    }
  }
}