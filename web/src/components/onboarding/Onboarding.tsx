import { useEffect, useRef, useState } from 'react'
import clsx from 'clsx'
import { translate, useTranslate, type TranslationKey } from '../../i18n/index.js'
import {
  appPermissionGranted,
  requestAppPermission,
  type AppPermission,
} from '../../services/appPermission.js'
import { createId } from '../../utils/id.js'
import {
  addApiAccount,
  listLocalAccounts,
  loginDshAccount,
  loginDsAccount,
  notifyLocalAccountsChanged,
  type LocalAccount,
} from '../../services/localAccounts.js'
import { useSources } from '../../services/client/sources.js'
import { useGuide } from '../../services/guide.js'
import { useSettings } from '../../services/settings.js'
import {
  normalizeUrl,
  SYNC_DISABLED,
  testRelay,
  useRelay,
  type RelayServer,
} from '../../services/relay.js'
import { Button } from '../base/Button.js'
import { Modal } from '../base/Modal.js'
import { HistoryProgress } from '../history/HistoryProgress.js'
import { useHistoryImport } from '../history/useHistoryImport.js'
import styles from './Onboarding.module.css'

const ONBOARDED_KEY = 'chat-demo:onboarded'

/** 引导里可逐项申请的权限 */
const PERMISSIONS: { key: AppPermission; title: TranslationKey; desc: TranslationKey }[] = [
  { key: 'mic', title: 'permMicTitle', desc: 'permMicDesc' },
  { key: 'camera', title: 'permCameraTitle', desc: 'permCameraDesc' },
  { key: 'media', title: 'permMediaTitle', desc: 'permMediaDesc' },
]

/** 是否已经完成首次引导 */
export const isOnboarded = (): boolean => {
  try {
    return localStorage.getItem(ONBOARDED_KEY) === 'true'
  } catch {
    return false
  }
}

const markOnboarded = () => {
  try {
    localStorage.setItem(ONBOARDED_KEY, 'true')
  } catch {
    /* 隐私模式下写入失败时，本次会话内仍可正常使用 */
  }
}

const AccountLine = ({ account }: { account: LocalAccount }) => (
  <div className={styles.accountLine}>
    <span className={styles.accountAvatar}>
      {account.avatar ? (
        <img src={account.avatar} alt="" referrerPolicy="no-referrer" />
      ) : (
        <span>{(account.name || '?').slice(0, 1).toUpperCase()}</span>
      )}
    </span>
    <span className={styles.accountText}>
      <span className={styles.accountName}>{account.name}</span>
      <span className={styles.accountMeta}>
        {account.type === 'dsh' ? 'DSH' : account.type === 'api' ? 'API Key' : translate('accountTypeDsWeb')}
      </span>
    </span>
  </div>
)

/**
 * 首次使用引导：欢迎 → 权限 → 账号/API → 导入 → 中继 → 完成。
 * 每一步都可以跳过，也可以返回上一步；完成后写入本地标记，不再出现。
 */
