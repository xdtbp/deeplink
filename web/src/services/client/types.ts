/**
 * 中继客户端接口 v3 的类型定义（机器可读清单见 中继-发布/接口设计-v3/client-api-v3.json）。
 *
 * 约定：所有响应都包在统一信封里 { ok, data, error, meta }；本文件只描述 data 部分。
 * 服务端只增字段、不删字段，未知字段客户端应忽略。
 */

export type SourceKind = 'local' | 'relay' | 'ds'

/** local / relay / ds:<accountId> */
export type SourceId = string

export type ApiEnvelope<T> = {
  ok: boolean
  data: T | null
  error: ClientErrorBody | null
  meta?: {
    api?: number
    server?: { name?: string; version?: string; time?: number; requestId?: string }
  }
}

export type ClientErrorAction = {
  id: string
  label: string
  url?: string
}

export type ClientErrorBody = {
  code: string
  message: string
  messageEn?: string
  retryable?: boolean
  retryAfterMs?: number
  details?: Record<string, unknown>
  actions?: ClientErrorAction[]
}

export type SourceCapabilities = {
  listSessions: boolean
  readSession: boolean
  sendMessages: boolean
  stream: boolean
  copyMode: boolean
  attachments: boolean
  models: boolean
  balance: boolean
  refreshList: 'none' | 'auto' | 'manual'
  transferIn: string[]
  transferOut: string[]
}

export type SourceStatus = {
  state: 'ready' | 'syncing' | 'error' | 'expired'
  message: string
  lastError: string
}

export type SourceInfo = {
  id: SourceId
  kind: SourceKind
  label: string
  /** 服务端已截断到 ≤6 字符，客户端直接用 */
  shortLabel: string
  order: number
  enabled: boolean
  avatarUrl: string
  capabilities: SourceCapabilities
  status: SourceStatus
  sessionCount: number
  lastSyncAt: number
}

export type IdentityEntry = {
  displayName: string
  avatarUrl: string
}

export type IdentityEffective = IdentityEntry & { origin: SourceId }

export type IdentityInfo = {
  effective: IdentityEffective
  localUser: { username: string; displayName: string; avatarUrl: string }
  relay: { name: string; avatarUrl: string }
  dsAccounts: {
    accountId: string
    label: string
    avatarUrl: string
    /** 服务端已经取回的头像 data URL；avatarUrl 失败时优先用它 */
    avatar?: string
    available: boolean
  }[]
  options: SourceId[]
}

export type TransferMode = 'download' | 'upload' | 'replay' | 'unsupported'

export type TransferRule = {
  from: string
  to: string
  mode?: TransferMode
  supported: boolean
  clientWork?: boolean
  experimental?: boolean
  warnings?: string[]
}

export type BootstrapApi = {
  version: number
  minClient: number
  features?: Record<string, unknown>
  deprecations?: { endpoint: string; replace?: string; removedIn?: number }[]
}

export type BootstrapInfo = {
  api: BootstrapApi
  identity: IdentityInfo
  sources: SourceInfo[]
  defaults?: {
    source?: SourceId
    autoRefreshOnSwitch?: boolean
    copyMode?: string
    transferPolicy?: Record<string, unknown>
  }
  limits?: Record<string, number>
  transferMatrix?: { matrix: TransferRule[] }
  server?: { name?: string; version?: string; time?: number }
}

export type SourcesResponse = {
  sources: SourceInfo[]
  disabledCount: number
  updatedAt: number
}

export type SessionCapabilities = {
  read: boolean
  transfer: boolean
  delete: boolean
  rename: boolean
}

export type SessionLink = {
  source: SourceId
  remoteId: string
}

export type SessionListItem = {
  id: string
  title: string
  source: SourceId
  sourceKind: SourceKind
  sourceLabel: string
  createdAt: number
  updatedAt: number
  size: number
  messageCount: number
  attachmentCount: number
  pinned: boolean
  imported: boolean
  link?: SessionLink | null
  capabilities?: SessionCapabilities
}

export type SessionsResponse = {
  source: SourceId
  sourceLabel: string
  sourceKind: SourceKind
  refreshedAt: number
  stale: boolean
  total: number
  sessions: SessionListItem[]
  nextCursor?: string
}

export type ApiSessionFile = {
  id: string
  name: string
  mime: string
  size: number
  isImage?: boolean
  /** 服务端历史上传返回 kind: image/file */
  kind?: string
  is_image?: boolean
  archived: boolean
  url?: string
}

export type ApiSessionVersion = {
  id: string
  content?: string
  thinking?: string
  blocks?: unknown[]
  createdAt?: number
  /** 该版本对应的官方消息 id（DS 重新生成要指向具体版本） */
  remoteMessageId?: string
  usageBreakdown?: Record<string, unknown>
  accumulatedTokenUsage?: number
}

export type ApiSessionMessage = {
  id: string
  parentId?: string | null
  role: 'user' | 'assistant' | 'system'
  content: string
  thinking?: string
  blocks?: unknown[]
  createdAt: number
  status?: string
  files?: ApiSessionFile[]
  /** 2.20.7：服务端保留的回答版本 */
  activeVersionId?: string
  versions?: ApiSessionVersion[]
  /** 官方消息 id（DS 账号重新生成时使用；与客户端展示 id 区分） */
  remoteMessageId?: string
  /** 官方反馈 */
  feedback?: 'like' | 'dislike'
  /** 官方 DS 用量明细 */
  usageBreakdown?: Record<string, unknown>
  accumulatedTokenUsage?: number
}

