import { create } from 'zustand'
import type { TranslationMessage } from '../../i18n/index.js'
import { createId } from '../../utils/id.js'
import {
  cancelUpload,
  isImage,
  markAttachmentReady,
  resolveMimeType,
  uploadAttachment,
  uploadImageForProOcr,
  useUploads,
  validateFiles,
  type UploadTask,
} from '../attachments.js'
import { useSettings } from '../settings.js'
import { useSources } from '../client/sources.js'
import { getActiveLocalAccount } from '../localAccounts.js'
import { isFlashLikeModel, useRelayModels } from '../relayModels.js'
import type { FileAttachment } from './types.js'

export type DraftAttachment = {
  /** 本地标识，也是 IndexedDB 原件与上传任务的 key */
  id: string
  file: File
  isImage: boolean
  previewUrl: string | null
}

type Draft = { text: string; attachments: DraftAttachment[] }

export const EMPTY_DRAFT: Draft = { text: '', attachments: [] }

/** 草稿只保存在本次页面的内存中，独立于会话详情缓存；null 是新对话的草稿。 */
export const useDrafts = create<{ drafts: Map<string | null, Draft> }>(() => ({
  drafts: new Map(),
}))

export const getDraft = (sessionId: string | null): Draft =>
  useDrafts.getState().drafts.get(sessionId) ?? EMPTY_DRAFT

const updateDraft = (sessionId: string | null, update: (draft: Draft) => Draft) =>
  useDrafts.setState((state) => {
    const draft = update(state.drafts.get(sessionId) ?? EMPTY_DRAFT)
    const drafts = new Map(state.drafts)
    if (draft.text || draft.attachments.length > 0) {
      drafts.set(sessionId, draft)
    } else {
      drafts.delete(sessionId)
    }
    return { drafts }
  })

export const setDraftText = (sessionId: string | null, text: string) =>
  updateDraft(sessionId, (draft) => ({ ...draft, text }))

const isProModelActive = (): boolean => {
  const settings = useSettings.getState()
  let model = settings.model || ''
  if (useSources.getState().activeSource === 'local') {
    const account = getActiveLocalAccount()
    if (account) {
      model = account.defaultModel
    }
  } else if (settings.chatRelayId) {
    const models = useRelayModels.getState().byRelay[settings.chatRelayId]?.models ?? []
    model = models.includes(model) ? model : models[0] || model
  }
  return !isFlashLikeModel(model)
}

const upload = (attachment: DraftAttachment, apiKey: string) => {
  // 远端源（中继 / 本地 DS）在真正发送时由对应链路读取原件上传，
  // 这里不能预先调用本地官方 Files API，否则既会失败也会卡住发送按钮。
  if (useSources.getState().activeSource !== 'local') {
    markAttachmentReady(attachment.id)
    return
  }
  // 上传任务负责记录错误，输入框的附件卡片展示失败及重试入口。
  // Pro 模型不接收图片输入：图片直接走 OCR API 识别文字，不传 Files API。
  if (attachment.isImage && isProModelActive()) {
    void uploadImageForProOcr(
      apiKey,
      attachment.id,
      attachment.file,
      attachment.file.name
    ).catch(() => {})
    return
  }
  void uploadAttachment(
    apiKey,
    attachment.id,
    attachment.file,
    attachment.file.name,
    attachment.isImage
  ).catch(() => {})
}

/** 整批校验通过后才创建预览和开始上传。 */
export const addDraftFiles = (
  sessionId: string | null,
  files: File[],
  apiKey: string
): TranslationMessage | null => {
  if (files.length === 0) {
    return null
  }
  const error = validateFiles(files, getDraft(sessionId).attachments.length)
  if (error) {
    return error
  }
  const added = files.map((file): DraftAttachment => {
    const image = isImage(resolveMimeType(file))
    return {
      id: createId(),
      file,
      isImage: image,
      previewUrl: image ? URL.createObjectURL(file) : null,
    }
  })
  updateDraft(sessionId, (draft) => ({ ...draft, attachments: [...draft.attachments, ...added] }))
  added.forEach((attachment) => upload(attachment, apiKey))
  return null
}

export const retryDraftAttachment = (
  sessionId: string | null,
  attachmentId: string,
  apiKey: string
) => {
  const attachment = getDraft(sessionId).attachments.find((item) => item.id === attachmentId)
  if (attachment) {
    upload(attachment, apiKey)
  }
}

