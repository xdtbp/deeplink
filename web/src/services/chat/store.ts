import { create } from 'zustand'
import { createId } from '../../utils/id.js'
import { refreshBalances } from '../balanceRefresh.js'
import {
  DEFAULT_RELAY_MODEL,
  OFFICIAL_MODELS,
  isFlashLikeModel,
  useRelayModels,
} from '../relayModels.js'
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
import { appendBranch, getVisibleMessages, normalizeSession, revealMessage, selectVersion } from './branches.js'
import * as db from './db.js'
import {
  clearAllDrafts,
  clearDraft,
  clearDraftsExcept,
  clearSentDraft,
  getDraft,
  prepareDraftMessage,
} from './drafts.js'
import { createLatestReminder } from './latestReminder.js'
import { buildOpenToolBlocks, buildSearchToolBlocks, normalizeSearchFragment } from './searchBlocks.js'
import { appendReplyPart, closeThinking } from './replyAccumulator.js'
import { fetchRemoteSession } from '../syncStore.js'
import {
  applyEvent,
  canContinueReply,
  getContextRounds,
  settleReply,
  toRequestMessages,
} from './reply.js'
import { showToast } from '../../components/base/toastState.js'
import { translate } from '../../i18n/index.js'
import { ocrImage } from '../api/ocr.js'
import { useSources } from '../client/sources.js'
import { getActiveLocalAccount } from '../localAccounts.js'
import { absoluteUrl } from '../client/api.js'
import { isDsSource, isNativeDsSource } from '../client/dsWeb.js'
import { editDsWebChat, regenerateDsWebChat, streamDsWebChat, uploadDsWebFile } from '../client/dsChat.js'
import {
  clientSessionAction,
  fetchClientSession,
  editClientSession,
  regenerateClientSession,
  streamClientChat,
  uploadClientAttachment,
} from '../client/remoteSession.js'
import { applyCachedFeedback } from '../client/feedbackCache.js'
import type { SessionListItem } from '../client/types.js'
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

/**
 * 当前生效的模型：走中继时以中继报的模型列表为准——列表里没有的模型名会被上游拒掉，
 * 所以退回「默认」（由中继决定）。列表还没拉到时只对官方通道做校验，避免误改用户选择。
 */
const currentModel = (): ChatModel =>
  ((): ChatModel => {
    // 本地账号：使用该账号的默认模型（Flash 默认，Pro 需在接口管理里启用）
    if (useSources.getState().activeSource === 'local') {
      const account = getActiveLocalAccount()
      if (account) {
        return account.defaultModel
      }
    }
    const { model, chatRelayId } = useSettings.getState()
    if (!chatRelayId) {
      return model
    }
    const models = chatRelayId
      ? (useRelayModels.getState().byRelay[chatRelayId]?.models ?? [])
      : []
    if (models.length === 0) {
      return OFFICIAL_MODELS.has(model) ? DEFAULT_RELAY_MODEL : model
    }
    return models.includes(model) ? model : DEFAULT_RELAY_MODEL
  })()
/** 所有生成请求统一携带的助手身份说明 */
const SYSTEM_PROMPT = '该助手为DeepSeek，由深度求索公司创造。'
/** 保留最近打开的详情；当前会话、生成中及尚未成功保存的会话不淘汰。 */
const SESSION_CACHE_LIMIT = 3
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

