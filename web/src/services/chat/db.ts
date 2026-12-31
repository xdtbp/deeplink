import { openDB, type DBSchema, type IDBPDatabase } from 'idb'
import { log, logError } from '../log.js'
import { toSessionSummary, type Session, type SessionSummary } from './types.js'

/** IndexedDB 存储结构版本；新增或调整存储、索引时递增。 */
const DB_VERSION = 11

/** 文件原件按附件的本地 id 存储，所有引用同一 id 的消息共用一份；用于缩略图、打开查看，以及没有 serverId 时补传。 */
export type StoredFile = {
  id: string
  blob: Blob
  /** 压缩过的时间戳；有值说明这张图已经被压过，批量压缩可以跳过 */
  compressedAt?: number
  /** 仅存于本机、无法重新下载；清空聊天记录后仍保留该分类 */
  localOnly?: boolean
}

/** 文件引用留在摘要中，删除会话时通过索引判断原件是否仍被引用。 */
type StoredSessionSummary = SessionSummary & { fileIds: string[] }

interface ChatDB extends DBSchema {
  /** 当前使用的会话，界面读写都在这里 */
  sessions: { key: string; value: Session }
  sessionSummaries: {
    key: string
    value: StoredSessionSummary
    indexes: { fileIds: string }
  }
  /** 当前使用的文件原件 */
  files: { key: string; value: StoredFile }
  /**
   * 历史导入的暂存：导入过程中会话与原件只写入这两个存储，`sessions` / `files` 保持不变；
   * 全部校验通过后在一个事务中替换正式数据并清空暂存，失败时只清空暂存。
   */
  sessionsStaging: { key: string; value: Session }
  filesStaging: { key: string; value: StoredFile }
}

let dbPromise: Promise<IDBPDatabase<ChatDB>> | null = null

const storedSummary = (session: Session): StoredSessionSummary => ({
  ...toSessionSummary(session),
  fileIds: [
    ...new Set(
      session.messages.flatMap((message) =>
        message.role === 'user' ? message.files.map((file) => file.id) : []
      )
    ),
  ],
})

const abortTransaction = (tx: { abort(): void }) => {
  try {
    tx.abort()
  } catch {
    // 事务已因请求失败中止。
  }
}

// 每个操作拿到连接后立即创建事务；IndexedDB 按创建顺序执行范围重叠的事务，读取总能看到之前发起的写入。
const getDB = () =>
  (dbPromise ??= openDB<ChatDB>('chat-demo', DB_VERSION, {
    upgrade(db, _oldVersion, _newVersion, tx) {
      log.info('db', '升级本地数据库', { version: DB_VERSION })
      // 初始化当前格式需要的存储与索引，不迁移旧消息。
      for (const name of ['sessions', 'files', 'sessionsStaging', 'filesStaging'] as const) {
        if (!db.objectStoreNames.contains(name)) {
          db.createObjectStore(name, { keyPath: 'id' })
        }
      }
      const summaries = db.objectStoreNames.contains('sessionSummaries')
        ? tx.objectStore('sessionSummaries')
        : db.createObjectStore('sessionSummaries', { keyPath: 'id' })
      if (!summaries.indexNames.contains('fileIds')) {
        summaries.createIndex('fileIds', 'fileIds', { multiEntry: true })
      }
    },
  }).catch((error: unknown) => {
    // 打开失败后允许界面重试，避免一直复用已拒绝的 Promise。
    dbPromise = null
    logError('db', '打开本地数据库失败', error)
    throw error
  }))

export const loadSessionSummaries = async (): Promise<SessionSummary[]> =>
  (await (await getDB()).getAll('sessionSummaries')).map(toSessionSummary)

export const loadSession = async (id: string): Promise<Session | undefined> =>
  (await getDB()).get('sessions', id)

/**
 * 批量更新置顶标记。
 * 正文可能还没加载，只更新摘要；正文存在时一起更新，避免下次打开被旧值覆盖。
 */
export const setSessionsPinned = async (ids: string[], pinned: boolean): Promise<void> => {
  if (ids.length === 0) {
    return
  }
  const tx = (await getDB()).transaction(['sessions', 'sessionSummaries'], 'readwrite')
  await Promise.all([
    (async () => {
      try {
        const summaries = tx.objectStore('sessionSummaries')
        const sessions = tx.objectStore('sessions')
        for (const id of ids) {
          const summary = await summaries.get(id)
          if (summary && summary.pinned !== pinned) {
            await summaries.put({ ...summary, pinned })
          }
          const session = await sessions.get(id)
          if (session && session.pinned !== pinned) {
            await sessions.put({ ...session, pinned })
          }
        }
      } catch (error) {
        abortTransaction(tx)
        throw error
      }
    })(),
    tx.done,
  ])
}

