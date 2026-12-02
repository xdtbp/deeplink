import { create } from 'zustand'
import { createId } from '../../utils/id.js'
import { refreshBalances } from '../balanceRefresh.js'
import { ApiError, streamMessage, type StreamControl } from '../api/client.js'
import { beginStreamKeepAlive, endStreamKeepAlive } from '../power.js'
import type { ChatModel, CreateMessageRequest } from '../api/types.js'
import { extractFileIds, getFileErrorCode, isRetryableApiError } from '../api/errors.js'
import {
  cancelUpload,
  describeUploadError,
  getArchivedStorageId,
  uploadAttachment,
  useUploads,
} from '../attachments.js'
import { log, logError } from '../log.js'
import { useSettings } from '../settings.js'
import { appendBranch, getVisibleMessages, normalizeSession, selectVersion } from './branches.js'
import * as db from './db.js'
import {
  clearAllDrafts,
  clearDraft,
  clearSentDraft,
  getDraft,
  prepareDraftMessage,
} from './drafts.js'
import { createLatestReminder } from './latestReminder.js'
import { usePendingDelete } from './pendingDelete.js'
import { normalizeUrl, syncServer, useRelay } from '../relay.js'
import { resolveStorageUrl } from '../relayFiles.js'
import { coerceRemoteSession } from './coerceRemote.js'
import {
  fetchExportPage,
  fetchRemoteIndex,
  fetchRemoteSession,
  recordRemoteRev,
  reportSessionDelete,
  reportSessionPin,
} from '../syncStore.js'
import {
  applyEvent,
  canContinueReply,
  getContextRounds,
  settleReply,
  toRequestMessages,
} from './reply.js'
import {
  toSessionSummary,
  type AssistantMessage,
  type FileAttachment,
  type Message,
  type Session,
  type SessionSummary,
  type UserMessage,
} from './types.js'

/** 用首句提问兜底出会话标题：去掉换行和多余空白，超长截断 */
const derivedTitle = (text: string): string => {
  const line = text
    .replace(/\s+/g, ' ')
    .trim()
  if (!line) {
    return ''
  }
  return line.length > 24 ? `${line.slice(0, 24)}…` : line
}

/** deepseek-flash 同时支持深度思考与图片输入 */
/** 当前选中的官方模型：设置里切换后新建的回复都用它 */
const currentModel = (): ChatModel => useSettings.getState().model
/** 所有生成请求统一携带的助手身份说明 */
const SYSTEM_PROMPT = '该助手为DeepSeek，由深度求索公司创造。'
/** 保留最近打开的详情；当前会话、生成中及尚未成功保存的会话不淘汰。 */
const SESSION_CACHE_LIMIT = 5
/** 安全审核固定开启，所有请求都走扩展模式 */
const SAFETY_CHECK = { level: 'high' } as const
/** 服务端判定 file_id 失效后，重新补传并重发的最多次数（不含首次请求） */
const FILE_RETRY_LIMIT = 2
/** 同一轮流式回答最多续推几次（断线重连，不重发请求） */
const STREAM_RESUME_LIMIT = 3

/** 续推用的流 id：8–64 位 [A-Za-z0-9_-] */
const makeStreamId = (): string => {
  try {
    return crypto.randomUUID().replace(/-/g, '').slice(0, 32)
  } catch {
    return Math.random().toString(36).slice(2) + Date.now().toString(36)
  }
}
/** 退避基数，第 n 次重试等待 2^n 倍；连续失败达到上限就放弃，把原始报错展示出来 */
const FILE_RETRY_BASE_DELAY = 1000

/** 阅读链接始终开启，智能搜索开关控制是否另行声明搜索工具（含边想边搜）。 */
const serverTools = (search: boolean): CreateMessageRequest['tools'] => {
  const tools: CreateMessageRequest['tools'] = [
    { type: 'deepseek_read_url', name: 'deepseek_read_url' },
  ]
  if (search) {
    tools.push({ type: 'deepseek_web_search', name: 'deepseek_web_search' })
  }
  return tools
}

/** 允许自动补标题的请求；手动重命名后取消本轮标题写入，包含主动清空标题的情况。 */
const titleRequests = new Set<AbortController>()

type ChatState = {
  ready: boolean
  initError: boolean
  /** 历史导入或全部删除期间锁定交互，提交成功前仍展示原有记录。 */
  importingHistory: boolean
  /** 仅列表元数据，按 updatedAt 降序；流式消息更新不会改变此数组。 */
  sessions: SessionSummary[]
  sessionCache: Record<string, Session>
  sessionLoadErrors: Record<string, boolean>
  sessionSaveErrors: Record<string, boolean>
  /** null 表示新对话（欢迎页） */
  activeId: string | null
  /** 正在生成回复的会话 */
  streaming: Record<string, AbortController>
}

export const useChatStore = create<ChatState>(() => ({
  ready: false,
  initError: false,
  importingHistory: false,
  sessions: [],
  sessionCache: {},
  sessionLoadErrors: {},
  sessionSaveErrors: {},
  activeId: null,
  streaming: {},
}))

const { getState: get, setState: set } = useChatStore

const sortSessions = (sessions: SessionSummary[]) =>
  [...sessions].sort((a, b) => {
    const pinDiff = Number(b.pinned === true) - Number(a.pinned === true)
    return pinDiff !== 0 ? pinDiff : b.updatedAt - a.updatedAt
  })

const getSession = (id: string) => {
  const cache = get().sessionCache
  return Object.hasOwn(cache, id) ? cache[id] : undefined
}

const getStreamController = (id: string) => {
  const streams = get().streaming
  return Object.hasOwn(streams, id) ? streams[id] : undefined
}

const sameSummary = (a: SessionSummary, b: SessionSummary) =>
  a.title === b.title &&
  a.createdAt === b.createdAt &&
  a.updatedAt === b.updatedAt &&
  a.pinned === b.pinned

const sessionAccess = new Map<string, number>()
const unsavedSessions = new Set<string>()
/** 保存失败时保留原件，重试成功后才释放。 */
const pendingFiles = new Map<string, db.StoredFile[]>()
const deletingSessions = new Set<string>()
const deletionTasks = new Set<Promise<boolean>>()
/** 实时事件可能连着来，单个会话的正文刷新做短防抖 */
const refreshTimers = new Map<string, number>()
const streamFlushes = new Map<string, () => void>()
let accessSequence = 0
let historyEpoch = 0
let initTask: Promise<void> | undefined
const sessionLoads = new Map<string, { promise: Promise<void> }>()

const touchSession = (id: string) => sessionAccess.set(id, ++accessSequence)

const trimSessionCache = () => {
  const state = get()
  const ids = Object.keys(state.sessionCache)
  if (ids.length <= SESSION_CACHE_LIMIT) {
    return
  }
  const removable = ids
    .filter(
      (id) =>
        id !== state.activeId &&
        !Object.hasOwn(state.streaming, id) &&
        !unsavedSessions.has(id) &&
        !deletingSessions.has(id)
    )
    .sort((a, b) => (sessionAccess.get(a) ?? 0) - (sessionAccess.get(b) ?? 0))
  const evicted = new Set(removable.slice(0, ids.length - SESSION_CACHE_LIMIT))
  for (const id of evicted) {
    sessionAccess.delete(id)
  }
  if (evicted.size > 0) {
    set({
      sessionCache: Object.fromEntries(
        Object.entries(state.sessionCache).filter(([id]) => !evicted.has(id))
      ),
    })
  }
}

const updateSession = (id: string, update: (session: Session) => Session) =>
  set((state) => {
    const previous = Object.hasOwn(state.sessionCache, id) ? state.sessionCache[id] : undefined
    if (!previous) {
      return state
    }
    const session = update(previous)
    if (session === previous) {
      return state
    }
    return {
      sessionCache: { ...state.sessionCache, [id]: session },
      sessions: sameSummary(previous, session)
        ? state.sessions
        : sortSessions(
            state.sessions.map((summary) =>
              summary.id === id ? toSessionSummary(session) : summary
            )
          ),
    }
  })

