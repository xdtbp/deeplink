import type { AssistantMessage } from './types.js'

export type SearchBlockKind = 'search' | 'image_search'

export type SearchFragment = {
  kind: SearchBlockKind
  queries: string[]
  results: unknown[]
  /** 去重键：同一轮搜索的多次推送只保留一条 */
  key: string
}

const text = (value: unknown): string =>
  typeof value === 'string' ? value : value == null ? '' : String(value)

/**
 * 把官方片段的嵌套结构（数组 / {text,query,name…}）摊平成一句话。
 * DS 的 `queries` 是富文本片段而不是字符串，直接 String() 会得到 [object Object]。
 */
export const flattenFragmentText = (value: unknown): string => {
  if (value == null) {
    return ''
  }
  if (typeof value === 'string') {
    return value
  }
  if (typeof value === 'number') {
    return String(value)
  }
  if (Array.isArray(value)) {
    return value.map(flattenFragmentText).filter(Boolean).join(' / ')
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    for (const key of ['text', 'query', 'title', 'name', 'content', 'url', 'snippet']) {
      const text = flattenFragmentText(record[key])
      if (text) {
        return text
      }
    }
  }
  return ''
}

/** 三种上游（中继 SSE / 服务器历史 / 官方 DS 片段）的工具名归一 */
const searchKindOf = (type: string): SearchBlockKind | null => {
  const normalized = type.trim().toUpperCase()
  if (normalized === 'SEARCH' || normalized === 'TOOL_SEARCH') {
    return 'search'
  }
  if (
    normalized === 'IMAGE_SEARCH' ||
    normalized === 'TOOL_IMAGE_SEARCH' ||
    normalized === 'TOOL_SEARCH_IMAGE'
  ) {
    return 'image_search'
  }
  return null
}

/**
 * 流式搜索事件 → 统一结构。
 * 中继与官方 DS 的字段名不同（query / queries，type 大小写规则也不同），
 * 调用方只认这一份结果，避免每处各写一套词表。
 */
export const normalizeSearchFragment = (
  raw: Record<string, unknown>
): SearchFragment | null => {
  const kind = searchKindOf(String(raw.type ?? ''))
  if (!kind) {
    return null
  }
  const results = Array.isArray(raw.results) ? raw.results : []
  if (results.length === 0) {
    return null
  }
  const queries = (
    Array.isArray(raw.queries) ? raw.queries : raw.query != null ? [raw.query] : []
  )
    .map(flattenFragmentText)
    .filter(Boolean)
  const firstUrl = text((results[0] as { url?: unknown })?.url)
  const key = String(raw.id ?? '') || `${kind}:${queries.join('|')}:${firstUrl}`
  return { kind, queries, results, key }
}

/** 把不同来源（官方片段 / 服务端历史 / SSE）的搜索结果转成统一的工具块 */
export const buildSearchToolBlocks = ({
  kind,
  queries,
  results,
  toolId,
}: {
  kind: SearchBlockKind
  queries: string[]
  results: unknown[]
  toolId: string
}): AssistantMessage['blocks'] | null => {
  const content = results.flatMap((entry) => {
    const result = entry as Record<string, unknown>
    const url = text(result.url ?? result.source_page_url)
    if (!url) {
      return []
    }
    return [
      {
        type: 'web_search_result' as const,
        title: text(result.title).slice(0, 160),
        url: url.slice(0, 600),
        snippet: text(result.snippet).slice(0, 240),
        site_icon: text(result.site_icon) || null,
        site_name: text(result.site_name) || null,
        encrypted_content: '',
        page_age: text(result.published_at) || null,
      },
    ]
  })
  if (content.length === 0) {
    return null
  }
  return [
    {
      type: 'server_tool_use',
      id: toolId,
      name: 'deepseek_web_search',
      input: { action: 'search', queries: queries.filter(Boolean) },
      caller: { type: 'direct' },
      kind,
    },
    {
      type: 'web_search_tool_result',
      tool_use_id: toolId,
      content,
      kind,
    },
  ]
}

export type OpenPageInput = {
  id?: string
  url: string
  title?: string
  siteIcon?: string | null
}

