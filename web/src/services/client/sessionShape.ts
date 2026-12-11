import { getVisibleMessages } from '../chat/branches.js'
import { normalizeAnyBlocks } from '../chat/searchBlocks.js'
import { isImageAttachment } from '../../utils/fileType.js'
import type {
  AssistantMessage,
  FileAttachment,
  Message,
  ReplyBlock,
  Session,
  UserMessage,
} from '../chat/types.js'

/**
 * 复制会话时的「规范结构」。
 *
 * 复制有四条路径（本机→服务器、远端→本机、本地 DS→服务器、服务端 Job 复制），
 * 每条路径的源结构都不一样（本地 blocks / 服务端 blocks / 官方片段）。
 * 所有路径必须先把会话转成这里的规范形态，再落到目标：
 *
 * - `WireSession` 对准 v3 `POST /client/sessions/import` 的字段；
 * - `normalizeLocalSession` 对准本地 IndexedDB / 渲染层用的 `Session`；
 *
 * 这样任何一个方向多出来的字段（status、error、source、临时 id）都不会带进另一个方向。
 */

export type WireAttachment = {
  id: string
  name: string
  mime: string
  size: number
}

export type WireVersion = {
  id: string
  content: string
  thinking: string
  blocks: { type: string; text?: string; query?: string; results?: unknown[] }[]
  createdAt: number
}

export type WireMessage = {
  id: string
  role: 'user' | 'assistant'
  content: string
  createdAt: number
  files?: WireAttachment[]
  blocks?: WireVersion['blocks']
  thinking?: string
  versions?: WireVersion[]
  activeVersionId?: string
}

export type WireSession = {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  pinned: boolean
  messages: WireMessage[]
}

/** 本地块 → 服务端导入接受的 search/image_search 块（保留联想结果，丢掉协议细节） */
export const toWireBlocks = (blocks: ReplyBlock[]): WireVersion['blocks'] => {
  const output: WireVersion['blocks'] = []
  const tools = new Map<string, { kind: string; queries: string[] }>()
  for (const block of blocks) {
    if (block.type === 'text') {
      output.push({ type: 'text', text: block.text })
      continue
    }
    if (block.type === 'thinking') {
      output.push({ type: 'thinking', text: block.thinking })
      continue
    }
    if (block.type === 'server_tool_use') {
      const queries = block.input.action === 'search' ? block.input.queries : []
      tools.set(block.id, { kind: block.kind, queries })
      continue
    }
    if (block.type === 'web_search_tool_result') {
      const tool = tools.get(block.tool_use_id)
      if (!tool) {
        continue
      }
      const results = block.content.flatMap((item) =>
        item.type === 'web_search_result'
          ? [{ title: item.title, url: item.url, snippet: item.snippet }]
          : []
      )
      if (results.length > 0) {
        output.push({
          type: tool.kind === 'image_search' ? 'image_search' : 'search',
          query: tool.queries.join(' '),
          results,
        })
      }
    }
  }
  return output
}

const wireThinking = (blocks: WireVersion['blocks']): string =>
  blocks
    .filter((block) => block.type === 'thinking')
    .map((block) => String(block.text ?? ''))
    .join('')

const wireContent = (blocks: WireVersion['blocks']): string =>
  blocks
    .filter((block) => block.type === 'text')
    .map((block) => String(block.text ?? ''))
    .join('\n')

const toWireFiles = (files: FileAttachment[]): WireAttachment[] =>
  files
    .filter((file) => file.serverId)
    .map((file) => ({
      id: String(file.serverId),
      name: file.name,
      mime: file.mimeType,
      size: file.size,
    }))

/** 同一提问下的多个回答 → versions（超过 1 条才带 versions，单条按普通消息传） */
const versionsOf = (session: Session, message: AssistantMessage): WireVersion[] | null => {
  const siblings = session.messages.filter(
    (item): item is AssistantMessage =>
      item.role === 'assistant' && item.parentId === message.parentId
  )
  if (siblings.length < 2) {
    return null
  }
  return siblings.map((item) => {
    const blocks = toWireBlocks(item.blocks)
    return {
      id: item.id,
      createdAt: item.createdAt,
      content: wireContent(blocks),
      blocks,
      thinking: wireThinking(blocks),
    }
  })
}

