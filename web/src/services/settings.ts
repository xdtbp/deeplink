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



export type PhoneEnterAction = 'newline' | 'send'
export type TabletKeyAction = 'newline' | 'send' | 'none'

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
  /** 输出 token 上限：8K / 32K / 64K / 128K / 256K，默认 32K */
  maxTokens: number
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
  /** 平板模式：开启使用平板/桌面布局与交互，关闭为手机模式（首次按屏幕宽度决定默认值） */
  desktopMode: boolean
  /** 平板模式聊天区域左右页边距（px），调节幅度比手机模式更大 */
  tabletPageMargin: number
  /** 平板模式界面缩放百分比（50–150；标准平板默认 100，手机设备默认 80） */
  tabletUiScale: number
  /** 手机模式按下 Enter：换行 / 发送（默认换行） */
  phoneEnterAction: PhoneEnterAction
  /** 平板模式按下 Enter：换行 / 发送（默认发送） */
  tabletEnterAction: PhoneEnterAction
  /** 平板模式 Ctrl+Enter：换行 / 发送 / 无（默认换行） */
  tabletCtrlEnterAction: TabletKeyAction
  /** 平板模式 Shift+Enter：换行 / 发送 / 无（默认换行） */
  tabletShiftEnterAction: TabletKeyAction
  /** 平板模式 Alt+Enter：换行 / 发送 / 无（默认换行） */
  tabletAltEnterAction: TabletKeyAction
  /** 按键自定义总开关：关闭时所有自定义 Enter 行为失效，Enter 仅换行 */
  keyCustomizationEnabled: boolean
  /** 实验性液态玻璃界面（仅开发者选项，默认不开启） */
  liquidGlass: boolean
  /** 仅对指定控件启用液态玻璃样式（开发者选项） */
  liquidGlassControls: LiquidGlassControls
  /** 每个液态玻璃控件的完整视觉参数（开发者调试悬浮窗） */
  liquidGlassParams: LiquidGlassControlParams
}

export type LiquidGlassControlKey = 'think' | 'search' | 'sendButton' | 'settingsIcons'
export type LiquidGlassControls = Record<LiquidGlassControlKey, boolean>
export const LIQUID_GLASS_CONTROL_KEYS: readonly LiquidGlassControlKey[] = [
  'think',
  'search',
  'sendButton',
  'settingsIcons',
]

export type LiquidGlassParamKey =
  | 'opacity'
  | 'brightness'
  | 'contrast'
  | 'saturate'
  | 'hue'
  | 'blur'
  | 'radius'
  | 'glow'
  | 'borderWidth'
  | 'borderAlpha'
export type LiquidGlassParams = Record<LiquidGlassParamKey, number>
export type LiquidGlassControlParams = Record<LiquidGlassControlKey, LiquidGlassParams>
export const LIQUID_GLASS_PARAM_KEYS: readonly LiquidGlassParamKey[] = [
  'opacity',
  'brightness',
  'contrast',
  'saturate',
  'hue',
  'blur',
  'radius',
  'glow',
  'borderWidth',
  'borderAlpha',
]
export const LIQUID_GLASS_PARAM_DEFS: Record<
  LiquidGlassParamKey,
  { min: number; max: number; step: number; default: number }
