import { clsx } from '../../utils/clsx.js'
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslate } from '../../i18n/index.js'
import { copyText } from '../../utils/clipboard.js'
import { safeFileName, saveBlob } from '../../services/fileDownload.js'
import { hasNativeShell } from '../../app/viewport.js'
import { useDeveloper } from '../../services/developer.js'
import { useTheme } from '../../app/theme.js'
import { showToast } from '../base/toastState.js'
import {
  buildHtmlRunnerDocument,
  closeHtmlRunner,
  HTML_RUNNER_IFRAME_ALLOW,
  HTML_RUNNER_MEMORY_LIMIT,
  HTML_RUNNER_REAL_SANDBOX,
  HTML_RUNNER_SANDBOX,
  useHtmlRunner,
  type HtmlRunnerSource,
} from '../../services/htmlRunner.js'
import { IconCloseOutline16 } from '../base/icons.js'
import styles from './HtmlRunner.module.css'

const MIN_SCALE = 0.5
const MAX_SCALE = 3
const CLOSE_DURATION = 240

const clampScale = (value: number) =>
  Math.min(MAX_SCALE, Math.max(MIN_SCALE, Math.round(value * 1000) / 1000))

type CapabilityName =
  | 'clipboard.write'
  | 'clipboard.read'
  | 'download'
  | 'media'
  | 'audio'
  | 'openExternal'
  | 'shareText'
  | 'mic.start'
  | 'mic.stop'

type CapabilityRequest = {
  id: string
  capability: CapabilityName
  details: Record<string, unknown>
  payload?: ArrayBuffer
}

type CapabilityOutcome = { ok: boolean; result?: unknown; error?: string }
type FrameInfo = { id: number; host?: string; src?: string; fallback?: boolean }

type NativeCapabilityBridge = {
  clipboardWrite?: (text: string) => boolean
  clipboardRead?: () => string
  openExternal?: (url: string) => boolean
  shareText?: (text: string, title: string, target: string) => boolean
}

const SwitchCameraIcon = () => (
  <svg
    width={18}
    height={18}
    viewBox="0 0 24 24"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    aria-hidden
  >
    <path
      d="M2.6 9.4c0-1.05.85-1.9 1.9-1.9h2.1l.95-1.65c.34-.58.96-.95 1.64-.95h5.62c.68 0 1.3.37 1.64.95l.95 1.65h2.1c1.05 0 1.9.85 1.9 1.9v9.2c0 1.05-.85 1.9-1.9 1.9h-15c-1.05 0-1.9-.85-1.9-1.9V9.4Z"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinejoin="round"
    />
    <path
      d="M4.7 7.5V6.1c0-.34.27-.62.6-.62h1.2c.33 0 .6.28.6.62v1.4"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinejoin="round"
    />
    <path
      d="M8.2 11.8A4 4 0 0 1 15.8 11.8"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
    />
    <path d="M14.5 12.1h3.4l-1.7 3.2z" fill="currentColor" />
    <path
      d="M15.8 14.6A4 4 0 0 1 8.2 14.6"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
    />
    <path d="M6.1 14.3h3.4l-1.7-3.2z" fill="currentColor" />
  </svg>
)

const activeMicIds = new Set<string>()

const callBridgeAsync = async (method: string, args: unknown[]): Promise<unknown> => {
  const url = `${bridgeBase()}/call?method=${encodeURIComponent(method)}&args=${encodeURIComponent(
    JSON.stringify(args)
  )}`
  const response = await fetch(url, { cache: 'no-store' })
  if (!response.ok) {
    throw new Error(`bridge ${response.status}`)
  }
  const data = (await response.json()) as { result?: unknown; error?: string }
  if (data && data.error) {
    throw new Error(data.error)
  }
  return data ? data.result : undefined
}

const stopActiveMics = () => {
  if (activeMicIds.size === 0) {
    return
  }
  const ids = [...activeMicIds]
  activeMicIds.clear()
  if (!hasNativeShell()) {
    return
  }
  for (const id of ids) {
    void callBridgeAsync('app.micStreamStop', [id]).catch(() => undefined)
  }
}

