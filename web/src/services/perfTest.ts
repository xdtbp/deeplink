import { create } from 'zustand'
import type { ApiSessionMessage, SessionDetail, SessionListItem } from './client/types.js'

export const PERF_TEST_ACCOUNT_ID = 'perf-test-account'
export const PERF_TEST_SOURCE_ID = `local-ds:${PERF_TEST_ACCOUNT_ID}`
const STORAGE_KEY = 'chat-demo:perf-test-enabled'

const MESSAGE_PAIRS = 120
const SIDEBAR_ITEMS = 2000

export const isPerfTestAccount = (id: string | undefined): boolean => id === PERF_TEST_ACCOUNT_ID

export const isPerfTestSource = (id: string | undefined): boolean => id === PERF_TEST_SOURCE_ID

const readEnabled = (): boolean => {
  try {
    return localStorage.getItem(STORAGE_KEY) === 'true'
  } catch {
    return false
  }
}

const writeEnabled = (enabled: boolean) => {
  try {
    if (enabled) {
      localStorage.setItem(STORAGE_KEY, 'true')
    } else {
      localStorage.removeItem(STORAGE_KEY)
    }
  } catch {
    // 存储不可用时仅本次会话生效
  }
}

export const usePerfTest = create<{ enabled: boolean; setEnabled: (enabled: boolean) => void }>(
  (set) => ({
    enabled: readEnabled(),
    setEnabled: (enabled) => {
      writeEnabled(enabled)
      if (!enabled) {
        clearPerfCaches()
      }
      set({ enabled })
    },
  })
)

export const isPerfTestEnabled = (): boolean => usePerfTest.getState().enabled

export const perfTestAccount = () => ({
  id: PERF_TEST_ACCOUNT_ID,
  type: 'ds' as const,
  name: '性能测试账号',
  models: ['ds-chat'],
  defaultModel: 'ds-chat',
  enabled: true,
  createdAt: 0,
})

const buildAssistantMarkdown = (index: number): string => {
  const topics = [
    '系统架构设计',
    '性能优化策略',
    '并发模型分析',
    '缓存一致性协议',
    '分布式事务处理',
    '检索增强生成流程',
  ]
  const topic = topics[index % topics.length]
  return [
    `## 第 ${index + 1} 轮：${topic}`,
    '',
    `这是性能测试用的超长回答第 **${index + 1}** 段，包含标题、列表、代码块、引用与表格，用于模拟真实长对话中的 Markdown 渲染压力。`,
    '',
    '### 关键要点',
    '',
    `- 第一点：在 \`${topic}\` 场景下优先拆分热点路径，减少主线程阻塞。`,
    `- 第二点：把长列表的渲染成本摊到滚动过程中，避免一次性布局全部节点。`,
    `- 第三点：使用缓存与增量更新降低重复计算，引用来源 [citation:${(index % 9) + 1}]。`,
    '',
    '### 示例代码',
    '',
    '```ts',
    `export async function processStep${index}(input: string[]) {`,
    `  const results = await Promise.all(input.map((item, i) => Promise.resolve(item + ':' + i)))`,
    `  return results.filter(Boolean).slice(0, ${(index % 7) + 3})`,
    '}',
    '```',
    '',
    `> 提示：这是一段引用说明，用于验证长对话里引用块的排版和换行效果（第 ${index + 1} 次）。`,
    '',
    '| 指标 | 数值 | 说明 |',
    '| --- | --- | --- |',
    `| 渲染耗时 | ${(index * 7) % 90 + 10} ms | 单轮消息估算 |`,
    `| 节点数量 | ${(index * 13) % 700 + 100} | DOM 节点估算 |`,
    '',
    `最后总结：第 ${index + 1} 轮回答结束。公式示例 $O(n \\log n)$ 与行内变量 \`const value = ${index}\`。`,
  ].join('\n')
}

