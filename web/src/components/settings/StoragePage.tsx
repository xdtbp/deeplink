import { useCallback, useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { clsx } from '../../utils/clsx.js'
import { useTranslate, type TranslationKey } from '../../i18n/index.js'
import {
  clearCachedFiles,
  clearLocalChatRecords,
  clearLocalOnlyFiles,
  estimateStorage,
  type StorageUsage,
} from '../../services/chat/db.js'
import { clearLocalChatMemory, dropLocalFilesFromMemory } from '../../services/chat/store.js'
import {
  clearNativeTempCache,
  clearNativeWebCache,
  nativeStorageSupported,
  readNativeStorage,
  type NativeStorage,
} from '../../services/nativeStorage.js'
import { clearLocalAsrModels } from '../../services/localAsr.js'
import { IconCheckOutline16 } from '../base/icons.js'
import { showToast } from '../base/toastState.js'
import { SubPage } from './RelayPages.js'
import styles from './StoragePage.module.css'

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB']

const formatBytes = (bytes: number): string => {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return '0 B'
  }
  let value = bytes
  let unit = 0
  while (value >= 1000 && unit < UNITS.length - 1) {
    value /= 1000
    unit += 1
  }
  if (unit === 0) {
    return `${Math.round(value)} B`
  }
  const digits = value >= 100 ? 1 : 2
  const text = value.toFixed(digits).replace(/\.?0+$/, '')
  return `${text} ${UNITS[unit]}`
}

type CategoryKey =
  | 'chats'
  | 'localFiles'
  | 'downloadable'
  | 'temp'
  | 'software'
  | 'models'
  | 'other'

type Category = {
  key: CategoryKey
  label: string
  hint: string
  size: number
  color: string
  cleanable: boolean
  danger?: boolean
}

const buildCategories = (
  usage: StorageUsage | null,
  native: NativeStorage | null,
  t: (key: TranslationKey, params?: Record<string, string | number>) => string
): Category[] => {
  const chats = usage?.sessions ?? 0
  const localFiles = usage?.localFiles ?? 0
  const downloadable = usage?.cachedFiles ?? 0
  const appSize = native?.appSize ?? 0
  const nativeSoftware = native ? Math.max(0, native.software - appSize) : 0
  const models = native?.asr ?? 0
  const hasSystemStats = Boolean(native && native.systemData >= 0 && native.systemCache >= 0)
  const temp = hasSystemStats && native ? native.systemCache : (native?.tempCache ?? 0)
  const other = hasSystemStats && native
    ? Math.max(0, native.systemData - nativeSoftware - models - chats - localFiles - downloadable)
    : native
      ? native.other +
        Math.max(0, native.webviewData - native.webviewCache - chats - localFiles - downloadable)
      : 0
  return [
    {
      key: 'chats',
      label: t('storageLocalChats'),
      hint: t('storageLocalChatsHint'),
      size: chats,
      color: '#4f7cff',
      cleanable: true,
      danger: true,
    },
    {
      key: 'localFiles',
      label: t('storageLocalFiles'),
      hint: t('storageLocalFilesHint'),
      size: localFiles,
      color: '#f59e0b',
      cleanable: true,
      danger: true,
    },
    {
      key: 'downloadable',
      label: t('storageDownloadableFiles'),
      hint: t('storageDownloadableFilesHint'),
      size: downloadable,
      color: '#10b981',
      cleanable: true,
    },
    {
      key: 'temp',
      label: t('storageTempCache'),
      hint: t('storageTempCacheHint'),
      size: temp,
      color: '#8b5cf6',
      cleanable: true,
    },
    {
      key: 'software',
      label: t('storageSoftwareData'),
      hint: native
        ? t('storageSoftwareDataHint', { app: formatBytes(appSize) })
        : t('storageSoftwareDataHint', { app: formatBytes(0) }),
      size: appSize + nativeSoftware,
      color: '#64748b',
      cleanable: false,
    },
    {
      key: 'models',
      label: t('storageAsrModels'),
      hint: t('storageAsrModelsHint'),
      size: models,
      color: '#ec4899',
      cleanable: true,
    },
    {
      key: 'other',
      label: t('storageOtherData'),
      hint: t('storageOtherDataHint'),
      size: other,
      color: '#94a3b8',
      cleanable: false,
    },
  ]
}

