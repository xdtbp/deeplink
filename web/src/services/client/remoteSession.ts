import { translate } from '../../i18n/index.js'
import { readServerSentEvents } from '../api/sse.js'
import { loadFile, saveFiles } from '../chat/db.js'
import { fetchRemoteBlob } from '../remoteFiles.js'
import { normalizeAnyBlocks } from '../chat/searchBlocks.js'
import { isImageAttachment } from '../../utils/fileType.js'
import { absoluteUrl, clientFetch, clientRequest } from './api.js'
import { dsSessionAction, dsShareSession, dsFeedbackMessage, fetchDsWebDetail, isNativeDsSource } from './dsWeb.js'
import type {
  ApiSessionFile,
  ApiSessionMessage,
  SessionDetail,
  SessionListItem,
  SourceId,
  UploadedAttachment,
} from './types.js'
import type {
  AssistantMessage,
  FileAttachment,
  Message,
  Session,
  SessionSummary,
  UserMessage,
} from '../chat/types.js'

/**
 * 非本地源（relay / ds:<id>）的会话读写。
 *
 * 只提供「数据搬运」：拉正文、发消息（SSE）、上传附件、会话动作。
 * 界面与状态统一走本地那套 chat store，不再单独维护一份远端会话状态。
 */

const toFileAttachment = (file: ApiSessionFile): FileAttachment => {
  const isImage = isImageAttachment({
    isImage: file.isImage,
    isImageSnake: file.is_image,
    kind: file.kind,
    mime: file.mime,
    name: file.name,
  })
  return {
    id: file.id,
    serverId: file.id,
    name: file.name,
    size: file.size,
    isImage,
    mimeType: file.mime,
    storageId: null,
    remoteUrl: absoluteUrl(file.url),
  }
}

/** 服务端消息 → 本地渲染结构（文本 + 思考块） */
export const toLocalMessage = (message: ApiSessionMessage): Message => {
  if (message.role === 'user') {
    // 服务端会同时返回官方 file- 和归档 file_ 两份引用；同名时优先用带 URL 的归档件，
    // 但不同 id 的同名文件各自保留，避免误删真实存在的另一份附件
    const files = message.files ?? []
    const archiveNames = new Set(
      files.filter((file) => file.id.startsWith('file_')).map((file) => file.name)
    )
    const unique = new Map<string, ApiSessionFile>()
    for (const file of files) {
      if (file.id.startsWith('file-') && archiveNames.has(file.name)) {
        continue
      }
      const current = unique.get(file.id)
      if (!current || (!current.url && file.url)) {
        unique.set(file.id, file)
      }
    }
    const user: UserMessage = {
      id: message.id,
      role: 'user',
      content: message.content ?? '',
      files: [...unique.values()].map(toFileAttachment),
      createdAt: message.createdAt ?? Date.now(),
      ...(message.remoteMessageId ? { remoteMessageId: message.remoteMessageId } : {}),
    }
    return user
  }
  const blocks = normalizeAnyBlocks(message.blocks)
  if (blocks.length === 0) {
    if (message.thinking) {
      blocks.push({ type: 'thinking', thinking: message.thinking })
    }
    if (message.content) {
      blocks.push({ type: 'text', text: message.content })
    }
  }
  return {
    id: message.id,
    role: 'assistant',
    createdAt: message.createdAt ?? Date.now(),
    model: null,
    prefix: false,
    status: message.status === 'error' ? 'error' : 'done',
    blocks,
    ...(message.feedback === 'like' || message.feedback === 'dislike'
      ? { feedback: message.feedback }
      : {}),
    ...(message.usageBreakdown ? { usageBreakdown: message.usageBreakdown } : {}),
    ...(typeof message.accumulatedTokenUsage === 'number'
      ? { accumulatedTokenUsage: message.accumulatedTokenUsage }
      : {}),
  }
}

/**
 * 服务端会话详情 → 本地 Session。
 * 2.20.7 的回答版本展开成同一提问下的兄弟消息，复用本地分支切换逻辑。
 */
const cleanSessionTitle = (value: string | null | undefined) => {
  const title = String(value ?? '').trim()
  return title && title !== 'null' && title !== 'undefined' ? title : ''
}

