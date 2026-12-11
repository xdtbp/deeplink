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
import { setSearch, setThinking, useSettings } from '../../services/settings.js'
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
import { DragMask, useFileDrop } from './DragMask.js'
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
  const panelRef = useRef<HTMLDivElement>(null)
  const panelVisibleRef = useRef(false)
  panelVisibleRef.current = showPanel
  const closePanel = useCallback(() => {
    if (!panelVisibleRef.current) {
      return
    }
    // 用实测高度做过渡：max-height 直接归零会有一大半时间停在内容高度之上
    const element = panelRef.current
    if (element) {
      element.style.height = `${element.getBoundingClientRect().height}px`
      element.style.maxHeight = 'none'
      // 强制回流，保证过渡从当前高度开始，而不是直接跳到 0
      void element.offsetHeight
      element.style.transition = 'height 150ms cubic-bezier(0.32, 0.72, 0, 1), opacity 110ms ease-out'
      element.style.height = '0px'
      element.style.opacity = '0'
      element.style.paddingTop = '0px'
    }
    setPanelClosing(true)
    if (panelTimer.current !== null) {
      window.clearTimeout(panelTimer.current)
    }
    panelTimer.current = window.setTimeout(() => {
      setShowPanel(false)
      setPanelClosing(false)
    }, 160)
  }, [])
  useEffect(
    () => () => {
      if (panelTimer.current !== null) {
        window.clearTimeout(panelTimer.current)
      }
    },
    []
  )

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
  const togglesRef = useRef<HTMLDivElement>(null)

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
  const dragging = useFileDrop(acceptFiles)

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
    // 会话列表还在后台初始化：等 ready 再发，别把用户刚打的字吞掉
    if (!useChatStore.getState().ready) {
      const unsubscribe = useChatStore.subscribe((state) => {
        if (state.ready) {
          unsubscribe()
          sendMessage(sessionId)
          stopReadAloud()
        }
      })
      return
    }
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
      className={clsx(styles.wrapper, sessionId === null ? styles.home : styles.session)}
      data-tour="composer"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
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
      <div className={styles.textareaWrapper}>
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
            // 首次点击时手动聚焦，避免 Safari 把整个页面滚到输入框位置。
            if (isMobile && event.button === 0 && document.activeElement !== event.currentTarget) {
              event.preventDefault()
              event.currentTarget.focus({ preventScroll: true })
            }
          }}
          onFocus={closePanel}
          onPaste={(event) => {
            const files = Array.from(event.clipboardData.files)
            if (files.length > 0) {
              event.preventDefault()
              acceptFiles(files)
            }
          }}
        />
        {recording && isMobile ? <Spectrum getAnalyser={voice.getAnalyser} /> : null}
        <div className={styles.mirror} aria-hidden>
          {`${text}\n`}
        </div>
      </div>
      <div className={styles.functionRow}>
        {/* 深度思考 / 智能搜索开关，tooltip 在按钮上方 */}
        <div ref={togglesRef} className={styles.toggles}>
          <Tooltip content={t('deactivatedThinkTooltip')}>
            <button
              type="button"
              className={clsx(styles.toggle, thinking && styles.selected)}
              aria-label={t('thinkingSwitch')}
              aria-pressed={thinking}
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
              aria-label={t('search')}
              aria-pressed={search}
              aria-disabled={searchDisabled}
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
          <VoiceButton
            status={voice.status}
            disabled={!voice.available}
            seconds={voice.seconds}
            onStart={() => {
              if (!useChatStore.getState().importingHistory && clientReady()) {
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
                element.style.height = ''
                element.style.maxHeight = ''
                element.style.transition = ''
                element.style.opacity = ''
                element.style.paddingTop = ''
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
        <div ref={panelRef} className={styles.attachPanel} data-tour="attach-panel">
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
      {dragging ? <DragMask /> : null}
    </div>
  )
}
