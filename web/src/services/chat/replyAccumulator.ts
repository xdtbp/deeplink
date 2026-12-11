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
  if (kind === 'text') {
    if (last?.type === 'text') {
      blocks[blocks.length - 1] = { ...last, text: last.text + delta }
    } else {
      blocks.push({ type: 'text', text: delta })
    }
  } else if (last?.type === 'thinking') {
    blocks[blocks.length - 1] = { ...last, thinking: last.thinking + delta }
  } else {
    blocks.push({ type: 'thinking', thinking: delta })
  }
  return { ...reply, blocks }
}
