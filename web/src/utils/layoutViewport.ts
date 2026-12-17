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

/**
 * 浮层使用 position: fixed 与 getBoundingClientRect 的布局坐标定位；
 * 根元素启用 CSS zoom 时，window.innerWidth/innerHeight 仍是未缩放尺寸，
 * 必须换算成布局视口尺寸才能对齐触发元素和视口边缘。
 */
export const getLayoutViewportSize = (): { width: number; height: number } => {
  const zoom = getRootZoom()
  const rootWidth =
    typeof document !== 'undefined'
      ? document.documentElement.getBoundingClientRect().width
      : 0
  const width = rootWidth > 0 ? rootWidth : window.innerWidth / zoom
  const height = window.innerHeight / zoom
  return { width, height }
}
