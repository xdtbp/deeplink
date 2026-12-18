import clsx from 'clsx'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import type { Message } from '../../services/chat/types.js'
import { useDismiss } from '../base/anchored.js'
import { scrollToMessage } from '../messages/scrollControl.js'
import { getLayoutRect, getLayoutViewportSize } from '../../utils/layoutViewport.js'
import styles from './QuickJumpRail.module.css'

const userText = (message: Message): string => {
  if (message.role !== 'user') {
    return ''
  }
  const text = message.content.replace(/\s+/g, ' ').trim()
  if (text) {
    return text
  }
  return message.files.length > 0 ? '[图片/文件]' : ''
}

/**
 * 平板模式右侧快捷跳转（对齐官方网页端）：
 * 收起时只显示一列表示各条提问的小横线，当前阅读位置为蓝色长线；
 * 鼠标悬停或点击后向左侧展开提问列表，选择后跳转并收起。
 */
export const QuickJumpRail = ({ messages }: { messages: Message[] }) => {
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
  const expanded = pinned || hovered
  const close = useCallback(() => {
    setPinned(false)
    setHovered(false)
  }, [])
  useDismiss(pinned, [rootRef], () => setPinned(false))

  // 始终跟踪当前阅读位置，收起状态也能高亮对应小横线
  useEffect(() => {
    if (items.length === 0) {
      return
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
      const scroller = document.querySelector<HTMLElement>('[data-ds-message-scroll]')
      const viewport = getLayoutViewportSize()
      let boxTop = 0
      let boxHeight = viewport.height
      let scrollTop = window.scrollY
      let scrollHeight = document.documentElement.scrollHeight
      if (scroller) {
        const rect = getLayoutRect(scroller)
        boxTop = rect.top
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
        for (const item of items) {
          const element = document.querySelector<HTMLElement>(
            `[data-message-id="${CSS.escape(item.id)}"]`
          )
          if (element) {
            const top = getLayoutRect(element).top
            if (top <= threshold) {
              next = item.id
            } else {
              // 消息 DOM 顺序与列表一致，越过阈值后的条目无需继续测量
              break
            }
          }
        }
        if (!next) {
          next = items[0].id
        }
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
    const scroller = document.querySelector<HTMLElement>('[data-ds-message-scroll]')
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

  // 提问很多时保持当前高亮的小横线在可视范围内
  useEffect(() => {
    const box = ticksRef.current
    const active = box?.querySelector<HTMLElement>('[data-active="true"]')
    if (!box || !active) {
      return
    }
    const boxRect = getLayoutRect(box)
    const activeRect = getLayoutRect(active)
    if (activeRect.top < boxRect.top) {
      box.scrollTop -= boxRect.top - activeRect.top + 8
    } else if (activeRect.bottom > boxRect.bottom) {
      box.scrollTop += activeRect.bottom - boxRect.bottom + 8
    }
  }, [activeId, items.length])

  if (items.length === 0) {
    return null
  }

  const jumpTo = (id: string) => {
    setActiveId(id)
    jumpLockRef.current = { id, until: performance.now() + 900 }
    close()
    window.setTimeout(() => scrollToMessage(id), 30)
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
      <div
        className={styles.panel}
        role="menu"
        aria-label={t('sessionJumpToMessage')}
        data-tour="jump-panel"
      >
        {items.map((item) => (
          <button
            key={item.id}
            type="button"
            role="menuitem"
            aria-current={item.id === activeId ? 'true' : undefined}
            className={clsx(styles.jumpItem, item.id === activeId && styles.jumpItemActive)}
            onClick={(event) => {
              event.stopPropagation()
              jumpTo(item.id)
            }}
          >
            {item.text}
          </button>
        ))}
      </div>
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
          {items.map((item) => (
            <span
              key={item.id}
              data-active={item.id === activeId ? 'true' : undefined}
              className={clsx(styles.tick, item.id === activeId && styles.tickActive)}
            />
          ))}
        </span>
      </button>
    </div>
  )
}
