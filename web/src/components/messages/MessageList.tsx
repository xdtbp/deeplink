import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { useIsMobile } from '../../app/viewport.js'
import { useTranslate } from '../../i18n/index.js'
import {
  buildMessageVersions,
  getVisibleMessages,
  type MessageVersions,
} from '../../services/chat/branches.js'
import { selectMessageVersion } from '../../services/chat/store.js'
import { canRegenerateSource, isDsSource } from '../../services/client/dsWeb.js'
import { useSources } from '../../services/client/sources.js'
import { setComposerProximity } from '../../services/composerExpansion.js'
import type { Session } from '../../services/chat/types.js'
import { closeSearchPanel } from '../search/searchPanelState.js'
import { IconArrowDown20 } from '../base/icons-extra.js'
import { AssistantMessage } from './AssistantMessage.js'
import { ScrollToBottomContext } from './scrollContext.js'
import { registerJumpToMessage } from './scrollControl.js'
import { UserMessage } from './UserMessage.js'
import type { Message } from '../../services/chat/types.js'

/**
 * 会话共用可重试的附件上传失败入口，覆盖当前提问与历史消息中的附件。
 * 点击后按失败的回答重新补传附件并请求。
 */
const getUploadRetryMap = (messages: Message[], streaming: boolean) => {
  const map = new Map<string, string>()
  if (streaming) {
    return map
  }
  for (const message of messages) {
    if (
      message.role === 'assistant' &&
      message.status === 'error' &&
      message.error?.kind === 'upload' &&
      message.error.retryable &&
      message.parentId
    ) {
      map.set(message.parentId, message.id)
    }
  }
  return map
}
import styles from './MessageList.module.css'
import { getLayoutRect } from '../../utils/layoutViewport.js'

/** 距底部小于该值时视为在底部，流式内容增长时跟随 */
const STICKY_THRESHOLD = 40
/** 从底部向上多少像素输入框完全收起 */
const COMPOSER_EXPAND_DISTANCE = 320
const EMPTY_VERSIONS: MessageVersions = { ids: [], index: -1 }

/**
 * 离屏较远的消息卸载内容、保留等高占位；首次渲染仍完整挂载以保证长对话
 * 初始滚动位置与跳转定位精确，随后 IntersectionObserver 再把远端内容卸掉。
 */
const LazyMessage = memo(function LazyMessage({
  messageId,
  pinned,
  children,
}: {
  messageId: string
  pinned: boolean
  children: ReactNode
}) {
  const [mounted, setMounted] = useState(true)
  const holderRef = useRef<HTMLDivElement>(null)
  const heightRef = useRef(0)
  const pinnedRef = useRef(pinned)
  pinnedRef.current = pinned

  useEffect(() => {
    const node = holderRef.current
    if (!node || typeof IntersectionObserver === 'undefined') {
      return
    }
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[entries.length - 1]
        if (!entry) {
          return
        }
        if (entry.isIntersecting || pinnedRef.current) {
          setMounted(true)
          return
        }
        if (
          node.contains(document.activeElement) ||
          node.querySelector('[data-ds-keep-mounted]') !== null
        ) {
          return
        }
        const height = node.getBoundingClientRect().height
        if (height <= 0) {
          return
        }
        heightRef.current = height
        setMounted(false)
      },
      { rootMargin: '1400px 0px' }
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [pinned])

  const style =
    !mounted && heightRef.current > 0 ? { height: `${heightRef.current}px` } : undefined
  return (
    <div
      ref={holderRef}
      className={styles.lazyMessage}
      data-message-id={messageId}
      style={style}
    >
      {mounted ? children : null}
    </div>
  )
})