const bridgeBase = () =>
  location.protocol === 'https:' ? 'https://bridge.localhost' : 'http://bridge.localhost'

const nativeCapabilityBridge = () =>
  (window as unknown as { AndroidApp?: NativeCapabilityBridge }).AndroidApp

const closeRunnerDocument = (host: string) => {
  if (!host) {
    return
  }
  try {
    void fetch(`${bridgeBase()}/runner/close?id=${encodeURIComponent(host)}`, {
      method: 'POST',
      keepalive: true,
    }).catch(() => undefined)
  } catch {
    // ignore
  }
}

const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error || 'unknown error')

const writeSystemClipboard = async (text: string) => {
  const bridge = nativeCapabilityBridge()
  try {
    if (bridge?.clipboardWrite && bridge.clipboardWrite(text)) {
      return true
    }
  } catch {
    // fall through to web clipboard
  }
  return copyText(text)
}

const readSystemClipboard = async (): Promise<string> => {
  const bridge = nativeCapabilityBridge()
  try {
    if (bridge?.clipboardRead) {
      const value = bridge.clipboardRead()
      if (typeof value === 'string') {
        return value
      }
    }
  } catch {
    // fall through to web clipboard
  }
  if (navigator.clipboard?.readText) {
    return navigator.clipboard.readText()
  }
  throw new Error('clipboard read unavailable')
}

const openSystemExternal = (url: string) => {
  if (!/^https?:\/\//i.test(url)) {
    throw new Error('unsupported url')
  }
  const bridge = nativeCapabilityBridge()
  try {
    if (bridge?.openExternal && bridge.openExternal(url)) {
      return
    }
  } catch {
    // fall through to window.open
  }
  window.open(url, '_blank', 'noopener,noreferrer')
}

const shareSystemText = async (text: string, title: string) => {
  const bridge = nativeCapabilityBridge()
  try {
    if (bridge?.shareText && bridge.shareText(text, title, '')) {
      return true
    }
  } catch {
    // fall through to Web Share API
  }
  const nav = navigator as Navigator & {
    share?: (data: { text?: string; title?: string }) => Promise<void>
  }
  if (nav.share) {
    await nav.share({ text, title })
    return true
  }
  throw new Error('share unavailable')
}

