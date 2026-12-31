import { clsx } from '../../utils/clsx.js'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import {
  IconLocateOutline16,
  IconPanelLeftOutline16,
  IconSearchOutline16,
  IconSettingsOutline16,
  NewChatIcon,
} from '../base/icons.js'
import { setSiderCollapsed } from '../../services/settings.js'
import { groupSessions } from '../../services/chat/sessionGroups.js'
import { clearSearchExtraSessions, newChat, removeSession, revealSessionMessage, selectRemoteSession, selectSession, setSessionsPinned, useChatStore } from '../../services/chat/store.js'
import { searchHistory, type SearchMatch } from '../../services/chat/search.js'
import { isNativeDsSource } from '../../services/client/dsWeb.js'
import { searchNativeDsHistory, searchRemoteHistory } from '../../services/client/remoteSearch.js'
import { scrollToMessage } from '../messages/scrollControl.js'
import { useSources } from '../../services/client/sources.js'
import { toSummary as toRemoteSessionSummary } from '../../services/client/remoteSession.js'
import { hasClientServer } from '../../services/client/api.js'
import { useClientUi } from '../../services/client/ui.js'
import { useGuide } from '../../services/guide.js'
import {
  buildTourDemoSessions,
  TOUR_DEMO_SESSION_ID,
} from '../onboarding/tourDemo.js'
import { haptic } from '../../services/haptics.js'
import { log } from '../../services/log.js'
import type { SessionSummary } from '../../services/chat/types.js'
import { Button } from '../base/Button.js'
import { IconButton } from '../base/IconButton.js'
import { Modal } from '../base/Modal.js'
import { showToast } from '../base/toastState.js'
import { openSettings } from '../settings/settingsDialogState.js'
import { useTouchClick } from '../../utils/useTouchClick.js'
import { bindSiderElements, closeMobileSider, useMobileSider } from './mobileSiderState.js'
import {
  clearSiderReveal,
  registerSiderList,
  revealSiderSession,
  scrollSiderToTop,
  SIDER_PAGE_SIZE,
  useSiderListControl,
} from './siderListControl.js'
import { SessionItem } from './SessionItem.js'
import { SourceSwitcher } from './SourceSwitcher.js'
import styles from './Sider.module.css'
import { getLayoutRect } from '../../utils/layoutViewport.js'

/** 置顶分组的 key，永远排在所有时间分组之前 */
const PINNED_GROUP_KEY = '__pinned'

type SiderGroup = {
  key: string
  label: string
  sessions: SessionSummary[]
  /** 置顶分组：顶部固定，样式与时间分组一致 */
  pinned?: boolean
}

/** 展开的侧边栏：名称与收起按钮、搜索历史、开启新对话、按时间分组的会话列表、底部设置；移动端放在抽屉里 */
/** 下拉刷新阈值与阻尼：手指走 1px，指示器走 0.5px */
const PULL_THRESHOLD = 64

