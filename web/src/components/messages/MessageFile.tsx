import clsx from 'clsx'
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
  const [fileUrl, setFileUrl] = useState<{ key: string; url: string | null; mime: string } | null>(
    null
  )
  const key = `${id}:${storageId ?? ''}:${remoteUrl ?? ''}`
  useEffect(() => {
    if (!active) {
      return
    }
    let objectUrl: string | null = null
    let cancelled = false
    let timer = 0
    let retries = 0
    const applyBlob = (blob: Blob) => {
      objectUrl = URL.createObjectURL(blob)
      setFileUrl({ key, url: objectUrl, mime: blob.type || '' })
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
      // v3 非本地源：服务端直接给签名直链，取回 blob 再用 object URL 显示
      if (remoteUrl) {
        try {
          const remoteBlob = await fetchRemoteBlob(remoteUrl)
          if (cancelled) {
            return
          }
          applyBlob(remoteBlob)
          await saveFiles([{ id, blob: remoteBlob }]).catch(() => undefined)
          return
        } catch {
          // 取不回就退回服务端地址
        }
        if (!cancelled) {
          setFileUrl({ key, url: remoteUrl, mime: '' })
        }
        return
      }
      const remote = storageId ? await resolveStorageUrl(storageId) : null
      if (cancelled) {
        return
      }
      if (remote) {
        // 直接用票据地址做 <img src> 在 WebView 里会失败（中继还要令牌），
        // 先按鉴权方式取回 blob 再用 object URL 显示，顺便缓存一份
        try {
          const blob2 = await fetchRemoteBlob(remote)
          if (cancelled) {
            return
          }
          applyBlob(blob2)
          await saveFiles([{ id, blob: blob2 }]).catch(() => undefined)
          return
        } catch {
          // 取不回原件就退回票据地址，某些环境仍能直接显示
        }
        if (!cancelled) {
          setFileUrl({ key, url: remote, mime: '' })
        }
        return
      }
      // 本地附件刚发出时，blob 可能还在 IndexedDB 写入队列里：
      // 稍等并重试，避免首帧取不到就永久显示占位/文件卡片。
      if (retries < 16) {
        retries += 1
        timer = window.setTimeout(() => {
          void load()
        }, 300)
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
  return fileUrl?.key === key ? fileUrl : null
}

/**
 * 附件进入视口附近才开始加载原件地址。
 * 从服务器拉回的会话可能带几十个附件，全部签票据会浪费带宽。
 */
const useInViewport = (rootMargin = '240px') => {
  const [node, setNodeState] = useState<HTMLElement | null>(null)
  const [visible, setVisible] = useState(false)
  const setNode = useCallback((element: HTMLElement | null) => setNodeState(element), [])
  useEffect(() => {
    if (!node || visible) {
      return
    }
    if (typeof IntersectionObserver === 'undefined') {
      setVisible(true)
      return
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true)
          observer.disconnect()
        }
      },
      { rootMargin }
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [node, visible, rootMargin])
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

  if (isImageFile && url !== null) {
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
      // 原件还没加载出来（极短暂）
      <div ref={setNode} className={styles.image} />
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
                  url,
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
