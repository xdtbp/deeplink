import { translate } from '../../i18n/index.js'
import type { SessionDetail, SessionListItem } from './types.js'
import { log } from '../log.js'
import { getPerfTestDetail, getPerfTestList, isPerfTestSource } from '../perfTest.js'

/**
 * 本地 DS 网页账号：列表 / 正文由原生层请求官方接口后回传。
 * 这里只做请求 id 与 Promise 的配对，映射结构由原生层按 client v3 的 SessionDetail 输出。
 */

export const NATIVE_DS_PREFIX = 'local-ds:'
export const RELAY_DS_PREFIX = 'ds:'
/** 官方网页账号在部分旧路径里用过这个前缀，统一在这里兼容 */
const LEGACY_DS_PREFIX = 'dsweb:'

export const isNativeDsSource = (id: string): boolean => id.startsWith(NATIVE_DS_PREFIX)

/** 服务器 DS 账号 */
export const isRelayDsSource = (id: string): boolean => id.startsWith(RELAY_DS_PREFIX)

/** 服务器 DS 账号或本地 DS 网页账号 */
export const isDsSource = (id: string): boolean => isRelayDsSource(id) || isNativeDsSource(id)

export const nativeDsAccountId = (id: string): string => id.slice(NATIVE_DS_PREFIX.length)

/** 本机 DS 账号 id（唯一拼接入口，不要再手写 `local-ds:` 模板） */
export const dsSourceId = (accountId: string): string =>
  isNativeDsSource(accountId) ? accountId : `${NATIVE_DS_PREFIX}${accountId}`

/** 服务器 DS 账号 id（唯一拼接入口） */
export const relayDsSourceId = (accountId: string): string =>
  isRelayDsSource(accountId) ? accountId : `${RELAY_DS_PREFIX}${accountId}`

/** 源 id → DS 账号 id；不是 DS 源时返回 null（含旧的 dsweb: 前缀） */
export const parseDsSource = (id: string): string | null => {
  if (isNativeDsSource(id)) {
    return nativeDsAccountId(id)
  }
  if (isRelayDsSource(id)) {
    return id.slice(RELAY_DS_PREFIX.length)
  }
  if (id.startsWith(LEGACY_DS_PREFIX)) {
    return id.slice(LEGACY_DS_PREFIX.length)
  }
  return null
}

/** 源 id → 数据源大类，供能力矩阵与界面标签统一判断 */
export const sourceKindOf = (id: string): 'local' | 'relay' | 'ds' => {
  if (id === 'local' || id === 'relay') {
    return id
  }
  return isDsSource(id) ? 'ds' : 'local'
}

/**
 * 该来源是否支持「重新生成」。
 * 三条链路都支持，只是实现不同：本地 = 本机请求，本地 DS = 原生调官方接口，
 * 中继 / 服务器 DS = 服务端 /regenerate（见 store.regenerateAnswer）。
 */
export const canRegenerateSource = (source: string): boolean =>
  source === 'local' || isDsSource(source) || source === 'relay'

type ListPayload = {
  requestId: string
  ok: boolean
  items?: SessionListItem[]
  nextCursor?: string
  sourceLabel?: string
  error?: string
}

type DetailPayload = {
  requestId: string
  ok: boolean
  detail?: SessionDetail
  error?: string
}

export type DsSearchItem = {
  type: 'message' | 'sessionTitle'
  sessionId: string
  messageId: string
  role?: string
  timestamp?: number
  sessionTitle?: string
  content?: string
  files?: { id: string; name: string }[]
}

export type DsUsage = {
  totalTokens: number
  sessions: number
  rounds: number
  dayStart: number
  fetchedAt: number
}

type Bridge = {
  dsList?: (accountId: string, cursor: string, requestId: string) => void
  dsDetail?: (accountId: string, sessionId: string, requestId: string) => void
  dsSearch?: (
    accountId: string,
    query: string,
    beforeSeqId: string,
    requestId: string
  ) => void
  dsUsage?: (accountId: string, requestId: string) => void
  dsAction?: (
    accountId: string,
    sessionId: string,
    action: string,
    title: string,
    pinned: boolean,
    requestId: string
  ) => void
  dsShare?: (
    accountId: string,
    sessionId: string,
    messageIdsJson: string,
    requestId: string
  ) => void
  dsFeedback?: (
    accountId: string,
    sessionId: string,
    messageId: string,
    type: string,
    requestId: string
  ) => void
}

