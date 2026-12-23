import { create } from 'zustand'
import { translate } from '../i18n/index.js'
import { useSettings } from './settings.js'
import { createId } from '../utils/id.js'

/**
 * 中继（自建服务层）：配置、登录换令牌、接口分流。
 *
 * 令牌单独走 `x-relay-token`，Authorization / x-api-key 留给上游 API Key，
 * 这样中继有没有配服务端 Key 都不会互相打架。
 */

export type ApiKind = 'chat' | 'search' | 'parse' | 'speech'
export type RouteTarget = 'account' | 'apikey' | 'relay' | 'disabled'

export type RelayServer = {
  id: string
  /** 显示名称，接口分流里用它 */
  name: string
  /** 形如 https://relay.example.com:8443，不带结尾斜杠 */
  url: string
  /** 在 WebUI「账号令牌」里创建的密钥（shr_...），客户端只保存这一份 */
  key: string
  /** 老版本字段：v1 用账号密码换来的令牌，迁移时并入 key */
  token?: string
  username?: string
  password?: string
  tokenExpiresAt?: number
  /** 中继侧账号名（v2 不再登录，通常为空） */
  userName: string
  lastStatus: 'unknown' | 'ok' | 'error'
  lastError: string
  lastCheckedAt: number
}

export type RouteChoice = {
  target: RouteTarget
  /** target 为 relay 时指向某台中继 */
  relayId: string | null
}

/** 搜索 / 解析 / 语音可用的接口：DSH 账号、官方 API Key、中继服务器 */
export type InterfaceRef = {
  kind: 'dsh' | 'api' | 'relay' | 'local'
  id: string
}

export type ServiceKind = 'search' | 'parse' | 'speech'

type Persisted = {
  servers: RelayServer[]
  routes: Record<ApiKind, RouteChoice>
  /** 手动精细路由：按顺序尝试 */
  interfaceRoutes: Record<ServiceKind, InterfaceRef[]>
  /** DS 账号语音专用接口（只允许一个） */
  dsSpeechRef: InterfaceRef | null
  /** 本地 ASR 模型 id */
  localAsrModel: string
  /** 搜索/解析/语音是否跟随模型出口；默认开启，关闭后才能混搭 */
  followChatRoute: boolean
  /** 哪台中继负责聊天数据同步；null 表示用配置里的第一台 */
  syncServerId: string | null
  identitySource: 'account' | 'local' | 'relay'
  identityRelayId: string | null
}

const KEY = 'chat-demo:relay'
const LOCAL_ASR_MODEL_IDS = ['paraformer-zh-small', 'zipformer-small', 'sensevoice-int8']
const normalizeLocalAsrModel = (value: unknown): string =>
  typeof value === 'string' && LOCAL_ASR_MODEL_IDS.includes(value)
    ? value
    : 'paraformer-zh-small'

const defaultRoutes = (): Record<ApiKind, RouteChoice> => ({
  chat: { target: 'account', relayId: null },
  search: { target: 'account', relayId: null },
  parse: { target: 'account', relayId: null },
  speech: { target: 'account', relayId: null },
})

const defaultInterfaceRoutes = (): Record<ServiceKind, InterfaceRef[]> => ({
  search: [],
  parse: [],
  speech: [],
})

const isInterfaceRef = (value: unknown): value is InterfaceRef => {
  if (!value || typeof value !== 'object') {
    return false
  }
  const ref = value as Partial<InterfaceRef>
  return (
    (ref.kind === 'dsh' || ref.kind === 'api' || ref.kind === 'relay' || ref.kind === 'local') &&
    typeof ref.id === 'string'
  )
}