> = {
  opacity: { min: 0, max: 100, step: 1, default: 100 },
  brightness: { min: 20, max: 250, step: 1, default: 100 },
  contrast: { min: 20, max: 250, step: 1, default: 100 },
  saturate: { min: 0, max: 300, step: 1, default: 100 },
  hue: { min: 0, max: 360, step: 1, default: 0 },
  blur: { min: 0, max: 12, step: 0.5, default: 0 },
  radius: { min: 0, max: 40, step: 1, default: 18 },
  glow: { min: 0, max: 200, step: 1, default: 100 },
  borderWidth: { min: 0, max: 4, step: 0.5, default: 1 },
  borderAlpha: { min: 0, max: 100, step: 1, default: 100 },
}
const defaultLiquidGlassParams = (control: LiquidGlassControlKey): LiquidGlassParams => {
  const params = {} as LiquidGlassParams
  for (const key of LIQUID_GLASS_PARAM_KEYS) {
    params[key] = LIQUID_GLASS_PARAM_DEFS[key].default
  }
  if (control === 'settingsIcons') {
    params.radius = 10
  }
  return params
}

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
  desktopMode: 'chat-demo:desktop-mode',
  tabletPageMargin: 'chat-demo:tablet-page-margin',
  tabletUiScale: 'chat-demo:tablet-ui-scale',
  phoneEnterAction: 'chat-demo:phone-enter-action',
  tabletEnterAction: 'chat-demo:tablet-enter-action',
  tabletCtrlEnterAction: 'chat-demo:tablet-ctrl-enter-action',
  tabletShiftEnterAction: 'chat-demo:tablet-shift-enter-action',
  tabletAltEnterAction: 'chat-demo:tablet-alt-enter-action',
  keyCustomizationEnabled: 'chat-demo:key-customization-enabled',
  liquidGlass: 'chat-demo:liquid-glass',
  liquidGlassControls: 'chat-demo:liquid-glass-controls',
  liquidGlassParams: 'chat-demo:liquid-glass-params',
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

const initialLiquidGlassParams = (): LiquidGlassControlParams => {
  const result = {} as LiquidGlassControlParams
  for (const control of LIQUID_GLASS_CONTROL_KEYS) {
    result[control] = defaultLiquidGlassParams(control)
  }
  try {
    const parsed = JSON.parse(read(KEYS.liquidGlassParams) ?? 'null') as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return result
    }
    const source = parsed as Record<string, unknown>
    for (const control of LIQUID_GLASS_CONTROL_KEYS) {
      const raw = source[control]
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
      const values = raw as Record<string, unknown>
      for (const key of LIQUID_GLASS_PARAM_KEYS) {
        const value = values[key]
        if (typeof value !== 'number' || !Number.isFinite(value)) continue
        const def = LIQUID_GLASS_PARAM_DEFS[key]
        result[control][key] = Math.min(def.max, Math.max(def.min, value))
      }
    }
    return result
  } catch {
    return result
  }
}

/** 平板设备自动识别：优先问原生 smallestScreenWidthDp，再退回屏幕最短边与宽屏媒体查询 */
const isTabletDevice = (): boolean => {
  try {
    const bridge = (window as unknown as { AndroidApp?: { isTablet?: () => boolean } }).AndroidApp
    if (bridge && typeof bridge.isTablet === 'function') {
      return Boolean(bridge.isTablet())
    }
  } catch {
    // 忽略桥异常，继续走 Web 侧判断
  }
  const screen = window.screen
  if (screen) {
    const shortest = Math.min(screen.width || 0, screen.height || 0)
    if (shortest >= 600) {
      return true
    }
  }
  try {
    return window.matchMedia('(min-width: 768px)').matches
  } catch {
    return true
  }
}

const initialDesktopMode = (): boolean => {
  const saved = read(KEYS.desktopMode)
  if (saved === 'true' || saved === 'false') {
    return saved === 'true'
  }
  return isTabletDevice()
}

/** 推理强度默认 high，与服务端思考模式默认强度一致 */
const initialReasoningEffort = (): ThinkingEffort => {
  const saved = read(KEYS.reasoningEffort)
  return saved === 'low' || saved === 'high' || saved === 'max' ? saved : 'high'
}

/** 最大输出长度档位：8K / 32K / 64K / 128K / 256K，默认 32K */
export const MAX_TOKENS_OPTIONS = [8192, 32768, 65536, 131072, 262144] as const
export const DEFAULT_MAX_TOKENS = 32768

