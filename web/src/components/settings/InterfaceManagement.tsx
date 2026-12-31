import { useCallback, useEffect, useMemo, useState } from 'react'
import { clsx } from '../../utils/clsx.js'
import { useTranslate } from '../../i18n/index.js'
import { useSettings } from '../../services/settings.js'
import { useSources } from '../../services/client/sources.js'
import { dsSourceId } from '../../services/client/dsWeb.js'
import { useGuide } from '../../services/guide.js'
import {
  addApiAccount,
  listLocalAccounts,
  loginDshAccount,
  loginDsAccount,
  migrateLegacyApiKey,
  LOCAL_ACCOUNTS_EVENT,
  modelLabel,
  notifyLocalAccountsChanged,
  refreshLocalAccountBalance,
  removeLocalAccount,
  renameLocalAccount,
  setLocalAccountEnabled,
  setLocalAccountModels,
  type LocalAccount,
  type LocalAccountBalance,
} from '../../services/localAccounts.js'
import { Button } from '../base/Button.js'
import { IconButton } from '../base/IconButton.js'
import { Menu } from '../base/Menu.js'
import { Modal } from '../base/Modal.js'
import { IconEllipsisOutline16 } from '../base/icons.js'
import { showToast } from '../base/toastState.js'
import { isPerfTestAccount } from '../../services/perfTest.js'
import { SubPage } from './RelayPages.js'
import styles from './Settings.module.css'

type BalanceEntry = { loading: boolean; data: LocalAccountBalance | null }

const MODEL_OPTIONS: Record<LocalAccount['type'], string[]> = {
  api: ['deepseek-flash', 'deepseek-v4-pro'],
  dsh: ['deepseek-flash', 'deepseek-v4-pro'],
  ds: ['ds-chat'],
}

const TYPE_LABEL_KEY = {
  api: 'interfaceApiSection',
  dsh: 'interfaceDshSection',
  ds: 'interfaceDsSection',
} as const

const AccountAvatar = ({ account }: { account: LocalAccount }) => (
  <span className={styles.interfaceAvatar}>
    {account.avatar ? (
      <img src={account.avatar} alt="" />
    ) : (
      <span>{(account.name || '?').slice(0, 1).toUpperCase()}</span>
    )}
  </span>
)

/**
 * 数据管理 → 接口管理：本地多账号（DSH / 官方 API / DS 网页）。
 * 目前完成账号增删改、模型启用与余额查询；聊天路由与 DS 网页反代在后续模块接入。
 */
