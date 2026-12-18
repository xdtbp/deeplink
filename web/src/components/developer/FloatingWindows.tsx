import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import clsx from 'clsx'
import { useTranslate, type TranslationKey } from '../../i18n/index.js'
import { setLiquidGlass, useSettings } from '../../services/settings.js'
import { useDeveloper } from '../../services/developer.js'
import { nativeKeyLabel, subscribeNativeKeyEvents } from '../../services/nativeKeyMonitor.js'
import { getLayoutViewportSize, getRootZoom } from '../../utils/layoutViewport.js'
import { HOME_SECTIONS, type CatalogState } from '../liquid-glass/catalog/types.js'
import { t as labT } from '../liquid-glass/catalog/i18n.js'
import { useCatalogStore } from '../../app/hooks/use-catalog-state.js'
import {
  APP_GLASS_PARTS,
  APP_PART_PARAM_DEFS,
  APP_PART_PARAM_KEYS,
  countAppPartElements,
  findAppGlassPartForElement,
  type AppPartParamKey,
} from '../../services/appGlassParts.js'
import {
  LAB_ELEMENT_PARAM_DEFS,
  LAB_ELEMENT_PARAM_KEYS,
  overrideKey,
  useGlassLab,
  type LabElementParamKey,
} from '../../services/liquidGlassLab.js'
import styles from './FloatingWindows.module.css'

const LAB_PARAM_LABEL_KEYS: Record<LabElementParamKey, TranslationKey> = {
  opacity: 'labParamOpacity',
  brightness: 'labParamBrightness',
  saturation: 'labParamSaturation',
  contrast: 'labParamContrast',
  blurRadius: 'labParamBlurRadius',
  refractionHeight: 'labParamRefractionHeight',
  refractionAmount: 'labParamRefractionAmount',
  cornerRadius: 'labParamCornerRadius',
  highlightAlpha: 'labParamHighlightAlpha',
  highlightWidth: 'labParamHighlightWidth',
  shadowAlpha: 'labParamShadowAlpha',
  shadowRadius: 'labParamShadowRadius',
  chromaticAberration: 'labParamChromaticAberration',
  depthEffect: 'labParamDepthEffect',
  useSeparableBlur: 'labParamUseSeparableBlur',
  useContinuousSdf: 'labParamUseContinuousSdf',
}

const APP_PARAM_LABEL_KEYS: Record<AppPartParamKey, TranslationKey> = {
  opacity: 'lgParamOpacity',
  brightness: 'lgParamBrightness',
  contrast: 'lgParamContrast',
  saturation: 'lgParamSaturate',
  hue: 'lgParamHue',
  blur: 'lgParamBlur',
  backdropBlur: 'appParamBackdropBlur',
  radius: 'lgParamRadius',
  borderWidth: 'lgParamBorderWidth',
  glow: 'lgParamGlow',
}

const formatAppParamValue = (key: AppPartParamKey, value: number): string => {
  if (key === 'hue') return `${Math.round(value)}°`
  if (key === 'blur' || key === 'backdropBlur' || key === 'borderWidth') {
    return `${Number.isInteger(value) ? value : value.toFixed(1)}px`
  }
  if (key === 'radius') return `${Math.round(value)}px`
  return `${Math.round(value)}%`
}

const LAB_PAGES = HOME_SECTIONS.flatMap((section) =>
  section.items.map((item) => ({ dest: item.dest as number, labelKey: item.labelKey }))
)

const formatLabParamValue = (key: LabElementParamKey, value: number): string => {
  if (
    key === 'chromaticAberration' ||
    key === 'depthEffect' ||
    key === 'useSeparableBlur' ||
    key === 'useContinuousSdf'
  ) {
    return value >= 0.5 ? 'ON' : 'OFF'
  }
  if (key === 'brightness') return `${Math.round(value * 100)}%`
  if (key === 'saturation' || key === 'contrast') return `${Number(value.toFixed(2))}x`
  if (key === 'highlightAlpha' || key === 'shadowAlpha' || key === 'opacity') {
    return `${Math.round(value)}%`
  }
  if (key === 'highlightWidth') return `${value.toFixed(1)}px`
  return `${Math.round(value)}px`
}

