import { getVisibleMessages } from '../chat/branches.js'
import { loadFile } from '../chat/db.js'
import type { Session, UserMessage } from '../chat/types.js'
import { buildReplyView } from '../chat/view.js'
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

const fileData = async (file: UserMessage['files'][number]): Promise<ShareRenderFile> => {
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
  return {
    name: file.name,
    size: file.size,
    isImage: file.isImage,
    ...(blob ? { dataUrl: await blobToDataUrl(blob) } : {}),
  }
}

const secondsOf = (message: Extract<Session['messages'][number], { role: 'assistant' }>) => {
  for (let index = message.blocks.length - 1; index >= 0; index -= 1) {
    const block = message.blocks[index]
    if (block.type !== 'thinking') continue
    if (block.elapsedSeconds) return Math.max(1, Math.round(block.elapsedSeconds))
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
    const view = buildReplyView(message, false)
    const sources: ShareRenderSource[] = view.sources.map((source) => ({
      url: source.url,
      title: source.title,
      siteName: source.siteName,
      siteIcon: source.siteIcon ?? null,
    }))
    groups.push({
      question: current.content,
      files: await Promise.all(current.files.map(fileData)),
      markdown: view.answer?.markdown ?? '',
      sources,
      resultCount: view.searchResults.length,
      thought: message.blocks.some((block) => block.type === 'thinking'),
      thinkingSeconds: secondsOf(message),
    })
  }
  return { title, url, groups }
}
