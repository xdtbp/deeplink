import { create } from 'zustand'
import type { TtsVoice } from './api/speech.js'
import type { ThinkingEffort } from './api/types.js'
import { normalizeLocation, type UserLocation } from './location.js'

export type Locale = 'zh-CN' | 'en-US'

/** 主题偏好；默认跟随系统 */
export type ThemePreference = 'light' | 'dark' | 'system'

/** 思考过程展示：折叠 / 完整展开 / 仅展示最新部分（限高滚动） */
export type ThinkingDisplay = 'collapsed' | 'full' | 'latest'

/** 对话通道：官方 API Key / Harness 登录账号 / 第三方 OpenAI 兼容服务 */
export type AuthRoute = 'apikey' | 'account'

/** 界面元素显示开关：主界面设置入口与消息操作图标 */
export type UiElementKey =
  | 'mainSettings'
  | 'like'
  | 'dislike'
  | 'usage'
  | 'voiceInput'
  | 'readAloud'
  | 'share'
  | 'copy'
  | 'regenerate'

export type UiElements = Record<UiElementKey, boolean>

export const UI_ELEMENT_KEYS: readonly UiElementKey[] = [
  'mainSettings',
  'like',
  'dislike',
  'usage',
  'voiceInput',
  'readAloud',
  'share',
  'copy',
  'regenerate',
]

/** 当前选中的模型：官方 Flash / Pro，或中继自定义的模型名 */
export type ChatModelId = string



/** 本机设置，存 localStorage：API Key、语言、主题、位置、朗读音色、深度思考与智能搜索开关、侧边栏收起状态 */
type Settings = {
  apiKey: string | null
  locale: Locale
  themePreference: ThemePreference
  location: UserLocation | null
  ttsVoice: TtsVoice
  thinking: boolean
  search: boolean
  /** 推理强度（开启深度思考时生效）：low / high / max */
  reasoningEffort: ThinkingEffort
  /** 输出 token 上限；null 表示交给服务端默认 */
  maxTokens: number | null
  /** 界面字号缩放，1 为标准 */
  fontScale: number
  /** 聊天区域左右页边距（px），固定档位 10 / 20 / 30 / 40，默认 20 */
  chatPageMargin: number
  /** 当前对话走哪条通道；account 需要先登录 Harness 账号 */
  authRoute: AuthRoute
  /** 官方模型选择 */
  model: ChatModelId
  /** 对话走哪台中继；null 表示走账号 / API Key */
  chatRelayId: string | null
  /** 每个数据源（中继 / DS 账号）选中的模型：sourceId -> model id */
  sourceModels: Record<string, string>
  siderCollapsed: boolean
  /** 思考过程展示方式 */
  thinkingDisplay: ThinkingDisplay
  /** 各界面元素是否显示 */
  uiElements: UiElements
  /** 实验性液态玻璃界面（仅开发者选项，默认不开启） */
  liquidGlass: boolean
  /** 仅对指定控件启用液态玻璃样式（开发者选项） */
  liquidGlassControls: LiquidGlassControls
}

export type LiquidGlassControlKey = 'think' | 'search' | 'sendButton' | 'settingsIcons'
export type LiquidGlassControls = Record<LiquidGlassControlKey, boolean>
export const LIQUID_GLASS_CONTROL_KEYS: readonly LiquidGlassControlKey[] = [
  'think',
  'search',
  'sendButton',
  'settingsIcons',
]