const visibleBounds = () => {
  const zoom = getRootZoom()
  const scale = zoom > 0 ? zoom : 1
  const vv = window.visualViewport
  if (vv) {
    const left = vv.offsetLeft / scale
    const top = vv.offsetTop / scale
    return { left, top, width: vv.width / scale, height: vv.height / scale }
  }
  const viewport = getLayoutViewportSize()
  return { left: 0, top: 0, width: viewport.width, height: viewport.height }
}

const clampPosition = (left: number, top: number, width: number, height: number) => {
  const bounds = visibleBounds()
  const margin = 4
  const minLeft = bounds.left + margin
  const minTop = bounds.top + margin
  const maxLeft = Math.max(minLeft, bounds.left + bounds.width - width - margin)
  const maxTop = Math.max(minTop, bounds.top + bounds.height - height - margin)
  return {
    left: Math.min(maxLeft, Math.max(minLeft, left)),
    top: Math.min(maxTop, Math.max(minTop, top)),
  }
}

const initialPosition = (width: number, top: number, rightGap = 16) => {
  const bounds = visibleBounds()
  return {
    left: Math.max(bounds.left + 8, bounds.left + bounds.width - width - rightGap),
    top: Math.max(bounds.top + 8, top),
  }
}

const useDraggable = (
  initial: { left: number; top: number },
  fallbackSize: { width: number; height: number }
) => {
  const [pos, setPos] = useState(() =>
    clampPosition(initial.left, initial.top, fallbackSize.width, fallbackSize.height)
  )
  const elementRef = useRef<HTMLElement | null>(null)
  const posRef = useRef(pos)
  posRef.current = pos
  const fallbackRef = useRef(fallbackSize)
  fallbackRef.current = fallbackSize
  const dragRef = useRef<{ id: number; dx: number; dy: number; moved: boolean } | null>(null)
  const didMoveRef = useRef(false)

  const setSafePos = (next: { left: number; top: number }) => {
    setPos((prev) =>
      Math.abs(prev.left - next.left) < 0.5 && Math.abs(prev.top - next.top) < 0.5 ? prev : next
    )
  }

  const measure = () => {
    const el = elementRef.current
    return {
      width: el?.offsetWidth || fallbackRef.current.width,
      height: el?.offsetHeight || fallbackRef.current.height,
    }
  }

  const reclamp = () => {
    const size = measure()
    setSafePos(clampPosition(posRef.current.left, posRef.current.top, size.width, size.height))
  }

  useLayoutEffect(() => {
    reclamp()
  })

  useEffect(() => {
    const el = elementRef.current
    const onResize = () => reclamp()
    window.addEventListener('resize', onResize)
    window.addEventListener('orientationchange', onResize)
    const observer =
      typeof ResizeObserver !== 'undefined' && el ? new ResizeObserver(onResize) : null
    if (el && observer) {
      observer.observe(el)
    }
    return () => {
      window.removeEventListener('resize', onResize)
      window.removeEventListener('orientationchange', onResize)
      observer?.disconnect()
    }
  }, [fallbackSize.width, fallbackSize.height])

  const toLayoutPoint = (clientX: number, clientY: number) => {
    const zoom = getRootZoom()
    const scale = zoom > 0 ? zoom : 1
    return { x: clientX / scale, y: clientY / scale }
  }

  const startDrag = (event: React.PointerEvent<HTMLElement>) => {
    if (event.button !== 0) return
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    didMoveRef.current = false
    const point = toLayoutPoint(event.clientX, event.clientY)
    dragRef.current = {
      id: event.pointerId,
      dx: point.x - posRef.current.left,
      dy: point.y - posRef.current.top,
      moved: false,
    }
  }

  const moveDrag = (event: React.PointerEvent<HTMLElement>) => {
    const drag = dragRef.current
    if (!drag || drag.id !== event.pointerId) return
    const point = toLayoutPoint(event.clientX, event.clientY)
    const nextLeft = point.x - drag.dx
    const nextTop = point.y - drag.dy
    if (Math.abs(nextLeft - posRef.current.left) + Math.abs(nextTop - posRef.current.top) > 3) {
      drag.moved = true
      didMoveRef.current = true
    }
    const size = measure()
    setSafePos(clampPosition(nextLeft, nextTop, size.width, size.height))
  }

  const endDrag = (event: React.PointerEvent<HTMLElement>) => {
    const drag = dragRef.current
    if (!drag || drag.id !== event.pointerId) return
    dragRef.current = null
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId)
      }
    } catch {
      // 忽略
    }
  }

  return { pos, setPos, elementRef, startDrag, moveDrag, endDrag, didMoveRef }
}