export const Onboarding = ({ onDone }: { onDone: () => void }) => {
  const t = useTranslate()
  const [step, setStep] = useState(0)
  const [accounts, setAccounts] = useState<LocalAccount[]>(() => listLocalAccounts())
  const [dshPending, setDshPending] = useState(false)
  const [dsPending, setDsPending] = useState(false)
  const [dsDisclaimer, setDsDisclaimer] = useState(false)
  const [accountError, setAccountError] = useState('')
  const [apiName, setApiName] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [apiBase, setApiBase] = useState('https://api.deepseek.com')
  const [relayName, setRelayName] = useState('')
  const [relayUrl, setRelayUrl] = useState('')
  const [relaySecret, setRelaySecret] = useState('')
  const [relayBusy, setRelayBusy] = useState(false)
  const [relayStatus, setRelayStatus] = useState('')
  const historyImport = useHistoryImport()
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [importing, setImporting] = useState(false)
  const [granted, setGranted] = useState<Record<AppPermission, boolean>>(() => ({
    mic: appPermissionGranted('mic'),
    camera: appPermissionGranted('camera'),
    media: appPermissionGranted('media'),
  }))
  const relayServers = useRelay((state) => state.servers)
  const syncServerId = useRelay((state) => state.syncServerId)
  const saveServer = useRelay((state) => state.saveServer)
  const setSyncServer = useRelay((state) => state.setSyncServer)
  const patchServer = useRelay((state) => state.patchServer)
  const activeRelayId =
    syncServerId === SYNC_DISABLED ? '' : syncServerId || relayServers[0]?.id || ''

  useEffect(() => {
    if (historyImport.file) {
      setImporting(true)
      void historyImport.confirm()
    }
  }, [historyImport.file])

  useEffect(() => {
    if (importing && !historyImport.busy && historyImport.status) {
      setImporting(false)
    }
  }, [importing, historyImport.busy, historyImport.status])

  const [askTour, setAskTour] = useState(false)
  const desktopMode = useSettings((state) => state.desktopMode)

  const finish = () => {
    if (desktopMode) {
      complete(false)
      return
    }
    setAskTour(true)
  }

  const complete = (withTour: boolean) => {
    markOnboarded()
    if (withTour) {
      useGuide.getState().startTour()
    } else {
      useGuide.getState().finishOnboarding()
    }
    onDone()
  }

  const ask = async (key: AppPermission) => {
    const ok = await requestAppPermission(key)
    setGranted((prev) => ({ ...prev, [key]: ok }))
  }

  const upsertAccount = (account: LocalAccount) => {
    setAccounts((current) =>
      current.some((item) => item.id === account.id)
        ? current.map((item) => (item.id === account.id ? account : item))
        : [...current, account]
    )
    useSources.getState().syncNativeSources()
    notifyLocalAccountsChanged()
  }

  const loginDsh = async () => {
    setAccountError('')
    setDshPending(true)
    try {
      const result = await loginDshAccount()
      if (result.ok && result.account) {
        upsertAccount(result.account)
      } else {
        setAccountError(result.error || t('onboardingLoginFailed'))
      }
    } finally {
      setDshPending(false)
    }
  }

  const loginDs = async () => {
    setAccountError('')
    setDsPending(true)
    try {
      const result = await loginDsAccount()
      if (result.ok && result.account) {
        upsertAccount(result.account)
      } else {
        setAccountError(result.error || t('onboardingLoginFailed'))
      }
    } finally {
      setDsPending(false)
    }
  }

  const addApi = () => {
    setAccountError('')
    const result = addApiAccount(apiName, apiKey, apiBase)
    if (!result.ok || !result.account) {
      setAccountError(result.error || t('onboardingLoginFailed'))
      return
    }
    upsertAccount(result.account)
    setApiKey('')
  }

  const startImport = () => {
    historyImport.pick(() => fileInputRef.current?.click())
  }

  const saveRelay = async () => {
    if (!relayUrl.trim() || !relaySecret.trim()) {
      setRelayStatus(t('onboardingRelayFill'))
      return
    }
    const draft: RelayServer = {
      id: createId(),
      name:
        relayName.trim() ||
        normalizeUrl(relayUrl).replace(/^https?:\/\//, ''),
      url: normalizeUrl(relayUrl),
      key: relaySecret.trim(),
      userName: '',
      lastStatus: 'unknown',
      lastError: '',
      lastCheckedAt: 0,
    }
    saveServer(draft)
    setSyncServer(draft.id)
    setRelayBusy(true)
    setRelayStatus('')
    try {
      const result = await testRelay(draft)
      patchServer(draft.id, {
        lastStatus: result.ok ? 'ok' : 'error',
        lastError: result.ok ? '' : result.message,
        lastCheckedAt: Date.now(),
      })
      setRelayStatus(result.ok ? t('onboardingRelaySaved') : result.message)
      if (result.ok) {
        setRelayName('')
        setRelayUrl('')
        setRelaySecret('')
      }
    } finally {
      setRelayBusy(false)
    }
  }

  const status = historyImport.status
  const importingNow = importing || historyImport.busy || historyImport.reading

  return (
    <div className={styles.overlay} data-ds-onboarding="" role="dialog" aria-modal="true">
      <div className={clsx(styles.card, (step === 2 || step === 4) && styles.cardWide)}>
        <div key={step} className={styles.stepPane}>
        {step === 0 ? (
          <>
            <div className={styles.wordmark}>DeepLink</div>
            <h1 className={styles.title}>{t('onboardingWelcomeTitle')}</h1>
            <p className={styles.desc}>{t('onboardingWelcomeDesc')}</p>
          </>
        ) : null}

        {step === 1 ? (
          <>
            <h1 className={styles.title}>{t('onboardingPermissionTitle')}</h1>
            <p className={styles.desc}>{t('onboardingPermissionDesc')}</p>
            <div className={styles.permList}>
              {PERMISSIONS.map((item) => (
                <div key={item.key} className={styles.permRow}>
                  <div className={styles.permText}>
                    <span className={styles.permTitle}>{t(item.title)}</span>
                    <span className={styles.permDesc}>{t(item.desc)}</span>
                  </div>
                  {granted[item.key] ? (
                    <span className={styles.permGranted}>{t('permGranted')}</span>
                  ) : (
                    <Button variant="outlined" size="s" onClick={() => void ask(item.key)}>
                      {t('permRequest')}
                    </Button>
                  )}
                </div>
              ))}
            </div>
          </>
        ) : null}

        {step === 2 ? (
          <>
            <h1 className={styles.title}>{t('onboardingAccountTitle')}</h1>
            <p className={styles.desc}>{t('onboardingAccountDesc')}</p>
            <div className={styles.sectionCard}>
              <div className={styles.blockHead}>{t('onboardingAccountsSection')}</div>
              {accounts.length > 0 ? (
                <div className={styles.accountList}>
                  {accounts.map((account) => (
                    <AccountLine key={account.id} account={account} />
                  ))}
                </div>
              ) : (
                <p className={styles.hint}>{t('onboardingAccountsEmpty')}</p>
              )}
              <div className={styles.accountActions}>
                <Button variant="outlined" size="m" disabled={dshPending} onClick={() => void loginDsh()}>
                  {dshPending ? t('interfaceDshLoggingIn') : `+ ${t('onboardingLoginDsh')}`}
                </Button>
                <Button
                  variant="outlined"
                  size="m"
                  disabled={dsPending}
                  onClick={() => setDsDisclaimer(true)}
                >
                  {dsPending ? t('interfaceDsLoggingIn') : `+ ${t('onboardingLoginDs')}`}
                </Button>
              </div>
            </div>
            <div className={styles.sectionCard}>
              <div className={styles.blockHead}>{t('onboardingAddApiTitle')}</div>
              <div className={styles.apiGrid}>
                <input
                  className={styles.apiKeyInput}
                  placeholder={t('interfaceApiName')}
                  value={apiName}
                  onChange={(event) => setApiName(event.target.value.slice(0, 32))}
                />
                <input
                  className={styles.apiKeyInput}
                  inputMode="url"
                  placeholder={t('interfaceApiBase')}
                  value={apiBase}
                  onChange={(event) => setApiBase(event.target.value)}
                />
                <input
                  className={clsx(styles.apiKeyInput, styles.apiKeyWide)}
                  type="password"
                  autoComplete="off"
                  placeholder={t('interfaceApiKey')}
                  value={apiKey}
                  onChange={(event) => setApiKey(event.target.value)}
                />
              </div>
              <Button
                size="m"
                className={styles.fullButton}
                disabled={!apiKey.trim()}
                onClick={addApi}
              >
                + {t('onboardingAddApi')}
              </Button>
              {accountError ? <p className={styles.hintError}>{accountError}</p> : null}
            </div>
          </>
        ) : null}

        {step === 3 ? (
          <>
            <h1 className={styles.title}>{t('onboardingDataTitle')}</h1>
            <p className={styles.desc}>{t('onboardingDataDesc')}</p>
            <Button variant="outlined" size="m" disabled={importingNow} onClick={startImport}>
              {t('onboardingImport')}
            </Button>
            <input
              ref={fileInputRef}
              type="file"
              accept=".zip,application/zip,application/x-zip-compressed"
              hidden
              onChange={(event) => {
                const file = event.target.files?.[0]
                event.target.value = ''
                if (file) {
                  historyImport.select(file)
                }
              }}
            />
            {importingNow ? <p className={styles.hint}>{t('onboardingImportHint')}</p> : null}
            <HistoryProgress kind="import" />
            {status ? (
              <p className={status.error ? `${styles.hint} ${styles.hintError}` : styles.hint}>
                {t(status.key, status.reason ? { message: t(status.reason) } : status.params)}
              </p>
            ) : null}
          </>
        ) : null}

        {step === 4 ? (
          <>
            <h1 className={styles.title}>{t('onboardingRelayTitle')}</h1>
            <p className={styles.desc}>{t('onboardingRelayDesc')}</p>
            <div className={styles.sectionCard}>
              <div className={styles.blockHead}>{t('onboardingRelayConfiguredTitle')}</div>
              {relayServers.length > 0 ? (
                <div className={styles.relayList}>
                  {relayServers.map((server) => (
                    <button
                      key={server.id}
                      type="button"
                      className={clsx(
                        styles.relayRow,
                        activeRelayId === server.id && styles.relayRowActive
                      )}
                      onClick={() => setSyncServer(server.id)}
                    >
                      <span className={styles.relayText}>
                        <span className={styles.relayName}>{server.name || server.url}</span>
                        <span className={styles.relayUrl}>{server.url}</span>
                      </span>
                      {activeRelayId === server.id ? (
                        <span className={styles.relayCurrent}>{t('onboardingRelayCurrent')}</span>
                      ) : null}
                    </button>
                  ))}
                </div>
              ) : (
                <p className={styles.hint}>{t('onboardingRelayEmpty')}</p>
              )}
            </div>
            <div className={styles.sectionCard}>
              <div className={styles.blockHead}>{t('onboardingRelayAddTitle')}</div>
              <div className={styles.relayFields}>
                <input
                  className={styles.apiKeyInput}
                  placeholder={t('onboardingRelayName')}
                  value={relayName}
                  onChange={(event) => setRelayName(event.target.value.slice(0, 32))}
                />
                <input
                  className={styles.apiKeyInput}
                  inputMode="url"
                  placeholder={t('onboardingRelayUrl')}
                  value={relayUrl}
                  onChange={(event) => setRelayUrl(event.target.value)}
                />
                <input
                  className={styles.apiKeyInput}
                  type="password"
                  autoComplete="off"
                  placeholder={t('onboardingRelayKey')}
                  value={relaySecret}
                  onChange={(event) => setRelaySecret(event.target.value)}
                />
              </div>
              <Button
                size="m"
                className={styles.fullButton}
                disabled={relayBusy}
                onClick={() => void saveRelay()}
              >
                {relayBusy ? t('relayTesting') : t('onboardingRelaySave')}
              </Button>
              {relayStatus ? <p className={styles.hint}>{relayStatus}</p> : null}
              <a
                className={styles.relayDownload}
                href="https://github.com/xdtbp/deeplink-relay-server"
                target="_blank"
                rel="noreferrer"
              >
                {t('onboardingRelayDownload')}
              </a>
            </div>
          </>
        ) : null}

        {step === 5 ? (
          <>
            <h1 className={styles.title}>{t('onboardingDoneTitle')}</h1>
            <p className={styles.desc}>{t('onboardingDoneDesc')}</p>
          </>
        ) : null}
        </div>

        <div className={styles.dots} aria-hidden>
          {[0, 1, 2, 3, 4, 5].map((index) => (
            <span key={index} className={index === step ? styles.dotActive : styles.dot} />
          ))}
        </div>
      </div>

      <div className={styles.bottomBar}>
        {step > 0 ? (
          <button type="button" className={styles.backButton} onClick={() => setStep(step - 1)}>
            {t('onboardingBack')}
          </button>
        ) : (
          <span />
        )}
        {step === 0 ? (
          <Button onClick={() => setStep(1)}>{t('onboardingStart')}</Button>
        ) : step === 5 ? (
          <Button onClick={finish}>{t('onboardingStartUsing')}</Button>
        ) : (
          <Button onClick={() => setStep(step + 1)}>{t('onboardingNext')}</Button>
        )}
      </div>

      {dsDisclaimer ? (
        <Modal
          title={t('onboardingDsDisclaimerTitle')}
          onClose={() => setDsDisclaimer(false)}
          footer={
            <>
              <Button variant="outlined" size="m" onClick={() => setDsDisclaimer(false)}>
                {t('cancel')}
              </Button>
              <Button
                size="m"
                disabled={dsPending}
                onClick={() => {
                  setDsDisclaimer(false)
                  void loginDs()
                }}
              >
                {dsPending ? t('interfaceDsLoggingIn') : t('onboardingDsDisclaimerAccept')}
              </Button>
            </>
          }
        >
          <p className={styles.modalText}>{t('onboardingDsDisclaimerBody')}</p>
        </Modal>
      ) : null}

      {askTour ? (
        <Modal
          title={t('onboardingTourAskTitle')}
          onClose={() => complete(false)}
          footer={
            <>
              <Button variant="outlined" size="m" onClick={() => complete(false)}>
                {t('onboardingTourAskSkip')}
              </Button>
              <Button size="m" onClick={() => complete(true)}>
                {t('onboardingTourAskStart')}
              </Button>
            </>
          }
        >
          <p className={styles.modalText}>{t('onboardingTourAskBody')}</p>
        </Modal>
      ) : null}
    </div>
  )
}
