import { useEffect, useRef, useState, type HTMLAttributes, type MutableRefObject, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { clsx } from '../../utils/clsx.js'
import { useAnchoredPosition, useDelayedOpen, useDismiss } from '../base/anchored.js'
import styles from './HoverCard.module.css'

const ENTER_DELAY = 300
const LEAVE_DELAY = 100
const LONG_PRESS_DELAY = 380
const CLOSE_ANIMATION = 150
const GAP = 6

export type HoverCardTrigger = (props: {
  domRef: MutableRefObject<HTMLSpanElement | null>
  domProps: Omit<HTMLAttributes<HTMLSpanElement>, 'children' | 'className' | 'style'> | undefined
}) => ReactNode

/**
 * 悬停 300ms 后显示卡片；手机端长按 380ms 显示。
 * 打开/关闭都有动画，长按弹出后滑动页面不会自动关闭，点外部或 Esc 才收起。
 */
export const HoverCard = ({
  renderTrigger,
  children,
}: {
  renderTrigger: HoverCardTrigger
  children: ReactNode
}) => {
  const { open, cancel, setOpen } = useDelayedOpen()
  const [closing, setClosing] = useState(false)
  const closeTimer = useRef(0)
  const openTimer = useRef(0)
  const leaveTimer = useRef(0)
  const pressTimer = useRef(0)
  const pressStart = useRef({ x: 0, y: 0 })
  const suppressClick = useRef(false)

  const { anchorRef, floatingRef, position } = useAnchoredPosition<HTMLSpanElement, HTMLDivElement>(
    open || closing,
    { align: 'center', offset: GAP }
  )

  const clearClose = () => {
    if (closeTimer.current) {
      window.clearTimeout(closeTimer.current)
      closeTimer.current = 0
    }
  }
  const clearOpen = () => {
    if (openTimer.current) {
      window.clearTimeout(openTimer.current)
      openTimer.current = 0
    }
  }
  const clearLeave = () => {
    if (leaveTimer.current) {
      window.clearTimeout(leaveTimer.current)
      leaveTimer.current = 0
    }
  }
  const clearPress = () => {
    if (pressTimer.current) {
      window.clearTimeout(pressTimer.current)
      pressTimer.current = 0
    }
  }

  const openNow = () => {
    clearOpen()
    clearClose()
    clearLeave()
    setClosing(false)
    cancel()
    setOpen(true)
  }

  const close = () => {
    cancel()
    clearOpen()
    clearLeave()
    setOpen(false)
    setClosing(true)
    clearClose()
    closeTimer.current = window.setTimeout(() => {
      closeTimer.current = 0
      setClosing(false)
    }, CLOSE_ANIMATION)
  }

  useDismiss(open || closing, [anchorRef, floatingRef], close, { captureEscape: true })

  useEffect(
    () => () => {
      cancel()
      clearOpen()
      clearClose()
      clearLeave()
      clearPress()
    },
    [cancel]
  )

  return (
    <>
      {renderTrigger({
        domRef: anchorRef,
        domProps: {
          onPointerEnter: (event) => {
            if (event.pointerType !== 'mouse') {
              return
            }
            clearLeave()
            clearOpen()
            clearClose()
            setClosing(false)
            cancel()
            openTimer.current = window.setTimeout(openNow, ENTER_DELAY)
          },
          onPointerLeave: (event) => {
            if (event.pointerType !== 'mouse') {
              return
            }
            clearOpen()
            clearLeave()
            leaveTimer.current = window.setTimeout(close, LEAVE_DELAY)
          },
          onPointerDown: (event) => {
            if (event.pointerType === 'mouse') {
              return
            }
            clearPress()
            suppressClick.current = false
            pressStart.current = { x: event.clientX, y: event.clientY }
            pressTimer.current = window.setTimeout(() => {
              pressTimer.current = 0
              suppressClick.current = true
              openNow()
            }, LONG_PRESS_DELAY)
          },
          onPointerMove: (event) => {
            if (event.pointerType === 'mouse' || !pressTimer.current) {
              return
            }
            const dx = event.clientX - pressStart.current.x
            const dy = event.clientY - pressStart.current.y
            if (Math.hypot(dx, dy) > 10) {
              clearPress()
            }
          },
          onPointerUp: clearPress,
          onPointerCancel: clearPress,
          onClickCapture: (event) => {
            if (suppressClick.current) {
              suppressClick.current = false
              event.preventDefault()
              event.stopPropagation()
            }
          },
        },
      })}
      {open || closing
        ? createPortal(
            <div
              ref={floatingRef}
              className={clsx(styles.card, closing && styles.closing)}
              style={position ?? { top: 0, left: 0, visibility: 'hidden' }}
              onPointerEnter={(event) => {
                if (event.pointerType === 'mouse') {
                  clearLeave()
                }
              }}
              onPointerLeave={(event) => {
                if (event.pointerType === 'mouse') {
                  clearLeave()
                  leaveTimer.current = window.setTimeout(close, LEAVE_DELAY)
                }
              }}
            >
              {children}
            </div>,
            document.body
          )
        : null}
    </>
  )
}
