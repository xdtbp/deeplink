import {
  ensureRelayToken,
  normalizeUrl,
  relayKey,
  syncServer,
  useRelay,
  type InterfaceRef,
  type ServiceKind,
} from './relay.js'
import { getActiveLocalAccount, listLocalAccounts } from './localAccounts.js'
import { useSettings } from './settings.js'

export type InterfaceOption = {
  value: string
  label: string
  ref: InterfaceRef
}

export const interfaceRefValue = (ref: InterfaceRef): string => `${ref.kind}:${ref.id}`

export const parseInterfaceValue = (value: string): InterfaceRef | null => {
  const index = value.indexOf(':')
  if (index <= 0) {
    return null
  }
  const kind = value.slice(0, index)
  const id = value.slice(index + 1)
  if (!id || (kind !== 'dsh' && kind !== 'api' && kind !== 'relay' && kind !== 'local')) {
    return null
  }
  return { kind, id }
}

/** 可配置接口：DSH 账号、官方 API Key、中继服务器（不含 DS 账号） */
export const interfaceOptions = (): InterfaceOption[] => {
  const accounts = listLocalAccounts()
  const servers = useRelay.getState().servers
  return [
    ...accounts
      .filter((account) => account.type === 'dsh' && account.enabled !== false)
      .map((account) => ({
        value: `dsh:${account.id}`,
        label: account.name,
        ref: { kind: 'dsh' as const, id: account.id },
      })),
    ...accounts
      .filter((account) => account.type === 'api' && account.enabled !== false)
      .map((account) => ({
        value: `api:${account.id}`,
        label: account.name,
        ref: { kind: 'api' as const, id: account.id },
      })),
    ...servers.map((server) => ({
      value: `relay:${server.id}`,
      label: server.name || server.url,
      ref: { kind: 'relay' as const, id: server.id },
    })),
  ]
}

export const interfaceRefExists = (ref: InterfaceRef): boolean => {
  if (ref.kind === 'local') {
    return true
  }
  if (ref.kind === 'relay') {
    return useRelay.getState().servers.some((server) => server.id === ref.id)
  }
  return listLocalAccounts().some(
    (account) => account.id === ref.id && account.enabled !== false
  )
}

const autoRefs = (): InterfaceRef[] => {
  const settings = useSettings.getState()
  if (settings.chatRelayId) {
    const server = syncServer()
    return server ? [{ kind: 'relay', id: server.id }] : []
  }
  const active = getActiveLocalAccount()
  const accounts = listLocalAccounts().filter((account) => account.enabled !== false)
  if (settings.authRoute === 'apikey') {
    const account =
      active?.type === 'api'
        ? active
        : accounts.find((item) => item.type === 'api')
    return account ? [{ kind: 'api', id: account.id }] : []
  }
  const account =
    active?.type === 'dsh'
      ? active
      : accounts.find((item) => item.type === 'dsh')
  return account ? [{ kind: 'dsh', id: account.id }] : []
}

/** 当前服务实际按顺序使用的接口；自动跟随时从模型出口推导 */
export const resolveServiceRefs = (kind: ServiceKind): InterfaceRef[] => {
  const relay = useRelay.getState()
  if (relay.followChatRoute) {
    return autoRefs()
  }
  const configured = relay.interfaceRoutes[kind] ?? []
  const valid = configured.filter(interfaceRefExists)
  return valid.length > 0 ? valid : autoRefs()
}

/** DS 账号语音接口：配置优先，否则第一个 DSH，再否则第一个 API */
export const resolveDsSpeechRef = (): InterfaceRef | null => {
  const configured = useRelay.getState().dsSpeechRef
  if (configured && interfaceRefExists(configured)) {
    return configured
  }
  const accounts = listLocalAccounts().filter((account) => account.enabled !== false)
  const dsh = accounts.find((account) => account.type === 'dsh')
  if (dsh) {
    return { kind: 'dsh', id: dsh.id }
  }
  const api = accounts.find((account) => account.type === 'api')
  if (api) {
    return { kind: 'api', id: api.id }
  }
  // 没有任何 DSH / API 账号与中继服务器时，语音识别只能走本地模型
  if (interfaceOptions().length === 0) {
    return { kind: 'local', id: 'local' }
  }
  return null
}

/** 某个接口的地址和鉴权头 */
export const authForInterface = async (
  ref: InterfaceRef,
  style: 'anthropic' | 'bearer'
): Promise<{ base: string | null; headers: Record<string, string> }> => {
  if (ref.kind === 'local') {
    throw new Error('本地 ASR 不走网络接口')
  }
  if (ref.kind === 'relay') {
    const server = useRelay.getState().servers.find((item) => item.id === ref.id)
    if (!server) {
      throw new Error('中继服务器不存在')
    }
    const ready = await ensureRelayToken(server)
    return {
      base: `${normalizeUrl(ready.url)}/api/v1/proxy`,
      headers: { 'x-relay-token': relayKey(ready) },
    }
  }
  const account = listLocalAccounts().find((item) => item.id === ref.id)
  if (!account || account.enabled === false) {
    throw new Error('接口账号不可用')
  }
  if (ref.kind === 'dsh') {
    if (!account.token) {
      throw new Error('DSH 账号未登录')
    }
    return { base: null, headers: { 'x-dsh-auth-token': account.token } }
  }
  if (!account.key) {
    throw new Error('API Key 为空')
  }
  const base = account.baseUrl ? account.baseUrl.trim().replace(/\/+$/, '') : null
  return {
    base,
    headers:
      style === 'anthropic'
        ? { 'x-api-key': account.key }
        : { Authorization: `Bearer ${account.key}` },
  }
}