const initialMaxTokens = (): number => {
  const saved = Number(read(KEYS.maxTokens))
  return (MAX_TOKENS_OPTIONS as readonly number[]).includes(saved)
    ? saved
    : DEFAULT_MAX_TOKENS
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
/** 字体大小 7 档（对齐参考项目：标准为第 3 档，即索引 2） */
export const FONT_SCALE_STEPS = [0.91, 0.95, 1.0, 1.1, 1.19, 1.365, 1.52] as const
export const FONT_SCALES = FONT_SCALE_STEPS
export const DEFAULT_FONT_STEP = 2
export const fontStepForScale = (scale: number): number => {
  let best = DEFAULT_FONT_STEP
  let bestDiff = Number.POSITIVE_INFINITY
  for (let i = 0; i < FONT_SCALE_STEPS.length; i += 1) {
    const diff = Math.abs(FONT_SCALE_STEPS[i] - scale)
    if (diff < bestDiff) {
      bestDiff = diff
      best = i
    }
  }
  return best
}

/** 页边距固定档位：10 小 / 20 默认 / 30 大 / 40 极大 */
export const PAGE_MARGIN_OPTIONS = [10, 20, 30, 40] as const
export const DEFAULT_PAGE_MARGIN = 20
/** 平板模式页边距档位：比手机模式调节幅度更大 */
export const TABLET_PAGE_MARGIN_OPTIONS = [120, 180, 240, 300, 360] as const
export const DEFAULT_TABLET_PAGE_MARGIN = 240
export const TABLET_UI_SCALE_MIN = 50
export const TABLET_UI_SCALE_MAX = 150
export const DEFAULT_TABLET_UI_SCALE = 80
export const DEFAULT_TABLET_UI_SCALE_TABLET = 100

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

const initialTabletPageMargin = (): number => {
  const raw = read(KEYS.tabletPageMargin)
  if (raw === null || raw.trim() === '') {
    return DEFAULT_TABLET_PAGE_MARGIN
  }
  const value = Number(raw)
  return (TABLET_PAGE_MARGIN_OPTIONS as readonly number[]).includes(value)
    ? value
    : DEFAULT_TABLET_PAGE_MARGIN
}

const initialTabletUiScale = (): number => {
  const fallback = isTabletDevice()
    ? DEFAULT_TABLET_UI_SCALE_TABLET
    : DEFAULT_TABLET_UI_SCALE
  const raw = read(KEYS.tabletUiScale)
  if (raw === null || raw.trim() === '') {
    return fallback
  }
  const value = Math.round(Number(raw))
  if (!Number.isFinite(value)) {
    return fallback
  }
  return Math.max(TABLET_UI_SCALE_MIN, Math.min(TABLET_UI_SCALE_MAX, value))
}

const initialPhoneEnterAction = (): PhoneEnterAction =>
  read(KEYS.phoneEnterAction) === 'send' ? 'send' : 'newline'

const initialTabletEnterAction = (): PhoneEnterAction =>
  read(KEYS.tabletEnterAction) === 'newline' ? 'newline' : 'send'

const initialTabletKeyAction = (key: string, fallback: TabletKeyAction): TabletKeyAction => {
  const raw = read(key)
  if (raw === 'newline' || raw === 'send' || raw === 'none') {
    return raw
  }
  return fallback
}

const initialFontScale = (): number => {
  const raw = read(KEYS.fontScale)
  if (raw === null || raw === '') {
    return FONT_SCALE_STEPS[DEFAULT_FONT_STEP]
  }
  const value = Number(raw)
  if (!Number.isFinite(value)) {
    return FONT_SCALE_STEPS[DEFAULT_FONT_STEP]
  }
  return FONT_SCALE_STEPS[fontStepForScale(value)]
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
  desktopMode: initialDesktopMode(),
  tabletPageMargin: initialTabletPageMargin(),
  tabletUiScale: initialTabletUiScale(),
  phoneEnterAction: initialPhoneEnterAction(),
  tabletEnterAction: initialTabletEnterAction(),
  tabletCtrlEnterAction: initialTabletKeyAction(KEYS.tabletCtrlEnterAction, 'newline'),
  tabletShiftEnterAction: initialTabletKeyAction(KEYS.tabletShiftEnterAction, 'newline'),
  tabletAltEnterAction: initialTabletKeyAction(KEYS.tabletAltEnterAction, 'newline'),
  keyCustomizationEnabled: read(KEYS.keyCustomizationEnabled) === 'true',
  liquidGlass: read(KEYS.liquidGlass) === 'true',
  liquidGlassControls: initialLiquidGlassControls(),
  liquidGlassParams: initialLiquidGlassParams(),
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

export const setMaxTokens = (maxTokens: number) => {
  const next = (MAX_TOKENS_OPTIONS as readonly number[]).includes(maxTokens)
    ? maxTokens
    : DEFAULT_MAX_TOKENS
  write(KEYS.maxTokens, String(next))
  useSettings.setState({ maxTokens: next })
}

export const setFontScale = (fontScale: number) => {
  const value = FONT_SCALE_STEPS[fontStepForScale(fontScale)]
  write(KEYS.fontScale, String(value))
  useSettings.setState({ fontScale: value })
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
  applyLiquidGlassRootAttributes()
}

export const setLiquidGlassParam = (
  control: LiquidGlassControlKey,
  key: LiquidGlassParamKey,
  value: number
) => {
  if (!Number.isFinite(value)) return
  const def = LIQUID_GLASS_PARAM_DEFS[key]
  const clamped = Math.min(def.max, Math.max(def.min, value))
  const current = useSettings.getState().liquidGlassParams
  const next: LiquidGlassControlParams = {
    ...current,
    [control]: { ...current[control], [key]: clamped },
  }
  write(KEYS.liquidGlassParams, JSON.stringify(next))
  useSettings.setState({ liquidGlassParams: next })
  applyLiquidGlassRootAttributes()
}

export const resetLiquidGlassParams = (control: LiquidGlassControlKey) => {
  const current = useSettings.getState().liquidGlassParams
  const next: LiquidGlassControlParams = { ...current, [control]: defaultLiquidGlassParams(control) }
  write(KEYS.liquidGlassParams, JSON.stringify(next))
  useSettings.setState({ liquidGlassParams: next })
  applyLiquidGlassRootAttributes()
}

export const applyLiquidGlassRootAttributes = () => {
  const state = useSettings.getState()
  const root = document.documentElement
  if (state.liquidGlass) {
    root.setAttribute('data-liquid-glass', '')
  } else {
    root.removeAttribute('data-liquid-glass')
  }
  // 旧版四个 CSS 假控件已移除，清理历史激活时留下的根属性
  for (const attr of ['data-lg-controls', 'data-lg-think', 'data-lg-search', 'data-lg-send', 'data-lg-icons']) {
    root.removeAttribute(attr)
  }
}

export const setDesktopMode = (desktopMode: boolean) => {
  write(KEYS.desktopMode, String(desktopMode))
  useSettings.setState({ desktopMode })
  applyLayoutModeAttributes()
}

export const applyLayoutModeAttributes = () => {
  if (typeof document === 'undefined') {
    return
  }
  const state = useSettings.getState()
  const root = document.documentElement
  root.toggleAttribute('data-desktop-mode', state.desktopMode)
  // 平板模式界面缩放：通过 CSS zoom 模拟浏览器缩放
  root.style.setProperty('--ds-ui-scale', String(state.tabletUiScale / 100))
}

export const setTabletPageMargin = (value: number) => {
  const next = (TABLET_PAGE_MARGIN_OPTIONS as readonly number[]).includes(value)
    ? value
    : DEFAULT_TABLET_PAGE_MARGIN
  write(KEYS.tabletPageMargin, String(next))
  useSettings.setState({ tabletPageMargin: next })
}

export const setTabletUiScale = (value: number) => {
  const next = Math.max(
    TABLET_UI_SCALE_MIN,
    Math.min(TABLET_UI_SCALE_MAX, Math.round(value))
  )
  write(KEYS.tabletUiScale, String(next))
  useSettings.setState({ tabletUiScale: next })
  applyLayoutModeAttributes()
}

export const setPhoneEnterAction = (value: PhoneEnterAction) => {
  const next: PhoneEnterAction = value === 'send' ? 'send' : 'newline'
  write(KEYS.phoneEnterAction, next)
  useSettings.setState({ phoneEnterAction: next })
}

export const setTabletEnterAction = (value: PhoneEnterAction) => {
  const next: PhoneEnterAction = value === 'newline' ? 'newline' : 'send'
  write(KEYS.tabletEnterAction, next)
  useSettings.setState({ tabletEnterAction: next })
}

export const setTabletCtrlEnterAction = (value: TabletKeyAction) => {
  const next: TabletKeyAction =
    value === 'send' || value === 'none' ? value : 'newline'
  write(KEYS.tabletCtrlEnterAction, next)
  useSettings.setState({ tabletCtrlEnterAction: next })
}

export const setTabletShiftEnterAction = (value: TabletKeyAction) => {
  const next: TabletKeyAction =
    value === 'send' || value === 'none' ? value : 'newline'
  write(KEYS.tabletShiftEnterAction, next)
  useSettings.setState({ tabletShiftEnterAction: next })
}

export const setTabletAltEnterAction = (value: TabletKeyAction) => {
  const next: TabletKeyAction =
    value === 'send' || value === 'none' ? value : 'newline'
  write(KEYS.tabletAltEnterAction, next)
  useSettings.setState({ tabletAltEnterAction: next })
}

export const setKeyCustomizationEnabled = (enabled: boolean) => {
  write(KEYS.keyCustomizationEnabled, String(enabled))
  useSettings.setState({ keyCustomizationEnabled: enabled })
}

export const setUiElementVisible = (key: UiElementKey, visible: boolean) => {
  const next = { ...useSettings.getState().uiElements, [key]: visible }
  write(KEYS.uiElements, JSON.stringify(next))
  useSettings.setState({ uiElements: next })
}

export const useUiElementVisible = (key: UiElementKey): boolean =>
  useSettings((state) => state.uiElements[key])

/** 竖屏/窄屏下自动收缩平板页边距，同时保证内容宽度和侧边栏推开后的对称留白 */
export const MIN_TABLET_PAGE_MARGIN = 117.5
export const MIN_TABLET_CONTENT_WIDTH = 300
/** 手机尺寸设备开启桌面模式时的紧凑布局阈值（视觉 CSS 宽度） */
export const COMPACT_DESKTOP_MAX_WIDTH = 520

const PREFERRED_MARGIN_MIN = 120
const PREFERRED_MARGIN_MAX = 360

/** 把五个档位按比例映射到 [lo, hi]，保证窄屏上每一档仍有可见差异且不挤坏内容 */
const mapMarginRange = (preferred: number, lo: number, hi: number): number => {
  const t = Math.max(
    0,
    Math.min(1, (preferred - PREFERRED_MARGIN_MIN) / (PREFERRED_MARGIN_MAX - PREFERRED_MARGIN_MIN))
  )
  return Math.round((lo + (hi - lo) * t) * 2) / 2
}

export const adaptiveTabletPageMargin = (
  preferred: number,
  viewportWidth: number,
  uiScale: number
): number => {
  const layoutWidth = viewportWidth / Math.max(0.5, uiScale)
  // 手机尺寸设备：映射到一条窄边距范围，保留档位差异同时确保输入区可用
  if (viewportWidth > 0 && viewportWidth <= COMPACT_DESKTOP_MAX_WIDTH) {
    const maxCompact = Math.min(60, Math.max(10, (layoutWidth - 340) / 2))
    const margin = Math.max(4, (preferred / PREFERRED_MARGIN_MAX) * maxCompact)
    return Math.round(margin * 2) / 2
  }
  const maxByContent = (layoutWidth - MIN_TABLET_CONTENT_WIDTH) / 2
  // 正常平板：宽屏时直接使用档位原值；竖屏/窄屏空间不足时把档位等比映射到安全范围
  if (maxByContent >= PREFERRED_MARGIN_MAX) {
    return preferred
  }
  const safeMax = Math.max(MIN_TABLET_PAGE_MARGIN + 4, maxByContent)
  return mapMarginRange(preferred, MIN_TABLET_PAGE_MARGIN, safeMax)
}

/** 手机模式与平板模式分别使用各自的聊天左右页边距；平板模式自动适配竖屏/窄屏 */
export const effectiveChatPageMargin = (
  phoneMargin: number,
  tabletMargin: number,
  mobileLayout: boolean,
  viewportWidth?: number,
  uiScale = 1
): number => {
  if (mobileLayout) {
    return phoneMargin
  }
  if (typeof viewportWidth === 'number' && viewportWidth > 0) {
    return adaptiveTabletPageMargin(tabletMargin, viewportWidth, uiScale)
  }
  return tabletMargin
}
