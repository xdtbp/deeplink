import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTheme } from '../../app/theme.js'
import { pushBackHandler } from '../../services/backStack.js'
import {
  useGlassLab,
  overrideKey,
  type LabElementMeta,
  type LabElementParams,
} from '../../services/liquidGlassLab.js'
import { LiquidGlassCanvas } from '../liquid-glass/context.js'
import { PerfMonitorOverlay } from '../liquid-glass/perf-monitor-overlay.js'
import { SettingsImportExport } from '../liquid-glass/settings-import-export.js'
import { buildCatalog, CatalogDestination } from '../liquid-glass/catalog/index.js'
import type { LiquidGlassRenderer } from '../liquid-glass/renderer/index.js'
import type { GlassElementConfig } from '../liquid-glass/renderer/types.js'
import { useCatalogState } from '../../app/hooks/use-catalog-state.js'
import { useCatalogTargets } from '../../app/hooks/use-catalog-targets.js'
import { useAdaptiveLuminance } from '../../app/hooks/use-adaptive-luminance.js'
import wallpaperUrl from '../../assets/liquid-lab-wallpaper.webp'
import styles from './GlassLab.module.css'

const scaleColor = (
  color: [number, number, number, number],
  factor: number
): [number, number, number, number] => [color[0], color[1], color[2], (color[3] ?? 1) * factor]

const applyOverride = (el: GlassElementConfig, override?: LabElementParams): GlassElementConfig => {
  if (!override || Object.keys(override).length === 0) return el
  const next: GlassElementConfig = { ...el }
  const opacity = override.opacity != null ? override.opacity / 100 : 1
  if (opacity !== 1) {
    next.tintColor = scaleColor(el.tintColor, opacity)
    next.surfaceColor = scaleColor(el.surfaceColor, opacity)
    next.labelColor = scaleColor(el.labelColor, opacity)
    if (el.plainRect) next.plainRect = { ...el.plainRect, color: scaleColor(el.plainRect.color, opacity) }
    if (el.text) {
      next.text = {
        ...el.text,
        color: scaleColor(el.text.color, opacity),
        icon: el.text.icon ? { ...el.text.icon, color: scaleColor(el.text.icon.color, opacity) } : undefined,
      }
    }
    if (el.icon) next.icon = { ...el.icon, color: scaleColor(el.icon.color, opacity) }
    if (el.outerShadow) next.outerShadow = { ...el.outerShadow, alpha: el.outerShadow.alpha * opacity }
    if (el.highlight) next.highlight = { ...el.highlight, alpha: el.highlight.alpha * opacity }
  }
  if (override.brightness != null) next.brightness = override.brightness
  if (override.saturation != null) next.saturation = override.saturation
  if (override.contrast != null) next.contrast = override.contrast
  if (override.blurRadius != null) next.blurRadius = override.blurRadius
  if (override.refractionHeight != null) next.refractionHeight = override.refractionHeight
  if (override.refractionAmount != null) next.refractionAmount = override.refractionAmount
  if (override.cornerRadius != null) next.cornerRadius = override.cornerRadius
  if (override.highlightAlpha != null && el.highlight) {
    next.highlight = { ...next.highlight!, alpha: override.highlightAlpha }
  }
  if (override.highlightWidth != null && el.highlight) {
    next.highlight = { ...next.highlight!, widthDp: override.highlightWidth }
  }
  if (override.shadowAlpha != null && el.outerShadow) {
    next.outerShadow = { ...next.outerShadow!, alpha: override.shadowAlpha }
  }
  if (override.shadowRadius != null && el.outerShadow) {
    next.outerShadow = { ...next.outerShadow!, radius: override.shadowRadius }
  }
  if (override.chromaticAberration != null) next.chromaticAberration = override.chromaticAberration >= 0.5
  if (override.depthEffect != null) next.depthEffect = override.depthEffect >= 0.5
  if (override.useSeparableBlur != null) next.useSeparableBlur = override.useSeparableBlur >= 0.5
  if (override.useContinuousSdf != null) next.useContinuousSdf = override.useContinuousSdf >= 0.5
  return next
}

const baseParams = (el: GlassElementConfig): LabElementMeta['base'] => ({
  opacity: 100,
  brightness: el.brightness ?? 0,
  saturation: el.saturation ?? 1,
  contrast: el.contrast ?? 1,
  blurRadius: el.blurRadius ?? 0,
  refractionHeight: el.refractionHeight ?? 0,
  refractionAmount: el.refractionAmount ?? 0,
  cornerRadius: el.cornerRadius ?? 0,
  highlightAlpha: el.highlight?.alpha ?? 0,
  highlightWidth: el.highlight?.widthDp ?? 0,
  shadowAlpha: el.outerShadow?.alpha ?? 0,
  shadowRadius: el.outerShadow?.radius ?? 0,
  chromaticAberration: el.chromaticAberration ? 1 : 0,
  depthEffect: el.depthEffect ? 1 : 0,
  useSeparableBlur: el.useSeparableBlur ? 1 : 0,
  useContinuousSdf: el.useContinuousSdf ? 1 : 0,
})