const updateReply = (sessionId: string, reply: AssistantMessage) =>
  updateSession(sessionId, (session) => ({
    ...session,
    messages: session.messages.map((message) =>
      message.id === reply.id
        ? { ...reply, parentId: message.parentId, selectedChildId: message.selectedChildId }
        : message
    ),
  }))

const persist = (sessionId: string) => {
  const session = getSession(sessionId)
  if (session) {
    unsavedSessions.add(sessionId)
    if (deletingSessions.has(sessionId)) {
      return
    }
    const epoch = historyEpoch
    const files = pendingFiles.get(sessionId)
    void db
      .saveSession(session, files)
      .then(() => {
        if (epoch !== historyEpoch || !getSession(sessionId)) {
          return
        }
        if (pendingFiles.get(sessionId) === files) {
          pendingFiles.delete(sessionId)
        }
        if (getSession(sessionId) === session) {
          unsavedSessions.delete(sessionId)
          set((state) => ({
            sessionSaveErrors: Object.fromEntries(
              Object.entries(state.sessionSaveErrors).filter(([id]) => id !== sessionId)
            ),
          }))
          trimSessionCache()
        }
      })
      .catch((error: unknown) => {
        db.reportStorageError('save session')(error)
        if (epoch === historyEpoch && getSession(sessionId)) {
          set((state) => ({
            sessionSaveErrors: { ...state.sessionSaveErrors, [sessionId]: true },
          }))
        }
      })
  }
}

/**
 * 中继同步入口：把远端较新的会话写进本地，并移除远端已删除的。
 *
 * 正在生成的会话跳过，避免流式写入把远端内容顶掉。
 */
export const applyRemoteSessions = async (
  incoming: Session[],
  removedIds: string[]
): Promise<void> => {
  if (get().importingHistory) {
    return
  }
  const epoch = historyEpoch
  for (const session of incoming) {
    if (getStreamController(session.id)) {
      continue
    }
    await db.saveSession(session)
    if (epoch !== historyEpoch) {
      return
    }
    // 服务端会话 payload 不一定带 pinned，保留列表里已有的置顶状态
    const current = get().sessions.find((item) => item.id === session.id)
    const summary = { ...toSessionSummary(session), pinned: session.pinned ?? current?.pinned }
    set((state) => {
      const exists = state.sessions.some((item) => item.id === session.id)
      const sessions = exists
        ? state.sessions.map((item) => (item.id === session.id ? summary : item))
        : [summary, ...state.sessions]
      return {
        sessions: sortSessions(sessions),
        sessionCache: { ...state.sessionCache, [session.id]: session },
      }
    })
  }
  for (const id of removedIds) {
    if (getStreamController(id)) {
      continue
    }
    await db.deleteSession(id)
    set((state) => {
      const cache = { ...state.sessionCache }
      Reflect.deleteProperty(cache, id)
      return {
        sessions: state.sessions.filter((item) => item.id !== id),
        sessionCache: cache,
        activeId: state.activeId === id ? null : state.activeId,
      }
    })
  }
  trimSessionCache()
}

export const retrySaveSessions = () => {
  if (!get().importingHistory) {
    unsavedSessions.forEach(persist)
  }
}

/** 离开前先合并尚未绘制的增量；隐藏期间浏览器可能暂停动画帧。 */
export const bindChatPersistence = () => {
  const save = () => {
    if (get().importingHistory) {
      return
    }
    for (const [id, flush] of streamFlushes) {
      flush()
      persist(id)
    }
    for (const id of unsavedSessions) {
      if (!streamFlushes.has(id)) {
        persist(id)
      }
    }
  }
  const onVisibilityChange = () => {
    if (document.visibilityState === 'hidden') {
      save()
    }
  }
  document.addEventListener('visibilitychange', onVisibilityChange)
  window.addEventListener('pagehide', save)
  return () => {
    document.removeEventListener('visibilitychange', onVisibilityChange)
    window.removeEventListener('pagehide', save)
  }
}

/** 按当前开关创建回复：深度思考对应 thinking，智能搜索控制 deepseek_web_search。 */
const createReply = (): AssistantMessage => {
  const { thinking, search } = useSettings.getState()
  return {
    id: createId(),
    role: 'assistant',
    createdAt: Date.now(),
    model: currentModel(),
    thinking,
    search,
    prefix: true,
    status: 'pending',
    blocks: [],
  }
}

/** 仍在生成中的回复（页面关闭或导出时未结束）按「已停止」处理 */
const settleInterrupted = (session: Session): Session => {
  if (
    !session.messages.some(
      (m) => m.role === 'assistant' && (m.status === 'pending' || m.status === 'streaming')
    )
  ) {
    return session
  }
  return {
    ...session,
    messages: session.messages.map((m) =>
      m.role === 'assistant' && (m.status === 'pending' || m.status === 'streaming')
        ? settleReply(m, 'stopped', session.updatedAt)
        : m
    ),
  }
}

/** 旧版把置顶存在 localStorage；升到服务端 pinned 后一次性迁进会话摘要 */
const LEGACY_PIN_KEY = 'chat-demo:pinned-sessions'
const readLegacyPins = (): string[] => {
  try {
    const raw = localStorage.getItem(LEGACY_PIN_KEY)
    if (!raw) {
      return []
    }
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed)
      ? parsed.filter((id): id is string => typeof id === 'string' && id.length > 0)
      : []
  } catch {
    return []
  }
}

export const initChat = (): Promise<void> => {
  if (get().ready) {
    return Promise.resolve()
  }
  if (initTask) {
    return initTask
  }
  const epoch = historyEpoch
  set({ initError: false })
  initTask = (async () => {
    const started = Date.now()
    log.info('chat', '读取本地会话列表')
    try {
      let summaries = await db.loadSessionSummaries()
      if (epoch === historyEpoch) {
        const legacyPins = readLegacyPins()
        if (legacyPins.length > 0) {
          const pinned = new Set(legacyPins)
          summaries = summaries.map((item) =>
            pinned.has(item.id) ? { ...item, pinned: true } : item
          )
          await db.setSessionsPinned(legacyPins, true).catch(db.reportStorageError('migrate pins'))
          if (epoch !== historyEpoch) {
            return
          }
          try {
            localStorage.removeItem(LEGACY_PIN_KEY)
          } catch {
            // 存储不可用时忽略，下次启动会再迁一次（幂等）
          }
        }
        set({ ready: true, sessions: sortSessions(summaries) })
        log.info('chat', '会话列表就绪', { count: summaries.length, ms: Date.now() - started })
      }
    } catch (error) {
      if (epoch === historyEpoch) {
        set({ initError: true })
        logError('chat', '读取本地会话失败', error)
        db.reportStorageError('read local sessions')(error)
      }
    } finally {
      if (epoch === historyEpoch) {
        initTask = undefined
      }
    }
  })()
  return initTask
}