/** 模型接口当前走哪个出口：中继 > API Key > 账号 */
export const modelRoute = (): RouteChoice => {
  const settings = useSettings.getState()
  if (settings.chatRelayId) {
    // 聊天走中继时统一用「中继服务器」里选中的那台，避免各路由指向不同服务器
    const relay = syncServer()
    if (relay) {
      return { target: 'relay', relayId: relay.id }
    }
  }
  return settings.authRoute === 'apikey'
    ? { target: 'apikey', relayId: null }
    : { target: 'account', relayId: null }
}

const load = (): Persisted => {  try {
    const raw = localStorage.getItem(KEY)
    if (!raw) {
      throw new Error('empty')
    }
    const parsed = JSON.parse(raw) as Partial<Persisted>
    const routes = defaultRoutes()
    for (const kind of Object.keys(routes) as ApiKind[]) {
      const saved = parsed.routes?.[kind]
      if (
        saved &&
        (saved.target === 'account' ||
          saved.target === 'apikey' ||
          saved.target === 'relay' ||
          saved.target === 'disabled')
      ) {
        routes[kind] = { target: saved.target, relayId: saved.relayId ?? null }
      }
    }
    const interfaceRoutes = defaultInterfaceRoutes()
    for (const kind of Object.keys(interfaceRoutes) as ServiceKind[]) {
      const saved = parsed.interfaceRoutes?.[kind]
      if (Array.isArray(saved)) {
        interfaceRoutes[kind] = saved.filter(isInterfaceRef)
      }
    }
    return {
      servers: Array.isArray(parsed.servers)
        ? (parsed.servers as RelayServer[]).map((server) => ({
            ...server,
            key: server.key || server.token || '',
          }))
        : [],
      routes,
      interfaceRoutes,
      dsSpeechRef: isInterfaceRef(parsed.dsSpeechRef) ? parsed.dsSpeechRef : null,
      localAsrModel: normalizeLocalAsrModel(parsed.localAsrModel),
      followChatRoute: parsed.followChatRoute !== false,
      syncServerId: parsed.syncServerId ?? null,
      identitySource:
        parsed.identitySource === 'relay' || parsed.identitySource === 'local'
          ? parsed.identitySource
          : 'account',
      identityRelayId: parsed.identityRelayId ?? null,
    }
  } catch {
    return {
      servers: [],
      routes: defaultRoutes(),
      interfaceRoutes: defaultInterfaceRoutes(),
      dsSpeechRef: null,
      localAsrModel: 'paraformer-zh-small',
      followChatRoute: true,
      syncServerId: null,
      identitySource: 'account',
      identityRelayId: null,
    }
  }
}

const save = (state: Persisted) => {
  try {
    localStorage.setItem(KEY, JSON.stringify(state))
  } catch {
    // 配额满时忽略：配置丢失比崩溃好
  }
}

type RelayState = Persisted & {
  saveServer: (server: Omit<RelayServer, 'lastStatus' | 'lastError' | 'lastCheckedAt'> & Partial<RelayServer>) => void
  removeServer: (id: string) => void
  patchServer: (id: string, patch: Partial<RelayServer>) => void
  setRoute: (kind: ApiKind, choice: RouteChoice) => void
  setInterfaceRoutes: (kind: ServiceKind, refs: InterfaceRef[]) => void
  setDsSpeechRef: (ref: InterfaceRef | null) => void
  setLocalAsrModel: (model: string) => void
  setFollowChatRoute: (value: boolean) => void
  setSyncServer: (id: string | null) => void
  setIdentity: (source: 'account' | 'local' | 'relay', relayId: string | null) => void
}

const persist = (get: () => RelayState) => {
  const {
    servers,
    routes,
    interfaceRoutes,
    dsSpeechRef,
    localAsrModel,
    followChatRoute,
    syncServerId,
    identitySource,
    identityRelayId,
  } = get()
  save({
    servers,
    routes,
    interfaceRoutes,
    dsSpeechRef,
    localAsrModel,
    followChatRoute,
    syncServerId,
    identitySource,
    identityRelayId,
  })
}

