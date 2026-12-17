import clsx from 'clsx'
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  IconGlobeLanguageOutline14,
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
import { ImageEditor } from './ImageEditor.js'
import { pushBackHandler } from '../../services/backStack.js'
import {
  setSearch,
  setThinking,
  useSettings,
  useUiElementVisible,
} from '../../services/settings.js'
import { useIsMobile } from '../../app/viewport.js'
import { useRelay } from '../../services/relay.js'
import { isFlashLikeModel } from '../../services/relayModels.js'
import { sendMessage, stopReply, useChatStore } from '../../services/chat/store.js'
import {
  addDraftFiles,
  EMPTY_DRAFT,
  getDraft,
  prepareDraftMessage,
  removeDraftAttachment,
  retryDraftAttachment,
  setDraftText,
  useDrafts,
  type DraftAttachment,
} from '../../services/chat/drafts.js'
import { stopReadAloud } from '../../services/speech/readAloud.js'
import { IconButton } from '../base/IconButton.js'
import { Tooltip } from '../base/Tooltip.js'
import { ensureApiKey } from '../settings/settingsDialogState.js'
import { useSources } from '../../services/client/sources.js'
import { useGuide } from '../../services/guide.js'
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
import { ACCEPT, useUploads } from '../../services/attachments.js'
import { DraftAttachments } from './DraftAttachments.js'
import { useVoiceInput } from './useVoiceInput.js'
import { getComposerProximity, useComposerProximity } from '../../services/composerExpansion.js'
import { setComposerMotionFrom, takeComposerMotionFrom } from '../../services/composerMotion.js'
import { prepareVoiceServiceOnUse } from '../../services/voiceService.js'
import { VoiceButton } from './VoiceButton.js'
import { Spectrum } from './Spectrum.js'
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

/** 输入框：自适应高度的文本框 + 文件 + 深度思考与智能搜索开关 + 语音输入 + 发送 / 停止 */
export const ChatInput = memo(function ChatInput({ sessionId }: { sessionId: string | null }) {
  // 切换目标时释放录音、转写和 DOM 状态；文字与附件由草稿服务保留。
  return <Input key={sessionId === null ? 'new' : `session:${sessionId}`} sessionId={sessionId} />
})