/** 官方“已浏览页面” → 与 deep_search 相同的原生 tool 块，复用阅读链接/页面列表渲染 */
export const buildOpenToolBlocks = ({
  pages,
  toolId,
}: {
  pages: OpenPageInput[]
  toolId: string
}): AssistantMessage['blocks'] => {
  const blocks: AssistantMessage['blocks'] = []
  pages.forEach((page, index) => {
    if (!page.url) {
      return
    }
    const id = `${toolId}-${page.id ?? index}`
    blocks.push({
      type: 'server_tool_use',
      id,
      name: 'deepseek_read_url',
      input: { action: 'open_page', url: page.url },
      caller: { type: 'direct' },
      kind: 'read_link',
    })
    blocks.push({
      type: 'web_fetch_tool_result',
      tool_use_id: id,
      content: {
        type: 'web_fetch_result',
        url: page.url,
        content: {
          type: 'document',
          source: { type: 'text', media_type: 'text/plain', data: '' },
          title: (page.title || page.url).slice(0, 160),
        },
        published_at: null,
        ...(page.siteIcon ? { site_icon: page.siteIcon } : {}),
      },
      kind: 'read_link',
    } as AssistantMessage['blocks'][number])
  })
  return blocks
}

/** 服务端历史里的简化块（thinking 用 text、search 用 query/results）→ 本地渲染块 */
export const normalizeHistoryBlocks = (raw: unknown): AssistantMessage['blocks'] => {
  if (!Array.isArray(raw)) {
    return []
  }
  const blocks: AssistantMessage['blocks'] = []
  let seq = 0
  for (const item of raw) {
    const block = item as Record<string, unknown>
    const type = String(block.type ?? '')
    if (type === 'text') {
      blocks.push({
        type: 'text',
        text: text(block.text),
        ...(block.template === true ? { isTemplate: true } : {}),
      })
      continue
    }
    if (type === 'thinking') {
      const thinking = text(block.thinking ?? block.text)
      if (thinking) {
        blocks.push({ type: 'thinking', thinking })
      }
      continue
    }
    if (type === 'server_tool_use' || type === 'web_search_tool_result' || type === 'web_fetch_tool_result') {
      blocks.push(item as AssistantMessage['blocks'][number])
      continue
    }
    if (type === 'note') {
      const text = String(block.text ?? '')
      if (text) {
        blocks.push({
          type: 'note',
          text,
          style: typeof block.style === 'string' ? block.style : '',
        })
      }
      continue
    }
    if (type === 'search' || type === 'image_search') {
      const built = buildSearchToolBlocks({
        kind: type,
        queries: [text(block.query)],
        results: Array.isArray(block.results) ? block.results : [],
        toolId: `history-search-${++seq}`,
      })
      if (built) {
        blocks.push(...built)
      }
    }
  }
  return blocks
}

/** 本地原生块类型；命中说明已经是可渲染的 ReplyBlock，不能再用服务端简化块规则重写 */
const NATIVE_BLOCK_TYPES = new Set([
  'text',
  'thinking',
  'note',
  'server_tool_use',
  'web_search_tool_result',
  'web_fetch_tool_result',
])

/** 只有字段也符合原生结构才算原生；{type:'thinking', text} 这类简化块要交给 normalizeHistoryBlocks */
const isNativeBlock = (block: unknown): boolean => {
  if (!block || typeof block !== 'object') {return false}
  const item = block as Record<string, unknown>
  const type = String(item.type ?? '')
  if (!NATIVE_BLOCK_TYPES.has(type)) {return false}
  if (type === 'text') {return typeof item.text === 'string'}
  if (type === 'thinking') {return typeof item.thinking === 'string'}
  if (type === 'note') {return typeof item.text === 'string'}
  if (type === 'server_tool_use') {return typeof item.id === 'string'}
  if (type === 'web_search_tool_result') {return Array.isArray(item.content)}
  if (type === 'web_fetch_tool_result') {return typeof item.content === 'object'}
  return true
}

/**
 * 任意来源的块 → 本地渲染块。
 *
 * 远端可能给本地原生块（服务端直出）或简化块（`{type:'search', query, results}`），
 * 这里先判断再转换：已经是原生块就原样保留，否则走 normalizeHistoryBlocks。
 */
export const normalizeAnyBlocks = (raw: unknown): AssistantMessage['blocks'] => {
  if (Array.isArray(raw) && raw.every(isNativeBlock)) {
    return raw as AssistantMessage['blocks']
  }
  return normalizeHistoryBlocks(raw)
}
