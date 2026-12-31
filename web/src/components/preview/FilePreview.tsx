import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslate } from '../../i18n/index.js'
import { pushBackHandler } from '../../services/backStack.js'
import { saveBlob } from '../../services/fileDownload.js'
import {
  closeFilePreview,
  fileExtension,
  hasNativePreviewBridge,
  openNativePreviewWindow,
  previewModeForFile,
  useFilePreview,
  type FilePreviewSource,
} from '../../services/filePreview.js'
import { isRunnableHtmlLanguage, openHtmlRunner } from '../../services/htmlRunner.js'
import { useDeveloper } from '../../services/developer.js'
import { fetchRemoteBlob } from '../../services/remoteFiles.js'
import { showToast } from '../base/toastState.js'
import { IconCloseOutline20 } from '../base/icons-extra.js'
import { IconDownloadOutline16 } from '../base/icons.js'
import { HtmlViewer } from './HtmlViewer.js'
import { PagedViewer } from './PagedViewer.js'
import { TextViewer } from './TextViewer.js'
import styles from './FilePreview.module.css'

type SessionInfo = {
  id: string
  kind: 'pages' | 'text' | 'html'
  layout?: string
  pages: number
  aspect: number
  sheets?: string[]
}

const RunIcon = () => (
  <svg width={16} height={16} viewBox="0 0 16 16" fill="none" aria-hidden>
    <path
      d="M4.5 2.8v10.4a.6.6 0 0 0 .92.51l8.3-5.2a.6.6 0 0 0 0-1.02l-8.3-5.2a.6.6 0 0 0-.92.51Z"
      fill="currentColor"
    />
  </svg>
)

/** HTML 文件及内容类似 HTML 的文本都允许直接运行 */
const isRunnableHtmlFile = (name: string, mime: string | undefined, content: string): boolean => {
  if (!content.trim()) {
    return false
  }
  if (isRunnableHtmlLanguage(fileExtension(name), content)) {
    return true
  }
  const lowerMime = (mime || '').toLowerCase()
  if (lowerMime === 'text/html' || lowerMime === 'application/xhtml+xml') {
    return true
  }
  return /^\s*(?:<\?xml[^>]*>\s*)?(?:<!doctype\s+html\b|<html[\s>])/i.test(content.slice(0, 4096))
}

const bridgeBase = () =>
  location.protocol === 'https:' ? 'https://bridge.localhost' : 'http://bridge.localhost'