/** 同一会话合并并发读取；切换只改变 activeId，旧请求不会把界面切回去。 */
const ensureSessionLoaded = (id: string): Promise<void> => {
  const summary = get().sessions.find((session) => session.id === id)
  const cached = getSession(id)
  // 服务器优先模式：每次点开都拉一次正文，避免本地缓存旧内容（微信这类多设备场景）
  const serverMode = useRelay.getState().serverMode
  // 摘要比缓存新（索引刚更新过）时不能直接返回旧正文
  if (!serverMode && cached && (!summary || cached.updatedAt >= summary.updatedAt)) {
    return Promise.resolve()
  }
  const pending = sessionLoads.get(id)
  if (pending) {
    return pending.promise
  }
  const epoch = historyEpoch
  set((state) => ({ sessionLoadErrors: { ...state.sessionLoadErrors, [id]: false } }))
  const load = { promise: Promise.resolve() }
  sessionLoads.set(id, load)
  load.promise = (async () => {
    try {
      let stored = await db.loadSession(id)
      // 旧版本从服务器拉回的会话缺少消息 id，normalizeSession 会把 rootMessageId 算成 null，
      // 结果 getVisibleMessages 返回空、整段对话看不见。优先重拉，服务端不可用就本地补齐。
      const broken = !!stored && stored.messages.some((message) => !message.id)
      // 本地正文比索引旧：服务器优先模式下正文只在点开时拉，必须在这里补一次
      const stale = !!stored && !!summary && stored.updatedAt < summary.updatedAt
      if (!stored || broken || stale || serverMode) {
        const remote = await fetchRemoteSession(id)
        if (remote) {
          stored = remote
          await db.saveSession(remote)
        } else if (stored) {
          stored = {
            ...stored,
            rootMessageId: undefined,
            messages: stored.messages.map((message, index) => ({
              ...message,
              id: message.id || `${id}:${index}`,
            })),
          }
        }
      }
      if (epoch !== historyEpoch || sessionLoads.get(id) !== load) {
        return
      }
      const latest = get().sessions.find((session) => session.id === id)
      if (!latest) {
        return
      }
      if (!stored) {
        throw new Error(`Session ${id} is missing from local storage`)
      }
      const settled = settleInterrupted(normalizeSession(stored))
      // 读取期间可能已在列表重命名，保留最新元数据，不能让旧读取覆盖它。
      const session = sameSummary(settled, latest) ? settled : { ...settled, ...latest }
      touchSession(id)
      set((state) => ({ sessionCache: { ...state.sessionCache, [id]: session } }))
      if (session !== stored) {
        persist(id)
      }
      trimSessionCache()
    } catch (error) {
      if (epoch === historyEpoch && sessionLoads.get(id) === load) {
        set((state) => ({ sessionLoadErrors: { ...state.sessionLoadErrors, [id]: true } }))
        db.reportStorageError('read session')(error)
      }
    } finally {
      if (sessionLoads.get(id) === load) {
        sessionLoads.delete(id)
      }
    }
  })()
  return load.promise
}

/** 等所有回复的收尾（落盘）完成 */
const waitForIdle = (sessionId?: string) =>
  new Promise<void>((resolve) => {
    const isIdle = (state: ChatState) =>
      sessionId === undefined
        ? Object.keys(state.streaming).length === 0
        : !Object.hasOwn(state.streaming, sessionId)
    if (isIdle(get())) {
      resolve()
      return
    }
    const unsubscribe = useChatStore.subscribe((state) => {
      if (isIdle(state)) {
        unsubscribe()
        resolve()
      }
    })
  })

/**
 * 替换历史对话：先写入暂存，成功后原子替换旧记录；写入为空即删除全部会话与附件。
 * 期间停止生成并禁止修改会话；失败时清除暂存，保留原有记录。
 */
export const replaceHistory = async (write: () => Promise<void>): Promise<number> => {
  if (get().importingHistory) {
    throw new Error('History replacement is already in progress')
  }
  set({ importingHistory: true })
  try {
    for (const controller of Object.values(get().streaming)) {
      controller.abort()
    }
    // 已开始的单条删除先同步到内存，避免本次替换失败后列表残留已被删除的记录。
    await Promise.all(deletionTasks)
    historyEpoch += 1
    initTask = undefined
    sessionLoads.clear()
    await waitForIdle()
    await db.clearStaging()
    let summaries: SessionSummary[]
    try {
      await write()
      summaries = await db.commitStaging()
    } catch (error) {
      await db.clearStaging().catch(db.reportStorageError('clear unfinished history replacement'))
      throw error
    }
    sessionAccess.clear()
    unsavedSessions.clear()
    pendingFiles.clear()
    clearAllDrafts()
    set({
      ready: true,
      initError: false,
      sessions: sortSessions(summaries),
      sessionCache: {},
      sessionLoadErrors: {},
      sessionSaveErrors: {},
      activeId: null,
    })
    return summaries.length
  } finally {
    set({ importingHistory: false })
    retrySaveSessions()
    const { activeId, ready } = get()
    // 替换失败时恢复被取消的详情读取，原有记录继续可用。
    if (activeId !== null) {
      void ensureSessionLoaded(activeId)
    } else if (!ready) {
      void initChat()
    }
  }
}

export const newChat = () => {
  if (!get().importingHistory) {
    log.info('chat', '新建对话')
    set({ activeId: null })
    trimSessionCache()
  }
}

export const selectSession = (id: string) => {
  if (!get().importingHistory && get().sessions.some((session) => session.id === id)) {
    log.info('chat', '切换会话', { sessionId: id })
    touchSession(id)
    set({ activeId: id })
    void ensureSessionLoaded(id)
    trimSessionCache()
  }
}

export const renameSession = (id: string, title: string) => {
  if (get().importingHistory || deletingSessions.has(id)) {
    return
  }
  const controller = getStreamController(id)
  if (controller) {
    titleRequests.delete(controller)
  }
  if (getSession(id)) {
    updateSession(id, (session) => ({ ...session, title }))
    persist(id)
  } else {
    set((state) => ({
      sessions: state.sessions.map((session) =>
        session.id === id ? { ...session, title } : session
      ),
    }))
    void db.renameSession(id, title).catch(db.reportStorageError('rename session'))
  }
}

/**
 * 置顶 / 取消置顶：本地立即生效并落盘，再上报服务器。
 * 不等网络：断网时仍然能置顶；上报失败只记日志，下次同步再对齐。
 */
export const setSessionsPinned = (ids: string[], pinned: boolean) => {
  if (ids.length === 0 || get().importingHistory) {
    return
  }
  const target = new Set(ids)
  set((state) => {
    let changed = false
    const sessions = state.sessions.map((session) => {
      if (!target.has(session.id) || (session.pinned === true) === pinned) {
        return session
      }
      changed = true
      return { ...session, pinned }
    })
    if (!changed) {
      return state
    }
    const cache = { ...state.sessionCache }
    for (const id of ids) {
      const session = cache[id]
      if (session && (session.pinned === true) !== pinned) {
        cache[id] = { ...session, pinned }
      }
    }
    return { sessions: sortSessions(sessions), sessionCache: cache }
  })
  void db.setSessionsPinned(ids, pinned).catch(db.reportStorageError('pin sessions'))
  void Promise.all(ids.map((id) => reportSessionPin(id, pinned)))
}

export const toggleSessionPinned = (id: string) => {
  const session = get().sessions.find((item) => item.id === id)
  if (session) {
    setSessionsPinned([id], session.pinned !== true)
  }
}

/**
 * 只合并摘要（服务器优先模式）：不下载正文、不写 db。
 * 本地已有会话保留自己的标题（用户可能改过名），远端只更新时间。
 */
