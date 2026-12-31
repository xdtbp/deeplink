import { translate } from '../i18n/index.js'
import { setAmbientLocalAuth, type LocalAuthOverride } from './api/auth.js'
import { isPerfTestAccount, isPerfTestEnabled, perfTestAccount } from './perfTest.js'
/**
 * 本地多账号（API / DSH / DS 网页）。
 *
 * 原生壳通过 `AndroidAccounts` 持久化；Web 预览环境退化为 localStorage，方便开发。
 * 这里只做账号资料、启用模型与余额查询，聊天路由在后续模块接入。
 */

export type LocalAccountType = 'api' | 'dsh' | 'ds'

export type LocalAccount = {
  id: string
  type: LocalAccountType
  name: string
  models: string[]
  defaultModel: string
  enabled: boolean
  key?: string
  baseUrl?: string
  token?: string
  avatar?: string
  email?: string
  /** DS 网页账号的用户 ID：令牌轮换时仍能认出同一用户 */
  uid?: string
  createdAt: number
}

export type LocalAccountBalance = {
  id: string
  ok: boolean
  summary?: string
  fields?: { label: string; value: string; unit?: string }[]
  error?: string
  fetchedAt?: number
}

type AccountsBridge = {
  list?: () => string
  addApi?: (name: string, key: string, baseUrl: string) => string
  addDsh?: (name: string, token: string, avatar: string, email: string) => string
  addDs?: (name: string, token: string, avatar: string) => string
  addDsImported?: (name: string, token: string, avatar: string, uid: string) => string
  migrateLegacyApi?: (key: string) => string
  rename?: (id: string, name: string) => string
  remove?: (id: string) => string
  setModels?: (id: string, modelsJson: string) => string
  setDefaultModel?: (id: string, model: string) => string
  setEnabled?: (id: string, enabled: boolean) => string
  refreshBalance?: (id: string) => void
  loginDs?: (accountId?: string) => void
  refreshDsProfile?: (accountId: string, force?: boolean) => void
}

const bridge = (): AccountsBridge | undefined =>
  (window as unknown as { AndroidAccounts?: AccountsBridge }).AndroidAccounts

const WEB_KEY = 'chat-demo:local-accounts'

/** 本地账号/当前账号变化：侧边栏与设置页靠它同步刷新 */
export const LOCAL_ACCOUNTS_EVENT = 'ds-local-accounts-changed'
let cachedRemoteAccounts: LocalAccount[] | null = null
const invalidateLocalAccountsCache = () => {
  cachedRemoteAccounts = null
}

export const notifyLocalAccountsChanged = () => {
  invalidateLocalAccountsCache()
  try {
    window.dispatchEvent(new Event(LOCAL_ACCOUNTS_EVENT))
  } catch {
    // 忽略
  }
}

export const DEFAULT_MODELS: Record<LocalAccountType, string[]> = {
  api: ['deepseek-flash'],
  dsh: ['deepseek-flash'],
  ds: ['ds-chat'],
}

const MODEL_LABELS: Record<string, string> = {
  'deepseek-flash': 'DeepSeek-V4.1-Flash',
  'deepseek-v4-pro': 'DeepSeek-V4-Pro',
}

export const modelLabel = (id: string): string =>
  id === 'ds-chat' ? translate('modelDsChatLabel') : (MODEL_LABELS[id] ?? id)

type Result = { ok: boolean; error?: string; account?: LocalAccount; migrated?: boolean }

const parseResult = (raw: string | undefined): Result => {
  if (!raw) {
    return { ok: false, error: translate('localAccountNativeUnavailable') }
  }
  try {
    return JSON.parse(raw) as Result
  } catch {
    return { ok: false, error: translate('localAccountParseFailed') }
  }
}

const webLoad = (): LocalAccount[] => {
  try {
    const raw = localStorage.getItem(WEB_KEY)
    const list = raw ? (JSON.parse(raw) as LocalAccount[]) : []
    return Array.isArray(list) ? list : []
  } catch {
    return []
  }
}

