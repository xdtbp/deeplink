import { useCallback, useEffect, useState, type ReactNode } from 'react'
import clsx from 'clsx'
import { useTranslate } from '../../i18n/index.js'
import {
  listLocalAccounts,
  refreshLocalAccountBalance,
  type LocalAccount,
  type LocalAccountBalance,
} from '../../services/localAccounts.js'
import { useSources } from '../../services/client/sources.js'
import { useGuide } from '../../services/guide.js'
import { formatAccountAmount } from '../client/format.js'
import styles from './Settings.module.css'

type BalanceEntry = { loading: boolean; data: LocalAccountBalance | null }

const amountOf = (entry: BalanceEntry | undefined): number => {
  const fields = entry?.data?.fields ?? []
  let total = 0
  for (const field of fields) {
    // 只累计可用/账户余额，跳过充值、赠送与说明行
    if (!/余额|available/i.test(field.label)) continue
    if (/赠送|充值|bonus|topped/i.test(field.label)) continue
    const value = Number(String(field.value).replace(/[^0-9.-]/g, ''))
    if (Number.isFinite(value)) total += value
  }
  return total
}

const money = (value: number): string =>
  `¥${value.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

/** 引导期间展示示例余额，不读取用户账号与真实金额 */
const TourBalanceCard = () => {
  const t = useTranslate()
  return (
    <div className={styles.cell} data-tour="balance-card">
      <div className={styles.row}>
        <div className={styles.text}>
          <div className={styles.label}>{t('balanceLocalTotal')}</div>
          <div className={styles.balanceTotal}>{t('tourDemoBalanceAmount')}</div>
          <div className={styles.description}>{t('tourDemoBalanceSplit')}</div>
        </div>
      </div>
    </div>
  )
}

/**
 * 数据管理 → 本地总余额：汇总所有本地 DSH / API 账号，点开看各账号明细。
 */
export const BalanceCard = () => {
  const t = useTranslate()
  const tourActive = useGuide((state) => state.tour)
  const [accounts, setAccounts] = useState<LocalAccount[]>([])
  const [balances, setBalances] = useState<Record<string, BalanceEntry>>({})
  const [open, setOpen] = useState(false)

  const loadOne = useCallback(async (account: LocalAccount) => {
    setBalances((current) => ({
      ...current,
      [account.id]: { loading: true, data: current[account.id]?.data ?? null },
    }))
    const data = await refreshLocalAccountBalance(account.id)
    setBalances((current) => ({
      ...current,
      [account.id]: { loading: false, data },
    }))
  }, [])

  const loadAll = useCallback(async () => {
    const list = listLocalAccounts().filter((account) => account.type !== 'ds')
    setAccounts(list)
    await Promise.all(list.map((account) => loadOne(account)))
  }, [loadOne])

  useEffect(() => {
    void loadAll()
  }, [loadAll])

  const dshTotal = accounts
    .filter((account) => account.type === 'dsh')
    .reduce((sum, account) => sum + amountOf(balances[account.id]), 0)
  const apiTotal = accounts
    .filter((account) => account.type === 'api')
    .reduce((sum, account) => sum + amountOf(balances[account.id]), 0)
  const total = dshTotal + apiTotal
  const loading = accounts.some((account) => balances[account.id]?.loading)

  if (tourActive) {
    return <TourBalanceCard />
  }

  return (
    <div className={styles.cell} data-tour="balance-card">
      <div className={styles.row}>
        <div className={styles.text}>
          <div className={styles.label}>{t('balanceLocalTotal')}</div>
          {accounts.length === 0 ? (
            <div className={styles.description}>{t('balanceLocalEmpty')}</div>
          ) : (
            <>
              <div className={styles.balanceTotal}>{money(total)}</div>
              <div className={styles.description}>
                {t('balanceLocalSplit', {
                  dsh: money(dshTotal),
                  api: money(apiTotal),
                })}
              </div>
            </>
          )}
        </div>
        {accounts.length > 0 ? (
          <button
            type="button"
            className={styles.confirm}
            disabled={loading}
            onClick={() => void loadAll()}
          >
            {loading ? t('balanceLoading') : t('balanceRefresh')}
          </button>
        ) : null}
      </div>

      {accounts.length > 0 ? (
        <button
          type="button"
          className={styles.balanceDetailsToggle}
          onClick={() => setOpen((value) => !value)}
        >
          {open ? t('balanceDetailsHide') : t('balanceDetailsShow')}
        </button>
      ) : null}

      {accounts.length > 0 ? (
        <div className={clsx(styles.balanceCollapse, open && styles.balanceCollapseOpen)}>
          <div className={styles.balanceCollapseInner}>
            <div className={styles.balanceGroups}>
              {accounts.map((account) => {
                const entry = balances[account.id]
                return (
                  <div key={account.id} className={styles.balanceAccountRow}>
                    <span className={styles.balanceFieldLabel}>
                      {account.name}
                      <span className={styles.balanceTypeTag}>
                        {account.type === 'dsh' ? 'DSH' : 'API'}
                      </span>
                    </span>
                    <span className={styles.balanceFieldValue}>
                      {entry?.loading
                        ? t('balanceLoading')
                        : entry?.data?.ok
                          ? entry.data.summary || t('balanceNotAvailable')
                          : entry?.data?.error || '—'}
                    </span>
                  </div>
                )
              })}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}

/**
 * 非本地源（中继 / DS 账号）下的余额卡片。
 *
 * 2.20.0 起 `/client/balance` 按 API / DSH 分组下发 `accounts`：
 * 卡片只显示 summary，点「查看明细」再展开各个 API / DSH 账号，避免和分项重复。
 */
export const RelayBalanceCard = () => {
  const t = useTranslate()
  const tourActive = useGuide((state) => state.tour)
  const balance = useSources((state) => state.balance['relay'])
  const loadBalance = useSources((state) => state.loadBalance)
  const [detailsOpen, setDetailsOpen] = useState(false)

  useEffect(() => {
    // 切到非本地源时顺手补一次余额（store 内有缓存，重复切不会反复打请求）
    void loadBalance('relay')
  }, [loadBalance])

  if (tourActive) {
    return <TourBalanceCard />
  }

  const data = balance?.data ?? null
  const loading = balance?.loading ?? false
  const error = balance?.error ?? ''
  const available = data?.available === true
  const accounts = available ? (data?.accounts ?? []) : []
  const apiAccounts = accounts.filter((account) => account.group === 'api')
  const dshAccounts = accounts.filter((account) => account.group === 'dsh')
  // 老服务端没有 accounts 时退回 fields，但过滤掉与 summary 重复的合计行
  const fields = available
    ? (data?.fields ?? []).filter(
        (field) => !/total|总余额|合计/i.test(`${field.key} ${field.label}`)
      )
    : []
  const hasDetails = apiAccounts.length > 0 || dshAccounts.length > 0 || fields.length > 0
  // 主文案：不可用时优先展示服务端 note（如「未配置 API 上游」），不显示空的余额数字
  const unavailableText = data?.note || t('settingsBalanceUnavailable')

  let valueNode: ReactNode
  if (loading && !data) {
    valueNode = <div className={styles.description}>{t('balanceLoading')}</div>
  } else if (error && !data) {
    valueNode = <div className={clsx(styles.description, styles.error)}>{error}</div>
  } else if (!data) {
    valueNode = <div className={styles.description}>{t('settingsBalanceRelayDesc')}</div>
  } else if (!available) {
    valueNode = <div className={styles.description}>{unavailableText}</div>
  } else {
    valueNode = <div className={styles.balanceTotal}>{data.summary}</div>
  }

  // 只有「可用且服务端允许刷新」时才给刷新入口；不可用时点刷新也不会变出数据
  const canRefresh = !loading && (data ? available && data.refreshable !== false : true)

  const renderGroup = (label: string, list: typeof accounts) =>
    list.length > 0 ? (
      <div className={styles.balanceAccountGroup}>
        <div className={styles.balanceGroupTitle}>{label}</div>
        {list.map((account) => (
          <div key={account.id} className={styles.balanceAccountRow}>
            <span className={styles.balanceFieldLabel}>
              {account.name}
              {account.bonus && account.bonus > 0
                ? ` · ${t('balanceAccountBonus', { amount: formatAccountAmount({ ...account, balance: account.bonus }) })}`
                : ''}
            </span>
            <span className={styles.balanceFieldValue}>{formatAccountAmount(account)}</span>
          </div>
        ))}
      </div>
    ) : null

  return (
    <div className={styles.cell} data-tour="balance-card">
      <div className={styles.row}>
        <div className={styles.text}>
          <div className={styles.label}>{t('settingsBalanceRelay')}</div>
          {valueNode}
          {available && error ? (
            <div className={clsx(styles.description, styles.error)}>{error}</div>
          ) : null}
        </div>
        <button
          type="button"
          className={styles.confirm}
          disabled={!canRefresh}
          onClick={() => void loadBalance('relay', true)}
        >
          {loading ? t('balanceLoading') : t('settingsBalanceRefresh')}
        </button>
      </div>

      {hasDetails ? (
        <button
          type="button"
          className={styles.balanceDetailsToggle}
          onClick={() => setDetailsOpen((value) => !value)}
        >
          {detailsOpen ? t('balanceDetailsHide') : t('balanceDetailsShow')}
        </button>
      ) : null}

      {hasDetails ? (
        <div className={clsx(styles.balanceCollapse, detailsOpen && styles.balanceCollapseOpen)}>
          <div className={styles.balanceCollapseInner}>
            <div className={styles.balanceGroups}>
              {renderGroup(t('balanceGroupApi'), apiAccounts)}
              {renderGroup(t('balanceGroupDsh'), dshAccounts)}
              {accounts.length === 0
                ? fields.map((field) => (
                    <div key={field.key} className={styles.balanceField}>
                      <span className={styles.balanceFieldLabel}>{field.label}</span>
                      <span className={styles.balanceFieldValue}>
                        {field.value}
                        {field.unit}
                      </span>
                    </div>
                  ))
                : null}
            </div>
          </div>
        </div>
      ) : null}

      {available && data?.note ? <div className={styles.description}>{data.note}</div> : null}
    </div>
  )
}