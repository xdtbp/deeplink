/**
 * 把旧 WebView 壳（origin: https://appassets.androidplatform.net）里的
 * localStorage 与 IndexedDB 历史数据迁到 MyGo 的新 origin（https://mygo.localhost）。
 * 原生侧先从旧 origin 导出数据包，这里在应用初始化前导入新 origin。
 */

const MARKER = 'chat-demo:legacy-web-migrated-v1'
const BRIDGE_BASE = location.protocol === 'https:' ? 'https://bridge.localhost' : 'http://bridge.localhost'
const OVERLAY_ID = 'ds-legacy-migration-overlay'

const isEnglishUi = (): boolean => {
  try {
    const saved = localStorage.getItem('chat-demo:locale')
    if (saved) {
      return saved.toLowerCase().startsWith('en')
    }
  } catch {
    // 忽略读取失败
  }
  return typeof navigator !== 'undefined' && /^en/i.test(navigator.language || '')
}

const migText = (zh: string, en: string): string => (isEnglishUi() ? en : zh)
const MIN_OVERLAY_MS = 360

type LegacyFileBridge = {
  legacyWebState?: () => string
  legacyWebCleanup?: () => void
}

type LegacyState = {
  state: string
  error?: string
  cleaned?: boolean
  progress?: number
}

type LegacyManifest = {
  error?: string
  hasData?: boolean
  localCount?: number
  files?: number
}

const legacyBridge = (): LegacyFileBridge | undefined =>
  (window as unknown as { AndroidFile?: LegacyFileBridge }).AndroidFile

const sleep = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms))

const fetchBundleText = async (name: string): Promise<string | null> => {
  try {
    const res = await fetch(`${BRIDGE_BASE}/legacy-migration/${name}?v=${Date.now()}`, {
      cache: 'no-store',
    })
    if (!res.ok) {
      return null
    }
    return await res.text()
  } catch {
    return null
  }
}

const OVERLAY_STYLE = `
#${OVERLAY_ID}{position:fixed;top:0;right:0;bottom:0;left:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;box-sizing:border-box;padding:24px;background:var(--dsw-alias-bg-base,#f6f7f9);color:var(--dsw-alias-label-primary,#1b1c1f);font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Noto Sans CJK SC","Microsoft YaHei",sans-serif;animation:dsMigFade .28s ease both}
#${OVERLAY_ID} .ds-mig-card{display:flex;flex-direction:column;align-items:center;width:min(100%,320px);text-align:center}
#${OVERLAY_ID} .ds-mig-spinner{position:relative;width:58px;height:58px;margin-bottom:22px}
#${OVERLAY_ID} .ds-mig-spinner::before{content:"";position:absolute;inset:0;box-sizing:border-box;border:3px solid rgba(77,107,254,.14);border-radius:50%}
#${OVERLAY_ID} .ds-mig-spinner::after{content:"";position:absolute;inset:0;box-sizing:border-box;border:3px solid transparent;border-top-color:#4d6bfe;border-right-color:#4d6bfe;border-radius:50%;animation:dsMigSpin .85s linear infinite}
#${OVERLAY_ID} .ds-mig-spinner i{position:absolute;inset:17px;border-radius:50%;background:linear-gradient(135deg,#8ea6ff,#4d6bfe);box-shadow:0 6px 16px rgba(77,107,254,.32);animation:dsMigPulse 1.5s ease-in-out infinite}
#${OVERLAY_ID} .ds-mig-title{font-size:16px;font-weight:600;line-height:24px;letter-spacing:.1px}
#${OVERLAY_ID} .ds-mig-hint{margin-top:8px;font-size:12.5px;line-height:19px;color:var(--dsw-alias-label-tertiary,#8a8f98)}
#${OVERLAY_ID} .ds-mig-progress{display:flex;align-items:center;gap:10px;width:min(100%,240px);margin-top:20px}
#${OVERLAY_ID} .ds-mig-bar{flex:1;height:5px;overflow:hidden;border-radius:999px;background:rgba(77,107,254,.14)}
#${OVERLAY_ID} .ds-mig-bar b{display:block;width:0%;height:100%;border-radius:inherit;background:linear-gradient(90deg,#7d96ff,#4d6bfe);transition:width .22s ease}
#${OVERLAY_ID} .ds-mig-percent{flex-shrink:0;min-width:36px;font-size:12px;line-height:16px;color:var(--dsw-alias-label-tertiary,#8a8f98);text-align:right;font-variant-numeric:tabular-nums}
@keyframes dsMigSpin{to{transform:rotate(360deg)}}
@keyframes dsMigPulse{0%,100%{transform:scale(.86);opacity:.7}50%{transform:scale(1);opacity:1}}
@keyframes dsMigFade{from{opacity:0}to{opacity:1}}
`

