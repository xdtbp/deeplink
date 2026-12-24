/**
 * 附件下载：Android 交给原生弹系统「保存到哪里」选择器；
 * 网页环境退回浏览器下载（支持 File System Access 时也弹保存框）。
 */

import { translate } from '../i18n/index.js'

type SaveBridge = {
  saveFile?: (base64: string, name: string, mime: string) => boolean
  saveImageToAlbum?: (base64: string, name: string, mime?: string) => boolean
  beginSave?: (name: string, mime: string) => boolean
  appendSave?: (base64: string) => boolean
  endSave?: () => boolean
  abortSave?: () => boolean
  beginAlbum?: (name: string, mime: string) => boolean
  appendAlbum?: (base64: string) => boolean
  endAlbum?: () => boolean
  abortAlbum?: () => boolean
}

const bridge = (): SaveBridge | undefined =>
  (window as unknown as { AndroidFile?: SaveBridge }).AndroidFile

export const safeFileName = (name: string): string =>
  name.replace(/[\\/:*?"<>|]/g, '_').trim() || 'file'

const SAVE_CHUNK_SIZE = 256 * 1024

const blobToBase64 = (blob: Blob): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const dataUrl = reader.result as string
      const comma = dataUrl.indexOf(',')
      resolve(comma >= 0 ? dataUrl.slice(comma + 1) : '')
    }
    reader.onerror = () => reject(reader.error ?? new Error(translate('fileReadFailed')))
    reader.readAsDataURL(blob)
  })

const sendChunks = async (
  blob: Blob,
  append: (base64: string) => boolean | undefined
): Promise<boolean> => {
  for (let offset = 0; offset < blob.size; offset += SAVE_CHUNK_SIZE) {
    const base64 = await blobToBase64(blob.slice(offset, offset + SAVE_CHUNK_SIZE))
    if (append(base64) === false) {
      return false
    }
  }
  return true
}

type SavePickerWindow = Window & {
  showSaveFilePicker?: (options: {
    suggestedName?: string
    types?: { description: string; accept: Record<string, string[]> }[]
  }) => Promise<{
    createWritable: () => Promise<{ write: (data: Blob) => Promise<void>; close: () => Promise<void> }>
  }>
}

const pickAndSave = async (blob: Blob, name: string): Promise<boolean> => {
  const picker = (window as SavePickerWindow).showSaveFilePicker
  if (!picker) {
    return false
  }
  const handle = await picker({ suggestedName: name })
  const writable = await handle.createWritable()
  await writable.write(blob)
  await writable.close()
  return true
}

const anchorDownload = (blob: Blob, name: string) => {
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = name
  anchor.rel = 'noopener'
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000)
}

const IMAGE_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/bmp': '.bmp',
  'image/heic': '.heic',
  'image/heif': '.heif',
}

export const saveBlob = async (blob: Blob, name: string, mime = ''): Promise<void> => {
  let safeName = safeFileName(name)
  const api = bridge()
  const isImage =
    blob.type.startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp|heic|heif)$/i.test(safeName)
  if (isImage && !/\.[a-z0-9]{1,8}$/i.test(safeName)) {
    const ext = IMAGE_EXT[(blob.type || mime).toLowerCase().split(';')[0]] || '.png'
    safeName += ext
  }
  const resolvedMime = mime || blob.type || ''
  // 图片统一直接存系统相册，不弹保存位置选择器
  if (api?.saveImageToAlbum && isImage) {
    if (api.beginAlbum && api.appendAlbum && api.endAlbum) {
      if (!api.beginAlbum(safeName, resolvedMime)) {
        throw new Error(translate('imageSaveFailed'))
      }
      try {
        if (!(await sendChunks(blob, (chunk) => api.appendAlbum?.(chunk))) || api.endAlbum() === false) {
          throw new Error(translate('imageSaveFailed'))
        }
      } catch (error) {
        try {
          api.abortAlbum?.()
        } catch {
          // ignore cleanup failure
        }
        throw error
      }
      return
    }
    if (api.saveImageToAlbum(await blobToBase64(blob), safeName, resolvedMime) === false) {
      throw new Error(translate('imageSaveFailed'))
    }
    return
  }
  if (api?.saveFile) {
    if (api.beginSave && api.appendSave && api.endSave) {
      if (!api.beginSave(safeName, resolvedMime)) {
        throw new Error(translate('downloadFailed'))
      }
      try {
        if (!(await sendChunks(blob, (chunk) => api.appendSave?.(chunk))) || api.endSave() === false) {
          throw new Error(translate('downloadFailed'))
        }
      } catch (error) {
        try {
          api.abortSave?.()
        } catch {
          // ignore cleanup failure
        }
        throw error
      }
      return
    }
    if (api.saveFile(await blobToBase64(blob), safeName, resolvedMime) === false) {
      throw new Error(translate('downloadFailed'))
    }
    return
  }
  try {
    if (await pickAndSave(blob, safeName)) {
      return
    }
  } catch (error) {
    // 用户取消保存不算失败；其他情况（无用户手势、浏览器不支持）退回 <a download>
    if (error instanceof DOMException && error.name === 'AbortError') {
      return
    }
  }
  anchorDownload(blob, safeName)
}

/** 下载附件原件：先取回 blob，再交给原生 / 浏览器保存 */
export const downloadFileUrl = async (url: string, name: string): Promise<void> => {
  const response = await fetch(url)
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`)
  }
  await saveBlob(await response.blob(), name)
}
