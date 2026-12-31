import { translate } from '../../i18n/index.js'
import type { Message } from '../chat/types.js'

const WIDTH = 960
const PADDING = 56
const CONTENT = WIDTH - PADDING * 2
const RADIUS = 22
const INK = '#1b1c1f'
const MUTED = '#70757d'
const BRAND = '#4d6bfe'

const stripMarkdown = (text: string) =>
  text
    .replace(/\[citation:\d+\]/g, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`{1,3}/g, '')
    .replace(/[*_~#>]/g, '')
    .replace(/^\s*[-+]\s+/gm, '• ')
    .trim()

const answerText = (message: Message): string => {
  if (message.role !== 'assistant') {
    return ''
  }
  const blocks = Array.isArray(message.blocks)
    ? message.blocks.filter((block) => block && typeof block === 'object')
    : []
  return stripMarkdown(
    blocks
      .filter((block) => block.type === 'text')
      .map((block) => (typeof block.text === 'string' ? block.text : ''))
      .join('\n')
  )
}

const thinkingSeconds = (message: Message): number | undefined => {
  if (message.role !== 'assistant') {
    return undefined
  }
  const blocks = Array.isArray(message.blocks)
    ? message.blocks.filter((block) => block && typeof block === 'object')
    : []
  const thinking = blocks.filter((block) => block.type === 'thinking')
  if (thinking.length === 0) {
    return undefined
  }
  for (let index = thinking.length - 1; index >= 0; index -= 1) {
    const block = thinking[index]
    if (block.elapsedSeconds) {
      return Math.max(1, Math.round(block.elapsedSeconds))
    }
    if (block.startedAt && block.endedAt) {
      return Math.max(1, Math.round((block.endedAt - block.startedAt) / 1000))
    }
  }
  return undefined
}

export type ShareSearchResult = {
  title: string
  url: string
  snippet: string
  site: string
}

export type ShareGroup = {
  question: string
  answer: string
  thought: boolean
  thinkingSeconds?: number
  results: ShareSearchResult[]
}

const wrap = (ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] => {
  const lines: string[] = []
  for (const paragraph of text.split(/\n+/)) {
    if (!paragraph.trim()) {
      lines.push('')
      continue
    }
    let line = ''
    for (const char of paragraph) {
      const next = line + char
      if (ctx.measureText(next).width > maxWidth && line) {
        lines.push(line)
        line = char
      } else {
        line = next
      }
    }
    if (line) {
      lines.push(line)
    }
  }
  return lines
}

const roundRect = (
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
  fill: string
) => {
  ctx.beginPath()
  ctx.moveTo(x + radius, y)
  ctx.arcTo(x + width, y, x + width, y + height, radius)
  ctx.arcTo(x + width, y + height, x, y + height, radius)
  ctx.arcTo(x, y + height, x, y, radius)
  ctx.arcTo(x, y, x + width, y, radius)
  ctx.closePath()
  ctx.fillStyle = fill
  ctx.fill()
}

type Op =
  | { kind: 'brand'; y: number }
  | { kind: 'title'; lines: string[]; y: number }
  | { kind: 'bubble'; lines: string[]; y: number; height: number; x: number; width: number }
  | { kind: 'chip'; text: string; y: number }
  | { kind: 'answer'; lines: string[]; y: number }
  | {
      kind: 'card'
      title: string[]
      snippet: string[]
      site: string
      url: string
      y: number
      height: number
    }
  | { kind: 'footer'; y: number }

/** 精简版长截图：品牌头 + 标题 + 用户气泡 + 思考摘要 + 回答 + 搜索卡片 */
export const renderShareImage = async ({
  title,
  groups,
  url,
}: {
  title: string
  groups: ShareGroup[]
  url: string
}): Promise<Blob> => {
  const canvas = document.createElement('canvas')
  const ctx = canvas.getContext('2d')
  if (!ctx) {
    throw new Error(translate('shareFailed'))
  }
  const ops: Op[] = []
  let y = 42
  ops.push({ kind: 'brand', y })
  y += 84

  ctx.font = '600 34px sans-serif'
  {
    const lines = wrap(ctx, title, CONTENT)
    ops.push({ kind: 'title', lines, y })
    y += lines.length * 46 + 26
  }

  for (const group of groups) {
    ctx.font = '400 28px sans-serif'
    const bubbleMax = CONTENT * 0.74
    const lines = wrap(ctx, group.question, bubbleMax)
    const lineWidth = Math.max(...lines.map((line) => ctx.measureText(line).width), 60)
    const bubbleWidth = Math.min(bubbleMax + 44, lineWidth + 44)
    const bubbleHeight = Math.max(52, lines.length * 40 + 28)
    const bubbleX = WIDTH - PADDING - bubbleWidth
    ops.push({ kind: 'bubble', lines, y, height: bubbleHeight, x: bubbleX, width: bubbleWidth })
    y += bubbleHeight + 22

    if (group.thought) {
      const text = group.thinkingSeconds
        ? translate('shareThoughtDuration', { count: group.thinkingSeconds })
        : translate('shareThoughtDeep')
      ops.push({ kind: 'chip', text, y })
      y += 52
    }

    if (group.answer) {
      if (!group.thought) {
        y += 10
      }
      ctx.font = '400 27px sans-serif'
      const answerLines = wrap(ctx, group.answer.slice(0, 6000), CONTENT)
      ops.push({ kind: 'answer', lines: answerLines, y })
      y += answerLines.length * 40 + 20
    }

    if (group.results.length > 0) {
      ops.push({
        kind: 'chip',
        text: translate('shareReferencesCount', { count: group.results.length }),
        y,
      })
      y += 54
      for (const result of group.results.slice(0, 8)) {
        ctx.font = '600 26px sans-serif'
        const cardTitle = wrap(ctx, result.title || result.url, CONTENT - 36)
        ctx.font = '400 23px sans-serif'
        const snippet = wrap(ctx, result.snippet, CONTENT - 36)
        const height = 22 + 22 + cardTitle.length * 34 + snippet.length * 32 + 26
        ops.push({
          kind: 'card',
          title: cardTitle,
          snippet,
          site: result.site,
          url: result.url,
          y,
          height,
        })
        y += height + 14
      }
    }
    y += 22
  }

  ops.push({ kind: 'footer', y })
  y += 90

  canvas.width = WIDTH
  canvas.height = Math.max(420, y + PADDING)
  const draw = canvas.getContext('2d')
  if (!draw) {
    throw new Error(translate('shareFailed'))
  }
  draw.fillStyle = '#ffffff'
  draw.fillRect(0, 0, canvas.width, canvas.height)
  draw.textBaseline = 'top'

  for (const op of ops) {
    if (op.kind === 'brand') {
      roundRect(draw, PADDING, op.y, 52, 52, 14, BRAND)
      draw.fillStyle = '#ffffff'
      draw.font = '600 30px sans-serif'
      draw.fillText('D', PADDING + 17, op.y + 12)
      draw.fillStyle = BRAND
      draw.font = '600 34px sans-serif'
      draw.fillText('deepseek', PADDING + 68, op.y + 10)
      continue
    }
    if (op.kind === 'title') {
      draw.fillStyle = INK
      draw.font = '600 34px sans-serif'
      op.lines.forEach((line, index) => draw.fillText(line, PADDING, op.y + index * 46))
      continue
    }
    if (op.kind === 'bubble') {
      roundRect(draw, op.x, op.y, op.width, op.height, RADIUS, '#eef2ff')
      draw.fillStyle = INK
      draw.font = '400 28px sans-serif'
      op.lines.forEach((line, index) => draw.fillText(line, op.x + 22, op.y + 16 + index * 40))
      continue
    }
    if (op.kind === 'chip') {
      draw.font = '400 22px sans-serif'
      const textWidth = draw.measureText(op.text).width
      roundRect(draw, PADDING, op.y, textWidth + 34, 38, 12, '#f2f3f5')
      draw.fillStyle = MUTED
      draw.fillText(op.text, PADDING + 17, op.y + 8)
      continue
    }
    if (op.kind === 'answer') {
      draw.fillStyle = INK
      draw.font = '400 27px sans-serif'
      op.lines.forEach((line, index) => draw.fillText(line, PADDING, op.y + index * 40))
      continue
    }
    if (op.kind === 'card') {
      roundRect(draw, PADDING, op.y, CONTENT, op.height, 18, '#f7f8fa')
      let cursor = op.y + 20
      draw.fillStyle = '#8a8f98'
      draw.font = '400 21px sans-serif'
      draw.fillText(op.site || op.url.replace(/^https?:\/\//, '').split('/')[0], PADDING + 18, cursor)
      cursor += 22
      draw.fillStyle = INK
      draw.font = '600 26px sans-serif'
      op.title.forEach((line) => {
        draw.fillText(line, PADDING + 18, cursor)
        cursor += 34
      })
      draw.fillStyle = '#555b66'
      draw.font = '400 23px sans-serif'
      op.snippet.forEach((line) => {
        draw.fillText(line, PADDING + 18, cursor)
        cursor += 32
      })
      continue
    }
    // 页脚
    draw.fillStyle = '#b3b7bd'
    draw.font = '22px sans-serif'
    draw.fillText(translate('contentCaveat'), PADDING, op.y)
    draw.fillStyle = BRAND
    draw.font = '600 24px sans-serif'
    draw.fillText('deepseek', PADDING, op.y + 38)
    draw.fillStyle = '#b3b7bd'
    draw.font = '18px sans-serif'
    draw.fillText(url, PADDING, op.y + 68)
  }

  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error(translate('shareFailed')))),
      'image/png'
    )
  })
}

/** 选中回答 → 用户问题 + 思考摘要 + 正文 + 搜索卡片 */
export const shareGroupsFromSession = (
  messages: Message[],
  selected: Set<string>
): ShareGroup[] => {
  const groups: ShareGroup[] = []
  let question = ''
  for (const message of messages) {
    if (message.role === 'user') {
      question = stripMarkdown(typeof message.content === 'string' ? message.content : String(message.content ?? ''))
      continue
    }
    if (!selected.has(message.id)) {
      question = ''
      continue
    }
    const results: ShareSearchResult[] = []
    const blocks = Array.isArray(message.blocks)
      ? message.blocks.filter((block) => block && typeof block === 'object')
      : []
    for (const block of blocks) {
      if (block.type !== 'web_search_tool_result' || !Array.isArray(block.content)) {
        continue
      }
      for (const entry of block.content) {
        if (!entry || entry.type !== 'web_search_result') {continue}
        if (!entry.url) {continue}
        results.push({
          title: entry.title,
          url: entry.url,
          snippet: entry.snippet,
          site: entry.site_name ?? '',
        })
      }
    }
    const thought = blocks.some((block) => block.type === 'thinking')
    groups.push({
      question,
      answer: answerText(message),
      thought,
      thinkingSeconds: thinkingSeconds(message),
      results,
    })
    question = ''
  }
  return groups
}
