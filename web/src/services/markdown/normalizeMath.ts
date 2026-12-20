/**
 * 归一化 LLM 输出的块级公式定界符：部分模型会输出 `\[` / `\]`，甚至被转义成 `\\[` / `\\]`。
 * 独立成行的定界符统一换成 `$$`，交给现有的块级公式解析与列表缩进修正处理。
 * 代码块（``` / ~~~）内不处理。
 */
export const normalizeDisplayMath = (text: string): string => {
  if (!text || (!text.includes('\\[') && !text.includes('\\]'))) {
    return text
  }
  const lines = text.split('\n')
  let fence: string | null = null
  let changed = false
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const trimmed = line.trim()
    if (fence) {
      if (trimmed.startsWith(fence)) {
        fence = null
      }
      continue
    }
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      fence = trimmed.slice(0, 3)
      continue
    }
    if (
      trimmed === '\\[' ||
      trimmed === '\\\\[' ||
      trimmed === '\\]' ||
      trimmed === '\\\\]'
    ) {
      const indent = /^\s*/.exec(line)?.[0] ?? ''
      lines[i] = `${indent}$$`
      changed = true
    }
  }
  return changed ? lines.join('\n') : text
}
