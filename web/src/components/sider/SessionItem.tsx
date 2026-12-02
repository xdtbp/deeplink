import clsx from 'clsx'
import { memo, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import {
  IconCheckOutline16,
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
  undoRemoveSession,
} from '../../services/chat/store.js'
import { usePendingDelete } from '../../services/chat/pendingDelete.js'
import type { SessionSummary } from '../../services/chat/types.js'
import { IconButton } from '../base/IconButton.js'
import { Hint } from '../base/Hint.js'
import { IconUndoOutline20 } from '../base/icons-extra.js'
import { Menu } from '../base/Menu.js'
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
  // 离线删除：标题加删除线并说明原因，菜单里换成「撤销删除」
  const pendingDelete = usePendingDelete((state) => state.ids.includes(session.id))
  const pinned = session.pinned === true
  const displayTitle = session.title || t('untitledChat')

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

  return (
    <div
      className={clsx(
        styles.item,
        active && !selectionMode && styles.active,
        selectionMode && styles.selectable,
        selected && styles.selected
      )}
      data-session-id={session.id}
      onClick={() => {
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
      }}
    >
      {selectionMode ? (
        <span className={clsx(styles.check, selected && styles.checkOn)} aria-hidden>
          {selected ? <IconCheckOutline16 /> : null}
        </span>
      ) : null}
      <div className={clsx(styles.title, pendingDelete && styles.titlePending)}>
        <span className={styles.titleText}>{displayTitle}</span>
        {pendingDelete ? <Hint text={t('syncOfflinePending')} /> : null}
      </div>
      {selectionMode ? null : (
        <div className={styles.action} onClick={(event) => event.stopPropagation()}>
          <Menu
            options={[
              {
                key: 'rename',
                label: t('sessionItemMenuRenameOption'),
                icon: <IconEditOutline16 />,
                onSelect: () => setEditing(true),
              },
              {
                key: 'select',
                label: t('sessionMenuMultiSelect'),
                icon: <IconSelectAllOutline16 />,
                onSelect: () => onMultiSelect?.(session.id),
              },
              {
                key: 'pin',
                label: pinned ? t('sessionMenuUnpin') : t('sessionMenuPin'),
                icon: <IconPinOutline16 />,
                onSelect: () => toggleSessionPinned(session.id),
              },
              // 待删除的会话不提供「再删一次」，只给撤销
              pendingDelete
                ? {
                    key: 'undo-delete',
                    label: t('sessionMenuUndoDelete'),
                    icon: <IconUndoOutline20 />,
                    onSelect: () => undoRemoveSession(session.id),
                  }
                : {
                    key: 'delete',
                    label: t('delete'),
                    icon: <IconTrashOutline16 />,
                    danger: true,
                    onSelect: () => onDelete(session.id),
                  },
            ]}
          >
            {({ toggle }) => (
              <IconButton icon={<IconEllipsisOutline16 />} aria-label={t('more')} onClick={toggle} />
            )}
          </Menu>
        </div>
      )}
    </div>
  )
})
