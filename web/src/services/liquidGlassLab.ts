import { create } from 'zustand'
import {
  APP_GLASS_PARTS,
  APP_PART_PARAM_KEYS,
  type AppPartParams,
  type AppPartParamKey,
} from './appGlassParts.js'

export type LabElementParamKey =
  | 'opacity'
  | 'brightness'
  | 'saturation'
  | 'contrast'
  | 'blurRadius'
  | 'refractionHeight'
  | 'refractionAmount'
  | 'cornerRadius'
  | 'highlightAlpha'
  | 'highlightWidth'
  | 'shadowAlpha'
  | 'shadowRadius'
  | 'chromaticAberration'
  | 'depthEffect'
  | 'useSeparableBlur'
  | 'useContinuousSdf'

export type LabElementParams = Partial<Record<LabElementParamKey, number>>

export type LabElementMeta = {
  id: string
  kind: string
  label: string
  base: Record<LabElementParamKey, number>
}

export const LAB_ELEMENT_PARAM_KEYS: readonly LabElementParamKey[] = [
  'opacity',
  'brightness',
  'saturation',
  'contrast',
  'blurRadius',
  'refractionHeight',
  'refractionAmount',
  'cornerRadius',
  'highlightAlpha',
  'highlightWidth',
  'shadowAlpha',
  'shadowRadius',
  'chromaticAberration',
  'depthEffect',
  'useSeparableBlur',
  'useContinuousSdf',
]

export const LAB_ELEMENT_PARAM_DEFS: Record<
  LabElementParamKey,
  { min: number; max: number; step: number; kind: 'slider' | 'toggle' }
> = {
  opacity: { min: 0, max: 100, step: 1, kind: 'slider' },
  brightness: { min: -1, max: 1, step: 0.01, kind: 'slider' },
  saturation: { min: 0, max: 3, step: 0.05, kind: 'slider' },
  contrast: { min: 0, max: 3, step: 0.05, kind: 'slider' },
  blurRadius: { min: 0, max: 40, step: 0.5, kind: 'slider' },
  refractionHeight: { min: 0, max: 80, step: 1, kind: 'slider' },
  refractionAmount: { min: -160, max: 120, step: 1, kind: 'slider' },
  cornerRadius: { min: 0, max: 80, step: 1, kind: 'slider' },
  highlightAlpha: { min: 0, max: 1, step: 0.01, kind: 'slider' },
  highlightWidth: { min: 0, max: 4, step: 0.1, kind: 'slider' },
  shadowAlpha: { min: 0, max: 1, step: 0.01, kind: 'slider' },
  shadowRadius: { min: 0, max: 60, step: 1, kind: 'slider' },
  chromaticAberration: { min: 0, max: 1, step: 1, kind: 'toggle' },
  depthEffect: { min: 0, max: 1, step: 1, kind: 'toggle' },
  useSeparableBlur: { min: 0, max: 1, step: 1, kind: 'toggle' },
  useContinuousSdf: { min: 0, max: 1, step: 1, kind: 'toggle' },
}

const DEBUG_STORAGE_KEY = 'chat-demo:glass-debug-overrides-v1'

type PersistedDebug = {
  overrides: Record<string, LabElementParams>
  appOverrides: Record<string, AppPartParams>
  activeAppPart: string
}

const emptyPersisted = (): PersistedDebug => ({
  overrides: {},
  appOverrides: {},
  activeAppPart: 'composer',
})

const loadPersistedDebug = (): PersistedDebug => {
  if (typeof window === 'undefined') return emptyPersisted()
  try {
    const raw = window.localStorage.getItem(DEBUG_STORAGE_KEY)
    if (!raw) return emptyPersisted()
    const parsed = JSON.parse(raw) as Record<string, unknown>
    const result = emptyPersisted()

    if (parsed.appOverrides && typeof parsed.appOverrides === 'object') {
      const source = parsed.appOverrides as Record<string, unknown>
      for (const part of APP_GLASS_PARTS) {
        const rawParams = source[part.id]
        if (!rawParams || typeof rawParams !== 'object') continue
        const params: AppPartParams = {}
        for (const key of APP_PART_PARAM_KEYS) {
          const value = (rawParams as Record<string, unknown>)[key]
          if (typeof value === 'number' && Number.isFinite(value)) {
            params[key] = value
          }
        }
        if (Object.keys(params).length > 0) result.appOverrides[part.id] = params
      }
    }

    if (parsed.overrides && typeof parsed.overrides === 'object') {
      const source = parsed.overrides as Record<string, unknown>
      for (const [elementKey, rawParams] of Object.entries(source)) {
        if (!rawParams || typeof rawParams !== 'object') continue
        const params: LabElementParams = {}
        for (const key of LAB_ELEMENT_PARAM_KEYS) {
          const value = (rawParams as Record<string, unknown>)[key]
          if (typeof value === 'number' && Number.isFinite(value)) {
            params[key] = value
          }
        }
        if (Object.keys(params).length > 0) result.overrides[elementKey] = params
      }
    }

    if (
      typeof parsed.activeAppPart === 'string' &&
      APP_GLASS_PARTS.some((part) => part.id === parsed.activeAppPart)
    ) {
      result.activeAppPart = parsed.activeAppPart
    }
    return result
  } catch {
    return emptyPersisted()
  }
}