const KEYS = {
  apiKey: 'chat-demo:api-key',
  locale: 'chat-demo:locale',
  location: 'chat-demo:location',
  themePreference: 'chat-demo:theme-preference',
  ttsVoice: 'chat-demo:tts-voice',
  thinking: 'chat-demo:thinking',
  search: 'chat-demo:search',
  reasoningEffort: 'chat-demo:reasoning-effort',
  maxTokens: 'chat-demo:max-tokens',
  fontScale: 'chat-demo:font-scale',
  chatPageMargin: 'chat-demo:chat-page-margin',
  /** 旧版「默认折叠」开关，仅用于迁移到三态 */
  legacyCollapseThinking: 'chat-demo:collapse-thinking',
  authRoute: 'chat-demo:auth-route',
  model: 'chat-demo:model',
  chatRelay: 'chat-demo:chat-relay',
  sourceModels: 'chat-demo:source-models',
  siderCollapsed: 'chat-demo:sider-collapsed',
  thinkingDisplay: 'chat-demo:thinking-display',
  uiElements: 'chat-demo:ui-elements',
  liquidGlass: 'chat-demo:liquid-glass',
  liquidGlassControls: 'chat-demo:liquid-glass-controls',
} as const

const read = (key: string) => {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

const write = (key: string, value: string | null) => {
  try {
    if (value === null) {
      localStorage.removeItem(key)
    } else {
      localStorage.setItem(key, value)
    }
  } catch {
    // 存储不可用时只在内存中生效
  }
}

/** 位置选择模式跟随浏览器语言，与应用内选择的界面语言无关。 */
export const isChineseBrowser = (): boolean =>
  (typeof navigator === 'undefined' ? 'zh' : navigator.language).toLowerCase().startsWith('zh')

const initialLocale = (): Locale => {
  const saved = read(KEYS.locale)
  if (saved === 'zh-CN' || saved === 'en-US') {
    return saved
  }
  return isChineseBrowser() ? 'zh-CN' : 'en-US'
}

const initialLocation = (): UserLocation | null => {
  try {
    const location = normalizeLocation(JSON.parse(read(KEYS.location) ?? 'null'))
    if (!location) {
      return null
    }
    return isChineseBrowser()
      ? location.region === 'CN' && location.province
        ? location
        : null
      : { region: location.region }
  } catch {
    return null
  }
}

/** 未保存过时跟随系统 */
const initialThemePreference = (): ThemePreference => {
  const saved = read(KEYS.themePreference)
  return saved === 'light' || saved === 'dark' ? saved : 'system'
}

/** 未保存过时使用服务端默认音色 stella（海星） */
const initialTtsVoice = (): TtsVoice => (read(KEYS.ttsVoice) === 'tide' ? 'tide' : 'stella')

/** 思考过程默认「仅展示最新部分」；旧版「默认折叠」开关迁移到三态 */
const initialThinkingDisplay = (): ThinkingDisplay => {
  const saved = read(KEYS.thinkingDisplay)
  if (saved === 'collapsed' || saved === 'full' || saved === 'latest') {
    return saved
  }
  const legacy = read(KEYS.legacyCollapseThinking)
  if (legacy !== null) {
    return legacy === 'false' ? 'full' : 'collapsed'
  }
  return 'latest'
}

/** 界面元素显示：未保存过的项默认全部显示 */
const initialUiElements = (): UiElements => {
  const defaults = Object.fromEntries(
    UI_ELEMENT_KEYS.map((key) => [key, true])
  ) as UiElements
  try {
    const parsed = JSON.parse(read(KEYS.uiElements) ?? 'null') as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return defaults
    }
    const source = parsed as Record<string, unknown>
    for (const key of UI_ELEMENT_KEYS) {
      if (typeof source[key] === 'boolean') {
        defaults[key] = source[key] as boolean
      }
    }
    return defaults
  } catch {
    return defaults
  }
}

const initialLiquidGlassControls = (): LiquidGlassControls => {
  const defaults: LiquidGlassControls = {
    think: false,
    search: false,
    sendButton: false,
    settingsIcons: false,
  }
  try {
    const parsed = JSON.parse(read(KEYS.liquidGlassControls) ?? 'null') as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return defaults
    }
    const source = parsed as Record<string, unknown>
    // 兼容旧的整体思考/搜索开关
    if (typeof source.thinkSearch === 'boolean') {
      defaults.think = source.thinkSearch as boolean
      defaults.search = source.thinkSearch as boolean
    }
    for (const key of LIQUID_GLASS_CONTROL_KEYS) {
      if (typeof source[key] === 'boolean') {
        defaults[key] = source[key] as boolean
      }
    }
    return defaults
  } catch {
    return defaults
  }
}

