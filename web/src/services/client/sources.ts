import { create } from 'zustand'
import { translate } from '../../i18n/index.js'
import { log } from '../log.js'
import { ClientApiError, clientRequest, hasClientServer, withQuery } from './api.js'
import { dsSourceId, fetchDsWebList, isNativeDsSource, nativeDsBalance } from './dsWeb.js'
import { listLocalAccounts } from '../localAccounts.js'
import type {
  BalanceResponse,
  BootstrapInfo,
  IdentityInfo,
  ModelInfo,
  SessionListItem,
  SourcesResponse,
  SourceId,
  SourceInfo,
} from './types.js'

/**
 * 数据源（本地 / 中继 API / DS 官方账号）与「当前选中源」的统一状态。
 *
 * 历史、模型、余额都按 source 分开缓存；切换时自动 `refresh=force` 拉一次列表
 * （服务端默认 `autoRefreshOnSwitch=true`，客户端不再提供「始终同步最新消息」开关）。
 */

const ACTIVE_KEY = 'chat-demo:active-source'

const readActive = (): SourceId => {
  try {
    return localStorage.getItem(ACTIVE_KEY) || 'local'
  } catch {
    return 'local'
  }
}

const writeActive = (id: SourceId) => {
  try {
    localStorage.setItem(ACTIVE_KEY, id)
  } catch {
    // 存不下就在本次会话内生效
  }
}

/** 没有中继时也能用：本地永远是一个源 */
export const LOCAL_SOURCE: SourceInfo = {
  id: 'local',
  kind: 'local',
  get label() {
    return translate('sessionSourceLocal')
  },
  get shortLabel() {
    return translate('sessionSourceLocal')
  },
  order: 0,
  enabled: true,
  avatarUrl: '',
  capabilities: {
    listSessions: true,
    readSession: true,
    sendMessages: true,
    stream: true,
    copyMode: false,
    attachments: true,
    models: true,
    balance: false,
    refreshList: 'none',
    transferIn: ['download', 'replay'],
    transferOut: ['upload', 'download'],
  },
  status: { state: 'ready', message: '', lastError: '' },
  sessionCount: 0,
  lastSyncAt: 0,
}

/** 本地 DS 网页账号 → 与中继 DS 账号同构的数据源 */
const nativeDsSources = (): SourceInfo[] =>
  listLocalAccounts()
    .filter((account) => account.type === 'ds' && account.enabled !== false)
    .map((account, index): SourceInfo => ({
      id: dsSourceId(account.id),
      kind: 'ds',
      label: account.name,
      shortLabel: account.name.slice(0, 6),
      order: 100 + index,
      enabled: true,
      avatarUrl: account.avatar || '',
      capabilities: {
        ...LOCAL_SOURCE.capabilities,
        balance: false,
        transferIn: [],
        transferOut: [],
      },
      status: { state: 'ready', message: '', lastError: '' },
      sessionCount: 0,
      lastSyncAt: 0,
    }))

/** 把本地 DS 账号并入数据源列表；远端返回的同 id 不重复，已移除的本地 DS 源同步清掉 */
const mergeNativeSources = (list: SourceInfo[]): SourceInfo[] => {
  const native = nativeDsSources()
  const ids = new Set(native.map((item) => item.id))
  return [
    ...list.filter((item) => !ids.has(item.id) && (item.kind !== 'ds' || !isNativeDsSource(item.id))),
    ...native,
  ]
}

type SessionsState = {
  items: SessionListItem[]
  total: number
  loading: boolean
  error: string
  refreshedAt: number
  stale: boolean
  /** 服务端分页游标；null 表示没有更多 */
  nextCursor: string | null
  loadingMore: boolean
}

