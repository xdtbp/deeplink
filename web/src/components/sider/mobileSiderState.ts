import { create } from 'zustand'

/** 抽屉基础宽度；实际宽度会加上左侧安全区，保持内容宽度不变 */
export const SIDER_WIDTH = 300

/** 当前抽屉实际宽度（基础宽度 + left 安全区） */
export const mobileSiderWidth = (): number => {
  const sider = drawerEl?.firstElementChild as HTMLElement | null
  const width = sider ? parseFloat(getComputedStyle(sider).width) : Number.NaN
  return Number.isFinite(width) && width > 1 ? width : SIDER_WIDTH
}

/** 松手判定阈值：拉出超过 18% 即展开，手感更轻 */
export const SETTLE_RATIO = 0.18

/** 收起动画时长，与 CSS transition 保持一致 */
const ANIM_MS = 220

type MobileSiderState = {
  open: boolean
  /** 跟手拖动中的位移（px，0 为完全收起）；null 表示没有在拖动 */
  drag: number | null
  /** 手指是否正在拖动：只有这时才关掉过渡，回弹与开合要走动画 */
  dragging: boolean
  /** 正在播收起动画：这段时间主界面仍需保留 transform */
  closing: boolean
}

/**
 * 移动端侧边栏抽屉：顶栏菜单打开，点遮罩 / 切换会话 / 右滑跟手开合。
 *
 * 拖动过程中**不碰 React 状态、也不写 CSS 变量**：
 * 前者会重渲染整个聊天列表，后者挂在 <html> 上会让整棵树重算样式。
 * 这里只给「抽屉」和「主界面」两个元素写 inline transform，
 * 一次触摸只动两个 style 属性，合成器直接接管。
 */
export const useMobileSider = create<MobileSiderState>(() => ({
  open: false,
  drag: null,
  dragging: false,
  closing: false,
}))

let drawerEl: HTMLElement | null = null
let mainEl: HTMLElement | null = null
/** 拖动过程中缓存的最新位移，松手时按它判断开合 */
let liveOffset = 0
/** 收起动画结束后清理 inline 样式，别让主界面长期挂着合成层（会让文字发虚） */
let settleTimer: number | null = null
/** 合并同一帧内多次 touchmove，避免重复写样式触发多余样式计算 */
let paintRaf = 0
let pendingPaint: number | null = null
/** 上一帧已写入的样式缓存，拖动时只改变动的属性 */
let lastValue = Number.NaN
let lastAnimate: boolean | null = null
let lastProgress = Number.NaN
let lastPointerDragging: boolean | null = null

export const bindSiderElements = (parts: { drawer?: HTMLElement | null; main?: HTMLElement | null }) => {
  if ('drawer' in parts) {
    drawerEl = parts.drawer ?? null
  }
  if ('main' in parts) {
    mainEl = parts.main ?? null
  }
  lastValue = Number.NaN
  lastAnimate = null
  lastProgress = Number.NaN
  lastPointerDragging = null
}

const cancelPendingPaint = () => {
  if (paintRaf) {
    cancelAnimationFrame(paintRaf)
    paintRaf = 0
  }
  pendingPaint = null
}

const flushPendingPaint = () => {
  if (paintRaf) {
    cancelAnimationFrame(paintRaf)
    paintRaf = 0
  }
  if (pendingPaint !== null) {
    const value = pendingPaint
    pendingPaint = null
    paint(value, false)
  }
}

/** 直接写两个元素的位移；animate=false 时关掉过渡，保证跟手 */
const paint = (value: number, animate: boolean) => {
  cancelPendingPaint()
  liveOffset = value
  if (settleTimer !== null) {
    window.clearTimeout(settleTimer)
    settleTimer = null
  }
  const transition = animate ? '' : 'none'
  const valueChanged = value !== lastValue
  const animateChanged = animate !== lastAnimate
  if (drawerEl) {
    // 整个交互期间都提示合成器：避免动画中途才提升图层导致掉帧
    if (animateChanged || drawerEl.style.transition !== transition) {
      drawerEl.style.transition = transition
    }
    if (drawerEl.style.willChange !== 'transform') {
      drawerEl.style.willChange = 'transform'
    }
    const width = mobileSiderWidth()
    if (valueChanged || !drawerEl.style.transform) {
      drawerEl.style.transform = `translateX(${value - width}px)`
    }
    if (lastPointerDragging !== !animate) {
      lastPointerDragging = !animate
      if (animate) {
        delete drawerEl.dataset.dragging
      } else {
        drawerEl.dataset.dragging = 'true'
      }
    }
    // 只有液体玻璃模式会读取进度变量，普通模式下跳过，避免每帧样式重算
    if (document.documentElement.hasAttribute('data-liquid-glass')) {
      const progress = Math.min(1, Math.max(0, value / width))
      const rounded = Math.round(progress * 1000) / 1000
      if (rounded !== lastProgress) {
        lastProgress = rounded
        drawerEl.style.setProperty('--sider-p', rounded.toFixed(3))
      }
    }
  }
  if (mainEl) {
    if (animateChanged || mainEl.style.transition !== transition) {
      mainEl.style.transition = transition
    }
    if (mainEl.style.willChange !== 'transform') {
      mainEl.style.willChange = 'transform'
    }
    // 主界面跟着位移；收起结束后由上面的定时器把 inline 样式摘掉
    if (valueChanged || !mainEl.style.transform) {
      mainEl.style.transform = `translateX(${value}px)`
    }
  }
  lastValue = value
  lastAnimate = animate
  // 只有「收起」需要收尾清理：留着 transform 会让主界面长期挂在合成层上、文字发虚；
  // 打开状态下 drawer 的 inline transform 就是它的最终位置，不需要清。
  if (value === 0) {
    settleTimer = window.setTimeout(() => {
      if (liveOffset !== 0) {
        return
      }
      if (drawerEl) {
        drawerEl.style.transition = ''
        drawerEl.style.willChange = ''
        drawerEl.style.transform = ''
      }
      if (mainEl) {
        mainEl.style.transition = ''
        mainEl.style.willChange = ''
        mainEl.style.transform = ''
      }
      lastValue = Number.NaN
      lastAnimate = null
      lastProgress = Number.NaN
      lastPointerDragging = null
      settleTimer = null
    }, ANIM_MS)
  }
}

