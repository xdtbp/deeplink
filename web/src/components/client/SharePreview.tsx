import { useEffect, useRef, useState, type TouchEvent as ReactTouchEvent } from 'react'
import { createPortal } from 'react-dom'
import clsx from 'clsx'
import { useTranslate } from '../../i18n/index.js'
import { useIsMobile } from '../../app/viewport.js'
import { pushBackHandler } from '../../services/backStack.js'
import { closeSharePreview, useSharePreview, type SharePreviewItem } from '../../services/client/sharePreview.js'
import { IconCloseOutline16 } from '../base/icons.js'
import { IconButton } from '../base/IconButton.js'
import styles from './SharePreview.module.css'

const CLOSE_ANIMATION = 210

/** 手机模式：类似「用量信息」的底部弹窗，初始约四分之一屏高，上拉展开预览长图 */
export const SharePreview = () => {
  const t = useTranslate()
  const isMobile = useIsMobile()
  const item = useSharePreview((state) => state.item)
  const [snapshot, setSnapshot] = useState<SharePreviewItem | null>(null)
  const [closing, setClosing] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const timer = useRef(0)
  const scrollRef = useRef<HTMLDivElement>(null)
  const dragRef = useRef<{ y: number; x: number; scrollTop: number } | null>(null)

  useEffect(() => {
    if (timer.current) {
      window.clearTimeout(timer.current)
      timer.current = 0
    }
    if (item) {
      setSnapshot(item)
      setClosing(false)
      setExpanded(false)
      return
    }
    if (!snapshot) {
      return
    }
    setClosing(true)
    timer.current = window.setTimeout(() => {
      timer.current = 0
      setClosing(false)
      setSnapshot(null)
      setExpanded(false)
    }, CLOSE_ANIMATION)
  }, [item, snapshot])

  useEffect(
    () => () => {
      if (timer.current) {
        window.clearTimeout(timer.current)
      }
    },
    []
  )

  const visible = item ?? snapshot
  const isOpen = item !== null

  useEffect(() => {
    if (!isOpen) {
      return
    }
    return pushBackHandler(() => {
      closeSharePreview()
    })
  }, [isOpen])

  if (!visible) {
    return null
  }

  const onTouchStart = (event: ReactTouchEvent<HTMLDivElement>) => {
    if (!isMobile) {
      return
    }
    const touch = event.touches[0]
    if (!touch) {
      return
    }
    dragRef.current = {
      y: touch.clientY,
      x: touch.clientX,
      scrollTop: scrollRef.current?.scrollTop ?? 0,
    }
  }

  const onTouchMove = (event: ReactTouchEvent<HTMLDivElement>) => {
    if (!isMobile) {
      return
    }
    const start = dragRef.current
    const touch = event.touches[0]
    if (!start || !touch) {
      return
    }
    const dy = touch.clientY - start.y
    const dx = touch.clientX - start.x
    if (Math.abs(dx) > Math.abs(dy)) {
      return
    }
    if (!expanded) {
      if (dy < -26) {
        dragRef.current = {
          y: touch.clientY,
          x: touch.clientX,
          scrollTop: 0,
        }
        if (scrollRef.current) {
          scrollRef.current.scrollTop = 0
        }
        setExpanded(true)
      }
      return
    }
    if (dy > 64 && (scrollRef.current?.scrollTop ?? 0) <= 0) {
      dragRef.current = {
        y: touch.clientY,
        x: touch.clientX,
        scrollTop: scrollRef.current?.scrollTop ?? 0,
      }
      setExpanded(false)
    }
  }

  const onTouchEnd = () => {
    dragRef.current = null
  }

  if (isMobile) {
    return createPortal(
      <div
        className={clsx(styles.backdrop, closing && styles.backdropClosing)}
        role="dialog"
        aria-modal="true"
        aria-label={t('shareImagePreviewTitle')}
        onClick={closeSharePreview}
      >
        <div
          className={clsx(
            styles.sheet,
            expanded && styles.sheetExpanded,
            closing && styles.sheetClosing
          )}
          data-ds-share-preview="mobile"
          onClick={(event) => event.stopPropagation()}
          onTouchStart={onTouchStart}
          onTouchMove={onTouchMove}
          onTouchEnd={onTouchEnd}
          onTouchCancel={onTouchEnd}
        >
          <div className={styles.grabber} aria-hidden />
          <div className={styles.sheetHead}>
            <div className={styles.sheetTitle}>
              <span>{t('shareImagePreviewTitle')}</span>
              {!expanded ? <span className={styles.hint}>{t('shareImagePreviewHint')}</span> : null}
            </div>
            <IconButton
              icon={<IconCloseOutline16 />}
              aria-label={t('close')}
              onClick={closeSharePreview}
            />
          </div>
          <div
            ref={scrollRef}
            className={styles.sheetContent}
            style={{ overflowY: expanded ? 'auto' : 'hidden' }}
          >
            <img
              className={styles.sheetImage}
              src={visible.url}
              alt={t('shareImagePreviewTitle')}
              draggable={false}
              decoding="async"
            />
          </div>
        </div>
      </div>,
      document.body
    )
  }

  return (
    <div
      className={clsx(styles.slot, closing && styles.slotClosing)}
      data-ds-share-preview="tablet"
      data-ds-share-preview-slot=""
    >
      <aside
        className={clsx(styles.panel, closing && styles.closing)}
        role="dialog"
        aria-label={t('shareImagePreviewTitle')}
        data-ds-share-preview-panel=""
      >
        <div className={styles.panelHeader}>
          <div className={styles.panelTitle}>{t('shareImagePreviewTitle')}</div>
          <IconButton
            icon={<IconCloseOutline16 />}
            aria-label={t('close')}
            onClick={closeSharePreview}
          />
        </div>
        <div className={styles.panelContent} onTouchMove={(event) => event.stopPropagation()}>
          <img
            className={styles.panelImage}
            src={visible.url}
            alt={t('shareImagePreviewTitle')}
            draggable={false}
            decoding="async"
          />
        </div>
      </aside>
    </div>
  )
}