export const toLocalSession = (detail: SessionDetail): Session => {
  const output: Message[] = []
  const chain: Message[] = []
  let question: UserMessage | null = null
  for (const raw of detail.messages ?? []) {
    if (raw.role === 'user') {
      const user = toLocalMessage(raw) as UserMessage
      user.parentId = chain.at(-1)?.id ?? null
      output.push(user)
      chain.push(user)
      question = user
      continue
    }
    if (raw.role !== 'assistant') {
      continue
    }
    const questionId = question?.id ?? chain.at(-1)?.id ?? null
    const versions = raw.versions?.length ? raw.versions : null
    if (versions) {
      const activeId = raw.activeVersionId
      let active: AssistantMessage | null = null
      for (let index = 0; index < versions.length; index += 1) {
        const version = versions[index]
        const blocks = normalizeAnyBlocks(version.blocks)
        const fallback =
          blocks.length > 0
            ? blocks
            : [
                ...(version.thinking ? [{ type: 'thinking' as const, thinking: version.thinking }] : []),
                ...(version.content ? [{ type: 'text' as const, text: version.content }] : []),
              ]
        const isActive = activeId ? version.id === activeId : index === versions.length - 1
        const message: AssistantMessage = {
          id: isActive ? raw.id : version.id,
          role: 'assistant',
          createdAt: version.createdAt ?? raw.createdAt,
          model: null,
          prefix: false,
          status: 'done',
          blocks: fallback,
          parentId: questionId,
          remoteMessageId: version.remoteMessageId || raw.remoteMessageId || raw.id,
          remoteVersionId: version.id,
          ...(version.usageBreakdown ? { usageBreakdown: version.usageBreakdown } : {}),
          ...(typeof version.accumulatedTokenUsage === 'number'
            ? { accumulatedTokenUsage: version.accumulatedTokenUsage }
            : {}),
        }
        output.push(message)
        if (isActive) {
          active = message
        }
      }
      if (active) {
        if (question) {
          question.selectedChildId = active.id
        }
        chain.push(active)
      }
    } else {
      const message = toLocalMessage(raw) as AssistantMessage
      message.parentId = questionId
      message.remoteMessageId = raw.remoteMessageId || raw.id
      message.remoteVersionId = raw.activeVersionId
      if (question) {
        question.selectedChildId = message.id
      }
      output.push(message)
      chain.push(message)
    }
    question = null
  }
  for (let index = 0; index < chain.length - 1; index += 1) {
    chain[index].selectedChildId = chain[index + 1].id
  }
  return {
    id: detail.session.id,
    title: cleanSessionTitle(detail.session.title),
    createdAt: detail.session.createdAt,
    updatedAt: detail.session.updatedAt,
    pinned: detail.session.pinned,
    messages: output,
    rootMessageId: chain[0]?.id ?? null,
    source: detail.session.source,
  }
}

/** 旧版把远端分支缓存在 localStorage，会与官方版本表叠加出幽灵重新生成；一次性清空 */
const LEGACY_BRANCH_CACHE_PREFIX = 'chat-demo:remote-branches:'
let branchCachePurged = false
const purgeLegacyBranchCache = () => {
  if (branchCachePurged) {
    return
  }
  branchCachePurged = true
  try {
    const keys: string[] = []
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index)
      if (key?.startsWith(LEGACY_BRANCH_CACHE_PREFIX)) {
        keys.push(key)
      }
    }
    keys.forEach((key) => localStorage.removeItem(key))
  } catch {
    // 存储不可用时忽略
  }
}

/** 复制远端会话到本地时，把附件原件也落到 IndexedDB，换设备/离线时仍可查看；返回失败数 */
export const archiveRemoteSessionFiles = async (session: Session): Promise<number> => {
  let missing = 0
  const jobs: { id: string; remoteUrl: string }[] = []
  const seen = new Set<string>()
  for (const message of session.messages) {
    if (message.role !== 'user') {
      continue
    }
    for (const file of message.files) {
      if (!file.remoteUrl || file.storageId || seen.has(file.id)) {
        continue
      }
      seen.add(file.id)
      jobs.push({ id: file.id, remoteUrl: file.remoteUrl })
    }
  }
  // 附件并行归档，最多 4 个并发，避免几十个附件串行等待
  let next = 0
  const worker = async () => {
    for (;;) {
      const index = next++
      if (index >= jobs.length) {
        return
      }
      const job = jobs[index]
      try {
        if (await loadFile(job.id)) {
          continue
        }
        const blob = await fetchRemoteBlob(job.remoteUrl)
        await saveFiles([{ id: job.id, blob }])
      } catch {
        // 单个附件失败不影响整个会话复制，仍保留远程地址
        missing += 1
      }
    }
  }
  const workers = Array.from({ length: Math.min(4, jobs.length) }, () => worker())
  await Promise.all(workers)
  return missing
}