const formatSize = (bytes: number) => {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return '0 B'
  }
  if (bytes < 1024) {
    return `${bytes} B`
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

const executeCapability = async (req: CapabilityRequest): Promise<CapabilityOutcome> => {
  const details = req.details || {}
  try {
    switch (req.capability) {
      case 'clipboard.write': {
        const text = String(details.text == null ? '' : details.text)
        const ok = await writeSystemClipboard(text)
        return ok ? { ok: true, result: true } : { ok: false, error: 'clipboard write failed' }
      }
      case 'clipboard.read': {
        return { ok: true, result: await readSystemClipboard() }
      }
      case 'download': {
        const name = safeFileName(String(details.name || 'download.txt')) || 'download.txt'
        const mime = String(details.mime || '')
        let blob: Blob
        if (req.payload) {
          blob = new Blob([req.payload], { type: mime || 'application/octet-stream' })
        } else if (typeof details.url === 'string' && details.url) {
          const response = await fetch(details.url)
          if (!response.ok) {
            throw new Error(`HTTP ${response.status}`)
          }
          blob = await response.blob()
        } else {
          blob = new Blob([String(details.text || '')], {
            type: mime || 'text/plain;charset=utf-8',
          })
        }
        await saveBlob(blob, name, mime || blob.type || '')
        return { ok: true, result: true }
      }
      case 'media':
      case 'audio':
        return { ok: true, result: true }
      case 'openExternal': {
        openSystemExternal(String(details.url || ''))
        return { ok: true, result: true }
      }
      case 'shareText': {
        await shareSystemText(String(details.text || ''), String(details.title || ''))
        return { ok: true, result: true }
      }
      case 'mic.start': {
        if (!hasNativeShell()) {
          return { ok: true, result: { native: false } }
        }
        const raw = await callBridgeAsync('app.micStreamStart', [
          Number(details.sampleRate) || 16000,
          Number(details.frameMs) || 40,
        ])
        type MicStartInfo = { ok?: boolean; id?: string; reason?: string; sampleRate?: number }
        let info: MicStartInfo | null = null
        if (typeof raw === 'string') {
          try {
            const parsed = JSON.parse(raw) as unknown
            if (parsed && typeof parsed === 'object') {
              info = parsed as MicStartInfo
            }
          } catch {
            info = null
          }
        } else if (raw && typeof raw === 'object') {
          info = raw as MicStartInfo
        }
        if (!info || !info.ok || !info.id) {
          return { ok: false, error: String(info?.reason || 'microphone unavailable') }
        }
        activeMicIds.add(String(info.id))
        return {
          ok: true,
          result: {
            native: true,
            id: String(info.id),
            sampleRate: Number(info.sampleRate) || 16000,
            channels: 1,
          },
        }
      }
      case 'mic.stop': {
        const id = String(details.id || '')
        if (id) {
          activeMicIds.delete(id)
          if (hasNativeShell()) {
            try {
              await callBridgeAsync('app.micStreamStop', [id])
            } catch {
              // ignore stop failure
            }
          }
        }
        return { ok: true, result: true }
      }
      default:
        return { ok: false, error: 'unsupported capability' }
    }
  } catch (error) {
    return { ok: false, error: errorMessage(error) }
  }
}

/** HTML 代码运行界面：全屏覆盖聊天，底部滑入滑出，左上角退出，支持按钮/捏合/滚轮缩放与权限申请 */
export const HtmlRunner = () => {
  const t = useTranslate()
  const source = useHtmlRunner((state) => state.source)
  const [snapshot, setSnapshot] = useState<HtmlRunnerSource | null>(null)
  const [closing, setClosing] = useState(false)
  const closeTimer = useRef(0)
  const [scale, setScale] = useState(1)
  const scaleRef = useRef(1)
  const iframeRef = useRef<HTMLIFrameElement | null>(null)
  const [memoryWarning, setMemoryWarning] = useState<number | null>(null)
  const [memoryUsage, setMemoryUsage] = useState<number | null>(null)
  const memoryHudEnabled = useDeveloper((state) => state.htmlMemoryHudEnabled)
  const theme = useTheme()
  const [mediaState, setMediaState] = useState({ active: false, canSwitch: false, facing: '' })
  const warningTitleId = useId()
  const promptTitleId = useId()
  const [permissionPrompt, setPermissionPrompt] = useState<CapabilityRequest | null>(null)
  const activePromptRef = useRef<CapabilityRequest | null>(null)
  const promptQueueRef = useRef<CapabilityRequest[]>([])
  const grantedRef = useRef<Set<CapabilityName>>(new Set())
  const capabilityHandlerRef = useRef<(req: CapabilityRequest) => void>(() => {})
  const [frameInfo, setFrameInfo] = useState<FrameInfo | null>(null)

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
    setMemoryWarning(null)
    setMemoryUsage(null)
    setMediaState({ active: false, canSwitch: false, facing: '' })
    stopActiveMics()
    // 立即停止沙箱内的计时器、媒体流与音频，画面保留到滑出动画结束
    try {
      iframeRef.current?.contentWindow?.postMessage(
        { __dsHtmlRunnerCommand: true, cmd: 'dispose' },
        '*'
      )
    } catch {
      // ignore
    }
    closeTimer.current = window.setTimeout(() => {
      closeTimer.current = 0
      // 卸载前先把 iframe 导航到空白页，立即中断页面脚本并释放已分配的堆外内存
      const frame = iframeRef.current
      if (frame) {
        try {
          frame.src = 'about:blank'
          frame.removeAttribute('srcdoc')
        } catch {
          // ignore
        }
      }
      setClosing(false)
      setSnapshot(null)
      setPermissionPrompt(null)
      activePromptRef.current = null
      promptQueueRef.current = []
    }, CLOSE_DURATION)
    return () => {
      if (closeTimer.current) {
        window.clearTimeout(closeTimer.current)
        closeTimer.current = 0
      }
    }
  }, [source, snapshot])

  const visible = source ?? snapshot
  const visibleId = visible?.id ?? 0
  const sourceId = source?.id ?? 0

  useLayoutEffect(() => {
    if (!sourceId) {
      return
    }
    scaleRef.current = 1
    setScale(1)
    setMemoryWarning(null)
    setMemoryUsage(null)
    setMediaState({ active: false, canSwitch: false, facing: '' })
    stopActiveMics()
    grantedRef.current = new Set()
    activePromptRef.current = null
    promptQueueRef.current = []
    setPermissionPrompt(null)
  }, [sourceId])

  const documentHtml = useMemo(
    () => (visible ? buildHtmlRunnerDocument(visible.code) : ''),
    [visible]
  )

  // 原生壳内把文档交给独立的 sandbox 源加载，获得真实安全源以使用媒体/剪贴板等标准 API
  useEffect(() => {
    if (!visibleId) {
      setFrameInfo(null)
      return
    }
    let cancelled = false
    let createdHost = ''
    setFrameInfo(null)
    if (!hasNativeShell()) {
      setFrameInfo({ id: visibleId, fallback: true })
      return
    }
    fetch(`${bridgeBase()}/runner/prepare`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: documentHtml,
      cache: 'no-store',
    })
      .then((response) => {
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`)
        }
        return response.json() as Promise<{ host?: string }>
      })
      .then((payload) => {
        if (cancelled) {
          if (payload?.host) {
            closeRunnerDocument(payload.host)
          }
          return
        }
        if (payload?.host) {
          createdHost = payload.host
          setFrameInfo({ id: visibleId, host: payload.host, src: `https://${payload.host}/` })
        } else {
          setFrameInfo({ id: visibleId, fallback: true })
        }
      })
      .catch(() => {
        if (!cancelled) {
          setFrameInfo({ id: visibleId, fallback: true })
        }
      })
    return () => {
      cancelled = true
      if (createdHost) {
        closeRunnerDocument(createdHost)
      }
    }
  }, [visibleId, documentHtml])

  const postToFrame = useCallback((message: Record<string, unknown>) => {
    const win = iframeRef.current?.contentWindow
    if (!win) {
      return
    }
    try {
      win.postMessage({ __dsHtmlRunnerCommand: true, ...message }, '*')
    } catch {
      // ignore
    }
  }, [])

  useEffect(() => {
    const win = window as unknown as {
      __dsSandboxMicChunk?: (id: string, pcm16: string) => void
      __dsSandboxMicEnded?: (id: string, error?: string) => void
    }
    const onChunk = (id: string, pcm16: string) => {
      postToFrame({ cmd: 'micChunk', id: String(id), pcm16: String(pcm16 || '') })
    }
    const onEnded = (id: string, error?: string) => {
      activeMicIds.delete(String(id))
      postToFrame({ cmd: 'micEnded', id: String(id), error: String(error || '') })
    }
    win.__dsSandboxMicChunk = onChunk
    win.__dsSandboxMicEnded = onEnded
    return () => {
      if (win.__dsSandboxMicChunk === onChunk) {
        delete win.__dsSandboxMicChunk
      }
      if (win.__dsSandboxMicEnded === onEnded) {
        delete win.__dsSandboxMicEnded
      }
    }
  }, [postToFrame])

  useEffect(() => stopActiveMics, [])

  const pumpPromptQueue = () => {
    while (!activePromptRef.current) {
      const next = promptQueueRef.current.shift()
      if (!next) {
        return
      }
      if (grantedRef.current.has(next.capability)) {
        void executeCapability(next).then((outcome) => {
          postToFrame({
            cmd: 'capabilityResult',
            id: next.id,
            capability: next.capability,
            allow: true,
            ...outcome,
          })
        })
        continue
      }
      activePromptRef.current = next
      setPermissionPrompt(next)
    }
  }

  const handleCapabilityRequest = (req: CapabilityRequest) => {
    const internal = req.capability === 'mic.start' || req.capability === 'mic.stop'
    if (internal) {
      if (!grantedRef.current.has('media')) {
        postToFrame({
          cmd: 'capabilityResult',
          id: req.id,
          capability: req.capability,
          allow: false,
          error: 'Permission denied',
        })
        return
      }
      void executeCapability(req).then((outcome) => {
        postToFrame({
          cmd: 'capabilityResult',
          id: req.id,
          capability: req.capability,
          allow: true,
          ...outcome,
        })
      })
      return
    }
    if (grantedRef.current.has(req.capability)) {
      void executeCapability(req).then((outcome) => {
        postToFrame({
          cmd: 'capabilityResult',
          id: req.id,
          capability: req.capability,
          allow: true,
          ...outcome,
        })
      })
      return
    }
    promptQueueRef.current.push(req)
    pumpPromptQueue()
  }
  capabilityHandlerRef.current = handleCapabilityRequest

  const allowPermission = () => {
    const req = activePromptRef.current
    if (!req) {
      return
    }
    grantedRef.current.add(req.capability)
    activePromptRef.current = null
    setPermissionPrompt(null)
    // 必须在点击事件同步栈内启动，剪贴板等 API 才能拿到用户手势
    void executeCapability(req).then((outcome) => {
      postToFrame({
        cmd: 'capabilityResult',
        id: req.id,
        capability: req.capability,
        allow: true,
        ...outcome,
      })
    })
    pumpPromptQueue()
  }

  const denyPermission = () => {
    const req = activePromptRef.current
    if (!req) {
      return
    }
    activePromptRef.current = null
    setPermissionPrompt(null)
    postToFrame({
      cmd: 'capabilityResult',
      id: req.id,
      capability: req.capability,
      allow: false,
      error: 'Permission denied',
    })
    pumpPromptQueue()
  }

  useEffect(() => {
    if (!visibleId) {
      return
    }
    const onMessage = (event: MessageEvent) => {
      const frame = iframeRef.current
      if (!frame || event.source !== frame.contentWindow) {
        return
      }
      const data = event.data as
        | {
            __dsHtmlRunner?: number
            type?: string
            used?: number
            scale?: number
            id?: unknown
            capability?: unknown
            details?: unknown
            payload?: unknown
            active?: unknown
            canSwitch?: unknown
            facing?: unknown
          }
        | null
      if (!data || data.__dsHtmlRunner !== 1) {
        return
      }
      if (data.type === 'capability') {
        if (typeof data.id === 'string' && typeof data.capability === 'string') {
          capabilityHandlerRef.current({
            id: data.id,
            capability: data.capability as CapabilityName,
            details:
              data.details && typeof data.details === 'object'
                ? (data.details as Record<string, unknown>)
                : {},
            payload: data.payload instanceof ArrayBuffer ? data.payload : undefined,
          })
        }
        return
      }
      if (data.type === 'memory') {
        const used = Number(data.used)
        if (Number.isFinite(used) && used > 0) {
          setMemoryWarning(used)
        }
        return
      }
      if (data.type === 'memoryStats') {
        const used = Number(data.used)
        if (Number.isFinite(used) && used >= 0) {
          setMemoryUsage(used)
        }
        return
      }
      if (data.type === 'scale') {
        const next = clampScale(Number(data.scale))
        if (Number.isFinite(next) && Math.abs(next - scaleRef.current) > 0.001) {
          scaleRef.current = next
          setScale(next)
        }
        return
      }
      if (data.type === 'mediaState') {
        setMediaState({
          active: Boolean(data.active),
          canSwitch: Boolean(data.canSwitch),
          facing: typeof data.facing === 'string' ? data.facing : '',
        })
        return
      }
      if (data.type === 'mediaError') {
        showToast({ key: 'htmlRunnerCameraSwitchFailed', type: 'error' })
        return
      }
      if (data.type === 'escape') {
        closeHtmlRunner()
      }
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [visibleId])

  useEffect(() => {
    if (!visibleId) {
      return
    }
    const win = iframeRef.current?.contentWindow
    if (!win) {
      return
    }
    try {
      win.postMessage({ __dsHtmlRunnerCommand: true, cmd: 'zoom', scale }, '*')
    } catch {
      // ignore
    }
  }, [scale, visibleId])

  useEffect(() => {
    if (!visibleId) {
      return
    }
    postToFrame({ cmd: 'memoryHud', enabled: memoryHudEnabled })
  }, [visibleId, memoryHudEnabled, postToFrame])

  useEffect(() => {
    if (!source) {
      return
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        closeHtmlRunner()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [source])

  if (!visible) {
    return null
  }

  const applyScale = (next: number) => {
    const clamped = clampScale(next)
    if (Math.abs(clamped - scaleRef.current) < 0.001) {
      return
    }
    scaleRef.current = clamped
    setScale(clamped)
  }

  const continueRunning = () => {
    setMemoryWarning(null)
    postToFrame({ cmd: 'continue' })
  }

  const switchCamera = () => {
    if (!mediaState.active || !mediaState.canSwitch) {
      return
    }
    postToFrame({ cmd: 'switchCamera' })
  }

  const handleFrameLoad = () => {
    postToFrame({ cmd: 'zoom', scale: scaleRef.current })
    postToFrame({ cmd: 'memoryHud', enabled: memoryHudEnabled })
  }

  const frameReady = frameInfo !== null && frameInfo.id === visibleId
  const frameSrc = frameReady && frameInfo && !frameInfo.fallback ? frameInfo.src : undefined
  const frameSrcDoc = frameReady && frameInfo?.fallback ? documentHtml : undefined

  let promptTitle = t('sandboxPermissionTitle')
  let promptDesc = ''
  if (permissionPrompt) {
    const details = permissionPrompt.details || {}
    switch (permissionPrompt.capability) {
      case 'clipboard.write':
        promptTitle = t('sandboxPermClipboardWriteTitle')
        promptDesc = t('sandboxPermClipboardWriteDesc', {
          preview: String(details.preview || '').slice(0, 120),
        })
        break
      case 'clipboard.read':
        promptTitle = t('sandboxPermClipboardReadTitle')
        promptDesc = t('sandboxPermClipboardReadDesc')
        break
      case 'download':
        promptTitle = t('sandboxPermDownloadTitle')
        promptDesc = t('sandboxPermDownloadDesc', {
          name: String(details.name || 'download.txt'),
          size: Number(details.size) > 0 ? formatSize(Number(details.size)) : '—',
        })
        break
      case 'media': {
        const parts: string[] = []
        if (details.camera) {
          parts.push(t('sandboxDeviceCamera'))
        }
        if (details.microphone) {
          parts.push(t('sandboxDeviceMicrophone'))
        }
        promptTitle = t('sandboxPermMediaTitle')
        promptDesc = t('sandboxPermMediaDesc', {
          devices: parts.join(t('sandboxListSeparator')) || t('sandboxDeviceCamera'),
        })
        break
      }
      case 'audio':
        promptTitle = t('sandboxPermAudioTitle')
        promptDesc = t('sandboxPermAudioDesc')
        break
      case 'openExternal':
        promptTitle = t('sandboxPermOpenExternalTitle')
        promptDesc = t('sandboxPermOpenExternalDesc', { url: String(details.url || '') })
        break
      case 'shareText':
        promptTitle = t('sandboxPermShareTitle')
        promptDesc = t('sandboxPermShareDesc', {
          preview: String(details.text || '').slice(0, 120),
        })
        break
    }
  }

  return createPortal(
    <div
      className={clsx(styles.root, closing && styles.rootClosing)}
      role="dialog"
      aria-modal="true"
      aria-label={t('htmlRunnerTitle')}
      data-ds-no-swipe=""
      data-runner-theme={theme}
    >
      {frameReady ? (
        <iframe
          key={visible.id}
          ref={iframeRef}
          className={styles.frame}
          title={t('htmlRunnerTitle')}
          sandbox={frameInfo?.fallback ? HTML_RUNNER_SANDBOX : HTML_RUNNER_REAL_SANDBOX}
          allow={HTML_RUNNER_IFRAME_ALLOW}
          src={frameSrc}
          srcDoc={frameSrcDoc}
          referrerPolicy="no-referrer"
          onLoad={handleFrameLoad}
        />
      ) : null}
      <button type="button" className={styles.exitButton} onClick={closeHtmlRunner}>
        <IconCloseOutline16 />
        <span>{t('htmlRunnerExit')}</span>
      </button>
      {memoryHudEnabled && memoryUsage !== null ? (
        <div
          className={clsx(
            styles.memoryHud,
            memoryUsage > HTML_RUNNER_MEMORY_LIMIT && styles.memoryHudHigh
          )}
        >
          {t('htmlRunnerMemoryUsage', {
            used: (memoryUsage / (1024 * 1024)).toFixed(1),
          })}
        </div>
      ) : null}
      <div className={styles.bottomDock}>
        {mediaState.active && mediaState.canSwitch ? (
          <button
            type="button"
            className={styles.cameraSwitch}
            aria-label={t('htmlRunnerSwitchCamera')}
            title={t('htmlRunnerSwitchCamera')}
            onClick={switchCamera}
          >
            <SwitchCameraIcon />
            <span>{t('htmlRunnerSwitchCamera')}</span>
          </button>
        ) : null}
        <div className={styles.zoomBar}>
          <button
            type="button"
            aria-label={t('filePreviewZoomOut')}
            disabled={scale <= MIN_SCALE + 0.001}
            onClick={() => applyScale(scaleRef.current - 0.25)}
          >
            −
          </button>
          <button
            type="button"
            className={styles.zoomValue}
            aria-label={t('filePreviewResetZoom')}
            onClick={() => applyScale(1)}
          >
            {Math.round(scale * 100)}%
          </button>
          <button
            type="button"
            aria-label={t('filePreviewZoomIn')}
            disabled={scale >= MAX_SCALE - 0.001}
            onClick={() => applyScale(scaleRef.current + 0.25)}
          >
            +
          </button>
        </div>
      </div>
      {permissionPrompt ? (
        <div
          className={styles.permissionBackdrop}
          role="alertdialog"
          aria-modal="true"
          aria-labelledby={promptTitleId}
        >
          <div className={styles.memoryCard}>
            <div id={promptTitleId} className={styles.memoryTitle}>
              {promptTitle}
            </div>
            <div className={styles.memoryText}>{promptDesc}</div>
            <div className={styles.memoryActions}>
              <button type="button" className={styles.permissionDeny} onClick={denyPermission}>
                {t('sandboxPermissionDeny')}
              </button>
              <button type="button" className={styles.permissionAllow} onClick={allowPermission}>
                {t('sandboxPermissionAllow')}
              </button>
            </div>
          </div>
        </div>
      ) : null}
      {memoryWarning !== null ? (
        <div
          className={styles.memoryBackdrop}
          role="alertdialog"
          aria-modal="true"
          aria-labelledby={warningTitleId}
        >
          <div className={styles.memoryCard}>
            <div id={warningTitleId} className={styles.memoryTitle}>
              {t('htmlRunnerMemoryTitle')}
            </div>
            <div className={styles.memoryText}>
              {t('htmlRunnerMemoryBody', {
                used: Math.max(1, Math.round(memoryWarning / (1024 * 1024))),
              })}
            </div>
            <div className={styles.memoryActions}>
              <button type="button" className={styles.memoryStop} onClick={closeHtmlRunner}>
                {t('htmlRunnerStop')}
              </button>
              <button type="button" className={styles.memoryContinue} onClick={continueRunning}>
                {t('htmlRunnerContinue')}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>,
    document.body
  )
}
