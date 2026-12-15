import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslate } from '../i18n/index.js'
import { setAuthRoute, useSettings } from '../services/settings.js'
import { useAccount } from '../services/account.js'
import { setupAccount } from '../services/account.js'
import { hasNativeShell, useIsMobile, useMobileViewport, usePreventPageScroll } from './viewport.js'
import { keyboardVisible } from '../services/keyboard.js'
import {
  bindChatPersistence,
  continueReply,
  initChat,
  retrySaveSessions,
  selectSession,
  useChatStore,
} from '../services/chat/store.js'
import { canContinueReply } from '../services/chat/reply.js'
import { runBackHandler } from '../services/backStack.js'
import { SearchPanel } from '../components/search/SearchPanel.js'
import { closeSearchPanel, useSearchPanel } from '../components/search/searchPanelState.js'
import { SessionView } from '../components/session/SessionView.js'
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
import { isOnboarded, Onboarding } from '../components/onboarding/Onboarding.js'
import { InterfaceTour } from '../components/onboarding/InterfaceTour.js'
import { buildTourDemoSession } from '../components/onboarding/tourDemo.js'
import { useGuide } from '../services/guide.js'
import { startRelayHealthCheck } from '../services/relayHealth.js'
import { SettingsDialog } from '../components/settings/SettingsDialog.js'
import { UpdateDialog } from '../components/update/UpdateDialog.js'
import { checkUpdate, skippedVersion, skipVersion, type UpdateInfo } from '../services/update.js'
import { startBalanceRefresh } from '../services/balanceRefresh.js'
import { Toast } from '../components/base/Toast.js'
import { showToast } from '../components/base/toastState.js'
import { SessionErrorBoundary } from '../components/base/SessionErrorBoundary.js'
import { onUploadNotice } from '../services/attachments.js'
import { downloadFileUrl } from '../services/fileDownload.js'
import { IconDownloadOutline16 } from '../components/base/icons.js'
import { log, logError } from '../services/log.js'
import { Button } from '../components/base/Button.js'
import { stopReadAloud } from '../services/speech/readAloud.js'
import { CollapsedSider } from '../components/sider/CollapsedSider.js'
import {
  closeMobileSider,
  openMobileSider,
  useMobileSider,
  SIDER_WIDTH,
  applySiderDrag,
  beginSiderDrag,
  bindSiderElements,
  currentSiderOffset,
  endSiderDrag,
  SETTLE_RATIO,
} from '../components/sider/mobileSiderState.js'
import { MobileSider, Sider } from '../components/sider/Sider.js'
import { SYNC_DISABLED, syncServer, useRelay } from '../services/relay.js'
import { useSources } from '../services/client/sources.js'
import { isNativeDsSource } from '../services/client/dsWeb.js'
import { LOCAL_ACCOUNTS_EVENT, syncAmbientLocalAuth } from '../services/localAccounts.js'
import { SessionMetaDialog } from '../components/client/SessionMetaDialog.js'
import { ShareSheet } from '../components/client/ShareSheet.js'
import { TransferDialog } from '../components/client/TransferDialog.js'
import { BalanceSheet } from '../components/sider/BalanceSheet.js'
import { ensureDefaultOfflineLocalAsr } from '../services/localAsr.js'
import styles from './App.module.css'

