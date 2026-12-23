import {
  ensureRelayToken,
  normalizeUrl,
  relayKey,
  syncServer,
  useRelay,
  type InterfaceRef,
  type ServiceKind,
} from './relay.js'
import { translate } from '../i18n/index.js'
import { getActiveLocalAccount, listLocalAccounts } from './localAccounts.js'
import { isDsSource } from './client/dsWeb.js'
import { useSources } from './client/sources.js'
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

/** 语音服务默认出口：优先 DSH 账号，其次官方 API 账号，最后才是本地模型 */
export const defaultSpeechRef = (): InterfaceRef => {
  const accounts = listLocalAccounts().filter((account) => account.enabled !== false)
  const dsh = accounts.find((account) => account.type === 'dsh')
  if (dsh) {
    return { kind: 'dsh', id: dsh.id }
  }
  const api = accounts.find((account) => account.type === 'api')
  if (api) {
    return { kind: 'api', id: api.id }
  }
  return { kind: 'local', id: 'local' }
}

/**
 * DS 账号语音接口：用户手动配置过且仍有效时优先，
 * 否则按 DSH 账号 → 官方 API → 本地模型的顺序取默认出口。
 */
export const resolveDsSpeechRef = (): InterfaceRef => {
  const configured = useRelay.getState().dsSpeechRef
  if (configured && interfaceRefExists(configured)) {
    return configured
  }
  return defaultSpeechRef()
}

/** 当前源下实际生效的语音服务：DS 源走专用语音设置，其余源走语音接口路由，无配置时回落默认 */
export const resolveVoiceServiceRef = (): InterfaceRef => {
  const active = useSources.getState().activeSource
  if (isDsSource(active)) {
    return resolveDsSpeechRef()
  }
  const refs = resolveServiceRefs('speech')
  if (refs.length > 0) {
    return refs[0]
  }
  return defaultSpeechRef()
}

/** 某个接口的地址和鉴权头 */
export const authForInterface = async (
  ref: InterfaceRef,
  style: 'anthropic' | 'bearer'
): Promise<{ base: string | null; headers: Record<string, string> }> => {
  if (ref.kind === 'local') {
    throw new Error(translate('interfaceLocalAsrNoNetwork'))
  }
  if (ref.kind === 'relay') {
    const server = useRelay.getState().servers.find((item) => item.id === ref.id)
    if (!server) {
      throw new Error(translate('relayServerNotFound'))
    }
    const ready = await ensureRelayToken(server)
    return {
      base: `${normalizeUrl(ready.url)}/api/v1/proxy`,
      headers: { 'x-relay-token': relayKey(ready) },
    }
  }
  const account = listLocalAccounts().find((item) => item.id === ref.id)
  if (!account || account.enabled === false) {
    throw new Error(translate('interfaceAccountUnavailable'))
  }
  if (ref.kind === 'dsh') {
    if (!account.token) {
      throw new Error(translate('dshAccountNotSignedIn'))
    }
    return { base: null, headers: { 'x-dsh-auth-token': account.token } }
  }
  if (!account.key) {
    throw new Error(translate('apiKeyEmpty'))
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
