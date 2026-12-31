import { clsx } from '../../utils/clsx.js'
import { memo, useRef, useState, type PointerEvent } from 'react'
import { useTranslate } from '../../i18n/index.js'
import {
  IconBrowseOutline16,
  IconCheckOutline16,
  IconCopyOutline16,
  IconEditOutline16,
  IconEllipsisOutline16,
  IconPinOutline16,
  IconSelectAllOutline16,
  IconTrashOutline16,
} from '../base/icons.js'
import {
  renameSession,
  selectSession,
  toggleSessionPinned,
} from '../../services/chat/store.js'
import type { SessionSummary } from '../../services/chat/types.js'
import { useClientUi } from '../../services/client/ui.js'
import { isNativeDsSource } from '../../services/client/dsWeb.js'
import { IconButton } from '../base/IconButton.js'
import { Menu, type MenuOption } from '../base/Menu.js'
import { closeMobileSider } from './mobileSiderState.js'
import { useTouchClick } from '../../utils/useTouchClick.js'
import styles from './SessionItem.module.css'

export const SessionItem = memo(function SessionItem({
  session,
  active,
  selectionMode = false,
  selected = false,
  onDelete,
  onToggleSelect,
  onMultiSelect,
  onSelect,
}: {
  session: SessionSummary
  active: boolean
  selectionMode?: boolean
  selected?: boolean
  onDelete: (id: string) => void
  onToggleSelect?: (id: string) => void
  onMultiSelect?: (id: string) => void
  onSelect?: (id: string) => void
}) {
  const t = useTranslate()
  const [editing, setEditing] = useState(false)
  const actionToggleRef = useRef<() => void>(() => {})
  const actionTap = useTouchClick<HTMLButtonElement>(() => actionToggleRef.current())
  // 真机触摸时若焦点切换/键盘收起吞掉 click，抬手兜底直接进入会话；
  // 移动超过阈值视为滚动或下拉刷新，不触发；鼠标仍走原生 click。
  const tapStartRef = useRef<{ x: number; y: number; id: number } | null>(null)
  const pointerActivatedAtRef = useRef(0)
  const pinned = session.pinned === true
  const displayTitle = session.title || t('untitledChat')
  const source = session.source ?? 'local'

  if (editing) {
    const finish = (title: string) => {
      setEditing(false)
      if (title.trim() && title.trim() !== displayTitle) {
        renameSession(session.id, title.trim())
      }
    }
    return (
      <input
        className={styles.renameInput}
        defaultValue={displayTitle}
        autoFocus
        onFocus={(event) => event.target.select()}
        onBlur={(event) => finish(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
            finish(event.currentTarget.value)
          } else if (event.key === 'Escape') {
            setEditing(false)
          }
        }}
      />
    )
  }

  /** 统一的「详情 / 复制」入口：浮层由 App 挂载，这里只负责打开 */
  const openMeta = () => {
    useClientUi.getState().openMeta({ source, id: session.id, title: displayTitle })
  }
  const openTransfer = () => {
    useClientUi.getState().openTransfer({
      source,
      sessionIds: [session.id],
      title: displayTitle,
    })
  }

  // 本地 DS 网页账号：官方接口直读正文后写入本地，单条与整库拉取都可用
  const nativeDs = isNativeDsSource(source)

  const options: MenuOption[] = []
  options.push({
    key: 'rename',
    label: t('sessionItemMenuRenameOption'),
    icon: <IconEditOutline16 />,
    onSelect: () => setEditing(true),
  })
  options.push({
    key: 'select',
    label: t('sessionMenuMultiSelect'),
    icon: <IconSelectAllOutline16 />,
    onSelect: () => onMultiSelect?.(session.id),
  })
  if (!selectionMode) {
    options.push({
      key: 'pin',
      label: pinned ? t('sessionMenuUnpin') : t('sessionMenuPin'),
      icon: <IconPinOutline16 />,
      onSelect: () => toggleSessionPinned(session.id),
    })
  }
  if (!nativeDs) {
    options.push({
      key: 'details',
      label: t('sessionMenuDetails'),
      icon: <IconBrowseOutline16 />,
      onSelect: openMeta,
    })
  }
  options.push({
    key: 'transfer',
    label: t('sessionMenuTransfer'),
    icon: <IconCopyOutline16 />,
    onSelect: openTransfer,
  })
  options.push({
    key: 'delete',
    label: t('delete'),
    icon: <IconTrashOutline16 />,
    danger: true,
    onSelect: () => onDelete(session.id),
  })

  const openResult = () => {
    if (document.querySelector('[data-ds-menu]')) {
      return
    }
    if (selectionMode) {
      onToggleSelect?.(session.id)
      return
    }
    if (onSelect) {
      onSelect(session.id)
      return
    }
    selectSession(session.id)
    closeMobileSider()
  }

  const isActionTarget = (target: EventTarget | null) =>
    target instanceof Element && target.closest('button, [role="button"]') !== null
  const onItemPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'mouse' || isActionTarget(event.target)) {
      tapStartRef.current = null
      return
    }
    tapStartRef.current = { x: event.clientX, y: event.clientY, id: event.pointerId }
  }
  const onItemPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    const start = tapStartRef.current
    tapStartRef.current = null
    if (!start || start.id !== event.pointerId || isActionTarget(event.target)) {
      return
    }
    const dx = event.clientX - start.x
    const dy = event.clientY - start.y
    if (dx * dx + dy * dy > 144) {
      return
    }
    pointerActivatedAtRef.current = Date.now()
    openResult()
  }
  const onItemClick = (event: { stopPropagation: () => void }) => {
    event.stopPropagation()
    if (Date.now() - pointerActivatedAtRef.current < 700) {
      pointerActivatedAtRef.current = 0
      return
    }
    openResult()
  }

  return (
    <div
      className={clsx(
        styles.item,
        active && !selectionMode && styles.active,
        selectionMode && styles.selectable,
        selected && styles.selected
      )}
      data-session-id={session.id}
      onPointerDown={onItemPointerDown}
      onPointerUp={onItemPointerUp}
      onPointerCancel={() => {
        tapStartRef.current = null
      }}
      onClick={onItemClick}
    >
      {selectionMode ? (
        <span className={clsx(styles.check, selected && styles.checkOn)} aria-hidden>
          {selected ? <IconCheckOutline16 /> : null}
        </span>
      ) : null}
      <div className={styles.title}>
        <span className={styles.titleWrap}>
          <span className={styles.titleText}>{displayTitle}</span>
        </span>
      </div>
      {selectionMode ? null : (
        <div className={styles.action} onClick={(event) => event.stopPropagation()}>
          <Menu options={options}>
            {({ toggle }) => {
              actionToggleRef.current = toggle
              return (
                <IconButton
                  icon={<IconEllipsisOutline16 />}
                  aria-label={t('more')}
                  {...actionTap}
                />
              )
            }}
          </Menu>
        </div>
      )}
    </div>
  )
})