export const Sider = memo(function Sider({
  mobile = false,
  open = true,
  sessionsOverride,
  activeIdOverride,
  onSelectOverride,
  onCollapseOverride,
}: {
  mobile?: boolean
  open?: boolean
  sessionsOverride?: SessionSummary[]
  activeIdOverride?: string
  onSelectOverride?: (id: string) => void
  onCollapseOverride?: () => void
}) {
  const t = useTranslate()
  const settingsTap = useTouchClick<HTMLButtonElement>(() => openSettings('general'))
  const localSessions = useChatStore((state) => state.sessions)
  const activeId = useChatStore((state) => state.activeId)
  // v3 多源：本地源仍然读本地会话库；中继 API / DS 账号读 sources store 按源缓存的列表
  const activeSource = useSources((state) => state.activeSource)
  const localMode = activeSource === 'local'
  const nativeDsMode = isNativeDsSource(activeSource)
  const remoteList = useSources((state) => state.sessions[activeSource])
  const extraSessions = useSources((state) => state.extraSessions[activeSource])
  const remoteSessions = useMemo<SessionSummary[]>(() => {
    if (localMode) {
      return []
    }
    const seen = new Set<string>()
    const merged = [...(extraSessions ?? []), ...(remoteList?.items ?? [])]
      .filter((item) => {
        if (seen.has(item.id)) {
          return false
        }
        seen.add(item.id)
        return true
      })
      .sort(
        (a, b) =>
          Number(b.pinned === true) - Number(a.pinned === true) || b.updatedAt - a.updatedAt
      )
    return merged.map(toRemoteSessionSummary)
  }, [localMode, remoteList, extraSessions])
  const tourActive = useGuide((state) => state.tour)
  const tourSessions = useMemo(() => buildTourDemoSessions(t), [t])
  const sessions = sessionsOverride ?? (tourActive ? tourSessions : localMode ? localSessions : remoteSessions)
  const extraSummaries = useMemo<SessionSummary[]>(
    () =>
      tourActive || localMode ? [] : (extraSessions ?? []).map(toRemoteSessionSummary),
    [tourActive, localMode, extraSessions]
  )
  const extraIds = useMemo(() => new Set(extraSummaries.map((item) => item.id)), [extraSummaries])
  // 用户切到别的会话后，搜索命中不再继续挂在顶部
  useEffect(() => {
    if (extraSummaries.length === 0 || !activeId || extraIds.has(activeId)) {
      return
    }
    clearSearchExtraSessions(activeSource)
  }, [activeId, activeSource, extraIds, extraSummaries.length])
  // 本地与远端共用同一个 activeId（ChatView 也只认这一份状态）
  const activeRowId = activeIdOverride ?? (tourActive ? TOUR_DEMO_SESSION_ID : activeId)
  const [now, setNow] = useState(Date.now)
  const groups = useMemo(
    () => groupSessions(sessions.filter((session) => !extraIds.has(session.id)), now, t),
    [sessions, now, t, extraIds]
  )
  /** 搜索命中临时置顶，用户切到别的会话或重新搜索后自动移除 */
  const allGroups = useMemo<SiderGroup[]>(() => {
    const pinnedSessions = sessions.filter(
      (session) => session.pinned === true && !extraIds.has(session.id)
    )
    const pinnedSet = new Set(pinnedSessions.map((session) => session.id))
    const rest: SiderGroup[] = groups
      .map((group) => ({
        ...group,
        sessions: group.sessions.filter((session) => !pinnedSet.has(session.id)),
      }))
      .filter((group) => group.sessions.length > 0)
    const searchGroup: SiderGroup[] =
      extraSummaries.length > 0
        ? [
            {
              key: '__search_hit',
              label: t('sessionSearchHitGroup'),
              sessions: extraSummaries,
            },
          ]
        : []
    return [
      ...searchGroup,
      ...(pinnedSessions.length > 0
        ? [
            {
              key: PINNED_GROUP_KEY,
              label: t('sessionPinnedGroup'),
              sessions: pinnedSessions,
              pinned: true,
            },
          ]
        : []),
      ...rest,
    ]
  }, [groups, sessions, t, extraIds, extraSummaries])
  const [deleting, setDeleting] = useState<SessionSummary | null>(null)
  const [selectionMode, setSelectionMode] = useState(false)
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const selectedIdSet = useMemo(() => new Set(selectedIds), [selectedIds])
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false)
  const [bulkPending, setBulkPending] = useState(false)
  const [deletePending, setDeletePending] = useState(false)
  const [query, setQuery] = useState('')
  // 引导期间侧边栏只展示示例会话，先清掉之前的搜索词
  useEffect(() => {
    if (tourActive) {
      setQuery('')
    }
  }, [tourActive])
  /** 所有源都用同一套「搜索结果」面板，保持消息级命中与用户/AI 标记 */
  const searchingMode = query.trim().length > 0
  const [results, setResults] = useState<SearchMatch[]>([])
  const [searching, setSearching] = useState(false)
  // 会话可能有上千条，一次全量渲染会把抽屉动画拖到卡死：按页增量渲染
  const [visibleCount, setVisibleCount] = useState(SIDER_PAGE_SIZE)
  /** 远端分页追加时，记录上一页的长度与来源，用来把新增条目纳入渲染范围 */
  const prevListRef = useRef({ source: activeSource, len: sessions.length })
  // 首屏先不构建会话行：等页面空下来再渲染，避免和启动抢主线程
  const [listReady, setListReady] = useState(!mobile)

  // 用户急着打开抽屉时立刻补上，别让他看到空列表
  useEffect(() => {
    if (open && !listReady) {
      setListReady(true)
    }
  }, [open, listReady])

  useEffect(() => {
    if (listReady) {
      return
    }
    let cancelled = false
    const show = () => {
      if (!cancelled) {
        setListReady(true)
      }
    }
    const idle = (
      window as unknown as {
        requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => void
      }
    ).requestIdleCallback
    const timer = idle ? (idle(show, { timeout: 2000 }), null) : window.setTimeout(show, 1200)
    return () => {
      cancelled = true
      if (timer !== null) {
        window.clearTimeout(timer)
      }
    }
  }, [listReady])
  // 待定位的会话：搜索命中后滚到视野中间
  const [pendingReveal, setPendingReveal] = useState<string | null>(null)
  // 移动端：搜索命中后抽屉会先收起，等用户再次打开时再定位
  const openRevealRef = useRef<string | null>(null)
  /** 程序化定位期间暂停触底加载，避免滚动过程中不断补页造成卡顿 */
  const revealingRef = useRef(false)
  /** 下拉指示器：直接改它的 style，不走 React 渲染，保证跟手 */
  const indicatorRef = useRef<HTMLDivElement>(null)
  const refreshingRef = useRef(false)
  const listRef = useRef<HTMLDivElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const resultJumpTimerRef = useRef(0)
  /** 下拉刷新的回调挂在一次性事件监听里，用 ref 读最新的源与搜索词 */
  const activeSourceRef = useRef(activeSource)
  activeSourceRef.current = activeSource

  const orderedIds = useMemo(
    () => allGroups.flatMap((group) => group.sessions.map((session) => session.id)),
    [allGroups]
  )

  // 列表常驻，滚动位置天然保留；只有搜索命中需要主动定位：
  // 先把目标所在的那一页渲染出来，再由下面的 layoutEffect 滚到中间。
  const reveal = useSiderListControl((state) => state.reveal)
  useEffect(() => {
    if (!reveal) {
      return
    }
    clearSiderReveal()
    const index = orderedIds.indexOf(reveal.id)
    if (index < 0) {
      return
    }
    // 多渲染半屏，目标下方才有内容，才能滚到视口中间而不是贴在底部
    setVisibleCount((prev) => Math.max(prev, index + 1 + Math.floor(SIDER_PAGE_SIZE / 2)))
    setPendingReveal(reveal.id)
  }, [reveal, orderedIds])

  // 移动端抽屉重新打开后再定位，避免在收起过程中按旧布局滚动
  const orderedIdsRef = useRef(orderedIds)
  orderedIdsRef.current = orderedIds
  useEffect(() => {
    if (!open) {
      return
    }
    const target = openRevealRef.current
    if (!target) {
      return
    }
    openRevealRef.current = null
    const index = orderedIdsRef.current.indexOf(target)
    if (index >= 0) {
      setVisibleCount((prev) => Math.max(prev, index + 1 + Math.floor(SIDER_PAGE_SIZE / 2)))
      setPendingReveal(target)
    }
    revealingRef.current = true
    const center = () => {
      const list = listRef.current
      const row = list?.querySelector<HTMLElement>(`[data-session-id="${CSS.escape(target)}"]`)
      if (!list || !row) {
        return false
      }
      const listRect = getLayoutRect(list)
      const rowRect = getLayoutRect(row)
      // 已经在可视区内就不再反复滚动；顶部命中组无法居中，也能立即停下
      if (rowRect.top >= listRect.top && rowRect.bottom <= listRect.bottom) {
        return true
      }
      list.scrollTop =
        rowRect.top - listRect.top + list.scrollTop - (list.clientHeight - row.offsetHeight) / 2
      return false
    }
    let tries = 0
    let timer = 0
    const tick = () => {
      const done = center()
      tries += 1
      if (!done && tries < 10) {
        timer = window.setTimeout(tick, 120)
        return
      }
      revealingRef.current = false
    }
    tick()
    return () => {
      window.clearTimeout(timer)
      revealingRef.current = false
    }
  }, [open])

  useLayoutEffect(() => {
    if (!pendingReveal) {
      return
    }
    const element = listRef.current
    const target = element?.querySelector(`[data-session-id="${CSS.escape(pendingReveal)}"]`)
    if (!element || !(target instanceof HTMLElement)) {
      // 列表还没挂出来（搜索面板仍占据位置），等下一次渲染再看
      return
    }
    const center = () => target.scrollIntoView({ block: 'center', inline: 'nearest' })
    center()
    // 列表可能还在补齐渲染高度，下一帧再按最终布局校正一次
    requestAnimationFrame(center)
    setPendingReveal(null)
  }, [pendingReveal, visibleCount, searchingMode])

  // 列表节点登记给「新建对话回到顶部」用
  useEffect(() => {
    registerSiderList(listRef.current)
    return () => registerSiderList(null)
  }, [searchingMode])

  const limitedGroups = useMemo(() => {
    let remaining = visibleCount
    const out: SiderGroup[] = []
    for (const group of allGroups) {
      if (remaining <= 0) {
        break
      }
      const take = Math.min(remaining, group.sessions.length)
      remaining -= take
      out.push(take === group.sessions.length ? group : { ...group, sessions: group.sessions.slice(0, take) })
    }
    return out
  }, [allGroups, visibleCount])

  const exitSelection = () => {
    setSelectionMode(false)
    setSelectedIds([])
  }

  /** 批量复制：当前列表都属于同一个源，选中项直接交给复制向导 */
  const openBulkTransfer = () => {
    if (selectedIds.length === 0) {
      return
    }
    useClientUi.getState().openTransfer({
      source: useSources.getState().activeSource,
      sessionIds: selectedIds,
      title: t('sessionSelectedCount', { count: String(selectedIds.length) }),
    })
    exitSelection()
  }

  const toggleSelected = useCallback(
    (id: string) =>
      setSelectedIds((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id])),
    []
  )

  const onListScroll = useCallback(() => {
    const element = listRef.current
    if (!element || revealingRef.current) {
      return
    }
    if (element.scrollTop + element.clientHeight < element.scrollHeight - 320) {
      return
    }
    setVisibleCount((count) =>
      Math.max(SIDER_PAGE_SIZE, Math.min(sessions.length, count + SIDER_PAGE_SIZE))
    )
    // 远端列表服务端分页：当前页全部渲染完、滚到底时继续拉下一页
    if (!localMode && visibleCount >= sessions.length) {
      const state = useSources.getState()
      const list = state.sessions[state.activeSource]
      if (list?.nextCursor && !list.loadingMore && !list.loading) {
        void state.loadMoreSessions(state.activeSource)
      }
    }
  }, [sessions.length, visibleCount, localMode])

  // 远端下一页追加后，把新增条目也放进渲染范围，用户继续下滑就能看到
  useEffect(() => {
    const prev = prevListRef.current
    prevListRef.current = { source: activeSource, len: sessions.length }
    if (prev.source !== activeSource || localMode || prev.len === 0) {
      return
    }
    const added = sessions.length - prev.len
    if (added <= 0) {
      return
    }
    setVisibleCount((count) =>
      count >= prev.len ? Math.min(sessions.length, count + added) : count
    )
  }, [sessions.length, activeSource, localMode])

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>
    const refresh = () => {
      clearTimeout(timer)
      const time = Date.now()
      setNow(time)
      const midnight = new Date(time).setHours(24, 0, 0, 0)
      timer = setTimeout(refresh, midnight - time)
    }
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        refresh()
      }
    }
    refresh()
    document.addEventListener('visibilitychange', onVisibilityChange)
    window.addEventListener('focus', refresh)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener('focus', refresh)
    }
  }, [])

  // 搜索防抖：本地搜本地库，本地 DS 账号走官方全文搜索，中继账号展开服务端命中会话
  useEffect(() => {
    const keyword = query.trim()
    if (!keyword) {
      setResults([])
      setSearching(false)
      return
    }
    // 新搜索先清掉上一次的结果和临时命中，避免旧内容继续显示
    clearSearchExtraSessions(activeSource)
    setResults([])
    setSearching(true)
    const controller = new AbortController()
    const timer = setTimeout(() => {
      const task = localMode
        ? searchHistory(keyword, controller.signal)
        : nativeDsMode
          ? searchNativeDsHistory(activeSource, keyword, t('untitledChat'), controller.signal)
          : searchRemoteHistory(activeSource, keyword, controller.signal)
      task
        .then((matches) => {
          if (!controller.signal.aborted) {
            setResults(matches)
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setResults([])
          }
        })
        .finally(() => {
          if (!controller.signal.aborted) {
            setSearching(false)
          }
        })
    }, 250)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [query, localMode, nativeDsMode, activeSource, t])

  // 换源后旧的搜索词属于上一个源，清掉重新开始；列表回到顶部并按首页渲染
  useEffect(() => {
    setQuery('')
    setVisibleCount(SIDER_PAGE_SIZE)
    listRef.current?.scrollTo({ top: 0 })
  }, [activeSource])

  // 换源后多选状态也属于上一个源，直接退出选择
  useEffect(() => {
    setSelectionMode(false)
    setSelectedIds([])
  }, [activeSource])

  useEffect(
    () => () => {
      if (resultJumpTimerRef.current) {
        window.clearTimeout(resultJumpTimerRef.current)
        resultJumpTimerRef.current = 0
      }
    },
    []
  )

  const openResult = (match: SearchMatch) => {
    const source = useSources.getState().activeSource
    const state = useSources.getState()
    const info = state.sources.find((item) => item.id === source)
    // 搜索可能命中尚未加载进侧边栏的旧会话，补一条摘要后定位才有目标
    state.ensureSessionSummary(source, {
      id: match.sessionId,
      title: match.sessionTitle,
      source,
      sourceKind: info?.kind ?? 'relay',
      sourceLabel: info?.label ?? '',
      createdAt: match.updatedAt,
      updatedAt: match.updatedAt,
      size: 0,
      messageCount: 0,
      attachmentCount: 0,
      pinned: false,
      imported: false,
    })
    if (mobile) {
      openRevealRef.current = match.sessionId
    } else {
      revealSiderSession(match.sessionId)
      // 平板模式：点击搜索命中后收起侧边栏，便于直接查看定位到的消息
      setSiderCollapsed(true)
    }
    if (source === 'local') {
      selectSession(match.sessionId)
    } else {
      selectRemoteSession(source, match.sessionId)
    }
    if (match.messageId) {
      const messageId = match.messageId
      const sessionId = match.sessionId
      let tries = 0
      if (resultJumpTimerRef.current) {
        window.clearTimeout(resultJumpTimerRef.current)
        resultJumpTimerRef.current = 0
      }
      const jump = () => {
        resultJumpTimerRef.current = 0
        if (useChatStore.getState().activeId !== sessionId) {
          return
        }
        // 旧分支/旧版本里的消息不在当前可见路径上，先切到包含它的分支再定位
        revealSessionMessage(sessionId, messageId)
        if (document.querySelector(`[data-message-id="${CSS.escape(messageId)}"]`)) {
          scrollToMessage(messageId)
          return
        }
        if (tries++ < 60) {
          resultJumpTimerRef.current = window.setTimeout(jump, 150)
        }
      }
      resultJumpTimerRef.current = window.setTimeout(jump, 150)
    }
    closeMobileSider()
    setQuery('')
  }

  // 列表不再卸载，抽屉关掉时手动清搜索、收键盘，行为跟以前一致
  useEffect(() => {
    if (open) {
      return
    }
    setQuery('')
    searchInputRef.current?.blur()
  }, [open, mobile])

  /**
   * 下拉刷新：自己接管触摸事件（touchmove 用非 passive 监听，才能 preventDefault），
   * 实时改 transform 保证跟手；到阈值震一下；松手过阈值就留在顶部转圈。
   */
  useEffect(() => {
    const list = listRef.current
    const indicator = indicatorRef.current
    if (!list || !indicator) {
      return
    }
    const ease = 'cubic-bezier(.2,.8,.2,1)'
    let startX: number | null = null
    let startY: number | null = null
    let distance = 0
    let armed = false
    let dragging = false
    log.info('sider', '绑定下拉刷新手势', { source: activeSourceRef.current })

    const paint = (value: number, animate: boolean) => {
      // 回弹/跟手都回到 transform 方案；刷新期间改用 padding（见 spin），避免 sticky 错位
      list.style.paddingTop = ''
      indicator.style.transition = animate ? `transform .3s ${ease}, opacity .2s linear` : 'none'
      list.style.transition = animate ? `transform .3s ${ease}` : 'none'
      const progress = Math.min(1, Math.max(0, value / PULL_THRESHOLD))
      // 仿原生 SwipeRefreshLayout：圆形指示器停在让位空隙中央，随下拉旋转并展开圆弧
      indicator.style.transform = `translateY(${value / 2 - 20}px)`
      indicator.style.opacity = value > 2 ? '1' : '0'
      indicator.style.setProperty('--p', progress.toFixed(3))
      indicator.style.setProperty('--rot', `${(progress * 270).toFixed(1)}deg`)
      indicator.style.setProperty('--offset', (72 - 72 * progress).toFixed(1))
      // 列表一起下移，给指示器让位
      list.style.transform = `translateY(${value}px)`
    }

    /**
     * 刷新期间保持列表下移：改用 padding-top 而不是 transform。
     * 列表一旦带 transform 就会成为新的 containing block，吸顶的分组标题（sticky top:0）
     * 会被算到错的位置，表现为「松手后一直显示时错位」。
     */
    const spin = () => {
      list.style.transition = 'none'
      list.style.transform = ''
      list.style.paddingTop = `${PULL_THRESHOLD}px`
      indicator.style.transition = `transform .3s ${ease}, opacity .2s linear`
      indicator.style.transform = `translateY(${PULL_THRESHOLD / 2 - 20}px)`
      indicator.style.opacity = '1'
      indicator.style.setProperty('--p', '1')
      indicator.style.setProperty('--rot', '0deg')
      indicator.style.setProperty('--offset', '0')
    }

    const reset = (animate: boolean) => {
      distance = 0
      armed = false
      // 刷新结束：padding 平滑归零，指示器同时上移淡出
      if (animate && list.style.paddingTop) {
        list.style.transition = `padding-top .3s ${ease}`
        list.style.paddingTop = '0px'
        indicator.style.transition = `transform .3s ${ease}, opacity .2s linear`
        indicator.style.transform = `translateY(-20px)`
        indicator.style.opacity = '0'
        indicator.style.setProperty('--p', '0')
        indicator.style.setProperty('--rot', '0deg')
        indicator.style.setProperty('--offset', '72')
        return
      }
      paint(0, animate)
    }

    const runRefresh = async () => {
      const source = activeSourceRef.current
      const startedAt = Date.now()
      // 本地账号没有可下拉刷新的服务端列表
      if (source === 'local') {
        log.info('sider', '下拉刷新跳过：本地源')
        reset(true)
        return
      }
      // 非本地源：下拉 = 强制刷新当前账号的列表（搜索走独立面板，不再复用列表接口）
      if (refreshingRef.current) {
        refreshingRef.current = false
        indicator.dataset.spinning = 'false'
        reset(true)
        return
      }
      refreshingRef.current = true
      indicator.dataset.spinning = 'true'
      spin()
      log.info('sider', '下拉刷新开始', { source, native: isNativeDsSource(source) })
      try {
        if (!hasClientServer() && !isNativeDsSource(source)) {
          log.warn('sider', '下拉刷新跳过：无可用服务', { source })
          return
        }
        const before = useSources.getState().sessions[source]?.refreshedAt ?? 0
        const beforeCount = useSources.getState().sessions[source]?.items?.length ?? 0
        // 下拉刷新就是用户主动要求回源：API 账号直接向服务器重新取列表，
        // DS 账号（本地/服务器）都重新向官方拉一次历史对话列表。
        await useSources.getState().refreshSessions(source, { force: true })
        const state = useSources.getState().sessions[source]
        log.info('sider', '下拉刷新结束', {
          source,
          ms: Date.now() - startedAt,
          beforeCount,
          afterCount: state?.items?.length ?? 0,
          refreshedAtChanged: (state?.refreshedAt ?? 0) !== before,
          error: state?.error ?? '',
        })
        if (state?.error) {
          showToast({
            key: 'sourceSessionsRefreshFailed',
            params: { message: state.error },
            type: 'error',
          })
        } else if (state && (state.items?.length ?? 0) === 0) {
          showToast({ key: 'sourceSessionsRefreshStale', type: 'error' })
        } else if (state && before > 0 && state.refreshedAt === before) {
          // 官方没给出新列表（保留旧列表兜底），别假装刷新成功
          showToast({ key: 'sourceSessionsRefreshStale', type: 'error' })
        } else {
          showToast({ key: 'sourceSessionsRefreshed' })
        }
      } catch (error) {
        log.error('sider', '下拉刷新异常', {
          source,
          ms: Date.now() - startedAt,
          error: error instanceof Error ? error.message : String(error),
        })
        showToast({
          key: 'sourceSessionsRefreshFailed',
          params: { message: error instanceof Error ? error.message : String(error) },
          type: 'error',
        })
      } finally {
        refreshingRef.current = false
        indicator.dataset.spinning = 'false'
        reset(true)
      }
    }

    /** 正在拉的那根手指；多指时只认它，别人的手指既不接管也不打断 */
    let touchId: number | null = null

    const onStart = (event: TouchEvent) => {
      // 本地账号不提供下拉刷新（没有服务端列表）
      if (activeSourceRef.current === 'local') {
        return
      }
      if (refreshingRef.current || list.scrollTop > 0 || touchId !== null) {
        return
      }
      const touch = event.touches[0]
      if (!touch) {
        return
      }
      touchId = touch.identifier
      startX = touch.clientX
      startY = touch.clientY
      distance = 0
      armed = false
      dragging = false
    }

    const onMove = (event: TouchEvent) => {
      if (touchId === null || refreshingRef.current) {
        return
      }
      // 中途多了一根手指：放弃这次下拉、平滑回弹，别把它冻在半路
      if (event.touches.length > 1) {
        touchId = null
        startY = null
        dragging = false
        armed = false
        reset(true)
        return
      }
      const touch = [...event.touches].find((item) => item.identifier === touchId)
      if (!touch || startY === null) {
        return
      }
      const dy = touch.clientY - startY
      const dx = touch.clientX - (startX ?? touch.clientX)
      if (dy <= 0) {
        if (dragging) {
          dragging = false
          reset(true)
        }
        startY = null
        startX = null
        touchId = null
        return
      }
      if (list.scrollTop > 0) {
        startY = null
        startX = null
        touchId = null
        return
      }
      // 横向手势留给抽屉开合，不抢
      if (Math.abs(dx) > Math.abs(dy) && Math.abs(dx) > 6) {
        startY = null
        startX = null
        touchId = null
        if (dragging) {
          dragging = false
          reset(true)
        }
        return
      }
      // 轻点时的几像素手指抖动不算下拉：达标前不能 preventDefault，
      // 否则真机上点会话会被吞掉 click（需要点两次），模拟器零位移所以复现不了
      if (!dragging && dy < 12) {
        return
      }
      // 达标后才接管手势，避免 WebView 原生 overscroll 抢走 touchmove
      if (event.cancelable) {
        event.preventDefault()
      }
      dragging = true
      distance = Math.min(100, dy * 0.5)
      paint(distance, false)
      if (!armed && distance >= PULL_THRESHOLD) {
        armed = true
        haptic()
      } else if (armed && distance < PULL_THRESHOLD - 4) {
        armed = false
      }
    }

    const onEnd = (event: TouchEvent) => {
      if (touchId === null) {
        return
      }
      // 只认「拉的那根手指」抬起；另一根手指抬起时什么都不做
      const isMine = [...event.changedTouches].some((item) => item.identifier === touchId)
      if (!isMine) {
        return
      }
      const wasArmed = armed
      const wasDragging = dragging
      touchId = null
      startY = null
      startX = null
      dragging = false
      if (!wasArmed) {
        if (wasDragging) {
          reset(true)
        }
        return
      }
      log.info('sider', '触发下拉刷新', { distance: Math.round(distance) })
      distance = 0
      armed = false
      void runRefresh()
    }

    /** 手势被系统打断（来电、切后台）：按「没拉到阈值」处理 */
    const onCancel = () => {
      touchId = null
      startY = null
      startX = null
      dragging = false
      armed = false
      reset(true)
    }

    list.addEventListener('touchstart', onStart, { passive: true })
    list.addEventListener('touchmove', onMove, { passive: false })
    list.addEventListener('touchend', onEnd)
    list.addEventListener('touchcancel', onCancel)
    return () => {
      list.removeEventListener('touchstart', onStart)
      list.removeEventListener('touchmove', onMove)
      list.removeEventListener('touchend', onEnd)
      list.removeEventListener('touchcancel', onCancel)
    }
    // 进入/退出搜索时列表节点会重新挂载，手势监听必须跟着绑到新节点上，
    // 否则搜索一次后下拉刷新就彻底失灵（监听还挂在已卸载的旧节点上）。
  }, [searchingMode])

  /** 滚动到当前对话（平滑滚动，不直接跳） */
  const locateActive = () => {
    const id = activeRowId
    if (!id) {
      return
    }
    if (searchingMode) {
      setQuery('')
    }
    const list = listRef.current
    const target = list?.querySelector<HTMLElement>(`[data-session-id="${CSS.escape(id)}"]`)
    if (target) {
      target.scrollIntoView({ behavior: 'smooth', block: 'center' })
      return
    }
    const index = orderedIdsRef.current.indexOf(id)
    if (index < 0) {
      return
    }
    setVisibleCount((prev) => Math.max(prev, index + 1 + Math.floor(SIDER_PAGE_SIZE / 2)))
    setPendingReveal(id)
  }

  const locateActiveRef = useRef(locateActive)
  locateActiveRef.current = locateActive
  // 搜索结果 / 跳转消息后，侧边栏也同步定位到当前会话
  useEffect(() => {
    if (!activeRowId) {
      return
    }
    const timer = window.setTimeout(() => locateActiveRef.current(), 180)
    return () => window.clearTimeout(timer)
  }, [activeRowId])

  // 点击列表里的某个会话：本地与远端共用同一套会话视图，只是加载/发送的数据源不同
  const handleSessionSelect = useCallback(
    (sessionId: string) => {
      if (onSelectOverride) {
        onSelectOverride(sessionId)
        closeMobileSider()
        return
      }
      const source = useSources.getState().activeSource
      if (source !== 'local') {
        selectRemoteSession(source, sessionId)
        closeMobileSider()
        return
      }
      selectSession(sessionId)
      closeMobileSider()
    },
    [onSelectOverride]
  )

  /** 非本地源列表的重试：强制拉一次 */
  const retryRemote = () => {
    const source = useSources.getState().activeSource
    void useSources.getState().refreshSessions(source, { force: true })
  }

  /** 非本地源的空 / 加载 / 失败态 */
  const clientReady = useSources((state) => state.ready)
  const activeSourceInfo = useSources(
    (state) => state.sources.find((item) => item.id === state.activeSource) ?? null
  )
  const remoteLoading =
    !localMode && remoteSessions.length === 0 && (remoteList?.loading === true || !clientReady)
  const remoteError = localMode ? '' : (remoteList?.error ?? '')
  const remoteEmpty =
    !localMode && !remoteLoading && !remoteError && remoteSessions.length === 0
  const remoteStale = !localMode && remoteList?.stale === true && !remoteLoading
  /** 中继源可能是 error 状态（例如未配置上游 Key）：空列表时把服务端原因显示出来 */
  const remoteStatusMessage =
    !localMode && activeSourceInfo?.status?.state === 'error'
      ? activeSourceInfo.status.message || activeSourceInfo.status.lastError || ''
      : ''

  useEffect(() => {
    log.info('sider', '侧边栏列表状态', {
      source: activeSource,
      localMode,
      nativeDsMode,
      total: sessions.length,
      remoteItems: remoteList?.items?.length ?? -1,
      extra: extraSessions?.length ?? 0,
      loading: remoteList?.loading ?? false,
      error: remoteList?.error ?? '',
      stale: remoteList?.stale ?? false,
      refreshedAt: remoteList?.refreshedAt ?? 0,
      clientReady,
      listReady,
      isMobileView: mobile,
      open,
      searchingMode,
      visibleCount,
    })
  }, [
    activeSource,
    localMode,
    nativeDsMode,
    sessions.length,
    remoteList?.items?.length,
    remoteList?.loading,
    remoteList?.error,
    remoteList?.stale,
    remoteList?.refreshedAt,
    extraSessions?.length,
    clientReady,
    listReady,
    mobile,
    open,
    searchingMode,
    visibleCount,
  ])

  // 每行都是 memo 的，回调必须保持引用稳定，否则列表一重渲染就是几百个子组件全跑一遍
  const sessionsRef = useRef(sessions)
  sessionsRef.current = sessions
  const handleDelete = useCallback((id: string) => {
    const target = sessionsRef.current.find((item) => item.id === id)
    if (target) {
      setDeleting(target)
    }
  }, [])
  const handleMultiSelect = useCallback((id?: string) => {
    setSelectionMode(true)
    if (id) {
      setSelectedIds((prev) => (prev.includes(id) ? prev : [...prev, id]))
    }
  }, [])
  const allSelectedPinned =
    selectedIds.length > 0 &&
    selectedIds.every((id) => sessions.find((item) => item.id === id)?.pinned === true)
  const bulkTogglePin = () => {
    if (selectedIds.length === 0) {
      return
    }
    setSessionsPinned(selectedIds, !allSelectedPinned)
    exitSelection()
  }

  return (
    <div className={clsx(styles.sider, mobile && styles.mobile)} data-tour="sider" data-ds-no-select="">
      <div className={styles.top}>
        <div className={styles.searchBox}>
          <span className={styles.searchIcon}>
            <IconSearchOutline16 />
          </span>
          <input
            ref={searchInputRef}
            className={styles.searchInput}
            type="text"
            inputMode="search"
            autoComplete="off"
            spellCheck={false}
            placeholder={t('searchHistoryPlaceholder')}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            // 键盘不抬高策略由全局 focus 策略统一处理
          />
        </div>
        {mobile ? null : (
          <IconButton
            size="m"
            icon={<IconPanelLeftOutline16 />}
            tooltip={t('collapseSiderbarButton')}
            tooltipPlacement="bottom"
            className={styles.collapseButton}
            onClick={() => (onCollapseOverride ? onCollapseOverride() : setSiderCollapsed(true))}
          />
        )}
      </div>
      {mobile ? null : (
        <button
          type="button"
          className={styles.newChatButton}
          onClick={() => {
            scrollSiderToTop()
            newChat()
            setQuery('')
          }}
        >
          <span className={styles.newChatIcon} aria-hidden>
            <NewChatIcon />
          </span>
          <span>{t('newChat')}</span>
        </button>
      )}
      {selectionMode ? (
        <div className={styles.selectionBar}>
          <div className={styles.selectionHead}>
            <span className={styles.selectionTitle}>{t('sessionSelectTitle')}</span>
            <button
              type="button"
              className={styles.selectionCancel}
              aria-label={t('cancel')}
              onClick={exitSelection}
            >
              ×
            </button>
          </div>
          <div className={styles.selectionCount}>
            {t('sessionSelectedCount', { count: String(selectedIds.length) })}
          </div>
          <div className={styles.selectionActions}>
            <button
              type="button"
              className={styles.selectionAction}
              disabled={selectedIds.length === 0}
              onClick={bulkTogglePin}
            >
              {allSelectedPinned ? t('sessionMenuUnpin') : t('sessionPinnedGroup')}
            </button>
            <button
              type="button"
              className={styles.selectionAction}
              disabled={selectedIds.length === 0}
              onClick={openBulkTransfer}
            >
              {t('sessionMenuTransfer')}
            </button>
            <button
              type="button"
              className={clsx(styles.selectionAction, styles.selectionDanger)}
              disabled={selectedIds.length === 0}
              onClick={() => setBulkDeleteOpen(true)}
            >
              {t('delete')}
            </button>
          </div>
        </div>
      ) : null}
      <div className={styles.listWrap}>
        <div ref={indicatorRef} className={styles.pullIndicator} aria-hidden>
          <svg className={styles.pullRing} viewBox="0 0 24 24">
            <circle className={styles.pullArc} cx="12" cy="12" r="9" pathLength="100" />
          </svg>
        </div>
        {searchingMode ? (
          <div className={styles.searchResults}>
            {results.length === 0 ? (
              <div className={styles.searchEmpty}>
                {searching ? t('searchHistorySearching') : t('searchHistoryNoResult')}
              </div>
            ) : (
              results.map((match, index) => (
                <button
                  key={`${match.sessionId}:${match.kind}:${index}`}
                  type="button"
                  className={styles.searchItem}
                  onClick={() => openResult(match)}
                >
                  <div className={styles.searchItemHead}>
                    <span className={styles.searchItemTitle}>{match.sessionTitle}</span>
                    {match.kind === 'user' ? (
                      <span className={styles.roleBadge}>{t('searchHistoryRoleUser')}</span>
                    ) : match.kind === 'assistant' ? (
                      <span className={clsx(styles.roleBadge, styles.roleBadgeAi)}>
                        {t('searchHistoryRoleAi')}
                      </span>
                    ) : null}
                  </div>
                  <span className={styles.searchSnippet}>{match.snippet}</span>
                </button>
              ))
            )}
          </div>
        ) : (
          <div
            className={styles.list}
            ref={listRef}
            onScroll={onListScroll}
          >
            {remoteLoading ? (
              <div className={styles.listState}>{t('sourceSessionsLoading')}</div>
            ) : null}
            {remoteError ? (
              remoteSessions.length === 0 ? (
                <div className={styles.listState}>
                  <span>{t('sourceSessionsLoadFailed')}</span>
                  <span className={styles.listStateDetail}>{remoteError}</span>
                  <Button variant="outlined" size="s" onClick={retryRemote}>
                    {t('retry')}
                  </Button>
                </div>
              ) : (
                <div className={styles.listErrorBanner} role="alert">
                  <span>{t('sourceSessionsLoadFailed')}</span>
                  <button type="button" className={styles.listErrorRetry} onClick={retryRemote}>
                    {t('retry')}
                  </button>
                </div>
              )
            ) : null}
            {remoteEmpty ? (
              <div className={styles.listState}>
                <span>{t('sourceSessionsEmpty')}</span>
                {remoteStatusMessage ? (
                  <span className={styles.listStateError}>
                    {t('sourceStatusError')}：{remoteStatusMessage}
                  </span>
                ) : null}
              </div>
            ) : null}
            {remoteStale && !remoteEmpty ? (
              <div className={styles.listStale}>{t('sourceListStale')}</div>
            ) : null}
            {listReady
              ? limitedGroups.map((group) => (
                  <div
                    key={group.key}
                    className={clsx(styles.section, group.pinned && styles.pinnedSection)}
                  >
                    <div className={styles.sectionHeader}>{group.label}</div>
                    {group.sessions.map((session) => (
                      <SessionItem
                        key={session.id}
                        session={session}
                        active={session.id === activeRowId}
                        selectionMode={selectionMode}
                        selected={selectedIdSet.has(session.id)}
                        onToggleSelect={toggleSelected}
                        onMultiSelect={handleMultiSelect}
                        onSelect={handleSessionSelect}
                        onDelete={handleDelete}
                      />
                    ))}
                  </div>
                ))
              : null}
            {/* 末尾留白：定位按钮浮在这里时不会挡住最后一条对话 */}
            <div className={styles.listEndSpacer} aria-hidden />
          </div>
        )}
        {activeRowId ? (
          <button
            type="button"
            className={styles.locateButton}
            aria-label={t('siderLocateActive')}
            onClick={locateActive}
          >
            <IconLocateOutline16 />
          </button>
        ) : null}
      </div>
      <div className={styles.footerDock}>
        <button
          type="button"
          className={styles.footerSettings}
          aria-label={t('settings')}
          title={t('settings')}
          data-tour="open-settings"
          {...settingsTap}
        >
          <span className={styles.footerSettingsIcon}>
            <IconSettingsOutline16 />
          </span>
        </button>
        <SourceSwitcher />
      </div>
      {deleting ? (
        <Modal
          title={t('deleteSessionModalContentTitle')}
          onClose={() => {
            if (!deletePending) {
              setDeleting(null)
            }
          }}
          footer={
            <>
              <Button variant="outlined" disabled={deletePending} onClick={() => setDeleting(null)}>
                {t('cancel')}
              </Button>
              <Button
                variant="danger"
                disabled={deletePending}
                onClick={async () => {
                  setDeletePending(true)
                  try {
                    if (await removeSession(deleting.id)) {
                      setDeleting(null)
                    } else {
                      showToast({ key: 'sessionDeleteFailed', type: 'error' })
                    }
                  } finally {
                    setDeletePending(false)
                  }
                }}
              >
                {t('delete')}
              </Button>
            </>
          }
        >
          {t('deleteSessionWithFilesDescription')}
        </Modal>
      ) : null}
      {bulkDeleteOpen ? (
        <Modal
          title={t('deleteSessionModalContentTitle')}
          onClose={() => {
            if (!bulkPending) {
              setBulkDeleteOpen(false)
            }
          }}
          footer={
            <>
              <Button
                variant="outlined"
                disabled={bulkPending}
                onClick={() => setBulkDeleteOpen(false)}
              >
                {t('cancel')}
              </Button>
              <Button
                variant="danger"
                disabled={bulkPending}
                onClick={async () => {
                  setBulkPending(true)
                  try {
                    let failed = 0
                    for (const id of selectedIds) {
                      if (!(await removeSession(id))) {
                        failed += 1
                      }
                    }
                    if (failed > 0) {
                      showToast({ key: 'sessionDeleteFailed', type: 'error' })
                    }
                    setBulkDeleteOpen(false)
                    exitSelection()
                  } finally {
                    setBulkPending(false)
                  }
                }}
              >
                {t('delete')}
              </Button>
            </>
          }
        >
          {t('deleteSessionWithFilesDescription')}
        </Modal>
      ) : null}
    </div>
  )
})

/**
 * 移动端抽屉：浮在页面上方，点空白区域关闭；拖动时跟手移动。
 *
 * 抽屉只做位移、始终挂载：列表和滚动位置由浏览器自己保留，
 * 不再有「关闭保存 / 打开恢复」那一套，也就不会出现恢复错位或回顶。
 */
export const MobileSider = () => {
  const open = useMobileSider((state) => state.open)
  const drawerRef = useRef<HTMLDivElement>(null)

  // 把抽屉元素交给手势模块：拖动时只改它的 transform
  useEffect(() => {
    bindSiderElements({ drawer: drawerRef.current })
    return () => bindSiderElements({ drawer: null })
  }, [])
  return (
    <>
      <div
        className={clsx(styles.drawerMask, !open && styles.drawerHidden)}
        onClick={open ? closeMobileSider : undefined}
      />
      <div
        ref={drawerRef}
        className={clsx(styles.drawer, !open && styles.drawerHidden)}
        aria-hidden={!open}
        data-ds-no-select=""
      >
        <Sider mobile open={open} />
      </div>
    </>
  )
}
