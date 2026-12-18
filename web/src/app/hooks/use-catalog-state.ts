import { create } from 'zustand'
import {
  DEFAULT_CATALOG_STATE,
  type CatalogState,
} from '../../components/liquid-glass/catalog/types.js'

const SETTINGS_KEY = 'liquid-glass-settings'

function loadPersistedSettings(): Partial<CatalogState> {
  if (typeof window === 'undefined') return {}
  try {
    const raw = window.localStorage.getItem(SETTINGS_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as Record<string, unknown>
    const noContinuousSdf =
      typeof parsed.noContinuousSdf === 'boolean'
        ? parsed.noContinuousSdf
        : typeof parsed.originalCorners === 'boolean'
          ? parsed.originalCorners
          : true
    return {
      customDpr: typeof parsed.customDpr === 'number' ? parsed.customDpr : 0,
      globalSeparableBlur:
        typeof parsed.globalSeparableBlur === 'boolean' ? parsed.globalSeparableBlur : true,
      blurTapCap: typeof parsed.blurTapCap === 'number' ? parsed.blurTapCap : 9,
      blurDownsample:
        typeof parsed.blurDownsample === 'number'
          ? Math.max(1, Math.min(8, parsed.blurDownsample))
          : 1,
      dynamicBlurDownsample:
        typeof parsed.dynamicBlurDownsample === 'boolean' ? parsed.dynamicBlurDownsample : false,
      capsuleShape: typeof parsed.capsuleShape === 'boolean' ? parsed.capsuleShape : true,
      noContinuousSdf,
      capsuleSdfQuality:
        typeof parsed.capsuleSdfQuality === 'number'
          ? Math.max(0.25, Math.min(1.0, parsed.capsuleSdfQuality))
          : 0.5,
      locale: parsed.locale === 'zh' || parsed.locale === 'en' ? parsed.locale : 'zh',
      pageTransition: typeof parsed.pageTransition === 'boolean' ? parsed.pageTransition : true,
      showFps: typeof parsed.showFps === 'boolean' ? parsed.showFps : false,
      usePerElementFbo:
        typeof parsed.usePerElementFbo === 'boolean' ? parsed.usePerElementFbo : true,
      useKawaseBlur: typeof parsed.useKawaseBlur === 'boolean' ? parsed.useKawaseBlur : true,
      useBlurCache: typeof parsed.useBlurCache === 'boolean' ? parsed.useBlurCache : true,
      kawaseQuality:
        typeof parsed.kawaseQuality === 'number'
          ? Math.max(0, Math.min(1, parsed.kawaseQuality))
          : 1.0,
      showPerfMonitor:
        typeof parsed.showPerfMonitor === 'boolean' ? parsed.showPerfMonitor : false,
      directBackdropSample:
        typeof parsed.directBackdropSample === 'boolean' ? parsed.directBackdropSample : true,
      highlightAa: typeof parsed.highlightAa === 'boolean' ? parsed.highlightAa : true,
      hideOverlayButtons:
        typeof parsed.hideOverlayButtons === 'boolean' ? parsed.hideOverlayButtons : false,
      textGlassGravity:
        typeof parsed.textGlassGravity === 'boolean' ? parsed.textGlassGravity : false,
      textGlassHighlightAngle:
        typeof parsed.textGlassHighlightAngle === 'number'
          ? Math.max(0, Math.min(360, parsed.textGlassHighlightAngle))
          : 45,
      textGlassGlassTintSaturation:
        typeof parsed.textGlassGlassTintSaturation === 'number'
          ? Math.max(0, Math.min(1, parsed.textGlassGlassTintSaturation))
          : 1.0,
      textGlassGlassTintLightness:
        typeof parsed.textGlassGlassTintLightness === 'number'
          ? Math.max(0, Math.min(1, parsed.textGlassGlassTintLightness))
          : 1.0,
    } as Partial<CatalogState>
  } catch {
    return {}
  }
}

export type SetCatalogState = (
  patch: Partial<CatalogState> | ((prev: CatalogState) => Partial<CatalogState>)
) => void

type CatalogStore = {
  state: CatalogState
  setState: SetCatalogState
}

const PERSIST_KEYS: (keyof CatalogState)[] = [
  'customDpr',
  'globalSeparableBlur',
  'blurTapCap',
  'blurDownsample',
  'dynamicBlurDownsample',
  'capsuleShape',
  'noContinuousSdf',
  'capsuleSdfQuality',
  'hideOverlayButtons',
  'locale',
  'pageTransition',
  'showFps',
  'usePerElementFbo',
  'useKawaseBlur',
  'useBlurCache',
  'kawaseQuality',
  'showPerfMonitor',
  'directBackdropSample',
  'highlightAa',
  'textGlassGravity',
  'textGlassHighlightAngle',
  'textGlassGlassTintSaturation',
  'textGlassGlassTintLightness',
]

export const useCatalogStore = create<CatalogStore>((set) => ({
  state: { ...DEFAULT_CATALOG_STATE, ...loadPersistedSettings() },
  setState: (patch) =>
    set((prev) => {
      const p = typeof patch === 'function' ? patch(prev.state) : patch
      const next = { ...prev.state, ...p }
      if (
        typeof window !== 'undefined' &&
        PERSIST_KEYS.some((key) => p[key] !== undefined)
      ) {
        try {
          const saved: Record<string, unknown> = {}
          for (const key of PERSIST_KEYS) {
            saved[key] = next[key]
          }
          window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(saved))
        } catch {
          // ignore quota errors
        }
      }
      return { state: next }
    }),
}))

export const setCatalogState = (patch: Partial<CatalogState> | ((prev: CatalogState) => Partial<CatalogState>)) => {
  useCatalogStore.getState().setState(patch)
}

export function useCatalogState(): {
  state: CatalogState
  setState: SetCatalogState
} {
  const state = useCatalogStore((store) => store.state)
  const setState = useCatalogStore((store) => store.setState)
  return { state, setState }
}
