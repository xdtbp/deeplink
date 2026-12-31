import { clsx } from '../../utils/clsx.js'
import { useEffect, useId, useRef, useState, type HTMLAttributes, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useTranslate } from '../../i18n/index.js'
import { IconCloseOutline16 } from './icons.js'
import { IconButton } from './IconButton.js'
import styles from './Modal.module.css'

/** 当前打开的弹窗，后打开的在末尾；叠放时 Esc 只关闭最上层 */
const openModals: object[] = []
const backModals: { close: () => void }[] = []

/** 关闭最上层可被系统返回键关闭的弹窗（设置主弹窗由 App 自己处理层级） */
export const closeTopModal = (): boolean => {
  const top = backModals.at(-1)
  if (!top) {
    return false
  }
  top.close()
  return true
}

/** 遮罩 + 居中卡片，Esc / 点遮罩关闭 */
export const Modal = ({
  title,
  children,
  footer,
  closable = false,
  className,
  mainClassName,
  mainProps,
  noSelect = false,
  backClose = true,
  dismissible = true,
  onClose,
}: {
  title: ReactNode
  children?: ReactNode
  footer?: ReactNode
  /** 标题栏右侧显示关闭按钮 */
  closable?: boolean
  className?: string
  /** 内容区的 class */
  mainClassName?: string
  /** 内容区的额外属性（触摸手势等） */
  mainProps?: HTMLAttributes<HTMLDivElement>
  /** 整个弹窗禁止框选文本（输入控件由全局样式放行） */
  noSelect?: boolean
  /** 是否由弹窗自己消费系统返回键；设置主弹窗由 App 统一处理 */
  backClose?: boolean
  /** 是否允许通过遮罩、Esc、返回键关闭（弹窗内部可传 false 防误关） */
  dismissible?: boolean
  onClose: () => void
}) => {
  const t = useTranslate()
  const titleId = useId()
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  // 关闭时先播退场动画，动画结束再真正卸载
  const [closing, setClosing] = useState(false)
  const closeTimer = useRef<number | undefined>(undefined)
  const dismissibleRef = useRef(dismissible)
  dismissibleRef.current = dismissible
  const requestCloseRef = useRef(() => {})
  requestCloseRef.current = () => {
    if (closing || !dismissibleRef.current) {
      return
    }
    setClosing(true)
    closeTimer.current = window.setTimeout(() => onCloseRef.current(), 200)
  }
  useEffect(
    () => () => {
      if (closeTimer.current !== undefined) {
        window.clearTimeout(closeTimer.current)
      }
    },
    []
  )
  useEffect(() => {
    if (!backClose) {
      return
    }
    const entry = { close: () => requestCloseRef.current() }
    backModals.push(entry)
    return () => {
      const index = backModals.indexOf(entry)
      if (index >= 0) {
        backModals.splice(index, 1)
      }
    }
  }, [backClose])
  useEffect(() => {
    const token = {}
    openModals.push(token)
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && openModals.at(-1) === token) {
        requestCloseRef.current()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      openModals.splice(openModals.indexOf(token), 1)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [])

  return createPortal(
    <div
      className={styles.overlay}
      data-ds-modal-overlay=""
      data-closing={closing ? '' : undefined}
      onMouseDown={(event) => event.target === event.currentTarget && requestCloseRef.current()}
    >
      <div
        className={clsx(styles.content, className)}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-closing={closing ? '' : undefined}
        data-ds-no-select={noSelect ? '' : undefined}
      >
        <div className={styles.header}>
          <div id={titleId} className={styles.title}>
            {title}
          </div>
          {closable ? (
            <IconButton
              className={styles.close}
              tone="primary"
              icon={<IconCloseOutline16 />}
              aria-label={t('close')}
              onClick={() => requestCloseRef.current()}
            />
          ) : null}
        </div>
        {children ? <div className={clsx(styles.main, mainClassName)} {...mainProps}>{children}</div> : null}
        {footer ? <div className={styles.footer}>{footer}</div> : null}
      </div>
    </div>,
    document.body
  )
}