const webSave = (list: LocalAccount[]) => {
  try {
    localStorage.setItem(WEB_KEY, JSON.stringify(list))
  } catch {
    // 忽略
  }
}

const webId = (type: LocalAccountType) => `${type}:${Math.random().toString(36).slice(2, 12)}`

const webAccount = (type: LocalAccountType, name: string): LocalAccount => ({
  id: webId(type),
  type,
  name,
  models: [...DEFAULT_MODELS[type]],
  defaultModel: DEFAULT_MODELS[type][0],
  enabled: true,
  createdAt: Date.now(),
})

/** 每次启动只补一次资料，失败也不反复请求 */
const profileRequested = new Set<string>()

const installDsProfileSink = () => {
  const holder = window as unknown as { __dsDsProfile?: (payload: { ok?: boolean }) => void }
  holder.__dsDsProfile = (payload) => {
    if (payload?.ok) {
      notifyLocalAccountsChanged()
    }
  }
}
installDsProfileSink()

const withPerfTestAccount = (accounts: LocalAccount[]): LocalAccount[] => {
  if (!isPerfTestEnabled() || accounts.some((account) => isPerfTestAccount(account.id))) {
    return accounts
  }
  return [...accounts, perfTestAccount()]
}

/** 读取本地账号；没有原生桥时读 localStorage */
export const listLocalAccounts = (): LocalAccount[] => {
  const api = bridge()
  if (api?.list) {
    try {
      if (cachedRemoteAccounts) {
        return withPerfTestAccount(cachedRemoteAccounts)
      }
      const raw = api.list()
      const parsed = JSON.parse(raw) as { accounts?: LocalAccount[] }
      const all = Array.isArray(parsed.accounts) ? parsed.accounts : []
      // 同一账号可能因历史重复写入出现多条，列表按 id 去重
      const seen = new Set<string>()
      const accounts = all.filter((account) => {
        if (!account?.id || seen.has(account.id)) {
          return false
        }
        seen.add(account.id)
        return true
      })
      for (const account of accounts) {
        if (
          account.type === 'ds' &&
          account.token &&
          (!account.avatar || !account.name) &&
          !profileRequested.has(account.id)
        ) {
          profileRequested.add(account.id)
          api.refreshDsProfile?.(account.id, false)
        }
      }
      cachedRemoteAccounts = accounts
      return withPerfTestAccount(accounts)
    } catch {
      return withPerfTestAccount([])
    }
  }
  return withPerfTestAccount(webLoad())
}

/** 所有本地 DSH 账号（含禁用），用于“用户信息来源”选择 */
export const localDshAccounts = (): LocalAccount[] =>
  listLocalAccounts().filter((account) => account.type === 'dsh')

/** 中继 DS 账号缺头像时，用同名本地 DS 账号的头像兜底 */
export const localDsAvatarByName = (name: string): string => {
  if (!name) {
    return ''
  }
  return listLocalAccounts().find((account) => account.type === 'ds' && account.name === name)?.avatar ?? ''
}

/** 手动刷新账号列表时强制重拉 DS 头像，避免一直用旧图标 */
export const refreshLocalAccountAvatars = () => {
  const api = bridge()
  if (!api?.refreshDsProfile) {
    return
  }
  for (const account of listLocalAccounts()) {
    if (account.type === 'ds' && account.token && !isPerfTestAccount(account.id)) {
      api.refreshDsProfile(account.id, true)
    }
  }
}

/** 旧版单 API Key 迁成第一个 API 账号；只迁一次 */
export const migrateLegacyApiKey = (key: string): boolean => {
  if (!key.trim()) {
    return false
  }
  const api = bridge()
  if (api?.migrateLegacyApi) {
    const result = parseResult(api.migrateLegacyApi(key))
    return result.ok && result.migrated === true
  }
  const list = webLoad()
  if (list.some((item) => item.type === 'api')) {
    return false
  }
  list.push({ ...webAccount('api', translate('defaultApiAccountName')), key: key.trim(), baseUrl: 'https://api.deepseek.com' })
  webSave(list)
  return true
}

