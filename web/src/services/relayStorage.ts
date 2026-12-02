import { relayFetch, type RelayServer } from './relay.js'

/**
 * 服务器存储占用：固定口径 storage-accounting-v1。
 * 规则全文见服务端 docs/STORAGE-RULE.md。字段名与接口返回一一对应，不再各说各话。
 */

export const STORAGE_RULE = 'storage-accounting-v1'

export type ServerStorage = {
  rule: string
  units: string
  /** global = 管理员看全局；self = 普通用户看自己。blobs 始终是共享物理目录 */
  scope: 'global' | 'self'
  chat: {
    sessions: number
    payloadBytes: number
    trashSessions: number
    trashBytes: number
    changes: number
    databaseBytes: number
  }
  attachments: {
    records: number
    logicalBytes: number
    physicalFiles: number
    physicalBytes: number
  }
  backups: {
    dbFiles: number
    dbBytes: number
    blobFiles: number
    blobBytes: number
  }
  tmp: { files: number; bytes: number }
  /** chat.payloadBytes + attachments.physicalBytes，不含备份 */
  totalLive: number
  totalWithBackups: number
}

export type StorageFetchErrorCode = 'no-server' | 'unsupported' | 'version' | 'http' | 'network'
export type StorageFetchError = Error & { code: StorageFetchErrorCode }

const makeError = (code: StorageFetchErrorCode, message: string): StorageFetchError => {
  const error = new Error(message) as StorageFetchError
  error.code = code
  return error
}

const num = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : 0

const obj = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' ? (value as Record<string, unknown>) : {}

/** 备份副本字节数：db 备份 + 附件备份，单列，不进 totalLive */
export const backupsBytes = (data: ServerStorage): number =>
  data.backups.dbBytes + data.backups.blobBytes

const normalize = (raw: Record<string, unknown>): ServerStorage => {
  const chat = obj(raw.chat)
  const attachments = obj(raw.attachments)
  const backups = obj(raw.backups)
  const tmp = obj(raw.tmp)
  return {
    rule: String(raw.rule ?? ''),
    units: String(raw.units ?? ''),
    scope: raw.scope === 'global' ? 'global' : 'self',
    chat: {
      sessions: num(chat.sessions),
      payloadBytes: num(chat.payloadBytes),
      trashSessions: num(chat.trashSessions),
      trashBytes: num(chat.trashBytes),
      changes: num(chat.changes),
      databaseBytes: num(chat.databaseBytes),
    },
    attachments: {
      records: num(attachments.records),
      logicalBytes: num(attachments.logicalBytes),
      physicalFiles: num(attachments.physicalFiles),
      physicalBytes: num(attachments.physicalBytes),
    },
    backups: {
      dbFiles: num(backups.dbFiles),
      dbBytes: num(backups.dbBytes),
      blobFiles: num(backups.blobFiles),
      blobBytes: num(backups.blobBytes),
    },
    tmp: { files: num(tmp.files), bytes: num(tmp.bytes) },
    totalLive: num(raw.totalLive),
    totalWithBackups: num(raw.totalWithBackups),
  }
}

/** 读取服务器统一口径统计；旧版服务端没有这个接口时不回退到旧数字 */
export const fetchServerStorage = async (server: RelayServer | null): Promise<ServerStorage> => {
  if (!server) {
    throw makeError('no-server', '没有可用的同步服务器')
  }
  let response: Response
  try {
    response = await relayFetch(server, '/api/v1/storage')
  } catch {
    throw makeError('network', '无法连接服务器')
  }
  if (response.status === 404) {
    throw makeError('unsupported', '服务器版本不支持统一存储口径')
  }
  if (!response.ok) {
    throw makeError('http', `HTTP ${response.status}`)
  }
  let raw: unknown
  try {
    raw = await response.json()
  } catch {
    throw makeError('version', '服务器返回了无效数据')
  }
  if (!raw || typeof raw !== 'object') {
    throw makeError('version', '服务器返回了无效数据')
  }
  const payload = raw as Record<string, unknown>
  if (payload.rule !== STORAGE_RULE || payload.units !== 'bytes') {
    throw makeError('version', '服务器存储口径版本不匹配')
  }
  return normalize(payload)
}
