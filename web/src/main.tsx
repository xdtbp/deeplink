// 必须第一个 import：老 WebView 缺的内置方法要在任何业务模块求值之前装好
import './services/compat.js'
import './app/theme.css'
import './app/global.css'

const shareRender = new URLSearchParams(window.location.search).has('shareRender')
if (shareRender) {
  document.documentElement.setAttribute('data-share-render', '')
}

// 动态加载业务模块：旧版本数据迁移需要先于 settings / chat store 的求值完成
const boot = async () => {
  let legacyDone = false
  try {
    legacyDone = localStorage.getItem('chat-demo:legacy-web-migrated-v1') === '1'
  } catch {
    legacyDone = false
  }
  if (!shareRender && !legacyDone) {
    try {
      const { runLegacyWebMigration } = await import('./services/legacyMigration.js')
      await runLegacyWebMigration()
    } catch {
      // 迁移失败不阻塞启动
    }
  }

  const { createRoot } = await import('react-dom/client')
  if (shareRender) {
    const root = createRoot(document.getElementById('root') as HTMLElement)
    const { ShareRenderPage } = await import('./components/client/ShareRenderPage.js')
    root.render(<ShareRenderPage />)
    return
  }

  const [{ App }, { setupTheme }, { installImeHook, installKeyboardPolicy }, { installSafeAreaHook }, { logStartup }, { applyLayoutModeAttributes, applyLiquidGlassRootAttributes }] =
    await Promise.all([
      import('./app/App.js'),
      import('./app/theme.js'),
      import('./services/keyboard.js'),
      import('./services/safeArea.js'),
      import('./services/log.js'),
      import('./services/settings.js'),
    ])

  // 尽早装上日志钩子：后面任何一步出错都能被记下来
  logStartup()
  // 原生壳标记：CSS 据此把 env(safe-area-inset-*) 归零，避免双重让位
  if ((window as unknown as { AndroidApp?: unknown }).AndroidApp) {
    document.documentElement.setAttribute('data-ds-native', '')
    installSafeAreaHook()
  }
  // 原生壳在键盘高度变化时会调 window.__dsIme
  installImeHook()
  installKeyboardPolicy()
  setupTheme()
  // 公式引擎体积较大：空闲时再预加载，避免无公式页面启动阶段抢占解析与带宽
  const prefetchKatex = () => {
    try {
      void import('./services/markdown/katex.js')
        .then(({ ensureKatex }) => ensureKatex())
        .catch(() => {})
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
  applyLayoutModeAttributes()
  applyLiquidGlassRootAttributes()
  const root = createRoot(document.getElementById('root') as HTMLElement)
  root.render(<App />)
}

void boot()
