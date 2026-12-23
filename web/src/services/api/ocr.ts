import { translate } from '../../i18n/index.js'
import { API_ORIGIN, request } from './client.js'
import { resolveAuth } from './auth.js'
import { authForInterface, resolveServiceRefs } from '../interfaceTargets.js'

/** 清理 OCR 逐页输出中的 ref / box 坐标标记，只保留识别出的文字 */
const cleanOcrText = (text: string): string =>
  text
    .replace(/<｜(?:ref|box)｜>\s*\[\[[^\]]*\]\]/g, '')
    .replace(/<｜\/?(ref|box)｜>/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

const ocrAuths = async (apiKey: string) => {
  const refs = resolveServiceRefs('parse')
  const list: { base: string | null; headers: Record<string, string> }[] = []
  for (const ref of refs) {
    try {
      list.push(await authForInterface(ref, 'bearer'))
    } catch {
      // 跳过不可用出口
    }
  }
  if (list.length === 0) {
    list.push(await resolveAuth('parse', apiKey, 'bearer'))
  }
  return list
}

type OcrResponse = {
  pages?: { index?: number; text?: string }[]
  error?: { message?: string }
}

/**
 * DeepSeek OCR API：POST {base}/v1/tools/ocr，multipart/form-data。
 * 出口与文件解析一致（resolveServiceRefs('parse')），返回按页拼接的识别文字。
 */
export const ocrImage = async (
  apiKey: string,
  file: File,
  signal?: AbortSignal
): Promise<string> => {
  const auths = await ocrAuths(apiKey)
  let lastError: unknown = new Error(translate('noOcrInterface'))
  for (const auth of auths) {
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError')
    }
    const form = new FormData()
    form.append('purpose', 'text_recognition')
    form.append('file', file, file.name || 'image.png')
    try {
      const response = await request(`${auth.base ?? API_ORIGIN}/v1/tools/ocr`, {
        method: 'POST',
        headers: auth.headers,
        body: form,
        signal,
      })
      const raw = (await response.text()).trim()
      let body: OcrResponse
      try {
        body = JSON.parse(raw) as OcrResponse
      } catch {
        throw new Error(translate('ocrInvalidResponse'))
      }
      if (body.error?.message) {
        throw new Error(body.error.message)
      }
      const pages = Array.isArray(body.pages) ? body.pages : []
      return cleanOcrText(
        pages
          .slice()
          .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
          .map((page) => page.text ?? '')
          .join('\n\n')
      )
    } catch (error) {
      if (signal?.aborted) {
        throw error
      }
      lastError = error
    }
  }
  throw lastError
}
