import { getVisibleMessages } from '../chat/branches.js'
import { loadFile } from '../chat/db.js'
import type { Session, UserMessage } from '../chat/types.js'
import { buildReplyView, type ReplyView } from '../chat/view.js'
import { fetchRemoteBlob } from '../remoteFiles.js'

export type ShareRenderFile = {
  name: string
  size: number
  isImage: boolean
  dataUrl?: string
}

export type ShareRenderSource = {
  url: string
  title: string
  siteName?: string
  siteIcon?: string | null
}

export type ShareRenderGroup = {
  question: string
  files: ShareRenderFile[]
  markdown: string
  sources: ShareRenderSource[]
  resultCount: number
  thought: boolean
  thinkingSeconds?: number
}

export type SharePayload = {
  title: string
  url: string
  groups: ShareRenderGroup[]
}

const blobToDataUrl = (blob: Blob): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? ''))
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(blob)
  })

const SHARE_IMAGE_MAX_SIDE = 720
const SHARE_IMAGE_SOFT_BYTES = 180 * 1024

const shrinkImageDataUrl = async (blob: Blob): Promise<string> => {
  if (blob.size <= SHARE_IMAGE_SOFT_BYTES) {
    return blobToDataUrl(blob)
  }
  let objectUrl = ''
  try {
    objectUrl = URL.createObjectURL(blob)
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image()
      img.onload = () => resolve(img)
      img.onerror = () => reject(new Error('image load failed'))
      img.src = objectUrl
    })
    const width = image.naturalWidth || image.width
    const height = image.naturalHeight || image.height
    if (!width || !height) {
      return await blobToDataUrl(blob)
    }
    const scale = Math.min(1, SHARE_IMAGE_MAX_SIDE / Math.max(width, height))
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(width * scale))
    canvas.height = Math.max(1, Math.round(height * scale))
    const ctx = canvas.getContext('2d')
    if (!ctx) {
      return await blobToDataUrl(blob)
    }
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height)
    const data = canvas.toDataURL('image/jpeg', 0.85)
    if (data && data.length > 32 && data.length < blob.size * 1.4) {
      return data
    }
    return await blobToDataUrl(blob)
  } catch {
    return ''
  } finally {
    if (objectUrl) {
      try {
        URL.revokeObjectURL(objectUrl)
      } catch {
        // 忽略释放失败
      }
    }
  }
}

const fileData = async (file: UserMessage['files'][number]): Promise<ShareRenderFile> => {
  const name = typeof file?.name === 'string' && file.name ? file.name : 'file'
  const mime = typeof file?.mimeType === 'string' ? file.mimeType : ''
  const isImage =
    file?.isImage === true ||
    /^image\//i.test(mime) ||
    /\.(png|jpe?g|webp|gif|bmp|heic|heif)$/i.test(name)
  let dataUrl: string | undefined
  // 分享页只展示图片原件；旧版本迁移过来的大附件（文档/压缩包等）不转 base64，避免载荷暴涨
  if (isImage && file?.id) {
    let blob: Blob | undefined
    try {
      blob = await loadFile(file.id)
    } catch {
      blob = undefined
    }
    if (!blob && file.remoteUrl) {
      try {
        blob = await fetchRemoteBlob(file.remoteUrl)
      } catch {
        blob = undefined
      }
    }
    if (blob && blob.size > 0) {
      const data = await shrinkImageDataUrl(blob)
      if (data) {
        dataUrl = data
      }
    }
  }
  return {
    name,
    size: typeof file?.size === 'number' && Number.isFinite(file.size) ? file.size : 0,
    isImage,
    ...(dataUrl ? { dataUrl } : {}),
  }
}

const secondsOf = (message: Extract<Session['messages'][number], { role: 'assistant' }>) => {
  const blocks = Array.isArray(message.blocks)
    ? message.blocks.filter((block) => block && typeof block === 'object')
    : []
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const block = blocks[index]
    if (block.type !== 'thinking') {continue}
    if (block.elapsedSeconds) {return Math.max(1, Math.round(block.elapsedSeconds))}
    if (block.startedAt && block.endedAt) {
      return Math.max(1, Math.round((block.endedAt - block.startedAt) / 1000))
    }
  }
  return undefined
}

/** 把选中的回答组整理成离屏分享页所需的渲染数据（图片转 data URL，可独立渲染） */
export const buildSharePayload = async (
  session: Session,
  selected: Set<string>,
  title: string,
  url: string
): Promise<SharePayload> => {
  const groups: ShareRenderGroup[] = []
  let question: UserMessage | null = null
  for (const message of getVisibleMessages(session)) {
    if (message.role === 'user') {
      question = message
      continue
    }
    const current = question
    question = null
    if (!selected.has(message.id) || !current) {
      continue
    }
    let view: ReplyView
    try {
      view = buildReplyView(message, false)
    } catch {
      const blocks = Array.isArray(message.blocks)
        ? message.blocks.filter((block) => block && typeof block === 'object')
        : []
      const markdown = blocks
        .map((block) => {
          const text = (block as { text?: unknown }).text
          return block.type === 'text' && typeof text === 'string' ? text : ''
        })
        .filter(Boolean)
        .join('\n\n')
      view = { steps: [], answer: markdown ? { markdown, text: markdown } : null, sources: [], searchResults: [] }
    }
    const sources: ShareRenderSource[] = view.sources.map((source) => ({
      url: typeof source.url === 'string' ? source.url : '',
      title: typeof source.title === 'string' ? source.title : '',
      siteName: typeof source.siteName === 'string' ? source.siteName : '',
      siteIcon: source.siteIcon ?? null,
    }))
    const currentFiles = Array.isArray(current.files) ? current.files : []
    const rawBlocks = Array.isArray(message.blocks) ? message.blocks : []
    groups.push({
      question: typeof current.content === 'string' ? current.content : String(current.content ?? ''),
      files: await Promise.all(currentFiles.map((file) => fileData(file).catch(() => ({
        name: typeof file?.name === 'string' ? file.name : 'file',
        size: 0,
        isImage: false,
      })))),
      markdown: typeof view.answer?.markdown === 'string' ? view.answer.markdown : '',
      sources,
      resultCount: view.searchResults.length,
      thought: rawBlocks.some((block) => block && typeof block === 'object' && block.type === 'thinking'),
      thinkingSeconds: secondsOf(message),
    })
  }
  return { title, url, groups }
}