/** 推理强度默认 high，与服务端思考模式默认强度一致 */
const initialReasoningEffort = (): ThinkingEffort => {
  const saved = read(KEYS.reasoningEffort)
  return saved === 'low' || saved === 'high' || saved === 'max' ? saved : 'high'
}

/** 输出上限默认交给服务端决定 */
const initialMaxTokens = (): number | null => {
  const saved = read(KEYS.maxTokens)
  if (!saved) {
    return null
  }
  const value = Number(saved)
  return Number.isFinite(value) && value > 0 ? value : null
}

/** 每个数据源记住自己选过的模型（中继 / DS 账号模型的 id 由服务端下发） */
const initialSourceModels = (): Record<string, string> => {
  try {
    const parsed = JSON.parse(read(KEYS.sourceModels) ?? '{}') as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {}
    }
    const out: Record<string, string> = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'string' && value) {
        out[key] = value
      }
    }
    return out
  } catch {
    return {}
  }
}

/** 字号缩放档位：小 / 标准 / 大 / 特大（整体比旧版更小一档） */
export const FONT_SCALES = [0.85, 0.95, 1.05, 1.15] as const

/** 页边距固定档位：10 小 / 20 默认 / 30 大 / 40 极大 */
export const PAGE_MARGIN_OPTIONS = [10, 20, 30, 40] as const
export const DEFAULT_PAGE_MARGIN = 20

const initialChatPageMargin = (): number => {
  const raw = read(KEYS.chatPageMargin)
  if (raw === null || raw.trim() === '') {
    return DEFAULT_PAGE_MARGIN
  }
  const value = Number(raw)
  return (PAGE_MARGIN_OPTIONS as readonly number[]).includes(value)
    ? value
    : DEFAULT_PAGE_MARGIN
}

const initialFontScale = (): number => {
  const value = Number(read(KEYS.fontScale))
  return (FONT_SCALES as readonly number[]).includes(value) ? value : 0.95
}

export const useSettings = create<Settings>(() => ({
  apiKey: read(KEYS.apiKey),
  locale: initialLocale(),
  location: initialLocation(),
  themePreference: initialThemePreference(),
  ttsVoice: initialTtsVoice(),
  thinking: read(KEYS.thinking) === 'true',
  search: read(KEYS.search) === 'true',
  reasoningEffort: initialReasoningEffort(),
  maxTokens: initialMaxTokens(),
  fontScale: initialFontScale(),
  chatPageMargin: initialChatPageMargin(),
  authRoute: read(KEYS.authRoute) === 'apikey' ? 'apikey' : 'account',
  model: read(KEYS.model)?.trim() || 'deepseek-flash',
  chatRelayId: read(KEYS.chatRelay) || null,
  sourceModels: initialSourceModels(),
  siderCollapsed: read(KEYS.siderCollapsed) === 'true',
  thinkingDisplay: initialThinkingDisplay(),
  uiElements: initialUiElements(),
  liquidGlass: read(KEYS.liquidGlass) === 'true',
  liquidGlassControls: initialLiquidGlassControls(),
}))

export const setLocale = (locale: Locale) => {
  write(KEYS.locale, locale)
  useSettings.setState({ locale })
}

export const setLocation = (value: UserLocation | null) => {
  const location = normalizeLocation(value)
  write(KEYS.location, location ? JSON.stringify(location) : null)
  useSettings.setState({ location })
}

export const setChatPageMargin = (value: number) => {
  const next = (PAGE_MARGIN_OPTIONS as readonly number[]).includes(value)
    ? value
    : DEFAULT_PAGE_MARGIN
  write(KEYS.chatPageMargin, String(next))
  useSettings.setState({ chatPageMargin: next })
}

export const setThemePreference = (themePreference: ThemePreference) => {
  write(KEYS.themePreference, themePreference)
  useSettings.setState({ themePreference })
}

