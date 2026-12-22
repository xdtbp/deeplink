/**
 * 文本选择守卫：
 * - 选区限制在单条消息内：临时把消息标成编辑宿主，让原生选择柄在消息边界停住
 * - 侧边栏、用量弹窗、设置界面禁止框选（输入控件放行）
 * - 选择柄、选区、原生复制菜单全部交给系统 WebView 处理，不接管拖动与滚动
 */
export const installMessageSelection = (): (() => void) => {
  let clearTimer = 0
  let touchActive = false

  const messageOf = (node: Node | null): HTMLElement | null => {
    const element = node instanceof Element ? node : node?.parentElement ?? null
    return element?.closest<HTMLElement>('[data-message-id]') ?? null
  }

  const fieldOf = (node: Node | null): Element | null => {
    const element = node instanceof Element ? node : node?.parentElement ?? null
    return (
      element?.closest(
        'input, textarea, select, [contenteditable="true"], [contenteditable=""], [data-ds-selectable]'
      ) ?? null
    )
  }

  const clearSelecting = () => {
    document.querySelectorAll<HTMLElement>('[data-ds-selecting]').forEach((el) => {
      el.removeAttribute('data-ds-selecting')
    })
  }

  const markSelecting = (message: HTMLElement) => {
    document.querySelectorAll<HTMLElement>('[data-ds-selecting]').forEach((el) => {
      if (el !== message) {
        el.removeAttribute('data-ds-selecting')
      }
    })
    if (!message.hasAttribute('data-ds-selecting')) {
      message.setAttribute('data-ds-selecting', '')
    }
  }

  const onSelectionChange = () => {
    const selection = window.getSelection()
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
      if (touchActive) {
        if (clearTimer) {
          window.clearTimeout(clearTimer)
          clearTimer = 0
        }
        clearSelecting()
        return
      }
      if (!clearTimer) {
        // 拖动选择柄瞬间可能短暂收成光标；延迟清理，避免中途撤掉编辑宿主
        clearTimer = window.setTimeout(() => {
          clearTimer = 0
          const current = window.getSelection()
          if (!current || current.rangeCount === 0 || current.isCollapsed) {
            clearSelecting()
          }
        }, 260)
      }
      return
    }
    if (clearTimer) {
      window.clearTimeout(clearTimer)
      clearTimer = 0
    }
    const range = selection.getRangeAt(0)
    if (fieldOf(range.startContainer) || fieldOf(range.endContainer)) {
      clearSelecting()
      return
    }
    const scope = document.querySelector('[data-ds-selection-scope]')
    const start = messageOf(range.startContainer)
    const end = messageOf(range.endContainer)
    if (
      start &&
      end === start &&
      scope &&
      scope.contains(range.startContainer) &&
      scope.contains(range.endContainer)
    ) {
      markSelecting(start)
    } else {
      clearSelecting()
    }
  }

  const onTouchStart = () => {
    touchActive = true
    const selection = window.getSelection()
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
      if (clearTimer) {
        window.clearTimeout(clearTimer)
        clearTimer = 0
      }
      clearSelecting()
    }
  }

  const onTouchEnd = () => {
    touchActive = false
  }

  const blockNoSelectStart = (event: Event) => {
    const target = event.target instanceof Element ? event.target : null
    if (
      target?.closest('[data-ds-no-select]') &&
      !target.closest(
        'input, textarea, select, [contenteditable="true"], [contenteditable=""], [data-ds-selectable]'
      )
    ) {
      event.preventDefault()
    }
  }

  const blockEdit = (event: Event) => {
    const target = event.target instanceof Element ? event.target : null
    if (target?.closest('[data-ds-selecting]')) {
      event.preventDefault()
    }
  }

  document.addEventListener('selectionchange', onSelectionChange)
  document.addEventListener('touchstart', onTouchStart, { capture: true, passive: true })
  document.addEventListener('touchend', onTouchEnd, { capture: true, passive: true })
  document.addEventListener('touchcancel', onTouchEnd, { capture: true, passive: true })
  document.addEventListener('selectstart', blockNoSelectStart, true)
  document.addEventListener('beforeinput', blockEdit, true)
  document.addEventListener('paste', blockEdit, true)
  document.addEventListener('cut', blockEdit, true)
  document.addEventListener('drop', blockEdit, true)

  return () => {
    if (clearTimer) {
      window.clearTimeout(clearTimer)
    }
    clearSelecting()
    document.removeEventListener('selectionchange', onSelectionChange)
    document.removeEventListener('touchstart', onTouchStart, true)
    document.removeEventListener('touchend', onTouchEnd, true)
    document.removeEventListener('touchcancel', onTouchEnd, true)
    document.removeEventListener('selectstart', blockNoSelectStart, true)
    document.removeEventListener('beforeinput', blockEdit, true)
    document.removeEventListener('paste', blockEdit, true)
    document.removeEventListener('cut', blockEdit, true)
    document.removeEventListener('drop', blockEdit, true)
  }
}
