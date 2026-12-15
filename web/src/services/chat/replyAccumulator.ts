import type { AssistantMessage } from './types.js'

/** 把流式文本/思考增量并入最后一块；纯函数，三种来源共用。 */
export const appendReplyPart = (
  reply: AssistantMessage,
  kind: 'text' | 'thinking',
  delta: string
): AssistantMessage => {
  if (!delta) {
    return reply
  }
  const blocks = [...reply.blocks]
  const last = blocks.at(-1)
  const now = Date.now()
  if (kind === 'text') {
    if (last?.type === 'thinking' && last.endedAt === undefined) {
      blocks[blocks.length - 1] = { ...last, endedAt: now }
    }
    const tail = blocks.at(-1)
    if (tail?.type === 'text') {
      blocks[blocks.length - 1] = { ...tail, text: tail.text + delta }
    } else {
      blocks.push({ type: 'text', text: delta })
    }
  } else if (last?.type === 'thinking') {
    blocks[blocks.length - 1] = {
      ...last,
      thinking: last.thinking + delta,
      startedAt: last.startedAt ?? now,
      endedAt: undefined,
    }
  } else {
    // 正文已经开始后又收到思考尾巴：官方偶尔会在 RESPONSE 片段之后才补最后一段 THINK。
    // 直接追加会让思考步骤跑到正文后面；并回上一段思考，画面不再“先正文后思考”。
    let lastThinking = -1
    for (let index = blocks.length - 1; index >= 0; index -= 1) {
      if (blocks[index].type === 'thinking') {
        lastThinking = index
        break
      }
    }
    if (lastThinking >= 0) {
      const target = blocks[lastThinking]
      if (target.type === 'thinking') {
        blocks[lastThinking] = {
          ...target,
          thinking: target.thinking + delta,
          startedAt: target.startedAt ?? now,
          endedAt: undefined,
        }
      }
    } else {
      blocks.unshift({ type: 'thinking', thinking: delta, startedAt: now })
    }
  }
  return { ...reply, blocks }
}

/** 流结束时封口仍在进行的思考块，供标题显示“思考用时 N 秒” */
export const closeThinking = (reply: AssistantMessage, now = Date.now()): AssistantMessage => ({
  ...reply,
  blocks: reply.blocks.map((block) =>
    block.type === 'thinking' && block.startedAt !== undefined && block.endedAt === undefined
      ? { ...block, endedAt: now }
      : block
  ),
})
