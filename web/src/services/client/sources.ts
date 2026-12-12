import { create } from 'zustand'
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
  label: '本地',
  shortLabel: '本地',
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

/** 把本地 DS 账号并入数据源列表；远端返回的同 id 不重复 */
const mergeNativeSources = (list: SourceInfo[]): SourceInfo[] => {
  const native = nativeDsSources()
  const ids = new Set(native.map((item) => item.id))
  return [...list.filter((item) => !ids.has(item.id)), ...native]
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

const sleep = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms))

/**
 * 空列表自动重试：官方偶发返回空页时，不要求用户手动下拉或切账号，
 * 后台隔几秒再补一次。只在当前源仍然激活时执行，最多两轮。
 */
const emptyRetryTimers = new Map<SourceId, number>()
const emptyRetryCounts = new Map<SourceId, number>()

const clearEmptyRetry = (id: SourceId) => {
  const timer = emptyRetryTimers.get(id)
  if (timer) {
    window.clearTimeout(timer)
    emptyRetryTimers.delete(id)
  }
  emptyRetryCounts.delete(id)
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
    if (!hasClientServer()) {
      const sources = mergeNativeSources([LOCAL_SOURCE])
      const active = get().activeSource
      const exists = sources.some((item) => item.id === active)
      const next = exists ? active : 'local'
      writeActive(next)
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
    const wasReady = get().ready
    set({ loading: true, error: '' })
    try {
      const bootstrap = await clientRequest<BootstrapInfo>(
        withQuery('/api/v1/client/bootstrap', { include: 'sources,identity,matrix' }),
        { timeoutMs: 20000 }
      )
      const sources = mergeNativeSources(Array.isArray(bootstrap.sources) ? bootstrap.sources : [LOCAL_SOURCE])
      const active = get().activeSource
      const exists = sources.some((item) => item.id === active)
      set({
        ready: true,
        loading: false,
        error: '',
        bootstrap,
        sources,
        identity: bootstrap.identity ?? null,
        serverName: bootstrap.server?.name ?? '',
        serverVersion: bootstrap.server?.version ?? '',
        activeSource: exists ? active : (bootstrap.defaults?.source ?? sources[0]?.id ?? 'local'),
      })
      // 本地 DS 账号不依赖中继：不在首屏连接里等 bootstrap，
      // 由 App 启动时直接触发一次拉取，避免中继慢/离线时侧边栏空白。
      if (!wasReady && !isNativeDsSource(get().activeSource)) {
        void get().refreshActive()
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      log.warn('client', '加载客户端启动信息失败', { error: message })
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
    set({ refreshing: true })
    try {
      const data = await clientRequest<SourcesResponse>('/api/v1/client/sources')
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
      const message = error instanceof Error ? error.message : String(error)
      log.warn('client', '刷新数据源失败', { error: message })
      set({ error: message })
      return false
    } finally {
      set({ refreshing: false })
    }
  },

  loadIdentity: async () => {
    if (!hasClientServer()) {
      return
    }
    try {
      const identity = await clientRequest<IdentityInfo>('/api/v1/client/identity')
      set({ identity })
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
    set((state) => ({
      extraSessions: { ...state.extraSessions, [source]: [item] },
    }))
  },

  refreshSessions: async (source, options) => {
    const id = source ?? get().activeSource
    const native = isNativeDsSource(id)
    if (id === 'local' || (!hasClientServer() && !native)) {
      return
    }
    const token = beginRefresh(id)
    const scheduleEmptyRetry = () => {
      const count = (emptyRetryCounts.get(id) ?? 0) + 1
      if (count > 2 || emptyRetryTimers.has(id)) {
        return
      }
      emptyRetryCounts.set(id, count)
      const timer = window.setTimeout(() => {
        emptyRetryTimers.delete(id)
        const state = get()
        if (state.activeSource !== id) {
          emptyRetryCounts.delete(id)
          return
        }
        void state.refreshSessions(id, { force: true })
      }, count === 1 ? 5000 : 12000)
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
        let page = await fetchDsWebList(id)
        // 官方列表偶发返回空页（限流 / 网关抖动）：多试两次，别把已有历史清空。
        // 只有确实一直为空时才接受空列表，避免「偶发刷不出历史 → 只能切账号恢复」。
        for (const delay of [700, 1600]) {
          if (page.items.length > 0) {
            break
          }
          await sleep(delay)
          try {
            const retry = await fetchDsWebList(id)
            if (retry.items.length > 0) {
              page = retry
              break
            }
          } catch {
            // 保留首次结果，交给下面的缓存兜底
          }
        }
        if (!refreshCurrent(id, token)) {
          return
        }
        if (!page.items.length) {
          const latest = get().sessions[id] ?? emptySessions()
          set((state) => ({
            sessions: {
              ...state.sessions,
              [id]: {
                ...(state.sessions[id] ?? latest),
                loading: false,
                stale: latest.items.length > 0,
                loadingMore: false,
              },
            },
          }))
          scheduleEmptyRetry()
          return
        }
        clearEmptyRetry(id)
        const items = page.items
        const nextCursor = page.nextCursor || ''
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
              ? { ...item, sessionCount: items.length, label: page.sourceLabel || item.label }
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
            refresh: options?.force ? 'force' : 'auto',
            limit: 200,
          }),
          { timeoutMs: 30000 }
        )
      let data = await request()
      let items = Array.isArray(data.sessions) ? data.sessions : []
      if (items.length === 0) {
        // 服务端偶发返回空页时先重试一次，避免把已有列表清空
        await sleep(600)
        try {
          data = await request()
          items = Array.isArray(data.sessions) ? data.sessions : []
        } catch {
          // 保持空结果，下面走缓存兜底
        }
      }
      if (!refreshCurrent(id, token)) {
        return
      }
      if (items.length === 0) {
        const latest = get().sessions[id] ?? emptySessions()
        set((state) => ({
          sessions: {
            ...state.sessions,
            [id]: {
              ...(state.sessions[id] ?? latest),
              loading: false,
              stale: latest.items.length > 0,
              loadingMore: false,
            },
          },
        }))
        scheduleEmptyRetry()
        return
      }
      clearEmptyRetry(id)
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
        return
      }
      const message = error instanceof Error ? error.message : String(error)
      set((state) => ({
        sessions: {
          ...state.sessions,
          [id]: { ...(state.sessions[id] ?? emptySessions()), loading: false, error: message },
        },
      }))
      if (error instanceof ClientApiError && error.code === 'source_disabled') {
        void get().refreshSources()
      }
    }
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
    const tokenAtStart = refreshTokens.get(id) ?? 0
    try {
      if (native) {
        const page = await fetchDsWebList(id, current.nextCursor || '')
        if ((refreshTokens.get(id) ?? 0) !== tokenAtStart) {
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
      if ((refreshTokens.get(id) ?? 0) !== tokenAtStart) {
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
            items: [{ id: 'ds-chat', name: 'DS 网页对话', context: 0, type: 'chat', available: true }],
            dsChat: { id: 'ds-chat', name: 'DS 网页对话' },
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
      set((state) => ({
        balance: { ...state.balance, [source]: { data, loading: false, error: '' } },
      }))
    } catch (error) {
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
      return {
        ready: true,
        sources,
        activeSource: exists ? state.activeSource : 'local',
      }
    })
  },

  sourceInfo: (id) => get().sources.find((item) => item.id === id) ?? null,
}))



