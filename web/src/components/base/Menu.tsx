import { clsx } from '../../utils/clsx.js'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useAnchoredPosition, useDismiss } from './anchored.js'
import styles from './Menu.module.css'

export type MenuOption = {
  key: string
  label: string
  icon?: ReactNode
  danger?: boolean
  onSelect: () => void
}

/** 点击触发，向下展开；点外部或 Esc 关闭，关闭时保留 140ms 收起动画 */
export const Menu = ({
  options,
  children,
}: {
  options: MenuOption[]
  children: (props: { open: boolean; toggle: () => void }) => ReactNode
}) => {
  const [open, setOpen] = useState(false)
  const [closing, setClosing] = useState(false)
  const timer = useRef<number | null>(null)
  const clearTimer = () => {
    if (timer.current !== null) {
      window.clearTimeout(timer.current)
      timer.current = null
    }
  }
  const close = useCallback(() => {
    setOpen(false)
    setClosing(true)
    clearTimer()
    timer.current = window.setTimeout(() => {
      timer.current = null
      setClosing(false)
    }, 140)
  }, [])
  useEffect(() => () => clearTimer(), [])
  // 左侧对齐并再左移 5px，让菜单文字与触发元素图标对齐
  const { anchorRef, floatingRef, position } = useAnchoredPosition<HTMLSpanElement, HTMLDivElement>(
    open || closing,
    { align: 'start', alignOffset: -5, offset: 4 }
  )
  useDismiss(open, [anchorRef, floatingRef], close, { captureEscape: true })

  const toggle = () => {
    if (open) {
      close()
      return
    }
    clearTimer()
    setClosing(false)
    setOpen(true)
  }

  return (
    <>
      <span ref={anchorRef} className={styles.anchor}>
        {children({ open, toggle })}
      </span>
      {open || closing
        ? createPortal(
            <div
              ref={floatingRef}
              className={clsx(styles.menu, closing && styles.closing)}
              data-ds-menu=""
              style={position ?? undefined}
              role="menu"
            >
              {options.map((option) => (
                <div
                  key={option.key}
                  role="menuitem"
                  className={clsx(styles.option, option.danger && styles.danger)}
                  onClick={() => {
                    close()
                    option.onSelect()
                  }}
                >
                  {option.icon ? <span className={styles.icon}>{option.icon}</span> : null}
                  {option.label}
                </div>
              ))}
            </div>,
            document.body
          )
        : null}
    </>
  )
}
