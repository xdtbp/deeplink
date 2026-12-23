import { create } from 'zustand'
import { translate } from '../i18n/index.js'

/** Platform 钱包：currency 为 CNY / USD，balance 为十进制字符串 */
export type AccountWallet = { currency: string; balance: string }

export type AccountStatus = 'signed-out' | 'authorizing' | 'signed-in' | 'error'

export type AccountState = {
  /** Harness 账号令牌：account 通道用它代替 API Key 调官方接口 */
  token: string
  status: AccountStatus
  name: string
  avatar: string
  email: string
  balance: AccountWallet[]
  bonus: AccountWallet[]
  message: string
  /** 是否正在刷新资料/余额 */
  refreshing: boolean
}

type NativeAccountPayload = Partial<AccountState> & { status?: AccountStatus }

type NativeAuthBridge = {
  cached: () => string
  token?: () => string
  signIn: () => void
  refresh: () => void
  signOut: () => void
}

const initial: AccountState = {
  token: '',
  status: 'signed-out',
  name: '',
  avatar: '',
  email: '',
  balance: [],
  bonus: [],
  message: '',
  refreshing: false,
}

export const useAccount = create<AccountState>(() => ({ ...initial }))

const bridge = (): NativeAuthBridge | undefined =>
  (window as unknown as { AndroidAuth?: NativeAuthBridge }).AndroidAuth

const parse = (raw: unknown): NativeAccountPayload => {
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw) as NativeAccountPayload
    } catch {
      return {}
    }
  }
  return (raw ?? {}) as NativeAccountPayload
}

const wallets = (value: unknown): AccountWallet[] =>
  Array.isArray(value)
    ? value.filter(
        (item): item is AccountWallet =>
          typeof item === 'object' && item !== null && 'balance' in item
      )
    : []

const apply = (payload: NativeAccountPayload) => {
  clearTimeout(pendingTimer)
  const status = payload.status as string | undefined
  if (status === 'authorize') {
    // 原生自己会打开系统浏览器，这里只更新提示状态
    useAccount.setState({ status: 'authorizing', message: '' })
    return
  }
  if (status === 'error') {
    useAccount.setState({
      status: 'error',
      refreshing: false,
      message: payload.message || translate('loginFailed'),
    })
    return
  }
  if (status === 'signed-out') {
    useAccount.setState({ ...initial })
    return
  }
  if (status === 'signed-in') {
    clearTimeout(refreshTimer)
    let token = ''
    try {
      token = bridge()?.token?.() ?? ''
    } catch {
      token = ''
    }
    useAccount.setState({
      token,
      status: 'signed-in',
      name: payload.name ?? '',
      avatar: payload.avatar ?? '',
      email: payload.email ?? '',
      balance: wallets(payload.balance),
      bonus: wallets(payload.bonus),
      message: '',
      refreshing: false,
    })
    return
  }
  if (status === 'authorizing') {
    useAccount.setState({ status: 'authorizing', message: '' })
  }
}

/** 挂上原生回调并读取已缓存的账号，App 启动时调用一次 */
export const setupAccount = () => {
  ;(window as unknown as { __dshAuth?: (payload: unknown) => void }).__dshAuth = (payload) =>
    apply(parse(payload))
  const native = bridge()
  if (!native) {
    return
  }
  try {
    apply(parse(native.cached()))
  } catch {
    /* 读取缓存失败时保持未登录状态 */
  }
}

let pendingTimer: ReturnType<typeof setTimeout> | undefined

let refreshTimer: ReturnType<typeof setTimeout> | undefined

export const refreshAccount = (quiet = false) => {
  const native = bridge()
  if (!native) {
    return
  }
  // 轮询时不显示「刷新中」，避免设置页每次轮询都闪一下
  if (!quiet) {
    useAccount.setState({ refreshing: true })
  }
  native.refresh()
  // 原生迟迟不回调时结束「刷新中」，避免界面一直停在加载态
  clearTimeout(refreshTimer)
  refreshTimer = setTimeout(() => {
    if (useAccount.getState().refreshing) {
      useAccount.setState({ refreshing: false })
    }
  }, 10_000)
}