export const addApiAccount = (name: string, key: string, baseUrl: string): Result => {
  const api = bridge()
  if (api?.addApi) {
    const result = parseResult(api.addApi(name, key, baseUrl))
    notifyLocalAccountsChanged()
    return result
  }
  const list = webLoad()
  const account = {
    ...webAccount('api', name.trim() || translate('defaultApiAccountName')),
    key: key.trim(),
    baseUrl: baseUrl.trim() || 'https://api.deepseek.com',
  }
  list.push(account)
  webSave(list)
  return { ok: true, account }
}

export const addDshAccount = (name: string, token: string, avatar: string, email: string): Result => {
  const api = bridge()
  if (api?.addDsh) {
    const result = parseResult(api.addDsh(name, token, avatar, email))
    notifyLocalAccountsChanged()
    return result
  }
  const list = webLoad()
  const account = { ...webAccount('dsh', name || translate('defaultDshAccountName')), token, avatar, email }
  list.push(account)
  webSave(list)
  return { ok: true, account }
}

export const addDsAccount = (
  name: string,
  token: string,
  avatar: string,
  uid = '',
  imported = false
): Result => {
  const api = bridge()
  if (api?.addDs) {
    const result =
      imported && api.addDsImported
        ? parseResult(api.addDsImported(name, token, avatar, uid))
        : parseResult(api.addDs(name, token, avatar))
    notifyLocalAccountsChanged()
    return result
  }
  const list = webLoad()
  const existing = list.find((item) => item.type === 'ds' && item.token === token)
  if (existing) {
    if (!existing.name && name) {existing.name = name}
    if (!existing.avatar && avatar) {existing.avatar = avatar}
    if (uid) {existing.uid = uid}
    webSave(list)
    return { ok: true, account: existing }
  }
  const account = { ...webAccount('ds', name || translate('defaultDsAccountName')), token, avatar, ...(uid ? { uid } : {}) }
  list.push(account)
  webSave(list)
  return { ok: true, account }
}

export const renameLocalAccount = (id: string, name: string): Result => {
  if (isPerfTestAccount(id)) {
    return { ok: false, error: translate('perfTestAccountReadonly') }
  }
  const api = bridge()
  if (api?.rename) {
    const result = parseResult(api.rename(id, name))
    notifyLocalAccountsChanged()
    return result
  }
  const list = webLoad()
  const account = list.find((item) => item.id === id)
  if (!account) {
    return { ok: false, error: translate('accountNotFound') }
  }
  account.name = name.trim() || account.name
  webSave(list)
  notifyLocalAccountsChanged()
  return { ok: true, account }
}

export const removeLocalAccount = (id: string): Result => {
  if (isPerfTestAccount(id)) {
    return { ok: false, error: translate('perfTestAccountReadonly') }
  }
  const api = bridge()
  if (api?.remove) {
    const result = parseResult(api.remove(id))
    notifyLocalAccountsChanged()
    return result
  }
  webSave(webLoad().filter((item) => item.id !== id))
  return { ok: true }
}

export const setLocalAccountModels = (id: string, models: string[]): Result => {
  if (isPerfTestAccount(id)) {
    return { ok: false, error: translate('perfTestAccountReadonly') }
  }
  const api = bridge()
  if (api?.setModels) {
    const result = parseResult(api.setModels(id, JSON.stringify(models)))
    notifyLocalAccountsChanged()
    return result
  }
  const list = webLoad()
  const account = list.find((item) => item.id === id)
  if (!account) {
    return { ok: false, error: translate('accountNotFound') }
  }
  if (account.type === 'ds' && models.length === 0) {
    return { ok: false, error: translate('dsAccountModelsRequired') }
  }
  account.models = models
  if (models.length === 0) {
    account.defaultModel = ''
  } else if (!models.includes(account.defaultModel)) {
    account.defaultModel = models[0]
  }
  webSave(list)
  notifyLocalAccountsChanged()
  return { ok: true, account }
}