let lastOverlayProgress = -1

const setOverlayProgress = (value: number) => {
  const percent = Math.max(0, Math.min(100, Math.round(value)))
  if (percent === lastOverlayProgress) {
    return
  }
  lastOverlayProgress = percent
  const fill = document.getElementById('ds-mig-fill')
  if (fill) {
    fill.style.width = `${percent}%`
  }
  const label = document.getElementById('ds-mig-percent')
  if (label) {
    label.textContent = `${percent}%`
  }
}

const showOverlay = (): boolean => {
  const root = document.getElementById('root')
  if (!root) {
    return false
  }
  lastOverlayProgress = -1
  root.innerHTML =
    `<style>${OVERLAY_STYLE}</style>` +
    `<div id="${OVERLAY_ID}" role="status" aria-live="polite">` +
    '<div class="ds-mig-card">' +
    '<div class="ds-mig-spinner" aria-hidden="true"><i></i></div>' +
    '<div class="ds-mig-title">' + migText('正在迁移旧版本数据…', 'Migrating legacy data…') + '</div>' +
    '<div class="ds-mig-hint" id="ds-mig-hint">' + migText('正在整理历史会话与附件，请稍候', 'Organizing chats and attachments. Please wait') + '</div>' +
    '<div class="ds-mig-progress">' +
    '<div class="ds-mig-bar" aria-hidden="true"><b id="ds-mig-fill"></b></div>' +
    '<span class="ds-mig-percent" id="ds-mig-percent">0%</span>' +
    '</div>' +
    '</div></div>'
  setOverlayProgress(0)
  return true
}

const setOverlayHint = (text: string) => {
  const hint = document.getElementById('ds-mig-hint')
  if (hint) {
    hint.textContent = text
  }
}

const clearOverlay = () => {
  const overlay = document.getElementById(OVERLAY_ID)
  const root = document.getElementById('root')
  if (overlay && root && root.contains(overlay)) {
    root.innerHTML = ''
  }
}

