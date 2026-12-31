/**
 * 附件下载：Android 交给原生弹系统「保存到哪里」选择器；
 * 网页环境退回浏览器下载（支持 File System Access 时也弹保存框）。
 */

import { isMyGo } from 'mygo-runtime'
import { translate } from '../i18n/index.js'
import { NativeBridge } from '../mygo.js'
import { beginKeepAlive, endKeepAlive } from './power.js'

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

/** 原生保存缓冲区是单实例：串行执行保存任务，避免连续/并发点击下载时相互清空文件 */
let saveChain: Promise<unknown> = Promise.resolve()
const runSaveExclusive = <T>(task: () => Promise<T>): Promise<T> => {
  const run = saveChain.then(task, task)
  saveChain = run.then(
    () => undefined,
    () => undefined
  )
  return run
}

const saveBlobInner = async (blob: Blob, name: string, mime = ''): Promise<void> => {
  beginKeepAlive('download')
  try {
  if (hasAsyncNativeSave()) {
    const target = await prepareStreamSave(name, blob.type || '', mime)
    if (target) {
      try {
        for (let offset = 0; offset < blob.size; offset += SAVE_CHUNK_SIZE) {
          const base64 = await blobToBase64(blob.slice(offset, offset + SAVE_CHUNK_SIZE))
          if ((await target.append(base64)) === false) {
            throw new Error(translate(target.image ? 'imageSaveFailed' : 'downloadFailed'))
          }
        }
        if ((await target.end()) === false) {
          throw new Error(translate(target.image ? 'imageSaveFailed' : 'downloadFailed'))
        }
        return
      } catch (error) {
        target.abort()
        throw error
      }
    }
  }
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
  } finally {
    endKeepAlive()
  }
}

export const saveBlob = (blob: Blob, name: string, mime = ''): Promise<void> =>
  runSaveExclusive(() => saveBlobInner(blob, name, mime))

const bytesToBase64 = (bytes: Uint8Array): string => {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode.apply(
      null,
      bytes.subarray(i, i + 0x8000) as unknown as number[]
    )
  }
  return btoa(binary)
}

type StreamSaveTarget = {
  name: string
  image: boolean
  append: (base64: string) => boolean | undefined | Promise<boolean | undefined>
  end: () => boolean | undefined | Promise<boolean | undefined>
  abort: () => void
}

const hasAsyncNativeSave = (): boolean => {
  try {
    return isMyGo() && typeof NativeBridge.fileBeginSave === 'function'
  } catch {
    return false
  }
}

/**
 * 原生壳存在流式保存接口时，直接按响应分块编码写入，避免整份附件驻留 WebView 内存。
 * 优先使用 MyGo 异步绑定：beta17+ 同步 XHR 无法可靠携带大请求体。
 */
const prepareStreamSave = async (
  name: string,
  blobType: string,
  mime: string
): Promise<StreamSaveTarget | null> => {
  const api = bridge()
  const asyncNative = hasAsyncNativeSave()
  if (!api && !asyncNative) {
    return null
  }
  let safeName = safeFileName(name)
  const isImage =
    blobType.startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp|heic|heif)$/i.test(safeName)
  if (isImage && !/\.[a-z0-9]{1,8}$/i.test(safeName)) {
    const ext = IMAGE_EXT[(blobType || mime).toLowerCase().split(';')[0]] || '.png'
    safeName += ext
  }
  const resolvedMime = mime || blobType || ''
  if (isImage && (asyncNative || api?.saveImageToAlbum)) {
    if (asyncNative) {
      if (!(await NativeBridge.fileBeginAlbum(safeName, resolvedMime))) {
        throw new Error(translate('imageSaveFailed'))
      }
      return {
        name: safeName,
        image: true,
        append: (chunk) => NativeBridge.fileAppendAlbum(chunk),
        end: () => NativeBridge.fileEndAlbum(),
        abort: () => {
          void NativeBridge.fileAbortAlbum().catch(() => undefined)
        },
      }
    }
    if (api?.beginAlbum && api.appendAlbum && api.endAlbum) {
      if (!api.beginAlbum(safeName, resolvedMime)) {
        throw new Error(translate('imageSaveFailed'))
      }
      return {
        name: safeName,
        image: true,
        append: (chunk) => api.appendAlbum?.(chunk),
        end: () => api.endAlbum?.(),
        abort: () => {
          try {
            api.abortAlbum?.()
          } catch {
            // ignore cleanup failure
          }
        },
      }
    }
    return null
  }
  if (asyncNative) {
    if (!(await NativeBridge.fileBeginSave(safeName, resolvedMime))) {
      throw new Error(translate('downloadFailed'))
    }
    return {
      name: safeName,
      image: false,
      append: (chunk) => NativeBridge.fileAppendSave(chunk),
      end: () => NativeBridge.fileEndSave(),
      abort: () => {
        void NativeBridge.fileAbortSave().catch(() => undefined)
      },
    }
  }
  if (api?.saveFile && api.beginSave && api.appendSave && api.endSave) {
    if (!api.beginSave(safeName, resolvedMime)) {
      throw new Error(translate('downloadFailed'))
    }
    return {
      name: safeName,
      image: false,
      append: (chunk) => api.appendSave?.(chunk),
      end: () => api.endSave?.(),
      abort: () => {
        try {
          api.abortSave?.()
        } catch {
          // ignore cleanup failure
        }
      },
    }
  }
  return null
}

/** 下载附件原件：原生环境流式分块写入，网页环境退回 Blob 保存 */
export const downloadFileUrl = async (url: string, name: string): Promise<void> => {
  beginKeepAlive('download')
  try {
  const response = await fetch(url)
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`)
  }
  const contentType = (response.headers.get('content-type') || '').split(';')[0].trim()
  if (response.body) {
    const body = response.body
    const handled = await runSaveExclusive(async () => {
      const target = await prepareStreamSave(name, contentType, contentType)
      if (!target) {
        return false
      }
      const reader = body.getReader()
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) {
            break
          }
          if (
            value &&
            value.byteLength > 0 &&
            (await target.append(bytesToBase64(value))) === false
          ) {
            throw new Error(translate(target.image ? 'imageSaveFailed' : 'downloadFailed'))
          }
        }
        if ((await target.end()) === false) {
          throw new Error(translate(target.image ? 'imageSaveFailed' : 'downloadFailed'))
        }
        return true
      } catch (error) {
        target.abort()
        throw error
      } finally {
        reader.releaseLock()
      }
    })
    if (handled) {
      return
    }
  }
  await saveBlob(await response.blob(), name, contentType)
  } finally {
    endKeepAlive()
  }
}
