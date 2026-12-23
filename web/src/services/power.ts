/**
 * 生成期间的唤醒锁：安卓壳在回答流式输出时持有 PARTIAL_WAKE_LOCK，
 * 退到后台也不会因为 CPU 休眠把连接掐断。
 */

type PowerBridge = { begin?: () => void; end?: () => void }

const bridge = () => (window as unknown as { AndroidPower?: PowerBridge }).AndroidPower

let activeStreams = 0
let pageHideBound = false

const bindPageHide = () => {
  if (pageHideBound || typeof window === 'undefined') {
    return
  }
  pageHideBound = true
  window.addEventListener('pagehide', () => {
    activeStreams = 0
    try {
      bridge()?.end?.()
    } catch {
      // ignore
    }
  })
}

export const beginStreamKeepAlive = () => {
  bindPageHide()
  activeStreams += 1
  if (activeStreams !== 1) {
    return
  }
  try {
    bridge()?.begin?.()
  } catch {
    /* 浏览器里没有原生桥，忽略 */
  }
}

export const endStreamKeepAlive = () => {
  if (activeStreams <= 0) {
    return
  }
  activeStreams -= 1
  if (activeStreams !== 0) {
    return
  }
  try {
    bridge()?.end?.()
  } catch {
    /* 同上 */
  }
}
