import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { effectiveChatPageMargin, useSettings } from '../services/settings.js'

/** 当前聊天页边距：手机模式用手机配置；平板模式随视口宽度与界面缩放自适应 */
export const useAdaptiveChatPageMargin = (mobileLayout: boolean): number => {
  const phoneMargin = useSettings((state) => state.chatPageMargin)
  const tabletMargin = useSettings((state) => state.tabletPageMargin)
  const uiScale = useSettings((state) => state.tabletUiScale) / 100
  const [viewportWidth, setViewportWidth] = useState(() =>
    typeof window === 'undefined' ? 1024 : window.innerWidth
  )
  useEffect(() => {
    if (mobileLayout) {
      return
    }
    const update = () => setViewportWidth(window.innerWidth)
    update()
    window.addEventListener('resize', update)
    window.addEventListener('orientationchange', update)
    return () => {
      window.removeEventListener('resize', update)
      window.removeEventListener('orientationchange', update)
    }
  }, [mobileLayout])
  return effectiveChatPageMargin(phoneMargin, tabletMargin, mobileLayout, viewportWidth, uiScale)
}

/** 桌面端模式关闭时使用移动端布局；开启时无视屏幕宽度强制桌面布局 */
export const useIsMobile = () => !useSettings((state) => state.desktopMode)

const preventPageScroll = (event: TouchEvent) => {
  if (event.touches.length !== 1) {
    return
  }
  for (
    let element = event.target instanceof Element ? event.target : null;
    element && element !== document.body;
    element = element.parentElement
  ) {
    const style = getComputedStyle(element)
    const scrollsY =
      /auto|scroll/.test(style.overflowY) && element.scrollHeight > element.clientHeight
    const scrollsX =
      /auto|scroll/.test(style.overflowX) && element.scrollWidth > element.clientWidth
    if (scrollsY || scrollsX) {
      return
    }
  }
  event.preventDefault()
}

/** 阻止移动端整页滚动，保留内部可滚动区域的滚动和双指缩放。 */
export const usePreventPageScroll = (enabled: boolean) => {
  useEffect(() => {
    // 原生壳里页面本身固定高度 + overflow hidden，不再挂非 passive 的 document touchmove；
    // 否则 WebView 会把滚动滚离合成器快路径，带来额外卡顿。
    if (!enabled || hasNativeShell()) {
      return
    }
    document.addEventListener('touchmove', preventPageScroll, { passive: false })
    return () => document.removeEventListener('touchmove', preventPageScroll)
  }, [enabled])
}

/**
 * 是否在原生壳里（Android WebView）。壳里键盘和系统栏都由 MainActivity 用内边距处理，
 * WebView 本身就会被压小，100% 高度天然等于可见高度，JS 再收窄一次只会制造残影。
 */
export const hasNativeShell = (): boolean =>
  typeof window !== 'undefined' &&
  Boolean((window as unknown as { AndroidApp?: unknown }).AndroidApp)

/**
 * 移动端兜底：仅当「键盘浮层」压住页面（视觉视口明显小于布局视口）时才收窄容器。
 *
 * 原生壳里**必须关掉**（见 `hasNativeShell`）：壳里 `setKeyboardResize(false)`
 * 时窗口不缩、视觉视口变小，这里会把 `--app-viewport-height` 写成键盘高度；
 * 一旦收起键盘时漏掉一次 resize 事件，帧就永远是矮的——底部留一条白，看起来像输入框悬在半空。
 */
export const useMobileViewport = (enabled: boolean) => {
  const frameRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const frame = frameRef.current
    if (!enabled || !frame) {
      return
    }
    const viewport = window.visualViewport
    let animationFrame = 0
    const reset = () => {
      frame.style.removeProperty('--app-viewport-height')
      frame.style.removeProperty('--app-viewport-top')
    }
    const update = () => {
      if (!viewport || viewport.scale > 1.02) {
        reset()
        return
      }
      const hidden = window.innerHeight - viewport.height
      // 小于 80px 是地址栏抖动，不是键盘
      if (hidden < 80) {
        reset()
        return
      }
      frame.style.setProperty('--app-viewport-height', `${viewport.height}px`)
      frame.style.setProperty('--app-viewport-top', `${viewport.offsetTop}px`)
    }
    const scheduleFrame = () => {
      cancelAnimationFrame(animationFrame)
      animationFrame = requestAnimationFrame(update)
    }
    const schedule = () => {
      update()
      scheduleFrame()
    }

    update()
    // 失焦 / 切后台也要复核一次：WebView 收起键盘时不一定补发 resize，
    // 漏一次就会把键盘高度留在 --app-viewport-height 里
    const recheck = () => {
      window.setTimeout(() => {
        update()
        scheduleFrame()
      }, 250)
    }
    viewport?.addEventListener('resize', schedule)
    viewport?.addEventListener('scroll', schedule)
    window.addEventListener('resize', schedule)
    window.addEventListener('orientationchange', schedule)
    window.addEventListener('focusout', recheck)
    document.addEventListener('visibilitychange', recheck)
    return () => {
      cancelAnimationFrame(animationFrame)
      viewport?.removeEventListener('resize', schedule)
      viewport?.removeEventListener('scroll', schedule)
      window.removeEventListener('resize', schedule)
      window.removeEventListener('orientationchange', schedule)
      window.removeEventListener('focusout', recheck)
      document.removeEventListener('visibilitychange', recheck)
      reset()
    }
  }, [enabled])

  return frameRef
}
