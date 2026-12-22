import { useEffect, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import type { UpdateInfo, UpdateSource } from '../../services/update.js'
import { Button } from '../base/Button.js'
import { Modal } from '../base/Modal.js'
import { canDownloadApk, formatBytes, useApkDownload } from './useApkDownload.js'
import styles from './UpdateDialog.module.css'

/**
 * 启动时发现新版本：
 * 外壳支持应用内下载安装时，直接下载 APK 调起系统安装器并显示进度；
 * 否则退回原来的 Gitee / GitHub 两个下载入口（国内优先 Gitee）。
 * 可以稍后再说，或跳过这个版本（只屏蔽当前版本，更高版本仍会提示）。
 */
export const UpdateDialog = ({
  info,
  onClose,
  onSkip,
}: {
  info: UpdateInfo
  onClose: () => void
  onSkip: () => void
}) => {
  const t = useTranslate()
  const inApp = canDownloadApk() && Boolean(info.apkUrl)
  const { phase, percent, total, start, retryInstall, openSettings } = useApkDownload()
  // 点过「立即更新」后按钮先收起来，等阶段回到 idle 再放出来
  const [started, setStarted] = useState(false)
  const busy = phase === 'downloading' || phase === 'ready' || phase === 'install'
  useEffect(() => {
    if (started && phase === 'idle') {
      setStarted(false)
    }
  }, [started, phase])
  const go = (source?: UpdateSource) => {
    const url = (source && info.links.find((item) => item.source === source)?.url) || info.url
    window.open(url, '_blank', 'noreferrer')
    onClose()
  }
  const sizeText = formatBytes(total || info.apkSize)
  const status =
    phase === 'downloading'
      ? percent > 0
        ? t('updateDownloadingSize', { percent, size: sizeText })
        : t('updatePreparing')
      : phase === 'ready'
        ? t('updateReady')
        : phase === 'install'
          ? t('updateInstalling')
          : phase === 'permission'
            ? t('updateNeedPermission')
            : phase === 'error'
              ? t('updateFailed')
              : ''
  return (
    <Modal
      title={t('updateFoundTitle')}
      closable={!busy}
      className={styles.dialog}
      onClose={onClose}
      footer={
        <div className={styles.actions}>
          <button type="button" className={styles.skip} disabled={busy} onClick={onSkip}>
            {t('updateSkipVersion')}
          </button>
          <div className={styles.right}>
            <Button variant="outlined" size="m" disabled={busy} onClick={onClose}>
              {t('updateLater')}
            </Button>
          </div>
        </div>
      }
    >
      <div className={styles.body}>
        <p className={styles.text}>{t('updateFoundDescription', { version: info.version })}</p>
        {inApp ? (
          <>
            {phase === 'idle' ? (
              <Button
                size="m"
                block
                onClick={() => {
                  setStarted(true)
                  start(info.apkUrl, info.apkName)
                }}
              >
                {t('updateNow')}
              </Button>
            ) : null}
            {status ? (
              <div className={styles.progress}>
                <div className={styles.progressText}>{status}</div>
                {phase === 'downloading' ? (
                  <div className={styles.bar} aria-hidden>
                    <span style={{ width: `${percent > 0 ? percent : 8}%` }} />
                  </div>
                ) : null}
              </div>
            ) : null}
            {phase === 'permission' ? (
              <div className={styles.sources}>
                <Button size="m" block onClick={openSettings}>
                  {t('updateGrantPermission')}
                </Button>
                <Button variant="outlined" size="m" block onClick={retryInstall}>
                  {t('updateRetryInstall')}
                </Button>
              </div>
            ) : null}
            {phase === 'install' ? (
              <Button variant="outlined" size="m" block onClick={retryInstall}>
                {t('updateRetryInstall')}
              </Button>
            ) : null}
            {phase === 'error' ? (
              <Button variant="outlined" size="m" block onClick={() => go()}>
                {t('updateOpenPage')}
              </Button>
            ) : null}
          </>
        ) : (
          <div className={styles.sources}>
            <Button size="m" block onClick={() => go('gitee')}>
              {t('updateViaGitee')}
            </Button>
            <Button variant="outlined" size="m" block onClick={() => go('github')}>
              {t('updateViaGithub')}
            </Button>
          </div>
        )}
        {inApp ? null : <p className={styles.hint}>{t('updateSourceHint')}</p>}
        <p className={styles.hint}>{t('updateFoundHint')}</p>
      </div>
    </Modal>
  )
}