export const applyRemoteIndex = async (
  incoming: SessionSummary[],
  removedIds: string[]
): Promise<void> => {
  if (get().importingHistory) {
    return
  }
  const epoch = historyEpoch
  const state = get()
  const drop = new Set(removedIds)
  const next =
    removedIds.length > 0
      ? state.sessions.filter((item) => !drop.has(item.id))
      : state.sessions.slice()
  // 用 Map 定位，避免 1471 条逐个 findIndex（O(n²)）
  const positions = new Map<string, number>()
  next.forEach((item, index) => positions.set(item.id, index))
  let changed = removedIds.length
  let activeChanged = false
  for (const summary of incoming) {
    const at = positions.get(summary.id)
    if (at !== undefined) {
      const current = next[at]
      const title = current.title || summary.title
      // 关键：取较新时间。原来无条件用服务端时间覆盖，本地刚发完消息的会话会被拽回旧位置，
      // 而且随后 push 上去的也是旧时间，形成死循环。
      const updatedAt = Math.max(current.updatedAt || 0, summary.updatedAt || 0)
      // 服务端没返回 pinned（旧版）时保留本地值
      const pinned = summary.pinned ?? current.pinned
      // 内容没变就保留原对象引用，让 SessionItem 的 memo 继续生效
      if (current.updatedAt === updatedAt && current.title === title && current.pinned === pinned) {
        continue
      }
      if (state.activeId === summary.id && updatedAt > current.updatedAt) {
        activeChanged = true
      }
      next[at] = { ...current, updatedAt, title, pinned }
      changed += 1
    } else {
      positions.set(summary.id, next.length)
      next.push(summary)
      changed += 1
    }
  }
  // 摘要完全没变时不要提交，省掉整棵树的重渲染
  if (changed === 0) {
    return
  }
  const cache = { ...state.sessionCache }
  for (const id of removedIds) {
    Reflect.deleteProperty(cache, id)
  }
  set({ sessions: sortSessions(next), sessionCache: cache })
  // 当前打开的会话在服务端更新了：把正文也补上
  if (activeChanged && state.activeId) {
    refreshSessionFromRemote(state.activeId)
  }
  if (epoch !== historyEpoch) {
    return
  }
  for (const id of removedIds) {
    if (getStreamController(id)) {
      continue
    }
    await db.deleteSession(id).catch(db.reportStorageError('delete session'))
  }
}

export type PullAllPhase = 'sessions' | 'scan' | 'files'

export type PullAllProgress = {
  phase: PullAllPhase
  total: number
  done: number
  saved: number
  skipped: number
  failed: number
}

/** 一次拉取的汇总结果（正文 + 附件各自的成交数） */
export type PullAllResult = {
  sessions: { saved: number; skipped: number; failed: number }
  files: { saved: number; failed: number }
  /** 数据来源：新中继走整库导出，老中继退回逐条拉 */
  via: 'export' | 'sessions'
}

let pullAllRunning = false

/** 正在把全部正文拉回本地 */
export const isPullingAll = () => pullAllRunning

const emptyPhase = (phase: PullAllPhase, total = 0): PullAllProgress => ({
  phase,
  total,
  done: 0,
  saved: 0,
  skipped: 0,
  failed: 0,
})

type PendingFile = {
  /** 本地 files 表的主键（会话里附件自己的 id） */
  id: string
  /** 导出接口内嵌的票据地址 */
  url?: string
  /** 没有内嵌地址时，用归档 id 现签一张 */
  storageId?: string
}

/**
 * 从会话正文里建「归档 id / 本地 id → 本地 id」的映射。
 * 服务端写的 payload 里 `files[].id` 本身就是归档 id，本地自己上传的则另存 storageId。
 */
const fileIdIndex = (session: Session): Map<string, string> => {
  const map = new Map<string, string>()
  for (const message of session.messages) {
    if (message.role !== 'user') {
      continue
    }
    for (const file of message.files ?? []) {
      map.set(file.id, file.id)
      if (file.storageId) {
        map.set(file.storageId, file.id)
      }
    }
  }
  return map
}

/** 把服务端的原始错误翻译成可读原因，失败提示里带上 */
const pullAllSessionsToLocalImpl = async (
  onProgress?: (progress: PullAllProgress) => void
): Promise<PullAllResult> => {
  const server = syncServer()
  if (!server) {
    throw new Error('no-server')
  }
  const result: PullAllResult = {
    sessions: { saved: 0, skipped: 0, failed: 0 },
    files: { saved: 0, failed: 0 },
    via: 'export',
  }
  let progress = emptyPhase('sessions')
  const report = () => onProgress?.({ ...progress })
  const step = () => {
    progress.done += 1
    report()
  }

  const cached = new Set(await db.listFileIds())
  const localSummaries = new Map(
    (await db.loadSessionSummaries()).map((item) => [item.id, item.updatedAt || 0])
  )
  const pending: PendingFile[] = []
  const summaries: SessionSummary[] = []
  const removed: string[] = []

  const absorb = (sessionId: string, raw: Session, updatedAt: number, pinned?: boolean) => {
    const session: Session = { ...raw, updatedAt: updatedAt || raw.updatedAt }
    if (pinned !== undefined) {
      session.pinned = pinned
    }
    const localAt = localSummaries.get(sessionId)
    if (localAt !== undefined && localAt >= session.updatedAt) {
      result.sessions.skipped += 1
      progress.skipped += 1
    } else {
      result.sessions.saved += 1
      progress.saved += 1
    }
    summaries.push(toSessionSummary(session))
    return session
  }

  /* ---------------- 1. 正文 ---------------- */
  const first = await fetchExportPage(server, '', 50)
  if (first.ok) {
    let page = first.page
    progress = emptyPhase('sessions', page.total ?? page.items.length)
    report()
    for (;;) {
      for (const item of page.items) {
        if (item.unreadable || !item.payload) {
          result.sessions.failed += 1
          progress.failed += 1
          step()
          continue
        }
        const raw = coerceRemoteSession(item.payload, item.id)
        if (!raw) {
          result.sessions.failed += 1
          progress.failed += 1
          step()
          continue
        }
        recordRemoteRev(server.id, item.id, item.rev ?? 1, item.updatedAt ?? raw.updatedAt)
        const stale =
          (localSummaries.get(item.id) ?? 0) < (item.updatedAt ?? raw.updatedAt ?? 0)
        const session = absorb(item.id, raw, item.updatedAt ?? raw.updatedAt, item.pinned)
        // 附件不管会话新旧都要看：本地会话可能早就有了，图片却没下过
        const index = fileIdIndex(session)
        for (const file of item.files ?? []) {
          // archived === false：归档里没有原件，别浪费时间
          if (file.archived === false || !file.url) {
            continue
          }
          const localId = index.get(file.id)
          if (!localId || cached.has(localId)) {
            continue
          }
          cached.add(localId)
          // 导出里的票据是相对路径，得拼上中继地址
          const url = /^https?:\/\//i.test(file.url) ? file.url : `${normalizeUrl(server.url)}${file.url}`
          pending.push({ id: localId, url })
        }
        if (stale) {
          await db.saveSession(session).catch(db.reportStorageError('pull all sessions'))
        }
        step()
      }
      if (!page.hasMore || !page.cursor) {
        break
      }
      const next = await fetchExportPage(server, page.cursor, 50)
      if (!next.ok) {
        break
      }
      page = next.page
    }
  } else if (first.unsupported) {
    /* 老中继：没有整库导出，退回「索引 + 逐条正文」 */
    result.via = 'sessions'
    const index = await fetchRemoteIndex(server)
    if (!index) {
      throw new Error('index-failed')
    }
    const alive = index.sessions.filter((entry) => !entry.deleted)
    removed.push(...index.sessions.filter((entry) => entry.deleted).map((entry) => entry.id))
    progress = emptyPhase('sessions', alive.length)
    report()
    let cursor = 0
    const worker = async () => {
      for (;;) {
        const entry = alive[cursor]
        cursor += 1
        if (!entry) {
          return
        }
        if (getStreamController(entry.id) || unsavedSessions.has(entry.id)) {
          result.sessions.skipped += 1
          progress.skipped += 1
        } else {
          const remote = await fetchRemoteSession(entry.id)
          if (!remote) {
            result.sessions.failed += 1
            progress.failed += 1
          } else {
            const stale = (localSummaries.get(entry.id) ?? 0) < (remote.updatedAt || 0)
            const session = absorb(entry.id, remote, remote.updatedAt, entry.pinned)
            for (const message of session.messages) {
              if (message.role !== 'user') {
                continue
              }
              for (const file of message.files ?? []) {
                if (!file.storageId || cached.has(file.id)) {
                  continue
                }
                cached.add(file.id)
                pending.push({ id: file.id, storageId: file.storageId })
              }
            }
            if (stale) {
              await db.saveSession(session).catch(db.reportStorageError('pull all sessions'))
            }
          }
        }
        step()
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, alive.length) }, worker))
  } else {
    throw new Error('export-failed')
  }

  /* ---------------- 2. 附件 ---------------- */
  progress = emptyPhase('files', pending.length)
  report()
  let fileCursor = 0
  const fileWorker = async () => {
    for (;;) {
      const target = pending[fileCursor]
      fileCursor += 1
      if (!target) {
        return
      }
      const url = target.url ?? (target.storageId ? await resolveStorageUrl(target.storageId) : null)
      let done = false
      if (url) {
        try {
          const response = await fetch(url)
          if (response.ok) {
            const blob = await response.blob()
            await db.saveFiles([{ id: target.id, blob }])
            done = true
          }
        } catch (error) {
          log.warn('sync', '附件下载失败', { id: target.id, error: String(error) })
        }
      }
      if (done) {
        progress.saved += 1
        result.files.saved += 1
      } else {
        progress.failed += 1
        result.files.failed += 1
      }
      step()
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, pending.length) }, fileWorker))

  if (summaries.length > 0 || removed.length > 0) {
    await applyRemoteIndex(summaries, removed)
  }
  log.info('sync', '全部拉取完成', result)
  return result
}