export const App = () => {
  const t = useTranslate()
  const isMobile = useIsMobile()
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
  const tourActive = useGuide((state) => state.tour)
  // 移动端侧边栏以独立抽屉管理开合状态
  const siderCollapsed = useSettings((state) => state.siderCollapsed) && !isMobile
  const ready = useChatStore((state) => state.ready)
  /** 同步服务器换了、或第一次配置中继后，都要重连 SSE */
  const syncServerId = useRelay((state) => state.syncServerId)
  const relayIds = useRelay((state) => state.servers.map((server) => server.id).join(','))
  /** v3：当前数据源（本地 / 中继 API / DS 账号）；界面完全共用本地这套会话视图 */
  const activeSource = useSources((state) => state.activeSource)
  /** 侧边栏拖动时直接写这个元素的 transform，不走 React 渲染 */
  const mainRef = useRef<HTMLElement>(null)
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
  const [loadingExiting, setLoadingExiting] = useState(false)
  const loadingExitDoneRef = useRef(false)
  /** 只有「真的显示过」加载层，才需要播淡出；否则首帧会凭空闪一下 */
  const loadingShownRef = useRef(false)

  usePreventPageScroll(isMobile)

  // 加载结束：等两帧确保对话已渲染，再淡出加载层
  useEffect(() => {
    if (loading) {
      loadingShownRef.current = true
      loadingExitDoneRef.current = false
      setLoadingExiting(false)
      return
    }
    if (!loadingShownRef.current) {
      return
    }
    if (loadingExitDoneRef.current || loadingExiting) {
      return
    }
    let raf2 = 0
    const raf = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        loadingExitDoneRef.current = true
        setLoadingExiting(true)
      })
    })
    return () => {
      cancelAnimationFrame(raf)
      cancelAnimationFrame(raf2)
    }
  }, [loading, loadingExiting])

  // 淡出动画结束后卸载加载层
  useEffect(() => {
    if (!loadingExiting) {
      return
    }
    const timer = setTimeout(() => setLoadingExiting(false), 180)
    return () => clearTimeout(timer)
  }, [loadingExiting])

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

  // 文本选择限制在单条消息内：Android WebView 把选择柄拖到列表顶端时，
  // 选区会跳到标题栏并扩展为「全选」；越界就恢复上一次合法选区。
  // 恢复时必须把焦点放在用户正在拖动的那个端点（setBaseAndExtent 会把活动柄切到 focus）。
  useEffect(() => {
    let lastValid: Range | null = null
    let lastMessage: HTMLElement | null = null
    let lastFocusAtStart = true
    let collapseTimer = 0
    const clearLast = () => {
      if (collapseTimer) {
        window.clearTimeout(collapseTimer)
        collapseTimer = 0
      }
      lastValid = null
      lastMessage = null
      lastFocusAtStart = true
    }
    const messageOf = (node: Node | null): HTMLElement | null => {
      const element = node instanceof Element ? node : node?.parentElement ?? null
      return element?.closest<HTMLElement>('[data-message-id]') ?? null
    }
    const inField = (node: Node | null) => {
      const element = node instanceof Element ? node : node?.parentElement ?? null
      return element?.closest('input, textarea, [contenteditable="true"]') !== null
    }
    const restoreLast = (selection: Selection, focusAtStart: boolean) => {
      if (
        !lastValid ||
        !lastValid.startContainer.isConnected ||
        !lastValid.endContainer.isConnected
      ) {
        clearLast()
        return
      }
      const startNode = lastValid.startContainer
      const startOffset = lastValid.startOffset
      const endNode = lastValid.endContainer
      const endOffset = lastValid.endOffset
      try {
        if (focusAtStart) {
          // 拖动上柄：把 focus 放在选区起点，活动柄才不会切到下柄
          selection.setBaseAndExtent(endNode, endOffset, startNode, startOffset)
        } else {
          selection.setBaseAndExtent(startNode, startOffset, endNode, endOffset)
        }
      } catch {
        // 节点失效时忽略
      }
    }
    const onSelectionChange = () => {
      const selection = window.getSelection()
      if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
        // 拖动选择柄的瞬间可能短暂收成光标；延迟清理，避免丢失上一次合法选区
        if (lastValid && !collapseTimer) {
          collapseTimer = window.setTimeout(() => {
            collapseTimer = 0
            const current = window.getSelection()
            if (!current || current.rangeCount === 0 || current.isCollapsed) {
              clearLast()
            }
          }, 600)
        }
        return
      }
      if (collapseTimer) {
        window.clearTimeout(collapseTimer)
        collapseTimer = 0
      }
      const range = selection.getRangeAt(0)
      if (inField(range.startContainer) || inField(range.endContainer)) {
        clearLast()
        return
      }
      const scope = document.querySelector('[data-ds-selection-scope]')
      const inScope = (node: Node | null) => {
        const element = node instanceof Element ? node : node?.parentElement ?? null
        return Boolean(element && scope && (scope === element || scope.contains(element)))
      }
      if (lastValid && lastMessage) {
        const startOk =
          inScope(range.startContainer) &&
          messageOf(range.startContainer) === lastMessage
        const endOk =
          inScope(range.endContainer) && messageOf(range.endContainer) === lastMessage
        if (!startOk || !endOk) {
          // 判断用户正在拖动哪一端：起点越界=上柄，终点越界=下柄；两端都越界时沿用上一次方向
          if (!startOk && endOk) {
            lastFocusAtStart = true
          } else if (startOk && !endOk) {
            lastFocusAtStart = false
          }
          restoreLast(selection, lastFocusAtStart)
          return
        }
      }
      const start = messageOf(range.startContainer)
      const end = messageOf(range.endContainer)
      if (!scope || !inScope(range.startContainer) || !inScope(range.endContainer)) {
        restoreLast(selection, lastFocusAtStart)
        return
      }
      if (start && end === start) {
        lastValid = range.cloneRange()
        lastMessage = start
        lastFocusAtStart =
          selection.focusNode === range.startContainer &&
          selection.focusOffset === range.startOffset
        return
      }
      // 选区跨出单条消息：回退到上次合法范围，不调用 removeAllRanges（会丢选择柄）
      if (lastValid) {
        restoreLast(selection, lastFocusAtStart)
      }
    }
    document.addEventListener('selectionchange', onSelectionChange)
    return () => {
      document.removeEventListener('selectionchange', onSelectionChange)
      if (collapseTimer) {
        window.clearTimeout(collapseTimer)
      }
    }
  }, [])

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

    const ownsHorizontalGesture = (target: EventTarget | null): boolean => {
      if (!(target instanceof Element)) {
        return false
      }
      if (target.closest('input, textarea, [contenteditable="true"], canvas, [data-ds-no-swipe]')) {
        return true
      }
      for (
        let element: Element | null = target;
        element && element !== document.documentElement;
        element = element.parentElement
      ) {
        const style = getComputedStyle(element)
        const overflowX = element.scrollWidth - element.clientWidth
        // 已经能横向滚动的容器：滑动属于它自己
        if (overflowX > 4 && /auto|scroll/.test(style.overflowX)) {
          return true
        }
        // 内容比视口宽（超长公式、宽表格、横向代码）：留给内容。
        // overflowX 为 hidden 的容器是布局裁剪（侧边栏推出主界面也会撑出滚动宽度），不算横向内容。
        if (
          overflowX > 4 &&
          style.overflowX !== 'hidden' &&
          element.clientWidth >= window.innerWidth * 0.6
        ) {
          return true
        }
      }
      return false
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

    const onStart = (event: TouchEvent) => {
      dragging = false
      if (event.touches.length !== 1) {
        blocked = true
        return
      }
      const touch = event.touches[0]
      startX = touch.clientX
      startY = touch.clientY
      baseOpen = useMobileSider.getState().open
      // 有弹层 / 预览 / 设置时不抢手势
      blocked =
        hasTextSelection() ||
        isTyping() ||
        ownsHorizontalGesture(event.target) ||
        document.querySelector('[role="dialog"], [data-ds-no-swipe]') !== null
    }

    // 跟手：向右滑多少，抽屉就拉出多少（0 ~ 270）
    const onMove = (event: TouchEvent) => {
      if (blocked || event.touches.length !== 1) {
        return
      }
      // 弹层（设置等）打开时绝不拖抽屉。有些子元素会 stopPropagation 掉 touchstart，
      // 导致上面那次判定被跳过，这里每次移动都兜一次底。
      if (document.querySelector('[role="dialog"]')) {
        blocked = true
        return
      }
      const touch = event.touches[0]
      const dx = touch.clientX - startX
      const dy = touch.clientY - startY
      if (!dragging) {
        if (Math.abs(dx) < 6) {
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
        dragging = true
        // 只在这里切一次状态（挂上拖动标记），后续每帧都不进 React
        beginSiderDrag()
      }
      // 判定为横滑后阻止浏览器接管，保证位移跟手
      if (event.cancelable) {
        event.preventDefault()
      }
      const offset = baseOpen ? SIDER_WIDTH + dx : dx
      // 直接写 CSS 变量：不触发渲染，长上下文也不会掉帧
      applySiderDrag(offset)
    }

    // 跟手拖到一半被系统取消（来电、切后台、输入法抢手势）时，按当前位移收口，
    // 否则抽屉会停在半开位置、过渡也被拖住出不来。
    const settleByOffset = () => {
      // 打开：offset 即向右拖动的距离；关闭：offset 是剩余拉出的宽度，
      // 换算成「朝动作方向拖动的距离」，开与关都用同一个 25% 阈值。
      const offset = currentSiderOffset()
      const dragged = baseOpen ? SIDER_WIDTH - offset : offset
      const shouldOpen = baseOpen
        ? dragged < SIDER_WIDTH * SETTLE_RATIO
        : dragged >= SIDER_WIDTH * SETTLE_RATIO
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
        openMobileSider()
      } else if (open && dx < 0) {
        closeMobileSider()
      }
    }

    window.addEventListener('touchstart', onStart, { passive: true })
    // 必须是非 passive 才能在判定横滑后 preventDefault
    window.addEventListener('touchmove', onMove, { passive: false })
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
    }
    // 先固定等 600ms 让首屏彻底稳定，再挑空闲时段读库
    const timer = window.setTimeout(() => {
      const idle = (
        window as unknown as {
          requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => void
        }
      ).requestIdleCallback
      if (idle) {
        idle(start, { timeout: 1500 })
      } else {
        start()
      }
    }, 600)
    return () => window.clearTimeout(timer)
  }, [])

  // 切换「中继服务器」后旧服务器的账号/列表/模型缓存都作废，避免串数据
  const prevSyncServerIdRef = useRef(syncServerId)
  useEffect(() => {
    if (prevSyncServerIdRef.current === syncServerId) {
      return
    }
    prevSyncServerIdRef.current = syncServerId
    useSources.setState({
      ready: false,
      bootstrap: null,
      identity: null,
      sessions: {},
      models: {},
      balance: {},
    })
  }, [syncServerId])

  // 中继连接性：启动检查一次，之后每 10 秒静默刷新状态
  useEffect(() => {
    startRelayHealthCheck()
    ensureDefaultOfflineLocalAsr()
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
      ensureDefaultOfflineLocalAsr()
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

  // 启动时如果停在本地 DS 账号，立即独立拉一次历史列表。
  // 不能等 connect/bootstrap：中继慢或离线时会把 DS 列表一直拖成空白。
  useEffect(() => {
    if (!disclaimerAccepted) {
      return
    }
    const source = useSources.getState().activeSource
    if (!isNativeDsSource(source)) {
      return
    }
    void useSources.getState().refreshSessions(source)
    void useSources.getState().loadModels(source)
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
    if (sources.activeSource === 'local') {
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
      if (!disclaimerAccepted || !syncServer()) {
        return
      }
      // 本地账号不回后台刷新中继账号数据
      if (useSources.getState().activeSource === 'local') {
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
      const state = useChatStore.getState()
      const id = state.activeId
      const session = id === null ? undefined : state.sessionCache[id]
      if (id === null || !session) {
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
      if (previewRef.current !== null) {
        setPreviewImage(null)
        return true
      }
      // 「关于软件」叠在设置之上，先关它再关设置
      if (useSettingsDialog.getState().aboutOpen) {
        log.info('ui', '返回键：关闭关于')
        closeAbout()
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

  // 把 <main> 交给手势模块：拖动时只写它的 transform，不经过 React
  useEffect(() => {
    bindSiderElements({ main: mainRef.current })
    return () => bindSiderElements({ main: null })
  }, [isMobile])

  return (
    <>
      <div ref={frameRef} className={styles.frame}>
        {isMobile ? <MobileSider /> : siderCollapsed ? null : <Sider />}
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
                  <SessionView
                    session={displaySession}
                    streaming={tourActive ? false : streaming}
                    siderCollapsed={siderCollapsed}
                  />
                </SessionErrorBoundary>
              ) : (
                <Welcome />
              )
            ) : null}
            {loading || loadingExiting ? (
              <div
                className={`${styles.loadingView}${loadingExiting ? ` ${styles.loadingExit}` : ''}`}
              >
                {isMobile ? <MobileHeader /> : null}
                <div className={styles.loadingState} role="status" aria-live="polite">
                  {!(!ready ? initError : sessionLoadError) ? (
                    <span className={styles.spinner} aria-hidden />
                  ) : null}
                  <span>
                    {(!ready ? initError : sessionLoadError)
                      ? t(!ready ? 'sessionListLoadFailed' : 'sessionLoadFailed')
                      : t('sessionLoading')}
                  </span>
                  {(!ready ? initError : sessionLoadError) ? (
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
        <SearchPanel />
      </div>
      {!disclaimerAccepted ? (
        <DisclaimerGate onAccept={() => setDisclaimerAccepted(true)} />
      ) : showOnboarding || guideOnboarding ? (
        <Onboarding
          onDone={() => {
            setShowOnboarding(false)
            useGuide.getState().finishOnboarding()
          }}
        />
      ) : null}
      <SettingsDialog />
      {tourActive ? <InterfaceTour /> : null}
      <SessionMetaDialog />
      <ShareSheet />
      <TransferDialog />
      <BalanceSheet />
      {updateInfo ? (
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
      ) : null}
      {previewImage ? (
        <div
          className={styles.imagePreview}
          role="dialog"
          aria-modal="true"
          data-ds-no-swipe=""
          onClick={() => setPreviewImage(null)}
        >
          <img src={previewImage.url} alt={previewImage.name} data-ds-no-swipe="" />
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
      <Toast />
    </>
  )
}