const openNewDb = (): Promise<IDBDatabase> =>
  new Promise((resolve, reject) => {
    const request = indexedDB.open('chat-demo', 11)
    request.onupgradeneeded = () => {
      const db = request.result
      for (const name of ['sessions', 'files', 'sessionsStaging', 'filesStaging'] as const) {
        if (!db.objectStoreNames.contains(name)) {
          db.createObjectStore(name, { keyPath: 'id' })
        }
      }
      const tx = request.transaction
      const summaries = db.objectStoreNames.contains('sessionSummaries')
        ? tx
          ? tx.objectStore('sessionSummaries')
          : db.createObjectStore('sessionSummaries', { keyPath: 'id' })
        : db.createObjectStore('sessionSummaries', { keyPath: 'id' })
      if (!summaries.indexNames.contains('fileIds')) {
        summaries.createIndex('fileIds', 'fileIds', { multiEntry: true })
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('open db failed'))
    request.onblocked = () => reject(new Error('open db blocked'))
  })

const countStore = (db: IDBDatabase, store: string): Promise<number> =>
  new Promise((resolve) => {
    try {
      const request = db.transaction(store, 'readonly').objectStore(store).count()
      request.onsuccess = () => resolve(Number(request.result) || 0)
      request.onerror = () => resolve(0)
    } catch {
      resolve(0)
    }
  })

/** 整批写入，一次事务提交；不再逐条 await，避免上千条记录把迁移拖到几十秒 */
const runTransaction = (
  db: IDBDatabase,
  stores: string[],
  fn: (tx: IDBTransaction) => void
): Promise<void> =>
  new Promise((resolve, reject) => {
    let tx: IDBTransaction
    try {
      tx = db.transaction(stores, 'readwrite')
    } catch (error) {
      reject(error)
      return
    }
    let settled = false
    const fail = (error: unknown) => {
      if (settled) {
        return
      }
      settled = true
      reject(error)
    }
    tx.oncomplete = () => {
      if (!settled) {
        settled = true
        resolve()
      }
    }
    tx.onerror = () => fail(tx.error ?? new Error('tx failed'))
    tx.onabort = () => fail(tx.error ?? new Error('tx aborted'))
    try {
      fn(tx)
    } catch (error) {
      try {
        tx.abort()
      } catch {
        // 事务已结束
      }
      fail(error)
    }
  })

const parseJsonLines = (text: string | null): string[] =>
  (text ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)

const parseJsonRecords = <T>(text: string | null): T[] => {
  const records: T[] = []
  for (const line of parseJsonLines(text)) {
    try {
      const parsed = JSON.parse(line) as T
      if (parsed && typeof parsed === 'object') {
        records.push(parsed)
      }
    } catch {
      // 忽略单行损坏
    }
  }
  return records
}

const importLocalStorage = async (): Promise<number> => {
  const text = await fetchBundleText('local.jsonl')
  let count = 0
  for (const line of parseJsonLines(text)) {
    try {
      const entry = JSON.parse(line) as { k?: string; v?: string }
      const key = entry.k ?? ''
      if (!key.startsWith('chat-demo:')) {continue}
      if (localStorage.getItem(key) === null) {
        localStorage.setItem(key, entry.v ?? '')
        count += 1
      }
    } catch {
      // 忽略单行损坏或存储空间不足
    }
  }
  return count
}

type RawSession = {
  id?: string
  title?: string
  createdAt?: number
  updatedAt?: number
  pinned?: boolean
  source?: string
  messages?: unknown[]
}

type RawSummary = {
  id?: string
  [key: string]: unknown
}

const importIndexedDb = async (onProgress?: (ratio: number) => void): Promise<void> => {
  const db = await openNewDb()
  try {
    const [existingSessions, existingSummaries, existingFiles] = await Promise.all([
      countStore(db, 'sessions'),
      countStore(db, 'sessionSummaries'),
      countStore(db, 'files'),
    ])
    if (existingSessions > 0 || existingSummaries > 0 || existingFiles > 0) {
      onProgress?.(1)
      return
    }
    const sessionRecords = parseJsonRecords<RawSession>(await fetchBundleText('sessions.jsonl'))
    const summaryRecords = parseJsonRecords<RawSummary>(
      await fetchBundleText('sessionSummaries.jsonl')
    )

    if (sessionRecords.length > 0 || summaryRecords.length > 0) {
      const summaryIds = new Set(
        summaryRecords
          .map((record) => record.id)
          .filter((id): id is string => typeof id === 'string')
      )
      const fallbackSummaries: RawSummary[] = []
      for (const session of sessionRecords) {
        if (!session.id || summaryIds.has(session.id)) {continue}
        fallbackSummaries.push({
          id: session.id,
          title: session.title ?? '',
          createdAt: session.createdAt ?? 0,
          updatedAt: session.updatedAt ?? session.createdAt ?? 0,
          pinned: session.pinned === true,
          source: session.source,
          messageCount: Array.isArray(session.messages) ? session.messages.length : 0,
          size: 0,
          attachmentCount: 0,
        })
      }
      onProgress?.(0.12)
      await runTransaction(db, ['sessions', 'sessionSummaries'], (tx) => {
        const sessions = tx.objectStore('sessions')
        const summaries = tx.objectStore('sessionSummaries')
        for (const record of sessionRecords) {
          if (!record.id) {continue}
          sessions.put(record)
        }
        for (const record of summaryRecords) {
          if (!record.id) {continue}
          summaries.put(record)
        }
        for (const record of fallbackSummaries) {
          if (!record.id) {continue}
          summaries.put(record)
        }
      })
      onProgress?.(0.34)
    } else {
      onProgress?.(0.2)
    }

    type FileMeta = { id?: string; file?: string; mime?: string; compressedAt?: number }
    const fileMetas = parseJsonRecords<FileMeta>(await fetchBundleText('filesMeta.jsonl')).filter(
      (item) => Boolean(item.id) && Boolean(item.file)
    )

    if (fileMetas.length > 0) {
      const blobs = new Map<string, { blob: Blob; compressedAt?: number }>()
      let cursor = 0
      let processed = 0
      const worker = async () => {
        for (;;) {
          const index = cursor
          cursor += 1
          if (index >= fileMetas.length) {return}
          const meta = fileMetas[index]
          try {
            if (!meta.id || !meta.file) {continue}
            const res = await fetch(
              `${BRIDGE_BASE}/legacy-migration/files/${meta.file}?v=${Date.now()}`,
              { cache: 'no-store' }
            )
            if (!res.ok) {continue}
            const raw = await res.blob()
            const blob = meta.mime ? new Blob([raw], { type: meta.mime }) : raw
            blobs.set(meta.id, {
              blob,
              compressedAt: typeof meta.compressedAt === 'number' ? meta.compressedAt : undefined,
            })
          } catch {
            // 单个附件失败不影响其余历史记录
          } finally {
            processed += 1
            onProgress?.(0.34 + 0.6 * (processed / fileMetas.length))
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(6, fileMetas.length) }, () => worker()))
      if (blobs.size > 0) {
        await runTransaction(db, ['files'], (tx) => {
          const store = tx.objectStore('files')
          for (const [id, item] of blobs) {
            store.put({ id, blob: item.blob, compressedAt: item.compressedAt })
          }
        })
      }
      onProgress?.(1)
    } else {
      onProgress?.(1)
    }
  } finally {
    db.close()
  }
}

const markDone = (bridge: LegacyFileBridge | undefined) => {
  try {
    localStorage.setItem(MARKER, '1')
  } catch {
    // 忽略写入失败
  }
  try {
    bridge?.legacyWebCleanup?.()
  } catch {
    // 清理失败不影响已导入的数据
  }
}

/** 应用启动前调用：等待原生迁移完成并导入；只执行一次，完成后清理原生数据包 */
export const runLegacyWebMigration = async (): Promise<void> => {
  try {
    if (localStorage.getItem(MARKER) === '1') {
      return
    }
    const bridge = legacyBridge()
    if (!bridge?.legacyWebState) {
      return
    }
    const readState = (): LegacyState => {
      try {
        return JSON.parse(bridge.legacyWebState?.() || '{}') as LegacyState
      } catch {
        return { state: 'none' }
      }
    }
    let info = readState()
    if (info.state === 'none') {
      return
    }
    // 原生已经完成包装清理：直接写前端标记，不再重复迁移
    if (info.cleaned) {
      markDone(bridge)
      return
    }
    const startedAt = performance.now()
    const shown = showOverlay()
    const applyNativeProgress = (native: number | undefined, fallback: number) => {
      if (typeof native === 'number' && Number.isFinite(native) && native > 0) {
        setOverlayProgress(Math.min(80, Math.max(2, native * 0.8)))
      } else if (native === undefined) {
        setOverlayProgress(fallback)
      }
    }
    let simulated = 2
    applyNativeProgress(info.progress, simulated)
    try {
      const deadline = Date.now() + 125_000
      while ((info.state === 'running' || info.state === 'idle') && Date.now() < deadline) {
        await sleep(180)
        info = readState()
        simulated = Math.min(70, simulated + 1.6)
        applyNativeProgress(info.progress, simulated)
      }
      if (info.state === 'running' || info.state === 'idle') {
        return
      }
      setOverlayHint(migText('正在导入历史会话与附件…', 'Importing chats and attachments…'))
      setOverlayProgress(82)
      let manifest: LegacyManifest | null = null
      const manifestText = await fetchBundleText('manifest.json')
      if (manifestText) {
        try {
          manifest = JSON.parse(manifestText) as LegacyManifest
        } catch {
          manifest = null
        }
      }
      // 原生导出失败或超时：保留旧数据包，下次启动重试，不能清理原数据
      if (info.state === 'error' || info.error || !manifest || manifest.error) {
        return
      }
      if (manifest.hasData) {
        await importLocalStorage()
        setOverlayProgress(86)
        await importIndexedDb((ratio) => setOverlayProgress(86 + ratio * 12))
      }
      setOverlayProgress(99)
      // 部分数据失败也标记完成并清理，避免每次启动都卡在迁移动画上
      markDone(bridge)
      setOverlayProgress(100)
      if (shown) {
        await sleep(180)
      }
    } finally {
      if (shown) {
        setOverlayProgress(100)
        const remain = MIN_OVERLAY_MS - (performance.now() - startedAt)
        if (remain > 0) {
          await sleep(remain)
        }
        clearOverlay()
      }
    }
  } catch (error) {
    clearOverlay()
  }
}