/**
 * 整库拉取：正文 + 附件。
 *
 * 新中继（v2.8.0+）用 `sync/export` 分页导出，一页 50 条、附件票据内嵌，
 * 1475 次请求压到 30 次左右；老中继没有这个接口时自动退回逐条拉取。
 * 只有用户点按钮才跑，幂等：已经拉过的会话和附件会跳过。
 */
export const pullAllSessionsToLocal = async (
  onProgress?: (progress: PullAllProgress) => void
): Promise<PullAllResult> => {
  if (pullAllRunning) {
    throw new Error('already-running')
  }
  pullAllRunning = true
  try {
    return await pullAllSessionsToLocalImpl(onProgress)
  } finally {
    pullAllRunning = false
  }
}

/**
 * 拉一次单个会话的最新正文。
 * 用于两种情况：实时事件说当前打开的会话变了；索引显示本地正文比摘要旧。
 * 只在远端不比本地旧时覆盖，生成中 / 有未保存修改的会话跳过。
 */
export const refreshSessionFromRemote = (id: string, delay = 300) => {
  const existing = refreshTimers.get(id)
  if (existing) {
    window.clearTimeout(existing)
  }
  refreshTimers.set(
    id,
    window.setTimeout(() => {
      refreshTimers.delete(id)
      void (async () => {
        if (get().importingHistory || getStreamController(id) || unsavedSessions.has(id)) {
          return
        }
        const remote = await fetchRemoteSession(id)
        if (!remote || getStreamController(id) || get().importingHistory) {
          return
        }
        const current = get().sessions.find((item) => item.id === id)
        if (current && remote.updatedAt < current.updatedAt) {
          // 拉取期间本地又更新了，别用旧内容覆盖
          return
        }
        const title = current?.title || remote.title
        const pinned = current?.pinned ?? remote.pinned
        const next: Session = { ...remote, title, pinned }
        await db.saveSession(next)
        set((state) => {
          const latest = state.sessions.find((item) => item.id === id)
          if (!latest) {
            return state
          }
          const summary: SessionSummary = {
            ...toSessionSummary(next),
            title: latest.title || title,
            updatedAt: Math.max(latest.updatedAt || 0, next.updatedAt || 0),
            pinned: latest.pinned ?? pinned,
          }
          return {
            sessionCache: { ...state.sessionCache, [id]: next },
            sessions: sortSessions(
              state.sessions.map((item) => (item.id === id ? summary : item))
            ),
          }
        })
      })()
    }, delay)
  )
}

export type RealtimeChangeResult = 'updated' | 'ignored' | 'unknown' | 'removed'

/**
 * 实时变更的增量应用（SSE 用）。
 *
 * 绝大多数事件对应本地已有的会话，只推进 updatedAt 就够，不需要拉全量索引；
 * 本地没有的会话返回 'unknown'，由调用方触发一次完整同步补正文。
 */
export const applyRealtimeChange = (
  id: string,
  updatedAt: number,
  deleted: boolean
): RealtimeChangeResult => {
  if (get().importingHistory) {
    return 'ignored'
  }
  const current = get().sessions.find((item) => item.id === id)
  if (!current) {
    return 'unknown'
  }
  if (deleted) {
    // 删除优先：走统一的远端删除流程（清缓存 + 删本地库）
    void applyRemoteIndex([], [id])
    return 'removed'
  }
  if (updatedAt <= (current.updatedAt || 0)) {
    // 乱序事件：不要让旧时间把刚更新的会话按回去
    return 'ignored'
  }
  set((state) => ({
    sessions: sortSessions(
      state.sessions.map((item) => (item.id === id ? { ...item, updatedAt } : item))
    ),
  }))
  // 正在看的会话：正文也要跟着更新，否则只有列表时间变了
  if (get().activeId === id) {
    refreshSessionFromRemote(id)
  }
  return 'updated'
}

/**
 * 删除会话；本地原件仅在没有其他会话引用时清理。远端文件不删：导入、编辑、重新生成都会复用同一个附件，
 * 同一服务端文件可能被多个会话引用，不维护引用计数。
 */
export const removeSession = (id: string): Promise<boolean> => {
  const task = runRemoveSession(id).finally(() => deletionTasks.delete(task))
  deletionTasks.add(task)
  return task
}

/**
 * 删除前先上报同步服务器：
 * - 上报成功 / 本来就没有同步服务器 → 正常删本地
 * - 连不上（离线）→ 保留数据，只打「待删除」标记；列表显示删除线，下次同步补报
 */
const runRemoveSession = async (id: string): Promise<boolean> => {
  if (get().importingHistory || deletingSessions.has(id)) {
    return false
  }
  const pending = usePendingDelete.getState()
  if (pending.ids.includes(id)) {
    // 已标记待删除，再次删除（例如联网后手动重试）直接走本地删除
    return removeSessionData(id)
  }
  const result = await reportSessionDelete(id)
  if (!result.ok && result.offline) {
    pending.mark(id)
    if (get().activeId === id) {
      set({ activeId: null })
    }
    log.info('chat', '离线删除：仅本地标记待上报', { sessionId: id })
    return true
  }
  return removeSessionData(id)
}

/** 撤销「待删除」标记：恢复会话正常状态 */
export const undoRemoveSession = (id: string) => {
  usePendingDelete.getState().clear(id)
  log.info('chat', '撤销待删除标记', { sessionId: id })
}

const removeSessionData = async (id: string): Promise<boolean> => {
  if (get().importingHistory || deletingSessions.has(id)) {
    return false
  }
  const epoch = historyEpoch
  deletingSessions.add(id)
  try {
    getStreamController(id)?.abort()
    // 等本会话的流收尾，避免删除之后又被收尾保存写回来。
    await waitForIdle(id)
    if (epoch !== historyEpoch) {
      return false
    }
    await db.deleteSession(id)
    if (epoch !== historyEpoch) {
      return true
    }
    sessionLoads.delete(id)
    sessionAccess.delete(id)
    unsavedSessions.delete(id)
    pendingFiles.delete(id)
    clearDraft(id)
    set((state) => ({
      sessions: state.sessions.filter((session) => session.id !== id),
      sessionCache: Object.fromEntries(
        Object.entries(state.sessionCache).filter(([key]) => key !== id)
      ),
      sessionLoadErrors: Object.fromEntries(
        Object.entries(state.sessionLoadErrors).filter(([key]) => key !== id)
      ),
      sessionSaveErrors: Object.fromEntries(
        Object.entries(state.sessionSaveErrors).filter(([key]) => key !== id)
      ),
      activeId: state.activeId === id ? null : state.activeId,
    }))
    return true
  } catch (error) {
    db.reportStorageError('delete session')(error)
    return false
  } finally {
    deletingSessions.delete(id)
    // 删除失败时保留会话，并保存停止生成后的最新状态。
    if (getSession(id)) {
      if (get().importingHistory) {
        unsavedSessions.add(id)
      } else {
        persist(id)
      }
    }
  }
}