const bridge = (): Bridge | undefined =>
  (window as unknown as { AndroidAccounts?: Bridge }).AndroidAccounts

let seq = 0
const listWaiters = new Map<string, (payload: ListPayload) => void>()
const detailWaiters = new Map<string, (payload: DetailPayload) => void>()
const actionWaiters = new Map<
  string,
  (payload: { requestId: string; ok: boolean; error?: string; url?: string }) => void
>()
type SearchPayload = {
  requestId: string
  ok: boolean
  items?: DsSearchItem[]
  /** 官方返回的翻页游标；为空表示没有更多结果 */
  nextBeforeSeqId?: string
  error?: string
}
type UsagePayload = {
  requestId: string
  ok: boolean
  totalTokens?: number
  sessions?: number
  rounds?: number
  dayStart?: number
  fetchedAt?: number
  error?: string
}
const searchWaiters = new Map<string, (payload: SearchPayload) => void>()
const usageWaiters = new Map<string, (payload: UsagePayload) => void>()

const installSinks = () => {
  const holder = window as unknown as {
    __dsDsList?: (payload: ListPayload) => void
    __dsDsDetail?: (payload: DetailPayload) => void
    __dsDsSearch?: (payload: SearchPayload) => void
    __dsDsUsage?: (payload: UsagePayload) => void
  }
  holder.__dsDsList = (payload) => {
    const waiter = payload?.requestId ? listWaiters.get(payload.requestId) : undefined
    log.info('dsWeb', '收到原生 DS 列表回调', {
      requestId: payload?.requestId,
      ok: payload?.ok,
      items: payload?.items?.length ?? 0,
      hasCursor: Boolean(payload?.nextCursor),
      matched: Boolean(waiter),
      error: payload?.error,
    })
    if (waiter) {
      listWaiters.delete(payload.requestId)
      waiter(payload)
    }
  }
  holder.__dsDsDetail = (payload) => {
    const waiter = payload?.requestId ? detailWaiters.get(payload.requestId) : undefined
    if (waiter) {
      detailWaiters.delete(payload.requestId)
      waiter(payload)
    }
  }
  holder.__dsDsSearch = (payload) => {
    const waiter = payload?.requestId ? searchWaiters.get(payload.requestId) : undefined
    if (waiter) {
      searchWaiters.delete(payload.requestId)
      waiter(payload)
    }
  }
  holder.__dsDsUsage = (payload) => {
    const waiter = payload?.requestId ? usageWaiters.get(payload.requestId) : undefined
    if (waiter) {
      usageWaiters.delete(payload.requestId)
      waiter(payload)
    }
  }
  const actionHolder = window as unknown as {
    __dsDsAction?: (payload: {
      requestId: string
      ok: boolean
      error?: string
      url?: string
    }) => void
  }
  actionHolder.__dsDsAction = (payload) => {
    const waiter = payload?.requestId ? actionWaiters.get(payload.requestId) : undefined
    if (waiter) {
      actionWaiters.delete(payload.requestId)
      waiter(payload)
    }
  }
}
installSinks()