export const useRelay = create<RelayState>((set) => ({
  ...load(),
  saveServer: (server) =>
    set((state) => {
      const exists = state.servers.some((item) => item.id === server.id)
      const next: RelayServer = {
        lastStatus: 'unknown',
        lastError: '',
        lastCheckedAt: 0,
        ...server,
        id: server.id || createId(),
      } as RelayServer
      const servers = exists
        ? state.servers.map((item) => (item.id === next.id ? { ...item, ...next } : item))
        : [...state.servers, next]
      return { servers }
    }),
  removeServer: (id) =>
    set((state) => {
      const routes = { ...state.routes }
      for (const kind of Object.keys(routes) as ApiKind[]) {
        if (routes[kind].relayId === id) {
          routes[kind] = { target: 'account', relayId: null }
        }
      }
      return {
        servers: state.servers.filter((item) => item.id !== id),
        routes,
        // 删掉的正好是同步服务器：退回「第一台」语义
        syncServerId: state.syncServerId === id ? null : state.syncServerId,
        identityRelayId: state.identityRelayId === id ? null : state.identityRelayId,
        identitySource: state.identitySource === 'relay' && state.identityRelayId === id ? 'account' : state.identitySource,
      }
    }),
  patchServer: (id, patch) =>
    set((state) => ({
      servers: state.servers.map((item) => (item.id === id ? { ...item, ...patch } : item)),
    })),
  setRoute: (kind, choice) => set((state) => ({ routes: { ...state.routes, [kind]: choice } })),
  setInterfaceRoutes: (kind, refs) =>
    set((state) => ({
      interfaceRoutes: { ...state.interfaceRoutes, [kind]: refs },
    })),
  setDsSpeechRef: (dsSpeechRef) => set({ dsSpeechRef }),
  setLocalAsrModel: (localAsrModel) => set({ localAsrModel }),
  setFollowChatRoute: (value) =>
    set((state) => {
      if (!value) {
        return { followChatRoute: false }
      }
      // 开启时立刻把三类接口对齐到模型出口，避免界面还显示旧的混搭值
      const model = modelRoute()
      const routes = { ...state.routes }
      for (const kind of Object.keys(routes) as ApiKind[]) {
        if (kind === 'chat') {
          continue
        }
        routes[kind] = { ...model }
      }
      return { followChatRoute: true, routes }
    }),
  setSyncServer: (id) => set({ syncServerId: id }),
  setIdentity: (source, relayId) => set({ identitySource: source, identityRelayId: relayId }),
}))

// zustand 的 subscribe 在每次 set 后触发，统一落盘，避免每个 action 里都写一遍
useRelay.subscribe(() => persist(useRelay.getState))

/* ------------------------------------------------------------------ 工具 */