export const stopReply = (sessionId: string) => getStreamController(sessionId)?.abort()

/**
 * 提交指定会话的最新草稿；null 表示新建会话。
 * 同步接收成功才清空草稿，附件原件由会话接管；保存失败仍通过保存入口重试。
 */
export const sendMessage = (targetSessionId: string | null) => {
  if (get().importingHistory || !get().ready) {
    return false
  }
  const prepared = prepareDraftMessage(getDraft(targetSessionId), useUploads.getState().tasks)
  if (!prepared) {
    return false
  }
  const { text, files } = prepared
  const now = Date.now()
  let sessionId = targetSessionId
  if (
    sessionId !== null &&
    (deletingSessions.has(sessionId) || getStreamController(sessionId) || !getSession(sessionId))
  ) {
    return false
  }
  if (sessionId === null) {
    const session: Session = {
      id: createId(),
      title: '',
      createdAt: now,
      updatedAt: now,
      messages: [],
      rootMessageId: null,
    }
    sessionId = session.id
    touchSession(session.id)
    set((state) => ({
      sessions: [toSessionSummary(session), ...state.sessions],
      sessionCache: { ...state.sessionCache, [session.id]: session },
      activeId: session.id,
    }))
  }
  const current = getSession(sessionId)
  if (!current) {
    return false
  }
  const history = getVisibleMessages(current)
  const question: UserMessage = {
    id: createId(),
    role: 'user',
    content: text,
    files: files.map(({ id, serverId, name, size, isImage, mimeType }) => ({
      id,
      serverId,
      name,
      size,
      isImage,
      mimeType,
      storageId: getArchivedStorageId(id),
    })),
    createdAt: now,
  }
  const reply = createReply()
  log.info('chat', '提交消息', {
    sessionId,
    newSession: targetSessionId === null,
    textChars: text.length,
    files: files.map((file) => ({ ext: file.name.split('.').pop() ?? '', size: file.size, image: file.isImage })),
    historyRounds: history.length,
  })
  updateSession(sessionId, (session) => ({
    ...appendBranch(session, history.at(-1)?.id ?? null, [question, reply]),
    updatedAt: now,
  }))
  if (files.length > 0) {
    pendingFiles.set(sessionId, [
      ...(pendingFiles.get(sessionId) ?? []),
      ...files.map(({ id, blob }) => ({ id, blob })),
    ])
  }
  persist(sessionId)
  clearSentDraft(targetSessionId)
  void streamReply(sessionId, reply, { history, question })
  return true
}

/** 重新生成当前路径上的回答：在原问题下新增版本，不覆盖旧回答和后续对话。 */
export const regenerateReply = (sessionId: string, messageId?: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return
  }
  const session = getSession(sessionId)
  if (!session || getStreamController(sessionId)) {
    return
  }
  const path = getVisibleMessages(session)
  const index =
    messageId === undefined ? path.length - 1 : path.findIndex((m) => m.id === messageId)
  const question = path[index - 1]
  if (question?.role !== 'user' || path[index]?.role !== 'assistant') {
    return
  }
  const history = path.slice(0, index - 1)
  const reply = createReply()
  updateSession(sessionId, (s) => ({
    ...appendBranch(s, question.id, [reply]),
    updatedAt: Date.now(),
  }))
  persist(sessionId)
  void streamReply(sessionId, reply, { history, question })
}

/** 编辑提问后新增同父版本，保留原文件；旧问题的所有回答与后续对话仍可切回。 */
export const editMessage = (sessionId: string, messageId: string, content: string): boolean => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return false
  }
  const session = getSession(sessionId)
  if (!session || getStreamController(sessionId)) {
    return false
  }
  const path = getVisibleMessages(session)
  const index = path.findIndex((message) => message.id === messageId)
  const previous = path[index]
  const text = content.trim()
  if (previous?.role !== 'user' || (!text && previous.files.length === 0)) {
    return false
  }
  const question: UserMessage = {
    id: createId(),
    role: 'user',
    content: text,
    files: previous.files,
    createdAt: Date.now(),
  }
  const reply = createReply()
  updateSession(sessionId, (s) => ({
    ...appendBranch(s, path[index - 1]?.id ?? null, [question, reply]),
    updatedAt: Date.now(),
  }))
  persist(sessionId)
  void streamReply(sessionId, reply, { history: path.slice(0, index), question })
  return true
}

export const selectMessageVersion = (sessionId: string, messageId: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return
  }
  if (getStreamController(sessionId)) {
    return
  }
  updateSession(sessionId, (session) => selectVersion(session, messageId))
  persist(sessionId)
}

/** 继续最后一条未完成的回答：保留原消息与开关，仅将新流的内容追加到原块之后。 */
export const continueReply = (sessionId: string, messageId: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return
  }
  const session = getSession(sessionId)
  if (!session || getStreamController(sessionId)) {
    return
  }
  const path = getVisibleMessages(session)
  const question = path.at(-2)
  const previous = path.at(-1)
  if (
    question?.role !== 'user' ||
    previous?.role !== 'assistant' ||
    previous.id !== messageId ||
    !canContinueReply(previous)
  ) {
    return
  }
  const { thinking, search } = useSettings.getState()
  const reply: AssistantMessage = {
    ...previous,
    // 未记录请求配置的回复，续写时使用默认模型和当前开关。
    model: previous.model ?? currentModel(),
    thinking: previous.thinking ?? thinking,
    search: previous.search ?? search,
    status: 'pending',
    stopReason: undefined,
    stopDetails: undefined,
    error: undefined,
  }
  updateReply(sessionId, reply)
  updateSession(sessionId, (s) => ({ ...s, updatedAt: Date.now() }))
  persist(sessionId)
  void streamReply(sessionId, reply, { history: path.slice(0, -2), question, prefix: previous })
}

/** 附件补传失败后重试：保留原回答位置，重新补传并请求 */
export const retryUpload = (sessionId: string, messageId: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return
  }
  const session = getSession(sessionId)
  if (!session || getStreamController(sessionId)) {
    return
  }
  const path = getVisibleMessages(session)
  const index = path.findIndex((message) => message.id === messageId)
  const question = path[index - 1]
  const previous = path[index]
  if (
    question?.role !== 'user' ||
    previous?.role !== 'assistant' ||
    previous.error?.kind !== 'upload'
  ) {
    return
  }
  const reply: AssistantMessage = { ...previous, status: 'pending', error: undefined }
  updateReply(sessionId, reply)
  persist(sessionId)
  void streamReply(sessionId, reply, { history: path.slice(0, index - 1), question })
}

type Request = { history: Message[]; question: UserMessage; prefix?: AssistantMessage }

/** 把补传得到的 serverId 写回会话里所有引用同一附件的消息（编辑、重新生成会共用附件） */
const saveServerIds = (sessionId: string, serverIds: Map<string, string>) => {
  if (serverIds.size === 0) {
    return
  }
  updateSession(sessionId, (session) => ({
    ...session,
    messages: session.messages.map((message) =>
      message.role === 'user' && message.files.some((file) => serverIds.has(file.id))
        ? {
            ...message,
            files: message.files.map((file) =>
              serverIds.has(file.id) ? { ...file, serverId: serverIds.get(file.id) ?? null } : file
            ),
          }
        : message
    ),
  }))
  persist(sessionId)
}

/**
 * 附件的服务端 id：已有直接用；正在上传的等待同一任务；否则读取本地原件补传。
 * 本地也没有原件（导入的文档附件只有元数据）时返回 null，该附件只展示、不进入请求。
 */