const evictSessionCache = (limit: number) => {
  const state = get()
  const ids = Object.keys(state.sessionCache)
  if (ids.length <= limit) {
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
  const evicted = new Set(removable.slice(0, ids.length - limit))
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

const trimSessionCache = () => evictSessionCache(SESSION_CACHE_LIMIT)

if (typeof window !== 'undefined') {
  const memoryHolder = window as unknown as { __dsMemoryTrim?: () => void }
  const previousTrim = memoryHolder.__dsMemoryTrim
  memoryHolder.__dsMemoryTrim = () => {
    previousTrim?.()
    // 系统内存告警时只保留当前会话，其余详情缓存直接释放
    evictSessionCache(1)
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
  // DS / 中继账号的会话只存在官方或中继，本机不落库；每次进入重新拉取
  if (session?.source && session.source !== 'local') {
    return
  }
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
): Promise<boolean> => {
  if (get().importingHistory) {
    return false
  }
  const epoch = historyEpoch
  for (const session of incoming) {
    if (getStreamController(session.id)) {
      continue
    }
    // 远端会话不写入本机数据库；只有复制到本机的本地会话需要落盘
    if (!session.source || session.source === 'local') {
      await db.saveSession(session)
    }
    if (epoch !== historyEpoch) {
      return false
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
  return true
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
      // 退到后台时只保留当前会话，其余详情缓存释放，前台切回时再按需从本地库读取
      evictSessionCache(1)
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
        // DS 账号只存在官方：旧版本误存到本机的副本直接清掉，列表里也不再出现
        const staleDs = summaries.filter((item) => item.source && isDsSource(item.source)).map((item) => item.id)
        if (staleDs.length) {
          const drop = new Set(staleDs)
          summaries = summaries.filter((item) => !drop.has(item.id))
        }
        set({ ready: true, sessions: sortSessions(summaries) })
        if (staleDs.length) {
          void Promise.all(staleDs.map((id) => db.deleteSession(id))).catch(
            db.reportStorageError('purge ds sessions')
          )
        }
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
  const cached = getSession(id)
  if (cached) {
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
      // 结果 getVisibleMessages 返回空、整段对话看不见。这里就地补齐 id。
      if (stored && stored.messages.some((message) => !message.id)) {
        stored = {
          ...stored,
          rootMessageId: undefined,
          messages: stored.messages.map((message, index) => ({
            ...message,
            id: message.id || `${id}:${index}`,
          })),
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
  // 远端会话：本地先改，真实改名走服务端动作（2.19.3 起支持官方改名）
  if (isRemoteSource()) {
    const source = activeSourceId()
    updateSession(id, (session) => ({ ...session, title }))
    patchSourceSummary(source, id, { title })
    void clientSessionAction(source, id, { action: 'rename', title }).catch((error: unknown) => {
      log.warn('chat', '远端改名失败', { source, sessionId: id, error: String(error) })
    })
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
 * 置顶 / 取消置顶：本地立即生效并落盘。
 * 本地账号不接触中继；远端账号走下面的服务端动作。
 */
export const setSessionsPinned = (ids: string[], pinned: boolean) => {
  if (ids.length === 0 || get().importingHistory) {
    return
  }
  // 远端会话：先本地生效，再调服务端动作（2.19.3 起支持官方置顶）
  if (isRemoteSource()) {
    const source = activeSourceId()
    set((state) => {
      const cache = { ...state.sessionCache }
      for (const id of ids) {
        const session = cache[id]
        if (session) {
          cache[id] = { ...session, pinned }
        }
      }
      return { sessionCache: cache }
    })
    for (const id of ids) {
      patchSourceSummary(source, id, { pinned })
      void clientSessionAction(source, id, { action: 'pin', pinned }).catch((error: unknown) => {
        log.warn('chat', '远端置顶失败', { source, sessionId: id, error: String(error) })
      })
    }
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
}

export const toggleSessionPinned = (id: string) => {
  if (isRemoteSource()) {
    const source = activeSourceId()
    const cached = getSession(id)
    const state = useSources.getState()
    const listed = state.sessions[source]?.items.find((item) => item.id === id)
    const extra = state.extraSessions[source]?.find((item) => item.id === id)
    const pinned = cached?.pinned ?? listed?.pinned ?? extra?.pinned ?? false
    setSessionsPinned([id], !pinned)
    return
  }
  const session = get().sessions.find((item) => item.id === id)
  if (session) {
    setSessionsPinned([id], session.pinned !== true)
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
  const epoch = historyEpoch
  refreshTimers.set(
    id,
    window.setTimeout(() => {
      refreshTimers.delete(id)
      void (async () => {
        if (
          epoch !== historyEpoch ||
          deletingSessions.has(id) ||
          get().importingHistory ||
          getStreamController(id) ||
          unsavedSessions.has(id)
        ) {
          return
        }
        const remote = await fetchRemoteSession(id)
        if (
          !remote ||
          epoch !== historyEpoch ||
          deletingSessions.has(id) ||
          getStreamController(id) ||
          get().importingHistory
        ) {
          return
        }
        const current = get().sessions.find((item) => item.id === id)
        // 拉取期间会话可能已被删除/清空，不能把已删除会话写回数据库
        if (!current) {
          return
        }
        if (remote.updatedAt < current.updatedAt) {
          // 拉取期间本地又更新了，别用旧内容覆盖
          return
        }
        const title = current.title || remote.title
        const pinned = current.pinned ?? remote.pinned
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
 * 删除本地会话。
 * 本地账号只在设备上删除，不再上报中继；远端账号走上面的服务端动作。
 */
const runRemoveSession = async (id: string): Promise<boolean> => {
  if (get().importingHistory || deletingSessions.has(id)) {
    return false
  }
  // 远端会话：走服务端动作（官方删除），本地只清缓存与列表项
  if (isRemoteSource()) {
    const source = activeSourceId()
    try {
      await clientSessionAction(source, id, { action: 'delete' })
    } catch (error) {
      log.warn('chat', '远端删除失败', { source, sessionId: id, error: String(error) })
      return false
    }
    getStreamController(id)?.abort()
    set((state) => ({
      sessionCache: Object.fromEntries(
        Object.entries(state.sessionCache).filter(([key]) => key !== id)
      ),
      activeId: state.activeId === id ? null : state.activeId,
    }))
    useSources.setState((state) => {
      const entry = state.sessions[source]
      const extras = state.extraSessions[source] ?? []
      const filtered = extras.filter((item) => item.id !== id)
      const extraSessions = { ...state.extraSessions, [source]: filtered }
      if (!entry) {
        return filtered.length === extras.length ? {} : { extraSessions }
      }
      return {
        sessions: {
          ...state.sessions,
          [source]: {
            ...entry,
            items: entry.items.filter((item) => item.id !== id),
            total: Math.max(0, entry.total - 1),
          },
        },
        extraSessions,
      }
    })
    clearDraft(id)
    log.info('chat', '已删除远端会话', { source, sessionId: id })
    return true
  }
  return removeSessionData(id)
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

/** 切换数据源 / 中继服务器时：中止并丢弃不属于当前源的会话缓存，避免串数据 */
const pruneChatCache = (keep: (session: Session) => boolean) => {
  const state = get()
  const keepIds = new Set<string>()
  const streaming: typeof state.streaming = {}
  for (const [id, session] of Object.entries(state.sessionCache)) {
    if (keep(session)) {
      keepIds.add(id)
      if (Object.hasOwn(state.streaming, id)) {
        streaming[id] = state.streaming[id]
      }
    }
  }
  for (const [id, controller] of Object.entries(state.streaming)) {
    if (keepIds.has(id)) {
      continue
    }
    try {
      controller.abort()
    } catch {
      // ignore
    }
  }
  for (const id of Object.keys(state.sessionCache)) {
    if (!keepIds.has(id)) {
      sessionAccess.delete(id)
    }
  }
  for (const [id, timer] of refreshTimers) {
    if (!keepIds.has(id)) {
      window.clearTimeout(timer)
      refreshTimers.delete(id)
    }
  }
  set({
    sessionCache: Object.fromEntries(
      Object.entries(state.sessionCache).filter(([id]) => keepIds.has(id))
    ),
    activeId: state.activeId && keepIds.has(state.activeId) ? state.activeId : null,
    streaming,
    sessionLoadErrors: Object.fromEntries(
      Object.entries(state.sessionLoadErrors).filter(([id]) => keepIds.has(id))
    ),
    sessionSaveErrors: Object.fromEntries(
      Object.entries(state.sessionSaveErrors).filter(([id]) => keepIds.has(id))
    ),
  })
}

export const clearRemoteChatCache = () =>
  pruneChatCache((session) => (session.source ?? 'local') === 'local')

export const pruneChatCacheForSource = (source: string) =>
  pruneChatCache((session) => (session.source ?? 'local') === source)

/** 搜索定位到旧分支消息时，先把所在分支切回可见路径 */
export const revealSessionMessage = (sessionId: string, messageId: string) => {
  if (getStreamController(sessionId)) {
    return
  }
  const session = getSession(sessionId)
  if (!session) {
    return
  }
  const next = revealMessage(session, messageId)
  if (next === session) {
    return
  }
  touchSession(sessionId)
  updateSession(sessionId, () => next)
  persist(sessionId)
}

/** 清空本地聊天数据前：中止生成流并清理内存中的会话/草稿/上传状态 */
export const clearLocalChatMemory = () => {
  const state = get()
  const remoteIds = new Set<string>()
  for (const [id, session] of Object.entries(state.sessionCache)) {
    if (session.source && session.source !== 'local') {
      remoteIds.add(id)
    }
  }
  const streaming: typeof state.streaming = {}
  for (const [id, controller] of Object.entries(state.streaming)) {
    if (remoteIds.has(id)) {
      streaming[id] = controller
      continue
    }
    try {
      controller.abort()
    } catch {
      // ignore
    }
  }
  historyEpoch += 1
  sessionLoads.clear()
  sessionAccess.clear()
  unsavedSessions.clear()
  pendingFiles.clear()
  for (const timer of refreshTimers.values()) {
    window.clearTimeout(timer)
  }
  refreshTimers.clear()
  streamFlushes.clear()
  titleRequests.clear()
  clearDraftsExcept(remoteIds)
  set({
    sessions: [],
    sessionCache: Object.fromEntries(
      Object.entries(state.sessionCache).filter(([id]) => remoteIds.has(id))
    ),
    activeId: state.activeId && remoteIds.has(state.activeId) ? state.activeId : null,
    streaming,
    sessionLoadErrors: Object.fromEntries(
      Object.entries(state.sessionLoadErrors).filter(([id]) => remoteIds.has(id))
    ),
    sessionSaveErrors: Object.fromEntries(
      Object.entries(state.sessionSaveErrors).filter(([id]) => remoteIds.has(id))
    ),
  })
}

/** 清理本地附件后同步内存中的会话，避免继续显示已删除的附件卡片 */
export const dropLocalFilesFromMemory = (fileIds: string[]) => {
  if (fileIds.length === 0) {
    return
  }
  const ids = new Set(fileIds)
  set((state) => {
    let changed = false
    const sessionCache = { ...state.sessionCache }
    for (const [id, session] of Object.entries(sessionCache)) {
      let sessionChanged = false
      const messages = session.messages.map((message) => {
        if (message.role !== 'user' || message.files.length === 0) {
          return message
        }
        const files = message.files.filter((file) => !ids.has(file.id))
        if (files.length === message.files.length) {
          return message
        }
        sessionChanged = true
        return { ...message, files }
      })
      if (sessionChanged) {
        changed = true
        sessionCache[id] = { ...session, messages }
      }
    }
    return changed ? { sessionCache } : {}
  })
}

/* ------------------------------------------------------------------ v3 远端源（relay / ds） */

/** 当前是否在非本地源（relay / ds:<id>）：界面与本地完全共用，只是数据来源不同 */
const isRemoteSource = () => useSources.getState().activeSource !== 'local'
const activeSourceId = () => useSources.getState().activeSource

/** 远端会话模型：DS 固定 ds-chat；relay 用该源记住的模型或服务端第一个可用模型 */
const remoteModel = (source: string): string => {
  if (isDsSource(source)) {
    return 'ds-chat'
  }
  const chosen = useSettings.getState().sourceModels[source]
  const models = useSources.getState().models[source]?.items ?? []
  // 模型列表尚未加载完成时保留用户记住的模型，加载后再判断是否可用
  if (chosen && (models.length === 0 || models.some((item) => item.id === chosen && item.available !== false))) {
    return chosen
  }
  return models.find((item) => item.available !== false)?.id ?? chosen ?? 'deepseek-chat'
}

/** 当前数据源实际会发送的模型名，供输入框搜索开关等界面逻辑判断 */
export const activeChatModel = (): string => {
  const source = activeSourceId()
  return source === 'local' ? currentModel() : remoteModel(source)
}

/** 把远端会话摘要的补丁写回 sources store，侧边栏立即生效 */
const patchSourceSummary = (source: string, id: string, patch: Partial<SessionSummary>) => {
  useSources.setState((state) => {
    const entry = state.sessions[source]
    const extras = state.extraSessions[source] ?? []
    if (!entry && extras.length === 0) {
      return {}
    }
    return {
      sessions: entry
        ? {
            ...state.sessions,
            [source]: {
              ...entry,
              items: entry.items.map((item) => (item.id === id ? { ...item, ...patch } : item)),
            },
          }
        : state.sessions,
      extraSessions: {
        ...state.extraSessions,
        [source]: extras.map((item) => (item.id === id ? { ...item, ...patch } : item)),
      },
    }
  })
}

/** 远端列表刷新：发消息/改名/置顶/删除后让侧边栏跟上 */
const refreshRemoteList = (source: string) => {
  void useSources.getState().refreshSessions(source, { force: false })
}

/** 新会话拿到服务端 id 后，把本地临时 id 迁移到真实 id（缓存、选中、流式句柄一起搬） */
const migrateRemoteSession = (oldId: string, newId: string) => {
  if (oldId === newId) {
    return
  }
  useSources.setState((state) => {
    let changed = false
    const extraSessions: typeof state.extraSessions = { ...state.extraSessions }
    for (const [source, extras] of Object.entries(extraSessions)) {
      if (!extras?.some((item) => item.id === oldId)) {
        continue
      }
      extraSessions[source] = extras.filter((item) => item.id !== oldId)
      changed = true
    }
    return changed ? { extraSessions } : {}
  })
  set((state) => {
    const session = state.sessionCache[oldId]
    const cache = Object.fromEntries(
      Object.entries(state.sessionCache).filter(([id]) => id !== oldId)
    )
    if (session) {
      cache[newId] = { ...session, id: newId }
    }
    const streaming = Object.fromEntries(
      Object.entries(state.streaming).filter(([id]) => id !== oldId)
    )
    const controller = state.streaming[oldId]
    if (controller) {
      streaming[newId] = controller
    }
    return {
      sessionCache: cache,
      streaming,
      activeId: state.activeId === oldId ? newId : state.activeId,
    }
  })
  sessionAccess.delete(oldId)
}

const remoteLoadSeq = new Map<string, number>()

/** 拉取远端会话正文，放进本地同一个 sessionCache（渲染/输入/滚动全部复用） */
export const loadRemoteSession = async (source: string, id: string): Promise<boolean> => {
  const epoch = historyEpoch
  const seq = (remoteLoadSeq.get(id) ?? 0) + 1
  remoteLoadSeq.set(id, seq)
  set((state) => ({ sessionLoadErrors: { ...state.sessionLoadErrors, [id]: false } }))
  try {
    const session = applyVersionPrefs(
      applyCachedFeedback(source, id, await fetchClientSession(source, id))
    )
    if (epoch !== historyEpoch || remoteLoadSeq.get(id) !== seq || getStreamController(id)) {
      return false
    }
    touchSession(id)
    set((state) => ({ sessionCache: { ...state.sessionCache, [id]: session } }))
    trimSessionCache()
    return true
  } catch (error) {
    if (epoch === historyEpoch && remoteLoadSeq.get(id) === seq) {
      set((state) => ({ sessionLoadErrors: { ...state.sessionLoadErrors, [id]: true } }))
      log.warn('chat', '加载远端会话失败', { source, sessionId: id, error: String(error) })
    }
    return false
  }
}

/**
 * 官方详情与当前会话结构一一对应时，只替换回答内容并保留本地消息 id：
 * DS 流结束后回源补引用/版本时，不会因为 id 变化把最后一条消息整块重挂，
 * 从而避免界面在输出完成瞬间跳一下。
 */
const sameMergeBlocks = (local: AssistantMessage['blocks'], official: AssistantMessage['blocks']): boolean => {
  if (local.length !== official.length) {
    return false
  }
  for (let index = 0; index < local.length; index += 1) {
    const a = local[index]
    const b = official[index]
    if (!a || !b || a.type !== b.type) {
      return false
    }
    if (a.type === 'text' && b.type === 'text') {
      if (a.text !== b.text || a.isTemplate !== b.isTemplate) {
        return false
      }
      const ac = (a.citations ?? []).map((item) => item.url).join('\n')
      const bc = (b.citations ?? []).map((item) => item.url).join('\n')
      if (ac !== bc) {
        return false
      }
      continue
    }
    if (a.type === 'thinking' && b.type === 'thinking') {
      if ((a.thinking ?? '') !== (b.thinking ?? '')) {
        return false
      }
      continue
    }
    if (a.type === 'server_tool_use' && b.type === 'server_tool_use') {
      if (a.name !== b.name || a.kind !== b.kind || JSON.stringify(a.input) !== JSON.stringify(b.input)) {
        return false
      }
      continue
    }
    if (a.type === 'web_search_tool_result' && b.type === 'web_search_tool_result') {
      if (a.kind !== b.kind || JSON.stringify(a.content) !== JSON.stringify(b.content)) {
        return false
      }
      continue
    }
    if (JSON.stringify(a) !== JSON.stringify(b)) {
      return false
    }
  }
  return true
}

/** 官方历史不保存思考计时；回源替换块时把本地流的计时补回，避免标题和高度在完成瞬间跳变 */
const keepThinkingTiming = (
  local: AssistantMessage['blocks'],
  official: AssistantMessage['blocks']
): AssistantMessage['blocks'] =>
  official.map((block, index) => {
    if (block.type !== 'thinking') {
      return block
    }
    const sameIndex = local[index]
    const source =
      sameIndex?.type === 'thinking'
        ? sameIndex
        : local.find((item) => item.type === 'thinking' && item.thinking === block.thinking)
    if (!source || source.type !== 'thinking') {
      return block
    }
    return {
      ...block,
      ...(block.startedAt === undefined && source.startedAt !== undefined
        ? { startedAt: source.startedAt }
        : {}),
      ...(block.endedAt === undefined && source.endedAt !== undefined
        ? { endedAt: source.endedAt }
        : {}),
      ...(block.elapsedSeconds === undefined && source.elapsedSeconds !== undefined
        ? { elapsedSeconds: source.elapsedSeconds }
        : {}),
    }
  })

const mergeOfficialIntoCurrent = (current: Session, detail: Session): Session | null => {
  if (current.messages.length !== detail.messages.length) {
    return null
  }
  const messages: Message[] = []
  for (let index = 0; index < current.messages.length; index += 1) {
    const local = current.messages[index]
    const official = detail.messages[index]
    if (local.role !== official.role) {
      return null
    }
    if (local.role === 'user') {
      if (official.role !== 'user') {
        return null
      }
      messages.push({
        ...local,
        remoteMessageId: official.remoteMessageId ?? local.remoteMessageId,
      })
      continue
    }
    if (official.role !== 'assistant') {
      return null
    }
    const localBlocks = Array.isArray(local.blocks) ? local.blocks : []
    const officialBlocks = Array.isArray(official.blocks) ? official.blocks : []
    // 内容一致就沿用本地块对象，不触发 Markdown/思考区重新挂载和高度变化
    const blocks = sameMergeBlocks(localBlocks, officialBlocks)
      ? localBlocks
      : keepThinkingTiming(localBlocks, officialBlocks)
    messages.push({
      ...local,
      blocks,
      status: official.status,
      remoteMessageId: official.remoteMessageId ?? local.remoteMessageId,
      remoteVersionId: official.remoteVersionId ?? local.remoteVersionId,
      ...(official.feedback ? { feedback: official.feedback } : {}),
      ...(official.usageBreakdown ? { usageBreakdown: official.usageBreakdown } : {}),
      ...(typeof official.accumulatedTokenUsage === 'number'
        ? { accumulatedTokenUsage: official.accumulatedTokenUsage }
        : {}),
    })
  }
  return {
    ...current,
    title: detail.title || current.title,
    updatedAt: detail.updatedAt || current.updatedAt,
    messages,
  }
}

/** 远端详情直接替换内存副本；远端会话不写入本机数据库 */
const replaceRemoteSession = (session: Session) => {
  const next = applyVersionPrefs(session)
  touchSession(next.id)
  set((state) => ({ sessionCache: { ...state.sessionCache, [next.id]: next } }))
  trimSessionCache()
}

/** 同一会话可能有多次回源（连续重新生成），只让最后一次结果生效 */
const remoteRefreshSeq = new Map<string, number>()
const beginRemoteRefresh = (id: string) => {
  const seq = (remoteRefreshSeq.get(id) ?? 0) + 1
  remoteRefreshSeq.set(id, seq)
  return seq
}
const isLatestRemoteRefresh = (id: string, seq: number) => remoteRefreshSeq.get(id) === seq

const hasOfficialAnswer = (detail: Session) => {
  const last = [...detail.messages].reverse().find((message) => message.role === 'assistant')
  if (!last) {
    return false
  }
  const blocks = Array.isArray(last.blocks) ? last.blocks : []
  return blocks.some(
    (block) =>
      (block.type === 'text' && String(block.text ?? '').trim() !== '') ||
      (block.type === 'web_search_tool_result' && block.content.length > 0) ||
      (block.type === 'server_tool_use' && block.input?.action === 'search')
  )
}

/**
 * DS 流结束后回源一次：官方历史才有正文引用编号与完整版本表；
 * 官方落库稍慢（条目更少/空壳）时保留当前流式结果，等下次进入再拉。
 */
const refreshDsSessionFromOfficial = async (source: string, id: string) => {
  const seq = beginRemoteRefresh(id)
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      const detail = await fetchClientSession(source, id)
      if (getStreamController(id)) {
        return
      }
      const latest = getSession(id)
      // 官方刚生成的回答可能先只有空壳；此时保留流式结果，别用空内容覆盖
      if (
        isLatestRemoteRefresh(id, seq) &&
        hasOfficialAnswer(detail) &&
        !(latest && detail.messages.length < latest.messages.length)
      ) {
        const merged = latest ? mergeOfficialIntoCurrent(latest, detail) : null
        const next = applyCachedFeedback(source, id, merged || detail)
        replaceRemoteSession(next)
        if (next.title) {
          patchSourceSummary(source, id, { title: next.title })
        }
        return
      }
    } catch {
      // 官方落库或网络暂时不可用时重试
    }
    await new Promise((resolve) => window.setTimeout(resolve, 450))
  }
}

/**
 * DS 重新生成后的回源：必须等官方把“新回答”落出正文并切为当前分支，
 * 否则旧回答会把刚生成的结果顶掉（表现为点重新生成没反应）。
 */
/**
 * 回源合并失败时的兜底：把刚生成的官方回答 id 换成本地流式消息 id，
 * 保证界面上仍是同一个组件实例，不会整条重挂导致抽搐。
 */
const rebaseRegeneratedReply = (
  detail: Session,
  remoteId: string,
  localReplyId: string
): Session => {
  const official = detail.messages.find(
    (message) =>
      message.role === 'assistant' &&
      (message.remoteMessageId === remoteId || message.id === remoteId)
  )
  if (!official || official.id === localReplyId) {
    return detail
  }
  const from = official.id
  const messages = detail.messages.map((message) => ({
    ...message,
    id: message.id === from ? localReplyId : message.id,
    parentId: message.parentId === from ? localReplyId : message.parentId,
    selectedChildId: message.selectedChildId === from ? localReplyId : message.selectedChildId,
  }))
  return {
    ...detail,
    rootMessageId: detail.rootMessageId === from ? localReplyId : detail.rootMessageId,
    messages,
  }
}

const refreshDsSessionAfterRegenerate = async (
  source: string,
  id: string,
  previousRemoteId: string,
  localReplyId: string
) => {
  const seq = beginRemoteRefresh(id)
  for (let attempt = 0; attempt < 30; attempt += 1) {
    if (activeSourceId() !== source || getStreamController(id)) {
      return true
    }
    try {
      const detail = await fetchClientSession(source, id)
      if (activeSourceId() !== source || getStreamController(id)) {
        return true
      }
      const latest = getSession(id)
      if (!latest) {
        return true
      }
      const last = [...detail.messages].reverse().find((message) => message.role === 'assistant')
      const newId = last?.remoteMessageId ?? ''
      if (
        isLatestRemoteRefresh(id, seq) &&
        hasOfficialAnswer(detail) &&
        newId &&
        newId !== previousRemoteId &&
        detail.messages.length >= latest.messages.length
      ) {
        // 尽量在原地合并官方内容：整份替换会换掉流式消息 id，
        // 让回答整条重新挂载、高度重排，表现为和“切换生成结果”一样的抽搐。
        const merged = mergeOfficialIntoCurrent(latest, detail)
        const next = merged
          ? merged
          : detail.messages.length === latest.messages.length
            ? rebaseRegeneratedReply(detail, newId, localReplyId)
            : null
        if (next) {
          replaceRemoteSession(applyCachedFeedback(source, id, next))
          return true
        }
      }
    } catch {
      // 官方落库或网络暂时不可用时重试
    }
    await new Promise((resolve) => window.setTimeout(resolve, 600))
  }
  return false
}

/** 重新生成失败且官方没有新版本：撤掉本地的失败占位回答，版本号仍以官方为准 */
const removeFailedReply = (sessionId: string, replyId: string) => {
  updateSession(sessionId, (session) => {
    if (!session.messages.some((message) => message.id === replyId)) {
      return session
    }
    const reply = session.messages.find((message) => message.id === replyId)
    if (reply?.role !== 'assistant' || (reply.status !== 'error' && reply.status !== 'stopped')) {
      return session
    }
    const parentId = reply.parentId ?? null
    const messages = session.messages.filter((message) => message.id !== replyId)
    const question = parentId ? messages.find((message) => message.id === parentId) : undefined
    if (question?.role !== 'user') {
      return { ...session, messages }
    }
    const siblings = messages.filter(
      (message) => message.role === 'assistant' && message.parentId === question.id
    )
    const selectedChildId = siblings.at(-1)?.id
    return {
      ...session,
      messages: messages.map((message) =>
        message.id === question.id ? { ...message, selectedChildId } : message
      ),
    }
  })
  return true
}



/** 侧边栏点开远端会话：与本地会话共用 activeId / sessionCache，界面不作区分 */
export const selectRemoteSession = (source: string, id: string) => {
  if (get().importingHistory) {
    return
  }
  touchSession(id)
  set({ activeId: id })
  const listed = useSources
    .getState()
    .sessions[source]?.items.find((item) => item.id === id)
  const cached = getSession(id)
  const stale = Boolean(listed && cached && (listed.updatedAt ?? 0) > (cached.updatedAt ?? 0))
  // DS 账号只认官方实时数据；中继会话在列表中更新时间变新时也回源刷新
  if (!getStreamController(id) && (isDsSource(source) || !cached || stale)) {
    void loadRemoteSession(source, id)
  }
}

/** 远端发消息：与本地走同一份消息/流式状态，只是请求换成 /client/chat */
const pendingRemoteNewSessions = new Set<string>()

/** 清掉搜索命中的临时摘要，但保留尚未拿到服务端 id 的新会话摘要 */
export const clearSearchExtraSessions = (source?: string): void => {
  const target = source ?? activeSourceId()
  useSources.setState((state) => {
    const extras = state.extraSessions[target] ?? []
    if (extras.length === 0) {
      return {}
    }
    const kept = extras.filter((item) => pendingRemoteNewSessions.has(item.id))
    if (kept.length === extras.length) {
      return {}
    }
    return { extraSessions: { ...state.extraSessions, [target]: kept } }
  })
}

const sendRemoteMessage = (targetSessionId: string | null): boolean => {
  const source = activeSourceId()
  const prepared = prepareDraftMessage(getDraft(targetSessionId), useUploads.getState().tasks)
  if (!prepared) {
    return false
  }
  const { text, files } = prepared
  const now = Date.now()
  let sessionId = targetSessionId
  if (sessionId === null) {
    const session: Session = {
      id: createId(),
      title: '',
      createdAt: now,
      updatedAt: now,
      messages: [],
      rootMessageId: null,
      source,
    }
    sessionId = session.id
    pendingRemoteNewSessions.add(session.id)
    touchSession(session.id)
    set((state) => ({
      sessionCache: { ...state.sessionCache, [session.id]: session },
      activeId: session.id,
    }))
    useSources.setState((state) => {
      const listed = state.sessions[source]?.items ?? []
      if (listed.some((item) => item.id === session.id)) {
        return {}
      }
      const extras = state.extraSessions[source] ?? []
      const summary: SessionListItem = {
        id: session.id,
        title: session.title,
        source,
        sourceKind: isDsSource(source) ? 'ds' : 'relay',
        sourceLabel: source,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
        size: 0,
        messageCount: session.messages.length,
        attachmentCount: 0,
        pinned: false,
        imported: false,
      }
      return {
        extraSessions: {
          ...state.extraSessions,
          [source]: [summary, ...extras.filter((item) => item.id !== session.id)] as SessionListItem[],
        },
      }
    })
  } else {
    const existing = getSession(sessionId)
    if (!existing) {
      const pendingSessionId = sessionId
      void loadRemoteSession(source, pendingSessionId).then((loaded) => {
        if (!loaded) {
          if (activeSourceId() === source && !getStreamController(pendingSessionId)) {
            showToast({ key: 'sessionLoadFailed' })
          }
          return
        }
        if (activeSourceId() !== source || getStreamController(pendingSessionId)) {
          return
        }
        if (!getSession(pendingSessionId)) {
          showToast({ key: 'sessionLoadFailed' })
          return
        }
        sendMessage(pendingSessionId)
      })
      return true
    }
    if (getStreamController(sessionId)) {
      return false
    }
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
    files: files.map(({ id, serverId, name, size, isImage, mimeType, ocrText }) => ({
      id,
      serverId,
      name,
      size,
      isImage,
      mimeType,
      ...(ocrText !== undefined ? { ocrText } : {}),
      storageId: null,
    })),
    createdAt: now,
  }
  const reply = createReply()
  log.info('chat', '提交消息（远端源）', {
    source,
    sessionId,
    newSession: targetSessionId === null,
    textChars: text.length,
    files: files.length,
  })
  updateSession(sessionId, (session) => ({
    ...appendBranch(session, history.at(-1)?.id ?? null, [question, reply]),
    updatedAt: now,
  }))
  clearSentDraft(targetSessionId)
  // 远端会话不落库，但刚发出的附件要立刻能在本机显示：
  // 先把草稿原件写入 files 缓存，避免首帧取不到而退回文件卡片。
  if (files.length > 0) {
    void db
      .saveFiles(files.map(({ id, blob }) => ({ id, blob })))
      .catch(db.reportStorageError('save sent files'))
  }
  const isNewRemoteSession = targetSessionId === null || pendingRemoteNewSessions.has(sessionId)
  if (isNativeDsSource(source)) {
    void streamNativeDsReply(
      source,
      sessionId,
      reply,
      question,
      files.map(({ id, blob, name, mimeType }) => ({ id, blob, name, mime: mimeType })),
      isNewRemoteSession
    )
    return true
  }
  void streamRemoteReply(
    source,
    sessionId,
    reply,
    question,
    files.map(({ id, blob }) => ({ id, blob })),
    isNewRemoteSession
  )
  return true
}

/**
 * 远端流式回复的公共骨架。
 *
 * 中继聊天、原生 DS 网页、服务端重新生成三条链路的事件语义完全一致
 * （delta / thinking / search → 同一套 AssistantMessage.blocks），
 * 差别只在「请求怎么发」。之前三处各写一份 appendPart / appendSearch / 结束处理，
 * 出现词表与状态口径分叉（`search` vs `TOOL_SEARCH`、重复落 done 等），现在收敛到这里。
 */
const createReplyStream = (sessionId: string, initial: AssistantMessage) => {
  beginStreamKeepAlive()
  const controller = new AbortController()
  let currentId = sessionId
  let reply = initial
  let frame = 0
  let frameIsTimer = false
  // DS 账号的官方流经常按字符推送；先攒到一帧再合并，避免每个字符都复制一遍 blocks
  const pendingParts: { kind: 'text' | 'thinking'; text: string }[] = []
  set((state) => ({ streaming: { ...state.streaming, [sessionId]: controller } }))

  const applyPending = () => {
    if (pendingParts.length === 0) {
      return
    }
    for (const part of pendingParts.splice(0)) {
      reply = appendReplyPart(reply, part.kind, part.text)
    }
  }
  const cancelScheduled = () => {
    if (!frame) {
      return
    }
    if (frameIsTimer) {
      window.clearTimeout(frame)
    } else {
      cancelAnimationFrame(frame)
    }
    frame = 0
  }
  const flush = () => {
    cancelScheduled()
    applyPending()
    updateReply(currentId, reply)
  }
  // 退到后台后 requestAnimationFrame 可能暂停；改用定时器继续刷新与落盘
  const schedule = () => {
    if (frame) {
      return
    }
    if (document.visibilityState === 'hidden') {
      frameIsTimer = true
      frame = window.setTimeout(flush, 40)
    } else {
      frameIsTimer = false
      frame = requestAnimationFrame(flush)
    }
  }
  const onVisibilityChange = () => {
    if (document.visibilityState === 'hidden' && frame && !frameIsTimer) {
      cancelAnimationFrame(frame)
      frame = 0
      schedule()
    }
  }
  document.addEventListener('visibilitychange', onVisibilityChange)
  let flushedFirst = false
  /** 新会话拿到服务端 id 后，后续增量继续写到真实 id 上 */
  const migrate = (nextId?: string) => {
    if (nextId && nextId !== currentId) {
      migrateRemoteSession(currentId, nextId)
      currentId = nextId
    }
  }
  const appendPart = (kind: 'text' | 'thinking', delta: string) => {
    if (!delta) {
      return
    }
    const last = pendingParts.at(-1)
    if (last && last.kind === kind) {
      last.text += delta
    } else {
      pendingParts.push({ kind, text: delta })
    }
    if (!flushedFirst) {
      flushedFirst = true
      flush()
    } else {
      schedule()
    }
  }
  const searchSeen = new Set<string>()
  const openSeen = new Set<string>()
  let searchSeq = 0
  let openSeq = 0
  const appendSearch = (fragment: Record<string, unknown>) => {
    const kind = String(fragment.type ?? '')
    if (kind === 'USAGE_BREAKDOWN') {
      const value = fragment.value
      if (value && typeof value === 'object') {
        reply = { ...reply, usageBreakdown: value as Record<string, unknown> }
        schedule()
      }
      return
    }
    if (kind === 'open' || kind === 'TOOL_OPEN') {
      const rawPages = Array.isArray(fragment.pages)
        ? fragment.pages
        : Array.isArray(fragment.results)
          ? fragment.results
          : fragment.result && typeof fragment.result === 'object'
            ? [fragment.result]
            : []
      const pages = rawPages
        .map((page) => {
          const item = page as Record<string, unknown>
          return {
            id: item.id == null ? undefined : String(item.id),
            url: String(item.url ?? item.source_page_url ?? ''),
            title: String(item.title ?? ''),
            siteIcon: String(item.site_icon ?? item.siteIcon ?? '') || null,
          }
        })
        .filter((page) => page.url)
      const key = pages.map((page) => page.url).join('|')
      if (!pages.length || openSeen.has(key)) {
        return
      }
      openSeen.add(key)
      applyPending()
      const blocks = buildOpenToolBlocks({ pages, toolId: `remote-open-${++openSeq}` })
      if (blocks.length > 0) {
        reply = { ...reply, blocks: [...reply.blocks, ...blocks] }
        schedule()
      }
      return
    }
    const parsed = normalizeSearchFragment(fragment)
    if (!parsed || searchSeen.has(parsed.key)) {
      return
    }
    searchSeen.add(parsed.key)
    // 搜索块有固定顺序：先把已收到的文字落进 blocks，再插搜索结果
    applyPending()
    const blocks = buildSearchToolBlocks({
      kind: parsed.kind,
      queries: parsed.queries,
      results: parsed.results,
      toolId: `remote-search-${++searchSeq}`,
    })
    if (!blocks) {
      return
    }
    reply = { ...reply, blocks: [...reply.blocks, ...blocks] }
    schedule()
  }
  /** 事件回包里带的额外状态（版本 id、模型）直接合并到当前回答 */
  const setReply = (patch: Partial<AssistantMessage>) => {
    reply = { ...reply, ...patch }
  }
  const finish = () => {
    applyPending()
    reply = closeThinking({ ...reply, status: 'done' })
    flush()
  }
  const fail = (error: unknown, label: string) => {
    applyPending()
    const aborted = controller.signal.aborted
    const message = aborted ? '' : error instanceof Error ? error.message : String(error)
    // 只有真正的传输失败才显示“网络异常”；官方/服务端给的业务原因原样展示
    const transport =
      !message || /network|fetch|timeout|超时|连接|offline|interrupted|connection/i.test(message)
    reply = closeThinking({
      ...reply,
      status: aborted ? 'stopped' : 'error',
      ...(message ? { error: { kind: (transport ? 'network' : 'stream') as 'network' | 'stream', message } } : {}),
    })
    flush()
    updateReply(currentId, reply)
    if (message) {
      log.warn('chat', label, { sessionId: currentId, error: message })
    }
  }
  let disposed = false
  const dispose = () => {
    if (disposed) {
      return
    }
    disposed = true
    document.removeEventListener('visibilitychange', onVisibilityChange)
    cancelScheduled()
    set((state) => ({
      streaming: Object.fromEntries(
        Object.entries(state.streaming).filter(([id]) => id !== currentId)
      ),
    }))
    endStreamKeepAlive()
  }

  return {
    controller,
    id: () => currentId,
    migrate,
    appendPart,
    appendSearch,
    setReply,
    finish,
    fail,
    dispose,
  }
}

/** 远端流式回复：事件映射到本地同一套 AssistantMessage.blocks */
const streamRemoteReply = async (
  source: string,
  sessionId: string,
  initial: AssistantMessage,
  question: UserMessage,
  files: { id: string; blob: Blob }[],
  newSession: boolean
) => {
  const stream = createReplyStream(sessionId, initial)
  try {
    // 附件先传到服务端，拿到附件 id 再发；图片顺便补上远端直链，便于直接渲染
    const attachmentIds: string[] = []
    if (files.length > 0) {
      const uploaded = new Map<string, { id: string; url?: string }>()
      const uploadedFiles = await mapLimit(files, 3, async (file) => {
        stream.controller.signal.throwIfAborted()
        const original = question.files.find((item) => item.id === file.id)
        return uploadClientAttachment(
          new File([file.blob], original?.name || 'file', {
            type: original?.mimeType || 'application/octet-stream',
          }),
          { signal: stream.controller.signal }
        )
      })
      files.forEach((file, index) => {
        const uploadedFile = uploadedFiles[index]
        attachmentIds.push(uploadedFile.id)
        uploaded.set(file.id, { id: uploadedFile.id, url: uploadedFile.url })
      })
      updateSession(stream.id(), (session) => ({
        ...session,
        messages: session.messages.map((message) =>
          message.id === question.id && message.role === 'user'
            ? {
                ...message,
                files: message.files.map((item) => {
                  const hit = uploaded.get(item.id)
                  return hit
                    ? { ...item, serverId: hit.id, remoteUrl: absoluteUrl(hit.url) }
                    : item
                }),
              }
            : message
        ),
      }))
    }
    await streamClientChat({
      source,
      // 中继 API 首次对话就带上本地会话 id，服务端才能立刻抄写并在列表里出现；
      // DS 账号的新会话必须让官方创建 id。
      sessionId: isDsSource(source) && newSession ? null : sessionId,
      text: question.content,
      attachmentIds,
      model: remoteModel(source),
      search: initial.search === true,
      thinking: initial.thinking === true,
      signal: stream.controller.signal,
      handlers: {
        onMeta: ({ sessionId: realId }) => {
          pendingRemoteNewSessions.delete(stream.id())
          stream.migrate(realId)
        },
        onDelta: (delta) => stream.appendPart('text', delta),
        onThinking: (delta) => stream.appendPart('thinking', delta),
        onSearch: stream.appendSearch,
        onDone: ({ sessionId: realId, title, messageId, versionId }) => {
          pendingRemoteNewSessions.delete(stream.id())
          stream.migrate(realId)
          stream.setReply({
            status: 'done',
            model: null,
            ...(messageId ? { remoteMessageId: messageId } : {}),
            ...(versionId ? { remoteVersionId: versionId } : {}),
          })
          const id = stream.id()
          updateSession(id, (session) => ({
            ...session,
            title: title || session.title,
            updatedAt: Date.now(),
            messages: session.messages.map((message) =>
              message.id === initial.id && message.role === 'assistant'
                ? ({
                    ...message,
                    status: 'done',
                    ...(messageId ? { remoteMessageId: messageId } : {}),
                    ...(versionId ? { remoteVersionId: versionId } : {}),
                  } as AssistantMessage)
                : message
            ),
          }))
        },
      },
    })
    stream.finish()
    const id = stream.id()
    const finalTitle = getSession(id)?.title
    if (finalTitle) {
      patchSourceSummary(source, id, { title: finalTitle })
    }
    if (isDsSource(source)) {
      void refreshDsSessionFromOfficial(source, id)
    }
    refreshRemoteList(source)
  } catch (error) {
    pendingRemoteNewSessions.delete(stream.id())
    refreshRemoteList(source)
    stream.fail(error, '远端发送失败')
  } finally {
    stream.dispose()
  }
}

/** 本地 DS 网页流式回复：隐藏 WebView 引擎 → 同一套 AssistantMessage.blocks */
/** 限制并发的批量上传：附件多时不再一个等一个，首字更早出来 */
const mapLimit = async <T, R>(
  items: T[],
  limit: number,
  task: (item: T, index: number) => Promise<R>
): Promise<R[]> => {
  const results = new Array<R>(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next
      next += 1
      results[index] = await task(items[index], index)
    }
  })
  await Promise.all(workers)
  return results
}

const streamNativeDsReply = async (
  source: string,
  sessionId: string,
  initial: AssistantMessage,
  question: UserMessage,
  files: { id: string; blob: Blob; name: string; mime: string }[],
  newSession: boolean
) => {
  const stream = createReplyStream(sessionId, initial)
  try {
    const refFileIds = await mapLimit(files.slice(0, 10), 3, (file) =>
      uploadDsWebFile(source, file.blob, file.name, file.mime, stream.controller.signal)
    )
    await streamDsWebChat({
      source,
      sessionId: newSession ? '' : sessionId,
      text: question.content,
      thinking: initial.thinking === true,
      search: initial.search === true,
      refFileIds,
      signal: stream.controller.signal,
      handlers: {
        onMeta: (realId) => {
          pendingRemoteNewSessions.delete(stream.id())
          stream.migrate(realId)
        },
        onDelta: (text) => stream.appendPart('text', text),
        onThinking: (text) => stream.appendPart('thinking', text),
        onSearch: stream.appendSearch,
      },
    })
    stream.setReply({ model: null })
    stream.finish()
    const id = stream.id()
    const title = getSession(id)?.title || ''
    updateSession(id, (session) => ({
      ...session,
      updatedAt: Date.now(),
    }))
    // 官方标题异步生成：不要先用首句“1”占位写进侧边栏，等官方详情/列表返回真实标题再更新
    if (title) {
      patchSourceSummary(source, id, { title })
    }
    void refreshDsSessionFromOfficial(source, id)
    refreshRemoteList(source)
  } catch (error) {
    pendingRemoteNewSessions.delete(stream.id())
    refreshRemoteList(source)
    stream.fail(error, 'DS 网页发送失败')
  } finally {
    stream.dispose()
  }
}

/**
 * 提交指定会话的最新草稿；null 表示新建会话。
 * 同步接收成功才清空草稿，附件原件由会话接管；保存失败仍通过保存入口重试。
 */
export const sendMessage = (targetSessionId: string | null) => {
  if (get().importingHistory || !get().ready) {
    return false
  }
  // 非本地源：消息/流式状态/界面与本地完全一致，只把请求换成 /client/chat
  if (isRemoteSource()) {
    return sendRemoteMessage(targetSessionId)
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
    files: files.map(({ id, serverId, name, size, isImage, mimeType, ocrText }) => ({
      id,
      serverId,
      name,
      size,
      isImage,
      mimeType,
      ...(ocrText !== undefined ? { ocrText } : {}),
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

const regeneratingSessions = new Set<string>()

/** 重新生成当前路径上的回答：在原问题下新增版本，不覆盖旧回答和后续对话。 */
export const regenerateReply = (sessionId: string, messageId?: string) => {
  if (
    get().importingHistory ||
    deletingSessions.has(sessionId) ||
    regeneratingSessions.has(sessionId)
  ) {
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
  regeneratingSessions.add(sessionId)
  updateSession(sessionId, (s) => ({
    ...appendBranch(s, question.id, [reply]),
    updatedAt: Date.now(),
  }))
  persist(sessionId)
  void streamReply(sessionId, reply, { history, question }).finally(() => {
    regeneratingSessions.delete(sessionId)
  })
}

/**
 * 重新生成的统一入口：按当前源选路，界面只关心「能不能重生成」。
 * - 本地：本机重新请求
 * - 本地 DS 网页账号：原生层直接调官方 regenerate（中继拿不到本机令牌）
 * - 中继 / 服务器 DS：服务端 /regenerate
 */
export const regenerateAnswer = (sessionId: string, messageId?: string) => {
  const source = activeSourceId()
  if (isNativeDsSource(source)) {
    regenerateNativeDsReply(sessionId, messageId)
    return
  }
  if (source !== 'local') {
    regenerateRemoteReply(sessionId, messageId)
    return
  }
  regenerateReply(sessionId, messageId)
}

/** 本地 DS 账号的重新生成：同一提问下新增回答，旧回答作为兄弟版本保留 */
const isOfficialNumericId = (value: string | undefined | null): value is string =>
  Boolean(value && /^\d+$/.test(value))

/** 新会话刚发出就被停止时，本地回答还没有官方 id：回源拿到真实官方回答 id 再重新生成 */
const resolveOfficialReplyId = async (source: string, sessionId: string): Promise<string> => {
  try {
    const detail = await fetchClientSession(source, sessionId)
    const assistant = [...(detail.messages ?? [])]
      .reverse()
      .find((message) => message.role === 'assistant')
    const id = assistant?.remoteMessageId ?? assistant?.id ?? ''
    return isOfficialNumericId(id) ? id : ''
  } catch {
    return ''
  }
}

export const regenerateNativeDsReply = (sessionId: string, messageId?: string) => {
  if (
    get().importingHistory ||
    deletingSessions.has(sessionId) ||
    getStreamController(sessionId) ||
    regeneratingSessions.has(sessionId)
  ) {
    return
  }
  const session = getSession(sessionId)
  if (!session) {
    return
  }
  const path = getVisibleMessages(session)
  const index =
    messageId === undefined ? path.length - 1 : path.findIndex((m) => m.id === messageId)
  const question = path[index - 1]
  const target = path[index]
  if (question?.role !== 'user' || target?.role !== 'assistant') {
    return
  }
  const source = activeSourceId()
  regeneratingSessions.add(sessionId)
  const run = async () => {
    try {
      let chatId = isOfficialNumericId(target.remoteMessageId) ? target.remoteMessageId : ''
      if (!chatId) {
        chatId = await resolveOfficialReplyId(source, sessionId)
      }
      if (!chatId) {
        showToast(translate('replyNotReadyYet'))
        return
      }
      if (activeSourceId() !== source || getStreamController(sessionId)) {
        return
      }
      const reply: AssistantMessage = {
        ...createReply(),
        remoteMessageId: chatId,
      }
      updateSession(sessionId, (s) => ({
        ...appendBranch(s, question.id, [reply]),
        updatedAt: Date.now(),
      }))
      await streamNativeRegenerate(
        source,
        sessionId,
        reply,
        chatId,
        isOfficialNumericId(question.remoteMessageId) ? question.remoteMessageId : ''
      )
    } finally {
      regeneratingSessions.delete(sessionId)
    }
  }
  void run()
}

/** 本地 DS 账号重新生成：事件与发送同一套流骨架；结束后不覆盖本地旧回答 */
const streamNativeRegenerate = async (
  source: string,
  sessionId: string,
  initial: AssistantMessage,
  chatMessageId: string,
  parentMessageId: string
) => {
  const stream = createReplyStream(sessionId, initial)
  let limited = false
  try {
    await regenerateDsWebChat({
      source,
      sessionId,
      chatMessageId,
      parentMessageId,
      thinking: initial.thinking === true,
      search: initial.search === true,
      signal: stream.controller.signal,
      handlers: {
        onDelta: (text) => stream.appendPart('text', text),
        onThinking: (text) => stream.appendPart('thinking', text),
        onSearch: stream.appendSearch,
      },
    })
    stream.setReply({ model: null })
    stream.finish()
    refreshRemoteList(source)
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error)
    limited = /上限|限制|频繁|limit|too frequent|too many/i.test(text)
    stream.fail(error, '本地 DS 重新生成失败')
    if (limited) {
      showToast(text)
      removeFailedReply(sessionId, initial.id)
    }
  } finally {
    stream.dispose()
    if (!limited && !stream.controller.signal.aborted) {
      // 即使流失败也回源：官方可能已经生成成功，只是连接中断；
      // 但用户主动停止时不能回源，否则会把已停止的回答替换成官方继续生成后的完整内容。
      void refreshDsSessionAfterRegenerate(source, sessionId, chatMessageId, initial.id).then((ok) => {
        if (!ok) {removeFailedReply(sessionId, initial.id)}
      })
    }
  }
}

/** 远端来源的重新生成：交给服务端替换最后一条回答，不追加新的用户消息 */
export const regenerateRemoteReply = (sessionId: string, messageId?: string) => {
  if (
    get().importingHistory ||
    deletingSessions.has(sessionId) ||
    getStreamController(sessionId) ||
    regeneratingSessions.has(sessionId)
  ) {
    return
  }
  const session = getSession(sessionId)
  if (!session) {
    return
  }
  const path = getVisibleMessages(session)
  const index =
    messageId === undefined ? path.length - 1 : path.findIndex((m) => m.id === messageId)
  const question = path[index - 1]
  const target = path[index]
  if (question?.role !== 'user' || target?.role !== 'assistant') {
    return
  }
  const source = activeSourceId()
  regeneratingSessions.add(sessionId)
  const run = async () => {
    try {
      const ds = isDsSource(source)
      let remoteId = target.remoteMessageId ?? target.id
      if (ds) {
        remoteId = isOfficialNumericId(target.remoteMessageId) ? target.remoteMessageId : ''
        if (!remoteId) {
          remoteId = await resolveOfficialReplyId(source, sessionId)
        }
        if (!remoteId) {
          showToast(translate('replyNotReadyYet'))
          return
        }
      }
      if (activeSourceId() !== source || getStreamController(sessionId)) {
        return
      }
      const reply: AssistantMessage = {
        ...createReply(),
        remoteMessageId: remoteId,
      }
      updateSession(sessionId, (s) => ({
        ...appendBranch(s, question.id, [reply]),
        updatedAt: Date.now(),
      }))
      await streamRemoteRegenerate(source, sessionId, reply)
    } finally {
      regeneratingSessions.delete(sessionId)
    }
  }
  void run()
}

const streamRemoteRegenerate = async (
  source: string,
  sessionId: string,
  initial: AssistantMessage
) => {
  const stream = createReplyStream(sessionId, initial)
  let limited = false
  try {
    await regenerateClientSession({
      source,
      sessionId,
      messageId: initial.remoteMessageId,
      model: remoteModel(source),
      search: initial.search === true,
      thinking: initial.thinking === true,
      signal: stream.controller.signal,
      handlers: {
        onDelta: (delta) => stream.appendPart('text', delta),
        onThinking: (delta) => stream.appendPart('thinking', delta),
        onSearch: stream.appendSearch,
        onDone: ({ versionId }) => {
          stream.setReply({
            status: 'done',
            model: null,
            remoteVersionId: versionId || initial.remoteVersionId,
          })
        },
      },
    })
    stream.finish()
    refreshRemoteList(source)
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error)
    limited = /上限|限制|频繁|limit|too frequent|too many/i.test(text)
    stream.fail(error, '远端重新生成失败')
    if (limited) {
      showToast(text)
      removeFailedReply(sessionId, initial.id)
    }
  } finally {
    stream.dispose()
  }
  if (limited || stream.controller.signal.aborted) {
    return
  }
  // 失败也回源一次：官方/服务端可能已完成，只是流中断；
  // 用户主动停止时跳过快照刷新，避免停止结果被完整输出覆盖。
  if (isDsSource(source)) {
    void refreshDsSessionAfterRegenerate(source, sessionId, initial.remoteMessageId ?? '', initial.id).then((ok) => {
      if (!ok) {removeFailedReply(sessionId, initial.id)}
    })
  } else {
    const epoch = historyEpoch
    void (async () => {
      try {
        const updated = await fetchClientSession(source, sessionId)
        if (
          epoch !== historyEpoch ||
          activeSourceId() !== source ||
          getStreamController(sessionId) ||
          deletingSessions.has(sessionId)
        ) {
          return
        }
        const latest = getSession(sessionId)
        if (!latest || !latest.messages.some((message) => message.id === initial.id)) {
          return
        }
        replaceRemoteSession(updated)
      } catch {
        // 同步失败不影响已显示的新回答
      }
      if (epoch === historyEpoch && !getStreamController(sessionId)) {
        removeFailedReply(sessionId, initial.id)
      }
    })()
  }
}

/** 编辑提问后新增同父版本，保留原文件；旧问题的所有回答与后续对话仍可切回。 */
/** DS 编辑提问：官方 edit_message 建立新分支，流式收完后整份回源 */
const editDsReply = async (
  sessionId: string,
  initial: AssistantMessage,
  remoteMessageId: string,
  prompt: string
) => {
  const source = activeSourceId()
  const stream = createReplyStream(sessionId, initial)
  const { thinking, search } = useSettings.getState()
  try {
    const handlers = {
      onMeta: () => {},
      onDelta: (text: string) => stream.appendPart('text', text),
      onThinking: (text: string) => stream.appendPart('thinking', text),
      onSearch: stream.appendSearch,
    }
    if (isNativeDsSource(source)) {
      await editDsWebChat({
        source,
        sessionId,
        messageId: remoteMessageId,
        prompt,
        thinking,
        search,
        signal: stream.controller.signal,
        handlers,
      })
    } else {
      await editClientSession({
        source,
        sessionId,
        messageId: remoteMessageId,
        prompt,
        search,
        thinking,
        signal: stream.controller.signal,
        handlers,
      })
    }
    stream.setReply({ model: null })
    stream.finish()
    refreshRemoteList(source)
    void refreshDsSessionFromOfficial(source, sessionId)
  } catch (error) {
    stream.fail(error, '编辑提问失败')
  } finally {
    stream.dispose()
  }
}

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
  const remote = isRemoteSource()
  const remoteMessageId = previous.remoteMessageId
  if (remote && !remoteMessageId) {
    return false
  }
  const question: UserMessage = {
    id: createId(),
    role: 'user',
    content: text,
    files: previous.files,
    createdAt: Date.now(),
    ...(remoteMessageId ? { remoteMessageId } : {}),
  }
  const reply = createReply()
  updateSession(sessionId, (s) => ({
    ...appendBranch(s, path[index - 1]?.id ?? null, [question, reply]),
    updatedAt: Date.now(),
  }))
  persist(sessionId)
  if (remote && remoteMessageId) {
    void editDsReply(sessionId, reply, remoteMessageId, text)
    return true
  }
  void streamReply(sessionId, reply, { history: path.slice(0, index), question })
  return true
}

export const setMessageFeedback = (
  sessionId: string,
  messageId: string,
  feedback: 'like' | 'dislike' | undefined
) => {
  updateSession(sessionId, (session) => ({
    ...session,
    messages: session.messages.map((message) =>
      message.id === messageId && message.role === 'assistant'
        ? { ...message, feedback }
        : message
    ),
  }))
}

const REMOTE_VERSION_PREFS_KEY = 'chat-demo:remote-version-selections'
type VersionPrefs = Record<string, Record<string, string>>

const loadVersionPrefs = (): VersionPrefs => {
  try {
    const raw = localStorage.getItem(REMOTE_VERSION_PREFS_KEY)
    if (!raw) {return {}}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {return {}}
    return parsed as VersionPrefs
  } catch {
    return {}
  }
}

const saveVersionPrefs = (prefs: VersionPrefs) => {
  try {
    localStorage.setItem(REMOTE_VERSION_PREFS_KEY, JSON.stringify(prefs))
  } catch {
    // ignore storage failures
  }
}

const setVersionPref = (sessionId: string, questionKey: string, versionId: string | null) => {
  const prefs = loadVersionPrefs()
  const sessionPrefs = { ...(prefs[sessionId] ?? {}) }
  const nextSessionPrefs = versionId
    ? { ...sessionPrefs, [questionKey]: versionId }
    : Object.fromEntries(Object.entries(sessionPrefs).filter(([key]) => key !== questionKey))
  prefs[sessionId] = nextSessionPrefs
  saveVersionPrefs(prefs)
}

const applyVersionPrefs = (session: Session): Session => {
  if (!session.source || session.source === 'local') {
    return session
  }
  const prefs = loadVersionPrefs()[session.id]
  if (!prefs) {
    return session
  }
  let next = session
  for (const message of next.messages) {
    if (message.role !== 'assistant' || !message.remoteVersionId) {
      continue
    }
    const parent = message.parentId ? next.messages.find((item) => item.id === message.parentId) : undefined
    if (!parent || parent.role !== 'user') {
      continue
    }
    const key = parent.remoteMessageId || parent.id
    if (prefs[key] !== message.remoteVersionId) {
      continue
    }
    next = selectVersion(next, message.id)
  }
  return next
}

export const selectMessageVersion = (sessionId: string, messageId: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return
  }
  if (getStreamController(sessionId)) {
    return
  }
  const session = getSession(sessionId)
  const message = session?.messages.find((item) => item.id === messageId)
  if (!session || !message) {
    return
  }
  const parent = message.parentId
    ? session.messages.find((item) => item.id === message.parentId)
    : undefined
  const questionKey = parent?.role === 'user' ? parent.remoteMessageId || parent.id : ''
  const previousSelected = parent?.selectedChildId
  const previousRootMessageId = session.rootMessageId
  const nextRootMessageId = selectVersion(session, messageId).rootMessageId
  if (isRemoteSource() && message.role === 'assistant' && message.remoteVersionId && questionKey) {
    setVersionPref(sessionId, questionKey, message.remoteVersionId)
  }
  updateSession(sessionId, (current) => selectVersion(current, messageId))
  persist(sessionId)
  if (
    isRemoteSource() &&
    message.role === 'assistant' &&
    message.remoteMessageId &&
    message.remoteVersionId
  ) {
    void clientSessionAction(activeSourceId(), sessionId, {
      action: 'selectVersion',
      messageId: message.remoteMessageId,
      versionId: message.remoteVersionId,
    }).catch((error) => {
      logError('chat', '切换远端回答版本失败', error)
      if (questionKey) {
        const pref = loadVersionPrefs()[sessionId]?.[questionKey]
        if (pref === undefined || pref === message.remoteVersionId) {
          setVersionPref(sessionId, questionKey, null)
        }
      }
      updateSession(sessionId, (current) => {
        const currentParent = parent
          ? current.messages.find((item) => item.id === parent.id)
          : undefined
        // 用户已经再次切换版本时不要再把界面回滚到更旧的选择
        if (!currentParent || currentParent.selectedChildId !== message.id) {
          return current
        }
        return {
          ...current,
          rootMessageId:
            current.rootMessageId === nextRootMessageId
              ? previousRootMessageId
              : current.rootMessageId,
          messages: current.messages.map((item) =>
            item.id === parent?.id ? { ...item, selectedChildId: previousSelected } : item
          ),
        }
      })
    })
  }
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
  if ((session.source ?? 'local') !== 'local' || activeSourceId() !== 'local') {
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
/** 写回 Pro 模型图片 OCR 识别文字，后续发送直接复用 */
const saveOcrTexts = (sessionId: string, ocrTexts: Map<string, string>) => {
  if (ocrTexts.size === 0) {
    return
  }
  updateSession(sessionId, (session) => ({
    ...session,
    messages: session.messages.map((message) =>
      message.role === 'user' && message.files.some((file) => ocrTexts.has(file.id))
        ? {
            ...message,
            files: message.files.map((file) =>
              ocrTexts.has(file.id) ? { ...file, ocrText: ocrTexts.get(file.id) ?? '' } : file
            ),
          }
        : message
    ),
  }))
  persist(sessionId)
}

const ensureServerId = async (apiKey: string, file: FileAttachment): Promise<string | null> => {
  if (file.serverId) {
    return file.serverId
  }
  const task = useUploads.getState().tasks[file.id]
  if (task?.status === 'done' && task.serverId) {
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

const prepareFiles = async (
  sessionId: string,
  request: Request,
  signal: AbortSignal,
  proMode = false
) => {
  if (signal.aborted) {
    throw signal.reason ?? new DOMException('Aborted', 'AbortError')
  }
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
  const ocrTexts = new Map<string, string>()
  const ocrOne = async (file: FileAttachment, ocrSignal: AbortSignal): Promise<string> => {
    if (file.ocrText) {
      ocrTexts.set(file.id, file.ocrText)
      return file.ocrText
    }
    const cached = ocrTexts.get(file.id)
    if (cached !== undefined) {
      return cached
    }
    const blob = await db.loadFile(file.id)
    if (!blob) {
      throw new Error(translate('ocrLocalImageMissing'))
    }
    const imageFile = new File([blob], file.name || 'image.png', {
      type: file.mimeType || blob.type || 'image/jpeg',
    })
    const text = await ocrImage(apiKey, imageFile, ocrSignal)
    ocrTexts.set(file.id, text)
    return text
  }
  const uploads = Promise.allSettled(
    request.question.files.map(async (file) => {
      // Pro 模型不支持直接传入图片，只走 OCR API 提取文字
      if (proMode && file.isImage) {
        await Promise.race([ocrOne(file, signal), aborted])
        return
      }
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
  const pendingOcr = new Map<string, FileAttachment>()
  // 倒序找最近的历史附件：不能用 toReversed()，Chrome 110 以下（安卓 13 出厂 WebView）没有这个方法
  const rounds = getContextRounds(request.history)
  for (let index = rounds.length - 1; index >= 0; index -= 1) {
    const [user] = rounds[index]
    for (const file of user.files) {
      if (proMode && file.isImage) {
        if (!file.ocrText && !ocrTexts.has(file.id) && !pendingOcr.has(file.id)) {
          pendingOcr.set(file.id, file)
        }
        continue
      }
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

  for (const file of pendingOcr.values()) {
    signal.throwIfAborted()
    try {
      await Promise.race([ocrOne(file, signal), aborted])
    } catch {
      signal.throwIfAborted()
    }
  }
  saveOcrTexts(sessionId, ocrTexts)

  // 用补齐后的会话重新取历史与提问，保证请求里都是 serverId
  const session = getSession(sessionId)
  const resolve = <T extends Message>(message: T): T =>
    (session?.messages.find((m) => m.id === message.id) as T | undefined) ?? message
  return {
    history: request.history.map(resolve),
    question: resolve(request.question),
    prefix: request.prefix,
    ocrTexts,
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

  const model = initial.model ?? currentModel()
  let ocrNoticeShown = false
  try {
    for (let attempt = 0; ; attempt += 1) {
      /** 附件补齐前出错属于上传失败，请求还没有发出 */
      let preparing = true
      let receivedContent = false
      try {
        const proMode = !isFlashLikeModel(model)
        const prepared = await prepareFiles(sessionId, request, controller.signal, proMode)
        preparing = false
        const requestSettings = useSettings.getState()
        const localAccount =
          useSources.getState().activeSource === 'local' ? getActiveLocalAccount() : null
        const localAuth = localAccount
          ? {
              mode: localAccount.type === 'dsh' ? ('account' as const) : ('apikey' as const),
              token: localAccount.token,
              apiKey: localAccount.key,
              baseUrl: localAccount.type === 'api' ? localAccount.baseUrl : null,
            }
          : null
        /**
         * 只有 Flash 系模型支持三样东西，其它模型带上任何一个都会被上游 400 拒掉：
         * `deepseek_web_search` / `deepseek_read_url` 工具、标题生成、`latest_reminder` 角色。
         * 中继自定义模型按名字判断能力，所以这里统一走 isFlashLikeModel。
         */
        const supportsServerTools = isFlashLikeModel(model)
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
        const applyOcr = <T extends Message>(message: T): T => {
          if (!proMode || message.role !== 'user') {
            return message
          }
          const imageFiles = message.files.filter((file) => file.isImage)
          if (imageFiles.length === 0) {
            return message
          }
          if (!ocrNoticeShown) {
            ocrNoticeShown = true
            showToast(translate('proImageOcrNotice'))
          }
          const parts = imageFiles.map((file) => {
            const text = (file.ocrText ?? prepared.ocrTexts.get(file.id) ?? '').trim()
            return text
              ? translate('ocrImageText', { name: file.name, text })
              : translate('ocrImageNoText', { name: file.name })
          })
          return {
            ...message,
            content: [message.content, ...parts].filter((part) => part.trim()).join('\n\n'),
            files: message.files.filter((file) => !file.isImage),
          } as T
        }
        const messages = toRequestMessages(
          prepared.history.map(applyOcr),
          applyOcr(prepared.question),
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
        let flushedFirst = false
        for (;;) {
          try {
            const events = streamMessage(
              requestSettings.apiKey ?? '',
              payload,
              controller.signal,
              control,
              control.streamId ?? undefined,
              sessionId,
              attachmentMap,
              localAuth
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
              const hasContent =
                event.type === 'content_block_start' || event.type === 'content_block_delta'
              if (!flushedFirst && hasContent) {
                flushedFirst = true
                flush()
              } else if (document.visibilityState === 'hidden') {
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
