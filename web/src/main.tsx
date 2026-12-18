// 必须第一个 import：老 WebView 缺的内置方法要在任何业务模块求值之前装好
import './services/compat.js'
import { createRoot } from 'react-dom/client'
import { App } from './app/App.js'
import { setupTheme } from './app/theme.js'
import { ensureKatex } from './services/markdown/katex.js'
import { installImeHook } from './services/keyboard.js'
import { hasNativeShell } from './app/viewport.js'
import { logStartup } from './services/log.js'
import { applyLayoutModeAttributes, applyLiquidGlassRootAttributes } from './services/settings.js'
import './app/theme.css'
import './app/global.css'
import './liquid-glass/liquid-glass.css'

// 尽早装上日志钩子：后面任何一步出错都能被记下来
logStartup()
// 原生壳标记：CSS 据此把 env(safe-area-inset-*) 归零，避免双重让位
if (hasNativeShell()) {
  document.documentElement.setAttribute('data-ds-native', '')
}
// 原生壳在键盘高度变化时会调 window.__dsIme
installImeHook()
setupTheme()
// 公式引擎体积较大：空闲时再预加载，避免无公式页面启动阶段抢占解析与带宽
const prefetchKatex = () => {
  try {
    void Promise.resolve(ensureKatex()).catch(() => {})
  } catch {
    // 预加载失败不影响启动，真正渲染公式时仍会按需加载
  }
}
const idle = (
  window as unknown as {
    requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number
  }
).requestIdleCallback
if (typeof idle === 'function') {
  idle(prefetchKatex, { timeout: 3000 })
} else {
  window.setTimeout(prefetchKatex, 1500)
}

const shareRender = new URLSearchParams(window.location.search).has('shareRender')
if (shareRender) {
  document.documentElement.setAttribute('data-share-render', '')
} else {
  applyLayoutModeAttributes()
  applyLiquidGlassRootAttributes()
}

const root = createRoot(document.getElementById('root') as HTMLElement)
if (shareRender) {
  // 离屏分享页仅导出长图时使用，按需加载避免把二维码等逻辑塞进主包
  void import('./components/client/ShareRenderPage.js').then(({ ShareRenderPage }) => {
    root.render(<ShareRenderPage />)
  })
} else {
  root.render(<App />)
}
