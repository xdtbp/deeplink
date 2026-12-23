import { translate } from '../i18n/index.js'
import { syncServer, testRelay, useRelay } from './relay.js'

/**
 * 中继连接性检查：启动时一次，之后每 10 秒一次。
 * 只更新服务器状态，不弹提示、不阻塞界面。
 */
let started = false
let running = false

const check = async () => {
  if (running) {
    return
  }
  const server = syncServer()
  if (!server) {
    return
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    useRelay.getState().patchServer(server.id, {
      lastStatus: 'error',
      lastError: translate('relayNetworkUnavailable'),
      lastCheckedAt: Date.now(),
    })
    return
  }
  running = true
  try {
    const result = await testRelay(server)
    useRelay.getState().patchServer(server.id, {
      lastStatus: result.ok ? 'ok' : 'error',
      lastError: result.ok ? '' : result.message,
      lastCheckedAt: Date.now(),
    })
  } catch (error) {
    useRelay.getState().patchServer(server.id, {
      lastStatus: 'error',
      lastError: error instanceof Error ? error.message : String(error),
      lastCheckedAt: Date.now(),
    })
  } finally {
    running = false
  }
}

export const startRelayHealthCheck = () => {
  if (started) {
    return
  }
  started = true
  void check()
  window.setInterval(check, 10_000)
  window.addEventListener('online', () => void check())
  window.addEventListener('offline', () => {
    const server = syncServer()
    if (server) {
      useRelay.getState().patchServer(server.id, {
        lastStatus: 'error',
        lastError: translate('relayNetworkUnavailable'),
        lastCheckedAt: Date.now(),
      })
    }
  })
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      void check()
    }
  })
  useRelay.subscribe((state, previous) => {
    if (state.syncServerId !== previous.syncServerId) {
      void check()
    }
  })
}
