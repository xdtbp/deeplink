import { clsx } from '../../utils/clsx.js'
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
  onPreviewFile,
  onDownloadFile,
}: {
  items: DraftAttachment[]
  onRetry: (id: string) => void
  onRemove: (id: string, keepPreview?: boolean) => void
  onPreview: (item: DraftAttachment) => void
  onPreviewFile?: (item: DraftAttachment) => void
  onDownloadFile?: (item: DraftAttachment) => void
}) {
  const [leavingItems, setLeavingItems] = useState<DraftAttachment[]>([])
  const leavingRef = useRef<Set<string>>(new Set())
  const leavingUrlsRef = useRef<Set<string>>(new Set())
  const timersRef = useRef(new Map<string, number>())

  useEffect(() => {
    const timers = timersRef.current
    const urls = leavingUrlsRef.current
    return () => {
      for (const timer of timers.values()) {
        window.clearTimeout(timer)
      }
      timers.clear()
      for (const url of urls) {
        URL.revokeObjectURL(url)
      }
      urls.clear()
    }
  }, [])

  const requestRemove = (item: DraftAttachment) => {
    if (leavingRef.current.has(item.id)) {
      return
    }
    leavingRef.current.add(item.id)
    if (item.previewUrl) {
      leavingUrlsRef.current.add(item.previewUrl)
    }
    // 草稿立即移除，避免删除动画期间发送仍带上该附件；界面保留一份只读快照做淡出
    onRemove(item.id, true)
    setLeavingItems((prev) => [...prev, item])
    const timer = window.setTimeout(() => {
      timersRef.current.delete(item.id)
      leavingRef.current.delete(item.id)
      if (item.previewUrl && leavingUrlsRef.current.delete(item.previewUrl)) {
        URL.revokeObjectURL(item.previewUrl)
      }
      setLeavingItems((prev) => prev.filter((entry) => entry.id !== item.id))
    }, REMOVE_ANIM_MS)
    timersRef.current.set(item.id, timer)
  }

  if (items.length === 0 && leavingItems.length === 0) {
    return null
  }
  const collapsing = items.length === 0
  return (
    <div className={clsx(styles.attachments, collapsing && styles.attachmentsCollapsing)}>
      {items.map((item) => (
        <div key={item.id} className={styles.attachmentSlot}>
          <AttachmentItem
            item={item}
            onRetry={() => onRetry(item.id)}
            onRemove={() => requestRemove(item)}
            onPreview={() => onPreview(item)}
            onOpen={onPreviewFile ? () => onPreviewFile(item) : undefined}
            onDownload={onDownloadFile ? () => onDownloadFile(item) : undefined}
          />
        </div>
      ))}
      {leavingItems.map((item) => (
        <div
          key={`leaving-${item.id}`}
          className={clsx(styles.attachmentSlot, styles.attachmentSlotLeaving)}
          style={{ pointerEvents: 'none' }}
        >
          <AttachmentItem
            item={item}
            inert
            onRetry={() => undefined}
            onRemove={() => undefined}
            onPreview={() => undefined}
          />
        </div>
      ))}
    </div>
  )
})

/** 输入框里的文件：图片显示缩略图，其余显示文件卡片 */
const AttachmentItem = ({
  item,
  inert = false,
  onRetry,
  onRemove,
  onPreview,
  onOpen,
  onDownload,
}: {
  item: DraftAttachment
  inert?: boolean
  onRetry: () => void
  onRemove: () => void
  onPreview: () => void
  onOpen?: () => void
  onDownload?: () => void
}) => {
  const t = useTranslate()
  const task = useUploads((state) => state.tasks[item.id] ?? UPLOADING)
  const status = inert ? 'done' : task.status
  const error = !inert && task.status === 'error' ? t(task.error.key, task.error.params) : undefined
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
      <img src={item.previewUrl} alt={item.file.name} loading="lazy" decoding="async" />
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
      onOpen={inert ? undefined : onOpen}
      onDownload={inert ? undefined : onDownload}
    />
  )
}