const ensureServerId = async (apiKey: string, file: FileAttachment): Promise<string | null> => {
  if (file.serverId) {
    return file.serverId
  }
  const task = useUploads.getState().tasks[file.id]
  if (task?.status === 'done') {
    return task.serverId
  }
  const blob = await db.loadFile(file.id)
  if (!blob) {
    return null
  }
  return uploadAttachment(apiKey, file.id, blob, file.name, file.isImage)
}

/** 用会话里的最新消息替换请求快照：重传前会重置附件的 serverId，快照必须跟着更新 */
const refreshRequest = (sessionId: string, request: Request): Request => {
  const session = getSession(sessionId)
  if (!session) {
    return request
  }
  const byId = new Map(session.messages.map((message) => [message.id, message]))
  const pick = <T extends Message>(message: T): T =>
    (byId.get(message.id) as T | undefined) ?? message
  return {
    history: request.history.map(pick),
    question: pick(request.question),
    prefix: request.prefix,
  }
}

/**
 * 发送前补齐附件的 serverId。
 * - 本轮提问的附件并行补齐，任一失败则整体失败，已成功的照常写回，重试时复用成功结果；
 * - 历史轮次（仅进入上下文的）中没有 serverId 的附件，多为导入的图片：从最新的消息往前逐张补传，
 *   失败静默跳过，该附件不进入本次请求，下次发送时再试。
 */
/**
 * 附件补传阶段本身的失败。
 *
 * 之前是这个阶段的任何异常都算「上传失败」：纯文字提问在旧 WebView 上抛个
 * TypeError 也会显示成「上传失败」，完全看不出真正原因。现在只有这层包过
 * 的错误才按上传失败展示，其它异常走协议错误，把原文露出来。
 */
class AttachmentStageError extends Error {
  constructor(readonly reason: unknown) {
    super(reason instanceof Error ? reason.message : String(reason))
    this.name = 'AttachmentStageError'
  }
}

const prepareFiles = async (sessionId: string, request: Request, signal: AbortSignal) => {
  const epoch = historyEpoch
  // 服务端判定 file_id 失效时会清掉会话里的 serverId，先用最新消息替换请求快照，
  // 否则快照里仍是旧 id，补传会直接复用它。
  request = refreshRequest(sessionId, request)
  const apiKey = useSettings.getState().apiKey ?? ''
  const serverIds = new Map<string, string>()
  // 停止生成立即生效；上传本身不取消（输入框与其他消息可能共用同一任务），完成后照常写回 serverId
  const aborted = new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
  const uploads = Promise.allSettled(
    request.question.files.map(async (file) => {
      const serverId = await ensureServerId(apiKey, file)
      if (serverId) {
        serverIds.set(file.id, serverId)
      }
    })
  )
  void uploads.then(() => {
    if (epoch === historyEpoch) {
      saveServerIds(sessionId, serverIds)
    }
  })
  const results = await Promise.race([uploads, aborted])
  const failed = results.find((result) => result.status === 'rejected')
  if (failed) {
    throw new AttachmentStageError(failed.reason)
  }

  const pending = new Map<string, FileAttachment>()
  // 倒序找最近的历史附件：不能用 toReversed()，Chrome 110 以下（安卓 13 出厂 WebView）没有这个方法
  const rounds = getContextRounds(request.history)
  for (let index = rounds.length - 1; index >= 0; index -= 1) {
    const [user] = rounds[index]
    for (const file of user.files) {
      if (!file.serverId && !serverIds.has(file.id) && !pending.has(file.id)) {
        pending.set(file.id, file)
      }
    }
  }
  for (const file of pending.values()) {
    signal.throwIfAborted()
    try {
      const serverId = await Promise.race([ensureServerId(apiKey, file), aborted])
      if (serverId) {
        serverIds.set(file.id, serverId)
        saveServerIds(sessionId, new Map([[file.id, serverId]]))
      }
    } catch {
      signal.throwIfAborted()
    }
  }

  // 用补齐后的会话重新取历史与提问，保证请求里都是 serverId
  const session = getSession(sessionId)
  const resolve = <T extends Message>(message: T): T =>
    (session?.messages.find((m) => m.id === message.id) as T | undefined) ?? message
  return {
    history: request.history.map(resolve),
    question: resolve(request.question),
    prefix: request.prefix,
  }
}

/** 本次请求实际会用到的服务端 file_id */
const collectServerFileIds = (request: Request): Set<string> => {
  const ids = new Set<string>()
  const add = (files: FileAttachment[]) => {
    for (const file of files) {
      if (file.serverId) {
        ids.add(file.serverId)
      }
    }
  }
  add(request.question.files)
  for (const [user] of getContextRounds(request.history)) {
    add(user.files)
  }
  return ids
}

/**
 * 服务端判定 file_id 失效时，清掉对应附件的 serverId 并丢弃旧的上传任务，
 * 下一次补齐会重新读取本地原件上传。报错里点名了 file_id 就只重置这些，
 * 没点名（如 invalid file_id）则重置本次请求用到的全部附件。
 */
const reuploadInvalidatedFiles = (sessionId: string, request: Request, error: unknown): boolean => {
  if (!(error instanceof ApiError) || !getFileErrorCode(error)) {
    return false
  }
  const mentioned = extractFileIds(error.message)
  // 重试时原始快照里还是上一轮已被清掉的 serverId，先换成会话里的最新消息
  const targets =
    mentioned.length > 0
      ? new Set(mentioned)
      : collectServerFileIds(refreshRequest(sessionId, request))
  const session = getSession(sessionId)
  if (targets.size === 0 || !session) {
    return false
  }
  const localIds: string[] = []
  const messages = session.messages.map((message) => {
    if (message.role !== 'user') {
      return message
    }
    let changed = false
    const files = message.files.map((file) => {
      if (!file.serverId || !targets.has(file.serverId)) {
        return file
      }
      localIds.push(file.id)
      changed = true
      return { ...file, serverId: null }
    })
    return changed ? { ...message, files } : message
  })
  if (localIds.length === 0) {
    return false
  }
  updateSession(sessionId, (current) => ({ ...current, messages }))
  // 上传任务里可能还留着同一个失效的 serverId，清掉后 ensureServerId 才会重新上传
  localIds.forEach(cancelUpload)
  persist(sessionId)
  return true
}

/** 重传前的退避等待；停止生成时立即返回，由调用方按已停止收尾 */
const waitForRetry = (attempt: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    function onAbort() {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(
      () => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      },
      FILE_RETRY_BASE_DELAY * 2 ** attempt
    )
    signal.addEventListener('abort', onAbort, { once: true })
  })

/**
 * 请求并消费流：先补齐附件的 serverId，再发请求；流式增量按动画帧刷新内存，完成、失败或停止后落盘。
 * 补传失败时回复记为 upload 错误，可重试。
 * 服务端判定 file_id 失效时重新补传后重发，退避重试且次数有上限，超过则按原始报错收尾。
 */