/** 数据源切换后让草稿附件适配新源：远端直接就绪，本地补传官方 Files API */
export const syncDraftUploadsForActiveSource = () => {
  const remote = useSources.getState().activeSource !== 'local'
  const apiKey = useSettings.getState().apiKey ?? ''
  for (const draft of useDrafts.getState().drafts.values()) {
    for (const attachment of draft.attachments) {
      const task = useUploads.getState().tasks[attachment.id]
      if (remote) {
        if (task?.status === 'done' && !task.serverId && task.ocrText === undefined) {
          continue
        }
        if (task !== undefined) {
          markAttachmentReady(attachment.id)
        }
      } else if (task?.status === 'done' && !task.serverId && task.ocrText === undefined) {
        upload(attachment, apiKey)
      }
    }
  }
}

/** 发送按钮和实际提交共用规则：有内容，且全部附件已上传成功。 */
export const prepareDraftMessage = (draft: Draft, tasks: Record<string, UploadTask>) => {
  const text = draft.text.trim()
  if (!text && draft.attachments.length === 0) {
    return null
  }
  const files: (FileAttachment & { blob: Blob })[] = []
  const remote = useSources.getState().activeSource !== 'local'
  for (const attachment of draft.attachments) {
    const task = tasks[attachment.id]
    if (
      task?.status !== 'done' ||
      (!task.serverId && task.ocrText === undefined && !remote)
    ) {
      return null
    }
    files.push({
      id: attachment.id,
      serverId: task.serverId || null,
      name: attachment.file.name,
      size: attachment.file.size,
      isImage: attachment.isImage,
      mimeType: resolveMimeType(attachment.file),
      ...(task.ocrText !== undefined ? { ocrText: task.ocrText } : {}),
      blob: attachment.file,
    })
  }
  return { text, files }
}

const releaseAttachment = (attachment: DraftAttachment, cancel: boolean, keepPreview = false) => {
  if (cancel) {
    cancelUpload(attachment.id)
  }
  if (attachment.previewUrl && !keepPreview) {
    URL.revokeObjectURL(attachment.previewUrl)
  }
}

export const removeDraftAttachment = (
  sessionId: string | null,
  attachmentId: string,
  options?: { keepPreview?: boolean }
) => {
  const attachment = getDraft(sessionId).attachments.find((item) => item.id === attachmentId)
  if (!attachment) {
    return
  }
  // 列表淡出动画结束前不能回收预览 URL，否则淡出快照里的图片会裂开
  releaseAttachment(attachment, true, options?.keepPreview === true)
  updateDraft(sessionId, (draft) => ({
    ...draft,
    attachments: draft.attachments.filter((item) => item.id !== attachmentId),
  }))
}

/** 发送成功后原件与 serverId 已交给会话，释放预览但保留上传完成态。 */
export const clearSentDraft = (sessionId: string | null) => {
  getDraft(sessionId).attachments.forEach((attachment) => releaseAttachment(attachment, false, false))
  updateDraft(sessionId, () => EMPTY_DRAFT)
}

/** 删除会话或替换历史成功后，释放尚未发送的草稿及上传任务。 */
export const clearDraft = (sessionId: string | null) => {
  getDraft(sessionId).attachments.forEach((attachment) => releaseAttachment(attachment, true))
  updateDraft(sessionId, () => EMPTY_DRAFT)
}

export const clearAllDrafts = () => {
  for (const draft of useDrafts.getState().drafts.values()) {
    draft.attachments.forEach((attachment) => releaseAttachment(attachment, true))
  }
  useDrafts.setState({ drafts: new Map() })
}

/** 清空本地数据时只释放本地/新对话草稿，保留远端会话草稿 */
export const clearDraftsExcept = (keepSessionIds: Set<string>) => {
  const drafts = useDrafts.getState().drafts
  const next = new Map<string | null, Draft>()
  for (const [sessionId, draft] of drafts) {
    if (sessionId !== null && keepSessionIds.has(sessionId)) {
      next.set(sessionId, draft)
      continue
    }
    draft.attachments.forEach((attachment) => releaseAttachment(attachment, true))
  }
  useDrafts.setState({ drafts: next })
}
