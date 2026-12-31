/**
 * 接收系统分享到 DeepLink 的文件。
 *
 * 原生把 content:// 复制到应用私有目录后，通过 window.__dsSharedFiles 通知前端；
 * 前端取回元数据、用 fetch 读成 File，再作为草稿附件加入当前会话（冷启动时 activeId 为 null，即新对话）。
 */
import type { LinkedMessage } from '../i18n/index.js'
import { showToast } from '../components/base/toastState.js'
import { closeSearchPanel } from '../components/search/searchPanelState.js'
import { closeSettings } from '../components/settings/settingsDialogState.js'
import { closeMobileSider } from '../components/sider/mobileSiderState.js'
import {
  MAX_SIZE_MB,
  isAcceptedExt,
  validateFiles,
} from './attachments.js'
import { addDraftFiles, getDraft, setDraftText } from './chat/drafts.js'
import { useChatStore } from './chat/store.js'
import { log, logError } from './log.js'
import { useSettings } from './settings.js'

type AndroidFileBridge = {
  takeSharedFiles?: () => string
  takeSharedText?: () => string
  releaseSharedFiles?: (batches: string) => void
}

type SharedItem = {
  url: string
  name: string
  mime: string
  size: number
  batch: string
}

type SharedWindow = Window & {
  __dsSharedFiles?: () => void
}

const bridge = (): AndroidFileBridge | undefined =>
  (window as unknown as { AndroidFile?: AndroidFileBridge }).AndroidFile

const waitForChatReady = (timeoutMs: number) =>
  new Promise<void>((resolve) => {
    if (useChatStore.getState().ready) {
      resolve()
      return
    }
    let done = false
    let unsubscribe = () => {}
    let timer = 0
    const finish = () => {
      if (done) {
        return
      }
      done = true
      unsubscribe()
      if (timer) {
        window.clearTimeout(timer)
      }
      resolve()
    }
    unsubscribe = useChatStore.subscribe((state) => {
      if (state.ready) {
        finish()
      }
    })
    timer = window.setTimeout(finish, timeoutMs)
    if (useChatStore.getState().ready) {
      finish()
    }
  })

type SharedText = { text: string; url: string }

const parseSharedText = (raw: string): SharedText[] => {
  if (!raw) {
    return []
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) {
    return []
  }
  const items: SharedText[] = []
  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object') {
      continue
    }
    const record = entry as Record<string, unknown>
    const text = typeof record.text === 'string' ? record.text.trim() : ''
    const url = typeof record.url === 'string' ? record.url.trim() : ''
    if (text || url) {
      items.push({ text: text || url, url })
    }
  }
  return items
}

const processSharedText = (items: SharedText[]) => {
  const values: string[] = []
  for (const item of items) {
    const value = (item.text || item.url).trim()
    if (value && !values.includes(value)) {
      values.push(value)
    }
  }
  if (values.length === 0) {
    return false
  }
  const sessionId = useChatStore.getState().activeId
  const current = getDraft(sessionId).text.trim()
  const incoming = values.join('\n')
  setDraftText(sessionId, current ? `${current}\n${incoming}` : incoming)
  log.info('share', '分享文本已填入输入框', { count: values.length })
  closeSettings()
  closeMobileSider()
  closeSearchPanel()
  return true
}

const parseItems = (raw: string): SharedItem[] => {
  if (!raw) {
    return []
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) {
    return []
  }
  const items: SharedItem[] = []
  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object') {
      continue
    }
    const record = entry as Record<string, unknown>
    const url = typeof record.url === 'string' ? record.url : ''
    const name = typeof record.name === 'string' ? record.name : ''
    if (!url || !name) {
      continue
    }
    items.push({
      url,
      name,
      mime: typeof record.mime === 'string' ? record.mime : '',
      size: typeof record.size === 'number' && Number.isFinite(record.size) ? record.size : 0,
      batch: typeof record.batch === 'string' ? record.batch : '',
    })
  }
  return items
}

const notifyError = (
  message: LinkedMessage,
  seen: Set<string>
) => {
  const id = `${message.key}:${JSON.stringify(message.params ?? null)}`
  if (seen.has(id)) {
    return
  }
  seen.add(id)
  showToast(message)
}

const processItems = async (items: SharedItem[]) => {
  const batches = Array.from(new Set(items.map((item) => item.batch).filter(Boolean)))
  const release = () => {
    if (batches.length > 0) {
      try {
        bridge()?.releaseSharedFiles?.(JSON.stringify(batches))
      } catch (_error) {
        // 原生释放失败不影响已读完的分享文件
      }
    }
  }
  const seenErrors = new Set<string>()
  let addedCount = 0
  try {
    for (const item of items) {
      if (!isAcceptedExt(item.name)) {
        notifyError({ key: 'uploadUnsupportedFormat' }, seenErrors)
        log.info('share', '分享文件格式不支持', { ext: item.name.slice(item.name.lastIndexOf('.')) })
        continue
      }
      if (item.size > MAX_SIZE_MB * 1024 * 1024) {
        notifyError({ key: 'uploadMaxMBSize', params: { size: MAX_SIZE_MB } }, seenErrors)
        continue
      }
      try {
        const response = await fetch(`${item.url}?v=${Date.now()}`, { cache: 'no-store' })
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`)
        }
        const blob = await response.blob()
        const file = new File([blob], item.name, {
          type: item.mime || blob.type || '',
        })
        const error = validateFiles([file], 0)
        if (error) {
          notifyError(error, seenErrors)
          continue
        }
        const addError = addDraftFiles(
          useChatStore.getState().activeId,
          [file],
          useSettings.getState().apiKey ?? ''
        )
        if (addError) {
          notifyError(addError, seenErrors)
          continue
        }
        addedCount += 1
      } catch (error) {
        logError('share', '读取分享文件失败', error)
        notifyError({ key: 'shareImportFailed', type: 'error' }, seenErrors)
      }
    }
    if (addedCount > 0) {
      log.info('share', '分享文件已加入当前对话', { count: addedCount })
      closeSettings()
      closeMobileSider()
      closeSearchPanel()
    }
  } finally {
    release()
  }
}

let busy = false
let rerun = false

const consume = async () => {
  if (busy) {
    rerun = true
    return
  }
  busy = true
  try {
    let waited = false
    do {
      rerun = false
      const native = bridge()
      if (!native?.takeSharedFiles && !native?.takeSharedText) {
        break
      }
      if (!waited) {
        await waitForChatReady(8000)
        waited = true
      }
      let raw = ''
      try {
        raw = native.takeSharedFiles?.() ?? ''
      } catch (error) {
        logError('share', '读取原生分享队列失败', error)
        break
      }
      const items = parseItems(raw)
      if (items.length > 0) {
        await processItems(items)
      }
      try {
        const textItems = parseSharedText(native.takeSharedText?.() ?? '')
        if (textItems.length > 0) {
          processSharedText(textItems)
        }
      } catch (error) {
        logError('share', '读取原生分享文本失败', error)
      }
    } while (rerun)
  } finally {
    busy = false
  }
}

export const installShareInbox = () => {
  const win = window as SharedWindow
  const handler = () => {
    void consume()
  }
  win.__dsSharedFiles = handler
  void consume()
  return () => {
    if (win.__dsSharedFiles === handler) {
      delete win.__dsSharedFiles
    }
  }
}