const streamReply = async (sessionId: string, initial: AssistantMessage, request: Request) => {
  beginStreamKeepAlive()
  const controller = new AbortController()
  const startedAt = Date.now()
  log.info('stream', '开始生成', {
    sessionId,
    model: initial.model ?? null,
    thinking: initial.thinking ?? false,
    search: initial.search ?? false,
    continue: Boolean(initial.prefix),
  })
  if (!getSession(sessionId)?.title) {
    titleRequests.add(controller)
  }
  set((state) => ({ streaming: { ...state.streaming, [sessionId]: controller } }))
  let reply = initial
  let frame = 0
  const flush = () => {
    cancelAnimationFrame(frame)
    frame = 0
    updateReply(sessionId, reply)
  }
  streamFlushes.set(sessionId, flush)

  try {
    for (let attempt = 0; ; attempt += 1) {
      /** 附件补齐前出错属于上传失败，请求还没有发出 */
      let preparing = true
      let receivedContent = false
      try {
        const prepared = await prepareFiles(sessionId, request, controller.signal)
        preparing = false
        const requestSettings = useSettings.getState()
        const model = initial.model ?? currentModel()
        /**
         * Pro 不支持三样东西，带上任何一个都会被上游 400 拒掉：
         * `deepseek_web_search` / `deepseek_read_url` 工具、标题生成、`latest_reminder` 角色。
         * 其余模型照旧，所以这里按模型屏蔽。
         */
        const supportsServerTools = model !== 'deepseek-v4-pro'
        // 附件就绪后获取本轮信息；续写沿用原回答快照，重新生成的快照独立保存。
        const latestReminder = !supportsServerTools
          ? undefined
          : prepared.prefix
            ? prepared.prefix.latestReminder
            : createLatestReminder(useSettings.getState())
        reply = { ...reply, latestReminder }
        updateReply(sessionId, reply)
        persist(sessionId)
        const attachmentMap: Record<string, string[]> = {}
        const messages = toRequestMessages(
          prepared.history,
          prepared.question,
          prepared.prefix,
          initial.thinking ?? false,
          latestReminder,
          (index, files) => {
            const ids = files.map((file) => file.storageId ?? '')
            if (ids.some(Boolean)) {
              attachmentMap[String(index)] = ids
            }
          },
          supportsServerTools
        )
        const payload = {
          model,
          system: SYSTEM_PROMPT,
          messages,
          thinking: { type: initial.thinking ? 'enabled' as const : 'disabled' as const },
          ...(initial.thinking
            ? { output_config: { effort: requestSettings.reasoningEffort } }
            : {}),
          ...(requestSettings.maxTokens ? { max_tokens: requestSettings.maxTokens } : {}),
          safety_check: SAFETY_CHECK,
          tools: supportsServerTools ? serverTools(initial.search ?? false) : [],
          ...(supportsServerTools && titleRequests.has(controller) ? { title: { enabled: true } } : {}),
        }
        const blockIndexes = new Map<number, number>()
        // 中继续推：一轮回答只用一个流 id，断线后用 Last-Event-ID 补帧，不重发请求
        const control: StreamControl = { streamId: makeStreamId(), cursor: 0 }
        let resumeAttempts = 0
        let completed = false
        for (;;) {
          try {
            const events = streamMessage(
              requestSettings.apiKey ?? '',
              payload,
              controller.signal,
              control,
              control.streamId ?? undefined,
              sessionId,
              attachmentMap
            )
            for await (const event of events) {
              receivedContent ||= event.type === 'content_block_start'
              if (event.type === 'message_stop') {
                completed = true
              }
              if (
                event.type === 'message_delta' &&
                (event.delta.stop_reason === 'end_turn' || event.delta.stop_reason === 'max_tokens') &&
                event.delta.title?.trim() &&
                titleRequests.has(controller) &&
                !controller.signal.aborted &&
                !get().importingHistory
              ) {
                const title = event.delta.title.trim()
                updateSession(sessionId, (session) => (session.title ? session : { ...session, title }))
                titleRequests.delete(controller)
              }
              reply = applyEvent(reply, event, Date.now(), blockIndexes)
              if (document.visibilityState === 'hidden') {
                flush()
              } else {
                frame ||= requestAnimationFrame(flush)
              }
            }
            // 服务端明确报了错（relay_end.status === 'error'）就别假装成功
            if (control.end?.status === 'error' && !completed) {
              throw new ApiError('stream', control.end.code ?? '')
            }
            break
          } catch (streamError) {
            const resumable =
              !controller.signal.aborted &&
              streamError instanceof ApiError &&
              (streamError.kind === 'interrupted' || streamError.kind === 'network') &&
              // 只有服务端确认支持续推才重连，否则会变成「重发请求」重复计费
              control.supported === true &&
              control.streamId !== null &&
              resumeAttempts < STREAM_RESUME_LIMIT
            if (!resumable) {
              throw streamError
            }
            resumeAttempts += 1
            log.warn('stream', '断线续推', {
              sessionId,
              attempt: resumeAttempts,
              cursor: control.cursor,
            })
            // 轻退避，避免立刻又撞上同一个断点
            await new Promise((resolve) => setTimeout(resolve, 300 * resumeAttempts))
            if (controller.signal.aborted) {
              throw streamError
            }
            continue
          }
        }
        reply = settleReply(reply, 'done', Date.now())
        break
      } catch (error) {
        if (controller.signal.aborted) {
          reply = settleReply(reply, 'stopped', Date.now())
          log.info('stream', '生成已停止', { sessionId, attempt, ms: Date.now() - startedAt })
          break
        }
        if (preparing) {
          const reason = error instanceof AttachmentStageError ? error.reason : error
          if (error instanceof AttachmentStageError) {
            logError('stream', '附件准备失败', reason, { sessionId, attempt })
            reply = settleReply(reply, 'error', Date.now(), {
              kind: 'upload',
              message: '',
              localMessage: describeUploadError(reason),
              retryable: isRetryableApiError(reason),
            })
          } else {
            // 不是附件的锅：把真实异常显示出来，别一律说成「上传失败」
            logError('stream', '请求准备阶段异常', error, { sessionId, attempt })
            reply = settleReply(reply, 'error', Date.now(), {
              kind: 'protocol',
              message: error instanceof Error ? error.message : String(error),
            })
          }
          break
        }
        // 附件失效：重新补传后重发。收到过内容块（含丢弃的客户端工具）后不自动重发。
        if (
          attempt < FILE_RETRY_LIMIT &&
          !receivedContent &&
          reuploadInvalidatedFiles(sessionId, request, error)
        ) {
          log.warn('stream', '附件失效，重新补传后重试', { sessionId, attempt })
          await waitForRetry(attempt, controller.signal)
          if (controller.signal.aborted) {
            reply = settleReply(reply, 'stopped', Date.now())
            break
          }
          continue
        }
        if (error instanceof ApiError && error.kind === 'interrupted' && reply.stopReason) {
          // 已收到 message_delta 的结束原因，只是缺了结尾的 message_stop
          reply = settleReply(reply, 'done', Date.now())
        } else if (error instanceof ApiError) {
          log.error('stream', '生成失败', {
            sessionId,
            attempt,
            kind: error.kind,
            status: error.status,
            message: error.message,
            ms: Date.now() - startedAt,
          })
          reply = settleReply(reply, 'error', Date.now(), {
            kind: error.kind,
            message: error.message,
            status: error.status,
            localMessage: error.localMessage,
          })
        } else {
          logError('stream', '生成失败（非 API 错误）', error, { sessionId, attempt })
          reply = settleReply(reply, 'error', Date.now(), {
            kind: 'protocol',
            message: error instanceof Error ? error.message : String(error),
          })
        }
        break
      }
    }
  } finally {
    endStreamKeepAlive()
    titleRequests.delete(controller)
    streamFlushes.delete(sessionId)
    cancelAnimationFrame(frame)
    updateReply(sessionId, reply)
    log.info('stream', '生成结束', {
      sessionId,
      status: reply.status,
      stopReason: reply.stopReason ?? null,
      blocks: reply.blocks.map((block) => block.type),
      ms: Date.now() - startedAt,
    })
    set((state) => ({
      streaming: Object.fromEntries(
        Object.entries(state.streaming).filter(([id]) => id !== sessionId)
      ),
    }))
    // 服务端没给标题（Pro 不支持标题生成，或老服务端）时用第一句提问兜底，
    // 否则侧边栏一直显示「未命名对话」
    const finished = getSession(sessionId)
    if (reply.status === 'done' && finished && !finished.title) {
      const firstAsk = finished.messages.find((message) => message.role === 'user')
      const text = firstAsk && typeof firstAsk.content === 'string' ? firstAsk.content : ''
      const title = derivedTitle(text)
      if (title) {
        updateSession(sessionId, (session) => (session.title ? session : { ...session, title }))
      }
    }
    persist(sessionId)
    // 每次正常输出完毕后刷新一次余额，让侧边栏余额与本次消耗保持同步
    if (reply.status === 'done') {
      refreshBalances()
    }
  }
}
