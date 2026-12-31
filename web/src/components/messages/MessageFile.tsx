import { clsx } from '../../utils/clsx.js'
import { useCallback, useEffect, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { useUploads } from '../../services/attachments.js'
import { loadFile, saveFiles } from '../../services/chat/db.js'
import { resolveStorageUrl } from '../../services/relayFiles.js'
import { isImageAttachment } from '../../utils/fileType.js'
import { fetchRemoteBlob } from '../../services/remoteFiles.js'
import { downloadFileUrl } from '../../services/fileDownload.js'
import { openFilePreview, previewModeForFile } from '../../services/filePreview.js'
import { showToast } from '../base/toastState.js'
import type { FileAttachment } from '../../services/chat/types.js'
import { IconPhotoErrorFill20, IconRefreshOutline16 } from '../base/icons.js'
import { Tooltip } from '../base/Tooltip.js'
import { FileCard } from '../files/FileCard.js'
import styles from './MessageFile.module.css'

type RemoteAttachmentResult = { blob?: Blob; fallbackUrl?: string }

/**
 * 同一附件的远端原件下载做并发合并：同一条消息的多个分支/多处引用同时渲染时
 * 只下载一次，避免重复网络请求和重复写 IndexedDB。
 */
const remoteAttachmentLoads = new Map<string, Promise<RemoteAttachmentResult>>()

const loadRemoteAttachment = (
  id: string,
  storageId: string | null | undefined,
  remoteUrl: string | null | undefined
): Promise<RemoteAttachmentResult> => {
  const key = `${id}|${storageId ?? ''}|${remoteUrl ?? ''}`
  const existing = remoteAttachmentLoads.get(key)
  if (existing) {
    return existing
  }
  const task = (async (): Promise<RemoteAttachmentResult> => {
    if (remoteUrl) {
      try {
        const blob = await fetchRemoteBlob(remoteUrl)
        return { blob }
      } catch {
        return { fallbackUrl: remoteUrl }
      }
    }
    if (storageId) {
      const remote = await resolveStorageUrl(storageId)
      if (remote) {
        try {
          const blob = await fetchRemoteBlob(remote)
          return { blob }
        } catch {
          return { fallbackUrl: remote }
        }
      }
    }
    return {}
  })()
    .then((result) => {
      // 落库缓存放到后台，避免先等待 IndexedDB 写入再展示附件
      if (result.blob) {
        void saveFiles([{ id, blob: result.blob }]).catch(() => undefined)
      }
      return result
    })
    .finally(() => {
      remoteAttachmentLoads.delete(key)
    })
  remoteAttachmentLoads.set(key, task)
  return task
}

/**
 * 原件地址：优先用 IndexedDB 的本地副本，本地没有（换设备 / 清缓存）时
 * 用中继归档换一张票据地址。undefined 表示加载中，null 表示确实取不到。
 */
const useFileUrl = (
  id: string,
  storageId?: string | null,
  active = true,
  remoteUrl?: string
) => {
  const [fileUrl, setFileUrl] = useState<{
    key: string
    url: string | null
    mime: string
    blob?: Blob
  } | null>(null)
  const key = `${id}:${storageId ?? ''}:${remoteUrl ?? ''}`
  useEffect(() => {
    if (!active) {
      setFileUrl(null)
      return
    }
    setFileUrl((prev) => (prev ? null : prev))
    let objectUrl: string | null = null
    let cancelled = false
    let timer = 0
    let retries = 0
    const applyBlob = (blob: Blob) => {
      objectUrl = URL.createObjectURL(blob)
      setFileUrl({ key, url: objectUrl, mime: blob.type || '', blob })
    }
    const load = async (): Promise<void> => {
      const blob = await loadFile(id)
      if (cancelled) {
        return
      }
      if (blob) {
        applyBlob(blob)
        return
      }
      // 远端附件（直链或中继归档）：并发合并下载并缓存到 IndexedDB
      if (remoteUrl || storageId) {
        const result = await loadRemoteAttachment(id, storageId, remoteUrl)
        if (cancelled) {
          return
        }
        if (result.blob) {
          applyBlob(result.blob)
          return
        }
        if (result.fallbackUrl) {
          setFileUrl({ key, url: result.fallbackUrl, mime: '' })
          return
        }
        setFileUrl({ key, url: null, mime: '' })
        return
      }
      // 本地附件刚发出时，blob 可能还在 IndexedDB 写入队列里：
      // 稍等并重试，避免首帧取不到就永久显示占位/文件卡片。
      if (retries < 12) {
        retries += 1
        timer = window.setTimeout(() => {
          void load()
        }, 250)
        return
      }
      if (!cancelled) {
        setFileUrl({ key, url: null, mime: '' })
      }
    }
    void load()
    return () => {
      cancelled = true
      window.clearTimeout(timer)
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl)
      }
    }
  }, [id, storageId, key, active, remoteUrl])
  return active && fileUrl?.key === key ? fileUrl : null
}

/**
 * 附件进入视口附近才开始加载原件地址。
 * 从服务器拉回的会话可能带几十个附件，全部签票据会浪费带宽。
 */
