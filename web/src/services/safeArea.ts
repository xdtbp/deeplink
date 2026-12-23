type SafeAreaValues = {
  top?: number
  left?: number
  right?: number
  bottom?: number
}

type SafeAreaWindow = Window & {
  AndroidApp?: { safeArea?: () => SafeAreaValues | string | null }
  AndroidSafeArea?: { get?: () => string }
  __dsSafeArea?: (data: SafeAreaValues) => void
}

const clampValue = (value: unknown): number | null => {
  const n = Number(value)
  if (!Number.isFinite(n)) {
    return null
  }
  return Math.max(0, n)
}

const uiScale = (): number => {
  const root = document.documentElement
  if (!root.hasAttribute('data-desktop-mode')) {
    return 1
  }
  const raw =
    root.style.getPropertyValue('--ds-ui-scale') ||
    getComputedStyle(root).getPropertyValue('--ds-ui-scale')
  const value = Number.parseFloat(raw)
  return Number.isFinite(value) && value > 0.1 ? value : 1
}

let rawSafeArea: Required<SafeAreaValues> = { top: 0, left: 0, right: 0, bottom: 0 }

const applyRawSafeArea = () => {
  const root = document.documentElement
  const scale = uiScale()
  const setPx = (name: string, value: number) => {
    root.style.setProperty(name, `${Math.round((value / scale) * 100) / 100}px`)
  }
  setPx('--ds-safe-top', rawSafeArea.top)
  setPx('--ds-safe-left', rawSafeArea.left)
  setPx('--ds-safe-right', rawSafeArea.right)
  setPx('--ds-safe-bottom', rawSafeArea.bottom)
  setPx('--ds-safe-left-half', rawSafeArea.left / 2)
}

const applySafeArea = (data: SafeAreaValues | null | undefined) => {
  if (!data) {
    return
  }
  const top = clampValue(data.top)
  const left = clampValue(data.left)
  const right = clampValue(data.right)
  const bottom = clampValue(data.bottom)
  rawSafeArea = {
    top: top === null ? rawSafeArea.top : top,
    left: left === null ? rawSafeArea.left : left,
    right: right === null ? rawSafeArea.right : right,
    bottom: bottom === null ? rawSafeArea.bottom : bottom,
  }
  applyRawSafeArea()
}

const readNativeSafeArea = (): SafeAreaValues | null => {
  try {
    const win = window as SafeAreaWindow
    const fromApp = win.AndroidApp?.safeArea?.()
    if (fromApp && typeof fromApp === 'object') {
      return fromApp
    }
    const raw = typeof fromApp === 'string' && fromApp ? fromApp : win.AndroidSafeArea?.get?.()
    if (!raw) {
      return null
    }
    return JSON.parse(raw) as SafeAreaValues
  } catch {
    return null
  }
}

/** 原生壳铺满状态栏/挖孔后，由原生把真实安全区写入 CSS 变量。 */
export const installSafeAreaHook = () => {
  const win = window as SafeAreaWindow
  win.__dsSafeArea = applySafeArea
  const refresh = () => applySafeArea(readNativeSafeArea())
  const reapply = () => applyRawSafeArea()
  refresh()
  window.addEventListener('resize', refresh)
  window.addEventListener('orientationchange', refresh)
  window.addEventListener('ds-layout-mode', reapply)
  window.visualViewport?.addEventListener('resize', refresh)
}