export type SessionDetail = {
  session: SessionListItem
  messages: ApiSessionMessage[]
  truncated: boolean
}

export type SessionMeta = {
  id: string
  title: string
  source: SourceId
  sourceLabel: string
  sourceKind: SourceKind
  size: number
  sizeText: string
  messageCount: number
  attachmentCount: number
  attachmentBytes: number
  createdAt: number
  updatedAt: number
  imported: boolean
  link?: SessionLink | null
  transferHistory?: { from: SourceId; to: SourceId; at: number; mode: string }[]
  model?: string
  official?: { title?: string; updatedAt?: number }
  stale?: boolean
}

export type ModelInfo = {
  id: string
  name: string
  context: number
  type: string
  available: boolean
}

export type ModelsResponse = {
  source: SourceId
  models: ModelInfo[]
  dsChat?: { id: string; name: string; onlyIn: string } | null
}

export type BalanceField = {
  key: string
  label: string
  value: string
  unit: string
}

/** 2.20.0 起按 API / DSH 分组的账号级余额明细 */
export type BalanceAccount = {
  id: string
  name: string
  kind: string
  group: 'api' | 'dsh'
  currency: string
  balance: number
  bonus?: number
  note?: string
}

export type BalanceResponse = {
  source: SourceId
  available: boolean
  currency: string
  summary: string
  fields: BalanceField[]
  accounts?: BalanceAccount[]
  fetchedAt: number
  stale: boolean
  refreshable: boolean
  note: string
}

export type JobKind = 'transfer' | 'import' | 'export' | 'pull' | 'compress'

export type JobStatus =
  | 'queued'
  | 'running'
  | 'awaiting_input'
  | 'awaiting_upload'
  | 'paused'
  | 'done'
  | 'cancelled'
  | 'error'

export type JobPhase =
  | 'planning'
  | 'preparing'
  | 'transferring'
  | 'uploading'
  | 'downloading'
  | 'replaying'
  | 'finalizing'
  | 'awaiting_upload'

export type JobProgress = {
  total?: number
  done?: number
  unit?: 'message' | 'session' | 'byte' | 'file'
  percent?: number | null
  etaSec?: number | null
  bytes?: number
  bytesTotal?: number
}

export type JobEvent = {
  seq: number
  at: number
  level: 'info' | 'warn' | 'error'
  code: string
  message: string
  data?: Record<string, unknown>
}

export type JobOptionStyle = 'primary' | 'danger' | 'ghost' | 'default'

export type JobPromptOption = {
  id: string
  label: string
  style?: JobOptionStyle
}

export type JobPrompt = {
  id: string
  code: string
  level: 'info' | 'warning' | 'error'
  title: string
  message: string
  options: JobPromptOption[]
  defaultOption?: string
  requiresInput?: boolean
  blocking?: boolean
  timeoutSec?: number
  data?: Record<string, unknown>
}

export type JobPlanSession = {
  id: string
  title: string
  action: string
  conflict?: { by: string; targetSessionId?: string }
}

export type JobPlan = {
  from?: { source: SourceId; label: string }
  to?: { source: SourceId; label: string }
  mode?: TransferMode
  estimated?: {
    sessions?: number
    messages?: number
    attachments?: number
    bytes?: number
    seconds?: number
    costWarn?: string
  }
  sessions?: JobPlanSession[]
  prompts?: JobPrompt[]
}

export type JobResult = {
  created?: number
  updated?: number
  skipped?: number
  failed?: number
  imported?: number
  matchedDs?: number
  downloadUrl?: string
  sessionIdMap?: Record<string, string>
  errors?: { code?: string; message: string; sessionId?: string }[]
  [key: string]: unknown
}

export type JobActions = {
  confirm?: boolean
  cancel?: boolean
  pause?: boolean
  download?: boolean
}

export type JobInfo = {
  id: string
  kind: JobKind
  status: JobStatus
  phase?: JobPhase
  spec?: Record<string, unknown>
  plan?: JobPlan | null
  progress?: JobProgress
  prompts?: JobPrompt[]
  result?: JobResult | null
  events?: JobEvent[]
  actions?: JobActions
  createdAt: number
  startedAt?: number
  finishedAt?: number
  error?: ClientErrorBody | null
}

export type JobResponse = {
  job: JobInfo
  upload?: {
    method: string
    url: string
    maxBytes?: number
    contentType?: string
  }
}

export type JobDetailResponse = {
  job: JobInfo
  events?: JobEvent[]
  lastSeq?: number
}

export type JobInputAnswer = {
  promptId: string
  optionId: string
}

export type StorageItem = {
  path: string
  bytes: number
  hint: string
}

export type StorageBreakdown = {
  key: string
  label: string
  bytes: number
  files?: number
  refs?: number
  items?: StorageItem[]
}

export type StorageResponse = {
  total: number
  breakdown: StorageBreakdown[]
  unknown?: StorageItem[]
  reclaimable?: { bytes: number; items: string[] }
  scannedAt: number
}

export type TransferRequest = {
  kind: 'transfer'
  from: { source: SourceId; sessionIds?: string[]; all?: boolean }
  to: { source: SourceId }
  mode?: string
  policy?: {
    onConflict?: 'ask' | 'overwrite' | 'new' | 'skip'
    includeAttachments?: boolean
    preserveTimestamps?: boolean
  }
}

export type ChatAttachmentRef = {
  id: string
  name: string
  mime?: string
  size?: number
  isImage?: boolean
  url?: string
}

export type UploadedAttachment = {
  id: string
  name: string
  mime: string
  size: number
  isImage: boolean
  url?: string
  expiresAt?: number
}