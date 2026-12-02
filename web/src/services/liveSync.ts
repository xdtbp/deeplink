import { applyRealtimeChange } from './chat/store.js'
import { log } from './log.js'
import { relayKey, syncServer, type RelayServer } from './relay.js'
import { syncWithRelay } from './relaySync.js'

/**
 * 实时同步：订阅中继的 SSE 变更流。
 *
 * 为什么不用 EventSource：它不能带自定义请求头，而中继鉴权走 `x-relay-token`。
 * 把令牌塞进 query 会落进隧道/代理日志，所以用 fetch + ReadableStream 手工解析。
 *
 * 策略：
 * - 收到事件先用元数据增量更新列表；本地没有该会话才触发一次完整同步；
 * - 断线按 1s→30s 指数退避重连，回前台立即重连；
 * - 重连成功后补一次同步，接上断线期间漏掉的变更；
 * - 不看 alwaysSync：那个开关只管「启动时是否自动全量同步」，与实时通道无关。
 */

type ChangeEvent = {
  id: string
  rev: number
  updatedAt: number
  deleted: boolean
  cursor: number
}

export type LiveSyncStatus = 'idle' | 'connecting' | 'live' | 'retrying' | 'off'

let controller: AbortController | null = null
let running = false
let retry = 0
let wasLive = false
let retryTimer: ReturnType<typeof setTimeout> | null = null
let debounceTimer: ReturnType<typeof setTimeout> | null = null
let currentServerId = ''
let visibilityBound = false
const listeners = new Set<(status: LiveSyncStatus) => void>()

const setStatus = (status: LiveSyncStatus) => {
  for (const fn of listeners) {
    try {
      fn(status)
    } catch {
      // 订阅者异常不影响连接
    }
  }
}

/** 订阅连接状态（以后要在 UI 上显示「实时同步中」可以用） */
export const onLiveSyncStatus = (fn: (status: LiveSyncStatus) => void) => {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

let syncing = false
let syncedAgain = false

/** 防抖后跑一次完整同步；同步期间再次触发只记「还需要再跑一次」 */
const scheduleSync = (delay = 300) => {
  if (debounceTimer) {
    clearTimeout(debounceTimer)
  }
  debounceTimer = setTimeout(() => {
    debounceTimer = null
    void runSync()
  }, delay)
}

const runSync = async () => {
  if (syncing) {
    syncedAgain = true
    return
  }
  syncing = true
  try {
    await syncWithRelay(currentServerId || undefined)
  } catch (error) {
    log.warn('sync', '实时同步失败', { error: String(error) })
  } finally {
    syncing = false
    if (syncedAgain) {
      syncedAgain = false
      scheduleSync(120)
    }
  }
}

/** 逐行解析 SSE：空行分隔事件，`data:` 行取 JSON */
const pump = async (res: Response) => {
  const reader = res.body?.getReader()
  if (!reader) {
    throw new Error('SSE stream has no body')
  }
  const decoder = new TextDecoder()
  let buffer = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (done) {
      return
    }
    buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n')
    let index: number
    while ((index = buffer.indexOf('\n\n')) >= 0) {
      const chunk = buffer.slice(0, index)
      buffer = buffer.slice(index + 2)
      for (const line of chunk.split('\n')) {
        if (!line.startsWith('data:')) {
          continue
        }
        try {
          const event = JSON.parse(line.slice(5).trim()) as ChangeEvent
          if (!event || typeof event.id !== 'string' || !event.id) {
            continue
          }
          const result = applyRealtimeChange(
            event.id,
            Number(event.updatedAt) || 0,
            Boolean(event.deleted)
          )
          if (result === 'unknown') {
            // 另一台设备新建的会话：本地没有正文，补一次完整同步
            log.info('sync', '收到未知会话变更，触发完整同步', { id: event.id })
            scheduleSync()
          } else {
            log.debug('sync', '实时变更已应用', { id: event.id, result })
          }
        } catch {
          // 非法 JSON 忽略，不影响后续事件
        }
      }
    }
  }
}

const connect = async (server: RelayServer) => {
  const key = relayKey(server)
  if (!key) {
    setStatus('off')
    return
  }
  const local = new AbortController()
  controller = local
  setStatus(retry > 0 ? 'retrying' : 'connecting')
  try {
    const res = await fetch(`${server.url.replace(/\/+$/, '')}/api/v1/sync/stream`, {
      headers: { 'x-relay-token': key, Accept: 'text/event-stream' },
      signal: local.signal,
    })
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`)
    }
    if (controller !== local || !running) {
      return
    }
    // 之前连上过：这次是重连，补一次同步接上断线期间漏掉的变更
    const reconnected = wasLive || retry > 0
    retry = 0
    wasLive = true
    currentServerId = server.id
    setStatus('live')
    log.info('sync', '实时同步已连接', { serverId: server.id })
    if (reconnected) {
      scheduleSync(0)
    }
    await pump(res)
    throw new Error('stream closed')
  } catch (error) {
    if (local.signal.aborted || !running) {
      return
    }
    retry += 1
    // 1s, 2s, 4s … 最多 30s
    const delay = Math.min(30_000, 1000 * 2 ** Math.min(retry - 1, 5))
    setStatus('retrying')
    log.warn('sync', '实时同步断开，准备重连', {
      attempt: retry,
      delay,
      error: String(error),
    })
    if (retryTimer) {
      clearTimeout(retryTimer)
    }
    retryTimer = setTimeout(() => {
      retryTimer = null
      if (running) {
        void connect(server)
      }
    }, delay)
  } finally {
    if (controller === local) {
      controller = null
    }
  }
}

/** 回前台立即重连：息屏/切后台后连接会被系统掐掉 */
const reconnectNow = () => {
  if (!running) {
    return
  }
  const next = syncServer()
  if (!next) {
    setStatus('off')
    return
  }
  controller?.abort()
  controller = null
  if (retryTimer) {
    clearTimeout(retryTimer)
    retryTimer = null
  }
  void connect(next)
}

/** 开始订阅实时同步；重复调用会先断开旧连接 */
export const startLiveSync = () => {
  stopLiveSync()
  const server = syncServer()
  if (!server) {
    setStatus('off')
    return
  }
  running = true
  currentServerId = server.id
  retry = 0
  wasLive = false
  if (!visibilityBound) {
    visibilityBound = true
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        reconnectNow()
      }
    })
  }
  void connect(server)
}

export const stopLiveSync = () => {
  running = false
  wasLive = false
  controller?.abort()
  controller = null
  if (retryTimer) {
    clearTimeout(retryTimer)
    retryTimer = null
  }
  if (debounceTimer) {
    clearTimeout(debounceTimer)
    debounceTimer = null
  }
  setStatus('off')
}

/** 同步服务器切换后调用：重连到新服务器 */
export const restartLiveSync = () => {
  if (running) {
    startLiveSync()
  }
}
