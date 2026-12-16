import { translate } from '../i18n/index.js'
import { listLocalAccounts } from './localAccounts.js'
import { resolveVoiceServiceRef } from './interfaceTargets.js'
import { prepareLocalAsrOnUse } from './localAsr.js'
import { useRelay, type InterfaceRef } from './relay.js'
import { showToast } from '../components/base/toastState.js'

const HINT_KEY = 'chat-demo:voice-service-hint-shown'
let hintShown = false

export const describeVoiceService = (ref: InterfaceRef = resolveVoiceServiceRef()): string => {
  if (ref.kind === 'local') {
    return translate('localSpeech')
  }
  if (ref.kind === 'relay') {
    const server = useRelay.getState().servers.find((item) => item.id === ref.id)
    return server?.name || server?.url || translate('relaySectionTitle')
  }
  const account = listLocalAccounts().find((item) => item.id === ref.id)
  if (account?.name) {
    return account.name
  }
  return ref.kind === 'dsh' ? 'DSH' : 'API'
}

/**
 * 首次按下语音识别按钮：按需准备本地模型，并轻提示当前语音服务配置。
 * 提示每个安装只出现一次，不弹窗打断。
 */
export const prepareVoiceServiceOnUse = (): void => {
  const ref = resolveVoiceServiceRef()
  // 首次使用语音输入时才把默认出口写入 DS 语音接口设置；未点击前保持空白
  if (!useRelay.getState().dsSpeechRef) {
    useRelay.getState().setDsSpeechRef(ref)
  }
  if (ref.kind === 'local') {
    prepareLocalAsrOnUse()
  }
  if (!hintShown) {
    try {
      hintShown = localStorage.getItem(HINT_KEY) === '1'
    } catch {
      // 存储不可用时本次运行只提示一次
    }
  }
  if (hintShown) {
    return
  }
  hintShown = true
  try {
    localStorage.setItem(HINT_KEY, '1')
  } catch {
    // 忽略
  }
  showToast({
    key: 'voiceServiceConfigToast',
    params: { service: describeVoiceService(ref) },
  })
}