type SourcesState = {
  ready: boolean
  loading: boolean
  /** 手动刷新账号列表时置真，供切换器显示加载态 */
  refreshing: boolean
  error: string
  serverName: string
  serverVersion: string
  bootstrap: BootstrapInfo | null
  sources: SourceInfo[]
  disabledCount: number
  identity: IdentityInfo | null
  activeSource: SourceId
  /** 每次切换自增，供其他模块感知「源变了」 */
  switchSeq: number
  sessions: Record<SourceId, SessionsState>
  /** 搜索命中的旧会话：不在已加载的一页里，但侧边栏需要临时展示并定位 */
  extraSessions: Record<SourceId, SessionListItem[]>
  clearExtraSessions: (source?: SourceId) => void
  models: Record<SourceId, { items: ModelInfo[]; dsChat: { id: string; name: string } | null; loading: boolean; error: string }>
  balance: Record<SourceId, { data: BalanceResponse | null; loading: boolean; error: string }>

  connect: (options?: { force?: boolean }) => Promise<void>
  refreshSources: () => Promise<boolean>
  loadIdentity: () => Promise<void>
  setActiveSource: (id: SourceId) => void
  /** 搜索命中的旧会话可能不在已加载的一页里：补一条摘要，侧边栏才能定位 */
  ensureSessionSummary: (source: SourceId, item: SessionListItem) => void
  refreshSessions: (source?: SourceId, options?: { force?: boolean }) => Promise<void>
  loadMoreSessions: (source?: SourceId) => Promise<void>
  loadModels: (source: SourceId, options?: { force?: boolean }) => Promise<void>
  loadBalance: (source: SourceId, refresh?: boolean) => Promise<void>
  refreshActive: () => Promise<void>
  syncNativeSources: () => void
  sourceInfo: (id: SourceId) => SourceInfo | null
}

const emptySessions = (): SessionsState => ({
  items: [],
  total: 0,
  loading: false,
  error: '',
  refreshedAt: 0,
  stale: false,
  nextCursor: null,
  loadingMore: false,
})

const emptyModels = () => ({ items: [], dsChat: null, loading: false, error: '' })

const sourceOfServer = (): SourceId => 'relay'

/**
 * 每个源的列表刷新序号：只允许最新一次刷新的结果落到状态里。
 * DS 官方列表偶发慢/空响应，切源和下拉刷新同时发起时，
 * 旧请求晚回来会把新结果覆盖成空列表——这正是「偶发刷不出历史」的来源。
 */
const refreshTokens = new Map<SourceId, number>()
const beginRefresh = (id: SourceId): number => {
  const next = (refreshTokens.get(id) ?? 0) + 1
  refreshTokens.set(id, next)
  return next
}
const refreshCurrent = (id: SourceId, token: number): boolean =>
  (refreshTokens.get(id) ?? 0) === token

/** 每个源的单飞刷新任务：并发触发时复用同一个请求，避免互相覆盖 */
const inFlightRefresh = new Map<SourceId, { force: boolean; promise: Promise<void> }>()

const sleep = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms))

/**
 * 空列表自动重试：官方偶发返回空页时，不要求用户手动下拉或切账号，
 * 后台隔几秒再补一次。只在当前源仍然激活时执行，最多两轮。
 */
const emptyRetryTimers = new Map<SourceId, number>()
const emptyRetryCounts = new Map<SourceId, number>()
let sourcesEpoch = 0

const clearEmptyRetry = (id: SourceId) => {
  const timer = emptyRetryTimers.get(id)
  if (timer) {
    window.clearTimeout(timer)
    emptyRetryTimers.delete(id)
  }
  emptyRetryCounts.delete(id)
}

/** 切换中继服务器：作废旧服务器所有在途刷新与缓存，避免旧响应写回新状态 */
export const resetSourcesForServerChange = () => {
  sourcesEpoch += 1
  for (const timer of emptyRetryTimers.values()) {
    window.clearTimeout(timer)
  }
  emptyRetryTimers.clear()
  emptyRetryCounts.clear()
  inFlightRefresh.clear()
  refreshTokens.clear()
  useSources.setState({
    ready: false,
    loading: false,
    refreshing: false,
    error: '',
    serverName: '',
    serverVersion: '',
    bootstrap: null,
    identity: null,
    sessions: {},
    extraSessions: {},
    models: {},
    balance: {},
  })
}

