import { translate } from '../../i18n/index.js'
import { resolveAuth } from './auth.js'
import { ApiError, API_ORIGIN, request } from './client.js'
import { useSources } from '../client/sources.js'
import { isDsSource } from '../client/dsWeb.js'
import type { InterfaceRef } from '../relay.js'
import {
  authForInterface,
  resolveDsSpeechRef,
  resolveServiceRefs,
  resolveVoiceServiceRef,
} from '../interfaceTargets.js'
import {
  downloadLocalAsrModel,
  LOCAL_DEFAULT_MODEL,
  localAsrStatus,
  localAsrSupported,
  selectedLocalAsrModel,
  transcribeLocalAsr,
} from '../localAsr.js'

/**
 * 语音接口：
 * - ASR：POST /v1/tools/asr，multipart 上传 WAV / Ogg Opus，一次返回全文
 * - TTS：POST /v1/tools/tts，返回音频字节流（产出首帧后即返回 200）
 * 鉴权都用 Authorization: Bearer。
 */
const TOOLS_PATH = '/v1/tools'

type SpeechAuth = { base: string | null; headers: Record<string, string> }

/** 语音接口按设置顺序尝试；DS 账号使用单独的语音接口 */
const speechAuths = async (apiKey: string): Promise<SpeechAuth[]> => {
  const active = useSources.getState().activeSource
  const isDs = isDsSource(active)
  const list: SpeechAuth[] = []
  const pushRef = async (ref: InterfaceRef | null) => {
    if (!ref || ref.kind === 'local') {
      return
    }
    try {
      list.push(await authForInterface(ref, 'bearer'))
    } catch {
      // 单个接口不可用就继续下一个
    }
  }
  if (isDs) {
    await pushRef(resolveDsSpeechRef())
    // 语音识别走本地时，朗读等语音合成仍使用普通语音服务出口
    if (list.length === 0) {
      for (const ref of resolveServiceRefs('speech')) {
        await pushRef(ref)
      }
    }
  } else {
    for (const ref of resolveServiceRefs('speech')) {
      await pushRef(ref)
    }
  }
  if (list.length === 0) {
    const auth = await resolveAuth('speech', apiKey, 'bearer')
    list.push({ base: auth.base, headers: auth.headers })
  }
  return list
}

export type TtsVoice = 'stella' | 'tide'

/** TTS 输出的裸 PCM 参数：24kHz、单声道、16-bit 小端 */
export const TTS_SAMPLE_RATE = 24000

/** 语音识别：audio 为 WAV（单声道 16-bit PCM）或 Ogg Opus，时长不超过 120 秒、大小不超过 8 MiB */
export const transcribe = async (
  apiKey: string,
  audio: Blob,
  signal?: AbortSignal
): Promise<string> => {
  const speechRef = resolveVoiceServiceRef()
  if (speechRef.kind === 'local') {
    const modelId = selectedLocalAsrModel() || LOCAL_DEFAULT_MODEL
    if (!localAsrSupported()) {
      return transcribeLocalAsr(audio, modelId, signal)
    }
    let status = localAsrStatus(modelId)
    if (!status.ready) {
      if (!status.downloading) {
        downloadLocalAsrModel(modelId)
      }
      status = localAsrStatus(modelId)
      if (!status.ready) {
        throw new Error(
          status.downloading
            ? translate('speechLocalDownloading')
            : translate('speechLocalDownloadFailed')
        )
      }
    }
    return transcribeLocalAsr(audio, modelId, signal)
  }
  const auths = await speechAuths(apiKey)
  let lastError: unknown = new Error(translate('speechNoInterface'))
  for (const auth of auths) {
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError')
    }
    const form = new FormData()
    form.append('file', audio, 'recording.wav')
    try {
      const response = await request(`${auth.base ?? API_ORIGIN}${TOOLS_PATH}/asr`, {
        method: 'POST',
        headers: auth.headers,
        body: form,
        signal,
      })
      const raw = await response.text()
      let body: unknown
      try {
        body = JSON.parse(raw)
      } catch {
        throw new ApiError('protocol', raw)
      }
      if (
        typeof body !== 'object' ||
        body === null ||
        !('text' in body) ||
        typeof body.text !== 'string'
      ) {
        throw new ApiError('protocol', raw)
      }
      return body.text
    } catch (error) {
      if (signal?.aborted) {
        throw error
      }
      lastError = error
    }
  }
  throw lastError
}

/** 语音合成：返回裸 PCM 字节流；服务端默认过滤代码块、表格、引用标记与长公式 */
export const synthesize = async (
  apiKey: string,
  text: string,
  voice: TtsVoice,
  signal: AbortSignal
): Promise<ReadableStream<Uint8Array>> => {
  const auths = await speechAuths(apiKey)
  let lastError: unknown = new Error(translate('speechNoInterface'))
  for (const auth of auths) {
    if (signal.aborted) {
      throw new DOMException('Aborted', 'AbortError')
    }
    try {
      const response = await request(`${auth.base ?? API_ORIGIN}${TOOLS_PATH}/tts`, {
        method: 'POST',
        headers: { ...auth.headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, voice_id: voice, format: 'pcm', filter_markdown: true }),
        signal,
      })
      if (!response.body) {
        throw new ApiError('protocol', await response.text())
      }
      return response.body
    } catch (error) {
      if (signal.aborted) {
        throw error
      }
      lastError = error
    }
  }
  throw lastError
}