/** 拉一页官方会话列表；cursor 为空时取第一页（含置顶桶） */
export const fetchDsWebList = (
  sourceId: string,
  cursor = ''
): Promise<{ items: SessionListItem[]; nextCursor: string; sourceLabel: string }> => {
  if (isPerfTestSource(sourceId)) {
    return Promise.resolve(getPerfTestList(sourceId, cursor))
  }
  const api = bridge()
  if (!api?.dsList) {
    return Promise.reject(new Error(translate('dsWebNativeRequired')))
  }
  const requestId = `ds-list:${++seq}`
  const startedAt = Date.now()
  const accountId = nativeDsAccountId(sourceId)
  log.info('dsWeb', '发起原生 DS 列表请求', {
    sourceId,
    accountId,
    requestId,
    cursor: cursor ? cursor.slice(0, 40) : '',
  })
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => {
      listWaiters.delete(requestId)
      log.error('dsWeb', '原生 DS 列表请求超时', { requestId, ms: Date.now() - startedAt })
      reject(new Error(translate('dsWebListTimeout')))
    }, 45_000)
    listWaiters.set(requestId, (payload) => {
      window.clearTimeout(timer)
      if (!payload.ok) {
        log.warn('dsWeb', '原生 DS 列表返回失败', {
          requestId,
          error: payload.error,
          ms: Date.now() - startedAt,
        })
        reject(new Error(payload.error || translate('dsWebListFailed')))
        return
      }
      const items = Array.isArray(payload.items) ? payload.items : []
      log.info('dsWeb', '原生 DS 列表请求完成', {
        requestId,
        items: items.length,
        hasCursor: Boolean(payload.nextCursor),
        ms: Date.now() - startedAt,
      })
      resolve({
        items,
        nextCursor: payload.nextCursor || '',
        sourceLabel: payload.sourceLabel || translate('defaultDsAccountName'),
      })
    })
    try {
      if (!api.dsList) {
        throw new Error(translate('dsWebNativeRequired'))
      }
      api.dsList(accountId, cursor, requestId)
    } catch (error) {
      window.clearTimeout(timer)
      listWaiters.delete(requestId)
      log.error('dsWeb', '调用原生 DS 列表桥接失败', {
        requestId,
        error: error instanceof Error ? error.message : String(error),
      })
      reject(error instanceof Error ? error : new Error(String(error)))
    }
  })
}

/** 拉取单个官方会话正文 */
export const fetchDsWebDetail = (sourceId: string, sessionId: string): Promise<SessionDetail> => {
  if (isPerfTestSource(sourceId)) {
    return Promise.resolve(getPerfTestDetail(sourceId, sessionId))
  }
  const api = bridge()
  if (!api?.dsDetail) {
    return Promise.reject(new Error(translate('dsWebNativeRequired')))
  }
  const requestId = `ds-detail:${++seq}`
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => {
      detailWaiters.delete(requestId)
      reject(new Error(translate('dsWebDetailTimeout')))
    }, 45_000)
    detailWaiters.set(requestId, (payload) => {
      window.clearTimeout(timer)
      if (!payload.ok || !payload.detail) {
        reject(new Error(payload.error || translate('dsWebDetailFailed')))
        return
      }
      resolve(payload.detail)
    })
    api.dsDetail?.(nativeDsAccountId(sourceId), sessionId, requestId)
  })
}

/** DS 网页全文搜索（官方 /api/v0/index/query SSE）；cursor 由上一页的 nextBeforeSeqId 传入 */
export const searchDsWebSessions = (
  sourceId: string,
  query: string,
  cursor = ''
): Promise<{ items: DsSearchItem[]; nextCursor: string }> => {
  if (isPerfTestSource(sourceId)) {
    return Promise.resolve({ items: [], nextCursor: '' })
  }
  const api = bridge()
  if (!api?.dsSearch) {
    return Promise.reject(new Error(translate('dsWebNativeRequired')))
  }
  const requestId = `ds-search:${++seq}`
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => {
      searchWaiters.delete(requestId)
      reject(new Error(translate('dsWebSearchTimeout')))
    }, 40_000)
    searchWaiters.set(requestId, (payload) => {
      window.clearTimeout(timer)
      if (!payload.ok) {
        reject(new Error(payload.error || translate('dsWebSearchFailed')))
        return
      }
      resolve({
        items: Array.isArray(payload.items) ? payload.items : [],
        nextCursor: payload.nextBeforeSeqId || '',
      })
    })
    api.dsSearch?.(nativeDsAccountId(sourceId), query, cursor, requestId)
  })
}

