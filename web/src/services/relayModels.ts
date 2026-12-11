import { create } from 'zustand'
import { relayFetch, useRelay } from './relay.js'

/**
 * 中继侧没有报模型列表时的兜底项：把「默认」原样发给中继，由服务端决定用哪个模型。
 * 中继模型名可以任意起，所以只能靠这个哨兵值区分「用默认」。
 */
export const DEFAULT_RELAY_MODEL = '默认'

/** 单台中继的模型列表；at 是上次成功拉取的时间戳，用于缓存 */
type RelayModelEntry = {
  models: string[]
  loading: boolean
  error: string
  at: number
}

type RelayModelsState = {
  byRelay: Record<string, RelayModelEntry>
  /** 拉取某台中继的模型列表；5 分钟内拉过就直接用缓存，force 可强制刷新 */
  load: (relayId: string, force?: boolean) => Promise<void>
}

/** 列表缓存 10 分钟：换模型、加通道都在这之内能看到，又不至于每次开设置都打网络 */
const CACHE_TTL_MS = 10 * 60 * 1000
/** 中继不响应时别让设置页一直转圈 */
const LOAD_TIMEOUT_MS = 8000

/**
 * 中继既可能直接返回模型数组，也可能返回 OpenAI 风格的 `{ data: [...] }`。
 * 统一成去重后的字符串数组，并把「默认」放到第一位。
 */
const normalizeModels = (payload: unknown): string[] => {
  const list = Array.isArray(payload)
    ? payload
    : payload && typeof payload === 'object' && Array.isArray((payload as { data?: unknown }).data)
      ? (payload as { data: unknown[] }).data
      : []
  const models: string[] = []
  for (const item of list) {
    const id = (
      typeof item === 'string'
        ? item
        : item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string'
          ? (item as { id: string }).id
          : ''
    ).trim()
    if (id && !models.includes(id)) {
      models.push(id)
    }
  }
  if (models[0] !== DEFAULT_RELAY_MODEL) {
    const rest = models.filter((item) => item !== DEFAULT_RELAY_MODEL)
    return [DEFAULT_RELAY_MODEL, ...rest]
  }
  return models
}

export const useRelayModels = create<RelayModelsState>((set, get) => ({
  byRelay: {},
  load: async (relayId, force = false) => {
    const cached = get().byRelay[relayId]
    // 正在拉、或者刚拉过且不为空，就不重复请求
    if (
      cached?.loading ||
      (!force && cached && cached.models.length > 0 && Date.now() - cached.at < CACHE_TTL_MS)
    ) {
      return
    }
    const server = useRelay.getState().servers.find((item) => item.id === relayId)
    if (!server) {
      return
    }
    set((state) => ({
      byRelay: {
        ...state.byRelay,
        [relayId]: { models: cached?.models ?? [], loading: true, error: '', at: cached?.at ?? 0 },
      },
    }))
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), LOAD_TIMEOUT_MS)
    try {
      const response = await relayFetch(server, '/v1/models', {
        signal: controller.signal,
        headers: { Accept: 'application/json' },
      })
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`)
      }
      const models = normalizeModels(await response.json())
      if (models.length === 0) {
        throw new Error('empty')
      }
      set((state) => ({
        byRelay: {
          ...state.byRelay,
          [relayId]: { models, loading: false, error: '', at: Date.now() },
        },
      }))
    } catch (error) {
      set((state) => ({
        byRelay: {
          ...state.byRelay,
          [relayId]: {
            models: cached?.models ?? [],
            loading: false,
            error: error instanceof Error ? error.message : 'failed',
            at: cached?.at ?? 0,
          },
        },
      }))
    } finally {
      clearTimeout(timer)
    }
  },
}))

/** 官方通道的模型：只有这两个支持服务端工具，其余（含中继自定义模型）一律按 Flash 能力判断 */
export const OFFICIAL_MODELS = new Set(['deepseek-flash', 'deepseek-v4-pro'])

/**
 * 是否具备「Flash 系」能力（服务端工具：联网搜索 / 读链接 / 标题 / latest_reminder）。
 * 中继自定义模型名可能是任意字符串，判断不了就当支持，只有明显是 Pro 的才屏蔽。
 */
export const isFlashLikeModel = (model: string): boolean => {
  const id = model.trim().toLowerCase()
  return !id || id === DEFAULT_RELAY_MODEL || (!id.includes('pro') && id.startsWith('deepseek'))
}