export const saveSession = async (session: Session, files: StoredFile[] = []): Promise<void> => {
  const summary = storedSummary(session)
  const tx = (await getDB()).transaction(['sessions', 'sessionSummaries', 'files'], 'readwrite')
  await Promise.all([
    (async () => {
      try {
        for (const file of files) {
          await tx.objectStore('files').put(file)
        }
        await tx.objectStore('sessions').put(session)
        await tx.objectStore('sessionSummaries').put(summary)
      } catch (error) {
        abortTransaction(tx)
        throw error
      }
    })(),
    tx.done,
  ])
}

/** 未打开的会话也可重命名，只读取该会话，原子更新详情和列表。 */
export const renameSession = async (id: string, title: string): Promise<void> => {
  const tx = (await getDB()).transaction(['sessions', 'sessionSummaries'], 'readwrite')
  await Promise.all([
    (async () => {
      try {
        const sessions = tx.objectStore('sessions')
        const session = await sessions.get(id)
        if (session) {
          session.title = title
          await sessions.put(session)
          await tx.objectStore('sessionSummaries').put(storedSummary(session))
        }
      } catch (error) {
        abortTransaction(tx)
        throw error
      }
    })(),
    tx.done,
  ])
}

/** 删除会话，仅清理已无会话引用的本地原件；远端文件不删。 */
export const deleteSession = async (sessionId: string): Promise<void> => {
  const tx = (await getDB()).transaction(['sessions', 'sessionSummaries', 'files'], 'readwrite')
  await Promise.all([
    (async () => {
      try {
        const summaries = tx.objectStore('sessionSummaries')
        const summary = await summaries.get(sessionId)
        await tx.objectStore('sessions').delete(sessionId)
        await summaries.delete(sessionId)
        for (const id of summary?.fileIds ?? []) {
          if ((await summaries.index('fileIds').count(id)) === 0) {
            await tx.objectStore('files').delete(id)
          }
        }
      } catch (error) {
        abortTransaction(tx)
        throw error
      }
    })(),
    tx.done,
  ])
}

const putFiles = async (store: 'files' | 'filesStaging', files: StoredFile[]) => {
  const tx = (await getDB()).transaction(store, 'readwrite')
  await Promise.all([...files.map((file) => tx.store.put(file)), tx.done])
}

export const saveFiles = (files: StoredFile[]): Promise<void> => putFiles('files', files)

export const loadFile = async (id: string): Promise<Blob | undefined> =>
  (await (await getDB()).get('files', id))?.blob

/** 列出全部本地原件，供「聊天图片压缩」批量处理 */
export const listFiles = async (): Promise<StoredFile[]> =>
  (await (await getDB()).getAll('files')) ?? []

/** 替换某个原件的二进制内容（压缩后写回，id 不变，并打上「已压缩」标记） */
export const replaceFileBlob = async (id: string, blob: Blob, compressedAt = Date.now()): Promise<void> => {
  const tx = (await getDB()).transaction('files', 'readwrite')
  const store = tx.store
  const current = await store.get(id)
  if (current) {
    await store.put({ ...current, blob, compressedAt })
  }
  await tx.done
}

/** 清空导入暂存：开始导入前清除上次中断（如关闭页面）遗留的数据，导入失败后清除本次写入。 */
export const clearStaging = async (): Promise<void> => {
  const tx = (await getDB()).transaction(['sessionsStaging', 'filesStaging'], 'readwrite')
  await Promise.all([
    tx.objectStore('sessionsStaging').clear(),
    tx.objectStore('filesStaging').clear(),
    tx.done,
  ])
}

export const addStagingSession = async (session: Session): Promise<void> => {
  await (await getDB()).add('sessionsStaging', session)
}

export const saveStagingFiles = (files: StoredFile[]): Promise<void> =>
  putFiles('filesStaging', files)

/** 图片位于会话 JSON 之后；全部读完后回填具体 MIME，保留归档给出的 isImage 标识。 */
export const updateStagingFileTypes = async (types: ReadonlyMap<string, string>): Promise<void> => {
  const tx = (await getDB()).transaction('sessionsStaging', 'readwrite')
  await Promise.all([
    (async () => {
      for (let cursor = await tx.store.openCursor(); cursor; cursor = await cursor.continue()) {
        const session = cursor.value
        let changed = false
        for (const message of session.messages) {
          if (message.role !== 'user') {
            continue
          }
          for (const file of message.files) {
            const type = types.get(file.id) ?? ''
            if (file.mimeType !== type) {
              file.mimeType = type
              changed = true
            }
          }
        }
        if (changed) {
          await cursor.update(session)
        }
      }
    })(),
    tx.done,
  ])
}

