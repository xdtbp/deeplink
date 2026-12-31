import { clsx } from '../../utils/clsx.js'
import {
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import { createPortal } from 'react-dom'
import {
  IconGlobeLanguageOutline14,
  IconKeyboardOutline20,
  IconMicOutline16,
  IconSendOutline16,
  IconStopFill16,
  IconThinkOutline14,
} from '../base/icons.js'
import {
  IconCameraOutline20,
  IconCheckOutline20,
  IconCloseOutline20,
  IconFileOutline20,
  IconGalleryOutline20,
  IconPlusOutline20,
} from '../base/icons-extra.js'
import { pushBackHandler } from '../../services/backStack.js'
import {
  setSearch,
  setThinking,
  useSettings,
  useUiElementVisible,
} from '../../services/settings.js'
import { useIsMobile } from '../../app/viewport.js'
import { getRootZoom, hasStandardZoom } from '../../utils/layoutViewport.js'
import { useRelay } from '../../services/relay.js'
import { isFlashLikeModel, useRelayModels } from '../../services/relayModels.js'
import { activeChatModel, sendMessage, stopReply, useChatStore } from '../../services/chat/store.js'
import {
  addDraftFiles,
  EMPTY_DRAFT,
  getDraft,
  prepareDraftMessage,
  removeDraftAttachment,
  retryDraftAttachment,
  setDraftText,
  syncDraftUploadsForActiveSource,
  useDrafts,
  type DraftAttachment,
} from '../../services/chat/drafts.js'
import { stopReadAloud } from '../../services/speech/readAloud.js'
import { IconButton } from '../base/IconButton.js'
import { Tooltip } from '../base/Tooltip.js'
import { ensureApiKey } from '../settings/settingsDialogState.js'
import { useSources } from '../../services/client/sources.js'
import { prewarmDsWebChat } from '../../services/client/dsChat.js'
import { LOCAL_ACCOUNTS_EVENT } from '../../services/localAccounts.js'
import { useGuide } from '../../services/guide.js'
const ImageEditor = lazy(() =>
  import('./ImageEditor.js').then((module) => ({ default: module.ImageEditor }))
)

/** 发送前是否需要本地凭证：本地源要账号/API Key，中继 / DS 账号由中继侧鉴权 */
const clientReady = () => useSources.getState().activeSource !== 'local' || ensureApiKey()
import { showToast } from '../base/toastState.js'
import {
  ensurePhotoPermission,
  hydratePhotos,
  refreshPhotos,
  requestPhotoPermission,
  startPhotoWatcher,
  usePhotoCache,
} from '../../services/photoCache.js'
import { prepareUploadFile } from '../../services/imageCompress.js'
import { ACCEPT, ACCEPTED_EXTS, useUploads } from '../../services/attachments.js'
import {
  capturePhotoNative,
  consumeNativePickerSkipped,
  hasNativeCamera,
  hasNativeFilePicker,
  hasNativeGalleryPicker,
  pickFilesNative,
  pickImagesNative,
} from '../../services/nativePicker.js'
import { DraftAttachments } from './DraftAttachments.js'
import { ZoomableImage } from '../base/ZoomableImage.js'
import { openFilePreview, previewModeForFile } from '../../services/filePreview.js'
import { useVoiceInput } from './useVoiceInput.js'
import { getComposerProximity, useComposerProximity } from '../../services/composerExpansion.js'
import { setComposerMotionFrom, takeComposerMotionFrom } from '../../services/composerMotion.js'
import { prepareVoiceServiceOnUse } from '../../services/voiceService.js'
import { haptic } from '../../services/haptics.js'
import { setVoiceInputActive } from '../../services/voiceInputState.js'
import { VoiceButton } from './VoiceButton.js'
import { Spectrum } from './Spectrum.js'
import { VoiceRecordingOverlay } from './VoiceRecordingOverlay.js'
import { useTranslate } from '../../i18n/index.js'
import styles from './ChatInput.module.css'

const demoPhoto = (body: string) =>
  `data:image/svg+xml;charset=utf-8,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120">${body}</svg>`
  )}`

/** 引导期间加号面板使用的示例图片，不读取用户相册 */
const TOUR_DEMO_PHOTOS = [
  {
    id: 'tour-demo-photo-sunset',
    preview: demoPhoto(
      '<defs><linearGradient id="a" x1="0" y1="0" x2="0" y2="1"><stop stop-color="#ffb36b"/><stop offset="1" stop-color="#ff6f91"/></linearGradient></defs>' +
        '<rect width="120" height="120" fill="url(#a)"/><circle cx="78" cy="38" r="17" fill="#fff3c4"/>' +
        '<path d="M0 82 30 58 55 84 78 66 120 94V120H0Z" fill="#7a4b7e"/>' +
        '<path d="M0 96 34 78 66 100 92 84 120 100V120H0Z" fill="#4b2d5c"/>'
    ),
  },
  {
    id: 'tour-demo-photo-ocean',
    preview: demoPhoto(
      '<defs><linearGradient id="b" x1="0" y1="0" x2="0" y2="1"><stop stop-color="#9fdcff"/><stop offset="1" stop-color="#2e6fe0"/></linearGradient></defs>' +
        '<rect width="120" height="120" fill="url(#b)"/><circle cx="38" cy="32" r="14" fill="#ffffff" opacity=".85"/>' +
        '<path d="M0 74c18-12 30 10 48 0s30 10 48 0 18 8 24 4v42H0Z" fill="#1e4fb8" opacity=".8"/>' +
        '<path d="M0 92c16-10 28 8 44 0s28 8 44 0 20 6 32 2v26H0Z" fill="#12357e"/>'
    ),
  },
  {
    id: 'tour-demo-photo-forest',
    preview: demoPhoto(
      '<defs><linearGradient id="c" x1="0" y1="0" x2="0" y2="1"><stop stop-color="#c7f0c2"/><stop offset="1" stop-color="#3f9d63"/></linearGradient></defs>' +
        '<rect width="120" height="120" fill="url(#c)"/><circle cx="92" cy="26" r="11" fill="#fff5bd"/>' +
        '<path d="M0 84c20-18 40-16 60 0s40 16 60 0v36H0Z" fill="#2f7a4d"/>' +
        '<circle cx="30" cy="64" r="16" fill="#2e6b42"/><circle cx="54" cy="58" r="20" fill="#3c8a55"/>' +
        '<circle cx="82" cy="66" r="15" fill="#2e6b42"/>'
    ),
  },
]

// 新对话首次发送后会切换成带 id 的会话，此时重挂载也要保持输入框聚焦
let focusComposerOnNextMount = false

/** 输入框：自适应高度的文本框 + 文件 + 深度思考与智能搜索开关 + 语音输入 + 发送 / 停止 */
export const ChatInput = memo(function ChatInput({ sessionId }: { sessionId: string | null }) {
  const isMobile = useIsMobile()
  // 切换目标时释放录音、转写和 DOM 状态；文字与附件由草稿服务保留。
  // 手机模式新建对话不默认聚焦输入框，避免一进入就弹出键盘。
  const autoFocusComposer =
    (sessionId === null || focusComposerOnNextMount) && !(isMobile && sessionId === null)
  return (
    <Input
      key={sessionId === null ? 'new' : `session:${sessionId}`}
      sessionId={sessionId}
      autoFocusComposer={autoFocusComposer}
    />
  )
})

const Input = ({ sessionId, autoFocusComposer }: { sessionId: string | null; autoFocusComposer: boolean }) => {
  const t = useTranslate()
  const showVoiceInput = useUiElementVisible('voiceInput')
  const tourActive = useGuide((state) => state.tour)
  const draft = useDrafts((state) => state.drafts.get(sessionId) ?? EMPTY_DRAFT)
  const { text, attachments } = draft
  const setText = (value: string) => setDraftText(sessionId, value)
  const draftReady = useUploads((state) => prepareDraftMessage(draft, state.tasks) !== null)
  const streaming = useChatStore(
    (state) => sessionId !== null && Object.hasOwn(state.streaming, sessionId)
  )
  const thinking = useSettings((state) => state.thinking)
  const activeSource = useSources((state) => state.activeSource)
  const settingModel = useSettings((state) => state.model)
  const chatRelayId = useSettings((state) => state.chatRelayId)
  const sourceModelSettings = useSettings((state) => state.sourceModels)
  const sourceModelsState = useSources((state) => state.models)
  const relayModelsState = useRelayModels((state) => state.byRelay)
  const [localAccountsTick, setLocalAccountsTick] = useState(0)
  useEffect(() => {
    const sync = () => setLocalAccountsTick((value) => value + 1)
    window.addEventListener(LOCAL_ACCOUNTS_EVENT, sync)
    return () => window.removeEventListener(LOCAL_ACCOUNTS_EVENT, sync)
  }, [])
  useEffect(() => {
    syncDraftUploadsForActiveSource()
  }, [activeSource])
  // 只有 Flash 系模型支持服务端工具（搜索 / 读链接），按当前源/账号实际模型判断；
  // 上述 store 订阅保证模型/账号切换时此处重新计算
  const modelForSearch = (() => {
    void activeSource
    void settingModel
    void chatRelayId
    void sourceModelSettings
    void sourceModelsState
    void relayModelsState
    void localAccountsTick
    return activeChatModel()
  })()
  const modelCannotSearch = !isFlashLikeModel(modelForSearch)
  const importingHistory = useChatStore((state) => state.importingHistory)
  const isMobile = useIsMobile()
  const search = useSettings((state) => state.search)
  const phoneEnterAction = useSettings((state) => state.phoneEnterAction)
  const tabletEnterAction = useSettings((state) => state.tabletEnterAction)
  const tabletCtrlEnterAction = useSettings((state) => state.tabletCtrlEnterAction)
  const tabletShiftEnterAction = useSettings((state) => state.tabletShiftEnterAction)
  const tabletAltEnterAction = useSettings((state) => state.tabletAltEnterAction)
  const keyCustomizationEnabled = useSettings((state) => state.keyCustomizationEnabled)
  // 网页搜索接口被禁用、或当前模型不支持服务端工具时，按钮保留但不可用；已开启的搜索自动关掉
  const searchBlocked = useRelay((state) => state.routes.search.target === 'disabled')
  const searchDisabled = searchBlocked || modelCannotSearch
  useEffect(() => {
    if (searchDisabled && search) {
      setSearch(false)
    }
  }, [searchDisabled, search])
  const fileInputRef = useRef<HTMLInputElement>(null)
  const cameraInputRef = useRef<HTMLInputElement>(null)
  const galleryInputRef = useRef<HTMLInputElement>(null)
  const pickerBusyRef = useRef(false)
  const [showPanel, setShowPanel] = useState(false)
  const [inputMode, setInputMode] = useState<'text' | 'voice'>('text')
  // 关闭时先播收起动画再卸载
  const [panelClosing, setPanelClosing] = useState(false)
  const panelClosingRef = useRef(false)
  const panelTimer = useRef<number | null>(null)
  const panelRaf = useRef(0)
  const panelRef = useRef<HTMLDivElement>(null)
  const panelBodyRef = useRef<HTMLDivElement>(null)
  const panelVisibleRef = useRef(false)
  panelVisibleRef.current = showPanel
  const closePanel = useCallback(() => {
    if (!panelVisibleRef.current || panelClosingRef.current) {
      return
    }
    panelClosingRef.current = true
    const outer = panelRef.current
    const body = panelBodyRef.current
    if (outer) {
      const from = outer.offsetHeight || body?.offsetHeight || 0
      outer.style.transition = 'none'
      outer.style.height = `${from}px`
      outer.style.opacity = '1'
      outer.dataset.open = 'false'
      // 强制回流，保证收起从当前实际高度开始
      void outer.offsetHeight
      outer.style.transition =
        'height 220ms cubic-bezier(0.32, 0.72, 0, 1), opacity 150ms ease-out'
      outer.style.height = '0px'
      outer.style.opacity = '0'
    }
    setPanelClosing(true)
    if (panelTimer.current !== null) {
      window.clearTimeout(panelTimer.current)
    }
    panelTimer.current = window.setTimeout(() => {
      panelClosingRef.current = false
      const current = panelRef.current
      if (current) {
        current.style.transition = ''
        current.style.height = ''
        current.style.opacity = ''
        current.dataset.open = ''
      }
      setShowPanel(false)
      setPanelClosing(false)
    }, 230)
  }, [])
  useEffect(
    () => () => {
      if (panelTimer.current !== null) {
        window.clearTimeout(panelTimer.current)
      }
      if (panelRaf.current) {
        cancelAnimationFrame(panelRaf.current)
      }
    },
    []
  )

  // 加号面板展开：外层高度从 0 平滑过渡到内容实际高度，内容轻微上移淡入
  useLayoutEffect(() => {
    if (!showPanel || panelClosing) {
      return
    }
    const outer = panelRef.current
    const body = panelBodyRef.current
    if (!outer || !body) {
      return
    }
    if (panelRaf.current) {
      cancelAnimationFrame(panelRaf.current)
      panelRaf.current = 0
    }
    outer.style.transition = 'none'
    outer.style.height = '0px'
    outer.style.opacity = '0'
    outer.dataset.open = 'false'
    void outer.offsetHeight
    panelRaf.current = requestAnimationFrame(() => {
      panelRaf.current = 0
      if (!panelRef.current || !panelBodyRef.current) {
        return
      }
      const target = panelBodyRef.current.offsetHeight
      outer.style.transition =
        'height 260ms cubic-bezier(0.22, 1, 0.36, 1), opacity 180ms ease'
      outer.style.height = `${target}px`
      outer.style.opacity = '1'
      outer.dataset.open = 'true'
    })
    const observer = new ResizeObserver(() => {
      if (outer.dataset.open !== 'true') {
        return
      }
      outer.style.height = `${body.offsetHeight}px`
    })
    observer.observe(body)
    return () => {
      observer.disconnect()
      if (panelRaf.current) {
        cancelAnimationFrame(panelRaf.current)
        panelRaf.current = 0
      }
    }
  }, [showPanel, panelClosing])

  const [editingFile, setEditingFile] = useState<File | null>(null)
  const [editingFromCamera, setEditingFromCamera] = useState(false)
  /** 正在被替换的草稿附件（从预览里点「编辑」时记下 id） */
  const [editingAttachmentId, setEditingAttachmentId] = useState<string | null>(null)
  /** 缩略图大图预览 */
  const [previewItem, setPreviewItem] = useState<DraftAttachment | null>(null)
  const pendingSendRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    return () => {
      pendingSendRef.current?.()
      pendingSendRef.current = null
    }
  }, [sessionId])

  // 返回键：先关闭附件预览，再关闭「+」面板
  useEffect(() => {
    if (!previewItem) {
      return
    }
    return pushBackHandler(() => setPreviewItem(null))
  }, [previewItem])

  useEffect(() => {
    if (!showPanel) {
      return
    }
    return pushBackHandler(closePanel)
  }, [showPanel, closePanel])
  type NativeBridge = {
    getRecentPhotos?: (limit: number) => string
    getPhotoData?: (id: string) => string
    getPhotoDataAsync?: (id: string) => Promise<string>
    getPhotoFileAsync?: (id: string) => Promise<string>
  }

  // 相册缓存：常驻比对，新照片静默进缓存；面板里直接用缓存渲染
  const recentPhotos = usePhotoCache((state) => state.photos)
  const freshPhotos = usePhotoCache((state) => state.fresh)
  const photoPermission = usePhotoCache((state) => state.permission)
  const [rowShift, setRowShift] = useState(false)

  useEffect(() => {
    startPhotoWatcher()
  }, [])

  // 打开面板：先渲染缓存，等展开动画播完再比对一次；没授权时顺手申请一次
  useEffect(() => {
    if (!showPanel) {
      return
    }
    hydratePhotos()
    void ensurePhotoPermission()
    const timer = window.setTimeout(() => refreshPhotos(), 300)
    return () => window.clearTimeout(timer)
  }, [showPanel])

  // 预览是分帧解码的，真正「有新图」以缓存里的 fresh 为准，插入时播一次后移动画
  useEffect(() => {
    if (freshPhotos.length === 0) {
      return
    }
    setRowShift(true)
    const timer = window.setTimeout(() => setRowShift(false), 320)
    return () => window.clearTimeout(timer)
  }, [freshPhotos])

  /** 最近照片在草稿里的文件名以 photo_<id> 为基名；压缩改格式后会换扩展名 */
  const photoName = (id: string) => `photo_${id}.jpg`
  const photoBaseName = (id: string) => `photo_${id}`
  const isSamePhoto = (name: string, id: string) =>
    name.replace(/\.[^.]+$/, '') === photoBaseName(id)

  /** 取相册原图并转成 File */
  const readRecentPhoto = async (id: string): Promise<File | null> => {
    const bridge = (window as unknown as { AndroidMedia?: NativeBridge }).AndroidMedia
    // 优先走原生临时文件 URL：原图直接流式写入共享目录，由本地协议提供，
    // fetch 成 Blob 即可，避免整图 base64 穿过桥并在 WebView 主线程逐字节解码。
    if (bridge?.getPhotoFileAsync) {
      try {
        const raw = await bridge.getPhotoFileAsync(id)
        if (raw) {
          const info = JSON.parse(raw) as { url?: string; mime?: string }
          if (info.url) {
            const response = await fetch(`${info.url}?v=${Date.now()}`, { cache: 'no-store' })
            if (response.ok) {
              const blob = await response.blob()
              return new File([blob], photoName(id), {
                type: info.mime || blob.type || 'image/jpeg',
              })
            }
          }
        }
      } catch {
        // 新通道不可用时回退旧 data URI 通道
      }
    }
    let dataUri = ''
    try {
      if (bridge?.getPhotoDataAsync) {
        dataUri = (await bridge.getPhotoDataAsync(id)) || ''
      } else {
        dataUri = bridge?.getPhotoData?.(id) ?? ''
      }
    } catch {
      dataUri = ''
    }
    if (!dataUri) {
      return null
    }
    const comma = dataUri.indexOf(',')
    const mime = /data:([^;]+)/.exec(dataUri.slice(0, comma))?.[1] ?? 'image/jpeg'
    const binary = atob(dataUri.slice(comma + 1))
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i)
    }
    return new File([bytes], photoName(id), { type: mime })
  }

  /**
   * 快捷相册支持多选：点一下即加入草稿并开始上传，再点一下取消并移除。
   * 选中态直接由草稿附件推导，删除缩略图后这里也会同步取消。
   */
  const recentPhotoBusyRef = useRef<Set<string>>(new Set())
  const [recentPhotoBusyIds, setRecentPhotoBusyIds] = useState<string[]>([])
  const setRecentPhotoBusy = (id: string, busy: boolean) => {
    setRecentPhotoBusyIds((prev) =>
      busy ? (prev.includes(id) ? prev : [...prev, id]) : prev.filter((item) => item !== id)
    )
  }
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const toggleRecentPhoto = async (id: string) => {
    if (useChatStore.getState().importingHistory || !clientReady()) {
      return
    }
    const current = getDraft(sessionId).attachments
    const picked = current.find((item) => isSamePhoto(item.file.name, id))
    if (picked) {
      removeDraftAttachment(sessionId, picked.id)
      return
    }
    if (recentPhotoBusyRef.current.has(id)) {
      return
    }
    recentPhotoBusyRef.current.add(id)
    setRecentPhotoBusy(id, true)
    try {
      const file = await readRecentPhoto(id)
      if (!mountedRef.current || useChatStore.getState().importingHistory) {
        return
      }
      if (!file) {
        // 相册里存在已被删除的残留条目，缩略图还在但原图读不到
        showToast({ key: 'photoReadFailed' })
        return
      }
      // 等待读取期间可能已经被其他入口加入草稿，避免重复附件
      if (getDraft(sessionId).attachments.some((item) => isSamePhoto(item.file.name, id))) {
        return
      }
      const error = addDraftFiles(sessionId, [file], useSettings.getState().apiKey ?? '')
      if (error) {
        showToast(error)
      }
    } finally {
      recentPhotoBusyRef.current.delete(id)
      setRecentPhotoBusy(id, false)
    }
  }

  const addFiles = (files: File[]) => {
    // 上传前按「压缩图片」的设置处理一遍（无损模式直接跳过）
    void (async () => {
      const prepared = await Promise.all(files.map((file) => prepareUploadFile(file)))
      const error = addDraftFiles(sessionId, prepared, useSettings.getState().apiKey ?? '')
      if (error) {
        showToast(error)
      }
    })()
  }

  const acceptFiles = (files: File[], fromCamera = false) => {
    if (files.length === 0 || useChatStore.getState().importingHistory || !clientReady()) {
      return
    }
    // 单张图片先进入圈画标注，标注完成后再作为附件上传。
    // 部分系统相册返回的 File 没有 MIME，退回到扩展名判断。
    const isImage = (file: File) =>
      file.type.startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp|heic|heif)$/i.test(file.name)
    const imageFile = files.find(isImage)
    if (imageFile && files.length === 1) {
      setEditingFile(imageFile)
      setEditingFromCamera(fromCamera)
      return
    }
    addFiles(files)
  }

  const openNativePicker = async (mode: 'camera' | 'files' | 'gallery') => {
    if (pickerBusyRef.current) {
      return true
    }
    const available =
      mode === 'camera'
        ? hasNativeCamera()
        : mode === 'gallery'
          ? hasNativeGalleryPicker()
          : hasNativeFilePicker()
    if (!available) {
      return false
    }
    pickerBusyRef.current = true
    try {
      const files =
        mode === 'camera'
          ? await capturePhotoNative()
          : mode === 'gallery'
            ? await pickImagesNative()
            : await pickFilesNative(ACCEPTED_EXTS)
      const skipped = consumeNativePickerSkipped()
      if (files && files.length > 0) {
        acceptFiles(files, mode === 'camera')
      }
      if (skipped > 0) {
        showToast({ key: 'attachFilesSkippedTooLarge', params: { count: skipped } })
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : ''
      const internal =
        !message ||
        message === 'timeout' ||
        message === 'picker failed' ||
        message === 'picker empty' ||
        message === 'picker start failed' ||
        /^(bridge |activity not ready)/i.test(message)
      if (!internal) {
        showToast(message)
      } else {
        showToast({
          key: mode === 'camera' ? 'attachCameraFailed' : 'attachFileFailed',
          type: 'error',
        })
      }
    } finally {
      pickerBusyRef.current = false
    }
    return true
  }
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const prewarmAtRef = useRef(0)
  const prewarmNativeChat = () => {
    const now = Date.now()
    if (now - prewarmAtRef.current < 8000) {
      return
    }
    prewarmAtRef.current = now
    const source = activeSource
    window.setTimeout(() => prewarmDsWebChat(source), 0)
  }
  const wrapperRef = useRef<HTMLDivElement>(null)
  const textareaWrapperRef = useRef<HTMLDivElement>(null)
  const mirrorRef = useRef<HTMLDivElement>(null)
  const functionRowRef = useRef<HTMLDivElement>(null)
  const togglesRef = useRef<HTMLDivElement>(null)
  const [inputFocused, setInputFocused] = useState(false)
  const [voiceCancelArmed, setVoiceCancelArmed] = useState(false)
  const [togglesFade, setTogglesFade] = useState({ left: false, right: false })
  const readNativeModifiers = () => {
    try {
      const mask = Number(
        (
          window as unknown as {
            AndroidApp?: { hardwareModifiersMask?: () => number }
          }
        ).AndroidApp?.hardwareModifiersMask?.()
      )
      if (!Number.isFinite(mask) || mask <= 0) {
        return { ctrl: false, shift: false, alt: false, meta: false }
      }
      return {
        ctrl: (mask & 1) !== 0,
        shift: (mask & 2) !== 0,
        alt: (mask & 4) !== 0,
        meta: (mask & 8) !== 0,
      }
    } catch {
      return { ctrl: false, shift: false, alt: false, meta: false }
    }
  }
  const imeAnchorRafRef = useRef(0)
  const imeMirrorRef = useRef<HTMLDivElement | null>(null)
  const imeMarkerRef = useRef<HTMLSpanElement | null>(null)
  const imeMirrorStyleRef = useRef('')
  const reportImeCursorAnchor = useCallback(() => {
    if (imeAnchorRafRef.current) {
      return
    }
    imeAnchorRafRef.current = window.requestAnimationFrame(() => {
      imeAnchorRafRef.current = 0
      const ta = textareaRef.current
      const bridge = (
        window as unknown as {
          AndroidApp?: {
            updateImeCursorAnchor?: (
              x: number,
              y: number,
              top: number,
              bottom: number,
              selectionStart: number,
              selectionEnd: number
            ) => void
          }
        }
      ).AndroidApp
      if (!ta || document.activeElement !== ta || !bridge?.updateImeCursorAnchor) {
        return
      }
      try {
        const style = getComputedStyle(ta)
        let mirror = imeMirrorRef.current
        if (!mirror) {
          mirror = document.createElement('div')
          mirror.setAttribute('aria-hidden', 'true')
          mirror.style.cssText =
            'position:fixed;left:0;top:0;visibility:hidden;pointer-events:none;white-space:pre-wrap;overflow-wrap:break-word;'
          imeMirrorRef.current = mirror
        }
        if (!document.body.contains(mirror)) {
          document.body.appendChild(mirror)
        }
        const styleKey = [
          style.font,
          style.fontFamily,
          style.fontSize,
          style.fontWeight,
          style.letterSpacing,
          style.lineHeight,
          style.padding,
          style.border,
          style.boxSizing,
          style.width,
          style.textAlign,
          style.tabSize,
        ].join('|')
        if (imeMirrorStyleRef.current !== styleKey) {
          imeMirrorStyleRef.current = styleKey
          mirror.style.font = style.font
          mirror.style.fontFamily = style.fontFamily
          mirror.style.fontSize = style.fontSize
          mirror.style.fontWeight = style.fontWeight
          mirror.style.letterSpacing = style.letterSpacing
          mirror.style.lineHeight = style.lineHeight
          mirror.style.padding = style.padding
          mirror.style.border = style.border
          mirror.style.boxSizing = style.boxSizing
          mirror.style.width = style.width
          mirror.style.textAlign = style.textAlign
          mirror.style.tabSize = style.tabSize
        }
        const caret = ta.selectionEnd ?? ta.value.length
        mirror.textContent = ta.value.slice(0, caret)
        let marker = imeMarkerRef.current
        if (!marker) {
          marker = document.createElement('span')
          imeMarkerRef.current = marker
        }
        const nextChar = ta.value.charAt(caret)
        marker.textContent = nextChar && nextChar !== '\n' ? nextChar : '\u200b'
        mirror.appendChild(marker)
        const mirrorRect = mirror.getBoundingClientRect()
        const markerRect = marker.getBoundingClientRect()
        const taRect = ta.getBoundingClientRect()
        const zoom = getRootZoom()
        const standard = hasStandardZoom()
        const oldZoom =
          !!document.documentElement.hasAttribute('data-desktop-mode') && zoom !== 1 && !standard
        const dpr = window.devicePixelRatio || 1
        const rectScale = (oldZoom ? zoom : 1) * dpr
        const scrollScale = standard ? zoom : 1
        const localX = taRect.left + (markerRect.left - mirrorRect.left) - ta.scrollLeft * scrollScale
        const localY = taRect.top + (markerRect.top - mirrorRect.top) - ta.scrollTop * scrollScale
        const lineCss = markerRect.height || parseFloat(style.lineHeight) || 20
        const x = localX * rectScale
        const caretTop = localY * rectScale
        const linePx = Math.max(1, lineCss * rectScale)
        const caretBottom = caretTop + linePx
        const viewportH = window.innerHeight * dpr
        let y = caretTop
        let top = caretTop
        let bottom = caretBottom
        if (caretTop > viewportH * 0.35) {
          // 输入框位于屏幕下半部：抬高插入标记，让候选条显示在输入框上方
          y = caretTop - linePx
          top = y - linePx * 0.7
          bottom = viewportH - 6
        }
        bridge.updateImeCursorAnchor(
          x,
          y,
          top,
          bottom,
          ta.selectionStart ?? 0,
          ta.selectionEnd ?? 0
        )
      } catch {
        // 忽略部分老 WebView 的光标测量异常
      }
    })
  }, [])
  useEffect(() => {
    const ta = textareaRef.current
    if (!ta) {
      return
    }
    const schedule = () => reportImeCursorAnchor()
    const events = ['input', 'click', 'select', 'focus', 'compositionupdate', 'compositionend']
    events.forEach((name) => ta.addEventListener(name, schedule))
    document.addEventListener('selectionchange', schedule)
    document.addEventListener('visibilitychange', schedule)
    const timer = window.setTimeout(schedule, 160)
    return () => {
      events.forEach((name) => ta.removeEventListener(name, schedule))
      document.removeEventListener('selectionchange', schedule)
      document.removeEventListener('visibilitychange', schedule)
      window.clearTimeout(timer)
      if (imeAnchorRafRef.current) {
        window.cancelAnimationFrame(imeAnchorRafRef.current)
        imeAnchorRafRef.current = 0
      }
      const mirror = imeMirrorRef.current
      if (mirror) {
        mirror.remove()
      }
      imeMirrorRef.current = null
      imeMarkerRef.current = null
      imeMirrorStyleRef.current = ''
    }
  }, [sessionId, reportImeCursorAnchor])
  // 全局滚动/缩放监听只在输入框聚焦时挂载，避免长对话滚动时无谓触发光标重测
  useEffect(() => {
    if (!inputFocused) {
      return
    }
    // 键盘抬起/收起的连续 resize 事件做节流，避免逐帧测量文本镜像并触发同步桥调用
    let timer = 0
    const schedule = () => {
      if (timer) {
        return
      }
      timer = window.setTimeout(() => {
        timer = 0
        reportImeCursorAnchor()
      }, 50)
    }
    const vv = window.visualViewport
    window.addEventListener('resize', schedule)
    window.addEventListener('scroll', schedule, true)
    vv?.addEventListener('resize', schedule)
    vv?.addEventListener('scroll', schedule)
    return () => {
      if (timer) {
        window.clearTimeout(timer)
      }
      window.removeEventListener('resize', schedule)
      window.removeEventListener('scroll', schedule, true)
      vv?.removeEventListener('resize', schedule)
      vv?.removeEventListener('scroll', schedule)
    }
  }, [inputFocused, reportImeCursorAnchor])
  useEffect(() => {
    if (inputFocused) {
      reportImeCursorAnchor()
    }
  }, [text, inputFocused, reportImeCursorAnchor])
  const expansionMetricsRef = useRef<{
    compactH: number
    expandedH: number
    rowH: number
    rowPadTop: number
    rowPadBottom: number
    rowMarginTop: number
    compactPadTop: number
    expandedPadTop: number
  } | null>(null)
  const proximityRef = useRef(getComposerProximity())
  const canCollapseRef = useRef(false)
  const inputFocusedRef = useRef(false)
  const expansionMountedRef = useRef(false)
  const pinnedOpenRef = useRef(false)
  const collapsedRef = useRef(false)
  const suppressFocusRef = useRef(false)
  const pendingExpandRef = useRef(false)
  const expansionValueRef = useRef(1)
  const expansionVelocityRef = useRef(0)
  const expansionTargetRef = useRef(1)
  const expansionRafRef = useRef(0)
  const expansionLastRef = useRef(0)
  const lastAppliedExpansionRef = useRef(-1)
  const expansionStaticRef = useRef({ textarea: false, row: false })
  const expansionPointerRef = useRef(false)
  const inputModeRef = useRef<'text' | 'voice'>('text')
  inputModeRef.current = inputMode

  useEffect(
    () => () => {
      if (expansionRafRef.current) {
        cancelAnimationFrame(expansionRafRef.current)
        expansionRafRef.current = 0
      }
      document
        .querySelector('[data-composer-collapsed]')
        ?.removeAttribute('data-composer-collapsed')
    },
    []
  )

  // 从新建对话发送首条消息后，输入框从居中位置平滑移动到屏幕底端
  useLayoutEffect(() => {
    const from = takeComposerMotionFrom()
    const wrapper = wrapperRef.current
    if (!from || !wrapper || sessionId === null) {
      return
    }
    const to = wrapper.getBoundingClientRect()
    if (to.width <= 0 || to.height <= 0) {
      return
    }
    const dx = from.left - to.left
    const dy = from.top - to.top
    if (Math.abs(dx) < 1 && Math.abs(dy) < 1) {
      return
    }
    wrapper.style.transition = 'none'
    wrapper.style.transform = `translate(${dx}px, ${dy}px)`
    wrapper.style.willChange = 'transform'
    void wrapper.offsetHeight
    wrapper.style.transition = 'transform 0.42s cubic-bezier(0.22, 0.8, 0.24, 1)'
    wrapper.style.transform = 'translate(0px, 0px)'
    let done = false
    let timer = 0
    const cleanup = () => {
      if (done) {
        return
      }
      done = true
      window.clearTimeout(timer)
      wrapper.style.transition = ''
      wrapper.style.transform = ''
      wrapper.style.willChange = ''
      wrapper.removeEventListener('transitionend', onEnd)
    }
    const onEnd = (event: TransitionEvent) => {
      if (event.target === wrapper && event.propertyName === 'transform') {
        cleanup()
      }
    }
    wrapper.addEventListener('transitionend', onEnd)
    timer = window.setTimeout(cleanup, 700)
    return cleanup
  }, [sessionId])

  const retryFile = useCallback(
    (id: string) => {
      if (!useChatStore.getState().importingHistory && clientReady()) {
        retryDraftAttachment(sessionId, id, useSettings.getState().apiKey ?? '')
      }
    },
    [sessionId]
  )
  const removeFile = useCallback(
    (id: string, keepPreview = false) => {
      if (!useChatStore.getState().importingHistory) {
        removeDraftAttachment(sessionId, id, { keepPreview })
      }
    },
    [sessionId]
  )

  /** 转写结果插入到光标处，并把光标移到插入内容之后 */
  useEffect(() => {
    if ((!showVoiceInput || !isMobile) && inputMode === 'voice') {
      setInputMode('text')
    }
  }, [showVoiceInput, isMobile, inputMode])


  const voice = useVoiceInput((transcript) => {
    const textarea = textareaRef.current
    const current = getDraft(sessionId).text
    const start = textarea?.selectionStart ?? current.length
    const end = textarea?.selectionEnd ?? current.length
    setText(current.slice(0, start) + transcript + current.slice(end))
    if (inputModeRef.current === 'voice') {
      haptic()
    }
    setInputMode('text')
    requestAnimationFrame(() => {
      textarea?.setSelectionRange(start + transcript.length, start + transcript.length)
    })
  })

  // 仅长按录音期间拦截侧滑手势；切换到语音输入面板本身不应禁用侧边栏
  useEffect(() => {
    setVoiceInputActive(voice.status === 'recording')
    return () => setVoiceInputActive(false)
  }, [voice.status])

  // 欢迎页导入后会话 ID 不变，不能依赖卸载取消语音；订阅开始事件也覆盖快速完成的导入。
  const cancelVoice = voice.cancel
  useEffect(
    () =>
      useChatStore.subscribe((state, previous) => {
        if (state.importingHistory && !previous.importingHistory) {
          cancelVoice()
        }
      }),
    [cancelVoice]
  )

  // 移动端录音时用频谱替代输入框内容
  const recording = voice.status === 'recording'

  const composerEmpty =
    sessionId !== null &&
    !tourActive &&
    !importingHistory &&
    inputMode === 'text' &&
    text.trim().length === 0 &&
    attachments.length === 0 &&
    voice.status === 'idle' &&
    !showPanel &&
    !panelClosing &&
    !editingFile &&
    !previewItem
  canCollapseRef.current = composerEmpty
  inputFocusedRef.current = inputFocused

  const applyExpansion = useCallback((progress: number) => {
    const metrics = expansionMetricsRef.current
    const textareaWrapper = textareaWrapperRef.current
    const row = functionRowRef.current
    if (!metrics || !textareaWrapper || !row) {
      return
    }
    const textarea = textareaRef.current
    const p = Math.max(0, Math.min(1, progress))
    const rounded = Math.round(p * 1000) / 1000
    if (rounded === lastAppliedExpansionRef.current) {
      return
    }
    lastAppliedExpansionRef.current = rounded
    const nextCollapsed = p <= 0.5
    if (nextCollapsed !== collapsedRef.current) {
      collapsedRef.current = nextCollapsed
      const wrapper = wrapperRef.current
      const host = wrapper?.closest('[class*="footer-"]')?.parentElement
      host?.toggleAttribute('data-composer-collapsed', nextCollapsed)
    }
    if (!expansionStaticRef.current.textarea) {
      expansionStaticRef.current.textarea = true
      textareaWrapper.style.transition = 'none'
      textareaWrapper.style.overflow = 'hidden'
    }
    textareaWrapper.style.height = `${(
      metrics.compactH +
      (metrics.expandedH - metrics.compactH) * p
    ).toFixed(2)}px`
    if (textarea) {
      const paddingTop =
        metrics.compactPadTop + (metrics.expandedPadTop - metrics.compactPadTop) * p
      textarea.style.paddingTop = `${Math.max(0, paddingTop).toFixed(2)}px`
    }
    if (!expansionStaticRef.current.row) {
      expansionStaticRef.current.row = true
      row.style.transition = 'none'
      row.style.overflow = 'hidden'
      row.style.boxSizing = 'border-box'
    }
    row.style.height = `${(metrics.rowH * p).toFixed(2)}px`
    row.style.paddingTop = `${(metrics.rowPadTop * p).toFixed(2)}px`
    row.style.paddingBottom = `${(metrics.rowPadBottom * p).toFixed(2)}px`
    row.style.marginTop = `${(metrics.rowMarginTop * p).toFixed(2)}px`
    row.style.opacity = `${Math.min(1, p * 1.45).toFixed(3)}`
    const pointerDisabled = p < 0.9
    if (pointerDisabled !== expansionPointerRef.current) {
      expansionPointerRef.current = pointerDisabled
      row.style.pointerEvents = pointerDisabled ? 'none' : ''
    }
  }, [])

  // 用阻尼弹簧逐帧驱动展开/收起，避免滚动过程中频繁重启 CSS 过渡造成卡顿
  const springTo = useCallback(
    (target: number, immediate = false) => {
      const clamped = Math.max(0, Math.min(1, target))
      expansionTargetRef.current = clamped
      if (immediate) {
        if (expansionRafRef.current) {
          cancelAnimationFrame(expansionRafRef.current)
          expansionRafRef.current = 0
        }
        expansionValueRef.current = clamped
        expansionVelocityRef.current = 0
        applyExpansion(clamped)
        return
      }
      const value = expansionValueRef.current
      const velocity = expansionVelocityRef.current
      if (Math.abs(value - clamped) < 0.001 && Math.abs(velocity) < 0.01) {
        expansionValueRef.current = clamped
        expansionVelocityRef.current = 0
        applyExpansion(clamped)
        return
      }
      if (expansionRafRef.current) {
        return
      }
      expansionLastRef.current = performance.now()
      const step = (now: number) => {
        const dt = Math.min(0.032, Math.max(0.001, (now - expansionLastRef.current) / 1000))
        expansionLastRef.current = now
        const goal = expansionTargetRef.current
        const current = expansionValueRef.current
        const stiffness = 260
        const damping = 34
        const accel = -stiffness * (current - goal) - damping * expansionVelocityRef.current
        let nextVelocity = expansionVelocityRef.current + accel * dt
        let next = current + nextVelocity * dt
        if (next >= 1) {
          next = 1
          nextVelocity = Math.min(0, nextVelocity)
        } else if (next <= 0) {
          next = 0
          nextVelocity = Math.max(0, nextVelocity)
        }
        if (Math.abs(next - goal) < 0.0012 && Math.abs(nextVelocity) < 0.02) {
          expansionValueRef.current = goal
          expansionVelocityRef.current = 0
          expansionRafRef.current = 0
          applyExpansion(goal)
          return
        }
        expansionValueRef.current = next
        expansionVelocityRef.current = nextVelocity
        applyExpansion(next)
        expansionRafRef.current = requestAnimationFrame(step)
      }
      expansionRafRef.current = requestAnimationFrame(step)
    },
    [applyExpansion]
  )

  const syncExpansionMetrics = useCallback(() => {
    const mirror = mirrorRef.current
    const row = functionRowRef.current
    if (!mirror || !row) {
      return
    }
    const mirrorStyle = getComputedStyle(mirror)
    const lineHeight = parseFloat(mirrorStyle.lineHeight) || (isMobile ? 22 : 23)
    const paddingTop = parseFloat(mirrorStyle.paddingTop) || (isMobile ? 8 : 12)
    // 文字与语音模式共用同一套高度，切换时输入框高度保持不变
    const minMirror = parseFloat(mirrorStyle.minHeight) || Math.round(lineHeight * 2 + paddingTop)
    const compactMin = isMobile ? 46 : 56
    const compactH = Math.max(
      compactMin,
      Math.round(lineHeight + paddingTop + (isMobile ? 8 : 12)),
      minMirror
    )
    const expandedH = Math.max(compactH, mirror.offsetHeight)
    const expandedPadTop = Math.max(0, paddingTop)
    const compactPadTop = Math.max(0, (compactH - lineHeight) / 2)
    const previous = expansionMetricsRef.current
    const captureRow = !previous || previous.rowH <= 0
    if (captureRow) {
      if (row.offsetHeight <= 0) {
        return
      }
      const rowStyle = getComputedStyle(row)
      expansionMetricsRef.current = {
        compactH,
        expandedH,
        rowH: row.offsetHeight,
        rowPadTop: parseFloat(rowStyle.paddingTop) || 0,
        rowPadBottom: parseFloat(rowStyle.paddingBottom) || 0,
        rowMarginTop: parseFloat(rowStyle.marginTop) || 0,
        compactPadTop,
        expandedPadTop,
      }
      return
    }
    previous.compactH = compactH
    previous.expandedH = expandedH
    previous.compactPadTop = compactPadTop
    previous.expandedPadTop = expandedPadTop
    // 尺寸基准变化后即使展开进度仍是 1 也要重新写入高度（如文字/语音模式切换）
    lastAppliedExpansionRef.current = -1
  }, [isMobile])

  const applyExpansionTarget = useCallback(
    (animate: boolean) => {
      const target =
        !canCollapseRef.current || inputFocusedRef.current || pinnedOpenRef.current
          ? 1
          : proximityRef.current
      springTo(target, !(animate && expansionMountedRef.current))
    },
    [springTo]
  )

  useComposerProximity((value) => {
    const previous = proximityRef.current
    const decreasing = value < previous - 0.01
    proximityRef.current = value
    if (
      decreasing &&
      document.activeElement !== textareaRef.current &&
      !panelVisibleRef.current
    ) {
      pinnedOpenRef.current = false
    }
    if (canCollapseRef.current && !inputFocusedRef.current && expansionMountedRef.current) {
      const target =
        !canCollapseRef.current || inputFocusedRef.current || pinnedOpenRef.current
          ? 1
          : proximityRef.current
      springTo(target, false)
    }
  })

  // 点击输入框区域即保持展开：避免点击加号/深度思考等按钮时输入框失焦立即收起
  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const wrapper = wrapperRef.current
      const inside = wrapper !== null && event.target instanceof Node && wrapper.contains(event.target)
      if (inside) {
        const firstExpand =
          collapsedRef.current && canCollapseRef.current && !inputFocusedRef.current
        pinnedOpenRef.current = true
        if (firstExpand) {
          suppressFocusRef.current = true
          pendingExpandRef.current = true
          if (event.cancelable) {
            // 先阻止聚焦，等抬手后的 click 再展开，避免展开后的按钮正好落在手指下造成误触
            event.preventDefault()
          }
          return
        }
        suppressFocusRef.current = false
        pendingExpandRef.current = false
        applyExpansionTarget(true)
        return
      }
      suppressFocusRef.current = false
      pendingExpandRef.current = false
      if (pinnedOpenRef.current) {
        pinnedOpenRef.current = false
        applyExpansionTarget(true)
      }
    }
    const finishFirstExpand = () => {
      if (!pendingExpandRef.current) {
        return
      }
      window.setTimeout(() => {
        if (!pendingExpandRef.current) {
          return
        }
        pendingExpandRef.current = false
        pinnedOpenRef.current = true
        applyExpansionTarget(true)
      }, 30)
    }
    document.addEventListener('pointerdown', onPointerDown, { capture: true, passive: false })
    document.addEventListener('pointerup', finishFirstExpand, true)
    document.addEventListener('pointercancel', finishFirstExpand, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, { capture: true })
      document.removeEventListener('pointerup', finishFirstExpand, true)
      document.removeEventListener('pointercancel', finishFirstExpand, true)
    }
  }, [applyExpansionTarget])

  useLayoutEffect(() => {
    syncExpansionMetrics()
    if (!expansionMountedRef.current) {
      expansionMountedRef.current = true
      springTo(1, true)
      return
    }
    applyExpansionTarget(true)
  }, [
    text,
    composerEmpty,
    inputFocused,
    inputMode,
    isMobile,
    showPanel,
    panelClosing,
    attachments.length,
    voice.status,
    showVoiceInput,
    syncExpansionMetrics,
    springTo,
    applyExpansionTarget,
  ])

  useEffect(() => {
    const mirror = mirrorRef.current
    if (!mirror) {
      return
    }
    const observer = new ResizeObserver(() => {
      syncExpansionMetrics()
      applyExpansionTarget(false)
    })
    observer.observe(mirror)
    return () => observer.disconnect()
  }, [syncExpansionMetrics, applyExpansionTarget])

  // 排队、上传中或上传失败的附件都留在输入框，全部上传成功后才能发送
  const canSend = !importingHistory && !streaming && voice.status === 'idle' && draftReady

  const send = () => {
    if (
      useChatStore.getState().importingHistory ||
      voice.status !== 'idle' ||
      !prepareDraftMessage(getDraft(sessionId), useUploads.getState().tasks)
    ) {
      return
    }
    // 文本与上传完成态由提交动作读取最新快照，不使用上一次渲染的草稿。
    if (!clientReady()) {
      return
    }
    const captureWelcomeMotion = () => {
      if (sessionId === null && !isMobile && wrapperRef.current) {
        setComposerMotionFrom(wrapperRef.current.getBoundingClientRect())
      }
    }
    // 会话列表还在后台初始化：等 ready 再发，别把用户刚打的字吞掉
    if (!useChatStore.getState().ready) {
      pendingSendRef.current?.()
      let unsubscribe: () => void = () => {}
      let settled = false
      const finish = () => {
        if (settled) {
          return
        }
        settled = true
        unsubscribe()
        if (pendingSendRef.current === unsubscribe) {
          pendingSendRef.current = null
        }
        if (!useChatStore.getState().ready) {
          return
        }
        captureWelcomeMotion()
        const createdFromNew = sessionId === null
        if (sendMessage(sessionId)) {
          if (createdFromNew) {
            focusComposerOnNextMount = true
          }
          stopReadAloud()
        }
      }
      unsubscribe = useChatStore.subscribe((state) => {
        if (state.ready) {
          finish()
        }
      })
      pendingSendRef.current = unsubscribe
      if (useChatStore.getState().ready) {
        finish()
      }
      return
    }
    captureWelcomeMotion()
    const createdFromNew = sessionId === null
    if (!sendMessage(sessionId)) {
      return
    }
    if (createdFromNew) {
      focusComposerOnNextMount = true
    }
    stopReadAloud()
    textareaRef.current?.focus()
  }

  /** 在光标/选区处插入换行（组合键换行与长按菜单“换行”共用） */
  const insertNewlineAtCursor = useCallback(() => {
    const textarea = textareaRef.current
    const current = getDraft(sessionId).text
    let start = textarea?.selectionStart ?? current.length
    let end = textarea?.selectionEnd ?? current.length
    if (!Number.isFinite(start) || start < 0 || start > current.length) {
      start = current.length
    }
    if (!Number.isFinite(end) || end < start || end > current.length) {
      end = start
    }
    const next = `${current.slice(0, start)}\n${current.slice(end)}`
    setDraftText(sessionId, next)
    window.requestAnimationFrame(() => {
      const el = textareaRef.current
      if (!el) {
        return
      }
      el.focus({ preventScroll: true })
      const pos = start + 1
      try {
        el.setSelectionRange(pos, pos)
      } catch {
        // 忽略部分老 WebView 的选区异常
      }
    })
  }, [sessionId])

  // 原生长按文本选择菜单：手机模式且 Enter=发送时，同步是否显示“换行”项
  const longPressNewlineEnabled =
    keyCustomizationEnabled && isMobile && phoneEnterAction === 'send'
  useEffect(() => {
    const bridge = (
      window as unknown as {
        AndroidApp?: {
          setComposerNewlineAction?: (enabled: boolean, focused: boolean) => void
        }
      }
    ).AndroidApp
    if (!bridge?.setComposerNewlineAction) {
      return
    }
    if (inputFocused) {
      bridge.setComposerNewlineAction(longPressNewlineEnabled, true)
      return
    }
    const timer = window.setTimeout(() => {
      bridge.setComposerNewlineAction?.(longPressNewlineEnabled, false)
    }, 1200)
    return () => window.clearTimeout(timer)
  }, [longPressNewlineEnabled, inputFocused])
  useEffect(
    () => () => {
      const bridge = (
        window as unknown as {
          AndroidApp?: {
            setComposerNewlineAction?: (enabled: boolean, focused: boolean) => void
            setComposerInputActive?: (active: boolean) => void
          }
        }
      ).AndroidApp
      bridge?.setComposerNewlineAction?.(false, false)
      bridge?.setComposerInputActive?.(false)
    },
    []
  )
  useEffect(() => {
    const bridge = (
      window as unknown as {
        AndroidApp?: { setComposerInputActive?: (active: boolean) => void }
      }
    ).AndroidApp
    bridge?.setComposerInputActive?.(inputFocused)
  }, [inputFocused])
  // autoFocus / 页面恢复后浏览器可能已把焦点放回输入框但未触发 onFocus，主动同步状态与原生键盘处理
  useEffect(() => {
    const syncFocus = () => {
      const ta = textareaRef.current
      if (!ta || document.activeElement !== ta) {
        return
      }
      setInputFocused(true)
      const bridge = (
        window as unknown as {
          AndroidApp?: { setComposerNewlineAction?: (enabled: boolean, focused: boolean) => void }
        }
      ).AndroidApp
      bridge?.setComposerNewlineAction?.(longPressNewlineEnabled, true)
      ;(
        window as unknown as {
          AndroidApp?: { setComposerInputActive?: (active: boolean) => void }
        }
      ).AndroidApp?.setComposerInputActive?.(true)
    }
    syncFocus()
    const timer = window.setTimeout(syncFocus, 180)
    window.addEventListener('focus', syncFocus)
    document.addEventListener('visibilitychange', syncFocus)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('focus', syncFocus)
      document.removeEventListener('visibilitychange', syncFocus)
    }
  }, [sessionId, longPressNewlineEnabled])
  // 进入新对话（或新对话首次发送后）挂载时自动聚焦输入框；进入已有对话不聚焦
  useEffect(() => {
    focusComposerOnNextMount = false
  }, [])

  // 供原生选择菜单“换行”调用
  useEffect(() => {
    const win = window as unknown as { __dsInsertComposerNewline?: () => void }
    const handler = () => {
      insertNewlineAtCursor()
    }
    win.__dsInsertComposerNewline = handler
    return () => {
      if (win.__dsInsertComposerNewline === handler) {
        delete win.__dsInsertComposerNewline
      }
    }
  }, [insertNewlineAtCursor])

  const isEnterKey = (event: { key: string; code: string; keyCode: number }) =>
    event.key === 'Enter' || event.code === 'Enter' || event.code === 'NumpadEnter' || event.keyCode === 13

  const resolveEnterAction = (
    ctrl: boolean,
    shift: boolean,
    alt: boolean
  ): 'newline' | 'send' | 'none' => {
    if (!keyCustomizationEnabled) {
      return 'newline'
    }
    if (ctrl && !shift) {
      return tabletCtrlEnterAction
    }
    if (shift && !ctrl) {
      return tabletShiftEnterAction
    }
    if (alt && !ctrl && !shift) {
      return tabletAltEnterAction
    }
    if (!ctrl && !shift && !alt) {
      return isMobile
        ? phoneEnterAction === 'send'
          ? 'send'
          : 'newline'
        : tabletEnterAction
    }
    return 'newline'
  }

  const hardwareEnterHandlerRef = useRef<
    (ctrl: boolean, shift: boolean, alt: boolean) => void
  >(() => {})
  hardwareEnterHandlerRef.current = (ctrl, shift, alt) => {
    if (document.querySelector('[role="dialog"]')) {
      return
    }
    if (!keyCustomizationEnabled) {
      insertNewlineAtCursor()
      return
    }
    const action = resolveEnterAction(ctrl, shift, alt)
    if (action === 'send') {
      if (canSend) {
        send()
      }
      return
    }
    if (action === 'none') {
      return
    }
    insertNewlineAtCursor()
  }
  useEffect(() => {
    const win = window as unknown as {
      __dsHandleHardwareEnter?: (ctrl: boolean, shift: boolean, alt: boolean) => void
    }
    const handler = (ctrl: boolean, shift: boolean, alt: boolean) =>
      hardwareEnterHandlerRef.current(ctrl, shift, alt)
    win.__dsHandleHardwareEnter = handler
    return () => {
      if (win.__dsHandleHardwareEnter === handler) {
        delete win.__dsHandleHardwareEnter
      }
    }
  }, [])

  const handleEditorKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    const mod = (name: 'Control' | 'Shift' | 'Alt' | 'Meta') => {
      try {
        return event.getModifierState?.(name) === true
      } catch {
        return false
      }
    }
    const nativeMods = readNativeModifiers()
    const ctrlKey = event.ctrlKey || mod('Control') || nativeMods.ctrl
    const shiftKey = event.shiftKey || mod('Shift') || nativeMods.shift
    const altKey = event.altKey || mod('Alt') || nativeMods.alt
    const metaKey = event.metaKey || mod('Meta') || nativeMods.meta
    const hasModifier = ctrlKey || shiftKey || altKey || metaKey
    // 输入法组合输入确认候选词时不触发普通 Enter；带修饰键的组合键仍按快捷键处理
    if (
      !hasModifier &&
      (event.nativeEvent.isComposing ||
        (event.keyCode === 229 && (event.key === 'Unidentified' || event.key === 'Process')))
    ) {
      return
    }
    if (!keyCustomizationEnabled) {
      if (!isEnterKey(event)) {
        return
      }
      event.preventDefault()
      insertNewlineAtCursor()
      return
    }
    if (!isEnterKey(event) || metaKey || (ctrlKey && shiftKey)) {
      return
    }
    const action = resolveEnterAction(ctrlKey, shiftKey, altKey)
    if (action === 'send') {
      event.preventDefault()
      if (canSend) {
        send()
      }
      return
    }
    if (action === 'none') {
      event.preventDefault()
      return
    }
    if (ctrlKey || shiftKey || altKey) {
      event.preventDefault()
      insertNewlineAtCursor()
    }
  }

  const enterHint =
    keyCustomizationEnabled && (isMobile ? phoneEnterAction : tabletEnterAction) === 'send'
      ? 'send'
      : 'enter'

  // 组合键兜底：焦点不在输入框（例如点击按钮、滚动后焦点落到页面）时，
  // 外接键盘的 Ctrl/Shift+Enter 仍可按平板模式配置执行（弹窗打开时不触发）。
  const globalKeyHandlerRef = useRef<(event: KeyboardEvent) => void>(() => {})
  globalKeyHandlerRef.current = (event: KeyboardEvent) => {
    if (
      !keyCustomizationEnabled ||
      event.defaultPrevented ||
      document.querySelector('[role="dialog"]')
    ) {
      return
    }
    const active = document.activeElement as HTMLElement | null
    if (
      active === textareaRef.current ||
      (active &&
        (active.tagName === 'INPUT' ||
          active.tagName === 'TEXTAREA' ||
          active.tagName === 'SELECT' ||
          active.isContentEditable))
    ) {
      return
    }
    if (!isEnterKey(event)) {
      return
    }
    const nativeMods = readNativeModifiers()
    const ctrl = event.ctrlKey || nativeMods.ctrl
    const shift = event.shiftKey || nativeMods.shift
    const alt = event.altKey || nativeMods.alt
    const meta = event.metaKey || nativeMods.meta
    if ((!ctrl && !shift && !alt) || meta || (ctrl && shift)) {
      return
    }
    const action = resolveEnterAction(ctrl, shift, alt)
    if (action === 'send') {
      event.preventDefault()
      if (canSend) {
        send()
      }
      return
    }
    if (action === 'none') {
      event.preventDefault()
      return
    }
    event.preventDefault()
    insertNewlineAtCursor()
  }
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => globalKeyHandlerRef.current(event)
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  useEffect(() => {
    const el = togglesRef.current
    if (!el) {
      return
    }
    const update = () => {
      const left = el.scrollLeft > 2
      const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 2
      setTogglesFade((prev) => (prev.left === left && prev.right === right ? prev : { left, right }))
    }
    update()
    el.addEventListener('scroll', update, { passive: true })
    let observer: ResizeObserver | undefined
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(update)
      observer.observe(el)
    }
    window.addEventListener('resize', update)
    return () => {
      el.removeEventListener('scroll', update)
      observer?.disconnect()
      window.removeEventListener('resize', update)
    }
  }, [thinking, search, t])

  return (
    <div
      ref={wrapperRef}
      className={clsx(
        styles.wrapper,
        sessionId === null ? styles.home : styles.session,
        recording && isMobile && styles.recordingSource
      )}
      data-tour="composer"
      data-panel-open={showPanel ? 'true' : undefined}
      data-has-attachments={attachments.length > 0 ? 'true' : undefined}
      onClick={(event) => {
        if (suppressFocusRef.current) {
          suppressFocusRef.current = false
          if (pendingExpandRef.current) {
            pendingExpandRef.current = false
            pinnedOpenRef.current = true
            applyExpansionTarget(true)
          }
          event.preventDefault()
          return
        }
        if (inputModeRef.current === 'voice') {
          return
        }
        const target = event.target instanceof Element ? event.target : null
        // 点击控件区按钮（思考/搜索/加号等）不能顺带把输入框焦点抢回来
        if (target?.closest('button, a, input:not(textarea), select, [role="button"]')) {
          return
        }
        if (
          event.target === event.currentTarget ||
          target?.closest('textarea, [class*="textareaWrapper-"]') ||
          (canCollapseRef.current && !inputFocused)
        ) {
          textareaRef.current?.focus({ preventScroll: true })
        }
      }}
      onContextMenu={(event) => {
        if (inputModeRef.current === 'voice') {
          event.preventDefault()
        }
      }}
    >
      <DraftAttachments
        items={attachments}
        onRetry={retryFile}
        onRemove={removeFile}
        onPreview={setPreviewItem}
        onPreviewFile={(item) => {
          if (previewModeForFile(item.file.name, item.file.type) !== 'none') {
            openFilePreview({ name: item.file.name, mime: item.file.type, blob: item.file })
          }
        }}
      />
      <div
        ref={textareaWrapperRef}
        className={clsx(styles.textareaWrapper, inputMode === 'voice' && styles.voiceModeWrapper)}
        onContextMenu={(event) => {
          if (inputMode === 'voice') {
            event.preventDefault()
          }
        }}
      >
        {inputMode === 'voice' ? (
          <VoiceButton
            variant="panel"
            status={voice.status}
            disabled={!voice.available}
            seconds={voice.seconds}
            onStart={() => {
              if (!useChatStore.getState().importingHistory) {
                textareaRef.current?.blur()
                prepareVoiceServiceOnUse()
                void voice.start()
              }
            }}
            onFinish={() => {
              void voice.finish()
            }}
            onCancel={() => {
              voice.cancel()
              showToast({ key: 'voiceCancelled' })
            }}
            onCancelArmedChange={setVoiceCancelArmed}
          />
        ) : null}
        <textarea
          ref={textareaRef}
          data-ds-chat-input="true"
          autoFocus={autoFocusComposer}
          className={clsx(
            styles.textarea,
            (inputMode === 'voice' || recording) && styles.textareaHidden
          )}
          placeholder={t('chatInputPlaceholderChat')}
          rows={2}
          enterKeyHint={enterHint}
          tabIndex={inputMode === 'voice' ? -1 : undefined}
          disabled={importingHistory}
          value={text}
          onChange={(event) => {
            const next = event.target.value
            setText(next)
            if (next) {
              prewarmNativeChat()
            }
          }}
          onKeyDown={handleEditorKeyDown}
          onMouseDown={(event) => {
            // 输入框获得焦点时收起快捷面板，避免键盘把面板顶得过高
            closePanel()
            if (suppressFocusRef.current) {
              event.preventDefault()
              return
            }
            // 首次点击时手动聚焦，避免 Safari 把整个页面滚到输入框位置。
            if (isMobile && event.button === 0 && document.activeElement !== event.currentTarget) {
              event.preventDefault()
              event.currentTarget.focus({ preventScroll: true })
            }
          }}
          onFocus={() => {
            closePanel()
            if (suppressFocusRef.current || inputModeRef.current === 'voice') {
              textareaRef.current?.blur()
              return
            }
            setInputFocused(true)
            prewarmNativeChat()
          }}
          onBlur={() => setInputFocused(false)}
          onPaste={(event) => {
            const files = Array.from(event.clipboardData.files)
            if (files.length > 0) {
              event.preventDefault()
              acceptFiles(files)
            }
          }}
        />
        {recording && !isMobile && inputMode === 'text' ? <Spectrum getAnalyser={voice.getAnalyser} /> : null}
        <div ref={mirrorRef} className={styles.mirror} aria-hidden>
          {`${text}\n`}
        </div>
      </div>
      <div ref={functionRowRef} className={clsx(styles.functionRow, inputMode === 'voice' && styles.voiceModeRow)}>
        {/* 深度思考 / 智能搜索开关，tooltip 在按钮上方 */}
        <div
          ref={togglesRef}
          className={styles.toggles}
          data-ds-no-swipe=""
          data-fade-left={togglesFade.left ? 'true' : undefined}
          data-fade-right={togglesFade.right ? 'true' : undefined}
        >
          <Tooltip content={t('deactivatedThinkTooltip')}>
            <button
              type="button"
              className={clsx(styles.toggle, thinking && styles.selected)}
              data-ds-control="think"
              aria-label={t('thinkingSwitch')}
              aria-pressed={thinking}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => setThinking(!thinking)}
            >
              <IconThinkOutline14 />
              <span className={styles.toggleLabel}>{t('thinkingSwitch')}</span>
            </button>
          </Tooltip>
          <Tooltip
            content={
              modelCannotSearch
                ? t('searchModelUnavailable')
                : searchBlocked
                  ? t('searchDisabledTip')
                  : t('deactivatedSearchTooltip')
            }
          >
            <button
              type="button"
              className={clsx(styles.toggle, search && styles.selected, searchDisabled && styles.toggleDisabled)}
              data-ds-control="search"
              aria-label={t('search')}
              aria-pressed={search}
              aria-disabled={searchDisabled}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                if (modelCannotSearch) {
                  showToast({ key: 'searchModelUnavailable' })
                  return
                }
                if (searchBlocked) {
                  showToast({ key: 'searchDisabledTip' })
                  return
                }
                setSearch(!search)
              }}
            >
              <IconGlobeLanguageOutline14 />
              <span className={styles.toggleLabel}>{t('search')}</span>
            </button>
          </Tooltip>
        </div>
        <div className={styles.right}>
          <IconButton
            size="m"
            tone="primary"
            className={clsx(
              styles.plusButton,
              showPanel && !panelClosing && styles.plusButtonOpen
            )}
            icon={<IconPlusOutline20 />}
            tooltip={t('uploadFile')}
            data-tour="plus"
            disabled={importingHistory}
            onClick={() => {
              if (showPanel) {
                closePanel()
                return
              }
              // 打开快捷面板先收起键盘，避免键盘和面板同时占位
              textareaRef.current?.blur()
              if (panelTimer.current !== null) {
                window.clearTimeout(panelTimer.current)
                panelTimer.current = null
              }
              const element = panelRef.current
              if (element) {
                element.style.transition = ''
                element.style.height = ''
                element.style.opacity = ''
                element.dataset.open = ''
              }
              panelClosingRef.current = false
              setPanelClosing(false)
              setShowPanel(true)
            }}
          />
          <input
            ref={fileInputRef}
            type="file"
            multiple
            hidden
            accept={ACCEPT}
            onChange={(event) => {
              acceptFiles(Array.from(event.target.files ?? []))
              event.target.value = ''
            }}
          />
          <input
            ref={cameraInputRef}
            type="file"
            hidden
            accept="image/*"
            capture="environment"
            onChange={(event) => {
              acceptFiles(Array.from(event.target.files ?? []))
              event.target.value = ''
            }}
          />
          <input
            ref={galleryInputRef}
            type="file"
            multiple
            hidden
            accept="image/*"
            onChange={(event) => {
              acceptFiles(Array.from(event.target.files ?? []))
              event.target.value = ''
            }}
          />
          {!isMobile && showVoiceInput ? (
            <VoiceButton
              status={voice.status}
              disabled={!voice.available}
              seconds={voice.seconds}
              onStart={() => {
                if (!useChatStore.getState().importingHistory) {
                  textareaRef.current?.blur()
                  prepareVoiceServiceOnUse()
                  void voice.start()
                }
              }}
              onFinish={() => {
                void voice.finish()
              }}
              onCancel={() => {
                voice.cancel()
                showToast({ key: 'voiceCancelled' })
              }}
              onCancelArmedChange={setVoiceCancelArmed}
            />
          ) : null}
          {streaming && sessionId ? (
            <button
              type="button"
              className={styles.sendButton}
              aria-label={t('chatInputStopButtonTooltip')}
              onClick={() => {
                stopReadAloud()
                stopReply(sessionId)
              }}
            >
              <IconStopFill16 />
            </button>
          ) : inputMode === 'voice' ? (
            <button
              type="button"
              className={styles.sendButton}
              aria-label={t('voiceModeKeyboard')}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                haptic()
                textareaRef.current?.blur()
                setInputMode('text')
              }}
            >
              <IconKeyboardOutline20 />
            </button>
          ) : text.trim().length > 0 || attachments.length > 0 ? (
            <button
              type="button"
              className={clsx(styles.sendButton, !canSend && styles.disabled)}
              aria-label={t('send')}
              aria-disabled={!canSend}
              onClick={send}
            >
              <IconSendOutline16 />
            </button>
          ) : isMobile && showVoiceInput ? (
            <button
              type="button"
              className={clsx(styles.sendButton, !voice.available && styles.disabled)}
              aria-label={t('voiceModeEnter')}
              aria-disabled={!voice.available}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                if (!voice.available) {return}
                haptic()
                prepareVoiceServiceOnUse()
                closePanel()
                textareaRef.current?.blur()
                setInputMode('voice')
              }}
            >
              <IconMicOutline16 />
            </button>
          ) : (
            <button
              type="button"
              className={clsx(styles.sendButton, styles.disabled)}
              aria-label={t('send')}
              aria-disabled
            >
              <IconSendOutline16 />
            </button>
          )}
        </div>
      </div>
      {showPanel ? (
        <div ref={panelRef} className={styles.attachPanelWrap} data-tour="attach-panel">
          <div ref={panelBodyRef} className={styles.attachPanel}>
          {!tourActive && photoPermission === 'denied' && recentPhotos.length === 0 ? (
            <button
              type="button"
              className={styles.recentPermission}
              onClick={() => void requestPhotoPermission()}
            >
              {t('attachAllowPhotos')}
            </button>
          ) : null}
          {(tourActive ? TOUR_DEMO_PHOTOS : recentPhotos).length > 0 ? (
            <div className={clsx(styles.recentRow, rowShift && styles.recentRowShift)}>
              {(tourActive ? TOUR_DEMO_PHOTOS : recentPhotos).map((photo) => {
                const selected = attachments.some((item) => isSamePhoto(item.file.name, photo.id))
                const busy = recentPhotoBusyIds.includes(photo.id)
                return (
                  <button
                    key={photo.id}
                    type="button"
                    aria-pressed={selected}
                    aria-busy={busy || undefined}
                    className={clsx(
                      styles.recentItem,
                      selected && styles.recentItemSelected,
                      busy && styles.recentItemBusy,
                      freshPhotos.includes(photo.id) && styles.recentItemNew
                    )}
                    onClick={() => {
                      if (!tourActive) {
                        void toggleRecentPhoto(photo.id)
                      }
                    }}
                  >
                    <img src={photo.preview} alt="" decoding="async" />
                    {busy ? <span className={styles.recentSpinner} aria-hidden /> : null}
                    <span className={styles.recentCheck} aria-hidden>
                      <IconCheckOutline20 />
                    </span>
                  </button>
                )
              })}
            </div>
          ) : null}
          <div className={styles.attachRow}>
            <button
              type="button"
              className={styles.attachAction}
              onClick={() => {
                closePanel()
                if (hasNativeCamera()) {
                  void openNativePicker('camera')
                  return
                }
                cameraInputRef.current?.click()
              }}
            >
              <span className={styles.attachIcon}>
                <IconCameraOutline20 />
              </span>
              <span className={styles.attachLabel}>{t('attachCamera')}</span>
            </button>
            <button
              type="button"
              className={styles.attachAction}
              onClick={() => {
                closePanel()
                if (hasNativeGalleryPicker()) {
                  void openNativePicker('gallery')
                  return
                }
                galleryInputRef.current?.click()
              }}
            >
              <span className={styles.attachIcon}>
                <IconGalleryOutline20 />
              </span>
              <span className={styles.attachLabel}>{t('attachGallery')}</span>
            </button>
            <button
              type="button"
              className={styles.attachAction}
              onClick={() => {
                closePanel()
                if (hasNativeFilePicker()) {
                  void openNativePicker('files')
                  return
                }
                fileInputRef.current?.click()
              }}
            >
              <span className={styles.attachIcon}>
                <IconFileOutline20 />
              </span>
              <span className={styles.attachLabel}>{t('attachFile')}</span>
            </button>
          </div>
          </div>
        </div>
      ) : null}
      {previewItem?.previewUrl
        ? createPortal(
            <div
              className={styles.previewMask}
              role="dialog"
              aria-modal="true"
              data-ds-no-swipe=""
              onClick={() => setPreviewItem(null)}
            >
              <ZoomableImage
                className={styles.previewImg}
                src={previewItem.previewUrl}
                alt={previewItem.file.name}
                onTap={() => setPreviewItem(null)}
              />
              <button
                type="button"
                className={styles.previewClose}
                aria-label={t('cancel')}
                onClick={() => setPreviewItem(null)}
              >
                <IconCloseOutline20 />
              </button>
              <button
                type="button"
                className={styles.previewEdit}
                onClick={(event) => {
                  event.stopPropagation()
                  setEditingAttachmentId(previewItem.id)
                  setEditingFile(previewItem.file)
                  setEditingFromCamera(false)
                  setPreviewItem(null)
                }}
              >
                {t('editImage')}
              </button>
            </div>,
            document.body
          )
        : null}
      {editingFile ? (
        <Suspense fallback={null}>
          <ImageEditor
            file={editingFile}
            onRetake={
              editingFromCamera
                ? () => {
                    setEditingFile(null)
                    setEditingAttachmentId(null)
                    setEditingFromCamera(false)
                    void openNativePicker('camera')
                  }
                : undefined
            }
            onCancel={() => {
              setEditingFile(null)
              setEditingAttachmentId(null)
              setEditingFromCamera(false)
            }}
            onDone={(edited) => {
              const replaceId = editingAttachmentId
              setEditingFile(null)
              setEditingAttachmentId(null)
              setEditingFromCamera(false)
              // 从预览进入编辑：用新图替换原附件，而不是再追加一张
              if (replaceId) {
                removeDraftAttachment(sessionId, replaceId)
              }
              addFiles([edited])
            }}
          />
        </Suspense>
      ) : null}
      {recording && isMobile
        ? createPortal(
            <VoiceRecordingOverlay
              cancelArmed={voiceCancelArmed}
              getAnalyser={voice.getAnalyser}
            />,
            document.body
          )
        : null}
    </div>
  )
}
