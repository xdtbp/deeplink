import { useTranslate } from '../../i18n/index.js'
import type { UpdateInfo, UpdateSource } from '../../services/update.js'
import { Button } from '../base/Button.js'
import { Modal } from '../base/Modal.js'
import styles from './UpdateDialog.module.css'

/**
 * 启动时发现新版本：给出 Gitee / GitHub 两个下载入口（国内优先 Gitee），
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
  const linkOf = (source: UpdateSource): string =>
    info.links.find((item) => item.source === source)?.url ?? info.url
  const go = (source: UpdateSource) => {
    window.open(linkOf(source), '_blank', 'noreferrer')
    onClose()
  }
  return (
    <Modal
      title={t('updateFoundTitle')}
      closable
      className={styles.dialog}
      onClose={onClose}
      footer={
        <div className={styles.actions}>
          <button type="button" className={styles.skip} onClick={onSkip}>
            {t('updateSkipVersion')}
          </button>
          <div className={styles.right}>
            <Button variant="outlined" size="m" onClick={onClose}>
              {t('updateLater')}
            </Button>
          </div>
        </div>
      }
    >
      <div className={styles.body}>
        <p className={styles.text}>{t('updateFoundDescription', { version: info.version })}</p>
        <div className={styles.sources}>
          <Button size="m" block onClick={() => go('gitee')}>
            {t('updateViaGitee')}
          </Button>
          <Button variant="outlined" size="m" block onClick={() => go('github')}>
            {t('updateViaGithub')}
          </Button>
        </div>
        <p className={styles.hint}>{t('updateSourceHint')}</p>
        <p className={styles.hint}>{t('updateFoundHint')}</p>
      </div>
    </Modal>
  )
}