/** 允许用户只填 IP 或漏写协议：默认补 https，本机地址补 http */
export const normalizeUrl = (raw: string): string => {
  let text = raw.trim()
  if (!text) {
    return ''
  }
  if (!/^https?:\/\//i.test(text)) {
    text = /^(localhost|127\.0\.0\.1|\[::1\]|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(text)
      ? `http://${text}`
      : `https://${text}`
  }
  return text.replace(/\/+$/, '')
}

export const findServer = (id: string | null | undefined): RelayServer | null =>
  useRelay.getState().servers.find((server) => server.id === id) ?? null

/** 某类接口实际生效的出口：开启「自动跟随模型」时一律用模型出口 */
export const effectiveRoute = (kind: ApiKind): RouteChoice => {
  const state = useRelay.getState()
  if (kind === 'chat' || state.followChatRoute) {
    return modelRoute()
  }
  return state.routes[kind]
}

/**
 * 某个接口类别当前走哪台中继；没配、禁用或找不到就返回 null（回落直连）。
 * 只要这一路的出口是中继，就统一用「中继服务器」里选中的那台。
 */
export const relayFor = (kind: ApiKind): RelayServer | null => {
  const choice = effectiveRoute(kind)
  if (choice.target !== 'relay') {
    return null
  }
  return syncServer()
}

/** 该接口类别是否被用户显式禁用（设置里选了「禁用」） */
export const isKindDisabled = (kind: ApiKind): boolean => effectiveRoute(kind).target === 'disabled'

/** 「中继服务器」选它表示关闭所有中继功能 */
export const SYNC_DISABLED = 'disabled'

/**
 * 当前选中的中继服务器：所有中继功能（账号列表、同步、文件、接口分流）都用它。
 * - 未显式选择：用配置里的第一台；
 * - 选择「禁用」：返回 null，任何中继功能都不可用。
 */
export const syncServer = (): RelayServer | null => {
  const { servers, syncServerId } = useRelay.getState()
  if (servers.length === 0) {
    return null
  }
  if (syncServerId === SYNC_DISABLED) {
    return null
  }
  return servers.find((server) => server.id === syncServerId) ?? servers[0]
}

/* -------------------------------------------------------------- 网络请求 */

const withTimeout = async (url: string, init: RequestInit, ms = 8000): Promise<Response> => {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), ms)
  try {
    return await fetch(url, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

/** 中继公开信息：地址是否可用、是否要登录 */
export const fetchRelayInfo = async (url: string) => {
  const base = normalizeUrl(url)
  const response = await withTimeout(`${base}/api/v1/relay/info`, { method: 'GET' })
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`)
  }
  return (await response.json()) as {
    name?: string
    version?: string
    authRequired?: boolean
    capabilities?: Record<string, boolean>
  }
}

export const relayKey = (server: RelayServer): string => (server.key || server.token || '').trim()

/** 客户端只用密钥：没有登录、没有刷新，密钥就是凭据 */
export const ensureRelayToken = async (server: RelayServer): Promise<RelayServer> => {
  if (!relayKey(server)) {
    throw new Error(translate('relayKeyRequired'))
  }
  return server
}

/** 测试连接：先拿公开信息，再用账号登录并读一次同步状态 */
export const testRelay = async (server: RelayServer): Promise<{ ok: boolean; message: string }> => {
  try {
    const info = await fetchRelayInfo(server.url)
    const response = await withTimeout(`${normalizeUrl(server.url)}/api/v1/sync/state`, {
      method: 'GET',
      headers: { 'x-relay-token': relayKey(server) },
    })
    if (response.status === 401 || response.status === 403) {
      throw new Error(translate('relayKeyInvalid'))
    }
    if (!response.ok) {
      throw new Error(translate('relaySyncHttpError', { status: response.status }))
    }
    const state = (await response.json()) as { sessions?: number }
    useRelay.getState().patchServer(server.id, {
      lastStatus: 'ok',
      lastError: '',
      lastCheckedAt: Date.now(),
    })
    return {
      ok: true,
      message: translate('relayConnected', {
        name: info.name ?? translate('relayFallbackName'),
        version: info.version ?? '?',
        count: state.sessions ?? 0,
      }),
    }
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error)
    // 浏览器的网络失败是不带原因的 “Failed to fetch”，这里补一句排查方向
    const message =
      raw === 'Failed to fetch'
        ? translate('relayUnreachable')
        : raw
    useRelay.getState().patchServer(server.id, {
      lastStatus: 'error',
      lastError: message,
      lastCheckedAt: Date.now(),
    })
    return { ok: false, message }
  }
}

/** 带中继密钥的请求；密钥无效时直接抛错，交给上层提示 */
export const relayFetch = async (
  server: RelayServer,
  path: string,
  init: RequestInit = {}
): Promise<Response> => {
  const key = relayKey(server)
  if (!key) {
    throw new Error(translate('relayKeyRequired'))
  }
  return fetch(`${normalizeUrl(server.url)}${path}`, {
    ...init,
    headers: { ...(init.headers as Record<string, string> | undefined), 'x-relay-token': key },
  })
}