/**
 * 导入完成后用暂存替换正式数据：同一事务中替换会话、摘要和原件，并清空暂存。
 * 逐条游标复制，同一时间只读取一条记录；事务失败时整体回滚，正式数据不变。
 */
export const commitStaging = async (): Promise<SessionSummary[]> => {
  const summaries: SessionSummary[] = []
  const tx = (await getDB()).transaction(
    ['sessions', 'sessionSummaries', 'files', 'sessionsStaging', 'filesStaging'],
    'readwrite'
  )
  const move = async (from: 'sessionsStaging' | 'filesStaging', to: 'sessions' | 'files') => {
    try {
      const target = tx.objectStore(to)
      await target.clear()
      if (to === 'sessions') {
        await tx.objectStore('sessionSummaries').clear()
      }
      for (
        let cursor = await tx.objectStore(from).openCursor();
        cursor;
        cursor = await cursor.continue()
      ) {
        await target.put(cursor.value)
        if (to === 'sessions') {
          const summary = storedSummary(cursor.value as Session)
          await tx.objectStore('sessionSummaries').put(summary)
          summaries.push(toSessionSummary(summary))
        }
      }
      await tx.objectStore(from).clear()
    } catch (error) {
      // 同步抛出的错误不会让事务自动回滚，需显式中止，避免只提交清空和部分移入。
      abortTransaction(tx)
      throw error
    }
  }
  await Promise.all([move('sessionsStaging', 'sessions'), move('filesStaging', 'files'), tx.done])
  // 直接返回本次提交的列表，调用方无需在替换成功后再发起可能失败的读取。
  return summaries
}

/** 本地存储失败不打断对话，只在控制台留痕 */
export const reportStorageError = (action: string) => (error: unknown) => {
  // eslint-disable-next-line no-console
  console.error(`[storage] ${action} failed`, error)
}

/** 存储占用：会话正文、本地独有的附件、可从服务器重下的附件 */
export type StorageUsage = {
  /** 会话正文与索引的字节数（UTF-8） */
  sessions: number
  /** 清掉就找不回来的附件（会话里没有归档 id） */
  localFiles: number
  /** 从服务器拉下来、清掉还能重下的附件 */
  cachedFiles: number
  sessionCount: number
  fileCount: number
}

/** 收集「没有归档 id」的附件：这些只有本地一份，清缓存时必须保留 */
const collectLocalOnlyFileIds = async (): Promise<Set<string>> => {
  const db = await getDB()
  const keep = new Set<string>()
  const sessionTx = db.transaction('sessions', 'readonly')
  let sessionCursor = await sessionTx.store.openCursor()
  while (sessionCursor) {
    const session = sessionCursor.value
    for (const message of session.messages) {
      if (message.role !== 'user') {
        continue
      }
      for (const file of message.files) {
        if (!file.storageId) {
          keep.add(file.id)
        }
      }
    }
    sessionCursor = await sessionCursor.continue()
  }
  await sessionTx.done
  const fileTx = db.transaction('files', 'readonly')
  let fileCursor = await fileTx.store.openCursor()
  while (fileCursor) {
    if (fileCursor.value.localOnly === true) {
      keep.add(fileCursor.value.id)
    }
    fileCursor = await fileCursor.continue()
  }
  await fileTx.done
  return keep
}

export const estimateStorage = async (): Promise<StorageUsage> => {
  const db = await getDB()
  const encoder = new TextEncoder()
  let sessionsBytes = 0
  let sessionCount = 0
  const sessionTx = db.transaction('sessions', 'readonly')
  let sessionCursor = await sessionTx.store.openCursor()
  while (sessionCursor) {
    sessionCount += 1
    sessionsBytes += encoder.encode(JSON.stringify(sessionCursor.value)).length
    sessionCursor = await sessionCursor.continue()
  }
  await sessionTx.done
  const summaryTx = db.transaction('sessionSummaries', 'readonly')
  let summaryCursor = await summaryTx.store.openCursor()
  while (summaryCursor) {
    sessionsBytes += encoder.encode(JSON.stringify(summaryCursor.value)).length
    summaryCursor = await summaryCursor.continue()
  }
  await summaryTx.done

  const keep = await collectLocalOnlyFileIds()
  let localFiles = 0
  let cachedFiles = 0
  let fileCount = 0
  const fileTx = db.transaction('files', 'readonly')
  let fileCursor = await fileTx.store.openCursor()
  while (fileCursor) {
    const file = fileCursor.value
    fileCount += 1
    if (keep.has(file.id)) {
      localFiles += file.blob.size
    } else {
      cachedFiles += file.blob.size
    }
    fileCursor = await fileCursor.continue()
  }
  await fileTx.done
  return {
    sessions: sessionsBytes,
    localFiles,
    cachedFiles,
    sessionCount,
    fileCount,
  }
}