export const fetchClientSession = async (source: SourceId, id: string): Promise<Session> => {
  purgeLegacyBranchCache()
  if (isNativeDsSource(source)) {
    const detail = await fetchDsWebDetail(source, id)
    return toLocalSession(detail)
  }
  const detail = await clientRequest<SessionDetail>(
    `/api/v1/client/sessions/${encodeURIComponent(source)}/${encodeURIComponent(id)}`,
    { timeoutMs: 30000 }
  )
  return toLocalSession(detail)
}

/** 服务端列表项 → 侧边栏共用的摘要结构 */
export const toSummary = (item: SessionListItem): SessionSummary => ({
  id: item.id,
  title: item.title,
  createdAt: item.createdAt,
  updatedAt: item.updatedAt,
  pinned: item.pinned === true,
  source: item.source,
  sourceKind: item.sourceKind,
  sourceLabel: item.sourceLabel,
  messageCount: item.messageCount,
  attachmentCount: item.attachmentCount,
  size: item.size,
  imported: item.imported,
  capabilities: item.capabilities,
})

/** 上传聊天/迁移附件，返回服务端附件 id */
export const uploadClientAttachment = async (
  file: File,
  options: { signal?: AbortSignal } = {}
): Promise<UploadedAttachment> => {
  const form = new FormData()
  form.append('file', file, file.name)
  return clientRequest<UploadedAttachment>('/api/v1/client/attachments', {
    method: 'POST',
    body: form,
    timeoutMs: 120000,
    signal: options.signal,
  })
}

export type SessionAction =
  | { action: 'rename'; title: string }
  | { action: 'pin'; pinned: boolean }
  | { action: 'delete' }
  | { action: 'selectVersion'; messageId: string; versionId: string }

/** 会话动作（2.19.3 起支持）：官方改名/置顶/删除 + 本地缓存同步 */
export const clientSessionAction = async (
  source: SourceId,
  id: string,
  body: SessionAction
): Promise<void> => {
  if (isNativeDsSource(source)) {
    if (body.action === 'selectVersion') {
      return
    }
    await dsSessionAction(source, id, body)
    return
  }
  await clientRequest(`/api/v1/client/sessions/${encodeURIComponent(source)}/${encodeURIComponent(id)}/actions`, {
    method: 'POST',
    body: JSON.stringify(body),
    timeoutMs: 30000,
  })
}

/** 分享 DS 会话，返回公开链接 */
export const shareClientSession = async (
  source: SourceId,
  id: string,
  messageIds: string[]
): Promise<string> => {
  if (isNativeDsSource(source)) {
    return dsShareSession(source, id, messageIds)
  }
  const result = await clientRequest<{ url?: string }>(
    `/api/v1/client/sessions/${encodeURIComponent(source)}/${encodeURIComponent(id)}/actions`,
    {
      method: 'POST',
      body: JSON.stringify({ action: 'share', messageIds }),
      timeoutMs: 30000,
    }
  )
  return result.url || ''
}

/** 回答反馈：like / dislike / null */
export const feedbackClientMessage = async (
  source: SourceId,
  id: string,
  messageId: string,
  type: 'like' | 'dislike' | null
): Promise<void> => {
  if (isNativeDsSource(source)) {
    await dsFeedbackMessage(source, id, messageId, type)
    return
  }
  await clientRequest(`/api/v1/client/sessions/${encodeURIComponent(source)}/${encodeURIComponent(id)}/actions`, {
    method: 'POST',
    body: JSON.stringify({ action: 'feedback', messageId, type }),
    timeoutMs: 20000,
  })
}

type ChatPayload = {
  sessionId?: string
  messageId?: string
  title?: string
  text?: string
  message?: string
  versionId?: string
}

export type ClientChatHandlers = {
  onMeta?: (payload: { sessionId: string }) => void
  onDelta?: (text: string) => void
  onThinking?: (text: string) => void
  onDone?: (payload: {
    sessionId?: string
    title?: string
    versionId?: string
    messageId?: string
  }) => void
  onSearch?: (payload: Record<string, unknown>) => void
}