const normalizeKey = (key: string) => {
  if (key === ' ') return 'Space'
  if (key === 'Control') return 'Ctrl'
  if (key === 'Meta') return 'Meta'
  if (key === 'Alt') return 'Alt'
  if (key === 'Shift') return 'Shift'
  if (key === 'Escape') return 'Esc'
  if (key.length === 1) return key.toUpperCase()
  return key
}

/** 实时按键悬浮窗（开发者选项） */
export const KeyFloatWindow = () => {
  const t = useTranslate()
  const enabled = useDeveloper((state) => state.keyFloatEnabled)
  const setEnabled = useDeveloper((state) => state.setKeyFloatEnabled)
  const [pressed, setPressed] = useState<string[]>([])
  const drag = useDraggable(initialPosition(220, 96), { width: 220, height: 200 })

  useEffect(() => {
    if (!enabled) return
    const domDown = new Map<string, string>()
    const nativeDown = new Map<number, string>()
    const refresh = () => {
      const labels = [...domDown.values(), ...nativeDown.values()]
      setPressed(Array.from(new Set(labels)))
    }
    const onDown = (event: KeyboardEvent) => {
      const code = event.code || event.key
      const label = normalizeKey(event.key)
      if (!code) return
      const existing = domDown.get(code)
      if (existing && existing !== label) {
        domDown.set(code, label)
        refresh()
      } else if (!existing) {
        domDown.set(code, label)
        refresh()
      }
    }
    const onUp = (event: KeyboardEvent) => {
      const code = event.code || event.key
      if (domDown.delete(code)) refresh()
    }
    const clear = () => {
      domDown.clear()
      nativeDown.clear()
      refresh()
    }
    const unsubscribeNative = subscribeNativeKeyEvents((payload) => {
      if (payload.action === 0) {
        nativeDown.set(payload.keyCode, nativeKeyLabel(payload))
      } else {
        nativeDown.delete(payload.keyCode)
      }
      refresh()
    })
    const bridge = (
      window as unknown as { AndroidApp?: { setKeyFloatActive?: (active: boolean) => void } }
    ).AndroidApp
    bridge?.setKeyFloatActive?.(true)
    window.addEventListener('keydown', onDown, true)
    window.addEventListener('keyup', onUp, true)
    window.addEventListener('blur', clear)
    return () => {
      unsubscribeNative()
      bridge?.setKeyFloatActive?.(false)
      window.removeEventListener('keydown', onDown, true)
      window.removeEventListener('keyup', onUp, true)
      window.removeEventListener('blur', clear)
    }
  }, [enabled])

  if (!enabled) return null
  return (
    <div
      ref={(node) => {
        drag.elementRef.current = node
      }}
      className={styles.keyFloat}
      data-ds-no-swipe=""
      style={{ left: drag.pos.left, top: drag.pos.top }}
      role="status"
    >
      <div
        className={styles.floatHeader}
        onPointerDown={drag.startDrag}
        onPointerMove={drag.moveDrag}
        onPointerUp={drag.endDrag}
        onPointerCancel={drag.endDrag}
      >
        <span className={styles.floatTitle}>{t('keyFloatTitle')}</span>
        <button type="button" className={styles.floatClose} onClick={() => setEnabled(false)} aria-label={t('close')}>
          ×
        </button>
      </div>
      <div className={styles.keyFloatBody}>
        {pressed.length === 0 ? (
          <span className={styles.keyFloatIdle}>{t('keyFloatWaiting')}</span>
        ) : (
          pressed.map((key, index) => (
            <span key={`${key}-${index}`} className={styles.keyChip}>
              {key}
            </span>
          ))
        )}
      </div>
    </div>
  )
}