/** 清缓存：只删能重新取回的附件，本地独有的原件保留 */
export const clearCachedFiles = async (): Promise<{ removed: number; bytes: number }> => {
  const db = await getDB()
  const keep = await collectLocalOnlyFileIds()
  let removed = 0
  let bytes = 0
  const tx = db.transaction('files', 'readwrite')
  let cursor = await tx.store.openCursor()
  while (cursor) {
    const file = cursor.value
    if (!keep.has(file.id)) {
      removed += 1
      bytes += file.blob.size
      await cursor.delete()
    }
    cursor = await cursor.continue()
  }
  await tx.done
  return { removed, bytes }
}

/** 清除仅本地保存的附件（不可重新下载）；同时移除本地会话里的附件引用 */
export const clearLocalOnlyFiles = async (): Promise<{
  removed: number
  bytes: number
  ids: string[]
}> => {
  const db = await getDB()
  const keep = await collectLocalOnlyFileIds()
  if (keep.size === 0) {
    return { removed: 0, bytes: 0, ids: [] }
  }
  const ids = new Set<string>()
  let bytes = 0
  const fileTx = db.transaction('files', 'readonly')
  let fileCursor = await fileTx.store.openCursor()
  while (fileCursor) {
    const file = fileCursor.value
    if (keep.has(file.id)) {
      ids.add(file.id)
      bytes += file.blob.size
    }
    fileCursor = await fileCursor.continue()
  }
  await fileTx.done
  if (ids.size === 0) {
    return { removed: 0, bytes: 0, ids: [] }
  }
  const changed: Session[] = []
  const sessionTx = db.transaction('sessions', 'readonly')
  let sessionCursor = await sessionTx.store.openCursor()
  while (sessionCursor) {
    const session = sessionCursor.value
    let touched = false
    const messages = session.messages.map((message) => {
      if (message.role !== 'user' || message.files.length === 0) {
        return message
      }
      const nextFiles = message.files.filter((file) => !ids.has(file.id))
      if (nextFiles.length === message.files.length) {
        return message
      }
      touched = true
      return { ...message, files: nextFiles }
    })
    if (touched) {
      changed.push({ ...session, messages })
    }
    sessionCursor = await sessionCursor.continue()
  }
  await sessionTx.done
  const tx = db.transaction(['files', 'sessions', 'sessionSummaries'], 'readwrite')
  await Promise.all([
    ...[...ids].map((id) => tx.objectStore('files').delete(id)),
    ...changed.map((session) => tx.objectStore('sessions').put(session)),
    ...changed.map((session) =>
      tx.objectStore('sessionSummaries').put(storedSummary(session))
    ),
    tx.done,
  ])
  return {
    removed: ids.size,
    bytes,
    ids: [...ids],
  }
}

/** 只清聊天记录：保留附件，并把附件标记为本地/可下载，避免清空会话后无法分类 */
export const clearLocalChatRecords = async (): Promise<void> => {
  const db = await getDB()
  const keep = await collectLocalOnlyFileIds()
  const files = await db.getAll('files')
  const updates: StoredFile[] = []
  for (const file of files) {
    const localOnly = file.localOnly === true || keep.has(file.id)
    if (file.localOnly !== localOnly) {
      updates.push({ ...file, localOnly })
    }
  }
  const tx = db.transaction(
    ['files', 'sessions', 'sessionSummaries', 'sessionsStaging', 'filesStaging'],
    'readwrite'
  )
  await Promise.all([
    ...updates.map((file) => tx.objectStore('files').put(file)),
    tx.objectStore('sessions').clear(),
    tx.objectStore('sessionSummaries').clear(),
    tx.objectStore('sessionsStaging').clear(),
    tx.objectStore('filesStaging').clear(),
    tx.done,
  ])
}