/**
 * 本地会话 → 规范 wire 结构。
 * 只导出当前分支上的消息；同一提问的其它回答收进 `versions`，服务端据此保留版本。
 */
export const toWireSession = (session: Session): WireSession => {
  const messages: WireMessage[] = []
  for (const message of getVisibleMessages(session)) {
    if (message.role === 'user') {
      messages.push({
        id: message.id,
        role: 'user',
        content: message.content,
        createdAt: message.createdAt,
        files: toWireFiles(message.files),
      })
      continue
    }
    const blocks = toWireBlocks(message.blocks)
    const versions = versionsOf(session, message)
    const thinking = wireThinking(blocks)
    messages.push({
      id: message.id,
      role: 'assistant',
      createdAt: message.createdAt,
      content: wireContent(blocks),
      blocks,
      ...(thinking ? { thinking } : {}),
      ...(versions ? { versions, activeVersionId: message.id } : {}),
    })
  }
  return {
    id: session.id,
    title: session.title,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    pinned: session.pinned === true,
    messages,
  }
}

const normalizeFiles = (message: UserMessage): FileAttachment[] =>
  message.files.map((file) => {
    const isImage = isImageAttachment({
      isImage: file.isImage,
      mime: file.mimeType,
      name: file.name,
    })
    return {
      id: file.id,
      serverId: file.serverId ?? null,
      name: file.name,
      size: file.size,
      isImage,
      mimeType: file.mimeType,
      storageId: file.storageId ?? null,
      ...(file.remoteUrl ? { remoteUrl: file.remoteUrl } : {}),
    }
  })

/**
 * 任意来源的会话 → 本地规范 Session（写库/渲染前统一过一遍）。
 *
 * 只做「补齐与收敛」，不重建分支：`parentId` 指向不存在的消息时置空，
 * 保证树永远是一棵能渲染的树；块统一走 normalizeAnyBlocks，远端历史与本地块同构。
 */
export const normalizeLocalSession = (
  session: Session,
  options: { dropSource?: boolean } = {}
): Session => {
  const ids = new Set(session.messages.map((message) => message.id))
  const messages: Message[] = session.messages.map((message) => {
    const parentId = message.parentId && ids.has(message.parentId) ? message.parentId : null
    if (message.role === 'user') {
      return {
        id: message.id,
        role: 'user',
        content: message.content,
        files: normalizeFiles(message),
        createdAt: message.createdAt,
        parentId,
        ...(message.selectedChildId ? { selectedChildId: message.selectedChildId } : {}),
      }
    }
    const blocks = normalizeAnyBlocks(message.blocks)
    return {
      id: message.id,
      role: 'assistant',
      createdAt: message.createdAt,
      model: message.model ?? null,
      prefix: message.prefix === true,
      // 复制过来的回答一律视为已完成：远端不会保留流式中间态
      status: message.status === 'error' ? 'error' : 'done',
      blocks,
      parentId,
      ...(message.selectedChildId ? { selectedChildId: message.selectedChildId } : {}),
      ...(message.thinking === true ? { thinking: true } : {}),
      ...(message.search === true ? { search: true } : {}),
      ...(message.remoteMessageId ? { remoteMessageId: message.remoteMessageId } : {}),
      ...(message.remoteVersionId ? { remoteVersionId: message.remoteVersionId } : {}),
    }
  })
  const root =
    messages.find((message) => message.parentId === null)?.id ?? messages[0]?.id ?? null
  return {
    id: session.id,
    title: session.title,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    pinned: session.pinned === true,
    messages,
    rootMessageId: session.rootMessageId && ids.has(session.rootMessageId) ? session.rootMessageId : root,
    ...(options.dropSource || !session.source ? {} : { source: session.source }),
  }
}
