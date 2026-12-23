type NativeAppBridge = {
  setKeyboardResize?: (enabled: boolean) => void
}

const bridge = (): NativeAppBridge | undefined =>
  (window as unknown as { AndroidApp?: NativeAppBridge }).AndroidApp

/**
 * 切换输入法对窗口的影响。侧边栏搜索聚焦时设为 false（键盘覆盖、不挤压窗口），
 * 失焦或抽屉关闭时恢复 true。网页版没有对应能力，静默忽略。
 */
export const setKeyboardResize = (enabled: boolean) => {
  try {
    bridge()?.setKeyboardResize?.(enabled)
  } catch {
    // 桥接异常不影响正常输入
  }
}

/* ------------------------------------------------------- 键盘高度与可见性 */

/**
 * 原生壳在 IME 高度变化时调用 `window.__dsIme(cssPx)`。
 * 客户端只有这一处知道「键盘是不是弹起来了」——原生用 WebView 内边距收缩视口，
 * CSS 里没有可靠的判断依据。手势拦截和布局补偿都用这个信号。
 */
let imeHeight = 0

const publish = (height: number) => {
  imeHeight = height
  document.documentElement.style.setProperty('--ds-ime', `${height}px`)
  if (height > 0) {
    document.documentElement.setAttribute('data-ds-ime', '')
  } else {
    document.documentElement.removeAttribute('data-ds-ime')
  }
}

/**
 * 键盘是否真的弹起。
 * 原生壳靠 `__dsIme`；纯 Web 环境没有这个回调，退回视觉视口差值兜底。
 */
export const keyboardVisible = (): boolean => {
  if (imeHeight > 0) {
    return true
  }
  const viewport = window.visualViewport
  if (!viewport) {
    return false
  }
  return window.innerHeight - viewport.height > 120
}

/** 由 main.tsx 调用一次：把原生回调接上 */
export const installImeHook = () => {
  ;(window as unknown as { __dsIme?: (px: number) => void }).__dsIme = (px: number) => {
    const height = Number(px)
    publish(Number.isFinite(height) && height > 0 ? height : 0)
  }
}

const TEXT_INPUT_TYPES = new Set(['text', 'search', 'email', 'password', 'url', 'tel', 'number'])

const isChatComposerElement = (element: Element | null): boolean =>
  Boolean(element && element.closest('[data-ds-chat-input]'))

const isTextEntryElement = (element: Element | null): boolean => {
  if (!(element instanceof HTMLElement)) {
    return false
  }
  if (element.isContentEditable) {
    return true
  }
  if (element.tagName === 'TEXTAREA') {
    return true
  }
  if (element.tagName === 'INPUT') {
    const type = (element.getAttribute('type') || 'text').toLowerCase()
    return TEXT_INPUT_TYPES.has(type)
  }
  return false
}

/**
 * 键盘抬高策略：只有对话输入框聚焦时让原生窗口收缩（把输入框顶到键盘上方）；
 * 搜索、设置等其它输入框聚焦时改为键盘覆盖窗口，页面不被整屏顶起。
 */
export const installKeyboardPolicy = () => {
  let timer = 0
  const apply = () => {
    timer = 0
    const active = document.activeElement
    if (isChatComposerElement(active)) {
      setKeyboardResize(true)
      return
    }
    if (isTextEntryElement(active)) {
      setKeyboardResize(false)
      return
    }
    setKeyboardResize(true)
  }
  const schedule = () => {
    if (timer) {
      window.clearTimeout(timer)
    }
    timer = window.setTimeout(apply, 0)
  }
  document.addEventListener('focusin', schedule, true)
  document.addEventListener('focusout', schedule, true)
  apply()
}