export const setLocalAccountEnabled = (id: string, enabled: boolean): Result => {
  if (isPerfTestAccount(id)) {
    return { ok: false, error: translate('perfTestAccountReadonly') }
  }
  const api = bridge()
  if (api?.setEnabled) {
    const result = parseResult(api.setEnabled(id, enabled))
    notifyLocalAccountsChanged()
    return result
  }
  const list = webLoad()
  const account = list.find((item) => item.id === id)
  if (!account) {
    return { ok: false, error: translate('accountNotFound') }
  }
  account.enabled = enabled
  webSave(list)
  notifyLocalAccountsChanged()
  return { ok: true, account }
}

export const setLocalAccountDefaultModel = (id: string, model: string): Result => {
  if (isPerfTestAccount(id)) {
    return { ok: false, error: translate('perfTestAccountReadonly') }
  }
  const api = bridge()
  if (api?.setDefaultModel) {
    const result = parseResult(api.setDefaultModel(id, model))
    notifyLocalAccountsChanged()
    return result
  }
  const list = webLoad()
  const account = list.find((item) => item.id === id)
  if (!account || !account.models.includes(model)) {
    return { ok: false, error: translate('modelNotEnabled') }
  }
  account.defaultModel = model
  webSave(list)
  notifyLocalAccountsChanged()
  return { ok: true, account }
}

/* ------------------------------------------------------------ 余额 */

type BalanceWaiter = (payload: LocalAccountBalance) => void
const balanceWaiters = new Map<string, BalanceWaiter>()

const installBalanceSink = () => {
  const holder = window as unknown as {
    __dsLocalAccountBalance?: (payload: LocalAccountBalance) => void
  }
  holder.__dsLocalAccountBalance = (payload) => {
    invalidateLocalAccountsCache()
    const waiter = payload?.id ? balanceWaiters.get(payload.id) : undefined
    if (waiter) {
      balanceWaiters.delete(payload.id)
      waiter(payload)
    }
  }
}
installBalanceSink()

/** 查询单个账号余额；原生不可用时返回错误 */
export const refreshLocalAccountBalance = (id: string): Promise<LocalAccountBalance> => {
  const api = bridge()
  if (!api?.refreshBalance) {
    return Promise.resolve({ id, ok: false, error: translate('balanceNativeRequired') })
  }
  return new Promise((resolve) => {
    const timer = window.setTimeout(() => {
      balanceWaiters.delete(id)
      resolve({ id, ok: false, error: translate('balanceTimeout') })
    }, 20_000)
    balanceWaiters.set(id, (payload) => {
      window.clearTimeout(timer)
      resolve(payload)
    })
    // 不能把 JavascriptInterface 方法摘出来单独调用，必须挂在 bridge 上
    api.refreshBalance?.(id)
  })
}

/* ------------------------------------------------------------ DS 网页登录 */

type DsLoginResult = { ok: boolean; error?: string; account?: LocalAccount }
let dsLoginResolver: ((result: DsLoginResult) => void) | null = null

const installDsLoginSink = () => {
  const holder = window as unknown as { __dsDsLogin?: (payload: DsLoginResult) => void }
  holder.__dsDsLogin = (payload) => {
    if (payload?.ok) {
      invalidateLocalAccountsCache()
    }
    const resolve = dsLoginResolver
    dsLoginResolver = null
    resolve?.(payload)
  }
}
installDsLoginSink()

