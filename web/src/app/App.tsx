import { lazy, Suspense, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { closeTopModal } from '../components/base/Modal.js'
import clsx from 'clsx'
import { useTranslate } from '../i18n/index.js'
import { haptic } from '../services/haptics.js'
import { isVoiceInputActive } from '../services/voiceInputState.js'
import { installMessageSelection } from '../services/messageSelection.js'
import { applyLayoutModeAttributes, applyLiquidGlassRootAttributes, COMPACT_DESKTOP_MAX_WIDTH, setAuthRoute, setSiderCollapsed, useSettings } from '../services/settings.js'
import { useAccount } from '../services/account.js'
import { setupAccount } from '../services/account.js'
import {
  hasNativeShell,
  useAdaptiveChatPageMargin,
  useIsMobile,
  useMobileViewport,
  usePreventPageScroll,
} from './viewport.js'
import { keyboardVisible } from '../services/keyboard.js'
import { getLayoutViewportSize } from '../utils/layoutViewport.js'
import {
  bindChatPersistence,
  clearRemoteChatCache,
  continueReply,
  initChat,
  pruneChatCacheForSource,
  retrySaveSessions,
  selectSession,
  useChatStore,
} from '../services/chat/store.js'
import { canContinueReply } from '../services/chat/reply.js'
import { runBackHandler, runPopoverBackHandler } from '../services/backStack.js'
import { closeSearchPanel, useSearchPanel } from '../components/search/searchPanelState.js'
import { MobileHeader } from '../components/session/MobileHeader.js'
import { Welcome } from '../components/session/Welcome.js'
import {
  closeAbout,
  closeSettings,
  ensureApiKey,
  popSettingsPage,
  useSettingsDialog,
} from '../components/settings/settingsDialogState.js'
import { DisclaimerGate, isDisclaimerAccepted } from '../components/onboarding/DisclaimerGate.js'
import { isOnboarded } from '../components/onboarding/onboardingState.js'
import { buildTourDemoSession } from '../components/onboarding/tourDemo.js'
import { useGuide } from '../services/guide.js'
import { startRelayHealthCheck } from '../services/relayHealth.js'
import { checkUpdate, skippedVersion, skipVersion, type UpdateInfo } from '../services/update.js'
import { startBalanceRefresh } from '../services/balanceRefresh.js'
import { Toast } from '../components/base/Toast.js'
import { ZoomableImage } from '../components/base/ZoomableImage.js'
import { closeFilePreview, useFilePreview } from '../services/filePreview.js'
import { showToast } from '../components/base/toastState.js'
import { SessionErrorBoundary } from '../components/base/SessionErrorBoundary.js'
import { onUploadNotice } from '../services/attachments.js'
import { installShareInbox } from '../services/shareInbox.js'
import { downloadFileUrl } from '../services/fileDownload.js'
import { IconDownloadOutline16 } from '../components/base/icons.js'
import { log, logError } from '../services/log.js'
import { Button } from '../components/base/Button.js'
import { syncPageBackground } from './theme.js'
import { stopReadAloud } from '../services/speech/readAloud.js'
import { CollapsedSider } from '../components/sider/CollapsedSider.js'
import {
  closeMobileSider,
  openMobileSider,
  useMobileSider,
  mobileSiderWidth,
  applySiderDrag,
  beginSiderDrag,
  bindSiderElements,
  currentSiderOffset,
  endSiderDrag,
  SETTLE_RATIO,
} from '../components/sider/mobileSiderState.js'
import { MobileSider, Sider } from '../components/sider/Sider.js'
import { SYNC_DISABLED, syncServer, useRelay } from '../services/relay.js'
import { resetSourcesForServerChange, useSources } from '../services/client/sources.js'
import { isNativeDsSource } from '../services/client/dsWeb.js'
import { prewarmDsWebChat } from '../services/client/dsChat.js'
import { LOCAL_ACCOUNTS_EVENT, syncAmbientLocalAuth } from '../services/localAccounts.js'
import { AppGlassPartsSync } from '../components/developer/AppGlassPartsSync.js'
import { useGlassLab } from '../services/liquidGlassLab.js'
import { useShareSelection } from '../services/client/shareSelection.js'
import { closeSharePreview, installSharePreviewBridge, useSharePreview } from '../services/client/sharePreview.js'
import { useClientUi } from '../services/client/ui.js'
import { useDeveloper } from '../services/developer.js'
import styles from './App.module.css'

const SessionView = lazy(() =>
  import('../components/session/SessionView.js').then((module) => ({ default: module.SessionView }))
)
const LiquidGlassBackdrop = lazy(() =>
  import('../liquid-glass/LiquidGlassBackdrop.js').then((module) => ({
    default: module.LiquidGlassBackdrop,
  }))
)
const GlassLab = lazy(() =>
  import('../components/developer/GlassLab.js').then((module) => ({ default: module.GlassLab }))
)
const SettingsDialog = lazy(() =>
  import('../components/settings/SettingsDialog.js').then((module) => ({ default: module.SettingsDialog }))
)
const UpdateDialog = lazy(() =>
  import('../components/update/UpdateDialog.js').then((module) => ({ default: module.UpdateDialog }))
)
const InterfaceTour = lazy(() =>
  import('../components/onboarding/InterfaceTour.js').then((module) => ({ default: module.InterfaceTour }))
)
const SessionMetaDialog = lazy(() =>
  import('../components/client/SessionMetaDialog.js').then((module) => ({ default: module.SessionMetaDialog }))
)
const FilePreview = lazy(() =>
  import('../components/preview/FilePreview.js').then((module) => ({ default: module.FilePreview }))
)
const SearchPanel = lazy(() =>
  import('../components/search/SearchPanel.js').then((module) => ({ default: module.SearchPanel }))
)
const Onboarding = lazy(() =>
  import('../components/onboarding/Onboarding.js').then((module) => ({ default: module.Onboarding }))
)
const ShareSheet = lazy(() =>
  import('../components/client/ShareSheet.js').then((module) => ({ default: module.ShareSheet }))
)
const SharePreview = lazy(() =>
  import('../components/client/SharePreview.js').then((module) => ({ default: module.SharePreview }))
)
const TransferDialog = lazy(() =>
  import('../components/client/TransferDialog.js').then((module) => ({ default: module.TransferDialog }))
)
const BalanceSheet = lazy(() =>
  import('../components/sider/BalanceSheet.js').then((module) => ({ default: module.BalanceSheet }))
)
const KeyFloatWindow = lazy(() =>
  import('../components/developer/FloatingWindows.js').then((module) => ({ default: module.KeyFloatWindow }))
)
const LiquidGlassFloatWindow = lazy(() =>
  import('../components/developer/FloatingWindows.js').then((module) => ({ default: module.LiquidGlassFloatWindow }))
)

/** 分享图片预览需要保留退出动画：首次打开后再保持挂载，关闭动画结束后内部会卸载 */
const SharePreviewMount = () => {
  const opened = useRef(false)
  const item = useSharePreview((state) => state.item)
  if (item) {
    opened.current = true
  }
  if (!opened.current) {
    return null
  }
  return (
    <Suspense fallback={null}>
      <SharePreview />
    </Suspense>
  )
}

/** 文件预览不在启动阶段加载，首次打开后再保持挂载以保留退出动画 */
const FilePreviewMount = () => {
  const opened = useRef(false)
  const source = useFilePreview((state) => state.source)
  if (source) {
    opened.current = true
  }
  if (!opened.current) {
    return null
  }
  return (
    <Suspense fallback={null}>
      <FilePreview />
    </Suspense>
  )
}

export const App = () => {
  const t = useTranslate()
  const isMobile = useIsMobile()
  const adaptivePageMargin = useAdaptiveChatPageMargin(isMobile)
  const desktopMode = useSettings((state) => state.desktopMode)
  const tabletUiScale = useSettings((state) => state.tabletUiScale)
  const [compactDesktop, setCompactDesktop] = useState(
    () => !isMobile && typeof window !== 'undefined' && window.innerWidth <= COMPACT_DESKTOP_MAX_WIDTH
  )
  const [layoutWidthPx, setLayoutWidthPx] = useState(() => {
    if (typeof window === 'undefined') {
      return 1024
    }
    const scale = desktopMode ? Math.max(0.5, tabletUiScale / 100) : 1
    return window.innerWidth / scale
  })
  const locale = useSettings((state) => state.locale)
  const fontScale = useSettings((state) => state.fontScale)
  const accountStatus = useAccount((state) => state.status)
  const apiKey = useSettings((state) => state.apiKey)
  // 启动门槛：先同意免责与权限说明，再决定是否展示首次引导
  const [disclaimerAccepted, setDisclaimerAccepted] = useState(() => isDisclaimerAccepted())
  // 首次使用引导：完成后写入本地标记，之后不再出现；老用户已配置过 API Key 也不再打扰
  const [showOnboarding, setShowOnboarding] = useState(
    () => !isOnboarded() && !useSettings.getState().apiKey
  )
  const guideOnboarding = useGuide((state) => state.onboarding)
  const rawTourActive = useGuide((state) => state.tour)
  // 移动端侧边栏以独立抽屉管理开合状态
  const siderCollapsed = useSettings((state) => state.siderCollapsed) && !isMobile
  const liquidGlass = useSettings((state) => state.liquidGlass)
  // 界面引导仅适配手机模式；平板模式直接隐藏并结束已开启的引导
  const tourActive = rawTourActive && !desktopMode
  const glassLabOpen = useGlassLab((state) => state.open)
  const settingsOpen = useSettingsDialog((state) => state.open)
  const shareSheetOpen = useShareSelection((state) => state.active || state.closing)
  const sharePreviewOpen = useSharePreview((state) => state.item !== null)
  const sessionMetaOpen = useClientUi((state) => state.meta !== null)
  const transferOpen = useClientUi((state) => state.transfer !== null)
  const balanceOpen = useClientUi((state) => state.balance !== null)
  const keyFloatEnabled = useDeveloper((state) => state.keyFloatEnabled)
  const liquidFloatEnabled = useDeveloper((state) => state.liquidFloatEnabled)
  const ready = useChatStore((state) => state.ready)
  /** 同步服务器换了、或第一次配置中继后，都要重连 SSE */
  const syncServerId = useRelay((state) => state.syncServerId)
  const relayIds = useRelay((state) => state.servers.map((server) => server.id).join(','))
  /** v3：当前数据源（本地 / 中继 API / DS 账号）；界面完全共用本地这套会话视图 */
  const activeSource = useSources((state) => state.activeSource)
  /** 侧边栏拖动时直接写这个元素的 transform，不走 React 渲染 */
  const mainRef = useRef<HTMLElement>(null)
  const siderSlotRef = useRef<HTMLDivElement>(null)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchOpened, setSearchOpened] = useState(false)
  const initError = useChatStore((state) => state.initError)
  const saveError = useChatStore((state) => Object.values(state.sessionSaveErrors).some(Boolean))
  const importingHistory = useChatStore((state) => state.importingHistory)
  const session = useChatStore((state) =>
    state.activeId !== null && Object.hasOwn(state.sessionCache, state.activeId)
      ? state.sessionCache[state.activeId]
      : undefined
  )
  const sessionLoadError = useChatStore((state) =>
    state.activeId === null ? false : state.sessionLoadErrors[state.activeId] === true
  )
  // 界面引导只展示示例会话，不把用户真实历史暴露给引导流程
  const tourSession = useMemo(
    () => (tourActive ? buildTourDemoSession(t) : null),
    [tourActive, t]
  )
  const displaySession = tourActive ? tourSession ?? undefined : session
  useEffect(() => {
    if (desktopMode && rawTourActive) {
      useGuide.getState().endTour()
    }
  }, [desktopMode, rawTourActive])
  // 原生壳的键盘/系统栏由 MainActivity 处理，JS 不再二次收窄
  const frameRef = useMobileViewport(isMobile && !hasNativeShell())
  const streaming = useChatStore((state) =>
    state.activeId === null ? false : Object.hasOwn(state.streaming, state.activeId)
  )
  const activeId = useChatStore((state) => state.activeId)
  const [previewImage, setPreviewImage] = useState<{ url: string; name: string } | null>(null)
  // 启动检查更新：发现更高版本时弹窗，可更新 / 稍后 / 跳过此版本
  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null)
  const updateChecked = useRef(false)
  // 加载态：只在「要打开某个会话」时铺遮罩；欢迎页直接出，别让人等
  const loading = activeId !== null && !session
  const loadingError = !ready ? initError : sessionLoadError
  /** 快速读取本地会话时不显示加载层；仅在等待较久时出现，避免进入对话闪一下 */
  const [showLoading, setShowLoading] = useState(false)

  usePreventPageScroll(isMobile)

  useEffect(() => {
    applyLayoutModeAttributes()
    applyLiquidGlassRootAttributes()
    syncPageBackground()
    // 平板模式点击输入框时 IME 会报出极小的底部 inset，导致 WebView 底部缩小 1~2px；
    // 普通安卓窗口缩放/键盘抬起通常超过 24px，忽略这个阈值内的抖动可避免输入框上抬。
    let stableHeight: number | null = null
    const updateLayoutViewport = (force = false) => {
      const size = getLayoutViewportSize()
      const root = document.documentElement
      root.style.setProperty('--ds-layout-width', `${size.width}px`)
      if (!desktopMode) {
        stableHeight = size.height
        root.style.setProperty('--ds-layout-height', `${size.height}px`)
      } else {
        if (force || stableHeight === null || Math.abs(size.height - stableHeight) > 24) {
          stableHeight = size.height
        }
        root.style.setProperty('--ds-layout-height', `${stableHeight}px`)
      }
      const compact =
        useSettings.getState().desktopMode &&
        window.innerWidth <= COMPACT_DESKTOP_MAX_WIDTH
      root.toggleAttribute('data-compact-desktop', compact)
      setCompactDesktop(compact)
      setLayoutWidthPx(size.width)
    }
    const onResize = () => updateLayoutViewport(false)
    updateLayoutViewport(true)
    window.addEventListener('resize', onResize)
    window.addEventListener('orientationchange', onResize)
    return () => {
      window.removeEventListener('resize', onResize)
      window.removeEventListener('orientationchange', onResize)
    }
  }, [desktopMode, tabletUiScale, liquidGlass])

  useEffect(() => {
    if (!loading) {
      setShowLoading(false)
      return
    }
    if (loadingError) {
      setShowLoading(true)
      return
    }
    const timer = window.setTimeout(() => setShowLoading(true), 220)
    return () => window.clearTimeout(timer)
  }, [loading, loadingError])

  // 调试面板：强制预览更新弹窗（不写跳过版本，不触发真实下载）
  useEffect(() => {
    const openPreview = () => {
      setUpdateInfo({
        upToDate: false,
        version: '9.9.9',
        url: 'https://gitee.com/xdtbp/deeplink/releases',
        links: [
          { source: 'gitee', url: 'https://gitee.com/xdtbp/deeplink/releases' },
          { source: 'github', url: 'https://github.com/xdtbp/deeplink/releases' },
        ],
        source: 'gitee',
        apkUrl: '',
        apkName: '',
        apkSize: 0,
        preview: true,
      })
    }
    window.addEventListener('ds-preview-update', openPreview)
    return () => window.removeEventListener('ds-preview-update', openPreview)
  }, [])

  // 调试预览：打开全屏图片预览
  useEffect(() => {
    const openPreviewImage = (event: Event) => {
      const detail = (event as CustomEvent<{ url?: string; name?: string }>).detail
      if (detail?.url) {
        setPreviewImage({ url: detail.url, name: detail.name || 'preview' })
      }
    }
    window.addEventListener('ds-preview-image', openPreviewImage)
    return () => window.removeEventListener('ds-preview-image', openPreviewImage)
  }, [])

  // 文本选择守卫：单条消息边界、自动续选视口外内容，以及侧边栏/用量/设置禁选
  useEffect(() => installMessageSelection(), [])

  // 点击消息 / 附件里的图片，全屏预览
  useEffect(() => {
    const handler = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null
      if (!target || target.tagName !== 'IMG') {
        return
      }
      const img = target as HTMLImageElement
      const inContent =
        img.closest('[class*="main-content"]') !== null ||
        img.closest('[class*="attachments"]') !== null ||
        img.closest('[class*="attachment"]') !== null ||
        img.closest('[data-ds-image-preview]') !== null
      if (!inContent || !img.src) {
        return
      }
      event.preventDefault()
      event.stopPropagation()
      setPreviewImage({
        url: img.src,
        name: img.dataset.dsImageName || img.alt || 'image',
      })
    }
    document.addEventListener('click', handler, true)
    return () => document.removeEventListener('click', handler, true)
  }, [])

  // 移动端手势：右滑拉出侧边栏、侧边栏内左滑收起。
  // 只在「这一下手势不是给内容用的」时候生效：选中文字、输入框、图片查看/编辑、
  // 横向可滚动的公式/表格/代码块/缩略图条，都不抢手势。
  useEffect(() => {
    if (!isMobile) {
      return
    }
    let startX = 0
    let startY = 0
    let blocked = false
    let scroller: Element | null = null
    let blockedReason = ''

    /** 只把真正可横向滚动的容器视为内容接管区域；普通消息节点内容溢出不再拦侧滑 */
    const findHorizontalScroller = (target: EventTarget | null): Element | null => {
      if (!(target instanceof Element)) {
        return null
      }
      if (target.closest('input, textarea, [contenteditable="true"], canvas, [data-ds-no-swipe]')) {
        return target.closest('input, textarea, [contenteditable="true"], canvas, [data-ds-no-swipe]')
      }
      for (
        let element: Element | null = target;
        element && element !== document.documentElement;
        element = element.parentElement
      ) {
        const style = getComputedStyle(element)
        if (
          /auto|scroll/.test(style.overflowX) &&
          element.scrollWidth - element.clientWidth > 4
        ) {
          return element
        }
      }
      return null
    }

    const hasTextSelection = () => {
      const selection = window.getSelection()
      return selection !== null && selection.toString().trim().length > 0
    }

    /**
     * 正在输入（键盘弹起 + 焦点在输入框里）时不抢手势：
     * 这时候横滑多半是要移动光标或选词，拉出抽屉会顺手把键盘收掉。
     */
    const isTyping = () => {
      if (!keyboardVisible()) {
        return false
      }
      const active = document.activeElement
      return (
        active instanceof Element &&
        active.closest('input, textarea, [contenteditable="true"]') !== null
      )
    }

    let baseOpen = false
    let dragging = false
    let settleArmed = false
    let lastBlockLogAt = 0
    const logGestureBlock = (reason: string, detail?: Record<string, unknown>) => {
      const now = Date.now()
      if (now - lastBlockLogAt < 1000) {
        return
      }
      lastBlockLogAt = now
      log.info('siderGesture', '侧滑手势被拦截', { reason, ...detail })
    }
    const allowHorizontalScrollLog = (el: Element, dx: number) => {
      logGestureBlock('horizontal-scroller', {
        dx,
        scrollLeft: (el as HTMLElement).scrollLeft,
        scrollWidth: (el as HTMLElement).scrollWidth,
        clientWidth: (el as HTMLElement).clientWidth,
        tag: el.tagName,
        className: typeof (el as HTMLElement).className === 'string' ? (el as HTMLElement).className.slice(0, 80) : '',
      })
    }

    const onStart = (event: TouchEvent) => {
      dragging = false
      settleArmed = false
      blockedReason = ''
      if (event.touches.length !== 1) {
        blocked = true
        blockedReason = 'multi-touch'
        return
      }
      const touch = event.touches[0]
      startX = touch.clientX
      startY = touch.clientY
      baseOpen = useMobileSider.getState().open
      scroller = findHorizontalScroller(event.target)
      const target = event.target instanceof Element ? event.target : null
      const hardBlock =
        target !== null && scroller !== null && target.closest('input, textarea, [contenteditable="true"], canvas, [data-ds-no-swipe]') !== null
      const hasDialog = document.querySelector('[role="dialog"]') !== null
      const voiceActive = isVoiceInputActive()
      blockedReason = voiceActive
        ? 'voice-input'
        : hardBlock
          ? 'editable-or-blocked'
          : isTyping()
            ? 'typing'
            : hasTextSelection()
              ? 'selection'
              : hasDialog
                ? 'dialog'
                : ''
      // 语音输入 / 弹层 / 预览 / 设置 / 选中文字 / 输入框时不抢手势；横向滚动容器留到 onMove 按方向判断
      blocked = voiceActive || hardBlock || isTyping() || hasTextSelection() || hasDialog
      if (blocked) {
        logGestureBlock(blockedReason, {
          tag: target?.tagName,
          className: typeof target?.className === 'string' ? target.className.slice(0, 80) : '',
        })
      }
    }

    // 跟手：向右滑多少，抽屉就拉出多少（0 ~ 270）
    const onMove = (event: TouchEvent) => {
      if (blocked || event.touches.length !== 1) {
        return
      }
      // 弹层（设置等）或语音输入状态时绝不拖抽屉。有些子元素会 stopPropagation 掉 touchstart，
      // 导致上面那次判定被跳过，这里每次移动都兜一次底。
      if (document.querySelector('[role="dialog"]') || isVoiceInputActive()) {
        blocked = true
        return
      }
      const touch = event.touches[0]
      const dx = touch.clientX - startX
      const dy = touch.clientY - startY
      if (!dragging) {
        // 留出与系统触摸 slop 相近的余量，避免真机轻点时的几像素抖动被当成横向拖动、吞掉会话点击
        if (Math.abs(dx) < 10) {
          return
        }
        // 纵向为主的手势交还给页面滚动
        if (Math.abs(dx) < Math.abs(dy)) {
          blocked = true
          return
        }
        if (baseOpen ? dx >= 0 : dx <= 0) {
          return
        }
        if (scroller) {
          // 右滑开抽屉：横向容器已经滚到左侧时，右滑没有可滚动内容，应该交还给抽屉
          const scrollsContent =
            dx > 0
              ? scroller.scrollLeft > 1
              : scroller.scrollLeft < scroller.scrollWidth - scroller.clientWidth - 1
          if (scrollsContent) {
            blocked = true
            allowHorizontalScrollLog(scroller, dx)
            return
          }
        }
        dragging = true
        // 只在这里切一次状态（挂上拖动标记），后续每帧都不进 React
        beginSiderDrag()
      }
      // 使用 passive 触摸监听避免阻塞浏览器原生滚动合成；横滑位移直接走 transform
      const width = mobileSiderWidth()
      const offset = baseOpen ? width + dx : dx
      // 直接写 CSS 变量：不触发渲染，长上下文也不会掉帧
      applySiderDrag(offset)
      if (!baseOpen) {
        const threshold = width * SETTLE_RATIO
        if (!settleArmed && offset >= threshold) {
          settleArmed = true
          haptic()
        } else if (settleArmed && offset < threshold - 8) {
          settleArmed = false
        }
      }
    }

    // 跟手拖到一半被系统取消（来电、切后台、输入法抢手势）时，按当前位移收口，
    // 否则抽屉会停在半开位置、过渡也被拖住出不来。
    const settleByOffset = () => {
      // 打开：offset 即向右拖动的距离；关闭：offset 是剩余拉出的宽度，
      // 换算成「朝动作方向拖动的距离」，开与关都用同一个 25% 阈值。
      const offset = currentSiderOffset()
      const width = mobileSiderWidth()
      const dragged = baseOpen ? width - offset : offset
      const shouldOpen = baseOpen
        ? dragged < width * SETTLE_RATIO
        : dragged >= width * SETTLE_RATIO
      endSiderDrag(shouldOpen)
    }

    const onEnd = (event: TouchEvent) => {
      const wasDragging = dragging
      dragging = false
      if (blocked && !wasDragging) {
        blocked = false
        return
      }
      const touch = event.changedTouches[0]
      const dx = touch.clientX - startX
      const dy = touch.clientY - startY
      blocked = false
      if (wasDragging) {
        settleByOffset()
        return
      }
      // 快速轻扫（没进入跟手阶段）也允许开合
      if (Math.abs(dx) < 45 || Math.abs(dx) < Math.abs(dy) * 1.2) {
        return
      }
      const open = useMobileSider.getState().open
      if (!open && dx > 0) {
        log.info('siderGesture', '轻扫打开侧边栏', { dx: Math.round(dx), dy: Math.round(dy) })
        openMobileSider()
      } else if (open && dx < 0) {
        closeMobileSider()
      }
    }

    window.addEventListener('touchstart', onStart, { passive: true })
    // 保持 passive：不阻塞纵向滚动的合成器快路径，横向位移只改 transform
    window.addEventListener('touchmove', onMove, { passive: true })
    window.addEventListener('touchend', onEnd, { passive: true })
    const onCancel = () => {
      const wasDragging = dragging
      dragging = false
      blocked = false
      if (wasDragging) {
        settleByOffset()
      }
    }
    window.addEventListener('touchcancel', onCancel)
    return () => {
      window.removeEventListener('touchstart', onStart)
      window.removeEventListener('touchmove', onMove)
      window.removeEventListener('touchend', onEnd)
      window.removeEventListener('touchcancel', onCancel)
    }
  }, [isMobile])

  useEffect(() => {
    document.documentElement.lang = locale
    const bridge = (
      window as unknown as {
        AndroidApp?: { setLocale?: (locale: string) => void }
      }
    ).AndroidApp
    bridge?.setLocale?.(locale)
  }, [locale])

  // 字号缩放交给原生 WebView 的 textZoom：只放大文字，不缩放布局，底部不会被裁掉
  useEffect(() => {
    const bridge = (
      window as unknown as { AndroidTheme?: { setTextZoom: (percent: number) => void } }
    ).AndroidTheme
    bridge?.setTextZoom(Math.round(fontScale * 100))
  }, [fontScale])

  // 文件数、存储空间达到上限时，附件上只显示「上传失败」，原因用 toast 说明
  useEffect(() => onUploadNotice(showToast), [])
  useEffect(bindChatPersistence, [])
  useEffect(() => installShareInbox(), [])
  useEffect(() => installSharePreviewBridge(), [])

  // 搜索结果面板只属于当前会话
  useEffect(closeSearchPanel, [activeId])
  // 切换会话时停止朗读
  useEffect(stopReadAloud, [activeId])
  // 移动端选中会话、切换布局后收起抽屉
  useEffect(closeMobileSider, [activeId, isMobile])

  useEffect(() => {
    // 会话列表可能上千条（读库 + 排序 ≈ 100ms+），等首屏画完再做，
    // 别和「欢迎页第一帧」抢主线程
    // 账号是同步读原生缓存的：必须立刻挂上，否则「是否已登录」判断会误判成未登录
    setupAccount()
    const start = () => {
      void initChat()
      // 首屏绘制后空闲时预加载对话页，点开会话时不再等脚本解析
      const preload = () => {
        void import('../components/session/SessionView.js').catch(() => {})
        void import('../components/settings/SettingsDialog.js').catch(() => {})
      }
      const idle = (
        window as unknown as {
          requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number
        }
      ).requestIdleCallback
      if (idle) {
        idle(preload, { timeout: 2500 })
      } else {
        window.setTimeout(preload, 1200)
      }
    }
    let raf = 0
    let timer = 0
    raf = window.requestAnimationFrame(() => {
      const idle = (
        window as unknown as {
          requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number
        }
      ).requestIdleCallback
      if (idle) {
        idle(start, { timeout: 400 })
      } else {
        timer = window.setTimeout(start, 0)
      }
    })
    return () => {
      cancelAnimationFrame(raf)
      window.clearTimeout(timer)
    }
  }, [])

  // 切换「中继服务器」后旧服务器的账号/列表/模型缓存都作废，避免串数据
  const prevSyncServerIdRef = useRef(syncServerId)
  useEffect(() => {
    if (prevSyncServerIdRef.current === syncServerId) {
      return
    }
    prevSyncServerIdRef.current = syncServerId
    clearRemoteChatCache()
    resetSourcesForServerChange()
  }, [syncServerId])

  // 数据源切换 / 自动回退后，丢弃其他源的会话缓存与流，避免旧源内容串到新源
  useEffect(() => {
    pruneChatCacheForSource(activeSource)
  }, [activeSource])

  // 中继连接性：启动检查一次，之后每 10 秒静默刷新状态
  useEffect(() => {
    startRelayHealthCheck()
  }, [])

  // 本地源使用所选本地账号的凭证；远程源清空，避免附件上传串用本地账号
  useEffect(() => {
    syncAmbientLocalAuth(activeSource === 'local')
  }, [activeSource])

  // 接口管理里换账号 / 禁用账号后，本地上传等隐式请求也要跟着换凭证
  useEffect(() => {
    const sync = () => {
      syncAmbientLocalAuth(useSources.getState().activeSource === 'local')
      useSources.getState().syncNativeSources()
    }
    window.addEventListener(LOCAL_ACCOUNTS_EVENT, sync)
    return () => window.removeEventListener(LOCAL_ACCOUNTS_EVENT, sync)
  }, [])

  // 本地 DS 网页账号：不依赖中继，启动时并入数据源
  useEffect(() => {
    if (!disclaimerAccepted) {
      return
    }
    useSources.getState().syncNativeSources()
  }, [disclaimerAccepted])

  // 预启动隐藏 DS 网页引擎（仅在使用本地 DS 账号时），缩短首次发送等待
  useEffect(() => {
    if (!disclaimerAccepted) {
      return
    }
    let cancelled = false
    let timer = 0
    let idleId = 0
    const prewarm = () => {
      if (cancelled) {
        return
      }
      const state = useSources.getState()
      if (isNativeDsSource(state.activeSource) || state.sources.some((item) => isNativeDsSource(item.id))) {
        prewarmDsWebChat()
      }
    }
    const idle = window.requestIdleCallback?.bind(window)
    timer = window.setTimeout(() => {
      if (cancelled) {
        return
      }
      if (idle) {
        idleId = idle(prewarm, { timeout: 2000 })
      } else {
        prewarm()
      }
    }, 900)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
      if (idleId) {
        window.cancelIdleCallback?.(idleId)
      }
    }
  }, [disclaimerAccepted, activeSource])

  // 启动时如果停在本地 DS 账号，立即独立拉一次历史列表。
  // 不能等 connect/bootstrap：中继慢或离线时会把 DS 列表一直拖成空白。
  useEffect(() => {
    if (!disclaimerAccepted) {
      return
    }
    let cancelled = false
    let timer = 0
    timer = window.setTimeout(() => {
      if (cancelled) {
        return
      }
      const source = useSources.getState().activeSource
      if (!isNativeDsSource(source)) {
        return
      }
      void useSources.getState().refreshSessions(source)
      void useSources.getState().loadModels(source)
    }, 450)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [disclaimerAccepted])

  // v3 数据源：免责同意后拉一次 bootstrap（账号列表 / 身份 / 迁移矩阵）
  // 本地账号启动时不请求中继，等用户切到服务器账号或打开账号列表时再拉
  useEffect(() => {
    if (!disclaimerAccepted) {
      return
    }
    if (useSources.getState().activeSource === 'local') {
      return
    }
    void useSources.getState().connect()
  }, [disclaimerAccepted, relayIds, syncServerId, activeSource])

  // 「中继服务器」设为禁用：所有中继功能关闭，账号切换也不可用，回到本地账号
  useEffect(() => {
    if (syncServerId !== SYNC_DISABLED) {
      return
    }
    const sources = useSources.getState()
    if (sources.activeSource === 'local' || isNativeDsSource(sources.activeSource)) {
      return
    }
    useChatStore.setState({ activeId: null })
    sources.setActiveSource('local')
  }, [syncServerId])

  // 回到前台时刷新账号列表与当前源数据
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState !== 'visible') {
        return
      }
      if (!disclaimerAccepted) {
        return
      }
      const active = useSources.getState().activeSource
      // 本地 DS 账号不依赖中继：即使中继被禁用或离线也要前台刷新
      if (isNativeDsSource(active)) {
        void useSources.getState().refreshActive()
        return
      }
      if (!syncServer()) {
        return
      }
      // 本地账号不回后台刷新中继账号数据
      if (active === 'local') {
        return
      }
      void useSources.getState().refreshSources()
      void useSources.getState().refreshActive()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [disclaimerAccepted])

  // 布局与偏好变化记一笔：排障时能对上是手机还是宽屏、什么语言和字号
  useEffect(() => {
    log.info('ui', '布局/偏好', { isMobile, locale, fontScale })
  }, [isMobile, locale, fontScale])

  // 余额：启动刷新一次，之后每分钟刷新一次（页面在后台时跳过）
  useEffect(() => startBalanceRefresh(), [])

  // 同意免责后检查一次更新；「跳过此版本」只屏蔽当前线上版本
  useEffect(() => {
    if (!disclaimerAccepted || updateChecked.current) {
      return
    }
    updateChecked.current = true
    let cancelled = false
    void (async () => {
      try {
        const info = await checkUpdate()
        log.info('update', '检查更新完成', { upToDate: info.upToDate, version: info.version })
        if (cancelled || info.upToDate || skippedVersion() === info.version) {
          return
        }
        setUpdateInfo(info)
      } catch (error) {
        // 检查失败保持静默，不打扰启动流程，但日志里要留痕
        logError('update', '检查更新失败', error)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [disclaimerAccepted])

  // 保证「通道」与可用凭证一致：未登录账号不能走 account，没 Key 不能走 apikey
  useEffect(() => {
    const { authRoute } = useSettings.getState()
    const signedIn = accountStatus === 'signed-in'
    if (authRoute === 'account' && !signedIn && apiKey) {
      setAuthRoute('apikey')
    } else if (authRoute === 'apikey' && !apiKey && signedIn) {
      setAuthRoute('account')
    }
  }, [accountStatus, apiKey])

  // 同意免责且不在引导中、并且本地数据已就绪时才检查凭据：
  // 省得初始化还没跑完就弹出「配置 API Key / 登录」的窗口
  useEffect(() => {
    if (!ready || !disclaimerAccepted || showOnboarding || guideOnboarding || tourActive) {
      return
    }
    ensureApiKey()
  }, [ready, disclaimerAccepted, showOnboarding, guideOnboarding, tourActive])

  // 退到后台被打断的回答：回到前台自动续写一次，不用用户手动点
  const resumedRef = useRef(new Set<string>())
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState !== 'visible') {
        return
      }
      if (useSources.getState().activeSource !== 'local') {
        return
      }
      const state = useChatStore.getState()
      const id = state.activeId
      const session = id === null ? undefined : state.sessionCache[id]
      if (id === null || !session) {
        return
      }
      if ((session.source ?? 'local') !== 'local') {
        return
      }
      const last = [...session.messages].reverse().find((message) => message.role === 'assistant')
      if (!last || last.status !== 'error') {
        return
      }
      const kind = last.error?.kind
      if (kind !== 'interrupted' && kind !== 'network') {
        return
      }
      if (!canContinueReply(last) || Object.hasOwn(state.streaming, id)) {
        return
      }
      const key = `${id}:${last.id}`
      if (resumedRef.current.has(key)) {
        return
      }
      resumedRef.current.add(key)
      continueReply(id, last.id)
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [])

  // 图片预览是否打开（返回键优先关闭它）
  const previewRef = useRef<{ url: string; name: string } | null>(null)
  useEffect(() => {
    previewRef.current = previewImage
  }, [previewImage])

  // 免责 / 引导等启动门槛展示期间，返回键只消费事件，不退出应用
  const gateRef = useRef(!disclaimerAccepted || showOnboarding || guideOnboarding || tourActive)
  useEffect(() => {
    gateRef.current = !disclaimerAccepted || showOnboarding || guideOnboarding || tourActive
  }, [disclaimerAccepted, showOnboarding, guideOnboarding, tourActive])

  // 暴露给原生返回键：优先关闭弹层，返回 true 表示已处理，false 交给原生退出
  useEffect(() => {
    const handler = (): boolean => {
      // 引导期间忽略返回键，避免误触直接退出
      if (gateRef.current) {
        return true
      }
      // 顺序必须按「视觉层级从高到低」：
      // 全屏图片预览 > 设置弹窗 > 侧边栏 > 搜索面板 > 组件内浮层（编辑器 / 附件预览 / 加号面板）。
      // 否则底层的加号面板会先把返回吃掉，导致设置界面关不掉。
      if (useFilePreview.getState().source !== null) {
        log.info('ui', '返回键：关闭文件预览')
        closeFilePreview()
        return true
      }
      if (previewRef.current !== null) {
        setPreviewImage(null)
        return true
      }
      // 锚定下拉菜单/气泡叠在当前层之上，先收起它们再处理弹窗或返回
      if (runPopoverBackHandler()) {
        return true
      }
      // 「关于软件」叠在设置之上，先关它再关设置
      if (useSettingsDialog.getState().aboutOpen) {
        log.info('ui', '返回键：关闭关于')
        closeAbout()
        return true
      }
      // 叠在设置/主界面之上的通用弹窗（转存、会话详情、余额、更新、确认等）
      if (closeTopModal()) {
        log.info('ui', '返回键：关闭弹窗')
        return true
      }
      if (useSettingsDialog.getState().open) {
        // 二级页面还在时，返回先退一层，最后才关设置
        if (useSettingsDialog.getState().pages.length > 0) {
          log.info('ui', '返回键：退出设置二级页面')
          popSettingsPage()
          return true
        }
        log.info('ui', '返回键：关闭设置')
        closeSettings()
        return true
      }
      if (useMobileSider.getState().open) {
        log.info('ui', '返回键：关闭侧边栏')
        closeMobileSider()
        return true
      }
      if (useSearchPanel.getState().entry) {
        log.info('ui', '返回键：关闭搜索面板')
        closeSearchPanel()
        return true
      }
      if (useSharePreview.getState().item) {
        log.info('ui', '返回键：关闭分享图片预览')
        closeSharePreview()
        return true
      }
      if (runBackHandler()) {
        return true
      }
      return false
    }
    ;(window as unknown as { __dsHandleBack?: () => boolean }).__dsHandleBack = handler
    return () => {
      delete (window as unknown as { __dsHandleBack?: () => boolean }).__dsHandleBack
    }
  }, [])

  // 平板模式侧栏：跟手拖拽开合（左边缘右滑拉出、侧栏内左滑收起），
  // 只写两个元素的 transform，并用 rAF 合并 touchmove，避免长对话下每帧重排。
  useEffect(() => {
    if (isMobile) {
      return
    }
    const slot = siderSlotRef.current
    if (!slot) {
      return
    }
    // 使用布局宽度（不受 CSS zoom 缩放影响），并与 transform 的坐标单位一致。
    const sidebarWidth = () => {
      const width = parseFloat(getComputedStyle(slot).width)
      if (Number.isFinite(width) && width > 1) {
        return width
      }
      return Math.max(1, slot.offsetWidth || 235)
    }
    const layoutScale = () => {
      const root = document.documentElement
      if (!root.hasAttribute('data-desktop-mode')) {
        return 1
      }
      const raw =
        root.style.getPropertyValue('--ds-ui-scale') ||
        getComputedStyle(root).getPropertyValue('--ds-ui-scale')
      const value = Number.parseFloat(raw)
      return Number.isFinite(value) && value > 0.1 ? value : 1
    }
    const SLOP = 10
    const isCompact = () => document.documentElement.hasAttribute('data-compact-desktop')
    let phase: 'idle' | 'candidate' | 'dragging' = 'idle'
    let startX = 0
    let startY = 0
    let touchId = -1
    let baseOpen = false
    let currentWidth = 0
    let settleArmed = false
    let cleanupTimer = 0
    let paintRaf = 0
    let pendingWidth: number | null = null
    let lastWidth = -1
    let staticApplied = false
    const main = mainRef.current

    const cancelPaint = () => {
      if (paintRaf) {
        cancelAnimationFrame(paintRaf)
        paintRaf = 0
      }
      pendingWidth = null
    }
    const clearInline = () => {
      cancelPaint()
      if (cleanupTimer) {
        window.clearTimeout(cleanupTimer)
        cleanupTimer = 0
      }
      slot.style.transition = ''
      slot.style.transform = ''
      slot.style.pointerEvents = ''
      delete slot.dataset.settling
      if (main) {
        main.style.transition = ''
        main.style.transform = ''
      }
      lastWidth = -1
      staticApplied = false
    }
    const writeStyles = (width: number) => {
      if (!staticApplied) {
        staticApplied = true
        slot.style.transition = 'none'
        slot.style.pointerEvents = 'auto'
        if (main) {
          main.style.transition = 'none'
        }
      }
      if (lastWidth === width) {
        return
      }
      lastWidth = width
      slot.style.transform = `translateX(${width - sidebarWidth()}px)`
      if (main) {
        main.style.transform = isCompact() ? 'translateX(0px)' : `translateX(${width / 2}px)`
      }
    }
    const flushPaint = () => {
      if (paintRaf) {
        cancelAnimationFrame(paintRaf)
        paintRaf = 0
      }
      if (pendingWidth !== null) {
        const value = pendingWidth
        pendingWidth = null
        writeStyles(value)
      }
    }
    const schedulePaint = (width: number) => {
      currentWidth = width
      pendingWidth = width
      if (paintRaf) {
        return
      }
      paintRaf = requestAnimationFrame(() => {
        paintRaf = 0
        if (pendingWidth === null) {
          return
        }
        const value = pendingWidth
        pendingWidth = null
        writeStyles(value)
      })
    }
    const settle = (open: boolean) => {
      const width = sidebarWidth()
      const targetX = open ? 0 : -width
      const mainX = open ? width / 2 : 0
      flushPaint()
      if (cleanupTimer) {
        window.clearTimeout(cleanupTimer)
        cleanupTimer = 0
      }
      slot.dataset.settling = 'true'
      slot.style.pointerEvents = 'auto'
      slot.style.transition = 'transform 0.22s cubic-bezier(0.22, 0.8, 0.28, 1)'
      if (main) {
        main.style.transition = 'transform 0.22s cubic-bezier(0.22, 0.8, 0.28, 1)'
      }
      requestAnimationFrame(() => {
        slot.style.transform = `translateX(${targetX}px)`
        if (main) {
          main.style.transform = isCompact() ? 'translateX(0px)' : `translateX(${mainX}px)`
        }
      })
      setSiderCollapsed(!open)
      cleanupTimer = window.setTimeout(clearInline, 260)
    }
    /** 横向可滚动内容按方向判断是否让给内容；只在确认横向拖动后检查一次 */
    const hasBlockingScroller = (target: Element | null, dx: number) => {
      for (let el = target; el && el !== document.body; el = el.parentElement) {
        const style = getComputedStyle(el)
        if (/auto|scroll/.test(style.overflowX) && el.scrollWidth - el.clientWidth > 4) {
          const canScroll =
            dx > 0
              ? el.scrollLeft > 1
              : el.scrollLeft < el.scrollWidth - el.clientWidth - 1
          if (canScroll) {
            return true
          }
        }
      }
      return false
    }
    const onStart = (event: TouchEvent) => {
      cancelPaint()
      if (event.touches.length !== 1) {
        if (phase === 'dragging') {
          phase = 'idle'
          settle(baseOpen)
        } else {
          phase = 'idle'
        }
        return
      }
      const touch = event.touches[0]
      const target = event.target instanceof Element ? event.target : null
      if (
        useSearchPanel.getState().entry ||
        document.querySelector('[data-ds-search-slot]')
      ) {
        phase = 'idle'
        return
      }
      if (isVoiceInputActive()) {
        phase = 'idle'
        return
      }
      if (
        target?.closest(
          'input, textarea, [contenteditable="true"], canvas, [data-ds-no-swipe]'
        )
      ) {
        phase = 'idle'
        return
      }
      if (document.querySelector('[role="dialog"]')) {
        phase = 'idle'
        return
      }
      const selection = window.getSelection()
      if (selection && selection.toString().trim().length > 0) {
        phase = 'idle'
        return
      }
      baseOpen = !useSettings.getState().siderCollapsed
      settleArmed = false
      startX = touch.clientX
      startY = touch.clientY
      touchId = touch.identifier
      phase = 'candidate'
    }
    const onMove = (event: TouchEvent) => {
      if (phase === 'idle') {
        return
      }
      const touch = [...event.touches].find((item) => item.identifier === touchId)
      if (!touch) {
        return
      }
      // touch.clientX 是视觉视口坐标；CSS zoom 下换算回布局坐标再驱动 transform。
      const scale = layoutScale()
      const dx = (touch.clientX - startX) / scale
      const dy = (touch.clientY - startY) / scale
      if (phase === 'candidate') {
        if (Math.abs(dx) < SLOP) {
          return
        }
        if (Math.abs(dx) < Math.abs(dy) * 1.05) {
          phase = 'idle'
          return
        }
        if ((baseOpen && dx >= 0) || (!baseOpen && dx <= 0)) {
          return
        }
        const target = event.target instanceof Element ? event.target : null
        if (hasBlockingScroller(target, dx)) {
          phase = 'idle'
          return
        }
        if (cleanupTimer) {
          window.clearTimeout(cleanupTimer)
          cleanupTimer = 0
        }
        staticApplied = true
        slot.style.transition = 'none'
        slot.style.pointerEvents = 'auto'
        if (main) {
          main.style.transition = 'none'
        }
        const width = sidebarWidth()
        lastWidth = baseOpen ? width : 0
        slot.style.transform = `translateX(${baseOpen ? 0 : -width}px)`
        if (main) {
          main.style.transform = isCompact()
            ? 'translateX(0px)'
            : `translateX(${baseOpen ? width / 2 : 0}px)`
        }
        phase = 'dragging'
      }
      if (phase === 'dragging') {
        const total = sidebarWidth()
        const width = baseOpen
          ? Math.min(total, Math.max(0, total + dx))
          : Math.min(total, Math.max(0, dx))
        schedulePaint(width)
        if (!baseOpen) {
          const threshold = total * 0.3
          if (!settleArmed && width >= threshold) {
            settleArmed = true
            haptic()
          } else if (settleArmed && width < threshold - 8) {
            settleArmed = false
          }
        }
      }
    }
    const finish = (event: TouchEvent) => {
      if (phase === 'idle') {
        return
      }
      const wasDragging = phase === 'dragging'
      phase = 'idle'
      if (!wasDragging) {
        return
      }
      const touch = [...event.changedTouches].find((item) => item.identifier === touchId)
      if (touch) {
        // 拉出 30% 即展开，反向收起 30% 即收起，不再依赖可调阈值
        const total = sidebarWidth()
        const threshold = total * 0.3
        const shouldOpen = baseOpen
          ? total - currentWidth < threshold
          : currentWidth >= threshold
        settle(shouldOpen)
      } else {
        clearInline()
      }
    }
    const cancel = () => {
      if (phase === 'dragging') {
        phase = 'idle'
        settle(baseOpen)
      } else {
        phase = 'idle'
      }
    }
    const onInterrupt = () => {
      if (phase === 'dragging') {
        phase = 'idle'
        settle(baseOpen)
      }
    }
    window.addEventListener('touchstart', onStart, { passive: true })
    window.addEventListener('touchmove', onMove, { passive: true })
    window.addEventListener('touchend', finish, { passive: true })
    window.addEventListener('touchcancel', cancel, { passive: true })
    window.addEventListener('blur', onInterrupt)
    document.addEventListener('visibilitychange', onInterrupt)
    return () => {
      window.removeEventListener('touchstart', onStart)
      window.removeEventListener('touchmove', onMove)
      window.removeEventListener('touchend', finish)
      window.removeEventListener('touchcancel', cancel)
      window.removeEventListener('blur', onInterrupt)
      document.removeEventListener('visibilitychange', onInterrupt)
      clearInline()
    }
  }, [isMobile])

  // 平板侧栏状态被外部改变（快捷键/按钮/窗口变化）时清掉拖拽遗留的内联位移，避免停在半开位置
  useEffect(() => {
    if (isMobile) {
      return
    }
    const slot = siderSlotRef.current
    const main = mainRef.current
    if (slot?.dataset.settling === 'true') {
      return
    }
    if (slot) {
      slot.style.transition = ''
      slot.style.transform = ''
      slot.style.pointerEvents = ''
    }
    if (main) {
      main.style.transition = ''
      main.style.transform = ''
    }
  }, [isMobile, siderCollapsed])

  // 平板模式侧栏与搜索面板互斥，避免主界面平移后与搜索面板重叠
  useEffect(() => {
    if (isMobile || siderCollapsed) {
      return
    }
    if (useSearchPanel.getState().entry) {
      closeSearchPanel()
    }
  }, [isMobile, siderCollapsed])

  const searchEntry = useSearchPanel((state) => state.entry)
  useEffect(() => {
    if (searchEntry) {
      setSearchOpened(true)
    }
  }, [searchEntry])
  useEffect(() => {
    if (!isMobile && searchEntry && !siderCollapsed) {
      setSiderCollapsed(true)
    }
  }, [isMobile, searchEntry, siderCollapsed])

  // 分享图片预览与搜索面板互斥；平板模式下同时收起侧栏并让主界面平移让位
  useEffect(() => {
    if (!isMobile && sharePreviewOpen && !siderCollapsed) {
      setSiderCollapsed(true)
    }
  }, [isMobile, sharePreviewOpen, siderCollapsed])
  useEffect(() => {
    if (sharePreviewOpen) {
      closeSearchPanel()
    }
  }, [sharePreviewOpen])
  useEffect(() => {
    if (searchEntry) {
      closeSharePreview()
    }
  }, [searchEntry])

  // 把 <main> 交给手势模块：拖动时只写它的 transform，不经过 React
  useEffect(() => {
    bindSiderElements({ main: mainRef.current })
    return () => bindSiderElements({ main: null })
  }, [isMobile])

  return (
    <>
      <div
        ref={frameRef}
        className={clsx(styles.frame, !isMobile && (searchOpen || sharePreviewOpen) && styles.frameSearchOpen)}
        style={
          {
            '--chat-page-margin': `${adaptivePageMargin}px`,
            '--search-push': `${
              compactDesktop ? 0 : Math.min(176.25, adaptivePageMargin)
            }px`,
            '--search-panel-width': `${
              compactDesktop
                ? Math.min(340, Math.max(240, layoutWidthPx - 48))
                : Math.min(352.5, adaptivePageMargin * 2)
            }px`,
          } as CSSProperties
        }
      >
        {liquidGlass ? (
          <Suspense fallback={null}>
            <LiquidGlassBackdrop />
          </Suspense>
        ) : null}
        {isMobile ? (
          <MobileSider />
        ) : (
          <div
            ref={siderSlotRef}
            className={styles.siderSlot}
            data-open={siderCollapsed ? 'false' : 'true'}
            aria-hidden={siderCollapsed}
          >
            <Sider />
          </div>
        )}
        <main ref={mainRef} className={styles.main} data-tour="main">
          {saveError ? (
            <div className={styles.saveError} role="alert">
              <span>{t('sessionSaveFailed')}</span>
              <Button
                variant="outlined"
                size="s"
                disabled={importingHistory}
                onClick={retrySaveSessions}
              >
                {t('retry')}
              </Button>
            </div>
          ) : null}
          <div className={styles.content}>
            {siderCollapsed ? <CollapsedSider /> : null}
            {!loading ? (
              displaySession ? (
                <SessionErrorBoundary resetKey={displaySession.id}>
                  <Suspense fallback={null}>
                    <SessionView
                      session={displaySession}
                      streaming={tourActive ? false : streaming}
                    />
                  </Suspense>
                </SessionErrorBoundary>
              ) : (
                <Welcome />
              )
            ) : null}
            {loading && (showLoading || loadingError) ? (
              <div className={styles.loadingView}>
                {isMobile ? <MobileHeader /> : null}
                <div className={styles.loadingState} role="status" aria-live="polite">
                  {!loadingError ? <span className={styles.spinner} aria-hidden /> : null}
                  <span>
                    {loadingError
                      ? t(!ready ? 'sessionListLoadFailed' : 'sessionLoadFailed')
                      : t('sessionLoading')}
                  </span>
                  {loadingError ? (
                    <Button
                      variant="outlined"
                      size="m"
                      onClick={() => {
                        if (!ready) {
                          void initChat()
                        } else if (activeId !== null) {
                          selectSession(activeId)
                        }
                      }}
                    >
                      {t('retry')}
                    </Button>
                  ) : null}
                </div>
              </div>
            ) : null}
          </div>
        </main>
        {searchOpened ? (
          <Suspense fallback={null}>
            <SearchPanel onOpenChange={setSearchOpen} />
          </Suspense>
        ) : null}
        <SharePreviewMount />
      </div>
      {!disclaimerAccepted ? (
        <DisclaimerGate onAccept={() => setDisclaimerAccepted(true)} />
      ) : showOnboarding || guideOnboarding ? (
        <Suspense fallback={null}>
          <Onboarding
            onDone={() => {
              setShowOnboarding(false)
              useGuide.getState().finishOnboarding()
            }}
          />
        </Suspense>
      ) : null}
      {settingsOpen ? (
        <Suspense fallback={null}>
          <SettingsDialog />
        </Suspense>
      ) : null}
      {tourActive ? (
        <Suspense fallback={null}>
          <InterfaceTour />
        </Suspense>
      ) : null}
      {sessionMetaOpen ? (
        <Suspense fallback={null}>
          <SessionMetaDialog />
        </Suspense>
      ) : null}
      {shareSheetOpen ? (
        <Suspense fallback={null}>
          <ShareSheet />
        </Suspense>
      ) : null}
      {transferOpen ? (
        <Suspense fallback={null}>
          <TransferDialog />
        </Suspense>
      ) : null}
      {balanceOpen ? (
        <Suspense fallback={null}>
          <BalanceSheet />
        </Suspense>
      ) : null}
      {glassLabOpen ? (
        <Suspense fallback={null}>
          <GlassLab />
        </Suspense>
      ) : null}
      <AppGlassPartsSync />
      {keyFloatEnabled ? (
        <Suspense fallback={null}>
          <KeyFloatWindow />
        </Suspense>
      ) : null}
      {liquidFloatEnabled ? (
        <Suspense fallback={null}>
          <LiquidGlassFloatWindow />
        </Suspense>
      ) : null}
      {updateInfo ? (
        <Suspense fallback={null}>
          <UpdateDialog
            info={updateInfo}
            onClose={() => setUpdateInfo(null)}
            onSkip={() => {
              if (updateInfo.preview) {
                setUpdateInfo(null)
                return
              }
              skipVersion(updateInfo.version)
              setUpdateInfo(null)
            }}
          />
        </Suspense>
      ) : null}
      {previewImage ? (
        <div
          className={styles.imagePreview}
          role="dialog"
          aria-modal="true"
          data-ds-no-swipe=""
          onClick={() => setPreviewImage(null)}
        >
          <ZoomableImage
            src={previewImage.url}
            alt={previewImage.name}
            onTap={() => setPreviewImage(null)}
          />
          <button
            type="button"
            className={styles.previewDownload}
            aria-label={t('downloadFile')}
            title={t('downloadFile')}
            onClick={(event) => {
              event.stopPropagation()
              void downloadFileUrl(previewImage.url, previewImage.name).catch(() => {
                showToast({ key: 'downloadFailed', type: 'error' })
              })
            }}
          >
            <IconDownloadOutline16 />
          </button>
        </div>
      ) : null}
      <FilePreviewMount />
      <Toast />
    </>
  )
}