const fetchSourceBlob = async (source: FilePreviewSource, signal: AbortSignal): Promise<Blob> => {
  if (source.blob) {
    return source.blob
  }
  if (!source.url) {
    throw new Error('missing source')
  }
  if (!/^https?:/i.test(source.url)) {
    const response = await fetch(source.url, { signal, cache: 'no-store' })
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`)
    }
    return response.blob()
  }
  try {
    const response = await fetch(source.url, { signal, cache: 'no-store' })
    if (response.ok) {
      return await response.blob()
    }
  } catch (error) {
    if (signal.aborted) {
      throw error
    }
  }
  // 跨域直链在 WebView 里可能被 CORS 拦截，回退到中继客户端 / 原生下载通道
  return fetchRemoteBlob(source.url)
}

const blobToText = (blob: Blob): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(reader.error ?? new Error('read failed'))
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '')
    const head = blob.slice(0, 2)
    const headReader = new FileReader()
    headReader.onerror = () => {
      reader.readAsText(blob, 'utf-8')
    }
    headReader.onload = () => {
      const buffer = headReader.result as ArrayBuffer
      const bytes = new Uint8Array(buffer)
      if (bytes.length === 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
        reader.readAsText(blob.slice(2), 'utf-16le')
      } else if (bytes.length === 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
        reader.readAsText(blob.slice(2), 'utf-16be')
      } else {
        reader.readAsText(blob, 'utf-8')
      }
    }
    headReader.readAsArrayBuffer(head)
  })

const closeRemoteSession = (id: string) => {
  try {
    void fetch(`${bridgeBase()}/preview/close?id=${encodeURIComponent(id)}`, {
      method: 'POST',
      keepalive: true,
    }).catch(() => undefined)
  } catch {
    // ignore
  }
}

export const FilePreview = () => {
  const t = useTranslate()
  const source = useFilePreview((state) => state.source)
  const [snapshot, setSnapshot] = useState<FilePreviewSource | null>(null)
  const [closing, setClosing] = useState(false)
  const closeTimer = useRef(0)
  const [phase, setPhase] = useState<'loading' | 'text' | 'pages' | 'error' | 'native'>('loading')
  const nativeIdRef = useRef('')
  const [text, setText] = useState('')
  const [session, setSession] = useState<SessionInfo | null>(null)
  const [blob, setBlob] = useState<Blob | null>(null)
  const [errorMessage, setErrorMessage] = useState('')
  const [downloading, setDownloading] = useState(false)
  const runRef = useRef(0)

  useEffect(() => {
    if (source) {
      if (closeTimer.current) {
        window.clearTimeout(closeTimer.current)
        closeTimer.current = 0
      }
      setSnapshot(source)
      setClosing(false)
      return
    }
    if (!snapshot) {
      return
    }
    setClosing(true)
    closeTimer.current = window.setTimeout(() => {
      closeTimer.current = 0
      setClosing(false)
      setSnapshot(null)
      setPhase('loading')
      setText('')
      setSession(null)
      setBlob(null)
      setErrorMessage('')
    }, 230)
    return () => {
      if (closeTimer.current) {
        window.clearTimeout(closeTimer.current)
        closeTimer.current = 0
      }
    }
  }, [source, snapshot])

  useEffect(() => {
    if (!source) {
      return
    }
    return pushBackHandler(() => {
      closeFilePreview()
      return true
    })
  }, [source])

  // 预览期间禁止双指手势/组合滚轮把缩放传递到外层 WebView，避免整个应用界面一起缩放
  useEffect(() => {
    if (!source) {
      return
    }
    const blockMultiTouch = (event: TouchEvent) => {
      if (event.touches.length > 1) {
        event.preventDefault()
      }
    }
    const blockZoomWheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault()
      }
    }
    const blockGesture = (event: Event) => {
      event.preventDefault()
    }
    document.addEventListener('touchstart', blockMultiTouch, { passive: false })
    document.addEventListener('touchmove', blockMultiTouch, { passive: false })
    document.addEventListener('wheel', blockZoomWheel, { passive: false })
    document.addEventListener('gesturestart', blockGesture, { passive: false })
    return () => {
      document.removeEventListener('touchstart', blockMultiTouch)
      document.removeEventListener('touchmove', blockMultiTouch)
      document.removeEventListener('wheel', blockZoomWheel)
      document.removeEventListener('gesturestart', blockGesture)
    }
  }, [source])

  // Go 原生预览窗口关闭时同步关闭 WebView 侧预览状态并释放会话
  useEffect(() => {
    const handler = (id?: string) => {
      if (!nativeIdRef.current) {
        return
      }
      if (id && id !== nativeIdRef.current) {
        return
      }
      nativeIdRef.current = ''
      closeFilePreview()
    }
    const win = window as unknown as { __dsNativePreviewClosed?: (id?: string) => void }
    win.__dsNativePreviewClosed = handler
    return () => {
      if (win.__dsNativePreviewClosed === handler) {
        delete win.__dsNativePreviewClosed
      }
    }
  }, [])

  useEffect(() => {
    if (!source) {
      return
    }
    const run = ++runRef.current
    const controller = new AbortController()
    let openedId = ''
    setPhase('loading')
    nativeIdRef.current = ''
    setText('')
    setSession(null)
    setBlob(null)
    setErrorMessage('')

    const load = async () => {
      try {
        const mode = previewModeForFile(source.name, source.mime)
        const loadedBlob = await fetchSourceBlob(source, controller.signal)
        if (runRef.current !== run) {
          return
        }
        setBlob(loadedBlob)
        const mime = source.mime || loadedBlob.type || ''
        // 实验性 Go 原生预览：完全由 Go 解析渲染并弹出原生窗口，不渲染 WebView 预览层
        if (useDeveloper.getState().nativePreviewEnabled && hasNativePreviewBridge()) {
          try {
            const nativeResponse = await fetch(
              `${bridgeBase()}/preview/open?name=${encodeURIComponent(source.name)}&mime=${encodeURIComponent(mime)}`,
              { method: 'POST', body: loadedBlob, signal: controller.signal }
            )
            let nativePayload: Partial<SessionInfo> & { error?: string } = {}
            try {
              nativePayload = (await nativeResponse.json()) as Partial<SessionInfo> & { error?: string }
            } catch {
              nativePayload = {}
            }
            if (nativePayload.id) {
              openedId = nativePayload.id
            }
            if (runRef.current !== run) {
              if (nativePayload.id) {
                closeRemoteSession(nativePayload.id)
              }
              return
            }
            if (nativeResponse.ok && nativePayload.id) {
              if (openNativePreviewWindow(nativePayload.id, source.name)) {
                nativeIdRef.current = nativePayload.id
                setPhase('native')
                return
              }
              closeRemoteSession(nativePayload.id)
              openedId = ''
            } else if (nativePayload.id) {
              closeRemoteSession(nativePayload.id)
              openedId = ''
            }
          } catch {
            // 原生窗口不可用或上传失败时回退到 WebView 预览流程
          }
          if (runRef.current !== run) {
            return
          }
        }
        if (mode === 'text') {
          const content = await blobToText(loadedBlob)
          if (runRef.current !== run) {
            return
          }
          setText(content)
          setPhase('text')
          return
        }
        if (mode !== 'pages') {
          throw new Error('unsupported')
        }
        const response = await fetch(
          `${bridgeBase()}/preview/open?name=${encodeURIComponent(source.name)}&mime=${encodeURIComponent(mime)}`,
          { method: 'POST', body: loadedBlob, signal: controller.signal }
        )
        let payload: Partial<SessionInfo> & { error?: string } = {}
        try {
          payload = (await response.json()) as Partial<SessionInfo> & { error?: string }
        } catch {
          payload = {}
        }
        if (payload.id) {
          openedId = payload.id
        }
        if (runRef.current !== run) {
          if (payload.id) {
            closeRemoteSession(payload.id)
          }
          return
        }
        if (!response.ok || !payload.id || !payload.kind) {
          throw new Error(payload.error || t('filePreviewFailed'))
        }
        if (payload.kind === 'text') {
          const contentRes = await fetch(
            `${bridgeBase()}/preview/content?id=${encodeURIComponent(payload.id)}`,
            { signal: controller.signal }
          )
          if (!contentRes.ok) {
            throw new Error(t('filePreviewFailed'))
          }
          const content = await contentRes.text()
          if (runRef.current !== run) {
            return
          }
          setText(content)
          setSession({
            id: payload.id,
            kind: 'text',
            pages: 0,
            aspect: 0,
          })
          setPhase('pages')
          return
        }
        setSession({
          id: payload.id,
          kind: payload.kind === 'html' ? 'html' : 'pages',
          layout: payload.layout,
          pages: payload.pages ?? 0,
          aspect: payload.aspect ?? 0,
          sheets: payload.sheets,
        })
        setPhase('pages')
      } catch (error) {
        if (controller.signal.aborted || runRef.current !== run) {
          return
        }
        const rawMessage = error instanceof Error ? error.message : ''
        const meaningful =
          rawMessage &&
          rawMessage !== 'unsupported' &&
          rawMessage !== 'missing source' &&
          !/failed to fetch|networkerror|load failed|aborted|source fetch failed|http \d+/i.test(rawMessage)
        setErrorMessage(meaningful ? rawMessage : t('filePreviewFailed'))
        setPhase('error')
      }
    }
    void load()
    return () => {
      controller.abort()
      if (openedId) {
        closeRemoteSession(openedId)
      }
    }
  }, [source, t])

  const visible = source ?? snapshot
  if (!visible) {
    return null
  }
  if (phase === 'native') {
    return null
  }

  const runnableHtml = phase === 'text' && isRunnableHtmlFile(visible.name, visible.mime, text)

  const download = async () => {
    if (!blob || downloading) {
      return
    }
    setDownloading(true)
    try {
      await saveBlob(blob, visible.name, visible.mime || blob.type || '')
    } catch {
      showToast({ key: 'downloadFailed', type: 'error' })
    } finally {
      setDownloading(false)
    }
  }

  return createPortal(
    <div
      className={`${styles.root} ${closing ? styles.rootClosing : ''}`}
      role="dialog"
      aria-modal="true"
      aria-label={visible.name}
      data-ds-no-swipe=""
    >
      <div className={styles.header}>
        <button
          type="button"
          className={styles.closeButton}
          aria-label={t('close')}
          onClick={closeFilePreview}
        >
          <IconCloseOutline20 />
        </button>
        <div className={styles.titleGroup}>
          <span className={styles.title} title={visible.name}>
            {visible.name}
          </span>
          {runnableHtml ? (
            <button
              type="button"
              className={styles.runButton}
              aria-label={t('filePreviewRunHtml')}
              title={t('filePreviewRunHtml')}
              onClick={() => openHtmlRunner(text)}
            >
              <RunIcon />
            </button>
          ) : null}
          <button
            type="button"
            className={styles.downloadButton}
            aria-label={t('downloadFile')}
            title={t('downloadFile')}
            disabled={!blob || downloading}
            onClick={() => void download()}
          >
            <IconDownloadOutline16 />
          </button>
        </div>
      </div>
      <div className={styles.body}>
        {phase === 'loading' ? (
          <div className={styles.stateBox}>
            <span className={styles.spinner} />
            <span>{t('filePreviewLoading')}</span>
          </div>
        ) : null}
        {phase === 'error' ? (
          <div className={styles.stateBox}>
            <span>{errorMessage || t('filePreviewFailed')}</span>
          </div>
        ) : null}
        {phase === 'text' ? <TextViewer text={text} /> : null}
        {phase === 'pages' && session ? (
          session.kind === 'html' ? (
            <HtmlViewer
              sessionId={session.id}
              layout={session.layout || 'doc'}
              sheets={session.sheets}
            />
          ) : session.kind === 'pages' ? (
            <PagedViewer
              sessionId={session.id}
              pages={session.pages}
              aspect={session.aspect}
              vector={session.layout === 'docpages' || session.layout === 'legacy'}
            />
          ) : (
            <TextViewer text={text} />
          )
        ) : null}
      </div>
    </div>,
    document.body
  )
}