export const InterfaceManagement = ({
  onBack,
  closing,
  zIndex,
}: {
  onBack: () => void
  closing?: boolean
  zIndex?: number
}) => {
  const t = useTranslate()
  const tourActive = useGuide((state) => state.tour)
  const legacyKey = useSettings((state) => state.apiKey)
  const [accounts, setAccounts] = useState<LocalAccount[]>([])
  const [balances, setBalances] = useState<Record<string, BalanceEntry>>({})
  const [editing, setEditing] = useState<LocalAccount | null>(null)
  const [editName, setEditName] = useState('')
  const [addOpen, setAddOpen] = useState(false)
  const [addName, setAddName] = useState('')
  const [addKey, setAddKey] = useState('')
  const [addBase, setAddBase] = useState('https://api.deepseek.com')
  const [deleteTarget, setDeleteTarget] = useState<LocalAccount | null>(null)
  const [dsLoginPending, setDsLoginPending] = useState(false)
  const [dshLoginPending, setDshLoginPending] = useState(false)

  // 引导期间只展示示例账号，避免把用户配置的账号名、Key、余额暴露出来
  const demoAccounts = useMemo<LocalAccount[]>(
    () => [
      {
        id: 'tour-demo-dsh',
        type: 'dsh',
        name: t('tourDemoDsh'),
        models: [...MODEL_OPTIONS.dsh],
        defaultModel: MODEL_OPTIONS.dsh[0],
        enabled: true,
        createdAt: 0,
      },
      {
        id: 'tour-demo-api',
        type: 'api',
        name: t('tourDemoApi'),
        models: [...MODEL_OPTIONS.api],
        defaultModel: MODEL_OPTIONS.api[0],
        enabled: true,
        baseUrl: 'https://api.deepseek.com',
        createdAt: 0,
      },
      {
        id: 'tour-demo-ds',
        type: 'ds',
        name: t('tourDemoDs'),
        models: [],
        defaultModel: 'ds-chat',
        enabled: true,
        createdAt: 0,
      },
    ],
    [t]
  )

  const reload = useCallback(() => {
    setAccounts(listLocalAccounts())
    useSources.getState().syncNativeSources()
  }, [])

  useEffect(() => {
    // 旧版单 API Key 只迁一次，之后由接口管理接管
    if (legacyKey) {
      migrateLegacyApiKey(legacyKey)
    }
    reload()
  }, [legacyKey, reload])

  useEffect(() => {
    const onChange = () => setAccounts(listLocalAccounts())
    window.addEventListener(LOCAL_ACCOUNTS_EVENT, onChange)
    return () => window.removeEventListener(LOCAL_ACCOUNTS_EVENT, onChange)
  }, [])

  const patchAccount = (next: LocalAccount) =>
    setAccounts((list) => list.map((item) => (item.id === next.id ? next : item)))

  const toggleModel = (account: LocalAccount, model: string) => {
    const enabled = account.models.includes(model)
    const nextModels = enabled
      ? account.models.filter((item) => item !== model)
      : [...account.models, model]
    const result = setLocalAccountModels(account.id, nextModels)
    if (!result.ok || !result.account) {
      showToast({ key: 'interfaceSaveFailed', type: 'error' })
      return
    }
    patchAccount(result.account)
  }

  const toggleEnabled = (account: LocalAccount) => {
    const result = setLocalAccountEnabled(account.id, account.enabled === false)
    if (!result.ok || !result.account) {
      showToast({ key: 'interfaceSaveFailed', type: 'error' })
      return
    }
    patchAccount(result.account)
  }

  const reloginDs = (account: LocalAccount) => {
    setDsLoginPending(true)
    void loginDsAccount(account.id)
      .then((result) => {
        if (result.ok && result.account) {
          const nextId = result.account.id
          useSources.getState().syncNativeSources()
          notifyLocalAccountsChanged()
          reload()
          if (useSources.getState().activeSource === dsSourceId(nextId)) {
            void useSources.getState().refreshSessions(dsSourceId(nextId), { force: true })
          }
          showToast({ key: 'interfaceSaved' })
        } else {
          showToast({
            key: 'interfaceDsLoginFailed',
            params: { message: result.error || '' },
            type: 'error',
          })
        }
      })
      .finally(() => setDsLoginPending(false))
  }

  const loadBalance = async (account: LocalAccount) => {
    setBalances((current) => ({
      ...current,
      [account.id]: { loading: true, data: current[account.id]?.data ?? null },
    }))
    try {
      const data = await refreshLocalAccountBalance(account.id)
      setBalances((current) => ({
        ...current,
        [account.id]: { loading: false, data },
      }))
    } catch (error) {
      setBalances((current) => ({
        ...current,
        [account.id]: {
          loading: false,
          data: {
            id: account.id,
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          },
        },
      }))
    }
  }

  const startRename = (account: LocalAccount) => {
    setEditing(account)
    setEditName(account.name)
  }

  const saveRename = () => {
    if (!editing) {
      return
    }
    const result = renameLocalAccount(editing.id, editName)
    if (result.ok && result.account) {
      patchAccount(result.account)
      setEditing(null)
      showToast({ key: 'interfaceSaved' })
    } else {
      showToast({ key: 'interfaceSaveFailed', type: 'error' })
    }
  }

  const remove = (account: LocalAccount) => {
    const result = removeLocalAccount(account.id)
    if (result.ok) {
      setAccounts((list) => list.filter((item) => item.id !== account.id))
      showToast({ key: 'interfaceAccountRemoved' })
    } else {
      showToast({ key: 'interfaceSaveFailed', type: 'error' })
    }
    setDeleteTarget(null)
  }

  const addApi = () => {
    const result = addApiAccount(addName, addKey, addBase)
    if (!result.ok || !result.account) {
      showToast({ key: 'interfaceSaveFailed', type: 'error' })
      return
    }
    reload()
    setAddOpen(false)
    setAddName('')
    setAddKey('')
    setAddBase('https://api.deepseek.com')
    showToast({ key: 'interfaceSaved' })
  }

  const shownAccounts = tourActive ? demoAccounts : accounts
  const sections = (['dsh', 'api', 'ds'] as const).map((type) => ({
    type,
    accounts: shownAccounts.filter((account) => account.type === type),
  }))

  return (
    <SubPage title={t('interfaceManagement')} onBack={onBack} closing={closing} zIndex={zIndex}>
      <div className={styles.subPageList} data-tour="interface-page">
        {sections.map(({ type, accounts: list }) => (
          <div key={type} className={styles.interfaceSection}>
            <div className={styles.groupTitle}>{t(TYPE_LABEL_KEY[type])}</div>
            {type === 'dsh' ? (
              <button
                type="button"
                className={styles.interfaceAdd}
                disabled={dshLoginPending}
                onClick={() => {
                  setDshLoginPending(true)
                  void loginDshAccount()
                    .then((result) => {
                      if (result.ok && result.account) {
                        useSources.getState().syncNativeSources()
                        notifyLocalAccountsChanged()
                        reload()
                        showToast({ key: 'interfaceSaved' })
                      } else {
                        showToast({
                          key: 'interfaceDshLoginFailed',
                          params: { message: result.error || '' },
                          type: 'error',
                        })
                      }
                    })
                    .finally(() => setDshLoginPending(false))
                }}
              >
                {dshLoginPending ? t('interfaceDshLoggingIn') : `+ ${t('interfaceAddDsh')}`}
              </button>
            ) : null}
            {type === 'api' ? (
              <button type="button" className={styles.interfaceAdd} onClick={() => setAddOpen(true)}>
                + {t('interfaceAddApi')}
              </button>
            ) : null}
            {type === 'ds' ? (
              <button
                type="button"
                className={styles.interfaceAdd}
                disabled={dsLoginPending}
                onClick={() => {
                  setDsLoginPending(true)
                  void loginDsAccount()
                    .then((result) => {
                      if (result.ok && result.account) {
                        useSources.getState().syncNativeSources()
                        notifyLocalAccountsChanged()
                        reload()
                        showToast({ key: 'interfaceSaved' })
                      } else {
                        showToast({
                          key: 'interfaceDsLoginFailed',
                          params: { message: result.error || '' },
                          type: 'error',
                        })
                      }
                    })
                    .finally(() => setDsLoginPending(false))
                }}
              >
                {dsLoginPending ? t('interfaceDsLoggingIn') : `+ ${t('interfaceAddDs')}`}
              </button>
            ) : null}
            {list.length === 0 ? (
              <div className={styles.interfaceEmpty}>
                {type === 'dsh'
                  ? t('interfaceEmptyDsh')
                  : type === 'api'
                    ? t('interfaceEmptyApi')
                    : t('interfaceEmptyDs')}
              </div>
            ) : null}
            {list.map((account) => {
              const balance = balances[account.id]
              const options = MODEL_OPTIONS[account.type]
              const actions = [
                ...(account.type !== 'ds'
                  ? [
                      {
                        key: 'balance',
                        label: balance?.loading ? t('balanceLoading') : t('interfaceBalance'),
                        onSelect: () => {
                          if (!balance?.loading) {
                            void loadBalance(account)
                          }
                        },
                      },
                    ]
                  : []),
                ...(account.type === 'ds'
                  ? [
                      {
                        key: 'relogin',
                        label: t('interfaceDsRelogin'),
                        onSelect: () => {
                          if (!dsLoginPending) {
                            reloginDs(account)
                          }
                        },
                      },
                    ]
                  : []),
                {
                  key: 'toggle',
                  label: account.enabled === false ? t('interfaceEnable') : t('interfaceDisable'),
                  onSelect: () => toggleEnabled(account),
                },
                {
                  key: 'rename',
                  label: t('interfaceRename'),
                  onSelect: () => startRename(account),
                },
                {
                  key: 'delete',
                  label: t('interfaceDelete'),
                  danger: true,
                  onSelect: () => setDeleteTarget(account),
                },
              ]
              return (
                <div
                  key={account.id}
                  className={clsx(
                    styles.interfaceAccount,
                    account.enabled === false && styles.interfaceAccountDisabled
                  )}
                >
                  <div className={styles.interfaceHead}>
                    <AccountAvatar account={account} />
                    <div className={styles.interfaceText}>
                      <div
                        className={clsx(
                          styles.interfaceName,
                          account.enabled === false && styles.interfaceNameDisabled
                        )}
                      >
                        {account.name}
                      </div>
                      <div className={styles.interfaceMeta}>
                        {account.type === 'api'
                          ? account.baseUrl || 'API'
                          : account.type === 'dsh'
                            ? 'DSH'
                            : 'DS Web'}
                      </div>
                    </div>
                    {!isPerfTestAccount(account.id) ? (
                      <div className={styles.interfaceActions}>
                        <Menu options={actions}>
                          {({ toggle }) => (
                            <IconButton
                              size="m"
                              icon={<IconEllipsisOutline16 />}
                              aria-label={t('more')}
                              onClick={toggle}
                            />
                          )}
                        </Menu>
                      </div>
                    ) : null}
                  </div>

                  {balance?.data ? (
                    <div className={styles.interfaceBalance}>
                      {balance.data.ok ? (
                        <>
                          <div className={styles.interfaceBalanceSummary}>
                            {balance.data.summary || t('balanceNotAvailable')}
                          </div>
                          {balance.data.fields?.map((field) => (
                            <div key={`${field.label}:${field.value}`} className={styles.interfaceBalanceRow}>
                              <span>{field.label}</span>
                              <span>
                                {field.value}
                                {field.unit}
                              </span>
                            </div>
                          ))}
                        </>
                      ) : (
                        <div className={styles.interfaceBalanceError}>
                          {balance.data.error || t('balanceFetchFailed')}
                        </div>
                      )}
                    </div>
                  ) : null}

                  {account.type !== 'ds' ? (
                    <div className={styles.interfaceModels}>
                      <span className={styles.interfaceModelsLabel}>{t('interfaceModels')}</span>
                      {options.map((model) => {
                        const on = account.models.includes(model)
                        return (
                          <button
                            key={model}
                            type="button"
                            className={clsx(styles.interfaceModelChip, on && styles.interfaceModelChipOn)}
                            aria-pressed={on}
                            onClick={() => toggleModel(account, model)}
                          >
                            {on ? '✓ ' : ''}
                            {modelLabel(model)}
                            {account.defaultModel === model ? ` · ${t('interfaceDefaultModel')}` : ''}
                          </button>
                        )
                      })}
                    </div>
                  ) : null}
                </div>
              )
            })}
          </div>
        ))}

        {accounts.length === 0 ? (
          <div className={styles.interfaceNote}>{t('interfaceMigrationHint')}</div>
        ) : null}
      </div>

      {editing ? (
        <Modal
          title={t('interfaceRename')}
          onClose={() => setEditing(null)}
          footer={
            <>
              <Button variant="outlined" onClick={() => setEditing(null)}>
                {t('cancel')}
              </Button>
              <Button onClick={saveRename}>{t('interfaceSave')}</Button>
            </>
          }
        >
          <input
            className={styles.profileInput}
            value={editName}
            autoFocus
            onChange={(event) => setEditName(event.target.value.slice(0, 32))}
          />
        </Modal>
      ) : null}

      {deleteTarget ? (
        <Modal
          title={t('interfaceConfirmDelete')}
          onClose={() => setDeleteTarget(null)}
          footer={
            <>
              <Button variant="outlined" onClick={() => setDeleteTarget(null)}>
                {t('cancel')}
              </Button>
              <Button variant="danger" onClick={() => remove(deleteTarget)}>
                {t('interfaceDelete')}
              </Button>
            </>
          }
        >
          <p>{t('interfaceDeleteConfirmBody', { name: deleteTarget.name })}</p>
        </Modal>
      ) : null}

      {addOpen ? (
        <Modal
          title={t('interfaceAddApiTitle')}
          onClose={() => setAddOpen(false)}
          footer={
            <>
              <Button variant="outlined" onClick={() => setAddOpen(false)}>
                {t('cancel')}
              </Button>
              <Button disabled={!addKey.trim()} onClick={addApi}>
                {t('interfaceSave')}
              </Button>
            </>
          }
        >
          <div className={styles.interfaceForm}>
            <label className={styles.interfaceFormField}>
              <span>{t('interfaceApiName')}</span>
              <input
                className={styles.profileInput}
                value={addName}
                placeholder={t('defaultApiAccountName')}
                onChange={(event) => setAddName(event.target.value.slice(0, 32))}
              />
            </label>
            <label className={styles.interfaceFormField}>
              <span>{t('interfaceApiKey')}</span>
              <input
                className={styles.profileInput}
                value={addKey}
                type="password"
                autoComplete="off"
                onChange={(event) => setAddKey(event.target.value)}
              />
            </label>
            <label className={styles.interfaceFormField}>
              <span>{t('interfaceApiBase')}</span>
              <input
                className={styles.profileInput}
                value={addBase}
                inputMode="url"
                onChange={(event) => setAddBase(event.target.value)}
              />
            </label>
          </div>
        </Modal>
      ) : null}
    </SubPage>
  )
}