export const MessageList = ({
  session,
  streaming,
  footer,
  readOnly = false,
}: {
  session: Session
  streaming: boolean
  footer: React.ReactNode
  /** 非本地源（中继 / DS 账号）只读渲染：隐藏编辑、重新生成等本地动作 */
  readOnly?: boolean
}) => {
  const isMobile = useIsMobile()
  const t = useTranslate()
  const scrollRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const footerRef = useRef<HTMLDivElement>(null)
  const scrollButtonRef = useRef<HTMLButtonElement | null>(null)
  const footerHeightRef = useRef(0)
  const footerComposerHeightRef = useRef(0)
  // 按钮按需挂载时立刻套用当前输入框高度，避免首次出现时沿用 CSS 默认 bottom 造成错位
  const setScrollButtonRef = useCallback((node: HTMLButtonElement | null) => {
    scrollButtonRef.current = node
    if (node) {
      node.style.bottom = `${footerHeightRef.current + 16}px`
      node.style.setProperty('--ds-footer-height', `${footerHeightRef.current}px`)
      node.style.setProperty('--ds-composer-height', `${footerComposerHeightRef.current}px`)
    }
  }, [])
  /** 输入框折叠时保持列底部留白稳定，避免高度变化反过来影响滚动进度 */
  const columnPadRef = useRef(0)
  const stickyRef = useRef(true)
  /** 进入会话后直到用户主动触摸/滚动前，强制贴底并隐藏跳转按钮 */
  const entryPinRef = useRef(false)
  const proximityRef = useRef(1)
  const scrollTopRef = useRef(0)
  const jumpSeqRef = useRef(0)
  const jumpRetryRef = useRef(0)
  const restoreScrollRef = useRef<{ messageId: string; top: number; until: number } | null>(null)
  const messages = getVisibleMessages(session)
  // 会话没带 source 时回落到当前源，避免「source 为空 → 按钮整块消失」；
  // 三种来源都支持重新生成，具体走哪条通道由 store.regenerateAnswer 决定
  const activeSource = useSources((state) => state.activeSource)
  const canRegenerate = !readOnly || canRegenerateSource(session.source || activeSource)
  const [showScrollButton, setShowScrollButton] = useState(false)
  // 版本表只在「消息结构」变化时重建：流式正文更新只是内容变化，
  // 用 id 列表缓存结果，避免每个 token 都拼接整段 key 并重建分支表。
  const versionsRef = useRef<ReadonlyMap<string, MessageVersions>>(new Map())
  const versionIdsRef = useRef<string[]>([])
  let structureChanged = versionIdsRef.current.length !== messages.length
  if (!structureChanged) {
    for (let i = 0; i < messages.length; i += 1) {
      if (versionIdsRef.current[i] !== messages[i].id) {
        structureChanged = true
        break
      }
    }
  }
  if (structureChanged) {
    versionIdsRef.current = messages.map((message) => message.id)
    versionsRef.current = buildMessageVersions(session, versionsRef.current)
  }
  const versions = versionsRef.current
  const lastMessageId = messages.at(-1)?.id
  // 跟随动画的帧句柄与「正在自动滚动」标记：自动滚动期间的 scroll 事件不参与
  // 是否贴底的计算，否则追不上内容增长时会被误判成用户上滑而中断跟随。
  const rafRef = useRef(0)
  const animatingRef = useRef(false)
  const jumpAnimRef = useRef(0)
  const jumpingRef = useRef(false)
  /** 生成结束后的短暂窗口内仍然直接贴底：官方回源替换正文会再次改变高度 */
  const pinUntilRef = useRef(0)
  const previousSessionRef = useRef<string | null>(null)
  const streamingRef = useRef(streaming)
  streamingRef.current = streaming

  const scrollDistanceFromBottom = useCallback(() => {
    const el = scrollRef.current
    if (!el) {
      return 0
    }
    const max = Math.max(0, el.scrollHeight - el.clientHeight)
    return Math.max(0, max - el.scrollTop)
  }, [])

  const updateComposerProximity = useCallback((distance: number) => {
    const el = scrollRef.current
    if (!el) {
      return
    }
    // 只读必要的滚动尺寸，避免长对话滚动时反复测量最后一条消息与输入框矩形
    const scrollHeight = el.scrollHeight
    const clientHeight = el.clientHeight
    const maxScroll = Math.max(0, scrollHeight - clientHeight)
    if (maxScroll < STICKY_THRESHOLD + COMPOSER_EXPAND_DISTANCE) {
      proximityRef.current = 1
      setComposerProximity(1)
      return
    }
    const pad = columnPadRef.current
    const contentHeight = Math.max(0, scrollHeight - (pad > 0 ? pad + 16 : 16))
    const visibleHeight = Math.max(0, clientHeight - pad)
    if (contentHeight <= visibleHeight + 2) {
      proximityRef.current = 1
      setComposerProximity(1)
      return
    }
    // 留白与输入框高度固定时，「最后一条消息底部到输入框顶部的距离」与
    // 「距滚动底部距离」完全等价；直接用距离计算，避免滚动时触发布局测量。
    const activeDistance = Math.max(0, distance - STICKY_THRESHOLD)
    const progress = Math.max(0, Math.min(1, 1 - activeDistance / COMPOSER_EXPAND_DISTANCE))
    proximityRef.current = progress
    setComposerProximity(progress)
  }, [])

  const stopFollow = useCallback(() => {
    if (rafRef.current) {
      cancelAnimationFrame(rafRef.current)
      rafRef.current = 0
    }
    animatingRef.current = false
  }, [])

  const stopJump = useCallback(() => {
    if (jumpRetryRef.current) {
      window.clearTimeout(jumpRetryRef.current)
      jumpRetryRef.current = 0
    }
    if (jumpAnimRef.current) {
      cancelAnimationFrame(jumpAnimRef.current)
      jumpAnimRef.current = 0
    }
    jumpingRef.current = false
  }, [])

  const jumpToBottom = useCallback(() => {
    const el = scrollRef.current
    if (!el) {
      return
    }
    restoreScrollRef.current = null
    stopFollow()
    stopJump()
    el.scrollTop = el.scrollHeight
    scrollTopRef.current = el.scrollTop
    setShowScrollButton(false)
    updateComposerProximity(0)
  }, [stopFollow, stopJump, updateComposerProximity])

  /**
   * 平滑滚到指定消息并居中。关键：先退出底部跟随并停掉跟随动画，
   * 否则长距离跳转会被 ResizeObserver 触发的 scrollToBottom 拽回底部，
   * 表现为「点靠前的菜单项没反应」。
   */
  const jumpToMessage = useCallback(
    (messageId: string) => {
      const seq = jumpSeqRef.current + 1
      jumpSeqRef.current = seq
      if (jumpRetryRef.current) {
        window.clearTimeout(jumpRetryRef.current)
        jumpRetryRef.current = 0
      }
      const attempt = (tries: number) => {
        jumpRetryRef.current = 0
        if (jumpSeqRef.current !== seq) {
          return
        }
        const el = scrollRef.current
        if (!el) {
          if (tries < 8) {
            jumpRetryRef.current = window.setTimeout(() => attempt(tries + 1), 80)
          }
          return
        }
        stopFollow()
        stopJump()
        entryPinRef.current = false
        stickyRef.current = false
        const target = el.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(messageId)}"]`)
        if (!target) {
          // 消息还没渲染/布局完：短重试，避免偶发点击菜单没反应
          if (tries < 8) {
            jumpRetryRef.current = window.setTimeout(() => attempt(tries + 1), 80)
          }
          return
        }
        const top =
          el.scrollTop +
          getLayoutRect(target).top -
          getLayoutRect(el).top -
          (el.clientHeight - target.offsetHeight) / 2
        const maxTop = Math.max(0, el.scrollHeight - el.clientHeight)
        const targetTop = Math.max(0, Math.min(maxTop, top))
        setShowScrollButton(true)
        const startTop = el.scrollTop
        const delta = targetTop - startTop
        if (Math.abs(delta) < 2) {
          el.scrollTop = targetTop
          scrollTopRef.current = el.scrollTop
          jumpingRef.current = false
          updateComposerProximity(scrollDistanceFromBottom())
          setShowScrollButton(scrollDistanceFromBottom() > STICKY_THRESHOLD)
          return
        }
        // 固定时长缓动代替原生长距离平滑滚动：长对话跨几十屏时不会拖很久，
        // 跳转期间也不逐帧驱动输入框高度弹簧，避免和滚动抢布局。
        jumpingRef.current = true
        const duration = Math.min(340, Math.max(180, 160 + Math.sqrt(Math.abs(delta)) * 0.4))
        const startedAt = performance.now()
        const step = (now: number) => {
          if (jumpSeqRef.current !== seq) {
            jumpAnimRef.current = 0
            jumpingRef.current = false
            return
          }
          const progress = Math.min(1, (now - startedAt) / duration)
          const eased = 1 - Math.pow(1 - progress, 3)
          el.scrollTop = startTop + delta * eased
          scrollTopRef.current = el.scrollTop
          if (progress < 1) {
            jumpAnimRef.current = requestAnimationFrame(step)
            return
          }
          jumpAnimRef.current = 0
          jumpingRef.current = false
          const distance = scrollDistanceFromBottom()
          updateComposerProximity(distance)
          setShowScrollButton(distance > STICKY_THRESHOLD)
        }
        jumpAnimRef.current = requestAnimationFrame(step)
      }
      attempt(0)
    },
    [stopFollow, stopJump, updateComposerProximity, scrollDistanceFromBottom]
  )

  /**
   * 贴底跟随直接赋值，不再做逐帧缓动。
   * 切换会话时 jumpToBottom 会在首帧绘制前把内容放到最底，后续高度变化也瞬间对齐，
   * 避免用户看到页面“唰”地滚上去；流式输出的内容本身已按节奏平滑增长，直接贴底同样顺滑。
   */
  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current
    if (!el) {
      return
    }
    // 切换回答版本后短暂锁定选择器锚点：新版本里的思考预览/公式/图表异步改变高度时继续对齐，
    // 防止操作区被推到输入框下方；用户一旦主动触摸或滚轮就解除锁定。
    const anchor = restoreScrollRef.current
    if (anchor) {
      if (performance.now() > anchor.until) {
        restoreScrollRef.current = null
      } else {
        const switcher = el.querySelector<HTMLElement>(
          `[data-message-version="${CSS.escape(anchor.messageId)}"]`
        )
        if (switcher) {
          const delta = getLayoutRect(switcher).top - anchor.top
          if (Math.abs(delta) > 0.5) {
            el.scrollTop += delta
            scrollTopRef.current = el.scrollTop
          }
          return
        }
        restoreScrollRef.current = null
      }
    }
    if (!stickyRef.current) {
      return
    }
    const max = Math.max(0, el.scrollHeight - el.clientHeight)
    if (Math.abs(max - el.scrollTop) > 0.5) {
      el.scrollTop = max
    }
    scrollTopRef.current = el.scrollTop
    updateComposerProximity(0)
  }, [updateComposerProximity])

  // 内容、键盘和输入框高度变化时，继续遵循当前跟随状态。
  useLayoutEffect(() => {
    const content = contentRef.current
    const scroll = scrollRef.current
    if (!content || !scroll) {
      return
    }
    const observer = new ResizeObserver(scrollToBottom)
    observer.observe(content)
    observer.observe(scroll)
    return () => observer.disconnect()
  }, [isMobile, scrollToBottom])

  // 聊天框高度变化时同步底部留白与「滚动到底部」按钮位置；直接写 DOM，避免动画期间逐帧 React 重渲染
  useLayoutEffect(() => {
    const footer = footerRef.current
    if (!footer) {
      return
    }
    const applyPadding = (height: number) => {
      const column = contentRef.current
      if (!column) {
        return
      }
      if (height > 0) {
        column.style.paddingBottom = `${height + 16}px`
      } else {
        column.style.removeProperty('padding-bottom')
      }
    }
    const update = () => {
      const height = footer.offsetHeight
      const changed = Math.abs(height - footerHeightRef.current) > 0.5
      footerHeightRef.current = height
      const composer = footer.querySelector<HTMLElement>('[data-tour="composer"]')
      const composerHeight = composer ? composer.offsetHeight : 0
      footerComposerHeightRef.current = composerHeight
      if (scrollButtonRef.current) {
        scrollButtonRef.current.style.bottom = `${height + 16}px`
        // CSS 变量只挂在回底按钮自身，避免每帧写父容器触发整棵长对话树重算样式
        scrollButtonRef.current.style.setProperty('--ds-footer-height', `${height}px`)
        scrollButtonRef.current.style.setProperty('--ds-composer-height', `${composerHeight}px`)
      }
      // 首次测量必须无条件写入留白：否则滚动贴底时按未留白的内容算出的 proximity 会小于 1，
      // 反过来把留白更新锁死，最后一条消息就会被输入框盖住。
      // 折叠过程中保持留白稳定，等回到展开状态再更新，避免高度变化影响滚动进度。
      if (columnPadRef.current <= 0 || proximityRef.current > 0.95) {
        if (Math.abs(columnPadRef.current - height) > 0.5 || columnPadRef.current <= 0) {
          columnPadRef.current = height
          applyPadding(height)
          if (changed && stickyRef.current) {
            scrollToBottom()
          }
        }
      }
    }
    const align = () => {
      applyPadding(columnPadRef.current)
      if (stickyRef.current) {
        scrollToBottom()
      }
    }
    align()
    update()
    const observer = new ResizeObserver(update)
    observer.observe(footer)
    return () => observer.disconnect()
  }, [isMobile, scrollToBottom])

  // 切换版本后将选择器留在原位置，避免回答长短变化导致操作区跳出视口。
  useLayoutEffect(() => {
    const switched = previousSessionRef.current !== session.id
    const anchor = restoreScrollRef.current
    const scroll = scrollRef.current
    if (!switched && anchor && scroll) {
      const switcher = scroll.querySelector<HTMLElement>(
        `[data-message-version="${CSS.escape(anchor.messageId)}"]`
      )
      if (switcher) {
        const delta = getLayoutRect(switcher).top - anchor.top
        if (Math.abs(delta) > 0.5) {
          scroll.scrollTop += delta
          scrollTopRef.current = scroll.scrollTop
        }
        // 保留到 until，等待子组件布局/异步渲染稳定；过期或用户接管后自动解除
        if (performance.now() > anchor.until) {
          restoreScrollRef.current = null
        }
      } else {
        restoreScrollRef.current = null
      }
      previousSessionRef.current = session.id
      return
    }
    if (switched) {
      restoreScrollRef.current = null
    }
    previousSessionRef.current = session.id
    if (switched) {
      stickyRef.current = true
      entryPinRef.current = true
      pinUntilRef.current = performance.now() + 1200
      // 切换会话在首帧绘制前直接定位到底部，并锁定贴底直到用户主动触摸/滚动
      jumpToBottom()
      requestAnimationFrame(() => {
        if (stickyRef.current) {
          jumpToBottom()
        }
      })
      return
    }
    if (entryPinRef.current) {
      jumpToBottom()
    }
  }, [session.id, lastMessageId, jumpToBottom])

  useEffect(closeSearchPanel, [session.id, lastMessageId])

  // 生成刚结束：如果仍在底部，直接贴底而不是走缓动。
  // 完成时正文/引用/公式会再改变一次高度，缓动追赶会表现为“抽搐”。
  const wasStreamingRef = useRef(streaming)
  useLayoutEffect(() => {
    const wasStreaming = wasStreamingRef.current
    wasStreamingRef.current = streaming
    if (!wasStreaming || streaming || !stickyRef.current) {
      return
    }
    pinUntilRef.current = performance.now() + 2500
    const el = scrollRef.current
    if (!el) {
      return
    }
    stopFollow()
    el.scrollTop = el.scrollHeight
    scrollTopRef.current = el.scrollTop
    setShowScrollButton(false)
    updateComposerProximity(0)
  }, [streaming, stopFollow, updateComposerProximity])

  const selectVersion = useCallback(
    (messageId: string, anchorTop: number) => {
      if (streaming) {
        return
      }
      restoreScrollRef.current = {
        messageId,
        top: anchorTop,
        until: performance.now() + 1500,
      }
      entryPinRef.current = false
      stickyRef.current = false
      closeSearchPanel()
      selectMessageVersion(session.id, messageId)
    },
    [session.id, streaming]
  )

  // 跨移动端断点时切换滚动层，并保持输入框及当前阅读位置。
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) {
      return
    }
    if (stickyRef.current) {
      scrollToBottom()
    } else {
      el.scrollTop = scrollTopRef.current
    }
    updateComposerProximity(scrollDistanceFromBottom())
    let scrollFrame = 0
    const processScroll = () => {
      scrollFrame = 0
      // 程序化跳转中不逐帧更新输入框折叠进度，等跳转结束后一次性同步
      if (jumpingRef.current) {
        return
      }
      const distance = scrollDistanceFromBottom()
      updateComposerProximity(distance)
      if (entryPinRef.current) {
        stickyRef.current = true
        setShowScrollButton(false)
        return
      }
      // 自动跟随本身也会触发 scroll，这不代表用户离开底部
      if (animatingRef.current) {
        return
      }
      const nearBottom = distance <= STICKY_THRESHOLD
      // 只以「是否接近页面底部」为准：用户上滑后立刻停止跟随。
      stickyRef.current = nearBottom
      setShowScrollButton((previous) => (previous === !nearBottom ? previous : !nearBottom))
    }
    const onScroll = () => {
      scrollTopRef.current = el.scrollTop
      if (scrollFrame) {
        return
      }
      scrollFrame = requestAnimationFrame(processScroll)
    }
    // 手指按下/滚轮滚动即视为用户接管：流式期间立即停止贴底，
    // 否则每帧新增内容都会把视图拉回底部，用户根本划不上去看清楚。
    const pauseFollow = () => {
      entryPinRef.current = false
      restoreScrollRef.current = null
      const nearBottom = scrollDistanceFromBottom() <= STICKY_THRESHOLD
      if (!nearBottom || streamingRef.current) {
        stickyRef.current = false
        if (streamingRef.current) {
          setShowScrollButton(true)
        }
      }
      // 用户接管滚动：立即停下跟随/跳转动画，别和手指抢
      stopFollow()
      stopJump()
    }
    const onTouchStart = () => {
      pauseFollow()
    }
    const onMouseDown = () => {
      entryPinRef.current = false
      restoreScrollRef.current = null
    }
    const onWheel = (event: WheelEvent) => {
      entryPinRef.current = false
      restoreScrollRef.current = null
      const nearBottom = scrollDistanceFromBottom() <= STICKY_THRESHOLD
      if (!nearBottom || event.deltaY < 0) {
        stickyRef.current = false
      }
      stopFollow()
      stopJump()
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    el.addEventListener('touchstart', onTouchStart, { passive: true })
    el.addEventListener('mousedown', onMouseDown, { passive: true })
    el.addEventListener('wheel', onWheel, { passive: true })
    return () => {
      if (scrollFrame) {
        cancelAnimationFrame(scrollFrame)
      }
      el.removeEventListener('scroll', onScroll)
      el.removeEventListener('touchstart', onTouchStart)
      el.removeEventListener('mousedown', onMouseDown)
      el.removeEventListener('wheel', onWheel)
    }
  }, [isMobile, scrollToBottom, stopFollow, stopJump, updateComposerProximity, scrollDistanceFromBottom])

  useEffect(
    () => () => {
      jumpSeqRef.current += 1
      stopFollow()
      stopJump()
    },
    [stopFollow, stopJump]
  )

  // 把跳转实现注册给顶栏调用（兄弟节点，走模块单例而非 context）
  useEffect(() => {
    registerJumpToMessage(jumpToMessage)
    return () => registerJumpToMessage(null)
  }, [jumpToMessage])

  const lastIndex = messages.length - 1
  // 单轮 token 用量仅在消息结构或累计用量变化时重算，流式正文 token 不重复扫全表
  const turnTokensRef = useRef<{ map: Map<string, number>; lastTotal: number; lastId: string }>({
    map: new Map(),
    lastTotal: -1,
    lastId: '',
  })
  let lastAssistant: Message | undefined
  let lastAssistantTotal = 0
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].role === 'assistant') {
      lastAssistant = messages[i]
      lastAssistantTotal = (lastAssistant as { accumulatedTokenUsage?: number }).accumulatedTokenUsage ?? 0
      break
    }
  }
  if (
    structureChanged ||
    turnTokensRef.current.lastTotal !== lastAssistantTotal ||
    turnTokensRef.current.lastId !== (lastAssistant?.id ?? '')
  ) {
    const map = new Map<string, number>()
    let previous = 0
    for (const message of messages) {
      if (message.role !== 'assistant') {continue}
      const total = message.accumulatedTokenUsage ?? 0
      if (total > 0) {
        map.set(message.id, Math.max(0, total - previous))
        previous = total
      }
    }
    turnTokensRef.current = {
      map,
      lastTotal: lastAssistantTotal,
      lastId: lastAssistant?.id ?? '',
    }
  }
  const turnTokens = turnTokensRef.current.map
  const uploadRetryMap = getUploadRetryMap(messages, streaming)
  return (
    <ScrollToBottomContext.Provider value={scrollToBottom}>
      <div className={styles.container}>
        <div ref={scrollRef} className={styles.scroll} data-ds-message-scroll="">
          <div
            ref={contentRef}
            className={styles.column}
            data-ds-selection-scope=""
          >
            {messages.map((message, index) => (
              <LazyMessage
                key={message.id}
                messageId={message.id}
                pinned={index === lastIndex}
              >
                {message.role === 'user' ? (
                  <UserMessage
                    sessionId={session.id}
                    message={message}
                    readOnly={readOnly}
                    canEdit={!readOnly || isDsSource(session.source ?? '')}
                    retryUploadId={uploadRetryMap.get(message.id) ?? null}
                    isFirst={index === 0}
                    isLast={index === lastIndex || index === lastIndex - 1}
                    busy={streaming}
                    versions={versions.get(message.id) ?? EMPTY_VERSIONS}
                    onSelectVersion={selectVersion}
                  />
                ) : (
                  <AssistantMessage
                    sessionId={session.id}
                    message={message}
                    source={session.source ?? 'local'}
                    turnTokens={turnTokens.get(message.id)}
                    readOnly={readOnly}
                    canRegenerate={canRegenerate}
                    isLast={index === lastIndex}
                    streaming={streaming && index === lastIndex}
                    busy={streaming}
                    versions={versions.get(message.id) ?? EMPTY_VERSIONS}
                    onSelectVersion={selectVersion}
                  />
                )}
              </LazyMessage>
            ))}
          </div>
        </div>
        {showScrollButton ? (
          <button
            ref={setScrollButtonRef}
            type="button"
            className={styles.scrollButton}
            aria-label={t('scrollToBottom')}
            onClick={() => {
              stickyRef.current = true
              entryPinRef.current = true
              const el = scrollRef.current
              if (el) {
                const target = Math.max(0, el.scrollHeight - el.clientHeight)
                const canSmooth = 'scrollBehavior' in document.documentElement.style
                if (canSmooth) {
                  el.scrollTo({ top: target, behavior: 'smooth' })
                } else {
                  el.scrollTop = target
                }
              }
              setShowScrollButton(false)
            }}
          >
            <IconArrowDown20 />
          </button>
        ) : null}
        <div ref={footerRef} className={styles.footer}>
          {footer}
        </div>
      </div>
    </ScrollToBottomContext.Provider>
  )
}
