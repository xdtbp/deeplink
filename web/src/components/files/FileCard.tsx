import { clsx } from '../../utils/clsx.js'
import type { ReactNode } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { formatSize, getExtension } from '../../services/attachments.js'
import { IconCloseFill14, IconRefreshOutline16, IconDownloadOutline16 } from '../base/icons.js'
import { FileIcon } from './FileIcon.js'
import styles from './FileCard.module.css'

/**
 * 文档文件卡片：图标 + 文件名 + 「扩展名 大小」或状态文案。
 * 输入框内失败时描边和说明标红；可重试时显示刷新图标，不可重试时常显红色删除按钮。
 * 消息里的不可重试文件保留普通边框和状态说明。
 */
export const FileCard = ({
  name,
  size,
  nodeRef,
  status = 'done',
  error,
  onRetry,
  onRemove,
  onOpen,
  onDownload,
  downloadLabel,
}: {
  name: string
  size: number
  /** 交给附件懒加载观察器，元素进入视口才去取原件地址 */
  nodeRef?: (node: HTMLDivElement | null) => void
  status?: 'uploading' | 'done' | 'error'
  error?: string
  onRetry?: () => void
  onRemove?: () => void
  onOpen?: () => void
  /** 右侧附加的直接下载按钮（与文件卡片拼接成一条，不覆盖内容） */
  onDownload?: () => void
  downloadLabel?: string
}) => {
  const t = useTranslate()
  const ext = getExtension(name)
  let icon: ReactNode = <FileIcon ext={ext} />
  let description = [ext, formatSize(size)].filter(Boolean).join(' ')
  if (status === 'uploading') {
    icon = <span className={styles.spinner} />
    description = t('uploadFileStatusUploading')
  } else if (status === 'error') {
    // 不可重试（过大、格式不支持）时保留文件图标并显示原因
    if (onRetry) {
      icon = <IconRefreshOutline16 />
    }
    description = error ?? t('uploadFileStatusFailed')
  }
  const onClick = status === 'error' ? onRetry : status === 'done' ? onOpen : undefined
  const card = (
    <div
      ref={nodeRef}
      className={clsx(
        styles.card,
        onDownload && styles.cardAttached,
        onRemove && styles.editable,
        status === 'error' && (onRemove || onRetry) && styles.failed,
        onClick && styles.clickable
      )}
      title={
        status === 'error'
          ? onRetry
            ? t('uploadRetry', { message: description })
            : description
          : name
      }
      onClick={onClick}
    >
      <div className={clsx(styles.icon, status === 'error' && onRetry && styles.retry)}>{icon}</div>
      <div className={styles.content}>
        <div className={styles.caption}>{name}</div>
        <div className={styles.subCaption}>{description}</div>
      </div>
      {onRemove ? (
        <button
          type="button"
          className={clsx(styles.remove, status === 'error' && !onRetry && styles.invalidRemove)}
          aria-label={t('delete')}
          onClick={(event) => {
            event.stopPropagation()
            onRemove()
          }}
        >
          <IconCloseFill14 />
        </button>
      ) : null}
    </div>
  )
  if (!onDownload) {
    return card
  }
  return (
    <div className={clsx(styles.shell, status === 'error' && styles.shellFailed)} title={name}>
      {card}
      <button
        type="button"
        className={styles.download}
        aria-label={downloadLabel ?? t('downloadFile')}
        title={downloadLabel ?? t('downloadFile')}
        onClick={(event) => {
          event.stopPropagation()
          onDownload()
        }}
      >
        <IconDownloadOutline16 />
      </button>
    </div>
  )
}
