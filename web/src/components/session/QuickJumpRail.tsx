import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { clsx } from '../../utils/clsx.js'
import { translate, useTranslate } from '../../i18n/index.js'
import type { Message } from '../../services/chat/types.js'
import { useDismiss } from '../base/anchored.js'
import { scrollToMessage } from '../messages/scrollControl.js'
import { getLayoutRect, getLayoutViewportSize, getRootZoom, hasStandardZoom } from '../../utils/layoutViewport.js'
import styles from './QuickJumpRail.module.css'

const ROW_HEIGHT = 36
const OVERSCAN = 4
const FALLBACK_PANEL_HEIGHT = 420

const userText = (message: Message): string => {
  if (message.role !== 'user') {
    return ''
  }
  const text = message.content.replace(/\s+/g, ' ').trim()
  if (text) {
    return text
  }
  return message.files.length > 0 ? translate('fileOnlyPreview') : ''
}

/**
 * 平板模式右侧快捷跳转（对齐官方网页端）：
 * 收起时只显示一列表示各条提问的小横线，当前阅读位置为蓝色长线；
 * 鼠标悬停或点击后向左侧展开提问列表，选择后跳转并收起。
 */
export const QuickJumpRail = memo(function QuickJumpRail({ messages }: { messages: Message[] }) {
  const t = useTranslate()
  const items = useMemo(
    () =>
      messages
        .map((message) => ({ id: message.id, text: userText(message) }))
        .filter((item) => item.text !== ''),
    [messages]
  )
  const rootRef = useRef<HTMLDivElement>(null)
  const ticksRef = useRef<HTMLSpanElement>(null)
  const jumpLockRef = useRef<{ id: string; until: number } | null>(null)
  const [pinned, setPinned] = useState(false)
  const [hovered, setHovered] = useState(false)
  const suppressHoverRef = useRef(false)
  const [activeId, setActiveId] = useState('')
  const [panelMounted, setPanelMounted] = useState(false)
  const [panelClosing, setPanelClosing] = useState(false)
  const closeTimerRef = useRef(0)
  const panelRef = useRef<HTMLDivElement>(null)
  const scrollRafRef = useRef(0)
  const jumpTimerRef = useRef(0)
  const [panelScrollTop, setPanelScrollTop] = useState(0)
  const panelCenteredRef = useRef(false)
  const activeTickRef = useRef<HTMLElement | null>(null)
  const elementCacheRef = useRef<(HTMLElement | null)[]>([])
  const expanded = pinned || hovered
  const close = useCallback(() => {
    setPinned(false)
    setHovered(false)
  }, [])
  useDismiss(pinned, [rootRef], () => setPinned(false))

  // 面板收起时卸载提问列表：长对话下避免常驻上百个按钮参与重排/重绘，
  // 展开与收起走独立关键帧动画，不依赖已卸载节点的过渡。
  useEffect(() => {
    if (expanded) {
      if (closeTimerRef.current) {
        window.clearTimeout(closeTimerRef.current)
        closeTimerRef.current = 0
      }
      setPanelClosing(false)
      setPanelMounted(true)
      return
    }
    panelCenteredRef.current = false
    if (!panelMounted) {
      return
    }
    setPanelClosing(true)
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = 0
      setPanelMounted(false)
      setPanelClosing(false)
    }, 190)
    return () => {
      if (closeTimerRef.current) {
        window.clearTimeout(closeTimerRef.current)
        closeTimerRef.current = 0
      }
    }
  }, [expanded, panelMounted])

  useEffect(
    () => () => {
      if (closeTimerRef.current) {
        window.clearTimeout(closeTimerRef.current)
      }
      if (scrollRafRef.current) {
        window.cancelAnimationFrame(scrollRafRef.current)
      }
      if (jumpTimerRef.current) {
        window.clearTimeout(jumpTimerRef.current)
      }
    },
    []
  )

  const onPanelScroll = useCallback(() => {
    if (scrollRafRef.current) {
      return
    }
    scrollRafRef.current = window.requestAnimationFrame(() => {
      scrollRafRef.current = 0
      const el = panelRef.current
      if (!el) {
        return
      }
      setPanelScrollTop(el.scrollTop)
    })
  }, [])

  useEffect(() => {
    if (items.length > 0) {
      return
    }
    setPinned(false)
    setHovered(false)
    setPanelMounted(false)
    setPanelClosing(false)
  }, [items.length])

  // 始终跟踪当前阅读位置，收起状态也能高亮对应小横线。
  // 长对话时按 DOM 顺序二分查找（O(log n)），不再每次滚动遍历全部消息强制读取布局。
  useEffect(() => {
    if (items.length === 0) {
      return
    }
    const scroller = document.querySelector<HTMLElement>('[data-ds-message-scroll]')
    const elements: (HTMLElement | null)[] = items.map(
      (item) =>
        scroller?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(item.id)}"]`) ?? null
    )
    elementCacheRef.current = elements
    const resolveElement = (index: number): HTMLElement | null => {
      let element = elements[index]
      if (!element || !element.isConnected) {
        element =
          scroller?.querySelector<HTMLElement>(
            `[data-message-id="${CSS.escape(items[index].id)}"]`
          ) ?? null
        elements[index] = element
      }
      return element
    }
    const update = () => {
      const lock = jumpLockRef.current
      if (lock) {
        if (performance.now() < lock.until) {
          setActiveId((prev) => (prev === lock.id ? prev : lock.id))
          return
        }
        jumpLockRef.current = null
      }
      const viewport = getLayoutViewportSize()
      const zoom = getRootZoom()
      const standard = hasStandardZoom()
      const scale = zoom !== 1 && standard ? zoom : 1
      let boxTop = 0
      let boxHeight = viewport.height
      let scrollTop = window.scrollY
      let scrollHeight = document.documentElement.scrollHeight
      if (scroller) {
        const rect = scroller.getBoundingClientRect()
        boxTop = rect.top / scale
        boxHeight = scroller.clientHeight
        scrollTop = scroller.scrollTop
        scrollHeight = scroller.scrollHeight
      }
      const nearBottom = scrollHeight - scrollTop - boxHeight < 40
      let next = ''
      if (nearBottom) {
        next = items[items.length - 1].id
      } else {
        // 跳转会把目标消息居中，阈值放在视口中线稍下方，避免高亮停留在上一条
        const threshold = boxTop + boxHeight * 0.5
        let low = 0
        let high = items.length - 1
        let found = -1
        while (low <= high) {
          const mid = (low + high) >> 1
          const element = resolveElement(mid)
          if (!element) {
            // 极少数情况下消息 DOM 尚未挂载：退回从该位置向后找
            low = mid + 1
            continue
          }
          const top = element.getBoundingClientRect().top / scale
          if (top <= threshold) {
            found = mid
            low = mid + 1
          } else {
            high = mid - 1
          }
        }
        next = found >= 0 ? items[found].id : items[0].id
      }
      setActiveId((prev) => (prev === next ? prev : next))
    }
    let frame = 0
    const schedule = () => {
      if (frame) {
        return
      }
      frame = window.requestAnimationFrame(() => {
        frame = 0
        update()
      })
    }
    update()
    // 等消息 DOM 挂载后的下一帧补一次定位
    schedule()
    scroller?.addEventListener('scroll', schedule, { passive: true })
    window.addEventListener('resize', schedule)
    return () => {
      if (frame) {
        window.cancelAnimationFrame(frame)
      }
      scroller?.removeEventListener('scroll', schedule)
      window.removeEventListener('resize', schedule)
    }
  }, [items])

  // 用户主动滚动时解除跳转锁定，让指示线立即跟随
  useEffect(() => {
    const clear = () => {
      jumpLockRef.current = null
    }
    window.addEventListener('wheel', clear, { passive: true })
    window.addEventListener('touchstart', clear, { passive: true })
    window.addEventListener('keydown', clear)
    return () => {
      window.removeEventListener('wheel', clear)
      window.removeEventListener('touchstart', clear)
      window.removeEventListener('keydown', clear)
    }
  }, [])

  // 小横线只渲染一次；激活态直接改 data-active，滚动/跳转时不再重渲染上百个节点
  const tickNodes = useMemo(
    () =>
      items.map((item) => (
        <span key={item.id} className={styles.tick} data-tick-id={item.id} />
      )),
    [items]
  )

  useEffect(() => {
    const box = ticksRef.current
    if (!box) {
      return
    }
    const nextEl = activeId
      ? box.querySelector<HTMLElement>(`[data-tick-id="${CSS.escape(activeId)}"]`)
      : null
    const previous = activeTickRef.current
    if (previous && previous !== nextEl) {
      delete previous.dataset.active
    }
    if (nextEl) {
      if (nextEl.dataset.active !== 'true') {
        nextEl.dataset.active = 'true'
      }
      activeTickRef.current = nextEl
    } else {
      activeTickRef.current = null
    }
    if (!nextEl) {
      return
    }
    const boxRect = getLayoutRect(box)
    const activeRect = getLayoutRect(nextEl)
    if (activeRect.top < boxRect.top) {
      box.scrollTop -= boxRect.top - activeRect.top + 8
    } else if (activeRect.bottom > boxRect.bottom) {
      box.scrollTop += activeRect.bottom - boxRect.bottom + 8
    }
  }, [activeId, items])

  // 展开时把当前阅读位置的提问滚到面板中间，而不是每次都从第一条开始
  useLayoutEffect(() => {
    if (!expanded || !panelMounted || panelCenteredRef.current || !activeId) {
      return
    }
    const panel = panelRef.current
    if (!panel) {
      return
    }
    const index = items.findIndex((item) => item.id === activeId)
    if (index < 0) {
      return
    }
    const viewportHeight = window.innerHeight > 0 ? window.innerHeight : FALLBACK_PANEL_HEIGHT / 0.52
    const panelHeight =
      panel.clientHeight || Math.min(viewportHeight * 0.52, items.length * ROW_HEIGHT + 12)
    const scrollHeight = Math.max(panelHeight, items.length * ROW_HEIGHT + 12)
    const target = Math.max(
      0,
      Math.min(
        scrollHeight - panelHeight,
        index * ROW_HEIGHT - panelHeight / 2 + ROW_HEIGHT / 2
      )
    )
    panel.scrollTop = target
    setPanelScrollTop(target)
    panelCenteredRef.current = true
  }, [expanded, panelMounted, activeId, items])

  const jumpTo = useCallback(
    (id: string) => {
      setActiveId(id)
      jumpLockRef.current = { id, until: performance.now() + 1200 }
      close()
      if (jumpTimerRef.current) {
        window.clearTimeout(jumpTimerRef.current)
      }
      jumpTimerRef.current = window.setTimeout(() => {
        jumpTimerRef.current = 0
        scrollToMessage(id)
      }, 30)
    },
    [close]
  )

  const panelItems = useMemo(() => {
    if (!panelMounted) {
      return null
    }
    // 面板高度由 max-height: 52vh 决定，直接按视口估算，避免挂载后读 clientHeight 触发一次强制排版
    const viewportHeight = window.innerHeight > 0 ? window.innerHeight : FALLBACK_PANEL_HEIGHT / 0.52
    const height = Math.min(viewportHeight * 0.52, items.length * ROW_HEIGHT + 12)
    const start = Math.max(0, Math.floor(panelScrollTop / ROW_HEIGHT) - OVERSCAN)
    const count = Math.ceil(height / ROW_HEIGHT) + OVERSCAN * 2 + 1
    const end = Math.min(items.length, start + count)
    const nodes = []
    for (let index = start; index < end; index += 1) {
      const item = items[index]
      nodes.push(
        <button
          key={item.id}
          type="button"
          role="menuitem"
          aria-current={item.id === activeId ? 'true' : undefined}
          className={clsx(styles.jumpItem, item.id === activeId && styles.jumpItemActive)}
          style={{ transform: `translateY(${index * ROW_HEIGHT}px)` }}
          onClick={(event) => {
            event.stopPropagation()
            jumpTo(item.id)
          }}
        >
          {item.text}
        </button>
      )
    }
    return nodes
  }, [panelMounted, panelScrollTop, items, activeId, jumpTo])

  if (items.length === 0) {
    return null
  }

  return (
    <div
      ref={rootRef}
      className={clsx(styles.rail, expanded && styles.railOpen)}
      data-ds-quick-jump=""
      onPointerEnter={(event) => {
        if (event.pointerType === 'mouse' && !suppressHoverRef.current) {
          setHovered(true)
        }
      }}
      onPointerLeave={(event) => {
        if (event.pointerType === 'mouse') {
          suppressHoverRef.current = false
          setHovered(false)
        }
      }}
    >
      {panelMounted ? (
        <div
          ref={panelRef}
          className={clsx(styles.panel, panelClosing && styles.panelClosing)}
          role="menu"
          aria-label={t('sessionJumpToMessage')}
          data-tour="jump-panel"
          onScroll={onPanelScroll}
        >
          <div className={styles.panelInner} style={{ height: items.length * ROW_HEIGHT }}>
            {panelItems}
          </div>
        </div>
      ) : null}
      <button
        type="button"
        className={styles.trigger}
        aria-label={t('sessionJumpToMessage')}
        aria-expanded={expanded}
        onClick={(event) => {
          event.stopPropagation()
          if (expanded) {
            setPinned(false)
            setHovered(false)
            suppressHoverRef.current = true
          } else {
            suppressHoverRef.current = false
            setPinned(true)
          }
        }}
      >
        <span ref={ticksRef} className={styles.ticks} aria-hidden>
          {tickNodes}
        </span>
      </button>
    </div>
  )
})