const RingChart = ({
  items,
  total,
  totalLabel,
}: {
  items: Category[]
  total: number
  totalLabel: string
}) => {
  const radius = 42
  const circumference = 2 * Math.PI * radius
  let offset = 0
  const segments = items
    .filter((item) => item.size > 0)
    .map((item) => {
      const length = total > 0 ? (item.size / total) * circumference : 0
      const segment = (
        <circle
          key={item.key}
          cx="60"
          cy="60"
          r={radius}
          fill="none"
          stroke={item.color}
          strokeWidth="14"
          strokeDasharray={`${length} ${circumference - length}`}
          strokeDashoffset={-offset}
          transform="rotate(-90 60 60)"
        />
      )
      offset += length
      return segment
    })
  return (
    <>
      <div className={styles.ringWrap}>
        <svg className={styles.ring} viewBox="0 0 120 120" aria-hidden>
          <circle cx="60" cy="60" r={radius} fill="none" stroke="var(--dsw-alias-border-l2)" strokeWidth="14" />
          {segments}
        </svg>
      </div>
      <div className={styles.totalBlock}>
        <strong>{formatBytes(total)}</strong>
        <span>{totalLabel}</span>
      </div>
    </>
  )
}

export const StoragePage = ({
  onBack,
  closing,
  zIndex,
}: {
  onBack: () => void
  closing?: boolean
  zIndex?: number
}) => {
  const t = useTranslate()
  const [usage, setUsage] = useState<StorageUsage | null>(null)
  const [native, setNative] = useState<NativeStorage | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [selected, setSelected] = useState<Set<CategoryKey>>(() => new Set())
  const [confirmOpen, setConfirmOpen] = useState(false)

  const loadDevice = useCallback(async () => {
    const [local, device] = await Promise.all([
      estimateStorage().catch(() => null),
      nativeStorageSupported() ? readNativeStorage().catch(() => null) : Promise.resolve(null),
    ])
    setUsage(local)
    setNative(device)
    setLoading(false)
    return { local, device }
  }, [])

  useEffect(() => {
    void loadDevice()
  }, [loadDevice])

  const categories = useMemo(() => buildCategories(usage, native, t), [usage, native, t])
  const total = useMemo(() => categories.reduce((sum, item) => sum + item.size, 0), [categories])
  const selectedItems = useMemo(
    () => categories.filter((item) => selected.has(item.key)),
    [categories, selected]
  )
  const selectedBytes = useMemo(
    () => selectedItems.reduce((sum, item) => sum + item.size, 0),
    [selectedItems]
  )
  const needsConfirm = selected.has('chats') || selected.has('localFiles')

  const toggle = (item: Category) => {
    if (busy || !item.cleanable) {
      return
    }
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(item.key)) {
        next.delete(item.key)
      } else {
        next.add(item.key)
      }
      return next
    })
  }

  const runClean = async () => {
    if (busy || selected.size === 0) {
      return
    }
    const keys = new Set(selected)
    setConfirmOpen(false)
    const planned = new Map(selectedItems.map((item) => [item.key, item.size]))
    let freed = 0
    setBusy(true)
    try {
      if (keys.has('chats')) {
        clearLocalChatMemory()
        await clearLocalChatRecords()
        freed += planned.get('chats') ?? 0
      }
      if (keys.has('localFiles')) {
        const result = await clearLocalOnlyFiles()
        dropLocalFilesFromMemory(result.ids)
        freed += result.bytes
      }
      if (keys.has('downloadable')) {
        const result = await clearCachedFiles()
        freed += result.bytes
      }
      if (keys.has('temp')) {
        const [web, temp] = await Promise.all([clearNativeWebCache(), clearNativeTempCache()])
        freed += (web?.freed ?? 0) + (temp?.freed ?? 0)
      }
      if (keys.has('models')) {
        const cleared = Number(clearLocalAsrModels())
        await new Promise((resolve) => window.setTimeout(resolve, 300))
        freed += cleared > 0 ? cleared : (planned.get('models') ?? 0)
      }
      await loadDevice()
      setSelected(new Set())
      showToast({
        key: 'storageCleanDone',
        params: { size: formatBytes(freed) },
      })
    } catch {
      await loadDevice().catch(() => undefined)
      showToast({ key: 'storageCleanFailed', type: 'error' })
    } finally {
      setBusy(false)
    }
  }

  const onCleanClick = () => {
    if (busy || selected.size === 0) {
      return
    }
    if (needsConfirm) {
      setConfirmOpen(true)
      return
    }
    void runClean()
  }

  return (
    <SubPage
      title={t('settingsStorageUsage')}
      onBack={onBack}
      closing={closing}
      zIndex={zIndex}
    >
      <div className={styles.page}>
        <div className={styles.chartCard}>
          <RingChart items={categories} total={total} totalLabel={t('storageTotalLabel')} />
          {native ? (
            <div className={styles.metaRow}>
              <span>
                {t('storageAppSize')} <b>{formatBytes(native.appSize)}</b>
              </span>
              <span>
                {t('storageUserData')}{' '}
                <b>
                  {formatBytes(
                    native.systemData >= 0
                      ? native.systemData
                      : Math.max(0, native.userData - native.tempCache)
                  )}
                </b>
              </span>
            </div>
          ) : null}
        </div>
        <div className={styles.list}>
          {categories.map((item) => {
            const checked = selected.has(item.key)
            const selectable = item.cleanable && !busy
            return (
              <div
                key={item.key}
                role={item.cleanable ? 'checkbox' : undefined}
                aria-checked={item.cleanable ? checked : undefined}
                aria-disabled={item.cleanable ? !selectable : undefined}
                aria-label={item.label}
                tabIndex={selectable ? 0 : -1}
                className={clsx(
                  styles.row,
                  checked && styles.rowSelected,
                  !item.cleanable && styles.rowStatic,
                  item.cleanable && !selectable && styles.rowDisabled
                )}
                onClick={() => {
                  if (item.cleanable) {
                    toggle(item)
                  }
                }}
                onKeyDown={(event) => {
                  if (!item.cleanable) {
                    return
                  }
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault()
                    toggle(item)
                  }
                }}
              >
                <span className={styles.checkSlot}>
                  {item.cleanable ? (
                    <span
                      className={clsx(
                        styles.checkbox,
                        checked && styles.checkboxChecked,
                        item.danger && checked && styles.checkboxDanger
                      )}
                    >
                      {checked ? <IconCheckOutline16 /> : null}
                    </span>
                  ) : (
                    <span className={styles.checkPlaceholder} />
                  )}
                </span>
                <span className={styles.rowInfo}>
                  <span className={styles.rowTitle}>
                    <span className={styles.dot} style={{ backgroundColor: item.color }} />
                    <span>{item.label}</span>
                    {!item.cleanable ? (
                      <span className={styles.tag}>{t('storageNotCleanable')}</span>
                    ) : null}
                  </span>
                  <span className={styles.hint}>{item.hint}</span>
                </span>
                <span className={styles.size}>
                  {loading && !usage && !native ? '…' : formatBytes(item.size)}
                </span>
              </div>
            )
          })}
        </div>
        <div className={styles.footer}>
          <div className={styles.footerInfo}>
            {selected.size > 0
              ? t('storageSelectedSummary', {
                  count: selected.size,
                  size: formatBytes(selectedBytes),
                })
              : t('storageSelectHint')}
          </div>
          <button
            type="button"
            className={styles.cleanButton}
            disabled={busy || selected.size === 0}
            onClick={onCleanClick}
          >
            {busy ? t('storageCleaning') : t('storageCleanSelected')}
          </button>
        </div>
      </div>
      {confirmOpen
        ? createPortal(
            <div
              className={styles.confirmMask}
              onClick={() => {
                if (!busy) {
                  setConfirmOpen(false)
                }
              }}
            >
              <div
                className={styles.confirmDialog}
                role="dialog"
                aria-modal="true"
                aria-label={t('storageConfirmCleanTitle')}
                onClick={(event) => event.stopPropagation()}
              >
                <div className={styles.confirmTitle}>{t('storageConfirmCleanTitle')}</div>
                <div className={styles.confirmDesc}>{t('storageConfirmCleanDesc')}</div>
                <div className={styles.confirmActions}>
                  <button
                    type="button"
                    className={styles.confirmCancel}
                    disabled={busy}
                    onClick={() => setConfirmOpen(false)}
                  >
                    {t('storageConfirmCancel')}
                  </button>
                  <button
                    type="button"
                    className={styles.confirmDanger}
                    disabled={busy}
                    onClick={() => void runClean()}
                  >
                    {t('storageConfirmClean')}
                  </button>
                </div>
              </div>
            </div>,
            document.body
          )
        : null}
    </SubPage>
  )
}