const useInViewport = (rootMargin = '400px') => {
  const [node, setNodeState] = useState<HTMLElement | null>(null)
  const [visible, setVisible] = useState(false)
  const setNode = useCallback((element: HTMLElement | null) => setNodeState(element), [])
  useEffect(() => {
    if (!node) {
      return
    }
    if (typeof IntersectionObserver === 'undefined') {
      setVisible(true)
      return
    }
    // 进入视口才加载原件；离开较远区域后卸载图片并释放 object URL，回滚时再按需加载
    const observer = new IntersectionObserver(
      (entries) => {
        const on = entries.some((entry) => entry.isIntersecting)
        setVisible(on)
      },
      { rootMargin }
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [node, rootMargin])
  return { setNode, visible }
}

/** 下载附件：点击文件卡片立即取回原件，由系统弹保存位置 */
const downloadMessageFile = async (file: FileAttachment, url: string) => {
  try {
    await downloadFileUrl(url, file.name)
  } catch {
    showToast({ key: 'downloadFailed', type: 'error' })
  }
}

/** 历史或失效附件的补传状态：只在还没有 serverId 时显示 */
const useUploadState = (file: FileAttachment) =>
  useUploads((state) => {
    if (file.serverId) {
      return null
    }
    const task = state.tasks[file.id]
    return task?.status === 'uploading' || task?.status === 'error' ? task : null
  })

/**
 * 消息里的附件：
 * - 图片：纯图片显示 120×120 缩略图，与文件混排时为 64×64；上传中显示 loading 蒙层，
 *   上传失败显示品牌色描边 + 中心重试图标（可重试）或 photo-error 图标（不可重试）。
 * - 文件：显示文件卡片。
 */
export const MessageFile = ({
  file,
  onRetry,
}: {
  file: FileAttachment
  /** 本条消息补传失败且可重试时提供 */
  onRetry: (() => void) | null
}) => {
  const t = useTranslate()
  const { setNode, visible } = useInViewport()
  const resource = useFileUrl(file.id, file.storageId, visible, file.remoteUrl)
  const url = resource?.url
  const fetchedMime = resource?.mime ?? ''
  const [failedUrl, setFailedUrl] = useState<string | null>(null)
  const upload = useUploadState(file)
  const uploading = upload?.status === 'uploading'
  const failed = upload?.status === 'error'
  const retryable = failed && upload.retryable
  const errorText = failed ? t(upload.error.key, upload.error.params) : undefined

  const retry = retryable ? onRetry : null
  // 旧版本导入的会话可能把图片记成 isImage:false，渲染时再按名字/MIME 兜底
  const isImageFile = isImageAttachment({
    isImage: file.isImage,
    mime: file.mimeType,
    name: file.name,
    detectedMime: fetchedMime,
  })

  if (isImageFile) {
    const preview = url ? (
      failedUrl === url ? (
        <span className={styles.failedIcon} role="img" aria-label={file.name}>
          <IconPhotoErrorFill20 />
        </span>
      ) : (
        <img src={url} alt={file.name} loading="lazy" decoding="async" onError={() => setFailedUrl(url)} />
      )
    ) : null

    // 上传中：本地原件已在 IndexedDB，先垫在蒙层下显示，避免只有一块灰色占位
    if (uploading) {
      return (
        <div ref={setNode} className={clsx(styles.image, styles.imageThumb)} title={file.name}>
          {preview}
          <div className={styles.overlay}>
            <span className={styles.spinner} />
          </div>
        </div>
      )
    }

    // 「上传失败」只显示状态，其余原因写在图片底部的渐变上
    const reason =
      errorText && errorText !== t('uploadFileStatusFailed') ? (
        <span className={styles.reason}>{errorText}</span>
      ) : null

    // 上传失败不可重试：保留缩略图，底部渐变显示原因
    if (failed && !retry) {
      return (
        <div
          ref={setNode}
          className={clsx(styles.image, styles.imageThumb)}
          title={errorText}
          aria-label={errorText}
        >
          {preview ?? (
            <span className={styles.failedIcon}>
              <IconPhotoErrorFill20 />
            </span>
          )}
          {reason}
        </div>
      )
    }

    // 上传失败可重试：缩略图 + 红色描边 + 蒙层重试图标，原因在底部
    if (failed && retry) {
      const retryLabel = t('uploadRetry', { message: errorText ?? t('uploadFileStatusFailed') })
      return (
        <Tooltip content={retryLabel}>
          <button
            ref={setNode}
            type="button"
            className={clsx(styles.image, styles.imageThumb, styles.retryImage)}
            aria-label={retryLabel}
            onClick={retry}
          >
            {preview}
            <div className={clsx(styles.overlay, styles.retryOverlay)}>
              <IconRefreshOutline16 />
            </div>
            {reason}
          </button>
        </Tooltip>
      )
    }

    // 正常态：点击进入全屏预览（由 App 的全局图片点击监听接管，这里阻止 blob 导航）
    return url ? (
      <a
        ref={setNode}
        className={clsx(styles.image, styles.imageThumb)}
        href={url}
        title={file.name}
        data-ds-image-preview=""
        data-ds-image-name={file.name}
        onClick={(event) => event.preventDefault()}
      >
        {preview}
      </a>
    ) : (
      // 原件未加载或已滚出较远区域（占位保持同尺寸，避免列表高度跳动）
      <div ref={setNode} className={clsx(styles.image, styles.imageThumb)} />
    )
  }

  const previewable = previewModeForFile(file.name, file.mimeType || fetchedMime) !== 'none'
  return (
    <FileCard
      name={file.name}
      size={file.size}
      status={uploading ? 'uploading' : failed ? 'error' : 'done'}
      error={errorText}
      onRetry={retry ?? undefined}
      nodeRef={setNode}
      onOpen={
        url && !upload
          ? () => {
              if (previewable) {
                openFilePreview({
                  name: file.name,
                  mime: file.mimeType || fetchedMime,
                  ...(resource?.blob ? { blob: resource.blob } : { url }),
                })
                return
              }
              void downloadMessageFile(file, url)
            }
          : undefined
      }
      onDownload={url ? () => void downloadMessageFile(file, url) : undefined}
      downloadLabel={t('downloadFile')}
    />
  )
}
