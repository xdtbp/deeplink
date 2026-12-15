import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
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
const getUploadRetryId = (messages: Message[], streaming: boolean) => {
  const last = messages.at(-1)
  return !streaming &&
    last?.role === 'assistant' &&
    last.status === 'error' &&
    last.error?.kind === 'upload' &&
    last.error.retryable
    ? last.id
    : null
}
import styles from './MessageList.module.css'

/** 距底部小于该值时视为在底部，流式内容增长时跟随 */
const STICKY_THRESHOLD = 40
/** 每帧追赶剩余距离的比例：越大越紧跟，越小越柔和 */
const FOLLOW_RATE = 0.32
const EMPTY_VERSIONS: MessageVersions = { ids: [], index: -1 }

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
  const [footerHeight, setFooterHeight] = useState(0)
  const stickyRef = useRef(true)
  const scrollTopRef = useRef(0)
  const jumpSeqRef = useRef(0)
  const restoreScrollRef = useRef<{ messageId: string; top: number } | null>(null)
  const messages = getVisibleMessages(session)
  // 会话没带 source 时回落到当前源，避免「source 为空 → 按钮整块消失」；
  // 三种来源都支持重新生成，具体走哪条通道由 store.regenerateAnswer 决定
  const activeSource = useSources((state) => state.activeSource)
  const canRegenerate = !readOnly || canRegenerateSource(session.source || activeSource)
  const [showScrollButton, setShowScrollButton] = useState(false)
  // 版本表只在「消息结构」变化时重建：流式正文更新只是内容变化，
  // 用 ref 缓存结果，避免每个 token 都多渲染一轮（长回答时尤其明显）。
  const versionsRef = useRef<ReadonlyMap<string, MessageVersions>>(new Map())
  const versionKeyRef = useRef('')
  const versionKey = messages.map((message) => message.id).join('|')
  if (versionKeyRef.current !== versionKey) {
    versionsRef.current = buildMessageVersions(session, versionsRef.current)
    versionKeyRef.current = versionKey
  }
  const versions = versionsRef.current
  const lastMessageId = messages.at(-1)?.id
  // 跟随动画的帧句柄与「正在自动滚动」标记：自动滚动期间的 scroll 事件不参与
  // 是否贴底的计算，否则追不上内容增长时会被误判成用户上滑而中断跟随。
  const rafRef = useRef(0)
  const animatingRef = useRef(false)
  /** 生成结束后的短暂窗口内仍然直接贴底：官方回源替换正文会再次改变高度 */
  const pinUntilRef = useRef(0)
  const previousSessionRef = useRef<string | null>(null)
  const streamingRef = useRef(streaming)
  streamingRef.current = streaming

  const stopFollow = useCallback(() => {
    if (rafRef.current) {
      cancelAnimationFrame(rafRef.current)
      rafRef.current = 0
    }
    animatingRef.current = false
  }, [])

  const jumpToBottom = useCallback(() => {
    const el = scrollRef.current
    if (!el) {
      return
    }
    stopFollow()
    el.scrollTop = el.scrollHeight
    scrollTopRef.current = el.scrollTop
  }, [stopFollow])

  /**
   * 平滑滚到指定消息并居中。关键：先退出底部跟随并停掉跟随动画，
   * 否则长距离跳转会被 ResizeObserver 触发的 scrollToBottom 拽回底部，
   * 表现为「点靠前的菜单项没反应」。
   */
  const jumpToMessage = useCallback(
    (messageId: string) => {
      const seq = jumpSeqRef.current + 1
      jumpSeqRef.current = seq
      const attempt = (tries: number) => {
        if (jumpSeqRef.current !== seq) {
          return
        }
        const el = scrollRef.current
        if (!el) {
          if (tries < 8) {
            window.setTimeout(() => attempt(tries + 1), 80)
          }
          return
        }
        stopFollow()
        stickyRef.current = false
        const target = el.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(messageId)}"]`)
        if (!target) {
          // 消息还没渲染/布局完：短重试，避免偶发点击菜单没反应
          if (tries < 8) {
            window.setTimeout(() => attempt(tries + 1), 80)
          }
          return
        }
        const top = el.scrollTop + target.getBoundingClientRect().top - el.getBoundingClientRect().top - (el.clientHeight - target.offsetHeight) / 2
        el.scrollTo({ top: Math.max(0, top), behavior: 'smooth' })
        scrollTopRef.current = el.scrollTop
        setShowScrollButton(true)
      }
      attempt(0)
    },
    [stopFollow]
  )

  /**
   * 平滑跟随底部：每帧追剩余距离的一部分，而不是每次更新都直接赋值。
   * 流式输出时内容每几十毫秒就长高一次，直接赋值会表现为「一卡一卡往下刷」。
   */
  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current
    if (!el || !stickyRef.current || rafRef.current) {
      return
    }
    animatingRef.current = true
    const step = () => {
      const node = scrollRef.current
      if (!node || !stickyRef.current) {
        rafRef.current = 0
        animatingRef.current = false
        return
      }
      const target = node.scrollHeight - node.clientHeight
      const delta = target - node.scrollTop
      if (delta <= 0.5) {
        node.scrollTop = target
        scrollTopRef.current = node.scrollTop
        rafRef.current = 0
        animatingRef.current = false
        return
      }
      // 生成中或刚结束的一小段时间内直接钉在底部：内容每长一行就顶上去，
      // 官方回源/公式二次渲染造成的高度变化也不会触发缓动“抽搐”。
      if (streamingRef.current || performance.now() < pinUntilRef.current) {
        node.scrollTop = target
        scrollTopRef.current = node.scrollTop
        rafRef.current = 0
        animatingRef.current = false
        return
      }
      node.scrollTop += Math.max(1.2, delta * FOLLOW_RATE)
      scrollTopRef.current = node.scrollTop
      rafRef.current = requestAnimationFrame(step)
    }
    rafRef.current = requestAnimationFrame(step)
  }, [])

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

  // 聊天框高度变化时同步「滚动到底部」按钮的位置，避免与输入框重叠
  useLayoutEffect(() => {
    const footer = footerRef.current
    if (!footer) {
      return
    }
    const update = () => setFooterHeight(footer.offsetHeight)
    update()
    const observer = new ResizeObserver(update)
    observer.observe(footer)
    return () => observer.disconnect()
  }, [])

  // 切换版本后将选择器留在原位置，避免回答长短变化导致操作区跳出视口。
  useLayoutEffect(() => {
    const anchor = restoreScrollRef.current
    const scroll = scrollRef.current
    if (anchor && scroll) {
      const switcher = scroll.querySelector<HTMLElement>(
        `[data-message-version="${CSS.escape(anchor.messageId)}"]`
      )
      if (switcher) {
        scroll.scrollTop += switcher.getBoundingClientRect().top - anchor.top
      }
      restoreScrollRef.current = null
      previousSessionRef.current = session.id
      return
    }
    const switched = previousSessionRef.current !== session.id
    previousSessionRef.current = session.id
    if (switched) {
      stickyRef.current = true
      // 只有切换会话才直接贴底；同一会话新增/替换消息交给平滑跟随，
      // 否则 DS 回源替换消息 id 时会把界面生硬地拽到底部。
      jumpToBottom()
    }
    // 同一会话内不再按 lastMessageId 主动滚动：消息替换/重新生成会让内容先变短，
    // 手动贴底会表现为界面向上“抽搐”；真正的增长由 ResizeObserver 跟随。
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
  }, [streaming, stopFollow])

  const selectVersion = useCallback(
    (messageId: string, anchorTop: number) => {
      if (streaming) {
        return
      }
      restoreScrollRef.current = { messageId, top: anchorTop }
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
    const onScroll = () => {
      scrollTopRef.current = el.scrollTop
      // 自动跟随本身也会触发 scroll，这不代表用户离开底部
      if (animatingRef.current) {
        return
      }
      const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < STICKY_THRESHOLD
      // 只以「是否接近底部」为准：用户上滑后立刻停止跟随。
      // 不再用方向判断，避免流式内容持续增高时反复把视图拽回底部（表现为抽搐）。
      stickyRef.current = nearBottom
      setShowScrollButton(!nearBottom)
    }
    // 手指按下/滚轮滚动即视为用户接管：流式期间立即停止贴底，
    // 否则每帧新增内容都会把视图拉回底部，用户根本划不上去看清楚。
    const pauseFollow = () => {
      const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < STICKY_THRESHOLD
      if (!nearBottom || streamingRef.current) {
        stickyRef.current = false
        if (streamingRef.current) {
          setShowScrollButton(true)
        }
      }
      // 用户接管滚动：立即停下跟随动画，别和手指抢
      stopFollow()
    }
    const onTouchStart = () => {
      pauseFollow()
    }
    const onWheel = (event: WheelEvent) => {
      const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < STICKY_THRESHOLD
      if (!nearBottom || event.deltaY < 0) {
        stickyRef.current = false
      }
      stopFollow()
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    el.addEventListener('touchstart', onTouchStart, { passive: true })
    el.addEventListener('wheel', onWheel, { passive: true })
    return () => {
      el.removeEventListener('scroll', onScroll)
      el.removeEventListener('touchstart', onTouchStart)
      el.removeEventListener('wheel', onWheel)
    }
  }, [isMobile, scrollToBottom, stopFollow])

  useEffect(() => stopFollow, [stopFollow])

  // 把跳转实现注册给顶栏调用（兄弟节点，走模块单例而非 context）
  useEffect(() => {
    registerJumpToMessage(jumpToMessage)
    return () => registerJumpToMessage(null)
  }, [jumpToMessage])

  const lastIndex = messages.length - 1
  const turnTokens = new Map<string, number>()
  {
    let previous = 0
    for (const message of messages) {
      if (message.role !== 'assistant') continue
      const total = message.accumulatedTokenUsage ?? 0
      if (total > 0) {
        turnTokens.set(message.id, Math.max(0, total - previous))
        previous = total
      }
    }
  }
  const uploadRetryId = getUploadRetryId(messages, streaming)
  return (
    <ScrollToBottomContext.Provider value={scrollToBottom}>
      <div ref={isMobile ? undefined : scrollRef} className={styles.container}>
        <div ref={isMobile ? scrollRef : undefined} className={styles.scroll}>
          <div ref={contentRef} className={styles.column} data-ds-selection-scope="">
            {messages.map((message, index) =>
              message.role === 'user' ? (
                <UserMessage
                  key={message.id}
                  sessionId={session.id}
                  message={message}
                  readOnly={readOnly}
                  canEdit={!readOnly || isDsSource(session.source ?? '')}
                  retryUploadId={uploadRetryId}
                  isFirst={index === 0}
                  isLast={index === lastIndex || index === lastIndex - 1}
                  busy={streaming}
                  versions={versions.get(message.id) ?? EMPTY_VERSIONS}
                  onSelectVersion={selectVersion}
                />
              ) : (
                <AssistantMessage
                  key={message.id}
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
              )
            )}
          </div>
        </div>
        {showScrollButton ? (
          <button
            type="button"
            className={styles.scrollButton}
            aria-label={t('scrollToBottom')}
            style={{ bottom: footerHeight + 16 }}
            onClick={() => {
              stickyRef.current = true
              const el = scrollRef.current
              if (el) {
                el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
              }
              setShowScrollButton(false)
            }}
          >
            <IconArrowDown20 />
          </button>
        ) : null}
        <div ref={footerRef}>{footer}</div>
      </div>
    </ScrollToBottomContext.Provider>
  )
}
