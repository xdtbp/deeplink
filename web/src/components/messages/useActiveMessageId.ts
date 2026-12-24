import { useEffect, useState } from 'react'
import { getLayoutViewportSize, getRootZoom, hasStandardZoom } from '../../utils/layoutViewport.js'

type Item = { id: string }

const findScroller = () => document.querySelector<HTMLElement>('[data-ds-message-scroll]')

const findActiveId = (
  items: Item[],
  scroller: HTMLElement | null,
  lookup: (index: number) => HTMLElement | null
): string => {
  const viewport = getLayoutViewportSize()
  const zoom = getRootZoom()
  const scale = zoom !== 1 && hasStandardZoom() ? zoom : 1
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
  if (scrollHeight - scrollTop - boxHeight < 40) {
    return items[items.length - 1].id
  }
  const threshold = boxTop + boxHeight * 0.5
  let low = 0
  let high = items.length - 1
  let found = -1
  while (low <= high) {
    const mid = (low + high) >> 1
    const element = lookup(mid)
    if (!element) {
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
  return found >= 0 ? items[found].id : items[0].id
}

/** 立即按当前滚动位置取一次激活提问，不保留监听；用于展开跳转面板前定位 */
export const resolveActiveMessageId = (items: Item[]): string => {
  if (items.length === 0) {
    return ''
  }
  const scroller = findScroller()
  const elements: (HTMLElement | null)[] = []
  return findActiveId(items, scroller, (index) => {
    if (index in elements) {
      return elements[index]
    }
    const element =
      scroller?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(items[index].id)}"]`) ??
      null
    elements[index] = element
    return element
  })
}

/**
 * 根据消息列表当前滚动位置找出处于阅读中的那条提问：
 * 视口底部附近取最后一条，否则取视口中线之前最近的一条。
 */
export const useActiveMessageId = (items: Item[], enabled = true): string => {
  const [activeId, setActiveId] = useState('')

  useEffect(() => {
    if (!enabled) {
      setActiveId('')
      return
    }
    if (items.length === 0) {
      setActiveId('')
      return
    }
    const scroller = findScroller()
    const elements: (HTMLElement | null)[] = items.map(
      (item) =>
        scroller?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(item.id)}"]`) ?? null
    )
    const lookup = (index: number): HTMLElement | null => {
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
      const next = findActiveId(items, scroller, lookup)
      setActiveId((previous) => (previous === next ? previous : next))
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
  }, [items, enabled])

  return activeId
}