/** 发一个 SSE 请求并消费事件；两条链路（chat / regenerate）只差路径与 body */
const postChatStream = async (
  path: string,
  body: unknown,
  signal: AbortSignal,
  handlers: ClientChatHandlers
): Promise<void> => {
  const response = await clientFetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify(body),
    signal,
  })
  if (!response.ok) {
    throw new Error(await readErrorDetail(response))
  }
  if (!response.body) {
    throw new Error(translate('clientEmptyResponse'))
  }
  await consumeChatEvents(response.body, signal, handlers)
}

/** 非 2xx 的错误体统一读成一句人话，读不出来就退回状态码 */
const readErrorDetail = async (response: Response): Promise<string> => {
  try {
    const raw = await response.text()
    const parsed = JSON.parse(raw) as { error?: { message?: string } }
    return parsed.error?.message || `HTTP ${response.status}`
  } catch {
    return `HTTP ${response.status}`
  }
}

/** 统一发送：POST /client/chat（SSE），只发本轮用户内容，上下文由服务端按源处理 */
export const streamClientChat = async ({
  source,
  sessionId,
  text,
  attachmentIds,
  model,
  search,
  thinking,
  signal,
  handlers,
}: {
  source: SourceId
  sessionId: string | null
  text: string
  attachmentIds: string[]
  model: string
  search: boolean
  thinking: boolean
  signal: AbortSignal
  handlers: ClientChatHandlers
}): Promise<void> =>
  postChatStream(
    '/api/v1/client/chat',
    {
      source,
      sessionId,
      model,
      copyMode: 'auto',
      stream: true,
      search,
      thinking,
      // 兼容服务端对工具字段的识别；DS 以 search 为准
      tools: search ? [{ type: 'web_search' }] : undefined,
      messages: [{ role: 'user', content: text, attachments: attachmentIds }],
    },
    signal,
    handlers
  )

/** 2.20.7：重新生成指定回答，不追加新的用户消息 */
export const regenerateClientSession = async ({
  source,
  sessionId,
  messageId,
  model,
  search,
  thinking,
  signal,
  handlers,
}: {
  source: SourceId
  sessionId: string
  messageId?: string
  model: string
  search: boolean
  thinking: boolean
  signal: AbortSignal
  handlers: ClientChatHandlers
}): Promise<void> =>
  postChatStream(
    `/api/v1/client/sessions/${encodeURIComponent(source)}/${encodeURIComponent(sessionId)}/regenerate`,
    { messageId, model, search, thinking, stream: true },
    signal,
    handlers
  )

/** 编辑 DS 提问并从该点重新生成 */
export const editClientSession = async ({
  source,
  sessionId,
  messageId,
  prompt,
  search,
  thinking,
  signal,
  handlers,
}: {
  source: SourceId
  sessionId: string
  messageId: string
  prompt: string
  search: boolean
  thinking: boolean
  signal: AbortSignal
  handlers: ClientChatHandlers
}): Promise<void> =>
  postChatStream(
    `/api/v1/client/sessions/${encodeURIComponent(source)}/${encodeURIComponent(sessionId)}/edit`,
    { messageId, prompt, search, thinking, stream: true },
    signal,
    handlers
  )

/** 所有 /client/chat 与 /regenerate 共用的 SSE 事件分发 */
const consumeChatEvents = async (
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  handlers: ClientChatHandlers
): Promise<void> => {
  let sawDone = false
  for await (const event of readServerSentEvents(body, signal)) {
    let payload: ChatPayload = {}
    try {
      payload = JSON.parse(event.data) as ChatPayload
    } catch {
      continue
    }
    if (event.event === 'meta') {
      if (payload.sessionId) {
        handlers.onMeta?.({ sessionId: payload.sessionId })
      }
      continue
    }
    if (event.event === 'delta') {
      handlers.onDelta?.(payload.text ?? '')
      continue
    }
    if (event.event === 'thinking') {
      handlers.onThinking?.(payload.text ?? '')
      continue
    }
    if (event.event === 'search') {
      handlers.onSearch?.(payload as Record<string, unknown>)
      continue
    }
    if (event.event === 'done') {
      sawDone = true
      handlers.onDone?.({
        sessionId: payload.sessionId,
        title: payload.title,
        versionId: payload.versionId,
        messageId: payload.messageId,
      })
      continue
    }
    if (event.event === 'error') {
      throw new Error(payload.message || translate('remoteSendFailed'))
    }
  }
  if (sawDone) {
    return
  }
  if (signal.aborted) {
    throw new DOMException('Aborted', 'AbortError')
  }
  throw new Error(translate('streamInterrupted'))
}