const buildUserText = (index: number): string => {
  const lines = [
    `请详细解释第 ${index + 1} 个性能测试问题：为什么在长对话与超长侧边栏列表下界面会变慢？`,
  ]
  for (let line = 0; line < 6; line += 1) {
    lines.push(
      `补充背景 ${line + 1}：本段文字用于模拟用户在真实对话中输入的长消息，包含连续的中文描述、标点符号、数字 ${index * 17 + line}、以及英文术语 streaming rendering virtualization layout thrashing。`
    )
  }
  return lines.join('\n')
}

let cachedMessages: ApiSessionMessage[] | null = null
let cachedSourceId = ''
let cachedList: SessionListItem[] = []
let cachedListById = new Map<string, SessionListItem>()

const clearPerfCaches = () => {
  cachedMessages = null
  cachedSourceId = ''
  cachedList = []
  cachedListById = new Map()
}

const perfMessages = (): ApiSessionMessage[] => {
  if (cachedMessages) {
    return cachedMessages
  }
  const baseTime = Date.now() - MESSAGE_PAIRS * 60_000
  const messages: ApiSessionMessage[] = []
  for (let index = 0; index < MESSAGE_PAIRS; index += 1) {
    const createdAt = baseTime + index * 60_000
    messages.push({
      id: `perf-user-${index}`,
      role: 'user',
      content: buildUserText(index),
      createdAt,
    })
    const thinking = index % 3 === 0
      ? `正在分析第 ${index + 1} 个问题：这是一个用于性能测试的长思考块，需要在长列表中验证折叠面板的渲染与交互性能。`.repeat(6)
      : undefined
    messages.push({
      id: `perf-assistant-${index}`,
      role: 'assistant',
      content: buildAssistantMarkdown(index),
      ...(thinking ? { thinking } : {}),
      createdAt: createdAt + 1000,
      status: 'done',
    })
  }
  cachedMessages = messages
  return messages
}

const perfSessions = (sourceId: string): SessionListItem[] => {
  if (sourceId === cachedSourceId && cachedList.length > 0) {
    return cachedList
  }
  const now = Date.now()
  const baseTime = now - MESSAGE_PAIRS * 60_000
  const list: SessionListItem[] = []
  for (let index = 0; index < SIDEBAR_ITEMS; index += 1) {
    const title =
      index === 0
        ? '性能测试：超长对话'
        : `性能测试历史会话 #${index}：超长标题用于测试侧边栏省略号与虚拟滚动性能 ${'很长'.repeat(4)}`
    list.push({
      id: index === 0 ? 'perf-test-session' : `perf-side-${index}`,
      title,
      source: sourceId,
      sourceKind: 'ds',
      sourceLabel: '性能测试账号',
      createdAt: baseTime - index * 3_600_000,
      updatedAt: now - index * 3_600_000,
      size: MESSAGE_PAIRS * 4200,
      messageCount: MESSAGE_PAIRS * 2,
      attachmentCount: 0,
      pinned: index < 3,
      imported: false,
    })
  }
  cachedSourceId = sourceId
  cachedList = list
  cachedListById = new Map(list.map((item) => [item.id, item]))
  return list
}

export const getPerfTestList = (
  sourceId: string,
  cursor = ''
): { items: SessionListItem[]; nextCursor: string; sourceLabel: string } => {
  const items = perfSessions(sourceId)
  if (!cursor) {
    return { items, nextCursor: '', sourceLabel: '性能测试账号' }
  }
  return { items: [], nextCursor: '', sourceLabel: '性能测试账号' }
}

export const getPerfTestDetail = (sourceId: string, sessionId: string): SessionDetail => {
  const sessions = perfSessions(sourceId)
  const found = cachedListById.get(sessionId)
  const session: SessionListItem =
    found ?? {
      ...sessions[0],
      id: sessionId,
      title: `性能测试历史会话 ${sessionId}`,
    }
  return {
    session,
    messages: perfMessages(),
    truncated: false,
  }
}
