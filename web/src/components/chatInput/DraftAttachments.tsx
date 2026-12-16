import clsx from 'clsx'
import { memo, useEffect, useRef, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { useUploads, type UploadTask } from '../../services/attachments.js'
import type { DraftAttachment } from '../../services/chat/drafts.js'
import { IconCloseFill14, IconRefreshOutline16 } from '../base/icons.js'
import { Tooltip } from '../base/Tooltip.js'
import { FileCard } from '../files/FileCard.js'
import styles from './ChatInput.module.css'

const UPLOADING: UploadTask = { status: 'uploading' }

/** 列表只随草稿附件变化更新；每张卡片独立订阅自己的上传状态。 */
const REMOVE_ANIM_MS = 300

export const DraftAttachments = memo(function DraftAttachments({
  items,
  onRetry,
  onRemove,
  onPreview,
}: {
  items: DraftAttachment[]
  onRetry: (id: string) => void
  onRemove: (id: string) => void
  onPreview: (item: DraftAttachment) => void
}) {
  const [, setLeaving] = useState<string[]>([])
  const leavingRef = useRef<Set<string>>(new Set())
  const timersRef = useRef(new Map<string, number>())
  const pendingRef = useRef(new Map<string, () => void>())

  useEffect(() => {
    const timers = timersRef.current
    const pending = pendingRef.current
    return () => {
      for (const [id, timer] of timers) {
        window.clearTimeout(timer)
        pending.get(id)?.()
      }
      timers.clear()
      pending.clear()
    }
  }, [])

  const requestRemove = (id: string, remove: () => void) => {
    if (leavingRef.current.has(id)) {
      return
    }
    leavingRef.current.add(id)
    setLeaving((prev) => [...prev, id])
    pendingRef.current.set(id, remove)
    const timer = window.setTimeout(() => {
      timersRef.current.delete(id)
      pendingRef.current.delete(id)
      leavingRef.current.delete(id)
      setLeaving((prev) => prev.filter((item) => item !== id))
      remove()
    }, REMOVE_ANIM_MS)
    timersRef.current.set(id, timer)
  }

  if (items.length === 0) {
    return null
  }
  const collapsing = items.every((item) => leavingRef.current.has(item.id))
  return (
    <div className={clsx(styles.attachments, collapsing && styles.attachmentsCollapsing)}>
      {items.map((item) => {
        const isLeaving = leavingRef.current.has(item.id)
        return (
          <div
            key={item.id}
            className={clsx(styles.attachmentSlot, isLeaving && styles.attachmentSlotLeaving)}
          >
            <AttachmentItem
              item={item}
              onRetry={() => onRetry(item.id)}
              onRemove={() => requestRemove(item.id, () => onRemove(item.id))}
              onPreview={() => onPreview(item)}
            />
          </div>
        )
      })}
    </div>
  )
})

/** 输入框里的文件：图片显示缩略图，其余显示文件卡片 */
const AttachmentItem = ({
  item,
  onRetry,
  onRemove,
  onPreview,
}: {
  item: DraftAttachment
  onRetry: () => void
  onRemove: () => void
  onPreview: () => void
}) => {
  const t = useTranslate()
  const task = useUploads((state) => state.tasks[item.id] ?? UPLOADING)
  const status = task.status
  const error = task.status === 'error' ? t(task.error.key, task.error.params) : undefined
  // 过大、格式不支持等重试无效的失败只提示原因，需删除后再发送
  const retry = task.status === 'error' && task.retryable ? onRetry : undefined
  const failed = status === 'error'
  const retryLabel = t('uploadRetry', { message: error ?? t('uploadFileStatusFailed') })
  // 「上传失败」只显示重试图标，其余原因写在图片上：可重试时在图标下方，不可重试时贴底
  const showReason = failed && error !== undefined && error !== t('uploadFileStatusFailed')
  return item.previewUrl ? (
    <div
      className={clsx(styles.attachment, failed && styles.attachmentFailed)}
      title={error ?? item.file.name}
    >
      <img src={item.previewUrl} alt={item.file.name} />
      {/* 点缩略图先看大图，再由预览里的「编辑」进入圈画 */}
      <button
        type="button"
        className={styles.previewHit}
        aria-label={t('previewImage')}
        onClick={(event) => {
          event.stopPropagation()
          onPreview()
        }}
      />
      {status === 'uploading' ? <div className={styles.uploading} /> : null}
      {failed && retry ? (
        <Tooltip content={retryLabel}>
          <button type="button" className={styles.failed} aria-label={retryLabel} onClick={retry}>
            <IconRefreshOutline16 />
            {showReason ? <span className={styles.failedReason}>{error}</span> : null}
          </button>
        </Tooltip>
      ) : null}
      {failed && !retry ? (
        <div className={clsx(styles.failed, styles.failedStatic)} aria-label={error}>
          {showReason ? <span className={styles.failedReason}>{error}</span> : null}
        </div>
      ) : null}
      <button
        type="button"
        className={clsx(styles.remove, failed && !retry && styles.invalidRemove)}
        aria-label={t('delete')}
        onClick={onRemove}
      >
        <IconCloseFill14 />
      </button>
    </div>
  ) : (
    <FileCard
      name={item.file.name}
      size={item.file.size}
      status={status}
      error={error}
      onRetry={retry}
      onRemove={onRemove}
    />
  )
}
