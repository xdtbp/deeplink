import { create } from 'zustand'
import { buildRunnerBootstrapScript } from './htmlRunnerScript.js'

export type HtmlRunnerSource = {
  id: number
  code: string
}

type HtmlRunnerState = {
  source: HtmlRunnerSource | null
}

/** 正在运行的 HTML 代码块；非空时在聊天界面上方覆盖全屏沙箱 */
export const useHtmlRunner = create<HtmlRunnerState>(() => ({
  source: null,
}))

let nextRunnerId = 1

export const openHtmlRunner = (code: string) => {
  useHtmlRunner.setState({ source: { id: nextRunnerId++, code } })
}

export const closeHtmlRunner = () => {
  useHtmlRunner.setState({ source: null })
}

/** 运行时内存软上限：超过后提示用户是否继续运行 */
export const HTML_RUNNER_MEMORY_LIMIT = 100 * 1024 * 1024

const RUNNABLE_HTML_LANGS = new Set([
  'html',
  'htm',
  'html5',
  'xhtml',
  'xht',
  'shtml',
  'text/html',
  'application/xhtml+xml',
  'html+xml',
])

const GENERIC_LANGS = new Set(['', 'text', 'txt', 'plaintext', 'plain', 'markup'])

/** 代码块语言标签或内容看起来是 HTML 时允许运行 */
export const isRunnableHtmlLanguage = (infostring: string, code = '') => {
  const lang = (infostring || '')
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .trim()
    .replace(/^['"`]+|['"`]+$/g, '')
    .toLowerCase()
  if (RUNNABLE_HTML_LANGS.has(lang)) {
    return true
  }
  if (!GENERIC_LANGS.has(lang)) {
    return false
  }
  const head = code.slice(0, 4096).trimStart().toLowerCase()
  if (!head) {
    return false
  }
  return (
    /^<!doctype\s+html\b/.test(head) ||
    /<html[\s>]/.test(head) ||
    (/<head[\s>]/.test(head) && /<body[\s>]/.test(head)) ||
    (/<!doctype\s+html\b/.test(head) && /<body[\s>]/.test(head))
  )
}

const RUNNER_CHARSET_META = '<meta charset="utf-8">'
const RUNNER_VIEWPORT_META =
  '<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">'
/** 在用户 HTML 的 head 最前面注入字符集/视口/内存与缩放监控脚本，保持原文档模式不变 */
export const buildHtmlRunnerDocument = (code: string) => {
  const lower = code.toLowerCase()
  const hasCharset = /<meta[^>]+charset\s*=/.test(lower)
  const hasViewport = /<meta[^>]+name\s*=\s*["']?viewport/.test(lower)
  const extras =
    (hasCharset ? '' : RUNNER_CHARSET_META) +
    (hasViewport ? '' : RUNNER_VIEWPORT_META) +
    buildRunnerBootstrapScript(HTML_RUNNER_MEMORY_LIMIT)

  const headMatch = /<head\b[^>]*>/i.exec(code)
  if (headMatch) {
    const index = headMatch.index + headMatch[0].length
    return code.slice(0, index) + extras + code.slice(index)
  }
  const htmlMatch = /<html\b[^>]*>/i.exec(code)
  if (htmlMatch) {
    const index = htmlMatch.index + htmlMatch[0].length
    return code.slice(0, index) + `<head>${extras}</head>` + code.slice(index)
  }
  const doctypeMatch = /<!doctype[^>]*>/i.exec(code)
  if (doctypeMatch) {
    const index = doctypeMatch.index + doctypeMatch[0].length
    return code.slice(0, index) + extras + code.slice(index)
  }
  return extras + code
}

/** 桌面/普通浏览器回退：保持不透明源，禁止访问宿主存储与顶层页面 */
export const HTML_RUNNER_SANDBOX = 'allow-scripts allow-forms allow-modals'
/** 原生壳内由独立 sandbox 源提供文档：真实安全源，支持媒体/剪贴板/音频等标准 API，仍与宿主跨域隔离 */
export const HTML_RUNNER_REAL_SANDBOX = 'allow-scripts allow-same-origin allow-forms allow-modals'
/** iframe Permissions-Policy：允许媒体采集、剪贴板与自动播放 */
export const HTML_RUNNER_IFRAME_ALLOW =
  'camera; microphone; clipboard-write; clipboard-read; autoplay; fullscreen'
