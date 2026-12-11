import { create } from 'zustand'
import { clientErrorMessage, clientRequest, withQuery } from '../../services/client/api.js'
import type { JobInfo, SessionListItem } from '../../services/client/types.js'
import { fetchDsWebList, isNativeDsSource } from '../../services/client/dsWeb.js'
import { copyRemoteSessionsToDevice, type CopyOutcome } from '../../services/client/deviceCopy.js'
import { translate } from '../../i18n/index.js'

/**
 * 「把全部对话拉到本地」：所有来源统一走客户端逐会话下载 + 本机归档。
 * - 本地 DS 账号：翻官方列表；
 * - 中继 API / 服务器 DS：翻 /client/sessions 分页。
 * 不再把中继服务器自己的 local 当成目标，避免“拉取后进了服务器本地而不是本机”。
 */
type PullAllState = {
  running: boolean
  source: string | null
  jobId: string | null
  job: JobInfo | null
  error: string
  start: (source: string) => Promise<void>
  /** 客户端拉取没有冲突 prompt，保留接口给现有界面调用 */
  answer: (promptId: string, optionId: string) => Promise<void>
  cancel: () => void
}

const PULL_JOB_ID = 'client-pull'
let runSeq = 0
let abortController: AbortController | null = null

const clientJob = (
  status: JobInfo['status'],
  phase: JobInfo['phase'],
  done: number,
  total: number,
  extra?: { result?: CopyOutcome; message?: string }
): JobInfo => ({
  id: PULL_JOB_ID,
  kind: 'transfer',
  status,
  phase,
  progress: {
    done,
    total,
    unit: 'session',
    percent: total > 0 ? Math.round((done / total) * 100) : null,
  },
  prompts: [],
  result: extra?.result ?? null,
  error: extra?.message
    ? { code: 'client_pull_failed', message: extra.message }
    : null,
  actions: { cancel: status === 'running' },
  createdAt: Date.now(),
  finishedAt: status === 'running' ? undefined : Date.now(),
})

const collect = (
  items: SessionListItem[],
  page: SessionListItem[],
  seen: Set<string>
): number => {
  let added = 0
  for (const item of page) {
    if (seen.has(item.id)) {
      continue
    }
    seen.add(item.id)
    items.push(item)
    added += 1
  }
  return added
}

const listNativeSessionIds = async (
  source: string,
  run: number,
  signal: AbortSignal,
  onProgress: (count: number) => void
): Promise<string[]> => {
  const items: SessionListItem[] = []
  const seen = new Set<string>()
  let cursor = ''
  let pages = 0
  do {
    const page = await fetchDsWebList(source, cursor)
    collect(items, page.items, seen)
    cursor = page.nextCursor || ''
    pages += 1
    if (run !== runSeq || signal.aborted) {
      return []
    }
    onProgress(items.length)
  } while (cursor && pages < 200)
  return items.map((item) => item.id)
}

const listServerSessionIds = async (
  source: string,
  run: number,
  signal: AbortSignal,
  onProgress: (count: number) => void
): Promise<string[]> => {
  const items: SessionListItem[] = []
  const seen = new Set<string>()
  let offset = 0
  let total = Infinity
  let pages = 0
  while (offset < total && pages < 200) {
    const data = await clientRequest<{
      sessions?: SessionListItem[]
      total?: number
    }>(
      withQuery('/api/v1/client/sessions', {
        source,
        refresh: 'auto',
        limit: 200,
        offset,
      }),
      { timeoutMs: 30000, signal }
    )
    const page = Array.isArray(data.sessions) ? data.sessions : []
    collect(items, page, seen)
    const knownTotal = Number(data.total) || 0
    total = knownTotal > 0 ? knownTotal : Infinity
    offset += page.length
    pages += 1
    if (run !== runSeq || signal.aborted) {
      return []
    }
    onProgress(items.length)
    if (page.length === 0 || page.length < 200) {
      break
    }
  }
  return items.map((item) => item.id)
}

export const usePullAll = create<PullAllState>((set, get) => ({
  running: false,
  source: null,
  jobId: null,
  job: null,
  error: '',

  start: async (source) => {
    if (get().running) {
      return
    }
    abortController?.abort()
    const run = ++runSeq
    const controller = new AbortController()
    abortController = controller
    set({
      running: true,
      source,
      jobId: PULL_JOB_ID,
      job: clientJob('running', 'planning', 0, 0),
      error: '',
    })
    try {
      const listIds = isNativeDsSource(source) ? listNativeSessionIds : listServerSessionIds
      const ids = await listIds(source, run, controller.signal, (count) => {
        if (run === runSeq) {
          set({ job: clientJob('running', 'planning', 0, count) })
        }
      })
      if (run !== runSeq || controller.signal.aborted) {
        return
      }
      const outcome = await copyRemoteSessionsToDevice(source, ids, {
        signal: controller.signal,
        onProgress: (progress) => {
          if (run === runSeq) {
            set({
              job: clientJob('running', 'transferring', progress.done, progress.total),
            })
          }
        },
      })
      if (run !== runSeq) {
        return
      }
      abortController = null
      set({
        running: false,
        job: clientJob('done', 'finalizing', ids.length, ids.length, { result: outcome }),
      })
    } catch (error) {
      if (run !== runSeq) {
        return
      }
      const message = clientErrorMessage(error)
      abortController = null
      set({
        running: false,
        error: message,
        job: clientJob('error', 'finalizing', 0, 0, { message }),
      })
    }
  },

  answer: async () => {
    // 客户端逐会话拉取不会产生冲突 prompt
  },

  cancel: () => {
    ++runSeq
    abortController?.abort()
    abortController = null
    const job = get().job
    set({
      running: false,
      job: job
        ? {
            ...job,
            status: 'cancelled',
            finishedAt: Date.now(),
            actions: { ...job.actions, cancel: false },
          }
        : null,
      error: translate('settingsPullAllJobCancelled'),
    })
  },
}))