export const setTtsVoice = (ttsVoice: TtsVoice) => {
  write(KEYS.ttsVoice, ttsVoice)
  useSettings.setState({ ttsVoice })
}

export const setApiKey = (apiKey: string | null) => {
  write(KEYS.apiKey, apiKey)
  useSettings.setState({ apiKey })
}

export const setThinking = (thinking: boolean) => {
  write(KEYS.thinking, String(thinking))
  useSettings.setState({ thinking })
}

export const setSearch = (search: boolean) => {
  write(KEYS.search, String(search))
  useSettings.setState({ search })
}

export const setReasoningEffort = (reasoningEffort: ThinkingEffort) => {
  write(KEYS.reasoningEffort, reasoningEffort)
  useSettings.setState({ reasoningEffort })
}

export const setMaxTokens = (maxTokens: number | null) => {
  write(KEYS.maxTokens, maxTokens === null ? null : String(maxTokens))
  useSettings.setState({ maxTokens })
}

export const setFontScale = (fontScale: number) => {
  write(KEYS.fontScale, String(fontScale))
  useSettings.setState({ fontScale })
}

export const setAuthRoute = (authRoute: AuthRoute) => {
  write(KEYS.authRoute, authRoute)
  useSettings.setState({ authRoute })
}

export const setModel = (model: ChatModelId) => {
  write(KEYS.model, model)
  useSettings.setState({ model })
}

/** 对话走某台中继（null 表示回到账号 / API Key） */
export const setChatRelay = (chatRelayId: string | null) => {
  write(KEYS.chatRelay, chatRelayId)
  useSettings.setState({ chatRelayId })
}

/** 记住某个数据源选中的模型（sourceId 形如 relay / ds:xxx） */
export const setSourceModel = (sourceId: string, model: string) => {
  const next = { ...useSettings.getState().sourceModels, [sourceId]: model }
  write(KEYS.sourceModels, JSON.stringify(next))
  useSettings.setState({ sourceModels: next })
}

export const setSiderCollapsed = (siderCollapsed: boolean) => {
  write(KEYS.siderCollapsed, String(siderCollapsed))
  useSettings.setState({ siderCollapsed })
}

export const setThinkingDisplay = (thinkingDisplay: ThinkingDisplay) => {
  write(KEYS.thinkingDisplay, thinkingDisplay)
  useSettings.setState({ thinkingDisplay })
}

export const setLiquidGlass = (liquidGlass: boolean) => {
  write(KEYS.liquidGlass, String(liquidGlass))
  useSettings.setState({ liquidGlass })
}

export const setLiquidGlassControl = (key: LiquidGlassControlKey, visible: boolean) => {
  const next = { ...useSettings.getState().liquidGlassControls, [key]: visible }
  write(KEYS.liquidGlassControls, JSON.stringify(next))
  useSettings.setState({ liquidGlassControls: next })
}

export const applyLiquidGlassRootAttributes = () => {
  const state = useSettings.getState()
  const root = document.documentElement
  if (state.liquidGlass) {
    root.setAttribute('data-liquid-glass', '')
  } else {
    root.removeAttribute('data-liquid-glass')
  }
  const controls = state.liquidGlassControls
  const any =
    controls.think || controls.search || controls.sendButton || controls.settingsIcons
  if (any) {
    root.setAttribute('data-lg-controls', '')
  } else {
    root.removeAttribute('data-lg-controls')
  }
  root.toggleAttribute('data-lg-think', controls.think)
  root.toggleAttribute('data-lg-search', controls.search)
  root.toggleAttribute('data-lg-send', controls.sendButton)
  root.toggleAttribute('data-lg-icons', controls.settingsIcons)
}

export const setUiElementVisible = (key: UiElementKey, visible: boolean) => {
  const next = { ...useSettings.getState().uiElements, [key]: visible }
  write(KEYS.uiElements, JSON.stringify(next))
  useSettings.setState({ uiElements: next })
}

export const useUiElementVisible = (key: UiElementKey): boolean =>
  useSettings((state) => state.uiElements[key])