const savePersistedDebug = (state: {
  overrides: Record<string, LabElementParams>
  appOverrides: Record<string, AppPartParams>
  activeAppPart: string
}) => {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(
      DEBUG_STORAGE_KEY,
      JSON.stringify({
        overrides: state.overrides,
        appOverrides: state.appOverrides,
        activeAppPart: state.activeAppPart,
      })
    )
  } catch {
    // 存储不可用时只保留内存中的调试参数
  }
}

type GlassLabState = {
  open: boolean
  page: number
  elements: LabElementMeta[]
  activeElement: string
  overrides: Record<string, LabElementParams>
  appOverrides: Record<string, AppPartParams>
  activeAppPart: string
  highlightAppPart: string | null
  navigateRequest: number | null
  setOpen: (open: boolean) => void
  requestPage: (page: number) => void
  clearNavigateRequest: () => void
  setPage: (page: number, elements: LabElementMeta[], signature: string) => void
  setActiveElement: (id: string) => void
  setOverride: (page: number, elementId: string, key: LabElementParamKey, value: number) => void
  resetOverride: (page: number, elementId: string) => void
  setAppPartParam: (partId: string, key: AppPartParamKey, value: number) => void
  resetAppPart: (partId: string) => void
  resetAllAppParts: () => void
  setActiveAppPart: (partId: string) => void
  setHighlightAppPart: (partId: string | null) => void
}

let lastSignature = ''

export const overrideKey = (page: number, elementId: string) => `${page}:${elementId}`

const persistedDebug = loadPersistedDebug()

export const useGlassLab = create<GlassLabState>((set, get) => ({
  open: false,
  page: 0,
  elements: [],
  activeElement: '',
  overrides: persistedDebug.overrides,
  appOverrides: persistedDebug.appOverrides,
  activeAppPart: persistedDebug.activeAppPart,
  highlightAppPart: null,
  navigateRequest: null,
  setOpen: (open) => set({ open }),
  requestPage: (page) => set({ navigateRequest: page }),
  clearNavigateRequest: () => set({ navigateRequest: null }),
  setPage: (page, elements, signature) => {
    const state = get()
    if (state.page === page && lastSignature === signature) return
    lastSignature = signature
    const active = elements.some((el) => el.id === state.activeElement)
      ? state.activeElement
      : elements[0]?.id ?? ''
    set({ page, elements, activeElement: active })
  },
  setActiveElement: (id) => set({ activeElement: id }),
  setOverride: (page, elementId, key, value) => {
    const id = overrideKey(page, elementId)
    const current = get().overrides[id] ?? {}
    set({ overrides: { ...get().overrides, [id]: { ...current, [key]: value } } })
    savePersistedDebug(get())
  },
  resetOverride: (page, elementId) => {
    const id = overrideKey(page, elementId)
    const next = { ...get().overrides }
    delete next[id]
    set({ overrides: next })
    savePersistedDebug(get())
  },
  setAppPartParam: (partId, key, value) => {
    const current = get().appOverrides[partId] ?? {}
    set({ appOverrides: { ...get().appOverrides, [partId]: { ...current, [key]: value } } })
    savePersistedDebug(get())
  },
  resetAppPart: (partId) => {
    const next = { ...get().appOverrides }
    delete next[partId]
    set({ appOverrides: next })
    savePersistedDebug(get())
  },
  resetAllAppParts: () => {
    set({ appOverrides: {}, highlightAppPart: null })
    savePersistedDebug(get())
  },
  setActiveAppPart: (partId) => {
    set({ activeAppPart: partId })
    savePersistedDebug(get())
  },
  setHighlightAppPart: (partId) => set({ highlightAppPart: partId }),
}))

export const resetLabSignature = () => {
  lastSignature = ''
}