const FloatSlider = ({
  label,
  valueText,
  min,
  max,
  step,
  value,
  onChange,
}: {
  label: string
  valueText: string
  min: number
  max: number
  step: number
  value: number
  onChange: (value: number) => void
}) => (
  <label className={styles.paramRow}>
    <span className={styles.paramHead}>
      <span>{label}</span>
      <span className={styles.paramValue}>{valueText}</span>
    </span>
    <input
      className={styles.paramSlider}
      type="range"
      min={min}
      max={max}
      step={step}
      value={value}
      onChange={(event) => onChange(Number(event.target.value))}
    />
  </label>
)

const FloatSwitch = ({
  label,
  checked,
  onChange,
}: {
  label: string
  checked: boolean
  onChange: (checked: boolean) => void
}) => (
  <label className={styles.floatSwitchRow}>
    <span>{label}</span>
    <input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} />
  </label>
)

/** 液态玻璃调试悬浮窗：调节真实 WebGL 渲染特性与任意目录元素的全部参数 */
export const LiquidGlassFloatWindow = () => {
  const t = useTranslate()
  const enabled = useDeveloper((state) => state.liquidFloatEnabled)
  const locale = useSettings((state) => state.locale)
  const labLocale: 'zh' | 'en' = String(locale).startsWith('zh') ? 'zh' : 'en'
  const liquidGlass = useSettings((state) => state.liquidGlass)
  const catalogState = useCatalogStore((store) => store.state)
  const catalogSetState = useCatalogStore((store) => store.setState)
  const labOpen = useGlassLab((state) => state.open)
  const labPage = useGlassLab((state) => state.page)
  const labElements = useGlassLab((state) => state.elements)
  const labActive = useGlassLab((state) => state.activeElement)
  const labOverrides = useGlassLab((state) => state.overrides)
  const appOverrides = useGlassLab((state) => state.appOverrides)
  const activeAppPartId = useGlassLab((state) => state.activeAppPart)
  const highlightAppPart = useGlassLab((state) => state.highlightAppPart)
  const [picking, setPicking] = useState(false)
  const [collapsed, setCollapsed] = useState(false)
  const width = collapsed ? 52 : 304
  const drag = useDraggable(initialPosition(width, 96), {
    width,
    height: collapsed ? 52 : 520,
  })

  const labMeta = labElements.find((item) => item.id === labActive) ?? labElements[0] ?? null
  const labOverride = labMeta ? labOverrides[overrideKey(labPage, labMeta.id)] ?? {} : {}
  const labValue = (key: LabElementParamKey): number => {
    if (labOverride[key] != null) return labOverride[key] as number
    if (labMeta?.base[key] != null) return labMeta.base[key]
    return LAB_ELEMENT_PARAM_DEFS[key].min
  }
  const appPart = APP_GLASS_PARTS.find((item) => item.id === activeAppPartId) ?? APP_GLASS_PARTS[0]
  const appPartParams = appOverrides[appPart.id] ?? {}
  const matchedCount = countAppPartElements(appPart)
  const appPartValue = (key: AppPartParamKey): number =>
    appPartParams[key] != null ? (appPartParams[key] as number) : APP_PART_PARAM_DEFS[key].default
  const isZh = labLocale === 'zh'
  const updateCatalog = (patch: Partial<CatalogState>) => catalogSetState(patch)
  const deviceDpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1
  const selectLabPage = (page: number) => {
    const lab = useGlassLab.getState()
    if (!lab.open) lab.setOpen(true)
    lab.requestPage(page)
    if (lab.page !== page) lab.setPage(page, [], `pending:${page}`)
  }

  useEffect(() => {
    if (collapsed) setPicking(false)
  }, [collapsed])

  if (!enabled) return null
  if (collapsed) {
    return (
      <button
        ref={(node) => {
          drag.elementRef.current = node
        }}
        type="button"
        className={styles.liquidBall}
        data-ds-no-swipe=""
        style={{ left: drag.pos.left, top: drag.pos.top }}
        aria-label={t('liquidFloatExpand')}
        onPointerDown={drag.startDrag}
        onPointerMove={drag.moveDrag}
        onPointerUp={(event) => {
          drag.endDrag(event)
          if (!drag.didMoveRef.current) setCollapsed(false)
        }}
        onPointerCancel={drag.endDrag}
      >
        <span>液</span>
      </button>
    )
  }
  return (
    <>
    <div
      ref={(node) => {
        drag.elementRef.current = node
      }}
      className={styles.liquidFloat}
      data-ds-no-swipe=""
      style={{ left: drag.pos.left, top: drag.pos.top }}
    >
      <div
        className={styles.floatHeader}
        onPointerDown={drag.startDrag}
        onPointerMove={drag.moveDrag}
        onPointerUp={drag.endDrag}
        onPointerCancel={drag.endDrag}
      >
        <span className={styles.floatTitle}>{t('liquidFloatTitle')}</span>
        <div className={styles.floatHeaderActions}>
          <button
            type="button"
            className={styles.floatClose}
            onClick={() => setCollapsed(true)}
            aria-label={t('liquidFloatCollapse')}
          >
            −
          </button>
          <button
            type="button"
            className={styles.floatClose}
            onClick={() => useDeveloper.getState().setLiquidFloatEnabled(false)}
            aria-label={t('close')}
          >
            ×
          </button>
        </div>
      </div>
      <div className={styles.liquidFloatBody}>
        <FloatSwitch
          label={t('debugLiquidGlassTitle')}
          checked={liquidGlass}
          onChange={(checked) => setLiquidGlass(checked)}
        />

        <div className={styles.floatDivider}>{t('floatRenderFeatures')}</div>
        <div className={styles.floatHint}>{t('floatRenderHint')}</div>
        <div className={styles.paramList}>
          <FloatSlider
            label={labT('settings_dpr_label', labLocale)}
            valueText={
              catalogState.customDpr > 0
                ? catalogState.customDpr.toFixed(2)
                : `${t('floatDprAuto')} ${deviceDpr.toFixed(2)}`
            }
            min={0}
            max={Math.max(2, Math.min(3, deviceDpr))}
            step={0.05}
            value={catalogState.customDpr}
            onChange={(value) => updateCatalog({ customDpr: value })}
          />
          <FloatSlider
            label={labT('settings_tap_cap_label', labLocale)}
            valueText={String(catalogState.blurTapCap)}
            min={1}
            max={33}
            step={1}
            value={catalogState.blurTapCap}
            onChange={(value) => updateCatalog({ blurTapCap: Math.round(value) })}
          />
          <FloatSlider
            label={labT('settings_downsample_label', labLocale)}
            valueText={`${catalogState.blurDownsample}x`}
            min={1}
            max={8}
            step={0.5}
            value={catalogState.blurDownsample}
            onChange={(value) => updateCatalog({ blurDownsample: value })}
          />
          <FloatSlider
            label={labT('settings_kawase_quality_label', labLocale)}
            valueText={`${Math.round(catalogState.kawaseQuality * 100)}%`}
            min={0}
            max={1}
            step={0.05}
            value={catalogState.kawaseQuality}
            onChange={(value) => updateCatalog({ kawaseQuality: value })}
          />
          <FloatSlider
            label={labT('settings_capsule_quality_label', labLocale)}
            valueText={`${Math.round(catalogState.capsuleSdfQuality * 100)}%`}
            min={0.25}
            max={1}
            step={0.05}
            value={catalogState.capsuleSdfQuality}
            onChange={(value) => updateCatalog({ capsuleSdfQuality: value })}
          />
        </div>
        <FloatSwitch
          label={labT('settings_blur_title', labLocale)}
          checked={catalogState.globalSeparableBlur}
          onChange={(checked) => updateCatalog({ globalSeparableBlur: checked })}
        />
        <FloatSwitch
          label={labT('settings_dynamic_downsample', labLocale)}
          checked={catalogState.dynamicBlurDownsample}
          onChange={(checked) => updateCatalog({ dynamicBlurDownsample: checked })}
        />
        <FloatSwitch
          label={labT('settings_kawase_blur', labLocale)}
          checked={catalogState.useKawaseBlur}
          onChange={(checked) => updateCatalog({ useKawaseBlur: checked })}
        />
        <FloatSwitch
          label={labT('settings_blur_cache', labLocale)}
          checked={catalogState.useBlurCache}
          onChange={(checked) => updateCatalog({ useBlurCache: checked })}
        />
        <FloatSwitch
          label={labT('settings_per_element_fbo', labLocale)}
          checked={catalogState.usePerElementFbo}
          onChange={(checked) => updateCatalog({ usePerElementFbo: checked })}
        />
        <FloatSwitch
          label={labT('settings_direct_backdrop_sample', labLocale)}
          checked={catalogState.directBackdropSample}
          onChange={(checked) => updateCatalog({ directBackdropSample: checked })}
        />
        <FloatSwitch
          label={labT('settings_capsule', labLocale)}
          checked={catalogState.capsuleShape}
          onChange={(checked) => updateCatalog({ capsuleShape: checked })}
        />
        <FloatSwitch
          label={labT('settings_no_continuous_sdf', labLocale)}
          checked={catalogState.noContinuousSdf}
          onChange={(checked) => updateCatalog({ noContinuousSdf: checked })}
        />
        <FloatSwitch
          label={labT('settings_highlight_aa', labLocale)}
          checked={catalogState.highlightAa}
          onChange={(checked) => updateCatalog({ highlightAa: checked })}
        />
        <FloatSwitch
          label={labT('settings_fps', labLocale)}
          checked={catalogState.showFps}
          onChange={(checked) => updateCatalog({ showFps: checked })}
        />
        <FloatSwitch
          label={labT('settings_perf_monitor', labLocale)}
          checked={catalogState.showPerfMonitor}
          onChange={(checked) => updateCatalog({ showPerfMonitor: checked })}
        />
        <FloatSwitch
          label={labT('settings_transition', labLocale)}
          checked={catalogState.pageTransition}
          onChange={(checked) => updateCatalog({ pageTransition: checked })}
        />

        <div className={styles.floatDivider}>{t('floatAppPartsTitle')}</div>
        <div className={styles.floatHint}>{t('floatAppPartsHint')}</div>
        <div className={styles.paramSelectRow}>
          <span>{t('floatAppPartLabel')}</span>
          <select
            className={styles.paramSelect}
            value={appPart.id}
            onChange={(event) => useGlassLab.getState().setActiveAppPart(event.target.value)}
          >
            {Array.from(new Set(APP_GLASS_PARTS.map((item) => (isZh ? item.categoryZh : item.categoryEn)))).map(
              (category) => (
                <optgroup key={category} label={category}>
                  {APP_GLASS_PARTS.filter(
                    (item) => (isZh ? item.categoryZh : item.categoryEn) === category
                  ).map((item) => (
                    <option key={item.id} value={item.id}>
                      {isZh ? item.labelZh : item.labelEn}
                    </option>
                  ))}
                </optgroup>
              )
            )}
          </select>
        </div>
        <div className={styles.floatHint}>
          {t('floatAppMatch')} {matchedCount}
        </div>
        <div className={styles.floatActions}>
          <button
            type="button"
            className={clsx(styles.floatButton, picking && styles.floatButtonActive)}
            onClick={() => setPicking((value) => !value)}
          >
            {picking ? t('floatAppPickCancel') : t('floatAppPick')}
          </button>
          <button
            type="button"
            className={clsx(
              styles.floatButton,
              highlightAppPart === appPart.id && styles.floatButtonActive
            )}
            onClick={() =>
              useGlassLab
                .getState()
                .setHighlightAppPart(highlightAppPart === appPart.id ? null : appPart.id)
            }
          >
            {t('floatAppHighlight')}
          </button>
        </div>
        <div className={styles.paramList}>
          {APP_PART_PARAM_KEYS.map((paramKey) => {
            const def = APP_PART_PARAM_DEFS[paramKey]
            const value = appPartValue(paramKey)
            return (
              <FloatSlider
                key={paramKey}
                label={t(APP_PARAM_LABEL_KEYS[paramKey])}
                valueText={formatAppParamValue(paramKey, value)}
                min={def.min}
                max={def.max}
                step={def.step}
                value={value}
                onChange={(next) =>
                  useGlassLab.getState().setAppPartParam(appPart.id, paramKey, next)
                }
              />
            )
          })}
        </div>
        <div className={styles.floatActions}>
          <button
            type="button"
            className={styles.floatButton}
            onClick={() => useGlassLab.getState().resetAppPart(appPart.id)}
          >
            {t('floatAppPartReset')}
          </button>
          <button
            type="button"
            className={styles.floatButton}
            onClick={() => useGlassLab.getState().resetAllAppParts()}
          >
            {t('floatAppResetAll')}
          </button>
        </div>

        <div className={styles.floatDivider}>{t('liquidFloatLabTitle')}</div>
        {!labOpen ? (
          <div className={styles.floatActions}>
            <button
              type="button"
              className={styles.floatButton}
              onClick={() => {
                const lab = useGlassLab.getState()
                lab.setOpen(true)
                lab.requestPage(labPage)
              }}
            >
              {t('liquidFloatLabOpen')}
            </button>
          </div>
        ) : null}
        <div className={styles.paramSelectRow}>
          <span>{t('liquidFloatLabPage')}</span>
          <select
            className={styles.paramSelect}
            value={labPage}
            onChange={(event) => selectLabPage(Number(event.target.value))}
          >
            {LAB_PAGES.map((page) => (
              <option key={page.dest} value={page.dest}>
                {labT(page.labelKey, labLocale)}
              </option>
            ))}
          </select>
        </div>
        {labMeta ? (
          <>
            <div className={styles.paramSelectRow}>
              <span>{t('liquidFloatLabElement')}</span>
              <select
                className={styles.paramSelect}
                value={labMeta.id}
                onChange={(event) => useGlassLab.getState().setActiveElement(event.target.value)}
              >
                {labElements.map((element) => (
                  <option key={element.id} value={element.id}>
                    {element.label} · {element.kind}
                  </option>
                ))}
              </select>
            </div>
            <div className={styles.floatHint}>{t('liquidFloatLabHint')}</div>
            <div className={styles.paramList}>
              {LAB_ELEMENT_PARAM_KEYS.map((paramKey) => {
                const def = LAB_ELEMENT_PARAM_DEFS[paramKey]
                const value = labValue(paramKey)
                if (def.kind === 'toggle') {
                  return (
                    <FloatSwitch
                      key={paramKey}
                      label={t(LAB_PARAM_LABEL_KEYS[paramKey])}
                      checked={value >= 0.5}
                      onChange={(checked) =>
                        useGlassLab
                          .getState()
                          .setOverride(labPage, labMeta.id, paramKey, checked ? 1 : 0)
                      }
                    />
                  )
                }
                return (
                  <FloatSlider
                    key={paramKey}
                    label={t(LAB_PARAM_LABEL_KEYS[paramKey])}
                    valueText={formatLabParamValue(paramKey, value)}
                    min={def.min}
                    max={def.max}
                    step={def.step}
                    value={value}
                    onChange={(next) =>
                      useGlassLab.getState().setOverride(labPage, labMeta.id, paramKey, next)
                    }
                  />
                )
              })}
            </div>
            <div className={styles.floatActions}>
              <button
                type="button"
                className={styles.floatButton}
                onClick={() => useGlassLab.getState().resetOverride(labPage, labMeta.id)}
              >
                {t('liquidFloatLabReset')}
              </button>
            </div>
          </>
        ) : (
          <div className={styles.floatHint}>{t('liquidFloatLabLoading')}</div>
        )}
      </div>
    </div>
    {picking
      ? createPortal(
          <div
            className={styles.pickOverlay}
            data-ds-lg-pick-overlay=""
            onPointerDown={(event) => {
              event.preventDefault()
              event.stopPropagation()
              const nodes = document.elementsFromPoint(event.clientX, event.clientY)
              let picked: (typeof APP_GLASS_PARTS)[number] | null = null
              for (const node of nodes) {
                if (node.closest('[data-ds-lg-pick-overlay]')) continue
                if (
                  node.closest('[class*="liquidFloat-"]') ||
                  node.closest('[class*="liquidBall-"]')
                ) {
                  continue
                }
                const part = findAppGlassPartForElement(node)
                if (part) {
                  picked = part
                  break
                }
              }
              if (picked) {
                useGlassLab.getState().setActiveAppPart(picked.id)
                useGlassLab.getState().setHighlightAppPart(picked.id)
              }
              setPicking(false)
            }}
          >
            <div className={styles.pickBanner}>{t('floatAppPickHint')}</div>
          </div>,
          document.body
        )
      : null}
    </>
  )
}