import { useSettings } from '../settings.js'

export type Katex = typeof import('katex').default

let katex: Katex | null = null
let katexPromise: Promise<Katex> | null = null

const ROOT_INV_VAR = '--ds-katex-root-inv'
const NESTED_INV_VAR = '--ds-katex-nested-inv'
let probeTimer = 0
let subscribed = false

const scheduleKatexZoomFix = () => {
  if (typeof window === 'undefined') {
    return
  }
  if (probeTimer) {
    window.clearTimeout(probeTimer)
  }
  probeTimer = window.setTimeout(() => {
    probeTimer = 0
    syncKatexZoomFix()
  }, 160)
}

/**
 * Android WebView 的 setTextZoom 会对每个显式 font-size 声明再乘一次缩放因子，
 * KaTeX 大量嵌套的 em 字号（分子/分母 0.7em 等）会被过度放大且与垂直排版错位。
 * 这里用隐藏探针测量当前 WebView 下 KaTeX 根字号 / 嵌套字号的真实比例，
 * 反向抵消额外缩放；普通浏览器与桌面端比例正常时系数保持 1，不影响渲染。
 */
export const syncKatexZoomFix = () => {
  if (typeof document === 'undefined' || !document.body) {
    return
  }
  const html = document.documentElement
  const root = document.createElement('div')
  root.className = 'ds-markdown'
  root.setAttribute('aria-hidden', 'true')
  root.style.cssText =
    'position:fixed;left:-9999px;top:0;visibility:hidden;pointer-events:none;'
  root.innerHTML =
    '<span class="katex"><span class="base"><span class="mord">9</span></span>' +
    '<span class="sizing reset-size6 size3"><span class="mord">3</span></span></span>'
  html.style.setProperty(ROOT_INV_VAR, '1')
  html.style.setProperty(NESTED_INV_VAR, '1')
  document.body.appendChild(root)
  const katexEl = root.querySelector<HTMLElement>('.katex')
  const sizingEl = root.querySelector<HTMLElement>('.sizing')
  if (!katexEl || !sizingEl) {
    root.remove()
    return
  }
  const katexStyle = getComputedStyle(katexEl)
  if (!katexStyle.fontFamily.includes('KaTeX')) {
    root.remove()
    scheduleKatexZoomFix()
    return
  }
  const baseSize = parseFloat(getComputedStyle(root).fontSize) || 15
  const katexSize = parseFloat(katexStyle.fontSize) || baseSize * 1.21
  const scriptSize = parseFloat(getComputedStyle(sizingEl).fontSize) || katexSize * 0.7
  root.remove()
  const rootRatio = katexSize / (baseSize * 1.21)
  const nestedRatio = scriptSize / (katexSize * 0.7)
  const invFor = (ratio: number) => {
    if (!Number.isFinite(ratio) || ratio <= 1.08) {
      return 1
    }
    return Math.max(0.3, Math.min(1, 1 / ratio))
  }
  html.style.setProperty(ROOT_INV_VAR, String(invFor(rootRatio)))
  html.style.setProperty(NESTED_INV_VAR, String(invFor(nestedRatio)))
}

const watchFontScale = () => {
  if (subscribed || typeof window === 'undefined') {
    return
  }
  subscribed = true
  useSettings.subscribe((state, prev) => {
    if (state.fontScale !== prev.fontScale) {
      scheduleKatexZoomFix()
    }
  })
}

/** 按需加载 KaTeX 及其样式、化学公式扩展；已加载时同步返回 */
export const ensureKatex = (): Katex | Promise<Katex> => {
  if (katex !== null) {
    return katex
  }
  katexPromise ??= Promise.all([
    import('katex'),
    import('katex/contrib/mhchem'),
    import('katex/dist/katex.min.css'),
  ])
    .then(([module]) => {
      katex = module.default
      watchFontScale()
      syncKatexZoomFix()
      scheduleKatexZoomFix()
      return katex
    })
    .catch((error) => {
      katexPromise = null
      throw error
    })
  return katexPromise
}
