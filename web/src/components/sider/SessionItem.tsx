import clsx from 'clsx'
import { memo, useState } from 'react'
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
  options.push({
    key: 'pin',
    label: pinned ? t('sessionMenuUnpin') : t('sessionMenuPin'),
    icon: <IconPinOutline16 />,
    onSelect: () => toggleSessionPinned(session.id),
  })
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

  return (
    <div
      className={clsx(
        styles.item,
        active && !selectionMode && styles.active,
        selectionMode && styles.selectable,
        selected && styles.selected
      )}
      data-session-id={session.id}
      onClick={openResult}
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
            {({ toggle }) => (
              <IconButton icon={<IconEllipsisOutline16 />} aria-label={t('more')} onClick={toggle} />
            )}
          </Menu>
        </div>
      )}
    </div>
  )
})