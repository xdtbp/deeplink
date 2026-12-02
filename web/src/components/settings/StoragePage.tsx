import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslate, type TranslationKey } from '../../i18n/index.js'
import {
  clearCachedFiles,
  clearLocalChatData,
  estimateStorage,
  type StorageUsage,
} from '../../services/chat/db.js'
import { useChatStore } from '../../services/chat/store.js'
import { syncServer } from '../../services/relay.js'
import {
  fetchServerStorage,
  type ServerStorage,
  type StorageFetchErrorCode,
} from '../../services/relayStorage.js'
import { showToast } from '../base/toastState.js'
import { SubPage } from './RelayPages.js'
import styles from './Settings.module.css'

const UNITS = ['B', 'KB', 'MB', 'GB']

const formatBytes = (bytes: number): string => {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return '0 MB'
  }
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024
    unit += 1
  }
  // 小于 1MB 也按 MB 显示，避免出现「0.3 MB」这种模糊读数
  if (unit < 2) {
    value = bytes / 1024 / 1024
    unit = 2
  }
  return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${UNITS[unit]}`
}

type ServerState =
  | { status: 'loading' }
  | { status: 'ok'; data: ServerStorage }
  | { status: 'error'; code: StorageFetchErrorCode }

const errorKeys: Record<StorageFetchErrorCode, TranslationKey> = {
  'no-server': 'storageServerOffline',
  unsupported: 'storageRuleUnsupported',
  version: 'storageRuleMismatch',
  http: 'storageRuleError',
  network: 'storageServerOffline',
}

/** 环形图：本地 / 服务器 / 缓存 占比 */
const Bar = ({ ratio, tone }: { ratio: number; tone: 'brand' | 'server' | 'cache' }) => (
  <div className={styles.storageBar}>
    <span
      className={`${styles.storageBarFill} ${styles[`storageBar_${tone}`]}`}
      style={{ width: `${Math.max(2, Math.min(100, ratio * 100))}%` }}
    />
  </div>
)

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
  const [server, setServer] = useState<ServerState>({ status: 'loading' })
  const [busy, setBusy] = useState<'cache' | 'local' | null>(null)
  const confirmRef = useRef<{ kind: 'cache' | 'local' | null; timer: number | null }>({
    kind: null,
    timer: null,
  })
  const [confirming, setConfirming] = useState<'cache' | 'local' | null>(null)

  const refresh = useCallback(async () => {
    const local = await estimateStorage()
    setUsage(local)
    try {
      const data = await fetchServerStorage(syncServer())
      setServer({ status: 'ok', data })
    } catch (error) {
      const code =
        error && typeof error === 'object' && 'code' in error
          ? (error as { code: StorageFetchErrorCode }).code
          : 'network'
      setServer({ status: 'error', code: code ?? 'network' })
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  // 附件单独一档：本地独有的原件 + 从服务器拉下来的副本都算「附件」
  const localBytes = usage?.sessions ?? 0
  const attachBytes = usage ? usage.localFiles + usage.cachedFiles : 0
  const serverBytes = server.status === 'ok' ? server.data.totalLive : 0
  const total = localBytes + attachBytes + serverBytes
  const max = Math.max(localBytes, serverBytes, attachBytes, 1)
  const serverValue = (value: string): string =>
    server.status === 'loading' ? '…' : server.status === 'error' ? t(errorKeys[server.code]) : value

  /** 危险操作要连点两次：第一次变成「再点一次确认」，3 秒后自动复原 */
  const armConfirm = (kind: 'cache' | 'local') => {
    if (confirmRef.current.timer) {
      window.clearTimeout(confirmRef.current.timer)
    }
    confirmRef.current.kind = kind
    setConfirming(kind)
    confirmRef.current.timer = window.setTimeout(() => {
      confirmRef.current.kind = null
      setConfirming(null)
    }, 3000)
  }

  const clearCache = async () => {
    if (confirmRef.current.kind !== 'cache') {
      armConfirm('cache')
      return
    }
    setConfirming(null)
    confirmRef.current.kind = null
    if (attachBytes === 0) {
      showToast({ key: 'storageCacheEmpty' })
      return
    }
    setBusy('cache')
    try {
      const result = await clearCachedFiles()
      await refresh()
      showToast({ key: 'storageClearCacheDone', params: { size: formatBytes(result.bytes) } })
    } finally {
      setBusy(null)
    }
  }

  const clearLocal = async () => {
    if (confirmRef.current.kind !== 'local') {
      armConfirm('local')
      return
    }
    setConfirming(null)
    confirmRef.current.kind = null
    setBusy('local')
    try {
      await clearLocalChatData()
      useChatStore.setState({ sessions: [], sessionCache: {}, activeId: null })
      await refresh()
      showToast({ key: 'storageClearLocalDone' })
    } finally {
      setBusy(null)
    }
  }

  return (
    <SubPage title={t('settingsStorageUsage')} onBack={onBack} closing={closing} zIndex={zIndex}>
      <div className={styles.subPageList}>
        <div className={styles.storageOverview}>
          <div className={styles.storageDial}>
            <svg viewBox="0 0 100 100" aria-hidden>
              <circle cx="50" cy="50" r="42" className={styles.storageDialTrack} />
              <circle
                cx="50"
                cy="50"
                r="42"
                className={styles.storageDialServer}
                strokeDasharray={`${(serverBytes / Math.max(total, 1)) * 264} 264`}
                strokeDashoffset={-(localBytes / Math.max(total, 1)) * 264}
              />
              <circle
                cx="50"
                cy="50"
                r="42"
                className={styles.storageDialCache}
                strokeDasharray={`${(attachBytes / Math.max(total, 1)) * 264} 264`}
                strokeDashoffset={-((localBytes + serverBytes) / Math.max(total, 1)) * 264}
              />
              <circle
                cx="50"
                cy="50"
                r="42"
                className={styles.storageDialLocal}
                strokeDasharray={`${(localBytes / Math.max(total, 1)) * 264} 264`}
              />
            </svg>
            <div className={styles.storageDialText}>
              <strong>{usage ? formatBytes(total) : '…'}</strong>
              <span>{t('storageTotal')}</span>
            </div>
          </div>
          <div className={styles.storageLegend}>
            <div className={styles.storageLegendRow}>
              <i className={styles.dotLocal} />
              <span>{t('storageLocal')}</span>
              <b>{usage ? formatBytes(localBytes) : '…'}</b>
            </div>
            <div className={styles.storageLegendRow}>
              <i className={styles.dotCache} />
              <span>{t('storageAttachments')}</span>
              <b>{usage ? formatBytes(attachBytes) : '…'}</b>
            </div>
            <div className={styles.storageLegendRow}>
              <i className={styles.dotServer} />
              <span>{t('storageServer')}</span>
              <b>{serverValue(formatBytes(serverBytes))}</b>
            </div>
          </div>
        </div>

        <div className={styles.storageSection}>
          <div className={styles.storageHead}>
            <span>{t('storageChatData')}</span>
            <strong>{usage ? formatBytes(total) : t('storageCounting')}</strong>
          </div>
          <div className={styles.storageSub}>{t('storageChatDataHint')}</div>
        </div>

        {server.status === 'ok' && (
          <div className={styles.storageSection}>
            <div className={styles.storageHead}>
              <span>{t('storageServer')}</span>
              <strong>{formatBytes(serverBytes)}</strong>
            </div>
            <div className={styles.storageSub}>
              {server.data.scope === 'global' ? t('storageScopeGlobal') : t('storageScopeSelf')}
            </div>

            <div className={styles.storageMetric}>
              <div className={styles.storageMetricHead}>
                <span>{t('storageChatPayload')}</span>
                <b>{formatBytes(server.data.chat.payloadBytes)}</b>
              </div>
              <Bar ratio={server.data.chat.payloadBytes / Math.max(serverBytes, 1)} tone="server" />
              <div className={styles.storageSub}>
                {t('storageSessionCount', { count: String(server.data.chat.sessions) })}
              </div>
            </div>

            <div className={styles.storageMetric}>
              <div className={styles.storageMetricHead}>
                <span>{t('storageAttachments')}</span>
                <b>{formatBytes(server.data.attachments.physicalBytes)}</b>
              </div>
              <Bar ratio={server.data.attachments.physicalBytes / Math.max(serverBytes, 1)} tone="server" />
              <div className={styles.storageSub}>
                {t('storageFileCount', { count: String(server.data.attachments.physicalFiles) })}
              </div>
            </div>
          </div>
        )}

        <div className={styles.storageSection}>
          <div className={styles.storageHead}>
            <span>{t('storageLocal')}</span>
            <strong>{usage ? formatBytes(localBytes) : '…'}</strong>
          </div>
          <Bar ratio={localBytes / max} tone="brand" />
          <div className={styles.storageSub}>
            {usage ? t('storageSessionCount', { count: String(usage.sessionCount) }) : ''}
          </div>
        </div>

        <div className={styles.storageSection}>
          <div className={styles.storageHead}>
            <span>{t('storageAttachments')}</span>
            <strong>{usage ? formatBytes(attachBytes) : '…'}</strong>
          </div>
          <Bar ratio={attachBytes / max} tone="cache" />
          <div className={styles.storageSub}>
            {usage ? t('storageFileCount', { count: String(usage.fileCount) }) : ''}
          </div>
          <div className={styles.storageSub}>{t('storageClearCacheHint')}</div>
          <button
            type="button"
            className={styles.storageAction}
            disabled={busy !== null}
            onClick={() => void clearCache()}
          >
            {confirming === 'cache' ? t('storageConfirm') : t('storageClearAttachments')}
            <span>{t('storageRun')}</span>
          </button>
        </div>

        <div className={styles.storageSection}>
          <div className={styles.storageHead}>
            <span>{t('storageClearLocal')}</span>
            <strong>{usage ? formatBytes(total) : '…'}</strong>
          </div>
          <div className={styles.storageSub}>{t('storageClearLocalHint')}</div>
          <button
            type="button"
            className={`${styles.storageAction} ${styles.storageActionDanger}`}
            disabled={busy !== null}
            onClick={() => void clearLocal()}
          >
            {confirming === 'local' ? t('storageConfirm') : t('storageClearLocal')}
            <span>{t('storageRun')}</span>
          </button>
        </div>
      </div>
    </SubPage>
  )
}