/** 打开内置网页登录，成功返回新增的 DS 账号 */
export const loginDsAccount = (accountId = ''): Promise<DsLoginResult> => {
  const api = bridge()
  if (!api?.loginDs) {
    return Promise.resolve({ ok: false, error: translate('dsLoginNativeRequired') })
  }
  return new Promise((resolve) => {
    const timer = window.setTimeout(() => {
      if (dsLoginResolver === resolver) {
        dsLoginResolver = null
      }
      resolve({ ok: false, error: translate('loginTimeout') })
    }, 5 * 60_000)
    const resolver = (payload: DsLoginResult) => {
      window.clearTimeout(timer)
      if (dsLoginResolver === resolver) {
        dsLoginResolver = null
      }
      resolve(payload)
    }
    dsLoginResolver = resolver
    api.loginDs?.(accountId)
  })
}

/* ------------------------------------------------------------ 当前本地账号 */

const ACTIVE_LOCAL_KEY = 'chat-demo:active-local-account'

/** 本地聊天可用的账号（API / DSH）；DS 网页账号有独立数据源，不在这里选 */
export const localChatAccounts = (): LocalAccount[] =>
  listLocalAccounts().filter(
    (account) => account.type !== 'ds' && account.enabled !== false && account.models.length > 0
  )

const authOf = (account: LocalAccount | null): LocalAuthOverride | null => {
  if (!account || account.type === 'ds') {
    return null
  }
  return account.type === 'dsh'
    ? { mode: 'account', token: account.token, baseUrl: null }
    : { mode: 'apikey', apiKey: account.key, baseUrl: account.baseUrl || null }
}

/** 本地源/远程源切换时同步给鉴权层；远程源清空，避免串用本地账号 */
export const syncAmbientLocalAuth = (isLocal: boolean) => {
  setAmbientLocalAuth(isLocal ? authOf(getActiveLocalAccount()) : null)
}

export const setActiveLocalAccount = (id: string) => {
  try {
    localStorage.setItem(ACTIVE_LOCAL_KEY, id)
  } catch {
    // 忽略
  }
  setAmbientLocalAuth(authOf(getActiveLocalAccount()))
  notifyLocalAccountsChanged()
}

/** 当前用于本地聊天的账号；没有显式选择时取第一个 API/DSH 账号 */
export const getActiveLocalAccount = (): LocalAccount | null => {
  const accounts = localChatAccounts()
  if (accounts.length === 0) {
    return null
  }
  let id = ''
  try {
    id = localStorage.getItem(ACTIVE_LOCAL_KEY) || ''
  } catch {
    id = ''
  }
  return accounts.find((account) => account.id === id) ?? accounts[0]
}

/* ------------------------------------------------------------ 多 DSH 登录 */

type DshAuthBridge = { loginDsh?: () => void }
const dshAuthBridge = (): DshAuthBridge | undefined =>
  (window as unknown as { AndroidAuth?: DshAuthBridge }).AndroidAuth

let dshLoginResolver: ((result: Result) => void) | null = null
const installDshLoginSink = () => {
  const holder = window as unknown as { __dsDshLogin?: (payload: Result) => void }
  holder.__dsDshLogin = (payload) => {
    if (payload?.ok) {
      invalidateLocalAccountsCache()
    }
    const resolve = dshLoginResolver
    dshLoginResolver = null
    resolve?.(payload)
  }
}
installDshLoginSink()

/** 再登录一个 DSH 账号，成功后由原生写入 LocalAccounts */
export const loginDshAccount = (): Promise<Result> => {
  const api = dshAuthBridge()
  if (!api?.loginDsh) {
    return Promise.resolve({ ok: false, error: translate('dshLoginNativeRequired') })
  }
  return new Promise((resolve) => {
    const timer = window.setTimeout(() => {
      dshLoginResolver = null
      resolve({ ok: false, error: translate('loginTimeout') })
    }, 5 * 60_000)
    dshLoginResolver = (payload) => {
      window.clearTimeout(timer)
      resolve(payload)
    }
    api.loginDsh?.()
  })
}
