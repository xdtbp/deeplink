export const getRootZoom = (): number => {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return 1
  }
  // 手机模式下没有启用根元素缩放；部分 WebView 会把 computed zoom 报成设备像素比，不能直接采用
  if (!document.documentElement.hasAttribute('data-desktop-mode')) {
    return 1
  }
  const raw = getComputedStyle(document.documentElement).zoom
  const zoom = typeof raw === 'number' ? raw : Number.parseFloat(raw)
  return Number.isFinite(zoom) && zoom > 0 ? zoom : 1
}

let standardZoomCache: boolean | null = null

/**
 * Chrome 128 起 CSS zoom 标准化：getBoundingClientRect 改为返回缩放后的视觉坐标，
 * 而旧 WebView（Chrome < 128）返回未缩放的布局坐标。用探针识别当前内核属于哪一种。
 */
export const hasStandardZoom = (): boolean => {
  if (standardZoomCache !== null) {
    return standardZoomCache
  }
  if (typeof document === 'undefined' || !document.body) {
    return false
  }
  const probe = document.createElement('div')
  probe.style.cssText =
    'position:fixed;left:0;top:0;width:100px;height:100px;visibility:hidden;pointer-events:none'
  document.body.appendChild(probe)
  const before = probe.getBoundingClientRect().width
  probe.style.zoom = '2'
  const after = probe.getBoundingClientRect().width
  probe.remove()
  standardZoomCache = Math.abs(after - before) > 1
  return standardZoomCache
}

/**
 * position:fixed 的 top/left/right 使用的是未缩放的布局 CSS 像素。
 * 根元素启用 CSS zoom 时，window.innerWidth/innerHeight 是视觉尺寸，
 * 除以 zoom 得到布局视口尺寸（新旧 Chromium 均成立）。
 */
export const getLayoutViewportSize = (): { width: number; height: number } => {
  const zoom = getRootZoom()
  return {
    width: window.innerWidth / zoom,
    height: window.innerHeight / zoom,
  }
}

export type LayoutRect = {
  x: number
  y: number
  left: number
  top: number
  width: number
  height: number
  right: number
  bottom: number
}

/** 统一拿到布局坐标系下的元素矩形，供 fixed 浮层与 scrollTop/offset 计算混用 */
export const getLayoutRect = (element: Element): LayoutRect => {
  const rect = element.getBoundingClientRect()
  const zoom = getRootZoom()
  if (zoom === 1 || !hasStandardZoom()) {
    return {
      x: rect.x,
      y: rect.y,
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
      right: rect.right,
      bottom: rect.bottom,
    }
  }
  const left = rect.left / zoom
  const top = rect.top / zoom
  const width = rect.width / zoom
  const height = rect.height / zoom
  return {
    x: left,
    y: top,
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
  }
}