/** 本地 DS 账号今日 token 用量 */
export const fetchDsUsage = (sourceId: string): Promise<DsUsage> => {
  if (isPerfTestSource(sourceId)) {
    const now = Date.now()
    return Promise.resolve({
      totalTokens: 0,
      sessions: 0,
      rounds: 0,
      dayStart: now - (now % 86_400_000),
      fetchedAt: now,
    })
  }
  const api = bridge()
  if (!api?.dsUsage) {
    return Promise.reject(new Error(translate('dsWebNativeRequired')))
  }
  const requestId = `ds-usage:${++seq}`
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => {
      usageWaiters.delete(requestId)
      reject(new Error(translate('dsWebUsageTimeout')))
    }, 120_000)
    usageWaiters.set(requestId, (payload) => {
      window.clearTimeout(timer)
      if (!payload.ok) {
        reject(new Error(payload.error || translate('dsWebUsageFailed')))
        return
      }
      resolve({
        totalTokens: payload.totalTokens ?? 0,
        sessions: payload.sessions ?? 0,
        rounds: payload.rounds ?? 0,
        dayStart: payload.dayStart ?? 0,
        fetchedAt: payload.fetchedAt ?? Date.now(),
      })
    })
    api.dsUsage?.(nativeDsAccountId(sourceId), requestId)
  })
}

/** 官方会话写操作：改名 / 置顶 / 删除 */
export const dsSessionAction = (
  sourceId: string,
  sessionId: string,
  action: { action: 'rename'; title: string } | { action: 'pin'; pinned: boolean } | { action: 'delete' }
): Promise<void> => {
  if (isPerfTestSource(sourceId)) {
    return Promise.resolve()
  }
  const api = bridge()
  if (!api?.dsAction) {
    return Promise.reject(new Error(translate('dsWebNativeRequired')))
  }
  const requestId = `ds-action:${++seq}`
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => {
      actionWaiters.delete(requestId)
      reject(new Error(translate('dsWebActionTimeout')))
    }, 20_000)
    actionWaiters.set(requestId, (payload) => {
      window.clearTimeout(timer)
      if (!payload.ok) {
        reject(new Error(payload.error || translate('dsWebActionFailed')))
        return
      }
      resolve()
    })
    api.dsAction?.(
      nativeDsAccountId(sourceId),
      sessionId,
      action.action,
      action.action === 'rename' ? action.title : '',
      action.action === 'pin' ? action.pinned : false,
      requestId
    )
  })
}

/** 官方分享：返回可公开访问的分享链接 */
export const dsShareSession = (
  sourceId: string,
  sessionId: string,
  messageIds: string[]
): Promise<string> => {
  if (isPerfTestSource(sourceId)) {
    return Promise.resolve('')
  }
  const api = bridge()
  if (!api?.dsShare) {
    return Promise.reject(new Error(translate('dsWebNativeRequired')))
  }
  const requestId = `ds-share:${++seq}`
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => {
      actionWaiters.delete(requestId)
      reject(new Error(translate('dsWebShareTimeout')))
    }, 20_000)
    actionWaiters.set(requestId, (payload) => {
      window.clearTimeout(timer)
      if (!payload.ok) {
        reject(new Error(payload.error || translate('dsWebShareFailed')))
        return
      }
      resolve(payload.url || '')
    })
    api.dsShare?.(nativeDsAccountId(sourceId), sessionId, JSON.stringify(messageIds), requestId)
  })
}

/** 回答反馈：like / dislike / null（取消） */
export const dsFeedbackMessage = (
  sourceId: string,
  sessionId: string,
  messageId: string,
  type: 'like' | 'dislike' | null
): Promise<void> => {
  if (isPerfTestSource(sourceId)) {
    return Promise.resolve()
  }
  const api = bridge()
  if (!api?.dsFeedback) {
    return Promise.reject(new Error(translate('dsWebNativeRequired')))
  }
  const requestId = `ds-feedback:${++seq}`
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => {
      actionWaiters.delete(requestId)
      reject(new Error(translate('dsWebFeedbackTimeout')))
    }, 20_000)
    actionWaiters.set(requestId, (payload) => {
      window.clearTimeout(timer)
      if (!payload.ok) {
        reject(new Error(payload.error || translate('dsWebFeedbackFailed')))
        return
      }
      resolve()
    })
    api.dsFeedback?.(nativeDsAccountId(sourceId), sessionId, messageId, type ?? '', requestId)
  })
}

/** 原生 DS 源未实现余额，返回统一结构 */
export const nativeDsBalance = () => ({
  source: '' as string,
  available: false,
  currency: 'CNY',
  summary: '',
  fields: [],
  accounts: [],
  fetchedAt: Date.now(),
  stale: false,
  refreshable: false,
  note: translate('dsWebBalanceUnavailable'),
})

