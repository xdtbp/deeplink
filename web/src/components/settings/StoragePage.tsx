import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import {
  clearCachedFiles,
  clearLocalChatData,
  estimateStorage,
  type StorageUsage,
} from '../../services/chat/db.js'
import { clearLocalChatMemory } from '../../services/chat/store.js'
import {
  clearNativeTempCache,
  clearNativeWebCache,
  nativeStorageSupported,
  readNativeStorage,
  type NativeStorage,
} from '../../services/nativeStorage.js'
import { clearLocalAsrModels } from '../../services/localAsr.js'
import { showToast } from '../base/toastState.js'
import { SubPage } from './RelayPages.js'
import styles from './Settings.module.css'

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB']

const formatBytes = (bytes: number): string => {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return '0 B'
  }
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${unit === 0 || value >= 100 ? Math.round(value) : value.toFixed(1)} ${UNITS[unit]}`
}

/** 比例条：聊天正文 / 附件缓存各一条 */
const Bar = ({ ratio, tone }: { ratio: number; tone: 'brand' | 'cache' }) => (
  <div className={styles.storageBar}>
    <span
      className={`${styles.storageBarFill} ${styles[`storageBar_${tone}`]}`}
      style={{ width: `${Math.max(2, Math.min(100, ratio * 100))}%` }}
    />
  </div>
)

/**
 * 存储分析：只看本机。
 * 本机占用来自 `navigator.storage.estimate()` 与本地 IndexedDB 统计，
 * 保留清理缓存 / 清空本地两个动作。
 */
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
  const [quota, setQuota] = useState<{ usage: number; quota: number } | null>(null)
  const [native, setNative] = useState<NativeStorage | null>(null)
  const [busy, setBusy] = useState<'cache' | 'local' | 'web' | 'temp' | 'asr' | null>(null)
  const confirmRef = useRef<{
    kind: 'cache' | 'local' | 'web' | 'temp' | 'asr' | null
    timer: number | null
  }>({
    kind: null,
    timer: null,
  })
  const [confirming, setConfirming] = useState<'cache' | 'local' | 'web' | 'temp' | 'asr' | null>(null)

  const loadDevice = useCallback(async () => {
    const local = await estimateStorage()
    setUsage(local)
    if (nativeStorageSupported()) {
      setNative(await readNativeStorage())
    }
    try {
      if (typeof navigator !== 'undefined' && navigator.storage?.estimate) {
        const estimate = await navigator.storage.estimate()
        setQuota({ usage: estimate.usage ?? 0, quota: estimate.quota ?? 0 })
      }
    } catch {
      setQuota(null)
    }
  }, [])

  useEffect(() => {
    void loadDevice()
  }, [loadDevice])

  useEffect(
    () => () => {
      if (confirmRef.current.timer) {
        window.clearTimeout(confirmRef.current.timer)
        confirmRef.current.timer = null
      }
    },
    []
  )

  // 本机两档：聊天正文 / 附件原件与缓存
  const localBytes = usage?.sessions ?? 0
  const attachBytes = usage ? usage.localFiles + usage.cachedFiles : 0
  const deviceTotal = localBytes + attachBytes
  const webCacheBytes = native?.cache ?? 0
  const tempCacheBytes = native?.tempCache ?? 0
  const asrBytes = native?.asr ?? 0
  const otherBytes = Math.max(
    0,
    (native?.total ?? deviceTotal) - localBytes - attachBytes - webCacheBytes - tempCacheBytes - asrBytes
  )

  /** 危险操作要连点两次：第一次变成「再点一次确认」，3 秒后自动复原 */
  const armConfirm = (kind: 'cache' | 'local' | 'web' | 'temp' | 'asr') => {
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
      await loadDevice()
      showToast({ key: 'storageClearCacheDone', params: { size: formatBytes(result.bytes) } })
    } finally {
      setBusy(null)
    }
  }

  const clearWeb = async () => {
    if (confirmRef.current.kind !== 'web') {
      armConfirm('web')
      return
    }
    setConfirming(null)
    confirmRef.current.kind = null
    setBusy('web')
    try {
      const result = await clearNativeWebCache()
      await loadDevice()
      if (!result) {
        showToast({ key: 'storageClearWebCacheFailed' })
      } else if (result.cache > 64 * 1024) {
        showToast({
          key: 'storageClearWebCachePartial',
          params: { size: formatBytes(result.freed), remain: formatBytes(result.cache) },
        })
      } else {
        showToast({ key: 'storageClearWebCacheDone' })
      }
    } finally {
      setBusy(null)
    }
  }

  const clearTemp = async () => {
    if (confirmRef.current.kind !== 'temp') {
      armConfirm('temp')
      return
    }
    setConfirming(null)
    confirmRef.current.kind = null
    if (!native?.tempCache) {
      showToast({ key: 'storageCacheEmpty' })
      return
    }
    setBusy('temp')
    try {
      const result = await clearNativeTempCache()
      await loadDevice()
      if (!result) {
        showToast({ key: 'storageClearTempCacheFailed' })
      } else if (result.tempCache > 64 * 1024) {
        showToast({
          key: 'storageClearTempCachePartial',
          params: { size: formatBytes(result.freed), remain: formatBytes(result.tempCache) },
        })
      } else {
        showToast({ key: 'storageClearTempCacheDone' })
      }
    } finally {
      setBusy(null)
    }
  }

  const clearAsr = async () => {
    if (confirmRef.current.kind !== 'asr') {
      armConfirm('asr')
      return
    }
    setConfirming(null)
    confirmRef.current.kind = null
    if (!native?.asr) {
      showToast({ key: 'storageAsrEmpty' })
      return
    }
    setBusy('asr')
    try {
      const freed = clearLocalAsrModels()
      await new Promise((resolve) => window.setTimeout(resolve, 300))
      await loadDevice()
      showToast({
        key: 'storageClearAsrDone',
        params: { size: formatBytes(freed || native.asr) },
      })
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
      clearLocalChatMemory()
      await clearLocalChatData()
      await loadDevice()
      showToast({ key: 'storageClearLocalDone' })
    } finally {
      setBusy(null)
    }
  }

  return (
    <SubPage title={t('settingsStorageUsage')} onBack={onBack} closing={closing} zIndex={zIndex}>
      <div className={styles.subPageList}>
        {/* 本机占用：合并成一个总计，下面只保留内容分类 */}
        <div className={styles.storageSection}>
          <div className={styles.storageHead}>
            <span>{native ? t('storageAndroidTotal') : t('settingsStorageDevice')}</span>
            <strong>{usage ? formatBytes(native?.total ?? deviceTotal) : '…'}</strong>
          </div>
          {quota && quota.quota > 0 ? (
            <div className={styles.storageSub}>
              {t('settingsStorageDeviceQuota', {
                usage: formatBytes(quota.usage),
                quota: formatBytes(quota.quota),
              })}
            </div>
          ) : null}
          <div className={styles.storageSub}>
            {native ? t('storageAndroidTotalHint') : t('settingsStorageDeviceNote')}
          </div>

          <div className={styles.storageMetric}>
            <div className={styles.storageMetricHead}>
              <span>{t('storageChatData')}</span>
              <b>{usage ? formatBytes(localBytes) : '…'}</b>
            </div>
            <Bar ratio={localBytes / Math.max(deviceTotal, 1)} tone="brand" />
            <div className={styles.storageSub}>
              {usage ? t('storageSessionCount', { count: String(usage.sessionCount) }) : ''}
            </div>
          </div>

          <div className={styles.storageMetric}>
            <div className={styles.storageMetricHead}>
              <span>{t('storageAttachments')}</span>
              <b>{usage ? formatBytes(attachBytes) : '…'}</b>
            </div>
            <Bar ratio={attachBytes / Math.max(deviceTotal, 1)} tone="cache" />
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

          {native ? (
            <div className={styles.storageMetric}>
              <div className={styles.storageMetricHead}>
                <span>{t('storageWebCache')}</span>
                <b>{formatBytes(native.cache)}</b>
              </div>
              <div className={styles.storageSub}>{t('storageWebCacheHint')}</div>
              <button
                type="button"
                className={styles.storageAction}
                disabled={busy !== null}
                onClick={() => void clearWeb()}
              >
                {confirming === 'web' ? t('storageConfirm') : t('storageClearWebCache')}
                <span>{t('storageRun')}</span>
              </button>
            </div>
          ) : null}

          {native ? (
            <div className={styles.storageMetric}>
              <div className={styles.storageMetricHead}>
                <span>{t('storageTempCache')}</span>
                <b>{formatBytes(native.tempCache)}</b>
              </div>
              <div className={styles.storageSub}>{t('storageTempCacheHint')}</div>
              <button
                type="button"
                className={styles.storageAction}
                disabled={busy !== null}
                onClick={() => void clearTemp()}
              >
                {confirming === 'temp' ? t('storageConfirm') : t('storageClearTempCache')}
                <span>{t('storageRun')}</span>
              </button>
            </div>
          ) : null}

          {native ? (
            <div className={styles.storageMetric}>
              <div className={styles.storageMetricHead}>
                <span>{t('storageAsrModels')}</span>
                <b>{formatBytes(native.asr)}</b>
              </div>
              <div className={styles.storageSub}>{t('storageAsrModelsHint')}</div>
              <button
                type="button"
                className={styles.storageAction}
                disabled={busy !== null}
                onClick={() => void clearAsr()}
              >
                {confirming === 'asr' ? t('storageConfirm') : t('storageClearAsrModels')}
                <span>{t('storageRun')}</span>
              </button>
            </div>
          ) : null}

          {native && usage ? (
            <div className={styles.storageMetric}>
              <div className={styles.storageMetricHead}>
                <span>{t('storageOtherData')}</span>
                <b>{formatBytes(otherBytes)}</b>
              </div>
              <div className={styles.storageSub}>{t('storageOtherDataHint')}</div>
            </div>
          ) : null}

          <div className={styles.storageMetric}>
            <div className={styles.storageMetricHead}>
              <span>{t('storageClearLocal')}</span>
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
      </div>
    </SubPage>
  )
}
