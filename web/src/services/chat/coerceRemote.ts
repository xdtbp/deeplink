import type { AssistantMessage, FileAttachment, Message, ReplyBlock, ReplyStatus, Session, UserMessage } from './types.js'

const STATUSES: ReplyStatus[] = ['pending', 'streaming', 'done', 'stopped', 'error']

/**
 * 服务端存的会话结构与客户端不完全一致（导入的 DeepSeek 数据尤其明显）：
 * - 消息没有 id
 * - 思考块用 `text` 而不是 `thinking`
 * - `rootMessageId: null` 在客户端表示「空会话」，会把消息全部隐藏
 * 这里统一补齐，拉到本地后就能正常渲染。
 */
export const coerceRemoteSession = (raw: unknown, fallbackId: string): Session | null => {
  if (!raw || typeof raw !== 'object') {
    return null
  }
  const src = raw as Record<string, unknown>
  const list = Array.isArray(src.messages) ? src.messages : []
  const messages: Message[] = []

  list.forEach((item, index) => {
    if (!item || typeof item !== 'object') {
      return
    }
    const msg = item as Record<string, unknown>
    const id = typeof msg.id === 'string' && msg.id ? msg.id : `${fallbackId}:${index}`
    const createdAt = typeof msg.createdAt === 'number' ? msg.createdAt : Date.now()
    const parentId = typeof msg.parentId === 'string' ? msg.parentId : null
    const child = typeof msg.selectedChildId === 'string' ? { selectedChildId: msg.selectedChildId } : {}

    // 服务端归档的附件字段与客户端不同：kind/mime，且没有 storageId（file id 本身就是归档 id）
    const rawFiles = Array.isArray(msg.files) ? msg.files : []
    const files: FileAttachment[] = rawFiles.map((entry, fileIndex) => {
      const item = entry as Record<string, unknown>
      const fileId =
        typeof item.id === 'string' && item.id ? item.id : `${fallbackId}:file:${fileIndex}`
      const mimeValue = item.mimeType ?? item.mime
      const mime = typeof mimeValue === 'string' ? mimeValue : ''
      const stored = item.storageId ?? item.storage_id
      const server = item.serverId ?? item.server_id
      return {
        id: fileId,
        serverId: typeof server === 'string' ? server : null,
        name: typeof item.name === 'string' ? item.name : fileId,
        size: typeof item.size === 'number' ? item.size : 0,
        isImage:
          typeof item.isImage === 'boolean'
            ? item.isImage
            : item.kind === 'image' || mime.startsWith('image/'),
        mimeType: mime,
        // 服务端 files 表的 id 可直接拿去签票据
        storageId: typeof stored === 'string' ? stored : fileId,
      }
    })

    if (msg.role === 'user') {
      const user: UserMessage = {
        id,
        role: 'user',
        createdAt,
        content: typeof msg.content === 'string' ? msg.content : '',
        files,
        parentId,
        ...child,
      }
      messages.push(user)
      return
    }

    const rawBlocks = Array.isArray(msg.blocks) ? msg.blocks : []
    const blocks: ReplyBlock[] = []
    for (const entry of rawBlocks) {
      if (!entry || typeof entry !== 'object') {
        continue
      }
      const block = entry as Record<string, unknown>
      if (block.type === 'thinking') {
        blocks.push({
          type: 'thinking',
          thinking: String(block.thinking ?? block.text ?? ''),
        })
      } else if (block.type === 'text') {
        blocks.push({ type: 'text', text: String(block.text ?? '') })
      } else {
        // 搜索/浏览等工具块结构服务端与客户端不同，原样保留，渲染端自己降级
        blocks.push(block as unknown as ReplyBlock)
      }
    }

    const assistant: AssistantMessage = {
      id,
      role: 'assistant',
      createdAt,
      model: (msg.model as AssistantMessage['model']) ?? null,
      prefix: false,
      status: STATUSES.includes(msg.status as ReplyStatus) ? (msg.status as ReplyStatus) : 'done',
      blocks,
      thinking: blocks.some((block) => block.type === 'thinking'),
      search: blocks.some((block) => (block as { type?: string }).type === 'search'),
      parentId,
      ...child,
    }
    messages.push(assistant)
  })

  return {
    id: typeof src.id === 'string' && src.id ? src.id : fallbackId,
    title: typeof src.title === 'string' ? src.title : '',
    createdAt: typeof src.createdAt === 'number' ? src.createdAt : Date.now(),
    updatedAt: typeof src.updatedAt === 'number' ? src.updatedAt : Date.now(),
    messages,
    // 客户端用 null 表示空会话；服务端导入的数据常是 null，这里归一成「线性列表」
    rootMessageId: typeof src.rootMessageId === 'string' ? src.rootMessageId : undefined,
  }
}
