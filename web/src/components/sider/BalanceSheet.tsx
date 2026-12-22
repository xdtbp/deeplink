import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { avatarUrl } from '../../services/client/api.js'
import { fetchDsUsage, isDsSource, isNativeDsSource, parseDsSource } from '../../services/client/dsWeb.js'
import { useSources } from '../../services/client/sources.js'
import { useRelay } from '../../services/relay.js'
import { useClientUi } from '../../services/client/ui.js'
import { localDsAvatarByName } from '../../services/localAccounts.js'
import { RemoteAvatarImage } from '../client/RemoteAvatar.js'
import { formatDate } from '../../utils/format.js'
import { Button } from '../base/Button.js'
import { Modal } from '../base/Modal.js'
import { formatAccountAmount } from '../client/format.js'
import styles from './Sider.module.css'

/** 余额弹窗里的时间：日期 + 时分，够用且不依赖平台本地化 */
const formatStamp = (value: number | undefined): string => {
  if (!value) {
    return ''
  }
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) {
    return ''
  }
  const pad = (input: number) => String(input).padStart(2, '0')
  return `${formatDate(date, '-') ?? ''} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/**
 * 非本地源的余额弹窗（点侧边栏账号卡片右侧「…」打开）。
 *
 * - relay：展示 `/client/balance` 的 summary + fields + note，可手动刷新；
 * - ds：官方没有余额接口，展示账号身份 + 「不提供余额查询」；
 * - 状态齐全：加载中 / 失败重试 / 无数据 / 不可用。
 *
 * 浮层状态放在 `useClientUi`，由 App 统一挂载。
 */
const BalanceSheetDialog = ({ source }: { source: string }) => {
  const t = useTranslate()
  const closeBalance = useClientUi((state) => state.closeBalance)
  const entry = useSources((state) => state.balance[source])
  const sourceInfo = useSources((state) => state.sources.find((item) => item.id === source) ?? null)
  const identity = useSources((state) => state.identity)
  const loadBalance = useSources((state) => state.loadBalance)
  /** 中继名称优先用客户端里配置的服务器名称（如「宿舍」） */
  const configuredRelayName = useRelay(
    (state) =>
      state.servers.find((item) => item.id === state.syncServerId)?.name ?? state.servers[0]?.name
  )
  const localDs = isNativeDsSource(source)
  const [usage, setUsage] = useState<{ totalTokens: number; sessions: number; rounds: number; fetchedAt: number } | null>(null)
  const [usageLoading, setUsageLoading] = useState(false)
  const [usageError, setUsageError] = useState('')

  const loadUsage = useCallback(async () => {
    setUsageLoading(true)
    setUsageError('')
    try {
      const data = await fetchDsUsage(source)
      setUsage({
        totalTokens: data.totalTokens,
        sessions: data.sessions,
        rounds: data.rounds,
        fetchedAt: data.fetchedAt,
      })
    } catch (error) {
      setUsageError(error instanceof Error ? error.message : String(error))
    } finally {
      setUsageLoading(false)
    }
  }, [source])

  useEffect(() => {
    if (localDs) {
      void loadUsage()
    } else {
      void loadBalance(source)
    }
  }, [source, loadBalance, localDs, loadUsage])

  const isRelay = sourceInfo?.kind === 'relay'
  const isDs = sourceInfo?.kind === 'ds' || isDsSource(source)
  const account = useMemo(() => {
    const dsAccount = isDs
      ? identity?.dsAccounts?.find((item) => parseDsSource(source) === item.accountId)
      : null
    const name =
      dsAccount?.label ||
      (isRelay ? configuredRelayName || identity?.relay?.name : '') ||
      sourceInfo?.label ||
      identity?.effective?.displayName ||
      source
    const avatarSource = localDs
      ? sourceInfo?.avatarUrl || localDsAvatarByName(name)
      : isDs
        ? dsAccount?.avatar ||
          localDsAvatarByName(dsAccount?.label || sourceInfo?.label || name) ||
          dsAccount?.avatarUrl ||
          sourceInfo?.avatarUrl ||
          identity?.effective?.avatarUrl
        : isRelay
          ? identity?.relay?.avatarUrl || identity?.effective?.avatarUrl || sourceInfo?.avatarUrl
          : identity?.effective?.avatarUrl || sourceInfo?.avatarUrl
    return { name, avatar: avatarUrl(avatarSource) }
  }, [identity, sourceInfo, source, isRelay, isDs, localDs, configuredRelayName])

  const data = entry?.data ?? null
  const loading = entry?.loading === true
  const error = entry?.error ?? ''
  /** 来源本身不支持余额（ds/local）：只显示身份 + 不可用提示，不显示刷新入口 */
  const balanceSupported = sourceInfo?.capabilities?.balance !== false && !isDs
  /** 服务端 refreshable 优先（relay 未配置上游时 available=false 但仍可重试） */
  const refreshable = balanceSupported && data?.refreshable !== false

  let body: ReactNode
  if (localDs) {
    if (usageLoading && !usage) {
      body = <div className={styles.balanceState}>{t('balanceSheetLoading')}</div>
    } else if (usageError && !usage) {
      body = (
        <div className={styles.balanceState}>
          <span>{t('dsUsageFailed')}</span>
          <span className={styles.balanceErrorDetail}>{usageError}</span>
          <Button variant="outlined" size="s" onClick={() => void loadUsage()}>
            {t('retry')}
          </Button>
        </div>
      )
    } else if (usage) {
      body = (
        <>
          <div className={styles.balanceSummary}>
            {usage.totalTokens.toLocaleString()} tokens
          </div>
          <div className={styles.balanceFields}>
            <div className={styles.balanceField}>
              <span className={styles.balanceFieldLabel}>{t('dsUsageSessions')}</span>
              <span className={styles.balanceFieldValue}>{usage.sessions}</span>
            </div>
            <div className={styles.balanceField}>
              <span className={styles.balanceFieldLabel}>{t('dsUsageRounds')}</span>
              <span className={styles.balanceFieldValue}>{usage.rounds}</span>
            </div>
          </div>
          <div className={styles.balanceNote}>{t('dsUsageNote')}</div>
          <div className={styles.balanceMeta}>
            {t('dsUsageUpdated')} {formatStamp(usage.fetchedAt)}
          </div>
        </>
      )
    } else {
      body = <div className={styles.balanceState}>{t('balanceSheetEmpty')}</div>
    }
  } else if (loading && !data) {
    body = <div className={styles.balanceState}>{t('balanceSheetLoading')}</div>
  } else if (error && !data) {
    body = (
      <div className={styles.balanceState}>
        <span>{t('balanceSheetFailed')}</span>
        <span className={styles.balanceErrorDetail}>{error}</span>
        <Button
          variant="outlined"
          size="s"
          onClick={() => {
            void loadBalance(source, true)
          }}
        >
          {t('retry')}
        </Button>
      </div>
    )
  } else if (data && data.available) {
    const accounts = data.accounts ?? []
    const apiAccounts = accounts.filter((item) => item.group === 'api')
    const dshAccounts = accounts.filter((item) => item.group === 'dsh')
    const fields = (data.fields ?? []).filter(
      (field) => !/total|总余额|合计/i.test(`${field.key} ${field.label}`)
    )
    body = (
      <>
        <div className={styles.balanceSummary}>{data.summary || t('balanceSheetEmpty')}</div>
        {accounts.length > 0 ? (
          <div className={styles.balanceFields}>
            {apiAccounts.length > 0 ? (
              <div className={styles.balanceGroupTitle}>{t('balanceGroupApi')}</div>
            ) : null}
            {apiAccounts.map((account) => (
              <div key={account.id} className={styles.balanceField}>
                <span className={styles.balanceFieldLabel}>{account.name}</span>
                <span className={styles.balanceFieldValue}>{formatAccountAmount(account)}</span>
              </div>
            ))}
            {dshAccounts.length > 0 ? (
              <div className={styles.balanceGroupTitle}>{t('balanceGroupDsh')}</div>
            ) : null}
            {dshAccounts.map((account) => (
              <div key={account.id} className={styles.balanceField}>
                <span className={styles.balanceFieldLabel}>
                  {account.name}
                  {account.bonus && account.bonus > 0
                    ? ` · ${t('balanceAccountBonus', {
                        amount: formatAccountAmount({ ...account, balance: account.bonus }),
                      })}`
                    : ''}
                </span>
                <span className={styles.balanceFieldValue}>{formatAccountAmount(account)}</span>
              </div>
            ))}
          </div>
        ) : fields.length ? (
          <div className={styles.balanceFields}>
            {fields.map((field) => (
              <div key={field.key} className={styles.balanceField}>
                <span className={styles.balanceFieldLabel}>{field.label}</span>
                <span className={styles.balanceFieldValue}>
                  {field.value}
                  {field.unit ? <span className={styles.balanceFieldUnit}>{field.unit}</span> : null}
                </span>
              </div>
            ))}
          </div>
        ) : null}
        {data.note ? <div className={styles.balanceNote}>{data.note}</div> : null}
        <div className={styles.balanceMeta}>
          {data.stale ? `${t('sourceListStale')} · ` : ''}
          {data.fetchedAt
            ? `${t('balanceSheetUpdatedAt')} ${formatStamp(data.fetchedAt)}`
            : ''}
        </div>
      </>
    )
  } else if (data || !balanceSupported) {
    // 不可用：服务端 note 往往是原因（如「未配置 API 上游」），原样展示
    body = (
      <div className={styles.balanceState}>
        <span>{t('balanceSheetUnavailable')}</span>
        {data?.note ? <span className={styles.balanceNote}>{data.note}</span> : null}
      </div>
    )
  } else {
    body = <div className={styles.balanceState}>{t('balanceSheetEmpty')}</div>
  }

  return (
    <Modal
      title={localDs ? t('dsUsageTitle') : t('balanceSheetTitle')}
      closable
      noSelect
      className={localDs ? styles.usageDialog : undefined}
      onClose={closeBalance}
      footer={
        <>
          {localDs ? (
            <Button
              variant="outlined"
              size="m"
              disabled={usageLoading}
              onClick={() => void loadUsage()}
            >
              {usageLoading ? t('balanceSheetRefreshing') : t('balanceSheetRefresh')}
            </Button>
          ) : refreshable ? (
            <Button
              variant="outlined"
              size="m"
              disabled={loading}
              onClick={() => {
                void loadBalance(source, true)
              }}
            >
              {loading ? t('balanceSheetRefreshing') : t('balanceSheetRefresh')}
            </Button>
          ) : null}
          <Button size="m" onClick={closeBalance}>
            {t('close')}
          </Button>
        </>
      }
    >
      <div className={styles.balance}>
        <div className={styles.balanceAccount}>
          <span className={styles.avatar}>
            <RemoteAvatarImage
              src={account.avatar}
              name={account.name}
              className={styles.avatarImage}
              fallbackClassName={styles.avatarFallback}
            />
          </span>
          <span className={styles.accountText}>
            <span className={styles.accountName}>{account.name}</span>
            <span className={styles.accountMeta}>
              {isRelay ? t('accountSourceRelay') : t('sourceKindDs')}
            </span>
          </span>
        </div>
        {body}
      </div>
    </Modal>
  )
}

export const BalanceSheet = () => {
  const request = useClientUi((state) => state.balance)
  if (!request) {
    return null
  }
  return <BalanceSheetDialog key={request.source} source={request.source} />
}