const elementMeta = (el: GlassElementConfig): LabElementMeta => {
  const raw = el.label || el.text?.content || el.id
  return {
    id: el.id,
    kind: el.kind,
    label: raw.replace(/\s+/g, ' ').slice(0, 26),
    base: baseParams(el),
  }
}

/** 液态玻璃实验室：完整接入参考项目的 WebGL 渲染器与全部目录元素 */
export const GlassLab = () => {
  const open = useGlassLab((state) => state.open)
  return open ? <GlassLabInner /> : null
}

const GlassLabInner = () => {
  const appTheme = useTheme()
  const [themeOverride, setThemeOverride] = useState<'light' | 'dark' | null>(null)
  const isLightTheme = (themeOverride ?? appTheme) === 'light'
  const [destination, setDestination] = useState<CatalogDestination>(CatalogDestination.Home)
  const [rendererReady, setRendererReady] = useState(false)
  const rendererRef = useRef<LiquidGlassRenderer | null>(null)
  const frameRef = useRef<HTMLDivElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const wallpaperUrlRef = useRef(wallpaperUrl)
  const [frameSize, setFrameSize] = useState({ w: 420, h: 720 })
  const { state, setState } = useCatalogState()
  const overrides = useGlassLab((s) => s.overrides)
  const navigationRequest = useGlassLab((s) => s.navigateRequest)

  useEffect(() => {
    const update = () => {
      const rect = frameRef.current?.getBoundingClientRect()
      if (rect && rect.width > 0 && rect.height > 0) {
        setFrameSize({ w: Math.round(rect.width), h: Math.round(rect.height) })
      }
    }
    update()
    const ro = new ResizeObserver(update)
    if (frameRef.current) ro.observe(frameRef.current)
    window.addEventListener('resize', update)
    window.addEventListener('orientationchange', update)
    return () => {
      ro.disconnect()
      window.removeEventListener('resize', update)
      window.removeEventListener('orientationchange', update)
    }
  }, [])

  const W = frameSize.w
  const H = frameSize.h

  const markAllDirty = () => {
    const renderer = rendererRef.current as unknown as { markAllDirty?: () => void } | null
    if (renderer && typeof renderer.markAllDirty === 'function') {
      renderer.markAllDirty()
    }
  }

  const onNavigate = useCallback((dest: CatalogDestination) => {
    setDestination(dest)
    markAllDirty()
  }, [])

  const onBack = useCallback(() => {
    setDestination(CatalogDestination.Home)
    markAllDirty()
  }, [])

  useEffect(() => {
    if (navigationRequest == null) return
    setDestination(navigationRequest as CatalogDestination)
    markAllDirty()
    useGlassLab.getState().clearNavigateRequest()
  }, [navigationRequest])

  useEffect(
    () =>
      pushBackHandler(() => {
        if (destination !== CatalogDestination.Home) {
          onBack()
        } else {
          useGlassLab.getState().setOpen(false)
        }
      }),
    [destination, onBack]
  )

  const toggleTheme = useCallback(() => {
    setThemeOverride((prev) => {
      const current = prev ?? appTheme
      return current === 'light' ? 'dark' : 'light'
    })
  }, [appTheme])

  const catalog = useMemo(
    () =>
      buildCatalog(
        destination,
        W,
        H,
        state,
        setState,
        onNavigate,
        onBack,
        rendererRef,
        isLightTheme,
        toggleTheme,
        () => fileInputRef.current?.click()
      ),
    [destination, W, H, state, setState, onNavigate, onBack, isLightTheme, toggleTheme]
  )

  useEffect(() => {
    const metas = catalog.elements.map(elementMeta)
    const signature = `${destination}|${metas
      .map((meta: LabElementMeta) => `${meta.id}:${meta.kind}:${meta.label}:${Object.values(meta.base).join(',')}`)
      .join('|')}`
    useGlassLab.getState().setPage(destination, metas, signature)
  }, [destination, catalog.elements])

  const effectiveElements = useMemo(
    () =>
      catalog.elements.map((el: GlassElementConfig) =>
        applyOverride(el, overrides[overrideKey(destination, el.id)])
      ),
    [catalog.elements, overrides, destination]
  )

  const { toggleTargets, tabTargets } = useCatalogTargets({ destination, state, W, H })
  const { algWpCanvasRef, algWpReadyRef } = useAdaptiveLuminance({
    destination,
    state,
    setState,
    W,
    H,
    wallpaperUrlRef,
  })

  useEffect(() => {
    if (typeof window === 'undefined' || !('DeviceMotionEvent' in window)) return
    const gravityOn =
      destination === CatalogDestination.ControlCenter ||
      (destination === CatalogDestination.TextGlass && state.textGlassGravity)
    if (!gravityOn) return
    let smoothed = 45
    const alpha = 0.5
    const handler = (event: DeviceMotionEvent) => {
      const acc = event.accelerationIncludingGravity
      if (!acc || acc.x == null || acc.y == null) return
      let target = (Math.atan2(acc.y, acc.x) * 180) / Math.PI
      let delta = target - smoothed
      while (delta > 180) delta -= 360
      while (delta < -180) delta += 360
      smoothed += delta * alpha
      while (smoothed > 180) smoothed -= 360
      while (smoothed < -180) smoothed += 360
      const renderer = rendererRef.current as unknown as {
        setGravityAngle?: (angle: number) => void
      } | null
      if (renderer && typeof renderer.setGravityAngle === 'function') {
        renderer.setGravityAngle((smoothed * Math.PI) / 180)
      }
    }
    window.addEventListener('devicemotion', handler)
    return () => window.removeEventListener('devicemotion', handler)
  }, [destination, state.textGlassGravity])

  const useSolidBg =
    destination === CatalogDestination.Home ||
    destination === CatalogDestination.Settings ||
    destination === CatalogDestination.About
  const backgroundColor = useMemo<[number, number, number] | null>(() => {
    if (!useSolidBg) return null
    if (destination === CatalogDestination.Settings) {
      return isLightTheme ? [0.94, 0.94, 0.96] : [0, 0, 0]
    }
    return isLightTheme ? [1, 1, 1] : [0, 0, 0]
  }, [useSolidBg, isLightTheme, destination])

  const close = () => useGlassLab.getState().setOpen(false)

  return createPortal(
    <div className={styles.overlay} data-ds-no-swipe="">
      <div
        ref={frameRef}
        className={styles.frame}
        style={{ background: isLightTheme ? '#ffffff' : '#000000' }}
      >
        <LiquidGlassCanvas
          wallpaperSrc={wallpaperUrl}
          elements={effectiveElements}
          contentHeight={catalog.contentHeight}
          interactions={catalog.interactions}
          scrollResetToken={destination}
          backgroundColor={backgroundColor}
          toggleTargets={toggleTargets}
          tabTargets={tabTargets}
          rendererRef={rendererRef}
          dpr={state.customDpr}
          blurTapCap={state.blurTapCap}
          blurDownsample={state.blurDownsample}
          dynamicBlurDownsample={state.dynamicBlurDownsample}
          usePerElementFbo={state.usePerElementFbo}
          useKawaseBlur={state.useKawaseBlur}
          useBlurCache={state.useBlurCache}
          kawaseQuality={state.kawaseQuality}
          capsuleSdfQuality={state.capsuleSdfQuality}
          noContinuousSdf={state.noContinuousSdf}
          directBackdropSample={state.directBackdropSample}
          perfMonitorEnabled={state.showPerfMonitor}
          className={styles.canvas}
          onReady={() => setRendererReady(true)}
        />
        {!rendererReady ? (
          <div className={styles.loading} style={{ color: isLightTheme ? '#555' : '#aaa' }}>
            <span className={styles.spinner} />
            <span>正在初始化液态玻璃渲染器…</span>
          </div>
        ) : null}
        <button
          type="button"
          className={styles.closeButton}
          onClick={close}
          aria-label="退出液态玻璃实验室"
          data-ds-no-swipe=""
        >
          ×
        </button>
        {destination === CatalogDestination.Settings && rendererReady ? (
          <SettingsImportExport
            state={state}
            setState={setState}
            isLightTheme={isLightTheme}
            locale={state.locale}
          />
        ) : null}
        {rendererReady ? (
          <PerfMonitorOverlay
            rendererRef={rendererRef}
            visible={state.showPerfMonitor}
            rafFps={0}
          />
        ) : null}
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          hidden
          onChange={(event) => {
            const file = event.target.files?.[0]
            if (file) {
              const url = URL.createObjectURL(file)
              wallpaperUrlRef.current = url
              const renderer = rendererRef.current as unknown as {
                loadWallpaper?: (src: string) => Promise<void>
              } | null
              if (renderer && typeof renderer.loadWallpaper === 'function') {
                void renderer.loadWallpaper(url).catch(() => {})
              }
              algWpReadyRef.current = false
              const img = new Image()
              img.crossOrigin = 'anonymous'
              img.onload = () => {
                const canvas = document.createElement('canvas')
                canvas.width = img.naturalWidth
                canvas.height = img.naturalHeight
                const ctx = canvas.getContext('2d', { alpha: false })
                if (!ctx) return
                ctx.drawImage(img, 0, 0)
                algWpCanvasRef.current = canvas
                algWpReadyRef.current = true
              }
              img.src = url
            }
            event.target.value = ''
          }}
        />
      </div>
    </div>,
    document.body
  )
}