const Input = ({ sessionId }: { sessionId: string | null }) => {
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
  // 只有 Flash 系模型支持服务端工具（搜索 / 读链接），其它模型置灰并说明
  const modelCannotSearch = !isFlashLikeModel(useSettings((state) => state.model))
  const importingHistory = useChatStore((state) => state.importingHistory)
  const isMobile = useIsMobile()
  const search = useSettings((state) => state.search)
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
  const [showPanel, setShowPanel] = useState(false)
  // 关闭时先播收起动画再卸载
  const [panelClosing, setPanelClosing] = useState(false)
  const panelTimer = useRef<number | null>(null)
  const panelRaf = useRef(0)
  const panelRef = useRef<HTMLDivElement>(null)
  const panelBodyRef = useRef<HTMLDivElement>(null)
  const panelVisibleRef = useRef(false)
  panelVisibleRef.current = showPanel
  const closePanel = useCallback(() => {
    if (!panelVisibleRef.current) {
      return
    }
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
  /** 正在被替换的草稿附件（从预览里点「编辑」时记下 id） */
  const [editingAttachmentId, setEditingAttachmentId] = useState<string | null>(null)
  /** 缩略图大图预览 */
  const [previewItem, setPreviewItem] = useState<DraftAttachment | null>(null)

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

  /** 最近照片在草稿里的文件名固定为 photo_<id>.jpg，用来判断是否已选中 */
  const photoName = (id: string) => `photo_${id}.jpg`

  /** 取相册原图并转成 File */
  const readRecentPhoto = (id: string): File | null => {
    const bridge = (window as unknown as { AndroidMedia?: NativeBridge }).AndroidMedia
    const dataUri = bridge?.getPhotoData?.(id) ?? ''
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
  const toggleRecentPhoto = (id: string) => {
    if (useChatStore.getState().importingHistory || !clientReady()) {
      return
    }
    const current = getDraft(sessionId).attachments
    const picked = current.find((item) => item.file.name === photoName(id))
    if (picked) {
      removeDraftAttachment(sessionId, picked.id)
      return
    }
    const file = readRecentPhoto(id)
    if (!file) {
      // 相册里存在已被删除的残留条目，缩略图还在但原图读不到
      showToast({ key: 'photoReadFailed' })
      return
    }
    const error = addDraftFiles(sessionId, [file], useSettings.getState().apiKey ?? '')
    if (error) {
      showToast(error)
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

  const acceptFiles = (files: File[]) => {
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
      return
    }
    addFiles(files)
  }
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const wrapperRef = useRef<HTMLDivElement>(null)
  const textareaWrapperRef = useRef<HTMLDivElement>(null)
  const mirrorRef = useRef<HTMLDivElement>(null)
  const functionRowRef = useRef<HTMLDivElement>(null)
  const togglesRef = useRef<HTMLDivElement>(null)
  const [inputFocused, setInputFocused] = useState(false)
  const expansionMetricsRef = useRef<{
    compactH: number
    expandedH: number
    rowH: number
    rowPadTop: number
    rowPadBottom: number
    rowMarginTop: number
  } | null>(null)
  const proximityRef = useRef(getComposerProximity())
  const canCollapseRef = useRef(false)
  const inputFocusedRef = useRef(false)
  const expansionMountedRef = useRef(false)
  const pinnedOpenRef = useRef(false)
  const collapsedRef = useRef(false)
  const suppressFocusRef = useRef(false)
  const pendingExpandRef = useRef(false)

  useEffect(
    () => () => {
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
  }, [])

  useLayoutEffect(() => {
    const toggles = togglesRef.current
    if (!toggles) {
      return
    }

    const updateLabels = () => {
      toggles.classList.remove(styles.collapsedToggles)
      toggles.classList.toggle(styles.collapsedToggles, toggles.scrollWidth > toggles.clientWidth)
    }

    updateLabels()
    const observer = new ResizeObserver(updateLabels)
    observer.observe(toggles)
    return () => observer.disconnect()
  }, [t])

  const retryFile = useCallback(
    (id: string) => {
      if (!useChatStore.getState().importingHistory && clientReady()) {
        retryDraftAttachment(sessionId, id, useSettings.getState().apiKey ?? '')
      }
    },
    [sessionId]
  )
  const removeFile = useCallback(
    (id: string) => {
      if (!useChatStore.getState().importingHistory) {
        removeDraftAttachment(sessionId, id)
      }
    },
    [sessionId]
  )

  /** 转写结果插入到光标处，并把光标移到插入内容之后 */
  const voice = useVoiceInput((transcript) => {
    const textarea = textareaRef.current
    const current = getDraft(sessionId).text
    const start = textarea?.selectionStart ?? current.length
    const end = textarea?.selectionEnd ?? current.length
    setText(current.slice(0, start) + transcript + current.slice(end))
    requestAnimationFrame(() => {
      textarea?.focus({ preventScroll: true })
      textarea?.setSelectionRange(start + transcript.length, start + transcript.length)
    })
  })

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
    text.trim().length === 0 &&
    attachments.length === 0 &&
    voice.status === 'idle' &&
    !showPanel &&
    !panelClosing &&
    !editingFile &&
    !previewItem
  canCollapseRef.current = composerEmpty
  inputFocusedRef.current = inputFocused

  const applyExpansion = useCallback(
    (progress: number, animate: boolean, scrollDamped = false) => {
      const metrics = expansionMetricsRef.current
      const textareaWrapper = textareaWrapperRef.current
      const row = functionRowRef.current
      if (!metrics || !textareaWrapper || !row) {
        return
      }
      const p = Math.max(0, Math.min(1, progress))
      const ease = scrollDamped
        ? 'cubic-bezier(0.22, 0.9, 0.28, 1)'
        : 'cubic-bezier(0.22, 1, 0.36, 1)'
      const duration = scrollDamped ? 340 : 280
      const nextCollapsed = p <= 0.5
      if (nextCollapsed !== collapsedRef.current) {
        collapsedRef.current = nextCollapsed
        const wrapper = wrapperRef.current
        const host = wrapper?.closest('[class*="footer-"]')?.parentElement
        host?.toggleAttribute('data-composer-collapsed', nextCollapsed)
      }
      textareaWrapper.style.transition = animate ? `height ${duration}ms ${ease}` : 'none'
      textareaWrapper.style.overflow = 'hidden'
      textareaWrapper.style.height = `${(
        metrics.compactH +
        (metrics.expandedH - metrics.compactH) * p
      ).toFixed(2)}px`
      row.style.transition = animate
        ? `height ${duration}ms ${ease}, padding ${duration}ms ${ease}, margin ${duration}ms ${ease}, opacity 200ms ease`
        : 'none'
      row.style.overflow = 'hidden'
      row.style.boxSizing = 'border-box'
      row.style.height = `${(metrics.rowH * p).toFixed(2)}px`
      row.style.paddingTop = `${(metrics.rowPadTop * p).toFixed(2)}px`
      row.style.paddingBottom = `${(metrics.rowPadBottom * p).toFixed(2)}px`
      row.style.marginTop = `${(metrics.rowMarginTop * p).toFixed(2)}px`
      row.style.opacity = `${Math.min(1, p * 1.35).toFixed(3)}`
      row.style.pointerEvents = p < 0.9 ? 'none' : ''
    },
    []
  )

  const syncExpansionMetrics = useCallback(() => {
    const mirror = mirrorRef.current
    const row = functionRowRef.current
    if (!mirror || !row) {
      return
    }
    const mirrorStyle = getComputedStyle(mirror)
    const lineHeight = parseFloat(mirrorStyle.lineHeight) || (isMobile ? 25 : 23)
    const paddingTop = parseFloat(mirrorStyle.paddingTop) || 12
    const compactH = Math.round(lineHeight + paddingTop + 12)
    const expandedH = Math.max(compactH, mirror.offsetHeight)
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
      }
      return
    }
    previous.compactH = compactH
    previous.expandedH = expandedH
  }, [isMobile])

  const applyExpansionTarget = useCallback(
    (animate: boolean) => {
      const target =
        !canCollapseRef.current || inputFocusedRef.current || pinnedOpenRef.current
          ? 1
          : proximityRef.current
      applyExpansion(target, animate && expansionMountedRef.current)
    },
    [applyExpansion]
  )

  useComposerProximity((value) => {
    const previous = proximityRef.current
    const decreasing = value < previous - 0.01
    const increasing = value > previous + 0.01
    const delta = Math.abs(value - previous)
    proximityRef.current = value
    if (
      decreasing &&
      document.activeElement !== textareaRef.current &&
      !panelVisibleRef.current
    ) {
      pinnedOpenRef.current = false
    }
    if (canCollapseRef.current && !inputFocusedRef.current && expansionMountedRef.current) {
      // 跟随手指上滑/下拉收起时直接贴进度；快速滑到底部展开时给一点阻尼过渡，
      // 避免折叠状态一瞬间弹开；点击输入框展开走 applyExpansionTarget，不受影响
      const target =
        !canCollapseRef.current || inputFocusedRef.current || pinnedOpenRef.current
          ? 1
          : proximityRef.current
      if (increasing) {
        applyExpansion(target, true, true)
      } else {
        applyExpansion(target, delta > 0.25)
      }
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
      applyExpansion(1, false)
      return
    }
    applyExpansionTarget(true)
  }, [
    text,
    composerEmpty,
    inputFocused,
    isMobile,
    showPanel,
    panelClosing,
    attachments.length,
    voice.status,
    syncExpansionMetrics,
    applyExpansion,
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
      const unsubscribe = useChatStore.subscribe((state) => {
        if (state.ready) {
          unsubscribe()
          captureWelcomeMotion()
          sendMessage(sessionId)
          stopReadAloud()
        }
      })
      return
    }
    captureWelcomeMotion()
    if (!sendMessage(sessionId)) {
      return
    }
    stopReadAloud()
    if (isMobile) {
      textareaRef.current?.blur()
    } else {
      textareaRef.current?.focus()
    }
  }

  return (
    <div
      ref={wrapperRef}
      className={clsx(styles.wrapper, sessionId === null ? styles.home : styles.session)}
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
    >
      <DraftAttachments
        items={attachments}
        onRetry={retryFile}
        onRemove={removeFile}
        onPreview={setPreviewItem}
      />
      <div ref={textareaWrapperRef} className={styles.textareaWrapper}>
        <textarea
          ref={textareaRef}
          className={clsx(styles.textarea, recording && isMobile && styles.textareaHidden)}
          placeholder={t('chatInputPlaceholderChat')}
          rows={2}
          enterKeyHint="enter"
          // 移动端不自动聚焦，避免一打开就弹出键盘
          autoFocus={!isMobile}
          disabled={importingHistory}
          value={text}
          onChange={(event) => setText(event.target.value)}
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
            if (suppressFocusRef.current) {
              textareaRef.current?.blur()
              return
            }
            setInputFocused(true)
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
        {recording && isMobile ? <Spectrum getAnalyser={voice.getAnalyser} /> : null}
        <div ref={mirrorRef} className={styles.mirror} aria-hidden>
          {`${text}\n`}
        </div>
      </div>
      <div ref={functionRowRef} className={styles.functionRow}>
        {/* 深度思考 / 智能搜索开关，tooltip 在按钮上方 */}
        <div ref={togglesRef} className={styles.toggles}>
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
          {showVoiceInput ? (
            <VoiceButton
              status={voice.status}
              disabled={!voice.available}
              seconds={voice.seconds}
              onStart={() => {
                if (!useChatStore.getState().importingHistory) {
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
            />
          ) : null}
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
          ) : (
            <button
              type="button"
              className={clsx(styles.sendButton, !canSend && styles.disabled)}
              aria-label={t('send')}
              aria-disabled={!canSend}
              onClick={send}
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
                const selected = attachments.some((item) => item.file.name === photoName(photo.id))
                return (
                  <button
                    key={photo.id}
                    type="button"
                    aria-pressed={selected}
                    className={clsx(
                      styles.recentItem,
                      selected && styles.recentItemSelected,
                      freshPhotos.includes(photo.id) && styles.recentItemNew
                    )}
                    onClick={() => {
                      if (!tourActive) {
                        toggleRecentPhoto(photo.id)
                      }
                    }}
                  >
                    <img src={photo.preview} alt="" decoding="async" />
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
              <img
                className={styles.previewImg}
                src={previewItem.previewUrl}
                alt={previewItem.file.name}
                data-ds-no-swipe=""
                onClick={(event) => event.stopPropagation()}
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
        <ImageEditor
          file={editingFile}
          onCancel={() => {
            setEditingFile(null)
            setEditingAttachmentId(null)
          }}
          onDone={(edited) => {
            const replaceId = editingAttachmentId
            setEditingFile(null)
            setEditingAttachmentId(null)
            // 从预览进入编辑：用新图替换原附件，而不是再追加一张
            if (replaceId) {
              removeDraftAttachment(sessionId, replaceId)
            }
            addFiles([edited])
          }}
        />
      ) : null}
    </div>
  )
}