export const currentSiderOffset = () => liveOffset

export const openMobileSider = () => {
  // 打开抽屉前先清掉输入框/按钮焦点，避免真机第一次点会话只触发失焦/收起键盘而吞掉点击
  const active = document.activeElement
  if (active instanceof HTMLElement && active !== document.body) {
    active.blur()
  }
  useMobileSider.setState({ open: true, drag: null, dragging: false, closing: false })
  paint(mobileSiderWidth(), true)
}

/** 立即收起抽屉（不播动画）：界面引导切换场景时用，避免拖动整屏造成抽搐 */
export const snapMobileSiderClosed = () => {
  const { open, drag, dragging, closing } = useMobileSider.getState()
  if (!open && drag === null && !dragging && !closing && liveOffset === 0) {
    return
  }
  cancelPendingPaint()
  if (settleTimer !== null) {
    window.clearTimeout(settleTimer)
    settleTimer = null
  }
  liveOffset = 0
  useMobileSider.setState({ open: false, drag: null, dragging: false, closing: false })
  if (drawerEl) {
    drawerEl.style.transition = 'none'
    drawerEl.style.transform = `translateX(${-mobileSiderWidth()}px)`
    drawerEl.style.willChange = ''
    drawerEl.style.setProperty('--sider-p', '0')
    delete drawerEl.dataset.dragging
  }
  if (mainEl) {
    mainEl.style.transition = 'none'
    mainEl.style.transform = 'translateX(0)'
    mainEl.style.willChange = ''
  }
  lastValue = Number.NaN
  lastAnimate = null
  lastProgress = Number.NaN
  lastPointerDragging = null
  window.requestAnimationFrame(() => {
    if (liveOffset !== 0) {
      return
    }
    if (drawerEl) {
      drawerEl.style.transition = ''
      drawerEl.style.transform = ''
    }
    if (mainEl) {
      mainEl.style.transition = ''
      mainEl.style.transform = ''
    }
    lastValue = Number.NaN
    lastAnimate = null
  })
}

/** 收起抽屉：位移归零，交给 CSS 过渡播动画 */
export const closeMobileSider = () => {
  const { open, drag, dragging } = useMobileSider.getState()
  // 已经收起且位移就是 0 才跳过；否则必须写回 0，
  // 不然「拖一半没到阈值松手」会把抽屉留在半路
  if (!open && drag === null && !dragging && liveOffset === 0) {
    return
  }
  useMobileSider.setState({ open: false, drag: null, dragging: false, closing: true })
  paint(0, true)
  window.setTimeout(() => {
    if (!useMobileSider.getState().open) {
      useMobileSider.setState({ closing: false })
    }
  }, ANIM_MS)
}

/** 手指开始横向拖动：只切一次状态，避免每帧渲染 */
export const beginSiderDrag = () => {
  useMobileSider.setState({ dragging: true, closing: false })
}

/** 拖动中：只写两个元素的 transform，同一帧内合并多次事件 */
export const applySiderDrag = (value: number) => {
  const next = Math.min(mobileSiderWidth(), Math.max(0, value))
  liveOffset = next
  pendingPaint = next
  if (!paintRaf) {
    paintRaf = requestAnimationFrame(() => {
      paintRaf = 0
      if (pendingPaint === null) {
        return
      }
      const current = pendingPaint
      pendingPaint = null
      paint(current, false)
    })
  }
}

/** 拖动结束：恢复过渡，按阈值收口 */
export const endSiderDrag = (nextOpen: boolean) => {
  flushPendingPaint()
  useMobileSider.setState({ drag: null, dragging: false })
  if (nextOpen) {
    openMobileSider()
  } else {
    closeMobileSider()
  }
}
