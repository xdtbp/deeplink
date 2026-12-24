/**
 * 归一化 LLM 输出的块级公式定界符：部分模型会输出 `\[` / `\]`，甚至被转义成 `\\[` / `\\]`。
 * 独立成行的定界符统一换成 `$$`，同时把公式正文补到与起始定界符相同的缩进，
 * 避免出现在列表项续行时正文顶格导致公式把后面的 Markdown 一起吞掉。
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
    if (trimmed === '\\[' || trimmed === '\\\\[') {
      const indent = /^\s*/.exec(line)?.[0] ?? ''
      lines[i] = `${indent}$$`
      changed = true
      // 找对应的闭合行；找不到时保持流式拼接时的旧行为，仅替换起始行
      let close = -1
      let localFence: string | null = null
      for (let j = i + 1; j < lines.length; j += 1) {
        const t = lines[j].trim()
        if (localFence) {
          if (t.startsWith(localFence)) {
            localFence = null
          }
          continue
        }
        if (t.startsWith('```') || t.startsWith('~~~')) {
          localFence = t.slice(0, 3)
          continue
        }
        if (t === '\\[' || t === '\\\\[') {
          break
        }
        if (t === '\\]' || t === '\\\\]') {
          close = j
          break
        }
      }
      if (close < 0) {
        continue
      }
      if (indent) {
        for (let j = i + 1; j < close; j += 1) {
          if (lines[j].trim() && !lines[j].startsWith(indent)) {
            lines[j] = indent + lines[j]
            changed = true
          }
        }
      }
      lines[close] = `${indent}$$`
      i = close
      continue
    }
    if (trimmed === '\\]' || trimmed === '\\\\]') {
      const indent = /^\s*/.exec(line)?.[0] ?? ''
      lines[i] = `${indent}$$`
      changed = true
    }
  }
  return changed ? lines.join('\n') : text
}