export const useSources = create<SourcesState>((set, get) => ({
  ready: false,
  loading: false,
  refreshing: false,
  error: '',
  serverName: '',
  serverVersion: '',
  bootstrap: null,
  sources: [LOCAL_SOURCE],
  disabledCount: 0,
  identity: null,
  activeSource: readActive(),
  switchSeq: 0,
  sessions: {},
  extraSessions: {},
  models: {},
  balance: {},

  connect: async () => {
    log.info('client', '连接客户端数据源', {
      hasServer: hasClientServer(),
      activeSource: get().activeSource,
      loading: get().loading,
    })
    if (!hasClientServer()) {
      const sources = mergeNativeSources([LOCAL_SOURCE])
      const active = get().activeSource
      const exists = sources.some((item) => item.id === active)
      const next = exists ? active : 'local'
      writeActive(next)
      log.info('client', '本地模式数据源就绪', {
        activeSource: next,
        sources: sources.map((item) => item.id),
      })
      set({
        ready: true,
        loading: false,
        error: '',
        sources,
        identity: null,
        activeSource: next,
      })
      return
    }
    if (get().loading) {
      return
    }
    const epoch = sourcesEpoch
    const wasReady = get().ready
    set({ loading: true, error: '' })
    try {
      const bootstrap = await clientRequest<BootstrapInfo>(
        withQuery('/api/v1/client/bootstrap', { include: 'sources,identity,matrix' }),
        { timeoutMs: 20000 }
      )
      if (epoch !== sourcesEpoch) {
        return
      }
      const sources = mergeNativeSources(Array.isArray(bootstrap.sources) ? bootstrap.sources : [LOCAL_SOURCE])
      const active = get().activeSource
      const exists = sources.some((item) => item.id === active)
      const nextSource = exists ? active : (bootstrap.defaults?.source ?? sources[0]?.id ?? 'local')
      log.info('client', '客户端启动信息加载成功', {
        activeSource: nextSource,
        sources: sources.map((item) => item.id),
        serverVersion: bootstrap.server?.version ?? '',
      })
      set({
        ready: true,
        loading: false,
        error: '',
        bootstrap,
        sources,
        identity: bootstrap.identity ?? null,
        serverName: bootstrap.server?.name ?? '',
        serverVersion: bootstrap.server?.version ?? '',
        activeSource: nextSource,
      })
      // 本地 DS 账号不依赖中继：不在首屏连接里等 bootstrap，
      // 由 App 启动时直接触发一次拉取，避免中继慢/离线时侧边栏空白。
      if (!wasReady && !isNativeDsSource(get().activeSource)) {
        void get().refreshActive()
      }
    } catch (error) {
      if (epoch !== sourcesEpoch) {
        return
      }
      const message = error instanceof Error ? error.message : String(error)
      log.warn('client', '加载客户端启动信息失败', { error: message, activeSource: get().activeSource })
      // 中继离线时仍然保留本地与本地 DS 账号，拉取到本地不依赖中继
      const sources = mergeNativeSources([LOCAL_SOURCE])
      const active = get().activeSource
      set({
        ready: true,
        loading: false,
        error: message,
        sources,
        activeSource: sources.some((item) => item.id === active) ? active : 'local',
      })
    }
  },

  refreshSources: async () => {
    if (!hasClientServer() || get().refreshing) {
      return false
    }
    const epoch = sourcesEpoch
    set({ refreshing: true })
    try {
      const data = await clientRequest<SourcesResponse>('/api/v1/client/sources')
      if (epoch !== sourcesEpoch) {
        return false
      }
      const sources = mergeNativeSources(data.sources?.length ? data.sources : [LOCAL_SOURCE])
      const active = get().activeSource
      const exists = sources.some((item) => item.id === active)
      set({
        sources,
        disabledCount: data.disabledCount ?? 0,
        activeSource: exists ? active : 'local',
        error: '',
      })
      return true
    } catch (error) {
      if (epoch !== sourcesEpoch) {
        return false
      }
      const message = error instanceof Error ? error.message : String(error)
      log.warn('client', '刷新数据源失败', { error: message })
      set({ error: message })
      return false
    } finally {
      if (epoch === sourcesEpoch) {
        set({ refreshing: false })
      }
    }
  },

  loadIdentity: async () => {
    if (!hasClientServer()) {
      return
    }
    const epoch = sourcesEpoch
    try {
      const identity = await clientRequest<IdentityInfo>('/api/v1/client/identity')
      if (epoch === sourcesEpoch) {
        set({ identity })
      }
    } catch (error) {
      log.warn('client', '加载身份失败', {
        error: error instanceof Error ? error.message : String(error),
      })
    }
  },

  setActiveSource: (id) => {
    if (get().activeSource === id) {
      return
    }
    log.info('client', '切换数据源', { from: get().activeSource, to: id })
    writeActive(id)
    set((state) => ({
      activeSource: id,
      switchSeq: state.switchSeq + 1,
      // 搜索命中的临时会话只属于上一个源
      extraSessions: { ...state.extraSessions, [state.activeSource]: [] },
    }))
    if (id !== 'local') {
      if (isNativeDsSource(id)) {
        void get().refreshSessions(id, { force: true })
        void get().loadModels(id)
        return
      }
      // 本地账号启动时不会拉 bootstrap；首次切到服务器账号时再补上
      const ensure = get().bootstrap ? Promise.resolve() : get().connect()
      void ensure.then(() => {
        if (get().activeSource !== id) {
          return
        }
        // 普通切源用服务端缓存/自动刷新；只有手动下拉才强制回官方
        void get().refreshSessions(id, { force: false })
        void get().loadModels(id)
        void get().loadBalance(id)
      })
    }
  },

  clearExtraSessions: (source) => {
    set((state) => {
      const id = source ?? state.activeSource
      if (!(state.extraSessions[id] ?? []).length) {
        return {}
      }
      return { extraSessions: { ...state.extraSessions, [id]: [] } }
    })
  },

  ensureSessionSummary: (source, item) => {
    set((state) => {
      const existing = state.extraSessions[source] ?? []
      return {
        extraSessions: {
          ...state.extraSessions,
          [source]: [item, ...existing.filter((entry) => entry.id !== item.id)],
        },
      }
    })
  },

  refreshSessions: async (source, options) => {
    const id = source ?? get().activeSource
    const epoch = sourcesEpoch
    const native = isNativeDsSource(id)
    if (id === 'local' || (!hasClientServer() && !native)) {
      log.info('sessions', '跳过刷新会话列表', {
        source: id,
        reason: id === 'local' ? 'local' : 'no-client-server',
      })
      return
    }
    const force = options?.force === true
    // 同一源同时只保留一个刷新任务：避免旧请求成功结果被更新但失败的请求按版本号丢弃
    for (;;) {
      const running = inFlightRefresh.get(id)
      if (!running) {
        break
      }
      log.info('sessions', '刷新已在进行，等待复用', {
        source: id,
        native,
        force,
        runningForce: running.force,
      })
      await running.promise
      if (epoch !== sourcesEpoch) {
        return
      }
      if (!force || running.force) {
        return
      }
    }
    if (epoch !== sourcesEpoch) {
      return
    }
    const entry: { force: boolean; promise: Promise<void> } = {
      force,
      promise: Promise.resolve(),
    }
    inFlightRefresh.set(id, entry)
    entry.promise = (async () => {
      const startedAt = Date.now()
      const token = beginRefresh(id)
      const existingItems = get().sessions[id]?.items.length ?? 0
      log.info('sessions', '开始刷新会话列表', {
        source: id,
        native,
        force,
        existingItems,
      })
      const scheduleEmptyRetry = (reason: string) => {
        const count = (emptyRetryCounts.get(id) ?? 0) + 1
        if (count > 2 || emptyRetryTimers.has(id)) {
          log.warn('sessions', '不再自动重试会话列表', { source: id, native, reason, count })
          return
        }
        emptyRetryCounts.set(id, count)
        const delay = count === 1 ? 5000 : 12000
        log.warn('sessions', '安排自动重试会话列表', { source: id, native, reason, count, delay })
        const timer = window.setTimeout(() => {
          emptyRetryTimers.delete(id)
          const state = get()
          log.info('sessions', '触发自动重试会话列表', {
            source: id,
            active: state.activeSource,
            count,
          })
          if (state.activeSource !== id) {
            emptyRetryCounts.delete(id)
            return
          }
          void state.refreshSessions(id, { force: true })
        }, delay)
        emptyRetryTimers.set(id, timer)
      }
      set((state) => ({
        sessions: {
          ...state.sessions,
          [id]: { ...(state.sessions[id] ?? emptySessions()), loading: true, error: '' },
        },
      }))
      try {
        if (native) {
          let page: { items: SessionListItem[]; nextCursor: string; sourceLabel: string } | null = null
          let lastError = ''
          const delays = [0, 700, 1600]
          for (let attempt = 0; attempt < delays.length; attempt += 1) {
            const delay = delays[attempt]
            if (delay > 0) {
              log.warn('sessions', '原生 DS 列表重试等待', {
                source: id,
                attempt: attempt + 1,
                delay,
                lastError,
              })
              await sleep(delay)
            }
            try {
              const next = await fetchDsWebList(id)
              log.info('sessions', '原生 DS 列表返回', {
                source: id,
                attempt: attempt + 1,
                items: next.items.length,
                hasCursor: Boolean(next.nextCursor),
                ms: Date.now() - startedAt,
              })
              if (!page || next.items.length > 0) {
                page = next
              }
              if (next.items.length > 0) {
                break
              }
            } catch (error) {
              lastError = error instanceof Error ? error.message : String(error)
              log.warn('sessions', '原生 DS 列表请求失败', {
                source: id,
                attempt: attempt + 1,
                error: lastError,
              })
            }
          }
          if (!refreshCurrent(id, token)) {
            log.warn('sessions', '丢弃过期刷新结果', {
              source: id,
              native,
              token,
              currentToken: refreshTokens.get(id),
            })
            return
          }
          if (!page || !page.items.length) {
            const latest = get().sessions[id] ?? emptySessions()
            const kept = latest.items.length
            if (lastError) {
              log.error('sessions', '原生 DS 会话列表刷新失败', {
                source: id,
                error: lastError,
                kept,
                ms: Date.now() - startedAt,
              })
            } else {
              log.warn('sessions', '原生 DS 会话列表返回空页', {
                source: id,
                kept,
                ms: Date.now() - startedAt,
              })
            }
            set((state) => ({
              sessions: {
                ...state.sessions,
                [id]: {
                  ...(state.sessions[id] ?? latest),
                  loading: false,
                  error: kept > 0 ? '' : lastError,
                  stale: kept > 0,
                  loadingMore: false,
                },
              },
            }))
            scheduleEmptyRetry(lastError ? 'request-failed' : 'empty-page')
            return
          }
          clearEmptyRetry(id)
          const items = page.items
          const nextCursor = page.nextCursor || ''
          log.info('sessions', '原生 DS 会话列表刷新成功', {
            source: id,
            items: items.length,
            hasCursor: Boolean(nextCursor),
            ms: Date.now() - startedAt,
          })
          set((state) => ({
            sessions: {
              ...state.sessions,
              [id]: {
                items,
                total: items.length,
                loading: false,
                error: '',
                refreshedAt: Date.now(),
                stale: false,
                nextCursor: nextCursor || null,
                loadingMore: false,
              },
            },
            sources: state.sources.map((item) =>
              item.id === id
                ? { ...item, sessionCount: items.length, label: page?.sourceLabel || item.label }
                : item
            ),
          }))
          return
        }
        const request = () =>
          clientRequest<{
            sessions: SessionListItem[]
            total: number
            refreshedAt: number
            stale: boolean
            nextCursor?: string
          }>(
            withQuery('/api/v1/client/sessions', {
              source: id,
              refresh: force ? 'force' : 'auto',
              limit: 200,
            }),
            { timeoutMs: 30000 }
          )
        let data = await request()
        let items = Array.isArray(data.sessions) ? data.sessions : []
        log.info('sessions', '远端会话列表返回', {
          source: id,
          items: items.length,
          total: data.total ?? 0,
          ms: Date.now() - startedAt,
        })
        if (items.length === 0) {
          // 服务端偶发返回空页时先重试一次，避免把已有列表清空
          log.warn('sessions', '远端会话列表为空，重试一次', { source: id })
          await sleep(600)
          try {
            data = await request()
            items = Array.isArray(data.sessions) ? data.sessions : []
            log.info('sessions', '远端会话列表重试返回', {
              source: id,
              items: items.length,
              total: data.total ?? 0,
              ms: Date.now() - startedAt,
            })
          } catch (error) {
            log.warn('sessions', '远端会话列表重试失败', {
              source: id,
              error: error instanceof Error ? error.message : String(error),
            })
          }
        }
        if (!refreshCurrent(id, token)) {
          log.warn('sessions', '丢弃过期刷新结果', {
            source: id,
            native,
            token,
            currentToken: refreshTokens.get(id),
          })
          return
        }
        if (items.length === 0) {
          const latest = get().sessions[id] ?? emptySessions()
          const kept = latest.items.length
          log.warn('sessions', '远端会话列表返回空页', { source: id, kept, ms: Date.now() - startedAt })
          set((state) => ({
            sessions: {
              ...state.sessions,
              [id]: {
                ...(state.sessions[id] ?? latest),
                loading: false,
                stale: kept > 0,
                loadingMore: false,
              },
            },
          }))
          scheduleEmptyRetry('empty-page')
          return
        }
        clearEmptyRetry(id)
        log.info('sessions', '远端会话列表刷新成功', {
          source: id,
          items: items.length,
          total: data.total ?? items.length,
          ms: Date.now() - startedAt,
        })
        set((state) => ({
          sessions: {
            ...state.sessions,
            [id]: {
              items,
              total: data.total ?? items.length,
              loading: false,
              error: '',
              refreshedAt: data.refreshedAt ?? Date.now(),
              stale: data.stale === true,
              nextCursor: data.nextCursor || null,
              loadingMore: false,
            },
          },
          sources: state.sources.map((item) =>
            item.id === id ? { ...item, sessionCount: data.total ?? item.sessionCount } : item
          ),
        }))
      } catch (error) {
        if (!refreshCurrent(id, token)) {
          log.warn('sessions', '丢弃过期刷新异常', {
            source: id,
            native,
            token,
            currentToken: refreshTokens.get(id),
          })
          return
        }
        const message = error instanceof Error ? error.message : String(error)
        const latest = get().sessions[id] ?? emptySessions()
        const kept = latest.items.length
        log.error('sessions', '刷新会话列表失败', {
          source: id,
          native,
          error: message,
          kept,
          ms: Date.now() - startedAt,
        })
        set((state) => ({
          sessions: {
            ...state.sessions,
            [id]: {
              ...(state.sessions[id] ?? emptySessions()),
              loading: false,
              loadingMore: false,
              error: kept > 0 ? '' : message,
              stale: kept > 0 ? true : latest.stale,
            },
          },
        }))
        scheduleEmptyRetry('request-failed')
        if (error instanceof ClientApiError && error.code === 'source_disabled') {
          void get().refreshSources()
        }
      } finally {
        if (inFlightRefresh.get(id) === entry) {
          inFlightRefresh.delete(id)
        }
        log.info('sessions', '刷新会话列表流程结束', {
          source: id,
          native,
          ms: Date.now() - startedAt,
        })
      }
    })()
    await entry.promise
  },

  loadMoreSessions: async (source) => {
    const id = source ?? get().activeSource
    const native = isNativeDsSource(id)
    if (id === 'local' || (!hasClientServer() && !native)) {
      return
    }
    const current = get().sessions[id] ?? emptySessions()
    if (current.loading || current.loadingMore || !current.nextCursor) {
      return
    }
    set((state) => ({
      sessions: {
        ...state.sessions,
        [id]: { ...current, loadingMore: true },
      },
    }))
    const epoch = sourcesEpoch
    const tokenAtStart = refreshTokens.get(id) ?? 0
    try {
      if (native) {
        const page = await fetchDsWebList(id, current.nextCursor || '')
        if (epoch !== sourcesEpoch || (refreshTokens.get(id) ?? 0) !== tokenAtStart) {
          return
        }
        set((state) => {
          const latest = state.sessions[id] ?? emptySessions()
          const known = new Set(latest.items.map((item) => item.id))
          const appended = page.items.filter((item) => !known.has(item.id))
          return {
            sessions: {
              ...state.sessions,
              [id]: {
                ...latest,
                items: [...latest.items, ...appended],
                total: latest.items.length + appended.length,
                loadingMore: false,
                nextCursor: page.nextCursor || null,
              },
            },
          }
        })
        return
      }
      const data = await clientRequest<{
        sessions: SessionListItem[]
        total: number
        nextCursor?: string
      }>(
        withQuery('/api/v1/client/sessions', {
          source: id,
          refresh: 'never',
          limit: 200,
          // 服务端按 offset 分页；部分版本只认 offset，cursor 一并带上做兼容
          offset: current.nextCursor,
          cursor: current.nextCursor,
        }),
        { timeoutMs: 30000 }
      )
      if (epoch !== sourcesEpoch || (refreshTokens.get(id) ?? 0) !== tokenAtStart) {
        return
      }
      set((state) => {
        const latest = state.sessions[id] ?? emptySessions()
        const known = new Set(latest.items.map((item) => item.id))
        const appended = (Array.isArray(data.sessions) ? data.sessions : []).filter(
          (item) => !known.has(item.id)
        )
        return {
          sessions: {
            ...state.sessions,
            [id]: {
              ...latest,
              items: [...latest.items, ...appended],
              total: data.total ?? latest.total,
              loadingMore: false,
              nextCursor: data.nextCursor || null,
            },
          },
        }
      })
    } catch (error) {
      if (epoch !== sourcesEpoch) {
        return
      }
      set((state) => ({
        sessions: {
          ...state.sessions,
          [id]: {
            ...(state.sessions[id] ?? emptySessions()),
            loadingMore: false,
            error: error instanceof Error ? error.message : String(error),
          },
        },
      }))
    }
  },

  loadModels: async (source, options) => {
    if (isNativeDsSource(source)) {
      set((state) => ({
        models: {
          ...state.models,
          [source]: {
            items: [{ id: 'ds-chat', name: translate('modelDsChatLabel'), context: 0, type: 'chat', available: true }],
            dsChat: { id: 'ds-chat', name: translate('modelDsChatLabel') },
            loading: false,
            error: '',
          },
        },
      }))
      return
    }
    if (source === 'local' && !hasClientServer()) {
      return
    }
    const epoch = sourcesEpoch
    const current = get().models[source]
    if (current?.loading || (current && current.items.length > 0 && !options?.force)) {
      return
    }
    set((state) => ({
      models: {
        ...state.models,
        [source]: { ...(state.models[source] ?? emptyModels()), loading: true, error: '' },
      },
    }))
    try {
      const data = await clientRequest<{
        models: ModelInfo[]
        dsChat?: { id: string; name: string } | null
      }>(withQuery('/api/v1/client/models', { source }))
      if (epoch !== sourcesEpoch) {
        return
      }
      set((state) => ({
        models: {
          ...state.models,
          [source]: {
            items: Array.isArray(data.models) ? data.models : [],
            dsChat: data.dsChat ?? null,
            loading: false,
            error: '',
          },
        },
      }))
    } catch (error) {
      if (epoch !== sourcesEpoch) {
        return
      }
      const message = error instanceof Error ? error.message : String(error)
      set((state) => ({
        models: {
          ...state.models,
          [source]: { ...(state.models[source] ?? emptyModels()), loading: false, error: message },
        },
      }))
    }
  },

  loadBalance: async (source, refresh) => {
    if (isNativeDsSource(source)) {
      set((state) => ({
        balance: {
          ...state.balance,
          [source]: { data: { ...nativeDsBalance(), source }, loading: false, error: '' },
        },
      }))
      return
    }
    if (source === 'local' || !hasClientServer()) {
      return
    }
    const epoch = sourcesEpoch
    const current = get().balance[source]
    if (current?.loading) {
      return
    }
    set((state) => ({
      balance: {
        ...state.balance,
        [source]: { data: state.balance[source]?.data ?? null, loading: true, error: '' },
      },
    }))
    try {
      const data = await clientRequest<BalanceResponse>(
        withQuery('/api/v1/client/balance', { source, refresh: refresh ? 1 : undefined }),
        { timeoutMs: 20000 }
      )
      if (epoch !== sourcesEpoch) {
        return
      }
      set((state) => ({
        balance: { ...state.balance, [source]: { data, loading: false, error: '' } },
      }))
    } catch (error) {
      if (epoch !== sourcesEpoch) {
        return
      }
      const message = error instanceof Error ? error.message : String(error)
      set((state) => ({
        balance: {
          ...state.balance,
          [source]: { data: state.balance[source]?.data ?? null, loading: false, error: message },
        },
      }))
    }
  },

  refreshActive: async () => {
    const id = get().activeSource
    log.info('client', '刷新当前数据源', { source: id, ready: get().ready })
    if (id === 'local') {
      return
    }
    if (isNativeDsSource(id)) {
      await Promise.all([
        get().refreshSessions(id, { force: false }),
        get().loadModels(id),
      ])
      return
    }
    await Promise.all([
      get().refreshSessions(id, { force: false }),
      get().loadModels(id, { force: true }),
      id === sourceOfServer() ? get().loadBalance(id) : Promise.resolve(),
    ])
  },

  syncNativeSources: () => {
    set((state) => {
      const sources = mergeNativeSources(state.sources)
      const exists = sources.some((item) => item.id === state.activeSource)
      const activeSource = exists ? state.activeSource : 'local'
      if (!exists) {
        writeActive(activeSource)
      }
      return {
        ready: true,
        sources,
        activeSource,
      }
    })
  },

  sourceInfo: (id) => get().sources.find((item) => item.id === id) ?? null,
}))



