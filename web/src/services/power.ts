/**
 * 后台任务保活：回答流式输出、附件上传/下载期间，安卓壳持有 CPU 唤醒锁并启动
 * 前台服务通知，退到后台后仍保持连接与任务完成；全部任务结束后释放。
 */

type PowerBridge = {
  begin?: (reason?: string) => void
  end?: () => void
  stopAll?: () => void
}

const bridge = () => (window as unknown as { AndroidPower?: PowerBridge }).AndroidPower

export type KeepAliveReason = 'chat' | 'upload' | 'download'

let activeTasks = 0
let pageHideBound = false

const bindPageHide = () => {
  if (pageHideBound || typeof window === 'undefined') {
    return
  }
  pageHideBound = true
  window.addEventListener('pagehide', () => {
    activeTasks = 0
    try {
      const api = bridge()
      if (api?.stopAll) {
        api.stopAll()
      } else {
        api?.end?.()
      }
    } catch {
      // ignore
    }
  })
}

export const beginKeepAlive = (reason: KeepAliveReason = 'chat') => {
  bindPageHide()
  activeTasks += 1
  if (activeTasks !== 1) {
    return
  }
  try {
    bridge()?.begin?.(reason)
  } catch {
    /* 浏览器里没有原生桥，忽略 */
  }
}

export const endKeepAlive = () => {
  if (activeTasks <= 0) {
    return
  }
  activeTasks -= 1
  if (activeTasks !== 0) {
    return
  }
  try {
    bridge()?.end?.()
  } catch {
    /* 同上 */
  }
}

export const beginStreamKeepAlive = () => beginKeepAlive('chat')

export const endStreamKeepAlive = endKeepAlive
